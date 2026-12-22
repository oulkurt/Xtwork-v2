import { Link } from "@tanstack/react-router";
import { useLocale } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  HardDriveIcon,
  HistoryIcon,
  InfoIcon,
  ShieldCheckIcon,
  Trash2Icon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { PRIVACY_POLICY_URL } from "../../legalLinks";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import "../xtwork/xtworkMotion.css";

type PrivacySettingsRoute =
  | "/settings/about"
  | "/settings/general"
  | "/settings/channels"
  | "/settings/voice"
  | "/settings/feedback"
  | "/settings/maintenance";

interface PrivacyItem {
  readonly title: string;
  readonly body: string;
  readonly action?: {
    readonly to: PrivacySettingsRoute;
    readonly hash?: string;
    readonly label: string;
  };
}

interface PrivacyCopy {
  readonly pageTitle: string;
  readonly offlineTag: string;
  readonly backLabel: string;
  readonly intro: string;
  readonly localTitle: string;
  readonly localItems: ReadonlyArray<PrivacyItem>;
  readonly networkTitle: string;
  readonly networkItems: ReadonlyArray<PrivacyItem>;
  readonly legacyTitle: string;
  readonly legacyActionLabel: string;
  readonly legacyItems: ReadonlyArray<PrivacyItem>;
  readonly controlTitle: string;
  readonly controlItems: ReadonlyArray<PrivacyItem>;
  readonly detailsTitle: string;
  readonly pathsToggle: string;
  readonly pathsList: ReadonlyArray<string>;
  readonly scopeToggle: string;
  readonly scopeLines: ReadonlyArray<string>;
  readonly readmeTitle: string;
  readonly readmeDescription: string;
  readonly readmeButton: string;
}

const ZH_COPY: PrivacyCopy = {
  pageTitle: "数据与隐私",
  offlineTag: "离线可读",
  backLabel: "返回关于",
  intro: "了解你的对话、草稿和文件保存在哪里、什么时候会发往外部服务，以及如何控制或删除。",
  localTitle: "保存在本机的内容",
  localItems: [
    {
      title: "对话、附件与偏好设置",
      body: "默认保存在当前设备的应用数据目录中，断网也能查看历史记录。桌面端已关闭内置匿名遥测与使用统计。",
    },
    {
      title: "未发送的草稿",
      body: "你在输入框里手动输入或粘贴的未发送文字、待发附件和对话模型选择保存在当前设备本机，便于在当前设备的不同启动之间保留草稿；未点击发送前不会发给模型。如果你通过语音输入且开启了「官方语音润色」（默认开启，且已登录公司渠道），本机转写后的文本会在填入输入框时发往公司渠道润色。",
    },
    {
      title: "密钥与登录凭据",
      body: "企业微信凭据、个人渠道 API Key、OAuth 令牌和远程连接凭据交由系统凭据库（如 macOS 钥匙串、Windows 凭据保护、Linux 密钥环）保存，不写入明文配置文件。",
    },
  ],
  networkTitle: "什么时候会发出去",
  networkItems: [
    {
      title: "向模型发送消息",
      body: "发消息时，当前对话允许范围内的文字和附件会发给你为该对话选定的模型渠道：使用公司渠道时发往公司模型服务；使用个人渠道或外部编程智能体时，直连你配置的服务商。",
    },
    {
      title: "企业微信登录与后台刷新",
      body: "点击企业微信或小瞳工牌登录后，会验证你的身份资料（姓名、账号与邮箱范围）并核验公司模型权限；登录成功不代表账号一定拥有可用模型。已登录的公司渠道或 OAuth 订阅渠道在启动、切换或令牌临近过期时，可能在后台自动刷新模型列表或续期令牌。",
    },
    {
      title: "意见箱与可选诊断包",
      body: "打开「设置 → 意见箱」加载列表、刷新、查看详情、提交反馈、回复或签收时，会向反馈服务发送本机随机生成的安装标识，用于识别「我的反馈」、限流和校验签收权限；提交的正文、昵称和截图会公开展示。诊断附件默认关闭，只有在你主动开启并可预览脱敏内容后才会上传，私有暂存并标注 30 天保留期。",
    },
    {
      title: "其他已开启或触发的联网能力",
      body: "离线语音转写在本机运行，首次下载模型会访问模型镜像；「官方语音润色」默认开启，仅在已登录公司渠道且联网时，将本机转写文本在填入输入框前发往公司渠道润色（未登录、断网或关闭润色时仅留在本机，不会回退到个人模型）。启用远程 IM、团队频道（局域网优先，跨网可经无状态中继）、外部 MCP 服务或检查版本更新时，会在启用期间或检查时与对应服务连接。",
    },
  ],
  legacyTitle: "旧版记录导入与续聊",
  legacyActionLabel: "前往旧版导入",
  legacyItems: [
    {
      title: "只在你主动点击后读取",
      body: "启动软件或打开设置不会自动扫描旧版目录。只有你点击检测或选择备份并确认预览后，才会把选中的对话和会话内附件复制到本机「无项目工作区」（默认需批准执行），不迁移旧版密钥、登录态和目录权限；日程与笔记库可在「设置 → 插件」另行导入。",
    },
    {
      title: "本地回看与续聊边界",
      body: "导入和查阅旧记录全程留在本机，未配置模型也能直接看。只有当你主动在旧对话里续聊（或派生、自动起标题、让模型检索）时，才会把分隔线和「新话题」之后允许范围内的历史发往所选模型渠道；分隔线之前的旧消息与无法确认边界的历史不会发给模型。不想带上任何旧记录时，开启「新话题」或新建对话即可。",
    },
  ],
  controlTitle: "如何控制与删除",
  controlItems: [
    {
      title: "清空未发送草稿",
      body: "直接在输入框中删掉文字并移除待发附件，或删除该草稿对话即可，无需清理整个应用数据。",
    },
    {
      title: "删除对话记录",
      body: "在左侧会话列表中删除单条不需要的对话。",
    },
    {
      title: "退出企业微信或删除个人渠道",
      body: "退出登录或删除渠道时，会先核验清除系统凭据库中对应的密钥和令牌。",
      action: {
        to: "/settings/channels",
        label: "管理模型渠道",
      },
    },
    {
      title: "关闭官方语音润色",
      body: "官方语音润色默认开启；在语音设置中关闭后，本机语音转写结果直接填入输入框，不再发往公司渠道。",
      action: {
        to: "/settings/voice",
        label: "语音设置",
      },
    },
    {
      title: "管理意见箱昵称与反馈记录",
      body: "可随时修改显示昵称；若需重置本机安装标识，或申请删除已公开提交的反馈、截图与未到期诊断包，可展开下方详情查看方式。",
      action: {
        to: "/settings/feedback",
        label: "打开意见箱",
      },
    },
    {
      title: "清理日志与临时产物",
      body: "通过维护清理删除本机运行日志与浏览器临时文件。",
      action: {
        to: "/settings/maintenance",
        label: "前往维护",
      },
    },
  ],
  detailsTitle: "技术细节与说明范围",
  pathsToggle: "查看本机存储路径、服务地址与彻底清理方式",
  pathsList: [
    "应用数据目录（<dataDir>）：macOS ~/Library/Application Support/Xtwork-v2 · Windows %AppData%\\Xtwork-v2 · Linux ~/.config/Xtwork-v2（可通过 XTWORK_DATA_DIR 自定义）",
    "本机数据库与附件：<dataDir>/userdata/statev2.sqlite、<dataDir>/userdata/attachments/",
    "设置、日志与脱敏渠道元数据：<dataDir>/userdata/settings.json、<dataDir>/userdata/logs/、<dataDir>/backend.log、<dataDir>/channels/channels.json",
    "意见箱本机档案（含随机 installId 与本地缓存）：<dataDir>/userdata/feedback-profile.json（退出应用后删除此文件可重置本机安装标识）",
    "系统凭据库命名空间：app.xtwork.model-channels、app.xtwork.im-bridge",
    "相关服务地址：公司认证与模型网关 https://llm-api.sci-it.com · 反馈中转 https://feedback.skykale.cn（公开反馈库 oulkurt/Xtwork-v2-feedback）· 团队无状态中继 https://relay.skykale.cn · 语音模型镜像 hf-mirror.com / huggingface.co",
    "删除已公开反馈或诊断包：附反馈编号或诊断 ID 通过项目问题入口联系维护者处理；若卸载前需彻底清除全部本机资料，请先退出应用再删除 <dataDir> 并按需清理系统凭据库对应条目。",
  ],
  scopeToggle: "查看说明范围与限制",
  scopeLines: [
    "本页仅说明客户端当前实现的数据流向与控制方式，不构成法律意见。",
    "数据一旦经由你使用的功能发往外部服务（如个人模型服务商、企业网关、GitHub、Cloudflare 中转与存储、IM 平台或外部 MCP 服务器），其留存与处理遵循对应服务方条款，删除本机文件不会撤回已发送的数据。",
    "诊断包自动脱敏按尽力原则处理，无法保证覆盖所有自定义敏感文本，上传前请务必检查预览内容。",
  ],
  readmeTitle: "在线文档（README）",
  readmeDescription: "联网时也可查看仓库 README 中的同步说明；断网时直接阅读本页即可。",
  readmeButton: "打开 README",
};

const EN_COPY: PrivacyCopy = {
  pageTitle: "Data & Privacy",
  offlineTag: "Available offline",
  backLabel: "Back to About",
  intro:
    "See where your chats, drafts, and files stay, when data leaves this computer, and how to control or delete it.",
  localTitle: "What stays on your computer",
  localItems: [
    {
      title: "Chats, attachments, and preferences",
      body: "Stored in this device's application data folder so you can read history offline. Built-in anonymous telemetry and usage analytics are turned off on desktop.",
    },
    {
      title: "Unsent drafts",
      body: "Typed or pasted unsent text, pending attachments, and thread model picks stay on this device across launches and are not sent to a model before you click Send. If you use voice dictation while signed into the company channel with Official voice polishing enabled (on by default), the local transcript is sent to the company channel for polishing as it fills the composer.",
    },
    {
      title: "Keys and sign-in credentials",
      body: "WeCom tokens, personal API keys, OAuth tokens, and Remote IM credentials are saved in your OS credential store (macOS Keychain, Windows DPAPI, Linux Secret Service) rather than plaintext config files.",
    },
  ],
  networkTitle: "When data leaves this computer",
  networkItems: [
    {
      title: "Sending messages to a model",
      body: "When you send a message, permitted text and attachments for that thread go to the channel you selected: the company gateway for the company channel, or directly to your configured provider for personal channels and external coding agents.",
    },
    {
      title: "WeCom sign-in and background refreshes",
      body: "Signing in via WeCom or Company Badge verifies your profile (name, username, email scope) and checks company model permissions; signing in does not guarantee model access. Signed-in company or OAuth channels may refresh model lists or renew tokens in the background on startup, switch, or expiry.",
    },
    {
      title: "Feedback board and optional diagnostics",
      body: "Opening Settings → Feedback, refreshing, viewing an item, posting, replying, or signing off sends a locally generated random install ID to the feedback relay (used to mark your posts, rate-limit, and verify sign-off). Submitted posts, nicknames, and screenshots are public. Diagnostic attachments are off by default, previewable before upload, and stored privately with a 30-day retention tag.",
    },
    {
      title: "Other enabled or triggered network features",
      body: "Offline voice transcription runs on-device; first-time model downloads use configured mirrors. Official voice polishing is enabled by default and, only when signed into the company channel and online, sends the local transcript to the company channel before filling the composer (when offline, signed out, or turned off, transcripts stay on-device and never fall back to personal models). Remote IM, Team Channels (LAN-first with optional stateless relay), external MCP servers, and app update checks connect while enabled or when triggered.",
    },
  ],
  legacyTitle: "Legacy import and continuing chats",
  legacyActionLabel: "Open legacy import",
  legacyItems: [
    {
      title: "Read only when you ask",
      body: "Opening the app or Settings never scans legacy folders automatically. Only after you click Detect or choose a backup and confirm the preview are selected chats and session attachments copied into your local No-project workspace (in approval-required mode). Legacy keys, logins, and folder permissions are not migrated; calendars and vaults are imported separately in Settings → Plugins.",
    },
    {
      title: "Local viewing vs. continuation boundaries",
      body: "Importing and reading work locally without a model. Only when you send a new message (or fork, generate a title, or let a model search) is permitted history after dividers and /clear boundaries sent to the selected channel. History before dividers or with unverifiable boundaries is blocked from models; start a new topic or chat to exclude all legacy context.",
    },
  ],
  controlTitle: "How to control and delete your data",
  controlItems: [
    {
      title: "Clear an unsent draft",
      body: "Delete the text and remove attached files directly in the composer, or delete that draft thread—you do not need to wipe your whole app data folder.",
    },
    {
      title: "Delete conversations",
      body: "Delete individual threads directly from the sidebar.",
    },
    {
      title: "Sign out of WeCom or remove personal channels",
      body: "Signing out or deleting a channel runs read-back verified deletion from your OS credential store.",
      action: {
        to: "/settings/channels",
        label: "Manage channels",
      },
    },
    {
      title: "Turn off official voice polishing",
      body: "Official voice polishing is enabled by default. Turn it off in Voice settings so local transcripts go straight into the composer without leaving your device.",
      action: {
        to: "/settings/voice",
        label: "Voice settings",
      },
    },
    {
      title: "Manage feedback nickname and submissions",
      body: "Edit your nickname anytime in Feedback settings. Expand Technical details below to reset your local install ID or request removal of public posts or unexpired diagnostics.",
      action: {
        to: "/settings/feedback",
        label: "Open Feedback",
      },
    },
    {
      title: "Clean up logs and temporary files",
      body: "Remove local logs and browser captures from Maintenance settings.",
      action: {
        to: "/settings/maintenance",
        label: "Open Maintenance",
      },
    },
  ],
  detailsTitle: "Technical details and scope",
  pathsToggle: "View local paths, endpoints, and full removal steps",
  pathsList: [
    "App data folder (<dataDir>): macOS ~/Library/Application Support/Xtwork-v2 · Windows %AppData%\\Xtwork-v2 · Linux ~/.config/Xtwork-v2 (or XTWORK_DATA_DIR)",
    "Local database and attachments: <dataDir>/userdata/statev2.sqlite, <dataDir>/userdata/attachments/",
    "Settings, logs, and redacted channel metadata: <dataDir>/userdata/settings.json, <dataDir>/userdata/logs/, <dataDir>/backend.log, <dataDir>/channels/channels.json",
    "Feedback profile (random installId and local cache): <dataDir>/userdata/feedback-profile.json (quit the app and delete this file to reset installId)",
    "OS credential namespaces: app.xtwork.model-channels, app.xtwork.im-bridge",
    "Service endpoints: Company auth/API https://llm-api.sci-it.com · Feedback relay https://feedback.skykale.cn (public board oulkurt/Xtwork-v2-feedback) · Stateless team relay https://relay.skykale.cn · Voice mirrors hf-mirror.com / huggingface.co",
    "Remote feedback removal or full local wipe: contact maintainers with the issue number or diagnostic ID to request removal of public posts/diagnostics; to wipe all local app data before uninstalling, quit the app, delete <dataDir>, and optionally remove the OS credential store entries.",
  ],
  scopeToggle: "View scope and limitations",
  scopeLines: [
    "This page summarizes observed client behavior and does not constitute legal advice.",
    "Once data is sent to external services (personal model providers, company gateway, GitHub, Cloudflare relay/storage, IM platforms, or external MCP servers), retention and processing follow those providers' policies and cannot be recalled by deleting local files.",
    "Automated diagnostic redaction is best-effort and may miss custom sensitive text; review the preview before uploading.",
  ],
  readmeTitle: "Online documentation (README)",
  readmeDescription:
    "When online, you can also view the matching README section. Everything here is already available offline.",
  readmeButton: "Open README",
};

function useIsZh(localeOverride?: string): boolean {
  const gtLocale = useLocale();
  const normalized = (localeOverride ?? gtLocale ?? "").trim().toLowerCase();
  if (normalized.length === 0) return true;
  return normalized.startsWith("zh");
}

function ExpandableDetailList({
  label,
  items,
  mono = false,
}: {
  readonly label: string;
  readonly items: ReadonlyArray<string>;
  readonly mono?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <div>
        <CollapsibleTrigger className="group flex min-h-10 w-full min-w-0 items-center gap-2 px-3 py-2.5 text-left text-xs font-medium text-foreground hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform duration-200 group-data-panel-open:rotate-90"
          />
          <span className="min-w-0 flex-1 break-words">{label}</span>
        </CollapsibleTrigger>
        <CollapsiblePanel>
          {open ? (
            <ul
              className={
                mono
                  ? "space-y-2 px-3 pt-1 pb-3.5 font-mono text-[11.5px] leading-relaxed text-muted-foreground sm:px-9"
                  : "space-y-2 px-3 pt-1 pb-3.5 text-xs leading-relaxed text-muted-foreground sm:px-9"
              }
            >
              {items.map((item) => (
                <li key={item} className="min-w-0 [overflow-wrap:anywhere]">
                  {item}
                </li>
              ))}
            </ul>
          ) : null}
        </CollapsiblePanel>
      </div>
    </Collapsible>
  );
}

function PrivacyActionRow({
  title,
  description,
  control,
}: {
  readonly title: string;
  readonly description: string;
  readonly control?: ReactNode;
}) {
  return (
    <div
      data-slot="settings-row"
      className="group/settings-row @container/settings-row min-w-0 rounded-xl px-3 py-3 sm:px-4"
    >
      <div className="flex min-w-0 flex-col gap-3 @min-[32rem]/settings-row:grid @min-[32rem]/settings-row:grid-cols-[minmax(0,1fr)_auto] @min-[32rem]/settings-row:items-center @min-[32rem]/settings-row:gap-8">
        <div className="min-w-0 flex-1 space-y-1">
          <h3 className="text-sm font-medium text-foreground">{title}</h3>
          <p className="max-w-[70ch] min-w-0 break-words [overflow-wrap:anywhere] text-pretty text-xs leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
        {control ? (
          <div className="flex w-full min-w-0 shrink-0 items-center gap-2 @min-[32rem]/settings-row:w-auto @min-[32rem]/settings-row:justify-end">
            {control}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function PrivacyItemList({
  items,
  renderAction,
}: {
  readonly items: ReadonlyArray<PrivacyItem>;
  readonly renderAction?: (action: NonNullable<PrivacyItem["action"]>) => ReactNode;
}) {
  return (
    <>
      {items.map((item) => (
        <PrivacyActionRow
          key={item.title}
          title={item.title}
          description={item.body}
          control={item.action && renderAction ? renderAction(item.action) : undefined}
        />
      ))}
    </>
  );
}

export function XtworkPrivacyContent({
  localeOverride,
  enableRouterLinks = true,
}: {
  readonly localeOverride?: string;
  readonly enableRouterLinks?: boolean;
}) {
  const isZh = useIsZh(localeOverride);
  const copy = isZh ? ZH_COPY : EN_COPY;

  const renderLinkButton = (action: NonNullable<PrivacyItem["action"]>) => {
    if (!enableRouterLinks) return null;
    return (
      <Button
        size="xs"
        variant="outline"
        className="max-w-full"
        render={<Link to={action.to} {...(action.hash ? { hash: action.hash } : {})} />}
      >
        {action.label}
      </Button>
    );
  };

  return (
    <div className="flex min-w-0 flex-col gap-7" data-testid="xtwork-privacy-content">
      <section aria-labelledby="privacy-page-heading" className="min-w-0 space-y-2.5 px-3 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1
              id="privacy-page-heading"
              className="flex min-w-0 items-center gap-2 text-lg font-semibold text-foreground"
            >
              <ShieldCheckIcon aria-hidden className="size-4.5 shrink-0 text-muted-foreground" />
              <span>{copy.pageTitle}</span>
            </h1>
            <Badge variant="secondary" size="sm" data-testid="privacy-offline-badge">
              {copy.offlineTag}
            </Badge>
          </div>
          {enableRouterLinks ? (
            <Button size="xs" variant="outline" render={<Link to="/settings/about" />}>
              <ArrowLeftIcon className="size-3.5" />
              {copy.backLabel}
            </Button>
          ) : null}
        </div>
        <p className="max-w-[70ch] text-pretty text-sm leading-relaxed text-muted-foreground">
          {copy.intro}
        </p>
      </section>

      <SettingsSection
        id="privacy-local-storage"
        title={copy.localTitle}
        icon={<HardDriveIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      >
        <PrivacyItemList items={copy.localItems} />
      </SettingsSection>

      <SettingsSection
        id="privacy-network"
        title={copy.networkTitle}
        icon={<GlobeIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      >
        <PrivacyItemList items={copy.networkItems} />
      </SettingsSection>

      <SettingsSection
        id="privacy-legacy-import"
        title={copy.legacyTitle}
        icon={<HistoryIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
        headerAction={
          enableRouterLinks ? (
            <Button
              size="xs"
              variant="outline"
              render={<Link to="/settings/general" hash="legacy-import" />}
            >
              {copy.legacyActionLabel}
            </Button>
          ) : null
        }
      >
        <PrivacyItemList items={copy.legacyItems} />
      </SettingsSection>

      <SettingsSection
        id="privacy-controls"
        title={copy.controlTitle}
        icon={<Trash2Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      >
        <PrivacyItemList items={copy.controlItems} renderAction={renderLinkButton} />
      </SettingsSection>

      <SettingsSection
        id="privacy-details"
        title={copy.detailsTitle}
        icon={<InfoIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />}
      >
        <ExpandableDetailList label={copy.pathsToggle} items={copy.pathsList} mono />
        <ExpandableDetailList label={copy.scopeToggle} items={copy.scopeLines} />
        <PrivacyActionRow
          title={copy.readmeTitle}
          description={copy.readmeDescription}
          control={
            <Button
              size="sm"
              variant="outline"
              render={<a href={PRIVACY_POLICY_URL} target="_blank" rel="noreferrer noopener" />}
            >
              {copy.readmeButton}
              <ExternalLinkIcon className="size-3.5" />
            </Button>
          }
        />
      </SettingsSection>
    </div>
  );
}

export function XtworkPrivacyPanel() {
  return (
    <SettingsPageContainer>
      <XtworkPrivacyContent />
    </SettingsPageContainer>
  );
}
