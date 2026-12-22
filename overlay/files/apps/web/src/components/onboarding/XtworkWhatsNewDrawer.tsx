import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRightIcon,
  BookOpenIcon,
  CalendarIcon,
  DownloadIcon,
  LayersIcon,
  ListChecksIcon,
  ScanLineIcon,
} from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { useLeaderDirectory } from "../leader/leaderDirectoryStore";
import { useNavigatorLang } from "../leader/leaderTypes";
import { openPluginPanel } from "../plugins/pluginClient";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import "../xtwork/xtworkMotion.css";
import { openLegacyImportModal } from "./xtworkOnboardingStore";

export interface XtworkWhatsNewDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function XtworkWhatsNewDrawer({ open, onOpenChange }: XtworkWhatsNewDrawerProps) {
  const isEn = useNavigatorLang() === "en";
  const navigate = useNavigate();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { leaders, primaryLeaderId } = useLeaderDirectory();
  const primaryLeader = leaders.find((item) => item.id === primaryLeaderId) ?? null;
  const primaryPinnedThreadId = primaryLeader?.pinnedThreadId ?? null;

  const sections = [
    {
      id: "chief",
      icon: LayersIcon,
      title: isEn ? "Chief Navigator dispatch & work queue" : "总主管分派与工作线程队列",
      desc: isEn
        ? "Splits complex goals into parallel work threads (same-directory writes queue automatically, read-only runs concurrently) with inline reply quotes."
        : "把复杂目标交给总主管，拆出多项后台工作线程并行推进；同一文件夹的操作会自动排队避免冲突，进度卡片里可直接回复。",
      actions:
        primaryEnvironmentId && primaryPinnedThreadId
          ? [
              {
                label: isEn ? "Open Chief Navigator" : "打开总主管对话",
                icon: ArrowRightIcon,
                primary: true,
                onClick: () => {
                  onOpenChange(false);
                  void navigate({
                    to: "/$environmentId/$threadId",
                    params: {
                      environmentId: primaryEnvironmentId,
                      threadId: primaryPinnedThreadId,
                    },
                  });
                },
              },
            ]
          : [],
    },
    {
      id: "channels",
      icon: ScanLineIcon,
      title: isEn ? "WeCom company badge & personal channels" : "企业微信工牌与个人渠道",
      desc: isEn
        ? "Verify company model access via WeCom badge or add personal API/subscription keys. Write drafts anytime and send only after a model is ready."
        : "支持企业微信领工牌核验公司模型权限，或添加个人 API 与订阅账号；没连模型时可先写草稿，登录、同步或切模型都不会自动发送。",
      actions: [
        {
          label: isEn ? "Open Model Channels" : "前往模型渠道",
          icon: ScanLineIcon,
          primary: false,
          onClick: () => {
            onOpenChange(false);
            void navigate({ to: "/settings/channels" });
          },
        },
      ],
    },
    {
      id: "plugins",
      icon: ListChecksIcon,
      title: isEn ? "Todos, Calendar & Local Notes" : "待办派发、日程与本地笔记库",
      desc: isEn
        ? "Open Todo, Calendar, and Notes from the sidebar; dispatch todos to your Chief Navigator and import legacy calendars/vaults in Settings → Plugins."
        : "侧栏直达待办、日程和本地笔记库；待办可一键派给总主管，旧版日程与笔记库可在「设置 → 插件」手动导入。",
      actions: [
        {
          label: isEn ? "Todo" : "打开待办",
          icon: ListChecksIcon,
          primary: false,
          onClick: () => {
            onOpenChange(false);
            openPluginPanel("todo");
          },
        },
        {
          label: isEn ? "Calendar" : "打开日程",
          icon: CalendarIcon,
          primary: false,
          onClick: () => {
            onOpenChange(false);
            openPluginPanel("calendar");
          },
        },
        {
          label: isEn ? "Notes" : "打开笔记",
          icon: BookOpenIcon,
          primary: false,
          onClick: () => {
            onOpenChange(false);
            openPluginPanel("obsidian");
          },
        },
      ],
    },
    {
      id: "legacy",
      icon: DownloadIcon,
      title: isEn ? "No project workspace & legacy import" : "无项目工作区与旧版对话导入",
      desc: isEn
        ? "Start chatting without creating a project first and promote in place anytime. Returning users can import and review legacy Xiaotong Work chats without a model."
        : "不用先建项目就能开聊，满意后可原地保存为项目；老用户可主动检测、预览并导入旧版小瞳 Work 对话，没配模型也能回看，首次续聊前会说明将带入的历史范围，也可改开新话题。",
      actions: [
        {
          label: isEn ? "Import legacy chats" : "从旧版小瞳 Work 导入",
          icon: DownloadIcon,
          primary: false,
          onClick: () => {
            onOpenChange(false);
            openLegacyImportModal();
          },
        },
      ],
    },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup
        data-testid="xtwork-whatsnew-drawer"
        className="flex max-h-[calc(100dvh-1.5rem)] max-w-lg flex-col overflow-hidden"
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{isEn ? "What's new in v0.2.0" : "新版有什么变化"}</DialogTitle>
          <DialogDescription>
            {isEn
              ? "Organized around daily workflows — jump straight to any feature when ready."
              : "按日常工作场景整理，需要时可直达对应工作区功能。"}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel className="min-h-0 flex-1 space-y-2.5 overflow-y-auto">
          {sections.map((section) => {
            const SectionIcon = section.icon;
            return (
              <section
                key={section.id}
                className="space-y-2 rounded-xl border border-border bg-card p-3.5"
              >
                <div className="flex items-center gap-2">
                  <span className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <SectionIcon className="size-4" aria-hidden="true" />
                  </span>
                  <h3 className="text-sm font-semibold text-foreground">{section.title}</h3>
                </div>
                <p className="xtwork-cjk-prose text-xs leading-relaxed text-muted-foreground">
                  {section.desc}
                </p>
                {section.actions.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5 pt-0.5">
                    {section.actions.map((action) => {
                      const ActionIcon = action.icon;
                      return (
                        <Button
                          key={action.label}
                          type="button"
                          size="xs"
                          variant={action.primary ? "default" : "outline"}
                          onClick={action.onClick}
                        >
                          <ActionIcon className="size-3.5" aria-hidden="true" />
                          <span>{action.label}</span>
                        </Button>
                      );
                    })}
                  </div>
                ) : null}
              </section>
            );
          })}
        </DialogPanel>

        <DialogFooter className="shrink-0 items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">
            {isEn
              ? "Reopen anytime from Help & Guide in the sidebar"
              : "随时可从左下角「帮助与引导」重新查看"}
          </span>
          <DialogClose
            render={
              <Button type="button" size="sm" variant="default">
                {isEn ? "Got it" : "知道了"}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
