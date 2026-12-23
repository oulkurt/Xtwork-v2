import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type RuntimeMode,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveNewThreadRuntimeMode } from "./thread-settings-options";

const PI_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];
const CODEX_MODES: ReadonlyArray<RuntimeMode> = ["approval-required", "auto", "full-access"];
const KIRO_MODES: ReadonlyArray<RuntimeMode> = ["approval-required", "full-access"];

const policy = (maxRuntimeMode: RuntimeMode): ManagedPolicySummary => ({
  organization: "Acme Corp",
  lockedSettings: [],
  limits: { maxRuntimeMode },
});

const providerOf = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly isBuiltInAssistant?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
}): Pick<
  ServerProvider,
  "instanceId" | "driver" | "isBuiltInAssistant" | "supportedRuntimeModes"
> => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  ...(input.isBuiltInAssistant !== undefined
    ? { isBuiltInAssistant: input.isBuiltInAssistant }
    : {}),
  ...(input.supportedRuntimeModes !== undefined
    ? { supportedRuntimeModes: [...input.supportedRuntimeModes] }
    : {}),
});

describe("mobile new task Follow agent runtimeMode resolution", () => {
  const builtInPi = providerOf({
    instanceId: "xtworkPi",
    driver: "pi",
    isBuiltInAssistant: true,
    supportedRuntimeModes: PI_MODES,
  });
  const importedExternalPi = providerOf({
    instanceId: "xtworkPi",
    driver: "pi",
    supportedRuntimeModes: PI_MODES,
  });
  const codex = providerOf({
    instanceId: "codex",
    driver: "codex",
    supportedRuntimeModes: CODEX_MODES,
  });
  const kiro = providerOf({
    instanceId: "kiro",
    driver: "kiro",
    supportedRuntimeModes: KIRO_MODES,
  });

  it("resolves Follow agent per provider and organization ceiling instead of hardcoding auto", () => {
    expect(resolveNewThreadRuntimeMode(undefined, null, undefined, builtInPi)).toBe("full-access");
    expect(resolveNewThreadRuntimeMode(undefined, null, policy("auto"), builtInPi)).toBe(
      "auto-accept-edits",
    );
    expect(
      resolveNewThreadRuntimeMode(undefined, null, policy("approval-required"), builtInPi),
    ).toBe("approval-required");

    expect(resolveNewThreadRuntimeMode(undefined, null, undefined, importedExternalPi)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, null, undefined, codex)).toBe("auto");
    expect(resolveNewThreadRuntimeMode(undefined, null, policy("approval-required"), codex)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode(undefined, null, undefined, kiro)).toBe("approval-required");
  });

  it("preserves explicit draft choices within ceiling and steps down unsupported switched providers consistently across preview and enqueue", () => {
    expect(resolveNewThreadRuntimeMode("approval-required", null, undefined, builtInPi)).toBe(
      "approval-required",
    );
    expect(resolveNewThreadRuntimeMode("full-access", null, undefined, codex)).toBe("full-access");
    expect(resolveNewThreadRuntimeMode("full-access", null, policy("auto"), codex)).toBe("auto");
    expect(resolveNewThreadRuntimeMode("auto", null, undefined, importedExternalPi)).toBe(
      "approval-required",
    );

    const providers = [builtInPi, importedExternalPi, codex, kiro];
    for (const provider of providers) {
      for (const managedPolicy of [undefined, policy("auto"), policy("approval-required")]) {
        for (const draftMode of [undefined, "approval-required", "auto", "full-access"] as const) {
          const preview = resolveNewThreadRuntimeMode(draftMode, null, managedPolicy, provider);
          const queued = resolveNewThreadRuntimeMode(draftMode, null, managedPolicy, provider);
          expect(queued).toBe(preview);
        }
      }
    }
  });
});
