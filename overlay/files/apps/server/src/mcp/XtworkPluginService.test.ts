import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { XtworkPluginApprovals } from "./XtworkPluginApprovals.ts";
import { PluginHostRpcError, type XtworkPluginHost } from "./XtworkPluginHost.ts";
import {
  makeXtworkPlugins,
  route,
  XtworkPluginEvents,
  XtworkPlugins,
} from "./XtworkPluginService.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeAuthLayer = (
  scopes: ReadonlyArray<AuthEnvironmentScope>,
  subject = "desktop-bootstrap",
  reject = false,
) =>
  Layer.mock(EnvironmentAuth.EnvironmentAuth, {
    authenticateHttpRequest: () =>
      reject
        ? Effect.fail(new EnvironmentAuth.ServerAuthMissingCredentialError({}))
        : Effect.succeed({
            sessionId: AuthSessionId.make("plugin-test"),
            subject,
            method: "bearer-access-token" as const,
            scopes,
          }),
  });

const makeHandler = (options: {
  readonly host?: Partial<XtworkPluginHost>;
  readonly approvals?: XtworkPluginApprovals;
  readonly events?: XtworkPluginEvents;
  readonly syncTools?: () => Effect.Effect<void>;
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject?: string;
  readonly rejectAuth?: boolean;
}) => {
  const plugins = makeXtworkPlugins({
    host: options.host as XtworkPluginHost | undefined,
    approvals: options.approvals,
    events: options.events,
    syncTools: options.syncTools,
  });
  return Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        route.pipe(
          Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
          Layer.provide(platformLayer),
          Layer.provideMerge(
            makeAuthLayer(
              options.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              options.subject ?? "desktop-bootstrap",
              options.rejectAuth ?? false,
            ),
          ),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );
};

it.effect("enforces bearer auth, scopes, and desktop-bootstrap subject on plugin routes", () =>
  Effect.gen(function* () {
    const unauthHandler = yield* makeHandler({ host: {}, rejectAuth: true });
    const noTokenRes = yield* Effect.promise(() =>
      unauthHandler.handler(new Request("http://t3.test/api/xtwork/plugins")),
    );
    expect(noTokenRes.status).toBe(401);

    const invalidTokenRes = yield* Effect.promise(() =>
      unauthHandler.handler(
        new Request("http://t3.test/api/xtwork/plugins", {
          headers: { authorization: "Bearer bad" },
        }),
      ),
    );
    expect(invalidTokenRes.status).toBe(401);

    const readOnlyHandler = yield* makeHandler({
      host: {},
      scopes: [AuthOrchestrationReadScope],
    });
    const forbiddenWrite = yield* Effect.promise(() =>
      readOnlyHandler.handler(
        new Request("http://t3.test/api/xtwork/plugins/todo/enable", {
          method: "POST",
          headers: { authorization: "Bearer ok", "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        }),
      ),
    );
    expect(forbiddenWrite.status).toBe(403);

    const nonDesktopHandler = yield* makeHandler({
      host: {},
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "cloud-connect",
    });
    const forbiddenSubject = yield* Effect.promise(() =>
      nonDesktopHandler.handler(
        new Request("http://t3.test/api/xtwork/plugins/todo/enable", {
          method: "POST",
          headers: { authorization: "Bearer ok", "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        }),
      ),
    );
    expect(forbiddenSubject.status).toBe(403);
  }).pipe(Effect.scoped),
);

it.effect("serves control-plane lifecycle, view assets with CSP, context resolve cap, and /api/xtwork/todo", () =>
  Effect.gen(function* () {
    let synced = 0;
    const approvals = new XtworkPluginApprovals();
    const events = new XtworkPluginEvents();
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const host: Partial<XtworkPluginHost> = {
      listPlugins: async () => {
        calls.push({ method: "listPlugins", args: [] });
        return [
          {
            pluginId: "obsidian",
            name: "Obsidian",
            version: "1.0.0",
            kind: "functional",
            source: "builtin",
            enabled: false,
            state: "stopped",
            capabilities: ["fs.folder", "context"],
            grantedCapabilities: [],
            pendingCapabilities: ["fs.folder", "context"],
            tools: [],
            view: true,
          },
        ];
      },
      setPluginEnabled: async (pluginId, enabled, approveCapabilities) => {
        calls.push({ method: "setPluginEnabled", args: [pluginId, enabled, approveCapabilities] });
        if (!approveCapabilities) {
          throw new PluginHostRpcError("Approve capabilities first", {
            code: "capabilities_changed",
            details: { pendingCapabilities: ["fs.folder"] },
          });
        }
        return {
          pluginId,
          name: "Obsidian",
          version: "1.0.0",
          kind: "functional",
          source: "builtin",
          enabled,
          state: "stopped",
          capabilities: ["fs.folder"],
          grantedCapabilities: ["fs.folder"],
          pendingCapabilities: [],
          tools: ["obsidian__read"],
          view: true,
        };
      },
      setPluginFolder: async (pluginId, folderPath) => ({
        pluginId,
        name: "Obsidian",
        version: "1.0.0",
        kind: "functional",
        source: "builtin",
        enabled: true,
        state: "running",
        capabilities: ["fs.folder"],
        grantedCapabilities: ["fs.folder"],
        pendingCapabilities: [],
        folderPath,
        tools: ["obsidian__read"],
        view: true,
      }),
      reloadPlugin: async (pluginId) => ({
        pluginId,
        name: pluginId,
        version: "1.0.0",
        kind: "functional",
        source: "local",
        enabled: true,
        state: "running",
        capabilities: [],
        grantedCapabilities: [],
        pendingCapabilities: [],
        tools: [],
        view: false,
      }),
      installPlugin: async (sourceDir) => ({
        pluginId: "custom",
        name: "Custom",
        version: "1.0.0",
        kind: "functional",
        source: "local",
        revision: sourceDir,
        enabled: true,
        state: "stopped",
        capabilities: [],
        grantedCapabilities: [],
        pendingCapabilities: [],
        tools: [],
        view: false,
      }),
      uninstallPlugin: async () => ({ uninstalled: true }),
      callView: async (target, input) => ({ target, input }),
      getViewAsset: async () => ({
        contentType: "text/html; charset=utf-8",
        bodyBase64: Buffer.from("<html><body>view</body></html>").toString("base64"),
      }),
      searchContext: async (params) => [
        {
          pluginId: "obsidian",
          kind: "obsidian-note",
          id: "note.md",
          label: "Note",
          description: params.query,
        },
      ],
      resolveContext: async (params) => ({
        pluginId: params.pluginId,
        kind: params.kind,
        id: params.id,
        label: "Note",
        payload: {
          path: params.id,
          text: "x".repeat(9500),
        },
      }),
      suggestContext: async (params) => [
        {
          pluginId: params.pluginId ?? "obsidian",
          kind: "obsidian-note",
          id: "note-1.md",
          label: "Note 1",
          description: params.text,
        },
        {
          pluginId: params.pluginId ?? "obsidian",
          kind: "obsidian-note",
          id: "note-2.md",
          label: "Note 2",
          description: params.text,
        },
      ],
      auditPlugins: async () => [
        {
          ts: "2026-11-30T10:00:00Z",
          pluginId: "todo",
          kind: "tool",
          name: "todo__create",
          ok: true,
        },
      ],
    };

    const { handler } = yield* makeHandler({
      host,
      approvals,
      events,
      syncTools: () =>
        Effect.sync(() => {
          synced += 1;
        }),
    });

    const authHeader = { authorization: "Bearer token", "content-type": "application/json" };

    const listRes = yield* Effect.promise(() =>
      handler(new Request("http://t3.test/api/xtwork/plugins", { headers: authHeader })),
    );
    expect(listRes.status).toBe(200);
    expect(yield* Effect.promise(() => listRes.json())).toMatchObject({
      plugins: [{ pluginId: "obsidian" }],
    });

    const capErrRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/obsidian/enable", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ enabled: true, approveCapabilities: false }),
        }),
      ),
    );
    expect(capErrRes.status).toBe(409);
    expect(yield* Effect.promise(() => capErrRes.json())).toEqual({
      error: "Approve capabilities first",
      code: "capabilities_changed",
      details: { pendingCapabilities: ["fs.folder"] },
    });

    const enableRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/obsidian/enable", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ enabled: true, approveCapabilities: true }),
        }),
      ),
    );
    expect(enableRes.status).toBe(200);
    expect(synced).toBe(1);

    const folderRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/obsidian/folder", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ folderPath: "/vault" }),
        }),
      ),
    );
    expect(folderRes.status).toBe(200);
    expect(synced).toBe(2);

    const installRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/install", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ sourceDir: "/tmp/custom" }),
        }),
      ),
    );
    expect(installRes.status).toBe(201);
    expect(synced).toBe(3);

    const reloadRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/custom/reload", {
          method: "POST",
          headers: authHeader,
        }),
      ),
    );
    expect(reloadRes.status).toBe(200);
    expect(synced).toBe(4);

    const uninstallRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/custom", {
          method: "DELETE",
          headers: authHeader,
        }),
      ),
    );
    expect(uninstallRes.status).toBe(200);
    expect(synced).toBe(5);

    const viewCallRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/calendar/view-call", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ method: "list", input: { filter: "today" } }),
        }),
      ),
    );
    expect(viewCallRes.status).toBe(200);
    expect(yield* Effect.promise(() => viewCallRes.json())).toEqual({
      target: { pluginId: "calendar", method: "list" },
      input: { filter: "today" },
    });

    const viewAssetRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/calendar/view/calendar", {
          headers: authHeader,
        }),
      ),
    );
    expect(viewAssetRes.status).toBe(200);
    expect(viewAssetRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
    );
    expect(viewAssetRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(yield* Effect.promise(() => viewAssetRes.text())).toBe("<html><body>view</body></html>");

    const searchRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/context/search?query=abc", {
          headers: authHeader,
        }),
      ),
    );
    expect(searchRes.status).toBe(200);
    expect(yield* Effect.promise(() => searchRes.json())).toMatchObject({
      items: [{ id: "note.md", description: "abc" }],
    });

    const resolveRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/context/resolve", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ pluginId: "obsidian", kind: "obsidian-note", id: "note.md" }),
        }),
      ),
    );
    expect(resolveRes.status).toBe(200);
    const resolvedJson = (yield* Effect.promise(() => resolveRes.json())) as {
      payload: { text: string; truncated?: boolean; untrustedReference?: boolean };
    };
    expect(resolvedJson.payload.truncated).toBe(true);
    expect(resolvedJson.payload.untrustedReference).toBe(true);
    expect(JSON.stringify(resolvedJson.payload).length).toBeLessThanOrEqual(8000);

    const suggestRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/context/suggest", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ pluginId: "obsidian", text: "季度复盘", limit: 1 }),
        }),
      ),
    );
    expect(suggestRes.status).toBe(200);
    expect(yield* Effect.promise(() => suggestRes.json())).toEqual({
      items: [
        {
          pluginId: "obsidian",
          kind: "obsidian-note",
          id: "note-1.md",
          label: "Note 1",
          description: "季度复盘",
        },
      ],
    });

    const invalidSuggestRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/context/suggest", {
          method: "POST",
          headers: authHeader,
          body: JSON.stringify({ text: "hello", limit: 99 }),
        }),
      ),
    );
    expect(invalidSuggestRes.status).toBe(400);

    const pendingPromise = approvals.require({
      threadId: "thread-a",
      pluginId: "obsidian",
      toolName: "obsidian__write",
      input: { path: "note.md" },
    });
    const approvalsRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/approvals?threadId=thread-a", {
          headers: authHeader,
        }),
      ),
    );
    expect(approvalsRes.status).toBe(200);
    const approvalsJson = (yield* Effect.promise(() => approvalsRes.json())) as {
      approvals: Array<{ id: string }>;
    };
    expect(approvalsJson.approvals).toHaveLength(1);

    const decideRes = yield* Effect.promise(() =>
      handler(
        new Request(
          `http://t3.test/api/xtwork/plugins/approvals/${approvalsJson.approvals[0]!.id}/decide`,
          {
            method: "POST",
            headers: authHeader,
            body: JSON.stringify({ approved: true }),
          },
        ),
      ),
    );
    expect(decideRes.status).toBe(200);
    yield* Effect.promise(() => pendingPromise);

    const auditRes = yield* Effect.promise(() =>
      handler(new Request("http://t3.test/api/xtwork/plugins/audit", { headers: authHeader })),
    );
    expect(auditRes.status).toBe(200);
    expect(yield* Effect.promise(() => auditRes.json())).toMatchObject({
      records: [{ pluginId: "todo", name: "todo__create" }],
    });

    const todoRes = yield* Effect.promise(() =>
      handler(new Request("http://t3.test/api/xtwork/todo?filter=all", { headers: authHeader })),
    );
    expect(todoRes.status).toBe(200);
    expect(yield* Effect.promise(() => todoRes.json())).toEqual({
      target: "todo__list",
      input: { filter: "all", offset: 0 },
    });
  }).pipe(Effect.scoped),
);

it.effect("streams plugin events over SSE", () =>
  Effect.gen(function* () {
    const events = new XtworkPluginEvents();
    const { handler } = yield* makeHandler({
      host: {},
      events,
    });

    const res = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/events", {
          headers: { authorization: "Bearer token" },
        }),
      ),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = yield* Effect.promise(() => reader.read());
    let collected = first.done ? "" : decoder.decode(first.value, { stream: true });

    events.emit({
      event: "plugin.notify",
      data: { pluginId: "todo", id: "n1", title: "Hi", body: "World" },
    });
    events.emit({
      event: "plugin.snapshotChanged",
      data: { plugins: [] },
    });

    for (let i = 0; i < 6 && !collected.includes("plugin.snapshotChanged"); i += 1) {
      const chunk = yield* Effect.promise(() => reader.read());
      if (chunk.done) break;
      collected += decoder.decode(chunk.value, { stream: true });
    }
    yield* Effect.promise(() => reader.cancel());

    expect(collected).toContain("event: plugin.notify");
    expect(collected).toContain('"title":"Hi"');
    expect(collected).toContain("event: plugin.snapshotChanged");
  }).pipe(Effect.scoped),
);

it.effect("enforces desktop-bootstrap on approvals GET, rejects threadId mismatch with 409, and strips plugin.approvalChanged for non-desktop SSE clients", () =>
  Effect.gen(function* () {
    const approvals = new XtworkPluginApprovals();
    const events = new XtworkPluginEvents();
    const pendingPromise = approvals.require({
      pluginId: "obsidian",
      threadId: "thread-target-1",
      runId: "run-1",
      toolName: "obsidian__write",
      input: { path: "note.md" },
    });
    const [pending] = approvals.list();
    expect(pending).toBeDefined();

    const mobileHandler = yield* makeHandler({
      host: {},
      approvals,
      events,
      scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      subject: "mobile-device-1",
    });

    const mobileApprovals = yield* Effect.promise(() =>
      mobileHandler.handler(
        new Request("http://t3.test/api/xtwork/plugins/approvals", {
          headers: { authorization: "Bearer token" },
        }),
      ),
    );
    expect(mobileApprovals.status).toBe(403);

    const sseRes = yield* Effect.promise(() =>
      mobileHandler.handler(
        new Request("http://t3.test/api/xtwork/plugins/events", {
          headers: { authorization: "Bearer token" },
        }),
      ),
    );
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    yield* Effect.promise(() => reader.read());
    events.emit({
      event: "plugin.approvalChanged",
      data: { approvals: [pending] },
    });
    events.emit({
      event: "plugin.notify",
      data: { pluginId: "todo", id: "n2", title: "Visible", body: "Safe" },
    });
    let sseBody = "";
    for (let i = 0; i < 6 && !sseBody.includes("plugin.notify"); i += 1) {
      const chunk = yield* Effect.promise(() => reader.read());
      if (chunk.done) break;
      sseBody += decoder.decode(chunk.value, { stream: true });
    }
    yield* Effect.promise(() => reader.cancel());
    expect(sseBody).not.toContain("plugin.approvalChanged");
    expect(sseBody).toContain("plugin.notify");

    const desktopHandler = yield* makeHandler({
      host: {},
      approvals,
      events,
    });
    const wrongThreadRes = yield* Effect.promise(() =>
      desktopHandler.handler(
        new Request(`http://t3.test/api/xtwork/plugins/approvals/${pending!.id}/decide`, {
          method: "POST",
          headers: { authorization: "Bearer token", "content-type": "application/json" },
          body: JSON.stringify({ approved: true, threadId: "thread-wrong-2" }),
        }),
      ),
    );
    expect(wrongThreadRes.status).toBe(409);

    const rightThreadRes = yield* Effect.promise(() =>
      desktopHandler.handler(
        new Request(`http://t3.test/api/xtwork/plugins/approvals/${pending!.id}/decide`, {
          method: "POST",
          headers: { authorization: "Bearer token", "content-type": "application/json" },
          body: JSON.stringify({ approved: true, threadId: "thread-target-1" }),
        }),
      ),
    );
    expect(rightThreadRes.status).toBe(200);
    yield* Effect.promise(() => pendingPromise);
  }).pipe(Effect.scoped),
);
