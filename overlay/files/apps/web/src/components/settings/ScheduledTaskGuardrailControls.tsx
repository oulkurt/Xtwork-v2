import { useEffect, useState, useSyncExternalStore } from "react";
import { AlertTriangleIcon, ChevronDownIcon, Loader2Icon, RotateCcwIcon, ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import type { ScheduledTask } from "@t3tools/contracts";
import { Button } from "../ui/button";
import {
  leaderRequest,
  useNavigatorLang,
  type ScheduledTaskConcurrencyPolicy,
  type ScheduledTaskGuardItem,
} from "../leader/leaderTypes";

const GUARDS_CHANGED_EVENT = "xtwork:scheduled-guards-changed";

let guardsByTaskId = new Map<string, ScheduledTaskGuardItem>();
let guardsLoaded = false;
let guardsInFlight: Promise<void> | null = null;
const guardListeners = new Set<() => void>();

function notifyGuardListeners() {
  for (const listener of guardListeners) listener();
}

export function resetScheduledTaskGuardsForTests(): void {
  guardsByTaskId = new Map();
  guardsLoaded = false;
  guardsInFlight = null;
  notifyGuardListeners();
}

export async function refreshScheduledTaskGuards(): Promise<void> {
  if (typeof window === "undefined" || !window.desktopBridge) return;
  if (guardsInFlight) return guardsInFlight;
  guardsInFlight = leaderRequest<{ guards?: ScheduledTaskGuardItem[] }>("scheduled-tasks/guards")
    .then((res) => {
      const next = new Map<string, ScheduledTaskGuardItem>();
      if (Array.isArray(res.guards)) {
        for (const item of res.guards) {
          if (item && typeof item.taskId === "string") {
            next.set(item.taskId, item);
          }
        }
      }
      guardsByTaskId = next;
      guardsLoaded = true;
      notifyGuardListeners();
    })
    .catch(() => {})
    .finally(() => {
      guardsInFlight = null;
    });
  return guardsInFlight;
}

function subscribeGuards(listener: () => void) {
  guardListeners.add(listener);
  return () => {
    guardListeners.delete(listener);
  };
}

function getGuardsSnapshot() {
  return guardsByTaskId;
}

export function useScheduledTaskGuard(taskId: string): ScheduledTaskGuardItem | null {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const map = useSyncExternalStore(subscribeGuards, getGuardsSnapshot, getGuardsSnapshot);

  useEffect(() => {
    if (!desktop) return;
    if (!guardsLoaded) {
      void refreshScheduledTaskGuards();
    }
    const onChanged = () => {
      void refreshScheduledTaskGuards();
    };
    window.addEventListener(GUARDS_CHANGED_EVENT, onChanged);
    return () => {
      window.removeEventListener(GUARDS_CHANGED_EVENT, onChanged);
    };
  }, [desktop]);

  return map.get(taskId) ?? null;
}

export function ScheduledTaskGuardrailControls({
  task,
  disabled,
  onEnableTask,
}: {
  readonly task: ScheduledTask;
  readonly disabled: boolean;
  readonly onEnableTask: () => Promise<void> | void;
}) {
  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const guard = useScheduledTaskGuard(task.id);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    void refreshScheduledTaskGuards();
  }, [desktop, task.enabled, task.lastRunStatus, task.lastRunAt, task.runCount]);

  if (!desktop) return null;

  const policy: ScheduledTaskConcurrencyPolicy = guard?.concurrencyPolicy ?? "forbid";
  const consecutiveFailures = guard?.consecutiveFailures ?? 0;
  const maxConsecutiveFailures = guard?.maxConsecutiveFailures ?? 5;
  const circuitOpen = guard?.circuitOpen === true;
  const humanEnableRequired = guard?.humanEnableRequired === true;

  const handlePolicyChange = async (nextPolicy: ScheduledTaskConcurrencyPolicy) => {
    if (busy) return;
    setBusy(true);
    try {
      const res = await leaderRequest<{ guard?: ScheduledTaskGuardItem }>(
        `scheduled-tasks/${encodeURIComponent(task.id)}/guard`,
        { concurrencyPolicy: nextPolicy },
      );
      if (res.guard) {
        const next = new Map(guardsByTaskId);
        next.set(task.id, res.guard);
        guardsByTaskId = next;
        notifyGuardListeners();
      } else {
        await refreshScheduledTaskGuards();
      }
    } catch {}
    setBusy(false);
  };

  const handleResetAndEnable = async () => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await leaderRequest(`scheduled-tasks/${encodeURIComponent(task.id)}/reset-circuit`, {});
      if (!task.enabled) {
        await onEnableTask();
      }
      await refreshScheduledTaskGuards();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent(GUARDS_CHANGED_EVENT));
      }
    } catch {}
    setBusy(false);
  };

  return (
    <div
      data-testid={`scheduled-task-guard-${task.id}`}
      className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px]"
    >
      {circuitOpen ? (
        <div
          data-testid={`scheduled-task-circuit-${task.id}`}
          className="flex flex-wrap items-center gap-1.5 rounded-lg border border-destructive/40 bg-destructive/10 px-2 py-1 text-destructive"
        >
          <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">
            {isEn
              ? `Circuit breaker tripped (${consecutiveFailures}/${maxConsecutiveFailures} consecutive failures)`
              : `连续失败 ${consecutiveFailures}/${maxConsecutiveFailures} 次 · 已自动熔断`}
          </span>
          {guard?.circuitReason ? (
            <span className="max-w-xs truncate opacity-85" title={guard.circuitReason}>
              {guard.circuitReason}
            </span>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid={`scheduled-task-reset-circuit-${task.id}`}
            disabled={busy || disabled}
            onClick={() => void handleResetAndEnable()}
          >
            {busy ? (
              <Loader2Icon className="mr-1 size-3 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
            )}
            {isEn ? "Reset & enable" : "重置熔断并启用"}
          </Button>
        </div>
      ) : null}

      {!circuitOpen && humanEnableRequired && !task.enabled ? (
        <span
          data-testid={`scheduled-task-human-gate-${task.id}`}
          className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 font-medium text-amber-700 dark:text-amber-300"
        >
          <AlertTriangleIcon className="size-3" aria-hidden="true" />
          {isEn ? "Created by agent · Human approval required to enable" : "智能体创建 · 等待人工启用"}
        </span>
      ) : null}

      {!circuitOpen && consecutiveFailures > 0 ? (
        <span
          data-testid={`scheduled-task-failures-${task.id}`}
          className="inline-flex items-center gap-1 rounded-md bg-amber-500/10 px-1.5 py-0.5 text-amber-700 dark:text-amber-300"
        >
          {isEn
            ? `${consecutiveFailures}/${maxConsecutiveFailures} consecutive failures`
            : `连续失败 ${consecutiveFailures}/${maxConsecutiveFailures} 次`}
        </span>
      ) : null}

      {guard?.lastSkipReason ? (
        <span
          data-testid={`scheduled-task-skipped-${task.id}`}
          title={guard.lastSkipReason}
          className="inline-flex items-center gap-1 rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground"
        >
          <ShieldCheckIcon className="size-3" aria-hidden="true" />
          {isEn ? "Overlap skipped" : "防重入已跳过"}
        </span>
      ) : null}

      {task.schedule.type !== "once" && task.schedule.type !== "webhook" ? (
        <label className="inline-flex items-center gap-1 text-muted-foreground">
          <span className="relative inline-flex items-center">
            <select
              data-testid={`scheduled-task-concurrency-${task.id}`}
              aria-label={isEn ? "Overlap guard policy" : "防重入策略"}
              disabled={busy || disabled}
              value={policy}
              onChange={(event) =>
                void handlePolicyChange(event.target.value as ScheduledTaskConcurrencyPolicy)
              }
              className="h-7 cursor-pointer appearance-none rounded-md border border-input bg-background py-0 pr-6 pl-2 text-[11px] font-medium text-foreground shadow-xs/5 outline-none transition-colors hover:bg-accent/60 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-64"
            >
              <option value="forbid">
                {isEn ? "Forbid overlap (running)" : "防重入：运行中跳过"}
              </option>
              <option value="forbid_unarchived">
                {isEn ? "Forbid overlap (until archived)" : "防重入：未归档跳过"}
              </option>
              <option value="allow">{isEn ? "Allow overlap" : "允许重叠运行"}</option>
            </select>
            <ChevronDownIcon
              className="pointer-events-none absolute right-1.5 size-3 text-muted-foreground"
              aria-hidden="true"
            />
          </span>
        </label>
      ) : null}
    </div>
  );
}
