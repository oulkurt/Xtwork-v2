import { useEffect } from "react";
import { AlertTriangleIcon, LockIcon, PauseCircleIcon, SendIcon } from "lucide-react";
import { ensureLeaderDirectoryLoaded, useLeaderDirectory } from "./leaderDirectoryStore";
import { parseLeadingNavigatorMention, parseRememberCommand } from "./leaderMentionParser";
import { useNavigatorLang } from "./leaderTypes";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

export interface LeaderComposerBannerProps {
  readonly prompt: string;
  readonly activeThreadId: string | null;
}

export function LeaderComposerBanner({ prompt, activeThreadId }: LeaderComposerBannerProps) {
  const { leaders, leaderByPinnedThreadId, loaded } = useLeaderDirectory();
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  useEffect(() => {
    if (!loaded && (prompt.trimStart().startsWith("@") || Boolean(activeThreadId))) {
      ensureLeaderDirectoryLoaded();
    }
  }, [loaded, prompt, activeThreadId]);

  const activeLeader = activeThreadId ? leaderByPinnedThreadId.get(activeThreadId) ?? null : null;
  if (activeLeader && parseRememberCommand(prompt) !== null) {
    return (
      <div
        data-testid="leader-remember-banner"
        className="mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/8 px-3 py-1.5 text-xs text-foreground"
      >
        <LockIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {isEn
            ? `Will lock directly into ${activeLeader.name}'s core memory (cannot be overwritten by the Navigator).`
            : `将直接永久锁定写入「${activeLeader.name}」核心记忆（领航员不可覆盖，不消耗对话回合）。`}
        </span>
      </div>
    );
  }

  const mention = parseLeadingNavigatorMention(prompt, leaders, activeThreadId);
  if (mention.kind === "none" || mention.kind === "self") return null;

  if (mention.kind === "multiple") {
    const names = [mention.primary.name, ...mention.others.map((l) => l.name)].join("、");
    return (
      <div
        data-testid="leader-mention-multiple-warning"
        className="mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
      >
        <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {isEn
            ? `Address one Navigator at a time (found: ${names}). Remove extra @ mentions before sending.`
            : `一条消息只能 @ 一位领航员（检测到：${names}），请移除多余的 @ 提及后再发送。`}
        </span>
      </div>
    );
  }

  if (mention.kind === "paused") {
    return (
      <div
        data-testid="leader-mention-paused-warning"
        className="mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
      >
        <PauseCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 truncate">
          {isEn
            ? `Navigator "${mention.leader.name}" is paused. Resume it from the sidebar before mentioning it.`
            : `领航员「${mention.leader.name}」当前已暂停，请先从侧栏打开并恢复后再 @ 它。`}
        </span>
      </div>
    );
  }

  return (
    <div
      data-testid="leader-mention-banner"
      data-leader-id={mention.leader.id}
      className="mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-border/80 bg-accent/45 px-3 py-1.5 text-xs text-foreground"
    >
      <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-background/90">
        <NavigatorBotAvatar
          avatar={mention.leader.avatar}
          leaderId={mention.leader.id}
          state="idle"
          mood="neutral"
          size={18}
        />
      </span>
      <span className="min-w-0 flex-1 truncate">
        {isEn
          ? `Routing to Navigator "${mention.leader.name}" with the last 8 messages as context — will not start a turn in this thread.`
          : `将发送给领航员「${mention.leader.name}」（附带本对话最近 8 条摘录，不会在当前对话开启新回合）`}
      </span>
      <SendIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </div>
  );
}
