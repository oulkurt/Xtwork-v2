import {
  AlertCircleIcon,
  ArrowRightIcon,
  BookOpenIcon,
  CalendarIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  CornerDownRightIcon,
  DownloadIcon,
  FileTextIcon,
  FolderPlusIcon,
  ListChecksIcon,
  ReplyIcon,
  RotateCcwIcon,
  ScanLineIcon,
  SparklesIcon,
  XIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import { NavigatorBotAvatar } from "../leader/NavigatorBotAvatar";
import "../leader/leaderSpatialTile.css";
import { Button } from "../ui/button";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import "../xtwork/xtworkMotion.css";
import {
  ONBOARDING_CHAPTERS,
  ONBOARDING_DEMO_PROMPT_EN,
  ONBOARDING_DEMO_PROMPT_ZH,
  type OnboardingChapterId,
} from "./xtworkOnboardingContent";

function formatLocalTodayFolder(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface WalkthroughChapterActions {
  readonly onOpenChief?: (() => void) | undefined;
  readonly onOpenTodo?: (() => void) | undefined;
  readonly onOpenCalendar?: (() => void) | undefined;
  readonly onOpenNotes?: (() => void) | undefined;
  readonly onOpenChannels?: (() => void) | undefined;
  readonly onOpenLegacyImport?: (() => void) | undefined;
}

export interface XtworkWalkthroughStageProps {
  readonly chiefName: string;
  readonly chiefAvatar: string;
  readonly showV1Diff?: boolean | undefined;
  readonly submitting?: boolean | undefined;
  readonly onFillDemoDraft?: ((promptText: string) => void) | undefined;
  readonly chapterActions?: WalkthroughChapterActions | undefined;
}

const AGENDA_SLOTS = [
  { time: "15:00", zh: "季度进展与数据", en: "Q2 progress & metrics" },
  { time: "15:15", zh: "新流程演示", en: "New workflow demo" },
  { time: "15:35", zh: "现场问答", en: "Open Q&A" },
  { time: "15:45", zh: "结束", en: "Wrap up" },
] as const;

export function XtworkWalkthroughStage({
  chiefName,
  chiefAvatar,
  showV1Diff = false,
  submitting = false,
  onFillDemoDraft,
  chapterActions,
}: XtworkWalkthroughStageProps) {
  const isEn = useNavigatorLang() === "en";
  const [activeChapterId, setActiveChapterId] = useState<OnboardingChapterId>("dispatch");

  const [outlinePreviewOpen, setOutlinePreviewOpen] = useState(false);
  const [quoteBarOpen, setQuoteBarOpen] = useState(false);
  const [demoDataChoice, setDemoDataChoice] = useState<"sample" | "latest" | null>(null);
  const [todoDone, setTodoDone] = useState(false);
  const [calendarConfirmed, setCalendarConfirmed] = useState(false);
  const [savedAsProject, setSavedAsProject] = useState(false);

  const tabButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const quoteTriggerRef = useRef<HTMLButtonElement | null>(null);
  const todayFolder = formatLocalTodayFolder();

  const selectChapter = (next: OnboardingChapterId, focusTab = false) => {
    setActiveChapterId(next);
    if (focusTab) {
      const nextIndex = ONBOARDING_CHAPTERS.findIndex((chapter) => chapter.id === next);
      window.requestAnimationFrame(() => {
        tabButtonRefs.current[nextIndex]?.focus({ preventScroll: true });
      });
    }
  };

  const activeChapter =
    ONBOARDING_CHAPTERS.find((chapter) => chapter.id === activeChapterId) ??
    ONBOARDING_CHAPTERS[0]!;
  const resolvedChiefName = chiefName.trim() || (isEn ? "Xiaotong" : "小瞳");
  const demoPrompt = isEn ? ONBOARDING_DEMO_PROMPT_EN : ONBOARDING_DEMO_PROMPT_ZH;
  const hasInteracted =
    outlinePreviewOpen ||
    quoteBarOpen ||
    demoDataChoice !== null ||
    todoDone ||
    calendarConfirmed ||
    savedAsProject;

  const chooseDemoData = (choice: "sample" | "latest") => {
    setDemoDataChoice(choice);
    setQuoteBarOpen(false);
    window.requestAnimationFrame(() => {
      quoteTriggerRef.current?.focus({ preventScroll: true });
    });
  };

  const resetDemo = () => {
    const activeIndex = ONBOARDING_CHAPTERS.findIndex((chapter) => chapter.id === activeChapterId);
    setOutlinePreviewOpen(false);
    setQuoteBarOpen(false);
    setDemoDataChoice(null);
    setTodoDone(false);
    setCalendarConfirmed(false);
    setSavedAsProject(false);
    tabButtonRefs.current[activeIndex >= 0 ? activeIndex : 0]?.focus({ preventScroll: true });
  };

  return (
    <section
      aria-label={isEn ? "Workflow preview" : "工作过程演示"}
      data-testid="onboarding-walkthrough-stage"
      className="@container/stage flex min-w-0 flex-col overflow-hidden rounded-2xl border border-border bg-card text-foreground min-[900px]:h-[488px]"
    >
      <div className="flex shrink-0 flex-col gap-2 border-b border-border/80 bg-muted/25 px-2 py-2.5 @[360px]/stage:px-3 @[620px]/stage:flex-row @[620px]/stage:items-center @[620px]/stage:justify-between @[620px]/stage:px-4">
        <div
          role="tablist"
          aria-label={isEn ? "Walkthrough chapters" : "导览章节"}
          className="grid min-w-0 grid-cols-4 gap-1 @[620px]/stage:flex @[620px]/stage:shrink-0 @[620px]/stage:items-center"
        >
          {ONBOARDING_CHAPTERS.map((chapter, index) => {
            const selected = chapter.id === activeChapter.id;
            return (
              <button
                key={chapter.id}
                ref={(node) => {
                  tabButtonRefs.current[index] = node;
                }}
                type="button"
                role="tab"
                id={`onboarding-tab-${chapter.id}`}
                aria-selected={selected}
                aria-controls={`onboarding-panel-${chapter.id}`}
                tabIndex={selected ? 0 : -1}
                data-testid={`onboarding-chapter-${chapter.id}`}
                onKeyDown={(event) =>
                  handleRovingKeyDown(
                    event,
                    index,
                    ONBOARDING_CHAPTERS.length,
                    (nextIndex) => {
                      const target = ONBOARDING_CHAPTERS[nextIndex];
                      if (target) selectChapter(target.id);
                    },
                    "horizontal",
                  )
                }
                onClick={() => selectChapter(chapter.id)}
                className={`inline-flex h-8 min-w-0 items-center justify-center whitespace-nowrap rounded-lg px-0.5 text-[12px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @[360px]/stage:px-2.5 @[360px]/stage:text-[13px] @[620px]/stage:px-3 ${
                  selected
                    ? "bg-background text-foreground shadow-2xs ring-1 ring-border"
                    : "text-muted-foreground hover:bg-accent/60 hover:text-foreground"
                }`}
              >
                <span className="truncate">{isEn ? chapter.tabLabelEn : chapter.tabLabelZh}</span>
              </button>
            );
          })}
        </div>

        <div className="flex min-h-7 shrink-0 items-center justify-between gap-2 @[620px]/stage:justify-end">
          <span
            data-testid="onboarding-demo-badge"
            className="order-1 inline-flex shrink-0 items-center whitespace-nowrap rounded-full bg-muted px-2.5 py-0.5 text-[11.5px] font-medium text-muted-foreground @[620px]/stage:order-2"
          >
            {isEn ? "Demo · won't change data" : "演示，不会改动资料"}
          </span>
          {hasInteracted ? (
            <button
              type="button"
              data-testid="onboarding-demo-reset"
              onClick={resetDemo}
              className="order-2 inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[12px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring @[620px]/stage:order-1"
            >
              <RotateCcwIcon className="size-3 shrink-0" aria-hidden="true" />
              <span>{isEn ? "Reset" : "重置"}</span>
            </button>
          ) : null}
        </div>
      </div>

      <div
        role="tabpanel"
        id={`onboarding-panel-${activeChapter.id}`}
        aria-labelledby={`onboarding-tab-${activeChapter.id}`}
        className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto p-4 sm:p-5"
      >
        <div className="space-y-2">
          <h2 className="xtwork-cjk-heading text-[17px] font-semibold leading-snug text-foreground sm:text-[18px]">
            {isEn ? activeChapter.headlineEn : activeChapter.headlineZh}
          </h2>
          {showV1Diff ? (
            <p className="xtwork-cjk-prose rounded-lg border border-primary/20 bg-primary/[0.05] px-3 py-2 text-[13px] leading-relaxed text-foreground">
              {isEn ? activeChapter.newInV2En : activeChapter.newInV2Zh}
            </p>
          ) : null}
        </div>

        {activeChapter.id === "dispatch" ? (
          <div className="space-y-3" data-testid="onboarding-stage-dispatch">
            <div className="ml-auto max-w-[94%] rounded-2xl rounded-br-md border border-primary/20 bg-primary/[0.08] px-3.5 py-2.5 text-[13.5px] leading-relaxed text-foreground">
              <p className="xtwork-cjk-prose">{demoPrompt}</p>
            </div>

            <div className="flex items-start gap-2.5">
              <div
                aria-hidden="true"
                className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50"
              >
                <NavigatorBotAvatar avatar={chiefAvatar} size={20} still />
              </div>
              <div className="min-w-0 flex-1 space-y-2.5 rounded-2xl rounded-tl-md border border-border bg-background px-3.5 py-3 text-[13.5px]">
                <div className="font-semibold text-foreground">{resolvedChiefName}</div>
                <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                  {AGENDA_SLOTS.map((slot) => (
                    <li
                      key={slot.time}
                      className="flex items-baseline gap-2 rounded-lg bg-muted/45 px-2.5 py-1.5 text-[13px]"
                    >
                      <span className="xtwork-tabular shrink-0 font-semibold text-primary">
                        {slot.time}
                      </span>
                      <span className="text-foreground">{isEn ? slot.en : slot.zh}</span>
                    </li>
                  ))}
                </ul>
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                  <span className="xtwork-cjk-prose text-[13px] text-muted-foreground">
                    {isEn
                      ? "1 question needs your call before finalizing."
                      : "议程已排好，有 1 项演示数据等你确认。"}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="onboarding-stage-jump-cards"
                    className="h-8 text-[13px]"
                    onClick={() => selectChapter("cards", true)}
                  >
                    <span>{isEn ? "Go confirm" : "去确认数据"}</span>
                    <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        {activeChapter.id === "cards" ? (
          <div className="space-y-3" data-testid="onboarding-stage-cards">
            <div className="xtwork-spatial-card" data-tone="done">
              <div className="xtwork-spatial-head">
                <div className="xtwork-spatial-head-left">
                  <span className="xtwork-spatial-medallion" aria-hidden="true">
                    <CheckCircle2Icon className="size-3.5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-foreground">
                        {isEn ? "45-min agenda & outline" : "45 分钟议程与提纲"}
                      </span>
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-300">
                        {isEn ? "Done" : "已完成"}
                      </span>
                    </div>
                    <button
                      type="button"
                      aria-expanded={outlinePreviewOpen}
                      data-testid="onboarding-demo-outline-toggle"
                      onClick={() => setOutlinePreviewOpen((prev) => !prev)}
                      className="mt-1.5 inline-flex items-center gap-1.5 rounded-md border border-border bg-background/85 px-2.5 py-1 text-[12.5px] text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <FileTextIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
                      <span>{isEn ? "friday-sharing-outline.md" : "周五分享会提纲.md"}</span>
                      <ChevronDownIcon
                        aria-hidden="true"
                        className={`size-3.5 text-muted-foreground transition-transform ${
                          outlinePreviewOpen ? "rotate-180" : ""
                        }`}
                      />
                    </button>
                    {outlinePreviewOpen ? (
                      <div
                        data-testid="onboarding-demo-outline-preview"
                        className="mt-2 rounded-lg border border-border/80 bg-background px-3 py-2 text-[12.5px] leading-relaxed text-muted-foreground"
                      >
                        {AGENDA_SLOTS.map((slot) => `${slot.time} ${isEn ? slot.en : slot.zh}`).join(" · ")}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            </div>

            <div
              className="xtwork-spatial-card"
              data-tone={demoDataChoice ? "done" : "attention"}
              data-quoted={quoteBarOpen ? "true" : undefined}
              data-testid="onboarding-demo-decision-card"
            >
              <div className="xtwork-spatial-head">
                <div className="xtwork-spatial-head-left">
                  <span className="xtwork-spatial-medallion" aria-hidden="true">
                    {demoDataChoice ? (
                      <CheckCircle2Icon className="size-3.5" />
                    ) : (
                      <AlertCircleIcon className="size-3.5" />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-foreground">
                        {isEn ? "Confirm demo dataset" : "确认演示数据"}
                      </span>
                      <span
                        data-testid="onboarding-demo-decision-status"
                        className={`rounded-full px-2 py-0.5 text-[11.5px] font-medium ${
                          demoDataChoice
                            ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                            : "bg-amber-500/15 text-amber-800 dark:text-amber-200"
                        }`}
                      >
                        {demoDataChoice
                          ? isEn
                            ? "Confirmed"
                            : "已确认"
                          : isEn
                            ? "Needs you"
                            : "需要你"}
                      </span>
                    </div>
                    <p className="xtwork-cjk-prose mt-1 text-[13px] leading-relaxed text-muted-foreground">
                      {demoDataChoice === "sample"
                        ? isEn
                          ? "Using anonymized Q2 sample data for the demo."
                          : "已确认用脱敏样本准备演示。"
                        : demoDataChoice === "latest"
                          ? isEn
                            ? "Using this week's live figures for the demo."
                            : "已确认用本周最新数据准备演示。"
                          : isEn
                            ? "Use anonymized sample data or this week's live figures?"
                            : "新流程演示用脱敏样本，还是这周的最新数据？"}
                    </p>
                  </div>
                </div>
                <Button
                  ref={quoteTriggerRef}
                  type="button"
                  size="sm"
                  variant={demoDataChoice ? "outline" : quoteBarOpen ? "secondary" : "default"}
                  aria-expanded={quoteBarOpen}
                  data-testid="onboarding-demo-quote-btn"
                  className="h-8 text-[13px]"
                  onClick={() => setQuoteBarOpen((prev) => !prev)}
                >
                  <ReplyIcon className="size-3.5" aria-hidden="true" />
                  <span>
                    {demoDataChoice
                      ? isEn
                        ? "Change"
                        : "改选"
                      : isEn
                        ? "Quote reply"
                        : "引用回复"}
                  </span>
                </Button>
              </div>

              {quoteBarOpen ? (
                <div
                  data-testid="onboarding-demo-quote-bar"
                  className="xtwork-quote-bar mt-2.5 flex flex-col gap-2 rounded-[11px] border border-primary/30 bg-primary/[0.06] px-3 py-2.5 text-[13px]"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                      <CornerDownRightIcon
                        className="size-3.5 shrink-0 text-primary"
                        aria-hidden="true"
                      />
                      <span className="truncate">
                        {isEn
                          ? `Replying to "Confirm demo dataset" · ${resolvedChiefName}`
                          : `回复「确认演示数据」 · ${resolvedChiefName}`}
                      </span>
                    </span>
                    <button
                      type="button"
                      aria-label={isEn ? "Close quote reply" : "收起引用回复"}
                      onClick={() => {
                        setQuoteBarOpen(false);
                        window.requestAnimationFrame(() => {
                          quoteTriggerRef.current?.focus({ preventScroll: true });
                        });
                      }}
                      className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <XIcon className="size-3.5" aria-hidden="true" />
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={demoDataChoice === "sample" ? "secondary" : "default"}
                      aria-pressed={demoDataChoice === "sample"}
                      data-testid="onboarding-demo-answer-sample"
                      className="h-8 text-[13px]"
                      onClick={() => chooseDemoData("sample")}
                    >
                      {isEn ? "Use sample data" : "用脱敏样本"}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={demoDataChoice === "latest" ? "secondary" : "outline"}
                      aria-pressed={demoDataChoice === "latest"}
                      data-testid="onboarding-demo-answer-latest"
                      className="h-8 text-[13px]"
                      onClick={() => chooseDemoData("latest")}
                    >
                      {isEn ? "Use latest data" : "用最新数据"}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {demoDataChoice ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="onboarding-stage-jump-planning"
                  className="h-8 text-[13px]"
                  onClick={() => selectChapter("planning", true)}
                >
                  <span>{isEn ? "Next: Schedule" : "下一步：安排待办和日程"}</span>
                  <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {activeChapter.id === "planning" ? (
          <div className="space-y-3" data-testid="onboarding-stage-planning">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-background p-3.5">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
                  <ListChecksIcon className="size-4 text-primary" aria-hidden="true" />
                  <span>{isEn ? "Todo" : "待办"}</span>
                </div>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={todoDone}
                  data-testid="onboarding-demo-todo-toggle"
                  onClick={() => setTodoDone((prev) => !prev)}
                  className={`flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left text-[13.5px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                    todoDone
                      ? "border-emerald-500/35 bg-emerald-500/8"
                      : "border-border/80 bg-card hover:bg-accent/50"
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border ${
                      todoDone
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background"
                    }`}
                  >
                    {todoDone ? <CheckIcon className="size-3" /> : null}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={`block font-medium ${
                        todoDone ? "text-muted-foreground line-through" : "text-foreground"
                      }`}
                    >
                      {isEn ? "Submit sharing outline" : "周四 18:00 前交提纲"}
                    </span>
                    <span className="mt-0.5 block text-[12px] text-muted-foreground">
                      {todoDone
                        ? isEn
                          ? "Completed"
                          : "已完成"
                        : isEn
                          ? "Due Thu 18:00"
                          : "待完成"}
                    </span>
                  </span>
                </button>
              </div>

              <div className="flex flex-col gap-2.5 rounded-xl border border-border bg-background p-3.5">
                <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-foreground">
                  <CalendarIcon className="size-4 text-primary" aria-hidden="true" />
                  <span>{isEn ? "Calendar" : "日程"}</span>
                </div>
                <div
                  data-testid="onboarding-demo-calendar-slot"
                  className={`rounded-lg border px-3 py-2.5 text-[13.5px] transition-colors ${
                    calendarConfirmed
                      ? "border-emerald-500/35 bg-emerald-500/8 text-foreground"
                      : "border-dashed border-border bg-muted/30 text-muted-foreground"
                  }`}
                >
                  <div className="xtwork-tabular text-[12px] font-semibold">
                    {isEn ? "Fri 15:00 – 15:45" : "周五 15:00 – 15:45"}
                  </div>
                  <div className="mt-0.5 font-medium text-foreground">
                    {calendarConfirmed
                      ? isEn
                        ? "Team Sharing · Room 3F"
                        : "部门分享会 · 三楼会议室"
                      : isEn
                        ? "Team Sharing · Room 3F (Unscheduled)"
                        : "部门分享会 · 三楼会议室（待排入）"}
                  </div>
                </div>
                <div>
                  <Button
                    type="button"
                    size="sm"
                    variant={calendarConfirmed ? "secondary" : "default"}
                    aria-pressed={calendarConfirmed}
                    data-testid="onboarding-demo-calendar-toggle"
                    className="h-8 text-[13px]"
                    onClick={() => setCalendarConfirmed((prev) => !prev)}
                  >
                    {calendarConfirmed ? (
                      <>
                        <CheckIcon className="size-3.5" aria-hidden="true" />
                        <span>{isEn ? "Scheduled" : "已排入日程"}</span>
                      </>
                    ) : (
                      <span>{isEn ? "Add to calendar" : "排入日程"}</span>
                    )}
                  </Button>
                </div>
              </div>
            </div>

            {todoDone || calendarConfirmed ? (
              <div className="flex justify-end">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  data-testid="onboarding-stage-jump-workspace"
                  className="h-8 text-[13px]"
                  onClick={() => selectChapter("workspace", true)}
                >
                  <span>{isEn ? "Next: Where files go" : "下一步：看成果放在哪"}</span>
                  <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {activeChapter.id === "workspace" ? (
          <div
            data-testid="onboarding-stage-workspace"
            className={`rounded-xl border p-4 transition-colors ${
              savedAsProject
                ? "border-primary/35 bg-primary/[0.04]"
                : "border-border bg-background"
            }`}
          >
            <div className="flex min-w-0 items-start gap-3">
              <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/50 text-foreground">
                {savedAsProject ? (
                  <FolderPlusIcon className="size-4 text-primary" aria-hidden="true" />
                ) : (
                  <FileTextIcon className="size-4 text-muted-foreground" aria-hidden="true" />
                )}
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <div
                  data-testid="onboarding-demo-workspace-folder"
                  className="xtwork-tabular break-words text-[12px] text-muted-foreground"
                >
                  {savedAsProject
                    ? isEn
                      ? "Project / Team Sharing"
                      : "项目 / 部门分享会"
                    : isEn
                      ? `No project / ${todayFolder}`
                      : `无项目工作区 / ${todayFolder}`}
                </div>
                <div
                  data-testid="onboarding-demo-workspace-path"
                  className="break-words text-[14px] font-semibold text-foreground"
                >
                  {isEn ? "friday-sharing-outline.md" : "周五分享会提纲.md"}
                </div>
                <p className="xtwork-cjk-prose text-[13px] leading-relaxed text-muted-foreground">
                  {savedAsProject
                    ? isEn
                      ? "Saved in place as a project. Local Notes connect separately after folder authorization."
                      : "已原地存成项目；本地笔记需在侧栏授权文件夹后使用。"
                    : isEn
                      ? "Starts in a dated folder with zero setup. Local Notes connect separately after folder authorization."
                      : "不用先建目录，按日期放在无项目工作区；本地笔记需在侧栏授权文件夹后使用。"}
                </p>
              </div>
            </div>
            <div className="mt-3.5 flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={savedAsProject ? "secondary" : "default"}
                aria-pressed={savedAsProject}
                data-testid="onboarding-demo-project-toggle"
                className="h-8 text-[13px]"
                onClick={() => setSavedAsProject((prev) => !prev)}
              >
                <FolderPlusIcon className="size-3.5" aria-hidden="true" />
                <span>
                  {savedAsProject
                    ? isEn
                      ? "Saved as project"
                      : "已存成项目"
                    : isEn
                      ? "Save as project"
                      : "存成项目"}
                </span>
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-t border-border/80 bg-muted/25 px-4 py-3">
        {onFillDemoDraft ? (
          <>
            <span className="xtwork-cjk-prose min-w-0 flex-1 text-[13px] text-muted-foreground">
              {isEn
                ? "Fills only the opening request. Edit before sending."
                : "只填入开头的示例请求，修改后再发送。"}
            </span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              data-testid="onboarding-starter-work-to-todos"
              className="h-9 shrink-0 px-3.5 text-[13.5px] font-medium"
              onClick={() => onFillDemoDraft(demoPrompt)}
            >
              <SparklesIcon className="size-3.5" aria-hidden="true" />
              <span>{isEn ? "Fill real draft" : "带入真实草稿"}</span>
            </Button>
          </>
        ) : chapterActions ? (
          <div className="flex flex-wrap items-center gap-2">
            {(activeChapter.id === "dispatch" || activeChapter.id === "cards") &&
            chapterActions.onOpenChief ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenChief}
              >
                <span>{isEn ? "Open Chief Navigator" : "打开总主管对话"}</span>
                <ArrowRightIcon className="size-3.5" aria-hidden="true" />
              </Button>
            ) : null}
            {activeChapter.id === "dispatch" && chapterActions.onOpenChannels ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenChannels}
              >
                <ScanLineIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Model channels" : "模型渠道"}</span>
              </Button>
            ) : null}
            {activeChapter.id === "planning" && chapterActions.onOpenTodo ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenTodo}
              >
                <ListChecksIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Open Todo" : "打开待办"}</span>
              </Button>
            ) : null}
            {activeChapter.id === "planning" && chapterActions.onOpenCalendar ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenCalendar}
              >
                <CalendarIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Open Calendar" : "打开日程"}</span>
              </Button>
            ) : null}
            {activeChapter.id === "workspace" && chapterActions.onOpenNotes ? (
              <Button
                type="button"
                size="sm"
                variant="default"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenNotes}
              >
                <BookOpenIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Open Notes" : "打开笔记"}</span>
              </Button>
            ) : null}
            {activeChapter.id === "workspace" && chapterActions.onOpenLegacyImport ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="h-9 text-[13.5px]"
                onClick={chapterActions.onOpenLegacyImport}
              >
                <DownloadIcon className="size-3.5" aria-hidden="true" />
                <span>{isEn ? "Import legacy chats" : "导入旧版对话"}</span>
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}
