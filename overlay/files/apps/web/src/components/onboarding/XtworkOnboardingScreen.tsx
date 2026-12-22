import {
  AlertCircleIcon,
  ArrowRightIcon,
  CpuIcon,
  DownloadIcon,
  FolderPlusIcon,
  LayersIcon,
  ListChecksIcon,
  Loader2Icon,
  PencilIcon,
  SparklesIcon,
} from "lucide-react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { isLightAvatarBodyColor, parseNavigatorAvatar } from "../leader/navigatorAvatarModel";
import { NavigatorBotAvatar } from "../leader/NavigatorBotAvatar";
import { Button } from "../ui/button";
import { useModelChannelsState } from "../xtwork/modelChannelsStore";
import "../xtwork/xtworkMotion.css";
import type { ChiefProfileDraft } from "./XtworkChiefPersonalizeDialog";

export interface OnboardingStarterItem {
  readonly id: string;
  readonly icon: "todo" | "layers" | "folder";
  readonly titleZh: string;
  readonly titleEn: string;
  readonly descZh: string;
  readonly descEn: string;
}

export const ONBOARDING_STARTER_ITEMS: readonly OnboardingStarterItem[] = [
  {
    id: "work-to-todos",
    icon: "todo",
    titleZh: "帮我把这周的工作安排整理成待办清单，先挑出最急的两件",
    titleEn: "Turn this week's work plan into a todo list and highlight the top two urgent items",
    descZh: "拆出的待办可在侧栏「待办」继续跟进",
    descEn: "Track extracted items in sidebar Todo",
  },
  {
    id: "parallel-prep",
    icon: "layers",
    titleZh: "帮我筹备本周重点事项：一边整理要点，一边核对需要我拍板的问题",
    titleEn: "Help prepare this week's key milestones: summarize highlights and list decisions I need to make",
    descZh: "小瞳会分头跟进，你可以在任务卡片上直接回复",
    descEn: "Follows up in parallel, and you can reply right on each task card",
  },
  {
    id: "no-project-notes",
    icon: "folder",
    titleZh: "把今天的会议纪要整理成一页行动清单，先存到无项目工作区",
    titleEn: "Organize today's meeting notes into a one-page action list in the No project workspace",
    descZh: "免建项目直接开聊，按日期整理产出，需要时随时原地保存为项目",
    descEn: "Start without creating a project first, and save as a project in place anytime",
  },
];

export interface XtworkOnboardingScreenProps {
  readonly mode: "initial" | "reopened";
  readonly chiefDraft: ChiefProfileDraft;
  readonly submitting: boolean;
  readonly submitError?: string | undefined;
  readonly onOpenCustomize: () => void;
  readonly onOpenLegacyImport: () => void;
  readonly onOpenChannels?: (() => void) | undefined;
  readonly onPickStarter: (promptText: string) => void;
  readonly onPrimaryAction: () => void;
}

export function XtworkOnboardingScreen({
  mode,
  chiefDraft,
  submitting,
  submitError = "",
  onOpenCustomize,
  onOpenLegacyImport,
  onOpenChannels,
  onPickStarter,
  onPrimaryAction,
}: XtworkOnboardingScreenProps) {
  const isEn = useNavigatorLang() === "en";
  const channelsState = useModelChannelsState(true).state;
  const avatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(chiefDraft.avatar).color);

  const hasEnabledModel =
    channelsState !== null &&
    (channelsState.enabledModelCount > 0 || channelsState.defaultModelSlug === "xtwork/standard");

  const readyChannelName = (() => {
    if (!channelsState) return null;
    if (channelsState.defaultModelSlug) {
      const channelId = channelsState.defaultModelSlug.split("/")[0];
      const matched = channelsState.channels.find(
        (channel) => channel.id === channelId && channel.enabled,
      );
      if (matched?.name.trim()) return matched.name.trim();
    }
    const firstEnabled = channelsState.channels.find(
      (channel) => channel.enabled && channel.models.some((model) => model.enabled),
    );
    return firstEnabled?.name.trim() || null;
  })();

  const modelStatusSummary =
    channelsState === null
      ? isEn
        ? "No model connected yet — write drafts or import and read legacy chats first."
        : "未连接模型，可先写草稿或导入回看旧版对话。"
      : hasEnabledModel
        ? channelsState.enabledModelCount === 0 &&
          channelsState.defaultModelSlug === "xtwork/standard"
          ? isEn
            ? "Model ready (default: Standard)"
            : "模型已就绪（当前默认：标准）"
          : readyChannelName
            ? channelsState.enabledModelCount > 1
              ? isEn
                ? `Model ready: using ${readyChannelName} (${channelsState.enabledModelCount} models available)`
                : `模型已就绪：当前使用「${readyChannelName}」，可用 ${channelsState.enabledModelCount} 个模型`
              : isEn
                ? `Model ready: using ${readyChannelName}`
                : `模型已就绪：当前使用「${readyChannelName}」`
            : isEn
              ? `Model ready (${channelsState.enabledModelCount} available)`
              : `模型已就绪，当前可用 ${channelsState.enabledModelCount} 个模型`
        : channelsState.companyAuth.phase === "signed-in" && channelsState.companyAuth.error
          ? isEn
            ? "Verified with WeCom, but model sync failed — retry or add a personal channel inside."
            : "已验证企业微信，但模型同步失败；进入后可重试或配置个人渠道。"
          : channelsState.companyAuth.phase === "signed-in"
            ? isEn
              ? "Verified with WeCom, but no company models are enabled yet."
              : "已验证企业微信，暂无可用公司模型；进入后可查看渠道或配置个人渠道。"
            : isEn
              ? "No model connected yet — write drafts first, then connect WeCom badge or a personal channel inside."
              : "未连接模型，可先写草稿；进入后可用企业微信领工牌或配置个人渠道。";

  return (
    <div
      data-testid={mode === "initial" ? "chief-navigator-onboarding" : "reopened-onboarding-view"}
      className="xtwork-panel-enter-fade mx-auto flex w-full max-w-[700px] flex-col gap-3.5 sm:gap-4"
    >
      {mode === "reopened" ? (
        <div
          role="status"
          data-testid="reopened-onboarding-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/50 px-3 py-2 text-xs text-foreground"
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
            <span className="xtwork-cjk-prose min-w-0">
              {isEn
                ? "Reviewing onboarding guide — your conversation, pending items, tasks, and drafts remain untouched."
                : "正在重看上手引导，原有对话、待处理项、任务与草稿均已保留。"}
            </span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="default"
            data-testid="onboarding-return-btn"
            onClick={onPrimaryAction}
          >
            {isEn ? "Return to conversation" : "返回原对话"}
          </Button>
        </div>
      ) : null}

      <div className="flex items-start gap-3">
        <div
          aria-hidden="true"
          className={`flex size-11 shrink-0 items-center justify-center rounded-[14px] border border-border shadow-2xs sm:size-12 ${
            avatarLight ? "bg-foreground/[0.06] dark:bg-white/10" : "bg-muted/50"
          }`}
        >
          <NavigatorBotAvatar
            avatar={chiefDraft.avatar}
            size={36}
            still
            testId="chief-onboarding-avatar-preview"
          />
        </div>
        <div className="min-w-0 flex-1">
          <h1
            data-testid="chief-onboarding-title"
            className="xtwork-cjk-heading text-lg font-semibold tracking-tight text-foreground sm:text-[21px]"
          >
            {isEn ? `Start today's work with ${chiefDraft.name}` : `和「${chiefDraft.name}」开始今天的工作`}
          </h1>
          <p className="xtwork-cjk-prose mt-1 text-[13px] leading-relaxed text-muted-foreground">
            {isEn
              ? `"${chiefDraft.name}" acts as your Chief Navigator — coordinating goals, parallel work threads, and summaries.`
              : `「${chiefDraft.name}」会作为你的总主管，帮你统筹目标、分头跟进并汇总结果。`}
          </p>
          <div className="mt-1.5 flex flex-wrap items-baseline gap-x-1.5 gap-y-1 text-xs text-muted-foreground">
            <span>{isEn ? "Role" : "当前职责"}</span>
            <span
              data-testid="chief-onboarding-current-role"
              className="max-w-full rounded-md border border-border bg-muted/45 px-2 py-0.5 text-foreground"
            >
              “{chiefDraft.role}”
            </span>
            <button
              type="button"
              data-testid="chief-onboarding-customize-btn"
              disabled={submitting}
              onClick={onOpenCustomize}
              className="inline-flex items-center gap-1 rounded-sm font-medium text-primary underline decoration-primary/40 underline-offset-3 transition-colors hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PencilIcon className="size-3" aria-hidden="true" />
              <span>{isEn ? "Edit name or role" : "修改名称或职责"}</span>
            </button>
          </div>
        </div>
      </div>

      {mode === "initial" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <Button
            type="button"
            size="default"
            variant="default"
            data-testid="chief-onboarding-submit"
            disabled={submitting || !chiefDraft.name.trim()}
            className="min-w-0 max-sm:w-full sm:px-5"
            onClick={onPrimaryAction}
          >
            {submitting ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <SparklesIcon className="size-4" aria-hidden="true" />
            )}
            <span>{isEn ? "Start working" : "直接开始工作"}</span>
          </Button>
          <span className="xtwork-cjk-prose text-xs text-muted-foreground">
            {isEn ? "Name and role can be changed anytime." : "名称和职责以后也能改"}
          </span>
        </div>
      ) : null}

      {submitError ? (
        <div
          data-testid="chief-onboarding-error"
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
        >
          <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{submitError}</span>
        </div>
      ) : null}

      <section
        aria-label={isEn ? "Import from legacy Xiaotong Work" : "从旧版小瞳 Work 导入"}
        data-testid="onboarding-legacy-return-banner"
        className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border bg-muted/35 px-3.5 py-2.5"
      >
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-foreground">
            <DownloadIcon className="size-3.5" aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="xtwork-cjk-heading text-[13px] font-medium text-foreground">
              {isEn ? "Restore legacy Xiaotong Work chats" : "从旧版小瞳 Work 找回历史对话"}
            </div>
            <p className="xtwork-cjk-prose mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {isEn
                ? "Detect → Preview → Confirm. Original files stay untouched; readable without a model."
                : "检测 → 预览 → 确认；不会改旧文件，没配模型也能回看。"}
            </p>
          </div>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="chief-onboarding-legacy-import-btn"
          disabled={submitting}
          className="shrink-0 max-sm:w-full"
          onClick={onOpenLegacyImport}
        >
          <DownloadIcon className="size-3.5" aria-hidden="true" />
          <span>{isEn ? "Import legacy chats" : "从旧版小瞳 Work 导入"}</span>
        </Button>
      </section>

      <section
        aria-label={isEn ? "Try a starter prompt" : "点一条填入草稿试试"}
        className="space-y-2"
      >
        <div className="text-xs font-medium text-muted-foreground">
          {isEn
            ? "Pick an example to fill an editable draft (never auto-sends)"
            : "点一条填入可编辑草稿，不会自动发送"}
        </div>
        <div className="flex flex-col gap-2">
          {ONBOARDING_STARTER_ITEMS.map((item) => {
            const title = isEn ? item.titleEn : item.titleZh;
            const chiefName = chiefDraft.name.trim() || (isEn ? "Xiaotong" : "小瞳");
            const desc =
              item.id === "parallel-prep"
                ? isEn
                  ? `${chiefName} follows up in parallel, and you can reply right on each task card`
                  : `${chiefName}会分头跟进，你可以在任务卡片上直接回复`
                : isEn
                  ? item.descEn
                  : item.descZh;
            const Icon =
              item.icon === "todo"
                ? ListChecksIcon
                : item.icon === "layers"
                  ? LayersIcon
                  : FolderPlusIcon;
            return (
              <button
                key={item.id}
                type="button"
                data-testid={`onboarding-starter-${item.id}`}
                disabled={submitting}
                onClick={() => onPickStarter(title)}
                className="xtwork-press group flex w-full flex-col gap-1.5 rounded-xl border border-border bg-card px-3.5 py-2.5 text-left transition-colors hover:border-border/90 hover:bg-accent/45 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
              >
                <span className="flex min-w-0 flex-1 items-start gap-2.5">
                  <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/45 text-muted-foreground group-hover:text-foreground">
                    <Icon className="size-4" aria-hidden="true" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="xtwork-cjk-prose block text-[13px] font-medium leading-snug text-foreground">
                      {title}
                    </span>
                    <span className="xtwork-cjk-prose mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                      {desc}
                    </span>
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 self-end text-xs font-medium text-primary sm:self-center">
                  <span>{isEn ? "Fill draft" : "填入草稿"}</span>
                  <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <div
        role="status"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/75 bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
      >
        <span className="flex min-w-0 flex-1 items-start gap-2">
          <CpuIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
          <span className="xtwork-cjk-prose min-w-0 leading-relaxed">{modelStatusSummary}</span>
        </span>
        {mode === "reopened" && onOpenChannels && !hasEnabledModel ? (
          <Button type="button" size="xs" variant="outline" onClick={onOpenChannels}>
            {isEn ? "Model channels" : "前往模型渠道"}
          </Button>
        ) : null}
      </div>

      {mode === "reopened" ? (
        <div className="flex justify-end">
          <Button
            type="button"
            size="sm"
            variant="default"
            data-testid="onboarding-return-footer-btn"
            onClick={onPrimaryAction}
          >
            {isEn ? "Return to conversation" : "返回原对话"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
