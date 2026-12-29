import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { it, type TestContext } from "node:test";
import { XtworkPluginHost } from "../overlay/files/apps/server/src/mcp/XtworkPluginHost.ts";
import { ChannelManager } from "./channelManager.ts";
import { startBundledPi } from "./gateway.ts";
import { createPluginBroker, publicLookup } from "./pluginBroker.ts";
import { memorySecrets } from "./secretStore.ts";

function mockHttps(
  t: TestContext,
  respond: (url: URL, options: https.RequestOptions, data?: string) => [number, unknown],
) {
  return t.mock.method(
    https,
    "request",
    (url: URL, options: https.RequestOptions, callback: (res: Readable) => void) => {
      assert.equal(options.lookup, publicLookup);
      assert.equal(options.agent, false);
      assert.equal(options.rejectUnauthorized, true);
      return Object.assign(new EventEmitter(), {
        end(data?: string) {
          const [statusCode, body] = respond(url, options, data);
          const contents = typeof body === "string" ? body : JSON.stringify(body);
          callback(
            Object.assign(Readable.from([Buffer.from(contents)], { objectMode: false }), {
              statusCode,
              headers: { "content-type": "application/json" },
            }),
          );
        },
      });
    },
  );
}

it("pins only public DNS answers and refuses mixed, mapped and non-routable addresses", async (t) => {
  let addresses = ["93.184.216.34"];
  const dnsCall = t.mock.method(dns, "lookup", (_host, options, callback) => {
    assert.equal(options.all, true);
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    );
  });
  const lookup = (all: boolean) =>
    new Promise((resolve, reject) =>
      publicLookup("auth.example.com", { all }, (error, value) =>
        error ? reject(error) : resolve(value),
      ),
    );
  assert.equal(await lookup(false), addresses[0]);
  assert.equal(dnsCall.mock.callCount(), 1);
  assert.deepEqual(await lookup(true), [{ address: addresses[0], family: 4 }]);
  for (const ip of [
    "127.0.0.1",
    "10.1.0.2",
    "100.64.0.1",
    "169.254.169.254",
    "::1",
    "fd00::2",
    "::ffff:127.0.0.1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
  ]) {
    addresses = ["93.184.216.34", ip];
    await assert.rejects(lookup(true), /destination_denied/);
  }
});

it("bounds HTTP input and responses without forwarding redirects, headers or errors", async (t) => {
  const origin = "https://auth.example.com";
  const transport = mockHttps(t, (url) => {
    if (url.pathname === "/redirect") return [302, {}];
    if (url.pathname === "/large") return [200, "a".repeat(128 * 1024 + 1)];
    throw new Error("secret service error");
  });
  const broker = createPluginBroker({
    upsertPluginChannel: async () => {
      throw new Error("secret keychain error");
    },
  });
  const call = (input: object) =>
    broker(
      {
        operation: "http.request",
        pluginId: "demo",
        origins: [origin],
        input,
      },
      AbortSignal.timeout(2000),
    );
  for (const url of [
    "http://auth.example.com",
    origin + ".evil.org",
    origin + ":8080/",
    origin + ":443/",
    origin + "@example.org",
    origin + "/?token=hidden",
    "https://127.0.0.1",
  ]) {
    assert.deepEqual(await call({ url }), { failure: "destination_denied" });
  }
  for (const input of [
    { method: "PUT" },
    { headers: { host: "evil" } },
    { bearer: "a\r\nb" },
    { method: "POST", body: "a".repeat(65536) },
  ]) {
    assert.deepEqual(await call({ url: origin, ...input }), { failure: "invalid_request" });
  }
  const cancelled = await broker(
    {
      operation: "http.request",
      origins: [origin],
      pluginId: "demo",
      input: { url: origin },
    },
    AbortSignal.abort(),
  );
  assert.deepEqual(cancelled, { failure: "http_timeout" });
  assert.equal(transport.mock.callCount(), 0);
  assert.deepEqual(await call({ url: origin + "/redirect" }), { failure: "http_failed" });
  assert.deepEqual(await call({ url: origin + "/large" }), { failure: "response_too_large" });
  assert.deepEqual(await call({ url: origin }), { failure: "http_failed" });
  assert.equal(transport.mock.callCount(), 3);
  const write = (input: object) =>
    broker(
      {
        operation: "channels.upsert",
        pluginId: "demo",
        channel: { baseUrl: "https://models.example.com/v1", models: ["chat-1"] },
        input,
      },
      AbortSignal.timeout(2000),
    );
  assert.deepEqual(await write({ apiKey: "test", channelId: "victim" }), {
    failure: "invalid_request",
  });
  assert.deepEqual(await write({ apiKey: "test" }), { failure: "channel_failed" });
});

it("drives the provider example through a real worker, private stdio, model gateway and reminder", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "xtwork-provider-"));
  const executable = join(dir, process.platform === "win32" ? "plugin-host.exe" : "plugin-host");
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync("go", ["build", "-o", executable, "."], {
    cwd: resolve(import.meta.dirname, "../plugin-host"),
  });
  const secretStore = memorySecrets();
  const gateway = await startBundledPi(
    process.execPath,
    dir,
    {},
    { secretStore, skipBinaryAccessCheck: true },
  );
  const manager = new ChannelManager({
    dataDir: dir,
    secretStore,
    gateway,
    fence: gateway.fence,
    oauthManager: gateway.oauthManager,
  });
  const dataDir = join(dir, "plugins");
  const host = new XtworkPluginHost({
    executable,
    dataDir,
    pluginsDir: resolve(import.meta.dirname, "../docs/examples"),
    disabled: "",
    broker: createPluginBroker(manager),
  });
  const provider = "xtwork-provider";
  const signal = AbortSignal.timeout(18_000);
  const login = "https://login.example.com/qr?state=demo";
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const session = "short-lived-test-session";
  const key = "test-model-secret";
  let polls = 0;
  const events: unknown[] = [];
  const notified = Promise.withResolvers<void>();
  host.onEvent((event, payload) => {
    events.push({ event, payload });
    if (event === "server.notify") notified.resolve();
  });
  mockHttps(t, (url, options, data) => {
    const authorization = new Headers(options.headers as Record<string, string>).get(
      "authorization",
    );
    switch (url.pathname) {
      case "/attempt":
        assert.equal(options.method, "POST");
        return [200, { attemptId: "one", authorizationUrl: login }];
      case "/poll":
        assert.deepEqual(JSON.parse(data!), { attemptId: "one", waitSeconds: 20 });
        return ++polls === 1 ? [202, {}] : [200, { sessionToken: session }];
      case "/exchange":
        assert.equal(authorization, "Bearer " + session);
        return [200, { apiKey: key, expiresAt, other: session }];
      case "/me":
        assert.equal(authorization, "Bearer " + session);
        return [200, { displayName: "Example", session }];
      case "/v1/models":
        assert.equal(options.method, "GET");
        assert.equal(authorization, "Bearer " + key);
        return [200, { data: [{ id: "chat-1" }] }];
      case "/v1/chat/completions":
        assert.equal(url.hostname, "models.example.com");
        assert.equal(authorization, "Bearer " + key);
        return [200, { id: "model-reply" }];
      default:
        throw new Error("Unexpected endpoint");
    }
  });
  try {
    await manager.initialize();
    const consent = async (pluginId: string) => {
      const snapshot = (await host.listPlugins(signal)).find((item) => item.pluginId === pluginId);
      assert.equal(snapshot?.enabled, false);
      assert.ok(snapshot?.permissionKey);
      await host.setPluginEnabled(pluginId, true, true, signal, snapshot.permissionKey);
    };
    await consent(provider);
    const view = (method: string) => host.callView({ pluginId: provider, method }, {}, signal);
    assert.deepEqual(await view("attempt"), { url: login });
    assert.deepEqual(await view("poll"), { ready: false });
    assert.deepEqual(await view("poll"), { ready: true });
    const channelId = "plugin-" + provider;
    assert.deepEqual(await view("configure"), { channelId, expiresAt });
    assert.equal(await secretStore.get("channel:" + channelId), key);
    assert.equal(manager.getState().enabledModelCount, 1);
    const probe = await manager.testChannel(channelId);
    assert.equal(probe.success, true, probe.message);
    const models = await manager.fetchChannelModels({
      provider: "custom",
      channelId,
      baseUrl: "https://models.example.com/v1",
    });
    assert.deepEqual(
      models.models.map(({ id }) => id),
      ["chat-1"],
    );
    const completion = await fetch(
      `http://127.0.0.1:${gateway.port}/c/${channelId}/openai-completions/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + gateway.gatewayToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "chat-1", messages: [] }),
        signal,
      },
    );
    assert.deepEqual(await completion.json(), { id: "model-reply" });
    const source = join(dir, "reports");
    await mkdir(join(source, "ui"), { recursive: true });
    await writeFile(
      join(source, "plugin.json"),
      JSON.stringify({
        id: "reports",
        api: 2,
        name: "Reports",
        description: "",
        version: "1.0.0",
        icon: "key",
        kind: "functional",
        worker: "worker.js",
        capabilities: ["services.call"],
        permissions: { uses: [{ pluginId: provider, method: "profile" }] },
        contributes: {
          views: [{ id: "main", title: "Main", placement: "sidebar", entry: "ui/main.html" }],
        },
      }),
    );
    await writeFile(
      join(source, "worker.js"),
      'export function onView() {return xtwork.services.call("xtwork-provider","profile",{})}',
    );
    await writeFile(join(source, "ui/main.html"), "<main></main>");
    await host.installPlugin(source, false, signal);
    await consent("reports");
    assert.deepEqual(await host.callView({ pluginId: "reports", method: "profile" }, {}, signal), {
      signedIn: true,
      displayName: "Example",
    });
    await Promise.race([
      notified.promise,
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
    ]);
    const files = [
      manager.channelsFilePath,
      join(gateway.agentDir, "models.json"),
      join(dataDir, "audit.jsonl"),
      join(dataDir, "registry.json"),
      join(dataDir, provider, "schedules.json"),
    ];
    for (const text of [
      JSON.stringify(events),
      JSON.stringify(manager.getState()),
      ...(await Promise.all(files.map((file) => readFile(file, "utf8")))),
    ]) {
      assert.ok(!text.includes(key) && !text.includes(session));
    }
  } finally {
    await host.close();
    await manager.close();
    await gateway.close();
  }
});
