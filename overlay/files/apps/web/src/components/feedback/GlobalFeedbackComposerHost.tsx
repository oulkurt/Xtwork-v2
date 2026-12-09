import {
  DEFAULT_FEEDBACK_API_URL,
  DEFAULT_FEEDBACK_REPOSITORY,
  type FeedbackIdentityState,
  type FeedbackRecentThread,
  type FeedbackSubmitResponse,
} from "@t3tools/shared/xtworkFeedback";
import { useRouter } from "@tanstack/react-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { toastManager } from "../ui/toast";
import {
  FeedbackComposerDialog,
  type FeedbackComposerLaunch,
} from "./FeedbackComposerDialog";
import { fetchFeedbackBootstrap } from "./feedbackClient";
import {
  dispatchFeedbackSubmitted,
  subscribeFeedbackComposerHost,
  type FeedbackComposerOpenRequest,
} from "./feedbackComposerHost";
import "./feedbackStyles.css";

const FALLBACK_IDENTITY: FeedbackIdentityState = {
  installId: "",
  nickname: "",
  effectiveName: "小瞳用户",
  endpointUrl: DEFAULT_FEEDBACK_API_URL,
  repository: DEFAULT_FEEDBACK_REPOSITORY,
};

export function GlobalFeedbackComposerHost() {
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const [open, setOpen] = useState(false);
  const [launch, setLaunch] = useState<FeedbackComposerLaunch>({ key: 0 });
  const [identity, setIdentity] = useState<FeedbackIdentityState>(FALLBACK_IDENTITY);
  const [repository, setRepository] = useState(DEFAULT_FEEDBACK_REPOSITORY);
  const [recentThreads, setRecentThreads] = useState<ReadonlyArray<FeedbackRecentThread>>([]);
  const [isOffline, setIsOffline] = useState(false);

  const activeRequestRef = useRef<FeedbackComposerOpenRequest | null>(null);
  const bootstrapAbortRef = useRef<AbortController | null>(null);

  const loadBootstrap = useCallback(() => {
    bootstrapAbortRef.current?.abort();
    const controller = new AbortController();
    bootstrapAbortRef.current = controller;
    void fetchFeedbackBootstrap(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setIdentity(data.identity);
        setRepository(data.board.repository || data.identity.repository || DEFAULT_FEEDBACK_REPOSITORY);
        setRecentThreads(data.recentThreads);
        setIsOffline(data.board.source === "local-fallback" || Boolean(data.board.warning));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const unsubscribe = subscribeFeedbackComposerHost((request) => {
      activeRequestRef.current = request;
      setLaunch((prev) => ({
        key: prev.key + 1,
        ...(request.draftId !== undefined ? { draftId: request.draftId } : {}),
        ...(request.threadId !== undefined ? { threadId: request.threadId } : {}),
        ...(request.fromError ? { fromError: true } : {}),
        ...(request.initialCategory !== undefined
          ? { initialCategory: request.initialCategory }
          : {}),
        ...(request.initialContent !== undefined ? { initialContent: request.initialContent } : {}),
        ...(request.initialImageFiles !== undefined
          ? { initialImageFiles: request.initialImageFiles }
          : {}),
        ...(request.fallbackDraft !== undefined ? { fallbackDraft: request.fallbackDraft } : {}),
      }));
      setOpen(true);
      loadBootstrap();
    });
    return () => {
      unsubscribe();
      bootstrapAbortRef.current?.abort();
    };
  }, [loadBootstrap]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      activeRequestRef.current = null;
      bootstrapAbortRef.current?.abort();
    }
  }, []);

  const handleSubmitted = useCallback(
    (response: FeedbackSubmitResponse) => {
      const request = activeRequestRef.current;
      activeRequestRef.current = null;
      request?.onSubmitted?.(response);
      dispatchFeedbackSubmitted(response);
      toastManager.add({
        type: "success",
        title: `已提交至意见箱 #${response.item.number}`,
        description: response.diagnosticId
          ? `${response.item.title}（已附带脱敏诊断包）`
          : response.item.title,
        ...(router
          ? {
              actionProps: {
                children: "查看意见箱",
                onClick: () => {
                  void router.navigate({
                    to: "/settings/feedback",
                    search: { item: String(response.item.number) },
                  });
                },
              },
            }
          : {}),
      });
    },
    [router],
  );

  const handleOpenFeedbackBoard = useCallback(() => {
    setOpen(false);
    activeRequestRef.current = null;
    if (router) {
      void router.navigate({ to: "/settings/feedback" });
    }
  }, [router]);

  return (
    <FeedbackComposerDialog
      identity={identity}
      isOffline={isOffline}
      launch={launch}
      onOpenChange={handleOpenChange}
      {...(router ? { onOpenFeedbackBoard: handleOpenFeedbackBoard } : {})}
      onSubmitted={handleSubmitted}
      open={open}
      recentThreads={recentThreads}
      repository={repository}
    />
  );
}
