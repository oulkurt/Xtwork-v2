import { createContext, use, useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  ensureLeaderDirectoryLoaded,
  isPrimaryDesktopEnvironment,
} from "./leaderDirectoryStore";
import { clearReplyQuoteForRouteExit, retainWorkCardsStream } from "./leaderWorkCardsStore";

export interface LeaderWorkCardsContextValue {
  readonly environmentId: EnvironmentId;
  readonly originThreadId: string;
  readonly enabled: boolean;
  readonly openThread: (threadId: string) => void;
  readonly focusComposer: () => void;
}

const LeaderWorkCardsContext = createContext<LeaderWorkCardsContextValue | null>(null);

export interface LeaderWorkCardsProviderProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly enabled: boolean;
  readonly onOpenThread?: (threadId: ThreadId) => void | Promise<void>;
  readonly onFocusComposer?: () => void;
  readonly children: ReactNode;
}

export function LeaderWorkCardsProvider({
  environmentId,
  threadId,
  enabled,
  onOpenThread,
  onFocusComposer,
  children,
}: LeaderWorkCardsProviderProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const active = isPrimaryDesktop && enabled && threadId.length > 0;
  const navigate = useNavigate();

  useEffect(() => {
    if (!active) return;
    ensureLeaderDirectoryLoaded();
    const release = retainWorkCardsStream(environmentId, threadId, {
      primaryEnvironmentId,
    });
    return () => {
      release();
      clearReplyQuoteForRouteExit(environmentId, threadId);
    };
  }, [active, environmentId, primaryEnvironmentId, threadId]);

  useEffect(() => {
    if (!active || !threadId || !onFocusComposer) return;
    const onFocusEvent = (event: Event) => {
      const detail = (
        event as CustomEvent<{ threadId?: string; environmentId?: string }>
      ).detail;
      if (detail?.environmentId && detail.environmentId !== environmentId) return;
      if (detail?.threadId && detail.threadId !== threadId) return;
      onFocusComposer();
    };
    window.addEventListener("xtwork:focus-composer", onFocusEvent);
    return () => {
      window.removeEventListener("xtwork:focus-composer", onFocusEvent);
    };
  }, [active, environmentId, threadId, onFocusComposer]);

  const openThread = useCallback(
    (targetThreadId: string) => {
      if (!targetThreadId) return;
      if (onOpenThread) {
        void onOpenThread(ThreadId.make(targetThreadId));
        return;
      }
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: targetThreadId },
      });
    },
    [environmentId, navigate, onOpenThread],
  );

  const focusComposer = useCallback(() => {
    onFocusComposer?.();
  }, [onFocusComposer]);

  const value = useMemo<LeaderWorkCardsContextValue>(
    () => ({
      environmentId,
      originThreadId: threadId,
      enabled: active,
      openThread,
      focusComposer,
    }),
    [environmentId, threadId, active, openThread, focusComposer],
  );

  return <LeaderWorkCardsContext value={value}>{children}</LeaderWorkCardsContext>;
}

export function useLeaderWorkCardsContext(): LeaderWorkCardsContextValue | null {
  return use(LeaderWorkCardsContext);
}
