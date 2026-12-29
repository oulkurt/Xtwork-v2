import type {
  TeamInviteCreated,
  TeamInviteRecord,
  TeamMembersView,
} from "@t3tools/shared/xtworkTeam";
import { PencilIcon, UserPlusIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import {
  createTeamHostInvite,
  fetchTeamHostInvites,
  getTeamErrorMessage,
  revokeTeamHostInvite,
  revokeTeamMember,
} from "./teamApiClient";
import { ArmedButton, TeamAvatar, TeamCopyButton, useTeamAction } from "./TeamControls";
import {
  formatTeamMessageTime,
  formatTeamRelativeTime,
  resolveTeammateDisplayName,
  type TeamNicknames,
} from "./teamViewHelpers";

function Invitations({ disabled, roster }: { disabled: boolean; roster: TeamMembersView | null }) {
  const [invites, setInvites] = useState<readonly TeamInviteRecord[]>([]);
  const [latest, setLatest] = useState<TeamInviteCreated | null>(null);
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [ttl, setTtl] = useState(168);
  const [refresh, setRefresh] = useState(0);
  const { pending, run } = useTeamAction();
  const invitesEpoch = useRef(0);
  useEffect(() => {
    const controller = new AbortController();
    const epoch = ++invitesEpoch.current;
    setError("");
    void fetchTeamHostInvites(controller.signal)
      .then(({ invites }) => {
        if (!controller.signal.aborted && epoch === invitesEpoch.current) setInvites(invites);
      })
      .catch((cause) => {
        if (!controller.signal.aborted && epoch === invitesEpoch.current)
          setError(getTeamErrorMessage(cause, "无法读取邀请。"));
      });
    return () => controller.abort();
  }, [refresh, roster]);
  return (
    <section className="space-y-3">
      <h3 className="text-sm font-semibold">邀请成员</h3>
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const created = await createTeamHostInvite({
              ...(note.trim() ? { name: note.trim() } : {}),
              ttlHours: ttl,
            });
            invitesEpoch.current++;
            setLatest(created);
            setNote("");
            setRefresh((n) => n + 1);
          });
        }}
      >
        <div className="flex items-center gap-2">
          <Input
            size="sm"
            placeholder="邀请备注（可选）"
            value={note}
            onChange={(event) => setNote(event.target.value)}
          />
          <select
            aria-label="邀请有效期"
            value={ttl}
            className="h-7 shrink-0 rounded-lg border border-input bg-background px-2 focus-visible:outline-ring"
            onChange={(event) => setTtl(Number(event.target.value))}
          >
            <option value={24}>24 小时</option>
            <option value={168}>7 天</option>
            <option value={720}>30 天</option>
          </select>
        </div>
        <Button size="sm" type="submit" disabled={disabled || pending} aria-busy={pending}>
          <UserPlusIcon />
          生成邀请链接
        </Button>
      </form>
      {latest && (
        <div className="flex items-center gap-1 rounded-lg border bg-muted/30 p-2">
          <code className="min-w-0 flex-1 select-all break-all">{latest.link}</code>
          <TeamCopyButton value={latest.link} label="复制邀请链接" />
        </div>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
          <Button size="xs" variant="ghost" onClick={() => setRefresh((n) => n + 1)}>
            重试
          </Button>
        </p>
      )}
      {invites.map((invite) => (
        <div key={invite.id} className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div className="truncate font-medium">{invite.name || "邀请链接"}</div>
            <p className="text-[11px] text-muted-foreground">
              {invite.usedBy ? "已使用" : `${formatTeamMessageTime(invite.expiresAt)} 到期`}
            </p>
          </div>
          {!invite.usedBy && (
            <ArmedButton
              label="撤销"
              onConfirm={async () => {
                await revokeTeamHostInvite(invite.id);
                invitesEpoch.current++;
                setInvites((current) => current.filter((item) => item.id !== invite.id));
                setLatest((active) => (active?.id === invite.id ? null : active));
                toastManager.add({ type: "success", title: "已撤销邀请链接" });
              }}
            />
          )}
        </div>
      ))}
    </section>
  );
}

export function TeamMembers({
  roster,
  host,
  selfId,
  aliases,
  onAlias,
  onRevoke,
  connected,
}: {
  roster: TeamMembersView | null;
  host: boolean;
  selfId: string | null;
  aliases: TeamNicknames;
  onAlias: (id: string, alias: string) => void;
  onRevoke: (id: string) => void;
  connected: boolean;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [alias, setAlias] = useState("");
  const people = roster
    ? [
        {
          ...roster.organizer,
          id: roster.organizer.memberId,
          online: connected,
          lastSeenAt: null,
          status: "active" as const,
          role: "organizer" as const,
        },
        ...roster.members.filter((person) => person.id !== roster.organizer.memberId),
      ]
    : [];
  const active = people.filter((person) => person.status === "active");
  const revoked = people.filter((person) => person.status === "revoked");
  return (
    <div className="space-y-6 text-xs">
      {host && <Invitations disabled={!connected} roster={roster} />}
      <section className="space-y-3">
        <h3 className="text-sm font-semibold">
          团队成员{" "}
          <span className="ml-1 text-xs font-normal text-muted-foreground">
            {active.filter((person) => person.online).length} 在线
          </span>
        </h3>
        {active.map((person) => {
          const { id, name, online, avatar } = person;
          const display = resolveTeammateDisplayName(id, name, aliases);
          return (
            <div key={id} className="space-y-2">
              <div className="flex items-center gap-2">
                <TeamAvatar name={display} avatarHash={avatar} />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium" title={name}>
                    {display}
                    {name !== display && <span className="text-muted-foreground">（{name}）</span>}
                    {selfId === id && "（我）"}
                  </div>
                  <div className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
                    <span
                      className={
                        online
                          ? "size-1.5 rounded-full bg-emerald-500"
                          : "size-1.5 rounded-full bg-muted-foreground/50"
                      }
                    />
                    {online ? "在线" : "离线"}
                    {person.role === "organizer"
                      ? " · 托管者"
                      : !online && person.lastSeenAt
                        ? ` · ${formatTeamRelativeTime(person.lastSeenAt)}`
                        : ""}
                  </div>
                </div>
                {id !== selfId && (
                  <Button
                    aria-label={`设置备注 ${name}`}
                    title="设置备注（仅本地可见）"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => {
                      setEditing(id);
                      setAlias(aliases[id] ?? "");
                    }}
                  >
                    <PencilIcon />
                  </Button>
                )}
                {host && person.role !== "organizer" && (
                  <ArmedButton
                    label="移除"
                    onConfirm={async () => {
                      await revokeTeamMember(id);
                      onRevoke(id);
                      toastManager.add({ type: "success", title: `已移除成员 ${name}` });
                    }}
                  />
                )}
              </div>
              {editing === id && (
                <form
                  className="space-y-1.5 rounded-lg bg-muted/45 p-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    onAlias(id, alias.trim());
                    setEditing(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      event.stopPropagation();
                      setEditing(null);
                    }
                  }}
                >
                  <label>
                    备注名 · 仅本地可见
                    <Input
                      autoFocus
                      size="sm"
                      maxLength={48}
                      value={alias}
                      placeholder="成员备注名"
                      onChange={(event) => setAlias(event.target.value)}
                    />
                  </label>
                  <div className="flex items-center gap-1">
                    <Button type="submit" size="xs">
                      保存备注
                    </Button>
                    {aliases[id] && (
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() => {
                          onAlias(id, "");
                          setEditing(null);
                        }}
                      >
                        清除备注
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      onClick={() => setEditing(null)}
                    >
                      取消
                    </Button>
                  </div>
                </form>
              )}
            </div>
          );
        })}
      </section>
      {host && revoked.length > 0 && (
        <section className="space-y-2 text-muted-foreground">
          <h3>已移除（{revoked.length}）</h3>
          {revoked.map((person) => (
            <p key={person.id} className="truncate">
              {person.name}
            </p>
          ))}
        </section>
      )}
    </div>
  );
}
