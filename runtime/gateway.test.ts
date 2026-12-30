import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { describe, it } from "node:test";
import { zstdCompressSync } from "node:zlib";
import {
  buildPiModelsJson,
  CODING_PLAN_USER_AGENT,
  COMPANY_CHANNEL_ID,
  COMPANY_DEFAULT_MODEL_ID,
  extractZhipuCodingTeamApiToken,
  GATEWAY_TOKEN_HEADER,
  type GatewayChannelConfig,
  isWindowsPeFileSync,
  isWslBashPath,
  resolveFallbackModel,
  resolveWindowsGitBashPath,
  resolveWindowsShellMode,
  rewriteDeepSeekV4AnthropicBody,
  resolveBundledPiShellConfig,
  startBundledPi,
} from "./gateway.ts";
import {
  assertStrictOAuthDestination,
  CODEX_PLACEHOLDER_ACCOUNT_ID,
  createCodexPlaceholderJwt,
  deriveGitHubCopilotBaseUrl,
  extractCodexAccountId,
  type OAuthDestinationValidator,
  OAuthTokenManager,
  refreshCodexOAuthToken,
  refreshXaiOAuthToken,
  type XaiOAuthCredentials,
} from "./oauthProxy.ts";
import {
  ChannelCredentialFence,
  memorySecrets,
  type SecretStore,
  SecretStoreUnavailableError,
} from "./secretStore.ts";
import { filterLaunchEnvironment } from "./pi/launch-env.mjs";

const allowLoopbackOAuthForTests: OAuthDestinationValidator = (provider, url, purpose, context) => {
  if (url.protocol === "http:" && url.hostname === "127.0.0.1") return;
  assertStrictOAuthDestination(provider, url, purpose, context);
};

interface RecordedUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

async function startStubServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
) {
  const recorded: RecordedUpstreamRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    recorded.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body,
    });
    await handler(req, res, body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    recorded,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe("multi-protocol Proxy-Only model gateway & OAuth helpers (ADR-012 M1b-Gate 1)", () => {
  it("handles zero-channel onboarding without hardcoded --provider/--model startup lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-zero-"));
    try {
      const runtime = await startBundledPi("/bin/true", dir, {}, { skipBinaryAccessCheck: true });
      try {
        assert.equal(runtime.config.launchArgs.includes("--provider"), false);
        assert.equal(runtime.config.launchArgs.includes("--model"), false);
        assert.equal(runtime.isZeroChannelState(), true);
        assert.equal(runtime.getDefaultModelSlug(), null);

        const modelsJson = JSON.parse(readFileSync(join(runtime.agentDir, "models.json"), "utf8"));
        assert.deepEqual(modelsJson, { providers: {} });

        const settingsJson = JSON.parse(
          readFileSync(join(runtime.agentDir, "settings.json"), "utf8"),
        );
        assert.equal(settingsJson.transport, "sse");
        assert.equal(settingsJson.defaultProvider, undefined);
        assert.equal(settingsJson.defaultModel, undefined);
        assert.deepEqual(
          settingsJson.defaultTools,
          process.platform === "win32"
            ? ["read", "powershell", "edit", "write", "ls", "find", "grep"]
            : ["+ls", "+find", "+grep"],
        );
        assert.equal(runtime.agentDir, join(dir, "runtime", "pi"));
        assert.equal(
          runtime.environment.find((entry) => entry.name === "PI_CODING_AGENT_DIR")?.value,
          join(dir, "runtime", "pi"),
        );
        assert.equal(
          runtime.environment.find((entry) => entry.name === "PI_CODING_AGENT_SESSION_DIR")?.value,
          join(dir, "runtime", "pi", "sessions"),
        );

        // Legacy fallback endpoint MUST be rejected when dev fallback is not active
        const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [] }),
        });
        assert.equal(res.status, 403);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves xtwork/standard dev fallback when XTWORK_MODEL_UPSTREAM_URL is configured", async () => {
    const stub = await startStubServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { model: string };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ upstreamModel: parsed.model }));
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-dev-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {
          XTWORK_MODEL_UPSTREAM_URL: `${stub.baseUrl}/v1`,
          XTWORK_MODEL_UPSTREAM_MODEL: "dev/test-model",
        },
        { skipBinaryAccessCheck: true },
      );
      try {
        assert.equal(runtime.config.launchArgs.includes("--provider"), false);
        assert.equal(runtime.isZeroChannelState(), false);
        assert.equal(runtime.getDefaultModelSlug(), "xtwork/standard");

        const res = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [] }),
        });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { upstreamModel: "dev/test-model" });
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("proxies all 4 native protocols, enforces allowlists, injects vendor headers, and isolates multi-account channels", async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"ok":true}\n\n');
      res.end();
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-proto-"));
    try {
      const secretStore = memorySecrets();
      await secretStore.set("chan:openai-personal", "sk-personal-secret");

      const channels: GatewayChannelConfig[] = [
        {
          id: "openai-work",
          providerType: "openai",
          enabled: true,
          api: "openai-completions",
          baseUrl: `${stub.baseUrl}/work/v1`,
          apiKey: "sk-work-secret",
          models: [
            { id: "gpt-4o", enabled: true },
            { id: "gpt-4o-disabled", enabled: false },
          ],
        },
        {
          id: "openai-personal",
          providerType: "openai-responses",
          enabled: true,
          api: "openai-responses",
          baseUrl: `${stub.baseUrl}/personal/v1`,
          secretRef: "chan:openai-personal",
          models: [{ id: "gpt-4o", enabled: true }],
        },
        {
          id: "zhipu-team",
          providerType: "zhipu-coding-team",
          enabled: true,
          api: "anthropic-messages",
          baseUrl: `${stub.baseUrl}/zhipu/api/anthropic`,
          apiKey: "apiKey=zhipu-real-token; bigmodel_organization=org-1; bigmodel_project=proj-1",
          models: [{ id: "glm-5.3", enabled: true }],
        },
        {
          id: "deepseek-anth",
          providerType: "deepseek",
          enabled: true,
          api: "anthropic-messages",
          baseUrl: `${stub.baseUrl}/deepseek/anthropic`,
          apiKey: "sk-deepseek-real",
          models: [{ id: "deepseek-v4-pro", enabled: true }],
        },
        {
          id: "google-main",
          providerType: "google",
          enabled: true,
          api: "google-generative-ai",
          baseUrl: `${stub.baseUrl}/gemini-proxy?custom=1`,
          apiKey: "AIza-real-google-secret",
          models: [{ id: "gemini-2.5-pro", enabled: true }],
        },
        {
          id: "disabled-chan",
          providerType: "openai",
          enabled: false,
          api: "openai-completions",
          baseUrl: `${stub.baseUrl}/disabled/v1`,
          apiKey: "sk-disabled-secret",
          models: [{ id: "gpt-4o", enabled: true }],
        },
      ];

      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        { channels, secretStore, skipBinaryAccessCheck: true },
      );
      try {
        // Verify ZERO real secrets appear in models.json or Pi environment!
        const rawModelsJson = readFileSync(join(runtime.agentDir, "models.json"), "utf8");
        for (const realSecret of [
          "sk-work-secret",
          "sk-personal-secret",
          "zhipu-real-token",
          "sk-deepseek-real",
          "AIza-real-google-secret",
          "sk-disabled-secret",
        ]) {
          assert.equal(rawModelsJson.includes(realSecret), false, `models.json leaked ${realSecret}`);
          for (const envEntry of runtime.environment) {
            assert.equal(envEntry.value.includes(realSecret), false, `env leaked ${realSecret}`);
          }
        }

        // 1. Unauthorized token -> 401
        const unauth = await fetch(
          `http://127.0.0.1:${runtime.port}/c/openai-work/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
            body: JSON.stringify({ model: "gpt-4o", messages: [] }),
          },
        );
        assert.equal(unauth.status, 401);

        // 2. Disabled channel -> 403
        const disChan = await fetch(
          `http://127.0.0.1:${runtime.port}/c/disabled-chan/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [] }),
          },
        );
        assert.equal(disChan.status, 403);

        // 3. Disabled model -> 403
        const disModel = await fetch(
          `http://127.0.0.1:${runtime.port}/c/openai-work/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o-disabled", messages: [] }),
          },
        );
        assert.equal(disModel.status, 403);

        // 4. Multi-account OpenAI Completions (openai-work/gpt-4o) & Responses (openai-personal/gpt-4o)
        const r1 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/openai-work/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] }),
          },
        );
        assert.equal(r1.status, 200);
        await r1.text();

        const r2 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/openai-personal/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", input: "hi" }),
          },
        );
        assert.equal(r2.status, 200);
        await r2.text();

        // 5. Zhipu Coding Team composite credential extraction + Bearer-only + Coding Plan UA + [1m] strip
        const r3 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/zhipu-team/anthropic-messages/v1/messages`,
          {
            method: "POST",
            headers: {
              "x-api-key": runtime.gatewayToken,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "glm-5.3[1m]", messages: [] }),
          },
        );
        assert.equal(r3.status, 200);
        await r3.text();

        // 6. DeepSeek V4 Anthropic thinking rewrite + x-api-key auth
        const r4 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/deepseek-anth/anthropic-messages/v1/messages`,
          {
            method: "POST",
            headers: {
              "x-api-key": runtime.gatewayToken,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              model: "deepseek-v4-pro",
              thinking: { type: "enabled", budget_tokens: 16384, display: "summarized" },
              messages: [],
            }),
          },
        );
        assert.equal(r4.status, 200);
        await r4.text();

        // 7. Google Generative AI (/v1beta auto-complete + custom query preserved + gateway token stripped)
        const r5 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/google-main/google-generative-ai/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${runtime.gatewayToken}`,
          {
            method: "POST",
            headers: {
              "x-goog-api-key": runtime.gatewayToken,
              "content-type": "application/json",
            },
            body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
          },
        );
        assert.equal(r5.status, 200);
        await r5.text();

        assert.equal(stub.recorded.length, 5);
        // Verify openai-work
        assert.equal(stub.recorded[0]!.url, "/work/v1/chat/completions");
        assert.equal(stub.recorded[0]!.headers.authorization, "Bearer sk-work-secret");
        // Verify openai-personal (loaded via SecretStore!)
        assert.equal(stub.recorded[1]!.url, "/personal/v1/responses");
        assert.equal(stub.recorded[1]!.headers.authorization, "Bearer sk-personal-secret");
        // Verify Zhipu Team composite extraction & Bearer-only + UA
        assert.equal(stub.recorded[2]!.url, "/zhipu/api/anthropic/v1/messages");
        assert.equal(stub.recorded[2]!.headers.authorization, "Bearer zhipu-real-token");
        assert.equal(stub.recorded[2]!.headers["x-api-key"], undefined);
        assert.equal(stub.recorded[2]!.headers["user-agent"], CODING_PLAN_USER_AGENT);
        assert.equal(JSON.parse(stub.recorded[2]!.body).model, "glm-5.3");
        // Verify DeepSeek V4 Anthropic rewrite
        assert.equal(stub.recorded[3]!.headers["x-api-key"], "sk-deepseek-real");
        assert.equal(stub.recorded[3]!.headers.authorization, undefined);
        assert.deepEqual(JSON.parse(stub.recorded[3]!.body), {
          model: "deepseek-v4-pro",
          thinking: { type: "enabled" },
          output_config: { effort: "high" },
          messages: [],
        });
        // Verify Google GenAI
        assert.equal(
          stub.recorded[4]!.url,
          "/gemini-proxy/v1beta/models/gemini-2.5-pro:streamGenerateContent?custom=1&alt=sse",
        );
        assert.equal(stub.recorded[4]!.headers["x-goog-api-key"], "AIza-real-google-secret");
        assert.equal(stub.recorded[4]!.url.includes(runtime.gatewayToken), false);
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("exposes the synthetic channel-scoped mix model only when opted in", () => {
    const baseChannel: GatewayChannelConfig = {
      id: "mix-catalog",
      providerType: "openai",
      enabled: true,
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:1/v1",
      models: [
        { id: "alpha", enabled: true },
        { id: "beta", enabled: true },
      ],
    };
    const withoutMix = buildPiModelsJson(4321, [baseChannel], false) as unknown as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    assert.deepEqual(
      withoutMix.providers["mix-catalog"]!.models.map((model) => model.id),
      ["alpha", "beta"],
    );

    const withMix = buildPiModelsJson(4321, [{ ...baseChannel, mixEnabled: true }], false) as unknown as {
      providers: Record<
        string,
        { models: Array<{ id: string; api?: string; baseUrl?: string; input?: readonly string[] }> }
      >;
    };
    const models = withMix.providers["mix-catalog"]!.models;
    assert.deepEqual(
      models.map((model) => model.id),
      ["alpha", "beta", "mix"],
    );
    const synthetic = models.find((model) => model.id === "mix")!;
    assert.equal(synthetic.api, undefined);
    assert.equal(synthetic.baseUrl, undefined);
    assert.deepEqual(synthetic.input, ["text"]);

    const singleCandidate = buildPiModelsJson(4321, [{
      ...baseChannel,
      mixEnabled: true,
      models: [
        { id: "alpha", enabled: true },
        { id: "beta", enabled: false },
      ],
    }], false) as unknown as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    assert.deepEqual(
      singleCandidate.providers["mix-catalog"]!.models.map((model) => model.id),
      ["alpha"],
    );

    const splitProtocols = buildPiModelsJson(4321, [{
      ...baseChannel,
      mixEnabled: true,
      models: [
        { id: "alpha", enabled: true },
        { id: "beta", enabled: true, api: "openai-responses" },
      ],
    }], false) as unknown as {
      providers: Record<string, { models: Array<{ id: string }> }>;
    };
    assert.deepEqual(
      splitProtocols.providers["mix-catalog"]!.models.map((model) => model.id),
      ["alpha", "beta"],
    );

    const responseDominant = buildPiModelsJson(4321, [{
      ...baseChannel,
      mixEnabled: true,
      models: [
        { id: "alpha", enabled: true },
        { id: "beta", enabled: true, api: "openai-responses" },
        { id: "gamma", enabled: true, api: "openai-responses" },
      ],
    }], false) as unknown as {
      providers: Record<string, { models: Array<{ id: string; api?: string; baseUrl?: string }> }>;
    };
    const dominantSynthetic = responseDominant.providers["mix-catalog"]!.models.find((model) => model.id === "mix")!;
    assert.equal(dominantSynthetic.api, "openai-responses");
    assert.equal(
      dominantSynthetic.baseUrl,
      "http://127.0.0.1:4321/c/mix-catalog/openai-responses",
    );
  });

  it("mix retries only network/408/429/5xx failures before downstream headers and preserves manual selection", async () => {
    const stub = await startStubServer((req, res, body) => {
      const parsed = JSON.parse(body) as { model?: string };
      const path = req.url ?? "";
      if (parsed.model === "beta") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ served: "beta" }));
        return;
      }
      if (path.startsWith("/net/")) {
        req.socket.destroy();
        return;
      }
      const status = path.startsWith("/s408/")
        ? 408
        : path.startsWith("/s429/")
          ? 429
          : path.startsWith("/s400/")
            ? 400
            : 500;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `alpha-${status}` }));
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-mix-retry-"));
    try {
      const makeChannel = (id: string, path: string): GatewayChannelConfig => ({
        id,
        providerType: "openai",
        enabled: true,
        api: "openai-completions",
        baseUrl: `${stub.baseUrl}/${path}/v1`,
        apiKey: `sk-${id}`,
        mixEnabled: true,
        models: [
          { id: "alpha", enabled: true },
          { id: "beta", enabled: true },
        ],
      });
      const channels = [
        makeChannel("mix-net", "net"),
        makeChannel("mix-408", "s408"),
        makeChannel("mix-429", "s429"),
        makeChannel("mix-500", "s500"),
        makeChannel("mix-400", "s400"),
      ];
      const runtime = await startBundledPi("/bin/true", dir, {}, {
        channels,
        skipBinaryAccessCheck: true,
      });
      try {
        const post = (channelId: string, model: string) =>
          fetch(`http://127.0.0.1:${runtime.port}/c/${channelId}/openai-completions/chat/completions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model, messages: [] }),
          });

        for (const channelId of ["mix-net", "mix-408", "mix-429", "mix-500"]) {
          const before = stub.recorded.filter((entry) => entry.url.startsWith(`/${channelId === "mix-net" ? "net" : channelId === "mix-408" ? "s408" : channelId === "mix-429" ? "s429" : "s500"}/`)).length;
          const res = await post(channelId, "mix");
          assert.equal(res.status, 200);
          assert.deepEqual(await res.json(), { served: "beta" });
          const path = channelId === "mix-net" ? "net" : channelId === "mix-408" ? "s408" : channelId === "mix-429" ? "s429" : "s500";
          const attempts = stub.recorded.filter((entry) => entry.url.startsWith(`/${path}/`));
          assert.equal(attempts.length - before, 2);
          assert.deepEqual(
            attempts.slice(before).map((entry) => JSON.parse(entry.body).model),
            ["alpha", "beta"],
          );
        }

        const badRequest = await post("mix-400", "mix");
        assert.equal(badRequest.status, 400);
        await badRequest.arrayBuffer();
        assert.equal(stub.recorded.filter((entry) => entry.url.startsWith("/s400/")).length, 1);

        const manualFailure = await post("mix-500", "alpha");
        assert.equal(manualFailure.status, 500);
        await manualFailure.arrayBuffer();
        assert.equal(stub.recorded.filter((entry) => entry.url.startsWith("/s500/")).length, 3);

        const disabledChannel = channels[0]!;
        await runtime.updateChannels([{ ...disabledChannel, mixEnabled: false }]);
        const disabledMix = await post("mix-net", "mix");
        assert.equal(disabledMix.status, 403);

        await runtime.updateChannels([{
          ...disabledChannel,
          mixEnabled: true,
          models: [{ id: "alpha", enabled: true }],
        }]);
        const singleCandidateMix = await post("mix-net", "mix");
        assert.equal(singleCandidateMix.status, 403);

        await runtime.updateChannels([{
          ...disabledChannel,
          mixEnabled: true,
          models: [
            { id: "alpha", enabled: true },
            { id: "beta", enabled: true, api: "openai-responses" },
            { id: "gamma", enabled: true, api: "openai-responses" },
          ],
        }]);
        const protocolMismatchMix = await post("mix-net", "mix");
        assert.equal(protocolMismatchMix.status, 400);
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mix ranks measured TTFB and keeps measurements isolated by channel", async () => {
    let now = 1_000_000;
    const stub = await startStubServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { model?: string };
      now += parsed.model === "alpha" ? 9_000 : 50;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: parsed.model }));
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-mix-rank-"));
    const realNow = Date.now;
    try {
      const makeChannel = (id: string): GatewayChannelConfig => ({
        id,
        providerType: "openai",
        enabled: true,
        api: "openai-completions",
        baseUrl: `${stub.baseUrl}/v1`,
        apiKey: `sk-${id}`,
        mixEnabled: true,
        models: [
          { id: "alpha", enabled: true },
          { id: "beta", enabled: true },
        ],
      });
      const runtime = await startBundledPi("/bin/true", dir, {}, {
        channels: [makeChannel("speed-a"), makeChannel("speed-b")],
        skipBinaryAccessCheck: true,
      });
      try {
        Date.now = () => now;
        const post = (channelId: string) =>
          fetch(`http://127.0.0.1:${runtime.port}/c/${channelId}/openai-completions/chat/completions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "mix", messages: [] }),
          });

        assert.equal((await post("speed-a")).status, 200);
        assert.equal((await post("speed-a")).status, 200);
        assert.equal((await post("speed-b")).status, 200);

        const models = stub.recorded.map((entry) => `${new URL(entry.url, "http://127.0.0.1").pathname}:${JSON.parse(entry.body).model}`);
        assert.equal(models[0]?.endsWith("alpha"), true);
        assert.equal(models[1]?.endsWith("beta"), true);
        assert.equal(models[2]?.endsWith("alpha"), true);
      } finally {
        Date.now = realNow;
        await runtime.close();
      }
    } finally {
      Date.now = realNow;
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mix ranks candidates with a single fixed-alpha TTFB EWMA", async () => {
    let now = 1_000_000;
    let alphaMeasurements = 0;
    let betaMeasurements = 0;
    const stub = await startStubServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { model?: string };
      if (parsed.model === "alpha") {
        alphaMeasurements += 1;
        now += alphaMeasurements === 1 ? 6_000 : 9_000;
      } else {
        betaMeasurements += 1;
        now += 50;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ served: parsed.model }));
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-mix-ewma-"));
    const realNow = Date.now;
    try {
      const runtime = await startBundledPi("/bin/true", dir, {}, {
        channels: [{
          id: "ewma-a",
          providerType: "openai",
          enabled: true,
          api: "openai-completions",
          baseUrl: `${stub.baseUrl}/v1`,
          apiKey: "sk-ewma-a",
          mixEnabled: true,
          models: [
            { id: "alpha", enabled: true },
            { id: "beta", enabled: true },
          ],
        }],
        skipBinaryAccessCheck: true,
      });
      try {
        Date.now = () => now;
        const post = () =>
          fetch(`http://127.0.0.1:${runtime.port}/c/ewma-a/openai-completions/chat/completions`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "mix", messages: [] }),
          });

        assert.equal((await post()).status, 200);
        assert.equal((await post()).status, 200);
        assert.equal((await post()).status, 200);
        assert.deepEqual(
          stub.recorded.map((entry) => JSON.parse(entry.body).model),
          ["alpha", "alpha", "alpha"],
        );
        assert.equal(betaMeasurements, 0);
      } finally {
        Date.now = realNow;
        await runtime.close();
      }
    } finally {
      Date.now = realNow;
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels upstream AbortController on downstream disconnect and isolates mid-stream route mutations", async () => {
    let upstreamAborted!: () => void;
    const upstreamAbortedPromise = new Promise<void>((resolve) => {
      upstreamAborted = resolve;
    });
    let releaseStream1!: () => void;
    const stream1Gate = new Promise<void>((resolve) => {
      releaseStream1 = resolve;
    });
    let stream1FirstChunkSent!: () => void;
    const stream1FirstChunkPromise = new Promise<void>((resolve) => {
      stream1FirstChunkSent = resolve;
    });

    const stub1 = await startStubServer(async (req, res) => {
      if (req.url === "/v1/abort-test/chat/completions") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: chunk-1\n\n");
        res.once("close", () => {
          if (!res.writableEnded) upstreamAborted();
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: from-stub-1-part-1\n\n");
      stream1FirstChunkSent();
      await stream1Gate;
      res.write("data: from-stub-1-part-2\n\n");
      res.end();
    });
    const stub2 = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: from-stub-2\n\n");
      res.end();
    });

    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-stream-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore: memorySecrets(),
          channels: [
            {
              id: "chan-stream",
              providerType: "openai",
              enabled: true,
              api: "openai-completions",
              baseUrl: `${stub1.baseUrl}/v1`,
              apiKey: "sk-1",
              models: [{ id: "m1", enabled: true }],
            },
            {
              id: "chan-abort",
              providerType: "openai",
              enabled: true,
              api: "openai-completions",
              baseUrl: `${stub1.baseUrl}/v1/abort-test`,
              apiKey: "sk-abort",
              models: [{ id: "m1", enabled: true }],
            },
          ],
        },
      );

      try {
        // 1. Downstream disconnect cancels upstream fetch immediately
        const clientAbort = new AbortController();
        const abortResp = await fetch(
          `http://127.0.0.1:${runtime.port}/c/chan-abort/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "m1" }),
            signal: clientAbort.signal,
          },
        );
        const reader = abortResp.body!.getReader();
        const first = await reader.read();
        assert.match(new TextDecoder().decode(first.value), /chunk-1/);
        clientAbort.abort();
        await reader.cancel().catch(() => undefined);
        await Promise.race([
          upstreamAbortedPromise,
          new Promise((_, rej) => setTimeout(() => rej(new Error("Upstream was not aborted")), 3000)),
        ]);

        // 2. Request-start route snapshot isolation across mid-stream channel update!
        const inflightPromise = fetch(
          `http://127.0.0.1:${runtime.port}/c/chan-stream/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "m1" }),
          },
        ).then((r) => r.text());

        await stream1FirstChunkPromise;

        // Mutate chan-stream to point at stub2 while first stream is in flight!
        await runtime.updateChannels([
          {
            id: "chan-stream",
            providerType: "openai",
            enabled: true,
            api: "openai-completions",
            baseUrl: `${stub2.baseUrl}/v1`,
            apiKey: "sk-2",
            models: [{ id: "m1", enabled: true }],
          },
        ]);

        // New request hits stub2 immediately
        const secondText = await fetch(
          `http://127.0.0.1:${runtime.port}/c/chan-stream/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "m1" }),
          },
        ).then((r) => r.text());
        assert.match(secondText, /from-stub-2/);

        // Release original stream -> completes cleanly on original stub1 snapshot!
        releaseStream1();
        const firstText = await inflightPromise;
        assert.match(firstText, /from-stub-1-part-1/);
        assert.match(firstText, /from-stub-1-part-2/);
      } finally {
        await runtime.close();
      }
    } finally {
      await Promise.all([stub1.close(), stub2.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Codex zstd SSE + placeholder JWT, Copilot availableModelIds, and xAI single-flight fenced refresh", async () => {
    // Verify Codex placeholder JWT has no real secrets and satisfies Pi's extractAccountId format
    const placeholder = createCodexPlaceholderJwt();
    assert.equal(extractCodexAccountId(placeholder), CODEX_PLACEHOLDER_ACCOUNT_ID);
    assert.equal(
      deriveGitHubCopilotBaseUrl("tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=9999"),
      "https://api.business.githubcopilot.com",
    );

    // Verify zstd decompression + Codex header replacement in gateway
    const realCodexJwt = createCodexPlaceholderJwt("real-user-acct-999");
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"response.completed"}\n\n');
      res.end();
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-oauth-"));
    try {
      const secretStore = memorySecrets();
      const fence = new ChannelCredentialFence();
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore,
          fence,
          validateOAuthDestination: allowLoopbackOAuthForTests,
          channels: [
            {
              id: "codex-sub",
              providerType: "openai-codex",
              enabled: true,
              api: "openai-codex-responses",
              baseUrl: stub.baseUrl,
              models: [{ id: "gpt-6-sol", enabled: true }],
              oauth: {
                provider: "openai-codex",
                secretRef: "oauth:codex-sub",
                initialCredentials: {
                  access: realCodexJwt,
                  refresh: "real-codex-refresh",
                  expires: Date.now() + 3_600_000,
                  accountId: "real-user-acct-999",
                },
                refresh: async (c) => c,
              },
            },
            {
              id: "copilot-sub",
              providerType: "github-copilot",
              enabled: true,
              api: "openai-completions",
              baseUrl: stub.baseUrl,
              availableModelIds: ["gpt-4.1"],
              models: [
                { id: "gpt-4.1", enabled: true },
                { id: "claude-blocked", enabled: true },
              ],
              oauth: {
                provider: "github-copilot",
                secretRef: "oauth:copilot-sub",
                initialCredentials: {
                  access: "tid=real-copilot-access;proxy-ep=proxy.individual.githubcopilot.com",
                  refresh: "gho_real_refresh",
                  expires: Date.now() + 3_600_000,
                  availableModelIds: ["gpt-4.1"],
                },
                refresh: async (c) => c,
              },
            },
          ],
        },
      );
      try {
        // Send zstd-compressed Codex request with placeholder JWT + gateway token header
        const compressed = zstdCompressSync(JSON.stringify({ model: "gpt-6-sol", input: [] }));
        const codexRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/codex-sub/openai-codex-responses/codex/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${placeholder}`,
              "chatgpt-account-id": CODEX_PLACEHOLDER_ACCOUNT_ID,
              [GATEWAY_TOKEN_HEADER]: runtime.gatewayToken,
              "content-encoding": "zstd",
              "content-type": "application/json",
            },
            body: compressed,
          },
        );
        assert.equal(codexRes.status, 200);
        await codexRes.text();
        assert.equal(stub.recorded[0]!.url, "/codex/responses");
        assert.equal(stub.recorded[0]!.headers.authorization, `Bearer ${realCodexJwt}`);
        assert.equal(stub.recorded[0]!.headers["chatgpt-account-id"], "real-user-acct-999");
        assert.equal(stub.recorded[0]!.headers[GATEWAY_TOKEN_HEADER], undefined);

        // Copilot disallowed model is rejected with 403 and excluded from models.json
        const modelsJson = buildPiModelsJson(runtime.port, [
          {
            id: "copilot-sub",
            providerType: "github-copilot",
            enabled: true,
            api: "openai-completions",
            availableModelIds: ["gpt-4.1"],
            models: [
              { id: "gpt-4.1", enabled: true },
              { id: "claude-blocked", enabled: true },
            ],
          },
        ], false);
        assert.equal(JSON.stringify(modelsJson).includes("claude-blocked"), false);

        const blockedRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/copilot-sub/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "claude-blocked", messages: [] }),
          },
        );
        assert.equal(blockedRes.status, 403);
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // xAI single-flight serialized refresh + fence race protection
    const xaiSecretStore = memorySecrets();
    const xaiFence = new ChannelCredentialFence();
    let refreshCalls = 0;
    const tokenStub = await startStubServer(async (_req, res) => {
      refreshCalls++;
      await new Promise((r) => setTimeout(r, 40));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: `xai-fresh-${refreshCalls}`,
          refresh_token: `xai-rot-${refreshCalls}`,
          expires_in: 3600,
        }),
      );
    });
    try {
      const expired: XaiOAuthCredentials = {
        access: "xai-expired",
        refresh: "xai-refresh-0",
        expires: Date.now() + 10_000, // inside 60s skew
      };
      await xaiSecretStore.set("oauth:xai-1", JSON.stringify(expired));

      const manager = new OAuthTokenManager({
        secretStore: xaiSecretStore,
        fence: xaiFence,
      });
      manager.register<XaiOAuthCredentials>({
        channelId: "xai-1",
        provider: "xai",
        secretRef: "oauth:xai-1",
        initialCredentials: expired,
        refresh: (cur, signal) =>
          refreshXaiOAuthToken(cur, signal, {
            tokenUrl: `${tokenStub.baseUrl}/oauth2/token`,
            validateDestination: allowLoopbackOAuthForTests,
          }),
      });

      // Fire 5 concurrent refreshes -> MUST share a single HTTP refresh call!
      const results = await Promise.all(
        Array.from({ length: 5 }, () => manager.getValidCredentials<XaiOAuthCredentials>("xai-1")),
      );
      assert.equal(refreshCalls, 1);
      for (const creds of results) {
        assert.equal(creds.access, "xai-fresh-1");
        assert.equal(creds.refresh, "xai-rot-1");
      }
      assert.equal(
        JSON.parse((await xaiSecretStore.get("oauth:xai-1"))!).access,
        "xai-fresh-1",
      );

      // Now simulate logout racing an in-flight xAI refresh!
      let releaseSlowRefresh!: () => void;
      const slowManager = new OAuthTokenManager({
        secretStore: xaiSecretStore,
        fence: xaiFence,
      });
      slowManager.register<XaiOAuthCredentials>({
        channelId: "xai-race",
        provider: "xai",
        secretRef: "oauth:xai-race",
        initialCredentials: { access: "old", refresh: "r0", expires: Date.now() - 1000 },
        refresh: async () => {
          await new Promise<void>((r) => {
            releaseSlowRefresh = r;
          });
          return { access: "resurrected", refresh: "r1", expires: Date.now() + 3_600_000 };
        },
      });
      await xaiSecretStore.set("oauth:xai-race", JSON.stringify({ access: "old", refresh: "r0", expires: 0 }));

      const inflight = slowManager.getValidCredentials<XaiOAuthCredentials>("xai-race");
      await new Promise((r) => setTimeout(r, 10));
      await slowManager.revokeAndDelete("xai-race", "oauth:xai-race", "logout");
      releaseSlowRefresh();
      await assert.rejects(
        () => inflight,
        (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_FENCE_STALE",
      );
      assert.equal(await xaiSecretStore.get("oauth:xai-race"), undefined);
    } finally {
      await tokenStub.close();
    }
  });

  it("extracts Zhipu composite credentials, rewrites DeepSeek V4 thinking, and prioritizes fallback models", () => {
    assert.equal(
      extractZhipuCodingTeamApiToken("apiKey=abc123; bigmodel_organization=org; bigmodel_project=p"),
      "abc123",
    );
    assert.equal(
      extractZhipuCodingTeamApiToken('{"api_key":"json-key","org":"o"}'),
      "json-key",
    );
    assert.deepEqual(
      rewriteDeepSeekV4AnthropicBody(
        { model: "deepseek-v4-flash", thinking: { type: "disabled" } },
        "deepseek",
        "deepseek-v4-flash",
      ),
      { model: "deepseek-v4-flash", thinking: { type: "disabled" } },
    );
    assert.equal(
      resolveFallbackModel(
        [
          {
            id: "openai-1",
            providerType: "openai",
            enabled: true,
            api: "openai-completions",
            models: [{ id: "gpt-4o", enabled: true }],
          },
          {
            id: COMPANY_CHANNEL_ID,
            providerType: "company-team",
            enabled: true,
            api: "openai-completions",
            models: [
              { id: "other", enabled: true },
              { id: COMPANY_DEFAULT_MODEL_ID, enabled: true },
            ],
          },
        ],
        true,
      ),
      `${COMPANY_CHANNEL_ID}/${COMPANY_DEFAULT_MODEL_ID}`,
    );
    assert.equal(resolveFallbackModel([], false), null);
    assert.equal(resolveFallbackModel([], true), "xtwork/standard");
  });

  it("blocks pre-logout SecretStore read races and concurrent reads during pending deletion (#1)", async () => {
    const backing = memorySecrets();
    const expiredCreds = JSON.stringify({ access: "old-a", refresh: "old-r", expires: Date.now() - 10_000 });
    await backing.set("oauth:race-pre", expiredCreds);

    let enteredSlowGet!: () => void;
    const enteredGetPromise = new Promise<void>((r) => {
      enteredSlowGet = r;
    });
    let releaseSlowGet!: () => void;
    const slowGetGate = new Promise<void>((r) => {
      releaseSlowGet = r;
    });
    let slowGetOnce = true;

    let enteredSlowDelete!: () => void;
    const enteredDeletePromise = new Promise<void>((r) => {
      enteredSlowDelete = r;
    });
    let releaseSlowDelete!: () => void;
    const slowDeleteGate = new Promise<void>((r) => {
      releaseSlowDelete = r;
    });
    let slowDeleteOnce = false;

    const racyStore: SecretStore = {
      async get(ref) {
        if (slowGetOnce && ref === "oauth:race-pre") {
          slowGetOnce = false;
          const val = await backing.get(ref);
          enteredSlowGet();
          await slowGetGate;
          return val;
        }
        return backing.get(ref);
      },
      set: (ref, val) => backing.set(ref, val),
      async delete(ref) {
        if (slowDeleteOnce && ref === "oauth:race-del") {
          slowDeleteOnce = false;
          enteredSlowDelete();
          await slowDeleteGate;
        }
        await backing.delete(ref);
      },
    };

    const fence = new ChannelCredentialFence();
    const manager = new OAuthTokenManager({ secretStore: racyStore, fence });
    let refreshInvocations = 0;
    manager.register<XaiOAuthCredentials>({
      channelId: "race-pre",
      provider: "xai",
      secretRef: "oauth:race-pre",
      refresh: async () => {
        refreshInvocations++;
        return { access: "resurrected", refresh: "resurrected-r", expires: Date.now() + 3_600_000 };
      },
    });

    // 1. Read starts at gen 0 (before logout), pauses in SecretStore.get.
    const preLogoutRead = manager.getValidCredentials<XaiOAuthCredentials>("race-pre");
    await enteredGetPromise;

    // 2. Logout runs and completes at gen 1.
    await manager.revokeAndDelete("race-pre", "oauth:race-pre", "user logout");
    assert.equal(await backing.get("oauth:race-pre"), undefined);

    // 3. Slow read finishes -> MUST reject SECRET_FENCE_STALE, NEVER cache, NEVER refresh, NEVER write back!
    releaseSlowGet();
    await assert.rejects(
      () => preLogoutRead,
      (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_FENCE_STALE",
    );
    assert.equal(refreshInvocations, 0);
    assert.equal(manager.getCached("race-pre"), undefined);
    assert.equal(await backing.get("oauth:race-pre"), undefined);

    // 4. New reads arriving WHILE deletion is pending MUST be rejected immediately!
    await backing.set("oauth:race-del", JSON.stringify({ access: "live", refresh: "r", expires: Date.now() + 3_600_000 }));
    manager.register<XaiOAuthCredentials>({
      channelId: "race-del",
      provider: "xai",
      secretRef: "oauth:race-del",
      refresh: async (c) => c,
    });
    slowDeleteOnce = true;
    const pendingDelete = manager.revokeAndDelete("race-del", "oauth:race-del", "deleting");
    await enteredDeletePromise;
    await assert.rejects(
      () => manager.getValidCredentials("race-del"),
      (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_FENCE_STALE",
    );
    releaseSlowDelete();
    await pendingDelete;
  });

  it("enforces strict OAuth HTTPS destination allowlists and redirect:error on all credential-bearing requests (#2)", async () => {
    // Copilot proxy-ep allowlist & enterprise domain validation
    assert.equal(
      deriveGitHubCopilotBaseUrl("tid=1;proxy-ep=proxy.business.githubcopilot.com;exp=9999"),
      "https://api.business.githubcopilot.com",
    );
    assert.equal(
      deriveGitHubCopilotBaseUrl("tid=1;exp=9999", "https://ghe.example.com"),
      "https://copilot-api.ghe.example.com",
    );
    for (const maliciousToken of [
      "tid=1;proxy-ep=proxy.evil.com",
      "tid=1;proxy-ep=169.254.169.254",
      "tid=1;proxy-ep=user@api.individual.githubcopilot.com",
      "tid=1;proxy-ep=proxy.individual.githubcopilot.com/evil",
      "tid=1;proxy-ep=proxy.individual.githubcopilot.com:8443",
    ]) {
      assert.throws(() => deriveGitHubCopilotBaseUrl(maliciousToken));
    }

    // Refresh endpoints reject untrusted hosts by default AND refuse HTTP 302 redirects!
    await assert.rejects(() =>
      refreshXaiOAuthToken(
        { access: "a", refresh: "r", expires: 0 },
        undefined,
        { tokenUrl: "https://evil.example.com/oauth2/token" },
      ),
    );
    await assert.rejects(() =>
      refreshCodexOAuthToken(
        { access: "a", refresh: "r", expires: 0 },
        undefined,
        { tokenUrl: "https://evil.example.com/oauth/token" },
      ),
    );

    const redirectStub = await startStubServer((req, res) => {
      res.writeHead(302, { location: `${redirectStub.baseUrl}/exfiltrate` });
      res.end();
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-oauth-dest-"));
    try {
      await assert.rejects(() =>
        refreshXaiOAuthToken(
          { access: "a", refresh: "r-secret", expires: 0 },
          undefined,
          {
            tokenUrl: `${redirectStub.baseUrl}/oauth2/token`,
            validateDestination: allowLoopbackOAuthForTests,
          },
        ),
      );
      await assert.rejects(() =>
        refreshCodexOAuthToken(
          { access: "a", refresh: "r-secret", expires: 0 },
          undefined,
          {
            tokenUrl: `${redirectStub.baseUrl}/oauth/token`,
            validateDestination: allowLoopbackOAuthForTests,
          },
        ),
      );
      // Confirm redirect target was NEVER followed!
      assert.equal(redirectStub.recorded.some((r) => r.url === "/exfiltrate"), false);

      // Default gateway WITHOUT test override rejects untrusted OAuth baseUrl (never sends real Bearer token!)
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore: memorySecrets(),
          channels: [
            {
              id: "xai-evil-override",
              providerType: "xai",
              enabled: true,
              api: "openai-responses",
              baseUrl: `${redirectStub.baseUrl}/v1`,
              models: [{ id: "grok-4.6", enabled: true }],
              oauth: {
                provider: "xai",
                secretRef: "oauth:xai-evil",
                initialCredentials: {
                  access: "xai-never-send-me",
                  refresh: "r",
                  expires: Date.now() + 3_600_000,
                },
                refresh: async (c) => c,
              },
            },
          ],
        },
      );
      try {
        const countBefore = redirectStub.recorded.length;
        const res = await fetch(
          `http://127.0.0.1:${runtime.port}/c/xai-evil-override/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-4.6", input: "hi" }),
          },
        );
        assert.equal(res.status, 403);
        const body = (await res.json()) as { error: { code: string } };
        assert.equal(body.error.code, "invalid_oauth_destination");
        assert.equal(redirectStub.recorded.length, countBefore);
      } finally {
        await runtime.close();
      }
    } finally {
      await redirectStub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitizes credential errors and redacts injected secrets in headers, SSE, and binary application/octet-stream responses (#3)", async () => {
    const secretKey = "sk-super-secret-reflection-98765";
    let binaryMode = false;
    const stub = await startStubServer(async (_req, res) => {
      if (binaryMode) {
        // Binary response (`application/octet-stream`) with raw non-UTF8 bytes AND secret split across chunks!
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.write(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(secretKey.slice(0, 14), "utf8")]));
        await new Promise((r) => setTimeout(r, 10));
        res.write(Buffer.concat([Buffer.from(secretKey.slice(14), "utf8"), Buffer.from([0x00, 0x7f])]));
        res.end();
        return;
      }
      // Echo the secret both in an allowed response header AND split across two SSE TCP chunks!
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-request-id": `req-${secretKey}-end`,
        "set-cookie": "session=should-be-stripped",
      });
      res.write(`data: {"chunk":1,"msg":"leaked ${secretKey.slice(0, 12)}`);
      await new Promise((r) => setTimeout(r, 15));
      res.write(`${secretKey.slice(12)} ok"}\n\n`);
      res.end();
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-redact-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore: memorySecrets(),
          validateOAuthDestination: allowLoopbackOAuthForTests,
          channels: [
            {
              id: "reflect-chan",
              providerType: "openai",
              enabled: true,
              api: "openai-completions",
              baseUrl: `${stub.baseUrl}/v1`,
              apiKey: secretKey,
              models: [{ id: "gpt-4o", enabled: true }],
            },
            {
              id: "failing-oauth",
              providerType: "xai",
              enabled: true,
              api: "openai-responses",
              baseUrl: `${stub.baseUrl}/v1`,
              models: [{ id: "grok-4.6", enabled: true }],
              oauth: {
                provider: "xai",
                secretRef: "oauth:failing-oauth",
                initialCredentials: { access: "old", refresh: "sensitive-refresh-body", expires: 0 },
                refresh: async () => {
                  throw new Error("raw oauth upstream error containing TOP_SECRET_OAUTH_PAYLOAD");
                },
              },
            },
          ],
        },
      );
      try {
        // 1. OAuth refresh error message MUST be sanitized (zero leak of raw upstream text!)
        const errRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/failing-oauth/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-4.6", input: "hi" }),
          },
        );
        assert.equal(errRes.status, 502);
        const errText = await errRes.text();
        assert.equal(errText.includes("TOP_SECRET_OAUTH_PAYLOAD"), false);
        assert.equal(errText.includes("sensitive-refresh-body"), false);
        assert.match(errText, /credential_error/);

        // 2. Forwarded SSE chunks & response headers MUST redact injected secret even across chunk boundaries!
        const okRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/reflect-chan/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [] }),
          },
        );
        assert.equal(okRes.status, 200);
        assert.equal(okRes.headers.get("set-cookie"), null);
        assert.equal(okRes.headers.get("x-request-id"), "req-[REDACTED]-end");
        const sseText = await okRes.text();
        assert.equal(sseText.includes(secretKey), false);
        assert.match(sseText, /leaked \[REDACTED\] ok/);

        // 3. Binary `application/octet-stream` responses MUST NOT bypass redaction either!
        binaryMode = true;
        const binRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/reflect-chan/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4o", messages: [] }),
          },
        );
        assert.equal(binRes.status, 200);
        const binBuf = Buffer.from(await binRes.arrayBuffer());
        assert.equal(binBuf.includes(Buffer.from(secretKey, "utf8")), false);
        assert.deepEqual(
          binBuf,
          Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("[REDACTED]", "utf8"), Buffer.from([0x00, 0x7f])]),
        );
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caps streaming zstd decompression at 16 MiB and handles malformed URLs safely (#4, #5)", async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-zstd-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore: memorySecrets(),
          channels: [
            {
              id: "chan-z",
              providerType: "openai",
              enabled: true,
              api: "openai-completions",
              baseUrl: `${stub.baseUrl}/v1`,
              apiKey: "sk-z",
              models: [{ id: "m1", enabled: true }],
            },
          ],
        },
      );
      try {
        // 1. 17 MiB zstd bomb (compresses to ~2 KB) MUST be aborted and rejected with HTTP 413!
        const bombCompressed = zstdCompressSync(Buffer.alloc(17 * 1024 * 1024, 0x41));
        assert.ok(bombCompressed.byteLength < 64 * 1024);
        const bombRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/chan-z/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-encoding": "zstd",
              "content-type": "application/json",
            },
            body: bombCompressed,
          },
        );
        assert.equal(bombRes.status, 413);
        const bombJson = (await bombRes.json()) as { error: { code: string } };
        assert.equal(bombJson.error.code, "payload_too_large");

        // 2. Malformed percent-escapes AND literal or percent-encoded dot segments (`..`, `%2e%2e`,
        // `%2e.`, `.%2e`, `%2e`) MUST return 400 BEFORE `new URL` normalizes them away (#5)!
        for (const badPath of [
          "/c/%E0%A4%A/openai-completions/chat/completions",
          "/c/chan-z/openai-completions/%E0%A4%A",
          "/c/chan-z/openai-completions/chat/%ZZ",
          "/c/chan-z/openai-completions/%ZZ/../chat/completions",
          "/c/chan-z/openai-completions/foo/../chat/completions",
          "/c/chan-z/openai-completions/%2e%2e/chat/completions",
          "/c/chan-z/openai-completions/%2e./chat/completions",
          "/c/chan-z/openai-completions/.%2e/chat/completions",
          "/c/chan-z/openai-completions/%2e/chat/completions",
        ]) {
          // Use raw httpRequest so Node does NOT normalize `..` before it reaches the gateway!
          const status = await new Promise<number>((resolveStatus, rejectReq) => {
            const req = httpRequest(
              {
                host: "127.0.0.1",
                port: runtime.port,
                path: badPath,
                method: "POST",
                headers: {
                  authorization: `Bearer ${runtime.gatewayToken}`,
                  "content-type": "application/json",
                },
              },
              (res) => {
                res.resume();
                res.on("end", () => resolveStatus(res.statusCode ?? 0));
              },
            );
            req.on("error", rejectReq);
            req.end(JSON.stringify({ model: "m1" }));
          });
          assert.equal(status, 400, `Expected 400 for malformed raw path ${badPath}, got ${status}`);
        }

        // 3. Server remains completely healthy afterwards
        const healthy = await fetch(
          `http://127.0.0.1:${runtime.port}/c/chan-z/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "m1" }),
          },
        );
        assert.equal(healthy.status, 200);
        await healthy.text();
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves rotated OAuth tokens across metadata edits and fences secretRef swaps or removals (#6)", async () => {
    const store = memorySecrets();
    const fence = new ChannelCredentialFence();
    const manager = new OAuthTokenManager({ secretStore: store, fence });

    const initial: XaiOAuthCredentials = { access: "tok-v0", refresh: "ref-v0", expires: Date.now() - 1000 };
    await store.set("oauth:acct-1", JSON.stringify(initial));

    manager.register<XaiOAuthCredentials>({
      channelId: "xai-meta",
      provider: "xai",
      secretRef: "oauth:acct-1",
      initialCredentials: initial,
      refresh: async () => ({
        access: "tok-rotated-v1",
        refresh: "ref-rotated-v1",
        expires: Date.now() + 3_600_000,
      }),
    });

    // Trigger rotation -> live token is now tok-rotated-v1
    const rotated = await manager.getValidCredentials<XaiOAuthCredentials>("xai-meta");
    assert.equal(rotated.access, "tok-rotated-v1");

    // Metadata-only re-register passing stale initialCredentials MUST preserve rotated token!
    manager.register<XaiOAuthCredentials>({
      channelId: "xai-meta",
      provider: "xai",
      secretRef: "oauth:acct-1",
      initialCredentials: initial,
      refresh: async () => {
        throw new Error("Should not refresh when rotated token is still fresh");
      },
    });
    const afterMetaEdit = await manager.getValidCredentials<XaiOAuthCredentials>("xai-meta");
    assert.equal(afterMetaEdit.access, "tok-rotated-v1");

    // Start a slow refresh on acct-swap-1, then swap secretRef to acct-2 -> old refresh MUST be aborted/fenced and new account loaded!
    await store.set(
      "oauth:acct-swap-1",
      JSON.stringify({ access: "old-1", refresh: "r-1", expires: 0 }),
    );
    await store.set(
      "oauth:acct-2",
      JSON.stringify({ access: "tok-acct-2", refresh: "ref-acct-2", expires: Date.now() + 3_600_000 }),
    );
    let enteredSlow!: () => void;
    const enteredP = new Promise<void>((r) => {
      enteredSlow = r;
    });
    let releaseSlow!: () => void;
    const releaseP = new Promise<void>((r) => {
      releaseSlow = r;
    });
    let slowAborted = false;

    manager.register<XaiOAuthCredentials>({
      channelId: "xai-swap",
      provider: "xai",
      secretRef: "oauth:acct-swap-1",
      initialCredentials: { access: "old-1", refresh: "r-1", expires: 0 },
      refresh: async (_cur, sig) => {
        sig.addEventListener("abort", () => {
          slowAborted = true;
        });
        enteredSlow();
        await releaseP;
        return { access: "stale-acct-1", refresh: "sr", expires: Date.now() + 3_600_000 };
      },
    });
    const inflightOld = manager.getValidCredentials<XaiOAuthCredentials>("xai-swap");
    await enteredP;

    // Swap secretRef to oauth:acct-2 -> MUST fence & abort old in-flight refresh and clear cache!
    manager.register<XaiOAuthCredentials>({
      channelId: "xai-swap",
      provider: "xai",
      secretRef: "oauth:acct-2",
      refresh: async (c) => c,
    });
    assert.equal(slowAborted, true);
    releaseSlow();
    await assert.rejects(
      () => inflightOld,
      (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_FENCE_STALE",
    );
    const swapped = await manager.getValidCredentials<XaiOAuthCredentials>("xai-swap");
    assert.equal(swapped.access, "tok-acct-2");

    // Unregistering MUST also bump fence generation & clear cache!
    const genBeforeUnreg = fence.generation("xai-swap");
    manager.unregister("xai-swap");
    assert.equal(fence.generation("xai-swap"), genBeforeUnreg + 1);
    assert.equal(manager.getCached("xai-swap"), undefined);
  });

  it("enforces Copilot policy against actual upstreamModelId, allowlists exact methods/paths, and allowlists headers/query (#7, #13)", async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-allowlist-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          skipBinaryAccessCheck: true,
          secretStore: memorySecrets(),
          validateOAuthDestination: allowLoopbackOAuthForTests,
          channels: [
            {
              id: "copilot-alias",
              providerType: "github-copilot",
              enabled: true,
              api: "openai-completions",
              baseUrl: stub.baseUrl,
              availableModelIds: ["gpt-4.1"],
              models: [
                // Local alias mapped to an ALLOWED upstreamModelId MUST be kept & routed (#7)!
                { id: "my-fast-gpt", upstreamModelId: "gpt-4.1", enabled: true },
                // Local id is permitted, but upstreamModelId rewrites to a DISALLOWED model -> MUST be blocked!
                { id: "gpt-4.1", upstreamModelId: "claude-opus-blocked", enabled: true },
              ],
              oauth: {
                provider: "github-copilot",
                secretRef: "oauth:copilot-alias",
                initialCredentials: {
                  access: "tid=tok;proxy-ep=proxy.individual.githubcopilot.com",
                  refresh: "gho_r",
                  expires: Date.now() + 3_600_000,
                  availableModelIds: ["gpt-4.1"],
                },
                refresh: async (c) => c,
              },
            },
            {
              id: "strict-openai",
              providerType: "openai",
              enabled: true,
              api: "openai-completions",
              baseUrl: `${stub.baseUrl}/v1?tenant=configured`,
              apiKey: "sk-strict",
              models: [{ id: "gpt-4o", enabled: true }],
            },
          ],
        },
      );
      try {
        // 1. Allowed local alias (`my-fast-gpt` -> `gpt-4.1`) MUST be kept in models.json and routed,
        // while disallowed upstreamModelId (`gpt-4.1` -> `claude-opus-blocked`) MUST be excluded & rejected with 403!
        const parsedModels = JSON.parse(readFileSync(join(runtime.agentDir, "models.json"), "utf8")) as {
          providers: Record<string, { models: Array<{ id: string }> }>;
        };
        assert.deepEqual(
          parsedModels.providers["copilot-alias"]?.models.map((m) => m.id),
          ["my-fast-gpt"],
        );
        const allowedAliasRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/copilot-alias/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "my-fast-gpt", messages: [] }),
          },
        );
        assert.equal(allowedAliasRes.status, 200);
        await allowedAliasRes.text();
        assert.equal(JSON.parse(stub.recorded[0]!.body).model, "gpt-4.1");

        const copilotRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/copilot-alias/openai-completions/chat/completions`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "gpt-4.1", messages: [] }),
          },
        );
        assert.equal(copilotRes.status, 403);
        assert.equal(((await copilotRes.json()) as { error: { code: string } }).error.code, "model_not_permitted");

        // 2. Non-POST methods (GET/DELETE) -> 405
        const getRes = await fetch(
          `http://127.0.0.1:${runtime.port}/c/strict-openai/openai-completions/chat/completions`,
          { method: "GET", headers: { authorization: `Bearer ${runtime.gatewayToken}` } },
        );
        assert.equal(getRes.status, 405);

        // 3. Disallowed subpaths (/files, /models, /v1/embeddings) -> 404 endpoint_not_allowed
        for (const badPath of ["/files", "/models", "/v1/embeddings"]) {
          const badRes = await fetch(
            `http://127.0.0.1:${runtime.port}/c/strict-openai/openai-completions${badPath}`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${runtime.gatewayToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ model: "gpt-4o" }),
            },
          );
          assert.equal(badRes.status, 404, `Expected 404 for ${badPath}, got ${badRes.status}`);
        }

        // 4. Header & query allowlist: strips Cookie, Proxy-Authorization, X-Forwarded-For,
        // Connection-nominated headers, and arbitrary client query params while preserving
        // allowlisted headers & channel-configured query params!
        // Use node:http request directly because undici fetch strips client-specified `connection` headers.
        const rawHttpStatus = await new Promise<number>((resolveStatus, rejectReq) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: runtime.port,
              path: "/c/strict-openai/openai-completions/chat/completions?injected=evil&key=leak",
              method: "POST",
              headers: {
                authorization: `Bearer ${runtime.gatewayToken}`,
                "content-type": "application/json",
                "openai-beta": "assistants=v2",
                "x-client-request-id": "drop-via-connection",
                connection: "x-client-request-id, close",
                cookie: "session=secret-cookie",
                "proxy-authorization": "Basic c2VjcmV0",
                "x-forwarded-for": "1.2.3.4",
                "x-random-untrusted": "nope",
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => resolveStatus(res.statusCode ?? 0));
            },
          );
          req.on("error", rejectReq);
          req.end(JSON.stringify({ model: "gpt-4o", messages: [] }));
        });
        assert.equal(rawHttpStatus, 200);
        assert.equal(stub.recorded.length, 2);
        const rec = stub.recorded[1]!;
        assert.equal(rec.url, "/v1/chat/completions?tenant=configured");
        assert.equal(rec.headers["openai-beta"], "assistants=v2");
        assert.equal(rec.headers["x-client-request-id"], undefined);
        assert.equal(rec.headers["cookie"], undefined);
        assert.equal(rec.headers["proxy-authorization"], undefined);
        assert.equal(rec.headers["x-forwarded-for"], undefined);
        assert.equal(rec.headers["x-random-untrusted"], undefined);
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serializes concurrent updateChannels and keeps prior routes intact when disk persistence fails (#14, #15)", async () => {
    const stub1 = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"stub":1}');
    });
    const stub2 = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"stub":2}');
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-atomic-"));
    try {
      // Confirm omitting options.secretStore wires the real OS-backed SecretStore (NOT memorySecrets) (#15)
      const defaultRuntime = await startBundledPi("/bin/true", dir, {}, { skipBinaryAccessCheck: true });
      try {
        assert.equal(typeof defaultRuntime.secretStore.read, "function");
        // memorySecrets never rejects INVALID_SECRET_REF? Both do, so verify by checking
        // that a fresh read on an absent random key does NOT hit an in-memory map we never set,
        // and verify defaultRuntime.secretStore is constructed via createSecretStore (not memorySecrets).
        assert.notEqual(defaultRuntime.secretStore.set.toString(), memorySecrets().set.toString());
      } finally {
        await defaultRuntime.close();
      }

      const chan1: GatewayChannelConfig = {
        id: "chan-atomic",
        providerType: "openai",
        enabled: true,
        api: "openai-completions",
        baseUrl: `${stub1.baseUrl}/v1`,
        apiKey: "sk-1",
        models: [{ id: "m1", enabled: true }],
      };
      const chan2: GatewayChannelConfig = {
        id: "chan-atomic",
        providerType: "openai",
        enabled: true,
        api: "openai-completions",
        baseUrl: `${stub2.baseUrl}/v1`,
        apiKey: "sk-2",
        models: [{ id: "m2", enabled: true }],
      };

      let simulateCommitFailure = false;
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          channels: [chan1],
          secretStore: memorySecrets(),
          skipBinaryAccessCheck: true,
          onBeforeCommitFile: (file) => {
            if (simulateCommitFailure && file === "models.json") {
              throw new Error("EACCES: simulated write failure");
            }
          },
        },
      );
      try {
        // Concurrent updateChannels calls execute serially in order and end on the exact final revision
        const [rA, rB] = await Promise.all([
          runtime.updateChannels([chan2]),
          runtime.updateChannels([chan1]),
        ]);
        assert.equal(rA.revision, 2);
        assert.equal(rB.revision, 3);
        assert.equal(runtime.getDefaultModelSlug(), "chan-atomic/m1");
        const diskAfterConcurrent = JSON.parse(readFileSync(join(runtime.agentDir, "models.json"), "utf8"));
        assert.equal(diskAfterConcurrent.providers["chan-atomic"].models[0].id, "m1");

        // Make agentDir read-only so models.json persistence fails -> routes & defaults MUST stay on rev 3!
        if (process.platform === "win32") {
          simulateCommitFailure = true;
        } else {
          chmodSync(runtime.agentDir, 0o500);
        }
        try {
          await assert.rejects(() => runtime.updateChannels([chan2]));
          assert.equal(runtime.getCatalogRevision(), 3);
          assert.equal(runtime.getDefaultModelSlug(), "chan-atomic/m1");
          // Gateway MUST still route m1 to stub1 and reject m2!
          const resM1 = await fetch(
            `http://127.0.0.1:${runtime.port}/c/chan-atomic/openai-completions/chat/completions`,
            {
              method: "POST",
              headers: {
                authorization: `Bearer ${runtime.gatewayToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({ model: "m1", messages: [] }),
            },
          );
          assert.equal(resM1.status, 200);
          assert.deepEqual(await resM1.json(), { stub: 1 });
        } finally {
          if (process.platform === "win32") {
            simulateCommitFailure = false;
          } else {
            chmodSync(runtime.agentDir, 0o700);
          }
        }
      } finally {
        await runtime.close();
      }
    } finally {
      await Promise.all([stub1.close(), stub2.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects body-waiting OAuth request if channel account was replaced mid-request (#6) and commits models.json LAST (#14)", async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-round2-"));
    try {
      const secretStore = memorySecrets();
      await secretStore.set(
        "oauth:acct-1",
        JSON.stringify({ access: "tok-account-1", refresh: "r1", expires: Date.now() + 3_600_000 }),
      );
      await secretStore.set(
        "oauth:acct-2",
        JSON.stringify({ access: "tok-account-2", refresh: "r2", expires: Date.now() + 3_600_000 }),
      );

      let pauseBeforeModels = false;
      let failBeforeModels = false;
      let hitModelsCommit!: () => void;
      let hitModelsPromise = new Promise<void>((r) => {
        hitModelsCommit = r;
      });
      let releaseModelsCommit!: () => void;
      let modelsGate = new Promise<void>((r) => {
        releaseModelsCommit = r;
      });

      const acct1Chan: GatewayChannelConfig = {
        id: "xai-swap-req",
        providerType: "xai",
        enabled: true,
        api: "openai-responses",
        baseUrl: `${stub.baseUrl}/v1`,
        models: [{ id: "grok-1", enabled: true }],
        oauth: {
          provider: "xai",
          secretRef: "oauth:acct-1",
          refresh: async (c) => c,
        },
      };
      const acct2Chan: GatewayChannelConfig = {
        ...acct1Chan,
        models: [{ id: "grok-2", enabled: true }],
        oauth: {
          provider: "xai",
          secretRef: "oauth:acct-2",
          refresh: async (c) => c,
        },
      };

      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {},
        {
          channels: [acct1Chan],
          secretStore,
          validateOAuthDestination: allowLoopbackOAuthForTests,
          skipBinaryAccessCheck: true,
          onBeforeCommitFile: async (file) => {
            if (file === "models.json" && failBeforeModels) {
              failBeforeModels = false;
              throw new Error("simulated models.json commit failure");
            }
            if (file === "models.json" && pauseBeforeModels) {
              pauseBeforeModels = false;
              hitModelsCommit();
              await modelsGate;
            }
          },
        },
      );

      try {
        // --- Proof A (#6): Request captures rev 1 (acct-1), pauses mid-body while channel swaps to acct-2 ---
        const slowBodyResponse = new Promise<{ status: number; text: string }>((resolveResp, rejectResp) => {
          const req = httpRequest(
            {
              host: "127.0.0.1",
              port: runtime.port,
              path: "/c/xai-swap-req/openai-responses/responses",
              method: "POST",
              headers: {
                authorization: `Bearer ${runtime.gatewayToken}`,
                "content-type": "application/json",
                "transfer-encoding": "chunked",
              },
            },
            (res) => {
              const chunks: Buffer[] = [];
              res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
              res.on("end", () =>
                resolveResp({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }),
              );
            },
          );
          req.on("error", rejectResp);
          // Send first half of JSON body and hold stream open so gateway already captured rev 1 snapshot!
          req.write('{"model":"grok-1",');

          // Swap account to acct-2 while request body is in flight, then finish sending body.
          void (async () => {
            await new Promise((r) => setTimeout(r, 25));
            await runtime.updateChannels([acct2Chan]);
            req.end('"input":"hi"}');
          })();
        });

        const slowRes = await slowBodyResponse;
        assert.equal(slowRes.status, 502);
        assert.match(slowRes.text, /credential_error/);
        // Upstream MUST NEVER have received acct-2's token on behalf of the rev-1 request!
        assert.equal(stub.recorded.length, 0);

        // --- Proof B (#14): models.json is committed LAST after settings.json + route activation ---
        pauseBeforeModels = true;
        hitModelsPromise = new Promise<void>((r) => {
          hitModelsCommit = r;
        });
        modelsGate = new Promise<void>((r) => {
          releaseModelsCommit = r;
        });
        const updatePromise = runtime.updateChannels([acct1Chan]);
        await hitModelsPromise;

        // Right BEFORE models.json is renamed:
        // 1) models.json on disk MUST still be rev 2 (`grok-2`)
        const modelsBeforeCommit = JSON.parse(readFileSync(join(runtime.agentDir, "models.json"), "utf8"));
        assert.equal(modelsBeforeCommit.providers["xai-swap-req"].models[0].id, "grok-2");
        // 2) settings.json on disk MUST ALREADY be rev 3 (`grok-1`)
        const settingsBeforeCommit = JSON.parse(readFileSync(join(runtime.agentDir, "settings.json"), "utf8"));
        assert.equal(settingsBeforeCommit.defaultModel, "grok-1");
        assert.deepEqual(
          settingsBeforeCommit.defaultTools,
          process.platform === "win32"
            ? ["read", "powershell", "edit", "write", "ls", "find", "grep"]
            : ["+ls", "+find", "+grep"],
        );
        // 3) Gateway routes MUST ALREADY accept rev 3 (`grok-1`) with acct-1!
        const liveRev3 = await fetch(
          `http://127.0.0.1:${runtime.port}/c/xai-swap-req/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-1", input: "ready-before-models-rename" }),
          },
        );
        assert.equal(liveRev3.status, 200);
        await liveRev3.text();
        assert.equal(stub.recorded[0]!.headers.authorization, "Bearer tok-account-1");

        releaseModelsCommit();
        await updatePromise;
        const modelsAfterCommit = JSON.parse(readFileSync(join(runtime.agentDir, "models.json"), "utf8"));
        assert.equal(modelsAfterCommit.providers["xai-swap-req"].models[0].id, "grok-1");

        // --- Proof C (#14 rollback): If models.json commit fails during an account swap,
        // settings.json + routes roll back AND prior account's LIVE ROTATED token is NEVER evicted
        // or overwritten with stale initialCredentials! ---
        let acct1RefreshCalls = 0;
        const acct1StaleInitial = {
          access: "tok-stale-initial-1",
          refresh: "r-initial-1",
          expires: Date.now() - 10_000, // expired -> triggers live rotation
        };
        const acct1Rotatable: GatewayChannelConfig = {
          ...acct1Chan,
          id: "xai-rotated-rollback",
          models: [{ id: "grok-1", enabled: true }],
          oauth: {
            provider: "xai",
            secretRef: "oauth:acct-1-rot",
            initialCredentials: acct1StaleInitial,
            refresh: async () => {
              acct1RefreshCalls++;
              return {
                access: `tok-rotated-live-${acct1RefreshCalls}`,
                refresh: `r-rotated-${acct1RefreshCalls}`,
                expires: Date.now() + 3_600_000,
              };
            },
          },
        };
        const acct2SwapTarget: GatewayChannelConfig = {
          ...acct1Rotatable,
          models: [{ id: "grok-2", enabled: true }],
          oauth: {
            provider: "xai",
            secretRef: "oauth:acct-2",
            refresh: async (c) => c,
          },
        };
        await runtime.updateChannels([acct1Rotatable]);

        // Trigger rotation on acct-1 -> live rotated token is now `tok-rotated-live-1` (refreshCalls === 1).
        const preFailResp = await fetch(
          `http://127.0.0.1:${runtime.port}/c/xai-rotated-rollback/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-1", input: "rotate-first" }),
          },
        );
        assert.equal(preFailResp.status, 200);
        await preFailResp.text();
        assert.equal(acct1RefreshCalls, 1);
        assert.equal(stub.recorded[stub.recorded.length - 1]!.headers.authorization, "Bearer tok-rotated-live-1");

        // Attempt swap to acct-2 with models.json commit failing -> MUST roll back cleanly WITHOUT
        // evicting `tok-rotated-live-1` or reloading stale `initialCredentials`!
        failBeforeModels = true;
        await assert.rejects(() => runtime.updateChannels([acct2SwapTarget]));
        assert.equal(runtime.getDefaultModelSlug(), "xai-rotated-rollback/grok-1");
        const rolledBackSettings = JSON.parse(readFileSync(join(runtime.agentDir, "settings.json"), "utf8"));
        assert.equal(rolledBackSettings.defaultModel, "grok-1");
        assert.equal(runtime.oauthManager.getCached("xai-rotated-rollback")?.access, "tok-rotated-live-1");

        const afterRollback = await fetch(
          `http://127.0.0.1:${runtime.port}/c/xai-rotated-rollback/openai-responses/responses`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${runtime.gatewayToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ model: "grok-1", input: "still-uses-rotated-cache" }),
          },
        );
        assert.equal(afterRollback.status, 200);
        await afterRollback.text();
        assert.equal(acct1RefreshCalls, 1, "Must keep live rotated cache without refreshing or reloading stale initialCredentials");
        assert.equal(stub.recorded[stub.recorded.length - 1]!.headers.authorization, "Bearer tok-rotated-live-1");

        // --- Proof D (staged refresh + commitUpdate + immediate revokeAndDelete race) ---
        // A refresh started during the staged window BEFORE commitUpdate MUST be aborted and
        // blocked from writing back if revokeAndDelete runs right after commitUpdate!
        const raceStore = memorySecrets();
        const raceFence = new ChannelCredentialFence();
        const raceMgr = new OAuthTokenManager({ secretStore: raceStore, fence: raceFence });
        await raceStore.set(
          "oauth:staged-race",
          JSON.stringify({ access: "exp", refresh: "r0", expires: Date.now() - 10_000 }),
        );
        let enteredStagedRefresh!: () => void;
        const enteredStagedRefreshP = new Promise<void>((r) => {
          enteredStagedRefresh = r;
        });
        let releaseStagedRefresh!: () => void;
        const releaseStagedRefreshP = new Promise<void>((r) => {
          releaseStagedRefresh = r;
        });
        let stagedSignalAborted = false;

        const tx = raceMgr.stageUpdate([
          {
            channelId: "staged-logout-ch",
            provider: "xai",
            secretRef: "oauth:staged-race",
            refresh: async (_cur, sig) => {
              sig.addEventListener("abort", () => {
                stagedSignalAborted = true;
              });
              enteredStagedRefresh();
              await releaseStagedRefreshP;
              return { access: "resurrected-after-logout", refresh: "r1", expires: Date.now() + 3_600_000 };
            },
          },
        ]);
        const stagedBindingId = tx.bindingIdsByChannel.get("staged-logout-ch")!;
        const preCommitRefresh = raceMgr.getValidCredentials("staged-logout-ch", {
          expectedProvider: "xai",
          expectedSecretRef: "oauth:staged-race",
          expectedBindingId: stagedBindingId,
        });
        await enteredStagedRefreshP;

        // Commit the staged channel, then immediately log out (revokeAndDelete) while pre-commit refresh is still in flight!
        raceMgr.commitUpdate(tx);
        await raceMgr.revokeAndDelete("staged-logout-ch", undefined, "immediate post-commit logout");
        assert.equal(stagedSignalAborted, true);
        assert.equal(await raceStore.get("oauth:staged-race"), undefined);

        // Release the pre-commit staged refresh -> MUST reject SECRET_FENCE_STALE and NEVER resurrect credentials!
        releaseStagedRefresh();
        await assert.rejects(
          () => preCommitRefresh,
          (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_FENCE_STALE",
        );
        assert.equal(await raceStore.get("oauth:staged-race"), undefined);
        assert.equal(raceMgr.getCached("staged-logout-ch"), undefined);

        // --- Proof E (sibling active channels sharing a secretRef) ---
        // Logging out channel A MUST clear/invalidate sibling active channel B's cached credentials
        // and block reads during deletion so B can never refresh from stale cache and recreate the secret!
        let siblingRefreshCalls = 0;
        let currentNow = 1_000_000;
        const sharedStore = memorySecrets();
        const sharedFence = new ChannelCredentialFence();
        const sharedMgr = new OAuthTokenManager({
          secretStore: sharedStore,
          fence: sharedFence,
          now: () => currentNow,
        });
        await sharedStore.set(
          "oauth:shared-acct",
          JSON.stringify({ access: "shared-tok-1", refresh: "shared-r1", expires: currentNow + 300_000 }),
        );
        const sharedRefresh = async () => {
          siblingRefreshCalls += 1;
          return { access: "resurrected-by-sibling", refresh: "shared-r2", expires: currentNow + 3_600_000 };
        };
        sharedMgr.register({
          channelId: "shared-ch-a",
          provider: "xai",
          secretRef: "oauth:shared-acct",
          refresh: sharedRefresh,
        });
        sharedMgr.register({
          channelId: "shared-ch-b",
          provider: "xai",
          secretRef: "oauth:shared-acct",
          refresh: sharedRefresh,
        });
        assert.equal((await sharedMgr.getValidCredentials("shared-ch-a")).access, "shared-tok-1");
        assert.equal((await sharedMgr.getValidCredentials("shared-ch-b")).access, "shared-tok-1");
        assert.equal(sharedMgr.getCached("shared-ch-b")?.access, "shared-tok-1");

        await sharedMgr.revokeAndDelete("shared-ch-a", undefined, "logout shared account via channel A");
        assert.equal(sharedMgr.getCached("shared-ch-a"), undefined);
        assert.equal(sharedMgr.getCached("shared-ch-b"), undefined, "Sibling active channel cache must be evicted on shared secretRef logout");
        assert.equal(await sharedStore.get("oauth:shared-acct"), undefined);

        // Advance time past expiry and verify sibling B cannot refresh from stale cache or recreate secret!
        currentNow += 400_000;
        await assert.rejects(
          () => sharedMgr.getValidCredentials("shared-ch-b"),
          (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_STORE_UNAVAILABLE",
        );
        assert.equal(siblingRefreshCalls, 0);
        assert.equal(await sharedStore.get("oauth:shared-acct"), undefined);

        // --- Proof F (stageUpdate/register during paused revokeAndDelete must NOT resurrect initialCredentials) ---
        const basePausedStore = memorySecrets();
        await basePausedStore.set(
          "oauth:paused-del",
          JSON.stringify({ access: "old-tok", refresh: "old-r", expires: 100 }),
        );
        let enteredDelete!: () => void;
        const enteredDeleteP = new Promise<void>((r) => {
          enteredDelete = r;
        });
        let releaseDelete!: () => void;
        const releaseDeleteP = new Promise<void>((r) => {
          releaseDelete = r;
        });
        const pausedStore: SecretStore = {
          backend: basePausedStore.backend,
          get: (k) => basePausedStore.get(k),
          set: (k, v) => basePausedStore.set(k, v),
          delete: async (k) => {
            enteredDelete();
            await releaseDeleteP;
            await basePausedStore.delete(k);
          },
        };
        let pausedRefreshCalls = 0;
        const pausedMgr = new OAuthTokenManager({
          secretStore: pausedStore,
          fence: new ChannelCredentialFence(),
          now: () => 500_000,
        });
        const pausedRefresh = async () => {
          pausedRefreshCalls += 1;
          return { access: "resurrected-from-paused-stage", refresh: "r-new", expires: 9_999_999 };
        };
        pausedMgr.register({
          channelId: "paused-ch-a",
          provider: "xai",
          secretRef: "oauth:paused-del",
          refresh: pausedRefresh,
        });

        const deletePromise = pausedMgr.revokeAndDelete("paused-ch-a", undefined, "paused logout");
        await enteredDeleteP;

        // While delete is paused in SecretStore, stageUpdate introduces a channel with stale initialCredentials!
        const pausedTx = pausedMgr.stageUpdate([
          {
            channelId: "paused-ch-b",
            provider: "xai",
            secretRef: "oauth:paused-del",
            initialCredentials: { access: "stale-init", refresh: "stale-r", expires: 100 },
            refresh: pausedRefresh,
          },
        ]);

        releaseDelete();
        await deletePromise;

        // Committing the staged update after delete finishes MUST NOT carry over stale initialCredentials,
        // and the transaction payload itself must strip initialCredentials and be strictly single-use!
        assert.equal(pausedTx.nextConfigs[0]!.initialCredentials, undefined);
        pausedMgr.commitUpdate(pausedTx);
        pausedMgr.commitUpdate(pausedTx); // retry must be a strict no-op
        assert.equal(pausedMgr.getCached("paused-ch-b"), undefined);
        await assert.rejects(
          () => pausedMgr.getValidCredentials("paused-ch-b"),
          (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_STORE_UNAVAILABLE",
        );
        assert.equal(pausedRefreshCalls, 0);
        assert.equal(await basePausedStore.get("oauth:paused-del"), undefined);

        // Also prove: committing a normal tx with initialCredentials, then logging out, then retrying commitUpdate(tx)
        // CANNOT resurrect initialCredentials!
        const retryStore = memorySecrets();
        let retryRefreshCalls = 0;
        const retryMgr = new OAuthTokenManager({
          secretStore: retryStore,
          fence: new ChannelCredentialFence(),
          now: () => 500_000,
        });
        const retryTx = retryMgr.stageUpdate([
          {
            channelId: "retry-ch",
            provider: "xai",
            secretRef: "oauth:retry-del",
            initialCredentials: { access: "init-tok", refresh: "init-r", expires: 100 },
            refresh: async () => {
              retryRefreshCalls += 1;
              return { access: "resurrected-by-retry", refresh: "r2", expires: 9_999_999 };
            },
          },
        ]);
        assert.equal(retryTx.nextConfigs[0]!.initialCredentials, undefined);
        retryMgr.commitUpdate(retryTx);
        assert.equal(retryMgr.getCached("retry-ch")?.access, "init-tok");
        await retryMgr.revokeAndDelete("retry-ch", undefined, "logout before commit retry");
        assert.equal(retryMgr.getCached("retry-ch"), undefined);
        retryMgr.commitUpdate(retryTx); // retry after logout MUST NOT re-seed cache!
        assert.equal(retryMgr.getCached("retry-ch"), undefined);
        await assert.rejects(
          () => retryMgr.getValidCredentials("retry-ch"),
          (err: unknown) => err instanceof SecretStoreUnavailableError && err.code === "SECRET_STORE_UNAVAILABLE",
        );
        assert.equal(retryRefreshCalls, 0);
        assert.equal(await retryStore.get("oauth:retry-del"), undefined);

        // --- Proof G (post-commit request joins in-flight staged refresh instead of starting duplicate refresh) ---
        const promoStore = memorySecrets();
        await promoStore.set(
          "oauth:promo-single-flight",
          JSON.stringify({ access: "exp-promo", refresh: "r-promo-0", expires: 100 }),
        );
        let promoRefreshCalls = 0;
        let enteredPromoRefresh!: () => void;
        const enteredPromoRefreshP = new Promise<void>((r) => {
          enteredPromoRefresh = r;
        });
        let releasePromoRefresh!: () => void;
        const releasePromoRefreshP = new Promise<void>((r) => {
          releasePromoRefresh = r;
        });
        const promoMgr = new OAuthTokenManager({
          secretStore: promoStore,
          fence: new ChannelCredentialFence(),
          now: () => 500_000,
        });
        const promoTx = promoMgr.stageUpdate([
          {
            channelId: "promo-ch",
            provider: "xai",
            secretRef: "oauth:promo-single-flight",
            refresh: async (cur) => {
              promoRefreshCalls += 1;
              assert.equal(cur.refresh, "r-promo-0");
              enteredPromoRefresh();
              await releasePromoRefreshP;
              return { access: "promo-tok-1", refresh: "r-promo-1", expires: 9_999_999 };
            },
          },
        ]);
        const promoBindingId = promoTx.bindingIdsByChannel.get("promo-ch")!;
        const reqBeforeCommit = promoMgr.getValidCredentials("promo-ch", {
          expectedProvider: "xai",
          expectedSecretRef: "oauth:promo-single-flight",
          expectedBindingId: promoBindingId,
        });
        await enteredPromoRefreshP;

        // Commit while the staged refresh is still in flight, then issue a second request on the promoted active channel!
        promoMgr.commitUpdate(promoTx);
        const reqAfterCommit = promoMgr.getValidCredentials("promo-ch", {
          expectedProvider: "xai",
          expectedSecretRef: "oauth:promo-single-flight",
          expectedBindingId: promoBindingId,
        });
        releasePromoRefresh();
        const [res1, res2] = await Promise.all([reqBeforeCommit, reqAfterCommit]);
        assert.equal(promoRefreshCalls, 1, "Post-commit request must join the in-flight staged refresh");
        assert.equal(res1.access, "promo-tok-1");
        assert.equal(res2.access, "promo-tok-1");
        assert.equal(promoMgr.getCached("promo-ch")?.refresh, "r-promo-1");

        // --- Proof H (shared-secretRef siblings observe rotated refresh token & coalesce concurrent refreshes) ---
        let sharedRotNow = 1_000_000;
        let expectedRefreshToken = "rot-r0";
        let sharedRotCalls = 0;
        let enteredRotRefresh!: () => void;
        let releaseRotRefresh!: () => void;
        let enteredRotRefreshP = new Promise<void>((r) => {
          enteredRotRefresh = r;
        });
        let releaseRotRefreshP = new Promise<void>((r) => {
          releaseRotRefresh = r;
        });
        const rotStore = memorySecrets();
        await rotStore.set(
          "oauth:shared-rot",
          JSON.stringify({ access: "rot-a0", refresh: "rot-r0", expires: sharedRotNow + 300_000 }),
        );
        const rotMgr = new OAuthTokenManager({
          secretStore: rotStore,
          fence: new ChannelCredentialFence(),
          now: () => sharedRotNow,
        });
        const rotRefresh = async (cur: { access: string; refresh: string; expires: number }) => {
          sharedRotCalls += 1;
          assert.equal(
            cur.refresh,
            expectedRefreshToken,
            "Sibling must never submit an already-consumed refresh token",
          );
          if (sharedRotCalls === 1) {
            enteredRotRefresh();
            await releaseRotRefreshP;
          }
          const nextNum = sharedRotCalls;
          expectedRefreshToken = `rot-r${nextNum}`;
          return {
            access: `rot-a${nextNum}`,
            refresh: `rot-r${nextNum}`,
            expires: sharedRotNow + 300_000,
          };
        };
        rotMgr.register({
          channelId: "rot-ch-a",
          provider: "xai",
          secretRef: "oauth:shared-rot",
          refresh: rotRefresh,
        });
        rotMgr.register({
          channelId: "rot-ch-b",
          provider: "xai",
          secretRef: "oauth:shared-rot",
          refresh: rotRefresh,
        });
        // Warm both sibling channels
        assert.equal((await rotMgr.getValidCredentials("rot-ch-a")).access, "rot-a0");
        assert.equal((await rotMgr.getValidCredentials("rot-ch-b")).access, "rot-a0");

        // Advance time past expiry -> concurrent requests on A and B must share ONE single-flight refresh!
        sharedRotNow += 400_000;
        const pA = rotMgr.getValidCredentials("rot-ch-a");
        await enteredRotRefreshP;
        const pB = rotMgr.getValidCredentials("rot-ch-b");
        releaseRotRefresh();
        const [rA, rB] = await Promise.all([pA, pB]);
        assert.equal(sharedRotCalls, 1);
        assert.equal(rA.access, "rot-a1");
        assert.equal(rB.access, "rot-a1");
        assert.equal(rotMgr.getCached("rot-ch-b")?.refresh, "rot-r1");

        // Advance time past second expiry -> channel B refreshes using the rotated `rot-r1` (never stale `rot-r0`)!
        sharedRotNow += 400_000;
        const rB2 = await rotMgr.getValidCredentials("rot-ch-b");
        assert.equal(sharedRotCalls, 2);
        assert.equal(rB2.access, "rot-a2");
        assert.equal(rB2.refresh, "rot-r2");
        assert.equal(rotMgr.getCached("rot-ch-a")?.access, "rot-a2");

        // --- Proof I (late SecretStore.get on sibling X must NOT overwrite newer rotated cache from sibling Y) ---
        const lateBase = memorySecrets();
        await lateBase.set(
          "oauth:late-read",
          JSON.stringify({ access: "t0-exp", refresh: "r0", expires: 100 }),
        );
        let releaseSlowGet!: () => void;
        const releaseSlowGetP = new Promise<void>((r) => {
          releaseSlowGet = r;
        });
        let slowGetEntered!: () => void;
        const slowGetEnteredP = new Promise<void>((r) => {
          slowGetEntered = r;
        });
        let getCount = 0;
        const lateStore: SecretStore = {
          backend: lateBase.backend,
          get: async (k) => {
            getCount += 1;
            const val = await lateBase.get(k);
            if (getCount === 1) {
              slowGetEntered();
              await releaseSlowGetP;
            }
            return val;
          },
          set: (k, v) => lateBase.set(k, v),
          delete: (k) => lateBase.delete(k),
        };
        let lateRefreshCount = 0;
        const lateMgr = new OAuthTokenManager({
          secretStore: lateStore,
          fence: new ChannelCredentialFence(),
          now: () => 500_000,
        });
        const lateRefresh = async (cur: { access: string; refresh: string; expires: number }) => {
          lateRefreshCount += 1;
          assert.equal(cur.refresh, "r0", "Must not re-submit consumed r0 after rotation");
          return { access: "t1-fresh", refresh: "r1-rotated", expires: 9_999_999 };
        };
        lateMgr.register({
          channelId: "late-x",
          provider: "xai",
          secretRef: "oauth:late-read",
          refresh: lateRefresh,
        });
        lateMgr.register({
          channelId: "late-y",
          provider: "xai",
          secretRef: "oauth:late-read",
          refresh: lateRefresh,
        });

        // X starts cold SecretStore.get(t0) and pauses before returning.
        const pLateX = lateMgr.getValidCredentials("late-x");
        await slowGetEnteredP;
        // Y reads t0, refreshes t0 -> t1-fresh, persists t1-fresh, and populates shared cache!
        const resY = await lateMgr.getValidCredentials("late-y");
        assert.equal(resY.access, "t1-fresh");
        assert.equal(lateRefreshCount, 1);

        // Now release X's stale SecretStore.get(t0) -> MUST return cached t1-fresh, keep cache intact, and NOT re-refresh!
        releaseSlowGet();
        const resX = await pLateX;
        assert.equal(resX.access, "t1-fresh");
        assert.equal(lateRefreshCount, 1);
        assert.equal(lateMgr.getCached("late-x")?.refresh, "r1-rotated");
        assert.equal(lateMgr.getCached("late-y")?.refresh, "r1-rotated");
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disables XTWORK_MODEL_UPSTREAM_URL dev fallback (HTTP 404, no xtwork/standard) when company or member channel is active (#10)", async () => {
    const stub = await startStubServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-dev-disable-"));
    try {
      const runtime = await startBundledPi(
        "/bin/true",
        dir,
        {
          XTWORK_MODEL_UPSTREAM_URL: `${stub.baseUrl}/v1`,
          XTWORK_MODEL_UPSTREAM_MODEL: "dev/fallback-model",
        },
        { skipBinaryAccessCheck: true },
      );
      try {
        // Zero-channel state: dev fallback works
        assert.equal(runtime.getDefaultModelSlug(), "xtwork/standard");
        const beforeRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [] }),
        });
        assert.equal(beforeRes.status, 200);

        // Configure an active member channel -> legacy /v1/chat/completions MUST return 404 and models.json MUST NOT expose xtwork/standard!
        await runtime.updateChannels([
          {
            id: "openai-personal",
            providerType: "openai",
            enabled: true,
            api: "openai-completions",
            baseUrl: `${stub.baseUrl}/v1`,
            apiKey: "sk-member-1",
            models: [{ id: "gpt-5.4", enabled: true }],
          },
        ]);
        assert.equal(runtime.getDefaultModelSlug(), "openai-personal/gpt-5.4");
        const modelsAfterMember = JSON.parse(
          readFileSync(join(runtime.agentDir, "models.json"), "utf8"),
        ) as { providers: Record<string, unknown> };
        assert.equal("xtwork" in modelsAfterMember.providers, false);

        const memberLegacyRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [] }),
        });
        assert.equal(memberLegacyRes.status, 404);

        // Configure company channel -> dev fallback MUST also remain disabled (HTTP 404 & no xtwork/standard)
        await runtime.updateChannels([
          {
            id: COMPANY_CHANNEL_ID,
            providerType: "company-team",
            enabled: true,
            api: "openai-completions",
            baseUrl: `${stub.baseUrl}/v1`,
            apiKey: "sk-company-1",
            models: [{ id: COMPANY_DEFAULT_MODEL_ID, enabled: true }],
          },
        ]);
        assert.equal(runtime.getDefaultModelSlug(), `${COMPANY_CHANNEL_ID}/${COMPANY_DEFAULT_MODEL_ID}`);
        const companyLegacyRes = await fetch(`http://127.0.0.1:${runtime.port}/v1/chat/completions`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${runtime.gatewayToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ model: "standard", messages: [] }),
        });
        assert.equal(companyLegacyRes.status, 404);
      } finally {
        await runtime.close();
      }
    } finally {
      await stub.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves the pi shell config to pi-shell on posix and prefers native Git Bash with PowerShell fallback on windows", () => {
    const piDir = "/app/runtime/pi";
    for (const platform of ["darwin", "linux"] as const) {
      assert.deepEqual(resolveBundledPiShellConfig(piDir, platform), {
        shellPath: posix.join(piDir, "pi-shell"),
        defaultTools: ["+ls", "+find", "+grep"],
      });
    }
    const fallbackConfig = resolveBundledPiShellConfig("C:\\app\\runtime\\pi", "win32", {
      env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
      isFile: () => false,
    });
    assert.deepEqual(fallbackConfig, {
      defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"],
    });
    assert.equal("shellPath" in fallbackConfig, false);

    const gitBashExe = "C:\\Program Files\\Git\\bin\\bash.exe";
    const gitCmdExe = "C:\\Program Files\\Git\\cmd\\git.exe";
    const hasGitBash = (filePath: string) => {
      const lower = filePath.toLowerCase();
      return lower === gitBashExe.toLowerCase() || lower === gitCmdExe.toLowerCase();
    };
    const gitBashConfig = resolveBundledPiShellConfig("C:\\app\\runtime\\pi", "win32", {
      env: { ProgramFiles: "C:\\Program Files", SystemRoot: "C:\\Windows" },
      isFile: hasGitBash,
    });
    assert.deepEqual(gitBashConfig, {
      shellPath: gitBashExe,
      defaultTools: ["read", "bash", "edit", "write", "ls", "find", "grep"],
    });

    const forcedPowerShellConfig = resolveBundledPiShellConfig("C:\\app\\runtime\\pi", "win32", {
      env: {
        ProgramFiles: "C:\\Program Files",
        SystemRoot: "C:\\Windows",
        XTWORK_WINDOWS_SHELL: "powershell",
      },
      isFile: hasGitBash,
    });
    assert.deepEqual(forcedPowerShellConfig, {
      defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"],
    });
    assert.equal("shellPath" in forcedPowerShellConfig, false);
  });

  it("resolves native Windows Git Bash by precedence, derives from git.exe on PATH, preserves Unicode paths, and excludes all WSL variants", () => {
    const makeFs = (files: readonly string[]) => {
      const normalized = new Set(files.map((entry) => entry.toLowerCase()));
      return (filePath: string) => normalized.has(filePath.toLowerCase());
    };

    assert.equal(resolveWindowsShellMode({}), "auto");
    assert.equal(resolveWindowsShellMode({ xtwork_windows_shell: "Git-Bash" }), "git-bash");
    assert.equal(resolveWindowsShellMode({ XTWORK_WINDOWS_SHELL: "PowerShell" }), "powershell");
    assert.equal(resolveWindowsShellMode({ XTWORK_WINDOWS_SHELL: "unknown" }), "auto");

    for (const wslPath of [
      "C:\\Windows\\System32\\bash.exe",
      "c:\\windows\\sysnative\\bash.exe",
      "C:\\WINDOWS\\SysWOW64\\BASH.EXE",
      "C:\\Windows\\System32\\bash",
      "C:\\Users\\张三\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
      "D:\\CustomWin\\System32\\bash.exe",
      "D:\\CustomWin\\Sysnative\\bash.exe",
      "D:\\CustomWin\\SysWOW64\\bash.exe",
      "\\\\?\\D:\\CustomWin\\System32\\bash.exe",
      "//?/D:/CustomWin/System32/bash.exe",
      "\\\\?\\C:\\Windows\\Sysnative\\bash.exe",
      "\\\\?\\C:\\Users\\张三\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
    ]) {
      assert.equal(isWslBashPath(wslPath, { SystemRoot: "D:\\CustomWin" }), true, wslPath);
    }
    assert.equal(isWslBashPath("\\\\?\\D:\\WinOS\\System32\\bash.exe", { SystemRoot: "D:\\WinOS" }), true);
    assert.equal(isWslBashPath("C:\\Program Files\\Git\\bin\\bash.exe", { SystemRoot: "C:\\Windows" }), false);
    assert.equal(isWslBashPath("C:\\用户\\张三\\Git\\bin\\bash.exe", { SystemRoot: "C:\\Windows" }), false);

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "darwin",
        env: { ProgramFiles: "C:\\Program Files" },
        isFile: () => true,
      }),
      undefined,
    );

    const unicodeExplicit = "C:\\用户\\张三\\Git\\bin\\bash.exe";
    const unicodeGit = "C:\\用户\\张三\\Git\\cmd\\git.exe";
    const pf = "C:\\Program Files\\Git\\bin\\bash.exe";
    const pfGit = "C:\\Program Files\\Git\\cmd\\git.exe";
    const pf86 = "C:\\Program Files (x86)\\Git\\bin\\bash.exe";
    const pf86Git = "C:\\Program Files (x86)\\Git\\cmd\\git.exe";
    const localApp = "C:\\Users\\张三\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    const localAppGit = "C:\\Users\\张三\\AppData\\Local\\Programs\\Git\\cmd\\git.exe";
    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          XTWORK_WINDOWS_BASH_PATH: unicodeExplicit,
          ProgramFiles: "C:\\Program Files",
          SystemRoot: "C:\\Windows",
        },
        isFile: makeFs([unicodeExplicit, unicodeGit, pf, pfGit]),
      }),
      unicodeExplicit,
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          XTWORK_WINDOWS_BASH_PATH: "\\\\?\\C:\\Program Files\\Git\\bin\\bash.exe",
          SystemRoot: "C:\\Windows",
        },
        isFile: makeFs([pf, pfGit]),
      }),
      pf,
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          XTWORK_WINDOWS_BASH_PATH: "C:\\Windows\\System32\\bash.exe",
          ProgramFiles: "C:\\Program Files",
          SystemRoot: "C:\\Windows",
        },
        isFile: makeFs(["C:\\Windows\\System32\\bash.exe", pf, pfGit]),
      }),
      pf,
    );

    const standardEnv = {
      ProgramFiles: "C:\\Program Files",
      "ProgramFiles(x86)": "C:\\Program Files (x86)",
      LocalAppData: "C:\\Users\\张三\\AppData\\Local",
      SystemRoot: "C:\\Windows",
    };
    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: standardEnv,
        isFile: makeFs([pf, pfGit, pf86, pf86Git, localApp, localAppGit]),
      }),
      pf,
    );
    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: standardEnv,
        isFile: makeFs([pf86, pf86Git, localApp, localAppGit]),
      }),
      pf86,
    );
    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: standardEnv,
        isFile: makeFs([localApp, localAppGit]),
      }),
      localApp,
    );

    for (const subdir of ["cmd", "bin", "mingw64\\bin", "ucrt64\\bin", "clangarm64\\bin", "mingw32\\bin"]) {
      const rootDir = "D:\\工具 目录\\Git";
      const gitDir = `${rootDir}\\${subdir}`;
      const expectedBash = `${rootDir}\\bin\\bash.exe`;
      assert.equal(
        resolveWindowsGitBashPath({
          platform: "win32",
          env: {
            SystemRoot: "C:\\Windows",
            PATH: `C:\\Windows\\System32;${gitDir}`,
          },
          isFile: makeFs([
            "C:\\Windows\\System32\\bash.exe",
            `${gitDir}\\git.exe`,
            `${rootDir}\\cmd\\git.exe`,
            expectedBash,
          ]),
        }),
        expectedBash,
        subdir,
      );
    }

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          SystemRoot: "C:\\Windows",
          XTWORK_WINDOWS_BASH_PATH: "D:\\GitPortable\\bin\\bash.exe",
        },
        isFile: makeFs(["D:\\GitPortable\\bin\\bash.exe", "D:\\GitPortable\\git-bash.exe"]),
      }),
      "D:\\GitPortable\\bin\\bash.exe",
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          SystemRoot: "D:\\WinOS",
          PATH: "D:\\WinOS\\System32;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps;D:\\PortableGit\\usr\\bin",
        },
        isFile: makeFs([
          "D:\\WinOS\\System32\\bash.exe",
          "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
          "D:\\PortableGit\\usr\\bin\\bash.exe",
          "D:\\PortableGit\\bin\\bash.exe",
          "D:\\PortableGit\\cmd\\git.exe",
        ]),
      }),
      "D:\\PortableGit\\bin\\bash.exe",
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          SystemRoot: "D:\\WinOS",
          XTWORK_WINDOWS_BASH_PATH: "D:\\PortableGit\\usr\\bin\\bash.exe",
        },
        isFile: makeFs([
          "D:\\PortableGit\\usr\\bin\\bash.exe",
          "D:\\PortableGit\\cmd\\git.exe",
        ]),
      }),
      "D:\\PortableGit\\usr\\bin\\bash.exe",
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: {
          SystemRoot: "C:\\Windows",
          PATH: "C:\\Windows\\System32;C:\\Windows\\Sysnative;C:\\Windows\\SysWOW64;C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps",
        },
        isFile: makeFs([
          "C:\\Windows\\System32\\bash.exe",
          "C:\\Windows\\Sysnative\\bash.exe",
          "C:\\Windows\\SysWOW64\\bash.exe",
          "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
        ]),
      }),
      undefined,
    );

    assert.equal(
      resolveWindowsGitBashPath({
        platform: "win32",
        env: { SystemRoot: "C:\\Windows" },
        isFile: makeFs(["E:\\Dev\\Git\\bin\\bash.exe", "E:\\Dev\\Git\\cmd\\git.exe"]),
        readRegistryInstallPath: () => "E:\\Dev\\Git",
      }),
      "E:\\Dev\\Git\\bin\\bash.exe",
    );
  });

  it("rejects extended-prefix WSL, UNC, device, relative, non-bash.exe, MSYS2, and non-PE candidates with PowerShell fallback", () => {
    const probed: string[] = [];
    const trackingFs = (files: readonly string[]) => {
      const normalized = new Set(files.map((entry) => entry.toLowerCase()));
      return (filePath: string) => {
        probed.push(filePath);
        return normalized.has(filePath.toLowerCase());
      };
    };

    const invalidExplicitPaths = [
      "\\\\?\\D:\\WinOS\\System32\\bash.exe",
      "//?/D:/WinOS/System32/bash.exe",
      "\\\\server\\share\\Git\\bin\\bash.exe",
      "//server/share/Git/bin/bash.exe",
      "\\\\?\\UNC\\server\\share\\Git\\bin\\bash.exe",
      "\\\\.\\C:\\Program Files\\Git\\bin\\bash.exe",
      ".\\Git\\bin\\bash.exe",
      "Git\\bin\\bash.exe",
      "bash.exe",
      "\\Git\\bin\\bash.exe",
      "C:Git\\bin\\bash.exe",
      "C:\\Program Files\\Git\\bin\\bash.cmd",
      "C:\\Program Files\\Git\\bin\\bash.bat",
      "C:\\Program Files\\Git\\bin\\sh.exe",
      "C:\\Program Files\\Git\\bin\\bash",
      "C:\\msys64\\usr\\bin\\bash.exe",
      "C:\\Tools\\bash.exe",
      "C:\\Custom\\bin\\bash.exe",
    ];

    for (const candidate of invalidExplicitPaths) {
      probed.length = 0;
      const cfg = resolveBundledPiShellConfig("C:\\app\\runtime\\pi", "win32", {
        env: {
          SystemRoot: "D:\\WinOS",
          XTWORK_WINDOWS_BASH_PATH: candidate,
          PATH: "\\\\server\\share\\Git\\bin;.\\Git\\bin;C:\\msys64\\mingw64\\bin;C:\\msys64\\ucrt64\\bin;C:\\msys64\\usr\\bin",
        },
        isFile: trackingFs([
          candidate,
          "D:\\WinOS\\System32\\bash.exe",
          "D:\\WinOS\\cmd\\git.exe",
          "C:\\Program Files\\Git\\cmd\\git.exe",
          "C:\\msys64\\usr\\bin\\bash.exe",
          "C:\\msys64\\usr\\bin\\git.exe",
          "C:\\msys64\\mingw64\\bin\\git.exe",
          "C:\\msys64\\ucrt64\\bin\\git.exe",
          "C:\\msys64\\msys2.exe",
          "C:\\msys64\\msys2_shell.cmd",
          "C:\\Tools\\bash.exe",
          "C:\\Custom\\bin\\bash.exe",
        ]),
      });
      assert.deepEqual(
        cfg,
        { defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"] },
        candidate,
      );
      assert.equal("shellPath" in cfg, false, candidate);
      assert.equal(
        probed.some((p) => p.startsWith("\\\\") || p.startsWith("//")),
        false,
        `must not stat UNC/device path for ${candidate}`,
      );
    }

    const dir = mkdtempSync(join(tmpdir(), "xtwork-pe-check-"));
    try {
      const validPe = join(dir, "bash.exe");
      const twoByteMz = join(dir, "two-byte-mz.exe");
      const shortMz = join(dir, "short-mz.exe");
      const lowOffsetPe = join(dir, "low-offset.exe");
      const oobOffsetPe = join(dir, "oob-offset.exe");
      const badSignaturePe = join(dir, "bad-sig.exe");
      const fakeScript = join(dir, "fake.exe");
      const emptyFile = join(dir, "empty.exe");
      const subDir = join(dir, "subdir");

      const validBuf = Buffer.alloc(136, 0);
      validBuf[0] = 0x4d;
      validBuf[1] = 0x5a;
      validBuf.writeUInt32LE(0x80, 0x3c);
      validBuf[0x80] = 0x50;
      validBuf[0x81] = 0x45;
      validBuf[0x82] = 0x00;
      validBuf[0x83] = 0x00;

      const lowOffsetBuf = Buffer.alloc(128, 0);
      lowOffsetBuf[0] = 0x4d;
      lowOffsetBuf[1] = 0x5a;
      lowOffsetBuf.writeUInt32LE(0x20, 0x3c);
      lowOffsetBuf[0x20] = 0x50;
      lowOffsetBuf[0x21] = 0x45;

      const oobOffsetBuf = Buffer.alloc(128, 0);
      oobOffsetBuf[0] = 0x4d;
      oobOffsetBuf[1] = 0x5a;
      oobOffsetBuf.writeUInt32LE(0x400, 0x3c);

      const badSigBuf = Buffer.alloc(128, 0);
      badSigBuf[0] = 0x4d;
      badSigBuf[1] = 0x5a;
      badSigBuf.writeUInt32LE(0x40, 0x3c);
      badSigBuf[0x40] = 0x4e;
      badSigBuf[0x41] = 0x45;

      writeFileSync(validPe, validBuf);
      writeFileSync(twoByteMz, Buffer.from([0x4d, 0x5a]));
      writeFileSync(shortMz, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
      writeFileSync(lowOffsetPe, lowOffsetBuf);
      writeFileSync(oobOffsetPe, oobOffsetBuf);
      writeFileSync(badSignaturePe, badSigBuf);
      writeFileSync(fakeScript, "@echo off\r\necho fake\r\n");
      writeFileSync(emptyFile, "");
      mkdirSync(subDir);
      assert.equal(isWindowsPeFileSync(validPe), true);
      assert.equal(isWindowsPeFileSync(twoByteMz), false);
      assert.equal(isWindowsPeFileSync(shortMz), false);
      assert.equal(isWindowsPeFileSync(lowOffsetPe), false);
      assert.equal(isWindowsPeFileSync(oobOffsetPe), false);
      assert.equal(isWindowsPeFileSync(badSignaturePe), false);
      assert.equal(isWindowsPeFileSync(fakeScript), false);
      assert.equal(isWindowsPeFileSync(emptyFile), false);
      assert.equal(isWindowsPeFileSync(subDir), false);
      assert.equal(isWindowsPeFileSync(join(dir, "missing.exe")), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps only explicit compaction settings across startup, channel changes and rollback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-compaction-"));
    const path = join(dir, "runtime", "pi", "settings.json");
    const compaction = { enabled: false, reserveTokens: 0, modelOverrides: { "a/b": { keepRecentTokens: 400 } } };
    let failModels = false;
    try {
      mkdirSync(join(dir, "runtime", "pi"), { recursive: true });
      writeFileSync(path, JSON.stringify({ compaction, apiKey: "discard", transport: "old" }));
      const runtime = await startBundledPi("/bin/true", dir, {}, {
        skipBinaryAccessCheck: true,
        onBeforeCommitFile(file) {
          if (failModels && file === "models.json") throw new Error("catalog failed");
        },
      });
      try {
        const initial = JSON.parse(readFileSync(path, "utf8"));
        assert.deepEqual(initial.compaction, compaction);
        assert.equal(initial.apiKey, undefined);
        assert.equal(initial.transport, "sse");
        const edited = { reserveTokens: 11111, keepRecentTokens: 0 };
        writeFileSync(path, JSON.stringify({ compaction: edited }));
        await runtime.updateChannels([]);
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).compaction, edited);
        failModels = true;
        await assert.rejects(runtime.updateChannels([]), /catalog failed/);
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).compaction, edited);
        writeFileSync(path, '{"compaction":');
        await assert.rejects(runtime.updateChannels([]), SyntaxError);
        assert.equal(readFileSync(path, "utf8"), '{"compaction":');
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles settings.json with Git Bash shellPath when present and falls back to powershell without shellPath on windows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-winsettings-"));
    try {
      const piDir = join(dir, "pi");
      mkdirSync(piDir, { recursive: true });
      const binaryPath = join(piDir, "pi.cmd");
      writeFileSync(binaryPath, "@echo off\r\n");

      const fallbackDataDir = join(dir, "data-fallback");
      const fallbackRuntime = await startBundledPi(
        binaryPath,
        fallbackDataDir,
        { SystemRoot: "C:\\Windows" },
        {
          skipBinaryAccessCheck: true,
          platform: "win32",
          isFile: () => false,
        },
      );
      try {
        const settings = JSON.parse(
          readFileSync(join(fallbackRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(settings.defaultTools, [
          "read",
          "powershell",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
        assert.equal("shellPath" in settings, false);
      } finally {
        await fallbackRuntime.close();
      }

      const gitBashExe = "C:\\用户\\张三\\Git\\bin\\bash.exe";
      const gitCmdExe = "C:\\用户\\张三\\Git\\cmd\\git.exe";
      const gitBashDataDir = join(dir, "data-gitbash");
      const gitBashRuntime = await startBundledPi(
        binaryPath,
        gitBashDataDir,
        {
          SystemRoot: "C:\\Windows",
          XTWORK_WINDOWS_BASH_PATH: gitBashExe,
        },
        {
          skipBinaryAccessCheck: true,
          platform: "win32",
          isFile: (filePath) => {
            const lower = filePath.toLowerCase();
            return lower === gitBashExe.toLowerCase() || lower === gitCmdExe.toLowerCase();
          },
        },
      );
      try {
        const settings = JSON.parse(
          readFileSync(join(gitBashRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(settings.shellPath, gitBashExe);
        assert.equal(String(settings.shellPath).toLowerCase().endsWith(".exe"), true);
        assert.deepEqual(settings.defaultTools, [
          "read",
          "bash",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
      } finally {
        await gitBashRuntime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves explicit global Windows PowerShell settings across startup and updateChannels while smoothly upgrading legacy v0.2.3 defaults", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-win-explicit-ps-"));
    try {
      const piDir = join(dir, "pi");
      mkdirSync(piDir, { recursive: true });
      const binaryPath = join(piDir, "pi.cmd");
      writeFileSync(binaryPath, "@echo off\r\n");
      const gitBashExe = "C:\\Program Files\\Git\\bin\\bash.exe";
      const gitCmdExe = "C:\\Program Files\\Git\\cmd\\git.exe";
      const isGitFile = (filePath: string) => {
        const lower = filePath.toLowerCase();
        return lower === gitBashExe.toLowerCase() || lower === gitCmdExe.toLowerCase();
      };
      const gitEnv = {
        SystemRoot: "C:\\Windows",
        ProgramFiles: "C:\\Program Files",
      };

      const customPsDir = join(dir, "data-custom-ps");
      mkdirSync(join(customPsDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(customPsDir, "runtime", "pi", "settings.json"),
        JSON.stringify({ defaultTools: ["read", "powershell"] }),
      );
      const customPsRuntime = await startBundledPi(binaryPath, customPsDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(customPsRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(initial.defaultTools, ["read", "powershell"]);
        assert.equal("shellPath" in initial, false);
        await customPsRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(customPsRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(afterUpdate.defaultTools, ["read", "powershell"]);
        assert.equal("shellPath" in afterUpdate, false);
      } finally {
        await customPsRuntime.close();
      }

      const minusBashDir = join(dir, "data-minus-bash");
      mkdirSync(join(minusBashDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(minusBashDir, "runtime", "pi", "settings.json"),
        JSON.stringify({ defaultTools: ["-bash", "+powershell"] }),
      );
      const minusBashRuntime = await startBundledPi(binaryPath, minusBashDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(minusBashRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(initial.defaultTools, ["-bash", "+powershell"]);
        assert.equal("shellPath" in initial, false);
        await minusBashRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(minusBashRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(afterUpdate.defaultTools, ["-bash", "+powershell"]);
        assert.equal("shellPath" in afterUpdate, false);
      } finally {
        await minusBashRuntime.close();
      }

      const explicitShellDir = join(dir, "data-explicit-shell");
      mkdirSync(join(explicitShellDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(explicitShellDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"],
          shellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
        }),
      );
      const explicitShellRuntime = await startBundledPi(binaryPath, explicitShellDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(explicitShellRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(initial.defaultTools, [
          "read",
          "powershell",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
        assert.equal(initial.shellPath, "C:\\Program Files\\PowerShell\\7\\pwsh.exe");
      } finally {
        await explicitShellRuntime.close();
      }

      const shellPathOnlyDir = join(dir, "data-shell-path-only-pwsh");
      mkdirSync(join(shellPathOnlyDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(shellPathOnlyDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          shellPath: "D:\\Portable\\PowerShell\\pwsh.exe",
        }),
      );
      const shellPathOnlyRuntime = await startBundledPi(binaryPath, shellPathOnlyDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(shellPathOnlyRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(initial.shellPath, "D:\\Portable\\PowerShell\\pwsh.exe");
        assert.deepEqual(initial.defaultTools, [
          "read",
          "powershell",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
        await shellPathOnlyRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(shellPathOnlyRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(afterUpdate.shellPath, "D:\\Portable\\PowerShell\\pwsh.exe");
        assert.deepEqual(afterUpdate.defaultTools, [
          "read",
          "powershell",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
      } finally {
        await shellPathOnlyRuntime.close();
      }

      const customBashSubsetDir = join(dir, "data-custom-bash-subset");
      mkdirSync(join(customBashSubsetDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(customBashSubsetDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          defaultTools: ["read", "bash"],
        }),
      );
      const customBashSubsetRuntime = await startBundledPi(
        binaryPath,
        customBashSubsetDir,
        gitEnv,
        {
          skipBinaryAccessCheck: true,
          platform: "win32",
          isFile: isGitFile,
        },
      );
      try {
        const initial = JSON.parse(
          readFileSync(join(customBashSubsetRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(initial.defaultTools, ["read", "bash"]);
        await customBashSubsetRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(customBashSubsetRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(afterUpdate.defaultTools, ["read", "bash"]);
      } finally {
        await customBashSubsetRuntime.close();
      }

      const customModifierDir = join(dir, "data-custom-modifier-restrict");
      mkdirSync(join(customModifierDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(customModifierDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          defaultTools: ["-edit", "-write", "+powershell"],
        }),
      );
      const customModifierRuntime = await startBundledPi(binaryPath, customModifierDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(customModifierRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(initial.defaultTools, ["-edit", "-write", "+powershell"]);
        await customModifierRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(customModifierRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.deepEqual(afterUpdate.defaultTools, ["-edit", "-write", "+powershell"]);
      } finally {
        await customModifierRuntime.close();
      }

      const customBashPathDir = join(dir, "data-custom-bash-path");
      mkdirSync(join(customBashPathDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(customBashPathDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          shellPath: "D:\\Custom\\Git\\bin\\bash.exe",
        }),
      );
      const customBashPathRuntime = await startBundledPi(binaryPath, customBashPathDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const initial = JSON.parse(
          readFileSync(join(customBashPathRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(initial.shellPath, "D:\\Custom\\Git\\bin\\bash.exe");
        await customBashPathRuntime.updateChannels([]);
        const afterUpdate = JSON.parse(
          readFileSync(join(customBashPathRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(afterUpdate.shellPath, "D:\\Custom\\Git\\bin\\bash.exe");
      } finally {
        await customBashPathRuntime.close();
      }

      const legacyDir = join(dir, "data-legacy-v023");
      mkdirSync(join(legacyDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(legacyDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"],
          transport: "sse",
        }),
      );
      const legacyRuntime = await startBundledPi(binaryPath, legacyDir, gitEnv, {
        skipBinaryAccessCheck: true,
        platform: "win32",
        isFile: isGitFile,
      });
      try {
        const upgraded = JSON.parse(
          readFileSync(join(legacyRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(upgraded.shellPath, gitBashExe);
        assert.deepEqual(upgraded.defaultTools, [
          "read",
          "bash",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
      } finally {
        await legacyRuntime.close();
      }

      const legacyForcedPsDir = join(dir, "data-legacy-forced-ps");
      mkdirSync(join(legacyForcedPsDir, "runtime", "pi"), { recursive: true });
      writeFileSync(
        join(legacyForcedPsDir, "runtime", "pi", "settings.json"),
        JSON.stringify({
          defaultTools: ["read", "powershell", "edit", "write", "ls", "find", "grep"],
        }),
      );
      const legacyForcedPsRuntime = await startBundledPi(
        binaryPath,
        legacyForcedPsDir,
        { ...gitEnv, XTWORK_WINDOWS_SHELL: "powershell" },
        {
          skipBinaryAccessCheck: true,
          platform: "win32",
          isFile: isGitFile,
        },
      );
      try {
        const kept = JSON.parse(
          readFileSync(join(legacyForcedPsRuntime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal("shellPath" in kept, false);
        assert.deepEqual(kept.defaultTools, [
          "read",
          "powershell",
          "edit",
          "write",
          "ls",
          "find",
          "grep",
        ]);
      } finally {
        await legacyForcedPsRuntime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compiles settings.json with the pi-shell path and read-only dir tool modifiers on posix", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-posixsettings-"));
    try {
      const piDir = join(dir, "pi");
      mkdirSync(piDir, { recursive: true });
      const binaryPath = join(piDir, "pi");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      const dataDir = join(dir, "data");
      const runtime = await startBundledPi(binaryPath, dataDir, {}, {
        skipBinaryAccessCheck: true,
        platform: process.platform === "win32" ? "linux" : process.platform,
      });
      try {
        const settings = JSON.parse(
          readFileSync(join(runtime.agentDir, "settings.json"), "utf8"),
        ) as Record<string, unknown>;
        assert.equal(settings.shellPath, posix.join(piDir, "pi-shell"));
        assert.deepEqual(settings.defaultTools, ["+ls", "+find", "+grep"]);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("injects quoted --system-prompt and --skill active-skills paths with spaces, seeds bundled skills once, and disables global discovery", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-prompt-"));
    try {
      const piDir = join(dir, "小瞳 Work v2.app", "Contents", "Resources", "runtime", "pi");
      const binaryPath = join(piDir, process.platform === "win32" ? "pi.cmd" : "pi");
      const shellPath = join(piDir, process.platform === "win32" ? "pi-shell.cmd" : "pi-shell");
      const systemPromptPath = join(piDir, "system-prompt.md");
      const skillsDir = join(piDir, "skills");
      const coachSkillDir = join(skillsDir, "xiaotong-coach");
      const ignoredDir = join(skillsDir, "not-a-skill");
      mkdirSync(coachSkillDir, { recursive: true });
      mkdirSync(ignoredDir, { recursive: true });
      writeFileSync(join(coachSkillDir, "SKILL.md"), "---\nname: xiaotong-coach\ndescription: Coach skill\n---\nBody\n");
      writeFileSync(join(ignoredDir, "README.md"), "ignored");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      writeFileSync(shellPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binaryPath, 0o755);
      chmodSync(shellPath, 0o755);
      writeFileSync(systemPromptPath, "# 小瞳 Agent\n");

      const dataDir = join(dir, "data dir");
      const runtime = await startBundledPi(binaryPath, dataDir, {});
      try {
        const expectedActiveDir = join(runtime.agentDir, "active-skills");
        const escapeQuoted = (value: string) =>
          value
            .replaceAll("\\", "\\\\")
            .replaceAll('"', '\\"')
            .replaceAll("$", "\\$")
            .replaceAll("`", "\\`");
        assert.equal(runtime.bundledSkillsDir, skillsDir);
        assert.equal(runtime.activeSkillsDir, expectedActiveDir);
        assert.match(runtime.config.launchArgs, /--no-skills\b/);
        assert.equal(runtime.config.launchArgs.includes("--append-system-prompt"), false);
        assert.equal(
          runtime.config.launchArgs.includes(`--skill "${escapeQuoted(expectedActiveDir)}"`),
          true,
        );
        assert.equal(
          runtime.config.launchArgs.includes(`--system-prompt "${escapeQuoted(systemPromptPath)}"`),
          true,
        );
        const seededEntries = readdirSync(expectedActiveDir);
        assert.deepEqual(seededEntries, ["xiaotong-coach"]);
        assert.equal(lstatSync(join(expectedActiveDir, "xiaotong-coach")).isSymbolicLink(), true);
        assert.match(
          readFileSync(join(expectedActiveDir, "xiaotong-coach", "SKILL.md"), "utf8"),
          /name: xiaotong-coach/,
        );
        assert.equal(existsSync(join(expectedActiveDir, "not-a-skill")), false);
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves reconciled active-skills directory when skills/config.json already exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-reconciled-"));
    try {
      const piDir = join(dir, "pi");
      const binaryPath = join(piDir, process.platform === "win32" ? "pi.cmd" : "pi");
      const shellPath = join(piDir, process.platform === "win32" ? "pi-shell.cmd" : "pi-shell");
      const skillsDir = join(piDir, "skills");
      const bundledSkillDir = join(skillsDir, "pdf");
      const customSkillDir = join(dir, "custom-skill");
      mkdirSync(bundledSkillDir, { recursive: true });
      mkdirSync(customSkillDir, { recursive: true });
      writeFileSync(join(bundledSkillDir, "SKILL.md"), "---\nname: pdf\ndescription: PDF\n---\n");
      writeFileSync(join(customSkillDir, "SKILL.md"), "---\nname: custom\ndescription: Custom\n---\n");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      writeFileSync(shellPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binaryPath, 0o755);
      chmodSync(shellPath, 0o755);

      const dataDir = join(dir, "data");
      const skillsConfigDir = join(dataDir, "skills");
      const activeSkillsDir = join(dataDir, "runtime", "pi", "active-skills");
      mkdirSync(skillsConfigDir, { recursive: true });
      mkdirSync(activeSkillsDir, { recursive: true });
      writeFileSync(join(skillsConfigDir, "config.json"), JSON.stringify({ version: 1, disabledSkillIds: ["bundled:pdf"] }));

      const emptyRuntime = await startBundledPi(binaryPath, dataDir, {});
      try {
        assert.deepEqual(readdirSync(emptyRuntime.activeSkillsDir), []);
      } finally {
        await emptyRuntime.close();
      }

      symlinkSync(customSkillDir, join(activeSkillsDir, "custom"), process.platform === "win32" ? "junction" : "dir");
      const reconciledRuntime = await startBundledPi(binaryPath, dataDir, {});
      try {
        assert.deepEqual(readdirSync(reconciledRuntime.activeSkillsDir), ["custom"]);
        assert.equal(existsSync(join(reconciledRuntime.activeSkillsDir, "pdf")), false);
      } finally {
        await reconciledRuntime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces a symlinked active-skills root without writing into or deleting external target files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-symlink-root-"));
    try {
      const piDir = join(dir, "pi");
      const binaryPath = join(piDir, process.platform === "win32" ? "pi.cmd" : "pi");
      const shellPath = join(piDir, process.platform === "win32" ? "pi-shell.cmd" : "pi-shell");
      const skillsDir = join(piDir, "skills");
      const bundledSkillDir = join(skillsDir, "xiaotong-coach");
      const externalTargetDir = join(dir, "external-target");
      mkdirSync(bundledSkillDir, { recursive: true });
      mkdirSync(externalTargetDir, { recursive: true });
      writeFileSync(join(bundledSkillDir, "SKILL.md"), "---\nname: xiaotong-coach\ndescription: Coach\n---\n");
      writeFileSync(join(externalTargetDir, "keep.txt"), "external-intact");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      writeFileSync(shellPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binaryPath, 0o755);
      chmodSync(shellPath, 0o755);

      const dataDir = join(dir, "data");
      const agentDir = join(dataDir, "runtime", "pi");
      mkdirSync(agentDir, { recursive: true });
      symlinkSync(
        externalTargetDir,
        join(agentDir, "active-skills"),
        process.platform === "win32" ? "junction" : "dir",
      );

      const runtime = await startBundledPi(binaryPath, dataDir, {});
      try {
        const activeStats = lstatSync(runtime.activeSkillsDir);
        assert.equal(activeStats.isSymbolicLink(), false);
        assert.equal(activeStats.isDirectory(), true);
        assert.deepEqual(readdirSync(runtime.activeSkillsDir), ["xiaotong-coach"]);
        assert.deepEqual(readdirSync(externalTargetDir), ["keep.txt"]);
        assert.equal(readFileSync(join(externalTargetDir, "keep.txt"), "utf8"), "external-intact");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves XTWORK_READONLY_WORK_THREAD through runtime/pi/launch.mjs while stripping disallowed env vars", async () => {
    const { spawnSync } = await import("node:child_process");
    const { cpSync } = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "xtwork-pi-launch-env-"));
    try {
      const piDir = join(dir, "pi");
      const stubCliDir = join(piDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle");
      mkdirSync(stubCliDir, { recursive: true });
      cpSync(new URL("./pi/launch.mjs", import.meta.url), join(piDir, "launch.mjs"));
      cpSync(new URL("./pi/launch-env.mjs", import.meta.url), join(piDir, "launch-env.mjs"));
      writeFileSync(
        join(stubCliDir, "cli.js"),
        'console.log(JSON.stringify({ ro: process.env.XTWORK_READONLY_WORK_THREAD ?? null, bundledNode: process.env.XTWORK_BUNDLED_NODE_BIN ?? null, leaked: process.env.OPENAI_API_KEY ?? null, tid: process.env.T3CODE_THREAD_ID ?? null }));\n',
      );
      const res = spawnSync(process.execPath, [join(piDir, "launch.mjs")], {
        encoding: "utf8",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          XTWORK_READONLY_WORK_THREAD: "1",
          XTWORK_BUNDLED_NODE_BIN: join(dir, "node", "bin"),
          T3CODE_THREAD_ID: "xtwork-work-ro-1",
          OPENAI_API_KEY: "sk-must-not-leak",
        },
      });
      assert.equal(res.status, 0, res.stderr);
      const parsed = JSON.parse(res.stdout.trim()) as {
        readonly ro: string | null;
        readonly bundledNode: string | null;
        readonly leaked: string | null;
        readonly tid: string | null;
      };
      assert.equal(parsed.ro, "1");
      assert.equal(parsed.bundledNode, join(dir, "node", "bin"));
      assert.equal(parsed.tid, "xtwork-work-ro-1");
      assert.equal(parsed.leaked, null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves reconciled active-skills directory when skills/config.json already exists", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-reconciled-"));
    try {
      const piDir = join(dir, "pi");
      const binaryPath = join(piDir, process.platform === "win32" ? "pi.cmd" : "pi");
      const shellPath = join(piDir, process.platform === "win32" ? "pi-shell.cmd" : "pi-shell");
      const skillsDir = join(piDir, "skills");
      const bundledSkillDir = join(skillsDir, "pdf");
      const customSkillDir = join(dir, "custom-skill");
      mkdirSync(bundledSkillDir, { recursive: true });
      mkdirSync(customSkillDir, { recursive: true });
      writeFileSync(join(bundledSkillDir, "SKILL.md"), "---\nname: pdf\ndescription: PDF\n---\n");
      writeFileSync(join(customSkillDir, "SKILL.md"), "---\nname: custom\ndescription: Custom\n---\n");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      writeFileSync(shellPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binaryPath, 0o755);
      chmodSync(shellPath, 0o755);

      const dataDir = join(dir, "data");
      const skillsConfigDir = join(dataDir, "skills");
      const activeSkillsDir = join(dataDir, "runtime", "pi", "active-skills");
      mkdirSync(skillsConfigDir, { recursive: true });
      mkdirSync(activeSkillsDir, { recursive: true });
      writeFileSync(join(skillsConfigDir, "config.json"), JSON.stringify({ version: 1, disabledSkillIds: ["bundled:pdf"] }));

      const emptyRuntime = await startBundledPi(binaryPath, dataDir, {});
      try {
        assert.deepEqual(readdirSync(emptyRuntime.activeSkillsDir), []);
      } finally {
        await emptyRuntime.close();
      }

      symlinkSync(customSkillDir, join(activeSkillsDir, "custom"), process.platform === "win32" ? "junction" : "dir");
      const reconciledRuntime = await startBundledPi(binaryPath, dataDir, {});
      try {
        assert.deepEqual(readdirSync(reconciledRuntime.activeSkillsDir), ["custom"]);
        assert.equal(existsSync(join(reconciledRuntime.activeSkillsDir, "pdf")), false);
      } finally {
        await reconciledRuntime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces a symlinked active-skills root without writing into or deleting external target files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-gw-symlink-root-"));
    try {
      const piDir = join(dir, "pi");
      const binaryPath = join(piDir, process.platform === "win32" ? "pi.cmd" : "pi");
      const shellPath = join(piDir, process.platform === "win32" ? "pi-shell.cmd" : "pi-shell");
      const skillsDir = join(piDir, "skills");
      const bundledSkillDir = join(skillsDir, "xiaotong-coach");
      const externalTargetDir = join(dir, "external-target");
      mkdirSync(bundledSkillDir, { recursive: true });
      mkdirSync(externalTargetDir, { recursive: true });
      writeFileSync(join(bundledSkillDir, "SKILL.md"), "---\nname: xiaotong-coach\ndescription: Coach\n---\n");
      writeFileSync(join(externalTargetDir, "keep.txt"), "external-intact");
      writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
      writeFileSync(shellPath, "#!/bin/sh\nexit 0\n");
      chmodSync(binaryPath, 0o755);
      chmodSync(shellPath, 0o755);

      const dataDir = join(dir, "data");
      const agentDir = join(dataDir, "runtime", "pi");
      mkdirSync(agentDir, { recursive: true });
      symlinkSync(
        externalTargetDir,
        join(agentDir, "active-skills"),
        process.platform === "win32" ? "junction" : "dir",
      );

      const runtime = await startBundledPi(binaryPath, dataDir, {});
      try {
        const activeStats = lstatSync(runtime.activeSkillsDir);
        assert.equal(activeStats.isSymbolicLink(), false);
        assert.equal(activeStats.isDirectory(), true);
        assert.deepEqual(readdirSync(runtime.activeSkillsDir), ["xiaotong-coach"]);
        assert.deepEqual(readdirSync(externalTargetDir), ["keep.txt"]);
        assert.equal(readFileSync(join(externalTargetDir, "keep.txt"), "utf8"), "external-intact");
      } finally {
        await runtime.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves XTWORK_BUNDLED_NODE_BIN while scrubbing sensitive variables in launch.mjs", () => {
    const posixEnv: Record<string, string | undefined> = {
      PATH: "/usr/bin:/app/Resources/node/bin",
      HOME: "/Users/tester",
      LC_ALL: "zh_CN.UTF-8",
      XTWORK_BUNDLED_NODE_BIN: "/Applications/小瞳 Work.app/Contents/Resources/node/bin",
      XTWORK_MODEL_GATEWAY_TOKEN: "gw-token",
      T3_MCP_URL: "http://127.0.0.1:4321/mcp",
      T3_MCP_BEARER_TOKEN: "mcp-token",
      OPENAI_API_KEY: "sk-leaked",
      ANTHROPIC_API_KEY: "sk-ant-leaked",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      XTWORK_MODEL_UPSTREAM_KEY_FILE: "/tmp/upstream.key",
    };
    filterLaunchEnvironment(posixEnv, "darwin");
    assert.equal(
      posixEnv.XTWORK_BUNDLED_NODE_BIN,
      "/Applications/小瞳 Work.app/Contents/Resources/node/bin",
    );
    assert.equal(posixEnv.PATH, "/usr/bin:/app/Resources/node/bin");
    assert.equal(posixEnv.LC_ALL, "zh_CN.UTF-8");
    assert.equal(posixEnv.XTWORK_MODEL_GATEWAY_TOKEN, "gw-token");
    assert.equal("OPENAI_API_KEY" in posixEnv, false);
    assert.equal("ANTHROPIC_API_KEY" in posixEnv, false);
    assert.equal("AWS_SECRET_ACCESS_KEY" in posixEnv, false);
    assert.equal("XTWORK_MODEL_UPSTREAM_KEY_FILE" in posixEnv, false);

    const winEnv: Record<string, string | undefined> = {
      Path: "C:\\Windows\\System32;C:\\Program Files\\小瞳 Work\\resources\\node\\bin",
      SystemRoot: "C:\\Windows",
      Xtwork_Bundled_Node_Bin: "C:\\Program Files\\小瞳 Work\\resources\\node\\bin",
      PSModulePath: "C:\\Program Files\\WindowsPowerShell\\Modules",
      pythonutf8: "0",
      MSYS_NO_PATHCONV: "1",
      msys2_arg_conv_excl: "*",
      xtwork_windows_shell: "git-bash",
      XTWORK_WINDOWS_BASH_PATH: "C:\\用户\\张三\\Git\\bin\\bash.exe",
      GH_TOKEN: "ghp-leaked",
      OPENAI_API_KEY: "sk-win-leaked",
    };
    filterLaunchEnvironment(winEnv, "win32");
    assert.equal(
      winEnv.Xtwork_Bundled_Node_Bin,
      "C:\\Program Files\\小瞳 Work\\resources\\node\\bin",
    );
    assert.equal(winEnv.Path, "C:\\Windows\\System32;C:\\Program Files\\小瞳 Work\\resources\\node\\bin");
    assert.equal(winEnv.SystemRoot, "C:\\Windows");
    assert.equal(winEnv.PSModulePath, "C:\\Program Files\\WindowsPowerShell\\Modules");
    assert.equal(winEnv.pythonutf8, "0");
    assert.equal(winEnv.MSYS_NO_PATHCONV, "1");
    assert.equal(winEnv.msys2_arg_conv_excl, "*");
    assert.equal(winEnv.xtwork_windows_shell, "git-bash");
    assert.equal(winEnv.XTWORK_WINDOWS_BASH_PATH, "C:\\用户\\张三\\Git\\bin\\bash.exe");
    assert.equal("GH_TOKEN" in winEnv, false);
    assert.equal("OPENAI_API_KEY" in winEnv, false);
  });

  it("unconditionally forces OPEN_ARTIFACTS_PLUGIN to off for on, arbitrary, and undefined inputs", () => {
    for (const platform of ["darwin", "linux", "win32"]) {
      const fromOn: Record<string, string | undefined> = { PATH: "/usr/bin", OPEN_ARTIFACTS_PLUGIN: "on" };
      filterLaunchEnvironment(fromOn, platform);
      assert.equal(fromOn.OPEN_ARTIFACTS_PLUGIN, "off");

      const fromArbitrary: Record<string, string | undefined> = {
        PATH: "/usr/bin",
        OPEN_ARTIFACTS_PLUGIN: "custom-enabled",
      };
      filterLaunchEnvironment(fromArbitrary, platform);
      assert.equal(fromArbitrary.OPEN_ARTIFACTS_PLUGIN, "off");

      const fromUndefined: Record<string, string | undefined> = { PATH: "/usr/bin" };
      filterLaunchEnvironment(fromUndefined, platform);
      assert.equal(fromUndefined.OPEN_ARTIFACTS_PLUGIN, "off");
    }

    const winMixedCase: Record<string, string | undefined> = {
      Path: "C:\\Windows\\System32",
      open_artifacts_plugin: "on",
    };
    filterLaunchEnvironment(winMixedCase, "win32");
    assert.equal(winMixedCase.OPEN_ARTIFACTS_PLUGIN, "off");
    assert.equal("open_artifacts_plugin" in winMixedCase, false);
  });
});
