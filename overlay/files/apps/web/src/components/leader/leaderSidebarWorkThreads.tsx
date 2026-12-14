import { ChevronDownIcon, ChevronUpIcon, CornerDownRightIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  useDispatchedWorkThreadMeta,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import {
  useNavigatorLang,
  type DispatchedWorkThreadSummary,
} from "./leaderTypes";

export const MAX_VISIBLE_DISPATCHED_PER_PROJECT = 3;

export interface PartitionedProjectDispatchedThreads<T> {
  readonly visibleThreads: readonly T[];
  readonly hiddenDispatchedCount: number;
  readonly totalDispatchedCount: number;
}

export function partitionProjectDispatchedThreads<T extends { readonly id: string }>(
  threads: readonly T[],
  workTaskByThreadId: ReadonlyMap<string, DispatchedWorkThreadSummary>,
  expanded: boolean,
  activeThreadId?: string | null,
): PartitionedProjectDispatchedThreads<T> {
  if (workTaskByThreadId.size === 0) {
    return {
      visibleThreads: threads,
      hiddenDispatchedCount: 0,
      totalDispatchedCount: 0,
    };
  }
  let totalDispatchedCount = 0;
  for (const thread of threads) {
    if (workTaskByThreadId.has(thread.id)) {
      totalDispatchedCount += 1;
    }
  }
  if (totalDispatchedCount <= MAX_VISIBLE_DISPATCHED_PER_PROJECT || expanded) {
    return {
      visibleThreads: threads,
      hiddenDispatchedCount: 0,
      totalDispatchedCount,
    };
  }

  let keptDispatched = 0;
  const visibleThreads: T[] = [];
  let hiddenDispatchedCount = 0;

  for (const thread of threads) {
    if (!workTaskByThreadId.has(thread.id)) {
      visibleThreads.push(thread);
      continue;
    }
    if (keptDispatched < MAX_VISIBLE_DISPATCHED_PER_PROJECT || thread.id === activeThreadId) {
      visibleThreads.push(thread);
      keptDispatched += 1;
    } else {
      hiddenDispatchedCount += 1;
    }
  }

  return {
    visibleThreads,
    hiddenDispatchedCount,
    totalDispatchedCount,
  };
}

export interface FlatDispatchedCollapsePlan {
  readonly hiddenThreadIds: ReadonlySet<string>;
  readonly toggleAfterThreadId: ReadonlyMap<
    string,
    {
      readonly projectKey: string;
      readonly hiddenCount: number;
      readonly expanded: boolean;
    }
  >;
}

export function buildFlatDispatchedCollapsePlan<
  T extends { readonly id: string; readonly projectId: string | null },
>(
  threads: readonly T[],
  workTaskByThreadId: ReadonlyMap<string, DispatchedWorkThreadSummary>,
  expandedProjects: ReadonlySet<string>,
  activeThreadId?: string | null,
): FlatDispatchedCollapsePlan {
  const hiddenThreadIds = new Set<string>();
  const toggleAfterThreadId = new Map<
    string,
    { readonly projectKey: string; readonly hiddenCount: number; readonly expanded: boolean }
  >();
  if (workTaskByThreadId.size === 0) {
    return { hiddenThreadIds, toggleAfterThreadId };
  }

  const dispatchedByProject = new Map<string, T[]>();
  for (const thread of threads) {
    if (!workTaskByThreadId.has(thread.id)) continue;
    const projectKey = thread.projectId ?? "__no_project__";
    const list = dispatchedByProject.get(projectKey);
    if (list) {
      list.push(thread);
    } else {
      dispatchedByProject.set(projectKey, [thread]);
    }
  }

  for (const [projectKey, list] of dispatchedByProject.entries()) {
    if (list.length <= MAX_VISIBLE_DISPATCHED_PER_PROJECT) continue;
    const expanded = expandedProjects.has(projectKey);
    if (expanded) {
      const last = list[list.length - 1];
      if (last) {
        toggleAfterThreadId.set(last.id, { projectKey, hiddenCount: 0, expanded: true });
      }
      continue;
    }
    let kept = 0;
    let lastVisibleId: string | null = null;
    let hiddenCount = 0;
    for (const thread of list) {
      if (kept < MAX_VISIBLE_DISPATCHED_PER_PROJECT || thread.id === activeThreadId) {
        kept += 1;
        lastVisibleId = thread.id;
      } else {
        hiddenThreadIds.add(thread.id);
        hiddenCount += 1;
      }
    }
    if (lastVisibleId && hiddenCount > 0) {
      toggleAfterThreadId.set(lastVisibleId, { projectKey, hiddenCount, expanded: false });
    }
  }

  return { hiddenThreadIds, toggleAfterThreadId };
}

export interface LeaderDispatchedCollapseToggleProps {
  readonly projectKey: string;
  readonly hiddenCount: number;
  readonly expanded: boolean;
  readonly inFolder?: boolean;
  readonly onToggle: () => void;
}

export function LeaderDispatchedCollapseToggle({
  projectKey,
  hiddenCount,
  expanded,
  inFolder = true,
  onToggle,
}: LeaderDispatchedCollapseToggleProps) {
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  return (
    <li className="list-none">
      <button
        type="button"
        data-testid={`sidebar-dispatched-toggle-${projectKey}`}
        aria-expanded={expanded}
        onClick={onToggle}
        className={`flex h-7 w-full cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-left text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none ${
          inFolder ? "ps-9" : ""
        }`}
      >
        {expanded ? (
          <ChevronUpIcon aria-hidden="true" className="size-3.5 shrink-0" />
        ) : (
          <ChevronDownIcon aria-hidden="true" className="size-3.5 shrink-0" />
        )}
        <span className="truncate">
          {expanded
            ? isEn
              ? "Collapse dispatched threads"
              : "收起派发对话"
            : isEn
              ? `+${hiddenCount} more dispatched threads`
              : `+${hiddenCount} 更多派发对话`}
        </span>
      </button>
    </li>
  );
}

export function LeaderWorkThreadBadge({ threadId }: { readonly threadId: string }) {
  const meta = useDispatchedWorkThreadMeta(threadId);
  const { leaders, primaryLeaderId } = useLeaderDirectory();
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  if (!meta) return null;

  const originLeader =
    (meta.originLeaderId ? leaders.find((l) => l.id === meta.originLeaderId) : null) ??
    (primaryLeaderId ? leaders.find((l) => l.id === primaryLeaderId) : null) ??
    null;
  const originLabel = originLeader?.name ?? (isEn ? "Chief Navigator" : "总主管");
  const modeSuffix =
    meta.workspaceMode === "read" ? (isEn ? " · Read-only" : " · 只读") : "";
  const tooltipText = isEn
    ? `Dispatched by ${originLabel} · Assignee: ${meta.assigneeName}${modeSuffix}`
    : `由「${originLabel}」派发 · 执行：${meta.assigneeName}${modeSuffix}`;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={tooltipText}
            title={tooltipText}
            data-testid={`sidebar-work-thread-badge-${threadId}`}
            data-assignee-name={meta.assigneeName}
            data-assignee-leader-id={meta.assigneeLeaderId}
            className="inline-flex shrink-0 items-center text-sidebar-muted-foreground/85 transition-colors group-hover/sidebar-row:text-primary motion-reduce:transition-none"
          />
        }
      >
        <CornerDownRightIcon aria-hidden="true" className="size-3 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup side="top">{tooltipText}</TooltipPopup>
    </Tooltip>
  );
}
