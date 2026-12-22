import { useEffect, useState } from "react";
import { AlertTriangleIcon, Loader2Icon, LockIcon, PauseCircleIcon, PlayIcon, SendIcon } from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  ensureLeaderDirectoryLoaded,
  isPrimaryDesktopEnvironment,
  readLeaderDirectorySnapshot,
  setLeaderDirectorySnapshot,
  useLeaderDirectory,
} from "./leaderDirectoryStore";
import { parseLeadingNavigatorMention, parseRememberCommand } from "./leaderMentionParser";
import { emitNavigatorsChanged, leaderRequest, useNavigatorLang } from "./leaderTypes";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

export interface LeaderComposerBannerProps {
  readonly prompt: string;
  readonly activeThreadId: string | null;
  readonly environmentId?: string | null;
  readonly onResumeNavigator?: (leaderId: string) => void | Promise<void>;
}

export function LeaderComposerBanner({
  prompt,
  activeThreadId,
  environmentId,
  onResumeNavigator,
}: LeaderComposerBannerProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const blockedRemote =
    environmentId !== undefined &&
    !isPrimaryDesktopEnvironment(environmentId, primaryEnvironmentId);
  const { leaders, leaderByPinnedThreadId, loaded } = useLeaderDirectory();
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const [resumingId, setResumingId] = useState<string | null>(null);

  useEffect(() => {
    if (blockedRemote) return;
    if (!loaded && (prompt.trimStart().startsWith("@") || Boolean(activeThreadId))) {
      ensureLeaderDirectoryLoaded();
    }
  }, [blockedRemote, loaded, prompt, activeThreadId]);

  if (blockedRemote) return null;

  const handleResumePaused = async (leaderId: string, leaderName: string) => {
    if (resumingId === leaderId) return;
    setResumingId(leaderId);
    try {
      if (onResumeNavigator) {
        await onResumeNavigator(leaderId);
      } else {
        await leaderRequest(`leaders/${encodeURIComponent(leaderId)}/resume`, {});
        const current = readLeaderDirectorySnapshot();
        if (current.items.length > 0) {
          setLeaderDirectorySnapshot(
            current.items.map((item) =>
              item.leader.id === leaderId
                ? { ...item, leader: { ...item.leader, status: "active" } }
                : item,
            ),
          );
        }
        emitNavigatorsChanged();
      }
      toastManager.add({
        type: "success",
        title: isEn
          ? `Navigator "${leaderName}" resumed`
          : `已恢复领航员「${leaderName}」接单`,
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: isEn ? "Failed to resume Navigator" : "恢复领航员失败",
        description: formatXtworkError(cause, { lang }),
      });
    } finally {
      setResumingId((prev) => (prev === leaderId ? null : prev));
    }
  };

  const activeLeader = activeThreadId ? leaderByPinnedThreadId.get(activeThreadId) ?? null : null;
  if (activeLeader && parseRememberCommand(prompt) !== null) {
    return (
      <div
        data-testid="leader-remember-banner"
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-primary/30 bg-primary/8 px-3 py-1.5 text-xs text-foreground"
      >
        <LockIcon className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
        <span className="xtwork-cjk-prose min-w-0 line-clamp-2">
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
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
      >
        <AlertTriangleIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="xtwork-cjk-prose min-w-0 line-clamp-2">
          {isEn
            ? `Address one Navigator at a time (found: ${names}). Remove extra @ mentions before sending.`
            : `一条消息只能 @ 一位领航员（检测到：${names}），请移除多余的 @ 提及后再发送。`}
        </span>
      </div>
    );
  }

  if (mention.kind === "paused") {
    const resuming = resumingId === mention.leader.id;
    return (
      <div
        data-testid="leader-mention-paused-warning"
        className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <PauseCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span className="xtwork-cjk-prose min-w-0 line-clamp-2">
            {isEn
              ? `Navigator "${mention.leader.name}" is paused. Resume it before mentioning it.`
              : `领航员「${mention.leader.name}」当前已暂停，恢复接单后即可 @ 发送。`}
          </span>
        </div>
        <Button
          type="button"
          size="xs"
          variant="outline"
          className="xtwork-press shrink-0 border-amber-500/40 bg-background/80 text-foreground hover:bg-background"
          data-testid="leader-mention-resume-btn"
          disabled={resuming}
          onClick={() => void handleResumePaused(mention.leader.id, mention.leader.name)}
        >
          {resuming ? (
            <Loader2Icon className="mr-1 size-3 motion-safe:animate-spin" aria-hidden="true" />
          ) : (
            <PlayIcon className="mr-1 size-3" aria-hidden="true" />
          )}
          {isEn ? "Resume now" : "立即恢复"}
        </Button>
      </div>
    );
  }

  return (
    <div
      data-testid="leader-mention-banner"
      data-leader-id={mention.leader.id}
      className="xtwork-panel-enter-bottom mx-3 mb-1.5 flex items-center gap-2 rounded-xl border border-border/80 bg-accent/45 px-3 py-1.5 text-xs text-foreground"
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
      <span className="xtwork-cjk-prose min-w-0 flex-1 line-clamp-2">
        {isEn
          ? `Routing to Navigator "${mention.leader.name}" with the last 8 messages as context — will not start a turn in this thread.`
          : `将发送给领航员「${mention.leader.name}」（附带本对话最近 8 条摘录，不会在当前对话开启新回合）`}
      </span>
      <SendIcon className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
    </div>
  );
}
