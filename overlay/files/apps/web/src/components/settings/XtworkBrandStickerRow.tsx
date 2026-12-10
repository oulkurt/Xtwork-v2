import { useGT } from "gt-react";
import { DicesIcon } from "lucide-react";
import { useState } from "react";
import {
  DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE,
  rerollLaunchBrandSticker,
  resolveLaunchBrandStickerId,
  useBrandStickerPreference,
  useResolvedBrandSticker,
  type XtworkBrandStickerPreference,
} from "../../lib/brandStickerPreference";
import { cn } from "../../lib/utils";
import {
  TRAZO_CURATED_STICKERS,
  TrazoSticker,
  type TrazoStickerGroup,
} from "../../vendor/brand-assets/trazo.mjs";
import { handleRovingKeyDown } from "../xtwork/useRovingTabIndex";
import { XtworkBrandWordmark } from "../xtwork/XtworkBrandWordmark";
import "../xtwork/xtworkBrand.css";
import "../xtwork/xtworkMotion.css";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type BrandStickerMode = XtworkBrandStickerPreference["mode"];
type BrandStickerFilterGroup = "all" | TrazoStickerGroup;

const MODE_OPTIONS: ReadonlyArray<{
  readonly value: BrandStickerMode;
  readonly label: string;
}> = [
  { value: "random", label: "每次启动随机" },
  { value: "pinned", label: "固定贴纸" },
  { value: "classic", label: "经典图标" },
];

const GROUP_TABS: ReadonlyArray<{
  readonly id: BrandStickerFilterGroup;
  readonly label: string;
  readonly count: number;
}> = [
  { id: "all", label: "全部", count: TRAZO_CURATED_STICKERS.length },
  {
    id: "sparks",
    label: "星光",
    count: TRAZO_CURATED_STICKERS.filter((entry) => entry.group === "sparks").length,
  },
  {
    id: "nature",
    label: "自然",
    count: TRAZO_CURATED_STICKERS.filter((entry) => entry.group === "nature").length,
  },
  {
    id: "critters",
    label: "萌物",
    count: TRAZO_CURATED_STICKERS.filter((entry) => entry.group === "critters").length,
  },
  {
    id: "treats",
    label: "好物",
    count: TRAZO_CURATED_STICKERS.filter((entry) => entry.group === "treats").length,
  },
];

export function XtworkBrandStickerRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [preference, setPreference] = useBrandStickerPreference();
  const resolvedSticker = useResolvedBrandSticker();
  const [activeGroup, setActiveGroup] = useState<BrandStickerFilterGroup>("all");

  const selectMode = (mode: BrandStickerMode) => {
    if (mode === "random") {
      setPreference(DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE);
      return;
    }
    if (mode === "classic") {
      setPreference({ mode: "classic" });
      return;
    }
    const stickerId =
      preference.mode === "pinned"
        ? preference.stickerId
        : (resolvedSticker?.id ?? resolveLaunchBrandStickerId());
    setPreference({ mode: "pinned", stickerId });
  };

  const visibleStickers =
    activeGroup === "all"
      ? TRAZO_CURATED_STICKERS
      : TRAZO_CURATED_STICKERS.filter((entry) => entry.group === activeGroup);

  const statusText = resolvedSticker
    ? `${gt("当前：")}${resolvedSticker.labelZh}`
    : gt("经典小瞳图标");

  return (
    <SettingsRow
      {...searchableSetting("setting-brand-sticker")}
      description={gt(
        "自定义左上角 XTWork! 旁的蜡笔贴纸。随机模式每次启动自动换，也可固定贴纸或切回经典图标。",
      )}
      resetAction={
        preference.mode !== DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE.mode ? (
          <SettingResetButton
            ariaLabel={gt("恢复默认启动随机贴纸")}
            onClick={() => setPreference(DEFAULT_XTWORK_BRAND_STICKER_PREFERENCE)}
          />
        ) : null
      }
      control={
        <div
          aria-label={gt("品牌贴纸模式")}
          className="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5"
          data-testid="brand-sticker-mode-group"
          role="radiogroup"
        >
          {MODE_OPTIONS.map((option, index) => {
            const active = preference.mode === option.value;
            return (
              <button
                key={option.value}
                aria-checked={active}
                className={cn(
                  "xtwork-press inline-flex cursor-pointer items-center rounded-md px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-brand-sticker-mode-option={option.value}
                onClick={() => selectMode(option.value)}
                onKeyDown={(event) =>
                  handleRovingKeyDown(
                    event,
                    index,
                    MODE_OPTIONS.length,
                    (nextIndex) => {
                      const next = MODE_OPTIONS[nextIndex];
                      if (next) selectMode(next.value);
                    },
                    "horizontal",
                  )
                }
                role="radio"
                tabIndex={active ? 0 : -1}
                type="button"
              >
                {option.label}
              </button>
            );
          })}
        </div>
      }
    >
      <div className="mt-3 space-y-2.5 pb-2.5">
        <div
          data-testid="brand-sticker-preview"
          className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/70 bg-muted/25 px-3 py-2.5"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <div className="inline-flex items-center rounded-lg border border-border/70 bg-sidebar px-3 py-1.5 text-foreground shadow-2xs">
              <XtworkBrandWordmark size="preview" />
            </div>
            <span
              data-testid="brand-sticker-status"
              className="truncate text-xs text-muted-foreground"
            >
              {statusText}
            </span>
          </div>
          {preference.mode === "random" ? (
            <button
              type="button"
              data-testid="brand-sticker-shuffle"
              onClick={() => {
                rerollLaunchBrandSticker();
              }}
              className="xtwork-press inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/75 bg-background px-2.5 py-1 text-xs font-medium text-foreground shadow-2xs transition-colors outline-none hover:bg-accent/45 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <DicesIcon className="size-3.5" aria-hidden="true" />
              <span>{gt("换一张")}</span>
            </button>
          ) : null}
        </div>

        <div
          data-testid="brand-sticker-picker"
          className="space-y-2.5 rounded-xl border border-border/65 bg-background/60 p-2.5"
        >
          <div
            role="tablist"
            aria-label={gt("贴纸分类")}
            className="flex flex-wrap items-center gap-1"
          >
            {GROUP_TABS.map((tab, index) => {
              const active = activeGroup === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  tabIndex={active ? 0 : -1}
                  data-testid={`brand-sticker-group-${tab.id}`}
                  onClick={() => setActiveGroup(tab.id)}
                  onKeyDown={(event) =>
                    handleRovingKeyDown(
                      event,
                      index,
                      GROUP_TABS.length,
                      (nextIndex) => {
                        const next = GROUP_TABS[nextIndex];
                        if (next) setActiveGroup(next.id);
                      },
                      "horizontal",
                    )
                  }
                  className={cn(
                    "xtwork-press inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    active
                      ? "bg-muted text-foreground shadow-2xs"
                      : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
                  )}
                >
                  <span>{tab.label}</span>
                  <span className="xtwork-tabular text-[11px] opacity-75">{`(${tab.count})`}</span>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-[repeat(auto-fill,minmax(40px,1fr))] gap-1.5">
            {visibleStickers.map((entry) => {
              const isSelected =
                preference.mode === "pinned" && preference.stickerId === entry.id;
              const isLaunchActive =
                preference.mode === "random" && resolvedSticker?.id === entry.id;
              return (
                <button
                  key={entry.id}
                  type="button"
                  title={entry.labelZh}
                  aria-label={entry.labelZh}
                  aria-pressed={isSelected}
                  data-testid={`brand-sticker-option-${entry.id}`}
                  data-launch-active={isLaunchActive ? "true" : undefined}
                  onClick={() => setPreference({ mode: "pinned", stickerId: entry.id })}
                  className={cn(
                    "xtwork-press xtwork-sticker-tile flex h-10 w-full cursor-pointer items-center justify-center rounded-lg border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                    isSelected
                      ? "border-ring bg-accent/35 shadow-2xs"
                      : isLaunchActive
                        ? "border-ring/50 bg-accent/15 hover:border-ring/75 hover:bg-accent/25"
                        : "border-border/60 bg-card/55 hover:border-border hover:bg-accent/15",
                  )}
                >
                  <TrazoSticker
                    def={entry.def}
                    size={22}
                    className="xtwork-sticker-tile-glyph xtwork-brand-sticker"
                  />
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </SettingsRow>
  );
}
