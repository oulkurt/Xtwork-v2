import { useEffect, useState } from "react";
import { DicesIcon } from "lucide-react";
import "../xtwork/xtworkMotion.css";
import type { NavigatorLang } from "./leaderTypes";
import {
  CELEBRATION_DURATION_MS,
  WINKFOLD_AVATAR_SWATCHES,
  WINKFOLD_PACKS,
  WINKFOLD_PACK_LABELS,
  encodeNavigatorAvatar,
  getWinkfoldPackAvatars,
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  pickRandomNavigatorAvatar,
  type AvatarMood,
  type AvatarState,
  type WinkfoldAvatarPack,
} from "./navigatorAvatarModel";
import { NavigatorBotAvatar } from "./NavigatorBotAvatar";

export interface NavigatorAvatarEditorProps {
  readonly value: string;
  readonly leaderId?: string;
  readonly usedShapeIds?: readonly string[];
  readonly lang: NavigatorLang;
  readonly onChange: (encoded: string) => void;
}

const PREVIEW_STATES: readonly {
  readonly id: string;
  readonly state: AvatarState;
  readonly mood: AvatarMood;
  readonly labelZh: string;
  readonly labelEn: string;
}[] = [
  { id: "idle", state: "idle", mood: "neutral", labelZh: "待机", labelEn: "Idle" },
  { id: "thinking", state: "thinking", mood: "neutral", labelZh: "思考", labelEn: "Thinking" },
  { id: "working", state: "working", mood: "neutral", labelZh: "执行", labelEn: "Working" },
  { id: "done", state: "done", mood: "happy", labelZh: "庆祝", labelEn: "Celebrate" },
];

export function NavigatorAvatarEditor({
  value,
  leaderId,
  usedShapeIds,
  lang,
  onChange,
}: NavigatorAvatarEditorProps) {
  const isEn = lang === "en";
  const resolved = parseNavigatorAvatar(value, leaderId);
  const lightBody = isLightAvatarBodyColor(resolved.color);
  const [activePack, setActivePack] = useState<WinkfoldAvatarPack>(resolved.pack);
  const [previewKey, setPreviewKey] = useState<string>("idle");
  const [celebrateNonce, setCelebrateNonce] = useState<number>(0);

  const activePreview =
    PREVIEW_STATES.find((item) => item.id === previewKey) ?? PREVIEW_STATES[0]!;
  const packAvatars = getWinkfoldPackAvatars(activePack);
  const resolvedPackLabel = WINKFOLD_PACK_LABELS[resolved.pack];

  useEffect(() => {
    setActivePack(resolved.pack);
  }, [resolved.avatarId, resolved.pack]);

  useEffect(() => {
    if (previewKey !== "done") return;
    const timer = setTimeout(() => {
      setPreviewKey("idle");
    }, CELEBRATION_DURATION_MS);
    return () => clearTimeout(timer);
  }, [previewKey, celebrateNonce]);

  function handleRandomize() {
    const picked = pickRandomNavigatorAvatar({
      currentAvatarId: resolved.avatarId,
      currentPack: resolved.pack,
      usedAvatarIds: usedShapeIds,
    });
    setActivePack(picked.pack);
    onChange(picked.encoded);
  }

  return (
    <div
      data-testid="leader-avatar-editor"
      className="min-w-0 space-y-3 rounded-xl border border-border/70 bg-muted/25 p-3 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div
            data-testid="leader-avatar-editor-preview-plate"
            data-light-contrast={lightBody ? "true" : "false"}
            className={`flex size-[60px] shrink-0 items-center justify-center rounded-xl border border-border/70 shadow-2xs ${
              lightBody ? "bg-foreground/[0.08] dark:bg-white/10" : "bg-background/85"
            }`}
          >
            <NavigatorBotAvatar
              avatar={resolved.encoded}
              leaderId={leaderId}
              state={activePreview.state}
              mood={activePreview.mood}
              replayNonce={activePreview.id === "done" ? celebrateNonce : undefined}
              size={52}
              followPointer
              testId="leader-avatar-editor-preview"
            />
          </div>
          <div className="min-w-0 space-y-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-medium text-foreground">{resolved.entry.name}</span>
              <span
                data-testid="leader-avatar-editor-pack-pill"
                className="shrink-0 rounded-full border border-border/70 bg-background/80 px-1.5 py-0.5 text-[10px] leading-none text-muted-foreground"
              >
                {isEn ? resolvedPackLabel.en : resolvedPackLabel.zh}
              </span>
            </div>
            <div className="flex flex-wrap gap-1">
              {PREVIEW_STATES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`leader-avatar-preview-state-${item.id}`}
                  aria-pressed={activePreview.id === item.id}
                  onClick={() => {
                    setPreviewKey(item.id);
                    if (item.id === "done") {
                      setCelebrateNonce((prev) => prev + 1);
                    }
                  }}
                  className={`xtwork-press rounded-md px-2 py-0.5 text-[11px] transition-colors ${
                    activePreview.id === item.id
                      ? "bg-primary text-primary-foreground"
                      : "border border-border/70 bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                >
                  {isEn ? item.labelEn : item.labelZh}
                </button>
              ))}
            </div>
          </div>
        </div>

        <button
          type="button"
          data-testid="leader-avatar-randomize"
          onClick={handleRandomize}
          className="xtwork-press inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <DicesIcon className="size-3.5" aria-hidden="true" />
          {isEn ? "Randomize" : "随机换一个"}
        </button>
      </div>

      <div className="@container min-w-0 space-y-2">
        <div
          data-testid="leader-avatar-pack-tabs"
          role="tablist"
          aria-label={isEn ? "Avatar style packs" : "头像风格系列"}
          className="grid min-w-0 grid-cols-2 gap-1 rounded-lg border border-border/75 bg-muted/50 p-0.5 @[368px]:grid-cols-4 @[736px]:grid-cols-8"
        >
          {WINKFOLD_PACKS.map((pack) => {
            const label = WINKFOLD_PACK_LABELS[pack];
            const count = getWinkfoldPackAvatars(pack).length;
            const selected = activePack === pack;
            return (
              <button
                key={pack}
                type="button"
                role="tab"
                data-testid={`leader-avatar-pack-tab-${pack}`}
                aria-selected={selected}
                onClick={() => setActivePack(pack)}
                className={`xtwork-press inline-flex min-w-0 cursor-pointer items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>{isEn ? label.en : label.zh}</span>
                <span className="xtwork-tabular shrink-0 text-[10px] opacity-65">{count}</span>
              </button>
            );
          })}
        </div>

        <div
          data-testid="leader-avatar-shape-grid"
          className="grid min-w-0 grid-cols-[repeat(auto-fill,minmax(40px,1fr))] gap-1.5"
        >
          {packAvatars.map((entry) => {
            const selected = entry.id === resolved.avatarId;
            const entryLight = isLightAvatarBodyColor(entry.defaultBg);
            const thumbEncoded = encodeNavigatorAvatar(entry.id);
            return (
              <button
                key={entry.id}
                type="button"
                data-testid={`leader-avatar-shape-${entry.id}`}
                aria-label={entry.name}
                aria-pressed={selected}
                title={entry.name}
                onClick={() => {
                  const nextColor = entry.pack === resolved.pack ? resolved.customColor : null;
                  onChange(encodeNavigatorAvatar(entry.id, nextColor));
                }}
                className={`flex h-10 w-full min-w-10 items-center justify-center rounded-lg border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "border-primary bg-primary/10 ring-1 ring-primary"
                    : entryLight
                      ? "border-border/60 bg-foreground/[0.06] hover:border-border hover:bg-accent/60"
                      : "border-border/60 bg-background/70 hover:border-border hover:bg-accent/60"
                }`}
              >
                <NavigatorBotAvatar avatar={thumbEncoded} size={28} still />
              </button>
            );
          })}
        </div>
      </div>

      <div
        data-testid="leader-avatar-color-picker"
        className="flex min-w-0 flex-wrap items-center gap-2 pt-0.5"
      >
        <span className="text-[11px] text-muted-foreground">{isEn ? "Color" : "颜色"}</span>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            data-testid="leader-avatar-swatch-auto"
            aria-pressed={resolved.customColor === null}
            onClick={() => onChange(encodeNavigatorAvatar(resolved.avatarId))}
            className={`xtwork-press inline-flex h-6 items-center rounded-md border px-2 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
              resolved.customColor === null
                ? "border-primary bg-primary/12 text-foreground ring-1 ring-primary/50"
                : "border-border bg-background text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            {isEn ? "Default" : "默认"}
          </button>
          {WINKFOLD_AVATAR_SWATCHES.map((swatch, idx) => {
            const active = resolved.customColor?.toLowerCase() === swatch.toLowerCase();
            return (
              <button
                key={swatch}
                type="button"
                data-testid={`leader-avatar-swatch-${idx}`}
                aria-label={swatch}
                aria-pressed={active}
                title={swatch}
                onClick={() => onChange(encodeNavigatorAvatar(resolved.avatarId, swatch))}
                style={{ backgroundColor: swatch }}
                className={`xtwork-press xtwork-avatar-swatch size-5 rounded-full border border-foreground/20 motion-safe:transition-transform focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  active ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""
                }`}
              />
            );
          })}
          <label className="inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 text-[11px] text-foreground hover:bg-accent">
            <span>{isEn ? "Custom" : "自定义"}</span>
            <input
              type="color"
              data-testid="leader-avatar-color-input"
              aria-label={isEn ? "Custom avatar color" : "自定义头像颜色"}
              value={resolved.color}
              onChange={(event) => onChange(encodeNavigatorAvatar(resolved.avatarId, event.target.value))}
              className="size-4 cursor-pointer border-0 bg-transparent p-0"
            />
          </label>
        </div>
      </div>
    </div>
  );
}
