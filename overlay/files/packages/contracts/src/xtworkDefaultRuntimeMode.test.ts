import {
  DEFAULT_SERVER_SETTINGS,
  isBuiltInXtworkAssistant,
  resolveDefaultRuntimeModeForAgent,
  resolveDraftEffectiveRuntimeMode,
  resolveFanoutPreviewRuntimeMode,
  ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

const PI_MODES = ["approval-required", "auto-accept-edits", "full-access"] as const;
const KIRO_MODES = ["approval-required", "full-access"] as const;
const OPENCODE_MODES = ["approval-required", "auto-accept-edits", "auto", "full-access"] as const;

describe("xtwork default runtime mode policy", () => {
  it("defaults ServerSettings.defaultRuntimeMode to null while keeping legacy explicit values", () => {
    const decode = Schema.decodeUnknownSync(ServerSettings);
    expect(DEFAULT_SERVER_SETTINGS.defaultRuntimeMode).toBeNull();
    expect(decode({}).defaultRuntimeMode).toBeNull();
    expect(decode({ defaultRuntimeMode: null }).defaultRuntimeMode).toBeNull();
    expect(decode({ defaultRuntimeMode: "approval-required" }).defaultRuntimeMode).toBe(
      "approval-required",
    );
    expect(decode({ defaultRuntimeMode: "auto" }).defaultRuntimeMode).toBe("auto");
    expect(decode({ defaultRuntimeMode: "full-access" }).defaultRuntimeMode).toBe("full-access");
  });

  it("identifies only host-verified built-in xtworkPi with explicit pi driver as built-in assistant", () => {
    expect(isBuiltInXtworkAssistant("xtworkPi", "pi", true)).toBe(true);
    expect(isBuiltInXtworkAssistant("xtworkPi", "pi")).toBe(false);
    expect(isBuiltInXtworkAssistant("xtworkPi", "pi", false)).toBe(false);
    expect(isBuiltInXtworkAssistant("xtworkPi", "pi", null)).toBe(false);
    expect(isBuiltInXtworkAssistant("xtworkPi", null, true)).toBe(false);
    expect(isBuiltInXtworkAssistant("xtworkPi", undefined, true)).toBe(false);
    expect(isBuiltInXtworkAssistant("pi", "pi", true)).toBe(false);
    expect(isBuiltInXtworkAssistant("pi-custom", "pi", true)).toBe(false);
    expect(isBuiltInXtworkAssistant("xtworkPi", "codex", true)).toBe(false);
    expect(isBuiltInXtworkAssistant("codex", "codex", true)).toBe(false);
    expect(isBuiltInXtworkAssistant(null, "pi", true)).toBe(false);
  });

  it("resolves built-in xtworkPi to full-access, Codex/supported agents to auto, and others conservatively", () => {
    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("full-access");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: false,
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: "pi",
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "pi",
        driver: "pi",
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "codex",
        driver: "codex",
        supportedRuntimeModes: undefined,
      }),
    ).toBe("auto");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        supportedRuntimeModes: undefined,
      }),
    ).toBe("auto");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "opencode",
        driver: "opencode",
        supportedRuntimeModes: OPENCODE_MODES,
      }),
    ).toBe("auto");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "kiro",
        driver: "kiro",
        supportedRuntimeModes: KIRO_MODES,
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "antigravity",
        driver: "antigravity",
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");
  });

  it("honors explicit configured defaults and organization ceilings without exceeding supported modes", () => {
    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: "approval-required",
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
        maxRuntimeMode: "auto",
      }),
    ).toBe("auto-accept-edits");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
        maxRuntimeMode: "approval-required",
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "codex",
        driver: "codex",
        supportedRuntimeModes: undefined,
        maxRuntimeMode: "auto-accept-edits",
      }),
    ).toBe("auto-accept-edits");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: "approval-required",
        instanceId: "external-full-only",
        driver: "custom",
        supportedRuntimeModes: ["full-access"],
        maxRuntimeMode: "approval-required",
      }),
    ).toBe("approval-required");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "external-full-only",
        driver: "custom",
        supportedRuntimeModes: ["full-access"],
      }),
    ).toBe("auto");

    expect(
      resolveDefaultRuntimeModeForAgent({
        configuredDefault: null,
        instanceId: "xtworkPi",
        driver: null,
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
      }),
    ).toBe("approval-required");
  });

  it("computes conservative fanout preview and preserves existing concrete drafts without leaking full-access", () => {
    expect(
      resolveFanoutPreviewRuntimeMode(
        [
          {
            instanceId: "xtworkPi",
            driver: "pi",
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_MODES,
          },
          { instanceId: "codex", driver: "codex" },
        ],
        { configuredDefault: null },
      ),
    ).toBe("auto");

    expect(
      resolveFanoutPreviewRuntimeMode(
        [
          {
            instanceId: "xtworkPi",
            driver: "pi",
            isBuiltInAssistant: false,
            supportedRuntimeModes: PI_MODES,
          },
          { instanceId: "codex", driver: "codex" },
        ],
        { configuredDefault: null },
      ),
    ).toBe("approval-required");

    expect(
      resolveFanoutPreviewRuntimeMode(
        [
          {
            instanceId: "xtworkPi",
            driver: "pi",
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_MODES,
          },
          { instanceId: "codex", driver: "codex" },
          { instanceId: "kiro", driver: "kiro", supportedRuntimeModes: KIRO_MODES },
        ],
        { configuredDefault: null },
      ),
    ).toBe("approval-required");

    expect(
      resolveDraftEffectiveRuntimeMode({
        explicitComposerRuntimeMode: null,
        persistedDraftRuntimeMode: "approval-required",
        defaultRuntimeMode: "full-access",
      }),
    ).toBe("approval-required");

    expect(
      resolveDraftEffectiveRuntimeMode({
        explicitComposerRuntimeMode: null,
        persistedDraftRuntimeMode: "full-access",
        defaultRuntimeMode: "auto",
      }),
    ).toBe("auto");

    expect(
      resolveDraftEffectiveRuntimeMode({
        explicitComposerRuntimeMode: "approval-required",
        persistedDraftRuntimeMode: null,
        defaultRuntimeMode: "full-access",
      }),
    ).toBe("approval-required");
  });
});
