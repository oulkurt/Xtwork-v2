import type { TeamHostStatus, TeamPolicy, TeamStatusResponse } from "@t3tools/shared/xtworkTeam";
import { useState } from "react";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  disableTeamHost,
  leaveTeam,
  updateTeamHostRelay,
  updateTeamPolicy,
  updateTeamProfile,
  type TeamHostRelayUpdateInput,
} from "./teamApiClient";
import { ArmedButton, TeamCopyButton, TeamStatusBadge, useTeamAction } from "./TeamControls";
import { deriveTeamConnectionSummary, formatTopicsText, parseTopicsText } from "./teamViewHelpers";

const modes = [
  { value: "silent", label: "静默", description: "仅同步成员讨论，小瞳不会回复。" },
  { value: "on_mention", label: "仅 @小瞳", description: "提及 @小瞳 或勾选询问开关时回复。" },
  { value: "topics", label: "关键词触发", description: "提及小瞳或命中主题词时回复。" },
] as const;

type StatusChange = (status: TeamStatusResponse) => void;

function PolicyEditor({
  policy,
  onPolicy,
  host,
}: {
  policy: TeamPolicy;
  onPolicy: (policy: TeamPolicy) => void;
  host: boolean;
}) {
  const { run, pending } = useTeamAction();
  const [mode, setMode] = useState(policy.mode);
  const [topics, setTopics] = useState(formatTopicsText(policy.topics));
  const [member, setMember] = useState(String(policy.ratePerMemberPerHour ?? ""));
  const [channel, setChannel] = useState(String(policy.ratePerChannelPerHour ?? ""));
  const changes = {
    mode,
    topics: parseTopicsText(topics),
    ratePerMemberPerHour: Number(member) || null,
    ratePerChannelPerHour: Number(channel) || null,
  };
  const dirty =
    mode !== policy.mode ||
    changes.ratePerMemberPerHour !== policy.ratePerMemberPerHour ||
    changes.ratePerChannelPerHour !== policy.ratePerChannelPerHour ||
    formatTopicsText(changes.topics) !== formatTopicsText(policy.topics);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (host && dirty)
          void run(async () => {
            onPolicy((await updateTeamPolicy(changes)).policy);
            toastManager.add({ type: "success", title: "团队 AI 策略已保存" });
          });
      }}
    >
      <h3 className="text-sm font-semibold">团队 AI 策略</h3>
      <fieldset disabled={!host || pending} className="space-y-2">
        {modes.map((item) => (
          <label key={item.value} className="flex items-start gap-2 py-1">
            <input
              type="radio"
              name="team-policy"
              className="mt-0.5 accent-primary"
              checked={item.value === mode}
              onChange={() => setMode(item.value)}
            />
            <span>
              {item.label}
              <span className="mt-0.5 block text-muted-foreground">{item.description}</span>
            </span>
          </label>
        ))}
        {mode === "topics" && (
          <Input
            aria-label="主题词"
            placeholder="多个主题词用逗号分隔"
            value={topics}
            onChange={(event) => setTopics(event.target.value)}
          />
        )}
        <div className="grid grid-cols-2 gap-2 pt-1">
          <label>
            每人每小时
            <Input
              type="number"
              min={0}
              max={1000}
              placeholder="不限"
              value={member}
              onChange={(event) => setMember(event.target.value)}
            />
          </label>
          <label>
            每频道每小时
            <Input
              type="number"
              min={0}
              max={1000}
              placeholder="不限"
              value={channel}
              onChange={(event) => setChannel(event.target.value)}
            />
          </label>
        </div>
        {host && (
          <Button size="sm" type="submit" disabled={!dirty || pending}>
            保存策略
          </Button>
        )}
      </fieldset>
    </form>
  );
}

function Address({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-center gap-1 rounded-lg bg-muted/50 px-2 py-1">
      <code className="min-w-0 flex-1 truncate" title={value}>
        {value}
      </code>
      <TeamCopyButton value={value} label={`复制${label}`} />
    </div>
  );
}

function RelayEditor({ host, onStatus }: { host: TeamHostStatus; onStatus: StatusChange }) {
  const { relay } = host;
  const [url, setUrl] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [rotate, setRotate] = useState(false);
  const { run, pending } = useTeamAction();
  const serverUrl = (url ?? relay.serverUrl).trim();
  const dirty = Boolean(serverUrl && (serverUrl !== relay.serverUrl || token.trim() || rotate));

  function update(input: TeamHostRelayUpdateInput, title: string) {
    void run(async () => {
      const next = await updateTeamHostRelay(input);
      onStatus(next);
      if (input.serverUrl) {
        setUrl(null);
        setToken("");
      }
      if (input.regenerateCode) setRotate(false);
      toastManager.add({ type: "success", title });
    });
  }

  return (
    <section className="space-y-3">
      <div className="flex items-center justify-between">
        <h3 className="text-sm font-semibold">启用公网中继</h3>
        <Switch
          aria-label="启用公网中继"
          checked={relay.enabled}
          disabled={pending}
          onCheckedChange={(enabled) =>
            update({ enabled }, enabled ? "已启用公网中继" : "已关闭公网中继")
          }
        />
      </div>
      {relay.legacyRelayCode && (
        <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-amber-800 dark:text-amber-200">
          <p>正在使用旧版中继地址。升级后请重新发送邀请链接。</p>
          <Button
            size="xs"
            variant="outline"
            disabled={pending}
            onClick={() => update({ regenerateCode: true }, "中继地址已升级")}
          >
            升级中继地址
          </Button>
        </div>
      )}
      {relay.lastError && relay.enabled && (
        <p className="break-all text-destructive">{relay.lastError}</p>
      )}
      {relay.publicUrl && <Address value={relay.publicUrl} label="中继地址" />}
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!dirty) return;
          update(
            {
              serverUrl,
              ...(token.trim() ? { relayToken: token.trim() } : {}),
              ...(rotate ? { regenerateCode: true } : {}),
            },
            "中继连接配置已更新",
          );
        }}
      >
        <fieldset disabled={pending} className="space-y-2">
          <label className="block">
            中继服务器
            <Input
              type="url"
              required
              font="mono"
              value={url ?? relay.serverUrl}
              onChange={(event) => setUrl(event.target.value)}
            />
          </label>
          <label className="block">
            中继令牌
            <Input
              type="password"
              autoComplete="new-password"
              placeholder={relay.hasToken ? "已设置，留空保持不变" : "可选"}
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </label>
          {!relay.legacyRelayCode && (
            <label className="flex items-center gap-2 py-1">
              <Checkbox checked={rotate} onCheckedChange={setRotate} />
              重新生成中继地址，旧地址将失效
            </label>
          )}
          <Button size="sm" variant="outline" type="submit" disabled={!dirty || pending}>
            更新中继配置
          </Button>
        </fieldset>
      </form>
    </section>
  );
}

function ProfileEditor({
  name,
  onStatus,
  disabled,
}: {
  name: string;
  onStatus: StatusChange;
  disabled: boolean;
}) {
  const [input, setInput] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const { run, pending } = useTeamAction();
  const next = (input ?? name).trim();
  const dirty = Boolean(next && (next !== name || email.trim()));
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty && !disabled)
          void run(async () => {
            const status = await updateTeamProfile({
              name: next,
              ...(email.trim() ? { email: email.trim() } : {}),
            });
            onStatus(status);
            setInput(null);
            setEmail("");
            toastManager.add({ type: "success", title: "个人资料已更新" });
          });
      }}
    >
      <h3 className="text-sm font-semibold">个人资料</h3>
      <fieldset className="space-y-2" disabled={disabled || pending}>
        <Input
          aria-label="昵称"
          placeholder="昵称"
          value={input ?? name}
          onChange={(event) => setInput(event.target.value)}
        />
        <Input
          aria-label="头像邮箱"
          type="email"
          placeholder="头像邮箱（可选，仅本机保存）"
          value={email}
          onChange={(event) => setEmail(event.target.value)}
        />
        <Button size="sm" type="submit" variant="outline" disabled={!dirty || pending || disabled}>
          保存资料
        </Button>
      </fieldset>
    </form>
  );
}

export function TeamSettings({
  status,
  policy,
  onStatus,
  onPolicy,
}: {
  status: TeamStatusResponse;
  policy: TeamPolicy;
  onStatus: StatusChange;
  onPolicy: (policy: TeamPolicy) => void;
}) {
  const { host, client } = status;
  const connection = deriveTeamConnectionSummary(status);
  return (
    <div className="space-y-6 text-xs leading-relaxed">
      <section className="space-y-2">
        <h3 className="text-sm font-semibold">连接状态</h3>
        <div className="flex flex-wrap gap-2">
          <TeamStatusBadge pill={connection.primary} />
          {connection.secondary && <TeamStatusBadge pill={connection.secondary} />}
        </div>
        {host?.hostError && (
          <p role="alert" className="rounded-lg bg-destructive/10 p-2 break-words text-destructive">
            宿主启动失败，{host.hostError}
          </p>
        )}
        {host?.lanUrls.map((url) => (
          <Address key={url} value={url} label="局域网地址" />
        ))}
        {client?.activeUrl && <Address value={client.activeUrl} label="宿主地址" />}
      </section>
      <PolicyEditor
        key={JSON.stringify(policy)}
        policy={policy}
        host={Boolean(host)}
        onPolicy={onPolicy}
      />
      {host && <RelayEditor host={host} onStatus={onStatus} />}
      <ProfileEditor
        name={host?.hostName ?? client?.name ?? ""}
        onStatus={onStatus}
        disabled={!host && connection.readOnly}
      />
      <div className="border-t pt-3">
        <ArmedButton
          label={host ? "停止托管" : "退出团队"}
          onConfirm={async () => onStatus(await (host ? disableTeamHost() : leaveTeam()))}
        />
      </div>
    </div>
  );
}
