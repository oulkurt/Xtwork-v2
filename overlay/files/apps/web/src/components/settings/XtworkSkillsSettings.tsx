import {
  HIGH_ENABLED_SKILLS_WARNING_THRESHOLD,
  MAX_SKILL_EXTRACTION_TOOL_CALLS,
  MIN_SKILL_EXTRACTION_TOOL_CALLS,
  SKILL_SOURCE_LABELS,
  type ExternalSkillFolderKey,
  type SkillDetail,
  type SkillFolderStatus,
  type SkillsCatalogSnapshot,
  type SkillSourceId,
  type SkillSummary,
  type XtworkSkillExtractionConfig,
} from "@t3tools/shared/xtworkSkills";
import {
  AlertTriangleIcon,
  BotIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  FolderOpenIcon,
  LayersIcon,
  Loader2Icon,
  PackageIcon,
  PuzzleIcon,
  SearchIcon,
  StoreIcon,
  TerminalIcon,
  Trash2Icon,
  UploadIcon,
  UserIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  deletePersonalSkill,
  fetchSkillDetail,
  fetchSkillsCatalog,
  getSkillsErrorMessage,
  openPersonalSkillsFolder,
  refreshSkillsCatalog,
  setSkillEnabled,
  subscribeSkillsEvents,
  updateSkillsConfig,
} from "../../lib/xtworkSkillsApi";
import { cn } from "../../lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { RefreshIcon } from "../ui/refresh-icon";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import "../xtwork/xtworkMotion.css";
import { SettingsGroup } from "./SettingsGroup";
import { SettingsPageContainer } from "./settingsLayout";
import { XtworkSkillImportDialog } from "./XtworkSkillImportDialog";

type SkillCategoryFilter = "all" | SkillSourceId;

type SkillDetailEntry =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly detail: SkillDetail }
  | { readonly status: "error"; readonly message: string };

type CategoryChipItem = {
  readonly id: SkillCategoryFilter;
  readonly label: string;
  readonly count: number;
};

const CATEGORY_SOURCE_ORDER: readonly SkillSourceId[] = [
  "bundled",
  "personal",
  "workbuddy",
  "claude-code",
  "codex",
  "agents",
  "claude-plugins",
];

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return target.isContentEditable;
}

function matchesSkillQuery(skill: SkillSummary, normalizedQuery: string): boolean {
  if (normalizedQuery.length === 0) return true;
  return (
    skill.name.toLowerCase().includes(normalizedQuery) ||
    skill.description.toLowerCase().includes(normalizedQuery) ||
    skill.path.toLowerCase().includes(normalizedQuery) ||
    skill.filePath.toLowerCase().includes(normalizedQuery)
  );
}

function buildCategoryChips(snapshot: SkillsCatalogSnapshot): readonly CategoryChipItem[] {
  const folderBySource = new Map<SkillSourceId, SkillFolderStatus>();
  for (const folder of snapshot.folders) {
    folderBySource.set(folder.source, folder);
  }

  const chips: CategoryChipItem[] = [
    {
      id: "all",
      label: "All",
      count: snapshot.totalCount,
    },
  ];

  for (const source of CATEGORY_SOURCE_ORDER) {
    const count = snapshot.countsBySource[source] ?? 0;
    const isCore = source === "bundled" || source === "personal";
    const folder = folderBySource.get(source);
    if (isCore || folder?.enabled === true || count > 0) {
      chips.push({
        id: source,
        label: SKILL_SOURCE_LABELS[source],
        count,
      });
    }
  }

  return chips;
}

function renderCategoryIcon(category: SkillCategoryFilter): ReactNode {
  switch (category) {
    case "all":
      return <LayersIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "bundled":
      return <PackageIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "personal":
      return <UserIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "workbuddy":
      return <PuzzleIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "claude-code":
      return <Code2Icon className="size-4 shrink-0 text-muted-foreground" />;
    case "codex":
      return <TerminalIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "agents":
      return <BotIcon className="size-4 shrink-0 text-muted-foreground" />;
    case "claude-plugins":
      return <StoreIcon className="size-4 shrink-0 text-muted-foreground" />;
  }
}

function applyOptimisticSkillToggle(
  snapshot: SkillsCatalogSnapshot,
  skillId: string,
  enabled: boolean,
): SkillsCatalogSnapshot {
  const nextSkills = snapshot.skills.map((item) =>
    item.id === skillId ? { ...item, enabled } : item,
  );
  const nextDisabledIds = enabled
    ? snapshot.config.disabledSkillIds.filter((id) => id !== skillId)
    : snapshot.config.disabledSkillIds.includes(skillId)
      ? snapshot.config.disabledSkillIds
      : [...snapshot.config.disabledSkillIds, skillId];
  return {
    ...snapshot,
    skills: nextSkills,
    enabledCount: nextSkills.filter((item) => item.enabled).length,
    config: {
      ...snapshot.config,
      disabledSkillIds: nextDisabledIds,
    },
  };
}

function applyOptimisticFolderToggle(
  snapshot: SkillsCatalogSnapshot,
  folderKey: ExternalSkillFolderKey,
  enabled: boolean,
): SkillsCatalogSnapshot {
  return {
    ...snapshot,
    folders: snapshot.folders.map((folder) =>
      folder.key === folderKey ? { ...folder, enabled } : folder,
    ),
    config: {
      ...snapshot.config,
      folders: {
        ...snapshot.config.folders,
        [folderKey]: enabled,
      },
    },
  };
}

function applyOptimisticExtractionPatch(
  snapshot: SkillsCatalogSnapshot,
  patch: Partial<XtworkSkillExtractionConfig>,
): SkillsCatalogSnapshot {
  return {
    ...snapshot,
    config: {
      ...snapshot.config,
      extraction: {
        ...snapshot.config.extraction,
        ...patch,
      },
    },
  };
}

export function XtworkSkillsSettings() {
  const [snapshot, setSnapshot] = useState<SkillsCatalogSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [extractionBusy, setExtractionBusy] = useState(false);
  const [draftMinToolCalls, setDraftMinToolCalls] = useState<number | null>(null);
  const [busyFolderKeys, setBusyFolderKeys] = useState<ReadonlySet<ExternalSkillFolderKey>>(
    () => new Set(),
  );
  const [busySkillIds, setBusySkillIds] = useState<ReadonlySet<string>>(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategory, setSelectedCategory] = useState<SkillCategoryFilter>("all");
  const [expandedSkillIds, setExpandedSkillIds] = useState<ReadonlySet<string>>(() => new Set());
  const [detailById, setDetailById] = useState<Readonly<Record<string, SkillDetailEntry>>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingSkillId, setDeletingSkillId] = useState<string | null>(null);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [droppedImportFiles, setDroppedImportFiles] = useState<readonly File[] | null>(null);
  const [pageDragActive, setPageDragActive] = useState(false);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const draggingRangeRef = useRef(false);
  const detailByIdRef = useRef<Readonly<Record<string, SkillDetailEntry>>>(detailById);
  detailByIdRef.current = detailById;
  const expandedSkillIdsRef = useRef<ReadonlySet<string>>(expandedSkillIds);
  expandedSkillIdsRef.current = expandedSkillIds;
  const detailControllersRef = useRef<Map<string, AbortController>>(new Map());
  const mountedRef = useRef(true);

  const abortAllDetailRequests = useCallback(() => {
    for (const controller of detailControllersRef.current.values()) {
      controller.abort();
    }
    detailControllersRef.current.clear();
  }, []);

  const loadSkillDetail = useCallback(async (skillId: string, force = false) => {
    const existing = detailByIdRef.current[skillId];
    if (!force && (existing?.status === "loading" || existing?.status === "loaded")) {
      return;
    }

    detailControllersRef.current.get(skillId)?.abort();
    const controller = new AbortController();
    detailControllersRef.current.set(skillId, controller);

    const loadingEntry: SkillDetailEntry = { status: "loading" };
    detailByIdRef.current = {
      ...detailByIdRef.current,
      [skillId]: loadingEntry,
    };
    setDetailById((current) => ({
      ...current,
      [skillId]: loadingEntry,
    }));

    try {
      const detail = await fetchSkillDetail(skillId, controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      setDetailById((current) => ({
        ...current,
        [skillId]: { status: "loaded", detail },
      }));
    } catch (cause) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setDetailById((current) => ({
        ...current,
        [skillId]: {
          status: "error",
          message: getSkillsErrorMessage(cause, "加载内容失败"),
        },
      }));
    } finally {
      if (detailControllersRef.current.get(skillId) === controller) {
        detailControllersRef.current.delete(skillId);
      }
    }
  }, []);

  const invalidateAndRefetchExpanded = useCallback(
    (nextSnapshot: SkillsCatalogSnapshot) => {
      abortAllDetailRequests();
      detailByIdRef.current = {};
      setDetailById({});
      const validIds = new Set(nextSnapshot.skills.map((skill) => skill.id));
      for (const expandedId of expandedSkillIdsRef.current) {
        if (validIds.has(expandedId)) {
          void loadSkillDetail(expandedId, true);
        }
      }
    },
    [abortAllDetailRequests, loadSkillDetail],
  );

  const loadCatalog = useCallback(
    async (signal?: AbortSignal, options?: { readonly silent?: boolean }) => {
      if (!options?.silent) {
        setLoadError(null);
      }
      try {
        const nextSnapshot = await fetchSkillsCatalog(signal);
        if (!mountedRef.current || signal?.aborted) return;
        setSnapshot(nextSnapshot);
        setLoadError(null);
        if (options?.silent) {
          invalidateAndRefetchExpanded(nextSnapshot);
        }
      } catch (cause) {
        if (!mountedRef.current || signal?.aborted) return;
        if (!options?.silent) {
          setLoadError(getSkillsErrorMessage(cause, "无法读取技能列表，请稍后重试。"));
        }
      } finally {
        if (mountedRef.current && !signal?.aborted) {
          setLoading(false);
        }
      }
    },
    [invalidateAndRefetchExpanded],
  );

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadCatalog(controller.signal);

    const unsubscribe = subscribeSkillsEvents((event) => {
      if (event.type === "skills_changed") {
        void loadCatalog(undefined, { silent: true });
      }
    });

    return () => {
      mountedRef.current = false;
      controller.abort();
      unsubscribe();
      abortAllDetailRequests();
    };
  }, [abortAllDetailRequests, loadCatalog]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        const input = searchInputRef.current;
        if (!input) return;
        event.preventDefault();
        input.focus();
        input.select();
        return;
      }
      if (
        event.key === "/" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !isEditableEventTarget(event.target)
      ) {
        const input = searchInputRef.current;
        if (!input) return;
        event.preventDefault();
        input.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  const handleUpdateExtraction = async (patch: Partial<XtworkSkillExtractionConfig>) => {
    if (!snapshot) return;
    const previousExtraction = snapshot.config.extraction;
    setExtractionBusy(true);
    setSnapshot((current) =>
      current ? applyOptimisticExtractionPatch(current, patch) : current,
    );
    try {
      const next = await updateSkillsConfig({ extraction: patch });
      if (!mountedRef.current) return;
      setSnapshot(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      setSnapshot((current) =>
        current ? applyOptimisticExtractionPatch(current, previousExtraction) : current,
      );
      toastManager.add({
        type: "error",
        title: "保存自动技能提取设置失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setExtractionBusy(false);
        setDraftMinToolCalls(null);
      }
    }
  };

  const handleToggleFolder = async (folderKey: ExternalSkillFolderKey, enabled: boolean) => {
    if (!snapshot || busyFolderKeys.has(folderKey)) return;
    setBusyFolderKeys((current) => {
      const next = new Set(current);
      next.add(folderKey);
      return next;
    });
    setSnapshot((current) =>
      current ? applyOptimisticFolderToggle(current, folderKey, enabled) : current,
    );
    try {
      const next = await updateSkillsConfig({ folders: { [folderKey]: enabled } });
      if (!mountedRef.current) return;
      setSnapshot(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      setSnapshot((current) =>
        current ? applyOptimisticFolderToggle(current, folderKey, !enabled) : current,
      );
      toastManager.add({
        type: "error",
        title: "更新技能目录状态失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setBusyFolderKeys((current) => {
          const next = new Set(current);
          next.delete(folderKey);
          return next;
        });
      }
    }
  };

  const handleToggleSkill = async (skill: SkillSummary, enabled: boolean) => {
    if (!snapshot || busySkillIds.has(skill.id)) return;
    setBusySkillIds((current) => {
      const next = new Set(current);
      next.add(skill.id);
      return next;
    });
    setSnapshot((current) =>
      current ? applyOptimisticSkillToggle(current, skill.id, enabled) : current,
    );
    try {
      const next = await setSkillEnabled(skill.id, enabled);
      if (!mountedRef.current) return;
      setSnapshot(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      setSnapshot((current) =>
        current ? applyOptimisticSkillToggle(current, skill.id, !enabled) : current,
      );
      toastManager.add({
        type: "error",
        title: "更新技能开关失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setBusySkillIds((current) => {
          const next = new Set(current);
          next.delete(skill.id);
          return next;
        });
      }
    }
  };

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const next = await refreshSkillsCatalog();
      if (!mountedRef.current) return;
      setSnapshot(next);
      setLoadError(null);
      invalidateAndRefetchExpanded(next);
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "刷新技能列表失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setRefreshing(false);
      }
    }
  };

  const handleOpenFolder = async () => {
    if (openingFolder) return;
    setOpeningFolder(true);
    try {
      const result = await openPersonalSkillsFolder();
      if (!mountedRef.current) return;
      if (!result.opened) {
        toastManager.add({
          type: "error",
          title: "未能打开个人技能文件夹",
          description: result.path || "请检查本地目录权限后重试。",
        });
      }
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "打开个人技能文件夹失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setOpeningFolder(false);
      }
    }
  };

  const handleToggleExpand = (skillId: string) => {
    const isCurrentlyExpanded = expandedSkillIds.has(skillId);
    setExpandedSkillIds((current) => {
      const next = new Set(current);
      if (isCurrentlyExpanded) {
        next.delete(skillId);
      } else {
        next.add(skillId);
      }
      return next;
    });
    if (!isCurrentlyExpanded) {
      void loadSkillDetail(skillId);
    }
  };

  const handleConfirmDelete = async (skill: SkillSummary) => {
    if (deletingSkillId !== null) return;
    setDeletingSkillId(skill.id);
    try {
      const result = await deletePersonalSkill(skill.id);
      if (!mountedRef.current) return;
      setSnapshot(result.snapshot);
      setConfirmDeleteId(null);
      setExpandedSkillIds((current) => {
        if (!current.has(skill.id)) return current;
        const next = new Set(current);
        next.delete(skill.id);
        return next;
      });
      setDetailById((current) => {
        if (!(skill.id in current)) return current;
        const next = { ...current };
        delete next[skill.id];
        return next;
      });
      toastManager.add({
        type: "success",
        title: "已删除个人技能",
        description: skill.name,
      });
    } catch (cause) {
      if (!mountedRef.current) return;
      toastManager.add({
        type: "error",
        title: "删除技能失败",
        description: getSkillsErrorMessage(cause, "请稍后重试。"),
      });
    } finally {
      if (mountedRef.current) {
        setDeletingSkillId(null);
      }
    }
  };

  const extraction = snapshot?.config.extraction;
  const displayedMinToolCalls = draftMinToolCalls ?? extraction?.minToolCalls ?? 5;
  const categoryChips = snapshot ? buildCategoryChips(snapshot) : [];
  const effectiveCategory: SkillCategoryFilter =
    selectedCategory === "all" || categoryChips.some((chip) => chip.id === selectedCategory)
      ? selectedCategory
      : "all";
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredSkills = snapshot
    ? snapshot.skills.filter((skill) => {
        if (effectiveCategory !== "all" && skill.source !== effectiveCategory) {
          return false;
        }
        return matchesSkillQuery(skill, normalizedQuery);
      })
    : [];
  const diagnostics = snapshot?.diagnostics;
  const skippedCount = diagnostics?.skipped.length ?? 0;
  const shadowedCount = diagnostics?.shadowed.length ?? 0;
  const hasDiagnostics = skippedCount + shadowedCount > 0;

  const handlePageDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!Array.from(event.dataTransfer.types).includes("Files")) return;
    event.preventDefault();
    setPageDragActive(true);
  };

  const handlePageDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
    setPageDragActive(false);
  };

  const handlePageDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setPageDragActive(false);
    const archiveFiles = Array.from(event.dataTransfer.files).filter((file) => {
      const lower = file.name.toLowerCase();
      return lower.endsWith(".zip") || lower.endsWith(".skill");
    });
    if (archiveFiles.length === 0) return;
    setDroppedImportFiles(archiveFiles);
    setImportDialogOpen(true);
  };

  return (
    <div
      onDragOver={handlePageDragOver}
      onDragLeave={handlePageDragLeave}
      onDrop={handlePageDrop}
      className={cn(pageDragActive && "rounded-xl ring-2 ring-primary/50")}
    >
    <SettingsPageContainer className="gap-6">
      <header className="space-y-1 px-0.5">
        <h1 className="xtwork-cjk-heading text-xl font-semibold tracking-tight text-foreground">
          技能
        </h1>
        <p className="xtwork-cjk-prose text-xs leading-relaxed text-muted-foreground">
          管理小瞳可调用的技能、自动提取规则与其他工具的技能目录。
        </p>
      </header>

      {loadError !== null ? (
        <Alert variant="error" data-testid="skills-load-error">
          <AlertTriangleIcon />
          <AlertTitle>技能列表加载失败</AlertTitle>
          <AlertDescription>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{loadError}</span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                className="xtwork-press"
                onClick={() => {
                  setLoading(true);
                  void loadCatalog();
                }}
              >
                重试
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      ) : null}

      {loading && snapshot === null ? (
        <div
          className="flex items-center gap-2 rounded-xl border border-border/60 bg-card/40 px-4 py-8 text-sm text-muted-foreground"
          data-testid="skills-loading"
        >
          <Loader2Icon className="size-4 motion-safe:animate-spin" />
          <span>正在加载技能目录...</span>
        </div>
      ) : null}

      {snapshot !== null && extraction !== undefined ? (
        <>
          {snapshot.warnings.length > 0 ? (
            <Alert variant="warning" data-testid="skills-warnings">
              <AlertTriangleIcon />
              <AlertTitle>目录扫描提示</AlertTitle>
              <AlertDescription>
                <ul className="list-disc space-y-0.5 pl-4 text-xs">
                  {snapshot.warnings.map((warning) => (
                    <li key={warning}>{warning}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}

          <SettingsGroup data-testid="skills-auto-extract-card">
            <div className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 space-y-0.5">
                <h2 className="text-sm font-semibold text-foreground">自动技能提取</h2>
                <p className="xtwork-cjk-prose text-xs text-muted-foreground">
                  默认关闭；开启后会将已完成对话的内容与工具调用发送至已配置的内置小瞳模型，用于分析并提取可复用技能
                </p>
              </div>
              <Switch
                aria-label="自动技能提取"
                checked={extraction.enabled}
                disabled={extractionBusy}
                onCheckedChange={(checked) => void handleUpdateExtraction({ enabled: checked })}
              />
            </div>

            <div
              className={cn(
                "space-y-2.5 px-4 py-3.5 transition-opacity",
                !extraction.enabled && "opacity-50",
              )}
            >
              <div className="flex items-center justify-between gap-3">
                <label
                  htmlFor="skills-min-tool-calls"
                  className="text-sm font-medium text-foreground"
                >
                  最少工具调用次数
                </label>
                <span
                  data-testid="skills-min-tool-calls-value"
                  className="xtwork-tabular rounded-md border border-border/60 bg-muted/50 px-2 py-0.5 font-mono text-xs font-medium text-foreground"
                >
                  {displayedMinToolCalls}
                </span>
              </div>
              <input
                id="skills-min-tool-calls"
                type="range"
                aria-label="最少工具调用次数"
                min={MIN_SKILL_EXTRACTION_TOOL_CALLS}
                max={MAX_SKILL_EXTRACTION_TOOL_CALLS}
                step={1}
                value={displayedMinToolCalls}
                disabled={!extraction.enabled || extractionBusy}
                className="h-1.5 w-full cursor-pointer appearance-none rounded-full bg-input accent-primary disabled:cursor-not-allowed"
                onPointerDown={() => {
                  draggingRangeRef.current = true;
                }}
                onChange={(event) => {
                  const nextValue = Number.parseInt(event.target.value, 10);
                  if (!Number.isFinite(nextValue)) return;
                  setDraftMinToolCalls(nextValue);
                  if (!draggingRangeRef.current && nextValue !== extraction.minToolCalls) {
                    void handleUpdateExtraction({ minToolCalls: nextValue });
                  }
                }}
                onPointerUp={() => {
                  draggingRangeRef.current = false;
                  if (
                    draftMinToolCalls !== null &&
                    draftMinToolCalls !== extraction.minToolCalls
                  ) {
                    void handleUpdateExtraction({ minToolCalls: draftMinToolCalls });
                  }
                }}
                onPointerCancel={() => {
                  draggingRangeRef.current = false;
                  setDraftMinToolCalls(null);
                }}
                onBlur={() => {
                  if (!draggingRangeRef.current) return;
                  draggingRangeRef.current = false;
                  if (
                    draftMinToolCalls !== null &&
                    draftMinToolCalls !== extraction.minToolCalls
                  ) {
                    void handleUpdateExtraction({ minToolCalls: draftMinToolCalls });
                  }
                }}
              />
              <p className="xtwork-cjk-prose text-xs text-muted-foreground">
                工具调用次数低于此值的对话将被跳过
              </p>
            </div>

            <div
              className={cn(
                "px-4 py-3 transition-opacity",
                !extraction.enabled && "opacity-50",
              )}
            >
              <label
                className={cn(
                  "inline-flex items-center gap-2.5 text-sm text-foreground",
                  extraction.enabled && !extractionBusy
                    ? "cursor-pointer"
                    : "cursor-not-allowed",
                )}
              >
                <Checkbox
                  aria-label="自动保存提取的技能"
                  checked={extraction.autoSave}
                  disabled={!extraction.enabled || extractionBusy}
                  onCheckedChange={(checked) =>
                    void handleUpdateExtraction({ autoSave: checked === true })
                  }
                />
                <span>自动保存提取的技能</span>
              </label>
            </div>
          </SettingsGroup>

          <SettingsGroup data-testid="skills-external-folders-card">
            <div className="space-y-1 px-4 py-3.5">
              <h2 className="text-sm font-semibold text-foreground">其他工具的技能目录</h2>
              <p className="xtwork-cjk-prose text-xs leading-relaxed text-muted-foreground">
                小瞳默认也会读取你给这些工具装的技能。关掉某个目录，小瞳就不再加载里面的技能，目录本身不受影响。
              </p>
            </div>
            {snapshot.folders.map((folder) => {
              const busy = busyFolderKeys.has(folder.key);
              return (
                <div
                  key={folder.key}
                  data-testid={`skills-folder-row-${folder.key}`}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">
                      {folder.label}
                    </span>
                    {!folder.exists ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground/75">
                        未找到目录
                      </span>
                    ) : folder.count > 0 ? (
                      <span className="xtwork-tabular shrink-0 text-[11px] text-muted-foreground">
                        {folder.count} 个
                      </span>
                    ) : null}
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <code className="rounded-md border border-border/50 bg-muted/50 px-2 py-0.5 font-mono text-xs text-muted-foreground">
                      {folder.displayPath}
                    </code>
                    <Switch
                      aria-label={`加载 ${folder.label}`}
                      checked={folder.enabled}
                      disabled={busy}
                      onCheckedChange={(checked) => void handleToggleFolder(folder.key, checked)}
                    />
                  </div>
                </div>
              );
            })}
          </SettingsGroup>

          <section className="space-y-3" aria-label="技能目录">
            <div className="flex flex-wrap items-center justify-between gap-2.5 px-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  data-testid="skills-total-count"
                  className="xtwork-tabular text-sm font-medium text-foreground"
                >
                  {snapshot.totalCount} 个技能可用
                </span>
                {snapshot.enabledCount !== snapshot.totalCount ? (
                  <Badge
                    variant="secondary"
                    size="sm"
                    data-testid="skills-enabled-count"
                    className="xtwork-tabular"
                  >
                    已启用 {snapshot.enabledCount}
                  </Badge>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant="default"
                  data-testid="skills-import-button"
                  onClick={() => setImportDialogOpen(true)}
                >
                  <UploadIcon className="size-3.5" />
                  <span>导入技能</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  disabled={refreshing}
                  onClick={() => void handleRefresh()}
                >
                  <RefreshIcon refreshing={refreshing} className="size-3.5" />
                  <span>刷新</span>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  disabled={openingFolder}
                  onClick={() => void handleOpenFolder()}
                >
                  <FolderOpenIcon className="size-3.5" />
                  <span>打开文件夹</span>
                </Button>
              </div>
            </div>

            {hasDiagnostics && diagnostics ? (
              <details
                data-testid="skills-diagnostics-bar"
                className="group rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-xs text-amber-900 dark:border-amber-400/25 dark:bg-amber-400/10 dark:text-amber-200"
              >
                <summary className="flex cursor-pointer list-none items-center justify-between gap-2 select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    <ChevronRightIcon
                      aria-hidden="true"
                      className="size-3.5 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                    />
                    <span className="xtwork-tabular">
                      {[
                        skippedCount > 0 ? `已跳过 ${skippedCount} 个无效技能` : null,
                        shadowedCount > 0 ? `${shadowedCount} 个同名技能被高优先级覆盖` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                  <span className="text-[11px] opacity-80 group-open:hidden">查看详情</span>
                </summary>
                <div className="mt-2 space-y-1.5 border-t border-amber-500/20 pt-2">
                  {diagnostics.skipped.map((entry, idx) => (
                    <div
                      key={`skipped:${entry.path}:${idx}`}
                      className="flex flex-wrap items-baseline justify-between gap-2"
                    >
                      <span className="min-w-0 break-words">
                        <Badge variant="outline" size="sm" className="mr-1.5">
                          {SKILL_SOURCE_LABELS[entry.source]}
                        </Badge>
                        {entry.reason}
                      </span>
                      <code className="shrink-0 font-mono text-[11px] opacity-80">
                        {formatMiddleTruncatePath(entry.path)}
                      </code>
                    </div>
                  ))}
                  {diagnostics.shadowed.map((entry, idx) => (
                    <div
                      key={`shadowed:${entry.shadowedPath}:${idx}`}
                      className="flex flex-wrap items-baseline justify-between gap-2"
                    >
                      <span className="min-w-0 break-words">
                        <strong>{entry.name}</strong>：{SKILL_SOURCE_LABELS[entry.shadowedSource]} 被{" "}
                        {SKILL_SOURCE_LABELS[entry.winnerSource]} 覆盖
                      </span>
                      <code className="shrink-0 font-mono text-[11px] opacity-80">
                        {formatMiddleTruncatePath(entry.shadowedPath)}
                      </code>
                    </div>
                  ))}
                </div>
              </details>
            ) : null}

            {snapshot.enabledCount > HIGH_ENABLED_SKILLS_WARNING_THRESHOLD ? (
              <div
                role="status"
                data-testid="skills-high-enabled-warning"
                className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:border-amber-400/25 dark:bg-amber-400/12 dark:text-amber-200"
              >
                <AlertTriangleIcon className="size-3.5 shrink-0" />
                <span className="xtwork-cjk-prose">
                  当前已启用 {snapshot.enabledCount} 个技能，启用过多技能会增大系统提示词体积并影响响应速度，建议关闭暂不需要的技能。
                </span>
              </div>
            ) : null}

            <div className="relative">
              <SearchIcon
                aria-hidden="true"
                className="pointer-events-none absolute left-3 top-1/2 z-10 size-3.5 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                ref={searchInputRef}
                nativeInput
                type="text"
                aria-label="搜索技能"
                data-testid="skills-search-input"
                placeholder="搜索技能名称、描述或路径... (/ 或 ⌘F)"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setSearchQuery("");
                    event.currentTarget.blur();
                  }
                }}
                className="[&_input]:pl-8.5 [&_input]:pr-8"
              />
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  aria-label="清除搜索"
                  data-testid="skills-search-clear"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                  className="absolute right-2 top-1/2 z-10 flex size-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                >
                  <XIcon className="size-3.5" />
                </button>
              ) : null}
            </div>

            <div
              className="flex flex-wrap items-center gap-1.5"
              data-testid="skills-category-tabs"
            >
              {categoryChips.map((chip) => {
                const active = effectiveCategory === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    aria-pressed={active}
                    data-testid={`skills-category-${chip.id}`}
                    onClick={() => setSelectedCategory(chip.id)}
                    className={cn(
                      "xtwork-press inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      active
                        ? "border-foreground bg-foreground text-background shadow-xs"
                        : "border-border/60 bg-card/50 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    <span>{chip.label}</span>
                    <span
                      className={cn(
                        "xtwork-tabular text-[11px]",
                        active ? "text-background/75" : "text-muted-foreground/80",
                      )}
                    >
                      {chip.count}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center justify-between gap-2 px-0.5 pt-1">
              <div className="flex items-center gap-2">
                {renderCategoryIcon(effectiveCategory)}
                <h2 className="text-sm font-semibold text-foreground">
                  {effectiveCategory === "all"
                    ? "全部技能"
                    : SKILL_SOURCE_LABELS[effectiveCategory]}
                </h2>
                <span
                  data-testid="skills-filtered-count"
                  className="xtwork-tabular text-xs text-muted-foreground"
                >
                  {filteredSkills.length}
                </span>
              </div>
            </div>

            {filteredSkills.length === 0 ? (
              <div
                data-testid="skills-empty-state"
                className="flex flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed border-border/70 bg-card/30 px-6 py-10 text-center"
              >
                {normalizedQuery.length > 0 ? (
                  <>
                    <p className="text-sm font-medium text-foreground">未找到匹配的技能</p>
                    <p className="text-xs text-muted-foreground">
                      没有找到包含「{searchQuery.trim()}」的技能名称、描述或路径。
                    </p>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="xtwork-press mt-1"
                      onClick={() => setSearchQuery("")}
                    >
                      清除搜索
                    </Button>
                  </>
                ) : effectiveCategory === "personal" ? (
                  <>
                    <p className="text-sm font-medium text-foreground">个人技能目录中暂无技能</p>
                    <p className="xtwork-cjk-prose max-w-md text-xs text-muted-foreground">
                      你可以在个人目录中创建 SKILL.md，或在对话结束后采纳自动提取的技能建议。
                    </p>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="xtwork-press mt-1"
                      disabled={openingFolder}
                      onClick={() => void handleOpenFolder()}
                    >
                      <FolderOpenIcon className="size-3.5" />
                      打开文件夹
                    </Button>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">当前分类下暂无技能</p>
                )}
              </div>
            ) : (
              <div className="space-y-2.5" data-testid="skills-card-list">
                {filteredSkills.map((skill) => {
                  const isExpanded = expandedSkillIds.has(skill.id);
                  const detailEntry = detailById[skill.id];
                  const isBusy = busySkillIds.has(skill.id);
                  const isConfirmingDelete = confirmDeleteId === skill.id;
                  const isDeleting = deletingSkillId === skill.id;

                  return (
                    <article
                      key={skill.id}
                      data-testid={`skill-card-${skill.id}`}
                      className="rounded-xl border border-border/60 bg-card/50 p-4 shadow-xs/5 transition-colors hover:border-border/90"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <h3
                            className={cn(
                              "truncate text-sm font-semibold text-foreground",
                              !skill.enabled && "text-muted-foreground",
                            )}
                          >
                            {skill.name}
                          </h3>
                          {effectiveCategory === "all" ? (
                            <Badge variant="outline" size="sm">
                              {SKILL_SOURCE_LABELS[skill.source]}
                            </Badge>
                          ) : null}
                        </div>
                        <Switch
                          aria-label={`启用技能 ${skill.name}`}
                          checked={skill.enabled}
                          disabled={isBusy}
                          onCheckedChange={(checked) => void handleToggleSkill(skill, checked)}
                        />
                      </div>

                      <p
                        className={cn(
                          "xtwork-cjk-prose mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground",
                          !skill.enabled && "opacity-75",
                        )}
                      >
                        {skill.description}
                      </p>

                      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            aria-expanded={isExpanded}
                            data-testid={`skill-view-content-${skill.id}`}
                            onClick={() => handleToggleExpand(skill.id)}
                            className="xtwork-press inline-flex cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <ChevronDownIcon
                              className={cn(
                                "size-3.5 motion-safe:transition-transform duration-150",
                                isExpanded && "rotate-180",
                              )}
                            />
                            <span>查看内容</span>
                          </button>

                          {skill.deletable ? (
                            isConfirmingDelete ? (
                              <div className="flex items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="destructive"
                                  className="xtwork-press"
                                  disabled={isDeleting}
                                  data-testid={`skill-confirm-delete-${skill.id}`}
                                  onClick={() => void handleConfirmDelete(skill)}
                                >
                                  {isDeleting ? "删除中..." : "确认删除"}
                                </Button>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  className="xtwork-press"
                                  disabled={isDeleting}
                                  onClick={() => setConfirmDeleteId(null)}
                                >
                                  取消
                                </Button>
                              </div>
                            ) : (
                              <Button
                                type="button"
                                size="xs"
                                variant="ghost-destructive"
                                className="xtwork-press"
                                disabled={deletingSkillId !== null}
                                aria-label={`删除技能 ${skill.name}`}
                                data-testid={`skill-delete-${skill.id}`}
                                onClick={() => setConfirmDeleteId(skill.id)}
                              >
                                <Trash2Icon className="size-3.5" />
                                <span>删除</span>
                              </Button>
                            )
                          ) : null}
                        </div>

                        <code
                          title={skill.path}
                          data-testid={`skill-path-${skill.id}`}
                          className="max-w-full truncate rounded-md border border-border/50 bg-muted/50 px-2 py-0.5 font-mono text-[11px] text-muted-foreground"
                        >
                          {formatMiddleTruncatePath(skill.path)}
                        </code>
                      </div>

                      {isExpanded ? (
                        <div
                          data-testid={`skill-detail-panel-${skill.id}`}
                          className="xtwork-panel-enter-top mt-3 border-t border-border/50 pt-3"
                        >
                          {detailEntry?.status === "loading" || detailEntry === undefined ? (
                            <div className="flex items-center gap-2 py-3 text-xs text-muted-foreground">
                              <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                              <span>正在加载内容...</span>
                            </div>
                          ) : detailEntry.status === "error" ? (
                            <div
                              role="alert"
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive"
                            >
                              <span>加载内容失败：{detailEntry.message}</span>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="xtwork-press"
                                onClick={() => void loadSkillDetail(skill.id, true)}
                              >
                                重试
                              </Button>
                            </div>
                          ) : (
                            <pre
                              data-testid={`skill-content-${skill.id}`}
                              className="max-h-80 overflow-auto rounded-lg border border-border/50 bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-foreground"
                            >
                              {detailEntry.detail.fullContent || detailEntry.detail.content}
                            </pre>
                          )}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        </>
      ) : null}
    </SettingsPageContainer>

    <XtworkSkillImportDialog
      open={importDialogOpen}
      onOpenChange={setImportDialogOpen}
      initialDroppedFiles={droppedImportFiles}
      onClearInitialDroppedFiles={() => setDroppedImportFiles(null)}
      onImportCompleted={(nextSnapshot) => {
        setSnapshot(nextSnapshot);
        invalidateAndRefetchExpanded(nextSnapshot);
      }}
    />
    </div>
  );
}
