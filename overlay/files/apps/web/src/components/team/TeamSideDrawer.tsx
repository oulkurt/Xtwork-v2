import type {
  TeamAuditEntry,
  TeamChannel,
  TeamMembersView,
  TeamPolicy,
  TeamStatusResponse,
} from "@t3tools/shared/xtworkTeam";
import { LockKeyholeIcon, RefreshCwIcon, XIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { fetchTeamAuditEntries, getTeamErrorMessage } from "./teamApiClient";
import { TeamMembers } from "./TeamMembers";
import { TeamSettings } from "./TeamSettings";
import { TeamThreadPicker, type TeamThreads } from "./TeamThreadPicker";
import {
  formatTeamMessageTimeTooltip,
  loadTeamNotes,
  saveTeamNotes,
  type TeamNicknames,
} from "./teamViewHelpers";

const auditLabels: Record<string, string> = {
  invite_created: "创建了邀请链接",
  invite_deleted: "撤销了邀请链接",
  member_revoked: "移除了成员",
  channel_created: "创建了频道",
  channel_renamed: "重命名了频道",
  channel_archived: "归档了频道",
  channel_unarchived: "恢复了频道",
  thread_shared: "共享了对话",
  thread_unshared: "取消了对话共享",
  policy_updated: "更新了团队 AI 策略",
  ai_trigger: "请求小瞳回复",
  ai_stopped: "停止了小瞳的回复",
  ai_turn_error: "小瞳回复失败",
};

function AuditLog({
  channels,
  roster,
}: {
  channels: readonly TeamChannel[];
  roster: TeamMembersView | null;
}) {
  const [entries, setEntries] = useState<readonly TeamAuditEntry[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void fetchTeamAuditEntries(100, controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) setEntries(res.entries);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(getTeamErrorMessage(cause, "无法读取审计日志。"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [refresh]);
  return (
    <section className="space-y-3 text-xs">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">最近活动</h3>
        <Button
          aria-label="刷新审计日志"
          size="icon-xs"
          variant="ghost"
          disabled={loading}
          onClick={() => setRefresh((n) => n + 1)}
        >
          <RefreshCwIcon className={cn(loading && "motion-safe:animate-spin")} />
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {!loading && !error && !entries.length && (
        <p className="text-muted-foreground">暂无团队活动</p>
      )}
      <ol className="divide-y divide-border/60">
        {entries.map((entry) => {
          const actor =
            entry.actor === "organizer"
              ? "托管者"
              : entry.actor === "assistant"
                ? "小瞳"
                : (roster?.members.find((member) => member.id === entry.actor)?.name ??
                  entry.actor);
          const target =
            typeof entry.detail.name === "string"
              ? entry.detail.name
              : channels.find((channel) => channel.id === entry.detail.channelId)?.name;
          return (
            <li key={entry.id} className="space-y-1 py-3 break-words">
              <p>
                {actor} · {auditLabels[entry.action] ?? entry.action}
                {target && `「${target}」`}
              </p>
              <time dateTime={entry.ts} className="text-muted-foreground tabular-nums">
                {formatTeamMessageTimeTooltip(entry.ts, null)}
              </time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function PrivatePane({
  teamKey,
  host,
  threads,
  onShare,
}: {
  teamKey: string;
  host: boolean;
  threads: TeamThreads;
  onShare: (channel: TeamChannel) => void;
}) {
  const [text, setText] = useState(() => loadTeamNotes(teamKey));
  const [saved, setSaved] = useState(true);
  return (
    <div className="space-y-6">
      <section className="space-y-2">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">私人便笺</h3>
          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
            <LockKeyholeIcon className="size-3" />
            仅自己可见
          </span>
        </div>
        <Textarea
          rows={6}
          value={text}
          aria-label="私人便笺"
          placeholder="写在这里的内容只保存在本机"
          onChange={(event) => {
            setText(event.currentTarget.value);
            setSaved(saveTeamNotes(teamKey, event.currentTarget.value));
          }}
        />
        {!saved && (
          <p role="alert" className="text-xs text-destructive">
            本机无法保存，请在关闭侧栏前复制便笺。
          </p>
        )}
      </section>
      {host && (
        <section className="space-y-3">
          <h3 className="text-sm font-semibold">本地对话</h3>
          <TeamThreadPicker source={threads} onShare={onShare} />
        </section>
      )}
    </div>
  );
}

export type TeamDrawerMode = "members" | "settings" | "private";

export function TeamSideDrawer({
  mode,
  overlay,
  teamKey,
  status,
  policy,
  roster,
  channels,
  aliases,
  selfId,
  onStatus,
  onExit,
  onPolicy,
  onAlias,
  onRevoke,
  threads,
  onShare,
  onClose,
}: {
  mode: TeamDrawerMode;
  overlay: boolean;
  teamKey: string;
  status: TeamStatusResponse;
  policy: TeamPolicy;
  roster: TeamMembersView | null;
  channels: readonly TeamChannel[];
  aliases: TeamNicknames;
  selfId: string | null;
  onStatus: (status: TeamStatusResponse) => void;
  onExit: () => Promise<void>;
  onPolicy: (policy: TeamPolicy) => void;
  onAlias: (id: string, alias: string) => void;
  onRevoke: (id: string) => void;
  threads: TeamThreads;
  onShare: (channel: TeamChannel) => void;
  onClose: () => void;
}) {
  const host = status.mode === "host";
  const privateMode = mode === "private";
  const title = privateMode ? "私密侧栏" : host ? "管理与成员" : "团队信息";
  const drawer = useRef<HTMLElement>(null);
  const [tab, setTab] = useState(mode === "settings" ? 1 : 0);
  const tabs = host ? ["成员与邀请", "策略与连接", "审计日志"] : ["成员与邀请", "策略与连接"];

  useLayoutEffect(() => {
    if (overlay) drawer.current?.focus({ preventScroll: true });
  }, [overlay]);
  useEffect(() => {
    function keyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }
      if (!overlay || event.key !== "Tab") return;
      const nodes = drawer.current?.querySelectorAll<HTMLElement>(
        "button, input, textarea, select, a[href], [tabindex]",
      );
      const focusable = Array.from(nodes ?? []).filter(
        (node) => node.tabIndex >= 0 && !node.matches(":disabled") && node.getClientRects().length,
      );
      const first = focusable.at(0);
      const last = focusable.at(-1);
      if (
        document.activeElement === (event.shiftKey ? first : last) ||
        document.activeElement === drawer.current ||
        !drawer.current?.contains(document.activeElement)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    window.addEventListener("keydown", keyDown);
    return () => window.removeEventListener("keydown", keyDown);
  }, [overlay, onClose]);

  return (
    <>
      {overlay && (
        <div aria-hidden="true" className="absolute inset-0 z-20 bg-black/15" onClick={onClose} />
      )}
      <aside
        ref={drawer}
        tabIndex={-1}
        role={overlay ? "dialog" : undefined}
        aria-modal={overlay || undefined}
        aria-label={title}
        className={cn(
          "xtwork-team-panel-enter flex min-h-0 w-[330px] max-w-full shrink-0 flex-col border-l border-border/70 bg-background outline-none",
          overlay && "absolute inset-y-0 right-0 z-30 w-[min(360px,100%)]",
        )}
      >
        <div className="flex h-12 shrink-0 items-center justify-between px-4">
          <h2 className="text-sm font-semibold">{title}</h2>
          <Button size="icon-xs" variant="ghost" aria-label="关闭侧栏" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        {!privateMode && (
          <div
            className="mx-3 flex shrink-0 gap-0.5 rounded-lg bg-muted/60 p-1"
            role="tablist"
            aria-label="团队设置"
          >
            {tabs.map((label, index) => (
              <button
                key={label}
                type="button"
                role="tab"
                id={`team-tab-${index}`}
                aria-selected={tab === index}
                tabIndex={tab === index ? 0 : -1}
                className="min-w-0 flex-1 rounded-md py-1.5 text-xs text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-selected:bg-background aria-selected:font-semibold aria-selected:text-foreground"
                onClick={() => setTab(index)}
                onKeyDown={(event) =>
                  handleRovingKeyDown(event, index, tabs.length, setTab, "horizontal")
                }
              >
                {label}
              </button>
            ))}
          </div>
        )}
        <div
          className="xtwork-team-scroll min-h-0 flex-1 overflow-y-auto p-4"
          role={privateMode ? undefined : "tabpanel"}
          aria-labelledby={privateMode ? undefined : `team-tab-${tab}`}
        >
          {privateMode ? (
            <PrivatePane teamKey={teamKey} host={host} threads={threads} onShare={onShare} />
          ) : (
            <>
              <div hidden={tab !== 0}>
                <TeamMembers
                  roster={roster}
                  host={host}
                  aliases={aliases}
                  selfId={selfId}
                  onAlias={onAlias}
                  onRevoke={onRevoke}
                  connected={Boolean(status.host?.running || status.client?.state === "connected")}
                />
              </div>
              <div hidden={tab !== 1}>
                <TeamSettings
                  status={status}
                  policy={policy}
                  onStatus={onStatus}
                  onExit={onExit}
                  onPolicy={onPolicy}
                />
              </div>
              {tab === 2 && host && <AuditLog roster={roster} channels={channels} />}
            </>
          )}
        </div>
      </aside>
    </>
  );
}
