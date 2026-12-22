import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  CHIEF_ROLE_PRESETS,
  XtworkChiefPersonalizeDialog,
  type ChiefProfileDraft,
} from "../onboarding/XtworkChiefPersonalizeDialog";
import { XtworkLegacyImportDialog } from "../onboarding/XtworkLegacyImportDialog";
import { XtworkOnboardingScreen } from "../onboarding/XtworkOnboardingScreen";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  fetchPrimaryLeaderState,
  readLeaderDirectorySnapshot,
  setPrimaryLeaderState,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import {
  emitNavigatorsChanged,
  isLeaderApiError,
  leaderApiRequest,
  useNavigatorLang,
  type CreatePrimaryLeaderResponse,
  type LeaderProfile,
} from "./leaderTypes";
import { createClientRequestId } from "./leaderWorkCardsStore";
import { pickRandomNavigatorAvatar } from "./navigatorAvatarModel";

export interface ChiefNavigatorOnboardingGateProps {
  readonly enabled: boolean;
  readonly children: ReactNode;
  readonly availableProjects?: readonly { readonly id: string; readonly title: string }[];
  readonly onCompleted?: (result: {
    readonly environmentId: EnvironmentId | null;
    readonly threadId: string;
    readonly primaryLeaderId: string;
  }) => void;
}

type PostOnboardingTarget =
  | { readonly kind: "chief"; readonly prefillPrompt?: string }
  | { readonly kind: "channels" }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "archived" };

function describePendingTarget(target: PostOnboardingTarget | null, isEn: boolean): string {
  if (!target) return "";
  if (target.kind === "thread") {
    return isEn
      ? "Legacy chats are imported. Opening the conversation…"
      : "旧版对话已导入，正在打开目标对话…";
  }
  if (target.kind === "archived") {
    return isEn
      ? "Legacy chats are imported. Opening archived chats…"
      : "旧版对话已导入，正在打开已归档对话…";
  }
  if (target.kind === "channels") {
    return isEn ? "Opening personal channels…" : "正在前往个人渠道…";
  }
  if (target.prefillPrompt) {
    return isEn ? "Preparing your real draft…" : "正在进入对话并带入示例请求…";
  }
  return "";
}

function describeRetryLabel(target: PostOnboardingTarget | null, isEn: boolean): string {
  if (!target) return "";
  if (target.kind === "thread") {
    return isEn ? "Open conversation again" : "重新打开对话";
  }
  if (target.kind === "archived") {
    return isEn ? "Open archived chats again" : "重新打开已归档对话";
  }
  if (target.kind === "channels") {
    return isEn ? "Retry opening channels" : "重试前往个人渠道";
  }
  if (target.prefillPrompt) {
    return isEn ? "Retry filling draft" : "重试带入真实草稿";
  }
  return isEn ? "Retry" : "重试";
}

function formatOnboardingTargetError(
  target: PostOnboardingTarget,
  cause: unknown,
  lang: "zh" | "en",
): string {
  const isEn = lang === "en";
  if (target.kind === "thread") {
    return isEn
      ? "Legacy chats are imported, but couldn't open yet. No need to re-import."
      : "旧版对话已导入，暂时打不开。无需重新导入。";
  }
  if (target.kind === "archived") {
    return isEn
      ? "Legacy chats are imported, but archived chats couldn't open yet. No need to re-import."
      : "旧版对话已导入，暂时打不开已归档列表。无需重新导入。";
  }
  if (target.kind === "channels") {
    return isEn
      ? "Couldn't open personal channels yet. Your assistant settings are kept."
      : "暂时打不开个人渠道，助手设置已保留。";
  }
  if (target.prefillPrompt) {
    return isEn
      ? "Couldn't open the real draft yet. Your assistant settings are kept."
      : "暂时无法带入真实草稿，助手设置已保留。";
  }
  return formatXtworkError(cause, {
    lang,
    draftPreserved: false,
    fallback: isEn
      ? "Failed to initialize your Chief Navigator. Please try again."
      : "初始化总主管失败，请重试。",
  });
}

export function ChiefNavigatorOnboardingGate({
  enabled,
  children,
  availableProjects,
  onCompleted,
}: ChiefNavigatorOnboardingGateProps) {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const active = enabled && desktop;
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const storeProjects = useProjects();
  const { onboardingRequired } = useLeaderDirectory();

  const [checking, setChecking] = useState(() => active && onboardingRequired === null);
  const [bypassGate, setBypassGate] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [chiefDraft, setChiefDraft] = useState<ChiefProfileDraft>(() => ({
    name: isEn ? "Xiaotong" : "小瞳",
    avatar: pickRandomNavigatorAvatar().encoded,
    role: isEn ? CHIEF_ROLE_PRESETS[0]!.roleEn : CHIEF_ROLE_PRESETS[0]!.roleZh,
    defaultProjectId: "",
  }));
  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [legacyImportOpen, setLegacyImportOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<PostOnboardingTarget | null>(null);
  const [failedTarget, setFailedTarget] = useState<PostOnboardingTarget | null>(null);
  const [submitError, setSubmitError] = useState("");

  const submitting = pendingTarget !== null;
  const submittingRef = useRef(false);
  const clientRequestIdRef = useRef<string>(createClientRequestId("chief-primary"));
  const checkControllerRef = useRef<AbortController | null>(null);

  const selectableProjects = useMemo(() => {
    if (availableProjects) return availableProjects;
    return storeProjects
      .filter(
        (project) =>
          (!primaryEnvironmentId || project.environmentId === primaryEnvironmentId) &&
          project.archivedAt === null &&
          !project.isScratch,
      )
      .map((project) => ({ id: project.id, title: project.title }));
  }, [availableProjects, storeProjects, primaryEnvironmentId]);

  const runCheck = useCallback(async () => {
    if (!active) return;
    checkControllerRef.current?.abort();
    const controller = new AbortController();
    checkControllerRef.current = controller;
    setChecking(true);
    setCheckError("");
    try {
      const res = await fetchPrimaryLeaderState(controller.signal);
      if (controller.signal.aborted || checkControllerRef.current !== controller) return;
      if (res === null) {
        setBypassGate(true);
      } else {
        setBypassGate(false);
      }
      setChecking(false);
    } catch (cause) {
      if (controller.signal.aborted || checkControllerRef.current !== controller) return;
      if (
        isLeaderApiError(cause) &&
        (cause.status === 404 || cause.code === "NO_DESKTOP_TOKEN")
      ) {
        setBypassGate(true);
        setChecking(false);
        return;
      }
      setChecking(false);
      setCheckError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn
            ? "Could not verify Chief Navigator status."
            : "无法确认总主管初始化状态，请重试。",
        }),
      );
    }
  }, [active, isEn, lang]);

  useEffect(() => {
    if (!active) return;
    if (onboardingRequired !== null) {
      setChecking(false);
      return;
    }
    void runCheck();
    return () => {
      checkControllerRef.current?.abort();
    };
  }, [active, onboardingRequired, runCheck]);

  useEffect(() => {
    if (!active || onboardingRequired !== true) return;
    const onChanged = () => {
      if (readLeaderDirectorySnapshot().onboardingRequired !== true) return;
      void fetchPrimaryLeaderState().catch(() => undefined);
    };
    window.addEventListener("xtwork:leaders-changed", onChanged);
    return () => {
      window.removeEventListener("xtwork:leaders-changed", onChanged);
    };
  }, [active, onboardingRequired]);

  const completeTarget = useCallback(
    (target: PostOnboardingTarget, threadId: string, primaryLeaderId: string) => {
      if (
        target.kind === "chief" &&
        target.prefillPrompt &&
        primaryEnvironmentId &&
        threadId
      ) {
        const store = useComposerDraftStore.getState();
        const chiefRef = scopeThreadRef(primaryEnvironmentId, threadId as ThreadId);
        if (!composerDraftHasUserContent(store.getComposerDraft(chiefRef))) {
          store.setPrompt(chiefRef, target.prefillPrompt);
        }
      }
      emitNavigatorsChanged();
      if (target.kind === "channels") {
        void navigate({ to: "/settings/channels", replace: true });
        return;
      }
      if (target.kind === "thread" && primaryEnvironmentId) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: primaryEnvironmentId, threadId: target.threadId },
          replace: true,
        });
        return;
      }
      if (target.kind === "archived") {
        void navigate({ to: "/settings/archived", replace: true });
        return;
      }
      if (onCompleted && primaryLeaderId && threadId) {
        onCompleted({
          environmentId: primaryEnvironmentId,
          threadId,
          primaryLeaderId,
        });
      } else if (primaryEnvironmentId && threadId) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: primaryEnvironmentId, threadId },
          replace: true,
        });
      }
    },
    [navigate, onCompleted, primaryEnvironmentId],
  );

  const finalizeOnboarding = useCallback(
    async (target: PostOnboardingTarget) => {
      const trimmedName = chiefDraft.name.trim();
      if (!trimmedName || submittingRef.current) return;
      submittingRef.current = true;
      setPendingTarget(target);
      setFailedTarget(null);
      setSubmitError("");
      const submittedName = trimmedName;
      const submittedAvatar = chiefDraft.avatar.trim();
      const submittedRole = chiefDraft.role.trim();
      const submittedDefaultProjectId = chiefDraft.defaultProjectId
        ? chiefDraft.defaultProjectId
        : null;
      try {
        const created = await leaderApiRequest<CreatePrimaryLeaderResponse>("leaders/primary", {
          method: "POST",
          body: {
            clientRequestId: clientRequestIdRef.current,
            name: submittedName,
            avatar: submittedAvatar,
            role: submittedRole,
            defaultProjectId: submittedDefaultProjectId,
          },
        });
        const returnedLeader = created.leader;
        const resolvedLeaderId = returnedLeader?.id || created.primaryLeaderId;
        const patchBody: Record<string, unknown> = {};
        if (returnedLeader) {
          if (returnedLeader.name !== submittedName) {
            patchBody.name = submittedName;
          }
          if (returnedLeader.avatar !== submittedAvatar) {
            patchBody.avatar = submittedAvatar;
          }
          if (returnedLeader.role !== submittedRole) {
            patchBody.role = submittedRole;
          }
          if ((returnedLeader.defaultProjectId ?? null) !== submittedDefaultProjectId) {
            patchBody.defaultProjectId = submittedDefaultProjectId;
          }
        }
        if (resolvedLeaderId && Object.keys(patchBody).length > 0) {
          await leaderApiRequest<{ readonly leader?: LeaderProfile }>(
            `leaders/${encodeURIComponent(resolvedLeaderId)}`,
            {
              method: "PATCH",
              body: patchBody,
            },
          );
        }
        setPrimaryLeaderState({
          primaryLeaderId: created.primaryLeaderId,
          onboardingRequired: false,
        });
        completeTarget(target, created.threadId, created.primaryLeaderId);
      } catch (cause) {
        if (isLeaderApiError(cause) && cause.code === "PRIMARY_LEADER_ALREADY_EXISTS") {
          const refreshed = await fetchPrimaryLeaderState().catch(() => null);
          if (refreshed && !refreshed.onboardingRequired) {
            completeTarget(
              target,
              refreshed.leader?.pinnedThreadId ?? "",
              refreshed.primaryLeaderId ?? "",
            );
            return;
          }
        }
        setSubmitError(formatOnboardingTargetError(target, cause, lang));
        setFailedTarget(target);
        setPendingTarget(null);
        submittingRef.current = false;
      }
    },
    [chiefDraft, completeTarget, lang],
  );

  if (!active || bypassGate || onboardingRequired === false) {
    return <>{children}</>;
  }

  if (onboardingRequired === null) {
    if (checkError && !checking) {
      return (
        <main
          data-testid="chief-navigator-onboarding-error"
          className="flex h-dvh min-h-0 w-full items-center justify-center bg-background px-6 text-foreground"
        >
          <div className="flex w-full max-w-sm flex-col items-center gap-4 text-center">
            <p className="text-sm text-muted-foreground" role="alert">
              {checkError}
            </p>
            <button
              type="button"
              data-testid="chief-navigator-onboarding-retry"
              onClick={() => void runCheck()}
              className="xtwork-press inline-flex h-9 items-center gap-1.5 rounded-lg border border-border bg-background px-4 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <RotateCwIcon className="size-3.5" aria-hidden="true" />
              {isEn ? "Retry" : "重试"}
            </button>
          </div>
        </main>
      );
    }
    return (
      <div
        data-testid="chief-navigator-onboarding-loading"
        aria-busy="true"
        className="h-dvh w-full bg-background"
      />
    );
  }

  return (
    <main className="flex h-dvh min-h-0 w-full flex-col overflow-y-auto bg-background px-4 text-foreground max-[899px]:py-5 sm:px-7 min-[900px]:pt-[clamp(1.25rem,calc((100dvh-488px)*0.38),7.5rem)] min-[900px]:pb-10 lg:px-10 [@media(max-height:560px)]:py-4">
      <div className="w-full">
        <XtworkOnboardingScreen
          mode="initial"
          chiefDraft={chiefDraft}
          submitting={submitting}
          submittingLabel={describePendingTarget(pendingTarget, isEn)}
          submitError={submitError}
          retrySubmitLabel={describeRetryLabel(failedTarget, isEn)}
          onRetrySubmit={
            failedTarget
              ? () => {
                  void finalizeOnboarding(failedTarget);
                }
              : undefined
          }
          onOpenCustomize={() => setCustomizeOpen(true)}
          onOpenLegacyImport={() => setLegacyImportOpen(true)}
          onOpenChannels={() => {
            void finalizeOnboarding({ kind: "channels" });
          }}
          onPickStarter={(promptText) => {
            void finalizeOnboarding({ kind: "chief", prefillPrompt: promptText });
          }}
          onPrimaryAction={() => {
            void finalizeOnboarding({ kind: "chief" });
          }}
        />
      </div>

      <XtworkChiefPersonalizeDialog
        open={customizeOpen}
        onOpenChange={setCustomizeOpen}
        initialDraft={chiefDraft}
        selectableProjects={selectableProjects}
        onSave={(nextDraft) => {
          setChiefDraft(nextDraft);
          setCustomizeOpen(false);
        }}
      />

      <XtworkLegacyImportDialog
        open={legacyImportOpen}
        onOpenChange={setLegacyImportOpen}
        onOpenThread={(threadId) => {
          void finalizeOnboarding({ kind: "thread", threadId });
        }}
        onOpenArchived={() => {
          void finalizeOnboarding({ kind: "archived" });
        }}
      />
    </main>
  );
}
