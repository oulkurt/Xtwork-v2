import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  resolveDefaultRuntimeModeForAgent,
  type ServerProvider,
} from "@t3tools/contracts";
import { PI_SUPPORTED_RUNTIME_MODES } from "@t3tools/provider-pi/server";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ModelManifest from "./ModelManifest.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import {
  readProviderStatusCache,
  resolveProviderStatusCachePath,
  writeProviderStatusCache,
} from "./providerStatusCache.ts";

const makePiSnapshot = (isBuiltInAssistant?: boolean): ServerProvider => ({
  instanceId: ProviderInstanceId.make("xtworkPi"),
  driver: ProviderDriverKind.make("pi"),
  ...(isBuiltInAssistant !== undefined ? { isBuiltInAssistant } : {}),
  displayName: "小瞳 Agent",
  enabled: true,
  installed: true,
  version: "0.85.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  availability: "available",
  supportedRuntimeModes: [...PI_SUPPORTED_RUNTIME_MODES],
  models: [{ slug: "xtwork/standard", name: "Standard", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const makePiInstance = (
  snapshot: ServerProvider,
  options?: {
    readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
    readonly getSnapshot?: Effect.Effect<ServerProvider>;
    readonly refresh?: Effect.Effect<ServerProvider>;
  },
): ProviderInstance => ({
  instanceId: snapshot.instanceId,
  driverKind: snapshot.driver,
  continuationIdentity: { driverKind: snapshot.driver, continuationKey: "pi:test" },
  displayName: snapshot.displayName,
  enabled: true,
  snapshot: {
    resolveMaintenance: () =>
      Effect.succeed(
        makeManualOnlyProviderMaintenanceCapabilities({
          provider: snapshot.driver,
          packageName: null,
        }),
      ),
    getSnapshot: options?.getSnapshot ?? Effect.succeed(snapshot),
    ...(options?.isAwaitingFirstCheck !== undefined
      ? { isAwaitingFirstCheck: options.isAwaitingFirstCheck }
      : {}),
    refresh: options?.refresh ?? Effect.succeed(snapshot),
    streamChanges: Stream.empty,
    applyUsageLimits: () => Effect.void,
  },
  orchestrationAdapter: {} as ProviderInstance["orchestrationAdapter"],
  textGeneration: {} as ProviderInstance["textGeneration"],
});

const buildRegistry = Effect.fnUntraced(function* (input: {
  readonly snapshot: ServerProvider;
  readonly isBuiltInAssistant?: (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
  ) => boolean;
  readonly seedStaleCache?: ServerProvider;
  readonly isAwaitingFirstCheck?: Effect.Effect<boolean>;
  readonly getSnapshot?: Effect.Effect<ServerProvider>;
  readonly refresh?: Effect.Effect<ServerProvider>;
}) {
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-pi-id-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const changes = yield* PubSub.unbounded<void>();
  const instance = makePiInstance(input.snapshot, {
    ...(input.isAwaitingFirstCheck !== undefined
      ? { isAwaitingFirstCheck: input.isAwaitingFirstCheck }
      : {}),
    ...(input.getSnapshot !== undefined ? { getSnapshot: input.getSnapshot } : {}),
    ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
  });
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));

  const configServices = yield* Layer.build(
    Layer.mergeAll(configLayer, NodeServices.layer),
  ).pipe(Scope.provide(scope));
  const serverConfig = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configServices));
  const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(configServices));
  const path = yield* Path.Path.pipe(Effect.provide(configServices));
  const cachePath = yield* resolveProviderStatusCachePath({
    cacheDir: serverConfig.providerStatusCacheDir,
    instanceId: input.snapshot.instanceId,
  }).pipe(Effect.provideService(Path.Path, path));

  if (input.seedStaleCache !== undefined) {
    yield* writeProviderStatusCache({
      filePath: cachePath,
      provider: input.seedStaleCache,
    }).pipe(Effect.provideService(FileSystem.FileSystem, fs));
  }

  const mutatorLayer = Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
    reconcile: () => Effect.void,
    reloadSecrets: () => Effect.void,
    rebuild: () => Effect.void,
    applySecret: () => Effect.succeed([]),
  });

  const registryServices = yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(mutatorLayer),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(ProviderLatestVersions.layer),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) => Effect.succeed(id === instance.instanceId ? instance : undefined),
          listInstances: Effect.succeed([instance]),
          listUnavailable: Effect.succeed([]),
          ...(input.isBuiltInAssistant !== undefined
            ? { isBuiltInAssistant: input.isBuiltInAssistant }
            : {}),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, serverConfig)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));

  const registry = yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(registryServices));
  return { registry, cachePath, fs };
});

const buildMultiRegistry = Effect.fnUntraced(function* (input: {
  readonly instances: ReadonlyArray<ProviderInstance>;
  readonly isBuiltInAssistant?: (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
  ) => boolean;
}) {
  const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-builtin-order-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const changes = yield* PubSub.unbounded<void>();
  const scope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
  const configServices = yield* Layer.build(
    Layer.mergeAll(configLayer, NodeServices.layer),
  ).pipe(Scope.provide(scope));
  const serverConfig = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configServices));
  const byId = new Map(input.instances.map((item) => [item.instanceId, item] as const));
  const mutatorLayer = Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
    reconcile: () => Effect.void,
    reloadSecrets: () => Effect.void,
    rebuild: () => Effect.void,
    applySecret: () => Effect.succeed([]),
  });
  const registryServices = yield* Layer.build(
    ProviderRegistry.layer.pipe(
      Layer.provide(mutatorLayer),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(ProviderLatestVersions.layer),
      Layer.provideMerge(
        Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          getInstance: (id) => Effect.succeed(byId.get(id)),
          listInstances: Effect.succeed(input.instances),
          listUnavailable: Effect.succeed([]),
          ...(input.isBuiltInAssistant !== undefined
            ? { isBuiltInAssistant: input.isBuiltInAssistant }
            : {}),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes),
        }),
      ),
      Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, serverConfig)),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ).pipe(Scope.provide(scope));
  return yield* ProviderRegistry.ProviderRegistry.pipe(Effect.provide(registryServices));
});

describe("host-verified built-in assistant identity in ProviderRegistry", () => {
  it.effect(
    "stamps isBuiltInAssistant only when host injected bundled Pi and never persists it to disk cache",
    () =>
      Effect.gen(function* () {
        const { registry, cachePath, fs } = yield* buildRegistry({
          snapshot: makePiSnapshot(),
          isBuiltInAssistant: (instanceId, driver) =>
            instanceId === "xtworkPi" && driver === "pi",
        });

        const providers = yield* registry.refreshInstance(ProviderInstanceId.make("xtworkPi"));
        const pi = providers.find((provider) => provider.instanceId === "xtworkPi");
        expect(pi?.isBuiltInAssistant).toBe(true);
        expect(
          resolveDefaultRuntimeModeForAgent({
            configuredDefault: null,
            instanceId: pi?.instanceId,
            driver: pi?.driver,
            isBuiltInAssistant: pi?.isBuiltInAssistant,
            supportedRuntimeModes: pi?.supportedRuntimeModes,
          }),
        ).toBe("full-access");

        const cached = yield* readProviderStatusCache(cachePath).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(cached?.isBuiltInAssistant).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps imported external xtworkPi conservative without bundled Pi and strips stale cached identity",
    () =>
      Effect.gen(function* () {
        const { registry } = yield* buildRegistry({
          snapshot: makePiSnapshot(true),
          isBuiltInAssistant: () => false,
          seedStaleCache: makePiSnapshot(true),
        });

        const initial = yield* registry.getProviders;
        const initialPi = initial.find((provider) => provider.instanceId === "xtworkPi");
        expect(initialPi?.isBuiltInAssistant).toBeUndefined();

        const refreshed = yield* registry.refreshInstance(ProviderInstanceId.make("xtworkPi"));
        const pi = refreshed.find((provider) => provider.instanceId === "xtworkPi");
        expect(pi?.isBuiltInAssistant).toBeUndefined();
        expect(
          resolveDefaultRuntimeModeForAgent({
            configuredDefault: null,
            instanceId: pi?.instanceId,
            driver: pi?.driver,
            isBuiltInAssistant: pi?.isBuiltInAssistant,
            supportedRuntimeModes: pi?.supportedRuntimeModes,
          }),
        ).toBe("approval-required");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "orders verified built-in assistant first regardless of registration order and clears removed models for builtIn auth",
    () =>
      Effect.gen(function* () {
        const makeExternal = (
          id: string,
          driver: string,
          displayName: string,
          installed: boolean,
          status: ServerProvider["status"],
        ): ProviderInstance =>
          makePiInstance({
            instanceId: ProviderInstanceId.make(id),
            driver: ProviderDriverKind.make(driver),
            displayName,
            enabled: true,
            installed,
            version: installed ? "1.0.0" : null,
            status,
            auth: { status: "unknown" },
            checkedAt: "2026-01-01T00:00:00.000Z",
            availability: "available",
            models: [],
            slashCommands: [],
            skills: [],
          });
        let currentPi: ServerProvider = makePiSnapshot();
        const piInstance: ProviderInstance = {
          ...makePiInstance(currentPi),
          snapshot: {
            ...makePiInstance(currentPi).snapshot,
            getSnapshot: Effect.sync(() => currentPi),
            refresh: Effect.sync(() => currentPi),
          },
        };
        const registry = yield* buildMultiRegistry({
          instances: [
            makeExternal("codex", "codex", "Codex", true, "error"),
            makeExternal("claudeAgent", "claudeAgent", "Claude Code", false, "error"),
            makeExternal("xtworkCodebuddyCode", "acpRegistry", "Codebuddy Code", false, "warning"),
            makeExternal("xtworkKimiCode", "acpRegistry", "Kimi Code", false, "warning"),
            piInstance,
          ],
          isBuiltInAssistant: (instanceId, driver) =>
            instanceId === "xtworkPi" && driver === "pi",
        });

        const initial = yield* registry.refresh();
        expect(initial[0]?.instanceId).toBe("xtworkPi");
        expect(initial[0]?.isBuiltInAssistant).toBe(true);

        currentPi = {
          ...makePiSnapshot(),
          status: "warning",
          auth: { status: "unknown", type: "builtIn" },
          models: [{ slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null }],
        };
        const afterRemovingChannels = yield* registry.refreshInstance(
          ProviderInstanceId.make("xtworkPi"),
        );
        const updatedPi = afterRemovingChannels.find((item) => item.instanceId === "xtworkPi");
        expect(updatedPi?.models.map((model) => model.slug)).toEqual(["default"]);
        expect(updatedPi?.auth).toEqual({ status: "unknown", type: "builtIn" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps probePending on hydrated authenticated cache until cold-start first check finishes without flickering later",
    () =>
      Effect.gen(function* () {
        let awaitingFirst = true;
        const cachedCodex: ServerProvider = {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          displayName: "Codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated", email: "cached@example.com" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          availability: "available",
          models: [{ slug: "gpt-5", name: "GPT-5", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        };
        const pendingFallback: ServerProvider = {
          ...cachedCodex,
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          models: [],
          probePending: true,
        };
        const liveUnauth: ServerProvider = {
          ...cachedCodex,
          status: "error",
          auth: { status: "unauthenticated" },
          checkedAt: "2026-01-02T00:00:00.000Z",
        };
        const liveReady: ServerProvider = {
          ...cachedCodex,
          status: "ready",
          auth: { status: "authenticated", email: "live@example.com" },
          checkedAt: "2026-01-03T00:00:00.000Z",
        };
        let currentSnapshot: ServerProvider = pendingFallback;
        let refreshCalls = 0;

        const { registry, cachePath, fs } = yield* buildRegistry({
          snapshot: pendingFallback,
          seedStaleCache: cachedCodex,
          isAwaitingFirstCheck: Effect.sync(() => awaitingFirst),
          getSnapshot: Effect.sync(() => currentSnapshot),
          refresh: Effect.sync(() => {
            awaitingFirst = false;
            refreshCalls += 1;
            currentSnapshot = refreshCalls === 1 ? liveUnauth : liveReady;
            return currentSnapshot;
          }),
        });

        const bootProviders = yield* registry.getProviders;
        const bootCodex = bootProviders.find((provider) => provider.instanceId === "codex");
        expect(bootCodex?.probePending).toBe(true);

        const afterFirstCheck = yield* registry.refreshInstance(ProviderInstanceId.make("codex"));
        const firstCodex = afterFirstCheck.find((provider) => provider.instanceId === "codex");
        expect(firstCodex?.probePending).toBeUndefined();
        expect(firstCodex?.auth.status).toBe("unauthenticated");

        const cachedAfterFirst = yield* readProviderStatusCache(cachePath).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        expect(cachedAfterFirst?.probePending).toBeUndefined();

        const afterBackgroundRefresh = yield* registry.refreshInstance(
          ProviderInstanceId.make("codex"),
        );
        const bgCodex = afterBackgroundRefresh.find((provider) => provider.instanceId === "codex");
        expect(bgCodex?.probePending).toBeUndefined();
        expect(bgCodex?.auth.status).toBe("authenticated");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks dynamically added ACP placeholder as probePending and clears it after first real check",
    () =>
      Effect.gen(function* () {
        let awaitingFirst = true;
        const acpId = ProviderInstanceId.make("xtworkDynamicAcp");
        const placeholder: ServerProvider = {
          instanceId: acpId,
          driver: ProviderDriverKind.make("acpRegistry"),
          displayName: "Dynamic ACP",
          enabled: true,
          installed: false,
          version: null,
          status: "warning",
          auth: { status: "unknown" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          availability: "available",
          models: [],
          slashCommands: [],
          skills: [],
        };
        const checkedUnconfigured: ServerProvider = {
          ...placeholder,
          checkedAt: "2026-01-02T00:00:00.000Z",
          message: "Select an ACP agent to configure this provider.",
        };
        let currentSnapshot: ServerProvider = placeholder;
        const dynamicInstance = makePiInstance(placeholder, {
          isAwaitingFirstCheck: Effect.sync(() => awaitingFirst),
          getSnapshot: Effect.sync(() => currentSnapshot),
          refresh: Effect.sync(() => {
            awaitingFirst = false;
            currentSnapshot = checkedUnconfigured;
            return currentSnapshot;
          }),
        });
        const configLayer = ServerConfig.layerTest(process.cwd(), { prefix: "t3-dyn-acp-" }).pipe(
          Layer.provide(NodeServices.layer),
        );
        const changes = yield* PubSub.unbounded<void>();
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const configServices = yield* Layer.build(
          Layer.mergeAll(configLayer, NodeServices.layer),
        ).pipe(Scope.provide(scope));
        const serverConfig = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configServices));
        let registered: ReadonlyArray<ProviderInstance> = [];
        const mutatorLayer = Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({
          reconcile: () => Effect.void,
          reloadSecrets: () => Effect.void,
          rebuild: () => Effect.void,
          applySecret: () => Effect.succeed([]),
        });
        const registryServices = yield* Layer.build(
          ProviderRegistry.layer.pipe(
            Layer.provide(mutatorLayer),
            Layer.provideMerge(ModelManifest.layerTest),
            Layer.provideMerge(ProviderLatestVersions.layer),
            Layer.provideMerge(
              Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
                getInstance: (id) =>
                  Effect.sync(() => registered.find((item) => item.instanceId === id)),
                listInstances: Effect.sync(() => registered),
                listUnavailable: Effect.succeed([]),
                streamChanges: Stream.fromPubSub(changes),
                subscribeChanges: PubSub.subscribe(changes),
              }),
            ),
            Layer.provideMerge(Layer.succeed(ServerConfig.ServerConfig, serverConfig)),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ).pipe(Scope.provide(scope));
        const registry = yield* ProviderRegistry.ProviderRegistry.pipe(
          Effect.provide(registryServices),
        );

        const addedWaiter = yield* registry.streamChanges.pipe(
          Stream.filter((list) => list.some((provider) => provider.instanceId === acpId)),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        registered = [dynamicInstance];
        yield* PubSub.publish(changes, undefined);
        yield* Fiber.join(addedWaiter);

        const initial = yield* registry.getProviders;
        const added = initial.find((provider) => provider.instanceId === acpId);
        expect(added?.probePending).toBe(true);

        const afterFirst = yield* registry.refreshInstance(acpId);
        const checked = afterFirst.find((provider) => provider.instanceId === acpId);
        expect(checked?.probePending).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "strips retired built-in Pi default model from stale disk cache during boot hydration and failed refresh",
    () =>
      Effect.gen(function* () {
        const staleCachedPi: ServerProvider = {
          ...makePiSnapshot(),
          models: [
            { slug: "default", name: "小瞳 默认", isCustom: false, capabilities: null },
            { slug: "acme/default", name: "Acme Default", subProvider: "acme", isCustom: false, capabilities: null },
          ],
        };
        const discoveryFailedPi: ServerProvider = {
          ...makePiSnapshot(),
          status: "ready",
          auth: { status: "unknown" },
          models: [],
        };
        const { registry } = yield* buildRegistry({
          snapshot: { ...makePiSnapshot(), status: "warning", auth: { status: "unknown" }, models: [] },
          isBuiltInAssistant: (instanceId, driver) =>
            instanceId === "xtworkPi" && driver === "pi",
          seedStaleCache: staleCachedPi,
          isAwaitingFirstCheck: Effect.succeed(true),
          refresh: Effect.succeed(discoveryFailedPi),
        });

        const initial = yield* registry.getProviders;
        const hydratedPi = initial.find((provider) => provider.instanceId === "xtworkPi");
        expect(hydratedPi?.models.map((model) => model.slug)).toEqual(["acme/default"]);

        const afterFailedRefresh = yield* registry.refreshInstance(
          ProviderInstanceId.make("xtworkPi"),
        );
        const refreshedPi = afterFailedRefresh.find(
          (provider) => provider.instanceId === "xtworkPi",
        );
        expect(refreshedPi?.models.map((model) => model.slug)).toEqual(["acme/default"]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
