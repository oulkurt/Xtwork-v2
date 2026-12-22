import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import { DicesIcon, Loader2Icon, RefreshCwIcon, RotateCwIcon, SparklesIcon } from "lucide-react";
import { useProjects } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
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
import {
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
} from "./navigatorAvatarModel";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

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

const CHIEF_ROLE_PRESETS = [
  {
    id: "chief",
    labelZh: "总协调",
    labelEn: "Chief Coordinator",
    roleZh: "帮我安排工作、跟进进度、汇总结果",
    roleEn: "Help me plan work, track progress, and summarize results",
  },
  {
    id: "engineering",
    labelZh: "研发主管",
    labelEn: "Engineering Lead",
    roleZh: "帮我拆解研发任务、跟进代码与测试进展、汇总结论",
    roleEn: "Break down engineering tasks, track code and test progress, and summarize outcomes",
  },
  {
    id: "assistant",
    labelZh: "日常助理",
    labelEn: "Daily Assistant",
    roleZh: "帮我安排日常工作、整理待办与资料、及时提醒关键决策",
    roleEn: "Organize daily work, maintain todos and notes, and surface key decisions promptly",
  },
] as const;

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
  const [avatar, setAvatar] = useState(() => pickRandomNavigatorAvatar().encoded);
  const [avatarPopKey, setAvatarPopKey] = useState(0);
  const [name, setName] = useState(() => (isEn ? "Xiaotong" : "小瞳"));
  const [role, setRole] = useState<string>(() =>
    isEn ? CHIEF_ROLE_PRESETS[0].roleEn : CHIEF_ROLE_PRESETS[0].roleZh,
  );
  const [defaultProjectId, setDefaultProjectId] = useState<string>("");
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

  const avatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(avatar).color);

  const handleRandomizeAvatar = () => {
    const current = parseNavigatorAvatar(avatar);
    const picked = pickRandomNavigatorAvatar({
      currentAvatarId: current.avatarId,
      currentPack: current.pack,
    });
    setAvatar(picked.encoded);
    setAvatarPopKey((prev) => prev + 1);
  };

  const handleRandomizeName = () => {
    setName(
      pickRandomNavigatorName({
        lang,
        currentName: name,
      }),
    );
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    const submittedName = trimmedName;
    const submittedAvatar = avatar.trim();
    const submittedRole = role.trim();
    const submittedDefaultProjectId = defaultProjectId ? defaultProjectId : null;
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
      emitNavigatorsChanged();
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
          return;
        }
      }
      setSubmitError(
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn
            ? "Failed to create your Chief Navigator. Please try again."
            : "创建总主管失败，请重试。",
        }),
      );
      setSubmitting(false);
    }
  };

  return (
    <main
      data-testid="chief-navigator-onboarding"
      className="flex h-dvh min-h-0 w-full items-center justify-center overflow-y-auto bg-background px-6 py-10 text-foreground"
    >
      <div className="xtwork-panel-enter-fade w-full max-w-md rounded-2xl border border-border/80 bg-card/85 p-6 shadow-sm sm:p-7">
        <div className="flex flex-col items-center text-center">
          <div className="relative mb-4">
            <button
              type="button"
              data-testid="chief-onboarding-avatar-randomize"
              aria-label={isEn ? "Randomize avatar" : "随机更换头像"}
              title={isEn ? "Randomize avatar" : "随机更换头像"}
              onClick={handleRandomizeAvatar}
              className={`xtwork-press relative flex size-16 items-center justify-center rounded-2xl border border-border/80 shadow-2xs transition-colors hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                avatarLight ? "bg-foreground/[0.06] dark:bg-white/10" : "bg-background"
              }`}
            >
              <span
                key={avatarPopKey}
                className={avatarPopKey > 0 ? "xtwork-avatar-done-pop inline-flex" : "inline-flex"}
              >
                <NavigatorBotAvatar
                  avatar={avatar}
                  size={52}
                  followPointer
                  testId="chief-onboarding-avatar-preview"
                />
              </span>
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-2xs"
              >
                <RefreshCwIcon className="size-3" />
              </span>
            </button>
          </div>

          <h1 className="xtwork-cjk-heading text-lg font-semibold tracking-tight text-foreground">
            {isEn ? "Create your Chief Navigator" : "创建你的总主管"}
          </h1>
          <p className="xtwork-cjk-prose mt-1.5 text-xs leading-relaxed text-muted-foreground">
            {isEn
              ? "Your Chief Navigator breaks down goals, dispatches parallel work threads, and brings results back to one place."
              : "总主管负责帮你拆解任务、并行派发工作线程并汇总结果，随时可以继续调整。"}
          </p>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)} className="mt-6 space-y-4">
          <div className="space-y-1.5">
            <label
              htmlFor="chief-onboarding-name"
              className="block text-xs font-medium text-foreground"
            >
              {isEn ? "Name" : "名称"}
            </label>
            <div className="flex items-center gap-2">
              <input
                id="chief-onboarding-name"
                type="text"
                data-testid="chief-onboarding-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={isEn ? "Xiaotong" : "小瞳"}
                autoFocus
                required
                className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <button
                type="button"
                data-testid="chief-onboarding-name-randomize"
                aria-label={isEn ? "Randomize name" : "随机名字"}
                title={isEn ? "Randomize name" : "随机名字"}
                onClick={handleRandomizeName}
                className="xtwork-press inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <DicesIcon className="size-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="chief-onboarding-role"
              className="block text-xs font-medium text-foreground"
            >
              {isEn ? "Responsibilities" : "职责"}
            </label>
            <textarea
              id="chief-onboarding-role"
              data-testid="chief-onboarding-role"
              rows={2}
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder={
                isEn
                  ? "Help me plan work, track progress, and summarize results"
                  : "帮我安排工作、跟进进度、汇总结果"
              }
              className="w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex flex-wrap gap-1.5 pt-0.5">
              {CHIEF_ROLE_PRESETS.map((preset) => {
                const presetText = isEn ? preset.roleEn : preset.roleZh;
                const activePreset = role.trim() === presetText;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`chief-onboarding-preset-${preset.id}`}
                    aria-pressed={activePreset}
                    onClick={() => setRole(presetText)}
                    className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                      activePreset
                        ? "border-primary/60 bg-primary/10 font-medium text-foreground"
                        : "border-border/80 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                    }`}
                  >
                    {isEn ? preset.labelEn : preset.labelZh}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="chief-onboarding-project"
              className="block text-xs font-medium text-foreground"
            >
              {isEn ? "Default project" : "默认项目"}
            </label>
            <select
              id="chief-onboarding-project"
              data-testid="chief-onboarding-project"
              value={defaultProjectId}
              onChange={(event) => setDefaultProjectId(event.target.value)}
              className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <option value="">{isEn ? "No project" : "无项目"}</option>
              {selectableProjects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.title}
                </option>
              ))}
            </select>
          </div>

          {submitError ? (
            <p
              data-testid="chief-onboarding-error"
              role="alert"
              className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
            >
              {submitError}
            </p>
          ) : null}

          <button
            type="submit"
            data-testid="chief-onboarding-submit"
            disabled={submitting || !name.trim()}
            className="xtwork-press inline-flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-50"
          >
            {submitting ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <SparklesIcon className="size-4" aria-hidden="true" />
            )}
            {isEn ? "Start working" : "开始工作"}
          </button>
        </form>
      </div>
    </main>
  );
}
