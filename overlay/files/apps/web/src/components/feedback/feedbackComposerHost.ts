import type { FeedbackCategory, FeedbackSubmitResponse } from "@t3tools/shared/xtworkFeedback";
import type { FeedbackComposerFallbackDraft } from "./FeedbackComposerDialog";

export interface FeedbackComposerOpenRequest {
  readonly draftId?: string;
  readonly threadId?: string;
  readonly fromError?: boolean;
  readonly initialCategory?: FeedbackCategory;
  readonly initialContent?: string;
  readonly initialImageFiles?: ReadonlyArray<File>;
  readonly fallbackDraft?: FeedbackComposerFallbackDraft;
  readonly onSubmitted?: (response: FeedbackSubmitResponse) => void;
}

export const FEEDBACK_SUBMITTED_EVENT = "xtwork:feedback-submitted";

type FeedbackComposerListener = (request: FeedbackComposerOpenRequest) => void;

const listeners = new Set<FeedbackComposerListener>();

export function subscribeFeedbackComposerHost(listener: FeedbackComposerListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isFeedbackComposerHostMounted(): boolean {
  return listeners.size > 0;
}

export function openFeedbackComposer(request: FeedbackComposerOpenRequest = {}): boolean {
  if (listeners.size === 0) {
    return false;
  }
  for (const listener of [...listeners]) {
    listener(request);
  }
  return true;
}

export function dispatchFeedbackSubmitted(response: FeedbackSubmitResponse): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<FeedbackSubmitResponse>(FEEDBACK_SUBMITTED_EVENT, {
      detail: response,
    }),
  );
}
