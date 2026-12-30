import {
  DEFAULT_ARTIFACT_COLLAB_MODE,
  isArtifactCollabSupportedType,
  type ArtifactCollabMode,
  type TeamArtifactSummary,
  type TeamAuditEntry,
  type TeamChannel,
  type TeamMembersView,
  type TeamPolicy,
  type TeamStatusResponse,
} from "@t3tools/shared/xtworkTeam";
import {
  DownloadIcon,
  EyeIcon,
  Loader2Icon,
  LockKeyholeIcon,
  MessageSquareIcon,
  PencilIcon,
  RefreshCwIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ComponentType } from "react";
import { cn } from "~/lib/utils";
import { ArtifactTypeIcon } from "../artifacts/XtworkArtifactCard";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import {
  exportTeamArtifact,
  fetchTeamArtifactSnapshot,
  fetchTeamAuditEntries,
  getTeamErrorMessage,
  updateTeamChannelCollabMode,
} from "./teamApiClient";
import { TeamCollabModeBadge } from "./TeamMessageRow";
import { TeamMembers } from "./TeamMembers";
import { TeamSettings } from "./TeamSettings";
import { TeamThreadPicker, type TeamThreads } from "./TeamThreadPicker";
import {
  formatTeamMessageTimeTooltip,
  loadTeamNotes,
  saveTeamNotes,
  type TeamNicknames,
} from "./teamViewHelpers";

const COLLAB_PERMISSION_OPTIONS: ReadonlyArray<{
  readonly mode: ArtifactCollabMode;
  readonly label: string;
  readonly description: string;
  readonly Icon: ComponentType<{ className?: string }>;
}> = [
  {
    mode: "readonly",
    label: "只读预览",
    description: "成员仅可查看产物快照、只读页面与导出文件。",
    Icon: EyeIcon,
  },
  {
    mode: "commenter",
    label: "允许评论",
    description: "成员可实时打开协作会话并发表评论，但不能修改作品内容。",
    Icon: MessageSquareIcon,
  },
  {
    mode: "editor",
    label: "实时协同编辑",
    description: "成员可与托管者共同实时编辑文档、幻灯片、表格等作品（交互页面保持只读沙箱）。",
    Icon: PencilIcon,
  },
];

function ChannelCollabModeSection({
  channel,
  host,
  onChannelUpdated,
}: {
  readonly channel: TeamChannel;
  readonly host: boolean;
  readonly onChannelUpdated?: ((channel: TeamChannel) => void) | undefined;
}) {
  const currentMode: ArtifactCollabMode =
    channel.artifactCollabMode ?? DEFAULT_ARTIFACT_COLLAB_MODE;
  const [updatingMode, setUpdatingMode] = useState<ArtifactCollabMode | null>(null);
  const busyRef = useRef(false);

  async function selectMode(nextMode: ArtifactCollabMode) {
    if (!host || nextMode === currentMode || busyRef.current) return;
    busyRef.current = true;
    setUpdatingMode(nextMode);
    try {
      const response = await updateTeamChannelCollabMode(channel.id, nextMode);
      onChannelUpdated?.(response.channel);
      const matched = COLLAB_PERMISSION_OPTIONS.find((item) => item.mode === nextMode);
      toastManager.add({
        type: "success",
        title: "频道协作权限已更新",
        description: `#${channel.name} 已切换为「${matched ? matched.label : nextMode}」。`,
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "协作权限更新失败",
        description: getTeamErrorMessage(cause, "无法更新频道协作权限，请重试。"),
      });
    } finally {
      busyRef.current = false;
      setUpdatingMode(null);
    }
  }

  const activeOption =
    COLLAB_PERMISSION_OPTIONS.find((item) => item.mode === currentMode) ??
    COLLAB_PERMISSION_OPTIONS[1]!;

  return (
    <section
      className="mb-6 space-y-2.5 border-b border-border/60 pb-5 text-xs leading-relaxed"
      data-testid="team-channel-collab-permission"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">作品协作权限</h3>
          <p className="truncate text-muted-foreground">当前频道 #{channel.name}</p>
        </div>
        <TeamCollabModeBadge mode={currentMode} />
      </div>
      {host ? (
        <div
          role="radiogroup"
          aria-label={`频道 ${channel.name} 的作品协作权限`}
          className="space-y-1.5"
        >
          {COLLAB_PERMISSION_OPTIONS.map((option) => {
            const selected = option.mode === currentMode;
            const pendingThis = updatingMode === option.mode;
            const Icon = option.Icon;
            return (
              <button
                key={option.mode}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-busy={pendingThis}
                disabled={updatingMode !== null}
                data-team-collab-mode-option={option.mode}
                onClick={() => void selectMode(option.mode)}
                className={cn(
                  "flex w-full items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left outline-none transition-colors focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-60",
                  selected
                    ? "border-primary/50 bg-primary/[0.06] text-foreground"
                    : "border-border/70 bg-background text-foreground hover:bg-muted/50",
                )}
              >
                <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                  {pendingThis ? (
                    <Loader2Icon className="size-3.5 motion-safe:animate-spin" />
                  ) : (
                    <Icon className={cn("size-3.5", selected && "text-primary")} />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span>{option.label}</span>
                    {selected ? (
                      <span className="rounded bg-primary/15 px-1 py-0.5 text-[10px] font-medium text-primary">
                        当前
                      </span>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    {option.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="rounded-lg border border-border/70 bg-muted/35 p-2.5 text-[11px] text-muted-foreground">
          <p className="font-medium text-foreground">
            托管者已将此频道设为「{activeOption.label}」
          </p>
          <p className="mt-1">{activeOption.description}</p>
        </div>
      )}
    </section>
  );
}

const auditLabels: Record<string, string> = {
  invite_created: "创建了邀请链接",
  invite_deleted: "撤销了邀请链接",
  member_revoked: "移除了成员",
  channel_created: "创建了频道",
  channel_renamed: "重命名了频道",
  channel_archived: "归档了频道",
  channel_unarchived: "恢复了频道",
  channel_collab_mode_updated: "更新了频道协作权限",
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

export interface TeamArtifactTarget {
  readonly artifact: TeamArtifactSummary;
  readonly channelId: string;
}

function ArtifactSnapshotPane({ target }: { readonly target: TeamArtifactTarget }) {
  const { artifact, channelId } = target;
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setHtml(null);
    void fetchTeamArtifactSnapshot(artifact.artifactId, "html", {
      channelId,
      signal: controller.signal,
    })
      .then((snapshot) => {
        if (!controller.signal.aborted) setHtml(snapshot.body);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) setError(getTeamErrorMessage(cause, "无法读取产物快照。"));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [artifact.artifactId, channelId]);

  async function runExport(format: string) {
    if (exporting) return;
    setExporting(true);
    try {
      await exportTeamArtifact(artifact.artifactId, format, { channelId });
      toastManager.add({
        type: "success",
        title: "导出完成",
        description: `已导出为 ${format} 格式。`,
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "导出失败",
        description: getTeamErrorMessage(cause, "产物导出失败，请稍后重试。"),
      });
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex items-center gap-2">
        <ArtifactTypeIcon artifactType={artifact.artifactType} className="size-4 text-muted-foreground" />
        <h3 className="min-w-0 flex-1 truncate text-sm font-semibold" title={artifact.title}>
          {artifact.title}
        </h3>
        {artifact.exportFormats.length > 1 ? (
          <Menu>
            <MenuTrigger
              render={
                <Button type="button" size="xs" variant="outline" disabled={exporting} />
              }
            >
              {exporting ? <Loader2Icon className="size-3 motion-safe:animate-spin" /> : <DownloadIcon className="size-3" />}
              导出
            </MenuTrigger>
            <MenuPopup align="end" side="bottom">
              {artifact.exportFormats.map((format) => (
                <MenuItem key={format} onClick={() => void runExport(format)}>
                  {format.toUpperCase()}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        ) : artifact.exportFormats.length === 1 ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={exporting}
            onClick={() => void runExport(artifact.exportFormats[0] ?? "zip")}
          >
            {exporting ? <Loader2Icon className="size-3 motion-safe:animate-spin" /> : <DownloadIcon className="size-3" />}
            导出
          </Button>
        ) : null}
      </div>
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <LockKeyholeIcon className="size-3" />
        {isArtifactCollabSupportedType(artifact.artifactType)
          ? "只读快照 · 沙箱预览"
          : "只读沙箱 · 交互页面仅支持安全快照预览"}
      </p>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {loading && !error && (
        <div className="space-y-3 py-2">
          {[1, 2, 3].map((row) => (
            <div key={row} className="h-10 rounded-lg bg-muted motion-safe:animate-skeleton" />
          ))}
        </div>
      )}
      {html !== null && !error && (
        <iframe
          title={`产物快照 ${artifact.title}`}
          sandbox=""
          srcDoc={html}
          className="min-h-0 flex-1 rounded-lg border border-border/60 bg-white"
        />
      )}
    </div>
  );
}

export type TeamDrawerMode = "members" | "settings" | "private" | "artifact";

export function TeamSideDrawer({
  mode,
  overlay,
  teamKey,
  status,
  policy,
  roster,
  channels,
  activeChannel,
  aliases,
  selfId,
  onStatus,
  onExit,
  onPolicy,
  onAlias,
  onRevoke,
  threads,
  onShare,
  onChannelUpdated,
  onClose,
  artifactTarget,
}: {
  mode: TeamDrawerMode;
  overlay: boolean;
  teamKey: string;
  status: TeamStatusResponse;
  policy: TeamPolicy;
  roster: TeamMembersView | null;
  channels: readonly TeamChannel[];
  activeChannel?: TeamChannel | undefined;
  aliases: TeamNicknames;
  selfId: string | null;
  onStatus: (status: TeamStatusResponse) => void;
  onExit: () => Promise<void>;
  onPolicy: (policy: TeamPolicy) => void;
  onAlias: (id: string, alias: string) => void;
  onRevoke: (id: string) => void;
  threads: TeamThreads;
  onShare: (channel: TeamChannel) => void;
  onChannelUpdated?: ((channel: TeamChannel) => void) | undefined;
  onClose: () => void;
  artifactTarget?: TeamArtifactTarget | null | undefined;
}) {
  const host = status.mode === "host";
  const privateMode = mode === "private";
  const artifactMode = mode === "artifact" && artifactTarget != null;
  const title = artifactMode
    ? "产物快照"
    : privateMode
      ? "私密侧栏"
      : host
        ? "管理与成员"
        : "团队信息";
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
          artifactMode && "w-[min(480px,100%)]",
          overlay && "absolute inset-y-0 right-0 z-30",
          overlay && (artifactMode ? "w-[min(520px,100%)]" : "w-[min(360px,100%)]"),
        )}
      >
        <div className="flex h-12 shrink-0 items-center justify-between px-4">
          <h2 className="text-sm font-semibold">{title}</h2>
          <Button size="icon-xs" variant="ghost" aria-label="关闭侧栏" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        {!privateMode && !artifactMode && (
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
        {artifactMode && artifactTarget ? (
          <div className="flex min-h-0 flex-1 flex-col p-4">
            <ArtifactSnapshotPane target={artifactTarget} />
          </div>
        ) : (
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
                  {activeChannel && (
                    <ChannelCollabModeSection
                      channel={activeChannel}
                      host={host}
                      onChannelUpdated={onChannelUpdated}
                    />
                  )}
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
        )}
      </aside>
    </>
  );
}
