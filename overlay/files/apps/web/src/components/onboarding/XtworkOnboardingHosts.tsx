import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_SERVER_SETTINGS, type EnvironmentId, type ModelSelection, type ThreadId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  composerDraftHasUserContent,
  type DraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironmentProviders, usePrimaryEnvironmentId } from "../../state/environments";
import { primaryServerSettingsAtom } from "../../state/server";
import {
  ensureLeaderDirectoryLoaded,
  useLeaderDirectory,
} from "../leader/leaderDirectoryStore";
import {
  emitNavigatorsChanged,
  leaderApiRequest,
  useNavigatorLang,
  type LeaderProfile,
} from "../leader/leaderTypes";
import { Dialog, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import {
  CHIEF_ROLE_PRESETS,
  XtworkChiefPersonalizeDialog,
  type ChiefProfileDraft,
} from "./XtworkChiefPersonalizeDialog";
import { XtworkLegacyImportDialog } from "./XtworkLegacyImportDialog";
import { XtworkOnboardingScreen } from "./XtworkOnboardingScreen";
import {
  clearOnboardingHandoffSend,
  closeLegacyImportModal,
  closeReopenedOnboarding,
  closeWhatsNewDrawer,
  hasPendingOnboardingAttachmentTasks,
  notifyOnboardingStagedDraft,
  notifyOnboardingNavigationFailed,
  promoteOnboardingDraftKey,
  resolveOnboardingDraftId,
  resolvePromotedOnboardingDraftId,
  scheduleOnboardingHandoffSend,
  transferOnboardingDraftToTarget,
  tryOnboardingNavigate,
  useXtworkOnboardingModal,
  waitForOnboardingAttachmentTasks,
} from "./xtworkOnboardingStore";
import { XtworkWhatsNewDrawer } from "./XtworkWhatsNewDrawer";

export function XtworkOnboardingHosts() {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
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
  const { leaders, primaryLeaderId, loaded } = useLeaderDirectory();
  const { openScratchProject, primaryScratchEnvironmentId } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const activeModal = useXtworkOnboardingModal();

  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeSaving, setCustomizeSaving] = useState(false);
  const [customizeError, setCustomizeError] = useState("");
  const [reopenedLegacyOpen, setReopenedLegacyOpen] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const [reopenedError, setReopenedError] = useState("");
  const [workspaceWaitNotice, setWorkspaceWaitNotice] = useState(false);
  const sendBusyRef = useRef(false);
  const reopenedTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const reopenedCloseReasonRef = useRef<"dismiss" | "navigate">("dismiss");
  const [effectiveEnvId, setEffectiveEnvId] = useState<EnvironmentId | null>(primaryEnvironmentId);
  const primaryEnvironmentIdRef = useRef<EnvironmentId | null>(primaryEnvironmentId);
  primaryEnvironmentIdRef.current = primaryEnvironmentId;
  const identityKey = `${primaryEnvironmentId ?? ""}:${primaryLeaderId ?? ""}`;
  const previousIdentityKeyRef = useRef(identityKey);

  useEffect(() => {
    if (primaryEnvironmentId !== null) {
      setWorkspaceWaitNotice(false);
    }
  }, [primaryEnvironmentId]);

  useLayoutEffect(() => {
    if (effectiveEnvId === primaryEnvironmentId) return;
    if (effectiveEnvId === null && primaryEnvironmentId !== null) {
      promoteOnboardingDraftKey(
        resolveOnboardingDraftId({
          mode: "reopened",
          environmentId: null,
          leaderId: primaryLeaderId,
        }),
        resolveOnboardingDraftId({
          mode: "reopened",
          environmentId: primaryEnvironmentId,
          leaderId: primaryLeaderId,
        }),
      );
    } else {
      clearOnboardingHandoffSend();
    }
    setEffectiveEnvId(primaryEnvironmentId);
  }, [effectiveEnvId, primaryEnvironmentId, primaryLeaderId]);

  useEffect(() => {
    if (previousIdentityKeyRef.current !== identityKey) {
      previousIdentityKeyRef.current = identityKey;
      clearOnboardingHandoffSend();
    }
  }, [identityKey]);

  const reopenedDraftId = useMemo(
    () =>
      resolveOnboardingDraftId({
        mode: "reopened",
        environmentId: effectiveEnvId,
        leaderId: primaryLeaderId,
      }),
    [effectiveEnvId, primaryLeaderId],
  );

  const initialDraftId = useMemo(
    () =>
      resolveOnboardingDraftId({
        mode: "initial",
        environmentId: effectiveEnvId,
      }),
    [effectiveEnvId],
  );

  const reopenedDraftIdRef = useRef<DraftId>(reopenedDraftId);
  reopenedDraftIdRef.current = reopenedDraftId;

  useEffect(() => {
    if (activeModal !== "reopen") {
      setReopenedError("");
      setWorkspaceWaitNotice(false);
      return;
    }
    reopenedCloseReasonRef.current = "dismiss";
    const store = useComposerDraftStore.getState();
    if (
      !composerDraftHasUserContent(store.getComposerDraft(reopenedDraftId)) &&
      composerDraftHasUserContent(store.getComposerDraft(initialDraftId))
    ) {
      transferOnboardingDraftToTarget(initialDraftId, reopenedDraftId);
    }
  }, [activeModal, initialDraftId, reopenedDraftId]);

  const primaryLeader = useMemo(
    () => leaders.find((item) => item.id === primaryLeaderId) ?? null,
    [leaders, primaryLeaderId],
  );

  const selectableProjects = useMemo(
    () =>
      storeProjects
        .filter(
          (project) =>
            (!primaryEnvironmentId || project.environmentId === primaryEnvironmentId) &&
            project.archivedAt === null &&
            !project.isScratch,
        )
        .map((project) => ({ id: project.id, title: project.title })),
    [primaryEnvironmentId, storeProjects],
  );

  if (!desktop) return null;

  const currentChiefDraft: ChiefProfileDraft = {
    name: primaryLeader?.name || (isEn ? "Xiaotong" : "小瞳"),
    avatar: primaryLeader?.avatar || "",
    role:
      primaryLeader?.role?.trim() ||
      (isEn ? CHIEF_ROLE_PRESETS[0]!.roleEn : CHIEF_ROLE_PRESETS[0]!.roleZh),
    defaultProjectId: primaryLeader?.defaultProjectId ?? "",
  };

  const handleOpenCustomize = () => {
    if (!loaded) ensureLeaderDirectoryLoaded();
    setCustomizeError("");
    setCustomizeOpen(true);
  };

  const handleSaveChiefPersonalization = async (draft: ChiefProfileDraft) => {
    if (!primaryLeader) {
      setCustomizeError(
        isEn
          ? "Could not load Xiaotong's settings yet. Try again shortly."
          : "暂未读取到小瞳设定，请稍后再试。",
      );
      return;
    }
    setCustomizeSaving(true);
    setCustomizeError("");
    try {
      await leaderApiRequest<{ readonly leader?: LeaderProfile }>(
        `leaders/${encodeURIComponent(primaryLeader.id)}`,
        {
          method: "PATCH",
          body: {
            name: draft.name,
            avatar: draft.avatar,
            role: draft.role,
            defaultProjectId: draft.defaultProjectId ? draft.defaultProjectId : null,
          },
        },
      );
      emitNavigatorsChanged();
      setCustomizeOpen(false);
      toastManager.add({
        type: "success",
        title: isEn ? "Settings saved" : "设定已保存",
        description: draft.name,
      });
    } catch (cause) {
      setCustomizeError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to save changes. Please retry." : "保存设定失败，请重试。",
        }),
      );
    } finally {
      setCustomizeSaving(false);
    }
  };

  const moveReopenedDraftToScratch = async (
    sourceDraftId: DraftId,
    targetEnvId: EnvironmentId,
    modelSelection?: ModelSelection | null,
  ) => {
    const scratchEnvId = primaryScratchEnvironmentId();
    if (!scratchEnvId || scratchEnvId !== targetEnvId) return null;
    const scratchProject = await openScratchProject(scratchEnvId, null);
    if (!scratchProject) return null;
    const openedDraft = await handleNewThread(
      scopeProjectRef(scratchProject.environmentId, scratchProject.id),
      { envMode: "local" },
    );
    if (!openedDraft) return null;
    const moved = transferOnboardingDraftToTarget(
      sourceDraftId,
      openedDraft.draftId,
      modelSelection,
    );
    return moved.transferred ? openedDraft : null;
  };

  const handleSendFromReopened = async (modelSelection: ModelSelection) => {
    if (sendBusyRef.current) return;
    const startedEnvId = primaryEnvironmentIdRef.current;
    if (!startedEnvId) {
      setWorkspaceWaitNotice(true);
      setReopenedError("");
      return;
    }
    const startedDraftId = resolvePromotedOnboardingDraftId(reopenedDraftIdRef.current);
    sendBusyRef.current = true;
    setSendBusy(true);
    setReopenedError("");
    setWorkspaceWaitNotice(false);
    try {
      await waitForOnboardingAttachmentTasks(startedDraftId);
      const resolvedDraftId = resolvePromotedOnboardingDraftId(startedDraftId);
      if (primaryEnvironmentIdRef.current !== startedEnvId) {
        clearOnboardingHandoffSend();
        return;
      }
      const store = useComposerDraftStore.getState();
      if (!composerDraftHasUserContent(store.getComposerDraft(resolvedDraftId))) {
        closeReopenedOnboarding(true);
        return;
      }
      if (primaryLeader?.pinnedThreadId) {
        const chiefThreadId = primaryLeader.pinnedThreadId as ThreadId;
        const chiefRef = scopeThreadRef(startedEnvId, chiefThreadId);
        const transfer = transferOnboardingDraftToTarget(
          resolvedDraftId,
          chiefRef,
          modelSelection,
        );
        if (transfer.transferred && transfer.modelSelection) {
          const navigated = await tryOnboardingNavigate(() =>
            navigate({
              to: "/$environmentId/$threadId",
              params: {
                environmentId: startedEnvId,
                threadId: chiefThreadId,
              },
            }),
          );
          if (navigated) {
            const expectedProviderEntry = providerInstanceEntriesFor(
              providersByEnvironmentRef.current.get(startedEnvId) ?? [],
              primaryServerSettingsRef.current,
              null,
            ).find((entry) => entry.instanceId === transfer.modelSelection!.instanceId);
            scheduleOnboardingHandoffSend({
              environmentId: startedEnvId,
              threadId: chiefThreadId,
              draftId: null,
              expectedPrompt: transfer.prompt,
              expectedImageIds: transfer.imageIds,
              expectedFileIds: transfer.fileIds,
              expectedModelSelection: transfer.modelSelection,
              providerEntry: expectedProviderEntry,
            });
          } else {
            clearOnboardingHandoffSend();
            notifyOnboardingNavigationFailed("chief-send", isEn);
          }
          reopenedCloseReasonRef.current = "navigate";
          closeReopenedOnboarding(false);
          return;
        }
      }

      const movedScratch = await moveReopenedDraftToScratch(
        resolvedDraftId,
        startedEnvId,
        modelSelection,
      );
      if (movedScratch) {
        reopenedCloseReasonRef.current = "navigate";
        closeReopenedOnboarding(false);
        toastManager.add({
          type: "info",
          title: isEn
            ? "Moved to a new draft to protect your existing Chief draft"
            : "已移至新无项目草稿，原总主管草稿已保留",
          description: isEn
            ? "Both drafts are kept and nothing was sent automatically."
            : "双方草稿均已完整保留且未自动发送，确认后可手动发送。",
        });
        return;
      }
      setReopenedError(
        isEn
          ? "Your existing Chief draft stayed intact and a new scratch draft could not be opened. Your text and attachments remain here and were not sent."
          : "原有总主管草稿已保留，临时工作区未能打开。当前草稿与附件仍保留在这里，未自动发送。",
      );
    } finally {
      sendBusyRef.current = false;
      setSendBusy(false);
    }
  };

  const handleCloseReopened = async () => {
    if (sendBusyRef.current) return;
    sendBusyRef.current = true;
    setSendBusy(true);
    try {
      await waitForOnboardingAttachmentTasks(resolvePromotedOnboardingDraftId(reopenedDraftIdRef.current));
      closeReopenedOnboarding(true);
    } finally {
      sendBusyRef.current = false;
      setSendBusy(false);
    }
  };

  const handleOpenChannelsFromReopened = async () => {
    if (sendBusyRef.current) return;
    const startedDraftId = resolvePromotedOnboardingDraftId(reopenedDraftIdRef.current);
    const startedEnvId = primaryEnvironmentIdRef.current;
    const hasDraftOrPending =
      composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(startedDraftId)) ||
      hasPendingOnboardingAttachmentTasks(startedDraftId);
    if (!startedEnvId && hasDraftOrPending) {
      setWorkspaceWaitNotice(true);
      setReopenedError("");
      return;
    }
    sendBusyRef.current = true;
    setSendBusy(true);
    setWorkspaceWaitNotice(false);
    try {
      await waitForOnboardingAttachmentTasks(startedDraftId);
      const resolvedDraftId = resolvePromotedOnboardingDraftId(startedDraftId);
      const store = useComposerDraftStore.getState();
      let draftStagedInReopen = false;
      if (
        startedEnvId &&
        primaryEnvironmentIdRef.current === startedEnvId &&
        composerDraftHasUserContent(store.getComposerDraft(resolvedDraftId))
      ) {
        let movedToChief = false;
        if (primaryLeader?.pinnedThreadId) {
          const chiefRef = scopeThreadRef(
            startedEnvId,
            primaryLeader.pinnedThreadId as ThreadId,
          );
          movedToChief = transferOnboardingDraftToTarget(resolvedDraftId, chiefRef).transferred;
        }
        if (!movedToChief) {
          const movedScratch = await moveReopenedDraftToScratch(resolvedDraftId, startedEnvId, null);
          draftStagedInReopen = movedScratch === null;
        }
      }
      reopenedCloseReasonRef.current = "navigate";
      closeReopenedOnboarding(false);
      if (draftStagedInReopen) {
        notifyOnboardingStagedDraft(isEn);
      }
      const navigated = await tryOnboardingNavigate(() => navigate({ to: "/settings/channels" }));
      if (!navigated) notifyOnboardingNavigationFailed("channels", isEn);
    } finally {
      sendBusyRef.current = false;
      setSendBusy(false);
    }
  };

  const handleOpenImportedThread = async (threadId: string) => {
    const envId = primaryEnvironmentIdRef.current;
    if (reopenedLegacyOpen) {
      await waitForOnboardingAttachmentTasks(resolvePromotedOnboardingDraftId(reopenedDraftIdRef.current));
    }
    setReopenedLegacyOpen(false);
    reopenedCloseReasonRef.current = "navigate";
    closeReopenedOnboarding(false);
    closeLegacyImportModal(false);
    const navigated = envId
      ? await tryOnboardingNavigate(() =>
          navigate({
            to: "/$environmentId/$threadId",
            params: {
              environmentId: envId,
              threadId,
            },
          }),
        )
      : false;
    if (!navigated) notifyOnboardingNavigationFailed("thread", isEn);
  };

  const handleOpenArchived = async () => {
    if (reopenedLegacyOpen) {
      await waitForOnboardingAttachmentTasks(resolvePromotedOnboardingDraftId(reopenedDraftIdRef.current));
    }
    setReopenedLegacyOpen(false);
    reopenedCloseReasonRef.current = "navigate";
    closeReopenedOnboarding(false);
    closeLegacyImportModal(false);
    const navigated = await tryOnboardingNavigate(() => navigate({ to: "/settings/archived" }));
    if (!navigated) notifyOnboardingNavigationFailed("archived", isEn);
  };

  return (
    <>
      <Dialog
        open={activeModal === "reopen"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            if (customizeOpen || reopenedLegacyOpen || sendBusyRef.current) return;
            void handleCloseReopened();
          }
        }}
      >
        <DialogPopup
          data-testid="reopened-onboarding-dialog"
          className="flex h-[calc(100dvh-1.5rem)] max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-6xl flex-col overflow-hidden p-0"
          showCloseButton={false}
          finalFocus={() => (reopenedCloseReasonRef.current === "navigate" ? false : true)}
        >
          <DialogTitle className="sr-only">
            {isEn ? "Welcome back to Xiaotong" : "小瞳上手引导"}
          </DialogTitle>
          <DialogPanel className="min-h-0 flex-1 overflow-y-auto p-0">
            <XtworkOnboardingScreen
              mode="reopened"
              draftId={reopenedDraftId}
              chiefDraft={currentChiefDraft}
              submitting={sendBusy}
              statusNotice={
                workspaceWaitNotice
                  ? isEn
                    ? "Connecting to workspace. Your draft is kept. Try again once ready."
                    : "正在连接工作区，就绪后再试。输入内容已保留。"
                  : ""
              }
              submitError={reopenedError}
              textareaRef={reopenedTextareaRef}
              onOpenCustomize={handleOpenCustomize}
              onOpenLegacyImport={() => setReopenedLegacyOpen(true)}
              onOpenChannels={() => {
                void handleOpenChannelsFromReopened();
              }}
              onSendDraft={(selection) => {
                void handleSendFromReopened(selection);
              }}
              onPrimaryAction={() => {
                void handleCloseReopened();
              }}
            />
          </DialogPanel>
        </DialogPopup>
      </Dialog>

      <XtworkChiefPersonalizeDialog
        open={customizeOpen}
        onOpenChange={(nextOpen) => {
          setCustomizeOpen(nextOpen);
          if (!nextOpen) setCustomizeError("");
        }}
        initialDraft={currentChiefDraft}
        selectableProjects={selectableProjects}
        saving={customizeSaving}
        error={customizeError}
        onSave={handleSaveChiefPersonalization}
      />

      <XtworkWhatsNewDrawer
        open={activeModal === "whatsnew"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) closeWhatsNewDrawer(true);
        }}
      />

      <XtworkLegacyImportDialog
        open={reopenedLegacyOpen || activeModal === "legacy"}
        onOpenChange={(nextOpen) => {
          if (nextOpen) return;
          if (reopenedLegacyOpen) setReopenedLegacyOpen(false);
          else closeLegacyImportModal(true);
        }}
        onOpenThread={(threadId) => {
          void handleOpenImportedThread(threadId);
        }}
        onOpenArchived={() => {
          void handleOpenArchived();
        }}
        returnFocusRef={reopenedLegacyOpen ? reopenedTextareaRef : undefined}
      />
    </>
  );
}
