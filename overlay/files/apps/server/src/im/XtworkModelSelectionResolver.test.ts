// @effect-diagnostics nodeBuiltinImport:off
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { PI_SUPPORTED_RUNTIME_MODES } from "@t3tools/provider-pi/server";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PI_DRIVER, PI_INHERIT_MODEL, PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { makeTeamService } from "../xtwork/teamService.ts";
import { dispatchIdentity, inboundMessage, makeDispatcher } from "./XtworkImDispatch.ts";
import { XtworkImMemory } from "./XtworkImMemory.ts";
import { DEFAULT_LEADER_ID } from "./XtworkImSecurity.ts";
import { makeBridgeEventHandler } from "./XtworkImService.ts";
import { makeLeaderMentionService } from "./XtworkLeaderMentions.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import { makeLeaderWorkThreads } from "./XtworkLeaderWorkThreads.ts";
import {
  NO_AVAILABLE_MODEL_ERROR_CODE,
  NO_AVAILABLE_MODEL_ERROR_MESSAGE,
  NO_BUILT_IN_MODEL_ERROR_MESSAGE,
  UNSELECTED_PI_MODEL_SELECTION,
  isVerifiedSelectionInCatalog,
  pickSafeBuiltInPiFallbackModel,
  resolveServerModelSelection,
} from "./XtworkModelSelectionResolver.ts";

function makeProvider(overrides: {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: "ready" | "warning" | "error" | "disabled";
  readonly availability?: "available" | "unavailable";
  readonly models: ReadonlyArray<{
    readonly slug: string;
    readonly name: string;
    readonly isCustom?: boolean;
  }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
    provider: ProviderDriverKind.make(overrides.driver),
    displayName: overrides.instanceId,
    enabled: overrides.enabled ?? true,
    installed: overrides.installed ?? true,
    availability: overrides.availability ?? "available",
    status: overrides.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    isBuiltInAssistant: overrides.instanceId === PI_INSTANCE_ID && overrides.driver === PI_DRIVER,
    supportedRuntimeModes: overrides.driver === PI_DRIVER ? [...PI_SUPPORTED_RUNTIME_MODES] : undefined,
    models: overrides.models.map((m) => ({
      slug: m.slug,
      name: m.name,
      isCustom: m.isCustom ?? false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  } as unknown as ServerProvider;
}

function makeSettings(overrides: Partial<ServerSettings> = {}): ServerSettings {
  return {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [PI_INSTANCE_ID]: { driver: PI_DRIVER, enabled: true },
      ...(overrides.providerInstances ?? {}),
    },
    ...overrides,
  };
}

function makeSettingsService(
  settings: ServerSettings,
  options?: {
    readonly defaultModelSlug?: string | null | undefined;
    readonly omitBundledPi?: boolean | undefined;
  },
) {
  return {
    ...(options?.omitBundledPi
      ? {}
      : {
          bundledPi: {
            getDefaultModelSlug: () => options?.defaultModelSlug ?? null,
          },
        }),
    getSettings: Effect.succeed(settings),
  };
}

function makeProviderRegistryService(providers: ReadonlyArray<ServerProvider>) {
  return {
    getProviders: Effect.succeed(providers),
  };
}

function makeTempSqliteLayer(dbPath: string) {
  return NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer));
}

describe("XtworkModelSelectionResolver unit rules", () => {
  it("enforces requireBuiltInPi, hidden models, and forged company custom model guards", () => {
    const piProvider = makeProvider({
      instanceId: PI_INSTANCE_ID,
      driver: PI_DRIVER,
      models: [
        { slug: "personal/deepseek-chat", name: "DeepSeek Chat" },
        { slug: "personal/hidden-model", name: "Hidden" },
        { slug: "xiaotong-work-team/deepseek-flash", name: "Company Flash" },
        { slug: "xiaotong-work-team/forged", name: "Forged", isCustom: true },
      ],
    });
    const claudeProvider = makeProvider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
    });
    const settings = makeSettings({
      providerModelPreferences: {
        [PI_INSTANCE_ID]: { hiddenModels: ["personal/hidden-model"], modelOrder: [] },
      },
    });
    const providers = [piProvider, claudeProvider];

    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-4-6" },
        providers,
        settings,
        { requireBuiltInPi: false },
      ),
    ).toBe(true);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet-4-6" },
        providers,
        settings,
        { requireBuiltInPi: true },
      ),
    ).toBe(false);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: PI_INSTANCE_ID, model: "personal/hidden-model" },
        providers,
        settings,
      ),
    ).toBe(false);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: PI_INSTANCE_ID, model: "xiaotong-work-team/forged" },
        providers,
        settings,
      ),
    ).toBe(false);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: PI_INSTANCE_ID, model: "xiaotong-work-team/deepseek-flash" },
        providers,
        settings,
        { requireBuiltInPi: true },
      ),
    ).toBe(true);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: PI_INSTANCE_ID, model: PI_INHERIT_MODEL },
        providers,
        settings,
      ),
    ).toBe(false);
    expect(
      isVerifiedSelectionInCatalog(
        { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
        providers,
        settings,
      ),
    ).toBe(false);
  });

  it("distinguishes authenticated company fallback from blank desktop threads and only uses xtwork/standard when visibly present", () => {
    const companyOnlyPi = makeProvider({
      instanceId: PI_INSTANCE_ID,
      driver: PI_DRIVER,
      models: [
        { slug: "xiaotong-work-team/mix", name: "Mix" },
        { slug: "xiaotong-work-team/deepseek-flash", name: "DeepSeek Flash" },
      ],
    });
    const settings = makeSettings();

    expect(
      pickSafeBuiltInPiFallbackModel([companyOnlyPi], settings, {
        allowAuthenticatedCompanyFallback: false,
      }),
    ).toBeNull();
    expect(
      pickSafeBuiltInPiFallbackModel([companyOnlyPi], settings, {
        allowAuthenticatedCompanyFallback: true,
      }),
    ).toEqual({
      instanceId: PI_INSTANCE_ID,
      model: "xiaotong-work-team/deepseek-flash",
    });
    expect(
      pickSafeBuiltInPiFallbackModel([companyOnlyPi], settings, {
        allowAuthenticatedCompanyFallback: true,
        preferredGatewaySlug: "xiaotong-work-team/mix",
      }),
    ).toEqual({
      instanceId: PI_INSTANCE_ID,
      model: "xiaotong-work-team/mix",
    });

    const devFallbackPi = makeProvider({
      instanceId: PI_INSTANCE_ID,
      driver: PI_DRIVER,
      models: [{ slug: "xtwork/standard", name: "Standard" }],
    });
    expect(
      pickSafeBuiltInPiFallbackModel([devFallbackPi], settings, {
        allowAuthenticatedCompanyFallback: true,
      }),
    ).toEqual({
      instanceId: PI_INSTANCE_ID,
      model: "xtwork/standard",
    });

    const emptyPi = makeProvider({
      instanceId: PI_INSTANCE_ID,
      driver: PI_DRIVER,
      models: [{ slug: "default", name: "Default" }],
    });
    expect(
      pickSafeBuiltInPiFallbackModel([emptyPi], settings, {
        allowAuthenticatedCompanyFallback: true,
      }),
    ).toBeNull();
  });

  it("follows the exact 7-step resolution priority and heals stale thread models", async () => {
    const leaderProj = ProjectId.make("proj-leader");
    const scratchProj = ProjectId.make("proj-scratch");
    const piProvider = makeProvider({
      instanceId: PI_INSTANCE_ID,
      driver: PI_DRIVER,
      models: [
        { slug: "personal/target", name: "Target" },
        { slug: "personal/pinned", name: "Pinned" },
        { slug: "personal/leader-proj", name: "Leader Proj" },
        { slug: "personal/scratch-proj", name: "Scratch Proj" },
        { slug: "personal/global", name: "Global" },
        { slug: "personal/fallback", name: "Fallback" },
      ],
    });
    const settings = makeSettings({
      defaultModelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/global" },
      projectSettingsOverrides: {
        [leaderProj]: {
          defaultModelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/leader-proj" },
        },
        [scratchProj]: {
          defaultModelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/scratch-proj" },
        },
      },
    });
    const pinnedThreadId = ThreadId.make("xtwork-leader-pinned");
    const orchestrator = {
      getThreadShell: (tid: ThreadId) =>
        Effect.succeed(
          tid === pinnedThreadId
            ? ({
                id: pinnedThreadId,
                modelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/pinned" },
                deletedAt: null,
                archivedAt: null,
              } as never)
            : null,
        ),
    };

    const kept = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        targetThreadModelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/target" },
        leader: { pinnedThreadId, defaultProjectId: leaderProj },
        orchestrator: orchestrator as never,
        projects: { ensureScratchProject: Effect.succeed({ projectId: scratchProj } as never) },
        serverSettings: makeSettingsService(settings) as never,
        providerRegistry: makeProviderRegistryService([piProvider]) as never,
      }),
    );
    expect(kept).toEqual({ instanceId: PI_INSTANCE_ID, model: "personal/target" });

    const healedToPinned = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        targetThreadModelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
        leader: { pinnedThreadId, defaultProjectId: leaderProj },
        orchestrator: orchestrator as never,
        projects: { ensureScratchProject: Effect.succeed({ projectId: scratchProj } as never) },
        serverSettings: makeSettingsService(settings) as never,
        providerRegistry: makeProviderRegistryService([piProvider]) as never,
      }),
    );
    expect(healedToPinned).toEqual({ instanceId: PI_INSTANCE_ID, model: "personal/pinned" });

    const fromLeaderProj = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        leader: { defaultProjectId: leaderProj },
        projects: { ensureScratchProject: Effect.succeed({ projectId: scratchProj } as never) },
        serverSettings: makeSettingsService(settings) as never,
        providerRegistry: makeProviderRegistryService([piProvider]) as never,
      }),
    );
    expect(fromLeaderProj).toEqual({ instanceId: PI_INSTANCE_ID, model: "personal/leader-proj" });

    const fromScratchProj = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        leader: {},
        projects: { ensureScratchProject: Effect.succeed({ projectId: scratchProj } as never) },
        serverSettings: makeSettingsService(settings) as never,
        providerRegistry: makeProviderRegistryService([piProvider]) as never,
      }),
    );
    expect(fromScratchProj).toEqual({ instanceId: PI_INSTANCE_ID, model: "personal/scratch-proj" });

    const fromGlobal = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: true,
        allowAuthenticatedCompanyFallback: true,
        leader: {},
        serverSettings: makeSettingsService(settings) as never,
        providerRegistry: makeProviderRegistryService([piProvider]) as never,
      }),
    );
    expect(fromGlobal).toEqual({ instanceId: PI_INSTANCE_ID, model: "personal/global" });

    const blankUnselected = await Effect.runPromise(
      resolveServerModelSelection({
        requireBuiltInPi: false,
        allowAuthenticatedCompanyFallback: false,
        allowUnselectedPiFallback: true,
        serverSettings: makeSettingsService(makeSettings()) as never,
        providerRegistry: makeProviderRegistryService([
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "xiaotong-work-team/deepseek-flash", name: "Company Flash" }],
          }),
        ]) as never,
      }),
    );
    expect(blankUnselected).toEqual(UNSELECTED_PI_MODEL_SELECTION);
  });
});

describe("Five server dispatch paths model resolution, self-healing, and sandbox boundaries", () => {
  it("IM dispatch: uses personal or company models, follows leader desktop model, self-heals xtwork/standard, blocks external CLI, and fails cleanly when zero models exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-im-model-resolver-"));
    try {
      const runImScenario = async (input: {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly settings?: ServerSettings;
        readonly defaultModelSlug?: string | null;
        readonly existingImThreadModel?: ModelSelection | null;
        readonly leaderPinnedModel?: ModelSelection | null;
      }) => {
        const subDir = await mkdtemp(join(dir, "case-"));
        const memory = new XtworkImMemory(join(subDir, "companion"));
        const dispatched: Array<{
          readonly type: string;
          readonly threadId: string;
          readonly modelSelection?: ModelSelection;
        }> = [];
        const shells = new Map<
          string,
          {
            readonly id: ThreadId;
            readonly modelSelection: ModelSelection;
            readonly deletedAt: null;
            readonly archivedAt: null;
          }
        >();

        const fakeOrch = {
          getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
          dispatch: (cmd: {
            readonly type: string;
            readonly threadId: ThreadId;
            readonly modelSelection?: ModelSelection;
          }) =>
            Effect.sync(() => {
              dispatched.push({
                type: cmd.type,
                threadId: cmd.threadId,
                ...(cmd.modelSelection ? { modelSelection: cmd.modelSelection } : {}),
              });
              if (cmd.modelSelection) {
                shells.set(cmd.threadId, {
                  id: cmd.threadId,
                  modelSelection: cmd.modelSelection,
                  deletedAt: null,
                  archivedAt: null,
                });
              }
              return {
                storedEvents: [
                  {
                    event: {
                      type: "run.created",
                      payload: { id: RunId.make(`run-${dispatched.length}`) },
                    },
                  },
                ],
              };
            }),
        };

        const settings = input.settings ?? makeSettings();
        const depsLayer = Layer.mergeAll(
          NodeFileSystem.layer,
          NodeSqliteClient.layer({ filename: ":memory:" }),
          Layer.succeed(OrchestratorV2, fakeOrch as never),
          Layer.succeed(ManagedProjectFolders, {
            ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj-scratch") }),
          } as never),
          Layer.succeed(
            ServerSettingsService,
            makeSettingsService(settings, { defaultModelSlug: input.defaultModelSlug }) as never,
          ),
          Layer.succeed(
            ProviderRegistry,
            makeProviderRegistryService(input.providers) as never,
          ),
        );

        return await Effect.runPromise(
          Effect.gen(function* () {
            const leaders = yield* makeLeaderStore();
            const leader = yield* leaders.ensureDefaultLeader();
            if (input.leaderPinnedModel) {
              const pinnedId = ThreadId.make("xtwork-leader-default-desktop");
              shells.set(pinnedId, {
                id: pinnedId,
                modelSelection: input.leaderPinnedModel,
                deletedAt: null,
                archivedAt: null,
              });
              yield* leaders.updateLeader(leader.id, { pinnedThreadId: pinnedId });
            }
            const binding = yield* leaders.ensureBinding("conn-wecom", DEFAULT_LEADER_ID);
            const dispatcher = yield* makeDispatcher(subDir, memory, leaders);

            const payload = {
              connectionId: "conn-wecom",
              platformMsgId: "wx-msg-1",
              idempotencyKey: "im:conn-wecom:wx-msg-1",
              chatId: "wx-owner-dm",
              chatKind: "dm" as const,
              senderRole: "owner" as const,
              leaderId: binding.leaderId,
              bindingId: binding.bindingId,
              bindingEpoch: binding.epoch,
              message: {
                messageId: "bridge-msg-1",
                platformMsgId: "wx-msg-1",
                chatId: "wx-owner-dm",
                chatKind: "dm",
              },
              body: "你好",
            };

            if (input.existingImThreadModel) {
              const expectedIdentity = dispatchIdentity(
                inboundMessage(payload),
                subDir,
                undefined,
                binding,
              );
              shells.set(expectedIdentity.threadId, {
                id: expectedIdentity.threadId,
                modelSelection: input.existingImThreadModel,
                deletedAt: null,
                archivedAt: null,
              });
            }

            const result = yield* dispatcher.accept(payload).pipe(Effect.result);
            let followUpResult: unknown;
            if (result._tag === "Success") {
              followUpResult = yield* dispatcher
                .accept({
                  ...payload,
                  platformMsgId: "wx-msg-2",
                  idempotencyKey: "im:conn-wecom:wx-msg-2",
                  message: { ...payload.message, messageId: "bridge-msg-2", platformMsgId: "wx-msg-2" },
                  body: "第二条消息",
                })
                .pipe(Effect.result);
            }

            const bridgeCalls: Array<{ readonly method: string; readonly params: Record<string, unknown> }> = [];
            if (result._tag === "Failure") {
              const handle = makeBridgeEventHandler(
                {
                  available: true,
                  request: async (method, params = {}) => {
                    bridgeCalls.push({ method, params });
                    return { ok: true };
                  },
                },
                dispatcher,
                leaders,
              );
              yield* handle({ sequence: 1, event: "inbound.dispatch", payload });
            }

            return { result, followUpResult, dispatched, bridgeCalls };
          }).pipe(Effect.provide(depsLayer)),
        );
      };

      const personalOnly = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "deepseek-personal/deepseek-chat", name: "DeepSeek Chat" }],
          }),
        ],
      });
      expect(personalOnly.result._tag).toBe("Success");
      expect(personalOnly.dispatched).toHaveLength(2);
      expect(personalOnly.dispatched[0]?.type).toBe("thread.create");
      expect(personalOnly.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "deepseek-personal/deepseek-chat",
      });
      expect(personalOnly.dispatched[1]?.type).toBe("message.dispatch");
      expect(personalOnly.dispatched[1]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "deepseek-personal/deepseek-chat",
      });

      const companyOnly = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "xiaotong-work-team/deepseek-flash", name: "Company DeepSeek" }],
          }),
        ],
      });
      expect(companyOnly.result._tag).toBe("Success");
      expect(companyOnly.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "xiaotong-work-team/deepseek-flash",
      });

      const pinnedLeaderModel = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [
              { slug: "personal/default-a", name: "A" },
              { slug: "personal/leader-custom-b", name: "B" },
            ],
          }),
        ],
        settings: makeSettings({
          defaultModelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/default-a" },
        }),
        leaderPinnedModel: { instanceId: PI_INSTANCE_ID, model: "personal/leader-custom-b" },
      });
      expect(pinnedLeaderModel.result._tag).toBe("Success");
      expect(pinnedLeaderModel.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "personal/leader-custom-b",
      });

      const healedLegacy = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "personal/kimi-k2", name: "Kimi K2" }],
          }),
        ],
        existingImThreadModel: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
      });
      expect(healedLegacy.result._tag).toBe("Success");
      expect(healedLegacy.dispatched[0]?.type).toBe("message.dispatch");
      expect(healedLegacy.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "personal/kimi-k2",
      });

      const externalCliBlocked = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "personal/safe-pi", name: "Safe Pi" }],
          }),
          makeProvider({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
          }),
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          }),
        ],
        settings: makeSettings({
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
        }),
        leaderPinnedModel: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5.4",
        },
      });
      expect(externalCliBlocked.result._tag).toBe("Success");
      expect(externalCliBlocked.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "personal/safe-pi",
      });

      const zeroModels = await runImScenario({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "default", name: "Default" }],
          }),
          makeProvider({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
          }),
        ],
        settings: makeSettings({
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
        }),
      });
      expect(zeroModels.result._tag).toBe("Failure");
      if (zeroModels.result._tag === "Failure") {
        expect(zeroModels.result.failure.message).toBe(NO_BUILT_IN_MODEL_ERROR_MESSAGE);
        expect("code" in zeroModels.result.failure ? zeroModels.result.failure.code : undefined).toBe(
          NO_AVAILABLE_MODEL_ERROR_CODE,
        );
      }
      expect(zeroModels.dispatched).toHaveLength(0);
      expect(
        zeroModels.bridgeCalls.some(
          (call) =>
            call.method === "messages.reply" &&
            call.params.text === NO_BUILT_IN_MODEL_ERROR_MESSAGE,
        ),
      ).toBe(true);
      expect(
        zeroModels.bridgeCalls.some(
          (call) => call.method === "inbound.settle" && call.params.event === "fail",
        ),
      ).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Leader mentions, task queue, and work threads: preserve valid models, self-heal xtwork/standard, isolate read-only work threads to xtworkPi, and fail cleanly when zero models exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-dispatch-paths-"));
    try {
      const dbLayer = makeTempSqliteLayer(join(dir, "state.db"));
      const piProvider = makeProvider({
        instanceId: PI_INSTANCE_ID,
        driver: PI_DRIVER,
        models: [
          { slug: "personal/pi-a", name: "Pi A" },
          { slug: "personal/pi-b", name: "Pi B" },
        ],
      });
      const claudeProvider = makeProvider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
      });
      const emptyPi = makeProvider({
        instanceId: PI_INSTANCE_ID,
        driver: PI_DRIVER,
        models: [{ slug: "default", name: "Default" }],
      });

      let currentProviders: ReadonlyArray<ServerProvider> = [piProvider, claudeProvider];
      let currentSettings = makeSettings({
        defaultModelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-sonnet-4-6",
        },
      });
      const providerRegistry = {
        getProviders: Effect.sync(() => currentProviders),
      };
      const serverSettings = {
        bundledPi: { getDefaultModelSlug: () => null },
        getSettings: Effect.sync(() => currentSettings),
      };

      const shells = new Map<
        string,
        {
          readonly id: ThreadId;
          readonly projectId: ProjectId;
          readonly title: string;
          readonly modelSelection: ModelSelection;
          readonly runtimeMode: "approval-required" | "full-access";
          readonly interactionMode: "default";
          readonly worktreePath: string | null;
          readonly deletedAt: null;
          readonly archivedAt: null;
        }
      >();
      const dispatchedCommands: Array<{
        readonly type: string;
        readonly threadId: string;
        readonly modelSelection?: ModelSelection;
      }> = [];
      const launchedWorkThreads: Array<{
        readonly threadId: string;
        readonly modelSelection: ModelSelection;
      }> = [];

      const fakeOrch = {
        getThreadShell: (tid: ThreadId) => Effect.succeed(shells.get(tid) ?? null),
        getThreadRecords: (tid: ThreadId) =>
          Effect.succeed({
            runs: [{ id: RunId.make(`run-done-${tid}`), userMessageId: "u-1", status: "completed" }],
            messages: [{ id: "m-1", runId: RunId.make(`run-done-${tid}`), role: "assistant", text: "ok" }],
            runtimeRequests: [],
          }),
        dispatch: (cmd: {
          readonly type: string;
          readonly threadId: ThreadId;
          readonly projectId?: ProjectId;
          readonly title?: string;
          readonly modelSelection?: ModelSelection;
        }) =>
          Effect.sync(() => {
            dispatchedCommands.push({
              type: cmd.type,
              threadId: cmd.threadId,
              ...(cmd.modelSelection ? { modelSelection: cmd.modelSelection } : {}),
            });
            if (cmd.type === "thread.create" && cmd.modelSelection) {
              shells.set(cmd.threadId, {
                id: cmd.threadId,
                projectId: cmd.projectId ?? ProjectId.make("proj-scratch"),
                title: cmd.title ?? "Thread",
                modelSelection: cmd.modelSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                worktreePath: null,
                deletedAt: null,
                archivedAt: null,
              });
            } else if (cmd.type === "message.dispatch" && cmd.modelSelection) {
              const prev = shells.get(cmd.threadId);
              if (prev) {
                shells.set(cmd.threadId, { ...prev, modelSelection: cmd.modelSelection });
              }
            }
            return {
              sequence: dispatchedCommands.length,
              storedEvents: [
                {
                  sequence: dispatchedCommands.length,
                  event: {
                    type: "run.created",
                    payload: { id: RunId.make(`run-done-${cmd.threadId}`), status: "starting" },
                  },
                },
              ],
            };
          }),
      };

      const fakeProjects = {
        ensureScratchProject: Effect.succeed({
          projectId: ProjectId.make("proj-scratch"),
          workspaceRoot: dir,
        }),
        folderForThread: ({ threadId }: { readonly threadId: ThreadId }) =>
          Effect.succeedSome(join(dir, threadId)),
      };

      const fakeThreadLaunch = {
        launch: (input: {
          readonly threadId: ThreadId;
          readonly projectId: ProjectId;
          readonly title: string;
          readonly modelSelection: ModelSelection;
        }) =>
          Effect.sync(() => {
            launchedWorkThreads.push({
              threadId: input.threadId,
              modelSelection: input.modelSelection,
            });
            shells.set(input.threadId, {
              id: input.threadId,
              projectId: input.projectId,
              title: input.title,
              modelSelection: input.modelSelection,
              runtimeMode: "approval-required",
              interactionMode: "default",
              worktreePath: dir,
              deletedAt: null,
              archivedAt: null,
            });
            return {
              projection: {
                runs: [{ id: RunId.make(`run-work-${input.threadId}`), status: "running" }],
              },
            };
          }),
      };

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-1",
            name: "总主管",
          });
          const chiefThreadId = ThreadId.make("xtwork-leader-chief");
          const chiefRunId = RunId.make("run-chief-active");
          shells.set(chiefThreadId, {
            id: chiefThreadId,
            projectId: ProjectId.make("proj-scratch"),
            title: "总主管",
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-sonnet-4-6",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            worktreePath: null,
            deletedAt: null,
            archivedAt: null,
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: chiefThreadId });

          const specialist = yield* leaders.createLeader({
            name: "研发领航员",
            awarenessScope: { kind: "all_local", projectIds: [] },
          });
          const specialistThreadId = ThreadId.make("xtwork-leader-specialist");
          shells.set(specialistThreadId, {
            id: specialistThreadId,
            projectId: ProjectId.make("proj-scratch"),
            title: "研发领航员",
            modelSelection: { instanceId: PI_INSTANCE_ID, model: "personal/pi-b" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            worktreePath: null,
            deletedAt: null,
            archivedAt: null,
          });
          yield* leaders.updateLeader(specialist.id, { pinnedThreadId: specialistThreadId });

          const staleLeader = yield* leaders.createLeader({ name: "旧会话领航员" });
          const staleThreadId = ThreadId.make("xtwork-leader-stale");
          shells.set(staleThreadId, {
            id: staleThreadId,
            projectId: ProjectId.make("proj-scratch"),
            title: "旧会话领航员",
            modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
            runtimeMode: "approval-required",
            interactionMode: "default",
            worktreePath: null,
            deletedAt: null,
            archivedAt: null,
          });
          yield* leaders.updateLeader(staleLeader.id, { pinnedThreadId: staleThreadId });

          const mentions = yield* makeLeaderMentionService({
            leaders,
            orchestrator: fakeOrch as never,
            projects: fakeProjects as never,
            serverSettings: serverSettings as never,
            providerRegistry: providerRegistry as never,
            ensureLeaderThread: (leaderId) =>
              Effect.gen(function* () {
                const l = (yield* leaders.getLeader(leaderId))!;
                return { leader: l, threadId: l.pinnedThreadId! };
              }) as never,
            pollIntervalMs: 5,
          });

          const mentionSpecialist = yield* mentions.submitMention({
            leaderId: specialist.id,
            originThreadId: chiefThreadId,
            prompt: "评审这个变更",
            executeInline: true,
          });
          expect(mentionSpecialist.mention.status).toBe("completed");
          expect(dispatchedCommands.at(-1)?.modelSelection).toEqual({
            instanceId: PI_INSTANCE_ID,
            model: "personal/pi-b",
          });

          const mentionHealed = yield* mentions.submitMention({
            leaderId: staleLeader.id,
            originThreadId: chiefThreadId,
            prompt: "修复旧会话模型",
            executeInline: true,
          });
          expect(mentionHealed.mention.status).toBe("completed");
          expect(dispatchedCommands.at(-1)?.modelSelection).toEqual({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          });

          const taskQueue = yield* makeLeaderTaskQueue({
            leaders,
            orchestrator: fakeOrch as never,
            projects: fakeProjects as never,
            serverSettings: serverSettings as never,
            providerRegistry: providerRegistry as never,
            pollIntervalMs: 5,
          });
          const enqueued = yield* taskQueue.enqueueTask({
            leaderId: specialist.id,
            title: "后台整理文档",
            executeInline: true,
          });
          const finishedTask = (yield* taskQueue.getTask(enqueued.task.id))!;
          expect(finishedTask.status).toBe("done");
          const taskDispatches = dispatchedCommands.filter(
            (c) => c.threadId === finishedTask.threadId,
          );
          expect(taskDispatches.length).toBeGreaterThanOrEqual(2);
          for (const cmd of taskDispatches) {
            expect(cmd.modelSelection).toEqual({
              instanceId: PI_INSTANCE_ID,
              model: "personal/pi-b",
            });
          }

          const workOrch = {
            ...fakeOrch,
            getThreadRecords: (tid: ThreadId) =>
              Effect.succeed({
                runs:
                  tid === chiefThreadId
                    ? [{ id: chiefRunId, userMessageId: "u-chief", status: "running" }]
                    : [],
                messages: [],
                runtimeRequests: [],
              }),
          };
          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: workOrch as never,
            threadLaunch: fakeThreadLaunch as never,
            projects: fakeProjects as never,
            projectService: {
              snapshot: Effect.succeed({ projects: [] }),
            } as never,
            serverSettings: serverSettings as never,
            providerRegistry: providerRegistry as never,
          });

          const dispatchedGroup = yield* workThreads.dispatchGroup({
            origin: {
              leaderId: chief.leader.id,
              threadId: chiefThreadId,
              runId: chiefRunId,
              providerSessionId: "ps-chief-1",
            },
            clientRequestId: "wt-req-1",
            items: [
              {
                title: "只读代码审计",
                description: "检查只读沙箱隔离",
                projectId: null,
                assigneeLeaderId: chief.leader.id,
                workspaceMode: "read",
              },
              {
                title: "可写功能开发",
                description: "沿用总主管桌面模型",
                projectId: null,
                assigneeLeaderId: chief.leader.id,
                workspaceMode: "write",
              },
            ],
          });
          expect(dispatchedGroup.tasks).toHaveLength(2);
          expect(launchedWorkThreads).toHaveLength(2);
          expect(launchedWorkThreads[0]?.modelSelection).toEqual({
            instanceId: PI_INSTANCE_ID,
            model: "personal/pi-a",
          });
          expect(launchedWorkThreads[1]?.modelSelection).toEqual({
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          });

          const readTaskId = dispatchedGroup.tasks[0]!.taskId;
          const readThreadId = ThreadId.make(dispatchedGroup.tasks[0]!.threadId);
          shells.set(readThreadId, {
            ...shells.get(readThreadId)!,
            modelSelection: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
          });
          yield* workThreads.continueTask({
            taskId: readTaskId,
            text: "补充检查边界条件",
            clientRequestId: "cont-heal-1",
            caller: { kind: "desktop", originThreadId: chiefThreadId },
          });
          expect(dispatchedCommands.at(-1)?.modelSelection).toEqual({
            instanceId: PI_INSTANCE_ID,
            model: "personal/pi-a",
          });

          currentProviders = [emptyPi, claudeProvider];
          const readFailGroup = yield* workThreads.dispatchGroup({
            origin: {
              leaderId: chief.leader.id,
              threadId: chiefThreadId,
              runId: chiefRunId,
              providerSessionId: "ps-chief-1",
            },
            clientRequestId: "wt-req-no-pi",
            items: [
              {
                title: "无内置模型只读任务",
                description: "不应逃逸到外部 CLI",
                projectId: null,
                assigneeLeaderId: chief.leader.id,
                workspaceMode: "read",
              },
            ],
          });
          expect(readFailGroup.tasks[0]?.status).toBe("blocked");
          const failedReadTask = (yield* taskQueue.getTask(readFailGroup.tasks[0]!.taskId))!;
          expect(failedReadTask.blockedReason).toBe(NO_BUILT_IN_MODEL_ERROR_MESSAGE);
          expect(launchedWorkThreads).toHaveLength(2);

          currentProviders = [emptyPi];
          currentSettings = makeSettings({ defaultModelSelection: null });

          const zeroMention = yield* mentions.submitMention({
            leaderId: specialist.id,
            originThreadId: chiefThreadId,
            prompt: "无模型测试",
            executeInline: true,
          });
          expect(zeroMention.mention.status).toBe("failed");
          expect(zeroMention.mention.error).toBe(NO_AVAILABLE_MODEL_ERROR_MESSAGE);

          const zeroTask = yield* taskQueue.enqueueTask({
            leaderId: specialist.id,
            title: "无模型后台任务",
            executeInline: true,
          });
          const blockedZeroTask = (yield* taskQueue.getTask(zeroTask.task.id))!;
          expect(blockedZeroTask.status).toBe("blocked");
          expect(blockedZeroTask.blockedReason).toBe(NO_AVAILABLE_MODEL_ERROR_MESSAGE);
        }).pipe(Effect.provide(dbLayer)),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Team channels: enforces xtworkPi sandbox over external CLI, heals xtwork/standard, supports company fallback, and refuses zero-model dispatches", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-team-model-resolver-"));
    try {
      const runTeamCase = async (input: {
        readonly providers: ReadonlyArray<ServerProvider>;
        readonly settings: ServerSettings;
        readonly existingThreadModel?: ModelSelection | null;
      }) => {
        const subDir = await mkdtemp(join(dir, "team-case-"));
        const dispatched: Array<{
          readonly type: string;
          readonly modelSelection?: ModelSelection;
        }> = [];
        let userMessageId = "";

        const service = makeTeamService({
          stateDir: subDir,
          bindHost: "127.0.0.1",
          defaultPort: 0,
          projects: {
            ensureScratchProject: Effect.succeed({
              projectId: ProjectId.make("proj-scratch"),
              workspaceRoot: subDir,
            }),
          } as never,
          serverSettings: makeSettingsService(input.settings) as never,
          providerRegistry: makeProviderRegistryService(input.providers) as never,
          orchestrator: {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed(
                input.existingThreadModel
                  ? {
                      id: tid,
                      modelSelection: input.existingThreadModel,
                      deletedAt: null,
                      archivedAt: null,
                    }
                  : null,
              ),
            dispatch: (cmd: {
              readonly type: string;
              readonly messageId?: string;
              readonly initialMessage?: { readonly messageId: string };
              readonly modelSelection?: ModelSelection;
            }) => {
              userMessageId = cmd.messageId ?? cmd.initialMessage?.messageId ?? "";
              dispatched.push({
                type: cmd.type,
                ...(cmd.modelSelection ? { modelSelection: cmd.modelSelection } : {}),
              });
              return Effect.succeed({
                storedEvents: [
                  {
                    event: {
                      type: "run.created",
                      payload: { id: RunId.make("run-team-1") },
                    },
                  },
                ],
              });
            },
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ id: "run-team-1", userMessageId, status: "completed" }],
                messages: [
                  { id: userMessageId, runId: "run-team-1", role: "user", text: "hi" },
                  { id: "a-1", runId: "run-team-1", role: "assistant", text: "团队回复" },
                ],
              }),
          } as never,
        });

        try {
          await service.enableHost();
          service.updatePolicy({ mode: "on_mention" });
          const finished = new Promise<void>((resolve) => {
            service.subscribe((event) => {
              if (event.type === "team_channel_generating" && !event.data.generating) {
                resolve();
              }
            });
          });
          const res = await service.submitMessage("general", { text: "@小瞳 帮我看下进度" });
          expect(res.asked).toBe(true);
          await finished;
          const { messages } = await service.getMessages("general");
          return { dispatched, messages };
        } finally {
          await service.close();
        }
      };

      const companySafe = await runTeamCase({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "xiaotong-work-team/deepseek-flash", name: "Company Flash" }],
          }),
          makeProvider({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
          }),
        ],
        settings: makeSettings({
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
        }),
      });
      expect(companySafe.dispatched).toHaveLength(1);
      expect(companySafe.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "xiaotong-work-team/deepseek-flash",
      });
      expect(companySafe.messages.some((m) => m.text === "团队回复")).toBe(true);

      const healedTeam = await runTeamCase({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "personal/deepseek-chat", name: "DeepSeek Chat" }],
          }),
        ],
        settings: makeSettings(),
        existingThreadModel: { instanceId: PI_INSTANCE_ID, model: "xtwork/standard" },
      });
      expect(healedTeam.dispatched).toHaveLength(1);
      expect(healedTeam.dispatched[0]?.type).toBe("message.dispatch");
      expect(healedTeam.dispatched[0]?.modelSelection).toEqual({
        instanceId: PI_INSTANCE_ID,
        model: "personal/deepseek-chat",
      });

      const zeroTeam = await runTeamCase({
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            models: [{ slug: "default", name: "Default" }],
          }),
          makeProvider({
            instanceId: "claudeAgent",
            driver: "claudeAgent",
            models: [{ slug: "claude-sonnet-4-6", name: "Claude Sonnet" }],
          }),
        ],
        settings: makeSettings({
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-sonnet-4-6",
          },
        }),
      });
      expect(zeroTeam.dispatched).toHaveLength(0);
      expect(zeroTeam.messages.some((m) => m.text === "团队回复")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
