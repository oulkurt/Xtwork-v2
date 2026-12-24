import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { PI_SUPPORTED_RUNTIME_MODES } from "@t3tools/provider-pi/server";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { PI_DRIVER, PI_INHERIT_MODEL, PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { ImApprovals, imError } from "./XtworkImSecurity.ts";
import { XtworkIm, route as xtworkImRoute } from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";

interface DispatchedCreate {
  readonly threadId: string;
  readonly modelSelection: { readonly instanceId: string; readonly model: string };
  readonly runtimeMode: RuntimeMode;
}

function makeProvider(overrides: {
  readonly instanceId: string;
  readonly driver: string;
  readonly isBuiltInAssistant?: boolean;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly availability?: "available" | "unavailable" | undefined;
  readonly omitAvailability?: boolean;
  readonly status?: "ready" | "warning" | "error" | "disabled";
  readonly authStatus?: "authenticated" | "unauthenticated" | "unknown";
  readonly supportedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly models?: ReadonlyArray<{ readonly slug: string; readonly name: string; readonly isCustom?: boolean }>;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(overrides.instanceId),
    driver: ProviderDriverKind.make(overrides.driver),
    provider: ProviderDriverKind.make(overrides.driver),
    ...(overrides.isBuiltInAssistant !== undefined
      ? { isBuiltInAssistant: overrides.isBuiltInAssistant }
      : {}),
    displayName: overrides.instanceId,
    enabled: overrides.enabled ?? true,
    installed: overrides.installed ?? true,
    ...(overrides.omitAvailability
      ? {}
      : { availability: overrides.availability ?? "available" }),
    status: overrides.status ?? "ready",
    auth: { status: overrides.authStatus ?? "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: (overrides.models ?? [{ slug: "xtwork/standard", name: "Standard" }]).map((m) => ({
      slug: m.slug,
      name: m.name,
      isCustom: m.isCustom ?? false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
    ...(overrides.supportedRuntimeModes !== undefined
      ? { supportedRuntimeModes: [...overrides.supportedRuntimeModes] }
      : {}),
  } as unknown as ServerProvider;
}

async function withPrimaryLeaderHarness(
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly omitServerSettings?: boolean;
    readonly hasBundledPi?: boolean;
    readonly settingsFailure?: string;
    readonly maxRuntimeMode?: RuntimeMode;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly providersFailure?: string;
    readonly failListBindings?: boolean;
  },
  run: (ctx: {
    readonly callApi: (
      method: string,
      path: string,
      body?: unknown,
    ) => Promise<{ readonly status: number; readonly json: Record<string, unknown> }>;
    readonly createdThreads: ReadonlyArray<DispatchedCreate>;
    readonly leaders: Awaited<ReturnType<typeof makeLeaderStore extends (...args: never[]) => Effect.Effect<infer A, unknown, unknown> ? () => Promise<A> : never>>;
  }) => Promise<void>,
) {
  const createdThreads: DispatchedCreate[] = [];
  const shells = new Map<string, { readonly id: string; readonly deletedAt: null; readonly archivedAt: null; readonly runtimeMode: RuntimeMode }>();
  const scratchProjectId = ProjectId.make("proj-scratch-1");

  await Effect.runPromise(
      Effect.gen(function* () {
        const rawLeaders = yield* makeLeaderStore();
        const leaders = options.failListBindings
          ? {
              ...rawLeaders,
              listBindings: () => Effect.fail(imError("bindings read failed")),
            }
          : rawLeaders;
        const effectiveSettings: ServerSettings = {
          ...DEFAULT_SERVER_SETTINGS,
          ...(options.settings ?? {}),
        };
        const fakeOrchestrator = {
          getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
          dispatch: (cmd: {
            readonly type: string;
            readonly threadId: string;
            readonly modelSelection?: { readonly instanceId: string; readonly model: string };
            readonly runtimeMode?: RuntimeMode;
          }) => {
            if (cmd.type === "thread.create" && cmd.modelSelection && cmd.runtimeMode) {
              createdThreads.push({
                threadId: cmd.threadId,
                modelSelection: cmd.modelSelection,
                runtimeMode: cmd.runtimeMode,
              });
              shells.set(cmd.threadId, {
                id: cmd.threadId,
                deletedAt: null,
                archivedAt: null,
                runtimeMode: cmd.runtimeMode,
              });
            }
            return Effect.void;
          },
        };
        const fakeProjects = {
          ensureScratchProject: Effect.succeed({
            projectId: scratchProjectId,
            workspaceRoot: "/xtwork-primary-runtime-mode-scratch",
          }),
        };
        const fakeServerSettings = {
          bundledPi: options.hasBundledPi === false ? undefined : ({} as never),
          getSettings: options.settingsFailure
            ? Effect.fail(imError(options.settingsFailure))
            : Effect.succeed(effectiveSettings),
          managedPolicy:
            options.maxRuntimeMode !== undefined
              ? {
                  organization: "Acme Corp",
                  lockedSettings: [],
                  limits: { maxRuntimeMode: options.maxRuntimeMode },
                }
              : undefined,
        };
        const fakeProviderRegistry =
          options.providers !== undefined || options.providersFailure !== undefined
            ? {
                getProviders: options.providersFailure
                  ? Effect.fail(imError(options.providersFailure))
                  : Effect.succeed(options.providers ?? []),
              }
            : undefined;

        const imServiceLayer = Layer.succeed(XtworkIm, {
          approvals: new ImApprovals(),
          leaders: leaders as never,
          orchestrator: fakeOrchestrator as never,
          projects: fakeProjects as never,
          ...(options.omitServerSettings ? {} : { serverSettings: fakeServerSettings as never }),
          ...(fakeProviderRegistry ? { providerRegistry: fakeProviderRegistry as never } : {}),
          markReplySucceeded: () => {},
          hasReplySucceeded: () => false,
          eventsSince: () => [],
        });
        const authLayer = Layer.succeed(EnvironmentAuth, {
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: "s-1",
              subject: "desktop-bootstrap",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        } as never);
        const appLayer = Layer.mergeAll(
          xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
          authLayer,
        ).pipe(
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
        try {
          const callApi = async (method: string, path: string, body?: unknown) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  authorization: "Bearer desktop-token",
                  ...(body !== undefined ? { "content-type": "application/json" } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };
          yield* Effect.promise(() =>
            run({ callApi, createdThreads, leaders: rawLeaders as never }),
          );
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
  );
}

describe("primary local navigator runtimeMode defaults and fail-closed boundaries", () => {
  it("defaults first-time local navigator to full-access for verified built-in xtworkPi and preserves approval-required on open-thread and reset-session", async () => {
    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-pi-1",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.modelSelection.instanceId).toBe(PI_INSTANCE_ID);
        expect(createdThreads[0]?.runtimeMode).toBe("full-access");

        const leaderId = String(res.json.primaryLeaderId);
        const reset = await callApi("POST", `leaders/${leaderId}/reset-session`, {});
        expect(reset.status).toBe(200);
        expect(createdThreads).toHaveLength(2);
        expect(createdThreads[1]?.runtimeMode).toBe("approval-required");

        const second = await callApi("POST", "leaders", { name: "副领航员" });
        expect(second.status).toBe(200);
        const secondId = String((second.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${secondId}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads).toHaveLength(3);
        expect(createdThreads[2]?.runtimeMode).toBe("approval-required");
      },
    );
  });

  it("uses auto when onboarding selects Codex and does not silently swap models when omitted", async () => {
    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "default", name: "Default" }],
          }),
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-codex-1",
          name: "小瞳",
          modelSelection: { instanceId: "codex", model: "gpt-5.4" },
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: "codex",
          model: "gpt-5.4",
        });
        expect(createdThreads[0]?.runtimeMode).toBe("auto");
      },
    );

    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "default", name: "Default" }],
          }),
          makeProvider({
            instanceId: "codex",
            driver: "codex",
            models: [{ slug: "gpt-5.4", name: "GPT-5.4" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-zero-pi",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.modelSelection.instanceId).toBe(PI_INSTANCE_ID);
        expect(createdThreads[0]?.modelSelection.model).toBe(PI_INHERIT_MODEL);
        expect(createdThreads[0]?.runtimeMode).toBe("full-access");
      },
    );
  });

  it("resolves fresh blank navigator thread models from verified catalog without fabricating xtwork/standard or implicitly selecting company models", async () => {
    const projectId = ProjectId.make("proj-personal");

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "personal-a/test-blue",
          },
          projectSettingsOverrides: {
            [projectId]: {
              defaultModelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: "personal-a/test-green",
              },
            },
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [
              { slug: "personal-a/test-blue", name: "Test Blue" },
              { slug: "personal-a/test-green", name: "Test Green" },
            ],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const chief = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-personal-chief",
          name: "小瞳",
        });
        expect(chief.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-blue",
        });
        expect(createdThreads[0]?.runtimeMode).toBe("full-access");

        const designer = await callApi("POST", "leaders", {
          name: "设计师",
          defaultProjectId: projectId,
        });
        expect(designer.status).toBe(200);
        const designerId = String((designer.json.leader as { readonly id: string }).id);
        const openedDesigner = await callApi("POST", `leaders/${designerId}/open-thread`, {});
        expect(openedDesigner.status).toBe(200);
        expect(createdThreads[1]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-green",
        });
        expect(createdThreads[1]?.runtimeMode).toBe("approval-required");

        const reopenDesigner = await callApi("POST", `leaders/${designerId}/open-thread`, {});
        expect(reopenDesigner.status).toBe(200);
        expect(reopenDesigner.json.threadId).toBe(openedDesigner.json.threadId);
        expect(createdThreads).toHaveLength(2);
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "xtwork/standard",
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [
              { slug: "personal-a/test-blue", name: "Test Blue" },
              { slug: "personal-a/test-green", name: "Test Green" },
            ],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const created = await callApi("POST", "leaders", { name: "开发者" });
        const id = String((created.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${id}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-blue",
        });
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: null,
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "xiaotong-work-team/deepseek-flash", name: "DeepSeek Flash" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const chief = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-company-only-chief",
          name: "小瞳",
        });
        expect(chief.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: PI_INHERIT_MODEL,
        });

        const second = await callApi("POST", "leaders", { name: "研究员" });
        const secondId = String((second.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${secondId}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[1]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: PI_INHERIT_MODEL,
        });
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: null,
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "xtwork/standard", name: "Standard" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const created = await callApi("POST", "leaders", { name: "运维" });
        const id = String((created.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${id}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "xtwork/standard",
        });
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: "default",
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "personal-a/test-blue", name: "Test Blue" }],
          }),
          makeProvider({
            instanceId: "antigravity",
            driver: "antigravity",
            models: [{ slug: "default", name: "Default" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const created = await callApi("POST", "leaders", { name: "规划师" });
        const id = String((created.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${id}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: "antigravity",
          model: "default",
        });
      },
    );

    await withPrimaryLeaderHarness(
      {
        settingsFailure: "settings unavailable",
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "personal-a/test-blue", name: "Test Blue" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const created = await callApi("POST", "leaders", { name: "评审员" });
        const id = String((created.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${id}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: PI_INHERIT_MODEL,
        });
      },
    );
  });

  it("filters hidden models from project/global defaults and fallback candidates on new and reset navigators without implicitly selecting company models", async () => {
    const projectId = ProjectId.make("proj-hidden-default");
    const customProjectId = ProjectId.make("proj-custom-hidden");

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "personal-a/model-a",
          },
          projectSettingsOverrides: {
            [projectId]: {
              defaultModelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: "personal-a/model-a",
              },
            },
            [customProjectId]: {
              defaultModelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: "personal-a/custom-c",
              },
            },
          },
          providerInstances: {
            [PI_INSTANCE_ID]: {
              driver: PI_DRIVER,
              enabled: true,
              config: {
                customModels: ["personal-a/custom-c"],
              },
            },
          },
          providerModelPreferences: {
            [PI_INSTANCE_ID]: {
              hiddenModels: ["personal-a/model-a", "personal-a/custom-c"],
              modelOrder: [],
            },
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [
              { slug: "personal-a/model-a", name: "Model A" },
              { slug: "personal-a/model-b", name: "Model B" },
              { slug: "personal-a/custom-c", name: "Custom C", isCustom: true },
              { slug: "xiaotong-work-team/deepseek-flash", name: "DeepSeek Flash" },
            ],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const created = await callApi("POST", "leaders", {
          name: "隐藏默认测试",
          defaultProjectId: projectId,
        });
        expect(created.status).toBe(200);
        const leaderId = String((created.json.leader as { readonly id: string }).id);

        const opened = await callApi("POST", `leaders/${leaderId}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/model-b",
        });

        const reopened = await callApi("POST", `leaders/${leaderId}/open-thread`, {});
        expect(reopened.status).toBe(200);
        expect(reopened.json.threadId).toBe(opened.json.threadId);
        expect(createdThreads).toHaveLength(1);

        const reset = await callApi("POST", `leaders/${leaderId}/reset-session`, {});
        expect(reset.status).toBe(200);
        expect(createdThreads[1]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/model-b",
        });

        const customLeader = await callApi("POST", "leaders", {
          name: "自定义可见测试",
          defaultProjectId: customProjectId,
        });
        expect(customLeader.status).toBe(200);
        const customLeaderId = String((customLeader.json.leader as { readonly id: string }).id);
        const openedCustom = await callApi("POST", `leaders/${customLeaderId}/open-thread`, {});
        expect(openedCustom.status).toBe(200);
        expect(createdThreads[2]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/custom-c",
        });
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "personal-a/model-a",
          },
          projectSettingsOverrides: {
            [projectId]: {
              defaultModelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: "personal-a/model-a",
              },
            },
          },
          providerModelPreferences: {
            [PI_INSTANCE_ID]: {
              hiddenModels: ["personal-a/model-a"],
              modelOrder: [],
            },
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [
              { slug: "personal-a/model-a", name: "Model A" },
              { slug: "xiaotong-work-team/deepseek-flash", name: "DeepSeek Flash" },
            ],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const explicitChief = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-explicit-company-with-hidden-personal",
          name: "小瞳",
          modelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "xiaotong-work-team/deepseek-flash",
          },
        });
        expect(explicitChief.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "xiaotong-work-team/deepseek-flash",
        });

        const created = await callApi("POST", "leaders", {
          name: "仅剩公司模型",
          defaultProjectId: projectId,
        });
        expect(created.status).toBe(200);
        const leaderId = String((created.json.leader as { readonly id: string }).id);

        const opened = await callApi("POST", `leaders/${leaderId}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[1]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: PI_INHERIT_MODEL,
        });

        const reset = await callApi("POST", `leaders/${leaderId}/reset-session`, {});
        expect(reset.status).toBe(200);
        expect(createdThreads[2]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: PI_INHERIT_MODEL,
        });
      },
    );

    const overlapProjectId = ProjectId.make("proj-hide-overlap");
    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultModelSelection: {
            instanceId: PI_INSTANCE_ID,
            model: "personal-a/test-blue",
          },
          projectSettingsOverrides: {
            [overlapProjectId]: {
              defaultModelSelection: {
                instanceId: PI_INSTANCE_ID,
                model: "personal-a/test-blue",
              },
            },
          },
          providerInstances: {
            [PI_INSTANCE_ID]: {
              driver: PI_DRIVER,
              enabled: true,
              config: {
                customModels: ["personal-a/test-blue", "personal-a/pure-custom"],
              },
            },
          },
          providerModelPreferences: {
            [PI_INSTANCE_ID]: {
              hiddenModels: ["personal-a/test-blue", "personal-a/pure-custom"],
              modelOrder: [],
            },
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [
              { slug: "personal-a/test-blue", name: "Test Blue", isCustom: false },
              { slug: "personal-a/test-green", name: "Test Green", isCustom: false },
              { slug: "personal-a/pure-custom", name: "Pure Custom", isCustom: true },
            ],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const researcher = await callApi("POST", "leaders", {
          name: "研究员",
          defaultProjectId: overlapProjectId,
        });
        expect(researcher.status).toBe(200);
        const researcherId = String((researcher.json.leader as { readonly id: string }).id);
        const opened = await callApi("POST", `leaders/${researcherId}/open-thread`, {});
        expect(opened.status).toBe(200);
        expect(createdThreads[0]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-green",
        });

        const reset = await callApi("POST", `leaders/${researcherId}/reset-session`, {});
        expect(reset.status).toBe(200);
        expect(createdThreads[1]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-green",
        });

        const globalLeader = await callApi("POST", "leaders", {
          name: "全局隐藏默认研究员",
        });
        expect(globalLeader.status).toBe(200);
        const globalLeaderId = String((globalLeader.json.leader as { readonly id: string }).id);
        const openedGlobal = await callApi("POST", `leaders/${globalLeaderId}/open-thread`, {});
        expect(openedGlobal.status).toBe(200);
        expect(createdThreads[2]?.modelSelection).toEqual({
          instanceId: PI_INSTANCE_ID,
          model: "personal-a/test-green",
        });

        const pureCustomProject = ProjectId.make("proj-pure-custom");
        const globalCustomHarness = await withPrimaryLeaderHarness(
          {
            settings: {
              projectSettingsOverrides: {
                [pureCustomProject]: {
                  defaultModelSelection: {
                    instanceId: PI_INSTANCE_ID,
                    model: "personal-a/pure-custom",
                  },
                },
              },
              providerInstances: {
                [PI_INSTANCE_ID]: {
                  driver: PI_DRIVER,
                  enabled: true,
                  config: {
                    customModels: ["personal-a/pure-custom"],
                  },
                },
              },
              providerModelPreferences: {
                [PI_INSTANCE_ID]: {
                  hiddenModels: ["personal-a/pure-custom"],
                  modelOrder: [],
                },
              },
            },
            providers: [
              makeProvider({
                instanceId: PI_INSTANCE_ID,
                driver: PI_DRIVER,
                isBuiltInAssistant: true,
                supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
                models: [
                  { slug: "personal-a/test-green", name: "Test Green", isCustom: false },
                  { slug: "personal-a/pure-custom", name: "Pure Custom", isCustom: true },
                ],
              }),
            ],
          },
          async ({ callApi: callPureApi, createdThreads: pureThreads }) => {
            const customLeader = await callPureApi("POST", "leaders", {
              name: "纯自定义研究员",
              defaultProjectId: pureCustomProject,
            });
            expect(customLeader.status).toBe(200);
            const customId = String((customLeader.json.leader as { readonly id: string }).id);
            const openedPure = await callPureApi("POST", `leaders/${customId}/open-thread`, {});
            expect(openedPure.status).toBe(200);
            expect(pureThreads[0]?.modelSelection).toEqual({
              instanceId: PI_INSTANCE_ID,
              model: "personal-a/pure-custom",
            });
          },
        );
        void globalCustomHarness;
      },
    );
  });

  it("grants full-access for first local navigator when built-in xtworkPi has zero configured channels yet, while staying fail-closed for disabled, unavailable, or unknown instances and preserving persisted choices", async () => {
    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            enabled: true,
            installed: true,
            omitAvailability: true,
            status: "warning",
            authStatus: "unauthenticated",
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "default", name: "小瞳 默认" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-fresh-no-channels",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.modelSelection.instanceId).toBe(PI_INSTANCE_ID);
        expect(createdThreads[0]?.runtimeMode).toBe("full-access");
      },
    );

    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            enabled: false,
            installed: false,
            omitAvailability: true,
            status: "disabled",
            authStatus: "unknown",
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "default", name: "小瞳 默认" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-disabled-pi",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            enabled: true,
            availability: "unavailable",
            status: "error",
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-unavailable-pi",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          defaultRuntimeMode: "approval-required",
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const first = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-persisted-strict",
          name: "小瞳",
        });
        expect(first.status).toBe(200);
        expect(createdThreads).toHaveLength(1);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");

        const retry = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-persisted-strict",
          name: "小瞳",
        });
        expect(retry.status).toBe(200);
        expect(retry.json.threadId).toBe(first.json.threadId);
        expect(createdThreads).toHaveLength(1);
      },
    );
  });

  it("never misclassifies external pi or forged xtworkPi driver as built-in full-access", async () => {
    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: "pi",
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "xtwork/standard", name: "Standard" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-ext-pi",
          name: "小瞳",
          modelSelection: { instanceId: "pi", model: "xtwork/standard" },
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: "codex",
            models: [{ slug: "xtwork/standard", name: "Standard" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-forged-pi",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        hasBundledPi: false,
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
            models: [{ slug: "xtwork/standard", name: "Standard" }],
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-imported-ext-xtworkpi",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        hasBundledPi: false,
        settings: {
          providerInstances: {
            [PI_INSTANCE_ID]: { driver: PI_DRIVER, enabled: true },
          },
        },
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-imported-ext-xtworkpi-settings-only",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );
  });

  it("enforces org ceilings, project explicit defaults, invalid modelSelection 400, and fail-closed on read errors", async () => {
    const projectId = ProjectId.make("proj-strict");
    await withPrimaryLeaderHarness(
      {
        maxRuntimeMode: "auto",
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            isBuiltInAssistant: true,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-ceiling",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("auto-accept-edits");
      },
    );

    await withPrimaryLeaderHarness(
      {
        settings: {
          projectSettingsOverrides: {
            [projectId]: { defaultRuntimeMode: "approval-required" },
          },
        },
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const bad = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-bad-sel",
          name: "小瞳",
          modelSelection: { instanceId: "", model: "" },
        });
        expect(bad.status).toBe(400);
        expect(createdThreads).toHaveLength(0);

        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-proj-strict",
          name: "小瞳",
          defaultProjectId: projectId,
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        failListBindings: true,
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-bindings-fail",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        settingsFailure: "settings unavailable",
        providers: [
          makeProvider({
            instanceId: PI_INSTANCE_ID,
            driver: PI_DRIVER,
            supportedRuntimeModes: PI_SUPPORTED_RUNTIME_MODES,
          }),
        ],
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-settings-fail",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );

    await withPrimaryLeaderHarness(
      {
        omitServerSettings: true,
      },
      async ({ callApi, createdThreads }) => {
        const res = await callApi("POST", "leaders/primary", {
          clientRequestId: "req-missing-settings-and-providers",
          name: "小瞳",
        });
        expect(res.status).toBe(200);
        expect(createdThreads[0]?.runtimeMode).toBe("approval-required");
      },
    );
  });
});
