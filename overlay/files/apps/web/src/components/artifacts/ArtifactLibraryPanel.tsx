import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import {
  ARTIFACT_TYPE_META,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  validateClientArtifactStoragePath,
  type ArtifactRecord,
  type ArtifactTemplateSummary,
  type ArtifactValidationStatus,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import {
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  FolderOpenIcon,
  LayoutGrid,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  TriangleAlert,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useRightPanelStore } from "../../rightPanelStore";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import "../xtwork/xtworkMotion.css";
import { isLegacyWebView2Chromium } from "./ArtifactPanel";
import { ArtifactTypeIcon, openArtifactExternalUrl } from "./XtworkArtifactCard";
import {
  createArtifactFromTemplate,
  exportArtifactsToDirectory,
  getArtifactDetail,
  getArtifactErrorMessage,
  importArtifactsFromDirectory,
  listArtifactTemplates,
  listLibraryArtifacts,
  requestOpenArtifact,
  startArtifactSession,
} from "./artifactsClient";
import { filterLibraryArtifacts, useArtifactsStore } from "./artifactsStore";

export interface ArtifactLibraryPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly environmentId: EnvironmentId;
  readonly visible: boolean;
  readonly workspaceRoot?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly onClose: () => void;
}

export type LibraryTransferPathValidation =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly error: string };

export function validateLibraryTransferDirectory(raw: string): LibraryTransferPathValidation {
  if (typeof raw !== "string") {
    return { ok: false, error: "请先填写或选择一个本地目录。" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, error: "请先填写或选择一个本地目录。" };
  }
  const validated = validateClientArtifactStoragePath(trimmed);
  if (validated === null || validated.length === 0) {
    return {
      ok: false,
      error:
        "目录路径无效：请使用绝对路径，不能包含 .. 或 UNC 共享路径，且不能指向系统目录或磁盘根目录。",
    };
  }
  return { ok: true, path: validated };
}

type LibraryViewTab = "library" | "templates";
type TypeFilterValue = OpenArtifactType | "all";

const VALIDATION_BADGE: Readonly<
  Record<
    ArtifactValidationStatus,
    | {
        readonly Icon: ComponentType<{ className?: string }>;
        readonly label: string;
        readonly variant: "success" | "warning" | "error" | "info" | "outline";
      }
    | null
  >
> = {
  passed: { Icon: CheckCircle2, label: "通过", variant: "success" },
  warning: { Icon: TriangleAlert, label: "警告", variant: "warning" },
  failed: { Icon: XCircle, label: "校验失败", variant: "error" },
  pending: { Icon: Clock, label: "校验中", variant: "info" },
  not_applicable: null,
};

function formatArtifactUpdatedAt(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  try {
    const date = new Date(timestampMs);
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${month}-${day} ${hours}:${minutes}`;
  } catch {
    return "";
  }
}

function filterTemplates(
  templates: ReadonlyArray<ArtifactTemplateSummary>,
  typeFilter: TypeFilterValue,
  query: string,
): ReadonlyArray<ArtifactTemplateSummary> {
  const normalized = query.trim().toLowerCase();
  return templates.filter((template) => {
    if (typeFilter !== "all" && template.artifactType !== typeFilter) return false;
    if (normalized.length === 0) return true;
    const haystack = [
      template.id,
      template.name,
      template.description,
      template.category ?? "",
      template.artifactType,
    ]
      .join("\n")
      .toLowerCase();
    return haystack.includes(normalized);
  });
}

async function resolveLibraryArtifactViewUrl(artifact: ArtifactRecord): Promise<string | null> {
  if (typeof artifact.viewUrl === "string" && artifact.viewUrl.length > 0) {
    return artifact.viewUrl;
  }
  try {
    const opened = await requestOpenArtifact({
      artifactId: artifact.artifactId,
      artifactUrl: artifact.artifactUrl,
      threadId: artifact.threadId,
    });
    if (opened.viewUrl) return opened.viewUrl;
  } catch {
    void 0;
  }
  try {
    const detail = await getArtifactDetail(artifact.artifactId);
    return detail.viewUrl;
  } catch {
    return null;
  }
}

export function ArtifactLibraryPanel({
  threadRef,
  environmentId,
  visible,
  workspaceRoot,
  projectId,
  onClose,
}: ArtifactLibraryPanelProps) {
  void environmentId;
  void visible;
  const [activeTab, setActiveTab] = useState<LibraryViewTab>("library");
  const [selectedType, setSelectedType] = useState<TypeFilterValue>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [artifacts, setArtifacts] = useState<ReadonlyArray<ArtifactRecord>>([]);
  const [hasLoadedLibrary, setHasLoadedLibrary] = useState(false);
  const [loadingLibrary, setLoadingLibrary] = useState(false);
  const [libraryError, setLibraryError] = useState<string | null>(null);

  const [templates, setTemplates] = useState<ReadonlyArray<ArtifactTemplateSummary>>([]);
  const [hasLoadedTemplates, setHasLoadedTemplates] = useState(false);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [templatesError, setTemplatesError] = useState<string | null>(null);

  const [openingId, setOpeningId] = useState<string | null>(null);
  const [startingSessionId, setStartingSessionId] = useState<string | null>(null);
  const [creatingTemplateId, setCreatingTemplateId] = useState<string | null>(null);

  const [transferDir, setTransferDir] = useState("");
  const [transferError, setTransferError] = useState<string | null>(null);
  const [transferStatus, setTransferStatus] = useState<string | null>(null);
  const [pickingDir, setPickingDir] = useState(false);
  const [exportingDir, setExportingDir] = useState(false);
  const [importingDir, setImportingDir] = useState(false);

  const loadEpochRef = useRef(0);
  const legacyWebView =
    typeof navigator !== "undefined" && isLegacyWebView2Chromium(navigator.userAgent);
  const canPickFolder =
    typeof window !== "undefined" && typeof window.desktopBridge?.pickFolder === "function";

  const refreshLibrary = useCallback(async () => {
    const epoch = loadEpochRef.current + 1;
    loadEpochRef.current = epoch;
    setLoadingLibrary(true);
    try {
      const list = await listLibraryArtifacts();
      if (loadEpochRef.current !== epoch) return;
      setArtifacts(list);
      setHasLoadedLibrary(true);
      setLibraryError(null);
      useArtifactsStore.getState().hydrateLibraryArtifacts(list);
    } catch (error) {
      if (loadEpochRef.current !== epoch) return;
      setLibraryError(getArtifactErrorMessage(error, "无法读取作品库，请确认本机产物服务已启动。"));
    } finally {
      if (loadEpochRef.current === epoch) {
        setLoadingLibrary(false);
      }
    }
  }, []);

  const refreshTemplates = useCallback(async () => {
    setLoadingTemplates(true);
    try {
      const list = await listArtifactTemplates();
      setTemplates(list);
      setHasLoadedTemplates(true);
      setTemplatesError(null);
    } catch (error) {
      setTemplatesError(getArtifactErrorMessage(error, "无法读取模板库，请稍后重试。"));
    } finally {
      setLoadingTemplates(false);
    }
  }, []);

  useEffect(() => {
    void refreshLibrary();
    void refreshTemplates();
  }, [refreshLibrary, refreshTemplates]);

  const filteredArtifacts = useMemo(
    () =>
      filterLibraryArtifacts(artifacts, {
        artifactType: selectedType,
        q: searchQuery,
      }),
    [artifacts, selectedType, searchQuery],
  );

  const filteredTemplates = useMemo(
    () => filterTemplates(templates, selectedType, searchQuery),
    [templates, selectedType, searchQuery],
  );

  const handleRefresh = () => {
    void refreshLibrary();
    void refreshTemplates();
  };

  const openArtifactEntry = async (artifact: ArtifactRecord, initialViewUrl?: string | null) => {
    if (openingId === artifact.artifactId) return;
    setOpeningId(artifact.artifactId);
    try {
      const viewUrl =
        typeof initialViewUrl === "string" && initialViewUrl.length > 0
          ? initialViewUrl
          : await resolveLibraryArtifactViewUrl(artifact);
      if (legacyWebView) {
        if (!viewUrl) {
          toastManager.add({
            type: "error",
            title: "无法在系统浏览器打开",
            description: "产物服务暂未返回预览地址，请稍后重试。",
          });
          return;
        }
        openArtifactExternalUrl(viewUrl);
        toastManager.add({
          type: "info",
          title: "已在系统浏览器打开",
          description: "当前 Windows WebView2 版本较低，已自动切换至系统浏览器打开作品。",
        });
        return;
      }
      useRightPanelStore.getState().openArtifact(threadRef, {
        artifactId: artifact.artifactId,
        artifactUrl: artifact.artifactUrl,
        title: artifact.title,
        artifactType: artifact.artifactType,
        ...(viewUrl ? { viewUrl } : {}),
      });
    } finally {
      setOpeningId((current) => (current === artifact.artifactId ? null : current));
    }
  };

  const handleOpenExternal = async (artifact: ArtifactRecord) => {
    const viewUrl = await resolveLibraryArtifactViewUrl(artifact);
    if (!viewUrl) {
      toastManager.add({
        type: "error",
        title: "无法打开作品",
        description: "产物服务暂未就绪，请稍后重试。",
      });
      return;
    }
    openArtifactExternalUrl(viewUrl);
  };

  const handleStartSession = async (artifact: ArtifactRecord) => {
    if (startingSessionId === artifact.artifactId) return;
    setStartingSessionId(artifact.artifactId);
    try {
      const effectiveWorkspace =
        workspaceRoot && workspaceRoot.trim().length > 0
          ? workspaceRoot
          : artifact.workspaceRoot && artifact.workspaceRoot.trim().length > 0
            ? artifact.workspaceRoot
            : undefined;
      const response = await startArtifactSession({
        artifactId: artifact.artifactId,
        artifactUrl: artifact.artifactUrl,
        ...(effectiveWorkspace !== undefined ? { workspace: effectiveWorkspace } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      toastManager.add({
        type: "success",
        title: "已关联作品对话",
        description: response.threadId
          ? `会话 ${response.threadId} 已就绪，可继续完善「${artifact.title}」。`
          : `已为「${artifact.title}」准备协作会话。`,
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "发起对话失败",
        description: getArtifactErrorMessage(error, "无法为该作品发起对话，请稍后重试。"),
      });
    } finally {
      setStartingSessionId((current) => (current === artifact.artifactId ? null : current));
    }
  };

  const handleCreateFromTemplate = async (template: ArtifactTemplateSummary) => {
    if (creatingTemplateId !== null) return;
    setCreatingTemplateId(template.id);
    try {
      const created = await createArtifactFromTemplate({
        templateId: template.id,
        artifactType: template.artifactType,
        title: template.defaultTitle ?? template.name,
        threadId: threadRef.threadId,
        ...(workspaceRoot !== undefined && workspaceRoot.trim().length > 0
          ? { workspace: workspaceRoot }
          : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      useArtifactsStore.getState().upsertArtifact(created.artifact);
      setArtifacts((prev) => [
        created.artifact,
        ...prev.filter((item) => item.artifactId !== created.artifact.artifactId),
      ]);
      toastManager.add({
        type: "success",
        title: "已从模板创建作品",
        description: `已创建「${created.artifact.title}」。`,
      });
      await openArtifactEntry(created.artifact, created.viewUrl);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "从模板创建失败",
        description: getArtifactErrorMessage(error, "模板创建失败，请稍后重试。"),
      });
    } finally {
      setCreatingTemplateId(null);
    }
  };

  const handlePickTransferDir = async () => {
    if (pickingDir || typeof window.desktopBridge?.pickFolder !== "function") return;
    setPickingDir(true);
    try {
      const picked = await window.desktopBridge.pickFolder({
        initialPath: transferDir.trim() || workspaceRoot || "",
      });
      if (typeof picked === "string" && picked.trim().length > 0) {
        setTransferDir(picked.trim());
        setTransferError(null);
      }
    } finally {
      setPickingDir(false);
    }
  };

  const handleExportDir = async () => {
    if (exportingDir || importingDir) return;
    const validation = validateLibraryTransferDirectory(transferDir);
    if (!validation.ok) {
      setTransferError(validation.error);
      setTransferStatus(null);
      return;
    }
    setTransferError(null);
    setExportingDir(true);
    try {
      const result = await exportArtifactsToDirectory({ targetDir: validation.path });
      const summary = `已导出 ${result.count} 个作品至 ${formatMiddleTruncatePath(result.targetDir)}。`;
      setTransferStatus(summary);
      toastManager.add({
        type: "success",
        title: "导出完成",
        description: summary,
      });
    } catch (error) {
      const message = getArtifactErrorMessage(error, "导出目录失败，请确认目录可写后重试。");
      setTransferError(message);
      setTransferStatus(null);
      toastManager.add({
        type: "error",
        title: "导出失败",
        description: message,
      });
    } finally {
      setExportingDir(false);
    }
  };

  const handleImportDir = async () => {
    if (importingDir || exportingDir) return;
    const validation = validateLibraryTransferDirectory(transferDir);
    if (!validation.ok) {
      setTransferError(validation.error);
      setTransferStatus(null);
      return;
    }
    setTransferError(null);
    setImportingDir(true);
    try {
      const result = await importArtifactsFromDirectory({
        sourceDir: validation.path,
        threadId: threadRef.threadId,
        ...(workspaceRoot !== undefined && workspaceRoot.trim().length > 0
          ? { workspace: workspaceRoot }
          : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      if (Array.isArray(result.artifacts) && result.artifacts.length > 0) {
        useArtifactsStore.getState().hydrateLibraryArtifacts(result.artifacts);
      }
      await refreshLibrary();
      const summary =
        result.count > 0
          ? `已从目录导入 ${result.count} 个作品。`
          : "目录中未发现可导入的作品。";
      setTransferStatus(summary);
      toastManager.add({
        type: result.count > 0 ? "success" : "info",
        title: result.count > 0 ? "导入完成" : "未导入新作品",
        description: summary,
      });
    } catch (error) {
      const message = getArtifactErrorMessage(error, "导入目录失败，请确认目录有效后重试。");
      setTransferError(message);
      setTransferStatus(null);
      toastManager.add({
        type: "error",
        title: "导入失败",
        description: message,
      });
    } finally {
      setImportingDir(false);
    }
  };

  const isRefreshing = loadingLibrary || loadingTemplates;
  const activeCount = activeTab === "library" ? filteredArtifacts.length : filteredTemplates.length;

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-background"
      data-artifact-library-panel
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border/60 px-2.5">
        <span className="flex size-5 shrink-0 items-center justify-center text-foreground/80">
          <LayoutGrid className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          作品库
        </span>
        <Badge size="sm" variant="outline" className="xtwork-tabular">
          {activeCount}
        </Badge>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label="刷新作品库"
          aria-busy={isRefreshing}
          disabled={isRefreshing}
          onClick={handleRefresh}
        >
          <RefreshCw className={cn("size-3.5", isRefreshing && "motion-safe:animate-spin")} />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label="关闭作品库"
          onClick={onClose}
        >
          <X className="size-3.5" />
        </Button>
      </div>

      {legacyWebView ? (
        <div
          role="status"
          className="flex shrink-0 items-start gap-2 border-b border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span className="min-w-0 flex-1 leading-relaxed">
            当前 Windows WebView2 内核版本较低，打开作品时将自动在系统浏览器中打开，以保证完整编辑体验。
          </span>
        </div>
      ) : null}

      <div className="flex shrink-0 flex-col gap-2 border-b border-border/60 px-3 py-2.5">
        <div className="flex items-center gap-1.5" role="tablist" aria-label="作品库视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "library"}
            onClick={() => setActiveTab("library")}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === "library"
                ? "border-foreground/20 bg-foreground/10 text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <span>全部作品</span>
            <span className="xtwork-tabular text-2xs opacity-80">{artifacts.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "templates"}
            onClick={() => setActiveTab("templates")}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              activeTab === "templates"
                ? "border-foreground/20 bg-foreground/10 text-foreground"
                : "border-transparent bg-transparent text-muted-foreground hover:bg-muted/50 hover:text-foreground",
            )}
          >
            <Sparkles className="size-3" />
            <span>模板库</span>
            <span className="xtwork-tabular text-2xs opacity-80">{templates.length}</span>
          </button>
        </div>

        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground" />
          <Input
            aria-label="搜索作品或模板"
            placeholder={
              activeTab === "library"
                ? "搜索作品标题、类型或 ID…"
                : "搜索模板名称、分类或说明…"
            }
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="pl-8 text-xs"
          />
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="按作品类型筛选">
          <button
            type="button"
            aria-pressed={selectedType === "all"}
            onClick={() => setSelectedType("all")}
            className={cn(
              "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              selectedType === "all"
                ? "border-foreground/25 bg-foreground/10 text-foreground"
                : "border-border/60 bg-background text-muted-foreground hover:bg-muted/40 hover:text-foreground",
            )}
          >
            全部
          </button>
          {OPEN_ARTIFACTS_BUILTIN_TYPES.map((type) => {
            const meta = ARTIFACT_TYPE_META[type];
            const active = selectedType === type;
            return (
              <button
                key={type}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedType(type)}
                className={cn(
                  "inline-flex h-6 items-center gap-1 rounded-full border px-2 text-2xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  active
                    ? "border-foreground/25 bg-foreground/10 text-foreground"
                    : "border-border/60 bg-background text-muted-foreground hover:bg-muted/40 hover:text-foreground",
                )}
              >
                <ArtifactTypeIcon artifactType={type} className="size-3 shrink-0" />
                <span>{meta.labelZh}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {activeTab === "library" ? (
          libraryError && !hasLoadedLibrary ? (
            <div
              role="alert"
              className="flex flex-col items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs"
            >
              <div className="flex items-center gap-1.5 font-medium text-destructive">
                <XCircle className="size-3.5 shrink-0" />
                <span>读取作品库失败</span>
              </div>
              <p className="leading-relaxed text-muted-foreground">{libraryError}</p>
              <Button type="button" size="xs" variant="outline" onClick={() => void refreshLibrary()}>
                重试
              </Button>
            </div>
          ) : loadingLibrary && !hasLoadedLibrary ? (
            <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
              <Loader2 className="size-4 motion-safe:animate-spin" />
              <span>正在加载作品库…</span>
            </div>
          ) : filteredArtifacts.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/70 px-4 py-8 text-center">
              <LayoutGrid className="size-5 text-muted-foreground" />
              <div className="text-xs font-medium text-foreground">
                {artifacts.length === 0 ? "暂无已收录作品" : "没有匹配的作品"}
              </div>
              <p className="text-2xs leading-relaxed text-muted-foreground">
                {artifacts.length === 0
                  ? "在对话中生成文档、演示、表格或交互页面后会自动收录，也可直接从模板库创建。"
                  : "尝试清空搜索词或切换类型筛选。"}
              </p>
              {artifacts.length === 0 ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => setActiveTab("templates")}
                >
                  <Sparkles className="size-3" />
                  浏览模板库
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setSelectedType("all");
                    setSearchQuery("");
                  }}
                >
                  清除筛选
                </Button>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-2">
              {filteredArtifacts.map((artifact) => {
                const meta = ARTIFACT_TYPE_META[artifact.artifactType];
                const validation = VALIDATION_BADGE[artifact.validationStatus] ?? null;
                const updatedText = formatArtifactUpdatedAt(artifact.updatedAt);
                const isOpening = openingId === artifact.artifactId;
                const isStarting = startingSessionId === artifact.artifactId;
                return (
                  <div
                    key={artifact.artifactId}
                    data-library-artifact={artifact.artifactId}
                    className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-muted/15 p-2.5"
                  >
                    <div className="flex min-w-0 items-start gap-2">
                      <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-foreground/80">
                        <ArtifactTypeIcon artifactType={artifact.artifactType} className="size-3.5" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-xs font-medium text-foreground" title={artifact.title}>
                          {artifact.title}
                        </div>
                        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1">
                          <Badge size="sm" variant="outline">
                            {meta ? meta.labelZh : artifact.artifactType}
                          </Badge>
                          {validation ? (
                            <Badge size="sm" variant={validation.variant} className="gap-1">
                              <validation.Icon className="size-3" />
                              {validation.label}
                            </Badge>
                          ) : null}
                          {updatedText ? (
                            <span className="xtwork-tabular text-2xs text-muted-foreground">
                              {updatedText}
                            </span>
                          ) : null}
                        </div>
                      </div>
                    </div>
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={isOpening}
                        onClick={() => void openArtifactEntry(artifact)}
                      >
                        {isOpening ? <Loader2 className="size-3 motion-safe:animate-spin" /> : null}
                        {legacyWebView ? "浏览器打开" : "打开"}
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={isStarting}
                        onClick={() => void handleStartSession(artifact)}
                      >
                        {isStarting ? (
                          <Loader2 className="size-3 motion-safe:animate-spin" />
                        ) : (
                          <MessageSquarePlus className="size-3" />
                        )}
                        新建对话
                      </Button>
                      <Button
                        type="button"
                        size="icon-xs"
                        variant="ghost-muted"
                        aria-label={`在系统浏览器打开 ${artifact.title}`}
                        onClick={() => void handleOpenExternal(artifact)}
                      >
                        <ExternalLink className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : templatesError && !hasLoadedTemplates ? (
          <div
            role="alert"
            className="flex flex-col items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/5 p-3 text-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-destructive">
              <XCircle className="size-3.5 shrink-0" />
              <span>读取模板库失败</span>
            </div>
            <p className="leading-relaxed text-muted-foreground">{templatesError}</p>
            <Button type="button" size="xs" variant="outline" onClick={() => void refreshTemplates()}>
              重试
            </Button>
          </div>
        ) : loadingTemplates && !hasLoadedTemplates ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted-foreground">
            <Loader2 className="size-4 motion-safe:animate-spin" />
            <span>正在加载模板库…</span>
          </div>
        ) : filteredTemplates.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border/70 px-4 py-8 text-center">
            <Sparkles className="size-5 text-muted-foreground" />
            <div className="text-xs font-medium text-foreground">没有匹配的模板</div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={() => {
                setSelectedType("all");
                setSearchQuery("");
              }}
            >
              清除筛选
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            {filteredTemplates.map((template) => {
              const meta = ARTIFACT_TYPE_META[template.artifactType];
              const creating = creatingTemplateId === template.id;
              return (
                <div
                  key={template.id}
                  data-artifact-template={template.id}
                  className="flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-muted/15 p-2.5"
                >
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-foreground/80">
                      <ArtifactTypeIcon artifactType={template.artifactType} className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-xs font-medium text-foreground">
                          {template.name}
                        </span>
                        <Badge size="sm" variant="outline">
                          {meta ? meta.labelZh : template.artifactType}
                        </Badge>
                        {template.category ? (
                          <Badge size="sm" variant="secondary">
                            {template.category}
                          </Badge>
                        ) : null}
                      </div>
                      {template.description ? (
                        <p className="mt-1 line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
                          {template.description}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-2xs text-muted-foreground">
                      {template.source === "installed" ? "已安装模板" : "内置模板"}
                    </span>
                    <Button
                      type="button"
                      size="xs"
                      variant="default"
                      disabled={creatingTemplateId !== null}
                      onClick={() => void handleCreateFromTemplate(template)}
                    >
                      {creating ? (
                        <Loader2 className="size-3 motion-safe:animate-spin" />
                      ) : (
                        <Plus className="size-3" />
                      )}
                      使用模板创建
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-2 border-t border-border/60 bg-muted/10 px-3 py-2.5">
        <div className="text-xs font-medium text-foreground">导出与导入目录</div>
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <Input
              aria-label="导出或导入目录路径"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="输入绝对路径（如 /Users/... 或 D:\\Artifacts）"
              value={transferDir}
              onChange={(event) => {
                setTransferDir(event.target.value);
                if (transferError !== null) setTransferError(null);
              }}
              className="font-mono text-2xs"
            />
          </div>
          {canPickFolder ? (
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              aria-label="选择目录"
              disabled={pickingDir || exportingDir || importingDir}
              onClick={() => void handlePickTransferDir()}
            >
              <FolderOpenIcon className="size-3.5" />
            </Button>
          ) : null}
        </div>
        {transferError ? (
          <div
            role="alert"
            className="flex items-start gap-1.5 text-2xs leading-relaxed text-destructive"
          >
            <XCircle className="mt-0.5 size-3 shrink-0" />
            <span>{transferError}</span>
          </div>
        ) : null}
        {transferStatus ? (
          <div
            role="status"
            className="flex items-start gap-1.5 text-2xs leading-relaxed text-muted-foreground"
          >
            <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-success" />
            <span>{transferStatus}</span>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={exportingDir || importingDir}
            onClick={() => void handleExportDir()}
          >
            {exportingDir ? (
              <Loader2 className="size-3 motion-safe:animate-spin" />
            ) : (
              <Download className="size-3" />
            )}
            导出到目录
          </Button>
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={importingDir || exportingDir}
            onClick={() => void handleImportDir()}
          >
            {importingDir ? (
              <Loader2 className="size-3 motion-safe:animate-spin" />
            ) : (
              <Upload className="size-3" />
            )}
            从目录导入
          </Button>
        </div>
      </div>
    </div>
  );
}
