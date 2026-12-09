import {
  deriveAvatarColor,
  type FeedbackItem,
  type FeedbackStatus,
} from "@t3tools/shared/xtworkFeedback";
import {
  AlertCircleIcon,
  CheckCircle2Icon,
  ExternalLinkIcon,
  LightbulbIcon,
  Loader2Icon,
  MessageSquareTextIcon,
  SendIcon,
  ShieldCheckIcon,
  XCircleIcon,
  ZapIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent, type MutableRefObject } from "react";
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
import { Textarea } from "../ui/textarea";
import {
  FEEDBACK_CATEGORY_BADGE_CLASSES,
  FEEDBACK_CATEGORY_LABELS,
  FEEDBACK_STATUS_LABELS,
  fetchFeedbackItem,
  formatCalendarDateZh,
  formatRelativeTimeZh,
  getAvatarInitials,
  getFeedbackErrorMessage,
  openExternalFeedbackUrl,
  replyToFeedback,
} from "./feedbackClient";
import { FeedbackSignoffStamp } from "./FeedbackSignoffStamp";

interface FeedbackDetailDialogProps {
  readonly open: boolean;
  readonly item: FeedbackItem | null;
  readonly justSigned?: boolean;
  readonly signingOff?: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onItemUpdated: (item: FeedbackItem) => void;
  readonly onSignoff: (item: FeedbackItem) => void;
  readonly onSignoffAnimationEnd?: () => void;
  readonly onOpenImage: (
    images: ReadonlyArray<string>,
    index: number,
    trigger?: HTMLElement | null,
  ) => void;
}

function StatusIcon({ status }: { readonly status: FeedbackStatus }) {
  switch (status) {
    case "proposed":
      return <LightbulbIcon className="size-3.5 text-muted-foreground" />;
    case "accepted":
      return <ZapIcon className="size-3.5 text-amber-600 dark:text-amber-400" />;
    case "resolved":
      return <CheckCircle2Icon className="size-3.5 text-emerald-600 dark:text-emerald-400" />;
    case "declined":
      return <XCircleIcon className="size-3.5 text-muted-foreground" />;
  }
}

function FeedbackDetailContent({
  item,
  justSigned,
  signingOff,
  confirmDiscard,
  dirtyRef,
  submittingRef,
  onClearConfirmDiscard,
  onForceClose,
  onItemUpdated,
  onSignoff,
  onSignoffAnimationEnd,
  onOpenImage,
}: {
  readonly item: FeedbackItem;
  readonly justSigned: boolean;
  readonly signingOff: boolean;
  readonly confirmDiscard: boolean;
  readonly dirtyRef: MutableRefObject<boolean>;
  readonly submittingRef: MutableRefObject<boolean>;
  readonly onClearConfirmDiscard: () => void;
  readonly onForceClose: () => void;
  readonly onItemUpdated: (item: FeedbackItem) => void;
  readonly onSignoff: (item: FeedbackItem) => void;
  readonly onSignoffAnimationEnd?: () => void;
  readonly onOpenImage: (
    images: ReadonlyArray<string>,
    index: number,
    trigger?: HTMLElement | null,
  ) => void;
}) {
  const [loadingDetail, setLoadingDetail] = useState(item.replies === undefined);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState("");
  const [submittingReply, setSubmittingReply] = useState(false);
  const [replyError, setReplyError] = useState<string | null>(null);

  useEffect(() => {
    dirtyRef.current = replyDraft.trim().length > 0;
  }, [dirtyRef, replyDraft]);

  useEffect(() => {
    submittingRef.current = submittingReply;
  }, [submittingRef, submittingReply]);

  useEffect(() => {
    return () => {
      dirtyRef.current = false;
      submittingRef.current = false;
    };
  }, [dirtyRef, submittingRef]);

  useEffect(() => {
    const controller = new AbortController();
    setLoadingDetail(true);
    setDetailError(null);
    void fetchFeedbackItem(item.number, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) {
          onItemUpdated(result.item);
        }
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setDetailError(getFeedbackErrorMessage(error, "加载完整回复失败"));
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingDetail(false);
        }
      });
    return () => controller.abort();
  }, [item.number, onItemUpdated]);

  const replies = item.replies ?? [];
  const authorColor = item.author.avatarColor || deriveAvatarColor(item.author.displayName);

  const handleSendReply = async () => {
    const submittedText = replyDraft;
    const trimmed = submittedText.trim();
    if (!trimmed || submittingReply) return;
    setSubmittingReply(true);
    setReplyError(null);
    onClearConfirmDiscard();
    try {
      const result = await replyToFeedback({ number: item.number, body: trimmed });
      setReplyDraft((prev) => (prev === submittedText ? "" : prev));
      onItemUpdated(result.item);
    } catch (error: unknown) {
      setReplyError(
        getFeedbackErrorMessage(error, "发送回复失败，请重试。", { draftPreserved: true }),
      );
    } finally {
      setSubmittingReply(false);
    }
  };

  const handleReplyKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      event.key === "Enter" &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      void handleSendReply();
    }
  };

  return (
    <>
      <DialogHeader className="gap-2.5 border-b border-border/60 pb-4">
        <div className="flex flex-wrap items-center gap-2 pr-8">
          <span className="xtwork-tabular font-mono text-xs font-semibold text-muted-foreground tabular-nums">
            #{item.number}
          </span>
          <span
            className={cn(
              "inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] leading-none font-medium",
              FEEDBACK_CATEGORY_BADGE_CLASSES[item.category],
            )}
          >
            {FEEDBACK_CATEGORY_LABELS[item.category]}
          </span>
          <span className="inline-flex items-center gap-1 rounded-md border border-border/70 bg-muted/45 px-2 py-0.5 text-[11px] leading-none font-medium text-foreground">
            <StatusIcon status={item.status} />
            {FEEDBACK_STATUS_LABELS[item.status]}
          </span>
          {item.resolvedVersion ? (
            <span className="xtwork-tabular rounded-md border border-emerald-500/25 bg-emerald-500/[0.08] px-2 py-0.5 font-mono text-[11px] leading-none font-medium text-emerald-700 tabular-nums dark:text-emerald-300">
              {item.resolvedVersion}
            </span>
          ) : null}
        </div>

        <DialogTitle className="xtwork-cjk-heading text-base leading-snug font-semibold text-foreground">
          {item.title}
        </DialogTitle>

        <DialogDescription render={<div />} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
              style={{ backgroundColor: authorColor }}
            >
              {getAvatarInitials(item.author.displayName)}
            </span>
            <span className="font-medium text-foreground">{item.author.displayName}</span>
            {item.author.isCompanyMember ? (
              <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] leading-none font-medium text-muted-foreground">
                企业成员
              </span>
            ) : null}
          </span>
          <span className="xtwork-tabular tabular-nums">
            提交于 {formatCalendarDateZh(item.createdAt)}（{formatRelativeTimeZh(item.createdAt)}）
          </span>
        </DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-4 py-4">
        {item.body.trim() ? (
          <div className="xtwork-cjk-prose rounded-xl border border-border/65 bg-card p-3.5 text-sm leading-relaxed whitespace-pre-wrap text-foreground break-words">
            {item.body}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">提交者未填写详细描述。</p>
        )}

        {item.images.length > 0 ? (
          <div className="space-y-2">
            <p className="xtwork-tabular text-xs font-medium text-muted-foreground tabular-nums">
              附带截图（{item.images.length}）
            </p>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {item.images.map((src, index) => (
                <button
                  aria-label={`放大查看截图 ${index + 1}`}
                  className="xtwork-feedback-press group relative aspect-[4/3] cursor-pointer overflow-hidden rounded-lg border border-border/75 bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  key={`${src}-${index}`}
                  onClick={(event) => onOpenImage(item.images, index, event.currentTarget)}
                  type="button"
                >
                  <img
                    alt={`意见 #${item.number} 截图 ${index + 1}`}
                    className="size-full object-cover"
                    src={src}
                  />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {item.maintainerNote ? (
          <div className="space-y-2 rounded-xl border border-border/70 bg-muted/45 p-3.5 dark:bg-muted/25">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-1.5 font-semibold text-foreground">
                {item.maintainerName ? (
                  <span
                    aria-hidden="true"
                    className="inline-flex size-4 items-center justify-center rounded-[4px] text-[9px] font-semibold text-white"
                    style={{ backgroundColor: deriveAvatarColor(item.maintainerName) }}
                  >
                    {getAvatarInitials(item.maintainerName)}
                  </span>
                ) : null}
                <span>
                  {item.maintainerName ? `${item.maintainerName} · 维护者进展` : "维护者进展"}
                </span>
              </div>
              {item.resolvedVersion ? (
                <span className="xtwork-tabular rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground tabular-nums">
                  修复版本 {item.resolvedVersion}
                </span>
              ) : null}
            </div>
            <p className="xtwork-cjk-prose text-xs leading-relaxed whitespace-pre-wrap text-foreground/90 break-words">
              {item.maintainerNote}
            </p>
          </div>
        ) : null}

        {item.diagnosticId ? (
          <div className="flex items-center gap-2 rounded-lg border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-xs text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-400/[0.08] dark:text-emerald-200">
            <ShieldCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <span className="font-mono text-[11.5px]">
              诊断编号 {item.diagnosticId} · 仅开发者私有可见
            </span>
          </div>
        ) : null}

        {item.status === "resolved" && item.signoff ? (
          <div className="space-y-1.5">
            <FeedbackSignoffStamp
              justSigned={justSigned}
              {...(onSignoffAnimationEnd ? { onAnimationEnd: onSignoffAnimationEnd } : {})}
              signoff={item.signoff}
            />
            <p className="xtwork-tabular text-right text-[11px] text-muted-foreground tabular-nums">
              由 {item.signoff.signedBy} 签收于 {formatCalendarDateZh(item.signoff.signedAt)}
            </p>
          </div>
        ) : null}

        {item.status === "resolved" && !item.signoff && item.isMine ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-emerald-500/35 bg-emerald-500/[0.05] px-3.5 py-2.5 dark:border-emerald-400/30 dark:bg-emerald-400/[0.08]">
            <div className="space-y-0.5">
              <p className="text-xs font-semibold text-emerald-800 dark:text-emerald-200">
                该意见已标记为解决
              </p>
              <p className="text-[11.5px] text-emerald-700/85 dark:text-emerald-300/80">
                验证符合预期后，点击签收生成专属回执条码。
              </p>
            </div>
            <Button
              className="xtwork-feedback-press min-w-[5.25rem] border-emerald-600/35 bg-background text-emerald-700 hover:bg-emerald-500/10 dark:border-emerald-400/35 dark:text-emerald-300"
              data-testid={`feedback-detail-signoff-btn-${item.number}`}
              disabled={signingOff}
              onClick={() => onSignoff(item)}
              size="sm"
              variant="outline"
            >
              {signingOff ? (
                <>
                  <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                  签收中...
                </>
              ) : (
                "确认签收"
              )}
            </Button>
          </div>
        ) : null}

        <section aria-label="回复记录" className="space-y-2.5 pt-1">
          <div className="flex items-center justify-between">
            <h4 className="xtwork-tabular inline-flex items-center gap-1.5 text-xs font-semibold text-foreground tabular-nums">
              <MessageSquareTextIcon className="size-3.5 text-muted-foreground" />
              回复（{replies.length}）
            </h4>
            {loadingDetail ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <Loader2Icon className="size-3 motion-safe:animate-spin" />
                同步中
              </span>
            ) : null}
          </div>

          {detailError ? (
            <div
              className="flex items-center gap-2 rounded-lg border border-destructive/25 bg-destructive/8 px-3 py-2 text-xs text-destructive"
              role="alert"
            >
              <AlertCircleIcon className="size-3.5 shrink-0" />
              <span>{detailError}</span>
            </div>
          ) : null}

          {!loadingDetail && !detailError && replies.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border/70 px-3.5 py-5 text-center text-xs text-muted-foreground">
              还没有回复，欢迎补充更多复现细节或使用体验。
            </div>
          ) : replies.length > 0 ? (
            <div className="space-y-2" data-testid="feedback-replies-list">
              {replies.map((reply) => {
                const replyAvatar = deriveAvatarColor(reply.authorName);
                return (
                  <div
                    className={cn(
                      "space-y-1.5 rounded-xl border p-3 text-xs",
                      reply.isMaintainer
                        ? "border-amber-500/25 bg-amber-500/[0.05] dark:border-amber-400/20 dark:bg-amber-400/[0.06]"
                        : "border-border/65 bg-card",
                    )}
                    data-testid={`feedback-reply-${reply.id}`}
                    key={reply.id}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold text-white"
                          style={{ backgroundColor: replyAvatar }}
                        >
                          {getAvatarInitials(reply.authorName)}
                        </span>
                        <span className="font-semibold text-foreground">{reply.authorName}</span>
                        {reply.isMaintainer ? (
                          <span className="rounded border border-amber-500/25 bg-amber-500/12 px-1.5 py-0.5 text-[10px] leading-none font-medium text-amber-800 dark:text-amber-300">
                            维护者
                          </span>
                        ) : null}
                      </div>
                      <span className="xtwork-tabular text-[11px] text-muted-foreground tabular-nums">
                        {formatRelativeTimeZh(reply.createdAt)}
                      </span>
                    </div>
                    <p className="xtwork-cjk-prose leading-relaxed whitespace-pre-wrap text-foreground/90 break-words">
                      {reply.body}
                    </p>
                  </div>
                );
              })}
            </div>
          ) : null}
        </section>
      </DialogPanel>

      <DialogFooter className="flex-col items-stretch gap-2.5 sm:flex-col">
        {confirmDiscard ? (
          <div
            className="xtwork-panel-enter-top flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-900 dark:border-amber-400/30 dark:bg-amber-400/[0.1] dark:text-amber-100"
            data-testid="feedback-reply-discard-confirm"
            role="alert"
          >
            <span>有未发送的回复内容，确定放弃并关闭吗？（再按一次 Esc 确认）</span>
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

        <Textarea
          aria-label="回复内容"
          onChange={(event) => {
            const nextValue = event.target.value;
            setReplyDraft(nextValue);
            if (confirmDiscard && nextValue.trim().length === 0) {
              onClearConfirmDiscard();
            }
          }}
          onKeyDown={handleReplyKeyDown}
          placeholder="写下你的补充说明或回复（⌘/Ctrl + Enter 发送）..."
          rows={2}
          size="sm"
          value={replyDraft}
        />
        {replyError ? (
          <p className="text-xs text-destructive" role="alert">
            {replyError}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            {item.htmlUrl ? (
              <Button
                className="xtwork-feedback-press"
                onClick={() => openExternalFeedbackUrl(item.htmlUrl ?? "")}
                size="sm"
                variant="outline"
              >
                <ExternalLinkIcon className="size-3.5" />
                在 GitHub 查看
              </Button>
            ) : null}
          </div>
          <Button
            className="xtwork-feedback-press min-w-[5.25rem]"
            data-testid="feedback-reply-submit"
            disabled={replyDraft.trim().length === 0 || submittingReply}
            onClick={() => void handleSendReply()}
            size="sm"
          >
            {submittingReply ? (
              <>
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                发送中...
              </>
            ) : (
              <>
                <SendIcon className="size-3.5" />
                发送回复
              </>
            )}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

export function FeedbackDetailDialog({
  open,
  item,
  justSigned = false,
  signingOff = false,
  onOpenChange,
  onItemUpdated,
  onSignoff,
  onSignoffAnimationEnd,
  onOpenImage,
}: FeedbackDetailDialogProps) {
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dirtyRef = useRef(false);
  const submittingRef = useRef(false);

  const handleForceClose = () => {
    dirtyRef.current = false;
    setConfirmDiscard(false);
    onOpenChange(false);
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
      dirtyRef.current = false;
      setConfirmDiscard(false);
      onOpenChange(false);
      return;
    }
    setConfirmDiscard(true);
  };

  return (
    <Dialog onOpenChange={handleDialogOpenChange} open={open}>
      <DialogPopup
        className="max-w-2xl"
        data-testid="feedback-detail-dialog"
      >
        {item ? (
          <FeedbackDetailContent
            confirmDiscard={confirmDiscard}
            dirtyRef={dirtyRef}
            item={item}
            justSigned={justSigned}
            key={item.number}
            onClearConfirmDiscard={() => setConfirmDiscard(false)}
            onForceClose={handleForceClose}
            onItemUpdated={onItemUpdated}
            onOpenImage={onOpenImage}
            onSignoff={onSignoff}
            {...(onSignoffAnimationEnd ? { onSignoffAnimationEnd } : {})}
            signingOff={signingOff}
            submittingRef={submittingRef}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
