import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { RotateCwIcon } from "lucide-react";
import { useComposerDraftStore } from "../../composerDraftStore";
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
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");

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

  const finalizeOnboarding = useCallback(
    async (target: PostOnboardingTarget) => {
      const trimmedName = chiefDraft.name.trim();
      if (!trimmedName || submitting) return;
      setSubmitting(true);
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
        if (
          target.kind === "chief" &&
          target.prefillPrompt &&
          primaryEnvironmentId &&
          created.threadId
        ) {
          useComposerDraftStore
            .getState()
            .setPrompt(
              scopeThreadRef(primaryEnvironmentId, created.threadId as ThreadId),
              target.prefillPrompt,
            );
        }
        setPrimaryLeaderState({
          primaryLeaderId: created.primaryLeaderId,
          onboardingRequired: false,
        });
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
        if (onCompleted) {
          onCompleted({
            environmentId: primaryEnvironmentId,
            threadId: created.threadId,
            primaryLeaderId: created.primaryLeaderId,
          });
        } else if (primaryEnvironmentId && created.threadId) {
          void navigate({
            to: "/$environmentId/$threadId",
            params: { environmentId: primaryEnvironmentId, threadId: created.threadId },
            replace: true,
          });
        }
      } catch (cause) {
        if (isLeaderApiError(cause) && cause.code === "PRIMARY_LEADER_ALREADY_EXISTS") {
          const refreshed = await fetchPrimaryLeaderState().catch(() => null);
          if (refreshed && !refreshed.onboardingRequired) {
            emitNavigatorsChanged();
            if (target.kind === "channels") {
              void navigate({ to: "/settings/channels", replace: true });
            } else if (target.kind === "thread" && primaryEnvironmentId) {
              void navigate({
                to: "/$environmentId/$threadId",
                params: { environmentId: primaryEnvironmentId, threadId: target.threadId },
                replace: true,
              });
            } else if (target.kind === "archived") {
              void navigate({ to: "/settings/archived", replace: true });
            }
            return;
          }
        }
        setSubmitError(
          formatXtworkError(cause, {
            lang,
            draftPreserved: true,
            fallback: isEn
              ? "Failed to initialize your Chief Navigator. Please try again."
              : "初始化总主管失败，请重试。",
          }),
        );
        setSubmitting(false);
      }
    },
    [chiefDraft, isEn, lang, navigate, onCompleted, primaryEnvironmentId, submitting],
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
          submitError={submitError}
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
