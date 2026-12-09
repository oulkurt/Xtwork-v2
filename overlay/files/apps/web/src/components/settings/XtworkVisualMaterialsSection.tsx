import { CheckIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import "../xtwork/xtworkMaterials.css";
import "../xtwork/xtworkMotion.css";
import {
  DEFAULT_BUBBLE_MATERIAL,
  DEFAULT_SURFACE_MATERIAL,
  setBubbleMaterial,
  setSurfaceMaterial,
  useXtworkVisualMaterials,
  XTWORK_BUBBLE_MATERIAL_OPTIONS,
  XTWORK_SURFACE_MATERIAL_OPTIONS,
} from "../xtwork/xtworkVisualMaterials";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";

export function XtworkVisualMaterialsSection() {
  const { bubbleMaterial, surfaceMaterial } = useXtworkVisualMaterials();
  const [replayNonce, setReplayNonce] = useState(0);
  const language = useClientSettings((settings) => settings.language);
  const docLang =
    typeof document !== "undefined" ? document.documentElement.lang.toLowerCase() : "";
  const isEn =
    language.toLowerCase().startsWith("en") ||
    (docLang.startsWith("en") && !language.toLowerCase().startsWith("zh"));

  const activeBubbleOption =
    XTWORK_BUBBLE_MATERIAL_OPTIONS.find((item) => item.id === bubbleMaterial) ??
    XTWORK_BUBBLE_MATERIAL_OPTIONS[0]!;

  return (
    <SettingsSection
      id="appearance-visual-materials"
      title={isEn ? "Chat & Surface Materials" : "对话气泡与表面材质"}
    >
      <SettingsRow
        id="appearance-bubble-material"
        title={isEn ? "Message bubble material" : "聊天消息气泡材质"}
        description={
          isEn
            ? "Applies across Chat timelines and Team Channels while keeping media cards and floating hover actions unobstructed."
            : "全局应用于聊天时间线与团队频道消息气泡，保持媒体卡片与悬浮操作完整可见。"
        }
        resetAction={
          bubbleMaterial !== DEFAULT_BUBBLE_MATERIAL ? (
            <SettingResetButton
              ariaLabel={
                isEn ? "Reset message bubble material to default" : "恢复默认聊天消息气泡材质"
              }
              tooltip={isEn ? "Reset to default" : "恢复默认"}
              onClick={() => setBubbleMaterial(DEFAULT_BUBBLE_MATERIAL)}
            />
          ) : null
        }
      >
        <div className="space-y-3 pb-3 pt-1">
          <div
            role="radiogroup"
            aria-label={isEn ? "Message bubble material" : "聊天消息气泡材质"}
            className="grid grid-cols-2 gap-2 sm:grid-cols-5"
          >
            {XTWORK_BUBBLE_MATERIAL_OPTIONS.map((option, index) => {
              const selected = bubbleMaterial === option.id;
              const label = isEn ? option.labelEn : option.labelZh;
              const tag = isEn ? option.tagEn : option.tagZh;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={label}
                  tabIndex={selected ? 0 : -1}
                  data-bubble-material-option={option.id}
                  onClick={() => setBubbleMaterial(option.id)}
                  onKeyDown={(event) =>
                    handleRovingKeyDown(
                      event,
                      index,
                      XTWORK_BUBBLE_MATERIAL_OPTIONS.length,
                      (nextIndex) => {
                        const target = XTWORK_BUBBLE_MATERIAL_OPTIONS[nextIndex];
                        if (target) setBubbleMaterial(target.id);
                      },
                      "horizontal",
                    )
                  }
                  className={cn(
                    "xtwork-press group relative flex cursor-pointer flex-col gap-2 rounded-xl border p-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    selected
                      ? "border-ring bg-accent/25 shadow-xs"
                      : "border-border/75 bg-card/65 hover:border-border hover:bg-accent/10",
                  )}
                >
                  <div className="relative flex h-12 w-full items-center justify-center overflow-hidden rounded-lg border border-border/50 bg-[linear-gradient(135deg,rgb(56_189_248/0.34)_0%,rgb(99_102_241/0.24)_48%,rgb(16_185_129/0.3)_100%)] px-2 dark:bg-[linear-gradient(135deg,rgb(56_189_248/0.26)_0%,rgb(99_102_241/0.2)_48%,rgb(16_185_129/0.22)_100%)]">
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute -left-2 -top-2 size-10 rounded-full bg-sky-400/35 blur-md dark:bg-sky-400/25"
                    />
                    <span
                      aria-hidden="true"
                      className="pointer-events-none absolute -bottom-2 -right-2 size-10 rounded-full bg-emerald-400/35 blur-md dark:bg-emerald-400/25"
                    />
                    <span
                      data-xtwork-bubble-preview="user"
                      data-material={option.id}
                      className="relative z-1 inline-flex max-w-full items-center truncate rounded-2xl px-2.5 py-1 text-[11px] font-medium leading-tight"
                    >
                      {isEn ? "Hello" : "你好"}
                    </span>
                  </div>
                  <div className="flex items-start justify-between gap-1 px-0.5">
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium text-foreground">{label}</div>
                      <div className="truncate text-[10px] text-muted-foreground">{tag}</div>
                    </div>
                    {selected ? (
                      <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                        <CheckIcon className="size-2.5" aria-hidden="true" />
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          <div
            data-testid="visual-materials-live-preview"
            className="overflow-hidden rounded-xl border border-border/70 bg-background/70"
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-2">
              <div className="min-w-0">
                <span className="text-xs font-medium text-foreground">
                  {isEn ? activeBubbleOption.labelEn : activeBubbleOption.labelZh}
                </span>
                <span className="mx-1.5 text-muted-foreground/60">·</span>
                <span className="text-[11px] text-muted-foreground">
                  {isEn ? activeBubbleOption.descriptionEn : activeBubbleOption.descriptionZh}
                </span>
              </div>
              <button
                type="button"
                data-testid="visual-materials-replay-preview"
                onClick={() => setReplayNonce((prev) => prev + 1)}
                className="xtwork-press inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/75 bg-card px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent/35 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <RotateCwIcon className="size-3" aria-hidden="true" />
                {isEn ? "Replay send" : "再发一条试试"}
              </button>
            </div>

            <div className="space-y-2 bg-[linear-gradient(135deg,rgb(56_189_248/0.18)_0%,rgb(99_102_241/0.1)_48%,rgb(16_185_129/0.18)_100%)] p-3 dark:bg-[linear-gradient(135deg,rgb(56_189_248/0.14)_0%,rgb(99_102_241/0.1)_48%,rgb(16_185_129/0.14)_100%)]">
              <div className="flex justify-start">
                <div
                  data-xtwork-bubble-preview="assistant"
                  data-material={bubbleMaterial}
                  className="max-w-[78%] rounded-2xl px-3 py-2 text-xs leading-relaxed"
                >
                  {isEn
                    ? "Ready to sync today's checklist to the team channel?"
                    : "已整理好今日待办，需要现在同步到团队频道吗？"}
                </div>
              </div>
              <div className="flex flex-col items-end gap-1">
                <div
                  data-xtwork-bubble-preview="user"
                  data-material={bubbleMaterial}
                  className="max-w-[78%] rounded-2xl rounded-br-md px-3 py-2 text-xs leading-relaxed"
                >
                  {isEn ? "Yes, highlight the due dates" : "同步吧，重点标出截止时间"}
                </div>
                <div
                  key={replayNonce}
                  data-xtwork-bubble-preview="user"
                  data-material={bubbleMaterial}
                  data-replay-active={replayNonce > 0 ? "true" : undefined}
                  className="max-w-[78%] rounded-2xl rounded-tr-md px-3 py-2 text-xs leading-relaxed"
                >
                  {isEn ? "Also ping XiaoTong to confirm" : "顺便发一份给小瞳确认"}
                </div>
              </div>
            </div>
          </div>
        </div>
      </SettingsRow>

      <SettingsRow
        id="appearance-surface-material"
        title={isEn ? "Floating card & overlay material" : "悬浮卡片与浮层材质"}
        description={
          isEn
            ? "Controls tint clarity and directional rim highlights on menus, popovers, dialogs, and Navigator cards."
            : "控制弹窗、下拉菜单、气泡浮层与领航员悬浮卡片的通透着色与边缘高光。"
        }
        resetAction={
          surfaceMaterial !== DEFAULT_SURFACE_MATERIAL ? (
            <SettingResetButton
              ariaLabel={
                isEn
                  ? "Reset floating card & overlay material to default"
                  : "恢复默认悬浮卡片与浮层材质"
              }
              tooltip={isEn ? "Reset to default" : "恢复默认"}
              onClick={() => setSurfaceMaterial(DEFAULT_SURFACE_MATERIAL)}
            />
          ) : null
        }
      >
        <div
          role="radiogroup"
          aria-label={isEn ? "Floating card & overlay material" : "悬浮卡片与浮层材质"}
          className="grid grid-cols-1 gap-2.5 pb-3 pt-1 sm:grid-cols-2"
        >
          {XTWORK_SURFACE_MATERIAL_OPTIONS.map((option, index) => {
            const selected = surfaceMaterial === option.id;
            const label = isEn ? option.labelEn : option.labelZh;
            const description = isEn ? option.descriptionEn : option.descriptionZh;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={label}
                tabIndex={selected ? 0 : -1}
                data-surface-material-option={option.id}
                onClick={() => setSurfaceMaterial(option.id)}
                onKeyDown={(event) =>
                  handleRovingKeyDown(
                    event,
                    index,
                    XTWORK_SURFACE_MATERIAL_OPTIONS.length,
                    (nextIndex) => {
                      const target = XTWORK_SURFACE_MATERIAL_OPTIONS[nextIndex];
                      if (target) setSurfaceMaterial(target.id);
                    },
                    "horizontal",
                  )
                }
                className={cn(
                  "xtwork-press flex cursor-pointer flex-col gap-2.5 rounded-xl border p-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  selected
                    ? "border-ring bg-accent/25 shadow-xs"
                    : "border-border/75 bg-card/65 hover:border-border hover:bg-accent/10",
                )}
              >
                <div className="relative overflow-hidden rounded-lg border border-border/55 bg-[linear-gradient(125deg,rgb(56_189_248/0.46)_0%,rgb(99_102_241/0.34)_45%,rgb(244_114_182/0.38)_75%,rgb(16_185_129/0.42)_100%)] p-3 dark:bg-[linear-gradient(125deg,rgb(14_116_144/0.62)_0%,rgb(67_56_202/0.52)_45%,rgb(157_23_77/0.46)_75%,rgb(5_150_105/0.52)_100%)]">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -left-3 -top-3 size-16 rounded-full bg-sky-400/55 blur-md"
                  />
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute -bottom-4 right-3 size-20 rounded-full bg-emerald-400/50 blur-md"
                  />
                  <div
                    data-xtwork-surface-preview={option.id}
                    className="relative z-1 rounded-lg border px-3 py-2"
                  >
                    <div className="text-xs font-medium text-foreground">
                      {isEn ? "Floating card" : "悬浮卡片预览"}
                    </div>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">
                      {isEn ? "Menus · Dialogs · Navigator" : "菜单 · 弹窗 · 领航员浮层"}
                    </div>
                  </div>
                </div>
                <div className="flex items-start justify-between gap-2 px-0.5">
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-xs font-medium text-foreground">{label}</div>
                    <p className="text-[11px] leading-snug text-muted-foreground">{description}</p>
                  </div>
                  {selected ? (
                    <span className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                      <CheckIcon className="size-2.5" aria-hidden="true" />
                    </span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
