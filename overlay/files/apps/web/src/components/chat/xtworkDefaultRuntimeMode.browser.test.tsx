import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  isRuntimeModeAbove,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveDefaultRuntimeModeForAgent,
  resolveFanoutPreviewRuntimeMode,
  type ModelSelection,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { ComposerControlsBar } from "./ComposerControlsBar";
import { ComposerFooterModeControls } from "./ComposerFooterControls";
import { resolveRuntimeModeOptions, runtimeModeOptions } from "./runtimeModeConfig";
import { useComposerSelection } from "./useComposerSelection";
import { useMultipleModelSend } from "./useMultipleModelSend";
import { draftFanoutSelectionsAtom } from "./chatViewSend";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { type DraftId, useComposerDraftStore } from "../../composerDraftStore";

const startTurnSpy = vi.hoisted(() => vi.fn());

vi.mock(import("../../state/use-orchestration-command"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useOrchestrationCommand: (() => startTurnSpy) as typeof actual.useOrchestrationCommand,
  };
});

const PI_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];
const KIRO_MODES: ReadonlyArray<RuntimeMode> = ["approval-required", "full-access"];

function makeEntry(input: {
  readonly instanceId: string;
  readonly driverKind: string;
  readonly isBuiltInAssistant?: boolean;
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly modelSlug: string;
}): ProviderInstanceEntry {
  const snapshot = {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driverKind),
    provider: ProviderDriverKind.make(input.driverKind),
    ...(input.isBuiltInAssistant !== undefined
      ? { isBuiltInAssistant: input.isBuiltInAssistant }
      : {}),
    displayName: input.instanceId,
    enabled: true,
    installed: true,
    availability: "available",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: new Date().toISOString(),
    models: [
      {
        slug: input.modelSlug,
        name: input.modelSlug,
        isCustom: false,
        capabilities: null,
      },
    ],
    slashCommands: [],
    skills: [],
    ...(input.supportedRuntimeModes !== undefined
      ? { supportedRuntimeModes: [...input.supportedRuntimeModes] }
      : {}),
  } as unknown as ServerProvider;
  return {
    instanceId: snapshot.instanceId,
    driverKind: snapshot.driver,
    displayName: input.instanceId,
    enabled: true,
    installed: true,
    status: "ready",
    isDefault: true,
    isAvailable: true,
    snapshot,
    models: snapshot.models,
  };
}

function SingleAgentControlsHarness(props: { readonly showModelPicker: boolean }) {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const [pickerOpen, setPickerOpen] = useState(false);
  const envId = EnvironmentId.make("env-local");
  const threadId = ThreadId.make("thread-single");
  const entry = makeEntry({
    instanceId: "xtworkPi",
    driverKind: "pi",
    supportedRuntimeModes: PI_MODES,
    modelSlug: "xtwork/standard",
  });
  const modelOptionsByInstance = new Map([
    [
      entry.instanceId,
      [{ slug: "xtwork/standard", name: "Standard", isCustom: false, capabilities: null }],
    ],
  ]);
  return (
    <div>
      <ComposerControlsBar
        environmentId={envId}
        workspaceCwd="/tmp/demo"
        routeKind="draft"
        routeThreadRef={scopeThreadRef(envId, threadId)}
        draftId={"draft-single" as DraftId}
        selectedProvider={entry.driverKind}
        selectedInstanceId={entry.instanceId}
        selectedModel="xtwork/standard"
        selectedProviderModels={entry.models}
        composerModelOptions={null}
        reportedModelSelection={null}
        promptUltrathink="none"
        onPromptEdit={() => {}}
        effortDisplay="label"
        permissionsShownInStrip={false}
        compatibleRuntimeMode={mode}
        defaultRuntimeMode="full-access"
        compatibleRuntimeModeOptions={resolveRuntimeModeOptions(PI_MODES, undefined)}
        handleRuntimeModeChange={setMode}
        composerControlsCollapsed={false}
        composerControlsHidden={false}
        restingHiddenBlockCount={0}
        iconOnlyBlockCount={0}
        showProviderUnavailable={false}
        providerSetupInstanceId={undefined}
        onOpenProviderSetup={() => {}}
        providerCatalogPending={false}
        isSendBusy={false}
        multipleModelsEnabled={false}
        multipleModelSelections={null}
        onMultipleModelSelectionsChange={() => {}}
        selectedModelSelection={{ instanceId: entry.instanceId, model: "xtwork/standard" }}
        onProviderModelSelect={() => {}}
        activeThreadModelSelection={undefined}
        selectedModelForPickerWithCustomFallback="xtwork/standard"
        lockedProvider={null}
        lockedContinuationGroupKey={null}
        providerInstanceEntries={[entry]}
        keybindings={DEFAULT_RESOLVED_KEYBINDINGS}
        modelOptionsByInstance={modelOptionsByInstance}
        terminalOpen={false}
        showModelPicker={props.showModelPicker}
        modelPickerOpen={pickerOpen}
        onModelPickerOpenChange={setPickerOpen}
        modelPickerIconClassName={undefined}
        getModelDisabledReason={() => null}
      />
      <p role="status">{mode}</p>
    </div>
  );
}

describe("single-agent permissions menu and multi-model fanout defaults", () => {
  it("keeps permissions menu reachable and adjustable when showModelPicker is false for a single built-in agent", async () => {
    await using screen = await render(<SingleAgentControlsHarness showModelPicker={false} />);
    const trigger = screen.getByRole("button", { name: "Permissions: Full access" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);
    await expect
      .element(page.getByRole("menuitemradio", { name: "Full access" }))
      .toHaveAttribute("aria-checked", "true");
    await userEvent.click(page.getByRole("menuitemradio", { name: "Supervised" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("approval-required");
  });

  it("dispatches per-agent default runtime modes in multi-model fanout without leaking full-access to Codex or Kiro", async () => {
    startTurnSpy.mockReset();
    startTurnSpy.mockResolvedValue({ _tag: "Success", value: undefined });

    const envId = EnvironmentId.make("env-fanout");
    const draftId = "draft-fanout-1" as DraftId;
    const threadId = ThreadId.make("thread-fanout-origin");
    const routeThreadKey = `${envId}:${threadId}`;
    const piEntry = makeEntry({
      instanceId: "xtworkPi",
      driverKind: "pi",
      isBuiltInAssistant: true,
      supportedRuntimeModes: PI_MODES,
      modelSlug: "xtwork/standard",
    });
    const codexEntry = makeEntry({
      instanceId: "codex",
      driverKind: "codex",
      modelSlug: "gpt-5.4",
    });
    const kiroEntry = makeEntry({
      instanceId: "kiro",
      driverKind: "kiro",
      supportedRuntimeModes: KIRO_MODES,
      modelSlug: "kiro-default",
    });
    const selections: ReadonlyArray<ModelSelection> = [
      { instanceId: piEntry.instanceId, model: "xtwork/standard" },
      { instanceId: codexEntry.instanceId, model: "gpt-5.4" },
      { instanceId: kiroEntry.instanceId, model: "kiro-default" },
    ];
    useComposerDraftStore.getState().setPrompt(draftId, "compare agents");
    appAtomRegistry.set(draftFanoutSelectionsAtom(routeThreadKey), selections);

    let triggerSend: (() => Promise<void>) | null = null;
    function FanoutHarness(props: { readonly explicitRuntimeMode: RuntimeMode | null }) {
      const send = useMultipleModelSend({
        environmentId: envId,
        routeThreadKey,
        currentRouteThreadKeyRef: { current: routeThreadKey },
        draftId,
        composerDraftTarget: draftId,
        composerRef: { current: null },
        promptRef: { current: "compare agents" },
        runtimeMode: props.explicitRuntimeMode ?? "approval-required",
        configuredDefaultRuntimeMode: DEFAULT_SERVER_SETTINGS.defaultRuntimeMode,
        explicitRuntimeMode: props.explicitRuntimeMode,
        managedRuntimeModeCeiling: undefined,
        providerInstanceEntries: [piEntry, codexEntry, kiroEntry],
        startFromOrigin: false,
        resetLocalDispatch: () => {},
        setThreadError: () => {},
      });
      triggerSend = () =>
        send({
          threadId,
          project: {
            id: ProjectId.make("proj-1"),
            environmentId: envId,
            title: "Demo",
            workspaceRoot: "/tmp/demo",
            defaultBranch: "main",
            archivedAt: null,
            isScratch: false,
          } as never,
          branch: "main",
          selections,
          targets: selections.map((selection) => ({ selection, text: "compare agents" })),
          sendSnapshot: {
            draftText: "compare agents",
            messageText: "compare agents",
            images: [],
            files: [],
            attachments: [],
            terminalContexts: [],
            sendableTerminalContexts: [],
            previewAnnotations: [],
            reviewComments: [],
            threadContexts: [],
            environmentContexts: [],
            replyTo: null,
          } as never,
          createdAt: new Date().toISOString(),
          attachmentsPromise: Promise.resolve([]),
          usesAttachmentUploads: false,
          readFileBlockReason: () => null,
          buildOutgoingMessageContext: () => undefined,
          isCurrentSend: () => true,
          draftChangedDuringPreparation: () => false,
        });
      return null;
    }

    await using screen1 = await render(<FanoutHarness explicitRuntimeMode={null} />);
    expect(screen1).toBeTruthy();
    await triggerSend!();

    expect(startTurnSpy).toHaveBeenCalledTimes(3);
    const byInstance = new Map<string, { turnMode: RuntimeMode; createMode: RuntimeMode }>();
    for (const [call] of startTurnSpy.mock.calls) {
      const input = (call as {
        readonly input: {
          readonly modelSelection: ModelSelection;
          readonly runtimeMode: RuntimeMode;
          readonly bootstrap: { readonly createThread: { readonly runtimeMode: RuntimeMode } };
        };
      }).input;
      byInstance.set(input.modelSelection.instanceId, {
        turnMode: input.runtimeMode,
        createMode: input.bootstrap.createThread.runtimeMode,
      });
    }
    expect(byInstance.get("xtworkPi")).toEqual({
      turnMode: "full-access",
      createMode: "full-access",
    });
    expect(byInstance.get("codex")).toEqual({ turnMode: "auto", createMode: "auto" });
    expect(byInstance.get("kiro")).toEqual({
      turnMode: "approval-required",
      createMode: "approval-required",
    });

    startTurnSpy.mockClear();
    await using screen2 = await render(<FanoutHarness explicitRuntimeMode="approval-required" />);
    expect(screen2).toBeTruthy();
    await triggerSend!();
    expect(startTurnSpy).toHaveBeenCalledTimes(3);
    for (const [call] of startTurnSpy.mock.calls) {
      const input = (call as {
        readonly input: {
          readonly runtimeMode: RuntimeMode;
          readonly bootstrap: { readonly createThread: { readonly runtimeMode: RuntimeMode } };
        };
      }).input;
      expect(input.runtimeMode).toBe("approval-required");
      expect(input.bootstrap.createThread.runtimeMode).toBe("approval-required");
    }
  });

  it("shows Follow agent with per-target permissions for mixed fanout and lets manual selection override", async () => {
    function MixedFanoutPermissionsHarness() {
      const [explicit, setExplicit] = useState<RuntimeMode | null>(null);
      return (
        <div>
          <ComposerFooterModeControls
            runtimeMode={explicit ?? "auto"}
            runtimeModeOptions={resolveRuntimeModeOptions(runtimeModeOptions, undefined)}
            fanoutPerAgentPermissions={
              explicit === null
                ? [
                    { label: "小瞳", mode: "full-access" },
                    { label: "Codex", mode: "auto" },
                  ]
                : undefined
            }
            accessDisplay="label"
            onRuntimeModeChange={setExplicit}
          />
          <p role="status">{explicit ?? "follow-agent"}</p>
        </div>
      );
    }

    await using screen = await render(<MixedFanoutPermissionsHarness />);
    const trigger = screen.getByRole("button", { name: "Permissions: Follow agent" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);
    await expect.element(page.getByText("小瞳: Full access · Codex: Auto")).toBeVisible();
    await expect
      .element(page.getByRole("menuitemradio", { name: "Supervised" }))
      .toHaveAttribute("aria-checked", "false");
    await userEvent.click(page.getByRole("menuitemradio", { name: "Supervised" }));
    await expect.element(screen.getByRole("status")).toHaveTextContent("approval-required");
    const nextTrigger = screen.getByRole("button", { name: "Permissions: Supervised" });
    await expect.element(nextTrigger).toBeVisible();
    await userEvent.click(nextTrigger);
    await expect
      .element(page.getByRole("menuitemradio", { name: "Supervised" }))
      .toHaveAttribute("aria-checked", "true");
  });

  it("commits explicit Auto selection on mixed xtworkPi + Codex fanout through useComposerSelection, dispatches conservative permissions to xtworkPi, and survives persisted draft reload", async () => {
    startTurnSpy.mockClear();
    const envId = EnvironmentId.make("env-fanout-auto");
    const projectId = ProjectId.make("proj-fanout-auto");
    const threadId = ThreadId.make("thread-fanout-auto");
    const draftId = "draft-fanout-auto" as DraftId;
    const piEntry = makeEntry({
      instanceId: "xtworkPi",
      driverKind: "pi",
      isBuiltInAssistant: true,
      supportedRuntimeModes: PI_MODES,
      modelSlug: "xtwork/standard",
    });
    const codexEntry = makeEntry({
      instanceId: "codex",
      driverKind: "codex",
      modelSlug: "gpt-5.4",
    });
    const entries = [piEntry, codexEntry];
    const selections: ReadonlyArray<ModelSelection> = [
      { instanceId: piEntry.instanceId, model: "xtwork/standard" },
      { instanceId: codexEntry.instanceId, model: "gpt-5.4" },
    ];
    useComposerDraftStore.getState().setLogicalProjectDraftThreadId(
      `${envId}:${projectId}`,
      { environmentId: envId, projectId },
      draftId,
      {
        threadId,
        createdAt: new Date().toISOString(),
        runtimeMode: null,
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        envMode: "local",
      },
    );
    const routeThreadKey = `${envId}:${threadId}`;
    const fanoutAtom = draftFanoutSelectionsAtom(routeThreadKey);
    appAtomRegistry.set(fanoutAtom, selections);

    let triggerSend: (() => Promise<void>) | null = null;

    function RealMixedFanoutAutoHarness() {
      const draftThread = useComposerDraftStore((store) => store.getDraftSession(draftId));
      const composerRuntimeMode = useComposerDraftStore(
        (store) => store.getComposerDraft(draftId)?.runtimeMode ?? null,
      );
      const fanoutTargetPermissions = entries.map((entry) => ({
        label: entry.displayName,
        mode: resolveDefaultRuntimeModeForAgent({
          configuredDefault: null,
          instanceId: entry.instanceId,
          driver: entry.driverKind,
          isBuiltInAssistant: entry.snapshot.isBuiltInAssistant,
          supportedRuntimeModes: entry.snapshot.supportedRuntimeModes,
        }),
      }));
      const previewDefault = resolveFanoutPreviewRuntimeMode(
        entries.map((entry) => ({
          instanceId: entry.instanceId,
          driver: entry.driverKind,
          isBuiltInAssistant: entry.snapshot.isBuiltInAssistant,
          supportedRuntimeModes: entry.snapshot.supportedRuntimeModes,
        })),
        { configuredDefault: null },
      )!;
      const persistedDraftRestrictsDefault =
        draftThread?.runtimeMode != null &&
        fanoutTargetPermissions.some((entry) =>
          isRuntimeModeAbove(entry.mode, draftThread.runtimeMode!),
        );
      const explicitDraftRuntimeMode =
        composerRuntimeMode ??
        (persistedDraftRestrictsDefault ? (draftThread?.runtimeMode ?? null) : null);
      const fanoutPerAgentPermissions =
        explicitDraftRuntimeMode === null &&
        new Set(fanoutTargetPermissions.map((entry) => entry.mode)).size > 1
          ? fanoutTargetPermissions
          : undefined;
      const runtimeMode = explicitDraftRuntimeMode ?? previewDefault;

      const { handleRuntimeModeChangeStable } = useComposerSelection({
        environmentId: envId,
        composerDraftTarget: draftId,
        draftThread,
        activeThread: undefined,
        activeRuntime: null,
        activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
        settings: DEFAULT_SERVER_SETTINGS as never,
        providerStatuses: entries.map((entry) => entry.snapshot),
        lockedProvider: null,
        supportsProviderSwitchingViaHandoff: false,
        multipleModelSelections: selections,
        runtimeMode,
        hasMixedFanoutPermissions: fanoutPerAgentPermissions !== undefined,
        isLocalDraftThread: true,
        canOverrideServerThreadEnvMode: false,
        setPendingServerThreadEnvModeEntry: () => {},
        setPendingServerThreadStartFromOriginByThreadId: () => {},
        scheduleComposerFocus: () => {},
      });

      const send = useMultipleModelSend({
        environmentId: envId,
        routeThreadKey,
        currentRouteThreadKeyRef: { current: routeThreadKey },
        draftId,
        composerDraftTarget: draftId,
        composerRef: { current: null },
        promptRef: { current: "compare mixed auto" },
        runtimeMode,
        configuredDefaultRuntimeMode: null,
        explicitRuntimeMode: explicitDraftRuntimeMode,
        managedRuntimeModeCeiling: undefined,
        providerInstanceEntries: entries,
        startFromOrigin: false,
        resetLocalDispatch: () => {},
        setThreadError: () => {},
      });

      triggerSend = () =>
        send({
          threadId,
          project: {
            id: projectId,
            environmentId: envId,
            title: "Demo",
            workspaceRoot: "/tmp/demo",
            defaultBranch: "main",
            archivedAt: null,
            isScratch: false,
          } as never,
          branch: "main",
          selections,
          targets: selections.map((selection) => ({ selection, text: "compare mixed auto" })),
          sendSnapshot: {
            draftText: "compare mixed auto",
            messageText: "compare mixed auto",
            images: [],
            files: [],
            attachments: [],
            terminalContexts: [],
            sendableTerminalContexts: [],
            previewAnnotations: [],
            reviewComments: [],
            threadContexts: [],
            environmentContexts: [],
            replyTo: null,
          } as never,
          createdAt: new Date().toISOString(),
          attachmentsPromise: Promise.resolve([]),
          usesAttachmentUploads: false,
          readFileBlockReason: () => null,
          buildOutgoingMessageContext: () => undefined,
          isCurrentSend: () => true,
          draftChangedDuringPreparation: () => false,
        });

      return (
        <div>
          <ComposerFooterModeControls
            runtimeMode={runtimeMode}
            runtimeModeOptions={resolveRuntimeModeOptions(runtimeModeOptions, undefined)}
            fanoutPerAgentPermissions={fanoutPerAgentPermissions}
            accessDisplay="label"
            onRuntimeModeChange={handleRuntimeModeChangeStable}
          />
          <p role="status">{explicitDraftRuntimeMode ?? "follow-agent"}</p>
        </div>
      );
    }

    await using screen = await render(<RealMixedFanoutAutoHarness />);
    const trigger = screen.getByRole("button", { name: "Permissions: Follow agent" });
    await expect.element(trigger).toBeVisible();
    await userEvent.click(trigger);
    await userEvent.click(page.getByRole("menuitemradio", { name: "Auto" }));

    await expect.element(screen.getByRole("status")).toHaveTextContent("auto");
    expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.runtimeMode).toBe("auto");
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.runtimeMode).toBe("auto");
    const autoTrigger = screen.getByRole("button", { name: "Permissions: Auto" });
    await expect.element(autoTrigger).toBeVisible();

    useComposerDraftStore.getState().setPrompt(draftId, "compare mixed auto");
    await triggerSend!();
    expect(startTurnSpy).toHaveBeenCalledTimes(2);
    const firstDispatch = new Map<string, { turnMode: RuntimeMode; createMode: RuntimeMode }>();
    for (const [call] of startTurnSpy.mock.calls) {
      const input = (call as {
        readonly input: {
          readonly modelSelection: ModelSelection;
          readonly runtimeMode: RuntimeMode;
          readonly bootstrap: { readonly createThread: { readonly runtimeMode: RuntimeMode } };
        };
      }).input;
      firstDispatch.set(input.modelSelection.instanceId, {
        turnMode: input.runtimeMode,
        createMode: input.bootstrap.createThread.runtimeMode,
      });
    }
    expect(firstDispatch.get("xtworkPi")).toEqual({
      turnMode: "approval-required",
      createMode: "approval-required",
    });
    expect(firstDispatch.get("codex")).toEqual({ turnMode: "auto", createMode: "auto" });

    useComposerDraftStore.getState().setRuntimeMode(draftId, null);
    await expect.element(screen.getByRole("status")).toHaveTextContent("auto");
    startTurnSpy.mockClear();
    useComposerDraftStore.getState().setPrompt(draftId, "compare mixed auto");
    await triggerSend!();
    expect(startTurnSpy).toHaveBeenCalledTimes(2);
    const reloadedDispatch = new Map<string, RuntimeMode>();
    for (const [call] of startTurnSpy.mock.calls) {
      const input = (call as {
        readonly input: {
          readonly modelSelection: ModelSelection;
          readonly runtimeMode: RuntimeMode;
        };
      }).input;
      reloadedDispatch.set(input.modelSelection.instanceId, input.runtimeMode);
    }
    expect(reloadedDispatch.get("xtworkPi")).toBe("approval-required");
    expect(reloadedDispatch.get("codex")).toBe("auto");
  });
});
