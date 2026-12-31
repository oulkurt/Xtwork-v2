import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  AlertCircleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  Clock3Icon,
  FileSearchIcon,
  HistoryIcon,
  Loader2Icon,
  RotateCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import { isPrimaryDesktopEnvironment } from "./leaderDirectoryStore";
import {
  isLeaderApiError,
  leaderRequest,
  useNavigatorLang,
  type ProactiveJobItem,
  type ProactivePendingTodoItem,
  type ProactiveThreadSnapshotResponse,
  type ProactiveTodoFactKind,
} from "./leaderTypes";
import { parseWorkCardSseChunk } from "./leaderWorkCardsStore";

export interface ProactiveThreadPanelProps {
  readonly threadId: string;
  readonly environmentId: EnvironmentId;
  readonly onOpenThread?: (environmentId: EnvironmentId, threadId: string) => void;
}

const INTERACTIVE_FACT_KINDS: ReadonlySet<ProactiveTodoFactKind> = new Set([
  "approval",
  "user_input",
  "auth_refresh",
  "dynamic_tool_call",
  "unknown_blocker",
  "explicit_question",
]);

function formatClockTime(ms: number, isEn: boolean): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(isEn ? "en-US" : "zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hasCompletionResult(job: ProactiveJobItem): boolean {
  return job.resultStatus !== null && typeof job.resultVersion === "number";
}

function normalizeUiWorkspacePath(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length <= 1) return trimmed;
  return trimmed.replace(/[\\/]+$/u, "");
}

function extractCheckConfigVersion(scope: ProactiveJobItem["scope"]): string | null {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) return null;
  const value = (scope as Record<string, unknown>).checkConfigVersion;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isClientVerifiedPass(job: ProactiveJobItem): boolean {
  if (job.resultStatus !== "passed") return false;
  if (job.staleReason === "workspace_mutated") return false;
  const evidence = job.verifiedPassEvidence;
  if (!evidence || typeof evidence !== "object") return false;
  if (evidence.verified !== true) return false;
  if (
    typeof evidence.exitCode !== "number" ||
    !Number.isInteger(evidence.exitCode) ||
    evidence.exitCode !== 0
  ) {
    return false;
  }
  if (typeof evidence.evidenceRef !== "string" || evidence.evidenceRef.trim().length === 0) {
    return false;
  }
  const rawExpectedWorkspace = job.workspaceRoot?.trim() || null;
  if (rawExpectedWorkspace !== null) {
    if (job.workspaceRootResolved === false) return false;
    const expectedWorkspace = normalizeUiWorkspacePath(
      job.workspaceCanonicalRoot?.trim() || rawExpectedWorkspace,
    );
    const evidenceWorkspace = normalizeUiWorkspacePath(evidence.workspaceRoot);
    if (!evidenceWorkspace || evidenceWorkspace !== expectedWorkspace) return false;
  }
  const expectedSnapshot = job.workspaceSnapshotVersion?.trim() || null;
  if (expectedSnapshot !== null) {
    const evidenceSnapshot =
      typeof evidence.snapshotVersion === "string" ? evidence.snapshotVersion.trim() : "";
    if (!evidenceSnapshot || evidenceSnapshot !== expectedSnapshot) return false;
  }
  const expectedCheckConfigVersion = extractCheckConfigVersion(job.scope);
  if (expectedCheckConfigVersion !== null) {
    const evidenceCheckConfigVersion =
      typeof evidence.checkConfigVersion === "string" ? evidence.checkConfigVersion.trim() : "";
    if (!evidenceCheckConfigVersion || evidenceCheckConfigVersion !== expectedCheckConfigVersion) {
      return false;
    }
  }
  return true;
}

function isHeartbeatSseFrame(frame: { readonly event: string; readonly data: string }): boolean {
  if (frame.event.trim().toLowerCase() === "heartbeat") return true;
  const trimmed = frame.data.trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed) as { readonly type?: unknown } | null;
    return parsed !== null && typeof parsed === "object" && parsed.type === "heartbeat";
  } catch {
    return false;
  }
}

export function ProactiveThreadPanel({ threadId, environmentId, onOpenThread }: ProactiveThreadPanelProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const isPrimaryDesktop = isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const navigate = useNavigate();
  const [jobs, setJobs] = useState<readonly ProactiveJobItem[]>([]);
  const [pendingTodos, setPendingTodos] = useState<readonly ProactivePendingTodoItem[]>([]);
  const [loadError, setLoadError] = useState("");
  const [loadDegraded, setLoadDegraded] = useState(false);
  const [ackError, setAckError] = useState("");
  const [ackBusyKeys, setAckBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [revealedKeys, setRevealedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [streamDisconnected, setStreamDisconnected] = useState(false);
  const [streamReconnectSeq, setStreamReconnectSeq] = useState(0);
  const [expandedEvidenceJobIds, setExpandedEvidenceJobIds] = useState<ReadonlySet<string>>(() => new Set());
  const reloadRef = useRef<(() => void) | null>(null);
  const seenResultsRef = useRef<Map<string, number>>(new Map());
  const initializedResultsRef = useRef(false);
  const revealedKeysRef = useRef<Set<string>>(new Set());
  const loadingRef = useRef(false);
  const queuedLoadRef = useRef(false);

  const processJobResults = useCallback((nextJobs: readonly ProactiveJobItem[]) => {
    const seen = seenResultsRef.current;
    const initialized = initializedResultsRef.current;
    const freshKeys: string[] = [];
    for (const job of nextJobs) {
      if (!hasCompletionResult(job)) continue;
      const resultVersion = job.resultVersion as number;
      const key = `${job.jobId}:${resultVersion}`;
      const prev = seen.get(job.jobId);
      if (initialized && (prev === undefined || resultVersion > prev) && !revealedKeysRef.current.has(key)) {
        freshKeys.push(key);
      }
      if (prev === undefined || resultVersion > prev) {
        seen.set(job.jobId, resultVersion);
      }
    }
    initializedResultsRef.current = true;
    if (freshKeys.length > 0) {
      for (const key of freshKeys) {
        revealedKeysRef.current.add(key);
      }
      setRevealedKeys(new Set(revealedKeysRef.current));
    }
  }, []);

  const runLoad = useCallback(
    async (signal: AbortSignal) => {
      if (loadingRef.current) {
        queuedLoadRef.current = true;
        return;
      }
      loadingRef.current = true;
      try {
        const res = await leaderRequest<ProactiveThreadSnapshotResponse>(
          `threads/${encodeURIComponent(threadId)}/proactive`,
          undefined,
          signal,
        );
        if (signal.aborted) return;
        const nextJobs = Array.isArray(res.jobs) ? res.jobs : [];
        const nextTodos = Array.isArray(res.pendingTodos) ? res.pendingTodos : [];
        processJobResults(nextJobs);
        setJobs(nextJobs);
        setPendingTodos(nextTodos);
        setLoadError("");
        setLoadDegraded(false);
      } catch (cause) {
        if (signal.aborted) return;
        const degraded =
          isLeaderApiError(cause) &&
          (cause.degraded === true || cause.status === 503 || cause.code === "PROACTIVE_STATE_UNAVAILABLE");
        setLoadDegraded(degraded);
        setLoadError(
          formatXtworkError(cause, {
            lang,
            fallback: degraded
              ? isEn
                ? "Proactive state is temporarily unavailable."
                : "主动领航状态暂不可用，请重试。"
              : isEn
                ? "Failed to load proactive navigator state."
                : "加载主动领航状态失败。",
          }),
        );
      } finally {
        loadingRef.current = false;
        if (queuedLoadRef.current) {
          queuedLoadRef.current = false;
          void runLoad(signal);
        }
      }
    },
    [threadId, lang, isEn, processJobResults],
  );

  useEffect(() => {
    setJobs([]);
    setPendingTodos([]);
    setLoadError("");
    setLoadDegraded(false);
    setAckError("");
    setStreamDisconnected(false);
    setExpandedEvidenceJobIds(new Set());
    seenResultsRef.current = new Map();
    initializedResultsRef.current = false;
    revealedKeysRef.current = new Set();
    setRevealedKeys(new Set());
    if (!isPrimaryDesktop || !threadId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const triggerLoad = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      timer = setTimeout(() => {
        timer = undefined;
        void runLoad(controller.signal);
      }, 120);
    };

    reloadRef.current = triggerLoad;

    const onRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId?: string }>).detail;
      if (detail?.threadId && detail.threadId !== threadId) return;
      triggerLoad();
    };

    window.addEventListener("xtwork:navigator-cards-changed", onRefresh);
    window.addEventListener("xtwork:leaders-changed", onRefresh);
    triggerLoad();
    return () => {
      reloadRef.current = null;
      window.removeEventListener("xtwork:navigator-cards-changed", onRefresh);
      window.removeEventListener("xtwork:leaders-changed", onRefresh);
      controller.abort();
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [isPrimaryDesktop, threadId, runLoad]);

  useEffect(() => {
    if (!isPrimaryDesktop || !threadId) return;
    const controller = new AbortController();
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleReconnect = () => {
      if (controller.signal.aborted) return;
      setStreamDisconnected(true);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined;
        if (!controller.signal.aborted) {
          setStreamReconnectSeq((seq) => seq + 1);
        }
      }, 600);
    };

    void (async () => {
      try {
        const token = await readDesktopPrimaryBearerToken();
        if (controller.signal.aborted) return;
        const headers: Record<string, string> = {
          Accept: "text/event-stream",
        };
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
        const response = await fetch(
          `/api/xtwork/im/threads/${encodeURIComponent(threadId)}/proactive/events`,
          {
            method: "GET",
            headers,
            cache: "no-store",
            signal: controller.signal,
          },
        );
        if (controller.signal.aborted) {
          void response.body?.cancel().catch(() => undefined);
          return;
        }
        if (!response.ok || !response.body) {
          scheduleReconnect();
          return;
        }
        setStreamDisconnected(false);
        if (streamReconnectSeq > 0) {
          reloadRef.current?.();
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (controller.signal.aborted) break;
          if (done) {
            scheduleReconnect();
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseWorkCardSseChunk(buffer);
          buffer = parsed.remainder;
          const meaningful = parsed.frames.filter((frame) => !isHeartbeatSseFrame(frame));
          if (meaningful.length > 0) {
            reloadRef.current?.();
          }
        }
        void reader.cancel().catch(() => undefined);
      } catch {
        scheduleReconnect();
      }
    })();
    return () => {
      controller.abort();
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
    };
  }, [isPrimaryDesktop, threadId, streamReconnectSeq]);

  const openTargetThread = useCallback(
    (targetThreadId: string) => {
      if (!targetThreadId) return;
      if (onOpenThread) {
        onOpenThread(environmentId, targetThreadId);
      } else {
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId, threadId: targetThreadId },
        });
      }
    },
    [environmentId, navigate, onOpenThread],
  );

  const acknowledgeTodo = useCallback(
    async (todo: ProactivePendingTodoItem) => {
      if (INTERACTIVE_FACT_KINDS.has(todo.factKind)) return;
      if (ackBusyKeys.has(todo.todoKey)) return;
      setAckError("");
      setAckBusyKeys((prev) => {
        const next = new Set(prev);
        next.add(todo.todoKey);
        return next;
      });
      try {
        await leaderRequest<{ todo?: ProactivePendingTodoItem }>(
          `proactive/todos/${encodeURIComponent(todo.todoKey)}/acknowledge`,
          { expectedStateVersion: todo.stateVersion },
        );
        setPendingTodos((prev) => prev.filter((item) => item.todoKey !== todo.todoKey));
      } catch (cause) {
        setAckError(
          formatXtworkError(cause, {
            lang,
            fallback: isEn ? "Failed to acknowledge this item." : "确认失败，请重试。",
          }),
        );
        reloadRef.current?.();
      } finally {
        setAckBusyKeys((prev) => {
          const next = new Set(prev);
          next.delete(todo.todoKey);
          return next;
        });
      }
    },
    [ackBusyKeys, isEn, lang],
  );

  const toggleEvidenceDrawer = useCallback((jobId: string) => {
    setExpandedEvidenceJobIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobId)) {
        next.delete(jobId);
      } else {
        next.add(jobId);
      }
      return next;
    });
  }, []);

  if (!isPrimaryDesktop || !threadId) return null;
  if (jobs.length === 0 && pendingTodos.length === 0 && !loadError && !streamDisconnected) return null;

  const streamBanner = streamDisconnected ? (
    <div
      data-testid="proactive-stream-disconnected"
      role="alert"
      className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/35 bg-amber-500/8 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200"
    >
      <span className="min-w-0 flex-1 break-words">
        {isEn
          ? "Live updates disconnected. Reconnecting or retry to refresh."
          : "实时状态流已断开，正在重连或请点击重试。"}
      </span>
      <button
        type="button"
        data-testid="proactive-stream-retry"
        onClick={() => {
          reloadRef.current?.();
          setStreamReconnectSeq((seq) => seq + 1);
        }}
        className="xtwork-press inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-amber-500/15"
      >
        <RotateCwIcon className="size-3" aria-hidden="true" />
        {isEn ? "Retry" : "重试"}
      </button>
    </div>
  ) : null;

  const errorBanner = loadError ? (
    <div
      data-testid="proactive-thread-error"
      data-degraded={loadDegraded ? "true" : undefined}
      role="alert"
      className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive"
    >
      <span className="min-w-0 flex-1 break-words">{loadError}</span>
      <button
        type="button"
        data-testid="proactive-thread-retry"
        onClick={() => reloadRef.current?.()}
        className="xtwork-press inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium hover:bg-destructive/10"
      >
        <RotateCwIcon className="size-3" aria-hidden="true" />
        {isEn ? "Retry" : "重试"}
      </button>
    </div>
  ) : null;

  const ackBanner = ackError ? (
    <div
      data-testid="proactive-todo-error"
      role="alert"
      className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-[11px] text-destructive"
    >
      <span className="min-w-0 flex-1 break-words">{ackError}</span>
      <button
        type="button"
        aria-label={isEn ? "Dismiss error" : "关闭错误提示"}
        onClick={() => setAckError("")}
        className="xtwork-press shrink-0 rounded px-1.5 py-0.5 font-medium hover:bg-destructive/10"
      >
        ×
      </button>
    </div>
  ) : null;

  return (
    <div
      data-testid="proactive-thread-panel"
      className="mx-auto mb-1.5 w-full max-w-[var(--chat-column-max-width,48rem)] min-w-0 px-3 sm:px-5"
    >
      <div className="xtwork-floating-card min-w-0 space-y-1.5 rounded-2xl border border-border/75 bg-card/85 p-2 shadow-2xs backdrop-blur-xs">
        {errorBanner}
        {streamBanner}
        {ackBanner}

        {pendingTodos.length > 0 ? (
          <div data-testid="proactive-thread-todos" className="space-y-1.5">
            {pendingTodos.map((todo) => {
              const interactive = INTERACTIVE_FACT_KINDS.has(todo.factKind);
              const Icon = interactive ? ShieldAlertIcon : AlertCircleIcon;
              const busy = ackBusyKeys.has(todo.todoKey);
              const showOpen = !interactive && todo.sourceThreadId !== threadId;
              return (
                <div
                  key={todo.todoKey}
                  data-testid={`proactive-todo-${todo.todoKey}`}
                  data-fact-kind={todo.factKind}
                  className={`min-w-0 rounded-xl border px-3 py-2 text-xs ${
                    interactive
                      ? "border-amber-500/35 bg-amber-500/8"
                      : "border-rose-500/30 bg-rose-500/6"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      <Icon
                        className={`size-3.5 shrink-0 ${interactive ? "text-amber-600 dark:text-amber-300" : "text-rose-600 dark:text-rose-300"}`}
                        aria-hidden="true"
                      />
                      {todo.requestId && !todo.title.includes(todo.requestId) ? (
                        <span className="shrink-0 rounded bg-muted px-1 py-0.5 font-mono text-[10px] font-semibold text-foreground">
                          {todo.requestId}
                        </span>
                      ) : null}
                      {todo.priority !== "P0" ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          {todo.priority}
                        </span>
                      ) : null}
                      <span className="min-w-0 truncate font-medium text-foreground">{todo.title}</span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1">
                      {interactive ? (
                        <button
                          type="button"
                          data-testid={`proactive-todo-review-${todo.todoKey}`}
                          onClick={() => openTargetThread(todo.sourceThreadId)}
                          className="xtwork-press inline-flex items-center gap-0.5 rounded-md bg-primary px-2 py-1 text-[11px] font-medium text-primary-foreground hover:bg-primary/90"
                        >
                          {isEn ? "Review" : "前往审批"}
                          <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                        </button>
                      ) : (
                        <button
                          type="button"
                          data-testid={`proactive-todo-ack-${todo.todoKey}`}
                          disabled={busy}
                          onClick={() => void acknowledgeTodo(todo)}
                          className="xtwork-press inline-flex items-center gap-1 rounded-md border border-input bg-background px-2 py-1 text-[11px] font-medium text-foreground hover:bg-accent disabled:opacity-60"
                        >
                          {busy ? (
                            <Loader2Icon className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                          ) : null}
                          {isEn ? "Acknowledge" : "确认已知"}
                        </button>
                      )}
                      {showOpen ? (
                        <button
                          type="button"
                          data-testid={`proactive-todo-open-${todo.todoKey}`}
                          onClick={() => openTargetThread(todo.sourceThreadId)}
                          className="xtwork-press inline-flex items-center gap-0.5 rounded-md px-1.5 py-1 text-[11px] font-medium text-primary hover:bg-primary/10"
                        >
                          {isEn ? "Open" : "查看"}
                          <ArrowUpRightIcon className="size-3" aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {todo.detail ? (
                    <p className="xtwork-cjk-prose mt-1 break-words text-[11px] leading-relaxed text-muted-foreground">
                      {todo.detail}
                    </p>
                  ) : null}
                  {todo.evidenceRef ? (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                        <FileSearchIcon className="size-2.5 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 truncate">{todo.evidenceRef}</span>
                      </span>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {jobs.length > 0 ? (
          <div data-testid="proactive-thread-jobs" className="space-y-1.5">
            {jobs.map((job) => {
              const resultVersion = typeof job.resultVersion === "number" ? job.resultVersion : null;
              const revealKey = resultVersion !== null ? `${job.jobId}:${resultVersion}` : "";
              const shouldReveal = revealKey.length > 0 && revealedKeys.has(revealKey);
              const hasResult = job.resultStatus !== null;
              const verifiedPass = isClientVerifiedPass(job);
              const unverifiedPass = job.resultStatus === "passed" && !verifiedPass;
              const failed = job.resultStatus === "failed";
              const stale = job.staleReason !== null && job.staleReason !== undefined;
              const failedItems = Array.isArray(job.failedItems) ? job.failedItems : [];
              const rawEvidenceEntries = Array.isArray(job.evidenceEntries) ? job.evidenceEntries : [];
              const shownRefs = new Set<string>();
              if (verifiedPass && job.verifiedPassEvidence?.evidenceRef) {
                shownRefs.add(job.verifiedPassEvidence.evidenceRef.trim());
              }
              if (failed) {
                for (const item of failedItems) {
                  if (item.evidenceRef?.trim()) {
                    shownRefs.add(item.evidenceRef.trim());
                  }
                }
              }
              const evidenceEntries = rawEvidenceEntries.filter((entry) => {
                const ref = entry.ref.trim();
                if (!ref || shownRefs.has(ref)) return false;
                shownRefs.add(ref);
                return true;
              });
              const isOtherThread = Boolean(job.sourceThreadId && job.sourceThreadId !== threadId);
              const hasSameThreadEvidence =
                failedItems.length > 0 ||
                rawEvidenceEntries.length > 0 ||
                Boolean(job.nextAction?.detail?.trim()) ||
                Boolean(job.summary?.trim());
              const evidenceOpen = expandedEvidenceJobIds.has(job.jobId);
              const completedMs = job.completedAt ?? job.updatedAt;
              return (
                <div
                  key={job.jobId}
                  data-testid={`proactive-job-${job.jobId}`}
                  data-result-status={job.resultStatus ?? "pending"}
                  className={`min-w-0 rounded-xl border px-3 py-2 text-xs ${
                    shouldReveal ? "xtwork-ai-reveal " : ""
                  }${
                    verifiedPass
                      ? "border-emerald-500/35 bg-emerald-500/6"
                      : failed
                        ? "border-rose-500/35 bg-rose-500/6"
                        : "border-border/70 bg-background/80"
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                      {!hasResult ? (
                        <>
                          <Loader2Icon className="size-3.5 shrink-0 motion-safe:animate-spin text-primary" aria-hidden="true" />
                          <span className="shrink-0 font-medium text-primary">
                            {isEn ? "Running" : "进行中"}
                          </span>
                        </>
                      ) : verifiedPass ? (
                        <>
                          <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-300" aria-hidden="true" />
                          <span className="shrink-0 font-semibold text-emerald-700 dark:text-emerald-300">
                            {isEn ? "Passed" : "已通过"}
                          </span>
                        </>
                      ) : unverifiedPass ? (
                        <>
                          <AlertCircleIcon className="size-3.5 shrink-0 text-amber-600 dark:text-amber-300" aria-hidden="true" />
                          <span className="shrink-0 font-medium text-amber-700 dark:text-amber-300">
                            {isEn ? "Unverified" : "未核验"}
                          </span>
                        </>
                      ) : failed ? (
                        <>
                          <AlertCircleIcon className="size-3.5 shrink-0 text-rose-600 dark:text-rose-300" aria-hidden="true" />
                          <span className="shrink-0 font-semibold text-rose-700 dark:text-rose-300">
                            {isEn ? "Failed" : "失败"}
                          </span>
                        </>
                      ) : (
                        <>
                          <HistoryIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="shrink-0 font-medium text-muted-foreground">
                            {job.resultStatus === "cancelled"
                              ? isEn
                                ? "Cancelled"
                                : "已取消"
                              : job.resultStatus === "expired"
                                ? isEn
                                  ? "Expired"
                                  : "已过期"
                                : isEn
                                  ? "Unknown"
                                  : "结果未知"}
                          </span>
                        </>
                      )}
                      <span className="min-w-0 truncate font-medium text-foreground">{job.title}</span>
                    </div>
                    <span className="flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                      {stale ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-muted px-1.5 py-0.5 font-medium">
                          <Clock3Icon className="size-2.5" aria-hidden="true" />
                          {isEn ? "History" : "历史"}
                        </span>
                      ) : null}
                      {resultVersion !== null ? (
                        <span className="xtwork-tabular rounded-full bg-muted px-1.5 py-0.5 font-mono">
                          v{resultVersion}
                        </span>
                      ) : null}
                      {hasResult && completedMs ? (
                        <span className="xtwork-tabular">{formatClockTime(completedMs, isEn)}</span>
                      ) : null}
                    </span>
                  </div>

                  {verifiedPass && job.verifiedPassEvidence?.evidenceRef ? (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      <span
                        data-testid={`proactive-job-verified-evidence-${job.jobId}`}
                        className="inline-flex min-w-0 items-center gap-1 rounded-full bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] text-emerald-800 dark:text-emerald-200"
                      >
                        <CheckCircle2Icon className="size-2.5 shrink-0" aria-hidden="true" />
                        <span className="min-w-0 truncate">{job.verifiedPassEvidence.evidenceRef}</span>
                      </span>
                    </div>
                  ) : null}

                  {failed && failedItems.length > 0 ? (
                    <ul data-testid={`proactive-job-failed-items-${job.jobId}`} className="mt-1 space-y-1">
                      {failedItems.map((item, index) => (
                        <li key={item.id ?? `${index}-${item.label}`} className="min-w-0 break-words text-[11px] leading-relaxed">
                          <span className="font-medium text-rose-700 dark:text-rose-300">{item.label}</span>
                          {item.detail ? (
                            <span className="text-muted-foreground"> · {item.detail}</span>
                          ) : null}
                          {item.evidenceRef ? (
                            <span className="font-mono text-[10px] text-muted-foreground"> [{item.evidenceRef}]</span>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}

                  {job.summary && failedItems.length === 0 ? (
                    <p className="xtwork-cjk-prose mt-1 break-words text-[11px] leading-relaxed text-muted-foreground">
                      {job.summary}
                    </p>
                  ) : null}

                  {evidenceEntries.length > 0 ? (
                    <div className="mt-1 flex flex-wrap items-center gap-1">
                      {evidenceEntries.slice(0, 4).map((entry, index) => (
                        <span
                          key={`${entry.ref}-${index}`}
                          title={`${entry.label}: ${entry.ref}`}
                          className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground"
                        >
                          <FileSearchIcon className="size-2.5 shrink-0" aria-hidden="true" />
                          <span className="shrink-0 font-medium">{entry.label}</span>
                          <span className="min-w-0 truncate font-mono">{entry.ref}</span>
                        </span>
                      ))}
                    </div>
                  ) : null}

                  {(failed || job.resultStatus === "unknown") && job.nextAction ? (
                    <div className="mt-1.5 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1">
                        {isOtherThread ? (
                          <button
                            type="button"
                            data-testid={`proactive-job-next-action-${job.jobId}`}
                            onClick={() => openTargetThread(job.sourceThreadId)}
                            className="xtwork-press inline-flex max-w-full items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-500/15 dark:text-rose-200"
                          >
                            <span className="min-w-0 truncate">{job.nextAction.label}</span>
                            <ArrowUpRightIcon className="size-3 shrink-0" aria-hidden="true" />
                          </button>
                        ) : hasSameThreadEvidence ? (
                          <button
                            type="button"
                            data-testid={`proactive-job-next-action-${job.jobId}`}
                            aria-expanded={evidenceOpen}
                            onClick={() => toggleEvidenceDrawer(job.jobId)}
                            className="xtwork-press inline-flex max-w-full items-center gap-1 rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 hover:bg-rose-500/15 dark:text-rose-200"
                          >
                            <FileSearchIcon className="size-3 shrink-0" aria-hidden="true" />
                            <span className="min-w-0 truncate">{job.nextAction.label}</span>
                          </button>
                        ) : (
                          <span
                            data-testid={`proactive-job-next-action-${job.jobId}`}
                            className="inline-flex max-w-full items-center text-[11px] text-muted-foreground"
                          >
                            <span className="min-w-0 truncate">{job.nextAction.label}</span>
                          </span>
                        )}
                      </div>
                      {!isOtherThread && hasSameThreadEvidence && evidenceOpen ? (
                        <div
                          data-testid={`proactive-job-evidence-drawer-${job.jobId}`}
                          className="space-y-1 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-[11px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-foreground">
                              {isEn ? "Failure Evidence" : "失败证据详情"}
                            </span>
                            <button
                              type="button"
                              onClick={() => toggleEvidenceDrawer(job.jobId)}
                              className="xtwork-press rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted"
                            >
                              {isEn ? "Close" : "收起"}
                            </button>
                          </div>
                          {job.nextAction.detail ? (
                            <p className="xtwork-cjk-prose break-words text-muted-foreground">
                              {job.nextAction.detail}
                            </p>
                          ) : null}
                          {job.summary ? (
                            <p className="xtwork-cjk-prose break-words text-muted-foreground">
                              {job.summary}
                            </p>
                          ) : null}
                          {rawEvidenceEntries.length > 0 ? (
                            <ul className="space-y-0.5 font-mono text-[10px] text-muted-foreground">
                              {rawEvidenceEntries.map((entry, idx) => (
                                <li key={`${entry.ref}-detail-${idx}`} className="break-all">
                                  {entry.label}: {entry.ref}
                                </li>
                              ))}
                            </ul>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}
