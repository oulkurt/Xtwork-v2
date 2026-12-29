import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  ARTIFACT_TYPE_META,
  parseArtifactValidationReport,
  type ArtifactRecord,
  type ArtifactValidationStatus,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import {
  BarChart3,
  CheckCircle2,
  CircleAlert,
  Clock,
  Download,
  ExternalLink,
  FileText,
  Film,
  Globe,
  Info,
  LayoutGrid,
  Loader2,
  Palette,
  PenTool,
  Presentation,
  Sparkles,
  Table,
  TriangleAlert,
  Wrench,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useRightPanelStore } from "../../rightPanelStore";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import "../xtwork/xtworkMotion.css";
import {
  exportArtifact,
  getArtifactDetail,
  getArtifactErrorMessage,
  isArtifactApiError,
  listArtifacts,
  repairArtifact,
  requestOpenArtifact,
  subscribeArtifactEvents,
} from "./artifactsClient";
import { selectArtifactsForThread, useArtifactsStore } from "./artifactsStore";

export const ARTIFACT_TYPE_ICONS: Readonly<
  Record<OpenArtifactType, ComponentType<{ className?: string }>>
> = {
  docs: FileText,
  slides: Presentation,
  sheets: Table,
  data: BarChart3,
  whiteboard: PenTool,
  design: LayoutGrid,
  "design-system": Palette,
  page: Globe,
  motion: Film,
};

export function ArtifactTypeIcon({
  artifactType,
  className,
}: {
  readonly artifactType: string;
  readonly className?: string;
}) {
  const Icon =
    artifactType in ARTIFACT_TYPE_ICONS
      ? (ARTIFACT_TYPE_ICONS[artifactType as OpenArtifactType] ?? Sparkles)
      : Sparkles;
  return <Icon {...(className !== undefined ? { className } : {})} />;
}

const VALIDATION_PILL: Readonly<
  Record<
    ArtifactValidationStatus,
    | {
        readonly Icon: ComponentType<{ className?: string }>;
        readonly label: string;
        readonly badgeVariant: "success" | "warning" | "error" | "info" | "outline";
      }
    | null
  >
> = {
  pending: { Icon: Clock, label: "校验中", badgeVariant: "info" },
  passed: { Icon: CheckCircle2, label: "通过", badgeVariant: "success" },
  warning: { Icon: TriangleAlert, label: "警告", badgeVariant: "warning" },
  failed: { Icon: XCircle, label: "校验失败", badgeVariant: "error" },
  not_applicable: null,
};

const DIAGNOSTIC_ICONS: Readonly<
  Record<"error" | "warning" | "info", ComponentType<{ className?: string }>>
> = {
  error: XCircle,
  warning: TriangleAlert,
  info: Info,
};

const threadLoadInflight = new Map<string, Promise<void>>();

export function loadThreadArtifactsOnce(environmentId: string, threadId: string): void {
  void environmentId;
  if (threadLoadInflight.has(threadId)) return;
  const inflight = listArtifacts({ threadId })
    .then((artifacts) => {
      useArtifactsStore.getState().hydrateThreadArtifacts(threadId, artifacts);
    })
    .catch(() => undefined)
    .finally(() => {
      threadLoadInflight.delete(threadId);
    });
  threadLoadInflight.set(threadId, inflight);
}

let artifactEventStreamStarted = false;

export function ensureArtifactEventStream(environmentId: string): void {
  if (artifactEventStreamStarted) return;
  artifactEventStreamStarted = true;
  subscribeArtifactEvents(
    environmentId,
    (event) => {
      useArtifactsStore.getState().applyEvent(event);
    },
    () => undefined,
  );
}

export function openArtifactExternalUrl(url: string): void {
  const bridge = window.desktopBridge;
  if (bridge && typeof bridge.openExternal === "function") {
    void bridge.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

async function resolveArtifactViewUrl(record: ArtifactRecord): Promise<string | null> {
  if (typeof record.viewUrl === "string" && record.viewUrl.length > 0) return record.viewUrl;
  try {
    const detail = await getArtifactDetail(record.artifactId);
    if (detail.viewUrl) return detail.viewUrl;
  } catch {
    void 0;
  }
  try {
    const opened = await requestOpenArtifact({
      artifactId: record.artifactId,
      artifactUrl: record.artifactUrl,
      threadId: record.threadId,
    });
    return opened.viewUrl;
  } catch {
    return null;
  }
}

export interface XtworkArtifactCardProps {
  readonly artifact: ArtifactRecord;
  readonly threadRef?: ScopedThreadRef | null;
  readonly compact?: boolean;
  readonly readOnlyRemote?: boolean;
  readonly onOpenOverride?: () => void;
  readonly onExportOverride?: (format: string) => Promise<void> | void;
}

export function XtworkArtifactCard({
  artifact,
  threadRef,
  compact = false,
  readOnlyRemote = false,
  onOpenOverride,
  onExportOverride,
}: XtworkArtifactCardProps) {
  const isLiveArrival = useArtifactsStore(
    (state) => state.liveArrivedIds[artifact.artifactId] === true,
  );
  const consumeLiveReveal = useArtifactsStore((state) => state.consumeLiveReveal);
  const [opening, setOpening] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [repairing, setRepairing] = useState(false);
  const openingRef = useRef(false);

  const meta = ARTIFACT_TYPE_META[artifact.artifactType];
  const TypeIcon = ARTIFACT_TYPE_ICONS[artifact.artifactType] ?? Sparkles;
  const validation = VALIDATION_PILL[artifact.validationStatus] ?? null;
  const exportFormats = meta?.exportFormats ?? [];
  const validationReport = useMemo(
    () => parseArtifactValidationReport(artifact.validationSummary),
    [artifact.validationSummary],
  );
  const repairLimitReached =
    validationReport !== null && validationReport.repairAttempt >= validationReport.maxRepairTurns;
  const showDiagnostics =
    artifact.validationStatus === "failed" || artifact.validationStatus === "warning";

  const handleOpenInPanel = async () => {
    if (readOnlyRemote) {
      onOpenOverride?.();
      return;
    }
    if (threadRef == null) {
      onOpenOverride?.();
      return;
    }
    if (openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    try {
      let viewUrl = typeof artifact.viewUrl === "string" ? artifact.viewUrl : undefined;
      if (!viewUrl) {
        try {
          const opened = await requestOpenArtifact({
            artifactId: artifact.artifactId,
            artifactUrl: artifact.artifactUrl,
            threadId: artifact.threadId,
          });
          viewUrl = opened.viewUrl ?? undefined;
        } catch {
          viewUrl = undefined;
        }
      }
      useRightPanelStore.getState().openArtifact(threadRef, {
        artifactId: artifact.artifactId,
        artifactUrl: artifact.artifactUrl,
        title: artifact.title,
        artifactType: artifact.artifactType,
        ...(viewUrl ? { viewUrl } : {}),
      });
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  };

  const handleOpenInBrowser = async () => {
    const viewUrl = await resolveArtifactViewUrl(artifact);
    if (!viewUrl) {
      toastManager.add({
        type: "error",
        title: "无法打开产物",
        description: "产物服务暂未就绪，请稍后重试。",
      });
      return;
    }
    openArtifactExternalUrl(viewUrl);
  };

  const handleExport = async (format: string) => {
    if (exporting) return;
    setExporting(true);
    try {
      if (onExportOverride !== undefined) {
        await onExportOverride(format);
        return;
      }
      const result = await exportArtifact(artifact.artifactId, format);
      if (result.ok) {
        toastManager.add({
          type: "success",
          title: "导出完成",
          description: result.path ?? result.url ?? `已导出为 ${format} 格式。`,
        });
      } else {
        toastManager.add({
          type: "error",
          title: "导出失败",
          description: result.error ?? "产物导出失败，请稍后重试。",
        });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: "导出失败",
        description: getArtifactErrorMessage(error, "产物导出失败，请稍后重试。"),
      });
    } finally {
      setExporting(false);
    }
  };

  const handleRepair = async () => {
    if (repairing || repairLimitReached) return;
    setRepairing(true);
    try {
      const result = await repairArtifact(artifact.artifactId);
      if (result.artifact) {
        useArtifactsStore.getState().upsertArtifact(result.artifact);
      }
      if (result.repairTriggered) {
        toastManager.add({
          type: "success",
          title: "已开始自动修复",
          description: "修复完成后将自动重新校验。",
        });
      } else {
        toastManager.add({
          type: "info",
          title: "未触发修复",
          description: result.reason === "repair_limit_reached" ? "已达修复上限。" : "当前状态无需修复。",
        });
      }
    } catch (error) {
      const limitReached =
        isArtifactApiError(error) && error.status === 409;
      toastManager.add({
        type: limitReached ? "info" : "error",
        title: limitReached ? "已达修复上限" : "修复失败",
        description: limitReached
          ? "已达到最大自动修复次数上限，请手动修复。"
          : getArtifactErrorMessage(error, "产物修复请求失败，请稍后重试。"),
      });
    } finally {
      setRepairing(false);
    }
  };

  if (compact) {
    return (
      <div
        data-artifact-card={artifact.artifactId}
        className="flex min-w-0 items-center gap-2 rounded-lg border border-border/70 bg-muted/20 px-2.5 py-1.5"
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-border/60 bg-background/80 text-foreground/80">
          <TypeIcon className="size-3" />
        </span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
          {artifact.title}
        </span>
        <Badge size="sm" variant="outline">
          {meta ? meta.labelZh : artifact.artifactType}
        </Badge>
        {validation ? (
          <Badge size="sm" variant={validation.badgeVariant} className="gap-1">
            <validation.Icon className="size-3" />
            {validation.label}
          </Badge>
        ) : null}
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={opening}
          onClick={() => void handleOpenInPanel()}
        >
          {opening ? <Loader2 className="size-3 motion-safe:animate-spin" /> : null}
          {readOnlyRemote ? "查看快照" : "打开"}
        </Button>
      </div>
    );
  }

  return (
    <div
      data-artifact-card={artifact.artifactId}
      onAnimationEnd={(event) => {
        if (event.target === event.currentTarget && isLiveArrival) {
          consumeLiveReveal(artifact.artifactId);
        }
      }}
      className={cn(
        "flex min-w-0 flex-col gap-2 rounded-xl border border-border/70 bg-muted/20 px-3 py-2.5",
        isLiveArrival && "xtwork-ai-reveal",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-background/80 text-foreground/80">
          <TypeIcon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate text-xs font-medium text-foreground">
              {artifact.title}
            </span>
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1">
            <Badge size="sm" variant="outline" className="gap-1">
              {meta ? `${meta.labelZh} · ${meta.labelEn}` : artifact.artifactType}
            </Badge>
            {artifact.sourceMode === "auto_wrapped" ? (
              <Badge size="sm" variant="secondary">
                自动封装
              </Badge>
            ) : null}
            {artifact.sourceMode === "auto_adopted" ? (
              <Badge size="sm" variant="secondary">
                自动收录
              </Badge>
            ) : null}
            {validation ? (
              <Badge
                size="sm"
                variant={validation.badgeVariant}
                className="gap-1"
                title={artifact.validationSummary ?? undefined}
              >
                <validation.Icon className="size-3" />
                {validation.label}
              </Badge>
            ) : null}
          </div>
        </div>
      </div>
      {showDiagnostics ? (
        <div
          role="status"
          className={cn(
            "flex flex-col gap-1.5 rounded-lg border px-2.5 py-2",
            artifact.validationStatus === "failed"
              ? "border-destructive/40 bg-destructive/5"
              : "border-amber-500/40 bg-amber-500/5",
          )}
        >
          <div className="flex items-center gap-1.5">
            {artifact.validationStatus === "failed" ? (
              <XCircle className="size-3.5 shrink-0 text-destructive" />
            ) : (
              <TriangleAlert className="size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            )}
            <span className="text-xs font-medium text-foreground">
              {artifact.validationStatus === "failed" ? "校验未通过" : "校验存在警告"}
            </span>
            {validationReport !== null ? (
              <span className="text-[11px] text-muted-foreground">
                已修复 {validationReport.repairAttempt}/{validationReport.maxRepairTurns} 次
              </span>
            ) : null}
          </div>
          {validationReport !== null && validationReport.diagnostics.length > 0 ? (
            <ul className="flex flex-col gap-0.5">
              {validationReport.diagnostics.slice(0, 5).map((diagnostic, index) => {
                const DiagnosticIcon = DIAGNOSTIC_ICONS[diagnostic.level] ?? CircleAlert;
                return (
                  <li
                    key={`${diagnostic.level}-${index}`}
                    className="flex min-w-0 items-start gap-1.5 text-[11px] text-muted-foreground"
                  >
                    <DiagnosticIcon className="mt-0.5 size-3 shrink-0" />
                    <span className="min-w-0 break-words">
                      {diagnostic.target !== undefined ? `[${diagnostic.target}] ` : ""}
                      {diagnostic.message}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : validationReport !== null && validationReport.summary.trim() !== "" ? (
            <p className="text-[11px] text-muted-foreground">{validationReport.summary}</p>
          ) : null}
          {!readOnlyRemote ? (
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                variant="outline"
                data-artifact-repair={artifact.artifactId}
                disabled={repairing || repairLimitReached}
                onClick={() => void handleRepair()}
              >
                {repairing ? (
                  <Loader2 className="size-3 motion-safe:animate-spin" />
                ) : (
                  <Wrench className="size-3" />
                )}
                一键修复
              </Button>
              {repairLimitReached ? (
                <span className="text-[11px] text-muted-foreground">已达修复上限</span>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="xs"
          variant="default"
          disabled={opening}
          onClick={() => void handleOpenInPanel()}
        >
          {opening ? <Loader2 className="size-3 motion-safe:animate-spin" /> : null}
          {readOnlyRemote ? "查看快照" : "打开编辑"}
        </Button>
        {exportFormats.length === 1 ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={exporting}
            onClick={() => void handleExport(exportFormats[0] ?? "zip")}
          >
            <Download className="size-3" />
            导出
          </Button>
        ) : exportFormats.length > 1 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button type="button" size="xs" variant="outline" disabled={exporting} />
              }
            >
              <Download className="size-3" />
              导出
            </MenuTrigger>
            <MenuPopup align="start" side="top">
              {exportFormats.map((format) => (
                <MenuItem key={format} onClick={() => void handleExport(format)}>
                  {format.toUpperCase()}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        {!readOnlyRemote ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label="在浏览器打开"
                  onClick={() => void handleOpenInBrowser()}
                />
              }
            >
              <ExternalLink className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup side="top">在浏览器打开</TooltipPopup>
          </Tooltip>
        ) : null}
      </div>
    </div>
  );
}

export function ThreadRunArtifactCards({
  threadRef,
  runId,
  messageId,
}: {
  readonly threadRef: ScopedThreadRef | null;
  readonly runId?: string | null;
  readonly messageId?: string | null;
}) {
  const threadId = threadRef?.threadId ?? null;
  const environmentId = threadRef?.environmentId ?? null;
  const artifactsById = useArtifactsStore((state) => state.artifactsById);
  const artifactIdsByThread = useArtifactsStore((state) => state.artifactIdsByThread);
  const artifacts = useMemo(() => {
    if (threadId === null) return EMPTY_ARTIFACTS;
    return selectArtifactsForThread({ artifactsById, artifactIdsByThread }, threadId);
  }, [threadId, artifactsById, artifactIdsByThread]);

  useEffect(() => {
    if (threadId === null || environmentId === null) return;
    ensureArtifactEventStream(environmentId);
    loadThreadArtifactsOnce(environmentId, threadId);
  }, [threadId, environmentId]);

  useEffect(() => {
    if (threadId === null || threadRef === null) return;
    const drain = () => {
      let pending = useArtifactsStore.getState().consumeOpenRequest(threadId);
      while (pending) {
        useRightPanelStore.getState().openArtifact(threadRef, {
          artifactId: pending.artifactId,
          artifactUrl: pending.artifactUrl,
          title: pending.title,
          artifactType: pending.artifactType,
          ...(pending.viewUrl ? { viewUrl: pending.viewUrl } : {}),
        });
        pending = useArtifactsStore.getState().consumeOpenRequest(threadId);
      }
    };
    drain();
    return useArtifactsStore.subscribe((state, previous) => {
      if (state.openRequestsByThread !== previous.openRequestsByThread) drain();
    });
  }, [threadId, threadRef]);

  const matching = artifacts.filter((artifact) => {
    if (runId != null && artifact.runId === runId) return true;
    if (messageId != null && artifact.messageId === messageId) return true;
    if (
      runId == null &&
      messageId == null &&
      artifact.runId == null &&
      artifact.messageId == null
    ) {
      return true;
    }
    return false;
  });

  if (threadRef === null || matching.length === 0) return null;

  return (
    <div className="mt-2 flex flex-col gap-2" data-thread-artifacts={threadId ?? undefined}>
      {matching.map((artifact) => (
        <XtworkArtifactCard key={artifact.artifactId} artifact={artifact} threadRef={threadRef} />
      ))}
    </div>
  );
}

const EMPTY_ARTIFACTS: ReadonlyArray<ArtifactRecord> = [];
