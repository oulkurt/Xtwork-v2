import { useEffect, useMemo } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import type { ComposerCommandItem } from "../chat/ComposerCommandMenu";
import {
  ensureLeaderDirectoryLoaded,
  isPrimaryDesktopEnvironment,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import { useNavigatorLang } from "./leaderTypes";

type NavigatorMentionItem = Extract<ComposerCommandItem, { type: "navigator" }>;

export function useLeaderMentions(
  query: string | null,
  activeThreadId: string | null,
  atStartOfPrompt: boolean,
  environmentId?: string | null,
): NavigatorMentionItem[] {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const { leaders, loaded } = useLeaderDirectory();
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  useEffect(() => {
    if (!isPrimaryDesktop) return;
    if (query !== null && atStartOfPrompt && !loaded) {
      ensureLeaderDirectoryLoaded();
    }
  }, [isPrimaryDesktop, query, atStartOfPrompt, loaded]);

  return useMemo(() => {
    if (!isPrimaryDesktop || query === null || !atStartOfPrompt) return [];
    const normalized = query.trim().toLowerCase();
    return leaders
      .filter((leader) => {
        if (leader.status === "archived") return false;
        if (activeThreadId && leader.pinnedThreadId === activeThreadId) return false;
        if (!normalized) return true;
        return (
          leader.name.toLowerCase().includes(normalized) ||
          leader.role.toLowerCase().includes(normalized)
        );
      })
      .map((leader): NavigatorMentionItem => {
        const pausedTag = leader.status === "paused" ? (isEn ? " (Paused)" : "（已暂停）") : "";
        const rolePreview = leader.role.trim().slice(0, 48);
        const description = rolePreview
          ? `${rolePreview}${pausedTag}`
          : isEn
            ? `Ask Navigator${pausedTag}`
            : `跨对话调用领航员${pausedTag}`;
        return {
          id: `navigator:${leader.id}`,
          type: "navigator",
          leaderId: leader.id,
          name: leader.name,
          avatar: leader.avatar,
          status: leader.status,
          label: leader.name,
          description,
        };
      });
  }, [isPrimaryDesktop, query, atStartOfPrompt, leaders, activeThreadId, isEn]);
}
