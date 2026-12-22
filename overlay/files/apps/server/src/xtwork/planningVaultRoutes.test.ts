// @effect-diagnostics nodeBuiltinImport:off
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import {
  makeXtworkPlugins,
  route,
  XtworkPluginEvents,
  XtworkPlugins,
} from "../mcp/XtworkPluginService.ts";
import {
  createPlanningNativeSyncClient,
  type PlanningNativeEventKitTransport,
} from "./planningNativeSyncClient.ts";
import { createPlanningStore } from "./planningStore.ts";
import { createPlanningVaultRuntime } from "./planningVaultRuntime.ts";

const platformLayer = NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer));

const VALID_1X1_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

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
            sessionId: AuthSessionId.make("pv-test"),
            subject,
            method: "bearer-access-token" as const,
            scopes,
          }),
  });

const makeRuntimeHandler = (options?: {
  readonly scopes?: ReadonlyArray<AuthEnvironmentScope>;
  readonly subject?: string;
  readonly rejectAuth?: boolean;
  readonly transport?: PlanningNativeEventKitTransport;
}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const stateDir = mkdtempSync(join(tmpdir(), "xtwork-pv-routes-"));
      const events = new XtworkPluginEvents();
      const nativeClient = createPlanningNativeSyncClient(
        options?.transport ?? {
          isSupported: () => true,
          openPrivacySettings: async () => true,
          command: async <T>(action: string, entity: "calendar" | "reminder") => {
            if (action === "authorizationStatus") {
              return { entity, status: "full-access" } as T;
            }
            if (action === "listTargets" || action === "listWritableTargets") {
              return [
                {
                  id: "ek-cal-1",
                  title: "工作",
                  sourceTitle: "iCloud",
                  sourceType: "caldav",
                  canWrite: true,
                  isCloudBacked: true,
                },
              ] as T;
            }
            return [] as T;
          },
        },
      );
      const planningVault = createPlanningVaultRuntime({
        stateDir,
        events,
        nativeClient,
      });
      const plugins = makeXtworkPlugins({ events, planningVault });
      const webHandler = HttpRouter.toWebHandler(
        route.pipe(
          Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
          Layer.provide(platformLayer),
          Layer.provideMerge(
            makeAuthLayer(
              options?.scopes ?? [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              options?.subject ?? "desktop-bootstrap",
              options?.rejectAuth ?? false,
            ),
          ),
        ),
        { disableLogger: true },
      );
      return { stateDir, events, planningVault, handler: webHandler.handler, dispose: webHandler.dispose };
    }),
    ({ stateDir, planningVault, dispose }) =>
      Effect.promise(async () => {
        await dispose();
        planningVault.close();
        rmSync(stateDir, { recursive: true, force: true });
      }),
  );

const authHeaders = {
  authorization: "Bearer test-token",
  "content-type": "application/json",
};

it.effect("serves calendar CRUD, OCC conflicts, reminders, EventKit sync, and Electron import over HTTP", () =>
  Effect.gen(function* () {
    const { handler, stateDir } = yield* makeRuntimeHandler();

    const unauth = yield* Effect.promise(() =>
      handler(new Request("http://t3.test/api/xtwork/calendar/events")),
    );
    expect(unauth.status).toBe(401);

    const groupRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/groups", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: "产品研发", color: "#3b82f6" }),
        }),
      ),
    );
    expect(groupRes.status).toBe(201);
    const { group } = (yield* Effect.promise(() => groupRes.json())) as {
      group: { id: string; name: string };
    };

    const tagRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/tags", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: "重要" }),
        }),
      ),
    );
    expect(tagRes.status).toBe(201);
    const { tag } = (yield* Effect.promise(() => tagRes.json())) as { tag: { id: string } };

    const now = Date.now();
    const createRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/events", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            title: "季度复盘",
            startAt: now,
            endAt: now + 3_600_000,
            groupId: group.id,
            tagIds: [tag.id],
            reminders: [{ triggerAt: now - 60_000 }],
          }),
        }),
      ),
    );
    expect(createRes.status).toBe(201);
    const { event } = (yield* Effect.promise(() => createRes.json())) as {
      event: { id: string; updatedAt: number; reminders: Array<{ id: string }> };
    };

    const updateRes = yield* Effect.promise(() =>
      handler(
        new Request(`http://t3.test/api/xtwork/calendar/events/${event.id}`, {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ title: "季度复盘 v2", expectedUpdatedAt: event.updatedAt }),
        }),
      ),
    );
    expect(updateRes.status).toBe(200);

    const conflictRes = yield* Effect.promise(() =>
      handler(
        new Request(`http://t3.test/api/xtwork/calendar/events/${event.id}`, {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ title: "过期草稿", expectedUpdatedAt: event.updatedAt }),
        }),
      ),
    );
    expect(conflictRes.status).toBe(409);

    const activeRemRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/reminders/active", {
          headers: { authorization: "Bearer test-token" },
        }),
      ),
    );
    expect(activeRemRes.status).toBe(200);
    const activeBody = (yield* Effect.promise(() => activeRemRes.json())) as {
      reminders: Array<{ id: string }>;
    };
    expect(activeBody.reminders).toHaveLength(1);

    const ackRes = yield* Effect.promise(() =>
      handler(
        new Request(
          `http://t3.test/api/xtwork/calendar/reminders/${activeBody.reminders[0]!.id}/acknowledge`,
          { method: "POST", headers: authHeaders },
        ),
      ),
    );
    expect(ackRes.status).toBe(200);

    const nativeStatusRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/native/status", {
          headers: { authorization: "Bearer test-token" },
        }),
      ),
    );
    expect(nativeStatusRes.status).toBe(200);
    expect(yield* Effect.promise(() => nativeStatusRes.json())).toMatchObject({
      supported: true,
      calendar: { status: "full-access" },
    });

    const electronDir = join(stateDir, "mock-electron");
    mkdirSync(electronDir, { recursive: true });
    const srcStore = createPlanningStore(join(electronDir, "planning.db"));
    srcStore.createCalendarEvent({ title: "导入的旧日程", startAt: now + 7_200_000 });
    srcStore.close();

    const importRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir }),
        }),
      ),
    );
    expect(importRes.status).toBe(200);
    expect(yield* Effect.promise(() => importRes.json())).toMatchObject({
      eventsImported: 1,
    });

    const corruptElectronDir = join(stateDir, "mock-electron-corrupt");
    mkdirSync(corruptElectronDir, { recursive: true });
    writeFileSync(join(corruptElectronDir, "planning.db"), "broken-sqlite-header");
    const corruptImportRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/calendar/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: corruptElectronDir }),
        }),
      ),
    );
    expect(corruptImportRes.status).toBe(400);

    const externalVaultFolder = join(stateDir, "external-vault-folder");
    mkdirSync(externalVaultFolder, { recursive: true });
    const managedBackupVault = join(electronDir, "vault");
    mkdirSync(managedBackupVault, { recursive: true });
    writeFileSync(
      join(electronDir, "vault.json"),
      JSON.stringify({
        rootPath: externalVaultFolder,
        inboxPath: "OldInbox",
        allowAgentWrites: true,
      }),
    );

    const missingExpectedRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir }),
        }),
      ),
    );
    expect(missingExpectedRes.status).toBe(400);

    const externalBackupRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir, expectedRootPath: externalVaultFolder }),
        }),
      ),
    );
    expect(externalBackupRes.status).toBe(403);

    writeFileSync(
      join(electronDir, "vault.json"),
      JSON.stringify({
        rootPath: managedBackupVault,
        inboxPath: "OldInbox",
        allowAgentWrites: true,
      }),
    );

    const mismatchVaultRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir, expectedRootPath: corruptElectronDir }),
        }),
      ),
    );
    expect(mismatchVaultRes.status).toBe(409);

    const firstVaultImportRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir, expectedRootPath: managedBackupVault }),
        }),
      ),
    );
    expect(firstVaultImportRes.status).toBe(200);
    expect(yield* Effect.promise(() => firstVaultImportRes.json())).toMatchObject({
      alreadyConfigured: false,
      summary: {
        allowAgentWrites: false,
        inboxPath: "OldInbox",
      },
    });

    yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/config", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ allowAgentWrites: true }),
        }),
      ),
    );

    const repeatVaultImportRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/import-electron", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ sourceDir: electronDir, expectedRootPath: managedBackupVault }),
        }),
      ),
    );
    expect(repeatVaultImportRes.status).toBe(200);
    expect(yield* Effect.promise(() => repeatVaultImportRes.json())).toMatchObject({
      alreadyConfigured: true,
      summary: {
        allowAgentWrites: true,
        inboxPath: "OldInbox",
      },
    });
  }).pipe(Effect.scoped),
);

it.effect("serves Vault CRUD, binary image paste/import, media streaming, focus, and context search", () =>
  Effect.gen(function* () {
    const { handler } = yield* makeRuntimeHandler();

    const selectRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/select-default", {
          method: "POST",
          headers: authHeaders,
        }),
      ),
    );
    expect(selectRes.status).toBe(200);
    const { summary } = (yield* Effect.promise(() => selectRes.json())) as {
      summary: { allowAgentWrites: boolean; displayName: string };
    };
    expect(summary.allowAgentWrites).toBe(false);

    const toggleRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/config", {
          method: "PATCH",
          headers: authHeaders,
          body: JSON.stringify({ allowAgentWrites: true }),
        }),
      ),
    );
    expect(toggleRes.status).toBe(200);
    expect(yield* Effect.promise(() => toggleRes.json())).toMatchObject({
      summary: { allowAgentWrites: true },
    });

    const writeRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/file", {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            relativePath: "notes/architecture.md",
            content: "# Architecture\n\nFirst-party Vault note.",
          }),
        }),
      ),
    );
    expect(writeRes.status).toBe(200);
    const written = (yield* Effect.promise(() => writeRes.json())) as {
      ok: true;
      sha256: string;
    };

    const staleWriteRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/file", {
          method: "PUT",
          headers: authHeaders,
          body: JSON.stringify({
            relativePath: "notes/architecture.md",
            content: "# Conflict",
            expectedSha256: "wrong-sha",
          }),
        }),
      ),
    );
    expect(staleWriteRes.status).toBe(409);

    const pasteRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/images/paste", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "image/png",
            "x-xtwork-note-path": encodeURIComponent("notes/architecture.md"),
          },
          body: new Uint8Array(VALID_1X1_PNG),
        }),
      ),
    );
    expect(pasteRes.status).toBe(201);
    const pasted = (yield* Effect.promise(() => pasteRes.json())) as { src: string };
    expect(pasted.src.startsWith("assets/pasted-image-")).toBe(true);

    const mediaRes = yield* Effect.promise(() =>
      handler(
        new Request(
          `http://t3.test/api/xtwork/vault/media?notePath=${encodeURIComponent("notes/architecture.md")}&src=${encodeURIComponent(pasted.src)}`,
          { headers: { authorization: "Bearer test-token" } },
        ),
      ),
    );
    expect(mediaRes.status).toBe(200);
    expect(mediaRes.headers.get("content-type")).toBe("image/png");
    const streamedBytes = Buffer.from(yield* Effect.promise(() => mediaRes.arrayBuffer()));
    expect(streamedBytes.equals(VALID_1X1_PNG)).toBe(true);

    const importImgRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/images/import", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "content-type": "application/octet-stream",
            "x-xtwork-folder-path": encodeURIComponent("notes"),
            "x-xtwork-file-name": encodeURIComponent("diagram.png"),
          },
          body: new Uint8Array(VALID_1X1_PNG),
        }),
      ),
    );
    expect(importImgRes.status).toBe(201);
    expect(yield* Effect.promise(() => importImgRes.json())).toEqual({
      relativePath: "notes/diagram.png",
      name: "diagram.png",
    });

    const imageStreamRes = yield* Effect.promise(() =>
      handler(
        new Request(
          `http://t3.test/api/xtwork/vault/image?path=${encodeURIComponent("notes/diagram.png")}`,
          { headers: { authorization: "Bearer test-token" } },
        ),
      ),
    );
    expect(imageStreamRes.status).toBe(200);
    expect(imageStreamRes.headers.get("content-type")).toBe("image/png");

    const focusRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/vault/focus", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            sessionId: "sess-1",
            focus: { kind: "file", relativePath: "notes/architecture.md", sequence: 1 },
          }),
        }),
      ),
    );
    expect(focusRes.status).toBe(200);

    const ctxResolveRes = yield* Effect.promise(() =>
      handler(
        new Request("http://t3.test/api/xtwork/plugins/context/resolve", {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            pluginId: "obsidian",
            kind: "obsidian-note",
            id: "notes/architecture.md",
          }),
        }),
      ),
    );
    expect(ctxResolveRes.status).toBe(200);
    expect(yield* Effect.promise(() => ctxResolveRes.json())).toMatchObject({
      pluginId: "obsidian",
      payload: {
        sha256: written.sha256,
        untrustedReference: true,
      },
    });
  }).pipe(Effect.scoped),
);
