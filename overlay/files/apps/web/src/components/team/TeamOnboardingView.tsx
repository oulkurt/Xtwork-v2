import {
  DEFAULT_TEAM_HOST_PORT,
  DEFAULT_TEAM_RELAY_URL,
  parseTeamInviteLink,
  type TeamStatusResponse,
} from "@t3tools/shared/xtworkTeam";
import {
  AlertCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GlobeIcon,
  Loader2Icon,
  UsersIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { isElectron } from "../../env";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { enableTeamHost, getTeamErrorMessage, joinTeam } from "./teamApiClient";
import { formatRelayHost } from "./teamViewHelpers";

type OnboardingTab = "host" | "join";

export function TeamOnboardingView({
  initialInviteLink,
  joinInitially,
  onConnect,
  onCancel,
}: {
  initialInviteLink: string | undefined;
  joinInitially: boolean;
  onCancel: (() => void) | undefined;
  onConnect: (connect: () => Promise<TeamStatusResponse>) => Promise<void>;
}) {
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  const [onboardingTab, setOnboardingTab] = useState<OnboardingTab>(
    initialInviteLink || joinInitially ? "join" : "host",
  );
  const [hostNameInput, setHostNameInput] = useState("");
  const [teamNameInput, setTeamNameInput] = useState("");
  const [hostEmailInput, setHostEmailInput] = useState("");
  const [hostRelayEnabled, setHostRelayEnabled] = useState(true);
  const [hostRelayAdvancedOpen, setHostRelayAdvancedOpen] = useState(false);
  const [hostRelayUrlInput, setHostRelayUrlInput] = useState(DEFAULT_TEAM_RELAY_URL);
  const [hostRelayTokenInput, setHostRelayTokenInput] = useState("");
  const [hostPortInput, setHostPortInput] = useState(String(DEFAULT_TEAM_HOST_PORT));
  const [enablingHost, setEnablingHost] = useState(false);

  const [joinInviteInput, setJoinInviteInput] = useState(initialInviteLink ?? "");
  const [joinNameInput, setJoinNameInput] = useState("");
  const [joinEmailInput, setJoinEmailInput] = useState("");
  const [joiningTeam, setJoiningTeam] = useState(false);

  const parsedOnboardingInvite = parseTeamInviteLink(joinInviteInput);
  const joinName = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (initialInviteLink) joinName.current?.focus();
  }, [initialInviteLink]);
  function selectTab(index: number) {
    setOnboardingTab(index === 0 ? "host" : "join");
    setBannerNotice(null);
  }
  async function handleEnableHost(event: FormEvent) {
    event.preventDefault();
    const hostName = hostNameInput.trim();
    if (!hostName) {
      setBannerNotice("请先输入你的昵称。");
      return;
    }
    const parsedPort = Number.parseInt(hostPortInput.trim(), 10);
    const validPort =
      Number.isInteger(parsedPort) && parsedPort >= 1024 && parsedPort <= 65535
        ? parsedPort
        : DEFAULT_TEAM_HOST_PORT;

    setEnablingHost(true);
    setBannerNotice(null);
    try {
      await onConnect(() =>
        enableTeamHost({
          port: validPort,
          hostName,
          ...(teamNameInput.trim() ? { teamName: teamNameInput.trim() } : {}),
          ...(hostEmailInput.trim() ? { email: hostEmailInput.trim() } : {}),
          relayEnabled: hostRelayEnabled,
          ...(hostRelayUrlInput.trim() ? { relayUrl: hostRelayUrlInput.trim() } : {}),
          ...(hostRelayTokenInput.trim() ? { relayToken: hostRelayTokenInput.trim() } : {}),
        }),
      );
    } catch (error: unknown) {
      setBannerNotice(getTeamErrorMessage(error, "启动团队托管失败，请检查端口或中继配置。"));
    } finally {
      setEnablingHost(false);
    }
  }
  async function handleJoinTeam(event: FormEvent) {
    event.preventDefault();
    const inviteLink = joinInviteInput.trim();
    const name = joinNameInput.trim();
    if (!inviteLink) {
      setBannerNotice("请粘贴团队邀请链接。");
      return;
    }
    if (!name) {
      setBannerNotice("请输入你在团队中显示的昵称。");
      return;
    }
    setJoiningTeam(true);
    setBannerNotice(null);
    try {
      await onConnect(() =>
        joinTeam({
          inviteLink,
          name,
          ...(joinEmailInput.trim() ? { email: joinEmailInput.trim() } : {}),
        }),
      );
    } catch (error: unknown) {
      setBannerNotice(
        getTeamErrorMessage(error, "加入团队失败，请检查邀请链接是否有效或宿主是否在线。"),
      );
    } finally {
      setJoiningTeam(false);
    }
  }
  return (
    <div
      className="xtwork-team-root flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background text-foreground"
      data-testid="xtwork-team-onboarding"
    >
      <WorkspacePageHeader
        electron={isElectron}
        className="border-b border-border/60 bg-background"
      >
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <UsersIcon className="size-4 text-muted-foreground" />
          <span>团队</span>
        </div>
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            取消重新加入
          </Button>
        )}
      </WorkspacePageHeader>

      <div className="xtwork-team-scroll flex min-h-0 flex-1 items-start justify-center overflow-y-auto px-6 py-8 sm:py-12">
        <div className="w-full max-w-[500px] space-y-6">
          <header className="space-y-2">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">团队</h1>
            <p className="text-sm leading-relaxed text-muted-foreground">
              和队友在频道里讨论，也可以邀请小瞳参与。只有主动共享的对话才会对团队可见。
            </p>
          </header>

          {bannerNotice ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs leading-relaxed text-destructive"
            >
              <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" />
              <span className="flex-1">{bannerNotice}</span>
              <button
                aria-label="关闭提示"
                className="shrink-0 opacity-70 hover:opacity-100"
                onClick={() => setBannerNotice(null)}
                type="button"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          ) : null}

          <div className="rounded-2xl border border-border/75 bg-card p-6">
            <div
              aria-label="团队配置方式"
              className="grid grid-cols-2 gap-1 rounded-xl bg-muted/70 p-1"
              role="tablist"
            >
              {(["host", "join"] as const).map((tab, index) => (
                <button
                  key={tab}
                  aria-selected={onboardingTab === tab}
                  className="cursor-pointer rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-selected:bg-background aria-selected:text-foreground motion-reduce:transition-none"
                  onClick={() => selectTab(index)}
                  onKeyDown={(event) =>
                    handleRovingKeyDown(event, index, 2, selectTab, "horizontal")
                  }
                  role="tab"
                  tabIndex={onboardingTab === tab ? 0 : -1}
                  type="button"
                >
                  {tab === "host" ? "托管团队" : "通过链接加入"}
                </button>
              ))}
            </div>

            {onboardingTab === "host" ? (
              <form className="mt-6 space-y-4" onSubmit={handleEnableHost}>
                <div className="space-y-2">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="team-host-name"
                  >
                    昵称
                  </label>
                  <Input
                    id="team-host-name"
                    onChange={(event) => setHostNameInput(event.target.value)}
                    placeholder="你在频道里显示的名字"
                    value={hostNameInput}
                  />
                </div>

                <div className="space-y-2">
                  <label className="block text-xs font-medium text-foreground" htmlFor="team-name">
                    团队名称
                  </label>
                  <Input
                    id="team-name"
                    onChange={(event) => setTeamNameInput(event.target.value)}
                    placeholder="例如：产品研发组（可选）"
                    value={teamNameInput}
                  />
                </div>

                <div className="space-y-2">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="team-host-email"
                  >
                    邮箱（可选）
                  </label>
                  <Input
                    id="team-host-email"
                    onChange={(event) => setHostEmailInput(event.target.value)}
                    placeholder="邮箱，用于 Gravatar 头像，只保存在这台电脑上"
                    type="email"
                    value={hostEmailInput}
                  />
                </div>

                <div className="rounded-xl border border-border/70 bg-muted/25 p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2 text-xs font-medium text-foreground">
                        <GlobeIcon className="size-3.5 text-muted-foreground" />
                        <span>启用中继连接</span>
                      </div>
                      <p className="text-[11.5px] leading-relaxed text-muted-foreground">
                        默认通过 {formatRelayHost(hostRelayUrlInput)} 中转，同局域网时仍优先直连。
                      </p>
                    </div>
                    <Switch
                      checked={hostRelayEnabled}
                      onCheckedChange={(checked) => setHostRelayEnabled(checked)}
                    />
                  </div>

                  <button
                    className="mt-3 inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-muted-foreground hover:text-foreground"
                    onClick={() => setHostRelayAdvancedOpen((prev) => !prev)}
                    type="button"
                  >
                    {hostRelayAdvancedOpen ? (
                      <ChevronDownIcon className="size-3.5" />
                    ) : (
                      <ChevronRightIcon className="size-3.5" />
                    )}
                    自定义中继地址与端口
                  </button>

                  {hostRelayAdvancedOpen ? (
                    <div className="mt-3 space-y-3 border-t border-border/60 pt-3">
                      <div className="space-y-1">
                        <label
                          className="block text-[11.5px] font-medium text-muted-foreground"
                          htmlFor="team-host-relay-url"
                        >
                          中继服务地址
                        </label>
                        <Input
                          disabled={!hostRelayEnabled}
                          font="mono"
                          id="team-host-relay-url"
                          onChange={(event) => setHostRelayUrlInput(event.target.value)}
                          placeholder={DEFAULT_TEAM_RELAY_URL}
                          size="sm"
                          value={hostRelayUrlInput}
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          className="block text-[11.5px] font-medium text-muted-foreground"
                          htmlFor="team-host-relay-token"
                        >
                          访问密钥（可选）
                        </label>
                        <Input
                          disabled={!hostRelayEnabled}
                          font="mono"
                          id="team-host-relay-token"
                          onChange={(event) => setHostRelayTokenInput(event.target.value)}
                          placeholder="自建私有中继时填写"
                          size="sm"
                          type="password"
                          value={hostRelayTokenInput}
                        />
                      </div>
                      <div className="space-y-1">
                        <label
                          className="block text-[11.5px] font-medium text-muted-foreground"
                          htmlFor="team-host-port"
                        >
                          局域网监听端口
                        </label>
                        <Input
                          font="mono"
                          id="team-host-port"
                          onChange={(event) => setHostPortInput(event.target.value)}
                          placeholder={String(DEFAULT_TEAM_HOST_PORT)}
                          size="sm"
                          type="number"
                          value={hostPortInput}
                        />
                      </div>
                    </div>
                  ) : null}
                </div>

                <div className="space-y-2 pt-2">
                  <Button className="w-full" disabled={enablingHost} type="submit">
                    {enablingHost ? (
                      <>
                        <Loader2Icon className="size-4 motion-safe:animate-spin" />
                        正在启动托管...
                      </>
                    ) : (
                      "开始托管"
                    )}
                  </Button>
                  <p className="text-center text-xs text-muted-foreground">之后即可邀请成员。</p>
                </div>
              </form>
            ) : (
              <form className="mt-6 space-y-4" onSubmit={handleJoinTeam}>
                <div className="space-y-2">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="team-invite-link"
                  >
                    邀请链接
                  </label>
                  <Input
                    font="mono"
                    id="team-invite-link"
                    onChange={(event) => setJoinInviteInput(event.target.value)}
                    placeholder="粘贴托管者发送的邀请链接"
                    value={joinInviteInput}
                  />
                  {joinInviteInput.trim().length > 0 ? (
                    parsedOnboardingInvite ? (
                      <p className="text-[11.5px] text-emerald-700 dark:text-emerald-400">
                        已识别邀请码 · 检测到 {parsedOnboardingInvite.urls.length} 个候选连接地址
                      </p>
                    ) : (
                      <p className="text-[11.5px] text-amber-700 dark:text-amber-400">
                        未识别出标准邀请格式，仍可尝试提交或检查链接是否完整。
                      </p>
                    )
                  ) : null}
                </div>

                <div className="space-y-2">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="team-join-name"
                  >
                    昵称
                  </label>
                  <Input
                    ref={joinName}
                    id="team-join-name"
                    onChange={(event) => setJoinNameInput(event.target.value)}
                    placeholder="你在团队频道中显示的名字"
                    value={joinNameInput}
                  />
                </div>

                <div className="space-y-2">
                  <label
                    className="block text-xs font-medium text-foreground"
                    htmlFor="team-join-email"
                  >
                    邮箱（可选）
                  </label>
                  <Input
                    id="team-join-email"
                    onChange={(event) => setJoinEmailInput(event.target.value)}
                    placeholder="邮箱，用于 Gravatar 头像，只保存在这台电脑上"
                    type="email"
                    value={joinEmailInput}
                  />
                  <p className="text-[11px] text-muted-foreground">
                    仅在本地计算头像哈希，原始邮箱不会上传给团队宿主。
                  </p>
                </div>

                <div className="pt-2">
                  <Button className="w-full" disabled={joiningTeam} type="submit">
                    {joiningTeam ? (
                      <>
                        <Loader2Icon className="size-4 motion-safe:animate-spin" />
                        正在连接团队...
                      </>
                    ) : (
                      "加入团队"
                    )}
                  </Button>
                </div>
              </form>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
