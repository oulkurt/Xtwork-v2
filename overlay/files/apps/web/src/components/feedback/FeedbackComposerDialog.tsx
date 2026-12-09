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
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  ExternalLinkIcon,
  FileTextIcon,
  ImagePlusIcon,
  LightbulbIcon,
  Loader2Icon,
  SendIcon,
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
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { APP_VERSION } from "../../branding";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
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

export interface FeedbackComposerFallbackDraft {
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly threadId?: string;
}

export interface FeedbackComposerLaunch {
  readonly key: number;
  readonly draftId?: string;
  readonly threadId?: string;
  readonly fromError?: boolean;
  readonly initialCategory?: FeedbackCategory;
  readonly initialContent?: string;
  readonly initialImageFiles?: ReadonlyArray<File>;
  readonly fallbackDraft?: FeedbackComposerFallbackDraft;
}

interface FeedbackComposerDialogProps {
  readonly open: boolean;
  readonly launch: FeedbackComposerLaunch;
  readonly identity: FeedbackIdentityState;
  readonly repository: string;
  readonly recentThreads: ReadonlyArray<FeedbackRecentThread>;
  readonly isOffline?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSubmitted: (response: FeedbackSubmitResponse) => void;
  readonly onDraftDeleted?: (draftId: string) => void;
  readonly onOpenFeedbackBoard?: () => void;
}

interface PendingImageAttachment extends FeedbackImageUploadInput {
  readonly key: string;
  readonly bytes: number;
}

const SINGLE_LINE_TITLE_TARGET = 56;
const PRIVACY_MODE_OPTIONS = [false, true] as const;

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

function findSentenceBreakEnd(text: string): number | null {
  const window = text.slice(8, Math.min(text.length, 64));
  const match = /[。！？.!?]/.exec(window);
  if (!match || match.index === undefined) {
    return null;
  }
  return 8 + match.index + 1;
}

function deriveConciseTitle(text: string): string {
  const normalized = text.trim();
  if (normalized.length <= SINGLE_LINE_TITLE_TARGET) {
    return normalized;
  }
  const sentenceEnd = findSentenceBreakEnd(normalized);
  if (sentenceEnd !== null) {
    return normalized.slice(0, Math.min(sentenceEnd, MAX_FEEDBACK_TITLE_LENGTH)).trim();
  }
  return `${normalized.slice(0, SINGLE_LINE_TITLE_TARGET).trimEnd()}…`;
}

export function splitFeedbackContent(raw: string): {
  readonly title: string;
  readonly body: string;
} {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { title: "", body: "" };
  }

  const lines = trimmed.split(/\r?\n/);
  const firstLineIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstLineIndex < 0) {
    return { title: "", body: "" };
  }

  const firstLine = lines[firstLineIndex]!.trim();
  const remaining = lines.slice(firstLineIndex + 1).join("\n").trim();

  if (remaining.length > 0) {
    if (firstLine.length <= MAX_FEEDBACK_TITLE_LENGTH) {
      return { title: firstLine, body: remaining };
    }
    return { title: deriveConciseTitle(firstLine), body: trimmed };
  }

  const sentenceEnd = findSentenceBreakEnd(firstLine);
  if (sentenceEnd !== null && sentenceEnd < firstLine.length) {
    const restOfSingleLine = firstLine.slice(sentenceEnd).trim();
    if (restOfSingleLine.length > 0) {
      return {
        title: firstLine.slice(0, sentenceEnd).trim(),
        body: restOfSingleLine,
      };
    }
  }

  if (firstLine.length <= SINGLE_LINE_TITLE_TARGET) {
    return { title: firstLine, body: firstLine };
  }

  return { title: deriveConciseTitle(firstLine), body: firstLine };
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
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

function formatDraftText(title: string, body: string): string {
  const trimmedTitle = title.trim();
  const trimmedBody = body.trim();
  if (!trimmedTitle) return trimmedBody;
  return trimmedBody && trimmedBody !== trimmedTitle
    ? `${trimmedTitle}\n\n${trimmedBody}`
    : trimmedTitle;
}

function CollapsibleRegion({
  open,
  children,
}: {
  readonly open: boolean;
  readonly children: ReactNode;
}) {
  const [rendered, setRendered] = useState(open);
  const [visualOpen, setVisualOpen] = useState(open);

  useEffect(() => {
    if (open) {
      const frameId = window.requestAnimationFrame(() => {
        if (!rendered) {
          setRendered(true);
        } else {
          setVisualOpen(true);
        }
      });
      return () => window.cancelAnimationFrame(frameId);
    }
    if (!rendered) return;
    const frameId = window.requestAnimationFrame(() => {
      setVisualOpen(false);
    });
    const timer = window.setTimeout(() => {
      setRendered(false);
    }, 260);
    return () => {
      window.cancelAnimationFrame(frameId);
      window.clearTimeout(timer);
    };
  }, [open, rendered]);

  if (!rendered) return null;

  return (
    <div
      className="xtwork-collapse"
      data-open={visualOpen ? "true" : "false"}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && !open) {
          setRendered(false);
        }
      }}
    >
      <div className="xtwork-collapse-inner">{children}</div>
    </div>
  );
}

function FeedbackComposerForm({
  launch,
  identity,
  repository,
  recentThreads,
  isOffline,
  textareaRef,
  confirmDiscard,
  dirtyRef,
  submittingRef,
  onClearConfirmDiscard,
  onRequestClose,
  onForceClose,
  onSubmitted,
  onDraftDeleted,
  onOpenFeedbackBoard,
}: {
  readonly launch: FeedbackComposerLaunch;
  readonly identity: FeedbackIdentityState;
  readonly repository: string;
  readonly recentThreads: ReadonlyArray<FeedbackRecentThread>;
  readonly isOffline: boolean;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly confirmDiscard: boolean;
  readonly dirtyRef: MutableRefObject<boolean>;
  readonly submittingRef: MutableRefObject<boolean>;
  readonly onClearConfirmDiscard: () => void;
  readonly onRequestClose: () => void;
  readonly onForceClose: () => void;
  readonly onSubmitted: (response: FeedbackSubmitResponse) => void;
  readonly onDraftDeleted?: (draftId: string) => void;
  readonly onOpenFeedbackBoard?: () => void;
}) {
  const hasErrorOrThreadIntent = Boolean(launch.threadId || launch.fromError);
  const latestErrorThreadId = recentThreads.find((thread) => thread.hasError)?.threadId;
  const defaultThreadId =
    launch.threadId ??
    launch.fallbackDraft?.threadId ??
    (launch.fromError ? latestErrorThreadId : undefined) ??
    recentThreads[0]?.threadId ??
    "";

  const initialText =
    launch.initialContent ??
    (launch.fallbackDraft
      ? formatDraftText(launch.fallbackDraft.title, launch.fallbackDraft.body)
      : "");

  const [category, setCategory] = useState<FeedbackCategory>(
    launch.initialCategory ??
      launch.fallbackDraft?.category ??
      (hasErrorOrThreadIntent ? "bug" : "improvement"),
  );
  const [content, setContent] = useState(initialText);
  const [baselineContent, setBaselineContent] = useState(initialText);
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

  const hasUserEditedText = content.trim().length > 0 && content !== baselineContent;
  const hasUserAttachedImages = images.some((entry) => !entry.key.startsWith("init-img-"));
  const isDirty = hasUserEditedText || hasUserAttachedImages;

  useEffect(() => {
    dirtyRef.current = isDirty;
  }, [dirtyRef, isDirty]);

  useEffect(() => {
    submittingRef.current = submitting;
  }, [submitting, submittingRef]);

  useEffect(() => {
    return () => {
      dirtyRef.current = false;
      submittingRef.current = false;
    };
  }, [dirtyRef, submittingRef]);

  useEffect(() => {
    if (!launch.draftId) return;
    const controller = new AbortController();
    setLoadingDraft(true);
    setDraftError(null);
    void fetchFeedbackDraft(launch.draftId, controller.signal)
      .then(({ draft }) => {
        if (controller.signal.aborted) return;
        const formatted = formatDraftText(draft.title, draft.body);
        setLoadedDraft(draft);
        setCategory(draft.category);
        setContent(formatted);
        setBaselineContent(formatted);
        if (draft.threadId) {
          setSelectedThreadId(draft.threadId);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (launch.fallbackDraft) {
          setDraftError("草稿缓存已过期，已保留对话中的反馈摘要，可直接修改后提交。");
        } else {
          setDraftError(getFeedbackErrorMessage(error, "加载预填草稿失败，仍可直接输入提交。"));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingDraft(false);
        }
      });
    return () => controller.abort();
  }, [launch.draftId, launch.fallbackDraft]);

  useEffect(() => {
    const initialFiles = launch.initialImageFiles;
    if (!initialFiles || initialFiles.length === 0) return;
    let active = true;
    void (async () => {
      const nextAttachments: PendingImageAttachment[] = [];
      let rejectedMessage: string | null = null;
      for (const file of initialFiles) {
        if (nextAttachments.length >= MAX_FEEDBACK_IMAGES) {
          rejectedMessage = `至多上传 ${MAX_FEEDBACK_IMAGES} 张图片，超出部分已忽略。`;
          break;
        }
        if (!file.type.startsWith("image/")) {
          continue;
        }
        if (file.size > MAX_FEEDBACK_IMAGE_BYTES) {
          rejectedMessage = `单张图片不能超过 ${formatByteSize(MAX_FEEDBACK_IMAGE_BYTES)}。`;
          continue;
        }
        try {
          const dataUrl = await readFileAsDataUrl(file);
          if (!active) return;
          imageSeqRef.current += 1;
          nextAttachments.push({
            key: `init-img-${imageSeqRef.current}-${file.name}`,
            filename: file.name || `screenshot-${imageSeqRef.current}.png`,
            mimeType: file.type || "image/png",
            dataUrl,
            bytes: file.size,
          });
        } catch (error: unknown) {
          rejectedMessage = getFeedbackErrorMessage(error, "读取图片失败。");
        }
      }
      if (!active) return;
      if (nextAttachments.length > 0) {
        setImages(nextAttachments.slice(0, MAX_FEEDBACK_IMAGES));
      }
      if (rejectedMessage) {
        setImageError(rejectedMessage);
      }
    })();
    return () => {
      active = false;
    };
  }, [launch.initialImageFiles]);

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
        setImageError(`至多上传 ${MAX_FEEDBACK_IMAGES} 张图片。`);
        return;
      }

      const nextAttachments: PendingImageAttachment[] = [];
      let rejectedMessage: string | null = null;

      for (const file of incoming) {
        if (nextAttachments.length >= remainingSlots) {
          rejectedMessage = `至多上传 ${MAX_FEEDBACK_IMAGES} 张图片，超出部分已忽略。`;
          break;
        }
        if (!file.type.startsWith("image/")) {
          rejectedMessage = "仅支持粘贴或拖入图片文件。";
          continue;
        }
        if (file.size > MAX_FEEDBACK_IMAGE_BYTES) {
          rejectedMessage = `单张图片不能超过 ${formatByteSize(MAX_FEEDBACK_IMAGE_BYTES)}。`;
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
      onForceClose();
    } catch (error: unknown) {
      setDraftError(getFeedbackErrorMessage(error, "删除草稿失败。"));
    } finally {
      setDeletingDraft(false);
    }
  };

  const handleOpenGithubIssue = () => {
    const { title, body } = splitFeedbackContent(content);
    const url = buildPrefilledGithubIssueUrl({
      repository,
      category,
      title,
      body,
      appVersion: APP_VERSION,
    });
    openExternalFeedbackUrl(url);
  };

  const canSubmit = content.trim().length > 0 && !submitting && !loadingDraft;

  const handleSubmit = async () => {
    const { title, body } = splitFeedbackContent(content);
    if (!title) {
      setSubmitError("请先写下你的问题或想法。");
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    onClearConfirmDiscard();
    try {
      const trimmedNickname = (identity.nickname || identity.effectiveName).trim();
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
        title,
        body,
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
      onForceClose();
    } catch (error: unknown) {
      setSubmitError(
        getFeedbackErrorMessage(error, "提交失败，请检查网络连接后重试。", {
          draftPreserved: true,
        }),
      );
    } finally {
      setSubmitting(false);
    }
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      if (canSubmit) {
        void handleSubmit();
      }
    }
  };

  const hasDiagnosticContext = Boolean(
    launch.threadId || launch.fromError || loadedDraft?.threadId || loadedDraft?.attachSession,
  );
  const selectedThreadMissingFromList =
    selectedThreadId.length > 0 &&
    !recentThreads.some((thread) => thread.threadId === selectedThreadId);
  const showGithubFallback = isOffline || Boolean(submitError);
  const shortcutLabel = isMacPlatform() ? "⌘ Enter" : "Ctrl Enter";
  const hideAttachmentHint = images.length > 0 || attachSession;

  return (
    <>
      <DialogHeader className="flex-row items-center justify-between gap-2 border-b border-border/60 px-5 py-3.5 pr-12">
        <div className="flex min-w-0 items-center gap-2">
          <LightbulbIcon className="size-4 shrink-0 text-muted-foreground" />
          <DialogTitle className="text-[15px] font-semibold tracking-[-0.015em] text-foreground">
            提议
          </DialogTitle>
        </div>
        {onOpenFeedbackBoard ? (
          <Button
            className="xtwork-feedback-press h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            data-testid="feedback-open-board-link"
            onClick={() => {
              onClearConfirmDiscard();
              onOpenFeedbackBoard();
            }}
            size="xs"
            type="button"
            variant="ghost"
          >
            打开意见箱
          </Button>
        ) : null}
      </DialogHeader>

      <DialogPanel className="p-0" scrollFade={false}>
        <div
          className="space-y-3.5 px-5 pt-4 pb-2.5"
          onDragLeave={() => setDraggingImages(false)}
          onDragOver={(event) => {
            event.preventDefault();
            setDraggingImages(true);
          }}
          onDrop={handleDrop}
        >
          {loadingDraft ? (
            <div className="flex items-center gap-2 rounded-lg bg-muted/45 px-3 py-2 text-xs text-muted-foreground">
              <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
              正在载入草稿...
            </div>
          ) : null}

          {loadedDraft ? (
            <div
              className="flex items-center justify-between gap-2 rounded-xl border border-sky-500/25 bg-sky-500/[0.07] px-3 py-1.5 text-xs text-sky-900 dark:border-sky-400/25 dark:bg-sky-400/[0.09] dark:text-sky-200"
              data-testid="feedback-draft-banner"
            >
              <span>小瞳已为你整理草稿，确认即可提交</span>
              <Button
                className="xtwork-feedback-press h-6 px-2 text-[11px]"
                disabled={deletingDraft}
                onClick={() => void handleDiscardDraft()}
                size="xs"
                variant="ghost"
              >
                <Trash2Icon className="size-3" />
                丢弃
              </Button>
            </div>
          ) : null}

          {draftError ? (
            <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              <AlertCircleIcon className="size-3.5 shrink-0" />
              <span>{draftError}</span>
            </div>
          ) : null}

          <div className="flex items-center justify-between gap-3">
            <div
              aria-label="意见分类"
              className="inline-flex items-center rounded-xl border border-border/75 bg-muted/45 p-0.5 dark:bg-muted/25"
              role="radiogroup"
            >
              {FEEDBACK_CATEGORIES.map((option, index) => {
                const selected = category === option;
                return (
                  <button
                    aria-checked={selected}
                    className={cn(
                      "cursor-pointer rounded-[10px] px-3 py-1.5 text-xs outline-none transition-[background-color,color,box-shadow] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                      selected
                        ? "bg-card font-semibold text-foreground shadow-xs"
                        : "font-medium text-muted-foreground hover:text-foreground",
                    )}
                    data-testid={`feedback-compose-category-${option}`}
                    key={option}
                    onClick={() => setCategory(option)}
                    onKeyDown={(event) =>
                      handleRovingKeyDown(
                        event,
                        index,
                        FEEDBACK_CATEGORIES.length,
                        (nextIndex) => {
                          const next = FEEDBACK_CATEGORIES[nextIndex];
                          if (next) setCategory(next);
                        },
                        "horizontal",
                      )
                    }
                    role="radio"
                    tabIndex={selected ? 0 : -1}
                    type="button"
                  >
                    {FEEDBACK_CATEGORY_LABELS[option]}
                  </button>
                );
              })}
            </div>

            <span
              className={cn(
                "xtwork-tabular font-mono text-xs tabular-nums",
                content.length > MAX_FEEDBACK_BODY_LENGTH - 300
                  ? "text-amber-600 dark:text-amber-400"
                  : "text-muted-foreground",
              )}
            >
              {content.length} / {MAX_FEEDBACK_BODY_LENGTH}
            </span>
          </div>

          <div
            className={cn(
              "rounded-xl border bg-background transition-[border-color,box-shadow] duration-150 motion-reduce:transition-none focus-within:border-foreground/50 focus-within:ring-2 focus-within:ring-foreground/10 dark:bg-background/60 dark:focus-within:border-foreground/40",
              draggingImages ? "border-primary ring-2 ring-primary/15" : "border-border",
            )}
          >
            <textarea
              aria-label="提议内容"
              className="xtwork-feedback-scroll xtwork-cjk-prose block min-h-[144px] max-h-[260px] w-full resize-none rounded-xl bg-transparent px-3.5 py-3 text-[14px] leading-relaxed text-foreground placeholder:text-muted-foreground/75 outline-none"
              data-testid="feedback-content-input"
              id="feedback-content-input"
              maxLength={MAX_FEEDBACK_BODY_LENGTH}
              onChange={(event) => {
                setContent(event.target.value);
                if (submitError) setSubmitError(null);
                if (confirmDiscard && event.target.value.trim().length === 0 && !hasUserAttachedImages) {
                  onClearConfirmDiscard();
                }
              }}
              onKeyDown={handleTextareaKeyDown}
              onPaste={handlePaste}
              placeholder={
                category === "feature"
                  ? "想要什么能力、准备在什么场景下用？越具体越好，截图可直接粘贴"
                  : "在哪个页面、做了什么、看到什么、本该怎样？越具体越好，截图可直接粘贴"
              }
              ref={textareaRef}
              value={content}
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              accept="image/*"
              className="hidden"
              multiple
              onChange={handleFileChange}
              ref={fileInputRef}
              type="file"
            />
            <button
              className="xtwork-feedback-press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border/80 bg-card px-2.5 text-xs font-medium text-foreground shadow-2xs transition-[transform,border-color,background-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none hover:border-foreground/25 hover:bg-muted/40 disabled:cursor-not-allowed disabled:opacity-50"
              disabled={images.length >= MAX_FEEDBACK_IMAGES}
              onClick={() => fileInputRef.current?.click()}
              type="button"
            >
              <ImagePlusIcon className="size-3.5 text-muted-foreground" />
              <span className="xtwork-tabular tabular-nums">
                图片 {images.length}/{MAX_FEEDBACK_IMAGES}
              </span>
            </button>

            <button
              aria-checked={attachSession}
              className={cn(
                "xtwork-feedback-press inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-[transform,border-color,background-color,color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
                attachSession
                  ? "border-emerald-600/35 bg-emerald-500/[0.09] text-emerald-800 dark:border-emerald-400/30 dark:bg-emerald-400/[0.12] dark:text-emerald-200"
                  : "border-border/80 bg-card text-muted-foreground shadow-2xs hover:border-foreground/25 hover:text-foreground",
              )}
              data-testid="feedback-attach-session-switch"
              onClick={() => {
                const next = !attachSession;
                setAttachSession(next);
                if (next && !selectedThreadId && recentThreads[0]) {
                  setSelectedThreadId(recentThreads[0].threadId);
                }
              }}
              role="switch"
              type="button"
            >
              {attachSession ? (
                <CheckIcon className="size-3.5 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <>
                  {hasDiagnosticContext ? (
                    <span
                      className="size-1.5 rounded-full bg-emerald-500"
                      data-testid="feedback-error-context-hint"
                    />
                  ) : null}
                  <ShieldCheckIcon className="size-3.5" />
                </>
              )}
              <span>
                {attachSession
                  ? "已附带会话诊断"
                  : hasDiagnosticContext
                    ? "附带当前会话诊断"
                    : "附带会话诊断"}
              </span>
            </button>

            <span
              aria-hidden={hideAttachmentHint}
              className={cn(
                "text-[11.5px] text-muted-foreground transition-opacity duration-150 motion-reduce:transition-none",
                hideAttachmentHint && "invisible pointer-events-none select-none",
              )}
            >
              支持粘贴或拖入（≤ 4 MB）
            </span>
          </div>

          {imageError ? (
            <p className="text-xs text-destructive" role="alert">
              {imageError}
            </p>
          ) : null}

          {images.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2">
              {images.map((image) => (
                <div
                  className="group relative flex flex-col items-center gap-0.5"
                  key={image.key}
                >
                  <div className="relative size-14 overflow-hidden rounded-lg border border-border/75 bg-muted">
                    <img
                      alt={image.filename}
                      className="size-full object-cover"
                      src={image.dataUrl}
                    />
                    <button
                      aria-label={`移除截图 ${image.filename}`}
                      className="absolute top-0.5 right-0.5 inline-flex size-4.5 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white transition-[background-color] duration-150 motion-reduce:transition-none hover:bg-black"
                      onClick={() =>
                        setImages((prev) => prev.filter((entry) => entry.key !== image.key))
                      }
                      type="button"
                    >
                      <XIcon className="size-2.5" />
                    </button>
                  </div>
                  <span className="xtwork-tabular max-w-14 truncate font-mono text-[10px] text-muted-foreground tabular-nums">
                    {formatByteSize(image.bytes)}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <CollapsibleRegion open={attachSession}>
            <section
              aria-label="会话诊断包设置"
              className="space-y-2.5 rounded-xl border border-border/70 bg-muted/30 p-3 dark:bg-muted/20"
              data-testid="feedback-diagnostic-card"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                {recentThreads.length === 0 && !selectedThreadMissingFromList ? (
                  <p className="flex-1 text-xs text-muted-foreground">暂无可附带的本地会话。</p>
                ) : (
                  <select
                    aria-label="关联会话"
                    className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-card px-2.5 text-xs text-foreground outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/25"
                    data-testid="feedback-thread-select"
                    id="feedback-thread-select"
                    onChange={(event) => {
                      setSelectedThreadId(event.target.value);
                      setDiagnosticPreview(null);
                    }}
                    value={selectedThreadId}
                  >
                    {selectedThreadMissingFromList ? (
                      <option value={selectedThreadId}>当前关联会话（{selectedThreadId}）</option>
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

                <div
                  aria-label="诊断包隐私模式"
                  className="inline-flex shrink-0 items-center rounded-lg border border-border/70 bg-muted/50 p-0.5 dark:bg-muted/30"
                  role="radiogroup"
                >
                  {PRIVACY_MODE_OPTIONS.map((includeFull, index) => {
                    const selected = includeConversationText === includeFull;
                    return (
                      <button
                        aria-checked={selected}
                        className={cn(
                          "cursor-pointer rounded-md px-2 py-1 text-[11px] font-medium outline-none transition-[background-color,color] duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring",
                          selected
                            ? "bg-card text-foreground shadow-2xs"
                            : "text-muted-foreground hover:text-foreground",
                        )}
                        data-testid={
                          includeFull ? "feedback-privacy-full" : "feedback-privacy-logs-only"
                        }
                        key={includeFull ? "full" : "logs"}
                        onClick={() => setIncludeConversationText(includeFull)}
                        onKeyDown={(event) =>
                          handleRovingKeyDown(
                            event,
                            index,
                            PRIVACY_MODE_OPTIONS.length,
                            (nextIndex) => {
                              const next = PRIVACY_MODE_OPTIONS[nextIndex];
                              if (next !== undefined) setIncludeConversationText(next);
                            },
                            "horizontal",
                          )
                        }
                        role="radio"
                        tabIndex={selected ? 0 : -1}
                        type="button"
                      >
                        {includeFull ? "含脱敏对话" : "仅日志"}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-muted-foreground">
                <span>
                  自动脱敏密钥与路径，{DIAGNOSTIC_RETENTION_DAYS} 天后销毁，仅开发者可见
                </span>
                {selectedThreadId ? (
                  <button
                    aria-expanded={previewOpen}
                    className="xtwork-feedback-press inline-flex cursor-pointer items-center gap-1 font-medium text-foreground/85 hover:text-foreground"
                    data-testid="feedback-diagnostic-preview-toggle"
                    onClick={() => setPreviewOpen((prev) => !prev)}
                    type="button"
                  >
                    <span>预览脱敏内容</span>
                    {previewOpen ? (
                      <ChevronUpIcon className="size-3.5" />
                    ) : (
                      <ChevronDownIcon className="size-3.5" />
                    )}
                  </button>
                ) : null}
              </div>

              <CollapsibleRegion open={previewOpen && Boolean(selectedThreadId)}>
                <div
                  className="space-y-2 rounded-lg border border-border/70 bg-card p-2.5"
                  data-testid="feedback-diagnostic-preview-panel"
                >
                  {previewLoading ? (
                    <div className="flex items-center gap-2 py-1 text-xs text-muted-foreground">
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                      正在扫描并脱敏诊断包...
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
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span
                          className="xtwork-tabular inline-flex items-center gap-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/[0.08] px-2 py-0.5 text-[11px] font-medium text-emerald-800 tabular-nums dark:border-emerald-400/25 dark:bg-emerald-400/[0.1] dark:text-emerald-200"
                          data-testid="feedback-redacted-badge"
                        >
                          <ShieldCheckIcon className="size-3 text-emerald-600 dark:text-emerald-400" />
                          已自动脱敏 {diagnosticPreview.redactedCount} 处敏感信息，
                          {DIAGNOSTIC_RETENTION_DAYS} 天后自动销毁
                        </span>
                        <span className="xtwork-tabular font-mono text-[11px] text-muted-foreground tabular-nums">
                          {formatByteSize(diagnosticPreview.totalBytes)}
                        </span>
                      </div>

                      <p className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
                        {diagnosticPreview.messageCount} 条消息 · {diagnosticPreview.turnItemCount}{" "}
                        条工具记录 · {diagnosticPreview.logLineCount} 行日志
                        {diagnosticPreview.model ? ` · ${diagnosticPreview.model}` : ""}
                      </p>

                      <div className="divide-y divide-border/60 rounded-lg border border-border/65">
                        {diagnosticPreview.files.map((file) => {
                          const expanded = Boolean(expandedFiles[file.name]);
                          return (
                            <div className="bg-background/60" key={file.name}>
                              <button
                                aria-expanded={expanded}
                                className="flex w-full cursor-pointer items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs hover:bg-muted/40"
                                onClick={() =>
                                  setExpandedFiles((prev) => ({
                                    ...prev,
                                    [file.name]: !prev[file.name],
                                  }))
                                }
                                type="button"
                              >
                                <span className="flex min-w-0 items-center gap-1.5 font-mono text-[11px] text-foreground">
                                  <FileTextIcon className="size-3 shrink-0 text-muted-foreground" />
                                  <span className="truncate">{file.name}</span>
                                </span>
                                <span className="xtwork-tabular flex shrink-0 items-center gap-1 font-mono text-[11px] text-muted-foreground tabular-nums">
                                  {formatByteSize(file.bytes)}
                                  {expanded ? (
                                    <ChevronUpIcon className="size-3" />
                                  ) : (
                                    <ChevronDownIcon className="size-3" />
                                  )}
                                </span>
                              </button>
                              <CollapsibleRegion open={expanded}>
                                <pre className="xtwork-feedback-scroll max-h-32 overflow-auto border-t border-border/50 bg-muted/35 p-2 font-mono text-[11px] leading-relaxed text-foreground/85">
                                  {file.preview}
                                </pre>
                              </CollapsibleRegion>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              </CollapsibleRegion>
            </section>
          </CollapsibleRegion>

          {confirmDiscard ? (
            <div
              className="xtwork-panel-enter-top flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/[0.1] dark:text-amber-100"
              data-testid="feedback-composer-discard-confirm"
              role="alert"
            >
              <span>有未提交的草稿或图片，确定放弃并关闭吗？（再按一次 Esc 确认）</span>
              <div className="flex items-center gap-1.5">
                <Button onClick={onClearConfirmDiscard} size="xs" variant="outline">
                  继续编辑
                </Button>
                <Button onClick={onForceClose} size="xs" variant="destructive">
                  放弃并关闭
                </Button>
              </div>
            </div>
          ) : null}

          {showGithubFallback ? (
            <div
              className={cn(
                "flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs",
                submitError
                  ? "border-destructive/30 bg-destructive/8 text-destructive"
                  : "border-amber-500/30 bg-amber-500/[0.08] text-amber-900 dark:text-amber-200",
              )}
              role={submitError ? "alert" : "status"}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <AlertCircleIcon className="size-3.5 shrink-0" />
                <span>{submitError ?? "当前处于离线模式，也可直接前往 GitHub 提交"}</span>
              </span>
              <button
                className="xtwork-feedback-press inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium underline underline-offset-4"
                data-testid="feedback-github-fallback-btn"
                onClick={handleOpenGithubIssue}
                type="button"
              >
                <ExternalLinkIcon className="size-3" />
                用 GitHub 提 Issue（仅带文字）
              </button>
            </div>
          ) : null}
        </div>
      </DialogPanel>

      <DialogFooter
        className="flex-row items-center justify-between gap-3 px-5 pt-1.5 pb-4 sm:flex-row sm:justify-between"
        variant="bare"
      >
        <span className="text-xs text-muted-foreground select-none">
          {shortcutLabel} 提交，Enter 换行
        </span>

        <div className="flex items-center gap-2">
          <button
            className="xtwork-feedback-press inline-flex h-8 cursor-pointer items-center justify-center rounded-xl border border-border/80 bg-card px-4 text-xs font-medium text-foreground shadow-2xs transition-[transform,background-color,border-color] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none hover:bg-muted/50 disabled:cursor-not-allowed disabled:opacity-50"
            disabled={submitting}
            onClick={onRequestClose}
            type="button"
          >
            取消
          </button>
          <button
            className={cn(
              "xtwork-feedback-press inline-flex h-8 min-w-[4.5rem] cursor-pointer items-center justify-center gap-1.5 rounded-xl px-4 text-xs font-medium transition-[transform,background-color,opacity] duration-150 ease-[cubic-bezier(0.23,1,0.32,1)] motion-reduce:transition-none outline-none focus-visible:ring-2 focus-visible:ring-ring",
              canSubmit
                ? "bg-foreground text-background shadow-2xs hover:bg-foreground/90"
                : "cursor-not-allowed bg-foreground/35 text-background/85 dark:bg-muted dark:text-muted-foreground",
            )}
            data-testid="feedback-compose-submit"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            type="button"
          >
            {submitting ? (
              <>
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                提交中
              </>
            ) : (
              <>
                <SendIcon className="size-3.5" />
                提交
              </>
            )}
          </button>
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
  isOffline = false,
  onOpenChange,
  onSubmitted,
  onDraftDeleted,
  onOpenFeedbackBoard,
}: FeedbackComposerDialogProps) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirtyRef = useRef(false);
  const submittingRef = useRef(false);

  const handleForceClose = () => {
    dirtyRef.current = false;
    setConfirmDiscard(false);
    onOpenChange(false);
  };

  const handleRequestClose = () => {
    if (submittingRef.current) return;
    if (!dirtyRef.current) {
      handleForceClose();
      return;
    }
    setConfirmDiscard(true);
  };

  const handleDialogOpenChange = (
    nextOpen: boolean,
    eventDetails?: { readonly reason?: string },
  ) => {
    if (nextOpen) {
      setConfirmDiscard(false);
      onOpenChange(true);
      return;
    }
    if (submittingRef.current) return;
    if (!dirtyRef.current) {
      setConfirmDiscard(false);
      onOpenChange(false);
      return;
    }
    if (confirmDiscard && eventDetails?.reason === "escape-key") {
      handleForceClose();
      return;
    }
    setConfirmDiscard(true);
  };

  return (
    <Dialog onOpenChange={handleDialogOpenChange} open={open}>
      <DialogPopup
        className="max-w-[540px]"
        data-testid="feedback-composer-dialog"
        initialFocus={textareaRef}
      >
        {open ? (
          <FeedbackComposerForm
            confirmDiscard={confirmDiscard}
            dirtyRef={dirtyRef}
            identity={identity}
            isOffline={isOffline}
            key={launch.key}
            launch={launch}
            onClearConfirmDiscard={() => setConfirmDiscard(false)}
            onForceClose={handleForceClose}
            onRequestClose={handleRequestClose}
            {...(onDraftDeleted ? { onDraftDeleted } : {})}
            {...(onOpenFeedbackBoard ? { onOpenFeedbackBoard } : {})}
            onSubmitted={onSubmitted}
            recentThreads={recentThreads}
            repository={repository}
            submittingRef={submittingRef}
            textareaRef={textareaRef}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
