import { toastManager } from "../ui/toast";
import { readLeaderDirectorySnapshot } from "./leaderDirectoryStore";
import { parseLeadingNavigatorMention, parseRememberCommand } from "./leaderMentionParser";
import {
  emitNavigatorCardsChanged,
  emitNavigatorsChanged,
  leaderRequest,
  type LeaderMentionItem,
} from "./leaderTypes";

export interface LeaderComposerInterceptResult {
  readonly handled: boolean;
  readonly clearComposer?: boolean;
}

export async function interceptLeaderComposerSend(input: {
  readonly prompt: string;
  readonly activeThreadId: string | null;
  readonly isServerThread: boolean;
  readonly isEn: boolean;
}): Promise<LeaderComposerInterceptResult> {
  if (typeof window === "undefined" || !window.desktopBridge) {
    return { handled: false };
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
