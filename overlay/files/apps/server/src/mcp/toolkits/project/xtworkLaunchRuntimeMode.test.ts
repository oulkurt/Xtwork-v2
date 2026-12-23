import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type ManagedPolicySummary,
  type ModelSelection,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type Project as ProjectRecord,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as DocumentText from "../../../provider/DocumentText.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const CODEX_MODES: ReadonlyArray<RuntimeMode> = ["approval-required", "auto", "full-access"];
const PI_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
];

const makeProvider = (input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly isBuiltInAssistant?: boolean;
  readonly supportedRuntimeModes: ReadonlyArray<RuntimeMode>;
  readonly model: string;
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make(input.instanceId),
  driver: ProviderDriverKind.make(input.driver),
  ...(input.isBuiltInAssistant !== undefined
    ? { isBuiltInAssistant: input.isBuiltInAssistant }
    : {}),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  supportedRuntimeModes: [...input.supportedRuntimeModes],
  models: [{ slug: input.model, name: input.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const launchOutsideThread = Effect.fnUntraced(function* (input: {
  readonly callerCeiling: RuntimeMode;
  readonly orgCeiling?: RuntimeMode;
  readonly projectDefaultRuntimeMode?: RuntimeMode | null;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
}) {
  const projectId = ProjectId.make("project:mcp-default-mode");
  const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
  const managedPolicy: ManagedPolicySummary | undefined =
    input.orgCeiling !== undefined
      ? {
          organization: "Acme Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: input.orgCeiling },
        }
      : undefined;
  const baseSettingsLayer = ServerSettings.layerTest(
    input.projectDefaultRuntimeMode === undefined
      ? {}
      : { defaultRuntimeMode: input.projectDefaultRuntimeMode },
  );
  const settingsLayer =
    managedPolicy === undefined
      ? baseSettingsLayer
      : Layer.effect(
          ServerSettings.ServerSettingsService,
          Effect.gen(function* () {
            const base = yield* ServerSettings.ServerSettingsService;
            return {
              ...base,
              managedPolicy,
            };
          }),
        ).pipe(Layer.provide(baseSettingsLayer));

  const dependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers),
    }),
    settingsLayer,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:external-mcp",
      thread: undefined,
      client: {
        sessionId: "external-mcp-1",
        label: "External MCP",
        access: input.callerCeiling,
      },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(null as OrchestrationV2ThreadShell | null),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: () => Effect.void,
      launch: (launch) => {
        launched.push(launch);
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: "/projects/mcp-default-mode",
                defaultModelSelection: input.modelSelection,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-default-mode-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

  const toolkit = yield* ProjectToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
    ),
  );
  const result = yield* toolkit
    .handle("t3_thread_launch", {
      title: "Launch",
      projectId,
      modelSelection: input.modelSelection,
      ...(input.runtimeMode === undefined ? {} : { runtimeMode: input.runtimeMode }),
    })
    .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

  return { result: result.at(-1)?.result, launched };
});

it.effect(
  "resolves outside-a-thread omitted runtimeMode per agent bounded by caller and org ceilings without treating ceiling as default",
  () =>
    Effect.gen(function* () {
      const codex = makeProvider({
        instanceId: "codex",
        driver: "codex",
        supportedRuntimeModes: CODEX_MODES,
        model: "gpt-5.4",
      });
      const builtInPi = makeProvider({
        instanceId: "xtworkPi",
        driver: "pi",
        isBuiltInAssistant: true,
        supportedRuntimeModes: PI_MODES,
        model: "xtwork/standard",
      });
      const importedExternalPi = makeProvider({
        instanceId: "xtworkPi",
        driver: "pi",
        supportedRuntimeModes: PI_MODES,
        model: "xtwork/standard",
      });
      const externalPi = makeProvider({
        instanceId: "pi",
        driver: "pi",
        supportedRuntimeModes: PI_MODES,
        model: "pi-model",
      });
      const fullOnlyExternal = makeProvider({
        instanceId: "external-full-only",
        driver: "custom",
        supportedRuntimeModes: ["full-access"],
        model: "custom-model",
      });

      const codexDefault = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
      });
      expect(codexDefault.launched[0]?.runtimeMode).toBe("auto");

      const codexOrgCapped = yield* launchOutsideThread({
        callerCeiling: "full-access",
        orgCeiling: "approval-required",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
      });
      expect(codexOrgCapped.launched[0]?.runtimeMode).toBe("approval-required");

      const codexCallerCapped = yield* launchOutsideThread({
        callerCeiling: "approval-required",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
      });
      expect(codexCallerCapped.launched[0]?.runtimeMode).toBe("approval-required");

      const builtInDefault = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [builtInPi],
        modelSelection: { instanceId: builtInPi.instanceId, model: "xtwork/standard" },
      });
      expect(builtInDefault.launched[0]?.runtimeMode).toBe("full-access");

      const builtInCallerCapped = yield* launchOutsideThread({
        callerCeiling: "auto",
        projectDefaultRuntimeMode: null,
        providers: [builtInPi],
        modelSelection: { instanceId: builtInPi.instanceId, model: "xtwork/standard" },
      });
      expect(builtInCallerCapped.launched[0]?.runtimeMode).toBe("auto-accept-edits");

      const externalXtworkPi = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [importedExternalPi],
        modelSelection: { instanceId: importedExternalPi.instanceId, model: "xtwork/standard" },
      });
      expect(externalXtworkPi.launched[0]?.runtimeMode).toBe("approval-required");

      const externalPiDefault = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [externalPi],
        modelSelection: { instanceId: externalPi.instanceId, model: "pi-model" },
      });
      expect(externalPiDefault.launched[0]?.runtimeMode).toBe("approval-required");

      const fullOnlyDefault = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [fullOnlyExternal],
        modelSelection: { instanceId: fullOnlyExternal.instanceId, model: "custom-model" },
      });
      expect(fullOnlyDefault.launched[0]?.runtimeMode).toBe("approval-required");

      const manualFullAccess = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
      });
      expect(manualFullAccess.launched[0]?.runtimeMode).toBe("full-access");

      const manualStricter = yield* launchOutsideThread({
        callerCeiling: "full-access",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
        runtimeMode: "approval-required",
      });
      expect(manualStricter.launched[0]?.runtimeMode).toBe("approval-required");

      const escalationDenied = yield* launchOutsideThread({
        callerCeiling: "auto",
        projectDefaultRuntimeMode: null,
        providers: [codex],
        modelSelection: { instanceId: codex.instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
      });
      expect(escalationDenied.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalationDenied.launched).toHaveLength(0);
    }),
);
