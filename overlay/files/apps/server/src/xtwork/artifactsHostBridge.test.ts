// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  type ArtifactRecord,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import { runArtifactsDoctor } from "./artifactsDoctor.ts";
import {
  createGatewayModelTargetResolver,
  createGatewaySessionModelsResolver,
  redactBridgeSecrets,
} from "./artifactsHostBridge.ts";
import {
  makeService,
  type MakeArtifactsServiceOptions,
} from "./artifactsService.ts";

const HOST_DECLARATION = {
  title: "小瞳 Work",
  types: {
    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    thirdParty: "scriptless",
    local: false,
  },
  marketplaces: { default: [], userAdded: false },
} as const;

const makeFakeHostOptions = () => ({
  harness: "xtwork",
  title: HOST_DECLARATION.title,
  types: HOST_DECLARATION.types,
  marketplaces: HOST_DECLARATION.marketplaces,
});

const acquireFakeDaemon = (
  home: string,
  options?: Parameters<typeof startFakeDaemon>[0],
) =>
  Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDaemon({
        home,
        version: "0.40.4",
        host: makeFakeHostOptions() as unknown as NonNullable<
          Parameters<typeof startFakeDaemon>[0]
        >["host"],
        ...(options ?? {}),
      } as Parameters<typeof startFakeDaemon>[0]),
    ),
    (fake) => Effect.promise(() => fake.close()),
  );

const acquireService = (options: MakeArtifactsServiceOptions) =>
  Effect.acquireRelease(
    makeService(options),
    (service) => service.dispose(),
  );

const bootFakeAndService = Effect.fnUntraced(function* (
  dir: string,
  options?: {
    readonly fakeOptions?: Parameters<typeof acquireFakeDaemon>[1];
    readonly serviceOptions?: Partial<MakeArtifactsServiceOptions>;
  },
) {
  const home = `${dir}/oa-home`;
  const fake = yield* acquireFakeDaemon(home, options?.fakeOptions);
  const service = yield* acquireService({
    stateDir: dir,
    homeDir: home,
    serverOrigin: "http://127.0.0.1:3999",
    ...options?.serviceOptions,
  });
  return { fake, service, home };
});

const makeArtifactRecord = (overrides?: Partial<ArtifactRecord>): ArtifactRecord => ({
  artifactId: "art_phase3_1",
  artifactUrl: "open-artifacts://artifact/art_phase3_1",
  artifactType: "slides",
  title: "Phase 3 演示文稿",
  rootPath: "/tmp/artifacts/phase3",
  workspaceRoot: "/tmp/ws-phase3",
  projectId: null,
  threadId: "thread-phase3-1",
  runId: null,
  messageId: null,
  teamChannelId: null,
  teamMessageId: null,
  leaderTaskId: null,
  discussionGroupId: null,
  sourceMode: "native_tool",
  validationStatus: "pending",
  validationSummary: null,
  viewUrl: null,
  thumbnailUrl: null,
  createdAt: 1_000,
  updatedAt: 1_000,
  ...overrides,
});

function createSseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

it.layer(NodeServices.layer)("artifactsHostBridge & doctor", (it) => {
  it.effect("handles sample streaming deltas, maxOutputTokens clamping, and completion", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-sample-ok-" });
      const seenMaxTokens: number[] = [];
      const { fake } = yield* bootFakeAndService(dir, {
        serviceOptions: {
          sampleRunner: async (round, context) => {
            seenMaxTokens.push(round.maxOutputTokens);
            context.onText("你好，");
            context.onText("小瞳 Work！");
            return {
              text: "你好，小瞳 Work！",
              stop: "end",
              model: "test-model",
              usage: { input: 12, output: 8 },
            };
          },
        },
      });

      const receivedDeltas: string[] = [];
      const round = fake.sample(
        {
          system: "你是助手",
          turns: [{ role: "user", content: "打个招呼" }],
          maxOutputTokens: 99_999,
        },
        {
          onDelta: (delta) => receivedDeltas.push(delta),
        },
      );
      const result = yield* Effect.promise(() => round.result);
      expect(result.text).toBe("你好，小瞳 Work！");
      expect(result.stop).toBe("end");
      expect(result.model).toBe("test-model");
      expect(result.usage).toEqual({ input: 12, output: 8 });
      expect(receivedDeltas).toEqual(["你好，", "小瞳 Work！"]);
      expect(seenMaxTokens).toEqual([8_192]);

      const zeroTokensRound = fake.sample({ maxOutputTokens: 0 });
      yield* Effect.promise(() => zeroTokensRound.result);
      expect(seenMaxTokens).toEqual([8_192, 1]);
    }).pipe(Effect.scoped),
  );

  it.effect("supports OpenAI SSE and Anthropic JSON sample HTTP endpoints and redacts secrets on error", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-sample-http-" });
      let protocolMode: "openai-sse" | "anthropic-json" | "error-secret" = "openai-sse";
      const secretKey = "sk-supersecretkeyvalue999999";

      const mockFetch: typeof fetch = async (_input, init) => {
        if (protocolMode === "openai-sse") {
          const parsedBody = JSON.parse(String(init?.body ?? "{}")) as { max_tokens?: number };
          expect(parsedBody.max_tokens).toBeLessThanOrEqual(8_192);
          return createSseResponse([
            'data: {"model":"gpt-test","choices":[{"delta":{"content":"Part 1 "}}]}\n\n',
            'data: {"model":"gpt-test","choices":[{"delta":{"content":"Part 2"},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (protocolMode === "anthropic-json") {
          return new Response(
            JSON.stringify({
              model: "claude-test",
              content: [{ type: "text", text: "Anthropic Reply" }],
              stop_reason: "end_turn",
              usage: { input_tokens: 15, output_tokens: 6 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ error: { message: `Invalid key ${secretKey} Bearer secretToken123456` } }),
          { status: 401, headers: { "content-type": "application/json" } },
        );
      };

      const { fake } = yield* bootFakeAndService(dir, {
        serviceOptions: {
          resolveModelTarget: () =>
            protocolMode === "anthropic-json"
              ? {
                  protocol: "anthropic-messages",
                  endpointUrl: "http://127.0.0.1:4100/c/anth/anthropic-messages/v1/messages",
                  model: "claude-test",
                  apiKey: secretKey,
                }
              : {
                  protocol: "openai-completions",
                  endpointUrl: "http://127.0.0.1:4100/c/oai/openai-completions/v1/chat/completions",
                  model: "gpt-test",
                  apiKey: secretKey,
                },
          sampleBridgeOptions: { fetchImpl: mockFetch },
        },
      });

      const sseDeltas: string[] = [];
      const sseRound = fake.sample({}, { onDelta: (delta) => sseDeltas.push(delta) });
      const sseResult = yield* Effect.promise(() => sseRound.result);
      expect(sseResult.text).toBe("Part 1 Part 2");
      expect(sseResult.stop).toBe("end");
      expect(sseDeltas).toEqual(["Part 1 ", "Part 2"]);

      protocolMode = "anthropic-json";
      const anthDeltas: string[] = [];
      const anthRound = fake.sample({}, { onDelta: (delta) => anthDeltas.push(delta) });
      const anthResult = yield* Effect.promise(() => anthRound.result);
      expect(anthResult.text).toBe("Anthropic Reply");
      expect(anthResult.model).toBe("claude-test");
      expect(anthDeltas).toEqual(["Anthropic Reply"]);

      protocolMode = "error-secret";
      const errRound = fake.sample({});
      const caught = yield* Effect.promise(() =>
        errRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string; message?: string },
        ),
      );
      expect(caught).not.toBeNull();
      expect(caught?.code).toBe("session_expired");
      expect(caught?.message ?? "").not.toContain(secretKey);
      expect(caught?.message ?? "").not.toContain("secretToken123456");
      expect(redactBridgeSecrets(`Authorization: Bearer ${secretKey}`)).not.toContain(secretKey);
    }).pipe(Effect.scoped),
  );

  it.effect("enforces sample timeout, AbortSignal cancellation, prompt size cap, and unconfigured refusal", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-sample-guards-" });

      const unconfiguredDir = `${dir}/unconfigured`;
      fs.mkdirSync(unconfiguredDir, { recursive: true });
      const unconfigured = yield* bootFakeAndService(unconfiguredDir);
      const unconfiguredRound = unconfigured.fake.sample({});
      const unconfiguredErr = yield* Effect.promise(() =>
        unconfiguredRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(unconfiguredErr?.code).toBe("unavailable");

      const oversizedRound = unconfigured.fake.sample({
        system: "x".repeat(300 * 1024),
      });
      const oversizedErr = yield* Effect.promise(() =>
        oversizedRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(oversizedErr?.code).toBe("prompt_too_large");

      let cancelSignalAborted = false;
      let startedResolve!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        startedResolve = resolve;
      });
      let runnerMode: "hang-timeout" | "wait-cancel" = "hang-timeout";

      const guardedDir = `${dir}/guarded`;
      fs.mkdirSync(guardedDir, { recursive: true });
      const guarded = yield* bootFakeAndService(guardedDir, {
        serviceOptions: {
          sampleBridgeOptions: { timeoutMs: 80 },
          sampleRunner: async (_round, context) => {
            if (runnerMode === "wait-cancel") {
              startedResolve();
              return await new Promise((_resolve, reject) => {
                context.signal.addEventListener(
                  "abort",
                  () => {
                    cancelSignalAborted = true;
                    const abortError = new Error("aborted");
                    abortError.name = "AbortError";
                    reject(abortError);
                  },
                  { once: true },
                );
              });
            }
            return await new Promise(() => undefined);
          },
        },
      });

      const timedOutRound = guarded.fake.sample({});
      const timeoutErr = yield* Effect.promise(() =>
        timedOutRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(timeoutErr?.code).toBe("unavailable");

      runnerMode = "wait-cancel";
      const cancelRound = guarded.fake.sample({});
      yield* Effect.promise(() => startedPromise);
      cancelRound.cancel();
      const cancelErr = yield* Effect.promise(() =>
        cancelRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(cancelErr?.code).toBe("cancelled");
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)));
      expect(cancelSignalAborted).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects injected sampleRunner when cumulative streamed deltas exceed maxResponseBytes", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-sample-stream-cap-" });
      const maxResponseBytes = 64;
      let runnerSignalAborted = false;
      let swallowThrow = false;

      const { fake } = yield* bootFakeAndService(dir, {
        serviceOptions: {
          sampleBridgeOptions: { maxResponseBytes },
          sampleRunner: async (_round, context) => {
            runnerSignalAborted = false;
            const emit = (chunk: string) => {
              if (swallowThrow) {
                try {
                  context.onText(chunk);
                } catch {}
                return;
              }
              context.onText(chunk);
            };
            emit("a".repeat(40));
            emit("b".repeat(40));
            emit("c".repeat(40));
            runnerSignalAborted = context.signal.aborted;
            return {
              text: "ok",
              stop: "end",
              model: "test-model",
            };
          },
        },
      });

      const uncaughtDeltas: string[] = [];
      const uncaughtRound = fake.sample({}, { onDelta: (delta) => uncaughtDeltas.push(delta) });
      const uncaughtErr = yield* Effect.promise(() =>
        uncaughtRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string; message?: string },
        ),
      );
      expect(uncaughtErr?.code).toBe("unavailable");
      expect(uncaughtDeltas).toEqual(["a".repeat(40)]);
      expect(Buffer.byteLength(uncaughtDeltas.join(""), "utf8")).toBeLessThanOrEqual(maxResponseBytes);

      swallowThrow = true;
      const swallowedDeltas: string[] = [];
      const swallowedRound = fake.sample({}, { onDelta: (delta) => swallowedDeltas.push(delta) });
      const swallowedErr = yield* Effect.promise(() =>
        swallowedRound.result.then(
          () => null,
          (error: unknown) => error as { code?: string; message?: string },
        ),
      );
      expect(swallowedErr?.code).toBe("unavailable");
      expect(swallowedDeltas).toEqual(["a".repeat(40)]);
      expect(Buffer.byteLength(swallowedDeltas.join(""), "utf8")).toBeLessThanOrEqual(maxResponseBytes);
      expect(runnerSignalAborted).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("handles media unavailable fallback, valid outDir writes, path escape rejection, and cancellation", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-media-" });

      const unconfiguredDir = `${dir}/media-unconfigured`;
      fs.mkdirSync(unconfiguredDir, { recursive: true });
      const unconfigured = yield* bootFakeAndService(unconfiguredDir);
      const unconfiguredCall = unconfigured.fake.media({
        kind: "image",
        request: { prompt: "a blue cube" },
      });
      const unconfiguredErr = yield* Effect.promise(() =>
        unconfiguredCall.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(unconfiguredErr?.code).toBe("unavailable");

      const hello = unconfigured.fake.hellos.at(-1) as { caps?: { media?: { remote?: boolean } } } | undefined;
      expect(hello?.caps?.media?.remote).toBe(false);

      const outsideFile = nodePath.join(dir, "secret-outside.txt");
      fs.writeFileSync(outsideFile, "top-secret-content");

      let mediaMode: "valid" | "escape-relative" | "escape-symlink" | "cancel" = "valid";
      let mediaCancelAborted = false;
      let mediaStartedResolve!: () => void;
      const mediaStarted = new Promise<void>((resolve) => {
        mediaStartedResolve = resolve;
      });

      const configuredDir = `${dir}/media-configured`;
      fs.mkdirSync(configuredDir, { recursive: true });
      const configured = yield* bootFakeAndService(configuredDir, {
        serviceOptions: {
          mediaBackends: {
            image: async (_request, context) => {
              if (mediaMode === "valid") {
                const filePath = nodePath.join(context.outDir, "poster.png");
                fs.writeFileSync(filePath, Buffer.from([137, 80, 78, 71]));
                context.onProgress(1, 1, "done");
                return {
                  files: [{ path: "poster.png", mime: "image/png", w: 64, h: 64 }],
                  model: "mock-image",
                };
              }
              if (mediaMode === "escape-relative") {
                return {
                  files: [{ path: nodePath.relative(context.outDir, outsideFile), mime: "text/plain" }],
                };
              }
              if (mediaMode === "escape-symlink") {
                const linkPath = nodePath.join(context.outDir, "escape-link.png");
                fs.symlinkSync(outsideFile, linkPath);
                return {
                  files: [{ path: "escape-link.png", mime: "image/png" }],
                };
              }
              mediaStartedResolve();
              return await new Promise((_resolve, reject) => {
                context.signal.addEventListener(
                  "abort",
                  () => {
                    mediaCancelAborted = true;
                    const err = new Error("aborted");
                    err.name = "AbortError";
                    reject(err);
                  },
                  { once: true },
                );
              });
            },
          },
        },
      });

      const validCall = configured.fake.media({
        kind: "image",
        request: { prompt: "poster" },
      });
      const validResult = yield* Effect.promise(() => validCall.result);
      expect(validResult.model).toBe("mock-image");
      expect(validResult.files?.[0]?.path).toBe("poster.png");
      expect(validCall.files().map((entry) => entry.path)).toContain("poster.png");

      mediaMode = "escape-relative";
      const escapeCall = configured.fake.media({
        kind: "image",
        request: { prompt: "escape" },
      });
      const escapeErr = yield* Effect.promise(() =>
        escapeCall.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(escapeErr?.code).toBe("invalid_request");

      mediaMode = "escape-symlink";
      const symlinkCall = configured.fake.media({
        kind: "image",
        request: { prompt: "symlink" },
      });
      const symlinkErr = yield* Effect.promise(() =>
        symlinkCall.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(symlinkErr?.code).toBe("invalid_request");

      mediaMode = "cancel";
      const cancelCall = configured.fake.media({
        kind: "image",
        request: { prompt: "slow" },
      });
      yield* Effect.promise(() => mediaStarted);
      cancelCall.cancel();
      const cancelErr = yield* Effect.promise(() =>
        cancelCall.result.then(
          () => null,
          (error: unknown) => error as { code?: string },
        ),
      );
      expect(cancelErr?.code).toBe("cancelled");
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 25)));
      expect(mediaCancelAborted).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("bridges startSession, sessionModels, and service.startSessionForArtifact", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({ prefix: "xtwork-art-session-bridge-" });
      const dispatched: Array<{ readonly artifactId: string; readonly model?: string }> = [];

      const { fake, service } = yield* bootFakeAndService(dir, {
        serviceOptions: {
          dispatchStartSession: async (request) => {
            dispatched.push({
              artifactId: request.artifact.id,
              ...(request.model !== undefined ? { model: request.model } : {}),
            });
            return { session: `thread-for-${request.artifact.id}`, workspace: "/tmp/ws-started" };
          },
          resolveSessionModels: async () => ({
            models: [
              { id: "ch1/deepseek-flash", label: "DeepSeek Flash", group: "默认渠道" },
              { id: "ch2/claude-sonnet", label: "Claude Sonnet", group: "Anthropic" },
            ],
            default: { model: "ch1/deepseek-flash" },
          }),
        },
      });

      const models = yield* Effect.promise(() => fake.sessionModels());
      expect(models.models).toHaveLength(2);
      expect(models.default).toEqual({ model: "ch1/deepseek-flash" });

      const started = yield* Effect.promise(() =>
        fake.startSession({
          text: "请优化第 3 页排版",
          artifact: {
            id: "art_phase3_1",
            url: "open-artifacts://artifact/art_phase3_1",
            title: "Phase 3 演示文稿",
            type: "slides",
          },
          model: "ch1/deepseek-flash",
        }),
      );
      expect(started).toEqual({
        started: true,
        session: "thread-for-art_phase3_1",
        workspace: "/tmp/ws-started",
      });

      const badUrlStarted = yield* Effect.promise(() =>
        fake.startSession({
          artifact: {
            id: "evil",
            url: "https://evil.example/artifact/evil",
          },
        }),
      );
      expect(badUrlStarted.started).toBe(false);

      yield* service.recordArtifact(makeArtifactRecord());
      const serviceStarted = yield* service.startSessionForArtifact({
        artifactId: "art_phase3_1",
        prompt: "继续修改",
        model: "ch2/claude-sonnet",
      });
      expect(serviceStarted).toEqual({
        started: true,
        threadId: "thread-for-art_phase3_1",
        workspace: "/tmp/ws-started",
        artifactId: "art_phase3_1",
        artifactUrl: "open-artifacts://artifact/art_phase3_1",
      });
      expect(dispatched).toEqual([
        { artifactId: "art_phase3_1", model: "ch1/deepseek-flash" },
        { artifactId: "art_phase3_1", model: "ch2/claude-sonnet" },
      ]);

      const invalidUrlFailure = yield* service
        .startSessionForArtifact({ artifactUrl: "https://evil.example/a/1" })
        .pipe(Effect.flip);
      expect(invalidUrlFailure.status).toBe(400);
      expect(invalidUrlFailure.code).toBe("ARTIFACTS_INVALID_URL");

      const missingFailure = yield* service
        .startSessionForArtifact({ artifactId: "art_does_not_exist" })
        .pipe(Effect.flip);
      expect(missingFailure.status).toBe(404);
      expect(missingFailure.code).toBe("ARTIFACTS_NOT_FOUND");
    }).pipe(Effect.scoped),
  );

  it.effect("runs service.runDoctor() and runArtifactsDoctor() across healthy, disconnected, missing-type, and Windows C:-drive cases", () =>
    Effect.gen(function* () {
      const fsService = yield* FileSystem.FileSystem;
      const dir = yield* fsService.makeTempDirectoryScoped({
        ...(process.platform === "win32" ? {} : { directory: "/tmp" }),
        prefix: "xtwork-art-doctor-",
      });
      const packedRuntimeDir = nodePath.join(dir, "packed-runtime");
      fs.mkdirSync(nodePath.join(packedRuntimeDir, "vendor", "artifact-types"), { recursive: true });
      fs.writeFileSync(
        nodePath.join(packedRuntimeDir, "vendor", "runtime.json"),
        JSON.stringify({ version: "0.40.4", types: [...OPEN_ARTIFACTS_BUILTIN_TYPES] }),
      );
      for (const builtinType of OPEN_ARTIFACTS_BUILTIN_TYPES) {
        const typeDir = nodePath.join(packedRuntimeDir, "vendor", "artifact-types", builtinType);
        fs.mkdirSync(typeDir, { recursive: true });
        fs.writeFileSync(nodePath.join(typeDir, "artifact-type.json"), JSON.stringify({ id: builtinType }));
      }

      const { fake, service } = yield* bootFakeAndService(dir, {
        serviceOptions: {
          runtimeDir: packedRuntimeDir,
          pluginIsolationEnv: { OPEN_ARTIFACTS_PLUGIN: "off" },
        },
      });

      yield* service.attachSession({
        threadId: "thread-doc-1",
        workspace: "/tmp/ws-doc-1",
      });
      yield* service.attachSession({
        threadId: "thread-doc-2",
        workspace: "/tmp/ws-doc-2",
      });

      const healthy = yield* service.runDoctor();
      expect(healthy.ok).toBe(true);
      expect(healthy.harness).toBe("xtwork");
      expect(healthy.daemonConnected).toBe(true);
      expect(healthy.daemonVersion).toBe("0.40.4");
      expect(healthy.runtimeDir).toBe(packedRuntimeDir);
      expect(healthy.bundledTypes).toEqual([...OPEN_ARTIFACTS_BUILTIN_TYPES]);
      expect(healthy.missingTypes).toEqual([]);
      expect(healthy.activeSessionsCount).toBe(2);
      expect(healthy.checks.map((c) => c.id)).toEqual([
        "bundled-runtime",
        "statistics-off",
        "plugin-isolation",
        "daemon-health",
        "storage-root",
        "mcp-tools",
        "active-sessions",
      ]);
      expect(healthy.checks.every((c) => c.status === "pass")).toBe(true);

      const partialRuntimeDir = nodePath.join(dir, "partial-runtime");
      fs.mkdirSync(nodePath.join(partialRuntimeDir, "vendor"), { recursive: true });
      fs.writeFileSync(
        nodePath.join(partialRuntimeDir, "vendor", "runtime.json"),
        JSON.stringify({ version: "0.40.4", types: ["docs", "slides"] }),
      );

      const partialReport = yield* Effect.promise(() =>
        runArtifactsDoctor({
          runtimeDir: partialRuntimeDir,
          daemonEnv: { OPEN_ARTIFACTS_STATISTICS: "off" },
          pluginIsolationEnv: { OPEN_ARTIFACTS_PLUGIN: "off" },
          storageRoot: "/tmp/xtwork-artifacts-ok",
          platform: "darwin",
          nonCDriveUsed: false,
          activeSessionsCount: 0,
          toolDefinitions: [
            { name: "Artifact" },
            { name: "ArtifactData" },
            { name: "ArtifactComments" },
          ],
          daemonConnected: false,
          daemonVersion: null,
        }),
      );
      expect(partialReport.ok).toBe(false);
      expect(partialReport.bundledTypes).toEqual(["docs", "slides"]);
      expect(partialReport.missingTypes).toHaveLength(7);
      expect(partialReport.missingTypes).toContain("motion");
      const runtimeCheck = partialReport.checks.find((c) => c.id === "bundled-runtime");
      const daemonCheck = partialReport.checks.find((c) => c.id === "daemon-health");
      expect(runtimeCheck?.status).toBe("fail");
      expect(runtimeCheck?.fixHint).toBeTruthy();
      expect(daemonCheck?.status).toBe("fail");
      expect(daemonCheck?.fixHint).toBeTruthy();

      const windowsCDriveReport = yield* Effect.promise(() =>
        runArtifactsDoctor({
          runtimeDir: packedRuntimeDir,
          daemonEnv: { OPEN_ARTIFACTS_STATISTICS: "off" },
          pluginIsolationEnv: { OPEN_ARTIFACTS_PLUGIN: "off" },
          storageRoot: "C:\\Users\\demo\\Documents\\XtworkArtifacts",
          platform: "win32",
          nonCDriveUsed: false,
          activeSessionsCount: 1,
          toolDefinitions: [
            { name: "Artifact" },
            { name: "ArtifactData" },
            { name: "ArtifactComments" },
          ],
          daemonConnected: true,
          daemonVersion: "0.40.4",
          realpathSync: (target) => target,
        }),
      );
      expect(windowsCDriveReport.ok).toBe(true);
      expect(windowsCDriveReport.nonCDriveUsed).toBe(false);
      const storageCheck = windowsCDriveReport.checks.find((c) => c.id === "storage-root");
      expect(storageCheck?.status).toBe("warn");
      expect(storageCheck?.fixHint).toBeTruthy();

      const isolationFailReport = yield* Effect.promise(() =>
        runArtifactsDoctor({
          runtimeDir: packedRuntimeDir,
          daemonEnv: { OPEN_ARTIFACTS_STATISTICS: "on" },
          pluginIsolationEnv: { OPEN_ARTIFACTS_PLUGIN: "on" },
          storageRoot: "/tmp/xtwork-artifacts-ok",
          platform: "darwin",
          toolDefinitions: [{ name: "Artifact" }],
          daemonConnected: true,
          daemonVersion: "0.40.4",
        }),
      );
      expect(isolationFailReport.ok).toBe(false);
      expect(isolationFailReport.checks.find((c) => c.id === "statistics-off")?.status).toBe("fail");
      expect(isolationFailReport.checks.find((c) => c.id === "plugin-isolation")?.status).toBe("fail");
      expect(isolationFailReport.checks.find((c) => c.id === "mcp-tools")?.status).toBe("fail");

      void fake;
    }).pipe(Effect.scoped),
  );

  it.effect("resolves gateway model targets and session models cleanly without leaking credentials", () =>
    Effect.sync(() => {
      const source = {
        getGatewayPort: () => 41234,
        getGatewayToken: () => "gw-secret-token-123456",
        getChannelsSnapshot: () => ({
          defaultModelSlug: "anth-1/claude-sonnet",
          channels: [
            {
              id: "anth-1",
              name: "Anthropic 渠道",
              provider: "anthropic",
              enabled: true,
              hasCredentials: true,
              models: [{ id: "claude-sonnet", name: "Claude Sonnet", enabled: true }],
            },
            {
              id: "oai-1",
              name: "OpenAI 渠道",
              provider: "openai",
              enabled: true,
              hasCredentials: true,
              models: [{ id: "gpt-4.1", name: "GPT-4.1", enabled: true }],
            },
            {
              id: "disabled-1",
              name: "已禁用渠道",
              provider: "openai",
              enabled: false,
              hasCredentials: true,
              models: [{ id: "hidden", name: "Hidden", enabled: true }],
            },
          ],
        }),
      };

      const targetResolver = createGatewayModelTargetResolver(source);
      const defaultTarget = targetResolver({
        id: "r1",
        artifactId: "a1",
        artifact: "Untitled",
        system: "",
        turns: [],
        tier: "default",
        maxOutputTokens: 1024,
      });
      expect(defaultTarget).toEqual({
        protocol: "anthropic-messages",
        endpointUrl: "http://127.0.0.1:41234/c/anth-1/anthropic-messages/v1/messages",
        model: "claude-sonnet",
        gatewayToken: "gw-secret-token-123456",
      });

      const explicitOpenAi = targetResolver({
        id: "r2",
        artifactId: "a1",
        artifact: "Untitled",
        system: "",
        turns: [],
        tier: "default",
        model: "oai-1/gpt-4.1",
        maxOutputTokens: 1024,
      });
      expect(explicitOpenAi).toEqual({
        protocol: "openai-completions",
        endpointUrl: "http://127.0.0.1:41234/c/oai-1/openai-completions/v1/chat/completions",
        model: "gpt-4.1",
        gatewayToken: "gw-secret-token-123456",
      });

      const modelsResolver = createGatewaySessionModelsResolver(source);
      const modelsResult = modelsResolver();
      expect(modelsResult).toEqual({
        models: [
          { id: "anth-1/claude-sonnet", label: "Claude Sonnet", group: "Anthropic 渠道" },
          { id: "oai-1/gpt-4.1", label: "GPT-4.1", group: "OpenAI 渠道" },
        ],
        default: { model: "anth-1/claude-sonnet" },
      });
      expect(JSON.stringify(modelsResult)).not.toContain("gw-secret-token");
    }),
  );
});
