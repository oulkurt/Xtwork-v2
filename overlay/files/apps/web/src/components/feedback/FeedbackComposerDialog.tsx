import {
  DIAGNOSTIC_RETENTION_DAYS,
  FEEDBACK_CATEGORIES,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_IMAGES,
  MAX_FEEDBACK_IMAGE_BYTES,
  MAX_FEEDBACK_TITLE_LENGTH,
  buildPrefilledGithubIssueUrl,
  type FeedbackCategory,
  type FeedbackDraft,
  type FeedbackIdentityState,
  type FeedbackImageUploadInput,
  type FeedbackRecentThread,
  type FeedbackSubmitRequest,
  type FeedbackSubmitResponse,
  type SessionDiagnosticPreview,
} from "@t3tools/shared/xtworkFeedback";
import {
  AlertCircleIcon,
  Building2Icon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  FileTextIcon,
  ImagePlusIcon,
  Loader2Icon,
  ShieldCheckIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
} from "react";
import { APP_VERSION } from "../../branding";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import {
  FEEDBACK_CATEGORY_LABELS,
  deleteFeedbackDraft,
  fetchFeedbackDraft,
  formatByteSize,
  formatRelativeTimeZh,
  getFeedbackErrorMessage,
  openExternalFeedbackUrl,
  previewSessionDiagnostic,
  submitFeedback,
} from "./feedbackClient";

export interface FeedbackComposerLaunch {
  readonly key: number;
  readonly draftId?: string;
  readonly threadId?: string;
  readonly fromError?: boolean;
}

interface FeedbackComposerDialogProps {
  readonly open: boolean;
  readonly launch: FeedbackComposerLaunch;
  readonly identity: FeedbackIdentityState;
  readonly repository: string;
  readonly recentThreads: ReadonlyArray<FeedbackRecentThread>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmitted: (response: FeedbackSubmitResponse) => void;
  readonly onDraftDeleted?: (draftId: string) => void;
}

interface PendingImageAttachment extends FeedbackImageUploadInput {
  readonly key: string;
  readonly bytes: number;
}

const FEEDBACK_THREAD_PROVIDER_LABELS: Readonly<Record<string, string>> = {
  xtworkPi: "小瞳",
  claudeAgent: "Claude Code",
  codex: "Codex",
  xtworkKimiCode: "Kimi Code",
  xtworkQoder: "Qoder",
  xtworkCodebuddyCode: "Codebuddy Code",
  xtworkDeepseekHarness: "DeepSeek Harness",
};

function formatFeedbackThreadProvider(provider: string): string {
  const trimmed = provider.trim();
  return FEEDBACK_THREAD_PROVIDER_LABELS[trimmed] ?? (trimmed || provider);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("无法读取图片内容"));
      }
    };
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function FeedbackComposerForm({
  launch,
  identity,
  repository,
  recentThreads,
  onClose,
  onSubmitted,
  onDraftDeleted,
}: {
  readonly launch: FeedbackComposerLaunch;
  readonly identity: FeedbackIdentityState;
  readonly repository: string;
  readonly recentThreads: ReadonlyArray<FeedbackRecentThread>;
  readonly onClose: () => void;
  readonly onSubmitted: (response: FeedbackSubmitResponse) => void;
  readonly onDraftDeleted?: (draftId: string) => void;
}) {
  const hasErrorOrThreadIntent = Boolean(launch.threadId || launch.fromError);
  const latestErrorThreadId = recentThreads.find((thread) => thread.hasError)?.threadId;
  const defaultThreadId =
    launch.threadId ??
    (launch.fromError ? latestErrorThreadId : undefined) ??
    recentThreads[0]?.threadId ??
    "";

  const [category, setCategory] = useState<FeedbackCategory>(
    hasErrorOrThreadIntent ? "bug" : "improvement",
  );
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [nickname, setNickname] = useState(identity.nickname || identity.effectiveName);
  const [images, setImages] = useState<ReadonlyArray<PendingImageAttachment>>([]);
  const [imageError, setImageError] = useState<string | null>(null);
  const [draggingImages, setDraggingImages] = useState(false);

  const [attachSession, setAttachSession] = useState(false);
  const [selectedThreadId, setSelectedThreadId] = useState(defaultThreadId);
  const [includeConversationText, setIncludeConversationText] = useState(false);

  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [diagnosticPreview, setDiagnosticPreview] = useState<SessionDiagnosticPreview | null>(null);
  const [expandedFiles, setExpandedFiles] = useState<Readonly<Record<string, boolean>>>({});
  const [previewRefreshNonce, setPreviewRefreshNonce] = useState(0);

  const [loadedDraft, setLoadedDraft] = useState<FeedbackDraft | null>(null);
  const [loadingDraft, setLoadingDraft] = useState(Boolean(launch.draftId));
  const [draftError, setDraftError] = useState<string | null>(null);
  const [deletingDraft, setDeletingDraft] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageSeqRef = useRef(0);

  useEffect(() => {
    if (!launch.draftId) return;
    const controller = new AbortController();
    setLoadingDraft(true);
    setDraftError(null);
    void fetchFeedbackDraft(launch.draftId, controller.signal)
      .then(({ draft }) => {
        if (controller.signal.aborted) return;
        setLoadedDraft(draft);
        setCategory(draft.category);
        setTitle(draft.title);
        setBody(draft.body);
        if (draft.threadId) {
          setSelectedThreadId(draft.threadId);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDraftError(getFeedbackErrorMessage(error, "加载预填草稿失败，仍可手动填写提交。"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingDraft(false);
        }
      });
    return () => controller.abort();
  }, [launch.draftId]);

  useEffect(() => {
    if (!previewOpen || !attachSession || !selectedThreadId) {
      return;
    }
    const controller = new AbortController();
    setPreviewLoading(true);
    setPreviewError(null);
    void previewSessionDiagnostic(
      {
        threadId: selectedThreadId,
        includeConversationText,
      },
      controller.signal,
    )
      .then((preview) => {
        if (!controller.signal.aborted) {
          setDiagnosticPreview(preview);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDiagnosticPreview(null);
        setPreviewError(getFeedbackErrorMessage(error, "无法生成诊断预览，请重试。"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setPreviewLoading(false);
        }
      });
    return () => controller.abort();
  }, [attachSession, includeConversationText, previewOpen, previewRefreshNonce, selectedThreadId]);

  const appendImageFiles = useCallback(
    async (incoming: ReadonlyArray<File>) => {
      if (incoming.length === 0) return;
      setImageError(null);
      const remainingSlots = MAX_FEEDBACK_IMAGES - images.length;
      if (remainingSlots <= 0) {
        setImageError(`最多只能上传 ${MAX_FEEDBACK_IMAGES} 张截图。`);
        return;
      }

      const nextAttachments: PendingImageAttachment[] = [];
      let rejectedMessage: string | null = null;

      for (const file of incoming) {
        if (nextAttachments.length >= remainingSlots) {
          rejectedMessage = `最多只能上传 ${MAX_FEEDBACK_IMAGES} 张截图，超出部分已忽略。`;
          break;
        }
        if (!file.type.startsWith("image/")) {
          rejectedMessage = "仅支持粘贴或上传图片文件。";
          continue;
        }
        if (file.size > MAX_FEEDBACK_IMAGE_BYTES) {
          rejectedMessage = `单张截图不能超过 ${formatByteSize(MAX_FEEDBACK_IMAGE_BYTES)}。`;
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          imageSeqRef.current += 1;
          nextAttachments.push({
            key: `img-${imageSeqRef.current}-${file.name}`,
            filename: file.name || `screenshot-${imageSeqRef.current}.png`,
            mimeType: file.type || "image/png",
            dataUrl,
            bytes: file.size,
          });
        } catch (error: unknown) {
          rejectedMessage = getFeedbackErrorMessage(error, "读取图片失败。");
        }
      }

      if (nextAttachments.length > 0) {
        setImages((prev) => [...prev, ...nextAttachments].slice(0, MAX_FEEDBACK_IMAGES));
      }
      if (rejectedMessage) {
        setImageError(rejectedMessage);
      }
    },
    [images.length],
  );

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    void appendImageFiles(files);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const clipboardItems = Array.from(event.clipboardData.items);
    const pastedImages: File[] = [];
    for (const entry of clipboardItems) {
      if (entry.kind === "file" && entry.type.startsWith("image/")) {
        const file = entry.getAsFile();
        if (file) pastedImages.push(file);
      }
    }
    if (pastedImages.length > 0) {
      event.preventDefault();
      void appendImageFiles(pastedImages);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDraggingImages(false);
    const files = Array.from(event.dataTransfer.files).filter((file) =>
      file.type.startsWith("image/"),
    );
    if (files.length > 0) {
      void appendImageFiles(files);
    }
  };

  const handleDiscardDraft = async () => {
    if (!loadedDraft || deletingDraft) return;
    setDeletingDraft(true);
    try {
      await deleteFeedbackDraft(loadedDraft.draftId);
      onDraftDeleted?.(loadedDraft.draftId);
      setLoadedDraft(null);
      onClose();
    } catch (error: unknown) {
      setDraftError(getFeedbackErrorMessage(error, "删除草稿失败。"));
    } finally {
      setDeletingDraft(false);
    }
  };

  const handleOpenGithubIssue = () => {
    const url = buildPrefilledGithubIssueUrl({
      repository,
      category,
      title,
      body,
      appVersion: APP_VERSION,
    });
    openExternalFeedbackUrl(url);
  };

  const handleSubmit = async () => {
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setSubmitError("请先填写简洁明确的标题。");
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    try {
      const trimmedNickname = nickname.trim();
      const uploadImages: ReadonlyArray<FeedbackImageUploadInput> = images.map(
        ({ filename, mimeType, dataUrl }) => ({
          filename,
          mimeType,
          dataUrl,
        }),
      );
      const activeDraftId = loadedDraft?.draftId ?? launch.draftId;
      const payload: FeedbackSubmitRequest = {
        category,
        title: trimmedTitle,
        body: body.trim(),
        ...(!identity.companyMemberName && trimmedNickname ? { nickname: trimmedNickname } : {}),
        ...(uploadImages.length > 0 ? { images: uploadImages } : {}),
        ...(attachSession && selectedThreadId
          ? {
              threadId: selectedThreadId,
              attachSession: true,
              includeConversationText,
            }
          : { attachSession: false }),
        ...(activeDraftId ? { draftId: activeDraftId } : {}),
        appVersion: APP_VERSION,
        platform: navigator.platform || "desktop",
      };
      const response = await submitFeedback(payload);
      onSubmitted(response);
      onClose();
    } catch (error: unknown) {
      setSubmitError(getFeedbackErrorMessage(error, "提交失败，请检查网络连接后重试。"));
    } finally {
      setSubmitting(false);
    }
  };

  const highlightDiagnosticCard =
    category === "bug" ||
    Boolean(launch.threadId || launch.fromError || loadedDraft?.threadId || loadedDraft?.attachSession);
  const showErrorContextHint = Boolean(launch.fromError || loadedDraft?.errorSummary);
  const selectedThreadMissingFromList =
    selectedThreadId.length > 0 &&
    !recentThreads.some((thread) => thread.threadId === selectedThreadId);

  return (
    <>
      <DialogHeader className="border-b border-border/60 pb-4">
        <DialogTitle className="text-base font-semibold text-foreground">发起提议</DialogTitle>
        <DialogDescription className="text-xs text-muted-foreground">
          反馈 Bug、已有功能体验问题或新能力想法。每条提议都会在看板中同步进展。
        </DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-4 py-4">
        {loadingDraft ? (
          <div className="flex items-center gap-2 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            <Loader2Icon className="size-3.5 animate-spin" />
            正在载入预填草稿...
          </div>
        ) : null}

        {loadedDraft ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/25 bg-sky-500/[0.07] px-3 py-2 text-xs text-sky-900 dark:border-sky-400/25 dark:bg-sky-400/[0.09] dark:text-sky-200"
            data-testid="feedback-draft-banner"
          >
            <span>已从草稿预填内容，可在确认后直接提交。</span>
            <Button
              className="xtwork-feedback-press h-6 px-2 text-[11px]"
              disabled={deletingDraft}
              onClick={() => void handleDiscardDraft()}
              size="xs"
              variant="ghost"
            >
              <Trash2Icon className="size-3" />
              丢弃草稿
            </Button>
          </div>
        ) : null}

        {showErrorContextHint ? (
          <div
            className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs leading-relaxed text-amber-950 dark:border-amber-400/25 dark:bg-amber-400/[0.08] dark:text-amber-100"
            data-testid="feedback-error-context-hint"
            role="status"
          >
            <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
            <span>
              已定位到当前异常对话，如需排查细节，请手动勾选下方「附带会话诊断包」（仅开发者私有可见，不会公开展示）。
            </span>
          </div>
        ) : null}

        {draftError ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
            <AlertCircleIcon className="size-3.5 shrink-0" />
            <span>{draftError}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <span className="text-xs font-medium text-foreground">分类</span>
          <div
            aria-label="意见分类"
            className="grid grid-cols-3 gap-1.5 rounded-xl border border-border/70 bg-muted/40 p-1 dark:bg-muted/25"
            role="radiogroup"
          >
            {FEEDBACK_CATEGORIES.map((option) => {
              const selected = category === option;
              return (
                <button
                  aria-checked={selected}
                  className={cn(
                    "cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "bg-card text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                  data-testid={`feedback-compose-category-${option}`}
                  key={option}
                  onClick={() => setCategory(option)}
                  role="radio"
                  type="button"
                >
                  {FEEDBACK_CATEGORY_LABELS[option]}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground" htmlFor="feedback-title-input">
              标题
            </label>
            <span
              className={cn(
                "font-mono text-[11px] tabular-nums",
                title.length > MAX_FEEDBACK_TITLE_LENGTH - 20
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground",
              )}
            >
              {title.length}/{MAX_FEEDBACK_TITLE_LENGTH}
            </span>
          </div>
          <Input
            id="feedback-title-input"
            maxLength={MAX_FEEDBACK_TITLE_LENGTH}
            onChange={(event) => {
              setTitle(event.target.value);
              if (submitError) setSubmitError(null);
            }}
            placeholder={
              category === "bug"
                ? "一句话概括遇到的问题..."
                : category === "feature"
                  ? "一句话描述你希望新增的能力..."
                  : "一句话概括你想优化的体验..."
            }
            value={title}
          />
        </div>

        <div
          className={cn(
            "space-y-2 rounded-xl border p-3",
            draggingImages
              ? "border-primary bg-primary/[0.04]"
              : "border-border/70 bg-card",
          )}
          onDragLeave={() => setDraggingImages(false)}
          onDragOver={(event) => {
            event.preventDefault();
            setDraggingImages(true);
          }}
          onDrop={handleDrop}
        >
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground" htmlFor="feedback-body-input">
              详细说明
            </label>
            <span className="text-[11px] text-muted-foreground">
              支持直接粘贴或拖拽截图（最多 {MAX_FEEDBACK_IMAGES} 张，单张 ≤ 4 MB）
            </span>
          </div>
          <Textarea
            id="feedback-body-input"
            maxLength={MAX_FEEDBACK_BODY_LENGTH}
            onChange={(event) => setBody(event.target.value)}
            onPaste={handlePaste}
            placeholder="补充复现步骤、上下文场景或预期效果..."
            rows={4}
            value={body}
          />

          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
            <div className="flex items-center gap-2">
              <input
                accept="image/*"
                className="hidden"
                multiple
                onChange={handleFileChange}
                ref={fileInputRef}
                type="file"
              />
              <Button
                className="xtwork-feedback-press"
                disabled={images.length >= MAX_FEEDBACK_IMAGES}
                onClick={() => fileInputRef.current?.click()}
                size="xs"
                variant="outline"
              >
                <ImagePlusIcon className="size-3.5" />
                添加截图（{images.length}/{MAX_FEEDBACK_IMAGES}）
              </Button>
            </div>
            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
              {body.length}/{MAX_FEEDBACK_BODY_LENGTH}
            </span>
          </div>

          {imageError ? (
            <p className="text-xs text-destructive" role="alert">
              {imageError}
            </p>
          ) : null}

          {images.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {images.map((image) => (
                <div
                  className="group relative flex flex-col items-center gap-1"
                  key={image.key}
                >
                  <div className="relative size-16 overflow-hidden rounded-lg border border-border/75 bg-muted">
                    <img
                      alt={image.filename}
                      className="size-full object-cover"
                      src={image.dataUrl}
                    />
                    <button
                      aria-label={`移除截图 ${image.filename}`}
                      className="absolute top-0.5 right-0.5 inline-flex size-5 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
                      onClick={() =>
                        setImages((prev) => prev.filter((entry) => entry.key !== image.key))
                      }
                      type="button"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </div>
                  <span className="max-w-16 truncate font-mono text-[10px] text-muted-foreground tabular-nums">
                    {formatByteSize(image.bytes)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <section
          aria-label="会话诊断包设置"
          className={cn(
            "space-y-3 rounded-xl border p-3.5",
            highlightDiagnosticCard
              ? "border-emerald-600/30 bg-emerald-500/[0.04] dark:border-emerald-400/25 dark:bg-emerald-400/[0.06]"
              : "border-border/70 bg-muted/30 dark:bg-muted/20",
          )}
          data-testid="feedback-diagnostic-card"
        >
          <div className="flex items-start justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <label
                  className="flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-foreground"
                  htmlFor="feedback-attach-session-switch"
                >
                  <ShieldCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                  附带会话诊断包以帮助排查（仅开发者私密可见，绝不公开展示）
                </label>
                {highlightDiagnosticCard && !attachSession ? (
                  <span
                    className="inline-flex items-center rounded-md border border-emerald-600/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10.5px] leading-none font-medium text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-400/12 dark:text-emerald-200"
                    data-testid="feedback-diagnostic-recommended-badge"
                  >
                    推荐勾选以附带当前会话诊断
                  </span>
                ) : null}
              </div>
              <p className="text-[11.5px] text-muted-foreground">
                上传前自动脱敏密钥、Token 与本机路径，{DIAGNOSTIC_RETENTION_DAYS} 天后自动销毁。
              </p>
            </div>
            <Switch
              checked={attachSession}
              data-testid="feedback-attach-session-switch"
              id="feedback-attach-session-switch"
              onCheckedChange={(checked) => {
                setAttachSession(checked);
                if (checked && !selectedThreadId && recentThreads[0]) {
                  setSelectedThreadId(recentThreads[0].threadId);
                }
              }}
              size="sm"
            />
          </div>

          {attachSession ? (
            <div className="space-y-3 border-t border-border/55 pt-3">
              <div className="space-y-1.5">
                <label
                  className="text-xs font-medium text-foreground"
                  htmlFor="feedback-thread-select"
                >
                  关联会话
                </label>
                {recentThreads.length === 0 && !selectedThreadMissingFromList ? (
                  <p className="rounded-lg border border-dashed border-border/70 px-3 py-2 text-xs text-muted-foreground">
                    暂无可附带的本地会话记录。
                  </p>
                ) : (
                  <select
                    aria-label="关联会话"
                    className="h-8 w-full rounded-lg border border-input bg-background px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
                    data-testid="feedback-thread-select"
                    id="feedback-thread-select"
                    onChange={(event) => {
                      setSelectedThreadId(event.target.value);
                      setDiagnosticPreview(null);
                    }}
                    value={selectedThreadId}
                  >
                    {selectedThreadMissingFromList ? (
                      <option value={selectedThreadId}>
                        当前关联会话（{selectedThreadId}）
                      </option>
                    ) : null}
                    {recentThreads.map((thread) => (
                      <option key={thread.threadId} value={thread.threadId}>
                        {thread.hasError ? "● [异常] " : ""}
                        {thread.title} · {formatFeedbackThreadProvider(thread.provider)} ·{" "}
                        {formatRelativeTimeZh(thread.updatedAt)}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-foreground">隐私范围</span>
                <div
                  aria-label="诊断包隐私模式"
                  className="grid grid-cols-1 gap-1.5 rounded-lg border border-border/70 bg-muted/45 p-1 sm:grid-cols-2 dark:bg-muted/25"
                  role="radiogroup"
                >
                  <button
                    aria-checked={includeConversationText}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      includeConversationText
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    data-testid="feedback-privacy-full"
                    onClick={() => setIncludeConversationText(true)}
                    role="radio"
                    type="button"
                  >
                    包含脱敏后的完整对话
                  </button>
                  <button
                    aria-checked={!includeConversationText}
                    className={cn(
                      "cursor-pointer rounded-md px-2.5 py-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      !includeConversationText
                        ? "bg-card text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    data-testid="feedback-privacy-logs-only"
                    onClick={() => setIncludeConversationText(false)}
                    role="radio"
                    type="button"
                  >
                    仅保留错误日志与工具结构
                  </button>
                </div>
              </div>

              {selectedThreadId ? (
                <div className="space-y-2">
                  <button
                    aria-expanded={previewOpen}
                    className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border/75 bg-card px-2.5 py-1.5 text-xs font-medium text-foreground hover:border-border"
                    data-testid="feedback-diagnostic-preview-toggle"
                    onClick={() => setPreviewOpen((prev) => !prev)}
                    type="button"
                  >
                    <span>预览将上传的内容</span>
                    {previewOpen ? (
                      <ChevronUpIcon className="size-3.5 text-muted-foreground" />
                    ) : (
                      <ChevronDownIcon className="size-3.5 text-muted-foreground" />
                    )}
                  </button>

                  {previewOpen ? (
                    <div
                      className="space-y-2.5 rounded-xl border border-border/70 bg-card p-3"
                      data-testid="feedback-diagnostic-preview-panel"
                    >
                      {previewLoading ? (
                        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
                          <Loader2Icon className="size-3.5 animate-spin" />
                          正在扫描并脱敏会话诊断包...
                        </div>
                      ) : previewError ? (
                        <div className="flex items-center justify-between gap-2 text-xs text-destructive">
                          <span>{previewError}</span>
                          <Button
                            onClick={() => setPreviewRefreshNonce((count) => count + 1)}
                            size="xs"
                            variant="outline"
                          >
                            重试
                          </Button>
                        </div>
                      ) : diagnosticPreview ? (
                        <div className="space-y-2.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span
                              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] px-2 py-1 text-[11.5px] font-medium text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-400/[0.1] dark:text-emerald-200"
                              data-testid="feedback-redacted-badge"
                            >
                              <ShieldCheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                              已自动脱敏 {diagnosticPreview.redactedCount} 处敏感信息，
                              {DIAGNOSTIC_RETENTION_DAYS} 天后自动销毁
                            </span>
                            <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
                              总计 {formatByteSize(diagnosticPreview.totalBytes)}
                            </span>
                          </div>

                          <p className="text-[11.5px] text-muted-foreground tabular-nums">
                            {diagnosticPreview.messageCount} 条消息 ·{" "}
                            {diagnosticPreview.turnItemCount} 条工具记录 ·{" "}
                            {diagnosticPreview.logLineCount} 行日志
                            {diagnosticPreview.model ? ` · ${diagnosticPreview.model}` : ""}
                          </p>

                          <div className="divide-y divide-border/60 rounded-lg border border-border/65">
                            {diagnosticPreview.files.map((file) => {
                              const expanded = Boolean(expandedFiles[file.name]);
                              return (
                                <div className="bg-background/60" key={file.name}>
                                  <button
                                    aria-expanded={expanded}
                                    className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-2 text-left text-xs hover:bg-muted/40"
                                    onClick={() =>
                                      setExpandedFiles((prev) => ({
                                        ...prev,
                                        [file.name]: !prev[file.name],
                                      }))
                                    }
                                    type="button"
                                  >
                                    <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] text-foreground">
                                      <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                                      <span className="truncate">{file.name}</span>
                                    </span>
                                    <span className="flex shrink-0 items-center gap-1.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                                      {formatByteSize(file.bytes)}
                                      {expanded ? (
                                        <ChevronUpIcon className="size-3" />
                                      ) : (
                                        <ChevronDownIcon className="size-3" />
                                      )}
                                    </span>
                                  </button>
                                  {expanded ? (
                                    <pre className="xtwork-feedback-scroll max-h-40 overflow-auto border-t border-border/50 bg-muted/35 p-2.5 font-mono text-[11px] leading-relaxed text-foreground/85">
                                      {file.preview}
                                    </pre>
                                  ) : null}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border/65 bg-muted/30 px-3.5 py-2.5 dark:bg-muted/20">
          {identity.companyMemberName ? (
            <div className="flex items-center gap-2 text-xs">
              <Building2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              <span className="text-muted-foreground">提交署名：</span>
              <span className="font-semibold text-foreground">{identity.effectiveName}</span>
              <span className="rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                企业微信已验证
              </span>
            </div>
          ) : (
            <div className="flex flex-1 flex-wrap items-center gap-2">
              <label
                className="shrink-0 text-xs font-medium text-muted-foreground"
                htmlFor="feedback-compose-nickname"
              >
                提交署名
              </label>
              <Input
                className="max-w-[220px]"
                id="feedback-compose-nickname"
                maxLength={40}
                onChange={(event) => setNickname(event.target.value)}
                placeholder="输入展示昵称"
                size="compact"
                value={nickname}
              />
            </div>
          )}
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            v{APP_VERSION}
          </span>
        </div>

        {submitError ? (
          <div
            className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
            role="alert"
          >
            <AlertCircleIcon className="size-4 shrink-0" />
            <span>{submitError}</span>
          </div>
        ) : null}
      </DialogPanel>

      <DialogFooter className="flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-center">
        <div className="flex flex-col items-start gap-0.5">
          <button
            className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
            data-testid="feedback-github-fallback-btn"
            onClick={handleOpenGithubIssue}
            type="button"
          >
            <ExternalLinkIcon className="size-3" />
            用个人 GitHub 账号提 Issue
          </button>
          <span className="text-[11px] text-muted-foreground">
            仅预填文字，绝不带入私有会话数据
          </span>
        </div>

        <div className="flex items-center justify-end gap-2">
          <Button
            className="xtwork-feedback-press"
            disabled={submitting}
            onClick={onClose}
            size="sm"
            variant="outline"
          >
            取消
          </Button>
          <Button
            className="xtwork-feedback-press"
            data-testid="feedback-compose-submit"
            disabled={submitting || loadingDraft}
            onClick={() => void handleSubmit()}
            size="sm"
          >
            {submitting ? (
              <>
                <Loader2Icon className="size-3.5 animate-spin" />
                提交中...
              </>
            ) : (
              "提交到意见箱"
            )}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

export function FeedbackComposerDialog({
  open,
  launch,
  identity,
  repository,
  recentThreads,
  onOpenChange,
  onSubmitted,
  onDraftDeleted,
}: FeedbackComposerDialogProps) {
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup
        className="max-w-2xl"
        data-testid="feedback-composer-dialog"
      >
        {open ? (
          <FeedbackComposerForm
            identity={identity}
            key={launch.key}
            launch={launch}
            onClose={() => onOpenChange(false)}
            {...(onDraftDeleted ? { onDraftDeleted } : {})}
            onSubmitted={onSubmitted}
            recentThreads={recentThreads}
            repository={repository}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
