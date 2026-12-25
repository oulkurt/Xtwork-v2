import { describe, expect, it } from "vite-plus/test";
import {
  CELEBRATION_DURATION_MS,
  DOWNGRADE_DWELL_MS,
  INITIAL_LEADER_COMPLETION_STATE,
  INITIAL_NAVIGATOR_AVATAR_CONTROLLER_STATE,
  LEADER_COMPLETION_FOREGROUND_SWEEP_MS,
  LEADER_COMPLETION_SWEEP_MS,
  NAVIGATOR_NICKNAMES_EN,
  NAVIGATOR_NICKNAMES_ZH,
  NavigatorAvatarShuffleBag,
  WINKFOLD_AVATAR_CATALOG,
  WINKFOLD_AVATAR_SWATCHES,
  WINKFOLD_PACKS,
  WINKFOLD_PACK_LABELS,
  acknowledgeLeaderCompletionState,
  createLeaderCompletionState,
  createNavigatorAvatarControllerState,
  encodeNavigatorAvatar,
  extractActiveRouteThreadId,
  extractPinnedThreadSignal,
  getWinkfoldAvatarEntry,
  getWinkfoldPackAvatars,
  isConnectionBound,
  isConnectionStrictlyOnline,
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  parseServerCompletedKey,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
  resolveAvatarPresentation,
  resolveLeaderCompletionPresentation,
  resolveNavigatorBoundChannels,
  rollupNavigatorWorkState,
  stepLeaderCompletionState,
  stepNavigatorAvatarController,
  type LeaderCompletionSignals,
  type LeaderSubordinateThreadSignal,
  type NavigatorWorkSignals,
} from "./navigatorAvatarModel";

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function idleSignals(overrides?: Partial<NavigatorWorkSignals>): NavigatorWorkSignals {
  return {
    leaderStatus: "active",
    pinnedThread: null,
    runningCount: 0,
    startingCount: 0,
    waitingCount: 0,
    failedCount: 0,
    pendingApprovalCount: 0,
    pausedPendingCount: 0,
    needsYouCount: 0,
    latestCompletedKey: null,
    ...overrides,
  };
}

describe("Winkfold avatar catalog & luminance helper", () => {
  it("exposes the complete Winkfold catalog and 10 curated swatches", () => {
    expect(WINKFOLD_PACKS.map((pack) => [pack, getWinkfoldPackAvatars(pack).length])).toEqual([
      ["doodles", 20],
      ["blocks", 26],
      ["profiles", 32],
      ["bloom", 8],
      ["stamps", 16],
      ["pixels", 16],
      ["blots", 20],
      ["bauhaus", 25],
    ]);
    expect(WINKFOLD_AVATAR_CATALOG).toHaveLength(163);
    expect(WINKFOLD_AVATAR_SWATCHES).toHaveLength(10);
    for (const pack of WINKFOLD_PACKS) {
      expect(WINKFOLD_PACK_LABELS[pack].zh.length).toBeGreaterThan(0);
      expect(WINKFOLD_PACK_LABELS[pack].en.length).toBeGreaterThan(0);
    }

    const bySlash = getWinkfoldAvatarEntry("doodles/winking");
    const byColon = getWinkfoldAvatarEntry("doodles:winking");
    const bySlug = getWinkfoldAvatarEntry("WINKING");
    expect(bySlash).toBeDefined();
    expect(byColon).toBe(bySlash);
    expect(bySlug).toBe(bySlash);
    expect(getWinkfoldAvatarEntry("nonexistent/avatar")).toBeUndefined();
    expect(getWinkfoldAvatarEntry("   ")).toBeUndefined();
  });

  it("identifies light avatar bodies for contrast framing", () => {
    expect(isLightAvatarBodyColor("#ffffff")).toBe(true);
    expect(isLightAvatarBodyColor("#fff")).toBe(true);
    expect(isLightAvatarBodyColor("#fadbd6")).toBe(true);
    expect(isLightAvatarBodyColor("#d9fb10")).toBe(true);
    expect(isLightAvatarBodyColor("#108dfb")).toBe(false);
    expect(isLightAvatarBodyColor("#3f3f46")).toBe(false);
    expect(isLightAvatarBodyColor("#f2b562")).toBe(false);
    expect(isLightAvatarBodyColor("invalid")).toBe(false);
  });
});

describe("encodeNavigatorAvatar & parseNavigatorAvatar", () => {
  it("encodes canonical wf:v1 specs with optional lowercase 6-digit hex color", () => {
    expect(encodeNavigatorAvatar("doodles/winking")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("doodles:winking")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("winking")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("doodles/winking", null)).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("doodles/winking", "auto")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("doodles/winking", "  AUTO  ")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("doodles/winking", "not-a-hex")).toBe("wf:v1:doodles:winking");
    expect(encodeNavigatorAvatar("blocks/bright-eyed", "#ABC")).toBe(
      "wf:v1:blocks:bright-eyed:#aabbcc",
    );
    expect(encodeNavigatorAvatar("profiles/round-frames", "  #108DFB  ")).toBe(
      "wf:v1:profiles:round-frames:#108dfb",
    );
    expect(encodeNavigatorAvatar("bloom/chuckle", "#ee774d")).toBe(
      "wf:v1:bloom:chuckle:#ee774d",
    );
  });

  it("round-trips every pack-qualified avatar with its default or custom color", () => {
    for (const entry of WINKFOLD_AVATAR_CATALOG) {
      const encoded = `wf:v1:${entry.pack}:${entry.slug}`;
      expect(encodeNavigatorAvatar(entry.id)).toBe(encoded);
      expect(parseNavigatorAvatar(encoded).entry).toBe(entry);
      expect(parseNavigatorAvatar(encoded).color).toBe(entry.defaultBg.toLowerCase());
      const custom = parseNavigatorAvatar(encodeNavigatorAvatar(entry.id, "#ABC"));
      expect(custom.entry).toBe(entry);
      expect(custom.encoded).toBe(`${encoded}:#aabbcc`);
      expect(custom.color).toBe("#aabbcc");
    }
  });

  it("parses valid wf:v1 specs with and without custom tint", () => {
    const plain = parseNavigatorAvatar("wf:v1:doodles:winking");
    expect(plain.kind).toBe("winkfold");
    expect(plain.avatarId).toBe("doodles/winking");
    expect(plain.shapeId).toBe("doodles/winking");
    expect(plain.pack).toBe("doodles");
    expect(plain.slug).toBe("winking");
    expect(plain.customColor).toBeNull();
    expect(plain.color).toBe("#f2b562");
    expect(plain.entry).toBe(getWinkfoldAvatarEntry("doodles/winking"));
    expect(plain.encoded).toBe("wf:v1:doodles:winking");

    const tinted = parseNavigatorAvatar("wf:v1:blocks:bright-eyed:#ABC");
    expect(tinted.avatarId).toBe("blocks/bright-eyed");
    expect(tinted.pack).toBe("blocks");
    expect(tinted.slug).toBe("bright-eyed");
    expect(tinted.customColor).toBe("#aabbcc");
    expect(tinted.color).toBe("#aabbcc");
    expect(tinted.encoded).toBe("wf:v1:blocks:bright-eyed:#aabbcc");

    const profile = parseNavigatorAvatar("wf:v1:profiles:round-frames");
    expect(profile.pack).toBe("profiles");
    expect(profile.customColor).toBeNull();

    const bloom = parseNavigatorAvatar("wf:v1:bloom:chuckle:#743FE5");
    expect(bloom.pack).toBe("bloom");
    expect(bloom.customColor).toBe("#743fe5");
    expect(bloom.color).toBe("#743fe5");
    expect(parseNavigatorAvatar(bloom.encoded)).toEqual(bloom);
  });

  it("maps leader-default and empty inputs to doodles/sparkling with default color", () => {
    const expected = getWinkfoldAvatarEntry("doodles/sparkling");
    if (!expected) {
      throw new Error("Expected doodles/sparkling in WINKFOLD_AVATAR_CATALOG");
    }
    for (const resolved of [
      parseNavigatorAvatar("瞳", "leader-default"),
      parseNavigatorAvatar("bot:v1:cat:#ff6a1a", "leader-default"),
      parseNavigatorAvatar("", undefined),
      parseNavigatorAvatar(null, ""),
    ]) {
      expect(resolved.kind).toBe("winkfold");
      expect(resolved.avatarId).toBe("doodles/sparkling");
      expect(resolved.shapeId).toBe("doodles/sparkling");
      expect(resolved.pack).toBe("doodles");
      expect(resolved.slug).toBe("sparkling");
      expect(resolved.customColor).toBeNull();
      expect(resolved.color).toBe(expected.defaultBg.toLowerCase());
      expect(resolved.encoded).toBe("wf:v1:doodles:sparkling");
    }

    const customDefault = parseNavigatorAvatar("wf:v1:blocks:zen-bliss:#108dfb", "leader-default");
    expect(customDefault.avatarId).toBe("blocks/zen-bliss");
    expect(customDefault.customColor).toBe("#108dfb");
  });

  it("keeps the Winkfold 2.0 FNV-1a mapping and colors for legacy bot:v1 and text avatars", () => {
    expect(parseNavigatorAvatar("研", "leader-pm").avatarId).toBe("doodles/outraged");
    expect(parseNavigatorAvatar("研", "leader-seed-33").avatarId).toBe("bloom/giddy");
    const migratedNonProfile = parseNavigatorAvatar("bot:v1:rocket:#1E293B", "leader-seed-86");
    expect(migratedNonProfile.avatarId).toBe("blocks/ecstatic-pop");
    expect(migratedNonProfile.customColor).toBe("#1e293b");
    expect(migratedNonProfile.color).toBe("#1e293b");
    expect(migratedNonProfile.encoded).toBe(
      `wf:v1:${migratedNonProfile.pack}:${migratedNonProfile.slug}:#1e293b`,
    );

    const migratedProfile = parseNavigatorAvatar("bot:v1:rocket:#1E293B", "leader-seed-18");
    expect(migratedProfile.avatarId).toBe("profiles/bald-moustache");
    expect(migratedProfile.customColor).toBeNull();
    expect(migratedProfile.color).toBe(migratedProfile.entry.defaultBg.toLowerCase());
    expect(migratedProfile.encoded).toBe(`wf:v1:profiles:${migratedProfile.slug}`);

    const a1 = parseNavigatorAvatar("研", "leader-eng");
    const a2 = parseNavigatorAvatar("", "leader-eng");
    const a3 = parseNavigatorAvatar("wf:v1:doodles:does-not-exist", "leader-eng");
    const a4 = parseNavigatorAvatar("bot:v1:cat:invalidhex", "leader-eng");
    expect(a1).toEqual(a2);
    expect(a1).toEqual(a3);
    expect(a1).toEqual(a4);
    expect(a1.avatarId).toBe("profiles/felt-fedora");

    const legacyOnly1 = parseNavigatorAvatar("阿");
    const legacyOnly2 = parseNavigatorAvatar("阿");
    expect(legacyOnly1).toEqual(legacyOnly2);
    expect(legacyOnly1.avatarId).toBe("blocks/mischievous-plot");
  });
});

describe("NavigatorAvatarShuffleBag & pickRandomNavigatorAvatar", () => {
  it("draws every avatar once per cycle and avoids repeats across refill boundaries", () => {
    const bag = new NavigatorAvatarShuffleBag();
    const total = WINKFOLD_AVATAR_CATALOG.length;
    const rng = createSeededRandom(42);

    const cycle1: string[] = [];
    for (let i = 0; i < total; i += 1) {
      cycle1.push(bag.next({ random: rng }));
    }
    expect(new Set(cycle1).size).toBe(total);
    expect(bag.remaining).toBe(0);
    const seenPacks = new Set(cycle1.map((id) => getWinkfoldAvatarEntry(id)?.pack));
    expect(seenPacks).toEqual(new Set(WINKFOLD_PACKS));

    const cycle2: string[] = [];
    for (let i = 0; i < total; i += 1) {
      cycle2.push(bag.next({ random: rng }));
    }
    expect(new Set(cycle2).size).toBe(total);
    expect(cycle2[0]).not.toBe(cycle1[total - 1]);
  });

  it("avoids repeating across refill boundary even with a constant RNG and varies pack when possible", () => {
    const bag = new NavigatorAvatarShuffleBag();
    const total = WINKFOLD_AVATAR_CATALOG.length;
    const zeroRng = () => 0;

    let previous = "";
    let packChanges = 0;
    for (let i = 0; i < total * 2; i += 1) {
      const next = bag.next({ random: zeroRng });
      if (i > 0) {
        expect(next).not.toBe(previous);
        if (getWinkfoldAvatarEntry(next)?.pack !== getWinkfoldAvatarEntry(previous)?.pack) {
          packChanges += 1;
        }
      }
      previous = next;
    }
    expect(packChanges).toBeGreaterThan(total);
  });

  it("prioritizes avatars not in usedAvatarIds/usedShapeIds and falls back gracefully when all are used", () => {
    const allIds = WINKFOLD_AVATAR_CATALOG.map((entry) => entry.id);
    const unused = allIds.slice(0, 3);
    const used = allIds.slice(3);
    const bag = new NavigatorAvatarShuffleBag();
    const rng = createSeededRandom(99);

    const firstThree = [
      bag.next({ usedAvatarIds: used, random: rng }),
      bag.next({ usedAvatarIds: used, random: rng }),
      bag.next({ usedAvatarIds: used, random: rng }),
    ];
    expect(new Set(firstThree)).toEqual(new Set(unused));

    const singleUnused = allIds[0]!;
    const secondAvatar = allIds[1]!;
    const allButOne = allIds.slice(1);
    expect(bag.next({ currentShapeId: secondAvatar, usedShapeIds: allButOne, random: rng })).toBe(
      singleUnused,
    );
    expect(bag.next({ currentShapeId: singleUnused, usedShapeIds: allButOne, random: rng })).not.toBe(
      singleUnused,
    );

    const whenAllUsed = bag.next({ currentAvatarId: singleUnused, usedAvatarIds: allIds, random: rng });
    expect(whenAllUsed).not.toBe(singleUnused);
    expect(allIds).toContain(whenAllUsed);
  });

  it("picks across all packs by default, supports pack pinning, and resets cleanly", () => {
    const bag = new NavigatorAvatarShuffleBag();
    const rng = createSeededRandom(7);
    const seenPacks = new Set<string>();

    let currentAvatarId = "doodles/sparkling";
    for (let i = 0; i < WINKFOLD_AVATAR_CATALOG.length; i += 1) {
      const pick = pickRandomNavigatorAvatar({
        currentAvatarId,
        random: rng,
        bag,
      });
      expect(pick.avatarId).not.toBe(currentAvatarId);
      expect(pick.shapeId).toBe(pick.avatarId);
      expect(pick.customColor).toBeNull();
      expect(pick.encoded).toBe(`wf:v1:${pick.pack}:${pick.slug}`);
      const parsed = parseNavigatorAvatar(pick.encoded);
      expect(parsed.avatarId).toBe(pick.avatarId);
      expect(parsed.color).toBe(pick.color);
      seenPacks.add(pick.pack);
      currentAvatarId = pick.avatarId;
    }
    expect(seenPacks).toEqual(new Set(WINKFOLD_PACKS));

    bag.reset();
    expect(bag.remaining).toBe(0);

    for (const pack of WINKFOLD_PACKS) {
      const avatars = getWinkfoldPackAvatars(pack);
      const picks = avatars.map(() => pickRandomNavigatorAvatar({ pack, random: rng }).avatarId);
      expect(new Set(picks)).toEqual(new Set(avatars.map((entry) => entry.id)));
    }
  });
});

describe("pickRandomNavigatorName", () => {
  it("keeps everyday zh and en pools space-free and unique", () => {
    expect(NAVIGATOR_NICKNAMES_ZH.length).toBeGreaterThanOrEqual(30);
    expect(NAVIGATOR_NICKNAMES_EN.length).toBeGreaterThanOrEqual(25);
    expect(new Set(NAVIGATOR_NICKNAMES_ZH).size).toBe(NAVIGATOR_NICKNAMES_ZH.length);
    expect(new Set(NAVIGATOR_NICKNAMES_EN).size).toBe(NAVIGATOR_NICKNAMES_EN.length);
    for (const name of [...NAVIGATOR_NICKNAMES_ZH, ...NAVIGATOR_NICKNAMES_EN]) {
      expect(/\s/.test(name)).toBe(false);
    }
  });

  it("deduplicates case-insensitively against existingNames and avoids repeating currentName", () => {
    const rng = createSeededRandom(11);
    const zhName = pickRandomNavigatorName({
      lang: "zh",
      existingNames: ["麦芽", "阿星"],
      currentName: "栗子",
      random: rng,
    });
    expect(NAVIGATOR_NICKNAMES_ZH).toContain(zhName);
    expect(["麦芽", "阿星", "栗子"]).not.toContain(zhName);

    const enName = pickRandomNavigatorName({
      lang: "en",
      existingNames: ["  milo  ", "LUMI"],
      currentName: "sora",
      random: rng,
    });
    expect(NAVIGATOR_NICKNAMES_EN).toContain(enName);
    expect(["milo", "lumi", "sora"]).not.toContain(enName.toLowerCase());
  });

  it("appends a clean unused integer suffix when every base nickname is taken", () => {
    const allZh = [...NAVIGATOR_NICKNAMES_ZH];
    const pickedZh = pickRandomNavigatorName({
      lang: "zh",
      existingNames: allZh,
      random: () => 0,
    });
    expect(pickedZh).toBe(`${NAVIGATOR_NICKNAMES_ZH[0]}2`);
    expect(/\s/.test(pickedZh)).toBe(false);

    const allEnPlus2 = [
      ...NAVIGATOR_NICKNAMES_EN,
      ...NAVIGATOR_NICKNAMES_EN.map((n) => `${n.toLowerCase()}2`),
    ];
    const pickedEn = pickRandomNavigatorName({
      lang: "en",
      existingNames: allEnPlus2,
      currentName: `${NAVIGATOR_NICKNAMES_EN[0]}3`,
      random: () => 0,
    });
    expect(pickedEn).toBe(`${NAVIGATOR_NICKNAMES_EN[1]}3`);
    expect(/\s/.test(pickedEn)).toBe(false);
  });
});

describe("IM channel online & bound resolver", () => {
  it("evaluates strict online status requiring synced, claimed, connected transport", () => {
    expect(isConnectionStrictlyOnline({ platform: "feishu", state: "connected" })).toBe(true);
    expect(
      isConnectionStrictlyOnline({ platform: "wechat", lifecycleState: "active", state: "connected" }),
    ).toBe(true);
    expect(
      isConnectionStrictlyOnline({ platform: "wechat", lifecycleState: "active" }),
    ).toBe(false);
    expect(
      isConnectionStrictlyOnline({
        platform: "feishu",
        lifecycleState: "active",
        state: "connected",
        syncPending: true,
      }),
    ).toBe(false);
    expect(
      isConnectionStrictlyOnline({ platform: "feishu", state: "connected", paused: true }),
    ).toBe(false);
    expect(
      isConnectionStrictlyOnline({ platform: "feishu", state: "connected", leaderPaused: true }),
    ).toBe(false);
    expect(
      isConnectionStrictlyOnline({
        platform: "feishu",
        lifecycleState: "pairing",
        state: "connected",
      }),
    ).toBe(false);
    expect(
      isConnectionStrictlyOnline({
        platform: "wechat",
        lifecycleState: "idle",
        state: "connected",
      }),
    ).toBe(false);

    for (const offlineState of [
      "paused",
      "error",
      "reconnecting",
      "idle",
      "awaiting_approval",
      "offline",
      "connecting",
    ]) {
      expect(
        isConnectionStrictlyOnline({
          platform: "wecom",
          lifecycleState: "active",
          state: offlineState,
        }),
      ).toBe(false);
    }
    expect(isConnectionStrictlyOnline({ platform: "wechat" })).toBe(false);
  });

  it("distinguishes bound connections from unpaired pairing or idle sessions", () => {
    expect(isConnectionBound({ platform: "feishu", lifecycleState: "pairing", state: "qr_ready" })).toBe(false);
    expect(isConnectionBound({ platform: "feishu", lifecycleState: "pairing" })).toBe(false);
    expect(isConnectionBound({ platform: "feishu", lifecycleState: "pairing", state: "connected" })).toBe(false);
    expect(isConnectionBound({ platform: "wechat", lifecycleState: "idle", state: "idle" })).toBe(false);
    expect(isConnectionBound({ platform: "feishu", lifecycleState: "active", state: "error" })).toBe(true);
    expect(isConnectionBound({ platform: "wechat", state: "offline" })).toBe(true);
  });

  it("resolves deduplicated bound channels in canonical wechat/feishu/wecom order", () => {
    expect(resolveNavigatorBoundChannels({ connections: [], lang: "zh" })).toEqual([]);
    expect(
      resolveNavigatorBoundChannels({
        connections: [{ platform: "feishu", lifecycleState: "pairing", state: "connected" }],
        bindings: [{ platform: "feishu", claimed: false }],
        boundPlatforms: [],
        lang: "zh",
      }),
    ).toEqual([]);

    const badgesZh = resolveNavigatorBoundChannels({
      connections: [
        { platform: "wecom", lifecycleState: "active", state: "reconnecting" },
        { platform: "feishu", lifecycleState: "active", state: "error" },
        { platform: "feishu", lifecycleState: "active", state: "connected" },
      ],
      bindings: [
        { platform: "wechat", claimed: true },
        { platform: "feishu", claimed: true },
        { platform: "unknown" },
        { platform: null },
      ],
      lang: "zh",
    });

    expect(badgesZh).toEqual([
      { platform: "wechat", label: "微信", online: false },
      { platform: "feishu", label: "飞书", online: true },
      { platform: "wecom", label: "企业微信", online: false },
    ]);

    const badgesEn = resolveNavigatorBoundChannels({
      connections: [
        { platform: "wechat", lifecycleState: "active", state: "connected" },
        { platform: "feishu", state: "connected", leaderPaused: true },
        { platform: "wecom", lifecycleState: "active", state: "connected", syncPending: true },
      ],
      boundPlatforms: ["wechat", "feishu", "wecom"],
      lang: "en",
    });

    expect(badgesEn).toEqual([
      { platform: "wechat", label: "WeChat", online: true },
      { platform: "feishu", label: "Feishu", online: false },
      { platform: "wecom", label: "WeCom", online: false },
    ]);
  });
});

describe("rollupNavigatorWorkState", () => {
  it("enforces Worst-of precedence: blocked > waiting > working > thinking > idle", () => {
    expect(rollupNavigatorWorkState(idleSignals())).toBe("idle");
    expect(rollupNavigatorWorkState(idleSignals({ leaderStatus: "archived" }))).toBe("idle");

    expect(rollupNavigatorWorkState(idleSignals({ startingCount: 1, runningCount: 1 }))).toBe("thinking");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { status: "queued" } })),
    ).toBe("thinking");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { status: "preparing" } })),
    ).toBe("thinking");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { status: "starting" } })),
    ).toBe("thinking");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { activityRunStatus: "preparing" } })),
    ).toBe("thinking");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { activityRunStatus: "starting" } })),
    ).toBe("thinking");

    expect(rollupNavigatorWorkState(idleSignals({ runningCount: 2, startingCount: 1 }))).toBe("working");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { status: "running" }, startingCount: 1 })),
    ).toBe("working");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { activityRunStatus: "running" } })),
    ).toBe("working");

    expect(
      rollupNavigatorWorkState(idleSignals({ leaderStatus: "paused", runningCount: 3 })),
    ).toBe("waiting");
    expect(
      rollupNavigatorWorkState(idleSignals({ pendingApprovalCount: 1, runningCount: 2 })),
    ).toBe("waiting");
    expect(rollupNavigatorWorkState(idleSignals({ waitingCount: 1, runningCount: 2 }))).toBe("waiting");
    expect(rollupNavigatorWorkState(idleSignals({ pausedPendingCount: 1 }))).toBe("waiting");
    expect(rollupNavigatorWorkState(idleSignals({ needsYouCount: 1 }))).toBe("waiting");
    expect(
      rollupNavigatorWorkState(
        idleSignals({ pinnedThread: { pendingRuntimeRequest: { id: "req-1" }, status: "running" } }),
      ),
    ).toBe("waiting");
    expect(
      rollupNavigatorWorkState(
        idleSignals({ pinnedThread: { blockedOnThreadWait: true, status: "running" } }),
      ),
    ).toBe("waiting");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { status: "waiting" } })),
    ).toBe("waiting");
    expect(
      rollupNavigatorWorkState(idleSignals({ pinnedThread: { activityRunStatus: "waiting" } })),
    ).toBe("waiting");

    expect(
      rollupNavigatorWorkState(
        idleSignals({
          leaderStatus: "paused",
          pendingApprovalCount: 2,
          runningCount: 2,
          failedCount: 1,
        }),
      ),
    ).toBe("blocked");
    expect(
      rollupNavigatorWorkState(
        idleSignals({
          pendingApprovalCount: 1,
          pinnedThread: { status: "failed" },
        }),
      ),
    ).toBe("blocked");
  });
});

describe("stepNavigatorAvatarController & resolveAvatarPresentation", () => {
  it("exports timing constants matching celebration and dwell spec", () => {
    expect(CELEBRATION_DURATION_MS).toBe(1350);
    expect(DOWNGRADE_DWELL_MS).toBe(900);
  });

  it("hydrates existing watermarks without triggering celebration", () => {
    const initial = createNavigatorAvatarControllerState();
    expect(initial).toEqual(INITIAL_NAVIGATOR_AVATAR_CONTROLLER_STATE);

    const hydrated = stepNavigatorAvatarController(
      initial,
      idleSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1" },
        latestCompletedKey: "srv-1",
      }),
      1000,
    );
    expect(hydrated.hydrated).toBe(true);
    expect(hydrated.lastPinnedCompletedRunId).toBe("run-1");
    expect(hydrated.lastServerCompletedKey).toBe("srv-1");
    expect(hydrated.celebrateUntilMs).toBeNull();
    expect(resolveAvatarPresentation(hydrated, 1000)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });

    const repeat = stepNavigatorAvatarController(
      hydrated,
      idleSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1" },
        latestCompletedKey: "srv-1",
      }),
      2000,
    );
    expect(repeat).toBe(hydrated);
    expect(resolveAvatarPresentation(repeat, 2000)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });
  });

  it("triggers one-shot celebration on pinned completion edge and ignores stop-requested runs", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({ pinnedThread: { status: "running", latestRunId: "run-1" } }),
      1000,
    );
    expect(resolveAvatarPresentation(state, 1000)).toEqual({
      state: "working",
      mood: "neutral",
      nextWakeMs: null,
    });

    state = stepNavigatorAvatarController(
      state,
      idleSignals({ pinnedThread: { status: "completed", latestRunId: "run-1" } }),
      2000,
    );
    expect(state.displayedState).toBe("idle");
    expect(state.dwellUntilMs).toBeNull();
    expect(state.celebrateUntilMs).toBe(2000 + CELEBRATION_DURATION_MS);
    expect(resolveAvatarPresentation(state, 2000)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS,
    });

    const retriggerAttempt = stepNavigatorAvatarController(
      state,
      idleSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2" },
        latestCompletedKey: "srv-2",
      }),
      3000,
    );
    expect(retriggerAttempt.celebrateUntilMs).toBe(2000 + CELEBRATION_DURATION_MS);
    expect(resolveAvatarPresentation(retriggerAttempt, 3000)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS - 1000,
    });

    const afterExpiryTime = 2000 + CELEBRATION_DURATION_MS;
    expect(resolveAvatarPresentation(retriggerAttempt, afterExpiryTime)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });
    const settled = stepNavigatorAvatarController(
      retriggerAttempt,
      idleSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2" },
        latestCompletedKey: "srv-2",
      }),
      afterExpiryTime,
    );
    expect(settled.celebrateUntilMs).toBeNull();

    const stoppedRun = stepNavigatorAvatarController(
      settled,
      idleSignals({
        pinnedThread: {
          status: "completed",
          latestRunId: "run-3",
          latestRunStopRequested: true,
        },
      }),
      afterExpiryTime + 500,
    );
    expect(stoppedRun.lastPinnedCompletedRunId).toBe("run-3");
    expect(stoppedRun.celebrateUntilMs).toBeNull();
    expect(resolveAvatarPresentation(stoppedRun, afterExpiryTime + 500)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });
  });

  it("triggers celebration on server completion edge and clears immediately on overriding work", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({ runningCount: 1, latestCompletedKey: "srv-1" }),
      1000,
    );
    expect(state.displayedState).toBe("working");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({ runningCount: 0, latestCompletedKey: "srv-2" }),
      2000,
    );
    expect(resolveAvatarPresentation(state, 2000)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS,
    });

    const overridden = stepNavigatorAvatarController(
      state,
      idleSignals({ startingCount: 1, runningCount: 1, latestCompletedKey: "srv-2" }),
      2500,
    );
    expect(overridden.celebrateUntilMs).toBeNull();
    expect(overridden.displayedState).toBe("thinking");
    expect(resolveAvatarPresentation(overridden, 2500)).toEqual({
      state: "thinking",
      mood: "neutral",
      nextWakeMs: null,
    });

    const completedWhileStillBusy = stepNavigatorAvatarController(
      overridden,
      idleSignals({ runningCount: 1, latestCompletedKey: "srv-3" }),
      3000,
    );
    expect(completedWhileStillBusy.celebrateUntilMs).toBeNull();
    expect(completedWhileStillBusy.displayedState).toBe("working");
  });

  it("applies immediate escalation and asymmetric dwell hysteresis on working/thinking downgrades", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals(),
      0,
    );
    expect(state.displayedState).toBe("idle");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({ startingCount: 1, runningCount: 1 }),
      100,
    );
    expect(state.displayedState).toBe("thinking");
    expect(state.dwellUntilMs).toBeNull();

    state = stepNavigatorAvatarController(state, idleSignals({ runningCount: 1 }), 200);
    expect(state.displayedState).toBe("working");
    expect(state.dwellUntilMs).toBeNull();

    state = stepNavigatorAvatarController(state, idleSignals(), 1000);
    expect(state.displayedState).toBe("working");
    expect(state.dwellUntilMs).toBe(1000 + DOWNGRADE_DWELL_MS);
    expect(resolveAvatarPresentation(state, 1000)).toEqual({
      state: "working",
      mood: "neutral",
      nextWakeMs: DOWNGRADE_DWELL_MS,
    });

    state = stepNavigatorAvatarController(state, idleSignals(), 1500);
    expect(state.displayedState).toBe("working");
    expect(state.dwellUntilMs).toBe(1000 + DOWNGRADE_DWELL_MS);
    expect(resolveAvatarPresentation(state, 1500)).toEqual({
      state: "working",
      mood: "neutral",
      nextWakeMs: 400,
    });

    const rebounded = stepNavigatorAvatarController(state, idleSignals({ runningCount: 1 }), 1600);
    expect(rebounded.displayedState).toBe("working");
    expect(rebounded.dwellUntilMs).toBeNull();

    const dwellingAgain = stepNavigatorAvatarController(rebounded, idleSignals(), 2000);
    expect(dwellingAgain.displayedState).toBe("working");
    expect(dwellingAgain.dwellUntilMs).toBe(2900);

    const committed = stepNavigatorAvatarController(dwellingAgain, idleSignals(), 2900);
    expect(committed.displayedState).toBe("idle");
    expect(committed.dwellUntilMs).toBeNull();
    expect(resolveAvatarPresentation(committed, 2900)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });
  });

  it("holds thinking downgrades for dwell window and drops blocked/waiting immediately", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({ startingCount: 1, runningCount: 1 }),
      0,
    );
    expect(state.displayedState).toBe("thinking");

    state = stepNavigatorAvatarController(state, idleSignals(), 500);
    expect(state.displayedState).toBe("thinking");
    expect(state.dwellUntilMs).toBe(500 + DOWNGRADE_DWELL_MS);

    state = stepNavigatorAvatarController(state, idleSignals({ failedCount: 1 }), 700);
    expect(state.displayedState).toBe("blocked");
    expect(state.dwellUntilMs).toBeNull();

    state = stepNavigatorAvatarController(state, idleSignals({ needsYouCount: 1 }), 800);
    expect(state.displayedState).toBe("waiting");
    expect(state.dwellUntilMs).toBeNull();

    state = stepNavigatorAvatarController(state, idleSignals(), 900);
    expect(state.displayedState).toBe("idle");
    expect(state.dwellUntilMs).toBeNull();
  });

  it("handles working-to-thinking dwell, mid-dwell celebration, and empty run ids safely", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({ runningCount: 2 }),
      0,
    );
    expect(state.displayedState).toBe("working");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({ runningCount: 1, startingCount: 1 }),
      1000,
    );
    expect(state.displayedState).toBe("working");
    expect(state.dwellUntilMs).toBe(1000 + DOWNGRADE_DWELL_MS);

    state = stepNavigatorAvatarController(
      state,
      idleSignals({ runningCount: 1, startingCount: 1 }),
      1000 + DOWNGRADE_DWELL_MS,
    );
    expect(state.displayedState).toBe("thinking");
    expect(state.dwellUntilMs).toBeNull();

    const dwellingIdle = stepNavigatorAvatarController(
      state,
      idleSignals({ pinnedThread: { status: "completed", latestRunId: "" } }),
      3000,
    );
    expect(dwellingIdle.displayedState).toBe("thinking");
    expect(dwellingIdle.celebrateUntilMs).toBeNull();
    expect(dwellingIdle.dwellUntilMs).toBe(3000 + DOWNGRADE_DWELL_MS);

    const midDwellCelebration = stepNavigatorAvatarController(
      dwellingIdle,
      idleSignals({ pinnedThread: { status: "completed", latestRunId: "run-9" } }),
      3300,
    );
    expect(midDwellCelebration.displayedState).toBe("idle");
    expect(midDwellCelebration.dwellUntilMs).toBeNull();
    expect(midDwellCelebration.celebrateUntilMs).toBe(3300 + CELEBRATION_DURATION_MS);
    expect(resolveAvatarPresentation(midDwellCelebration, 3300)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS,
    });
  });

  it("ignores older server completion watermarks when a newer thread settles and re-baselines silently on scope changes", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({
        latestCompletedKey: "t-b:run-b:2000",
        latestCompletedAtMs: 2000,
        awarenessScopeKey: '{"kind":"projects","projectIds":["proj-a"]}',
      }),
      1000,
    );
    expect(resolveAvatarPresentation(state, 1000).state).toBe("idle");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        latestCompletedKey: "t-a:run-a:1000",
        latestCompletedAtMs: 1000,
        awarenessScopeKey: '{"kind":"projects","projectIds":["proj-a"]}',
      }),
      2000,
    );
    expect(state.celebrateUntilMs).toBeNull();
    expect(state.lastServerCompletedAtMs).toBe(2000);
    expect(resolveAvatarPresentation(state, 2000).state).toBe("idle");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        latestCompletedKey: "t-other:run-other:5000",
        latestCompletedAtMs: 5000,
        awarenessScopeKey: '{"kind":"all_local","projectIds":[]}',
      }),
      3000,
    );
    expect(state.celebrateUntilMs).toBeNull();
    expect(state.lastServerCompletedAtMs).toBe(5000);
    expect(state.lastServerCompletedKey).toBe("t-other:run-other:5000");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        latestCompletedKey: "t-c:run-c:6000",
        latestCompletedAtMs: 6000,
        awarenessScopeKey: '{"kind":"all_local","projectIds":[]}',
      }),
      4000,
    );
    expect(resolveAvatarPresentation(state, 4000)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS,
    });
  });

  it("defers pinned completion celebration while runtime.status is parked at idle for awaited background tasks", () => {
    let state = stepNavigatorAvatarController(
      createNavigatorAvatarControllerState(),
      idleSignals({
        pinnedThread: extractPinnedThreadSignal({
          runtime: { status: "running" },
          source: { status: "running", activityRunStatus: "running", latestRunId: "run-bg" },
        }),
      }),
      1000,
    );
    expect(resolveAvatarPresentation(state, 1000).state).toBe("working");

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        pinnedThread: extractPinnedThreadSignal({
          runtime: { status: "idle" },
          source: { status: "completed", activityRunStatus: null, latestRunId: "run-bg" },
        }),
      }),
      2000,
    );
    expect(state.celebrateUntilMs).toBeNull();
    expect(state.lastPinnedCompletedRunId).toBeNull();

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        pinnedThread: extractPinnedThreadSignal({
          runtime: { status: "idle" },
          source: { status: "completed", activityRunStatus: null, latestRunId: "run-bg" },
        }),
      }),
      2000 + DOWNGRADE_DWELL_MS,
    );
    expect(resolveAvatarPresentation(state, 2000 + DOWNGRADE_DWELL_MS)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        pinnedThread: extractPinnedThreadSignal({
          runtime: { status: "idle" },
          pendingBackgroundTasks: [{ kind: "subagent" }],
          source: { status: "completed", activityRunStatus: null, latestRunId: "run-bg" },
        }),
        latestCompletedKey: "other-thread:run-other:9000",
        latestCompletedAtMs: 9000,
      }),
      3500,
    );
    expect(state.celebrateUntilMs).toBeNull();
    expect(state.lastServerCompletedKey).toBe("other-thread:run-other:9000");
    expect(resolveAvatarPresentation(state, 3500)).toEqual({
      state: "idle",
      mood: "neutral",
      nextWakeMs: null,
    });

    state = stepNavigatorAvatarController(
      state,
      idleSignals({
        pinnedThread: extractPinnedThreadSignal({
          runtime: { status: "completed" },
          pendingBackgroundTasks: [],
          source: { status: "completed", activityRunStatus: null, latestRunId: "run-bg" },
        }),
        latestCompletedKey: "other-thread:run-other:9000",
        latestCompletedAtMs: 9000,
      }),
      4000,
    );
    expect(resolveAvatarPresentation(state, 4000)).toEqual({
      state: "done",
      mood: "happy",
      nextWakeMs: CELEBRATION_DURATION_MS,
    });
  });
});

function completionSignals(overrides?: Partial<LeaderCompletionSignals>): LeaderCompletionSignals {
  return {
    leaderId: "leader-a",
    pinnedThreadId: "xtwork-leader-a",
    pinnedThread: { status: "idle", latestRunId: "run-0" },
    pinnedLastVisitedAtMs: null,
    subordinateThreads: [],
    latestCompletedKey: null,
    latestCompletedAtMs: null,
    latestCompletedLastVisitedAtMs: null,
    awarenessScopeKey: '{"kind":"all_local","projectIds":[]}',
    activeRouteThreadId: null,
    isPageVisible: true,
    ...overrides,
  };
}

describe("Leader completion reminder state machine", () => {
  it("hydrates initial old data silently and ignores rerenders, reconnect backfills, failures, stops, and scope changes", () => {
    expect(createLeaderCompletionState()).toEqual(INITIAL_LEADER_COMPLETION_STATE);
    expect(extractActiveRouteThreadId("/local/xtwork-leader-a", "local")).toBe("xtwork-leader-a");
    expect(extractActiveRouteThreadId("/remote/xtwork-leader-a", "local")).toBeNull();
    expect(extractActiveRouteThreadId("/settings/appearance", "local")).toBeNull();
    expect(parseServerCompletedKey("work-1:run-9:5000")).toEqual({
      canonicalKey: "thread:work-1:run-9",
      threadId: "work-1",
      runId: "run-9",
      completedAtMs: 5000,
    });

    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-old", latestRunCompletedAt: 1000 },
        subordinateThreads: [
          {
            threadId: "work-old",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-old:run-old",
            completedAtMs: 900,
            lastVisitedAtMs: null,
          },
        ],
        latestCompletedKey: "work-old:run-old:900",
        latestCompletedAtMs: 900,
      }),
      2000,
    );
    expect(resolveLeaderCompletionPresentation(state, 2000).phase).toBe("none");

    const rerendered = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-old", latestRunCompletedAt: 1000 },
        subordinateThreads: [
          {
            threadId: "work-old",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-old:run-old",
            completedAtMs: 900,
            lastVisitedAtMs: null,
          },
        ],
        latestCompletedKey: "work-old:run-old:900",
        latestCompletedAtMs: 900,
      }),
      2500,
    );
    expect(rerendered).toBe(state);

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "failed", latestRunId: "run-fail", latestRunCompletedAt: 3000 },
      }),
      3000,
    );
    expect(resolveLeaderCompletionPresentation(state, 3000).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: {
          status: "completed",
          latestRunId: "run-stop",
          latestRunStopRequested: true,
          latestRunCompletedAt: 3500,
        },
      }),
      3500,
    );
    expect(resolveLeaderCompletionPresentation(state, 3500).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: {
          status: "completed",
          latestRunId: "run-bg",
          hasAwaitedBackgroundWork: true,
          latestRunCompletedAt: 3600,
        },
      }),
      3600,
    );
    expect(resolveLeaderCompletionPresentation(state, 3600).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-backfill", latestRunCompletedAt: 500 },
      }),
      3700,
    );
    expect(resolveLeaderCompletionPresentation(state, 3700).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-old", latestRunCompletedAt: 1000 },
        latestCompletedKey: "scope-new:run-1:9000",
        latestCompletedAtMs: 9000,
        awarenessScopeKey: '{"kind":"projects","projectIds":["proj-1"]}',
      }),
      3800,
    );
    expect(resolveLeaderCompletionPresentation(state, 3800).phase).toBe("none");
  });

  it("handles unseen pinned completion sweep, resting outline+sticker, consecutive completions, and clearing by route or lastVisitedAt", () => {
    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({ pinnedThread: { status: "running", latestRunId: "run-1" } }),
      1000,
    );

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1", latestRunCompletedAt: 2000 },
      }),
      2000,
    );
    expect(resolveLeaderCompletionPresentation(state, 2000)).toEqual({
      phase: "sweeping",
      mode: "unseen",
      showMarquee: true,
      showOutline: true,
      showSticker: true,
      sweepNonce: 1,
      unseenCount: 1,
      nextWakeMs: LEADER_COMPLETION_SWEEP_MS,
    });

    const settledAt = 2000 + LEADER_COMPLETION_SWEEP_MS;
    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1", latestRunCompletedAt: 2000 },
      }),
      settledAt,
    );
    expect(resolveLeaderCompletionPresentation(state, settledAt)).toEqual({
      phase: "resting",
      mode: "unseen",
      showMarquee: false,
      showOutline: true,
      showSticker: true,
      sweepNonce: 1,
      unseenCount: 1,
      nextWakeMs: null,
    });

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2", latestRunCompletedAt: 5000 },
      }),
      5000,
    );
    expect(resolveLeaderCompletionPresentation(state, 5000)).toEqual({
      phase: "sweeping",
      mode: "unseen",
      showMarquee: true,
      showOutline: true,
      showSticker: true,
      sweepNonce: 2,
      unseenCount: 2,
      nextWakeMs: LEADER_COMPLETION_SWEEP_MS,
    });

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2", latestRunCompletedAt: 5000 },
        pinnedLastVisitedAtMs: 5000,
      }),
      5500,
    );
    expect(resolveLeaderCompletionPresentation(state, 5500).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-3", latestRunCompletedAt: 7000 },
        pinnedLastVisitedAtMs: 5000,
      }),
      7000,
    );
    expect(resolveLeaderCompletionPresentation(state, 7000).phase).toBe("sweeping");
    state = acknowledgeLeaderCompletionState(state);
    expect(resolveLeaderCompletionPresentation(state, 7000).phase).toBe("none");
  });

  it("handles subordinate work thread completion, deduplicates server latestCompletedKey, and clears when work thread is viewed", () => {
    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-1",
            originThreadId: "xtwork-leader-a",
            status: "active",
            completionKey: null,
            completedAtMs: null,
            lastVisitedAtMs: null,
          },
        ],
      }),
      1000,
    );

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-1",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-1:run-w1",
            completedAtMs: 2000,
            lastVisitedAtMs: null,
          },
        ],
      }),
      2000,
    );
    expect(resolveLeaderCompletionPresentation(state, 2000)).toMatchObject({
      phase: "sweeping",
      mode: "unseen",
      showMarquee: true,
      showOutline: true,
      showSticker: true,
      sweepNonce: 1,
    });

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-1",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-1:run-w1",
            completedAtMs: 2000,
            lastVisitedAtMs: null,
          },
        ],
        latestCompletedKey: "work-1:run-w1:2000",
        latestCompletedAtMs: 2000,
      }),
      2400,
    );
    expect(state.sweepNonce).toBe(1);

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-1",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-1:run-w1",
            completedAtMs: 2000,
            lastVisitedAtMs: null,
          },
        ],
        latestCompletedKey: "work-1:run-w1:2000",
        latestCompletedAtMs: 2000,
        activeRouteThreadId: "work-1",
        isPageVisible: true,
      }),
      2600,
    );
    expect(resolveLeaderCompletionPresentation(state, 2600).phase).toBe("none");
  });

  it("plays brief foreground sweep when actively viewing and defers clearing when selected in background", () => {
    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({
        pinnedThread: { status: "running", latestRunId: "run-1" },
        activeRouteThreadId: "xtwork-leader-a",
        isPageVisible: true,
      }),
      1000,
    );

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1", latestRunCompletedAt: 2000 },
        activeRouteThreadId: "xtwork-leader-a",
        isPageVisible: true,
      }),
      2000,
    );
    expect(resolveLeaderCompletionPresentation(state, 2000)).toEqual({
      phase: "sweeping",
      mode: "foreground",
      showMarquee: true,
      showOutline: false,
      showSticker: false,
      sweepNonce: 1,
      unseenCount: 0,
      nextWakeMs: LEADER_COMPLETION_FOREGROUND_SWEEP_MS,
    });

    const afterFg = 2000 + LEADER_COMPLETION_FOREGROUND_SWEEP_MS;
    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-1", latestRunCompletedAt: 2000 },
        activeRouteThreadId: "xtwork-leader-a",
        isPageVisible: true,
      }),
      afterFg,
    );
    expect(resolveLeaderCompletionPresentation(state, afterFg).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2", latestRunCompletedAt: 5000 },
        activeRouteThreadId: "xtwork-leader-a",
        isPageVisible: false,
      }),
      5000,
    );
    expect(resolveLeaderCompletionPresentation(state, 5000)).toEqual({
      phase: "resting",
      mode: "unseen",
      showMarquee: false,
      showOutline: true,
      showSticker: true,
      sweepNonce: 1,
      unseenCount: 1,
      nextWakeMs: null,
    });

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        pinnedThread: { status: "completed", latestRunId: "run-2", latestRunCompletedAt: 5000 },
        activeRouteThreadId: "xtwork-leader-a",
        isPageVisible: true,
      }),
      6000,
    );
    expect(resolveLeaderCompletionPresentation(state, 6000)).toEqual({
      phase: "sweeping",
      mode: "foreground",
      showMarquee: true,
      showOutline: false,
      showSticker: false,
      sweepNonce: 2,
      unseenCount: 0,
      nextWakeMs: LEADER_COMPLETION_FOREGROUND_SWEEP_MS,
    });
  });

  it("absorbs baseline-only task completions and work-done/thread format switches without false positives", () => {
    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "work-done:work-cold:task-1",
            completedAtMs: null,
            lastVisitedAtMs: null,
            baselineOnly: true,
          },
        ],
      }),
      1000,
    );
    expect(resolveLeaderCompletionPresentation(state, 1000).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-cold:run-1",
            completedAtMs: 900,
            lastVisitedAtMs: null,
          },
        ],
      }),
      2000,
    );
    expect(resolveLeaderCompletionPresentation(state, 2000).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "work-done:work-cold:task-1",
            completedAtMs: null,
            lastVisitedAtMs: null,
            baselineOnly: true,
          },
        ],
      }),
      3000,
    );
    expect(resolveLeaderCompletionPresentation(state, 3000).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "active",
            completionKey: null,
            completedAtMs: null,
            lastVisitedAtMs: null,
          },
        ],
      }),
      4000,
    );
    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "work-done:work-cold:task-2",
            completedAtMs: null,
            lastVisitedAtMs: null,
            baselineOnly: true,
          },
        ],
      }),
      4500,
    );
    expect(resolveLeaderCompletionPresentation(state, 4500).phase).toBe("none");

    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "active",
            completionKey: null,
            completedAtMs: null,
            lastVisitedAtMs: null,
          },
        ],
      }),
      5000,
    );
    state = stepLeaderCompletionState(
      state,
      completionSignals({
        subordinateThreads: [
          {
            threadId: "work-cold",
            originThreadId: "xtwork-leader-a",
            status: "completed",
            completionKey: "thread:work-cold:run-2",
            completedAtMs: 5500,
            lastVisitedAtMs: null,
          },
        ],
      }),
      5500,
    );
    expect(resolveLeaderCompletionPresentation(state, 5500)).toMatchObject({
      phase: "sweeping",
      mode: "unseen",
      showSticker: true,
    });
  });

  it("retains active and historical subordinate keys past 64 threads without eviction churn or false alerts", () => {
    const historical: LeaderSubordinateThreadSignal[] = Array.from({ length: 80 }, (_, idx) => ({
      threadId: `work-hist-${idx}`,
      originThreadId: "xtwork-leader-a",
      status: "completed",
      completionKey: `thread:work-hist-${idx}:run-${idx}`,
      completedAtMs: 1000 + idx,
      lastVisitedAtMs: null,
    }));

    let state = stepLeaderCompletionState(
      createLeaderCompletionState(),
      completionSignals({ subordinateThreads: historical }),
      10_000,
    );
    expect(resolveLeaderCompletionPresentation(state, 10_000).phase).toBe("none");
    expect(state.seenWorkThreadIds.length).toBe(80);
    expect(state.knownCompletionKeys.length).toBe(80);

    for (let tick = 1; tick <= 5; tick += 1) {
      const next = stepLeaderCompletionState(
        state,
        completionSignals({ subordinateThreads: historical }),
        10_000 + tick * 500,
      );
      expect(next).toBe(state);
      expect(resolveLeaderCompletionPresentation(next, 10_000 + tick * 500).phase).toBe("none");
    }

    const withNewActive: LeaderSubordinateThreadSignal[] = [
      ...historical,
      {
        threadId: "work-new-81",
        originThreadId: "xtwork-leader-a",
        status: "active",
        completionKey: null,
        completedAtMs: null,
        lastVisitedAtMs: null,
      },
    ];
    state = stepLeaderCompletionState(
      state,
      completionSignals({ subordinateThreads: withNewActive }),
      13_000,
    );
    expect(resolveLeaderCompletionPresentation(state, 13_000).phase).toBe("none");

    const withNewDone: LeaderSubordinateThreadSignal[] = [
      ...historical,
      {
        threadId: "work-new-81",
        originThreadId: "xtwork-leader-a",
        status: "completed",
        completionKey: "thread:work-new-81:run-81",
        completedAtMs: 14_000,
        lastVisitedAtMs: null,
      },
    ];
    state = stepLeaderCompletionState(
      state,
      completionSignals({ subordinateThreads: withNewDone }),
      14_000,
    );
    expect(resolveLeaderCompletionPresentation(state, 14_000)).toMatchObject({
      phase: "sweeping",
      mode: "unseen",
      unseenCount: 1,
    });
  });
});
