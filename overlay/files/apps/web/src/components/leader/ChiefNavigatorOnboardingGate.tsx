import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useNavigate } from "@tanstack/react-router";
import { DEFAULT_SERVER_SETTINGS, type EnvironmentId, type ModelSelection, type ThreadId } from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerSettingsAtom } from "../../state/server";
import {
  CHIEF_ROLE_PRESETS,
  XtworkChiefPersonalizeDialog,
  type ChiefProfileDraft,
} from "../onboarding/XtworkChiefPersonalizeDialog";
import { XtworkLegacyImportDialog } from "../onboarding/XtworkLegacyImportDialog";
import { XtworkOnboardingScreen } from "../onboarding/XtworkOnboardingScreen";
import {
  clearOnboardingHandoffSend,
  hasPendingOnboardingAttachmentTasks,
  notifyOnboardingStagedDraft,
  notifyOnboardingNavigationFailed,
  promoteOnboardingDraftKey,
  resolveOnboardingDraftId,
  resolvePromotedOnboardingDraftId,
  scheduleOnboardingHandoffSend,
  transferOnboardingDraftToTarget,
  tryOnboardingNavigate,
  waitForOnboardingAttachmentTasks,
  type TransferOnboardingDraftResult,
} from "../onboarding/xtworkOnboardingStore";
import type { DraftId } from "../../composerDraftStore";
import { toastManager } from "../ui/toast";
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
  | {
      readonly kind: "chief";
      readonly intent: "enter";
      readonly modelSelection?: ModelSelection | null | undefined;
    }
  | { readonly kind: "chief"; readonly intent: "send"; readonly modelSelection: ModelSelection }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "archived" };

function deferGateNotificationAfterReveal(action: () => void): void {
  if (typeof window === "undefined") return;
  window.requestAnimationFrame(() => action());
}

type FailedOnboardingTarget =
  | { readonly kind: "chief"; readonly intent: "enter" }
  | { readonly kind: "chief"; readonly intent: "send" }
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
  if (target.intent === "send") {
    return isEn ? "Preparing conversation to send…" : "正在进入对话并准备发送…";
  }
  return isEn ? "Opening workspace…" : "正在进入工作区…";
}

function describeRetryLabel(target: FailedOnboardingTarget | null, isEn: boolean): string {
  if (!target) return "";
  if (target.kind === "thread") {
    return isEn ? "Open conversation again" : "重新打开对话";
  }
  if (target.kind === "archived") {
    return isEn ? "Open archived chats again" : "重新打开已归档对话";
  }
  if (target.intent === "send") {
    return isEn ? "Retry sending" : "重试发送";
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
      : "旧版对话已导入，暂时未能打开，无需重新导入。";
  }
  if (target.kind === "archived") {
    return isEn
      ? "Legacy chats are imported, but archived chats couldn't open yet. No need to re-import."
      : "旧版对话已导入，暂时未能打开已归档列表，无需重新导入。";
  }
  if (target.intent === "send") {
    return isEn
      ? "Couldn't open the conversation yet. Your draft and attachments are kept and were not sent."
      : "暂时未能进入对话，正文与附件已完整保留，未发送。";
  }
  return formatXtworkError(cause, {
    lang,
    draftPreserved: true,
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
  const providersByEnvironment = useEnvironmentProviders();
  const primaryServerSettings = useAtomValue(primaryServerSettingsAtom) ?? DEFAULT_SERVER_SETTINGS;
  const providersByEnvironmentRef = useRef(providersByEnvironment);
  providersByEnvironmentRef.current = providersByEnvironment;
  const primaryServerSettingsRef = useRef(primaryServerSettings);
  primaryServerSettingsRef.current = primaryServerSettings;
  const storeProjects = useProjects();
  const { onboardingRequired } = useLeaderDirectory();
  useLayoutEffect(() => {
    if (active && onboardingRequired !== null) {
      window.dispatchEvent(new CustomEvent("xtwork:onboarding", { detail: onboardingRequired }));
    }
  }, [active, onboardingRequired]);
  const { openScratchProject, primaryScratchEnvironmentId } = useScratchProject();
  const handleNewThread = useNewThreadHandler();

  const [effectiveEnvId, setEffectiveEnvId] = useState<EnvironmentId | null>(primaryEnvironmentId);

  useLayoutEffect(() => {
    if (effectiveEnvId === primaryEnvironmentId) return;
    if (effectiveEnvId === null && primaryEnvironmentId !== null) {
      promoteOnboardingDraftKey(
        resolveOnboardingDraftId({ mode: "initial", environmentId: null }),
        resolveOnboardingDraftId({ mode: "initial", environmentId: primaryEnvironmentId }),
      );
    } else {
      clearOnboardingHandoffSend();
    }
    setEffectiveEnvId(primaryEnvironmentId);
  }, [effectiveEnvId, primaryEnvironmentId]);

  const onboardingDraftId = useMemo(
    () =>
      resolveOnboardingDraftId({
        mode: "initial",
        environmentId: effectiveEnvId,
      }),
    [effectiveEnvId],
  );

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
  const [roleEdited, setRoleEdited] = useState(false);
  const [legacyImportOpen, setLegacyImportOpen] = useState(false);
  const [pendingTarget, setPendingTarget] = useState<PostOnboardingTarget | null>(null);
  const [failedTarget, setFailedTarget] = useState<FailedOnboardingTarget | null>(null);
  const [submitError, setSubmitError] = useState("");
  const [workspaceWaitNotice, setWorkspaceWaitNotice] = useState<"empty" | "draft" | null>(null);
  const [syncingExternalExit, setSyncingExternalExit] = useState(false);

  const submitting = pendingTarget !== null;
  const submittingRef = useRef(false);
  const syncingExternalExitRef = useRef(false);
  const clientRequestIdRef = useRef<string>(createClientRequestId("chief-primary"));
  const checkControllerRef = useRef<AbortController | null>(null);
  const onboardingTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const primaryEnvironmentIdRef = useRef<EnvironmentId | null>(primaryEnvironmentId);
  primaryEnvironmentIdRef.current = primaryEnvironmentId;
  const onboardingDraftIdRef = useRef<DraftId>(onboardingDraftId);
  onboardingDraftIdRef.current = onboardingDraftId;

  useEffect(() => {
    if (primaryEnvironmentId !== null) {
      setWorkspaceWaitNotice(null);
    }
  }, [primaryEnvironmentId]);

  const notifyStagedDraftRecovery = useCallback(() => {
    notifyOnboardingStagedDraft(isEn);
  }, [isEn]);

  const preserveOnboardingDraft = useCallback(
    async (
      targetEnvId: EnvironmentId,
      sourceDraftId: DraftId,
      threadId: string,
      primaryLeaderId: string,
      explicitModelSelection?: ModelSelection | null,
    ): Promise<
      | { readonly kind: "empty" }
      | { readonly kind: "chief"; readonly transfer: TransferOnboardingDraftResult }
      | { readonly kind: "scratch"; readonly transfer: TransferOnboardingDraftResult }
      | { readonly kind: "staged-in-reopen"; readonly transfer: TransferOnboardingDraftResult }
      | { readonly kind: "kept-in-onboarding" }
    > => {
      await waitForOnboardingAttachmentTasks(sourceDraftId);
      const resolvedSourceId = resolvePromotedOnboardingDraftId(sourceDraftId);
      const store = useComposerDraftStore.getState();
      if (!composerDraftHasUserContent(store.getComposerDraft(resolvedSourceId))) {
        return { kind: "empty" };
      }
      if (threadId) {
        const chiefRef = scopeThreadRef(targetEnvId, threadId as ThreadId);
        const movedToChief = transferOnboardingDraftToTarget(
          resolvedSourceId,
          chiefRef,
          explicitModelSelection,
        );
        if (movedToChief.transferred) {
          return { kind: "chief", transfer: movedToChief };
        }
      }
      const scratchEnvId = primaryScratchEnvironmentId();
      if (scratchEnvId && scratchEnvId === targetEnvId) {
        const scratchProject = await openScratchProject(scratchEnvId, null).catch(() => null);
        if (scratchProject) {
          const openedDraft = await handleNewThread(
            scopeProjectRef(scratchProject.environmentId, scratchProject.id),
            { envMode: "local" },
          ).catch(() => null);
          if (openedDraft) {
            const movedToScratch = transferOnboardingDraftToTarget(
              resolvedSourceId,
              openedDraft.draftId,
              explicitModelSelection,
            );
            if (movedToScratch.transferred) {
              return { kind: "scratch", transfer: movedToScratch };
            }
          }
        }
      }
      const reopenedDraftId = resolveOnboardingDraftId({
        mode: "reopened",
        environmentId: targetEnvId,
        leaderId: primaryLeaderId || null,
      });
      const movedToReopen = transferOnboardingDraftToTarget(
        resolvedSourceId,
        reopenedDraftId,
        explicitModelSelection,
      );
      if (movedToReopen.transferred) {
        return { kind: "staged-in-reopen", transfer: movedToReopen };
      }
      return { kind: "kept-in-onboarding" };
    },
    [
      handleNewThread,
      openScratchProject,
      primaryScratchEnvironmentId,
    ],
  );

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
      if (
        submittingRef.current ||
        syncingExternalExitRef.current ||
        readLeaderDirectorySnapshot().onboardingRequired !== true
      ) {
        return;
      }
      clearOnboardingHandoffSend();
      syncingExternalExitRef.current = true;
      setSyncingExternalExit(true);
      void fetchPrimaryLeaderState()
        .then(async (refreshed) => {
          const currentEnvId = primaryEnvironmentIdRef.current;
          if (
            currentEnvId &&
            refreshed &&
            !refreshed.onboardingRequired &&
            refreshed.leader?.pinnedThreadId
          ) {
            const preserved = await preserveOnboardingDraft(
              currentEnvId,
              resolvePromotedOnboardingDraftId(onboardingDraftIdRef.current),
              refreshed.leader.pinnedThreadId,
              refreshed.primaryLeaderId ?? "",
            );
            if (preserved.kind === "staged-in-reopen" || preserved.kind === "kept-in-onboarding") {
              notifyStagedDraftRecovery();
            }
            if (preserved.kind !== "scratch") {
              await navigate({
                to: "/$environmentId/$threadId",
                params: {
                  environmentId: currentEnvId,
                  threadId: refreshed.leader.pinnedThreadId,
                },
                replace: true,
              }).catch(() => undefined);
            }
          }
        })
        .catch(() => undefined)
        .finally(() => {
          syncingExternalExitRef.current = false;
          setSyncingExternalExit(false);
        });
    };
    window.addEventListener("xtwork:leaders-changed", onChanged);
    return () => {
      window.removeEventListener("xtwork:leaders-changed", onChanged);
    };
  }, [active, navigate, notifyStagedDraftRecovery, onboardingRequired, preserveOnboardingDraft]);

  const completeTarget = useCallback(
    async (
      target: PostOnboardingTarget,
      threadId: string,
      primaryLeaderId: string,
      options: {
        readonly targetEnvId: EnvironmentId;
        readonly sourceDraftId: DraftId;
        readonly conflictRecovered: boolean;
        readonly onReadyToReveal?: (() => void) | undefined;
      },
    ) => {
      const explicitModelSelection =
        target.kind === "chief" && target.intent === "send" ? target.modelSelection : null;
      const preserved = await preserveOnboardingDraft(
        options.targetEnvId,
        options.sourceDraftId,
        threadId,
        primaryLeaderId,
        explicitModelSelection,
      );
      const draftStagedForRecovery =
        preserved.kind === "staged-in-reopen" || preserved.kind === "kept-in-onboarding";
      if (target.kind !== "chief") {
        const navigated = await tryOnboardingNavigate(() =>
          target.kind === "archived"
            ? navigate({ to: "/settings/archived", replace: true })
            : navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId: options.targetEnvId, threadId: target.threadId },
                replace: true,
              }),
        );
        clearOnboardingHandoffSend();
        options.onReadyToReveal?.();
        emitNavigatorsChanged();
        if (draftStagedForRecovery) {
          deferGateNotificationAfterReveal(() => notifyStagedDraftRecovery());
        }
        if (!navigated) {
          deferGateNotificationAfterReveal(() =>
            notifyOnboardingNavigationFailed(target.kind, isEn, { setupCompleted: true }),
          );
        }
        return;
      }
      if (preserved.kind === "scratch") {
        options.onReadyToReveal?.();
        emitNavigatorsChanged();
        deferGateNotificationAfterReveal(() => {
          if (target.intent === "send") {
            toastManager.add({
              type: "info",
              title: isEn
                ? "Moved to a new draft to protect your existing Chief draft"
                : "已移至新无项目草稿，原总主管草稿已保留",
              description: isEn
                ? "Both drafts are kept and nothing was sent automatically."
                : "双方草稿均已完整保留且未自动发送，确认后可手动发送。",
            });
          } else {
            toastManager.add({
              type: "info",
              title: isEn
                ? "Draft moved to a new scratch conversation"
                : "已保留草稿并移至新无项目对话",
              description: isEn
                ? "Your existing Chief draft stayed untouched."
                : "原有总主管草稿未被覆盖。",
            });
          }
        });
        return;
      }

      const navigated =
        onCompleted || !threadId
          ? true
          : await tryOnboardingNavigate(() =>
              navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId: options.targetEnvId, threadId },
                replace: true,
              }),
            );
      if (!navigated) {
        clearOnboardingHandoffSend();
      } else if (
        target.intent === "send" &&
        !draftStagedForRecovery &&
        !options.conflictRecovered &&
        preserved.kind === "chief" &&
        preserved.transfer.modelSelection &&
        threadId
      ) {
        const expectedProviderEntry = providerInstanceEntriesFor(
          providersByEnvironmentRef.current.get(options.targetEnvId) ?? [],
          primaryServerSettingsRef.current,
          null,
        ).find((entry) => entry.instanceId === preserved.transfer.modelSelection!.instanceId);
        scheduleOnboardingHandoffSend({
          environmentId: options.targetEnvId,
          threadId: threadId as ThreadId,
          draftId: null,
          expectedPrompt: preserved.transfer.prompt,
          expectedImageIds: preserved.transfer.imageIds,
          expectedFileIds: preserved.transfer.fileIds,
          expectedModelSelection: preserved.transfer.modelSelection,
          providerEntry: expectedProviderEntry,
        });
      }
      if (draftStagedForRecovery) {
        deferGateNotificationAfterReveal(() => notifyStagedDraftRecovery());
      } else if (!navigated) {
        deferGateNotificationAfterReveal(() =>
          notifyOnboardingNavigationFailed(
            target.intent === "send" && preserved.kind === "chief" ? "chief-send" : "chief-enter",
            isEn,
            { setupCompleted: true },
          ),
        );
      } else if (target.intent === "send" && options.conflictRecovered) {
        deferGateNotificationAfterReveal(() => {
          toastManager.add({
            type: "info",
            title: isEn ? "Draft kept without sending" : "已保留草稿，未自动发送",
            description: isEn
              ? "Another window already finished setup. Review and send manually."
              : "另一个窗口已完成初始化，双方草稿已保留且未自动发送。",
          });
        });
      }
      options.onReadyToReveal?.();
      emitNavigatorsChanged();
      if (onCompleted && primaryLeaderId && threadId) {
        onCompleted({
          environmentId: options.targetEnvId,
          threadId,
          primaryLeaderId,
        });
      }
    },
    [
      isEn,
      navigate,
      notifyStagedDraftRecovery,
      onCompleted,
      preserveOnboardingDraft,
    ],
  );

  const finalizeOnboarding = useCallback(
    async (target: PostOnboardingTarget) => {
      const trimmedName = chiefDraft.name.trim();
      if (!trimmedName || submittingRef.current) return;
      const startedEnvId = primaryEnvironmentIdRef.current;
      if (!startedEnvId) {
        const currentDraftId = resolvePromotedOnboardingDraftId(onboardingDraftIdRef.current);
        const hasDraftOrPending =
          composerDraftHasUserContent(
            useComposerDraftStore.getState().getComposerDraft(currentDraftId),
          ) || hasPendingOnboardingAttachmentTasks(currentDraftId);
        setWorkspaceWaitNotice(hasDraftOrPending ? "draft" : "empty");
        setSubmitError("");
        setFailedTarget(null);
        return;
      }
      const startedDraftId = resolvePromotedOnboardingDraftId(onboardingDraftIdRef.current);
      submittingRef.current = true;
      setPendingTarget(target);
      setFailedTarget(null);
      setSubmitError("");
      setWorkspaceWaitNotice(null);
      const submittedName = trimmedName;
      const submittedAvatar = chiefDraft.avatar.trim();
      const submittedRole = chiefDraft.role.trim();
      const submittedDefaultProjectId = chiefDraft.defaultProjectId
        ? chiefDraft.defaultProjectId
        : null;
      try {
        await waitForOnboardingAttachmentTasks(startedDraftId);
        const submittedModelSelection =
          target.kind === "chief" ? (target.modelSelection ?? null) : null;
        const created = await leaderApiRequest<CreatePrimaryLeaderResponse>("leaders/primary", {
          method: "POST",
          body: {
            clientRequestId: clientRequestIdRef.current,
            name: submittedName,
            avatar: submittedAvatar,
            role: submittedRole,
            defaultProjectId: submittedDefaultProjectId,
            ...(submittedModelSelection ? { modelSelection: submittedModelSelection } : {}),
          },
        });
        if (primaryEnvironmentIdRef.current !== startedEnvId) {
          clearOnboardingHandoffSend();
          setPendingTarget(null);
          submittingRef.current = false;
          return;
        }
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
          if (roleEdited && returnedLeader.role !== submittedRole) {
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
        if (primaryEnvironmentIdRef.current !== startedEnvId) {
          clearOnboardingHandoffSend();
          setPendingTarget(null);
          submittingRef.current = false;
          return;
        }
        await completeTarget(target, created.threadId, created.primaryLeaderId, {
          targetEnvId: startedEnvId,
          sourceDraftId: startedDraftId,
          conflictRecovered: false,
          onReadyToReveal: () => {
            setPrimaryLeaderState({
              primaryLeaderId: created.primaryLeaderId,
              onboardingRequired: false,
            });
          },
        });
        setPendingTarget(null);
        submittingRef.current = false;
      } catch (cause) {
        if (isLeaderApiError(cause) && cause.code === "PRIMARY_LEADER_ALREADY_EXISTS") {
          const refreshed = await fetchPrimaryLeaderState().catch(() => null);
          if (refreshed && !refreshed.onboardingRequired && primaryEnvironmentIdRef.current === startedEnvId) {
            await completeTarget(
              target,
              refreshed.leader?.pinnedThreadId ?? "",
              refreshed.primaryLeaderId ?? "",
              {
                targetEnvId: startedEnvId,
                sourceDraftId: startedDraftId,
                conflictRecovered: true,
              },
            );
            setPendingTarget(null);
            submittingRef.current = false;
            return;
          }
          if (primaryEnvironmentIdRef.current !== startedEnvId) {
            clearOnboardingHandoffSend();
            setPendingTarget(null);
            submittingRef.current = false;
            return;
          }
        }
        setSubmitError(formatOnboardingTargetError(target, cause, lang));
        setFailedTarget(
          target.kind === "chief" && target.intent === "send"
            ? { kind: "chief", intent: "send" }
            : target,
        );
        setPendingTarget(null);
        submittingRef.current = false;
      }
    },
    [chiefDraft, completeTarget, lang, roleEdited],
  );

  const workspaceWaitMessage =
    workspaceWaitNotice === "draft"
      ? isEn
        ? "Connecting to workspace. Your draft is kept. Try again once ready."
        : "正在连接工作区，就绪后再试。输入内容已保留。"
      : workspaceWaitNotice === "empty"
        ? isEn
          ? "Connecting to workspace. Try again once ready."
          : "正在连接工作区，就绪后再试。"
        : "";

  if (!active || bypassGate || (onboardingRequired === false && !submitting && !syncingExternalExit)) {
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
        data-xtwork-startup-pending=""
        aria-busy="true"
        role="status"
        aria-label={isEn ? "Checking workspace" : "正在检查工作区"}
        className="drag-region h-dvh w-full bg-background"
      />
    );
  }

  return (
    <div className="h-dvh min-h-0 w-full overflow-y-auto">
      <XtworkOnboardingScreen
        mode="initial"
        draftId={onboardingDraftId}
        chiefDraft={chiefDraft}
        submitting={submitting}
        submittingLabel={describePendingTarget(pendingTarget, isEn)}
        statusNotice={workspaceWaitMessage}
        submitError={submitError}
        retrySubmitLabel={describeRetryLabel(failedTarget, isEn)}
        retrySubmitMode={
          failedTarget?.kind === "chief" && failedTarget.intent === "send" ? "send" : "target"
        }
        textareaRef={onboardingTextareaRef}
        onRetrySubmit={
          failedTarget && !(failedTarget.kind === "chief" && failedTarget.intent === "send")
            ? () => {
                void finalizeOnboarding(failedTarget);
              }
            : undefined
        }
        onOpenCustomize={() => setCustomizeOpen(true)}
        onOpenLegacyImport={() => setLegacyImportOpen(true)}
        onSendDraft={(modelSelection) => {
          void finalizeOnboarding({ kind: "chief", intent: "send", modelSelection });
        }}
        onPrimaryAction={(modelSelection) => {
          void finalizeOnboarding({
            kind: "chief",
            intent: "enter",
            ...(modelSelection ? { modelSelection } : {}),
          });
        }}
      />

      <XtworkChiefPersonalizeDialog
        open={customizeOpen}
        onOpenChange={setCustomizeOpen}
        initialDraft={chiefDraft}
        selectableProjects={selectableProjects}
        onSave={(nextDraft) => {
          if (nextDraft.role.trim() !== chiefDraft.role.trim()) {
            setRoleEdited(true);
          }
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
        returnFocusRef={onboardingTextareaRef}
      />
    </div>
  );
}
