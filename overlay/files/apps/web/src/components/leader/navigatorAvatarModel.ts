import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  WINKFOLD_ALL_AVATARS,
  type WinkfoldAvatarPack,
  type WinkfoldCompiledAvatar,
} from "../../vendor/brand-assets/winkfold.mjs";
import type { RemoteImChannel } from "../settings/remoteImThemes";
import {
  navigatorChannelLabel,
  type LeaderConnectionSummary,
  type NavigatorLang,
} from "./leaderTypes";

export type AvatarState = "idle" | "thinking" | "working" | "waiting" | "blocked" | "done";
export type AvatarMood = "neutral" | "happy";
export type { WinkfoldAvatarPack, WinkfoldCompiledAvatar };

export const WINKFOLD_PACKS = ["doodles", "blocks", "profiles", "bloom"] as const;

export const WINKFOLD_PACK_LABELS: Readonly<
  Record<WinkfoldAvatarPack, { readonly zh: string; readonly en: string }>
> = {
  doodles: { zh: "涂鸦", en: "Doodles" },
  blocks: { zh: "积木", en: "Blocks" },
  profiles: { zh: "肖像", en: "Profiles" },
  bloom: { zh: "柔光", en: "Bloom" },
};

export const WINKFOLD_AVATAR_CATALOG: readonly WinkfoldCompiledAvatar[] = WINKFOLD_ALL_AVATARS;

export const WINKFOLD_AVATAR_SWATCHES: readonly string[] = [
  "#f2b562",
  "#ee774d",
  "#108dfb",
  "#743fe5",
  "#00c48c",
  "#fa4d88",
  "#f5b700",
  "#00b8c9",
  "#a3b18a",
  "#3f3f46",
];

export const NAVIGATOR_NICKNAMES_ZH = [
  "麦芽",
  "阿星",
  "栗子",
  "青柠",
  "柚子",
  "布丁",
  "团子",
  "小橘",
  "桃桃",
  "芋圆",
  "豆包",
  "芝麻",
  "糯米",
  "薄荷",
  "松果",
  "可可",
  "泡泡",
  "云朵",
  "小鹿",
  "麻薯",
  "琥珀",
  "阿茶",
  "奶糖",
  "年糕",
  "椰椰",
  "橘子",
  "小满",
  "阿禾",
  "晴天",
  "花卷",
  "小葵",
  "豆芽",
  "木棉",
  "风铃",
  "焦糖",
  "星河",
] as const;

export const NAVIGATOR_NICKNAMES_EN = [
  "Milo",
  "Lumi",
  "Sora",
  "Nori",
  "Mochi",
  "Pip",
  "Kiko",
  "Yuzu",
  "Tofu",
  "Boba",
  "Cleo",
  "Juni",
  "Kuma",
  "Poko",
  "Riku",
  "Taro",
  "Wren",
  "Zuzu",
  "Biscuit",
  "Clover",
  "Dori",
  "Fig",
  "Hazel",
  "Maple",
  "Olive",
  "Pebble",
  "Sage",
  "Sunny",
  "Tilly",
  "Willow",
] as const;

export interface ResolvedNavigatorAvatar {
  readonly kind: "winkfold";
  readonly avatarId: string;
  readonly pack: WinkfoldAvatarPack;
  readonly slug: string;
  readonly shapeId: string;
  readonly color: string;
  readonly customColor: string | null;
  readonly entry: WinkfoldCompiledAvatar;
  readonly encoded: string;
}

export interface NavigatorAvatarShuffleOptions {
  readonly currentAvatarId?: string | undefined;
  readonly currentShapeId?: string | undefined;
  readonly currentPack?: WinkfoldAvatarPack | undefined;
  readonly usedAvatarIds?: readonly string[] | undefined;
  readonly usedShapeIds?: readonly string[] | undefined;
  readonly pack?: WinkfoldAvatarPack | undefined;
  readonly random?: (() => number) | undefined;
  readonly bag?: NavigatorAvatarShuffleBag | undefined;
}

export interface RandomNavigatorAvatarPick {
  readonly avatarId: string;
  readonly shapeId: string;
  readonly pack: WinkfoldAvatarPack;
  readonly slug: string;
  readonly color: string;
  readonly customColor: null;
  readonly encoded: string;
}

export interface NavigatorChannelBadge {
  readonly platform: RemoteImChannel;
  readonly label: string;
  readonly online: boolean;
}

export interface ResolveNavigatorBoundChannelsInput {
  readonly connections: readonly LeaderConnectionSummary[];
  readonly boundPlatforms?: readonly string[] | undefined;
  readonly bindings?:
    | readonly {
        readonly platform?: string | null | undefined;
        readonly claimed?: boolean | undefined;
      }[]
    | undefined;
  readonly lang: NavigatorLang;
}

export type NavigatorWorkState = Exclude<AvatarState, "done">;

export interface NavigatorThreadSignal {
  readonly status?: string | null | undefined;
  readonly runtimeStatus?: string | null | undefined;
  readonly activityRunStatus?: string | null | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly pendingRuntimeRequest?: unknown | null | undefined;
  readonly latestRunId?: string | null | undefined;
  readonly latestRunCompletedAt?: unknown | null | undefined;
  readonly latestRunStopRequested?: boolean | undefined;
  readonly hasAwaitedBackgroundWork?: boolean | undefined;
}

export function extractPinnedThreadSignal(shell: {
  readonly runtime?: { readonly status?: string | null | undefined } | null | undefined;
  readonly blockedOnThreadWait?: boolean | undefined;
  readonly pendingBackgroundTasks?: Parameters<typeof backgroundWorkHoldsCompletion>[0] | undefined;
  readonly source: {
    readonly status?: string | null | undefined;
    readonly activityRunStatus?: string | null | undefined;
    readonly blockedOnThreadWait?: boolean | undefined;
    readonly pendingRuntimeRequest?: unknown | null | undefined;
    readonly latestRunId?: string | null | undefined;
    readonly latestRunCompletedAt?: unknown | null | undefined;
    readonly latestRunStopRequested?: boolean | undefined;
  };
}): NavigatorThreadSignal {
  const hasAwaitedBackgroundWork =
    backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? []) ||
    (shell.source.status === "completed" && shell.runtime?.status === "idle");
  return {
    status: shell.source.status,
    runtimeStatus: shell.runtime?.status ?? null,
    activityRunStatus: shell.source.activityRunStatus,
    blockedOnThreadWait: shell.blockedOnThreadWait ?? shell.source.blockedOnThreadWait,
    pendingRuntimeRequest: shell.source.pendingRuntimeRequest,
    latestRunId: shell.source.latestRunId,
    latestRunCompletedAt: shell.source.latestRunCompletedAt,
    latestRunStopRequested: shell.source.latestRunStopRequested,
    hasAwaitedBackgroundWork,
  };
}

export interface NavigatorWorkSignals {
  readonly leaderStatus: "active" | "paused" | "archived";
  readonly pinnedThread?: NavigatorThreadSignal | null | undefined;
  readonly runningCount: number;
  readonly startingCount?: number | undefined;
  readonly waitingCount?: number | undefined;
  readonly failedCount?: number | undefined;
  readonly pendingApprovalCount: number;
  readonly pausedPendingCount: number;
  readonly needsYouCount: number;
  readonly latestCompletedKey?: string | null | undefined;
  readonly latestCompletedAtMs?: number | null | undefined;
  readonly awarenessScopeKey?: string | null | undefined;
}

export interface NavigatorAvatarControllerState {
  readonly hydrated: boolean;
  readonly lastPinnedCompletedRunId: string | null;
  readonly lastServerCompletedKey: string | null;
  readonly lastServerCompletedAtMs: number | null;
  readonly lastAwarenessScopeKey: string | null;
  readonly celebrateUntilMs: number | null;
  readonly displayedState: NavigatorWorkState;
  readonly dwellUntilMs: number | null;
}

export interface NavigatorAvatarPresentation {
  readonly state: AvatarState;
  readonly mood: AvatarMood;
  readonly nextWakeMs: number | null;
}

export const CELEBRATION_DURATION_MS = 1350;
export const DOWNGRADE_DWELL_MS = 900;

export const INITIAL_NAVIGATOR_AVATAR_CONTROLLER_STATE: NavigatorAvatarControllerState = {
  hydrated: false,
  lastPinnedCompletedRunId: null,
  lastServerCompletedKey: null,
  lastServerCompletedAtMs: null,
  lastAwarenessScopeKey: null,
  celebrateUntilMs: null,
  displayedState: "idle",
  dwellUntilMs: null,
};

const DEFAULT_WINKFOLD_AVATAR_ID = "doodles/sparkling";
const WF_AVATAR_PATTERN =
  /^wf:v1:(doodles|blocks|profiles|bloom):([a-z0-9-]+)(?::(#[0-9a-f]{3}|#[0-9a-f]{6}))?$/i;
const LEGACY_BOT_AVATAR_PATTERN =
  /^bot:v1:([a-zA-Z0-9_-]+):(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6})(?::(#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}))?$/;
const NAVIGATOR_CHANNEL_ORDER: readonly RemoteImChannel[] = ["wechat", "feishu", "wecom"];
const WORK_STATE_SEVERITY: Readonly<Record<NavigatorWorkState, number>> = {
  idle: 0,
  thinking: 1,
  working: 2,
  waiting: 3,
  blocked: 4,
};

const AVATAR_BY_ID = new Map<string, WinkfoldCompiledAvatar>();
const AVATAR_BY_COLON_KEY = new Map<string, WinkfoldCompiledAvatar>();
const AVATAR_BY_SLUG = new Map<string, WinkfoldCompiledAvatar>();
const AVATARS_BY_PACK: Readonly<Record<WinkfoldAvatarPack, readonly WinkfoldCompiledAvatar[]>> = (() => {
  const buckets: Record<WinkfoldAvatarPack, WinkfoldCompiledAvatar[]> = {
    doodles: [],
    blocks: [],
    profiles: [],
    bloom: [],
  };
  for (const entry of WINKFOLD_AVATAR_CATALOG) {
    AVATAR_BY_ID.set(entry.id.toLowerCase(), entry);
    AVATAR_BY_COLON_KEY.set(`${entry.pack}:${entry.slug}`.toLowerCase(), entry);
    if (!AVATAR_BY_SLUG.has(entry.slug.toLowerCase())) {
      AVATAR_BY_SLUG.set(entry.slug.toLowerCase(), entry);
    }
    buckets[entry.pack].push(entry);
  }
  return buckets;
})();

export function getWinkfoldAvatarEntry(avatarIdOrPackSlug: string): WinkfoldCompiledAvatar | undefined {
  const key = avatarIdOrPackSlug.trim().toLowerCase();
  if (!key) return undefined;
  return AVATAR_BY_ID.get(key) ?? AVATAR_BY_COLON_KEY.get(key) ?? AVATAR_BY_SLUG.get(key);
}

export function getWinkfoldPackAvatars(pack: WinkfoldAvatarPack): readonly WinkfoldCompiledAvatar[] {
  return AVATARS_BY_PACK[pack];
}

function getDefaultWinkfoldEntry(): WinkfoldCompiledAvatar {
  const entry = getWinkfoldAvatarEntry(DEFAULT_WINKFOLD_AVATAR_ID) ?? WINKFOLD_AVATAR_CATALOG[0];
  if (!entry) {
    throw new Error("WINKFOLD_AVATAR_CATALOG must contain at least one entry");
  }
  return entry;
}

function normalizeHexColor(raw: string): string | null {
  const trimmed = raw.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return null;
  const digits = match[1];
  if (!digits) return null;
  if (digits.length === 3) {
    const r = digits.charAt(0);
    const g = digits.charAt(1);
    const b = digits.charAt(2);
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return `#${digits.toLowerCase()}`;
}

function parseHexRgb(hex: string): readonly [number, number, number] | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const r = Number.parseInt(normalized.slice(1, 3), 16);
  const g = Number.parseInt(normalized.slice(3, 5), 16);
  const b = Number.parseInt(normalized.slice(5, 7), 16);
  return [r, g, b];
}

function srgbChannelToLinear(channel255: number): number {
  const srgb = channel255 / 255;
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number | null {
  const rgb = parseHexRgb(hex);
  if (!rgb) return null;
  const r = srgbChannelToLinear(rgb[0]);
  const g = srgbChannelToLinear(rgb[1]);
  const b = srgbChannelToLinear(rgb[2]);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function isLightAvatarBodyColor(hex: string): boolean {
  const luminance = relativeLuminance(hex);
  return luminance !== null && luminance >= 0.72;
}

export function encodeNavigatorAvatar(avatarId: string, color?: string | null): string {
  const entry = getWinkfoldAvatarEntry(avatarId) ?? getDefaultWinkfoldEntry();
  if (typeof color === "string") {
    const trimmed = color.trim();
    if (trimmed.toLowerCase() !== "auto") {
      const normalizedColor = normalizeHexColor(trimmed);
      if (normalizedColor) {
        return `wf:v1:${entry.pack}:${entry.slug}:${normalizedColor}`;
      }
    }
  }
  return `wf:v1:${entry.pack}:${entry.slug}`;
}

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function buildResolvedAvatar(
  entry: WinkfoldCompiledAvatar,
  customColor: string | null,
): ResolvedNavigatorAvatar {
  const defaultColor = normalizeHexColor(entry.defaultBg) ?? entry.defaultBg.trim().toLowerCase();
  const effectiveColor = customColor ?? defaultColor;
  return {
    kind: "winkfold",
    avatarId: entry.id,
    pack: entry.pack,
    slug: entry.slug,
    shapeId: entry.id,
    color: effectiveColor,
    customColor,
    entry,
    encoded: encodeNavigatorAvatar(entry.id, customColor),
  };
}

export function parseNavigatorAvatar(
  rawAvatar: string | null | undefined,
  leaderId?: string,
): ResolvedNavigatorAvatar {
  const trimmedRaw = typeof rawAvatar === "string" ? rawAvatar.trim() : "";
  const wfMatch = WF_AVATAR_PATTERN.exec(trimmedRaw);
  if (wfMatch) {
    const rawPack = wfMatch[1];
    const rawSlug = wfMatch[2];
    const rawColor = wfMatch[3];
    if (rawPack && rawSlug) {
      const entry = getWinkfoldAvatarEntry(`${rawPack.toLowerCase()}/${rawSlug.toLowerCase()}`);
      if (entry) {
        const customColor = rawColor ? normalizeHexColor(rawColor) : null;
        return buildResolvedAvatar(entry, customColor);
      }
    }
  }

  const trimmedLeaderId = typeof leaderId === "string" ? leaderId.trim() : "";
  if (trimmedLeaderId === "leader-default" || (!trimmedRaw && !trimmedLeaderId)) {
    return buildResolvedAvatar(getDefaultWinkfoldEntry(), null);
  }

  const seed = trimmedLeaderId || trimmedRaw;
  const count = WINKFOLD_AVATAR_CATALOG.length;
  const index = count > 0 ? fnv1a32(seed) % count : 0;
  const entry = WINKFOLD_AVATAR_CATALOG[index] ?? getDefaultWinkfoldEntry();

  const legacyMatch = LEGACY_BOT_AVATAR_PATTERN.exec(trimmedRaw);
  const legacyColor = legacyMatch?.[2] ? normalizeHexColor(legacyMatch[2]) : null;
  const preservedColor = legacyColor && entry.pack !== "profiles" ? legacyColor : null;
  return buildResolvedAvatar(entry, preservedColor);
}

function clampRandomIndex(randomValue: number, length: number): number {
  if (length <= 1) return 0;
  const bounded = Number.isFinite(randomValue) ? randomValue : 0;
  const clamped = Math.min(Math.max(bounded, 0), 0.999999999999);
  return Math.floor(clamped * length);
}

function fisherYatesShuffle(items: readonly string[], rng: () => number): string[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = clampRandomIndex(rng(), i + 1);
    const current = result[i];
    const swap = result[j];
    if (current !== undefined && swap !== undefined) {
      result[i] = swap;
      result[j] = current;
    }
  }
  return result;
}

export class NavigatorAvatarShuffleBag {
  private readonly avatarIds: readonly string[];
  private queue: string[] = [];
  private lastAvatarId: string | null = null;
  private lastPack: WinkfoldAvatarPack | null = null;

  constructor(avatarIds?: readonly string[]) {
    const source =
      avatarIds && avatarIds.length > 0
        ? avatarIds
        : WINKFOLD_AVATAR_CATALOG.map((entry) => entry.id);
    this.avatarIds = [...new Set(source)];
  }

  get remaining(): number {
    return this.queue.length;
  }

  reset(): void {
    this.queue = [];
    this.lastAvatarId = null;
    this.lastPack = null;
  }

  private refill(
    avoidAvatarId: string | undefined,
    avoidPack: WinkfoldAvatarPack | undefined,
    rng: () => number,
  ): void {
    const shuffled = fisherYatesShuffle(this.avatarIds, rng);
    if (shuffled.length > 1) {
      const firstId = shuffled[0];
      const firstPack = firstId ? getWinkfoldAvatarEntry(firstId)?.pack : undefined;
      const needsIdSwap = avoidAvatarId !== undefined && firstId === avoidAvatarId;
      const needsPackSwap = avoidPack !== undefined && firstPack === avoidPack;
      if (needsIdSwap || needsPackSwap) {
        const candidates: number[] = [];
        for (let i = 1; i < shuffled.length; i += 1) {
          const candidateId = shuffled[i];
          if (!candidateId || candidateId === avoidAvatarId) continue;
          if (avoidPack && getWinkfoldAvatarEntry(candidateId)?.pack === avoidPack) continue;
          candidates.push(i);
        }
        if (candidates.length === 0 && needsIdSwap) {
          for (let i = 1; i < shuffled.length; i += 1) {
            if (shuffled[i] !== avoidAvatarId) {
              candidates.push(i);
            }
          }
        }
        if (candidates.length > 0) {
          const swapIndex = candidates[clampRandomIndex(rng(), candidates.length)];
          if (swapIndex !== undefined && firstId !== undefined) {
            const replacement = shuffled[swapIndex];
            if (replacement !== undefined) {
              shuffled[0] = replacement;
              shuffled[swapIndex] = firstId;
            }
          }
        }
      }
    }
    this.queue = shuffled;
  }

  next(options?: {
    readonly currentAvatarId?: string | undefined;
    readonly currentShapeId?: string | undefined;
    readonly currentPack?: WinkfoldAvatarPack | undefined;
    readonly usedAvatarIds?: readonly string[] | undefined;
    readonly usedShapeIds?: readonly string[] | undefined;
    readonly pack?: WinkfoldAvatarPack | undefined;
    readonly random?: (() => number) | undefined;
  }): string {
    const rng = options?.random ?? Math.random;
    const avoidId = options?.currentAvatarId ?? options?.currentShapeId ?? this.lastAvatarId ?? undefined;
    const pinnedPack = options?.pack;
    const avoidPack = pinnedPack
      ? undefined
      : (options?.currentPack ??
        (avoidId ? getWinkfoldAvatarEntry(avoidId)?.pack : undefined) ??
        this.lastPack ??
        undefined);
    const usedSet = new Set<string>([
      ...(options?.usedAvatarIds ?? []),
      ...(options?.usedShapeIds ?? []),
    ]);

    const matchesPack = (id: string) =>
      !pinnedPack || getWinkfoldAvatarEntry(id)?.pack === pinnedPack;

    if (this.queue.length === 0) {
      this.refill(avoidId, avoidPack, rng);
    }

    const findBestInQueue = (): number => {
      if (usedSet.size > 0) {
        if (avoidPack) {
          const idx = this.queue.findIndex(
            (id) =>
              matchesPack(id) &&
              id !== avoidId &&
              !usedSet.has(id) &&
              getWinkfoldAvatarEntry(id)?.pack !== avoidPack,
          );
          if (idx !== -1) return idx;
        }
        const unusedIdx = this.queue.findIndex(
          (id) => matchesPack(id) && id !== avoidId && !usedSet.has(id),
        );
        if (unusedIdx !== -1) return unusedIdx;
      }
      return -1;
    };

    let pickedIndex = findBestInQueue();

    if (pickedIndex === -1 && usedSet.size > 0) {
      const hasUnusedInPool = this.avatarIds.some(
        (id) => matchesPack(id) && id !== avoidId && !usedSet.has(id),
      );
      if (hasUnusedInPool) {
        this.refill(avoidId, avoidPack, rng);
        pickedIndex = findBestInQueue();
      }
    }

    if (pickedIndex === -1 && avoidPack) {
      pickedIndex = this.queue.findIndex(
        (id) =>
          matchesPack(id) &&
          id !== avoidId &&
          getWinkfoldAvatarEntry(id)?.pack !== avoidPack,
      );
    }

    if (pickedIndex === -1) {
      pickedIndex = this.queue.findIndex((id) => matchesPack(id) && id !== avoidId);
      if (pickedIndex === -1) {
        const hasDifferentInPool = this.avatarIds.some((id) => matchesPack(id) && id !== avoidId);
        if (hasDifferentInPool) {
          this.refill(avoidId, avoidPack, rng);
          if (avoidPack) {
            pickedIndex = this.queue.findIndex(
              (id) =>
                matchesPack(id) &&
                id !== avoidId &&
                getWinkfoldAvatarEntry(id)?.pack !== avoidPack,
            );
          }
          if (pickedIndex === -1) {
            pickedIndex = this.queue.findIndex((id) => matchesPack(id) && id !== avoidId);
          }
        }
      }
    }

    if (pickedIndex === -1 && pinnedPack) {
      pickedIndex = this.queue.findIndex(matchesPack);
      if (pickedIndex === -1 && this.avatarIds.some(matchesPack)) {
        this.refill(avoidId, avoidPack, rng);
        pickedIndex = this.queue.findIndex(matchesPack);
      }
    }

    if (pickedIndex === -1) {
      pickedIndex = 0;
    }

    const [picked] = this.queue.splice(pickedIndex, 1);
    const resolved = picked ?? this.avatarIds[0] ?? DEFAULT_WINKFOLD_AVATAR_ID;
    this.lastAvatarId = resolved;
    this.lastPack = getWinkfoldAvatarEntry(resolved)?.pack ?? null;
    return resolved;
  }
}

let defaultShuffleBag: NavigatorAvatarShuffleBag | null = null;
const defaultPackShuffleBags = new Map<WinkfoldAvatarPack, NavigatorAvatarShuffleBag>();

function getDefaultShuffleBag(pack?: WinkfoldAvatarPack): NavigatorAvatarShuffleBag {
  if (pack) {
    let bag = defaultPackShuffleBags.get(pack);
    if (!bag) {
      bag = new NavigatorAvatarShuffleBag(getWinkfoldPackAvatars(pack).map((entry) => entry.id));
      defaultPackShuffleBags.set(pack, bag);
    }
    return bag;
  }
  if (!defaultShuffleBag) {
    defaultShuffleBag = new NavigatorAvatarShuffleBag();
  }
  return defaultShuffleBag;
}

export function pickRandomNavigatorAvatar(
  options?: NavigatorAvatarShuffleOptions,
): RandomNavigatorAvatarPick {
  const rng = options?.random ?? Math.random;
  const bag = options?.bag ?? getDefaultShuffleBag(options?.pack);
  const avatarId = bag.next({
    currentAvatarId: options?.currentAvatarId,
    currentShapeId: options?.currentShapeId,
    currentPack: options?.currentPack,
    usedAvatarIds: options?.usedAvatarIds,
    usedShapeIds: options?.usedShapeIds,
    pack: options?.pack,
    random: rng,
  });
  const entry = getWinkfoldAvatarEntry(avatarId) ?? getDefaultWinkfoldEntry();
  const color = normalizeHexColor(entry.defaultBg) ?? entry.defaultBg.trim().toLowerCase();
  return {
    avatarId: entry.id,
    shapeId: entry.id,
    pack: entry.pack,
    slug: entry.slug,
    color,
    customColor: null,
    encoded: encodeNavigatorAvatar(entry.id),
  };
}

export function pickRandomNavigatorName(options: {
  readonly lang: NavigatorLang;
  readonly existingNames?: readonly string[] | undefined;
  readonly currentName?: string | undefined;
  readonly random?: (() => number) | undefined;
}): string {
  const pool = options.lang === "en" ? NAVIGATOR_NICKNAMES_EN : NAVIGATOR_NICKNAMES_ZH;
  const rng = options.random ?? Math.random;
  const taken = new Set<string>();
  for (const name of options.existingNames ?? []) {
    const normalized = name.trim().toLowerCase();
    if (normalized) {
      taken.add(normalized);
    }
  }
  const currentNorm = (options.currentName ?? "").trim().toLowerCase();

  const available = pool.filter(
    (candidate) =>
      !taken.has(candidate.toLowerCase()) && candidate.toLowerCase() !== currentNorm,
  );
  if (available.length > 0) {
    return available[clampRandomIndex(rng(), available.length)] ?? pool[0];
  }

  const startOffset = clampRandomIndex(rng(), pool.length);
  for (let suffix = 2; suffix < 10000; suffix += 1) {
    for (let i = 0; i < pool.length; i += 1) {
      const base = pool[(startOffset + i) % pool.length] ?? pool[0];
      const candidate = `${base}${suffix}`;
      const normalized = candidate.toLowerCase();
      if (!taken.has(normalized) && normalized !== currentNorm) {
        return candidate;
      }
    }
  }
  return `${pool[0]}${Date.now()}`;
}

function isRemoteImChannel(value: unknown): value is RemoteImChannel {
  return value === "wechat" || value === "feishu" || value === "wecom";
}

export function isConnectionStrictlyOnline(conn: LeaderConnectionSummary): boolean {
  if (
    conn.paused === true ||
    conn.leaderPaused === true ||
    conn.syncPending === true ||
    conn.lifecycleState === "pairing" ||
    conn.lifecycleState === "idle"
  ) {
    return false;
  }
  return conn.state === "connected";
}

export function isConnectionBound(conn: LeaderConnectionSummary): boolean {
  if (conn.lifecycleState === "pairing" || conn.lifecycleState === "idle") {
    return false;
  }
  return true;
}

export function resolveNavigatorBoundChannels(
  input: ResolveNavigatorBoundChannelsInput,
): readonly NavigatorChannelBadge[] {
  const boundPlatforms = new Set<RemoteImChannel>();
  for (const conn of input.connections) {
    if (isRemoteImChannel(conn.platform) && isConnectionBound(conn)) {
      boundPlatforms.add(conn.platform);
    }
  }
  if (input.boundPlatforms !== undefined) {
    for (const platform of input.boundPlatforms) {
      if (isRemoteImChannel(platform)) {
        boundPlatforms.add(platform);
      }
    }
  } else if (input.bindings) {
    for (const binding of input.bindings) {
      if (binding.claimed !== false && isRemoteImChannel(binding.platform)) {
        boundPlatforms.add(binding.platform);
      }
    }
  }
  const badges: NavigatorChannelBadge[] = [];
  for (const platform of NAVIGATOR_CHANNEL_ORDER) {
    if (!boundPlatforms.has(platform)) continue;
    const online = input.connections.some(
      (conn) => conn.platform === platform && isConnectionStrictlyOnline(conn),
    );
    badges.push({
      platform,
      label: navigatorChannelLabel(platform, input.lang),
      online,
    });
  }
  return badges;
}

export function createNavigatorAvatarControllerState(): NavigatorAvatarControllerState {
  return { ...INITIAL_NAVIGATOR_AVATAR_CONTROLLER_STATE };
}

function resolveEffectivePinnedStatus(pinned: NavigatorThreadSignal | null | undefined): string | null {
  if (!pinned) return null;
  if (typeof pinned.runtimeStatus === "string" && pinned.runtimeStatus.length > 0) {
    return pinned.runtimeStatus;
  }
  return typeof pinned.status === "string" && pinned.status.length > 0 ? pinned.status : null;
}

export function rollupNavigatorWorkState(signals: NavigatorWorkSignals): NavigatorWorkState {
  const pinned = signals.pinnedThread;
  const effectivePinnedStatus = resolveEffectivePinnedStatus(pinned);
  if ((signals.failedCount ?? 0) > 0 || pinned?.status === "failed" || effectivePinnedStatus === "failed") {
    return "blocked";
  }
  if (
    signals.leaderStatus === "paused" ||
    signals.pendingApprovalCount > 0 ||
    (signals.waitingCount ?? 0) > 0 ||
    signals.pausedPendingCount > 0 ||
    signals.needsYouCount > 0 ||
    Boolean(pinned?.pendingRuntimeRequest) ||
    pinned?.blockedOnThreadWait === true ||
    effectivePinnedStatus === "waiting" ||
    pinned?.activityRunStatus === "waiting"
  ) {
    return "waiting";
  }
  const activeRunningCount = signals.runningCount - (signals.startingCount ?? 0);
  if (
    pinned?.activityRunStatus === "running" ||
    effectivePinnedStatus === "running" ||
    activeRunningCount > 0
  ) {
    return "working";
  }
  if (
    pinned?.activityRunStatus === "preparing" ||
    pinned?.activityRunStatus === "starting" ||
    effectivePinnedStatus === "queued" ||
    effectivePinnedStatus === "preparing" ||
    effectivePinnedStatus === "starting" ||
    (signals.startingCount ?? 0) > 0
  ) {
    return "thinking";
  }
  return "idle";
}

function normalizeNonEmptyString(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeFiniteTimestamp(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function stepNavigatorAvatarController(
  prev: NavigatorAvatarControllerState,
  input: NavigatorWorkSignals,
  nowMs: number,
): NavigatorAvatarControllerState {
  const rolledUp = rollupNavigatorWorkState(input);
  const pinnedRunId = normalizeNonEmptyString(input.pinnedThread?.latestRunId);
  const effectivePinnedStatus = resolveEffectivePinnedStatus(input.pinnedThread);
  const pinnedIsCompleted = effectivePinnedStatus === "completed" && pinnedRunId !== null;
  const serverKey = normalizeNonEmptyString(input.latestCompletedKey);
  const serverAtMs = normalizeFiniteTimestamp(input.latestCompletedAtMs);
  const scopeKey = normalizeNonEmptyString(input.awarenessScopeKey);

  const nextPinnedCompletedRunId = pinnedIsCompleted ? pinnedRunId : prev.lastPinnedCompletedRunId;

  if (!prev.hydrated) {
    return {
      hydrated: true,
      lastPinnedCompletedRunId: nextPinnedCompletedRunId,
      lastServerCompletedKey: serverKey,
      lastServerCompletedAtMs: serverAtMs,
      lastAwarenessScopeKey: scopeKey,
      celebrateUntilMs: null,
      displayedState: rolledUp,
      dwellUntilMs: null,
    };
  }

  const scopeChanged = scopeKey !== prev.lastAwarenessScopeKey;
  let serverCompletedEdge = false;
  let nextServerCompletedKey = prev.lastServerCompletedKey;
  let nextServerCompletedAtMs = prev.lastServerCompletedAtMs;

  if (scopeChanged) {
    nextServerCompletedKey = serverKey;
    nextServerCompletedAtMs = serverAtMs;
  } else if (serverKey !== null) {
    if (serverAtMs !== null && prev.lastServerCompletedAtMs !== null) {
      if (
        serverAtMs > prev.lastServerCompletedAtMs ||
        (serverAtMs === prev.lastServerCompletedAtMs && serverKey !== prev.lastServerCompletedKey)
      ) {
        serverCompletedEdge = true;
        nextServerCompletedKey = serverKey;
        nextServerCompletedAtMs = serverAtMs;
      }
    } else if (serverKey !== prev.lastServerCompletedKey) {
      serverCompletedEdge = true;
      nextServerCompletedKey = serverKey;
      nextServerCompletedAtMs = serverAtMs ?? prev.lastServerCompletedAtMs;
    }
  }

  const pinnedAwaitsBackgroundWork =
    input.pinnedThread?.hasAwaitedBackgroundWork === true ||
    (input.pinnedThread?.status === "completed" && input.pinnedThread?.runtimeStatus === "idle");
  const pinnedCompletedEdge =
    pinnedIsCompleted &&
    !pinnedAwaitsBackgroundWork &&
    pinnedRunId !== prev.lastPinnedCompletedRunId &&
    input.pinnedThread?.latestRunStopRequested !== true;
  const completionEdge = pinnedCompletedEdge || serverCompletedEdge;

  const wasCelebrating = prev.celebrateUntilMs !== null && nowMs < prev.celebrateUntilMs;
  let celebrateUntilMs: number | null;
  if (rolledUp !== "idle" || pinnedAwaitsBackgroundWork) {
    celebrateUntilMs = null;
  } else if (wasCelebrating) {
    celebrateUntilMs = prev.celebrateUntilMs;
  } else if (completionEdge) {
    celebrateUntilMs = nowMs + CELEBRATION_DURATION_MS;
  } else {
    celebrateUntilMs = null;
  }

  const isCelebratingNow = celebrateUntilMs !== null && nowMs < celebrateUntilMs;
  const prevSeverity = WORK_STATE_SEVERITY[prev.displayedState];
  const nextSeverity = WORK_STATE_SEVERITY[rolledUp];

  let displayedState: NavigatorWorkState;
  let dwellUntilMs: number | null;

  if (rolledUp === prev.displayedState) {
    displayedState = rolledUp;
    dwellUntilMs = null;
  } else if (nextSeverity > prevSeverity) {
    displayedState = rolledUp;
    dwellUntilMs = null;
  } else if (prev.displayedState === "working" || prev.displayedState === "thinking") {
    if (isCelebratingNow && rolledUp === "idle") {
      displayedState = "idle";
      dwellUntilMs = null;
    } else if (prev.dwellUntilMs === null) {
      displayedState = prev.displayedState;
      dwellUntilMs = nowMs + DOWNGRADE_DWELL_MS;
    } else if (nowMs < prev.dwellUntilMs) {
      displayedState = prev.displayedState;
      dwellUntilMs = prev.dwellUntilMs;
    } else {
      displayedState = rolledUp;
      dwellUntilMs = null;
    }
  } else {
    displayedState = rolledUp;
    dwellUntilMs = null;
  }

  if (
    prev.hydrated &&
    prev.lastPinnedCompletedRunId === nextPinnedCompletedRunId &&
    prev.lastServerCompletedKey === nextServerCompletedKey &&
    prev.lastServerCompletedAtMs === nextServerCompletedAtMs &&
    prev.lastAwarenessScopeKey === scopeKey &&
    prev.celebrateUntilMs === celebrateUntilMs &&
    prev.displayedState === displayedState &&
    prev.dwellUntilMs === dwellUntilMs
  ) {
    return prev;
  }

  return {
    hydrated: true,
    lastPinnedCompletedRunId: nextPinnedCompletedRunId,
    lastServerCompletedKey: nextServerCompletedKey,
    lastServerCompletedAtMs: nextServerCompletedAtMs,
    lastAwarenessScopeKey: scopeKey,
    celebrateUntilMs,
    displayedState,
    dwellUntilMs,
  };
}

export function resolveAvatarPresentation(
  controllerState: NavigatorAvatarControllerState,
  nowMs: number,
): NavigatorAvatarPresentation {
  if (controllerState.celebrateUntilMs !== null && nowMs < controllerState.celebrateUntilMs) {
    return {
      state: "done",
      mood: "happy",
      nextWakeMs: Math.max(0, controllerState.celebrateUntilMs - nowMs),
    };
  }
  const nextWakeMs =
    controllerState.dwellUntilMs !== null
      ? Math.max(0, controllerState.dwellUntilMs - nowMs)
      : null;
  return {
    state: controllerState.displayedState,
    mood: "neutral",
    nextWakeMs,
  };
}
