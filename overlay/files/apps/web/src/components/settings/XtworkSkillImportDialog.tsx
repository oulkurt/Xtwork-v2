import type {
  SkillImportCandidate,
  SkillImportConflictPolicy,
  SkillImportItemReport,
  SkillImportItemStatus,
  SkillImportPreviewResult,
  SkillImportReport,
  SkillsCatalogSnapshot,
} from "@t3tools/shared/xtworkSkills";
import {
  AlertTriangleIcon,
  CheckCircle2Icon,
  FileArchiveIcon,
  FolderOpenIcon,
  FolderPlusIcon,
  Loader2Icon,
  RefreshCwIcon,
  UploadIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  executeSkillsImport,
  getDesktopMultiPickBridge,
  getSkillsErrorMessage,
  isSkillImportDriftedError,
  previewSkillsImport,
  readSkillArchiveFilesForImport,
  type SkillImportPreviewInput,
} from "../../lib/xtworkSkillsApi";
import { cn } from "../../lib/utils";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import "../xtwork/xtworkMotion.css";

const CONFLICT_POLICY_OPTIONS: readonly {
  readonly value: SkillImportConflictPolicy;
  readonly label: string;
}[] = [
  { value: "skip", label: "跳过" },
  { value: "overwrite", label: "覆盖" },
  { value: "rename", label: "保留副本" },
];

const ITEM_STATUS_META: Readonly<
  Record<
    SkillImportItemStatus,
    {
      readonly label: string;
      readonly variant: "default" | "secondary" | "outline" | "success" | "warning" | "error";
    }
  >
> = {
  imported: { label: "已导入", variant: "success" },
  overwritten: { label: "已覆盖", variant: "success" },
  renamed: { label: "已建副本", variant: "secondary" },
  skipped: { label: "已跳过", variant: "outline" },
  failed: { label: "失败", variant: "error" },
};

function isConflictCandidate(candidate: SkillImportCandidate): boolean {
  return (
    candidate.conflictWith !== undefined ||
    candidate.plannedAction === "skip" ||
    candidate.plannedAction === "overwrite" ||
    candidate.plannedAction === "rename"
  );
}

function candidatePriority(candidate: SkillImportCandidate): number {
  if (candidate.status === "invalid") return 0;
  if (isConflictCandidate(candidate)) return 1;
  if (candidate.status === "needs_repair") return 2;
  return 3;
}

function reportItemPriority(item: SkillImportItemReport): number {
  if (item.status === "failed") return 0;
  if (item.warnings.length > 0) return 1;
  if (item.status === "imported" || item.status === "overwritten" || item.status === "renamed") {
    return 2;
  }
  return 3;
}

type AsyncImportOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly error: string; readonly drifted: boolean };

type RetryImportOutcome =
  | {
      readonly ok: true;
      readonly freshPreview: SkillImportPreviewResult;
      readonly report: SkillImportReport;
    }
  | {
      readonly ok: false;
      readonly freshPreview?: SkillImportPreviewResult;
      readonly error: string;
      readonly drifted: boolean;
    };

async function fetchSkillImportPreviewSafe(
  request: SkillImportPreviewInput,
  signal: AbortSignal,
): Promise<AsyncImportOutcome<SkillImportPreviewResult>> {
  try {
    const data = await previewSkillsImport(request, signal);
    return { ok: true, data };
  } catch (cause) {
    return {
      ok: false,
      error: getSkillsErrorMessage(cause, "扫描导入源失败，请重试。"),
      drifted: false,
    };
  }
}

async function readArchiveFilesSafe(
  files: readonly File[],
): Promise<AsyncImportOutcome<Awaited<ReturnType<typeof readSkillArchiveFilesForImport>>>> {
  try {
    const data = await readSkillArchiveFilesForImport(files);
    return { ok: true, data };
  } catch (cause) {
    return {
      ok: false,
      error: getSkillsErrorMessage(cause, "读取归档文件失败。"),
      drifted: false,
    };
  }
}

async function executeSkillImportSafe(input: {
  readonly sourceRequest: SkillImportPreviewInput;
  readonly conflictPolicy: SkillImportConflictPolicy;
  readonly expectedPreviewFingerprint: string;
  readonly selectedCandidateIds: readonly string[];
}): Promise<AsyncImportOutcome<SkillImportReport>> {
  try {
    const data = await executeSkillsImport({
      ...input.sourceRequest,
      conflictPolicy: input.conflictPolicy,
      expectedPreviewFingerprint: input.expectedPreviewFingerprint,
      selectedCandidateIds: input.selectedCandidateIds,
    });
    return { ok: true, data };
  } catch (cause) {
    return {
      ok: false,
      error: getSkillsErrorMessage(cause, "导入技能失败，请重试。"),
      drifted: isSkillImportDriftedError(cause),
    };
  }
}

function matchRetryCandidateIds(
  freshPreview: SkillImportPreviewResult,
  failedItems: readonly SkillImportItemReport[],
): readonly string[] {
  const byId = new Map(freshPreview.candidates.map((candidate) => [candidate.candidateId, candidate]));
  const bySourcePath = new Map(
    freshPreview.candidates.map((candidate) => [candidate.sourceDisplayPath, candidate]),
  );
  const matched: string[] = [];
  const seen = new Set<string>();
  for (const item of failedItems) {
    const candidate = byId.get(item.candidateId) ?? bySourcePath.get(item.sourcePath);
    if (candidate && candidate.status !== "invalid" && !seen.has(candidate.candidateId)) {
      seen.add(candidate.candidateId);
      matched.push(candidate.candidateId);
    }
  }
  return matched;
}

async function retryFailedSkillsImportSafe(input: {
  readonly sourceRequest: SkillImportPreviewInput;
  readonly conflictPolicy: SkillImportConflictPolicy;
  readonly failedItems: readonly SkillImportItemReport[];
}): Promise<RetryImportOutcome> {
  let freshPreview: SkillImportPreviewResult;
  try {
    freshPreview = await previewSkillsImport({
      ...input.sourceRequest,
      conflictPolicy: input.conflictPolicy,
    });
  } catch (cause) {
    return {
      ok: false,
      error: getSkillsErrorMessage(cause, "刷新预览失败，请重试。"),
      drifted: false,
    };
  }

  const retryIds = matchRetryCandidateIds(freshPreview, input.failedItems);
  if (retryIds.length === 0) {
    return {
      ok: false,
      freshPreview,
      error: "未能匹配到可重试的失败项，请刷新预览确认。",
      drifted: false,
    };
  }

  try {
    const report = await executeSkillsImport({
      ...input.sourceRequest,
      conflictPolicy: input.conflictPolicy,
      expectedPreviewFingerprint: freshPreview.previewFingerprint,
      selectedCandidateIds: retryIds,
    });
    return { ok: true, freshPreview, report };
  } catch (cause) {
    return {
      ok: false,
      freshPreview,
      error: getSkillsErrorMessage(cause, "导入技能失败，请重试。"),
      drifted: isSkillImportDriftedError(cause),
    };
  }
}

export interface XtworkSkillImportDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialDroppedFiles?: readonly File[] | null;
  readonly onClearInitialDroppedFiles?: () => void;
  readonly onImportCompleted?: (snapshot: SkillsCatalogSnapshot) => void;
}

export function XtworkSkillImportDialog({
  open,
  onOpenChange,
  initialDroppedFiles,
  onClearInitialDroppedFiles,
  onImportCompleted,
}: XtworkSkillImportDialogProps) {
  const bridge = getDesktopMultiPickBridge();
  const canPickFolder = typeof bridge?.pickFolder === "function";
  const canPickFolders = typeof bridge?.pickFolders === "function";
  const canPickFiles = typeof bridge?.pickFiles === "function";

  const [sourceRequest, setSourceRequest] = useState<SkillImportPreviewInput | null>(null);
  const [conflictPolicy, setConflictPolicy] = useState<SkillImportConflictPolicy>("skip");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [preview, setPreview] = useState<SkillImportPreviewResult | null>(null);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [drifted, setDrifted] = useState(false);
  const [report, setReport] = useState<SkillImportReport | null>(null);
  const [dragActive, setDragActive] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const previewSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      previewAbortRef.current?.abort();
    };
  }, []);

  const resetState = useCallback(() => {
    previewAbortRef.current?.abort();
    setSourceRequest(null);
    setConflictPolicy("skip");
    setPreviewLoading(false);
    setPreviewError(null);
    setPreview(null);
    setSelectedIds(new Set());
    setImporting(false);
    setImportError(null);
    setDrifted(false);
    setReport(null);
    setDragActive(false);
  }, []);

  const runPreview = useCallback(
    async (
      baseRequest: SkillImportPreviewInput,
      nextPolicy: SkillImportConflictPolicy,
    ) => {
      previewAbortRef.current?.abort();
      const controller = new AbortController();
      previewAbortRef.current = controller;
      const seq = ++previewSeqRef.current;

      const requestWithPolicy: SkillImportPreviewInput = {
        ...baseRequest,
        conflictPolicy: nextPolicy,
      };
      setSourceRequest(baseRequest);
      setPreviewLoading(true);
      setPreviewError(null);
      setImportError(null);
      setDrifted(false);
      setReport(null);

      const outcome = await fetchSkillImportPreviewSafe(requestWithPolicy, controller.signal);
      if (!mountedRef.current || seq !== previewSeqRef.current || controller.signal.aborted) {
        return;
      }
      if (outcome.ok) {
        setPreview(outcome.data);
        setSelectedIds(
          new Set(
            outcome.data.candidates
              .filter((candidate) => candidate.defaultSelected)
              .map((candidate) => candidate.candidateId),
          ),
        );
      } else {
        setPreview(null);
        setSelectedIds(new Set());
        setPreviewError(outcome.error);
      }
      setPreviewLoading(false);
    },
    [],
  );

  const handleFilesSelected = useCallback(
    async (files: readonly File[]) => {
      if (files.length === 0 || importing) return;
      setPreviewLoading(true);
      setPreviewError(null);
      const outcome = await readArchiveFilesSafe(files);
      if (!mountedRef.current) return;
      if (!outcome.ok) {
        setPreviewLoading(false);
        setPreviewError(outcome.error);
        return;
      }
      await runPreview({ sourceKind: "archive", archives: outcome.data }, conflictPolicy);
    },
    [conflictPolicy, importing, runPreview],
  );

  useEffect(() => {
    if (!open) {
      resetState();
      return;
    }
    if (initialDroppedFiles && initialDroppedFiles.length > 0) {
      void handleFilesSelected(initialDroppedFiles);
      onClearInitialDroppedFiles?.();
    }
  }, [handleFilesSelected, initialDroppedFiles, onClearInitialDroppedFiles, open, resetState]);

  const handlePickParentDirectory = async () => {
    if (!canPickFolder || importing) return;
    const picked = await bridge?.pickFolder?.();
    if (!picked) return;
    await runPreview({ sourceKind: "directory", directoryPath: picked }, conflictPolicy);
  };

  const handlePickMultipleFolders = async () => {
    if (!canPickFolders || importing) return;
    const picked = await bridge?.pickFolders?.();
    if (!picked || picked.length === 0) return;
    await runPreview({ sourceKind: "directories", directoryPaths: [...picked] }, conflictPolicy);
  };

  const handlePickArchiveFiles = async () => {
    if (importing) return;
    if (canPickFiles) {
      const picked = await bridge?.pickFiles?.({
        filters: [{ name: "Skill Packages", extensions: ["zip", "skill"] }],
        multiple: true,
      });
      if (!picked || picked.length === 0) return;
      await runPreview({ sourceKind: "archive", archivePaths: [...picked] }, conflictPolicy);
      return;
    }
    fileInputRef.current?.click();
  };

  const handlePolicyChange = (nextPolicy: SkillImportConflictPolicy) => {
    if (nextPolicy === conflictPolicy || importing) return;
    setConflictPolicy(nextPolicy);
    if (sourceRequest) {
      void runPreview(sourceRequest, nextPolicy);
    }
  };

  const selectableCandidates = useMemo(
    () => (preview?.candidates ?? []).filter((candidate) => candidate.status !== "invalid"),
    [preview],
  );

  const sortedCandidates = useMemo(
    () =>
      [...(preview?.candidates ?? [])].sort(
        (left, right) => candidatePriority(left) - candidatePriority(right),
      ),
    [preview],
  );

  const sortedReportItems = useMemo(
    () =>
      [...(report?.items ?? [])].sort(
        (left, right) => reportItemPriority(left) - reportItemPriority(right),
      ),
    [report],
  );

  const allSelectableChecked =
    selectableCandidates.length > 0 &&
    selectableCandidates.every((candidate) => selectedIds.has(candidate.candidateId));

  const toggleSelectAll = (checked: boolean) => {
    if (!checked) {
      setSelectedIds(new Set());
      return;
    }
    setSelectedIds(new Set(selectableCandidates.map((candidate) => candidate.candidateId)));
  };

  const toggleCandidate = (candidateId: string, checked: boolean) => {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(candidateId);
      else next.delete(candidateId);
      return next;
    });
  };

  const failedReportItems = useMemo(
    () => (report?.items ?? []).filter((item) => item.status === "failed"),
    [report],
  );

  const handleExecuteImport = async () => {
    if (!sourceRequest || !preview || importing || previewLoading) return;
    const ids = [...selectedIds];
    if (ids.length === 0) return;

    setImporting(true);
    setImportError(null);
    setDrifted(false);

    const outcome = await executeSkillImportSafe({
      sourceRequest,
      conflictPolicy,
      expectedPreviewFingerprint: preview.previewFingerprint,
      selectedCandidateIds: ids,
    });
    if (!mountedRef.current) return;
    if (outcome.ok) {
      setReport(outcome.data);
      if (outcome.data.snapshot) {
        onImportCompleted?.(outcome.data.snapshot);
      }
    } else {
      if (outcome.drifted) {
        setDrifted(true);
      }
      setImportError(outcome.error);
    }
    setImporting(false);
  };

  const handleRetryFailed = async () => {
    if (!sourceRequest || importing || previewLoading || failedReportItems.length === 0) return;

    setImporting(true);
    setImportError(null);
    setDrifted(false);

    const outcome = await retryFailedSkillsImportSafe({
      sourceRequest,
      conflictPolicy,
      failedItems: failedReportItems,
    });
    if (!mountedRef.current) return;
    if (outcome.freshPreview) {
      setPreview(outcome.freshPreview);
    }
    if (outcome.ok) {
      setReport(outcome.report);
      if (outcome.report.snapshot) {
        onImportCompleted?.(outcome.report.snapshot);
      }
    } else {
      if (outcome.drifted) {
        setDrifted(true);
      }
      setImportError(outcome.error);
    }
    setImporting(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) {
      void handleFilesSelected(files);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (importing) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup
        data-testid="skill-import-dialog"
        className="flex max-h-[calc(100dvh-1.5rem)] max-w-xl flex-col overflow-hidden"
        showCloseButton={!importing}
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>
            {report
              ? report.summary.failed > 0
                ? `导入完成（${report.summary.failed} 项失败）`
                : "技能导入完成"
              : "导入技能"}
          </DialogTitle>
        </DialogHeader>

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept=".zip,.skill"
          className="hidden"
          data-testid="skill-import-file-input"
          onChange={(event) => {
            const files = event.target.files ? Array.from(event.target.files) : [];
            event.target.value = "";
            if (files.length > 0) {
              void handleFilesSelected(files);
            }
          }}
        />

        <DialogPanel className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {report ? (
            <div className="xtwork-enter space-y-3" data-testid="skill-import-report">
              {importError ? (
                <Alert variant={drifted ? "warning" : "error"}>
                  <AlertTriangleIcon />
                  <AlertTitle>{drifted ? "源内容已变化" : "重试失败"}</AlertTitle>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>{importError}</span>
                    {drifted && sourceRequest ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void runPreview(sourceRequest, conflictPolicy)}
                      >
                        刷新预览
                      </Button>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : null}

              <div className="xtwork-tabular flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                <span className="inline-flex items-center gap-1 text-foreground">
                  <CheckCircle2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  导入 {report.summary.imported}
                </span>
                {report.summary.overwritten > 0 ? <span>覆盖 {report.summary.overwritten}</span> : null}
                {report.summary.renamed > 0 ? <span>副本 {report.summary.renamed}</span> : null}
                {report.summary.skipped > 0 ? <span>跳过 {report.summary.skipped}</span> : null}
                {report.summary.failed > 0 ? (
                  <span className="text-destructive">失败 {report.summary.failed}</span>
                ) : null}
              </div>

              <div className="divide-y divide-border rounded-lg border border-border">
                {sortedReportItems.map((item) => {
                  const meta = ITEM_STATUS_META[item.status];
                  return (
                    <div
                      key={item.candidateId}
                      data-testid={`skill-import-report-item-${item.candidateId}`}
                      className="space-y-1 px-3 py-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-medium text-foreground">{item.name}</span>
                          <Badge variant={meta.variant} size="sm">
                            {meta.label}
                          </Badge>
                          {item.preservedDisabled ? (
                            <Badge variant="outline" size="sm">
                              已保留禁用
                            </Badge>
                          ) : null}
                        </div>
                        <span className="truncate font-mono text-[11px] text-muted-foreground">
                          {formatMiddleTruncatePath(item.sourcePath)}
                        </span>
                      </div>
                      {item.reason ? (
                        <div
                          role={item.status === "failed" ? "alert" : undefined}
                          className={
                            item.status === "failed"
                              ? "text-destructive"
                              : "text-muted-foreground"
                          }
                        >
                          {item.reason}
                        </div>
                      ) : null}
                      {item.warnings.length > 0 ? (
                        <ul className="space-y-0.5 text-amber-800 dark:text-amber-300">
                          {item.warnings.map((warning, idx) => (
                            <li key={`${item.candidateId}:rw:${idx}`}>· {warning}</li>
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
              <div
                onDragOver={(event) => {
                  event.preventDefault();
                  setDragActive(true);
                }}
                onDragLeave={() => setDragActive(false)}
                onDrop={handleDrop}
                data-testid="skill-import-dropzone"
                className={cn(
                  "flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed px-3 py-2.5 transition-colors",
                  dragActive
                    ? "border-primary bg-primary/5"
                    : "border-border/80 bg-muted/20",
                )}
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  {canPickFolder ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={importing || previewLoading}
                      data-testid="skill-import-pick-directory"
                      onClick={() => void handlePickParentDirectory()}
                    >
                      <FolderOpenIcon className="size-3.5" />
                      扫描目录
                    </Button>
                  ) : null}
                  {canPickFolders ? (
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={importing || previewLoading}
                      data-testid="skill-import-pick-folders"
                      onClick={() => void handlePickMultipleFolders()}
                    >
                      <FolderPlusIcon className="size-3.5" />
                      多选文件夹
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    disabled={importing || previewLoading}
                    data-testid="skill-import-pick-archives"
                    onClick={() => void handlePickArchiveFiles()}
                  >
                    <FileArchiveIcon className="size-3.5" />
                    选择 .zip / .skill
                  </Button>
                </div>
                <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  <UploadIcon className="size-3" />
                  支持拖放归档包
                </span>
              </div>

              {previewLoading ? (
                <div
                  data-testid="skill-import-loading"
                  className="flex items-center gap-2 py-6 text-sm text-muted-foreground"
                >
                  <Loader2Icon className="size-4 motion-safe:animate-spin" />
                  <span>正在扫描并校验技能…</span>
                </div>
              ) : previewError ? (
                <Alert variant="error" data-testid="skill-import-error">
                  <AlertTriangleIcon />
                  <AlertTitle>扫描失败</AlertTitle>
                  <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                    <span>{previewError}</span>
                    {sourceRequest ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        onClick={() => void runPreview(sourceRequest, conflictPolicy)}
                      >
                        重试
                      </Button>
                    ) : null}
                  </AlertDescription>
                </Alert>
              ) : preview ? (
                <div className="xtwork-enter space-y-2.5" data-testid="skill-import-preview">
                  {importError ? (
                    <Alert variant={drifted ? "warning" : "error"}>
                      <AlertTriangleIcon />
                      <AlertTitle>{drifted ? "源内容已变化" : "导入失败"}</AlertTitle>
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                        <span>{importError}</span>
                        {drifted && sourceRequest ? (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => void runPreview(sourceRequest, conflictPolicy)}
                          >
                            刷新预览
                          </Button>
                        ) : null}
                      </AlertDescription>
                    </Alert>
                  ) : null}

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <label className="inline-flex cursor-pointer items-center gap-2">
                      <Checkbox
                        aria-label="全选可导入技能"
                        checked={allSelectableChecked}
                        disabled={importing || selectableCandidates.length === 0}
                        onCheckedChange={(checked) => toggleSelectAll(checked === true)}
                      />
                      <span className="xtwork-tabular text-muted-foreground">
                        已选 <strong className="text-foreground">{selectedIds.size}</strong> /{" "}
                        {preview.summary.total}
                      </span>
                    </label>

                    <div
                      role="group"
                      aria-label="重名冲突策略"
                      className="inline-flex items-center gap-1"
                    >
                      {CONFLICT_POLICY_OPTIONS.map((opt) => (
                        <Button
                          key={opt.value}
                          type="button"
                          size="xs"
                          variant={conflictPolicy === opt.value ? "secondary" : "outline"}
                          aria-pressed={conflictPolicy === opt.value}
                          disabled={importing}
                          data-testid={`skill-import-policy-${opt.value}`}
                          onClick={() => handlePolicyChange(opt.value)}
                        >
                          {opt.label}
                        </Button>
                      ))}
                    </div>
                  </div>

                  {sortedCandidates.length === 0 ? (
                    <div
                      data-testid="skill-import-empty"
                      className="rounded-lg border border-dashed border-border py-8 text-center text-xs text-muted-foreground"
                    >
                      未发现包含 SKILL.md 的技能目录
                    </div>
                  ) : (
                    <div className="divide-y divide-border rounded-lg border border-border">
                      {sortedCandidates.map((candidate) => {
                        const checked = selectedIds.has(candidate.candidateId);
                        const invalid = candidate.status === "invalid";
                        return (
                          <div
                            key={candidate.candidateId}
                            data-testid={`skill-import-candidate-${candidate.candidateId}`}
                            className="space-y-1 px-3 py-2 text-xs"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <label
                                className={cn(
                                  "flex min-w-0 items-center gap-2",
                                  invalid ? "cursor-not-allowed opacity-65" : "cursor-pointer",
                                )}
                              >
                                <Checkbox
                                  aria-label={`选择技能 ${candidate.name}`}
                                  checked={checked}
                                  disabled={invalid || importing}
                                  onCheckedChange={(value) =>
                                    toggleCandidate(candidate.candidateId, value === true)
                                  }
                                />
                                <span className="truncate font-medium text-foreground">
                                  {candidate.name}
                                </span>
                              </label>

                              <div className="flex shrink-0 flex-wrap items-center gap-1">
                                {candidate.status === "invalid" ? (
                                  <Badge variant="error" size="sm">
                                    {candidate.conflictWith ? "目录冲突" : "无效"}
                                  </Badge>
                                ) : isConflictCandidate(candidate) ? (
                                  <Badge
                                    variant={
                                      candidate.plannedAction === "skip" ? "outline" : "warning"
                                    }
                                    size="sm"
                                  >
                                    {candidate.plannedAction === "skip"
                                      ? "同名跳过"
                                      : candidate.plannedAction === "overwrite"
                                        ? "同名覆盖"
                                        : "另存副本"}
                                  </Badge>
                                ) : candidate.status === "needs_repair" ? (
                                  <Badge variant="warning" size="sm">
                                    自动修复
                                  </Badge>
                                ) : (
                                  <Badge variant="success" size="sm">
                                    就绪
                                  </Badge>
                                )}
                                {candidate.companionFileCount > 0 ? (
                                  <span className="xtwork-tabular text-[11px] text-muted-foreground">
                                    附属 {candidate.companionFileCount}
                                  </span>
                                ) : null}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2 pl-6 text-[11px] text-muted-foreground">
                              <span className="min-w-0 truncate">
                                {candidate.description || candidate.plannedSlug}
                              </span>
                              <span className="shrink-0 font-mono">
                                {formatMiddleTruncatePath(candidate.sourceDisplayPath)}
                              </span>
                            </div>

                            {candidate.error ? (
                              <div role="alert" className="pl-6 text-destructive">
                                {candidate.error}
                              </div>
                            ) : null}

                            {candidate.warnings.length > 0 ? (
                              <ul className="space-y-0.5 pl-6 text-amber-800 dark:text-amber-300">
                                {candidate.warnings.map((warning, idx) => (
                                  <li key={`${candidate.candidateId}:w:${idx}`}>· {warning}</li>
                                ))}
                              </ul>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : null}
            </div>
          )}
        </DialogPanel>

        <DialogFooter className="shrink-0">
          {report ? (
            <>
              <DialogClose
                render={
                  <Button
                    type="button"
                    variant={failedReportItems.length > 0 ? "outline" : "default"}
                    disabled={importing}
                  >
                    完成
                  </Button>
                }
              />
              {failedReportItems.length > 0 ? (
                <Button
                  type="button"
                  variant="default"
                  disabled={importing}
                  data-testid="skill-import-retry-failed"
                  onClick={() => void handleRetryFailed()}
                >
                  {importing ? (
                    <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                  ) : (
                    <RefreshCwIcon className="size-3.5" />
                  )}
                  重试失败项（{failedReportItems.length}）
                </Button>
              ) : null}
            </>
          ) : (
            <>
              <DialogClose
                render={
                  <Button type="button" variant="outline" disabled={importing}>
                    取消
                  </Button>
                }
              />
              <Button
                type="button"
                variant="default"
                disabled={importing || previewLoading || !preview || selectedIds.size === 0 || drifted}
                data-testid="skill-import-confirm"
                onClick={() => void handleExecuteImport()}
              >
                {importing ? (
                  <>
                    <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                    导入中…
                  </>
                ) : (
                  `导入（${selectedIds.size}）`
                )}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
