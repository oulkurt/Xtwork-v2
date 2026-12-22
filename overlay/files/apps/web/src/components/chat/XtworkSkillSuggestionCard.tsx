import type { SkillExtractionSuggestion } from "@t3tools/shared/xtworkSkills";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  CheckCircle2Icon,
  EyeIcon,
  SparklesIcon,
  WandSparklesIcon,
  XIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  acceptSkillSuggestion,
  dismissSkillSuggestion,
  fetchThreadSkillSuggestion,
  getSkillsErrorMessage,
  subscribeSkillsEvents,
} from "../../lib/xtworkSkillsApi";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import "../xtwork/xtworkMotion.css";

function XtworkSkillSuggestionCardInner({ threadId }: { readonly threadId: string }) {
  const navigate = useNavigate();
  const [suggestion, setSuggestion] = useState<SkillExtractionSuggestion | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [editedContent, setEditedContent] = useState("");
  const [submitting, setSubmitting] = useState<{
    readonly suggestionId: string;
    readonly action: "accept" | "dismiss";
  } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [locallyHidden, setLocallyHidden] = useState(false);

  const mountedRef = useRef(true);
  const [liveRevealId, setLiveRevealId] = useState<string | null>(null);
  const liveVersionRef = useRef(0);
  const currentSuggestionRef = useRef<SkillExtractionSuggestion | null>(null);
  const currentSuggestionIdRef = useRef<string | null>(null);
  currentSuggestionRef.current = suggestion;
  currentSuggestionIdRef.current = suggestion?.id ?? null;

  const applySuggestion = useCallback(
    (next: SkillExtractionSuggestion | null, options?: { readonly live?: boolean }) => {
      const previous = currentSuggestionRef.current;
      currentSuggestionRef.current = next;
      currentSuggestionIdRef.current = next?.id ?? null;
      setSuggestion(next);
      if (!next) {
        setLiveRevealId(null);
        setSubmitting(null);
        return;
      }
      const isNewSuggestion = previous === null || previous.id !== next.id;
      const contentChanged = previous === null || previous.content !== next.content;
      if (options?.live && next.status === "pending" && isNewSuggestion) {
        setLiveRevealId(next.id);
      } else if (!options?.live || next.status !== "pending") {
        setLiveRevealId(null);
      }
      if (isNewSuggestion) {
        setLocallyHidden(false);
        setPreviewOpen(false);
        setActionError(null);
        setEditedContent(next.content);
        setSubmitting((current) => (current?.suggestionId === next.id ? current : null));
        return;
      }
      if (next.status === "pending" && previous.status !== "pending") {
        setLocallyHidden(false);
      }
      if (contentChanged) {
        setEditedContent(next.content);
      }
    },
    [],
  );

  const loadSuggestion = useCallback(
    async (signal?: AbortSignal, options?: { readonly live?: boolean }) => {
      const fetchVersion = liveVersionRef.current;
      try {
        const result = await fetchThreadSkillSuggestion(threadId, signal);
        if (!mountedRef.current || signal?.aborted || liveVersionRef.current !== fetchVersion) {
          return;
        }
        applySuggestion(result.suggestion, options);
      } catch {
        return;
      }
    },
    [applySuggestion, threadId],
  );

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    void loadSuggestion(controller.signal, { live: false });

    const unsubscribe = subscribeSkillsEvents((event) => {
      if (!mountedRef.current) return;
      if (event.type === "suggestion_updated") {
        if (event.suggestion.threadId !== threadId) return;
        const current = currentSuggestionRef.current;
        if (current !== null && current.id !== event.suggestion.id) {
          if (current.status === "pending" && event.suggestion.status !== "pending") {
            return;
          }
          if (
            event.suggestion.createdAt < current.createdAt &&
            !(event.suggestion.status === "pending" && current.status !== "pending")
          ) {
            return;
          }
        }
        liveVersionRef.current += 1;
        applySuggestion(event.suggestion, { live: true });
        if (
          current !== null &&
          current.id === event.suggestion.id &&
          event.suggestion.status === "dismissed"
        ) {
          void loadSuggestion(controller.signal, { live: false });
        }
        return;
      }
      if (event.type === "extraction_progress") {
        if (event.threadId !== threadId) return;
        if (event.stage === "suggested" || event.stage === "done") {
          const current = currentSuggestionRef.current;
          if (!event.suggestionId || current?.id !== event.suggestionId) {
            void loadSuggestion(controller.signal, { live: true });
          }
        }
      }
    });

    return () => {
      mountedRef.current = false;
      controller.abort();
      unsubscribe();
    };
  }, [applySuggestion, loadSuggestion, threadId]);

  if (locallyHidden || suggestion === null || suggestion.status === "dismissed") {
    return null;
  }

  if (suggestion.status === "created" || suggestion.status === "updated") {
    const savedPrefix = suggestion.status === "updated" ? "已更新技能" : "已保存技能";
    return (
      <div
        data-testid="xtwork-skill-suggestion-saved"
        className="xtwork-panel-enter-bottom mx-auto my-2 flex w-full items-center justify-between gap-3 rounded-xl border border-border/60 bg-card/75 px-3.5 py-2.5 text-xs shadow-xs backdrop-blur-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          <CheckCircle2Icon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
          <span className="truncate font-medium text-foreground">
            {savedPrefix}：{suggestion.skillName}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={() => void navigate({ to: "/settings/skills" })}
          >
            <span>查看技能</span>
            <ArrowRightIcon className="size-3.5" />
          </Button>
          <Button
            type="button"
            size="icon-xs"
            variant="ghost-muted"
            aria-label="关闭技能提示"
            onClick={() => setLocallyHidden(true)}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    );
  }

  const isUpdate = suggestion.action === "update";
  const submittingAction = submitting?.suggestionId === suggestion.id ? submitting.action : null;
  const isBusy = submittingAction !== null;
  const isModified = editedContent !== suggestion.content;

  const handleAccept = async () => {
    if (isBusy) return;
    const actedId = suggestion.id;
    const actionVersion = liveVersionRef.current;
    setSubmitting({ suggestionId: actedId, action: "accept" });
    setActionError(null);
    try {
      const result = await acceptSkillSuggestion(actedId, editedContent);
      if (
        !mountedRef.current ||
        liveVersionRef.current !== actionVersion ||
        currentSuggestionIdRef.current !== actedId
      ) {
        return;
      }
      liveVersionRef.current += 1;
      applySuggestion(result.suggestion);
      setPreviewOpen(false);
    } catch (cause) {
      if (
        !mountedRef.current ||
        liveVersionRef.current !== actionVersion ||
        currentSuggestionIdRef.current !== actedId
      ) {
        return;
      }
      const message = getSkillsErrorMessage(cause, isUpdate ? "更新技能失败" : "创建技能失败");
      setActionError(message);
      toastManager.add({
        type: "error",
        title: isUpdate ? "更新技能失败" : "创建技能失败",
        description: message,
      });
    } finally {
      if (mountedRef.current) {
        setSubmitting((current) => (current?.suggestionId === actedId ? null : current));
      }
    }
  };

  const handleDismiss = async () => {
    if (isBusy) return;
    const actedId = suggestion.id;
    const actionVersion = liveVersionRef.current;
    setSubmitting({ suggestionId: actedId, action: "dismiss" });
    setActionError(null);
    try {
      const result = await dismissSkillSuggestion(actedId);
      if (
        !mountedRef.current ||
        liveVersionRef.current !== actionVersion ||
        currentSuggestionIdRef.current !== actedId
      ) {
        return;
      }
      liveVersionRef.current += 1;
      applySuggestion(result.suggestion);
    } catch (cause) {
      if (
        !mountedRef.current ||
        liveVersionRef.current !== actionVersion ||
        currentSuggestionIdRef.current !== actedId
      ) {
        return;
      }
      const message = getSkillsErrorMessage(cause, "关闭技能建议失败");
      setActionError(message);
      toastManager.add({
        type: "error",
        title: "关闭技能建议失败",
        description: message,
      });
    } finally {
      if (mountedRef.current) {
        setSubmitting((current) => (current?.suggestionId === actedId ? null : current));
      }
    }
  };

  return (
    <div
      data-testid="xtwork-skill-suggestion-card"
      className={
        liveRevealId === suggestion.id
          ? "xtwork-ai-reveal mx-auto my-2 w-full rounded-xl border border-border/70 bg-card/85 p-3.5 shadow-xs backdrop-blur-sm"
          : "xtwork-panel-enter-bottom mx-auto my-2 w-full rounded-xl border border-border/70 bg-card/85 p-3.5 shadow-xs backdrop-blur-sm"
      }
    >
      <div className="flex items-start gap-3">
        <div
          aria-hidden="true"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/60 text-foreground"
        >
          <WandSparklesIcon className="size-4" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="text-xs text-muted-foreground">
            {isUpdate ? "建议更新技能" : "建议提取技能"}
          </div>

          <div className="mt-0.5 flex items-center gap-1.5">
            <SparklesIcon className="size-3.5 shrink-0 text-primary" />
            <span className="truncate text-sm font-semibold text-foreground">
              {suggestion.skillName}
            </span>
          </div>

          <p className="xtwork-cjk-prose mt-1 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
            {suggestion.skillDescription}
          </p>

          {previewOpen ? (
            <div
              data-testid="skill-suggestion-preview"
              className="xtwork-panel-enter-top mt-2.5 space-y-1.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-medium text-muted-foreground">
                    SKILL.md 预览
                  </span>
                  {isModified ? (
                    <Badge variant="secondary" size="sm">
                      已编辑
                    </Badge>
                  ) : null}
                </div>
                {isModified ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => setEditedContent(suggestion.content)}
                  >
                    恢复原文
                  </Button>
                ) : null}
              </div>
              <Textarea
                aria-label="技能内容编辑"
                data-testid="skill-suggestion-editor"
                rows={8}
                disabled={isBusy}
                value={editedContent}
                onChange={(event) => setEditedContent(event.target.value)}
                className="font-mono text-xs [&_textarea]:font-mono [&_textarea]:text-xs [&_textarea]:leading-relaxed"
              />
            </div>
          ) : null}

          {actionError !== null ? (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {actionError}
            </p>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="default"
              disabled={isBusy}
              data-testid="skill-suggestion-accept"
              onClick={() => void handleAccept()}
            >
              {submittingAction === "accept" ? <Spinner size="xs" /> : null}
              <span>{isUpdate ? "更新技能" : "创建技能"}</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={isBusy}
              data-testid="skill-suggestion-preview-toggle"
              onClick={() => setPreviewOpen((open) => !open)}
            >
              <EyeIcon className="size-3.5" />
              <span>{previewOpen ? "收起预览" : "预览"}</span>
            </Button>

            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="text-muted-foreground"
              disabled={isBusy}
              data-testid="skill-suggestion-dismiss"
              onClick={() => void handleDismiss()}
            >
              <span>关闭</span>
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export const XtworkSkillSuggestionCard = memo(function XtworkSkillSuggestionCard({
  threadId,
}: {
  readonly threadId: string;
}) {
  if (threadId.trim().length === 0) {
    return null;
  }
  return <XtworkSkillSuggestionCardInner key={threadId} threadId={threadId} />;
});
