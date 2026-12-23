import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type RuntimeMode,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ProjectDefaultsSettings } from "./ProjectDefaultsSettings";
import { resolveScopedSettingsTargets } from "./scopedSettings";

const envId = EnvironmentId.make("env-local");
const scopeState = vi.hoisted(() => ({
  settings: null as ServerSettings | null,
  managedPolicy: undefined as ManagedPolicySummary | undefined,
  patches: [] as ServerSettingsPatch[],
  onUpdate: null as ((patch: ServerSettingsPatch) => void) | null,
}));

vi.mock("./SettingsScopeContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./SettingsScopeContext")>();
  return {
    ...actual,
    useSettingsScope: () => {
      const currentSettings = scopeState.settings ?? DEFAULT_SERVER_SETTINGS;
      const connected = [
        {
          environmentId: envId,
          label: "Local",
          connection: { phase: "connected" as const },
          serverConfig: {
            settings: currentSettings,
            managedPolicy: scopeState.managedPolicy,
          },
        },
      ];
      const scope = {
        kind: "environment" as const,
        environmentId: envId,
        environmentIds: [envId],
        label: "Local",
        sectionLabel: "Local",
      } as never;
      const targets = resolveScopedSettingsTargets(scope, connected);
      return {
        scope,
        environments: connected,
        connectedEnvironments: connected,
        environment: connected[0]!,
        targets,
        target: targets[0]!,
      };
    },
    useOptionalSettingsScope: () => null,
  };
});

vi.mock("./useScopedSettings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useScopedSettings")>();
  return {
    ...actual,
    useScopedSettings: () => scopeState.settings ?? DEFAULT_SERVER_SETTINGS,
    useScopedSettingsMixed: () => false,
    useScopedSettingSource: () => "environment" as const,
    useUpdateScopedSettings: () => (patch: ServerSettingsPatch) => {
      scopeState.patches.push(patch);
      scopeState.onUpdate?.(patch);
    },
  };
});

vi.mock("../../state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/session")>()),
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: () => [envId],
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentId: () => envId,
  useEnvironmentProviders: () => new Map(),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: envId,
        label: "Local",
        connection: { phase: "connected" },
        serverConfig: {
          settings: scopeState.settings ?? DEFAULT_SERVER_SETTINGS,
          managedPolicy: scopeState.managedPolicy,
        },
      },
    ],
  }),
}));

vi.mock("../../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/entities")>()),
  useServerConfigs: () =>
    new Map([
      [
        envId,
        {
          settings: scopeState.settings ?? DEFAULT_SERVER_SETTINGS,
          managedPolicy: scopeState.managedPolicy,
        },
      ],
    ]),
}));

function SettingsHarness(props: { readonly maxRuntimeMode?: RuntimeMode }) {
  const [current, setCurrent] = useState<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  scopeState.settings = current;
  scopeState.managedPolicy =
    props.maxRuntimeMode !== undefined
      ? {
          organization: "Acme Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: props.maxRuntimeMode },
        }
      : undefined;
  scopeState.onUpdate = (patch) => {
    setCurrent((prev) => applyServerSettingsPatch(prev, patch));
  };
  return <ProjectDefaultsSettings category="general" />;
}

describe("ProjectDefaultsSettings follow-agent default and reset", () => {
  it("shows Follow agent by default, updates on selection, resets back to null, and respects org ceiling", async () => {
    scopeState.patches = [];
    await using screen = await render(<SettingsHarness maxRuntimeMode="auto-accept-edits" />);
    const trigger = screen.getByRole("combobox", { name: "Default permissions" });
    await expect.element(trigger).toHaveTextContent("Follow agent");
    expect(
      screen.container.querySelector('[aria-label="Reset default permissions to default"]'),
    ).toBeNull();

    await userEvent.click(trigger);
    await expect.element(page.getByRole("option", { name: /Follow agent/ })).toBeVisible();
    await expect
      .element(page.getByRole("option", { name: /Full access/ }))
      .toHaveAttribute("aria-disabled", "true");
    await userEvent.click(page.getByRole("option", { name: /Supervised/ }));

    await expect.element(trigger).toHaveTextContent("Supervised");
    expect(scopeState.patches.at(-1)).toEqual({ defaultRuntimeMode: "approval-required" });

    const reset = screen.getByRole("button", { name: "Reset default permissions to default" });
    await expect.element(reset).toBeVisible();
    await userEvent.click(reset);

    await expect.element(trigger).toHaveTextContent("Follow agent");
    expect(scopeState.patches.at(-1)).toEqual({ defaultRuntimeMode: null });
    expect(AuthSettingsWriteScope).toBeTruthy();
  });
});
