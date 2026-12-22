import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import {
  composerDraftHasUserContent,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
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
import { Dialog, DialogPanel, DialogPopup } from "../ui/dialog";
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
  closeLegacyImportModal,
  closeReopenedOnboarding,
  closeWhatsNewDrawer,
  useXtworkOnboardingModal,
} from "./xtworkOnboardingStore";
import { XtworkWhatsNewDrawer } from "./XtworkWhatsNewDrawer";

export function XtworkOnboardingHosts() {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const storeProjects = useProjects();
  const { leaders, primaryLeaderId, loaded } = useLeaderDirectory();
  const { openScratchProject, primaryScratchEnvironmentId } = useScratchProject();
  const handleNewThread = useNewThreadHandler();
  const activeModal = useXtworkOnboardingModal();

  const [customizeOpen, setCustomizeOpen] = useState(false);
  const [customizeSaving, setCustomizeSaving] = useState(false);
  const [customizeError, setCustomizeError] = useState("");
  const [reopenedLegacyOpen, setReopenedLegacyOpen] = useState(false);
  const [starterBusy, setStarterBusy] = useState(false);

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
        isEn ? "Could not find your Chief Navigator yet. Try again shortly." : "暂未读取到总主管资料，请稍后再试。",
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
        title: isEn ? "Chief Navigator updated" : "总主管设定已保存",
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

  const handlePickStarterFromReopened = async (promptText: string) => {
    if (starterBusy) return;
    setStarterBusy(true);
    try {
      const store = useComposerDraftStore.getState();
      if (primaryEnvironmentId && primaryLeader?.pinnedThreadId) {
        const chiefRef = scopeThreadRef(primaryEnvironmentId, primaryLeader.pinnedThreadId as ThreadId);
        const existingChiefDraft = store.getComposerDraft(chiefRef);
        if (!composerDraftHasUserContent(existingChiefDraft)) {
          store.setPrompt(chiefRef, promptText);
          closeReopenedOnboarding(false);
          await navigate({
            to: "/$environmentId/$threadId",
            params: {
              environmentId: primaryEnvironmentId,
              threadId: primaryLeader.pinnedThreadId,
            },
          });
          toastManager.add({
            type: "info",
            title: isEn ? "Example filled into draft" : "已填入可编辑草稿",
            description: isEn
              ? "Review or edit before sending — nothing was sent automatically."
              : "请确认或修改后再发送，未自动发出。",
          });
          return;
        }
      }

      const scratchEnvId = primaryScratchEnvironmentId() ?? primaryEnvironmentId;
      if (scratchEnvId) {
        const scratchProject = await openScratchProject(scratchEnvId);
        if (scratchProject) {
          const openedDraft = await handleNewThread(
            scopeProjectRef(scratchProject.environmentId, scratchProject.id),
            { envMode: "local" },
          );
          if (openedDraft) {
            store.setPrompt(openedDraft.draftId, promptText);
            closeReopenedOnboarding(false);
            toastManager.add({
              type: "info",
              title: isEn
                ? "Filled into a new draft to keep existing drafts safe"
                : "已在新建无项目草稿填入示例",
              description: isEn
                ? "Your Chief Navigator draft was preserved untouched. Nothing was auto-sent."
                : "原有总主管草稿完整保留，未覆盖也未自动发送。",
            });
            return;
          }
        }
      }
      closeReopenedOnboarding(true);
    } finally {
      setStarterBusy(false);
    }
  };

  const handleOpenImportedThread = (threadId: string) => {
    setReopenedLegacyOpen(false);
    closeReopenedOnboarding(false);
    closeLegacyImportModal(false);
    if (primaryEnvironmentId) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: primaryEnvironmentId,
          threadId,
        },
      });
    }
  };

  const handleOpenArchived = () => {
    setReopenedLegacyOpen(false);
    closeReopenedOnboarding(false);
    closeLegacyImportModal(false);
    void navigate({ to: "/settings/archived" });
  };

  return (
    <>
      <Dialog
        open={activeModal === "reopen"}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            if (customizeOpen || reopenedLegacyOpen) return;
            closeReopenedOnboarding(true);
          }
        }}
      >
        <DialogPopup
          data-testid="reopened-onboarding-dialog"
          className="flex max-h-[calc(100dvh-1.5rem)] w-[calc(100%-1.5rem)] max-w-5xl flex-col overflow-hidden"
          showCloseButton
        >
          <DialogPanel className="min-h-0 flex-1 overflow-y-auto px-5 py-5 sm:px-7 sm:py-6">
            <XtworkOnboardingScreen
              mode="reopened"
              chiefDraft={currentChiefDraft}
              submitting={starterBusy}
              onOpenCustomize={handleOpenCustomize}
              onOpenLegacyImport={() => setReopenedLegacyOpen(true)}
              onOpenChannels={() => {
                closeReopenedOnboarding(false);
                void navigate({ to: "/settings/channels" });
              }}
              onPickStarter={(text) => void handlePickStarterFromReopened(text)}
              onPrimaryAction={() => closeReopenedOnboarding(true)}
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
        onOpenThread={handleOpenImportedThread}
        onOpenArchived={handleOpenArchived}
      />
    </>
  );
}
