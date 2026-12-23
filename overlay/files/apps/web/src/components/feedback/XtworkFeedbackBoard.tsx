import {
  FEEDBACK_STATUSES,
  computeBoardCounts,
  computeContributorBuckets,
  deriveAvatarColor,
  filterAndSortFeedbackItems,
  normalizeContributorKey,
  type ContributorRange,
  type FeedbackBoardSnapshot,
  type FeedbackCategory,
  type FeedbackFilterState,
  type FeedbackIdentityState,
  type FeedbackItem,
  type FeedbackRecentThread,
  type FeedbackSort,
  type FeedbackStatus,
  type FeedbackSubmitResponse,
} from "@t3tools/shared/xtworkFeedback";
import {
  AlertTriangleIcon,
  ArrowUpDownIcon,
  BookOpenIcon,
  Building2Icon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CornerUpLeftIcon,
  ExternalLinkIcon,
  LayoutGridIcon,
  LightbulbIcon,
  ListIcon,
  Loader2Icon,
  PenLineIcon,
  PencilIcon,
  RefreshCwIcon,
  SearchIcon,
  UserIcon,
  WifiOffIcon,
  XCircleIcon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { KubaiHeroIcon } from "../ui/KubaiHeroIcon";
import { Dialog, DialogClose, DialogPopup } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Tooltip, TooltipPopup, TooltipProvider, TooltipTrigger } from "../ui/tooltip";
import { useDelayedBusy } from "../xtwork/useDelayedBusy";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { FeedbackCard } from "./FeedbackCard";
import { FeedbackChangelogDialog } from "./FeedbackChangelogDialog";
import {
  FeedbackComposerDialog,
  type FeedbackComposerLaunch,
} from "./FeedbackComposerDialog";
import { FeedbackContributorsStrip } from "./FeedbackContributorsStrip";
import { FeedbackDetailDialog } from "./FeedbackDetailDialog";
import {
  FEEDBACK_CATEGORY_BADGE_CLASSES,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_STATUS_LABELS,
  fetchFeedbackBoard,
  fetchFeedbackBootstrap,
  fetchFeedbackItem,
  formatRelativeTimeZh,
  getAvatarInitials,
  getFeedbackErrorMessage,
  openExternalFeedbackUrl,
  signoffFeedback,
  updateFeedbackProfile,
} from "./feedbackClient";
import { FEEDBACK_SUBMITTED_EVENT } from "./feedbackComposerHost";
import "./feedbackStyles.css";

export interface FeedbackBoardIntent {
  readonly compose?: boolean;
  readonly threadId?: string;
  readonly fromError?: boolean;
  readonly draftId?: string;
  readonly itemNumber?: number;
}

interface XtworkFeedbackBoardProps {
  readonly initialIntent?: FeedbackBoardIntent;
}

type FeedbackViewMode = "kanban" | "list";

interface LightboxState {
  readonly images: ReadonlyArray<string>;
  readonly index: number;
}

const DEFAULT_FILTERS: FeedbackFilterState = {
  query: "",
  category: "all",
  contributorKey: null,
  sort: "latest_activity",
};

const CATEGORY_TABS: ReadonlyArray<{
  readonly value: FeedbackCategory | "all" | "mine";
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "bug", label: "Bug" },
  { value: "improvement", label: "已有功能意见" },
  { value: "feature", label: "新功能请求" },
  { value: "mine", label: "我的提议" },
];

const VIEW_TABS: ReadonlyArray<{
  readonly value: FeedbackViewMode;
  readonly label: string;
}> = [
  { value: "kanban", label: "看板" },
  { value: "list", label: "列表" },
];

const SORT_OPTIONS: ReadonlyArray<{ readonly value: FeedbackSort; readonly label: string }> = [
  { value: "latest_activity", label: "最新动态" },
  { value: "newest", label: "最新提交" },
  { value: "most_replied", label: "回复最多" },
];

function ColumnStatusIcon({ status }: { readonly status: FeedbackStatus }) {
  switch (status) {
    case "proposed":
      return <LightbulbIcon className="size-4 text-muted-foreground" />;
    case "accepted":
      return <ZapIcon className="size-4 text-amber-600 dark:text-amber-400" />;
    case "resolved":
      return <CheckCircle2Icon className="size-4 text-emerald-600 dark:text-emerald-400" />;
    case "declined":
      return <XCircleIcon className="size-4 text-muted-foreground" />;
  }
}

function mergeUpdatedItemIntoBoard(
  board: FeedbackBoardSnapshot,
  updatedItem: FeedbackItem,
  prependIfMissing: boolean,
): FeedbackBoardSnapshot {
  const existingIndex = board.items.findIndex((entry) => entry.number === updatedItem.number);
  const nextItems =
    existingIndex >= 0
      ? board.items.map((entry, idx) => (idx === existingIndex ? updatedItem : entry))
      : prependIfMissing
        ? [updatedItem, ...board.items]
        : [...board.items, updatedItem];

  const syncedMs = Date.parse(board.syncedAt);
  return {
    ...board,
    items: nextItems,
    counts: computeBoardCounts(nextItems),
    contributors: computeContributorBuckets(
      nextItems,
      Number.isFinite(syncedMs) ? syncedMs : undefined,
    ),
  };
}

function BoardLoadingSkeleton() {
  return (
    <div
      className="flex h-full min-h-0 flex-1 flex-col gap-4 p-5"
      data-testid="feedback-board-loading"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-2">
          <div className="h-6 w-32 motion-safe:animate-skeleton rounded-md bg-muted" />
          <div className="h-3.5 w-72 motion-safe:animate-skeleton rounded-md bg-muted" />
        </div>
        <div className="flex items-center gap-2">
          <div className="h-8 w-24 motion-safe:animate-skeleton rounded-lg bg-muted" />
          <div className="h-8 w-24 motion-safe:animate-skeleton rounded-lg bg-muted" />
          <div className="h-8 w-20 motion-safe:animate-skeleton rounded-lg bg-muted" />
        </div>
      </div>
      <div className="h-12 w-full motion-safe:animate-skeleton rounded-xl bg-muted/70" />
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        {FEEDBACK_STATUSES.map((status) => (
          <div
            className="flex flex-col gap-2.5 rounded-2xl border border-border/60 bg-muted/40 p-2"
            key={status}
          >
            <div className="h-5 w-20 motion-safe:animate-skeleton rounded bg-muted" />
            <div className="h-28 motion-safe:animate-skeleton rounded-lg bg-card/80" />
            <div className="h-24 motion-safe:animate-skeleton rounded-lg bg-card/80" />
          </div>
        ))}
      </div>
    </div>
  );
}

export function XtworkFeedbackBoard({ initialIntent }: XtworkFeedbackBoardProps) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [identity, setIdentity] = useState<FeedbackIdentityState | null>(null);
  const [board, setBoard] = useState<FeedbackBoardSnapshot | null>(null);
  const [recentThreads, setRecentThreads] = useState<ReadonlyArray<FeedbackRecentThread>>([]);

  const [refreshing, setRefreshing] = useState(false);
  const [actionBannerError, setActionBannerError] = useState<string | null>(null);

  const [filters, setFilters] = useState<FeedbackFilterState>(DEFAULT_FILTERS);
  const [contributorRange, setContributorRange] = useState<ContributorRange>("all");
  const [viewMode, setViewMode] = useState<FeedbackViewMode>("kanban");

  const [editingNickname, setEditingNickname] = useState(false);
  const [nicknameDraft, setNicknameDraft] = useState("");
  const [savingNickname, setSavingNickname] = useState(false);
  const [nicknameError, setNicknameError] = useState<string | null>(null);

  const [changelogOpen, setChangelogOpen] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composerLaunch, setComposerLaunch] = useState<FeedbackComposerLaunch>({ key: 0 });

  const [selectedItemNumber, setSelectedItemNumber] = useState<number | null>(null);
  const [fallbackSelectedItem, setFallbackSelectedItem] = useState<FeedbackItem | null>(null);

  const [signingOffNumbers, setSigningOffNumbers] = useState<ReadonlySet<number>>(() => new Set());
  const [justSignedNumbers, setJustSignedNumbers] = useState<ReadonlySet<number>>(() => new Set());

  const [lightbox, setLightbox] = useState<LightboxState | null>(null);

  const intentAppliedRef = useRef(false);
  const boardVersionRef = useRef(0);
  const bootstrapReloadNonceRef = useRef(0);
  const refreshingRef = useRef(false);
  const signingOffRef = useRef(new Set<number>());
  const justSignedTimersRef = useRef(new Map<number, number>());
  const lightboxCloseRef = useRef<HTMLButtonElement | null>(null);
  const lightboxTriggerRef = useRef<HTMLElement | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  const showLoadingSkeleton = useDelayedBusy(loading && !board, {
    delayMs: 300,
    minVisibleMs: 500,
  });

  useEffect(() => {
    const timers = justSignedTimersRef.current;
    return () => {
      for (const timer of timers.values()) {
        window.clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const requestVersion = boardVersionRef.current + 1;
    boardVersionRef.current = requestVersion;
    setLoading(true);
    setLoadError(null);

    void fetchFeedbackBootstrap(controller.signal)
      .then((data) => {
        if (controller.signal.aborted || boardVersionRef.current !== requestVersion) return;
        setIdentity(data.identity);
        setBoard(data.board);
        setRecentThreads(data.recentThreads);
        setNicknameDraft(data.identity.nickname || data.identity.effectiveName);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(getFeedbackErrorMessage(error, "加载意见箱失败，请稍后重试。"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
      });

    return () => controller.abort();
  }, [reloadTick]);

  const openTicketByNumber = useCallback(
    async (ticketNumber: number) => {
      setSelectedItemNumber(ticketNumber);
      const existing = board?.items.find((entry) => entry.number === ticketNumber);
      if (existing) {
        setFallbackSelectedItem(null);
        return;
      }
      try {
        const result = await fetchFeedbackItem(ticketNumber);
        setFallbackSelectedItem(result.item);
        setBoard((prev) => (prev ? mergeUpdatedItemIntoBoard(prev, result.item, false) : prev));
      } catch (error: unknown) {
        setActionBannerError(getFeedbackErrorMessage(error, `无法打开意见 #${ticketNumber}。`));
        setSelectedItemNumber(null);
      }
    },
    [board?.items],
  );

  useEffect(() => {
    if (loading || !board || !identity || !initialIntent || intentAppliedRef.current) {
      return;
    }
    intentAppliedRef.current = true;

    if (
      initialIntent.compose ||
      initialIntent.threadId ||
      initialIntent.fromError ||
      initialIntent.draftId
    ) {
      setComposerLaunch((prev) => ({
        key: prev.key + 1,
        ...(initialIntent.draftId ? { draftId: initialIntent.draftId } : {}),
        ...(initialIntent.threadId ? { threadId: initialIntent.threadId } : {}),
        ...(initialIntent.fromError ? { fromError: true } : {}),
      }));
      setComposerOpen(true);
    }

    if (initialIntent.itemNumber !== undefined) {
      void openTicketByNumber(initialIntent.itemNumber);
    }
  }, [board, identity, initialIntent, loading, openTicketByNumber]);

  const handleRefreshBoard = useCallback(async (forceRefresh = true) => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    const requestVersion = boardVersionRef.current + 1;
    boardVersionRef.current = requestVersion;
    setRefreshing(true);
    setActionBannerError(null);
    try {
      const freshBoard = await fetchFeedbackBoard({ forceRefresh });
      if (boardVersionRef.current === requestVersion) {
        setBoard(freshBoard);
      }
    } catch (error: unknown) {
      setActionBannerError(getFeedbackErrorMessage(error, "刷新意见箱失败，请稍后重试。"));
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }, []);

  const handleItemUpdated = useCallback((updatedItem: FeedbackItem) => {
    boardVersionRef.current += 1;
    setBoard((prev) => (prev ? mergeUpdatedItemIntoBoard(prev, updatedItem, false) : prev));
    setFallbackSelectedItem((prev) =>
      prev && prev.number === updatedItem.number ? updatedItem : prev,
    );
  }, []);

  const handleSubmitted = useCallback((response: FeedbackSubmitResponse) => {
    boardVersionRef.current += 1;
    setBoard((prev) => {
      if (!prev) return prev;
      const merged = mergeUpdatedItemIntoBoard(prev, response.item, true);
      if (response.warning) {
        return { ...merged, warning: response.warning };
      }
      return merged;
    });
    setActionBannerError(null);
  }, []);

  useEffect(() => {
    const onGlobalSubmitted = (event: Event) => {
      const detail = (event as CustomEvent<FeedbackSubmitResponse>).detail;
      if (detail?.item) {
        handleSubmitted(detail);
      }
    };
    window.addEventListener(FEEDBACK_SUBMITTED_EVENT, onGlobalSubmitted);
    return () => {
      window.removeEventListener(FEEDBACK_SUBMITTED_EVENT, onGlobalSubmitted);
    };
  }, [handleSubmitted]);

  const handleClearJustSigned = useCallback((ticketNumber: number) => {
    const existingTimer = justSignedTimersRef.current.get(ticketNumber);
    if (existingTimer !== undefined) {
      window.clearTimeout(existingTimer);
      justSignedTimersRef.current.delete(ticketNumber);
    }
    setJustSignedNumbers((prev) => {
      if (!prev.has(ticketNumber)) return prev;
      const next = new Set(prev);
      next.delete(ticketNumber);
      return next;
    });
  }, []);

  const handleSignoff = useCallback(
    async (item: FeedbackItem) => {
      if (signingOffRef.current.has(item.number)) return;
      signingOffRef.current.add(item.number);
      setSigningOffNumbers((prev) => {
        const next = new Set(prev);
        next.add(item.number);
        return next;
      });
      setActionBannerError(null);
      try {
        const result = await signoffFeedback({
          number: item.number,
          ...(identity?.effectiveName ? { signedBy: identity.effectiveName } : {}),
        });
        boardVersionRef.current += 1;
        setBoard((prev) => (prev ? mergeUpdatedItemIntoBoard(prev, result.item, false) : prev));
        setFallbackSelectedItem((prev) =>
          prev && prev.number === result.item.number ? result.item : prev,
        );
        setJustSignedNumbers((prev) => {
          const next = new Set(prev);
          next.add(item.number);
          return next;
        });
        const prevTimer = justSignedTimersRef.current.get(item.number);
        if (prevTimer !== undefined) {
          window.clearTimeout(prevTimer);
        }
        const timer = window.setTimeout(() => {
          handleClearJustSigned(item.number);
        }, 600);
        justSignedTimersRef.current.set(item.number, timer);
      } catch (error: unknown) {
        setActionBannerError(getFeedbackErrorMessage(error, "签收失败，请稍后重试。"));
      } finally {
        signingOffRef.current.delete(item.number);
        setSigningOffNumbers((prev) => {
          if (!prev.has(item.number)) return prev;
          const next = new Set(prev);
          next.delete(item.number);
          return next;
        });
      }
    },
    [handleClearJustSigned, identity?.effectiveName],
  );

  const handleSaveNickname = async () => {
    const trimmed = nicknameDraft.trim();
    if (!trimmed) {
      setNicknameError("昵称不能为空");
      return;
    }
    setSavingNickname(true);
    setNicknameError(null);
    try {
      const result = await updateFeedbackProfile(trimmed);
      setIdentity(result.identity);
      setNicknameDraft(result.identity.nickname || result.identity.effectiveName);
      setEditingNickname(false);
    } catch (error: unknown) {
      setNicknameError(getFeedbackErrorMessage(error, "保存昵称失败"));
    } finally {
      setSavingNickname(false);
    }
  };

  const handleNicknameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSaveNickname();
    } else if (event.key === "Escape") {
      setEditingNickname(false);
      setNicknameError(null);
      setNicknameDraft(identity?.nickname || identity?.effectiveName || "");
    }
  };

  const openComposerManual = () => {
    setComposerLaunch((prev) => ({ key: prev.key + 1 }));
    setComposerOpen(true);
  };

  const handleOpenImage = useCallback(
    (images: ReadonlyArray<string>, index: number, trigger?: HTMLElement | null) => {
      lightboxTriggerRef.current =
        trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setLightbox({ images, index });
    },
    [],
  );

  const filteredItems = useMemo(
    () => (board ? filterAndSortFeedbackItems(board.items, filters) : []),
    [board, filters],
  );

  const itemsByStatus = useMemo(() => {
    const grouped: Record<FeedbackStatus, FeedbackItem[]> = {
      proposed: [],
      accepted: [],
      resolved: [],
      declined: [],
    };
    for (const item of filteredItems) {
      grouped[item.status].push(item);
    }
    return grouped;
  }, [filteredItems]);

  const mineCount = useMemo(
    () => (board ? board.items.filter((item) => item.isMine).length : 0),
    [board],
  );

  const activeContributorLabel = useMemo(() => {
    if (!filters.contributorKey || !board) return null;
    for (const range of ["all", "month", "week"] as const) {
      const match = board.contributors[range].leaders.find(
        (leader) => leader.key === filters.contributorKey,
      );
      if (match) return match.name;
    }
    const itemMatch = board.items.find(
      (item) => normalizeContributorKey(item.author.displayName) === filters.contributorKey,
    );
    return itemMatch?.author.displayName ?? filters.contributorKey;
  }, [board, filters.contributorKey]);

  const selectedItem = useMemo(() => {
    if (selectedItemNumber === null) return null;
    return (
      board?.items.find((entry) => entry.number === selectedItemNumber) ??
      (fallbackSelectedItem?.number === selectedItemNumber ? fallbackSelectedItem : null)
    );
  }, [board?.items, fallbackSelectedItem, selectedItemNumber]);

  const hasActiveFilters =
    filters.query.trim().length > 0 ||
    filters.category !== "all" ||
    filters.contributorKey !== null;

  if (loading && !board) {
    if (showLoadingSkeleton) {
      return <BoardLoadingSkeleton />;
    }
    return <div className="flex h-full min-h-0 flex-1 bg-background" />;
  }

  if (loadError || !board || !identity) {
    return (
      <div
        className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
        data-testid="feedback-board-error"
      >
        <div className="flex size-10 items-center justify-center rounded-full border border-border/70 bg-muted/50">
          <AlertTriangleIcon className="size-5 text-amber-600 dark:text-amber-400" />
        </div>
        <div className="space-y-1">
          <p className="text-sm font-semibold text-foreground">无法加载意见箱</p>
          <p className="max-w-md text-xs text-muted-foreground">
            {loadError ?? "意见箱服务暂时不可用，请稍后重试。"}
          </p>
        </div>
        <Button
          className="xtwork-feedback-press"
          onClick={() => {
            bootstrapReloadNonceRef.current += 1;
            setReloadTick(bootstrapReloadNonceRef.current);
          }}
          size="sm"
          variant="outline"
        >
          <RefreshCwIcon className="size-3.5" />
          重新加载
        </Button>
      </div>
    );
  }

  const isOffline = board.source === "local-fallback" || Boolean(board.warning);
  const activeBucket = board.contributors[contributorRange];
  const githubIssuesUrl = `https://github.com/${board.repository}/issues`;
  const activeSortLabel =
    SORT_OPTIONS.find((option) => option.value === filters.sort)?.label ?? "最新动态";

  return (
    <TooltipProvider>
      <div
        className="xtwork-feedback-root xtwork-feedback-scroll flex h-full min-h-0 flex-1 flex-col gap-3.5 max-xl:overflow-y-auto xl:overflow-hidden bg-background px-5 py-4"
        data-testid="xtwork-feedback-board"
      >
        <header className="flex shrink-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="xtwork-cjk-heading inline-flex items-center gap-1.5 text-lg font-semibold tracking-tight text-foreground">
                <LightbulbIcon className="size-[18px] text-foreground/85" />
                意见箱
              </h1>

              <Tooltip>
                <TooltipTrigger
                  render={
                    <span
                      className={cn(
                        "inline-flex cursor-default items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium",
                        isOffline
                          ? "border-amber-500/30 bg-amber-500/[0.08] text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/[0.1] dark:text-amber-200"
                          : "border-emerald-500/25 bg-emerald-500/[0.07] text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-400/[0.09] dark:text-emerald-200",
                      )}
                      data-testid="feedback-connection-pill"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "size-1.5 rounded-full",
                          isOffline ? "bg-amber-500" : "bg-emerald-500",
                        )}
                      />
                      {isOffline ? "离线模式" : "已同步"}
                    </span>
                  }
                />
                <TooltipPopup align="start" side="bottom">
                  <div className="space-y-0.5 text-[11px]">
                    <p className="font-mono">{board.endpointUrl}</p>
                    <p className="text-muted-foreground">仓库：{board.repository}</p>
                    <p className="xtwork-tabular text-muted-foreground tabular-nums">
                      同步时间：{formatRelativeTimeZh(board.syncedAt) || board.syncedAt}
                    </p>
                  </div>
                </TooltipPopup>
              </Tooltip>

              {editingNickname ? (
                <div className="flex items-center gap-1">
                  <Input
                    aria-label="修改昵称"
                    autoFocus
                    className="w-36"
                    maxLength={40}
                    onChange={(event) => {
                      setNicknameDraft(event.target.value);
                      if (nicknameError) setNicknameError(null);
                    }}
                    onKeyDown={handleNicknameKeyDown}
                    placeholder="输入昵称"
                    size="compact"
                    value={nicknameDraft}
                  />
                  <Button
                    aria-label="保存昵称"
                    className="xtwork-feedback-press"
                    disabled={savingNickname}
                    onClick={() => void handleSaveNickname()}
                    size="icon-xs"
                    variant="outline"
                  >
                    {savingNickname ? (
                      <Loader2Icon className="size-3 motion-safe:animate-spin" />
                    ) : (
                      <CheckIcon className="size-3" />
                    )}
                  </Button>
                  <Button
                    aria-label="取消修改昵称"
                    className="xtwork-feedback-press"
                    disabled={savingNickname}
                    onClick={() => {
                      setEditingNickname(false);
                      setNicknameError(null);
                      setNicknameDraft(identity.nickname || identity.effectiveName);
                    }}
                    size="icon-xs"
                    variant="ghost"
                  >
                    <XIcon className="size-3" />
                  </Button>
                  {nicknameError ? (
                    <span className="text-[11px] text-destructive">{nicknameError}</span>
                  ) : null}
                </div>
              ) : (
                <button
                  aria-label="点击修改意见箱展示昵称"
                  className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground hover:border-border hover:text-foreground"
                  data-testid="feedback-nickname-chip"
                  onClick={() => {
                    setNicknameDraft(identity.nickname || identity.effectiveName);
                    setNicknameError(null);
                    setEditingNickname(true);
                  }}
                  type="button"
                >
                  <span
                    aria-hidden="true"
                    className="inline-flex size-3.5 items-center justify-center rounded-full text-[8px] font-semibold text-white"
                    style={{ backgroundColor: deriveAvatarColor(identity.effectiveName) }}
                  >
                    {getAvatarInitials(identity.effectiveName)}
                  </span>
                  <span className="max-w-[120px] truncate font-medium text-foreground">
                    {identity.effectiveName}
                  </span>
                  {identity.companyMemberName ? (
                    <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/12 px-1 py-0.25 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                      <Building2Icon className="size-2.5" />
                      企业认证
                    </span>
                  ) : (
                    <PencilIcon className="size-2.5 opacity-70" />
                  )}
                </button>
              )}
            </div>

            <p className="xtwork-cjk-prose text-xs text-muted-foreground">
              每一条都会被看见。被接管、被解决，都会出现在这里。
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              className="xtwork-feedback-press"
              data-testid="feedback-changelog-btn"
              onClick={() => setChangelogOpen(true)}
              size="sm"
              variant="outline"
            >
              <BookOpenIcon className="size-3.5" />
              更新日志
            </Button>
            <Button
              aria-pressed={filters.category === "mine"}
              className={cn(
                "xtwork-feedback-press",
                filters.category === "mine" &&
                  "border-foreground/50 bg-foreground/8 text-foreground",
              )}
              data-testid="feedback-mine-toggle-btn"
              onClick={() =>
                setFilters((prev) => ({
                  ...prev,
                  category: prev.category === "mine" ? "all" : "mine",
                }))
              }
              size="sm"
              variant="outline"
            >
              <UserIcon className="size-3.5" />
              我提交的
              <span className="xtwork-tabular rounded bg-muted px-1.5 py-0.25 font-mono text-[11px] tabular-nums">
                {mineCount}
              </span>
            </Button>
            <Button
              className="xtwork-feedback-press"
              data-testid="feedback-compose-btn"
              onClick={openComposerManual}
              size="sm"
            >
              <PenLineIcon className="size-3.5" />
              提议
            </Button>
          </div>
        </header>

        {board.warning ? (
          <div
            className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.07] px-3.5 py-2 text-xs text-amber-950 dark:border-amber-400/25 dark:bg-amber-400/[0.09] dark:text-amber-100"
            data-testid="feedback-offline-banner"
            role="status"
          >
            <div className="flex min-w-0 items-center gap-2">
              <WifiOffIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
              <span className="break-words">{board.warning}</span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                className="xtwork-feedback-press"
                disabled={refreshing}
                onClick={() => void handleRefreshBoard(true)}
                size="xs"
                variant="outline"
              >
                <RefreshCwIcon className={cn("size-3", refreshing && "motion-safe:animate-spin")} />
                重试同步
              </Button>
              <Button
                className="xtwork-feedback-press"
                onClick={() => openExternalFeedbackUrl(githubIssuesUrl)}
                size="xs"
                variant="outline"
              >
                <ExternalLinkIcon className="size-3" />
                打开 GitHub Issues
              </Button>
            </div>
          </div>
        ) : null}

        {actionBannerError ? (
          <div
            className="flex shrink-0 items-center justify-between gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3.5 py-2 text-xs text-destructive"
            role="alert"
          >
            <span>{actionBannerError}</span>
            <button
              aria-label="关闭提示"
              className="cursor-pointer rounded p-0.5 hover:bg-destructive/10"
              onClick={() => setActionBannerError(null)}
              type="button"
            >
              <XIcon className="size-3.5" />
            </button>
          </div>
        ) : null}

        <div className="shrink-0">
          <FeedbackContributorsStrip
            activeContributorKey={filters.contributorKey}
            activeContributorLabel={activeContributorLabel}
            bucket={activeBucket}
            onClearContributor={() =>
              setFilters((prev) => ({ ...prev, contributorKey: null }))
            }
            onRangeChange={setContributorRange}
            onToggleContributor={(key) =>
              setFilters((prev) => ({
                ...prev,
                contributorKey: prev.contributorKey === key ? null : key,
              }))
            }
            range={contributorRange}
          />
        </div>

        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative flex w-56 items-center sm:w-64">
              <SearchIcon className="pointer-events-none absolute left-2.5 z-10 size-3.5 text-muted-foreground" />
              <input
                aria-label="搜索意见"
                className="h-8 w-full rounded-lg border border-input bg-card pr-7 pl-8 text-xs text-foreground outline-none placeholder:text-placeholder focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25 dark:bg-input/32"
                data-testid="feedback-search-input"
                onChange={(event) =>
                  setFilters((prev) => ({ ...prev, query: event.target.value }))
                }
                onKeyDown={(event) => {
                  if (event.key === "Escape" && filters.query.length > 0) {
                    event.preventDefault();
                    setFilters((prev) => ({ ...prev, query: "" }));
                  }
                }}
                placeholder="搜索 #编号 或关键词..."
                type="text"
                value={filters.query}
              />
              {filters.query.length > 0 ? (
                <button
                  aria-label="清除搜索"
                  className="absolute right-2 inline-flex size-4 cursor-pointer items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                  data-testid="feedback-search-clear"
                  onClick={() => setFilters((prev) => ({ ...prev, query: "" }))}
                  type="button"
                >
                  <XIcon className="size-3" />
                </button>
              ) : null}
            </div>

            <div
              aria-label="按分类筛选"
              className="flex flex-wrap items-center gap-1"
              role="tablist"
            >
              {CATEGORY_TABS.map((tab, index) => {
                const active = filters.category === tab.value;
                return (
                  <button
                    aria-selected={active}
                    className={cn(
                      "inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-2.5 text-xs font-medium outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-foreground bg-foreground text-background"
                        : "border-border/70 bg-card text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                    data-testid={`feedback-filter-${tab.value}`}
                    key={tab.value}
                    onClick={() =>
                      setFilters((prev) => ({ ...prev, category: tab.value }))
                    }
                    onKeyDown={(event) =>
                      handleRovingKeyDown(
                        event,
                        index,
                        CATEGORY_TABS.length,
                        (nextIndex) => {
                          const next = CATEGORY_TABS[nextIndex];
                          if (next) {
                            setFilters((prev) => ({ ...prev, category: next.value }));
                          }
                        },
                        "horizontal",
                      )
                    }
                    role="tab"
                    tabIndex={active ? 0 : -1}
                    type="button"
                  >
                    {tab.value === "mine" ? <UserIcon className="size-3.5" /> : null}
                    <span>{tab.label}</span>
                    {tab.value === "mine" ? (
                      <span
                        className={cn(
                          "xtwork-tabular font-mono text-[11px] tabular-nums",
                          active ? "opacity-85" : "text-muted-foreground",
                        )}
                      >
                        {mineCount}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <Select
              onValueChange={(value) => {
                if (value) {
                  setFilters((prev) => ({
                    ...prev,
                    sort: value as FeedbackSort,
                  }));
                }
              }}
              value={filters.sort}
            >
              <SelectTrigger
                aria-label="排序方式"
                className="w-auto min-w-0"
                data-testid="feedback-sort-select"
                size="sm"
              >
                <ArrowUpDownIcon className="size-3.5 text-muted-foreground" />
                <SelectValue>{activeSortLabel}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {SORT_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>

            <div
              aria-label="视图切换"
              className="inline-flex items-center rounded-lg border border-border/75 bg-muted/45 p-0.5 dark:bg-muted/25"
              role="tablist"
            >
              {VIEW_TABS.map((tab, index) => {
                const selected = viewMode === tab.value;
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-xs font-medium outline-none transition-colors duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    data-testid={`feedback-view-${tab.value}`}
                    key={tab.value}
                    onClick={() => setViewMode(tab.value)}
                    onKeyDown={(event) =>
                      handleRovingKeyDown(
                        event,
                        index,
                        VIEW_TABS.length,
                        (nextIndex) => {
                          const next = VIEW_TABS[nextIndex];
                          if (next) setViewMode(next.value);
                        },
                        "horizontal",
                      )
                    }
                    role="tab"
                    tabIndex={selected ? 0 : -1}
                    type="button"
                  >
                    {tab.value === "kanban" ? (
                      <LayoutGridIcon className="size-3.5" />
                    ) : (
                      <ListIcon className="size-3.5" />
                    )}
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <Button
              aria-label="刷新意见箱"
              className="xtwork-feedback-press"
              data-testid="feedback-refresh-btn"
              disabled={refreshing}
              onClick={() => void handleRefreshBoard(true)}
              size="icon-sm"
              variant="outline"
            >
              <RefreshCwIcon className={cn("size-3.5", refreshing && "motion-safe:animate-spin")} />
            </Button>
          </div>
        </div>

        {board.items.length === 0 ? (
          <div
            className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/75 bg-muted/25 p-8 text-center"
            data-testid="feedback-empty-board"
          >
            <div className="flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-card">
              <KubaiHeroIcon name="lightbulb" size={34} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">还没有收到任何意见</p>
              <p className="max-w-sm text-xs text-muted-foreground">
                遇到异常、有功能改进想法或新需求？提交第一条提议，让开发团队第一时间跟进。
              </p>
            </div>
            <Button className="xtwork-feedback-press" onClick={openComposerManual} size="sm">
              <PenLineIcon className="size-3.5" />
              发起第一条提议
            </Button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div
            className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-border/75 bg-muted/25 p-8 text-center"
            data-testid="feedback-empty-filter"
          >
            <div className="flex size-11 items-center justify-center rounded-2xl border border-border/70 bg-card">
              <KubaiHeroIcon name="search" size={30} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-foreground">没有找到匹配的意见</p>
              <p className="text-xs text-muted-foreground">
                试试更换搜索关键词，或重置当前的分类与贡献者筛选条件。
              </p>
            </div>
            {hasActiveFilters ? (
              <Button
                className="xtwork-feedback-press"
                data-testid="feedback-reset-filters-btn"
                onClick={() => setFilters(DEFAULT_FILTERS)}
                size="sm"
                variant="outline"
              >
                重置筛选
              </Button>
            ) : null}
          </div>
        ) : viewMode === "kanban" ? (
          <div
            className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:min-h-0 xl:flex-1 xl:grid-cols-4"
            data-testid="feedback-kanban-view"
          >
            {FEEDBACK_STATUSES.map((status) => {
              const columnItems = itemsByStatus[status];
              return (
                <section
                  aria-label={FEEDBACK_STATUS_LABELS[status]}
                  className="flex min-h-[220px] flex-col gap-2 xl:min-h-0"
                  data-testid={`feedback-column-${status}`}
                  key={status}
                >
                  <div className="flex shrink-0 items-center justify-between px-1">
                    <h2 className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-foreground">
                      <ColumnStatusIcon status={status} />
                      {FEEDBACK_STATUS_LABELS[status]}
                    </h2>
                    <span
                      className="xtwork-tabular font-mono text-xs font-medium text-muted-foreground tabular-nums"
                      data-testid={`feedback-column-count-${status}`}
                    >
                      {columnItems.length}
                    </span>
                  </div>

                  <div className="xtwork-feedback-scroll flex flex-1 flex-col space-y-2.5 rounded-2xl border border-border/60 bg-muted/45 p-2 xl:min-h-0 xl:overflow-y-auto dark:bg-muted/25">
                    {columnItems.length === 0 ? (
                      <div className="flex flex-1 items-center justify-center rounded-lg border border-dashed border-border/60 py-8 text-xs text-muted-foreground">
                        暂无条目
                      </div>
                    ) : (
                      columnItems.map((item) => (
                        <FeedbackCard
                          item={item}
                          justSigned={justSignedNumbers.has(item.number)}
                          key={item.number}
                          onOpenImage={handleOpenImage}
                          onSelect={(clicked) => setSelectedItemNumber(clicked.number)}
                          onSignoff={(target) => void handleSignoff(target)}
                          onSignoffAnimationEnd={() => handleClearJustSigned(item.number)}
                          signingOff={signingOffNumbers.has(item.number)}
                        />
                      ))
                    )}
                  </div>
                </section>
              );
            })}
          </div>
        ) : (
          <div
            className="xtwork-feedback-scroll rounded-xl border border-border/75 bg-card max-xl:min-h-[240px] xl:min-h-0 xl:flex-1 xl:overflow-y-auto"
            data-testid="feedback-list-view"
            data-xtwork-scroll-groups="auto"
          >
            <div className="divide-y divide-border/60">
              {filteredItems.map((item) => {
                const avatarColor =
                  item.author.avatarColor || deriveAvatarColor(item.author.displayName);
                const isSigningOff = signingOffNumbers.has(item.number);
                return (
                  <div
                    className="flex cursor-pointer flex-wrap items-center gap-3 px-4 py-3 text-xs hover:bg-muted/35"
                    data-testid={`feedback-list-row-${item.number}`}
                    data-xtwork-scroll-group={FEEDBACK_STATUS_LABELS[item.status]}
                    key={item.number}
                    onClick={() => setSelectedItemNumber(item.number)}
                  >
                    <span className="inline-flex w-[74px] shrink-0 items-center gap-1 font-medium text-foreground">
                      <ColumnStatusIcon status={item.status} />
                      {FEEDBACK_STATUS_LABELS[item.status]}
                    </span>

                    <span className="xtwork-tabular w-12 shrink-0 font-mono text-muted-foreground tabular-nums">
                      #{item.number}
                    </span>

                    <span
                      className={cn(
                        "inline-flex shrink-0 items-center rounded-md border px-1.5 py-0.5 text-[11px] leading-none font-medium",
                        FEEDBACK_CATEGORY_BADGE_CLASSES[item.category],
                      )}
                    >
                      {FEEDBACK_CATEGORY_LABELS[item.category]}
                    </span>

                    <div className="min-w-0 flex-1 space-y-0.5">
                      <button
                        className="block w-full cursor-pointer truncate rounded-xs text-left text-[13px] font-semibold text-foreground outline-none hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid={`feedback-list-title-${item.number}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          setSelectedItemNumber(item.number);
                        }}
                        type="button"
                      >
                        {item.title}
                      </button>
                      {item.maintainerNote ? (
                        <p className="truncate text-[11.5px] text-muted-foreground">
                          {item.maintainerName ? `${item.maintainerName}：` : ""}
                          {item.maintainerNote}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      {item.status === "resolved" && item.signoff ? (
                        <span className="inline-flex items-center gap-1 rounded-md border border-emerald-500/25 bg-emerald-500/[0.08] px-2 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2Icon className="size-3" />
                          已签收 · {item.signoff.signedBy}
                        </span>
                      ) : item.status === "resolved" && item.isMine ? (
                        <Button
                          className="xtwork-feedback-press min-w-[5.25rem] border-emerald-600/30 text-emerald-700 hover:bg-emerald-500/10 dark:text-emerald-300"
                          disabled={isSigningOff}
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleSignoff(item);
                          }}
                          size="xs"
                          variant="outline"
                        >
                          {isSigningOff ? (
                            <>
                              <Loader2Icon className="size-3 motion-safe:animate-spin" />
                              签收中...
                            </>
                          ) : (
                            "点击签收"
                          )}
                        </Button>
                      ) : null}

                      <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                        <span
                          aria-hidden="true"
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                          style={{ backgroundColor: avatarColor }}
                        >
                          {getAvatarInitials(item.author.displayName)}
                        </span>
                        <span className="max-w-[90px] truncate">{item.author.displayName}</span>
                      </span>

                      <span className="xtwork-tabular inline-flex w-8 items-center justify-end gap-0.5 text-muted-foreground tabular-nums">
                        <CornerUpLeftIcon className="size-3.5" />
                        {item.replyCount}
                      </span>

                      <span className="xtwork-tabular w-16 text-right text-[11px] text-muted-foreground tabular-nums">
                        {formatRelativeTimeZh(item.updatedAt || item.createdAt)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <FeedbackDetailDialog
          item={selectedItem}
          justSigned={selectedItem !== null && justSignedNumbers.has(selectedItem.number)}
          onItemUpdated={handleItemUpdated}
          onOpenChange={(open) => {
            if (!open) {
              setSelectedItemNumber(null);
            }
          }}
          onOpenImage={handleOpenImage}
          onSignoff={(target) => void handleSignoff(target)}
          {...(selectedItem
            ? { onSignoffAnimationEnd: () => handleClearJustSigned(selectedItem.number) }
            : {})}
          open={selectedItem !== null}
          signingOff={selectedItem !== null && signingOffNumbers.has(selectedItem.number)}
        />

        <FeedbackComposerDialog
          identity={identity}
          isOffline={board.source === "local-fallback"}
          launch={composerLaunch}
          onOpenChange={setComposerOpen}
          onSubmitted={handleSubmitted}
          open={composerOpen}
          recentThreads={recentThreads}
          repository={board.repository}
        />

        <FeedbackChangelogDialog
          changelog={board.changelog}
          onOpenChange={setChangelogOpen}
          onSelectTicket={(ticketNumber) => void openTicketByNumber(ticketNumber)}
          open={changelogOpen}
        />

        <Dialog
          onOpenChange={(open) => {
            if (!open) setLightbox(null);
          }}
          open={lightbox !== null}
        >
          <DialogPopup
            aria-label="截图预览"
            aria-modal="true"
            className="max-w-4xl"
            data-testid="feedback-image-lightbox"
            finalFocus={lightboxTriggerRef}
            initialFocus={lightboxCloseRef}
            onKeyDown={(event) => {
              if (!lightbox || lightbox.images.length <= 1) return;
              if (event.key === "ArrowLeft") {
                event.preventDefault();
                setLightbox((prev) =>
                  prev
                    ? {
                        ...prev,
                        index: (prev.index - 1 + prev.images.length) % prev.images.length,
                      }
                    : null,
                );
              } else if (event.key === "ArrowRight") {
                event.preventDefault();
                setLightbox((prev) =>
                  prev
                    ? {
                        ...prev,
                        index: (prev.index + 1) % prev.images.length,
                      }
                    : null,
                );
              }
            }}
            role="dialog"
            showCloseButton={false}
            variant="media"
          >
            <DialogClose
              aria-label="Close"
              className="absolute end-2 top-2"
              ref={lightboxCloseRef}
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon />
            </DialogClose>
            {lightbox && lightbox.images[lightbox.index] ? (
              <div className="relative flex flex-col items-center gap-3">
                <img
                  alt={`反馈截图 ${lightbox.index + 1}`}
                  className="max-h-[80vh] max-w-full rounded-lg object-contain shadow-2xl"
                  src={lightbox.images[lightbox.index]}
                />
                {lightbox.images.length > 1 ? (
                  <div className="flex items-center gap-3 rounded-full bg-black/70 px-3 py-1.5 text-xs text-white">
                    <button
                      aria-label="上一张截图"
                      className="cursor-pointer rounded-full p-1 hover:bg-white/15"
                      onClick={() =>
                        setLightbox((prev) =>
                          prev
                            ? {
                                ...prev,
                                index:
                                  (prev.index - 1 + prev.images.length) % prev.images.length,
                              }
                            : null,
                        )
                      }
                      type="button"
                    >
                      <ChevronLeftIcon className="size-4" />
                    </button>
                    <span className="xtwork-tabular font-mono tabular-nums">
                      {lightbox.index + 1} / {lightbox.images.length}
                    </span>
                    <button
                      aria-label="下一张截图"
                      className="cursor-pointer rounded-full p-1 hover:bg-white/15"
                      onClick={() =>
                        setLightbox((prev) =>
                          prev
                            ? {
                                ...prev,
                                index: (prev.index + 1) % prev.images.length,
                              }
                            : null,
                        )
                      }
                      type="button"
                    >
                      <ChevronRightIcon className="size-4" />
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </DialogPopup>
        </Dialog>
      </div>
    </TooltipProvider>
  );
}
