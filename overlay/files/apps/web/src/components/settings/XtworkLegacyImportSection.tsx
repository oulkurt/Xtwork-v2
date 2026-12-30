import { useRouter } from "@tanstack/react-router";
import {
  AlertTriangleIcon,
  ArchiveIcon,
  ArrowUpRightIcon,
  BotIcon,
  CheckCircle2Icon,
  ChevronRightIcon,
  DownloadIcon,
  FolderOpenIcon,
  Loader2Icon,
  MessageSquareIcon,
  PaperclipIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  dispatchPlanningChanged,
  importElectronCalendarData,
} from "../planning/calendarClient";
import {
  dispatchVaultChanged,
  getVaultConfig,
  importElectronVaultData,
  selectVaultFolder,
} from "../vault/vaultClient";
import "../xtwork/xtworkMotion.css";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import {
  detectLegacyImportSources,
  executeLegacyConversationImport,
  isLegacyImportDriftedError,
  previewLegacyConversationSource,
  type LegacyConversationImportResult,
  type LegacyConversationPreviewResult,
  type LegacyProjectOverride,
  type LegacySessionImportOutcome,
  type LegacySessionImportOutcomeStatus,
  type LegacySessionPreviewAction,
  type LegacySessionPreviewItem,
  type LegacyWorkspacePreviewGroup,
  type LegacyWorkspaceSyncMode,
  type UnifiedLegacySourceSummary,
} from "./legacyImportClient";

const PREVIEW_ACTION_META: Readonly<
  Record<
    LegacySessionPreviewAction,
    {
      readonly label: string;
      readonly variant: "default" | "secondary" | "outline" | "success" | "warning" | "error";
    }
  >
> = {
  import: { label: "新导入", variant: "default" },
  update: { label: "追加新消息", variant: "secondary" },
  import_as_copy: { label: "新建副本", variant: "warning" },
  assign_project: { label: "补全归属", variant: "secondary" },
  skip_existing: { label: "已存在", variant: "outline" },
  skip_empty: { label: "空会话", variant: "outline" },
  error: { label: "无法解析", variant: "error" },
};

const OUTCOME_STATUS_META: Readonly<
  Record<
    LegacySessionImportOutcomeStatus,
    {
      readonly label: string;
      readonly variant: "default" | "secondary" | "outline" | "success" | "warning" | "error";
    }
  >
> = {
  imported: { label: "已导入", variant: "success" },
  updated: { label: "已追加", variant: "success" },
  imported_as_copy: { label: "已建副本", variant: "warning" },
  project_assigned: { label: "已补全归属", variant: "success" },
  skipped_existing: { label: "已存在", variant: "outline" },
  skipped_empty: { label: "空会话", variant: "outline" },
  failed: { label: "失败", variant: "error" },
};

const WORKSPACE_MODE_META: Readonly<
  Record<
    LegacyWorkspaceSyncMode,
    {
      readonly label: string;
      readonly variant: "default" | "secondary" | "outline" | "success" | "warning" | "error";
    }
  >
> = {
  reuse_existing: { label: "复用项目", variant: "success" },
  create_bound: { label: "新建项目", variant: "default" },
  needs_rebind: { label: "目录缺失", variant: "warning" },
  managed_group: { label: "托管分组", variant: "secondary" },
  keep_scratch: { label: "无项目工作区", variant: "outline" },
};

function normalizeTargetProjectPathKey(rawPath: string): string {
  const trimmed = rawPath.trim().replaceAll("\\", "/").replace(/\/+$/, "");
  if (/^[A-Za-z]:\//.test(trimmed) || /^\/\//.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed || "/";
}

function countDistinctSyncedProjects(
  groups: ReadonlyArray<LegacyWorkspacePreviewGroup>,
): number {
  const keys = new Set<string>();
  for (const group of groups) {
    if (
      group.effectiveMode !== "reuse_existing" &&
      group.effectiveMode !== "create_bound" &&
      group.effectiveMode !== "managed_group"
    ) {
      continue;
    }
    if (group.matchedExistingProject?.projectId) {
      keys.add(`id:${group.matchedExistingProject.projectId}`);
    } else if (group.effectiveTargetPath) {
      keys.add(`path:${normalizeTargetProjectPathKey(group.effectiveTargetPath)}`);
    } else {
      keys.add(`ws:${group.workspaceId}`);
    }
  }
  return keys.size;
}

function distinctSessionWarnings(
  error: string | undefined,
  warnings: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const normalizedError = error?.trim();
  if (normalizedError) seen.add(normalizedError);
  const result: string[] = [];
  for (const warning of warnings) {
    const normalized = warning.trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(warning);
  }
  return result;
}

function previewPriority(session: LegacySessionPreviewItem): number {
  if (session.action === "error") return 0;
  if (session.warnings.length > 0) return 1;
  if (
    session.action === "import" ||
    session.action === "update" ||
    session.action === "import_as_copy" ||
    session.action === "assign_project"
  ) {
    return 2;
  }
  return 3;
}

function outcomePriority(item: LegacySessionImportOutcome): number {
  if (item.status === "failed") return 0;
  if (item.warnings.length > 0) return 1;
  if (
    item.status === "imported" ||
    item.status === "updated" ||
    item.status === "imported_as_copy" ||
    item.status === "project_assigned"
  ) {
    return 2;
  }
  return 3;
}

function splitDisplayChars(value: string): ReadonlyArray<string> {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value),
      (part) => part.segment,
    );
  }
  return Array.from(value);
}

function middleEllipsisSegment(segment: string, maxChars: number): string {
  const chars = splitDisplayChars(segment);
  if (chars.length <= maxChars) return segment;
  const head = Math.ceil((maxChars - 1) / 2);
  const tail = Math.floor((maxChars - 1) / 2);
  return `${chars.slice(0, head).join("")}…${chars.slice(-tail).join("")}`;
}

function shortPathLabel(fullPath: string): string {
  const parts = fullPath.replaceAll("\\", "/").split("/").filter(Boolean);
  if (parts.length === 0) return fullPath;
  const leaf = parts[parts.length - 1]!;
  if (parts.length === 1) return middleEllipsisSegment(fullPath, 28);
  const parent = parts[parts.length - 2]!;
  const parentLen = splitDisplayChars(parent).length;
  const leafLen = splitDisplayChars(leaf).length;
  if (parentLen > 18 || leafLen > 26 || parentLen + leafLen > 36) {
    return `…/${middleEllipsisSegment(leaf, 24)}`;
  }
  if (parts.length === 2) return fullPath;
  return `…/${parent}/${leaf}`;
}

interface ImportOptionsState {
  readonly includeChat: boolean;
  readonly includeAgent: boolean;
  readonly includeArchived: boolean;
}

export interface XtworkLegacyImportSectionProps {
  readonly sectionId?: string;
  readonly title?: string;
  readonly showCalendarAndVaultActions?: boolean;
  readonly onVaultImported?: () => void | Promise<void>;
  readonly onOpenThread?: (threadId: string) => void;
  readonly onOpenArchived?: () => void;
}

export function XtworkLegacyImportSection({
  sectionId = "legacy-import",
  title = "从旧版小瞳 Work 导入",
  showCalendarAndVaultActions = true,
  onVaultImported,
  onOpenThread,
  onOpenArchived,
}: XtworkLegacyImportSectionProps) {
  const desktopSupported = typeof window !== "undefined" && Boolean(window.desktopBridge);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const router = useRouter({ warn: false });

  const [detectState, setDetectState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [detectError, setDetectError] = useState<string | null>(null);
  const [sources, setSources] = useState<ReadonlyArray<UnifiedLegacySourceSummary>>([]);
  const [lastDetectMode, setLastDetectMode] = useState<{
    readonly includeDefaultPaths: boolean;
    readonly customDir?: string | undefined;
  }>({ includeDefaultPaths: true });

  const [auxBusyKey, setAuxBusyKey] = useState<string | null>(null);
  const [auxMessage, setAuxMessage] = useState<string | null>(null);
  const [auxError, setAuxError] = useState<string | null>(null);
  const [pendingVaultSource, setPendingVaultSource] = useState<UnifiedLegacySourceSummary | null>(null);
  const [vaultDialogError, setVaultDialogError] = useState<string | null>(null);

  const [activeSource, setActiveSource] = useState<UnifiedLegacySourceSummary | null>(null);
  const [options, setOptions] = useState<ImportOptionsState>({
    includeChat: true,
    includeAgent: true,
    includeArchived: true,
  });
  const [projectOverrides, setProjectOverrides] = useState<
    Readonly<Record<string, LegacyProjectOverride>>
  >({});
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<LegacyConversationPreviewResult | null>(null);

  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importDrifted, setImportDrifted] = useState(false);
  const [importResult, setImportResult] = useState<LegacyConversationImportResult | null>(null);

  const detectSeqRef = useRef(0);
  const detectAbortRef = useRef<AbortController | null>(null);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const importLockRef = useRef(false);
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const vaultTriggerButtonRef = useRef<HTMLButtonElement | null>(null);
  const resultHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const refreshPreviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const [liveAnnouncement, setLiveAnnouncement] = useState("");

  useEffect(() => {
    return () => {
      detectAbortRef.current?.abort();
      previewAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!importResult) return;
    const succeeded =
      importResult.summary.imported +
      importResult.summary.updated +
      importResult.summary.importedAsCopy +
      (importResult.summary.projectAssigned ?? 0);
    const message =
      importResult.summary.failed > 0
        ? succeeded > 0
          ? `部分对话导入失败，已成功 ${succeeded} 条，仍有 ${importResult.summary.failed} 条失败可重试。`
          : `旧版对话导入失败，共 ${importResult.summary.failed} 条失败可重试。`
        : `旧版对话导入完成，已处理 ${succeeded} 条会话。`;
    setLiveAnnouncement(message);
    requestAnimationFrame(() => {
      resultHeadingRef.current?.focus();
    });
  }, [importResult]);

  useEffect(() => {
    if (!importDrifted) return;
    setLiveAnnouncement("导入内容或状态有变化，请刷新预览。");
    requestAnimationFrame(() => {
      refreshPreviewButtonRef.current?.focus();
    });
  }, [importDrifted]);

  const runDetect = useCallback(
    async (mode: {
      readonly includeDefaultPaths: boolean;
      readonly customDir?: string | undefined;
    }) => {
      detectAbortRef.current?.abort();
      const controller = new AbortController();
      detectAbortRef.current = controller;
      const seq = ++detectSeqRef.current;

      setLastDetectMode(mode);
      setDetectState("loading");
      setDetectError(null);
      setAuxError(null);

      try {
        const found = await detectLegacyImportSources(
          {
            ...mode,
            includeCalendarAndVault: showCalendarAndVaultActions,
          },
          controller.signal,
        );
        if (seq !== detectSeqRef.current || controller.signal.aborted) return;
        setSources(found);
        setDetectState("ready");
      } catch (error) {
        if (seq !== detectSeqRef.current || controller.signal.aborted) return;
        setDetectError(error instanceof Error ? error.message : "检测旧版目录失败，请稍后重试。");
        setDetectState("error");
      }
    },
    [showCalendarAndVaultActions],
  );

  const handleDetectDefaultSources = () => {
    void runDetect({ includeDefaultPaths: true });
  };

  const handlePickCustomDir = async () => {
    const picked = await window.desktopBridge?.pickFolder?.();
    if (!picked) return;
    await runDetect({ includeDefaultPaths: false, customDir: picked });
  };

  const runPreview = useCallback(
    async (
      source: UnifiedLegacySourceSummary,
      nextOptions: ImportOptionsState,
      nextOverrides: Readonly<Record<string, LegacyProjectOverride>>,
    ) => {
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const seq = ++previewSeqRef.current;

      setPreviewLoading(true);
      setPreviewError(null);
      setImportError(null);
      setImportDrifted(false);
      setLiveAnnouncement("");

      const overrideList = Object.values(nextOverrides);
      try {
        const data = await previewLegacyConversationSource(
          {
            sourceDir: source.sourceDir,
            label: source.label,
            includeChat: nextOptions.includeChat,
            includeAgent: nextOptions.includeAgent,
            includeArchived: nextOptions.includeArchived,
            ...(overrideList.length > 0 ? { projectOverrides: overrideList } : {}),
          },
          controller.signal,
        );
        if (seq !== previewSeqRef.current || controller.signal.aborted) return;
        setPreview(data);
      } catch (error) {
        if (seq !== previewSeqRef.current || controller.signal.aborted) return;
        setPreview(null);
        setPreviewError(error instanceof Error ? error.message : "生成导入预览失败，请稍后重试。");
      } finally {
        if (seq === previewSeqRef.current && !controller.signal.aborted) {
          setPreviewLoading(false);
        }
      }
    },
    [],
  );

  const handleOpenPreview = (
    source: UnifiedLegacySourceSummary,
    triggerEl?: HTMLButtonElement | null,
  ) => {
    if (triggerEl) {
      triggerButtonRef.current = triggerEl;
    }
    const initialOptions: ImportOptionsState = {
      includeChat: true,
      includeAgent: true,
      includeArchived: true,
    };
    const emptyOverrides: Readonly<Record<string, LegacyProjectOverride>> = {};
    setActiveSource(source);
    setOptions(initialOptions);
    setProjectOverrides(emptyOverrides);
    setPreview(null);
    setPreviewError(null);
    setImportResult(null);
    setImportError(null);
    setImportDrifted(false);
    setLiveAnnouncement("");
    void runPreview(source, initialOptions, emptyOverrides);
  };

  const handleCloseDialog = (restoreFocus = true) => {
    if (importing) return;
    previewAbortRef.current?.abort();
    setActiveSource(null);
    setProjectOverrides({});
    setPreview(null);
    setPreviewError(null);
    setImportError(null);
    setImportDrifted(false);
    setImportResult(null);
    setLiveAnnouncement("");
    if (restoreFocus) {
      const target = triggerButtonRef.current;
      requestAnimationFrame(() => {
        target?.focus();
      });
    }
  };

  const handleUpdateOptions = (patch: Partial<ImportOptionsState>) => {
    if (!activeSource || importing) return;
    const next: ImportOptionsState = { ...options, ...patch };
    setOptions(next);
    setImportResult(null);
    setLiveAnnouncement("");
    void runPreview(activeSource, next, projectOverrides);
  };

  const handleSetWorkspaceOverride = (
    workspaceId: string,
    override: LegacyProjectOverride | null,
  ) => {
    if (!activeSource || importing) return;
    const next: Record<string, LegacyProjectOverride> = { ...projectOverrides };
    if (override === null) {
      delete next[workspaceId];
    } else {
      next[workspaceId] = override;
    }
    setProjectOverrides(next);
    setImportResult(null);
    setLiveAnnouncement("");
    void runPreview(activeSource, options, next);
  };

  const handlePickWorkspaceDir = async (group: LegacyWorkspacePreviewGroup) => {
    if (!activeSource || importing) return;
    const picked = await window.desktopBridge?.pickFolder?.();
    if (!picked) return;
    handleSetWorkspaceOverride(group.workspaceId, {
      workspaceId: group.workspaceId,
      mode: "bind_path",
      customPath: picked,
    });
  };

  const handleRefreshPreviewFromResult = () => {
    if (!activeSource || importing) return;
    setImportResult(null);
    setImportError(null);
    setImportDrifted(false);
    setPreview(null);
    setPreviewError(null);
    setLiveAnnouncement("");
    requestAnimationFrame(() => {
      resultHeadingRef.current?.focus();
    });
    void runPreview(activeSource, options, projectOverrides);
  };

  const handleConfirmImport = async (retrySessionKeys?: ReadonlyArray<string>) => {
    if (!activeSource || !preview || importLockRef.current || previewLoading) return;
    importLockRef.current = true;
    setImporting(true);
    setImportError(null);
    setImportDrifted(false);

    const overrideList = Object.values(projectOverrides);
    try {
      const result = await executeLegacyConversationImport({
        sourceDir: activeSource.sourceDir,
        label: activeSource.label,
        includeChat: options.includeChat,
        includeAgent: options.includeAgent,
        includeArchived: options.includeArchived,
        ...(overrideList.length > 0 ? { projectOverrides: overrideList } : {}),
        expectedPreviewFingerprint: preview.previewFingerprint,
        ...(retrySessionKeys && retrySessionKeys.length > 0 ? { retrySessionKeys } : {}),
      });
      setImportResult(result);
    } catch (error) {
      if (isLegacyImportDriftedError(error)) {
        setImportDrifted(true);
      }
      setImportError(error instanceof Error ? error.message : "导入旧版对话失败，请稍后重试。");
    } finally {
      importLockRef.current = false;
      setImporting(false);
    }
  };

  const handleImportCalendar = async (source: UnifiedLegacySourceSummary) => {
    const key = `calendar:${source.sourceDir}`;
    if (auxBusyKey !== null) return;
    setAuxBusyKey(key);
    setAuxError(null);
    setAuxMessage(null);
    try {
      const result = await importElectronCalendarData(source.sourceDir);
      dispatchPlanningChanged(["events", "groups", "tags", "reminders"]);
      const skippedText =
        result.skippedExisting > 0 ? `，跳过 ${result.skippedExisting} 条已存在项` : "";
      setAuxMessage(
        `已从「${source.label}」导入 ${result.eventsImported} 条日程、${result.groupsImported} 个分类、${result.tagsImported} 个标签、${result.remindersImported} 条提醒${skippedText}。`,
      );
    } catch (error) {
      setAuxError(error instanceof Error ? error.message : "导入旧版日程失败");
    } finally {
      setAuxBusyKey(null);
    }
  };

  const handleOpenVaultConfirm = (
    source: UnifiedLegacySourceSummary,
    triggerEl?: HTMLButtonElement | null,
  ) => {
    if (auxBusyKey !== null) return;
    if (triggerEl) {
      vaultTriggerButtonRef.current = triggerEl;
    }
    setVaultDialogError(null);
    setAuxError(null);
    setPendingVaultSource(source);
  };

  const handleCloseVaultDialog = () => {
    if (auxBusyKey !== null) return;
    setPendingVaultSource(null);
    setVaultDialogError(null);
  };

  const handleConfirmImportVault = async () => {
    if (!pendingVaultSource?.vaultRootPath || auxBusyKey !== null) return;
    const source = pendingVaultSource;
    const key = `vault:${source.sourceDir}`;
    setAuxBusyKey(key);
    setAuxError(null);
    setAuxMessage(null);
    setVaultDialogError(null);
    try {
      const result = await importElectronVaultData(source.sourceDir, source.vaultRootPath!);
      dispatchVaultChanged();
      await onVaultImported?.();
      setPendingVaultSource(null);
      setAuxMessage(
        result.alreadyConfigured
          ? `已连接「${result.summary.displayName}」，保留现有设置。`
          : `已只读连接「${result.summary.displayName}」，不复制笔记。可在插件设置里开启写入。`,
      );
    } catch (error) {
      setVaultDialogError(error instanceof Error ? error.message : "连接旧版笔记库失败");
    } finally {
      setAuxBusyKey(null);
    }
  };

  const handlePickAndConnectVault = async () => {
    if (!pendingVaultSource || auxBusyKey !== null) return;
    const picked = await window.desktopBridge?.pickFolder?.();
    if (!picked) return;
    const key = `vault:${pendingVaultSource.sourceDir}`;
    setAuxBusyKey(key);
    setAuxError(null);
    setAuxMessage(null);
    setVaultDialogError(null);
    try {
      const before = await getVaultConfig().catch(() => ({ summary: null, configured: false }));
      const summary = await selectVaultFolder({ rootPath: picked });
      dispatchVaultChanged();
      await onVaultImported?.();
      setPendingVaultSource(null);
      const keptExisting = before.summary?.vaultId === summary.vaultId;
      setAuxMessage(
        keptExisting
          ? `已连接「${summary.displayName}」，保留现有设置。`
          : `已只读连接「${summary.displayName}」，不复制笔记。可在插件设置里开启写入。`,
      );
    } catch (error) {
      setVaultDialogError(error instanceof Error ? error.message : "连接本机笔记库文件夹失败");
    } finally {
      setAuxBusyKey(null);
    }
  };

  const navigateToThread = (threadId: string) => {
    if (onOpenThread) {
      onOpenThread(threadId);
      handleCloseDialog(false);
      return;
    }
    if (router && primaryEnvironmentId) {
      void router.navigate({
        to: "/$environmentId/$threadId",
        params: {
          environmentId: primaryEnvironmentId,
          threadId,
        },
      });
      handleCloseDialog(false);
    }
  };

  const navigateToArchived = () => {
    if (onOpenArchived) {
      onOpenArchived();
      handleCloseDialog(false);
      return;
    }
    if (router) {
      void router.navigate({ to: "/settings/archived" });
      handleCloseDialog(false);
    }
  };

  const sortedPreviewSessions = useMemo(() => {
    if (!preview) return [];
    return [...preview.sessions].sort((a, b) => previewPriority(a) - previewPriority(b));
  }, [preview]);

  const sortedOutcomeItems = useMemo(() => {
    if (!importResult) return [];
    return [...importResult.items].sort((a, b) => outcomePriority(a) - outcomePriority(b));
  }, [importResult]);

  const workspaceGroups = preview?.workspaces ?? [];
  const syncedProjectCount = countDistinctSyncedProjects(workspaceGroups);
  const totalAssignProjectPreview = preview
    ? (preview.counts.chat.assignableProject ?? 0) + (preview.counts.agent.assignableProject ?? 0)
    : 0;
  const totalWritePreview = preview
    ? preview.counts.chat.importable +
      preview.counts.chat.updatable +
      preview.counts.chat.importAsCopy +
      preview.counts.agent.importable +
      preview.counts.agent.updatable +
      preview.counts.agent.importAsCopy
    : 0;
  const totalActionable = totalWritePreview + totalAssignProjectPreview;
  const hasPendingKeepScratchOverride = Boolean(
    preview &&
      workspaceGroups.some(
        (group) =>
          projectOverrides[group.workspaceId]?.mode === "keep_scratch" &&
          group.effectiveMode === "keep_scratch" &&
          group.skipExistingCount > 0,
      ),
  );

  const totalMessagesPreview = preview
    ? preview.counts.chat.messages + preview.counts.agent.messages
    : 0;
  const totalRawLinesPreview = preview
    ? preview.counts.chat.rawLines + preview.counts.agent.rawLines
    : 0;
  const totalSkippedExistingPreview = preview
    ? preview.counts.chat.alreadyImported + preview.counts.agent.alreadyImported
    : 0;
  const totalCorruptedPreview = preview
    ? preview.counts.chat.corrupted + preview.counts.agent.corrupted
    : 0;
  const totalSessionsPreview = preview
    ? preview.counts.chat.total + preview.counts.agent.total
    : 0;
  const scratchUnavailableBlocked = Boolean(
    preview && (preview.needsScratchWorkspace ?? true) && !preview.targetWorkspace.available,
  );
  const hasScratchTargetPreview = Boolean(
    preview &&
      ((options.includeChat && preview.counts.chat.total > 0) ||
        preview.sessions.some((session) => session.targetProjectTitle === "无项目工作区") ||
        syncedProjectCount === 0),
  );
  const dialogTargetSummary =
    syncedProjectCount > 0 && hasScratchTargetPreview
      ? `→ ${syncedProjectCount} 个项目 + 无项目工作区`
      : syncedProjectCount > 0
        ? `→ ${syncedProjectCount} 个项目`
        : "→ 无项目工作区";
  const confirmButtonLabel =
    totalAssignProjectPreview > 0 && totalWritePreview === 0
      ? `确认补全归属（${totalAssignProjectPreview} 条会话）`
      : totalAssignProjectPreview > 0
        ? `确认导入与补全（${totalActionable} 条会话）`
        : totalActionable === 0 && hasPendingKeepScratchOverride
          ? "保存当前选择"
          : `确认导入（${totalActionable} 条会话）`;
  const isValidNoWritablePreview = Boolean(
    !importResult &&
      !previewLoading &&
      !previewError &&
      !importError &&
      !importDrifted &&
      preview &&
      !scratchUnavailableBlocked &&
      totalActionable === 0 &&
      !hasPendingKeepScratchOverride,
  );
  const isAllAlreadyImportedPreview = Boolean(
    isValidNoWritablePreview &&
      preview &&
      preview.indexDiagnostics.length === 0 &&
      totalSessionsPreview > 0 &&
      totalSkippedExistingPreview === totalSessionsPreview &&
      totalCorruptedPreview === 0,
  );

  const failedOutcomeKeys = importResult
    ? importResult.items.filter((item) => item.status === "failed").map((item) => item.sessionKey)
    : [];

  const succeededOutcomeCount = importResult
    ? importResult.summary.imported +
      importResult.summary.updated +
      importResult.summary.importedAsCopy +
      (importResult.summary.projectAssigned ?? 0)
    : 0;
  const hasActionableResultStep = Boolean(
    activeSource && (importDrifted || failedOutcomeKeys.length > 0),
  );

  const resultDialogTitle = !importResult
    ? isAllAlreadyImportedPreview
      ? `所选 ${totalSkippedExistingPreview} 条会话已导入`
      : "确认导入旧版对话"
    : importResult.summary.failed > 0
      ? succeededOutcomeCount > 0
        ? `部分对话导入失败（${importResult.summary.failed} 条需处理）`
        : "旧版对话导入失败"
      : succeededOutcomeCount === 0 && hasPendingKeepScratchOverride
        ? "已保存当前选择"
        : "旧版对话导入完成";

  if (!desktopSupported) {
    return (
      <SettingsSection id={sectionId} title={title} icon={<DownloadIcon className="size-4" />}>
        <div className="px-4 py-4 text-sm text-muted-foreground">
          旧版数据导入仅在本机桌面客户端中可用。
        </div>
      </SettingsSection>
    );
  }

  return (
    <>
      <SettingsSection
        id={sectionId}
        title={title}
        icon={<DownloadIcon className="size-4" />}
        headerAction={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={detectState === "loading" || auxBusyKey !== null}
              className="xtwork-press"
              onClick={handleDetectDefaultSources}
            >
              {detectState === "loading" && lastDetectMode.includeDefaultPaths ? (
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3.5" />
              )}
              {detectState === "ready" ? "重新检测" : "检测本机旧版目录"}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={detectState === "loading" || auxBusyKey !== null}
              className="xtwork-press"
              onClick={() => void handlePickCustomDir()}
            >
              <FolderOpenIcon className="size-3.5" />
              选择旧目录或备份
            </Button>
          </div>
        }
      >
        {detectState === "error" && detectError ? (
          <div className="px-4 py-3">
            <Alert variant="error">
              <AlertTriangleIcon />
              <AlertTitle>检测旧版目录失败</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{detectError}</span>
                <Button
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  onClick={() => void runDetect(lastDetectMode)}
                >
                  重试检测
                </Button>
              </AlertDescription>
            </Alert>
          </div>
        ) : null}

        {auxError ? (
          <div className="px-4 py-3">
            <Alert variant="error">
              <AlertTriangleIcon />
              <AlertTitle>导入失败</AlertTitle>
              <AlertDescription>{auxError}</AlertDescription>
            </Alert>
          </div>
        ) : null}

        {auxMessage ? (
          <div
            className="flex items-center gap-2 px-4 py-3 text-xs text-foreground"
            data-testid="electron-import-status"
          >
            <CheckCircle2Icon className="size-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span>{auxMessage}</span>
          </div>
        ) : null}

        {detectState === "idle" ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">
            {showCalendarAndVaultActions
              ? "支持从旧版小瞳 Work（含开发版与备份目录）导入普通对话、Agent 会话及附件，并同步原项目工作区与名称（含日程与笔记库入口）。未点击检测前不会读取本机目录。"
              : "支持从旧版小瞳 Work（含开发版与备份目录）导入对话、Agent 会话及附件，并同步原项目工作区与名称（日程和笔记库可在「插件」中导入）。点击检测后才会读取本机目录，不改动旧文件。"}
          </div>
        ) : detectState === "loading" ? (
          <div className="flex items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
            <Loader2Icon className="size-4 motion-safe:animate-spin" />
            <span>正在扫描旧版数据目录…</span>
          </div>
        ) : detectState === "ready" && sources.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">
            {showCalendarAndVaultActions
              ? "未检测到旧版小瞳 Work 数据目录（.xiaotong-work、.xiaotong-work-dev）。如数据存放在备份文件夹中，请点击右上角「选择旧目录或备份」。"
              : "未检测到包含旧版对话或 Agent 记录的小瞳 Work 目录（.xiaotong-work、.xiaotong-work-dev）。如数据存放在备份文件夹中，请点击右上角「选择旧目录或备份」；日程和笔记库可在「插件」中导入。"}
          </div>
        ) : (
          sources.map((source) => {
            const calendarBusy = auxBusyKey === `calendar:${source.sourceDir}`;
            const vaultBusy = auxBusyKey === `vault:${source.sourceDir}`;
            const anyAuxBusy = auxBusyKey !== null;
            const hasConversationData =
              source.hasConversations ||
              source.hasAgentSessions ||
              source.indexDiagnostics.length > 0;
            const summaryParts: string[] = [];
            if (source.hasConversations) {
              summaryParts.push(`普通对话 ${source.chatConversationCount} 条`);
            }
            if (source.hasAgentSessions) {
              summaryParts.push(`Agent 会话 ${source.agentSessionCount} 条`);
            }
            if (showCalendarAndVaultActions && source.planningDbPath) {
              if (source.planningDbError) {
                summaryParts.push("日程数据库读取失败");
              } else {
                summaryParts.push(
                  `日程 ${source.calendarEventCount} 条，分类 ${source.calendarGroupCount} 个，提醒 ${source.calendarReminderCount} 条`,
                );
              }
            }
            if (showCalendarAndVaultActions && source.vaultRootPath) {
              const vaultName = source.vaultDisplayName ?? shortPathLabel(source.vaultRootPath);
              summaryParts.push(`笔记库 ${vaultName}`);
            }

            return (
              <SettingsRow
                key={source.sourceDir}
                title={<span>{source.label}</span>}
                description={
                  <span className="xtwork-tabular">
                    {summaryParts.join(" · ") || "目录存在但未发现可导入内容"}
                  </span>
                }
                status={
                  <div className="min-w-0 max-w-full space-y-1 pt-1">
                    <details className="group min-w-0 max-w-full text-xs text-muted-foreground">
                      <summary
                        title={source.sourceDir}
                        className="flex max-w-full min-w-0 cursor-pointer list-none items-start gap-1 rounded-sm select-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
                      >
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="mt-0.5 size-3.5 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                        />
                        <span className="shrink-0 whitespace-nowrap">
                          目录位置<span className="group-open:hidden">：</span>
                        </span>
                        <span className="min-w-0 flex-1 break-all [overflow-wrap:anywhere] group-open:hidden">
                          {shortPathLabel(source.sourceDir)}
                        </span>
                      </summary>
                      <div className="mt-1 select-text pl-4.5 break-all [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground">
                        {source.sourceDir}
                      </div>
                    </details>
                    {showCalendarAndVaultActions && source.planningDbPath && source.planningDbError ? (
                      <div
                        role="alert"
                        className="flex min-w-0 items-start gap-1.5 text-xs text-destructive"
                      >
                        <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 break-words">{source.planningDbError}</span>
                      </div>
                    ) : null}
                    {showCalendarAndVaultActions && source.vaultRootPath ? (
                      <details className="group min-w-0 max-w-full text-xs text-muted-foreground">
                        <summary
                          title={source.vaultRootPath}
                          className="flex max-w-full min-w-0 cursor-pointer list-none items-start gap-1 rounded-sm select-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
                        >
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="mt-0.5 size-3.5 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                          />
                          <span className="shrink-0 whitespace-nowrap">
                            笔记库文件夹
                            <span className="group-open:hidden">：</span>
                          </span>
                          <span className="min-w-0 flex-1 break-all [overflow-wrap:anywhere] group-open:hidden">
                            {shortPathLabel(source.vaultRootPath)}
                          </span>
                        </summary>
                        <div className="mt-1 select-text pl-4.5 break-all [overflow-wrap:anywhere] font-mono text-[11px] text-muted-foreground">
                          {source.vaultRootPath}
                        </div>
                      </details>
                    ) : null}
                    {source.indexDiagnostics.map((diag, idx) => (
                      <div
                        key={`${diag.kind}:${diag.code}:${idx}`}
                        className="flex min-w-0 items-start gap-1.5 text-xs text-amber-800 dark:text-amber-300"
                      >
                        <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
                        <span className="min-w-0 break-words">{diag.message}</span>
                      </div>
                    ))}
                  </div>
                }
                control={
                  <div className="flex flex-wrap items-center gap-2">
                    {hasConversationData ? (
                      <Button
                        size="xs"
                        variant="default"
                        aria-label={`预览并导入对话：${source.label}`}
                        disabled={anyAuxBusy}
                        className="xtwork-press"
                        onClick={(event) => handleOpenPreview(source, event.currentTarget)}
                      >
                        <DownloadIcon className="size-3.5" />
                        预览并导入对话
                      </Button>
                    ) : null}
                    {showCalendarAndVaultActions && source.planningDbPath ? (
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={`导入日程：${source.label}`}
                        disabled={anyAuxBusy || Boolean(source.planningDbError)}
                        className="xtwork-press"
                        onClick={() => void handleImportCalendar(source)}
                      >
                        {calendarBusy ? "正在导入…" : "导入日程"}
                      </Button>
                    ) : null}
                    {showCalendarAndVaultActions && source.vaultRootPath ? (
                      <Button
                        size="xs"
                        variant="outline"
                        aria-label={`连接笔记库：${source.label}`}
                        disabled={anyAuxBusy}
                        onClick={(event) => handleOpenVaultConfirm(source, event.currentTarget)}
                      >
                        {vaultBusy ? "正在连接…" : "连接笔记库"}
                      </Button>
                    ) : null}
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      <Dialog
        open={activeSource !== null}
        onOpenChange={(open) => {
          if (!open) handleCloseDialog();
        }}
      >
        <DialogPopup
          className="flex max-h-[calc(100dvh-1.5rem)] max-w-xl flex-col overflow-hidden"
          showCloseButton={!importing}
          finalFocus={triggerButtonRef}
        >
          <DialogHeader className="shrink-0 pr-8">
            <DialogTitle
              ref={resultHeadingRef}
              tabIndex={-1}
              className="outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {resultDialogTitle}
            </DialogTitle>
            {activeSource ? (
              <DialogDescription className="flex flex-wrap items-baseline gap-x-1 gap-y-0.5">
                <span className="min-w-0 break-words">
                  <span className="whitespace-nowrap">来源：</span>
                  {activeSource.label}
                </span>
                <span className="whitespace-nowrap">{dialogTargetSummary}</span>
              </DialogDescription>
            ) : null}
          </DialogHeader>

          <span role="status" aria-live="polite" aria-atomic="true" className="sr-only">
            {liveAnnouncement}
          </span>

          <DialogPanel className="min-h-0 flex-1 space-y-3 overflow-y-auto">
            {importResult ? (
              <div className="xtwork-enter space-y-3">
                {importError ? (
                  <Alert variant={importDrifted ? "warning" : "error"}>
                    <AlertTriangleIcon />
                    <AlertTitle>
                      {importDrifted ? "导入内容或状态有变化，请刷新预览" : "重试未完成"}
                    </AlertTitle>
                    <AlertDescription>
                      {importResult.summary.failed > 0
                        ? succeededOutcomeCount > 0
                          ? `已成功 ${succeededOutcomeCount} 条，仍有 ${importResult.summary.failed} 条失败。${importError}`
                          : `${importResult.summary.failed} 条会话失败。${importError}`
                        : importError}
                    </AlertDescription>
                  </Alert>
                ) : importResult.summary.failed > 0 ? (
                  <Alert variant="error">
                    <AlertTriangleIcon />
                    <AlertTitle>
                      {succeededOutcomeCount > 0
                        ? `已成功处理 ${succeededOutcomeCount} 条，仍有 ${importResult.summary.failed} 条失败`
                        : `${importResult.summary.failed} 条会话导入失败`}
                    </AlertTitle>
                    <AlertDescription>
                      失败条目已置顶显示，排查后可点击底部「重试失败项」单独补导。
                    </AlertDescription>
                  </Alert>
                ) : null}

                <div className="xtwork-tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  <span>
                    新增 <strong className="text-foreground">{importResult.summary.imported + importResult.summary.importedAsCopy}</strong>
                  </span>
                  {importResult.summary.updated > 0 ? (
                    <span>
                      追加 <strong className="text-foreground">{importResult.summary.updated}</strong>
                    </span>
                  ) : null}
                  {(importResult.summary.projectAssigned ?? 0) > 0 ? (
                    <span>
                      补全归属 <strong className="text-foreground">{importResult.summary.projectAssigned}</strong>
                    </span>
                  ) : null}
                  {(importResult.summary.projectsSynced ?? 0) > 0 ? (
                    <span>
                      同步项目 <strong className="text-foreground">{importResult.summary.projectsSynced}</strong>
                    </span>
                  ) : null}
                  {importResult.summary.skippedExisting > 0 ? (
                    <span>已存在跳过 {importResult.summary.skippedExisting}</span>
                  ) : null}
                  <span>新增消息 {importResult.summary.messagesImported} 条（原始 {importResult.summary.rawLinesProcessed} 行）</span>
                  {importResult.summary.attachmentsImported > 0 ? (
                    <span>附件 {importResult.summary.attachmentsImported} 个</span>
                  ) : null}
                  {importResult.summary.attachmentsMissing > 0 ? (
                    <span className="text-amber-800 dark:text-amber-300">
                      缺失附件 {importResult.summary.attachmentsMissing} 个
                    </span>
                  ) : null}
                  {importResult.summary.corruptedLines > 0 ? (
                    <span className="text-amber-800 dark:text-amber-300">
                      损坏行 {importResult.summary.corruptedLines} 条
                    </span>
                  ) : null}
                </div>

                <div className="divide-y divide-border rounded-lg border border-border">
                  {sortedOutcomeItems.map((item) => {
                    const meta = OUTCOME_STATUS_META[item.status];
                    const canOpen = Boolean(item.threadId);
                    const warnings = distinctSessionWarnings(item.error, item.warnings);
                    return (
                      <div key={item.sessionKey} className="px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            {item.kind === "agent" ? (
                              <BotIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            )}
                            <span className="truncate font-medium text-foreground">{item.title}</span>
                            <Badge variant={meta.variant} size="sm">
                              {meta.label}
                            </Badge>
                            {item.projectTitle && item.projectTitle !== "无项目工作区" ? (
                              <Badge variant="outline" size="sm">
                                {item.projectTitle}
                              </Badge>
                            ) : null}
                            {item.archived ? (
                              <Badge variant="outline" size="sm">
                                已归档
                              </Badge>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {canOpen && item.archived ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={importing}
                                aria-label={`查看归档：${item.title}`}
                                className="xtwork-press"
                                onClick={navigateToArchived}
                              >
                                <ArchiveIcon className="size-3" />
                                查看归档
                              </Button>
                            ) : canOpen && item.threadId ? (
                              <Button
                                size="xs"
                                variant="outline"
                                disabled={importing}
                                aria-label={`打开对话：${item.title}`}
                                className="xtwork-press"
                                onClick={() => navigateToThread(item.threadId!)}
                              >
                                <ArrowUpRightIcon className="size-3" />
                                打开对话
                              </Button>
                            ) : null}
                          </div>
                        </div>
                        <div className="xtwork-tabular mt-1 text-muted-foreground">
                          新增消息 {item.messageCount} 条 · 原始 {item.rawLineCount} 行
                          {item.attachmentsImported > 0 ? ` · 附件 ${item.attachmentsImported} 个` : ""}
                        </div>
                        {item.error ? (
                          <div role="alert" className="mt-1 text-destructive">
                            {item.error}
                          </div>
                        ) : null}
                        {warnings.length > 0 ? (
                          <ul className="mt-1 space-y-0.5 text-amber-800 dark:text-amber-300">
                            {warnings.map((warning, wIdx) => (
                              <li key={`${item.sessionKey}:w:${wIdx}`}>· {warning}</li>
                            ))}
                          </ul>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      aria-label="导入普通对话"
                      checked={options.includeChat}
                      disabled={importing}
                      onCheckedChange={(checked) =>
                        handleUpdateOptions({ includeChat: checked === true })
                      }
                    />
                    <span>普通对话</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      aria-label="导入 Agent 会话"
                      checked={options.includeAgent}
                      disabled={importing}
                      onCheckedChange={(checked) =>
                        handleUpdateOptions({ includeAgent: checked === true })
                      }
                    />
                    <span>Agent 会话</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5">
                    <Checkbox
                      aria-label="包含已归档对话"
                      checked={options.includeArchived}
                      disabled={importing}
                      onCheckedChange={(checked) =>
                        handleUpdateOptions({ includeArchived: checked === true })
                      }
                    />
                    <span>包含已归档</span>
                  </label>
                </div>

                {previewLoading ? (
                  <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                    <Loader2Icon className="size-4 motion-safe:animate-spin" />
                    <span>正在扫描旧版记录并校验附件…</span>
                  </div>
                ) : previewError ? (
                  <Alert variant="error">
                    <AlertTriangleIcon />
                    <AlertTitle>预览加载失败</AlertTitle>
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                      <span>{previewError}</span>
                      {activeSource ? (
                        <Button
                          size="xs"
                          variant="outline"
                          className="xtwork-press"
                          onClick={() => void runPreview(activeSource, options, projectOverrides)}
                        >
                          重新预览
                        </Button>
                      ) : null}
                    </AlertDescription>
                  </Alert>
                ) : preview ? (
                  <div className="xtwork-enter space-y-3">
                    {importError ? (
                      <Alert variant={importDrifted ? "warning" : "error"}>
                        <AlertTriangleIcon />
                        <AlertTitle>
                          {importDrifted ? "导入内容或状态有变化，请刷新预览" : "导入失败"}
                        </AlertTitle>
                        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                          <span>{importError}</span>
                          {importDrifted && activeSource ? (
                            <Button
                              ref={refreshPreviewButtonRef}
                              size="xs"
                              variant="outline"
                              className="xtwork-press"
                              onClick={() => void runPreview(activeSource, options, projectOverrides)}
                            >
                              刷新预览
                            </Button>
                          ) : null}
                        </AlertDescription>
                      </Alert>
                    ) : null}

                    {scratchUnavailableBlocked ? (
                      <Alert variant="error">
                        <AlertTriangleIcon />
                        <AlertTitle>目标工作区暂不可用</AlertTitle>
                        <AlertDescription>
                          {preview.targetWorkspace.unavailableReason ??
                            "请先在「通用设置 → 无项目工作区」配置有效目录。"}
                        </AlertDescription>
                      </Alert>
                    ) : null}

                    {isAllAlreadyImportedPreview ? (
                      <div className="text-xs text-muted-foreground">
                        没有新增消息，无需再次导入。
                      </div>
                    ) : null}

                    <div className="xtwork-tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                      {!isAllAlreadyImportedPreview ? (
                        <>
                          {totalWritePreview > 0 ? (
                            <span>
                              待写入 <strong className="text-foreground">{totalWritePreview}</strong>{" "}
                              条会话
                            </span>
                          ) : null}
                          {totalAssignProjectPreview > 0 ? (
                            <span>
                              可补全归属{" "}
                              <strong className="text-foreground">{totalAssignProjectPreview}</strong>{" "}
                              条
                            </span>
                          ) : null}
                          {totalWritePreview === 0 && totalAssignProjectPreview === 0 ? (
                            <span>
                              待写入 <strong className="text-foreground">0</strong> 条会话
                            </span>
                          ) : null}
                          {totalSkippedExistingPreview > 0 ? (
                            <span>已存在跳过 {totalSkippedExistingPreview} 条</span>
                          ) : null}
                        </>
                      ) : null}
                      <span>
                        消息 {totalMessagesPreview} 条 / 原始 {totalRawLinesPreview} 行
                      </span>
                      {preview.counts.attachments.totalReferenced > 0 ? (
                        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                          <span className="inline-flex items-center gap-1">
                            <PaperclipIcon className="size-3" />
                            附件{" "}
                            {preview.counts.attachments.importableImages +
                              preview.counts.attachments.importableFiles}{" "}
                            个
                          </span>
                          {preview.counts.attachments.missing > 0 ? (
                            <span className="text-amber-800 dark:text-amber-300">
                              · 缺失 {preview.counts.attachments.missing} 个
                            </span>
                          ) : null}
                          {preview.counts.attachments.oversized > 0 ? (
                            <span className="text-amber-800 dark:text-amber-300">
                              · 超限跳过 {preview.counts.attachments.oversized} 个
                            </span>
                          ) : null}
                          {preview.counts.attachments.blockedExternal > 0 ? (
                            <span className="text-amber-800 dark:text-amber-300">
                              · 外部跳过 {preview.counts.attachments.blockedExternal} 个
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                      {totalCorruptedPreview > 0 ? (
                        <span className="text-amber-800 dark:text-amber-300">
                          {totalCorruptedPreview} 个会话含损坏记录
                        </span>
                      ) : null}
                    </div>

                    {!preview.modelStatus.hasConfiguredModel ? (
                      <div className="text-xs text-muted-foreground">
                        当前未配置默认模型：仍会完整保留历史对话，不会自动发起任何模型请求。
                      </div>
                    ) : null}

                    {preview.indexDiagnostics.length > 0 ? (
                      <Alert variant="warning">
                        <AlertTriangleIcon />
                        <AlertTitle>索引异常提示</AlertTitle>
                        <AlertDescription>
                          <ul className="space-y-0.5">
                            {preview.indexDiagnostics.map((diag, idx) => (
                              <li key={`${diag.kind}:${diag.code}:${idx}`}>· {diag.message}</li>
                            ))}
                          </ul>
                        </AlertDescription>
                      </Alert>
                    ) : null}

                    {workspaceGroups.length > 0 ? (
                      <div
                        className="divide-y divide-border rounded-lg border border-border"
                        data-testid="legacy-workspace-sync-list"
                      >
                        <div className="flex items-center justify-between px-3 py-1.5 text-xs">
                          <span className="font-medium text-foreground">项目同步</span>
                          <span
                            className="xtwork-tabular text-muted-foreground"
                            data-testid="legacy-workspace-sync-count"
                          >
                            {syncedProjectCount} 个项目
                          </span>
                        </div>
                        {workspaceGroups.map((group) => {
                          const modeMeta = WORKSPACE_MODE_META[group.effectiveMode];
                          const override = projectOverrides[group.workspaceId];
                          const displayPath =
                            group.effectiveMode === "keep_scratch"
                              ? undefined
                              : (group.effectiveTargetPath ?? group.originalRootPath);
                          return (
                            <div
                              key={group.workspaceId}
                              data-testid={`legacy-workspace-row-${group.workspaceId}`}
                              className="space-y-1 px-3 py-2 text-xs"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                  <span className="truncate font-medium text-foreground">
                                    {group.effectiveTitle}
                                  </span>
                                  <Badge variant={modeMeta.variant} size="sm">
                                    {modeMeta.label}
                                  </Badge>
                                  <span className="xtwork-tabular shrink-0 text-muted-foreground">
                                    {group.sessionCount} 条
                                    {group.assignProjectCount > 0
                                      ? ` · 补全 ${group.assignProjectCount}`
                                      : ""}
                                  </span>
                                </div>
                                <div className="flex shrink-0 flex-wrap items-center gap-1">
                                  {group.suggestedMode === "needs_rebind" ? (
                                    <>
                                      <Button
                                        size="xs"
                                        variant={override?.mode === "bind_path" ? "secondary" : "outline"}
                                        disabled={importing}
                                        aria-label={`重绑目录：${group.name}`}
                                        onClick={() => void handlePickWorkspaceDir(group)}
                                      >
                                        重绑目录
                                      </Button>
                                      <Button
                                        size="xs"
                                        variant={
                                          group.effectiveMode === "managed_group"
                                            ? "secondary"
                                            : "outline"
                                        }
                                        disabled={importing}
                                        aria-pressed={group.effectiveMode === "managed_group"}
                                        aria-label={`按原名建托管分组：${group.name}`}
                                        onClick={() =>
                                          handleSetWorkspaceOverride(group.workspaceId, {
                                            workspaceId: group.workspaceId,
                                            mode: "managed_group",
                                          })
                                        }
                                      >
                                        建托管分组
                                      </Button>
                                      <Button
                                        size="xs"
                                        variant={
                                          group.effectiveMode === "keep_scratch"
                                            ? "secondary"
                                            : "outline"
                                        }
                                        disabled={importing}
                                        aria-pressed={group.effectiveMode === "keep_scratch"}
                                        aria-label={`归入无项目工作区：${group.name}`}
                                        onClick={() =>
                                          handleSetWorkspaceOverride(group.workspaceId, {
                                            workspaceId: group.workspaceId,
                                            mode: "keep_scratch",
                                          })
                                        }
                                      >
                                        无项目
                                      </Button>
                                    </>
                                  ) : group.effectiveMode === "keep_scratch" ? (
                                    <Button
                                      size="xs"
                                      variant="outline"
                                      disabled={importing}
                                      aria-label={`恢复项目同步：${group.name}`}
                                      onClick={() =>
                                        handleSetWorkspaceOverride(group.workspaceId, null)
                                      }
                                    >
                                      恢复同步
                                    </Button>
                                  ) : (
                                    <>
                                      {group.rootKind !== "local" ? (
                                        <Button
                                          size="xs"
                                          variant={override?.mode === "bind_path" ? "secondary" : "outline"}
                                          disabled={importing}
                                          aria-label={`重绑目录：${group.name}`}
                                          onClick={() => void handlePickWorkspaceDir(group)}
                                        >
                                          重绑目录
                                        </Button>
                                      ) : null}
                                      <Button
                                        size="xs"
                                        variant="outline"
                                        disabled={importing}
                                        aria-label={`归入无项目工作区：${group.name}`}
                                        onClick={() =>
                                          handleSetWorkspaceOverride(group.workspaceId, {
                                            workspaceId: group.workspaceId,
                                            mode: "keep_scratch",
                                          })
                                        }
                                      >
                                        无项目
                                      </Button>
                                    </>
                                  )}
                                </div>
                              </div>
                              {displayPath ? (
                                <details className="group min-w-0 max-w-full text-[11px] text-muted-foreground">
                                  <summary
                                    title={displayPath}
                                    className="flex max-w-full min-w-0 cursor-pointer list-none items-center gap-1 rounded-sm font-mono select-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
                                  >
                                    <ChevronRightIcon
                                      aria-hidden="true"
                                      className="size-3 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                                    />
                                    <span className="min-w-0 truncate group-open:hidden">
                                      {shortPathLabel(displayPath)}
                                    </span>
                                  </summary>
                                  <div className="mt-0.5 select-text pl-4 break-all [overflow-wrap:anywhere] font-mono">
                                    {displayPath}
                                  </div>
                                </details>
                              ) : null}
                              {group.conflictWarning ? (
                                <div className="text-amber-800 dark:text-amber-300">
                                  {group.conflictWarning}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}

                    {sortedPreviewSessions.length === 0 ? (
                      <div className="py-5 text-center text-sm text-muted-foreground">
                        当前筛选范围内没有可导入的对话记录。
                      </div>
                    ) : (
                      <div className="divide-y divide-border rounded-lg border border-border">
                        {sortedPreviewSessions.map((session) => {
                          const meta = PREVIEW_ACTION_META[session.action];
                          const warnings = distinctSessionWarnings(session.error, session.warnings);
                          return (
                            <div key={session.sessionKey} className="px-3 py-2 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {session.kind === "agent" ? (
                                    <BotIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                  ) : (
                                    <MessageSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                  )}
                                  <span className="truncate font-medium text-foreground">
                                    {session.title}
                                  </span>
                                  <Badge variant={meta.variant} size="sm">
                                    {meta.label}
                                  </Badge>
                                  {session.kind === "agent" &&
                                  session.targetProjectTitle &&
                                  workspaceGroups.length > 0 ? (
                                    <Badge variant="outline" size="sm">
                                      {session.targetProjectTitle}
                                    </Badge>
                                  ) : null}
                                  {session.archived ? (
                                    <Badge variant="outline" size="sm">
                                      已归档
                                    </Badge>
                                  ) : null}
                                  {session.relationshipSummary ? (
                                    <Badge variant="secondary" size="sm">
                                      {session.relationshipSummary}
                                    </Badge>
                                  ) : null}
                                </div>
                                <span className="xtwork-tabular shrink-0 text-muted-foreground">
                                  {session.messageCount} 条 · {session.rawLineCount} 行
                                </span>
                              </div>
                              {session.error ? (
                                <div className="mt-1 text-destructive">{session.error}</div>
                              ) : null}
                              {warnings.length > 0 ? (
                                <ul className="mt-1 space-y-0.5 text-amber-800 dark:text-amber-300">
                                  {warnings.map((warning, wIdx) => (
                                    <li key={`${session.sessionKey}:pw:${wIdx}`}>· {warning}</li>
                                  ))}
                                </ul>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    <details className="group min-w-0 max-w-full text-xs text-muted-foreground">
                      <summary className="flex max-w-full min-w-0 cursor-pointer list-none items-center gap-1 rounded-sm select-none hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                          aria-hidden="true"
                          className="size-3.5 shrink-0 motion-safe:transition-transform group-open:rotate-90"
                        />
                        <span>查看源目录路径与不会迁移的范围说明</span>
                      </summary>
                      <div className="mt-2 space-y-1.5 pl-4.5">
                        <div className="select-text break-all [overflow-wrap:anywhere] font-mono text-[11px]">
                          {preview.sourceDir}
                        </div>
                        <ul className="space-y-0.5">
                          {preview.notMigratedNotes.map((note, idx) => (
                            <li key={`note:${idx}`}>· {note}</li>
                          ))}
                        </ul>
                      </div>
                    </details>
                  </div>
                ) : null}
              </div>
            )}
          </DialogPanel>

          <DialogFooter className="shrink-0">
            {importResult ? (
              <>
                <DialogClose
                  render={
                    <Button
                      variant={hasActionableResultStep ? "outline" : "default"}
                      disabled={importing}
                    >
                      完成
                    </Button>
                  }
                />
                {importDrifted && activeSource ? (
                  <Button
                    ref={refreshPreviewButtonRef}
                    variant="default"
                    disabled={importing || previewLoading}
                    className="xtwork-press"
                    onClick={handleRefreshPreviewFromResult}
                  >
                    <RefreshCwIcon className="size-3.5" />
                    刷新预览
                  </Button>
                ) : failedOutcomeKeys.length > 0 && activeSource ? (
                  <Button
                    variant="default"
                    disabled={importing}
                    className="xtwork-press"
                    onClick={() => void handleConfirmImport(failedOutcomeKeys)}
                  >
                    {importing ? (
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                    ) : (
                      <RefreshCwIcon className="size-3.5" />
                    )}
                    重试失败项（{failedOutcomeKeys.length}）
                  </Button>
                ) : null}
              </>
            ) : isValidNoWritablePreview ? (
              <DialogClose
                render={
                  <Button
                    variant={isAllAlreadyImportedPreview ? "default" : "outline"}
                    disabled={importing}
                  >
                    {isAllAlreadyImportedPreview ? "完成" : "关闭"}
                  </Button>
                }
              />
            ) : (
              <>
                <DialogClose
                  render={
                    <Button variant="outline" disabled={importing}>
                      取消
                    </Button>
                  }
                />
                <Button
                  data-slot="dialog-action"
                  variant="default"
                  disabled={
                    importing ||
                    previewLoading ||
                    !preview ||
                    scratchUnavailableBlocked ||
                    (totalActionable === 0 && !hasPendingKeepScratchOverride) ||
                    importDrifted
                  }
                  className="xtwork-press"
                  onClick={() => void handleConfirmImport()}
                >
                  {importing ? (
                    <>
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                      {totalActionable === 0 && hasPendingKeepScratchOverride
                        ? "正在保存…"
                        : "正在导入…"}
                    </>
                  ) : (
                    confirmButtonLabel
                  )}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={pendingVaultSource !== null}
        onOpenChange={(open) => {
          if (!open) handleCloseVaultDialog();
        }}
      >
        {(() => {
          const vaultSource = pendingVaultSource;
          const requiresManualPick = vaultSource?.vaultRequiresManualSelection === true;
          const vaultDialogBusy = auxBusyKey !== null;
          return (
            <DialogPopup
              className="flex max-h-[calc(100dvh-1.5rem)] max-w-md flex-col overflow-hidden"
              showCloseButton={!vaultDialogBusy}
              finalFocus={vaultTriggerButtonRef}
            >
              <DialogHeader className="shrink-0 pr-8">
                <DialogTitle>连接已有笔记库文件夹</DialogTitle>
              </DialogHeader>

              <DialogPanel className="min-h-0 flex-1 space-y-3 overflow-y-auto">
                {vaultSource?.vaultRootPath ? (
                  <div
                    data-testid="vault-confirm-root-path"
                    className="select-text break-all [overflow-wrap:anywhere] rounded-md border border-border bg-muted/20 px-3 py-2 font-mono text-xs text-foreground"
                  >
                    {vaultSource.vaultRootPath}
                  </div>
                ) : null}

                {requiresManualPick ? (
                  <Alert variant="warning">
                    <AlertTriangleIcon />
                    <AlertDescription>备份指向另一个文件夹，请重新选择</AlertDescription>
                  </Alert>
                ) : null}

                <p className="text-xs leading-relaxed text-muted-foreground">
                  使用原文件夹，不复制笔记。首次连接只读，可在插件设置里开启写入；若已连接同一文件夹，将保留现有设置。
                </p>

                {vaultDialogError ? (
                  <Alert variant="error">
                    <AlertTriangleIcon />
                    <AlertDescription>{vaultDialogError}</AlertDescription>
                  </Alert>
                ) : null}
              </DialogPanel>

              <DialogFooter className="shrink-0">
                <DialogClose
                  render={
                    <Button variant="outline" disabled={vaultDialogBusy}>
                      取消
                    </Button>
                  }
                />
                {requiresManualPick ? (
                  <Button
                    variant="default"
                    disabled={vaultDialogBusy}
                    onClick={() => void handlePickAndConnectVault()}
                  >
                    {vaultDialogBusy ? (
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                    ) : (
                      <FolderOpenIcon className="size-3.5" />
                    )}
                    {vaultDialogBusy ? "正在连接…" : "选择本机文件夹"}
                  </Button>
                ) : (
                  <Button
                    variant="default"
                    disabled={vaultDialogBusy}
                    onClick={() => void handleConfirmImportVault()}
                  >
                    {vaultDialogBusy ? (
                      <>
                        <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                        正在连接…
                      </>
                    ) : (
                      "连接"
                    )}
                  </Button>
                )}
              </DialogFooter>
            </DialogPopup>
          );
        })()}
      </Dialog>
    </>
  );
}
