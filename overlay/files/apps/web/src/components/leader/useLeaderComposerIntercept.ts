import type { ProviderInteractionMode, RuntimeMode } from "@t3tools/contracts";
import { readPrimaryEnvironmentId } from "../../state/environments";
import { toastManager } from "../ui/toast";
import { stripCompanyInvitationIgnoringContextReferences } from "../chat/companyInvitationSanitizer";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import {
  isPrimaryDesktopEnvironment,
  readLeaderDirectorySnapshot,
} from "./leaderDirectoryStore";
import { parseLeadingNavigatorMention, parseRememberCommand } from "./leaderMentionParser";
import {
  emitNavigatorCardsChanged,
  emitNavigatorsChanged,
  isLeaderApiError,
  leaderRequest,
  type LeaderMentionItem,
} from "./leaderTypes";
import {
  clearReplyQuote,
  consumeRouteClearedReplyQuote,
  continueWorkTask,
  createClientRequestId,
  getActiveReplyQuote,
  setReplyQuoteError,
} from "./leaderWorkCardsStore";

export interface LeaderComposerInterceptResult {
  readonly handled: boolean;
  readonly clearComposer?: boolean;
}

interface PendingReplyContinueRetry {
  readonly text: string;
  readonly clientRequestId: string;
}

const pendingReplyRetryByTaskKey = new Map<string, PendingReplyContinueRetry>();
const inFlightReplySendByThreadKey = new Set<string>();

export function resetWorkCardReplyAttemptsForTests(): void {
  pendingReplyRetryByTaskKey.clear();
  inFlightReplySendByThreadKey.clear();
}

export async function interceptWorkCardReplyQuoteSend(input: {
  readonly prompt: string;
  readonly activeThreadId: string | null;
  readonly environmentId?: string | null;
  readonly primaryEnvironmentId?: string | null;
  readonly hasAttachments: boolean;
  readonly isServerThread: boolean;
  readonly isEn: boolean;
}): Promise<LeaderComposerInterceptResult> {
  const resolvedPrimaryEnvironmentId =
    input.primaryEnvironmentId !== undefined
      ? input.primaryEnvironmentId
      : readPrimaryEnvironmentId();
  if (!isPrimaryDesktopEnvironment(input.environmentId, resolvedPrimaryEnvironmentId)) {
    return { handled: false };
  }
  const environmentId = input.environmentId!;
  const quote = getActiveReplyQuote(environmentId, input.activeThreadId);
  if (!quote) {
    return { handled: false };
  }

  const captured = {
    environmentId: quote.environmentId,
    originThreadId: quote.originThreadId,
    taskId: quote.taskId,
    title: quote.title,
    quoteInstanceId: quote.quoteInstanceId,
  };
  const matchExpected = {
    quoteInstanceId: captured.quoteInstanceId,
    taskId: captured.taskId,
  };

  if (input.hasAttachments) {
    const message = input.isEn
      ? "Reply-quote supports text only in V1. Remove attachments here or open the work thread directly."
      : "引用回复暂仅支持纯文本，请移除附件后再发送，或直接打开该工作线程发送附件。";
    setReplyQuoteError(captured.environmentId, captured.originThreadId, message, matchExpected);
    toastManager.add({
      type: "warning",
      title: input.isEn ? "Reply-quote supports text only" : "引用回复暂仅支持纯文本",
      description: message,
    });
    return { handled: true, clearComposer: false };
  }

  const strippedInvitation = stripCompanyInvitationIgnoringContextReferences(input.prompt);
  if (strippedInvitation.matched) {
    toastManager.add({
      type: "warning",
      title: input.isEn ? "Invitation code not sent" : "未发送口令",
      description: input.isEn
        ? "Invitation codes aren't sent to work threads."
        : "口令不会发送到工作线程，已拦截。",
    });
    return { handled: true, clearComposer: strippedInvitation.cleaned.length === 0 };
  }

  const trimmed = input.prompt.trim();
  if (!trimmed) {
    return { handled: true, clearComposer: false };
  }

  if (!input.isServerThread || !input.activeThreadId) {
    return { handled: true, clearComposer: false };
  }

  const threadKey = `${captured.environmentId}\0${captured.originThreadId}`;
  if (inFlightReplySendByThreadKey.has(threadKey)) {
    return { handled: true, clearComposer: false };
  }

  const retryKey = `${captured.environmentId}\0${captured.originThreadId}\0${captured.taskId}`;
  const existingRetry = pendingReplyRetryByTaskKey.get(retryKey);
  const clientRequestId =
    existingRetry && existingRetry.text === trimmed
      ? existingRetry.clientRequestId
      : createClientRequestId("reply-continue");
  pendingReplyRetryByTaskKey.set(retryKey, {
    text: trimmed,
    clientRequestId,
  });

  inFlightReplySendByThreadKey.add(threadKey);
  setReplyQuoteError(captured.environmentId, captured.originThreadId, null, matchExpected);

  try {
    await continueWorkTask({
      originThreadId: captured.originThreadId,
      taskId: captured.taskId,
      text: trimmed,
      clientRequestId,
      environmentId: captured.environmentId,
      primaryEnvironmentId: resolvedPrimaryEnvironmentId,
    });
    const latestRetry = pendingReplyRetryByTaskKey.get(retryKey);
    if (latestRetry && latestRetry.clientRequestId === clientRequestId) {
      pendingReplyRetryByTaskKey.delete(retryKey);
    }
    const clearedSameQuote = clearReplyQuote(
      captured.environmentId,
      captured.originThreadId,
      matchExpected,
    );
    const clearedOnRouteExit = clearedSameQuote
      ? false
      : consumeRouteClearedReplyQuote(
          captured.environmentId,
          captured.originThreadId,
          matchExpected,
        );
    toastManager.add({
      type: "success",
      title: input.isEn
        ? `Sent to "${captured.title}"`
        : `已回复工作线程「${captured.title}」`,
    });
    return { handled: true, clearComposer: clearedSameQuote || clearedOnRouteExit };
  } catch (cause) {
    if (isLeaderApiError(cause) && cause.code === "WORK_THREAD_APPROVAL_REQUIRED") {
      const description = input.isEn
        ? "This work thread is waiting for a native approval. Open the work thread to approve or deny it."
        : "该工作线程正在等待原生审批，普通文本无法代替审批。请打开工作线程完成审批。";
      setReplyQuoteError(captured.environmentId, captured.originThreadId, description, matchExpected);
      toastManager.add({
        type: "warning",
        title: input.isEn ? "Approval required in work thread" : "工作线程正在等待审批",
        description,
      });
      return { handled: true, clearComposer: false };
    }

    const description = formatXtworkError(cause, {
      lang: input.isEn ? "en" : "zh",
      draftPreserved: true,
      fallback: input.isEn
        ? "Failed to send reply to work thread."
        : "回复工作线程失败，请重试。",
    });
    setReplyQuoteError(captured.environmentId, captured.originThreadId, description, matchExpected);
    toastManager.add({
      type: "error",
      title: input.isEn ? "Failed to send work-thread reply" : "回复工作线程失败",
      description,
    });
    return { handled: true, clearComposer: false };
  } finally {
    inFlightReplySendByThreadKey.delete(threadKey);
  }
}

export async function interceptLeaderComposerSend(input: {
  readonly prompt: string;
  readonly activeThreadId: string | null;
  readonly environmentId?: string | null;
  readonly primaryEnvironmentId?: string | null;
  readonly isServerThread: boolean;
  readonly isEn: boolean;
  readonly originRuntimeMode?: RuntimeMode | undefined;
  readonly originInteractionMode?: ProviderInteractionMode | undefined;
}): Promise<LeaderComposerInterceptResult> {
  if (typeof window === "undefined" || !window.desktopBridge) {
    return { handled: false };
  }
  if (input.environmentId !== undefined) {
    const resolvedPrimaryEnvironmentId =
      input.primaryEnvironmentId !== undefined
        ? input.primaryEnvironmentId
        : readPrimaryEnvironmentId();
    if (!isPrimaryDesktopEnvironment(input.environmentId, resolvedPrimaryEnvironmentId)) {
      return { handled: false };
    }
  }
  const { leaders, leaderByPinnedThreadId } = readLeaderDirectorySnapshot();
  const activeLeader = input.activeThreadId
    ? leaderByPinnedThreadId.get(input.activeThreadId) ?? null
    : null;

  if (activeLeader) {
    const rememberFact = parseRememberCommand(input.prompt);
    if (rememberFact !== null) {
      try {
        await leaderRequest(`leaders/${activeLeader.id}/memories`, {
          text: rememberFact,
          source: "remember_command",
          sourceThreadId: input.activeThreadId,
        });
        emitNavigatorsChanged();
        emitNavigatorCardsChanged(input.activeThreadId ?? undefined);
        toastManager.add({
          type: "success",
          title: input.isEn
            ? `Saved to ${activeLeader.name}'s locked memory`
            : `已永久写入「${activeLeader.name}」核心记忆`,
          description: rememberFact.slice(0, 80),
        });
        return { handled: true, clearComposer: true };
      } catch (cause) {
        toastManager.add({
          type: "error",
          title: input.isEn ? "Failed to save memory" : "写入记忆失败",
          description: cause instanceof Error ? cause.message : "",
        });
        return { handled: true, clearComposer: false };
      }
    }
  }

  const mention = parseLeadingNavigatorMention(input.prompt, leaders, input.activeThreadId);
  if (mention.kind === "none" || mention.kind === "self") {
    return { handled: false };
  }

  if (mention.kind === "multiple") {
    const names = [mention.primary.name, ...mention.others.map((l) => l.name)].join("、");
    toastManager.add({
      type: "warning",
      title: input.isEn ? "Mention one Navigator at a time" : "一次只能 @ 一位领航员",
      description: input.isEn
        ? `Remove extra @ mentions (${names}) before sending.`
        : `检测到多位领航员（${names}），请只保留一位后再发送。`,
    });
    return { handled: true, clearComposer: false };
  }

  if (mention.kind === "paused") {
    toastManager.add({
      type: "warning",
      title: input.isEn ? "Navigator is paused" : "该领航员已暂停",
      description: input.isEn
        ? `Resume "${mention.leader.name}" before mentioning it.`
        : `请先在侧栏恢复「${mention.leader.name}」后再 @ 它。`,
    });
    return { handled: true, clearComposer: false };
  }

  if (!mention.body.trim()) {
    toastManager.add({
      type: "warning",
      title: input.isEn ? "Add a message for the Navigator" : "请输入要交代给领航员的内容",
      description: input.isEn
        ? `Type a question or instruction after @${mention.leader.name}.`
        : `请在 @${mention.leader.name} 后面输入具体问题或任务。`,
    });
    return { handled: true, clearComposer: false };
  }

  if (!input.isServerThread || !input.activeThreadId) {
    toastManager.add({
      type: "info",
      title: input.isEn ? "Start a thread first or open the Navigator directly" : "请先在已有对话中 @ 领航员",
      description: input.isEn
        ? `Send a message in this thread first, or click "${mention.leader.name}" in the sidebar.`
        : `当前仍是空白草稿对话，你可以先发一条消息，或直接从侧栏打开「${mention.leader.name}」。`,
    });
    return { handled: true, clearComposer: false };
  }

  try {
    await leaderRequest<{ mention: LeaderMentionItem }>(
      `leaders/${mention.leader.id}/mention`,
      {
        originThreadId: input.activeThreadId,
        prompt: mention.body,
        ...(input.originRuntimeMode !== undefined
          ? { originRuntimeMode: input.originRuntimeMode }
          : {}),
        ...(input.originInteractionMode !== undefined
          ? { originInteractionMode: input.originInteractionMode }
          : {}),
      },
    );
    emitNavigatorCardsChanged(input.activeThreadId);
    toastManager.add({
      type: "success",
      title: input.isEn
        ? `Sent to Navigator "${mention.leader.name}"`
        : `已转交领航员「${mention.leader.name}」`,
      description: input.isEn
        ? "Reply will appear below without interrupting this thread."
        : "回复完成后会直接显示在本对话底部，不会打断当前对话。",
    });
    return { handled: true, clearComposer: true };
  } catch (cause) {
    toastManager.add({
      type: "error",
      title: input.isEn ? "Failed to mention Navigator" : "跨对话 @ 领航员失败",
      description: cause instanceof Error ? cause.message : "",
    });
    return { handled: true, clearComposer: false };
  }
}
