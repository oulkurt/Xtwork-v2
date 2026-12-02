// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalJsonInEffect:off effectTryWithoutCatch:off preferSucceedSomeOrNone:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as Fiber from "effect/Fiber";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpProtocol, McpServer } from "effect/ai";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import type { PluginTool, XtworkPluginHost } from "../mcp/XtworkPluginHost.ts";
import * as XtworkPluginMcp from "../mcp/XtworkPluginMcp.ts";
import { makeXtworkPlugins, XtworkPlugins } from "../mcp/XtworkPluginService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { imError, isNavigatorPluginToolAllowed } from "./XtworkImSecurity.ts";
import {
  bindXtworkRunPolicyInTxn,
  hasActiveLaunchCommitGuard,
  layer as xtworkImLayer,
  route as xtworkImRoute,
  setActiveXtworkPolicyHook,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { setActiveCrewHookController } from "./XtworkCrewScheduler.ts";
import { setActiveNavigatorHomeContextHook } from "./XtworkNavigatorHome.ts";
import { makeNavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import * as SqlClient from "effect/sql/SqlClient";
import {
  RemoteLaunchDispatchTracker,
  checkNavigatorDelegationAllowedHook,
  makeCrewScheduler,
  withCrewAutoDelegationHook,
} from "./XtworkCrewScheduler.ts";
import { makeNavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import {
  getActiveNavigatorControlPlaneRuntime,
  setActiveNavigatorControlPlaneRuntime,
} from "./XtworkNavigatorMcp.ts";
import { makeNavigatorPatrolService } from "./XtworkNavigatorPatrol.ts";
import { listNavigatorTemplates } from "./XtworkNavigatorTemplates.ts";
import { makeSquadStore } from "./XtworkSquadStore.ts";

function makeDesktopAuthLayer() {
  return Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        subject: "desktop-bootstrap",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }),
  } as unknown as EnvironmentAuth["Service"]);
}

describe("ADR-014 v2.1 Slice 3: Deterministic Zero-Burn Patrols, 7 Templates, and Per-Navigator Plugin Grants", () => {
  it("runs deterministic prechecks with silent_clean zero-burn savings, git repo health, scope intersection, and wake-on-delta", async () => {
    const repoDir = await mkdtemp(join(tmpdir(), "xtwork-patrol-git-"));
    try {
      execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@xtwork.local"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Xtwork Test"], { cwd: repoDir, stdio: "ignore" });
      await writeFile(join(repoDir, "README.md"), "# Clean Repo\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const leader = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(leader.id, {
            pinnedThreadId: "xtwork-leader-leader-default-patrol",
            awarenessScope: { kind: "projects", projectIds: ["proj-git"] },
          });
          const items = yield* makeNavigatorItemsStore();
          const dispatched: Array<Record<string, unknown>> = [];
          const visitedCwds: string[] = [];

          const patrols = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-git"), title: "Authorized Repo", workspaceRoot: repoDir },
                  { id: ProjectId.make("proj-secret"), title: "Secret Repo", workspaceRoot: "/tmp/forbidden" },
                ] as never),
            } as never,
            orchestrator: {
              dispatch: (cmd: Record<string, unknown>) => {
                dispatched.push(cmd);
                return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
              },
            } as never,
            commandRunner: async (input) => {
              visitedCwds.push(input.cwd);
              const stdout = execFileSync(input.command, [...input.args], {
                cwd: input.cwd,
                encoding: "utf8",
              });
              return { stdout, stderr: "", ok: true };
            },
          });

          const duePatrol = yield* patrols.createPatrol({
            leaderId: leader.id,
            name: "Items Due Check",
            kind: "items_due",
            intervalMinutes: 15,
            config: { wakeLlmOnDelta: true },
          });
          yield* items.createItem({
            leaderId: leader.id,
            title: "Need user confirmation",
            doneMeans: "Confirmed",
            status: "waiting_user",
          });

          const firstRun = yield* patrols.runPatrolNow(duePatrol.id, leader.id);
          expect(firstRun.outcome).toBe("woke_llm");
          expect(firstRun.tokensAvoided).toBe(0);
          expect(dispatched).toHaveLength(1);

          const secondRun = yield* patrols.runPatrolNow(duePatrol.id, leader.id);
          expect(secondRun.outcome).toBe("silent_clean");
          expect(secondRun.tokensAvoided).toBe(1);
          expect(dispatched).toHaveLength(1);

          const thirdRun = yield* patrols.runPatrolNow(duePatrol.id, leader.id);
          expect(thirdRun.outcome).toBe("silent_clean");
          expect(thirdRun.tokensAvoided).toBe(1);
          expect(dispatched).toHaveLength(1);

          const summary = yield* patrols.summarizeLeader(leader.id);
          expect(summary.tokensAvoidedTotal).toBe(2);

          const gitPatrol = yield* patrols.createPatrol({
            leaderId: leader.id,
            name: "Git Health",
            kind: "git_repo_health",
            projectIds: ["proj-git", "proj-secret"],
            intervalMinutes: 30,
          });
          const gitClean = yield* patrols.runPatrolNow(gitPatrol.id, leader.id);
          expect(gitClean.outcome).toBe("silent_clean");
          expect(visitedCwds.every((cwd) => cwd === repoDir)).toBe(true);

          yield* Effect.promise(() => writeFile(join(repoDir, "dirty.txt"), "uncommitted", "utf8"));
          const gitDirty = yield* patrols.runPatrolNow(gitPatrol.id, leader.id);
          expect(gitDirty.outcome).toBe("flagged");
          expect(gitDirty.itemId).not.toBeNull();
          expect(gitDirty.summary).toContain("1");
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(repoDir, { recursive: true, force: true });
    }
  });

  it("exposes 7 bilingual scenario templates + plugin catalog and seeds SOUL.md, CREW.md, NAVIGATOR.md, capabilityTier, and default patrols on create", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-templates-http-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          expect(listNavigatorTemplates()).toHaveLength(7);

          const host = {
            onEvent: () => () => undefined,
            listPlugins: async () => [
              {
                pluginId: "todo",
                name: "Todo",
                version: "1.0.0",
                kind: "tool",
                source: "builtin",
                enabled: true,
                state: "ready",
                capabilities: [],
                grantedCapabilities: [],
                pendingCapabilities: [],
                tools: ["todo__list", "todo__create"],
                toolDetails: [
                  {
                    name: "todo__list",
                    title: "List todos",
                    description: "List todos",
                    readOnly: true,
                  },
                  {
                    name: "todo__create",
                    title: "Create todo",
                    description: "Create todo",
                    confirm: true,
                  },
                ],
                view: false,
              },
            ],
            list: async () => [],
            invoke: async () => ({ ok: true }),
          } as unknown as XtworkPluginHost;
          const plugins = makeXtworkPlugins({ host });

          const depsLayer = Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.succeed(ServerConfig, { stateDir: tempDir } as never),
            Layer.succeed(XtworkPlugins, plugins),
            Layer.succeed(OrchestratorV2, {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () => Effect.succeed([{ id: ProjectId.make("proj-app"), title: "App" } as never]),
              getShell: (id: ProjectId) => Effect.succeed(Option.some({ id, title: "App" } as never)),
            } as never),
          );
          const serviceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
          const appLayer = Layer.mergeAll(
            xtworkImRoute,
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(
            Layer.provideMerge(serviceLayer),
            Layer.provideMerge(Layer.succeed(XtworkPlugins, plugins)),
            Layer.provideMerge(makeDesktopAuthLayer()),
            Layer.provideMerge(NodeServices.layer),
          );

          const { handler, dispose } = HttpRouter.toWebHandler(appLayer as never);
          const authHeader = { Authorization: "Bearer test-token" };
          try {
            const catRes = yield* Effect.promise(() =>
              handler(new Request("http://localhost/api/xtwork/im/navigator/catalog", { headers: authHeader })),
            );
            expect(catRes.status).toBe(200);
            const catJson = (yield* Effect.promise(() => catRes.json())) as {
              templates: Array<{ id: string }>;
              pluginTools: Array<{ name: string }>;
            };
            expect(catJson.templates.map((t) => t.id)).toEqual([
              "chief_of_staff",
              "ci_triage",
              "pr_reviewer",
              "dependency_steward",
              "doc_maintainer",
              "daily_standup",
              "release_notes",
            ]);
            expect(catJson.pluginTools.map((t) => t.name)).toEqual(["todo__list", "todo__create"]);

            const invalidTpl = yield* Effect.promise(() =>
              handler(
                new Request("http://localhost/api/xtwork/im/leaders", {
                  method: "POST",
                  headers: { ...authHeader, "Content-Type": "application/json" },
                  body: JSON.stringify({ name: "Bad", templateId: "non_existent" }),
                }),
              ),
            );
            expect(invalidTpl.status).toBe(400);

            const createdRes = yield* Effect.promise(() =>
              handler(
                new Request("http://localhost/api/xtwork/im/leaders", {
                  method: "POST",
                  headers: { ...authHeader, "Content-Type": "application/json" },
                  body: JSON.stringify({
                    name: "CI Watcher",
                    templateId: "ci_triage",
                    lang: "en",
                    enableDefaultPatrols: true,
                    awarenessScope: { kind: "projects", projectIds: ["proj-app"] },
                    dispatchProjectIds: ["proj-app"],
                  }),
                }),
              ),
            );
            expect(createdRes.status).toBe(200);
            const createdJson = (yield* Effect.promise(() => createdRes.json())) as {
              leader: { id: string; capabilityTier: string; templateId: string };
              patrols: Array<{ kind: string; name: string }>;
            };
            expect(createdJson.leader.capabilityTier).toBe("propose");
            expect(createdJson.leader.templateId).toBe("ci_triage");
            expect(createdJson.patrols).toHaveLength(1);

            const homeRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${createdJson.leader.id}/home`, {
                  headers: authHeader,
                }),
              ),
            );
            expect(homeRes.status).toBe(200);
            const homeJson = (yield* Effect.promise(() => homeRes.json())) as {
              home: { navigatorManifest: string; soul: string; crew: string };
            };
            expect(homeJson.home.navigatorManifest).toContain("ci_triage");
            expect(homeJson.home.soul).toContain("CI Failure Triage");
            expect(homeJson.home.crew).toContain("Crew Guidelines");
          } finally {
            setActiveXtworkPolicyHook(undefined);
            setActiveCrewHookController(undefined);
            setActiveNavigatorHomeContextHook(undefined);
            setActiveNavigatorControlPlaneRuntime(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("enforces per-Navigator plugin tool grants (inherit, none, allowlist wildcards, observe, and auto) across MCP tools/list and tools/call", async () => {
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "todo__list",
        readOnly: true,
        policy: { mode: "none" },
        capabilityTier: "full_crew",
        triggerOrigin: "desktop_user",
      }),
    ).toBe(false);
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "todo__create",
        readOnly: false,
        policy: { mode: "allowlist", tools: ["todo__*"] },
        capabilityTier: "propose",
        triggerOrigin: "desktop_user",
      }),
    ).toBe(true);
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "obsidian__write",
        readOnly: false,
        policy: { mode: "allowlist", tools: ["todo__*", "obsidian__read"] },
        capabilityTier: "propose",
        triggerOrigin: "desktop_user",
      }),
    ).toBe(false);
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "todo__create",
        readOnly: false,
        policy: { mode: "inherit" },
        capabilityTier: "observe",
        triggerOrigin: "desktop_user",
      }),
    ).toBe(false);
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "todo__list",
        readOnly: true,
        policy: { mode: "inherit" },
        capabilityTier: "observe",
        triggerOrigin: "auto",
      }),
    ).toBe(true);
    expect(
      isNavigatorPluginToolAllowed({
        toolName: "todo__create",
        readOnly: false,
        policy: { mode: "inherit" },
        capabilityTier: "full_crew",
        triggerOrigin: "auto",
      }),
    ).toBe(false);

    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        yield* leaders.ensureDefaultLeader();
        const navAllowlist = yield* leaders.createLeader({
          id: "leader-plug-allow",
          name: "Allowlist Nav",
          capabilityTier: "propose",
          pluginToolPolicy: { mode: "allowlist", tools: ["todo__*"] },
        });
        const navAllowThread = `xtwork-leader-${navAllowlist.id}-t1`;
        yield* leaders.updateLeader(navAllowlist.id, { pinnedThreadId: navAllowThread });

        const navNone = yield* leaders.createLeader({
          id: "leader-plug-none",
          name: "None Nav",
          capabilityTier: "propose",
          pluginToolPolicy: { mode: "none" },
        });
        const navNoneThread = `xtwork-leader-${navNone.id}-t1`;
        yield* leaders.updateLeader(navNone.id, { pinnedThreadId: navNoneThread });

        const navObserve = yield* leaders.createLeader({
          id: "leader-plug-observe",
          name: "Observe Nav",
          capabilityTier: "observe",
          pluginToolPolicy: { mode: "inherit" },
        });
        const navObserveThread = `xtwork-leader-${navObserve.id}-t1`;
        yield* leaders.updateLeader(navObserve.id, { pinnedThreadId: navObserveThread });

        const autoRunCmdId = CommandId.make("cmd-auto-plugin-test");
        const autoRunId = RunId.make("run-auto-plugin-test");
        yield* leaders.persistPolicyBeforeLaunch({
          commandId: autoRunCmdId,
          threadId: navAllowThread,
          context: {
            source: "desktop",
            triggerOrigin: "auto",
            leaderId: navAllowlist.id,
            connectionId: "desktop",
            chatId: "desktop",
            chatKind: "dm",
            senderRole: "owner",
            replyAudience: "local_only",
            isolatedWorkspaceRoot: "",
            companionScope: "private",
          },
        });
        yield* leaders.bindRunPolicy(autoRunCmdId, navAllowThread, autoRunId);

        const desktopRunCmdId = CommandId.make("cmd-desktop-plugin-test");
        const desktopRunId = RunId.make("run-desktop-plugin-test");
        yield* leaders.persistPolicyBeforeLaunch({
          commandId: desktopRunCmdId,
          threadId: navAllowThread,
          context: {
            source: "desktop",
            triggerOrigin: "desktop_user",
            leaderId: navAllowlist.id,
            connectionId: "desktop",
            chatId: "desktop",
            chatKind: "dm",
            senderRole: "owner",
            replyAudience: "local_only",
            isolatedWorkspaceRoot: "",
            companionScope: "private",
          },
        });
        yield* leaders.bindRunPolicy(desktopRunCmdId, navAllowThread, desktopRunId);

        setActiveXtworkPolicyHook({
          isProtectedThread: leaders.isProtectedThreadSync,
          resolveProviderPolicy: leaders.resolveProviderPolicySync,
          hasPersistedRunPolicy: leaders.hasRunPolicySync,
          bindRunPolicyInTxn: () => Effect.die("unused"),
          publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
          recordNativeThreadPolicy: () => Effect.die("unused"),
          getProtectedContext: leaders.getProtectedContextSync,
          findLeaderByDesktopThread: leaders.findLeaderByDesktopThreadSync,
          findLeaderById: leaders.findLeaderByIdSync,
          resolveRunTriggerOrigin: leaders.resolveRunTriggerOriginSync,
        });

        const tools: PluginTool[] = [
          {
            name: "todo__list",
            title: "List todos",
            description: "List todos",
            readOnly: true,
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "todo__create",
            title: "Create todo",
            description: "Create todo",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "obsidian__write",
            title: "Write obsidian",
            description: "Write obsidian",
            inputSchema: { type: "object", properties: {} },
          },
        ];
        const invoked: string[] = [];
        const host = {
          onEvent: () => () => undefined,
          list: async () => tools,
          invoke: async (name: string) => {
            invoked.push(name);
            return { ok: true, name };
          },
        } as unknown as XtworkPluginHost;
        const plugins = makeXtworkPlugins({ host });

        let activeThread = ThreadId.make(navAllowThread);
        let activeRunId: RunId | undefined;
        const dynamicMiddleware = McpServer.middleware<{
          provides: McpInvocationContext.McpInvocationContext;
        }>()(
          (effect) =>
            Effect.provideService(effect, McpInvocationContext.McpInvocationContext, {
              environmentId: EnvironmentId.make("env-1"),
              capabilities: new Set<never>(),
              issuedAt: 0,
              requestNamespace: "ns",
              thread: {
                threadId: activeThread,
                ...(activeRunId !== undefined ? { runId: activeRunId } : {}),
                providerSessionId: `sess-${activeThread}`,
                providerInstanceId: ProviderInstanceId.make("pi"),
              },
              client: undefined,
            }),
          { global: true },
        );

        const httpLayer = McpServer.layerHttp({
          name: "plugin-nav-test",
          version: "1.0.0",
          path: "/mcp",
          protocols: [McpProtocol.v2025_06_18],
          registrations: Layer.mergeAll(
            XtworkPluginMcp.layer,
            XtworkPluginMcp.visibilityLayer,
            dynamicMiddleware,
          ),
        }).pipe(
          Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
          Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
        );

        const { handler, dispose } = yield* Effect.acquireRelease(
          Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
          ({ dispose }) => Effect.promise(dispose),
        );

        try {
          const headers = {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          };
          const initSession = async () => {
            const initRes = await handler(
              new Request("http://t3.test/mcp", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2025-06-18",
                    capabilities: {},
                    clientInfo: { name: "test", version: "1.0.0" },
                  },
                }),
              }),
            );
            return initRes.headers.get("mcp-session-id")!;
          };
          const sid = yield* Effect.promise(() => initSession());

          const runListFor = async (tid: string, rid?: RunId) => {
            activeThread = ThreadId.make(tid);
            activeRunId = rid;
            const res = await handler(
              new Request("http://t3.test/mcp", {
                method: "POST",
                headers: { ...headers, "mcp-session-id": sid },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
              }),
            );
            const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
            return json.result.tools.map((t) => t.name);
          };

          const runCallFor = async (tid: string, name: string, rid?: RunId) => {
            activeThread = ThreadId.make(tid);
            activeRunId = rid;
            const res = await handler(
              new Request("http://t3.test/mcp", {
                method: "POST",
                headers: { ...headers, "mcp-session-id": sid },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 3,
                  method: "tools/call",
                  params: { name, arguments: {} },
                }),
              }),
            );
            return (await res.json()) as {
              result?: { isError?: boolean };
              error?: { message: string };
            };
          };

          const allowListed = yield* Effect.promise(() => runListFor(navAllowThread));
          expect(allowListed).toEqual(expect.arrayContaining(["app__current_time", "todo__list", "todo__create"]));
          expect(allowListed).not.toContain("obsidian__write");

          const noneListed = yield* Effect.promise(() => runListFor(navNoneThread));
          expect(noneListed).toContain("app__current_time");
          expect(noneListed).not.toContain("todo__list");
          expect(noneListed).not.toContain("obsidian__write");

          const observeListed = yield* Effect.promise(() => runListFor(navObserveThread));
          expect(observeListed).toContain("todo__list");
          expect(observeListed).not.toContain("todo__create");

          const autoListed = yield* Effect.promise(() => runListFor(navAllowThread, autoRunId));
          expect(autoListed).toContain("todo__list");
          expect(autoListed).not.toContain("todo__create");

          const unpinnedListed = yield* Effect.promise(() =>
            runListFor(`xtwork-leader-${navAllowlist.id}-unpinned`, autoRunId),
          );
          expect(unpinnedListed).not.toContain("todo__list");

          const regularListed = yield* Effect.promise(() => runListFor("thread-regular"));
          expect(regularListed).toEqual(
            expect.arrayContaining(["app__current_time", "todo__list", "todo__create", "obsidian__write"]),
          );

          const blockedCall = yield* Effect.promise(() => runCallFor(navAllowThread, "obsidian__write"));
          expect(blockedCall.error ?? blockedCall.result?.isError).toBeTruthy();
          expect(invoked).not.toContain("obsidian__write");

          const allowedCall = yield* Effect.promise(() => runCallFor(navAllowThread, "todo__list"));
          expect(allowedCall.result?.isError).toBe(false);
          expect(invoked).toContain("todo__list");
        } finally {
          setActiveXtworkPolicyHook(undefined);
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("records pr_ci_watch errors, skips patrol-origin items in custom_digest, revokes queued Crew on whitelist removal, preserves pending Crew across 503 offline archive, enforces delegation idempotency/fail-closed, and inherits leader pluginToolPolicy on Crew threads", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice3-remediation-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const defaultLeader = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(defaultLeader.id, {
            pinnedThreadId: "xtwork-leader-leader-default-p1",
            awarenessScope: { kind: "all_local", projectIds: [] },
          });
          const items = yield* makeNavigatorItemsStore();
          const patrolDispatched: Array<Record<string, unknown>> = [];

          const patrols = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-git"), title: "Repo", workspaceRoot: tempDir } as never,
                ]),
            } as never,
            orchestrator: {
              dispatch: (cmd: Record<string, unknown>) => {
                patrolDispatched.push(cmd);
                return Effect.succeed({ sequence: patrolDispatched.length, storedEvents: [] });
              },
            } as never,
            commandRunner: async ({ command }) =>
              command === "git"
                ? { stdout: "", stderr: "fatal: not a git repository", ok: false }
                : { stdout: "", stderr: "gh auth failed", ok: false },
          });

          const prPatrol = yield* patrols.createPatrol({
            leaderId: defaultLeader.id,
            name: "PR CI Err",
            kind: "pr_ci_watch",
            intervalMinutes: 15,
          });
          const prErrRun = yield* patrols.runPatrolNow(prPatrol.id, defaultLeader.id);
          expect(prErrRun.outcome).toBe("error");
          expect((yield* patrols.getPatrol(prPatrol.id))?.lastStatus).toBe("error");

          yield* items.createItem({
            leaderId: defaultLeader.id,
            title: "Patrol-generated alert",
            doneMeans: "Ack",
            sourceOrigin: "patrol",
          });
          const digestPatrol = yield* patrols.createPatrol({
            leaderId: defaultLeader.id,
            name: "Digest No Loop",
            kind: "custom_digest",
            intervalMinutes: 15,
            config: { wakeLlmOnDelta: true },
          });
          const digestRun = yield* patrols.runPatrolNow(digestPatrol.id, defaultLeader.id);
          expect(digestRun.outcome).toBe("silent_clean");
          expect(patrolDispatched).toHaveLength(0);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const sqliteFileLayer = NodeSqliteClient.layer({ filename: join(tempDir, "slice3.sqlite") });
          const depsLayer = Layer.mergeAll(
            sqliteFileLayer,
            Layer.succeed(ServerConfig, { stateDir: tempDir } as never),
            Layer.succeed(OrchestratorV2, {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-a"), title: "A", workspaceRoot: tempDir } as never,
                  { id: ProjectId.make("proj-b"), title: "B", workspaceRoot: tempDir } as never,
                  { id: ProjectId.make("proj-c"), title: "C", workspaceRoot: tempDir } as never,
                ]),
              getShell: (id: ProjectId) =>
                Effect.succeed(Option.some({ id, title: String(id), workspaceRoot: tempDir } as never)),
            } as never),
          );
          const serviceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
          const appLayer = Layer.mergeAll(
            xtworkImRoute,
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(
            Layer.provideMerge(serviceLayer),
            Layer.provideMerge(makeDesktopAuthLayer()),
            Layer.provideMerge(NodeServices.layer),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(appLayer as never);
          const authHeader = { Authorization: "Bearer test-token" };
          try {
            yield* Effect.promise(() =>
              handler(new Request("http://localhost/api/xtwork/im/leaders", { headers: authHeader })),
            );
            const runtime = getActiveNavigatorControlPlaneRuntime()!;
            const l1 = (yield* runtime.leaders.updateLeader("leader-default", {
              pinnedThreadId: "xtwork-leader-leader-default-crew1",
              capabilityTier: "scoped_dispatch",
              awarenessScope: { kind: "all_local", projectIds: [] },
              dispatchProjectIds: ["proj-a", "proj-b", "proj-c"],
            }))!;
            const crewA = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-a",
              title: "Crew A",
              prompt: "Run A",
              parentThreadId: l1.pinnedThreadId!,
              clientRequestId: "cr-s3-a",
              callerOrigin: "desktop_user",
            });
            const crewB = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-b",
              title: "Crew B",
              prompt: "Run B",
              parentThreadId: l1.pinnedThreadId!,
              clientRequestId: "cr-s3-b",
              callerOrigin: "desktop_user",
            });
            const crewC = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-c",
              title: "Crew C Queued",
              prompt: "Run C",
              parentThreadId: l1.pinnedThreadId!,
              clientRequestId: "cr-s3-c",
              callerOrigin: "desktop_user",
            });
            expect(crewA.status).toBe("launched");
            expect(crewB.status).toBe("launched");
            expect(crewC.status).toBe("queued");

            yield* runtime.leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-a", "proj-b"] });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE xtwork_crew_runs
              SET state = 'completed', terminal_outcome = 'done'
              WHERE crew_id = ${crewA.crew.crewId}
            `;
            yield* runtime.crewScheduler!.reconcileCrewRuns();
            expect((yield* runtime.crewScheduler!.getCrew(crewC.crew.crewId))?.state).toBe("cancelled");

            const gateOk = yield* checkNavigatorDelegationAllowedHook(crewB.crew.threadId, null, "idem-del-1");
            expect(gateOk.allowed).toBe(true);
            yield* withCrewAutoDelegationHook(
              crewB.crew.threadId,
              null,
              Effect.gen(function* () {
                const tracker = yield* Effect.serviceOption(RemoteLaunchDispatchTracker);
                if (Option.isSome(tracker)) tracker.value.markDispatched();
                return "ok-1";
              }),
              undefined,
              "idem-del-1",
            );
            const idemRetry = yield* checkNavigatorDelegationAllowedHook(crewB.crew.threadId, null, "idem-del-1");
            expect(idemRetry.allowed).toBe(true);
            const retryVal = yield* withCrewAutoDelegationHook(
              crewB.crew.threadId,
              null,
              Effect.succeed("reused-ok"),
              undefined,
              "idem-del-1",
            );
            expect(retryVal).toBe("reused-ok");
            const secondReqGate = yield* checkNavigatorDelegationAllowedHook(
              crewB.crew.threadId,
              null,
              "idem-del-2",
            );
            expect(secondReqGate.allowed).toBe(false);

            setActiveCrewHookController({
              checkDelegationAllowed: () => Effect.die("db unavailable"),
              withAutoDelegation: (_t, _r, eff) => eff,
              getCrewByThreadId: () => Effect.die("unused"),
            });
            const failClosedGate = yield* checkNavigatorDelegationAllowedHook(crewB.crew.threadId, null, "x");
            expect(failClosedGate.allowed).toBe(false);

            const lOffline = yield* runtime.leaders.createLeader({
              id: "leader-offline-503",
              name: "Offline Archive",
              capabilityTier: "propose",
              awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
              dispatchProjectIds: [],
            });
            yield* runtime.leaders.updateLeader(lOffline.id, {
              pinnedThreadId: "xtwork-leader-leader-offline-503-p1",
            });
            yield* runtime.leaders.ensureBinding("conn-offline-1", lOffline.id, "discord", true);
            const pendingCrew = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: lOffline.id,
              projectId: "proj-a",
              title: "Pending before 503",
              prompt: "Should remain pending",
              parentThreadId: "xtwork-leader-leader-offline-503-p1",
              clientRequestId: "cr-offline-503",
              callerOrigin: "desktop_user",
            });
            expect(pendingCrew.status).toBe("pending_approval");

            const arcRes = yield* Effect.promise(() =>
              handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${lOffline.id}/archive`, {
                  method: "POST",
                  headers: { ...authHeader, "Content-Type": "application/json" },
                  body: JSON.stringify({}),
                }),
              ),
            );
            expect(arcRes.status).toBe(503);
            expect((yield* runtime.crewScheduler!.getCrew(pendingCrew.crew.crewId))?.state).toBe("pending_approval");
          } finally {
            setActiveXtworkPolicyHook(undefined);
            setActiveCrewHookController(undefined);
            setActiveNavigatorHomeContextHook(undefined);
            setActiveNavigatorControlPlaneRuntime(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: join(tempDir, "slice3.sqlite") }))),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const navAllowlist = yield* leaders.createLeader({
            id: "leader-crew-plug",
            name: "Crew Plug Owner",
            capabilityTier: "scoped_dispatch",
            awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
            dispatchProjectIds: ["proj-a"],
            pluginToolPolicy: { mode: "allowlist", tools: ["todo__*"] },
          });
          yield* leaders.updateLeader(navAllowlist.id, { pinnedThreadId: `xtwork-leader-${navAllowlist.id}-p1` });
          const scheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: {
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
            } as never,
          });
          const crew = yield* scheduler.requestCrewDispatch({
            leaderId: navAllowlist.id,
            projectId: "proj-a",
            title: "Crew Inherit Plugins",
            prompt: "Run todo tools",
            parentThreadId: `xtwork-leader-${navAllowlist.id}-p1`,
            clientRequestId: "cr-crew-plug",
            callerOrigin: "desktop_user",
          });
          expect(crew.status).toBe("launched");

          setActiveXtworkPolicyHook({
            isProtectedThread: leaders.isProtectedThreadSync,
            resolveProviderPolicy: leaders.resolveProviderPolicySync,
            hasPersistedRunPolicy: leaders.hasRunPolicySync,
            bindRunPolicyInTxn: () => Effect.die("unused"),
            publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
            recordNativeThreadPolicy: () => Effect.die("unused"),
            getProtectedContext: leaders.getProtectedContextSync,
            findLeaderByDesktopThread: leaders.findLeaderByDesktopThreadSync,
            findLeaderByCrewThread: (tid) => {
              const row = scheduler.getCrewByThreadIdSync(tid);
              return row ? leaders.findLeaderByIdSync(row.leaderId) : undefined;
            },
            getCrewRunByThread: (tid) => {
              const row = scheduler.getCrewByThreadIdSync(tid);
              return row ? { crew: row, leader: leaders.findLeaderByIdSync(row.leaderId) } : undefined;
            },
            findLeaderById: leaders.findLeaderByIdSync,
            getRunPolicy: leaders.getRunPolicySync,
            resolveRunTriggerOrigin: leaders.resolveRunTriggerOriginSync,
          });

          const tools: PluginTool[] = [
            {
              name: "todo__list",
              title: "List todos",
              description: "List todos",
              readOnly: true,
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "obsidian__write",
              title: "Write obsidian",
              description: "Write obsidian",
              inputSchema: { type: "object", properties: {} },
            },
          ];
          const host = {
            onEvent: () => () => undefined,
            list: async () => tools,
            invoke: async (name: string) => ({ ok: true, name }),
          } as unknown as XtworkPluginHost;
          const plugins = makeXtworkPlugins({ host });
          const activeThread = ThreadId.make(crew.crew.threadId);
          const dynamicMiddleware = McpServer.middleware<{
            provides: McpInvocationContext.McpInvocationContext;
          }>()(
            (effect) =>
              Effect.provideService(effect, McpInvocationContext.McpInvocationContext, {
                environmentId: EnvironmentId.make("env-1"),
                capabilities: new Set<never>(),
                issuedAt: 0,
                requestNamespace: "ns",
                thread: {
                  threadId: activeThread,
                  runId: RunId.make("run-crew-plug-1"),
                  providerSessionId: `sess-${activeThread}`,
                  providerInstanceId: ProviderInstanceId.make("pi"),
                },
                client: undefined,
              }),
            { global: true },
          );
          const httpLayer = McpServer.layerHttp({
            name: "crew-plugin-test",
            version: "1.0.0",
            path: "/mcp",
            protocols: [McpProtocol.v2025_06_18],
            registrations: Layer.mergeAll(
              XtworkPluginMcp.layer,
              XtworkPluginMcp.visibilityLayer,
              dynamicMiddleware,
            ),
          }).pipe(
            Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
            Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
          );
          const { handler, dispose } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(httpLayer, { disableLogger: true })),
            ({ dispose }) => Effect.promise(dispose),
          );
          try {
            const headers = {
              accept: "application/json, text/event-stream",
              "content-type": "application/json",
            };
            const initRes = yield* Effect.promise(() =>
              handler(
                new Request("http://t3.test/mcp", {
                  method: "POST",
                  headers,
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "initialize",
                    params: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo: { name: "test", version: "1.0.0" },
                    },
                  }),
                }),
              ),
            );
            const sid = initRes.headers.get("mcp-session-id")!;
            const listRes = yield* Effect.promise(() =>
              handler(
                new Request("http://t3.test/mcp", {
                  method: "POST",
                  headers: { ...headers, "mcp-session-id": sid },
                  body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                }),
              ),
            );
            const listJson = (yield* Effect.promise(() => listRes.json())) as {
              result: { tools: Array<{ name: string }> };
            };
            const toolNames = listJson.result.tools.map((t) => t.name);
            expect(toolNames).toContain("todo__list");
            expect(toolNames).not.toContain("obsidian__write");

            const blockedCrewCall = yield* Effect.promise(() =>
              handler(
                new Request("http://t3.test/mcp", {
                  method: "POST",
                  headers: { ...headers, "mcp-session-id": sid },
                  body: JSON.stringify({
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: { name: "obsidian__write", arguments: {} },
                  }),
                }),
              ),
            );
            const callJson = (yield* Effect.promise(() => blockedCrewCall.json())) as {
              result?: { isError?: boolean };
              error?: { message: string };
            };
            expect(callJson.error ?? callJson.result?.isError).toBeTruthy();

            yield* scheduler.cancelCrew({ crewId: crew.crew.crewId, leaderId: navAllowlist.id });

            const crewWriteLeader = yield* leaders.createLeader({
              id: "leader-crew-write",
              name: "Crew Write Inherit",
              capabilityTier: "scoped_dispatch",
              awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
              dispatchProjectIds: ["proj-a"],
              pluginToolPolicy: { mode: "inherit" },
            });
            yield* leaders.updateLeader(crewWriteLeader.id, {
              pinnedThreadId: `xtwork-leader-${crewWriteLeader.id}-p1`,
            });
            const crewWrite = yield* scheduler.requestCrewDispatch({
              leaderId: crewWriteLeader.id,
              projectId: "proj-a",
              title: "Crew Inherit Write With RunId",
              prompt: "Allow write plugin consistently",
              parentThreadId: `xtwork-leader-${crewWriteLeader.id}-p1`,
              clientRequestId: "cr-crew-write-runid",
              callerOrigin: "desktop_user",
            });
            expect(crewWrite.status).toBe("launched");
            expect(crewWrite.crew.state).toBe("running");
            yield* leaders.attachRunId(
              `crew-launch:${crewWrite.crew.crewId}:e${crewWrite.crew.leaseEpoch}`,
              "run-crew-write-1",
            );
            const writeThread = ThreadId.make(crewWrite.crew.threadId);
            const writeDynamicMw = McpServer.middleware<{
              provides: McpInvocationContext.McpInvocationContext;
            }>()(
              (effect) =>
                Effect.provideService(effect, McpInvocationContext.McpInvocationContext, {
                  environmentId: EnvironmentId.make("env-1"),
                  capabilities: new Set<never>(),
                  issuedAt: 0,
                  requestNamespace: "ns-write",
                  thread: {
                    threadId: writeThread,
                    runId: RunId.make("run-crew-write-1"),
                    providerSessionId: `sess-${writeThread}`,
                    providerInstanceId: ProviderInstanceId.make("pi"),
                  },
                  client: undefined,
                }),
              { global: true },
            );
            const writeHttpLayer = McpServer.layerHttp({
              name: "crew-write-plugin-test",
              version: "1.0.0",
              path: "/mcp",
              protocols: [McpProtocol.v2025_06_18],
              registrations: Layer.mergeAll(
                XtworkPluginMcp.layer,
                XtworkPluginMcp.visibilityLayer,
                writeDynamicMw,
              ),
            }).pipe(
              Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
              Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
            );
            const writeSrv = HttpRouter.toWebHandler(writeHttpLayer, { disableLogger: true });
            try {
              const wInit = yield* Effect.promise(() =>
                writeSrv.handler(
                  new Request("http://t3.test/mcp", {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      method: "initialize",
                      params: {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: { name: "test", version: "1.0.0" },
                      },
                    }),
                  }),
                ),
              );
              const wSid = wInit.headers.get("mcp-session-id")!;
              const wCall = yield* Effect.promise(() =>
                writeSrv.handler(
                  new Request("http://t3.test/mcp", {
                    method: "POST",
                    headers: { ...headers, "mcp-session-id": wSid },
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 2,
                      method: "tools/call",
                      params: { name: "obsidian__write", arguments: {} },
                    }),
                  }),
                ),
              );
              const wCallJson = (yield* Effect.promise(() => wCall.json())) as {
                result?: { isError?: boolean };
                error?: { message: string };
              };
              expect(wCallJson.error).toBeUndefined();
              expect(wCallJson.result?.isError).toBe(false);
            } finally {
              yield* Effect.promise(() => writeSrv.dispose());
            }

            const unknownCrewThread = ThreadId.make("xtwork-crew-unknown-missing");
            const unknownMw = McpServer.middleware<{
              provides: McpInvocationContext.McpInvocationContext;
            }>()(
              (effect) =>
                Effect.provideService(effect, McpInvocationContext.McpInvocationContext, {
                  environmentId: EnvironmentId.make("env-1"),
                  capabilities: new Set<never>(),
                  issuedAt: 0,
                  requestNamespace: "ns-unk",
                  thread: {
                    threadId: unknownCrewThread,
                    runId: RunId.make("run-unk-1"),
                    providerSessionId: `sess-${unknownCrewThread}`,
                    providerInstanceId: ProviderInstanceId.make("pi"),
                  },
                  client: undefined,
                }),
              { global: true },
            );
            const unkHttpLayer = McpServer.layerHttp({
              name: "crew-unknown-plugin-test",
              version: "1.0.0",
              path: "/mcp",
              protocols: [McpProtocol.v2025_06_18],
              registrations: Layer.mergeAll(
                XtworkPluginMcp.layer,
                XtworkPluginMcp.visibilityLayer,
                unknownMw,
              ),
            }).pipe(
              Layer.provide(Layer.succeed(XtworkPlugins, plugins)),
              Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))),
            );
            const unkSrv = HttpRouter.toWebHandler(unkHttpLayer, { disableLogger: true });
            try {
              const uInit = yield* Effect.promise(() =>
                unkSrv.handler(
                  new Request("http://t3.test/mcp", {
                    method: "POST",
                    headers,
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      method: "initialize",
                      params: {
                        protocolVersion: "2025-06-18",
                        capabilities: {},
                        clientInfo: { name: "test", version: "1.0.0" },
                      },
                    }),
                  }),
                ),
              );
              const uSid = uInit.headers.get("mcp-session-id")!;
              const uList = yield* Effect.promise(() =>
                unkSrv.handler(
                  new Request("http://t3.test/mcp", {
                    method: "POST",
                    headers: { ...headers, "mcp-session-id": uSid },
                    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
                  }),
                ),
              );
              const uListJson = (yield* Effect.promise(() => uList.json())) as {
                result: { tools: Array<{ name: string }> };
              };
              const uToolNames = uListJson.result.tools.map((t) => t.name);
              expect(uToolNames).not.toContain("todo__list");
              expect(uToolNames).not.toContain("obsidian__write");
              const uCall = yield* Effect.promise(() =>
                unkSrv.handler(
                  new Request("http://t3.test/mcp", {
                    method: "POST",
                    headers: { ...headers, "mcp-session-id": uSid },
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 3,
                      method: "tools/call",
                      params: { name: "todo__list", arguments: {} },
                    }),
                  }),
                ),
              );
              const uCallJson = (yield* Effect.promise(() => uCall.json())) as {
                result?: { isError?: boolean };
                error?: { message: string };
              };
              expect(uCallJson.error ?? uCallJson.result?.isError).toBeTruthy();
            } finally {
              yield* Effect.promise(() => unkSrv.dispose());
            }
          } finally {
            setActiveXtworkPolicyHook(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-2 Slice 3 gaps: legacy client_request_id migration, mid-launch revocation interrupt, waiting status & 90s vanished settle, read-only prepareArchive, delegation dispatchKey mismatch & fail-closed, deterministic digest without fake dispatch, subdirectory patrol scoping, empty gh stdout error, and patrol-wake anti-loop", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice3-r2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`CREATE TABLE xtwork_crew_runs (
            crew_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL UNIQUE,
            leader_id TEXT NOT NULL,
            item_id TEXT,
            project_id TEXT NOT NULL,
            parent_thread_id TEXT NOT NULL,
            parent_run_id TEXT,
            client_request_id TEXT NOT NULL UNIQUE,
            title TEXT NOT NULL,
            prompt TEXT NOT NULL,
            state TEXT NOT NULL,
            approval_grant TEXT NOT NULL,
            lease_epoch INTEGER NOT NULL DEFAULT 0,
            lease_expires_at INTEGER,
            auto_coding_used INTEGER NOT NULL DEFAULT 0,
            terminal_outcome TEXT,
            digest_state TEXT NOT NULL DEFAULT 'none',
            digest_due_at INTEGER,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`;
          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.ensureDefaultLeader();
          const l2 = yield* leaders.createLeader({
            id: "leader-legacy-2",
            name: "Legacy Peer",
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-a"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(l1.id, {
            pinnedThreadId: "xtwork-leader-default-mig",
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-a", "proj-b"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(l2.id, {
            pinnedThreadId: "xtwork-leader-legacy2-mig",
          });
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          const interrupted: Array<Record<string, unknown>> = [];
          const dispatchedCmds: Array<Record<string, unknown>> = [];
          const waitRuns = new Map<string, Array<{ id: RunId; status: string }>>();
          const schedNoOrch = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
          });
          const c1 = yield* schedNoOrch.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "Same Key L1",
            prompt: "Run L1",
            parentThreadId: "xtwork-leader-default-mig",
            clientRequestId: "shared-req-key",
            callerOrigin: "desktop_user",
          });
          const c2 = yield* schedNoOrch.requestCrewDispatch({
            leaderId: l2.id,
            projectId: "proj-a",
            title: "Same Key L2",
            prompt: "Run L2",
            parentThreadId: "xtwork-leader-legacy2-mig",
            clientRequestId: "shared-req-key",
            callerOrigin: "desktop_user",
          });
          expect(c1.crew.crewId).not.toBe(c2.crew.crewId);
          yield* schedNoOrch.cancelCrew({ crewId: c2.crew.crewId, leaderId: l2.id });

          const digestNow1 = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE xtwork_crew_runs
            SET state = 'completed', digest_state = 'pending', digest_due_at = ${digestNow1 - 1000}
            WHERE crew_id = ${c1.crew.crewId}
          `;
          const digestWithoutOrch = yield* schedNoOrch.flushPendingDigests(digestNow1);
          expect(digestWithoutOrch).toBe(0);
          expect((yield* schedNoOrch.getCrew(c1.crew.crewId))?.digestState).toBe("pending");

          const sched = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: {
              dispatch: (cmd: Record<string, unknown>) => {
                if (cmd.type === "run.interrupt") {
                  interrupted.push(cmd);
                  const tid = String(cmd.threadId ?? "");
                  const rid = String(cmd.runId ?? "");
                  const list = waitRuns.get(tid);
                  if (list) {
                    waitRuns.set(
                      tid,
                      list.map((r) => (r.id === rid ? { ...r, status: "interrupted" } : r)),
                    );
                  }
                  return Effect.succeed({
                    sequence: interrupted.length,
                    storedEvents: [{ event: { type: "run.interrupted", payload: { id: cmd.runId } } }],
                  });
                }
                dispatchedCmds.push(cmd);
                if (cmd.type === "thread.create" && String(cmd.title).includes("MidRevoke")) {
                  waitRuns.set(String(cmd.threadId), [{ id: RunId.make("run-mid-revoke"), status: "waiting" }]);
                  return leaders
                    .updateLeader(l1.id, { dispatchProjectIds: [] })
                    .pipe(Effect.as({ sequence: dispatchedCmds.length, storedEvents: [] }));
                }
                if (cmd.type === "thread.create" && String(cmd.title).includes("WaitCancel")) {
                  waitRuns.set(String(cmd.threadId), [{ id: RunId.make("run-waiting-1"), status: "waiting" }]);
                }
                if (cmd.type === "message.dispatch" && String(cmd.commandId).startsWith("crew-digest:")) {
                  return Effect.succeed({ sequence: dispatchedCmds.length, storedEvents: [] });
                }
                return Effect.succeed({ sequence: dispatchedCmds.length, storedEvents: [] });
              },
              getThreadRecords: (threadId: ThreadId) =>
                Effect.succeed({ runs: waitRuns.get(threadId as string) ?? [] }),
            } as never,
          });

          const midRevoke = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "MidRevoke",
            prompt: "Will lose whitelist mid-launch",
            parentThreadId: "xtwork-leader-default-mig",
            clientRequestId: "cr-mid-revoke",
            callerOrigin: "desktop_user",
          });
          expect(midRevoke.crew.state).toBe("cancelled");
          expect(interrupted.some((cmd) => cmd.threadId === midRevoke.crew.threadId)).toBe(true);

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-b"] });
          const waitCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-b",
            title: "WaitCancel",
            prompt: "Waiting turn test",
            parentThreadId: "xtwork-leader-default-mig",
            clientRequestId: "cr-wait-cancel",
            callerOrigin: "desktop_user",
          });
          expect(waitCrew.crew.state).toBe("running");
          const reconcileNow = yield* Clock.currentTimeMillis;
          yield* sched.reconcileCrewRuns(reconcileNow);
          expect((yield* sched.getCrew(waitCrew.crew.crewId))?.state).toBe("running");

          yield* sched.cancelCrew({
            crewId: waitCrew.crew.crewId,
            leaderId: l1.id,
            reason: "Cancel waiting run",
          });
          expect(interrupted.some((cmd) => cmd.threadId === waitCrew.crew.threadId)).toBe(true);

          const orphanCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-b",
            title: "VanishOrphan",
            prompt: "Orphan vanishes",
            parentThreadId: "xtwork-leader-default-mig",
            clientRequestId: "cr-vanish-orphan",
            callerOrigin: "desktop_user",
          });
          const orphanNow = yield* Clock.currentTimeMillis;
          const staleTime = orphanNow - 95_000;
          yield* sql`
            UPDATE xtwork_crew_runs
            SET updated_at = ${staleTime}
            WHERE crew_id = ${orphanCrew.crew.crewId}
          `;
          yield* sched.reconcileCrewRuns(orphanNow);
          expect((yield* sched.getCrew(orphanCrew.crew.crewId))?.state).toBe("failed");

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: [] });
          const queuedBeforeArchive = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "QueuedArchiveSafe",
            prompt: "Keep state unchanged",
            parentThreadId: "xtwork-leader-default-mig",
            clientRequestId: "cr-archive-readonly",
            callerOrigin: "desktop_user",
          });
          expect(queuedBeforeArchive.crew.state).toBe("pending_approval");
          yield* sql`UPDATE xtwork_crew_runs SET state = 'queued' WHERE crew_id = ${queuedBeforeArchive.crew.crewId}`;
          const archiveCheck = yield* sched.prepareArchiveForLeader(l1.id);
          expect(archiveCheck.blocked).toBe(true);
          expect((yield* sched.getCrew(queuedBeforeArchive.crew.crewId))?.state).toBe("queued");

          yield* sched.cancelCrew({ crewId: queuedBeforeArchive.crew.crewId, leaderId: l1.id });
          const activeCrewDel = yield* leaders.updateLeader(l2.id, { dispatchProjectIds: ["proj-a"] });
          const delCrew = yield* sched.requestCrewDispatch({
            leaderId: activeCrewDel!.id,
            projectId: "proj-a",
            title: "Delegation Key",
            prompt: "Delegate once",
            parentThreadId: "xtwork-leader-legacy2-mig",
            clientRequestId: "cr-del-fp",
            callerOrigin: "desktop_user",
          });
          class CrewDelegationTestError extends Schema.TaggedError<
            CrewDelegationTestError,
            { readonly brand: unique symbol }
          >()("CrewDelegationTestError", {
            message: Schema.String,
          }) {}
          yield* sched.withAutoDelegation(
            delCrew.crew.threadId,
            null,
            Effect.void,
            (message) => new CrewDelegationTestError({ message }),
            "idem-key-fp",
            "local:cmd-a",
          );
          const mismatchedRetry = yield* sched
            .withAutoDelegation(
              delCrew.crew.threadId,
              null,
              Effect.void,
              (message) => new CrewDelegationTestError({ message }),
              "idem-key-fp",
              "remote:sess2:env1:proj-b:idem-key-fp",
            )
            .pipe(Effect.result);
          expect(mismatchedRetry._tag).toBe("Failure");
          setActiveCrewHookController(undefined);
          const uninitGate = yield* checkNavigatorDelegationAllowedHook(delCrew.crew.threadId, null, "x");
          expect(uninitGate.allowed).toBe(false);

          yield* sched.cancelCrew({ crewId: delCrew.crew.crewId, leaderId: l2.id });
          const digestNow2 = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE xtwork_crew_runs SET state = 'completed', digest_state = 'pending', digest_due_at = ${digestNow2 - 1000}
            WHERE crew_id = ${c1.crew.crewId}
          `;
          yield* sched.flushPendingDigests(digestNow2);
          const firstDigestCmd = dispatchedCmds.find((c) => String(c.commandId).startsWith("crew-digest:"));
          expect(firstDigestCmd).toBeDefined();
          yield* sql`UPDATE xtwork_crew_runs SET digest_state = 'pending' WHERE crew_id = ${c1.crew.crewId}`;
          yield* sched.flushPendingDigests(digestNow2);
          const digestCmds = dispatchedCmds.filter((c) => String(c.commandId).startsWith("crew-digest:"));
          expect(digestCmds.length).toBeGreaterThanOrEqual(2);
          expect(digestCmds[digestCmds.length - 1]!.commandId).toBe(firstDigestCmd!.commandId);

          const repoRoot = join(tempDir, "mono");
          const subPkg = join(repoRoot, "packages", "sub-pkg");
          yield* Effect.promise(() => mkdir(subPkg, { recursive: true }));
          execFileSync("git", ["init"], { cwd: repoRoot });
          let ghCalledInSubdir = false;
          let revListCalled = false;
          const patrolSvc = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-sub"), title: "SubPkg", workspaceRoot: subPkg } as never,
                ]),
            } as never,
            orchestrator: {
              dispatch: (cmd: Record<string, unknown>) => {
                dispatchedCmds.push(cmd);
                return Effect.succeed({ sequence: dispatchedCmds.length, storedEvents: [] });
              },
            } as never,
            commandRunner: async ({ command, args }) => {
              if (command === "git" && args[0] === "rev-parse") {
                return { stdout: `${repoRoot}\n`, stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "status") {
                return { stdout: "", stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "rev-list") {
                revListCalled = true;
                return { stdout: "3\t2\n", stderr: "", ok: true };
              }
              if (command === "gh") {
                ghCalledInSubdir = true;
                return { stdout: JSON.stringify([{ number: 99, title: "Parent repo PR" }]), stderr: "", ok: true };
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });
          yield* leaders.updateLeader(l2.id, { awarenessScope: { kind: "projects", projectIds: ["proj-sub"] } });
          const subGitPatrol = yield* patrolSvc.createPatrol({
            leaderId: l2.id,
            name: "Sub Git",
            kind: "git_repo_health",
            projectIds: ["proj-sub"],
          });
          const subGitRun = yield* patrolSvc.runPatrolNow(subGitPatrol.id, l2.id);
          expect(subGitRun.outcome).toBe("silent_clean");
          expect(revListCalled).toBe(false);

          const subPrPatrol = yield* patrolSvc.createPatrol({
            leaderId: l2.id,
            name: "Sub PR",
            kind: "pr_ci_watch",
            projectIds: ["proj-sub"],
          });
          const subPrRun = yield* patrolSvc.runPatrolNow(subPrPatrol.id, l2.id);
          expect(subPrRun.outcome).toBe("silent_clean");
          expect(ghCalledInSubdir).toBe(false);

          const emptyGhPatrolSvc = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-root"), title: "RepoRoot", workspaceRoot: repoRoot } as never,
                ]),
            } as never,
            commandRunner: async ({ command, args }) => {
              if (command === "git" && args[0] === "rev-parse") {
                return { stdout: `${repoRoot}\n`, stderr: "", ok: true };
              }
              if (command === "gh") {
                return { stdout: "   \n", stderr: "", ok: true };
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });
          yield* leaders.updateLeader(l2.id, { awarenessScope: { kind: "projects", projectIds: ["proj-root"] } });
          const emptyGhPatrol = yield* emptyGhPatrolSvc.createPatrol({
            leaderId: l2.id,
            name: "Empty GH",
            kind: "pr_ci_watch",
            projectIds: ["proj-root"],
          });
          const emptyGhRun = yield* emptyGhPatrolSvc.runPatrolNow(emptyGhPatrol.id, l2.id);
          expect(emptyGhRun.outcome).toBe("error");
          expect((yield* emptyGhPatrolSvc.getPatrol(emptyGhPatrol.id))?.lastStatus).toBe("error");

          const wakeItemSvc = yield* makeNavigatorPatrolService({
            leaders,
            items,
            orchestrator: {
              dispatch: (cmd: Record<string, unknown>) => {
                dispatchedCmds.push(cmd);
                return Effect.succeed({
                  sequence: dispatchedCmds.length,
                  storedEvents: [
                    {
                      event: {
                        type: "run.created",
                        payload: { id: "run-patrol-wake-1" },
                      },
                    },
                  ],
                });
              },
            } as never,
          });
          const loopPatrol = yield* wakeItemSvc.createPatrol({
            leaderId: l2.id,
            name: "Anti-loop digest",
            kind: "custom_digest",
            config: { wakeLlmOnDelta: true },
          });
          yield* items.createItem({
            leaderId: l2.id,
            title: "User initial item",
            doneMeans: "Ack",
            actorKind: "owner",
          });
          const firstDigestWake = yield* wakeItemSvc.runPatrolNow(loopPatrol.id, l2.id);
          expect(firstDigestWake.outcome).toBe("woke_llm");
          yield* leaders.attachRunId(
            `patrol-wake:${loopPatrol.id}:${firstDigestWake.startedAt}`,
            "run-patrol-wake-1",
          ).pipe(Effect.orElseSucceed(() => undefined));
          const fakePatrolPolicyCmd = `patrol-wake:${loopPatrol.id}:123`;
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: fakePatrolPolicyCmd,
            runId: "run-patrol-flag-check",
            threadId: "xtwork-leader-legacy2-mig",
            context: {
              source: "desktop",
              triggerOrigin: "auto",
              leaderId: l2.id,
              bindingId: null,
              bindingEpoch: null,
              connectionId: null,
              chatId: null,
              chatKind: "dm",
              senderRole: "owner",
              replyAudience: "local_only",
              isolatedWorkspaceRoot: null,
              companionScope: "private",
            },
          });
          const { setActiveXtworkPolicyHook: setPolicyHook, XtworkIm: _imUnused, ..._rest } = yield* Effect.promise(
            () => import("./XtworkImService.ts"),
          );
          setPolicyHook({
            isProtectedThread: leaders.isProtectedThreadSync,
            resolveProviderPolicy: leaders.resolveProviderPolicySync,
            hasPersistedRunPolicy: leaders.hasRunPolicySync,
            bindRunPolicyInTxn: () => Effect.die("unused"),
            publishBoundRunPolicySync: leaders.publishBoundRunPolicySync,
            recordNativeThreadPolicy: () => Effect.die("unused"),
            getProtectedContext: leaders.getProtectedContextSync,
            findLeaderByDesktopThread: leaders.findLeaderByDesktopThreadSync,
            findLeaderById: leaders.findLeaderByIdSync,
            getRunPolicy: leaders.getRunPolicySync,
            resolveRunTriggerOrigin: leaders.resolveRunTriggerOriginSync,
          });
          const { runNavigatorTool } = yield* Effect.promise(() => import("./XtworkNavigatorMcp.ts"));
          const flaggedByPatrol = yield* runNavigatorTool(
            {
              leaders,
              items,
              inquiries,
              home: new (yield* Effect.promise(() => import("./XtworkNavigatorHome.ts"))).XtworkNavigatorHome(tempDir),
              crewScheduler: sched,
              patrols: wakeItemSvc,
            },
            {
              threadId: "xtwork-leader-legacy2-mig",
              runId: "run-patrol-flag-check",
              triggerOrigin: "auto",
              leaderId: l2.id,
            },
            "navigator__item_flag",
            { summary: "Flag from patrol wake" },
          );
          setPolicyHook(undefined);
          expect(flaggedByPatrol.isError).not.toBe(true);
          const secondDigest = yield* wakeItemSvc.runPatrolNow(loopPatrol.id, l2.id);
          expect(secondDigest.outcome).toBe("silent_clean");
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-3 Slice 3 gaps: queued snapshot keeps Crew running, 90s transient getThreadRecords error skips fail settlement, revoked launching recovers to cancelled+interrupt, mid-launch revocation interrupts via dispatchedRunId even on read error, cancelled/unknown Crew fail delegation gate, concurrent same-key retry preserves quota, git probe error skips gh, and concurrent runPatrolNow serializes alerts", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice3-r3-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(l1.id, {
            pinnedThreadId: `xtwork-leader-${l1.id}-r3s3`,
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-q", "proj-m"],
            capabilityTier: "scoped_dispatch",
          });
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          let snapshotThreads: AgentAwarenessThread[] = [];
          let throwRecordsFor = new Set<string>();
          const interrupts: Array<Record<string, unknown>> = [];
          let runSeq = 0;

          const makeOrch = () => ({
            getThreadRecords: (threadId: ThreadId) => {
              if (throwRecordsFor.has(threadId as string)) {
                return Effect.fail(imError("transient projection read error"));
              }
              return Effect.succeed({ runs: [] });
            },
            dispatch: (cmd: Record<string, unknown>) => {
              if (cmd.type === "run.interrupt") {
                interrupts.push(cmd);
                return Effect.succeed({
                  sequence: interrupts.length,
                  storedEvents: [{ event: { type: "run.interrupted", payload: { id: cmd.runId } } }],
                });
              }
              runSeq += 1;
              const runId = RunId.make(`run-r3s3-${runSeq}`);
              if (cmd.type === "thread.create" && String(cmd.title).includes("MidRevokeFailRead")) {
                throwRecordsFor.add(String(cmd.threadId));
                return leaders
                  .updateLeader(l1.id, { dispatchProjectIds: ["proj-q"] })
                  .pipe(
                    Effect.as({
                      sequence: runSeq,
                      storedEvents: [{ event: { type: "run.created", payload: { id: runId } } }],
                    }),
                  );
              }
              return Effect.succeed({
                sequence: runSeq,
                storedEvents:
                  cmd.type === "thread.create"
                    ? [{ event: { type: "run.created", payload: { id: runId } } }]
                    : [],
              });
            },
          });

          const projection = {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          };

          const sched = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: makeOrch() as never,
            projection: projection as never,
          });

          const queuedSnapCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Queued Snapshot Stay Running",
            prompt: "Keep running when snapshot status is queued",
            parentThreadId: `xtwork-leader-${l1.id}-r3s3`,
            clientRequestId: "cr-r3-queued-snap",
            callerOrigin: "desktop_user",
          });
          expect(queuedSnapCrew.crew.state).toBe("running");

          const nowSnap = DateTime.nowUnsafe();
          snapshotThreads = [
            {
              id: ThreadId.make(queuedSnapCrew.crew.threadId),
              projectId: ProjectId.make("proj-q"),
              title: "Queued Snapshot Stay Running",
              status: "running",
              activityRunStatus: "queued",
              lineage: {
                parentThreadId: null,
                rootThreadId: ThreadId.make(queuedSnapCrew.crew.threadId),
                relationshipToParent: null,
              },
              latestRunBackgroundWake: false,
              latestRunStopRequested: false,
              modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
              pendingBackgroundTasks: [],
              pendingRuntimeRequest: null,
              settledOverride: null,
              creationSource: "web",
              archivedAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              pendingGuestMessageCount: 0,
              hasActionableProposedPlan: false,
              activeRunId: RunId.make("run-r3s3-1"),
              latestRunId: null,
              latestRunCompletedAt: null,
              updatedAt: nowSnap,
            } as unknown as AgentAwarenessThread,
          ];
          const secondSameProj = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Second Same Project Should Queue",
            prompt: "Must stay queued while first is queued/running",
            parentThreadId: `xtwork-leader-${l1.id}-r3s3`,
            clientRequestId: "cr-r3-second-proj",
            callerOrigin: "desktop_user",
          });
          expect((yield* sched.getCrew(queuedSnapCrew.crew.crewId))?.state).toBe("running");
          expect(secondSameProj.crew.state).toBe("queued");

          snapshotThreads = [];
          throwRecordsFor.add(queuedSnapCrew.crew.threadId);
          const future90s = queuedSnapCrew.crew.updatedAt + 95_000;
          yield* sched.reconcileCrewRuns(future90s);
          expect((yield* sched.getCrew(queuedSnapCrew.crew.crewId))?.state).toBe("running");
          throwRecordsFor.delete(queuedSnapCrew.crew.threadId);

          const midRevFailRead = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-m",
            title: "MidRevokeFailRead",
            prompt: "Interrupt via dispatchedRunId even if getThreadRecords fails",
            parentThreadId: `xtwork-leader-${l1.id}-r3s3`,
            clientRequestId: "cr-r3-mid-failread",
            callerOrigin: "desktop_user",
          });
          expect(midRevFailRead.crew.state).toBe("cancelled");
          expect(interrupts.some((cmd) => cmd.threadId === midRevFailRead.crew.threadId)).toBe(true);
          throwRecordsFor.delete(midRevFailRead.crew.threadId);

          yield* sched.cancelCrew({ crewId: queuedSnapCrew.crew.crewId, leaderId: l1.id });
          yield* sched.cancelCrew({ crewId: secondSameProj.crew.crewId, leaderId: l1.id });

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-q"] });
          const recovCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Launching Recovery Revoked",
            prompt: "Cancel and interrupt when revoked before recovery",
            parentThreadId: `xtwork-leader-${l1.id}-r3s3`,
            clientRequestId: "cr-r3-launching-rev",
            callerOrigin: "desktop_user",
          });
          const recovNow = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE xtwork_crew_runs
            SET state = 'launching', dispatched_run_id = NULL, lease_expires_at = ${recovNow + 60_000}
            WHERE crew_id = ${recovCrew.crew.crewId}
          `;
          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: [] });
          snapshotThreads = [
            {
              id: ThreadId.make(recovCrew.crew.threadId),
              projectId: ProjectId.make("proj-q"),
              title: "Launching Recovery Revoked",
              status: "running",
              activityRunStatus: "running",
              lineage: {
                parentThreadId: null,
                rootThreadId: ThreadId.make(recovCrew.crew.threadId),
                relationshipToParent: null,
              },
              latestRunBackgroundWake: false,
              latestRunStopRequested: false,
              modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
              pendingBackgroundTasks: [],
              pendingRuntimeRequest: null,
              settledOverride: null,
              creationSource: "web",
              archivedAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              pendingGuestMessageCount: 0,
              hasActionableProposedPlan: false,
              activeRunId: RunId.make("run-r3-launching"),
              latestRunId: null,
              latestRunCompletedAt: null,
              updatedAt: DateTime.nowUnsafe(),
            } as unknown as AgentAwarenessThread,
          ];
          const recovRuns = new Map<string, Array<{ id: RunId; status: string }>>([
            [recovCrew.crew.threadId, [{ id: RunId.make("run-r3-launching"), status: "running" }]],
          ]);
          const schedRecover = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: {
              getThreadRecords: (tid: ThreadId) => Effect.succeed({ runs: recovRuns.get(tid as string) ?? [] }),
              dispatch: (cmd: Record<string, unknown>) => {
                if (cmd.type === "run.interrupt") {
                  interrupts.push(cmd);
                  const tid = String(cmd.threadId ?? "");
                  const rid = String(cmd.runId ?? "");
                  const list = recovRuns.get(tid);
                  if (list) {
                    recovRuns.set(
                      tid,
                      list.map((r) => (r.id === rid ? { ...r, status: "interrupted" } : r)),
                    );
                  }
                  return Effect.succeed({
                    sequence: 1,
                    storedEvents: [{ event: { type: "run.interrupted", payload: { id: cmd.runId } } }],
                  });
                }
                return Effect.succeed({ sequence: 1, storedEvents: [] });
              },
            } as never,
            projection: projection as never,
          });
          yield* schedRecover.reconcileCrewRuns(yield* Clock.currentTimeMillis);
          expect((yield* schedRecover.getCrew(recovCrew.crew.crewId))?.state).toBe("cancelled");
          expect(interrupts.some((cmd) => cmd.threadId === recovCrew.crew.threadId && cmd.runId === "run-r3-launching")).toBe(true);
          snapshotThreads = [];

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-q"] });
          const delCrewR3 = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Delegation R3 Guards",
            prompt: "Concurrent key & cancelled gate",
            parentThreadId: `xtwork-leader-${l1.id}-r3s3`,
            clientRequestId: "cr-r3-del",
            callerOrigin: "desktop_user",
          });
          class R3DelErr extends Schema.TaggedError<R3DelErr, { readonly brand: unique symbol }>()(
            "R3DelErr",
            { message: Schema.String },
          ) {}
          const unknownDelGate = yield* sched.checkDelegationAllowed("xtwork-crew-nonexistent", null, "k0", "fp0");
          expect(unknownDelGate.allowed).toBe(false);

          let concAttempt = 0;
          const concBody = Effect.suspend(() => {
            concAttempt += 1;
            if (concAttempt === 1) {
              return Effect.sleep("10 millis").pipe(Effect.as("ok"));
            }
            return Effect.fail(new R3DelErr({ message: "pre-dispatch abort" }));
          });
          const [concWin, concLose] = yield* Effect.all(
            [
              sched
                .withAutoDelegation(
                  delCrewR3.crew.threadId,
                  null,
                  concBody,
                  (message) => new R3DelErr({ message }),
                  "conc-same-key",
                  "local:cmd-conc",
                )
                .pipe(Effect.result),
              sched
                .withAutoDelegation(
                  delCrewR3.crew.threadId,
                  null,
                  concBody,
                  (message) => new R3DelErr({ message }),
                  "conc-same-key",
                  "local:cmd-conc",
                )
                .pipe(Effect.result),
            ],
            { concurrency: "unbounded" },
          );
          expect(concWin._tag).toBe("Success");
          expect(concLose._tag).toBe("Failure");
          expect((yield* sched.getCrew(delCrewR3.crew.crewId))?.autoCodingUsed).toBe(1);
          const secondNewDelKey = yield* sched
            .withAutoDelegation(
              delCrewR3.crew.threadId,
              null,
              Effect.succeed("should-block"),
              (message) => new R3DelErr({ message }),
              "brand-new-key",
              "local:cmd-2",
            )
            .pipe(Effect.result);
          expect(secondNewDelKey._tag).toBe("Failure");

          yield* sched.cancelCrew({ crewId: delCrewR3.crew.crewId, leaderId: l1.id });
          expect((yield* sched.checkDelegationAllowed(delCrewR3.crew.threadId, null, "conc-same-key", "local:cmd-conc")).allowed).toBe(false);
          const cancelledReuseRes = yield* sched
            .withAutoDelegation(
              delCrewR3.crew.threadId,
              null,
              Effect.succeed("never"),
              (message) => new R3DelErr({ message }),
              "conc-same-key",
              "local:cmd-conc",
            )
            .pipe(Effect.result);
          expect(cancelledReuseRes._tag).toBe("Failure");

          let ghCalledOnGitError = false;
          const gitErrPatrolSvc = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-giterr"), title: "BrokenGit", workspaceRoot: tempDir } as never,
                ]),
            } as never,
            commandRunner: async ({ command }) => {
              if (command === "git") {
                return { stdout: "", stderr: "fatal: git timeout / dubious ownership", ok: false };
              }
              if (command === "gh") {
                ghCalledOnGitError = true;
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });
          yield* leaders.updateLeader(l1.id, { awarenessScope: { kind: "projects", projectIds: ["proj-giterr"] } });
          const gitErrPatrol = yield* gitErrPatrolSvc.createPatrol({
            leaderId: l1.id,
            name: "Git Err Patrol",
            kind: "pr_ci_watch",
            projectIds: ["proj-giterr"],
          });
          const gitErrRun = yield* gitErrPatrolSvc.runPatrolNow(gitErrPatrol.id, l1.id);
          expect(gitErrRun.outcome).toBe("error");
          expect(ghCalledOnGitError).toBe(false);

          let patrolWakeDispatches = 0;
          const raceRepoRoot = join(tempDir, "race-repo");
          yield* Effect.promise(() => mkdir(raceRepoRoot, { recursive: true }));
          const concPatrolSvc = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-race"), title: "RaceRepo", workspaceRoot: raceRepoRoot } as never,
                ]),
            } as never,
            orchestrator: {
              dispatch: () => {
                patrolWakeDispatches += 1;
                return Effect.succeed({ sequence: patrolWakeDispatches, storedEvents: [] });
              },
            } as never,
            commandRunner: async ({ command, args }) => {
              if (command === "git" && args[0] === "rev-parse") {
                await new Promise((r) => setTimeout(r, 25));
                return { stdout: `${raceRepoRoot}\n`, stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "status") {
                return { stdout: " M src/app.ts\n", stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "rev-list") {
                return { stdout: "1\t0\n", stderr: "", ok: true };
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });
          yield* leaders.updateLeader(l1.id, { awarenessScope: { kind: "projects", projectIds: ["proj-race"] } });
          const concPatrol = yield* concPatrolSvc.createPatrol({
            leaderId: l1.id,
            name: "Serialized Patrol Lock",
            kind: "git_repo_health",
            projectIds: ["proj-race"],
            config: { wakeLlmOnDelta: true },
          });
          const [runA, runB] = yield* Effect.all(
            [concPatrolSvc.runPatrolNow(concPatrol.id, l1.id), concPatrolSvc.runPatrolNow(concPatrol.id, l1.id)],
            { concurrency: "unbounded" },
          );
          const outcomes = [runA.outcome, runB.outcome].sort();
          expect(outcomes).toEqual(["silent_clean", "woke_llm"]);
          expect(patrolWakeDispatches).toBe(1);
          const alertItems = yield* items.listItems({ leaderId: l1.id });
          const raceAlertItems = alertItems.filter((i) => i.title === "[巡检] Serialized Patrol Lock");
          expect(raceAlertItems).toHaveLength(1);
          const raceAlertEvents = yield* items.getItemEvents(raceAlertItems[0]!.id);
          expect(raceAlertEvents).toHaveLength(1);
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-4 Slice 3 gaps: activeFromSnapshot + legacy missing project_id enforce shared arbiter quotas, recovery revocation persists interrupt_pending across transient failures and sends queued-run.cancel/run.interrupt, pre-dispatch CAS revocation aborts dispatch, 90s ProjectionStoreThreadNotFoundError settles failed and cancelled/interrupted runs map to cancelled, withAutoDelegation rolls back on fiber interruption and rejects SQL-paused leaders, and patrols preserve partial multi-repo findings and guard appendFlagEvent failures", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice3-r4-"));
    try {
      const { makeSquadStore } = await import("./XtworkSquadStore.ts");
      const { ProjectionStoreThreadNotFoundError } = await import("../orchestration-v2/ProjectionStore.ts");
      const Fiber = await import("effect/Fiber");
      const Deferred = await import("effect/Deferred");

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const legacyNow = yield* Clock.currentTimeMillis;
          yield* sql`CREATE TABLE xtwork_squads (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT NOT NULL,
            topology TEXT NOT NULL,
            hub_leader_id TEXT NOT NULL,
            max_hops INTEGER NOT NULL,
            sequence INTEGER NOT NULL DEFAULT 0,
            frozen_items_json TEXT NOT NULL DEFAULT '[]',
            status TEXT NOT NULL DEFAULT 'active',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`;
          yield* sql`CREATE TABLE xtwork_squad_members (
            squad_id TEXT NOT NULL,
            leader_id TEXT NOT NULL,
            role_label TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'active',
            stopped_through_sequence INTEGER NOT NULL DEFAULT 0,
            frozen_items_json TEXT NOT NULL DEFAULT '[]',
            joined_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (squad_id, leader_id)
          )`;
          yield* sql`CREATE TABLE xtwork_squad_handoffs (
            handoff_id TEXT PRIMARY KEY,
            squad_id TEXT NOT NULL,
            squad_sequence INTEGER NOT NULL,
            from_leader_id TEXT NOT NULL,
            to_leader_id TEXT NOT NULL,
            parent_handoff_id TEXT,
            hop_count INTEGER NOT NULL DEFAULT 1,
            item_id TEXT,
            title TEXT NOT NULL,
            message TEXT NOT NULL,
            requested_action TEXT NOT NULL DEFAULT 'consult',
            escalation_reasons_json TEXT NOT NULL DEFAULT '[]',
            inquiry_id TEXT,
            approval_grant TEXT NOT NULL DEFAULT 'direct',
            approved_scope_hash TEXT,
            state TEXT NOT NULL,
            target_thread_id TEXT,
            target_run_id TEXT,
            lease_epoch INTEGER NOT NULL DEFAULT 0,
            lease_expires_at INTEGER,
            outcome TEXT,
            last_error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
          )`;

          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(l1.id, {
            pinnedThreadId: `xtwork-leader-${l1.id}-r4s3`,
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-arb", "proj-snap-q", "proj-free", "proj-third"],
            capabilityTier: "scoped_dispatch",
          });
          const peer = yield* leaders.createLeader({
            id: "leader-r4s3-peer",
            name: "R4S3 Peer",
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-arb"],
            capabilityTier: "scoped_dispatch",
          });
          const peerUpdated = (yield* leaders.updateLeader(peer.id, {
            pinnedThreadId: "xtwork-leader-r4s3-peer-p1",
          }))!;
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          yield* sql`
            INSERT INTO xtwork_squads (
              id, name, description, topology, hub_leader_id, max_hops, sequence, frozen_items_json, status, created_at, updated_at
            ) VALUES ('sq-r4-arb', 'Arbiter Squad', '', 'bounded_handoff', ${l1.id}, 1, 1, '[]', 'active', ${legacyNow}, ${legacyNow})
          `;
          yield* sql`
            INSERT INTO xtwork_squad_members (squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at)
            VALUES
              ('sq-r4-arb', ${l1.id}, 'hub', 'active', 0, '[]', ${legacyNow}, ${legacyNow}),
              ('sq-r4-arb', ${peerUpdated.id}, 'member', 'active', 0, '[]', ${legacyNow}, ${legacyNow})
          `;
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, title, message,
              requested_action, escalation_reasons_json, inquiry_id, approval_grant, approved_scope_hash,
              state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
              outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-v1-missing-projcol', 'sq-r4-arb', 1, ${l1.id}, ${peerUpdated.id},
              NULL, 1, NULL, 'Legacy v1 Handoff', 'Occupies proj-arb via snapshot',
              'consult', '[]', NULL, 'direct', NULL,
              'running', ${peerUpdated.pinnedThreadId!}, 'run-sqh-v1-missing', 1, NULL,
              NULL, NULL, ${legacyNow}, ${legacyNow}
            )
          `;

          const snapNow = DateTime.nowUnsafe();
          const mkSnap = (id: string, projectId: string, activityRunStatus: string | null, activeRunId: string) =>
            ({
              id: ThreadId.make(id),
              projectId: ProjectId.make(projectId),
              title: id,
              status: "running",
              activityRunStatus,
              lineage: {
                parentThreadId: null,
                rootThreadId: ThreadId.make(id),
                relationshipToParent: null,
              },
              latestRunBackgroundWake: false,
              latestRunStopRequested: false,
              modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
              pendingBackgroundTasks: [],
              pendingRuntimeRequest: null,
              settledOverride: null,
              creationSource: "web",
              archivedAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              pendingGuestMessageCount: 0,
              hasActionableProposedPlan: false,
              activeRunId: RunId.make(activeRunId),
              latestRunId: null,
              latestRunCompletedAt: null,
              updatedAt: snapNow,
            }) as unknown as AgentAwarenessThread;

          let snapshotThreads: AgentAwarenessThread[] = [
            mkSnap(peerUpdated.pinnedThreadId!, "proj-arb", "starting", "run-sqh-v1-missing"),
          ];
          const recordsByThread = new Map<string, Array<{ id: RunId; status: string }>>([
            [peerUpdated.pinnedThreadId!, [{ id: RunId.make("run-sqh-v1-missing"), status: "starting" }]],
          ]);
          const schedArb = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: {
              getThreadRecords: (tid: ThreadId) => Effect.succeed({ runs: recordsByThread.get(tid as string) ?? [] }),
              dispatch: (cmd: Record<string, unknown>) =>
                Effect.succeed({
                  sequence: 1,
                  storedEvents:
                    cmd.type === "thread.create"
                      ? [{ event: { type: "run.created", payload: { id: RunId.make("run-arb-new") } } }]
                      : [],
                }),
            } as never,
            projection: {
              getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
              getThreadShell: (tid: ThreadId) =>
                tid === peerUpdated.pinnedThreadId
                  ? Effect.succeed({
                      id: tid,
                      projectId: ProjectId.make("proj-arb"),
                      deletedAt: null,
                      archivedAt: null,
                    })
                  : Effect.succeed(null),
            } as never,
          });
          const squadsArb = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler: schedArb,
            orchestrator: {
              getThreadRecords: (tid: ThreadId) => Effect.succeed({ runs: recordsByThread.get(tid as string) ?? [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never,
            projection: {
              getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
              getThreadShell: (tid: ThreadId) =>
                tid === peerUpdated.pinnedThreadId
                  ? Effect.succeed({
                      id: tid,
                      projectId: ProjectId.make("proj-arb"),
                      deletedAt: null,
                      archivedAt: null,
                    })
                  : Effect.succeed(null),
            } as never,
          });
          const arbUsage = yield* squadsArb.getActiveSlotUsage(yield* Clock.currentTimeMillis);
          expect(arbUsage.activeCount).toBe(1);
          expect(arbUsage.activeByProject["proj-arb"]).toBe(1);

          const sameProjCrew = yield* schedArb.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-arb",
            title: "Blocked By Legacy Squad",
            prompt: "Queue behind proj-arb squad",
            parentThreadId: `xtwork-leader-${l1.id}-r4s3`,
            clientRequestId: "cr-r4-arb-same",
            callerOrigin: "desktop_user",
          });
          expect(sameProjCrew.crew.state).toBe("queued");

          const snapOnlyThreadId = "xtwork-crew-snap-only-r4";
          yield* sql`
            INSERT INTO xtwork_crew_runs (
              crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
              client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
              auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error,
              dispatched_run_id, interrupt_pending, created_at, updated_at
            ) VALUES (
              'crew-snap-active', ${snapOnlyThreadId}, ${l1.id}, NULL, 'proj-snap-q',
              ${`xtwork-leader-${l1.id}-r4s3`}, NULL, 'cr-snap-active', 'Expired Lease Active Snapshot',
              'Count via activeFromSnapshot', 'launching', 'whitelist', 1, ${legacyNow - 5_000},
              0, NULL, 'none', NULL, NULL, 'run-snap-active', 0, ${legacyNow}, ${legacyNow}
            )
          `;
          snapshotThreads = [
            ...snapshotThreads,
            mkSnap(snapOnlyThreadId, "proj-snap-q", "queued", "run-snap-active"),
          ];
          recordsByThread.set(snapOnlyThreadId, [{ id: RunId.make("run-snap-active"), status: "queued" }]);

          const thirdGlobalCrew = yield* schedArb.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-third",
            title: "Blocked By Global Cap",
            prompt: "Must queue when squad + snapshot-active crew occupy 2 global slots",
            parentThreadId: `xtwork-leader-${l1.id}-r4s3`,
            clientRequestId: "cr-r4-arb-global",
            callerOrigin: "desktop_user",
          });
          expect(thirdGlobalCrew.crew.state).toBe("queued");
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(l1.id, {
            pinnedThreadId: `xtwork-leader-${l1.id}-r4main`,
            awarenessScope: { kind: "all_local", projectIds: [] },
            dispatchProjectIds: ["proj-q", "proj-m"],
            capabilityTier: "scoped_dispatch",
          });
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          const recordsMode = new Map<
            string,
            | { readonly kind: "runs"; readonly runs: Array<{ id: RunId; status: string }> }
            | { readonly kind: "transient"; readonly msg: string }
            | { readonly kind: "not_found" }
          >();
          let snapshotThreads: AgentAwarenessThread[] = [];
          const dispatchedCmds: Array<Record<string, unknown>> = [];
          let dispatchSeq = 0;
          let revokeOnPreDispatchTitle: string | null = null;

          const wrappedLeaders = {
            ...leaders,
            persistPolicyBeforeLaunch: (input: Parameters<typeof leaders.persistPolicyBeforeLaunch>[0]) =>
              Effect.gen(function* () {
                yield* leaders.persistPolicyBeforeLaunch(input);
                if (revokeOnPreDispatchTitle) {
                  const targetTitle = revokeOnPreDispatchTitle;
                  const rows = yield* sql<{ readonly crewId: string }>`
                    SELECT crew_id AS "crewId"
                    FROM xtwork_crew_runs
                    WHERE thread_id = ${input.threadId} AND title = ${targetTitle} AND state = 'launching'
                    LIMIT 1
                  `;
                  if (rows.length > 0) {
                    revokeOnPreDispatchTitle = null;
                    yield* leaders.updateLeader(l1.id, { dispatchProjectIds: [] });
                  }
                }
              }),
          } as typeof leaders;

          const makeOrch = () => ({
            getThreadRecords: (threadId: ThreadId) => {
              const mode = recordsMode.get(threadId as string);
              if (!mode || mode.kind === "runs") {
                return Effect.succeed({ runs: mode?.runs ?? [] });
              }
              if (mode.kind === "transient") {
                return Effect.fail(imError(mode.msg));
              }
              return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId }));
            },
            dispatch: (cmd: Record<string, unknown>) => {
              dispatchedCmds.push(cmd);
              if (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel") {
                const tid = String(cmd.threadId ?? "");
                const rid = String(cmd.runId ?? "");
                const mode = recordsMode.get(tid);
                if (mode && mode.kind === "runs") {
                  const nextStatus = cmd.type === "queued-run.cancel" ? "cancelled" : "interrupted";
                  recordsMode.set(tid, {
                    kind: "runs",
                    runs: mode.runs.map((r) => (r.id === rid ? { ...r, status: nextStatus } : r)),
                  });
                }
                return Effect.succeed({ sequence: dispatchedCmds.length, storedEvents: [] });
              }
              dispatchSeq += 1;
              const runId = RunId.make(`run-r4s3-${dispatchSeq}`);
              return Effect.succeed({
                sequence: dispatchedCmds.length,
                storedEvents:
                  cmd.type === "thread.create"
                    ? [{ event: { type: "run.created", payload: { id: runId } } }]
                    : [],
              });
            },
          });

          const projection = {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          };

          const sched = yield* makeCrewScheduler({
            leaders: wrappedLeaders,
            items,
            inquiries,
            orchestrator: makeOrch() as never,
            projection: projection as never,
          });

          revokeOnPreDispatchTitle = "PreDispatch CAS Revoke";
          const beforeCasCalls = dispatchedCmds.length;
          const casCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "PreDispatch CAS Revoke",
            prompt: "Must abort before orchestrator.dispatch",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-cas-pre",
            callerOrigin: "desktop_user",
          });
          expect(casCrew.crew.state).toBe("cancelled");
          expect(dispatchedCmds.length).toBe(beforeCasCalls);

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-q", "proj-m"] });

          const recovNow = yield* Clock.currentTimeMillis;
          const tRecovQ = "xtwork-crew-r4-recov-q";
          const tRecovRun = "xtwork-crew-r4-recov-run";
          const tRecovGone = "xtwork-crew-r4-recov-gone";
          yield* sql`
            INSERT INTO xtwork_crew_runs (
              crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
              client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
              auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error,
              dispatched_run_id, interrupt_pending, created_at, updated_at
            ) VALUES (
              'crew-r4-recov-q', ${tRecovQ}, ${l1.id}, NULL, 'proj-q',
              ${`xtwork-leader-${l1.id}-r4main`}, NULL, 'cr-recov-q', 'Revoked Queued Run Retry',
              'Interrupt persistently', 'launching', 'whitelist', 1, ${recovNow + 60_000},
              0, NULL, 'none', NULL, NULL, 'run-recov-q', 0, ${recovNow}, ${recovNow}
            ), (
              'crew-r4-recov-run', ${tRecovRun}, ${l1.id}, NULL, 'proj-q',
              ${`xtwork-leader-${l1.id}-r4main`}, NULL, 'cr-recov-run', 'Pending Interrupt Running',
              'Send run.interrupt', 'cancelled', 'whitelist', 1, NULL,
              0, 'cancelled', 'skipped', NULL, NULL, 'run-recov-run', 1, ${recovNow}, ${recovNow}
            ), (
              'crew-r4-recov-gone', ${tRecovGone}, ${l1.id}, NULL, 'proj-q',
              ${`xtwork-leader-${l1.id}-r4main`}, NULL, 'cr-recov-gone', 'Pending Interrupt Gone',
              'Clear on not found', 'cancelled', 'whitelist', 1, NULL,
              0, 'cancelled', 'skipped', NULL, NULL, 'run-recov-gone', 1, ${recovNow}, ${recovNow}
            )
          `;
          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: [] });
          recordsMode.set(tRecovQ, { kind: "transient", msg: "transient db error" });
          recordsMode.set(tRecovRun, { kind: "transient", msg: "transient db error" });
          recordsMode.set(tRecovGone, { kind: "transient", msg: "transient db error" });
          snapshotThreads = [
            {
              id: ThreadId.make(tRecovQ),
              projectId: ProjectId.make("proj-q"),
              title: tRecovQ,
              status: "running",
              activityRunStatus: "queued",
              lineage: {
                parentThreadId: null,
                rootThreadId: ThreadId.make(tRecovQ),
                relationshipToParent: null,
              },
              latestRunBackgroundWake: false,
              latestRunStopRequested: false,
              modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
              pendingBackgroundTasks: [],
              pendingRuntimeRequest: null,
              settledOverride: null,
              creationSource: "web",
              archivedAt: null,
              snoozedUntil: null,
              snoozedAt: null,
              pendingGuestMessageCount: 0,
              hasActionableProposedPlan: false,
              activeRunId: RunId.make("run-recov-q"),
              latestRunId: null,
              latestRunCompletedAt: null,
              updatedAt: DateTime.nowUnsafe(),
            } as unknown as AgentAwarenessThread,
          ];

          const schedRecov = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: makeOrch() as never,
            projection: projection as never,
          });
          yield* schedRecov.reconcileCrewRuns(recovNow);
          snapshotThreads = [];

          expect((yield* schedRecov.getCrew("crew-r4-recov-q"))?.state).toBe("cancelled");
          const pendAfterTransient = yield* sql<{ readonly crewId: string; readonly interruptPending: number }>`
            SELECT crew_id AS "crewId", interrupt_pending AS "interruptPending"
            FROM xtwork_crew_runs
            WHERE crew_id IN ('crew-r4-recov-q', 'crew-r4-recov-run', 'crew-r4-recov-gone')
          `;
          expect(pendAfterTransient.every((r) => r.interruptPending === 1)).toBe(true);

          recordsMode.set(tRecovQ, { kind: "runs", runs: [{ id: RunId.make("run-recov-q"), status: "queued" }] });
          recordsMode.set(tRecovRun, { kind: "runs", runs: [{ id: RunId.make("run-recov-run"), status: "running" }] });
          recordsMode.set(tRecovGone, { kind: "not_found" });
          yield* schedRecov.reconcileCrewRuns(recovNow + 1_000);

          expect(
            dispatchedCmds.some(
              (cmd) => cmd.type === "queued-run.cancel" && cmd.threadId === tRecovQ && cmd.runId === "run-recov-q",
            ),
          ).toBe(true);
          expect(
            dispatchedCmds.some(
              (cmd) => cmd.type === "run.interrupt" && cmd.threadId === tRecovRun && cmd.runId === "run-recov-run",
            ),
          ).toBe(true);
          const pendAfterFlush = yield* sql<{ readonly crewId: string; readonly interruptPending: number }>`
            SELECT crew_id AS "crewId", interrupt_pending AS "interruptPending"
            FROM xtwork_crew_runs
            WHERE crew_id IN ('crew-r4-recov-q', 'crew-r4-recov-run', 'crew-r4-recov-gone')
          `;
          expect(pendAfterFlush.every((r) => r.interruptPending === 0)).toBe(true);

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-q", "proj-m"] });
          const orphCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Orphan Grace Check",
            prompt: "Distinguish transient vs not_found",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-orph",
            callerOrigin: "desktop_user",
          });
          expect(orphCrew.crew.state).toBe("running");

          recordsMode.set(orphCrew.crew.threadId, { kind: "transient", msg: "temporary sqlite lock" });
          yield* sched.reconcileCrewRuns(orphCrew.crew.updatedAt + 95_000);
          expect((yield* sched.getCrew(orphCrew.crew.crewId))?.state).toBe("running");

          recordsMode.set(orphCrew.crew.threadId, { kind: "not_found" });
          yield* sched.reconcileCrewRuns(orphCrew.crew.updatedAt + 96_000);
          expect((yield* sched.getCrew(orphCrew.crew.crewId))?.state).toBe("failed");

          const termCancelCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Terminal Cancelled Check",
            prompt: "Map cancelled run status",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-term-cancel",
            callerOrigin: "desktop_user",
          });
          const termCancelDb = yield* sql<{ readonly dispatchedRunId: string | null }>`
            SELECT dispatched_run_id AS "dispatchedRunId" FROM xtwork_crew_runs WHERE crew_id = ${termCancelCrew.crew.crewId}
          `;
          recordsMode.set(termCancelCrew.crew.threadId, {
            kind: "runs",
            runs: [{ id: RunId.make(termCancelDb[0]!.dispatchedRunId!), status: "cancelled" }],
          });
          yield* sched.reconcileCrewRuns(yield* Clock.currentTimeMillis);
          expect((yield* sched.getCrew(termCancelCrew.crew.crewId))?.state).toBe("cancelled");

          const termIntCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Terminal Interrupted Check",
            prompt: "Map interrupted run status",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-term-int",
            callerOrigin: "desktop_user",
          });
          const termIntDb = yield* sql<{ readonly dispatchedRunId: string | null }>`
            SELECT dispatched_run_id AS "dispatchedRunId" FROM xtwork_crew_runs WHERE crew_id = ${termIntCrew.crew.crewId}
          `;
          recordsMode.set(termIntCrew.crew.threadId, {
            kind: "runs",
            runs: [{ id: RunId.make(termIntDb[0]!.dispatchedRunId!), status: "interrupted" }],
          });
          yield* sched.reconcileCrewRuns(yield* Clock.currentTimeMillis);
          expect((yield* sched.getCrew(termIntCrew.crew.crewId))?.state).toBe("cancelled");

          class R4DelErr extends Schema.TaggedError<R4DelErr, { readonly brand: unique symbol }>()(
            "R4DelErr",
            { message: Schema.String },
          ) {}
          const delCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-q",
            title: "Fiber Interrupt Delegation",
            prompt: "Rollback on interruption",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-del-fib",
            callerOrigin: "desktop_user",
          });
          const fibStarted = yield* Deferred.make<void>();
          const fibHold = yield* Deferred.make<void>();
          const delFib = yield* Effect.forkChild(
            sched.withAutoDelegation(
              delCrew.crew.threadId,
              null,
              Deferred.succeed(fibStarted, undefined).pipe(Effect.andThen(Deferred.await(fibHold))),
              (message) => new R4DelErr({ message }),
              "del-fib-key",
              "fp-fib-1",
            ),
          );
          yield* Deferred.await(fibStarted);
          expect((yield* sched.getCrew(delCrew.crew.crewId))?.autoCodingUsed).toBe(1);
          yield* Fiber.interrupt(delFib);
          expect((yield* sched.getCrew(delCrew.crew.crewId))?.autoCodingUsed).toBe(0);
          const fibRowsAfter = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM xtwork_crew_delegations
            WHERE crew_id = ${delCrew.crew.crewId} AND client_request_id = 'del-fib-key'
          `;
          expect(fibRowsAfter[0]!.cnt).toBe(0);

          const delRetryRes = yield* sched.withAutoDelegation(
            delCrew.crew.threadId,
            null,
            Effect.succeed("retried-ok"),
            (message) => new R4DelErr({ message }),
            "del-fib-key",
            "fp-fib-1",
          );
          expect(delRetryRes).toBe("retried-ok");
          expect((yield* sched.getCrew(delCrew.crew.crewId))?.autoCodingUsed).toBe(1);

          const inactiveLeaderCrew = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-m",
            title: "SQL Paused Leader Gate",
            prompt: "Reject stale cache when SQL pauses leader",
            parentThreadId: `xtwork-leader-${l1.id}-r4main`,
            clientRequestId: "cr-r4-sql-paused",
            callerOrigin: "desktop_user",
          });
          const pauseTs = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE xtwork_leaders
            SET status = 'paused', updated_at = ${pauseTs}
            WHERE id = ${l1.id}
          `;
          const sqlPausedGateRes = yield* sched
            .withAutoDelegation(
              inactiveLeaderCrew.crew.threadId,
              null,
              Effect.succeed("must-not-run"),
              (message) => new R4DelErr({ message }),
              "sql-paused-key",
              "fp-paused",
            )
            .pipe(Effect.result);
          expect(sqlPausedGateRes._tag).toBe("Failure");
          expect((yield* sched.getCrew(inactiveLeaderCrew.crew.crewId))?.autoCodingUsed).toBe(0);

          const unpauseTs = yield* Clock.currentTimeMillis;
          yield* sql`
            UPDATE xtwork_leaders
            SET status = 'active', updated_at = ${unpauseTs}
            WHERE id = ${l1.id}
          `;
          yield* leaders.updateLeader(l1.id, { awarenessScope: { kind: "projects", projectIds: ["proj-ok", "proj-bad"] } });
          const okRepoRoot = join(tempDir, "ok-repo");
          const badRepoRoot = join(tempDir, "bad-repo");
          yield* Effect.promise(() => mkdir(okRepoRoot, { recursive: true }));
          yield* Effect.promise(() => mkdir(badRepoRoot, { recursive: true }));

          let flagFailArmed = false;
          let patrolWakes = 0;
          const wrappedItems = {
            ...items,
            appendFlagEvent: (input: Parameters<typeof items.appendFlagEvent>[0]) => {
              if (flagFailArmed) {
                flagFailArmed = false;
                return Effect.fail(imError("appendFlagEvent sqlite failure") as never);
              }
              return items.appendFlagEvent(input);
            },
          } as typeof items;

          const multiPatrolSvc = yield* makeNavigatorPatrolService({
            leaders,
            items: wrappedItems,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-ok"), title: "OKRepo", workspaceRoot: okRepoRoot } as never,
                  { id: ProjectId.make("proj-bad"), title: "BadRepo", workspaceRoot: badRepoRoot } as never,
                ]),
            } as never,
            orchestrator: {
              dispatch: () => {
                patrolWakes += 1;
                return Effect.succeed({
                  sequence: patrolWakes,
                  storedEvents: [{ event: { type: "run.created", payload: { id: `run-r4-patrol-${patrolWakes}` } } }],
                });
              },
            } as never,
            commandRunner: async ({ command, args, cwd }) => {
              if (cwd === badRepoRoot) {
                return { stdout: "", stderr: "fatal: broken repo", ok: false };
              }
              if (command === "git" && args[0] === "rev-parse") {
                return { stdout: `${okRepoRoot}\n`, stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "status") {
                return { stdout: " M src/dirty.ts\n", stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "rev-list") {
                return { stdout: "1\t0\n", stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "log") {
                return { stdout: "abc1234 feat: partial digest commit\n", stderr: "", ok: true };
              }
              if (command === "gh" && args[0] === "run") {
                return {
                  stdout: JSON.stringify([{ databaseId: 99, status: "completed", conclusion: "failure", workflowName: "CI" }]),
                  stderr: "",
                  ok: true,
                };
              }
              if (command === "gh" && args[0] === "pr") {
                return { stdout: "[]", stderr: "", ok: true };
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });

          const partialPrPatrol = yield* multiPatrolSvc.createPatrol({
            leaderId: l1.id,
            name: "Multi PR Partial",
            kind: "pr_ci_watch",
            projectIds: ["proj-ok", "proj-bad"],
            config: { wakeLlmOnDelta: true },
          });
          const partialPrRun = yield* multiPatrolSvc.runPatrolNow(partialPrPatrol.id, l1.id);
          expect(partialPrRun.outcome).toBe("error");
          expect(partialPrRun.itemId).not.toBeNull();
          expect(patrolWakes).toBe(1);
          expect(partialPrRun.summary).toContain("BadRepo");
          expect((yield* multiPatrolSvc.getPatrol(partialPrPatrol.id))?.lastFingerprint).not.toBeNull();
          const secondPartialPrRun = yield* multiPatrolSvc.runPatrolNow(partialPrPatrol.id, l1.id);
          expect(secondPartialPrRun.outcome).toBe("error");
          expect(secondPartialPrRun.itemId).toBeNull();
          expect(patrolWakes).toBe(1);
          const fetchedPrRuns = yield* multiPatrolSvc.listPatrolRuns(partialPrPatrol.id);
          expect(fetchedPrRuns.find((r) => r.runId === partialPrRun.runId)?.runId).toBe(partialPrRun.runId);
          expect((yield* items.listItems({ leaderId: l1.id })).some((i) => i.title === "[巡检] Multi PR Partial")).toBe(true);

          const partialDigestPatrol = yield* multiPatrolSvc.createPatrol({
            leaderId: l1.id,
            name: "Multi Digest Partial",
            kind: "custom_digest",
            projectIds: ["proj-ok", "proj-bad"],
            config: { wakeLlmOnDelta: true },
          });
          const partialDigestRun = yield* multiPatrolSvc.runPatrolNow(partialDigestPatrol.id, l1.id);
          expect(partialDigestRun.outcome).toBe("error");
          expect(partialDigestRun.itemId).not.toBeNull();
          expect(patrolWakes).toBe(2);
          expect(partialDigestRun.summary).toContain("BadRepo");
          expect((yield* multiPatrolSvc.getPatrol(partialDigestPatrol.id))?.lastFingerprint).not.toBeNull();
          const secondPartialDigestRun = yield* multiPatrolSvc.runPatrolNow(partialDigestPatrol.id, l1.id);
          expect(secondPartialDigestRun.outcome).toBe("error");
          expect(secondPartialDigestRun.itemId).toBeNull();
          expect(patrolWakes).toBe(2);
          const fetchedDigestRuns = yield* multiPatrolSvc.listPatrolRuns(partialDigestPatrol.id);
          expect(fetchedDigestRuns.find((r) => r.runId === partialDigestRun.runId)?.outcome).toBe("error");
          expect((yield* items.listItems({ leaderId: l1.id })).some((i) => i.title === "[巡检] Multi Digest Partial")).toBe(true);

          const wakeBeforeFlagGuard = patrolWakes;
          flagFailArmed = true;
          const flagGuardPatrol = yield* multiPatrolSvc.createPatrol({
            leaderId: l1.id,
            name: "Flag Guard Patrol",
            kind: "git_repo_health",
            projectIds: ["proj-ok"],
            config: { wakeLlmOnDelta: true },
          });
          const flagFailRun = yield* multiPatrolSvc.runPatrolNow(flagGuardPatrol.id, l1.id);
          expect(flagFailRun.outcome).toBe("error");
          expect(patrolWakes).toBe(wakeBeforeFlagGuard);
          expect((yield* multiPatrolSvc.getPatrol(flagGuardPatrol.id))?.lastFingerprint).toBeNull();

          const flagOkRun = yield* multiPatrolSvc.runPatrolNow(flagGuardPatrol.id, l1.id);
          expect(flagOkRun.outcome).toBe("woke_llm");
          expect(patrolWakes).toBe(wakeBeforeFlagGuard + 1);
          expect((yield* multiPatrolSvc.getPatrol(flagGuardPatrol.id))?.lastFingerprint).not.toBeNull();
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-5 Slice 3 gaps: single-tx pre-dispatch cancel prevents thread.create, interrupt_pending holds slot, expired launching lease checks getThreadRecords, withAutoDelegation uninterruptible rollback, legacy squad snapshot projectId, patrol error/lastRunAt/starvation/git_repo_health/requestCrewDispatch/summarizeAllLeaders fixes", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "nav-s3-r5-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.ensureDefaultLeader();
          yield* leaders.updateLeader(l1.id, {
            pinnedThreadId: `xtwork-leader-${l1.id}-r5`,
            awarenessScope: { kind: "projects", projectIds: ["proj-a", "proj-b", "proj-git", "proj-snap"] },
            capabilityTier: "scoped_dispatch",
            dispatchProjectIds: ["proj-a", "proj-b"],
          });
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          let settingsGate: Deferred.Deferred<void> | undefined;
          let failInterrupts = false;
          const dispatchedCmds: Array<{ readonly type: string; readonly threadId: string; readonly runId?: string }> = [];
          const runsByThread = new Map<string, Array<{ readonly id: RunId; readonly status: string }>>();
          const recordsMode = new Map<string, "normal" | "transient_err" | "not_found">();
          let dispatchFailureMode = false;

          const settingsMock = {
            getSettings: Effect.gen(function* () {
              if (settingsGate) {
                yield* Deferred.await(settingsGate);
              }
              return { pi: { defaultModel: "xtwork/standard" } };
            }),
          } as never;

          const sched = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            settings: settingsMock,
            orchestrator: {
              dispatch: (cmd: { readonly type: string; readonly threadId?: string; readonly runId?: string }) => {
                if (dispatchFailureMode && cmd.type === "thread.create") {
                  return Effect.fail(imError("orchestrator dispatch failure"));
                }
                if (
                  failInterrupts &&
                  (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel")
                ) {
                  return Effect.fail(imError("transient interrupt failure"));
                }
                const tid = String(cmd.threadId ?? "");
                dispatchedCmds.push({
                  type: cmd.type,
                  threadId: tid,
                  ...(cmd.runId ? { runId: String(cmd.runId) } : {}),
                });
                const runId = RunId.make(`run-${tid}-${dispatchedCmds.length}`);
                if (cmd.type === "thread.create") {
                  runsByThread.set(tid, [{ id: runId, status: "running" }]);
                } else if (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel") {
                  const list = runsByThread.get(tid) ?? [];
                  runsByThread.set(
                    tid,
                    list.map((r) => (String(r.id) === String(cmd.runId) ? { ...r, status: "cancelled" } : r)),
                  );
                }
                return Effect.succeed({
                  sequence: dispatchedCmds.length,
                  storedEvents:
                    cmd.type === "thread.create"
                      ? [{ event: { type: "run.created" as const, payload: { id: runId } } }]
                      : [],
                });
              },
              getThreadRecords: (tid: ThreadId) => {
                const mode = recordsMode.get(String(tid)) ?? "normal";
                if (mode === "transient_err") {
                  return Effect.fail(imError("sqlite busy transient"));
                }
                if (mode === "not_found") {
                  return Effect.fail({ _tag: "ProjectionStoreThreadNotFoundError", threadId: tid });
                }
                return Effect.succeed({ runs: runsByThread.get(String(tid)) ?? [] });
              },
            } as never,
            projection: {
              getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
              getThreadShell: () => Effect.succeed(null),
            } as never,
          });

          const preGate = yield* Deferred.make<void>();
          settingsGate = preGate;
          const raceFiber = yield* sched
            .requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-a",
              title: "Cancel Before PreDispatch",
              prompt: "Should never call thread.create",
              parentThreadId: `xtwork-leader-${l1.id}-r5`,
              clientRequestId: "cr-r5-s3-p11",
              callerOrigin: "desktop_user",
            })
            .pipe(Effect.forkChild);

          for (let i = 0; i < 40; i += 1) {
            const list = yield* sched.listCrews({ leaderId: l1.id });
            if (list.some((c) => c.clientRequestId === "cr-r5-s3-p11" && c.state === "launching")) {
              break;
            }
            yield* Effect.sleep("5 millis");
          }
          yield* sql`
            UPDATE xtwork_leaders
            SET dispatch_project_ids_json = '["proj-b"]'
            WHERE id = ${l1.id}
          `;
          yield* Deferred.succeed(preGate, undefined);
          settingsGate = undefined;
          const raceRes = yield* Fiber.join(raceFiber);
          expect(raceRes.status).toBe("cancelled");
          expect(raceRes.crew.state).toBe("cancelled");
          expect(dispatchedCmds.filter((c) => c.type === "thread.create")).toHaveLength(0);

          yield* sql`
            UPDATE xtwork_leaders
            SET dispatch_project_ids_json = '["proj-a", "proj-b"]'
            WHERE id = ${l1.id}
          `;
          yield* leaders.refreshLeaderCache(l1.id);

          const crewRunA = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "Slot Holder A",
            prompt: "Hold A",
            parentThreadId: `xtwork-leader-${l1.id}-r5`,
            clientRequestId: "cr-r5-slot-a",
            callerOrigin: "desktop_user",
          });
          expect(crewRunA.status).toBe("launched");
          const crewQueuedB = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "Queued B",
            prompt: "Wait on A",
            parentThreadId: `xtwork-leader-${l1.id}-r5`,
            clientRequestId: "cr-r5-slot-b",
            callerOrigin: "desktop_user",
          });
          expect(crewQueuedB.status).toBe("queued");

          failInterrupts = true;
          const cancelledA = yield* sched.cancelCrew({ crewId: crewRunA.crew.crewId, leaderId: l1.id });
          expect(cancelledA.state).toBe("cancelled");
          expect((yield* sched.getCrew(crewQueuedB.crew.crewId))?.state).toBe("queued");
          const pendingIntRows = yield* sql<{ readonly interruptPending: number }>`
            SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs
            WHERE crew_id = ${crewRunA.crew.crewId}
          `;
          expect(pendingIntRows[0]?.interruptPending).toBe(1);

          failInterrupts = false;
          const reconcileNow = yield* Clock.currentTimeMillis;
          yield* sched.reconcileCrewRuns(reconcileNow);
          expect((yield* sched.getCrew(crewQueuedB.crew.crewId))?.state).toBe("running");
          const clearedIntRows = yield* sql<{ readonly interruptPending: number }>`
            SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs
            WHERE crew_id = ${crewRunA.crew.crewId}
          `;
          expect(clearedIntRows[0]?.interruptPending).toBe(0);
          yield* sched.cancelCrew({ crewId: crewQueuedB.crew.crewId, leaderId: l1.id });

          const now = yield* Clock.currentTimeMillis;
          const insertExpiredLaunching = (crewId: string, tid: string) =>
            sql`
              INSERT INTO xtwork_crew_runs (
                crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
                client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
                auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
              ) VALUES (
                ${crewId}, ${tid}, ${l1.id}, NULL, 'proj-b', ${`xtwork-leader-${l1.id}-r5`}, NULL,
                ${`cr-${crewId}`}, ${crewId}, 'p', 'launching', 'whitelist', 1, ${now - 5_000},
                0, NULL, 'none', NULL, NULL, ${now - 40_000}, ${now - 40_000}
              )
            `;
          yield* insertExpiredLaunching("crew-lease-live", "xtwork-crew-live-r5");
          runsByThread.set("xtwork-crew-live-r5", [{ id: RunId.make("run-live-r5"), status: "running" }]);
          yield* insertExpiredLaunching("crew-lease-cancel", "xtwork-crew-cancel-r5");
          runsByThread.set("xtwork-crew-cancel-r5", [{ id: RunId.make("run-cancel-r5"), status: "cancelled" }]);
          yield* insertExpiredLaunching("crew-lease-err", "xtwork-crew-err-r5");
          recordsMode.set("xtwork-crew-err-r5", "transient_err");
          yield* insertExpiredLaunching("crew-lease-gone", "xtwork-crew-gone-r5");
          recordsMode.set("xtwork-crew-gone-r5", "not_found");

          yield* sched.reconcileCrewRuns(now);
          expect((yield* sched.getCrew("crew-lease-live"))?.state).toBe("running");
          expect((yield* sched.getCrew("crew-lease-cancel"))?.state).toBe("cancelled");
          expect((yield* sched.getCrew("crew-lease-err"))?.state).toBe("launching");
          expect((yield* sched.getCrew("crew-lease-gone"))?.state).toBe("failed");

          yield* sched.cancelCrew({ crewId: "crew-lease-live", leaderId: l1.id });
          yield* sql`DELETE FROM xtwork_crew_runs WHERE crew_id = 'crew-lease-err'`;

          dispatchFailureMode = true;
          const failDispatchRes = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-b",
            title: "Dispatch Fail Check",
            prompt: "Should return status failed",
            parentThreadId: `xtwork-leader-${l1.id}-r5`,
            clientRequestId: "cr-r5-dispatch-fail",
            callerOrigin: "desktop_user",
          });
          expect(failDispatchRes.status).toBe("failed");
          expect(failDispatchRes.crew.state).toBe("failed");
          dispatchFailureMode = false;

          const activeCrewDel = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "Uninterruptible Delegation",
            prompt: "Check rollback on interrupt",
            parentThreadId: `xtwork-leader-${l1.id}-r5`,
            clientRequestId: "cr-r5-unint-del",
            callerOrigin: "desktop_user",
          });
          class S3DelErr extends Schema.TaggedError<S3DelErr, { readonly brand: unique symbol }>()(
            "S3DelErr",
            {
              message: Schema.String,
            },
          ) {}
          const delGate = yield* Deferred.make<void>();
          const delFiber = yield* sched
            .withAutoDelegation(
              activeCrewDel.crew.threadId,
              null,
              Deferred.await(delGate),
              (message) => new S3DelErr({ message }),
              "del-key-unint",
              "fp-unint",
            )
            .pipe(Effect.forkChild);
          yield* Effect.sleep("20 millis");
          yield* Fiber.interrupt(delFiber);
          expect((yield* sched.getCrew(activeCrewDel.crew.crewId))?.autoCodingUsed).toBe(0);
          yield* sched.cancelCrew({ crewId: activeCrewDel.crew.crewId, leaderId: l1.id });

          yield* sql`DROP TABLE IF EXISTS xtwork_squad_handoffs`;
          yield* sql`
            CREATE TABLE xtwork_squad_handoffs (
              handoff_id TEXT PRIMARY KEY,
              squad_id TEXT NOT NULL,
              squad_sequence INTEGER NOT NULL,
              from_leader_id TEXT NOT NULL,
              to_leader_id TEXT NOT NULL,
              state TEXT NOT NULL,
              target_thread_id TEXT,
              lease_expires_at INTEGER
            )
          `;
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id, state, target_thread_id, lease_expires_at
            ) VALUES (
              'sq-legacy-snap', 'sq-1', 1, 'l1', 'l2', 'running', 'th-legacy-snap', NULL
            )
          `;
          const legacySnapSched = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            projection: {
              getAgentAwarenessSnapshot: () =>
                Effect.succeed({
                  snapshotSequence: 1,
                  threads: [
                    {
                      id: ThreadId.make("th-legacy-snap"),
                      projectId: ProjectId.make("proj-a"),
                      title: "Legacy Handoff",
                      status: "running",
                      activityRunStatus: "running",
                      lineage: { parentThreadId: null, rootThreadId: ThreadId.make("th-legacy-snap"), relationshipToParent: null },
                      latestRunBackgroundWake: false,
                      latestRunStopRequested: false,
                      modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" },
                      pendingBackgroundTasks: [],
                      pendingRuntimeRequest: null,
                      settledOverride: null,
                      creationSource: "web",
                      archivedAt: null,
                      snoozedUntil: null,
                      snoozedAt: null,
                      pendingGuestMessageCount: 0,
                      hasActionableProposedPlan: false,
                      activeRunId: RunId.make("run-legacy"),
                      latestRunId: null,
                      latestRunCompletedAt: null,
                      updatedAt: DateTime.nowUnsafe(),
                    } as unknown as AgentAwarenessThread,
                  ],
                }),
            } as never,
          });
          const blockedByLegacy = yield* legacySnapSched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-a",
            title: "Blocked By Legacy Squad Snap",
            prompt: "Must queue behind legacy snapshot projectId",
            parentThreadId: `xtwork-leader-${l1.id}-r5`,
            clientRequestId: "cr-r5-legacy-snap-block",
            callerOrigin: "desktop_user",
          });
          expect(blockedByLegacy.status).toBe("queued");
          yield* sql`DROP TABLE xtwork_squad_handoffs`;

          const repoGitDir = join(tempDir, "git-err-repo");
          yield* Effect.promise(() => mkdir(repoGitDir, { recursive: true }));
          let forceFlagFailure = true;
          const wrappedItemsR5 = {
            ...items,
            appendFlagEvent: (inp: Parameters<typeof items.appendFlagEvent>[0]) =>
              forceFlagFailure
                ? Effect.fail(imError("appendFlagEvent failed") as never)
                : items.appendFlagEvent(inp),
          } as typeof items;

          const patrolSvcR5 = yield* makeNavigatorPatrolService({
            leaders,
            items: wrappedItemsR5,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-git"), title: "GitErrRepo", workspaceRoot: repoGitDir } as never,
                ]),
            } as never,
            commandRunner: async ({ command, args }) => {
              if (command === "git" && args[0] === "rev-parse") {
                return { stdout: `${repoGitDir}\n`, stderr: "", ok: true };
              }
              if (command === "git" && args[0] === "status") {
                return { stdout: "", stderr: "fatal: index.lock exists", ok: false };
              }
              return { stdout: "", stderr: "", ok: true };
            },
          });

          const gitErrPatrol = yield* patrolSvcR5.createPatrol({
            leaderId: l1.id,
            name: "Git Status Error Patrol",
            kind: "git_repo_health",
            projectIds: ["proj-git"],
          });
          const gitErrRun = yield* patrolSvcR5.runPatrolNow(gitErrPatrol.id, l1.id);
          expect(gitErrRun.outcome).toBe("error");
          expect(gitErrRun.summary).toContain("index.lock");

          const digestPatrol = yield* patrolSvcR5.createPatrol({
            leaderId: l1.id,
            name: "Digest LastRunAt Guard",
            kind: "custom_digest",
            projectIds: ["proj-git"],
          });
          yield* sql`
            UPDATE xtwork_navigator_patrols SET last_run_at = 50000 WHERE id = ${digestPatrol.id}
          `;
          yield* items.createItem({
            leaderId: l1.id,
            title: "Digest trigger item",
            doneMeans: "Check digest",
          });
          const flagFailDigest = yield* patrolSvcR5.runPatrolNow(digestPatrol.id, l1.id, { nowMs: 90000 });
          expect(flagFailDigest.outcome).toBe("error");
          expect((yield* patrolSvcR5.getPatrol(digestPatrol.id))?.lastRunAt).toBe(50000);
          forceFlagFailure = false;

          const pLatest1 = yield* patrolSvcR5.createPatrol({
            leaderId: l1.id,
            name: "Latest Old Woke",
            kind: "items_due",
          });
          const pLatest2 = yield* patrolSvcR5.createPatrol({
            leaderId: l1.id,
            name: "Latest New Clean",
            kind: "items_due",
          });
          const latestTs = (yield* Clock.currentTimeMillis) + 10_000;
          yield* sql`
            UPDATE xtwork_navigator_patrols
            SET last_run_at = ${latestTs + 1}, updated_at = ${latestTs + 1}, last_status = 'woke_llm'
            WHERE id = ${pLatest1.id}
          `;
          yield* sql`
            UPDATE xtwork_navigator_patrols
            SET last_run_at = ${latestTs + 2}, updated_at = ${latestTs + 2}, last_status = 'silent_clean'
            WHERE id = ${pLatest2.id}
          `;
          const leaderSummary = yield* patrolSvcR5.summarizeLeader(l1.id);
          expect(leaderSummary.lastOutcome).toBe("silent_clean");

          const pausedLeader = yield* leaders.createLeader({
            id: "leader-r5-paused",
            name: "Paused Starve Test",
            awarenessScope: { kind: "projects", projectIds: ["proj-git"] },
            capabilityTier: "observe",
          });
          yield* leaders.updateLeader(pausedLeader.id, { status: "paused" });
          for (let i = 0; i < 25; i += 1) {
            const pp = yield* patrolSvcR5.createPatrol({
              leaderId: pausedLeader.id,
              name: `Paused Patrol ${i}`,
              kind: "items_due",
              intervalMinutes: 5,
            });
            yield* sql`
              UPDATE xtwork_navigator_patrols SET next_run_at = ${100 + i} WHERE id = ${pp.id}
            `;
          }
          const activeDuePatrol = yield* patrolSvcR5.createPatrol({
            leaderId: l1.id,
            name: "Active Non-Starved",
            kind: "items_due",
            intervalMinutes: 5,
          });
          yield* sql`
            UPDATE xtwork_navigator_patrols SET next_run_at = 999 WHERE id = ${activeDuePatrol.id}
          `;
          const dueRuns = yield* patrolSvcR5.runDuePatrols(50_000);
          expect(dueRuns.some((r) => r.patrolId === activeDuePatrol.id)).toBe(true);
          expect(dueRuns.some((r) => r.leaderId === pausedLeader.id)).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-6 Slice 3 gaps: commit guard aborts cancelled/revoked Crew before commit, run.interrupt keeps slot & interrupt_pending until terminal, archive blocks on interrupt_pending, launching lease stays counted & protected in-flight, and patrol blocks orphan forks + surfaces git rev-list errors while preserving last_run_at", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-r6-s3-"));
    try {
      const repoDir = join(tempDir, "repo-r6");
      await mkdir(repoDir, { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir });

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const l1 = yield* leaders.createLeader({
            id: "leader-r6-s3",
            name: "R6 S3 Navigator",
            awarenessScope: { kind: "projects", projectIds: ["proj-r6-a", "proj-r6-b"] },
            capabilityTier: "scoped_dispatch",
            dispatchProjectIds: ["proj-r6-a", "proj-r6-b"],
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: `xtwork-leader-${l1.id}-main` });
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();

          const runsByThread = new Map<string, Array<{ id: RunId; status: string }>>();
          const committedThreads: string[] = [];
          let revokeInDispatchForTitle: string | null = null;
          let cancelInDispatchForTitle: string | null = null;
          let slowDispatchGate: Deferred.Deferred<void> | null = null;
          let slowDispatchEntered: Deferred.Deferred<void> | null = null;
          let runCounter = 0;

          const orch = {
            getThreadRecords: (tid: ThreadId) =>
              Effect.succeed({ runs: runsByThread.get(tid as string) ?? [] }),
            dispatch: (cmd: Record<string, unknown>) =>
              Effect.gen(function* () {
                if (cmd.type === "run.interrupt") {
                  return { sequence: 1, storedEvents: [] };
                }
                if (cmd.type === "queued-run.cancel") {
                  return { sequence: 1, storedEvents: [] };
                }
                const commandId = String(cmd.commandId);
                const threadId = String(cmd.threadId);
                const title = String(cmd.title ?? "");
                if (revokeInDispatchForTitle === title) {
                  revokeInDispatchForTitle = null;
                  yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-r6-b"] });
                }
                if (cancelInDispatchForTitle === title) {
                  cancelInDispatchForTitle = null;
                  yield* sql`
                    UPDATE xtwork_crew_runs
                    SET state = 'cancelled', lease_epoch = lease_epoch + 1, lease_expires_at = NULL
                    WHERE thread_id = ${threadId} AND state = 'launching'
                  `;
                }
                if (slowDispatchGate && slowDispatchEntered && title === "Slow InFlight Crew") {
                  yield* Deferred.succeed(slowDispatchEntered, undefined);
                  yield* Deferred.await(slowDispatchGate);
                }
                expect(hasActiveLaunchCommitGuard(commandId)).toBe(true);
                runCounter += 1;
                const runId = RunId.make(`run-r6-s3-${runCounter}`);
                yield* sql.withTransaction(
                  Effect.gen(function* () {
                    yield* bindXtworkRunPolicyInTxn(commandId, threadId, runId);
                    committedThreads.push(threadId);
                    runsByThread.set(threadId, [{ id: runId, status: "running" }]);
                  }),
                );
                return {
                  sequence: runCounter,
                  storedEvents: [{ event: { type: "run.created", payload: { id: runId } } }],
                };
              }),
          };

          const sched = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: orch as never,
          });

          cancelInDispatchForTitle = "Cancel Before Commit";
          const cancelledCommit = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-r6-a",
            title: "Cancel Before Commit",
            prompt: "Must abort in commit guard",
            parentThreadId: `xtwork-leader-${l1.id}-main`,
            clientRequestId: "cr-r6-cancel-commit",
            callerOrigin: "desktop_user",
          });
          expect(cancelledCommit.crew.state).toBe("cancelled");
          expect(committedThreads).not.toContain(cancelledCommit.crew.threadId);

          revokeInDispatchForTitle = "Revoke Before Commit";
          const revokedCommit = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-r6-a",
            title: "Revoke Before Commit",
            prompt: "Must abort on revoke in commit guard",
            parentThreadId: `xtwork-leader-${l1.id}-main`,
            clientRequestId: "cr-r6-revoke-commit",
            callerOrigin: "desktop_user",
          });
          expect(revokedCommit.crew.state).toBe("cancelled");
          expect(committedThreads).not.toContain(revokedCommit.crew.threadId);

          yield* leaders.updateLeader(l1.id, { dispatchProjectIds: ["proj-r6-a", "proj-r6-b"] });
          const runningA = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-r6-a",
            title: "Running Provider Crew A",
            prompt: "Hold slot until actually interrupted",
            parentThreadId: `xtwork-leader-${l1.id}-main`,
            clientRequestId: "cr-r6-run-a",
            callerOrigin: "desktop_user",
          });
          expect(runningA.crew.state).toBe("running");

          yield* sched.cancelCrew({ crewId: runningA.crew.crewId, leaderId: l1.id, reason: "stop A" });
          const [pendingRow] = yield* sql<{ readonly interruptPending: number }>`
            SELECT interrupt_pending AS "interruptPending"
            FROM xtwork_crew_runs WHERE crew_id = ${runningA.crew.crewId}
          `;
          expect(pendingRow?.interruptPending).toBe(1);

          const archiveBlocked = yield* sched.prepareArchiveForLeader(l1.id);
          expect(archiveBlocked.blocked).toBe(true);

          const queuedB = yield* sched.requestCrewDispatch({
            leaderId: l1.id,
            projectId: "proj-r6-a",
            title: "Queued Behind Stopping A",
            prompt: "Must wait until A reaches terminal",
            parentThreadId: `xtwork-leader-${l1.id}-main`,
            clientRequestId: "cr-r6-run-b",
            callerOrigin: "desktop_user",
          });
          expect(queuedB.crew.state).toBe("queued");

          const runAId = runsByThread.get(runningA.crew.threadId)![0]!.id;
          runsByThread.set(runningA.crew.threadId, [{ id: runAId, status: "interrupted" }]);
          yield* sched.reconcileCrewRuns(yield* Clock.currentTimeMillis);
          const [clearedRow] = yield* sql<{ readonly interruptPending: number }>`
            SELECT interrupt_pending AS "interruptPending"
            FROM xtwork_crew_runs WHERE crew_id = ${runningA.crew.crewId}
          `;
          expect(clearedRow?.interruptPending).toBe(0);
          expect((yield* sched.getCrew(queuedB.crew.crewId))?.state).toBe("running");

          const runBId = runsByThread.get(queuedB.crew.threadId)![0]!.id;
          runsByThread.set(queuedB.crew.threadId, [{ id: runBId, status: "completed" }]);
          yield* sched.cancelCrew({ crewId: queuedB.crew.crewId, leaderId: l1.id });
          yield* sched.reconcileCrewRuns(yield* Clock.currentTimeMillis);

          slowDispatchGate = yield* Deferred.make<void>();
          slowDispatchEntered = yield* Deferred.make<void>();
          const inFlightFiber = yield* Effect.forkChild(
            sched.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-r6-b",
              title: "Slow InFlight Crew",
              prompt: "Must not expire while in-flight",
              parentThreadId: `xtwork-leader-${l1.id}-main`,
              clientRequestId: "cr-r6-inflight",
              callerOrigin: "desktop_user",
            }),
          );
          yield* Deferred.await(slowDispatchEntered);
          const futureNow = (yield* Clock.currentTimeMillis) + 120_000;
          const budgetDuringExpiredLease = yield* sched.getSlotBudget(futureNow);
          expect(budgetDuringExpiredLease.activeGlobal).toBe(1);
          yield* sched.reconcileCrewRuns(futureNow);
          const [stillLaunching] = yield* sql<{ readonly state: string }>`
            SELECT state FROM xtwork_crew_runs WHERE title = 'Slow InFlight Crew' LIMIT 1
          `;
          expect(stillLaunching?.state).toBe("launching");
          yield* Deferred.succeed(slowDispatchGate, undefined);
          const inFlightRes = yield* Fiber.join(inFlightFiber);
          expect(inFlightRes.crew.state).toBe("running");

          const patrols = yield* makeNavigatorPatrolService({
            leaders,
            items,
            projectStore: {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-r6-a"), title: "Repo R6", workspaceRoot: repoDir },
                ] as never),
            } as never,
            projection: {
              getAgentAwarenessSnapshot: () =>
                Effect.succeed({
                  snapshotSequence: 1,
                  threads: [
                    {
                      id: ThreadId.make("th-r6-patrol-orphan"),
                      projectId: ProjectId.make("proj-r6-a"),
                      title: "Orphan Failing Fork",
                      status: "failed",
                      activityRunStatus: "failed",
                      lineage: {
                        parentThreadId: ThreadId.make("th-r6-missing-parent"),
                        rootThreadId: ThreadId.make("th-r6-missing-parent"),
                        relationshipToParent: "fork",
                      },
                      forkedFrom: {
                        type: "run",
                        threadId: ThreadId.make("th-r6-missing-parent"),
                        runId: RunId.make("run-0"),
                      },
                      latestRunBackgroundWake: false,
                      latestRunStopRequested: false,
                      modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" },
                      pendingBackgroundTasks: [],
                      pendingRuntimeRequest: null,
                      settledOverride: null,
                      creationSource: "web",
                      archivedAt: null,
                      snoozedUntil: null,
                      snoozedAt: null,
                      pendingGuestMessageCount: 0,
                      hasActionableProposedPlan: false,
                      activeRunId: null,
                      latestRunId: null,
                      latestRunCompletedAt: null,
                      updatedAt: DateTime.nowUnsafe(),
                    },
                  ],
                }),
            } as never,
            commandRunner: async (input) => {
              if (input.args[0] === "rev-list") {
                return { stdout: "", stderr: "fatal: bad object HEAD", ok: false };
              }
              const stdout = execFileSync(input.command, [...input.args], {
                cwd: input.cwd,
                encoding: "utf8",
              });
              return { stdout, stderr: "", ok: true };
            },
          });

          const threadPatrol = yield* patrols.createPatrol({
            leaderId: l1.id,
            name: "Orphan Thread Patrol",
            kind: "threads_attention",
            projectIds: ["proj-r6-a"],
          });
          const threadPatrolRun = yield* patrols.runPatrolNow(threadPatrol.id, l1.id);
          expect(threadPatrolRun.outcome).toBe("silent_clean");

          const gitErrPatrol = yield* patrols.createPatrol({
            leaderId: l1.id,
            name: "Git RevList Err Patrol",
            kind: "git_repo_health",
            projectIds: ["proj-r6-a"],
          });
          const gitErrRun = yield* patrols.runPatrolNow(gitErrPatrol.id, l1.id);
          expect(gitErrRun.outcome).toBe("error");
          const reloadedGitErrPatrol = yield* patrols.getPatrol(gitErrPatrol.id);
          expect(reloadedGitErrPatrol?.lastRunAt).toBeNull();
          const leaderSummary = yield* patrols.summarizeLeader(l1.id);
          expect(leaderSummary.lastOutcome).toBe("error");
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-7 Slice 3 gaps: atomic EventSink Crew running commit without false reconcile interrupt, concurrent multi-project launch, interrupt cleanup of inFlightLaunches, idempotent concurrent clientRequestId, patrol mid-precheck revoke/pause abort, partial-error last_run_at preservation, read-error reporting, due-patrol disable check, and idle-patrol summary preservation", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-r7-s3-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    try {
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      for (const repo of [repoA, repoB]) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@xtwork.local"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        await writeFile(join(repo, "init.txt"), "init\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
      }
      await writeFile(join(repoA, "dirty-a.txt"), "secret-file-a\n", "utf8");

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const l1 = yield* leaders.createLeader({
            id: "leader-r7-s3",
            name: "R7 S3 Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-r7-a", "proj-r7-b"] },
            dispatchProjectIds: ["proj-r7-a", "proj-r7-b"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: "xtwork-leader-r7-s3" });
          const runChild = Effect.runPromiseWith(yield* Effect.context<never>());
          setActiveXtworkPolicyHook({
            isProtectedThread: () => false,
            getProtectedContext: () => undefined,
            resolveProviderPolicy: () => ({
              protected: false,
              policyDigest: null,
              failClosed: false,
              policyChanged: false,
            }),
            hasPersistedRunPolicy: () => false,
            bindRunPolicyInTxn: (cmdId, tid, rid) =>
              leaders.bindRunPolicy(cmdId, tid, rid).pipe(Effect.mapError((err) => imError(err))),
            publishBoundRunPolicySync: () => {},
            recordNativeThreadPolicy: () => Effect.void,
            findLeaderByDesktopThread: (tid) => leaders.findLeaderByDesktopThreadSync(tid),
            findLeaderById: (id) => leaders.findLeaderByIdSync(id),
            getRunPolicy: (rid) => leaders.getRunPolicySync(rid),
            resolveRunTriggerOrigin: (tid, rid) => leaders.resolveRunTriggerOriginSync(tid, rid),
          });

          try {
            const dispatchedCommands: Array<{ readonly type: string; readonly threadId: string }> = [];
            const runsByThread = new Map<string, Array<{ readonly id: string; status: string }>>();
            let releaseAfterBind: Deferred.Deferred<void> | null = null;
            let bindEntered: Deferred.Deferred<void> | null = null;
            let holdProjADispatch: Deferred.Deferred<void> | null = null;
            let projADispatchStarted: Deferred.Deferred<void> | null = null;
            let projBDispatched: Deferred.Deferred<void> | null = null;

            const orchestratorMock = {
              dispatch: (cmd: { readonly type: string; readonly commandId: string; readonly threadId: string; readonly projectId?: string }) =>
                Effect.gen(function* () {
                  dispatchedCommands.push({ type: cmd.type, threadId: cmd.threadId });
                  if (cmd.type === "thread.create") {
                    const runId = `run-${cmd.threadId}`;
                    if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                      yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, runId);
                    }
                    const list = runsByThread.get(cmd.threadId) ?? [];
                    list.push({ id: runId, status: "running" });
                    runsByThread.set(cmd.threadId, list);
                    if (bindEntered && releaseAfterBind) {
                      yield* Deferred.succeed(bindEntered, undefined);
                      yield* Deferred.await(releaseAfterBind);
                    }
                    if (cmd.projectId === "proj-r7-a" && holdProjADispatch && projADispatchStarted) {
                      yield* Deferred.succeed(projADispatchStarted, undefined);
                      yield* Deferred.await(holdProjADispatch);
                    }
                    if (cmd.projectId === "proj-r7-b" && projBDispatched) {
                      yield* Deferred.succeed(projBDispatched, undefined);
                    }
                    return {
                      storedEvents: [
                        {
                          event: {
                            type: "run.created" as const,
                            threadId: cmd.threadId,
                            payload: { id: runId },
                          },
                        },
                      ],
                    };
                  }
                  if (cmd.type === "run.interrupt") {
                    const list = runsByThread.get(cmd.threadId) ?? [];
                    runsByThread.set(
                      cmd.threadId,
                      list.map((r) => ({ ...r, status: "interrupted" })),
                    );
                  }
                  return { storedEvents: [] };
                }),
              getThreadRecords: (tid: ThreadId) =>
                Effect.succeed({
                  runs: runsByThread.get(tid as string) ?? [],
                }),
            };

            const scheduler = yield* makeCrewScheduler({
              leaders,
              items,
              inquiries,
              orchestrator: orchestratorMock as never,
            });

            bindEntered = yield* Deferred.make<void>();
            releaseAfterBind = yield* Deferred.make<void>();
            const launchFiber = yield* Effect.forkChild(
              scheduler.requestCrewDispatch({
                leaderId: l1.id,
                projectId: "proj-r7-a",
                title: "Atomic Crew Launch",
                prompt: "Work on A",
                clientRequestId: "r7-atomic-a",
                triggerOrigin: "desktop_user",
              }),
            );
            yield* Deferred.await(bindEntered);
            const now1 = yield* Clock.currentTimeMillis;
            yield* scheduler.reconcileCrewRuns(now1);
            yield* Deferred.succeed(releaseAfterBind, undefined);
            const launchRes = yield* Fiber.join(launchFiber);
            expect(launchRes.status).toBe("launched");
            expect(launchRes.crew.state).toBe("running");
            expect(dispatchedCommands.filter((c) => c.type === "run.interrupt")).toHaveLength(0);
            bindEntered = null;
            releaseAfterBind = null;

            const dupCalls = yield* Effect.all(
              [
                scheduler.requestCrewDispatch({
                  leaderId: l1.id,
                  projectId: "proj-r7-a",
                  title: "Concurrent Dup",
                  prompt: "Dup",
                  clientRequestId: "r7-dup-key",
                  triggerOrigin: "desktop_user",
                  deferLaunch: true,
                }),
                scheduler.requestCrewDispatch({
                  leaderId: l1.id,
                  projectId: "proj-r7-a",
                  title: "Concurrent Dup",
                  prompt: "Dup",
                  clientRequestId: "r7-dup-key",
                  triggerOrigin: "desktop_user",
                  deferLaunch: true,
                }),
              ],
              { concurrency: "unbounded" },
            );
            expect(dupCalls[0].crew.crewId).toBe(dupCalls[1].crew.crewId);

            yield* scheduler.cancelCrew({ crewId: launchRes.crew.crewId, leaderId: l1.id, reason: "cleanup" });
            yield* scheduler.cancelCrew({ crewId: dupCalls[0].crew.crewId, leaderId: l1.id, reason: "cleanup" });
            const now2 = yield* Clock.currentTimeMillis;
            yield* scheduler.reconcileCrewRuns(now2);

            const qA = yield* scheduler.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-r7-a",
              title: "Batch Slow A",
              prompt: "Slow A",
              clientRequestId: "r7-batch-a",
              triggerOrigin: "desktop_user",
              deferLaunch: true,
            });
            const qB = yield* scheduler.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-r7-b",
              title: "Batch Fast B",
              prompt: "Fast B",
              clientRequestId: "r7-batch-b",
              triggerOrigin: "desktop_user",
              deferLaunch: true,
            });
            projADispatchStarted = yield* Deferred.make<void>();
            holdProjADispatch = yield* Deferred.make<void>();
            projBDispatched = yield* Deferred.make<void>();
            const batchFiber = yield* Effect.forkChild(scheduler.reconcileCrewRuns(now2 + 1000));
            yield* Deferred.await(projADispatchStarted);
            yield* Deferred.await(projBDispatched);
            const bDuringA = yield* scheduler.getCrew(qB.crew.crewId);
            expect(bDuringA?.state).toBe("running");
            yield* Deferred.succeed(holdProjADispatch, undefined);
            yield* Fiber.join(batchFiber);
            expect((yield* scheduler.getCrew(qA.crew.crewId))?.state).toBe("running");
            holdProjADispatch = null;
            projADispatchStarted = null;
            projBDispatched = null;

            let failProjectList = false;
            let failProjectionRead = false;
            let failRepoB = false;
            let onGitCmdForRevoke: (() => Promise<void>) | null = null;
            let patrolWakeCount = 0;
            const patrolSvc = yield* makeNavigatorPatrolService({
              leaders,
              items,
              orchestrator: {
                dispatch: () => {
                  patrolWakeCount += 1;
                  return Effect.succeed({ storedEvents: [] });
                },
              } as never,
              projectStore: {
                listShells: () =>
                  failProjectList
                    ? Effect.fail(imError("project list unavailable"))
                    : Effect.succeed([
                        { id: ProjectId.make("proj-r7-a"), title: "Repo A", workspaceRoot: repoA },
                        { id: ProjectId.make("proj-r7-b"), title: "Repo B", workspaceRoot: repoB },
                      ]),
              } as never,
              projection: {
                getAgentAwarenessSnapshot: () =>
                  failProjectionRead
                    ? Effect.fail(imError("projection unavailable"))
                    : Effect.succeed({ snapshotSequence: 1, threads: [] }),
              } as never,
              commandRunner: async (input) => {
                if (onGitCmdForRevoke) {
                  const hook = onGitCmdForRevoke;
                  onGitCmdForRevoke = null;
                  await hook();
                }
                if (failRepoB && input.cwd === repoB && input.args[0] === "status") {
                  return { stdout: "", stderr: "fatal: transient repo B error", ok: false };
                }
                const stdout = execFileSync(input.command, [...input.args], {
                  cwd: input.cwd,
                  encoding: "utf8",
                });
                return { stdout, stderr: "", ok: true };
              },
            });

            const pListErr = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Read Error Patrol",
              kind: "git_repo_health",
              projectIds: ["proj-r7-a"],
            });
            failProjectList = true;
            const listErrRun = yield* patrolSvc.runPatrolNow(pListErr.id, l1.id);
            expect(listErrRun.outcome).toBe("error");
            failProjectList = false;

            const pSnapErr = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Snap Error Patrol",
              kind: "threads_attention",
              projectIds: ["proj-r7-a"],
            });
            failProjectionRead = true;
            const snapErrRun = yield* patrolSvc.runPatrolNow(pSnapErr.id, l1.id);
            expect(snapErrRun.outcome).toBe("error");
            failProjectionRead = false;

            yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Brand New Idle Patrol",
              kind: "items_due",
              enabled: false,
            });
            expect((yield* patrolSvc.summarizeLeader(l1.id)).lastOutcome).toBe("error");

            const pPartial = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Partial Repo Fail Patrol",
              kind: "git_repo_health",
              projectIds: ["proj-r7-a", "proj-r7-b"],
            });
            failRepoB = true;
            const partialRun = yield* patrolSvc.runPatrolNow(pPartial.id, l1.id, { nowMs: 5_000_000 });
            expect(partialRun.outcome).toBe("error");
            expect((yield* patrolSvc.getPatrol(pPartial.id))?.lastRunAt).toBeNull();
            failRepoB = false;

            const pRevoke = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Mid-Precheck Revoke Patrol",
              kind: "git_repo_health",
              projectIds: ["proj-r7-a"],
              config: { wakeLlmOnDelta: true },
            });
            const itemsBeforeRevoke = (yield* items.listItems({ leaderId: l1.id })).length;
            patrolWakeCount = 0;
            onGitCmdForRevoke = async () => {
              await runChild(
                leaders.updateLeader(l1.id, {
                  status: "paused",
                  awarenessScope: { kind: "none", projectIds: [] },
                }),
              );
            };
            const revokedRun = yield* patrolSvc.runPatrolNow(pRevoke.id, l1.id, { force: true });
            expect(revokedRun.outcome).toBe("skipped_paused");
            expect(patrolWakeCount).toBe(0);
            expect((yield* items.listItems({ leaderId: l1.id })).length).toBe(itemsBeforeRevoke);

            yield* leaders.updateLeader(l1.id, {
              status: "active",
              awarenessScope: { kind: "projects", projectIds: ["proj-r7-a"] },
            });
            const due1 = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Due First",
              kind: "git_repo_health",
              projectIds: ["proj-r7-a"],
              enabled: true,
            });
            const due2 = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Due Second Disabled Mid-Batch",
              kind: "git_repo_health",
              projectIds: ["proj-r7-a"],
              enabled: true,
              config: { wakeLlmOnDelta: true },
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE xtwork_navigator_patrols SET enabled = 0 WHERE id NOT IN (${due1.id}, ${due2.id})
            `;
            yield* sql`
              UPDATE xtwork_navigator_patrols SET next_run_at = 100 WHERE id = ${due1.id}
            `;
            yield* sql`
              UPDATE xtwork_navigator_patrols SET next_run_at = 200 WHERE id = ${due2.id}
            `;
            patrolWakeCount = 0;
            onGitCmdForRevoke = async () => {
              await runChild(patrolSvc.updatePatrol(due2.id, l1.id, { enabled: false }));
            };
            const dueRuns = yield* patrolSvc.runDuePatrols(10_000_000);
            expect(dueRuns.some((r) => r.patrolId === due2.id)).toBe(false);
            expect(patrolWakeCount).toBe(0);
          } finally {
            setActiveXtworkPolicyHook(undefined);
          }
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-8 Slice 3 gaps: filters revoked project errors from headline/item/LLM wake, aborts manual run when enabled patrol disabled mid-precheck, checks patrol projectIds & wakeLlmOnDelta in commit guard, fails items_due on listShells error & scopes snooze wake to own leader, fails custom_digest on getItemEvents error, fails closed on pre-wake snapshot error, and preserves lastOutcome across patrol renames", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-r8-s3-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    try {
      await mkdir(repoA, { recursive: true });
      await mkdir(repoB, { recursive: true });
      for (const repo of [repoA, repoB]) {
        execFileSync("git", ["init", "-q"], { cwd: repo });
        execFileSync("git", ["config", "user.email", "test@xtwork.local"], { cwd: repo });
        execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
        await writeFile(join(repo, "init.txt"), "init\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: repo });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
      }
      await writeFile(join(repoB, "dirty-b.txt"), "dirty-b\n", "utf8");

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const l1 = yield* leaders.createLeader({
            id: "leader-r8-p1",
            name: "R8 Patrol Leader 1",
            awarenessScope: { kind: "projects", projectIds: ["proj-r8-a", "proj-r8-b"] },
            dispatchProjectIds: ["proj-r8-a", "proj-r8-b"],
            capabilityTier: "scoped_dispatch",
          });
          const l2 = yield* leaders.createLeader({
            id: "leader-r8-p2",
            name: "R8 Patrol Leader 2",
            awarenessScope: { kind: "projects", projectIds: ["proj-r8-b"] },
            capabilityTier: "observe",
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: "xtwork-leader-r8-p1" });

          const runChild = Effect.runPromiseWith(yield* Effect.context<never>());
          let failListShells = false;
          let failSnap = false;
          let failItemEvents = false;
          let failRepoAStatus = true;
          let onGitCmd: (() => Promise<void>) | null = null;
          let onBeforeWakeCommit: (() => Promise<void>) | null = null;
          const wakeTexts: string[] = [];

          const wrappedItems: typeof items = {
            ...items,
            getItemEvents: (id, options) =>
              failItemEvents
                ? (Effect.fail(imError("item events read failed")) as unknown as ReturnType<typeof items.getItemEvents>)
                : items.getItemEvents(id, options),
          };

          setActiveXtworkPolicyHook({
            isProtectedThread: () => false,
            getProtectedContext: () => undefined,
            resolveProviderPolicy: () => ({
              protected: false,
              policyDigest: null,
              failClosed: false,
              policyChanged: false,
            }),
            hasPersistedRunPolicy: () => false,
            bindRunPolicyInTxn: (cmdId, tid, rid) =>
              leaders.bindRunPolicy(cmdId, tid, rid).pipe(Effect.mapError((err) => imError(err))),
            publishBoundRunPolicySync: () => {},
            recordNativeThreadPolicy: () => Effect.void,
            findLeaderByDesktopThread: (tid) => leaders.findLeaderByDesktopThreadSync(tid),
            findLeaderById: (id) => leaders.findLeaderByIdSync(id),
            getRunPolicy: (rid) => leaders.getRunPolicySync(rid),
            resolveRunTriggerOrigin: (tid, rid) => leaders.resolveRunTriggerOriginSync(tid, rid),
          });

          try {
            const patrolSvc = yield* makeNavigatorPatrolService({
              leaders,
              items: wrappedItems,
              projectStore: {
                listShells: () =>
                  failListShells
                    ? Effect.fail(imError("listShells failed"))
                    : Effect.succeed([
                        { id: ProjectId.make("proj-r8-a"), title: "SecretRepoA", workspaceRoot: repoA },
                        { id: ProjectId.make("proj-r8-b"), title: "AllowedRepoB", workspaceRoot: repoB },
                      ]),
              } as never,
              projection: {
                getAgentAwarenessSnapshot: () =>
                  failSnap
                    ? Effect.fail(imError("snapshot unavailable"))
                    : Effect.succeed({ snapshotSequence: 1, threads: [] }),
              } as never,
              orchestrator: {
                dispatch: (cmd: { readonly commandId: string; readonly threadId: string; readonly text?: string }) =>
                  Effect.gen(function* () {
                    if (onBeforeWakeCommit) {
                      const cb = onBeforeWakeCommit;
                      onBeforeWakeCommit = null;
                      yield* Effect.promise(cb);
                    }
                    if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                      yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, `run-${cmd.commandId}`);
                    }
                    if (cmd.text) wakeTexts.push(cmd.text);
                    return { storedEvents: [] };
                  }),
              } as never,
              commandRunner: async (input) => {
                if (failRepoAStatus && input.cwd === repoA && input.args[0] === "status") {
                  if (onGitCmd) {
                    const cb = onGitCmd;
                    onGitCmd = null;
                    await cb();
                  }
                  return { stdout: "", stderr: "SECRET-DIAG-A-TOKEN", ok: false };
                }
                if (onGitCmd && input.cwd === repoB && input.args[0] === "status") {
                  const cb = onGitCmd;
                  onGitCmd = null;
                  await cb();
                }
                const stdout = execFileSync(input.command, [...input.args], {
                  cwd: input.cwd,
                  encoding: "utf8",
                });
                return { stdout, stderr: "", ok: true };
              },
            });

            const pErrLeak = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Revoke A Error Filter",
              kind: "git_repo_health",
              projectIds: ["proj-r8-a", "proj-r8-b"],
              config: { wakeLlmOnDelta: true },
            });
            onGitCmd = async () => {
              await runChild(
                leaders.updateLeader(l1.id, {
                  awarenessScope: { kind: "projects", projectIds: ["proj-r8-b"] },
                }),
              );
            };
            const leakRun = yield* patrolSvc.runPatrolNow(pErrLeak.id, l1.id, { force: true });
            expect(leakRun.outcome).toBe("woke_llm");
            expect(leakRun.summary).not.toContain("SECRET-DIAG-A-TOKEN");
            expect(leakRun.summary).not.toContain("SecretRepoA");
            expect(wakeTexts.at(-1)).not.toContain("SECRET-DIAG-A-TOKEN");
            expect(wakeTexts.at(-1)).not.toContain("SecretRepoA");
            failRepoAStatus = false;

            const pDisableMid = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Manual Disable Mid-Run",
              kind: "git_repo_health",
              projectIds: ["proj-r8-b"],
              enabled: true,
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeDisable = wakeTexts.length;
            const itemsBeforeDisable = (yield* items.listItems({ leaderId: l1.id })).length;
            onGitCmd = async () => {
              await runChild(patrolSvc.updatePatrol(pDisableMid.id, l1.id, { enabled: false }));
            };
            const disRun = yield* patrolSvc.runPatrolNow(pDisableMid.id, l1.id, { force: true });
            expect(disRun.outcome).toBe("skipped_paused");
            expect(wakeTexts.length).toBe(wakesBeforeDisable);
            expect((yield* items.listItems({ leaderId: l1.id })).length).toBe(itemsBeforeDisable);

            const pGuardWake = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Guard Wake Off",
              kind: "git_repo_health",
              projectIds: ["proj-r8-b"],
              enabled: true,
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeGuard = wakeTexts.length;
            onBeforeWakeCommit = async () => {
              await runChild(patrolSvc.updatePatrol(pGuardWake.id, l1.id, { config: { wakeLlmOnDelta: false } }));
            };
            const guardRun = yield* patrolSvc.runPatrolNow(pGuardWake.id, l1.id, { force: true });
            expect(guardRun.outcome).toBe("flagged");
            expect(wakeTexts.length).toBe(wakesBeforeGuard);

            const nowMs = yield* Clock.currentTimeMillis;
            const otherSnoozed = yield* items.createItem({
              leaderId: l2.id,
              title: "L2 Snoozed Item",
              doneMeans: "Stay snoozed",
              status: "snoozed",
              snoozedUntil: nowMs + 1_000,
            });
            const pItemsDue = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Items Due Scoped",
              kind: "items_due",
              enabled: true,
            });
            failListShells = true;
            const listFailDue = yield* patrolSvc.runPatrolNow(pItemsDue.id, l1.id, {
              nowMs: nowMs + 10_000,
            });
            expect(listFailDue.outcome).toBe("error");
            failListShells = false;
            yield* patrolSvc.runPatrolNow(pItemsDue.id, l1.id, { nowMs: nowMs + 10_000 });
            expect((yield* items.getItem(otherSnoozed.item.id))?.status).toBe("snoozed");

            const digestItem = yield* items.createItem({
              leaderId: l1.id,
              title: "Digest Item Events Fail",
              doneMeans: "Done",
            });
            yield* items.updateItem({
              itemId: digestItem.item.id,
              leaderId: l1.id,
              expectedVersion: digestItem.item.version,
              patch: { title: "Digest Item Updated" },
              actorKind: "owner",
            });
            const pDigest = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Digest Read Err",
              kind: "custom_digest",
              projectIds: [],
            });
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE xtwork_items SET updated_at = ${digestItem.item.createdAt + 5_000} WHERE id = ${digestItem.item.id}`;
            yield* sql`UPDATE xtwork_navigator_patrols SET last_run_at = ${digestItem.item.createdAt} WHERE id = ${pDigest.id}`;
            failItemEvents = true;
            const digestErrRun = yield* patrolSvc.runPatrolNow(pDigest.id, l1.id, {
              nowMs: digestItem.item.createdAt + 50_000,
            });
            expect(digestErrRun.outcome).toBe("error");
            expect((yield* patrolSvc.getPatrol(pDigest.id))?.lastRunAt).toBe(digestItem.item.createdAt);
            failItemEvents = false;

            const pSnapWake = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Pre-Wake Snap Err",
              kind: "git_repo_health",
              projectIds: ["proj-r8-b"],
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeSnapErr = wakeTexts.length;
            failSnap = true;
            const snapErrRun = yield* patrolSvc.runPatrolNow(pSnapWake.id, l1.id, { force: true });
            expect(snapErrRun.outcome).toBe("error");
            expect(wakeTexts.length).toBe(wakesBeforeSnapErr);
            failSnap = false;

            const pOldClean = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Older Clean Patrol",
              kind: "items_due",
            });
            const pNewErr = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Newer Error Patrol",
              kind: "git_repo_health",
              projectIds: ["proj-r8-b"],
            });
            yield* patrolSvc.runPatrolNow(pOldClean.id, l1.id);
            failListShells = true;
            yield* patrolSvc.runPatrolNow(pNewErr.id, l1.id);
            failListShells = false;
            expect((yield* patrolSvc.summarizeLeader(l1.id)).lastOutcome).toBe("error");
            yield* patrolSvc.updatePatrol(pOldClean.id, l1.id, { name: "Renamed Older Clean Patrol" });
            expect((yield* patrolSvc.summarizeLeader(l1.id)).lastOutcome).toBe("error");
          } finally {
            setActiveXtworkPolicyHook(undefined);
          }
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-9 Slice 3 gaps: wake commit guard checks projectErrors projectIds, items_due/custom_digest record listItems errors, concurrent updatePatrol preserves partial edits, snapshot failure preserves old fingerprint for recovery wake, custom_digest sees event #101+ and owner items past 50 patrol items, upgrade backfills last_outcome_at, and Crew fails cleanly without orchestrator", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-r9-s3-"));
    const repoA = join(tempDir, "repo-a");
    const repoB = join(tempDir, "repo-b");
    await mkdir(repoA, { recursive: true });
    await mkdir(repoB, { recursive: true });
    for (const dir of [repoA, repoB]) {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      execFileSync("git", ["config", "user.email", "test@xtwork.local"], { cwd: dir });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
      await writeFile(join(dir, "README.md"), "# Init\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: dir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
      await writeFile(join(dir, "dirty.txt"), "changed\n", "utf8");
    }

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const sql = yield* SqlClient.SqlClient;
          const l1 = yield* leaders.createLeader({
            id: "leader-r9-p1",
            name: "R9 Patrol Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-r9-a", "proj-r9-b"] },
            dispatchProjectIds: ["proj-r9-a", "proj-r9-b"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: "xtwork-leader-r9-p1" });

          const runChild = Effect.runPromiseWith(yield* Effect.context<never>());
          let failListItems = false;
          let failSnap = false;
          let onBeforeWakeCommit: (() => Promise<void>) | null = null;
          const wakeTexts: string[] = [];

          const wrappedItems: typeof items = {
            ...items,
            listItems: (input) =>
              failListItems
                ? (Effect.fail(imError("listItems transient error")) as unknown as ReturnType<
                    typeof items.listItems
                  >)
                : items.listItems(input),
          };

          setActiveXtworkPolicyHook({
            isProtectedThread: () => false,
            getProtectedContext: () => undefined,
            resolveProviderPolicy: () => ({
              protected: false,
              policyDigest: null,
              failClosed: false,
              policyChanged: false,
            }),
            hasPersistedRunPolicy: () => false,
            bindRunPolicyInTxn: (cmdId, tid, rid) =>
              leaders.bindRunPolicy(cmdId, tid, rid).pipe(Effect.mapError((err) => imError(err))),
            publishBoundRunPolicySync: () => {},
            recordNativeThreadPolicy: () => Effect.void,
            findLeaderByDesktopThread: (tid) => leaders.findLeaderByDesktopThreadSync(tid),
            findLeaderById: (id) => leaders.findLeaderByIdSync(id),
            getRunPolicy: (rid) => leaders.getRunPolicySync(rid),
            resolveRunTriggerOrigin: (tid, rid) => leaders.resolveRunTriggerOriginSync(tid, rid),
          });

          try {
            const patrolSvc = yield* makeNavigatorPatrolService({
              leaders,
              items: wrappedItems,
              projectStore: {
                listShells: () =>
                  Effect.succeed([
                    { id: ProjectId.make("proj-r9-a"), title: "RepoA", workspaceRoot: repoA },
                    { id: ProjectId.make("proj-r9-b"), title: "RepoB", workspaceRoot: repoB },
                  ]),
              } as never,
              projection: {
                getAgentAwarenessSnapshot: () =>
                  failSnap
                    ? Effect.fail(imError("snapshot unavailable"))
                    : Effect.succeed({ snapshotSequence: 1, threads: [] }),
              } as never,
              orchestrator: {
                dispatch: (cmd: { readonly commandId: string; readonly threadId: string; readonly text?: string }) =>
                  Effect.gen(function* () {
                    if (onBeforeWakeCommit) {
                      const cb = onBeforeWakeCommit;
                      onBeforeWakeCommit = null;
                      yield* Effect.promise(cb);
                    }
                    if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                      yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, `run-${cmd.commandId}`);
                    }
                    if (cmd.text) wakeTexts.push(cmd.text);
                    return { storedEvents: [] };
                  }),
              } as never,
              commandRunner: async (input) => {
                if (input.cwd === repoA && input.args[0] === "status") {
                  return { stdout: "", stderr: "REPO-A-DIAG-ERR", ok: false };
                }
                const stdout = execFileSync(input.command, [...input.args], {
                  cwd: input.cwd,
                  encoding: "utf8",
                });
                return { stdout, stderr: "", ok: true };
              },
            });

            const pErrGuard = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Error Project Guard",
              kind: "git_repo_health",
              projectIds: ["proj-r9-a", "proj-r9-b"],
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeErrGuard = wakeTexts.length;
            onBeforeWakeCommit = async () => {
              await runChild(
                leaders.updateLeader(l1.id, {
                  awarenessScope: { kind: "projects", projectIds: ["proj-r9-b"] },
                }),
              );
            };
            const errGuardRun = yield* patrolSvc.runPatrolNow(pErrGuard.id, l1.id, { force: true });
            expect(errGuardRun.outcome).toBe("error");
            expect(wakeTexts.length).toBe(wakesBeforeErrGuard);

            const pMerge = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Original Name",
              kind: "items_due",
              intervalMinutes: 30,
            });
            yield* Effect.all(
              [
                patrolSvc.updatePatrol(pMerge.id, l1.id, { name: "Renamed Concurrent" }),
                patrolSvc.updatePatrol(pMerge.id, l1.id, { intervalMinutes: 90 }),
              ],
              { concurrency: "unbounded" },
            );
            const mergedPatrol = yield* patrolSvc.getPatrol(pMerge.id);
            expect(mergedPatrol?.name).toBe("Renamed Concurrent");
            expect(mergedPatrol?.intervalMinutes).toBe(90);

            failListItems = true;
            const listErrRun = yield* patrolSvc.runPatrolNow(pMerge.id, l1.id);
            expect(listErrRun.outcome).toBe("error");
            expect((yield* patrolSvc.listPatrolRuns(pMerge.id)).length).toBeGreaterThanOrEqual(1);
            failListItems = false;

            const pSnapRec = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Snap Recovery Wake",
              kind: "git_repo_health",
              projectIds: ["proj-r9-b"],
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeSnap = wakeTexts.length;
            failSnap = true;
            const snapFailRun = yield* patrolSvc.runPatrolNow(pSnapRec.id, l1.id);
            expect(snapFailRun.outcome).toBe("error");
            expect(wakeTexts.length).toBe(wakesBeforeSnap);
            failSnap = false;
            const snapOkRun = yield* patrolSvc.runPatrolNow(pSnapRec.id, l1.id);
            expect(snapOkRun.outcome).toBe("woke_llm");
            expect(wakeTexts.length).toBe(wakesBeforeSnap + 1);

            const manyEvtItem = yield* items.createItem({
              leaderId: l1.id,
              title: "Over 100 Events Item",
              doneMeans: "Catch #101",
            });
            const baseTs = manyEvtItem.item.createdAt;
            for (let idx = 1; idx <= 105; idx++) {
              yield* sql`
                INSERT INTO xtwork_item_events (
                  event_id, item_id, leader_id, action, actor_kind, actor_run_id, payload_json, mail, created_at
                ) VALUES (
                  ${`evt-r9-${idx}`}, ${manyEvtItem.item.id}, ${l1.id}, 'updated',
                  ${idx === 105 ? "owner" : "patrol"}, NULL, '{}', 'none',
                  ${idx === 105 ? baseTs + 10_000 : baseTs - 1_000}
                )
              `;
            }
            yield* sql`UPDATE xtwork_items SET updated_at = ${baseTs + 10_000} WHERE id = ${manyEvtItem.item.id}`;
            for (let pIdx = 0; pIdx < 55; pIdx++) {
              yield* items.createItem({
                leaderId: l1.id,
                title: `Patrol Noise ${pIdx}`,
                doneMeans: "Noise",
                sourceOrigin: "patrol",
                actorKind: "patrol",
              });
            }
            const pDigest101 = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Digest 101",
              kind: "custom_digest",
              projectIds: ["proj-r9-b"],
            });
            yield* sql`UPDATE xtwork_navigator_patrols SET last_run_at = ${baseTs + 5_000} WHERE id = ${pDigest101.id}`;
            const digest101Run = yield* patrolSvc.runPatrolNow(pDigest101.id, l1.id, {
              nowMs: baseTs + 20_000,
            });
            expect(digest101Run.outcome).toBe("flagged");
            expect(digest101Run.summary).toContain("1 项事项变动");

            const pUpClean = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Upgrade Clean",
              kind: "items_due",
            });
            const pUpErr = yield* patrolSvc.createPatrol({
              leaderId: l1.id,
              name: "Upgrade Err",
              kind: "items_due",
            });
            const upBase = yield* Clock.currentTimeMillis;
            yield* sql`
              UPDATE xtwork_navigator_patrols
              SET last_status = 'silent_clean', last_run_at = ${upBase + 100_000}, last_outcome_at = NULL
              WHERE id = ${pUpClean.id}
            `;
            yield* sql`
              UPDATE xtwork_navigator_patrols
              SET last_status = 'error', last_run_at = NULL, last_outcome_at = NULL, updated_at = ${upBase + 200_000}
              WHERE id = ${pUpErr.id}
            `;
            yield* sql`
              INSERT INTO xtwork_navigator_patrol_runs (
                run_id, patrol_id, leader_id, started_at, finished_at, outcome, tokens_avoided, fingerprint, summary, item_id
              ) VALUES (
                'prun-r9-up-err', ${pUpErr.id}, ${l1.id}, ${upBase + 200_000}, ${upBase + 200_000}, 'error', 1, NULL, 'upgraded err', NULL
              )
            `;
            const upgradedSvc = yield* makeNavigatorPatrolService({ leaders, items });
            expect((yield* upgradedSvc.summarizeLeader(l1.id)).lastOutcome).toBe("error");

            const schedNoOrch = yield* makeCrewScheduler({ leaders, items, inquiries });
            const noOrchRes = yield* schedNoOrch.requestCrewDispatch({
              leaderId: l1.id,
              projectId: "proj-r9-b",
              title: "No Orchestrator Crew",
              prompt: "Should fail",
              parentThreadId: "xtwork-leader-r9-p1",
              clientRequestId: "r9-no-orch-1",
              callerOrigin: "desktop_user",
            });
            expect(noOrchRes.status).toBe("failed");
            expect((yield* schedNoOrch.getSlotBudget()).activeGlobal).toBe(0);
          } finally {
            setActiveXtworkPolicyHook(undefined);
          }
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-10 Slice 3 gaps: legacy no-orchestrator running Crew is reaped past grace without orchestrator, concurrent disable preserves next_run_at null during patrol finalization, transient dispatch failure restores last_fingerprint and last_run_at for retry wake, and custom_digest paginates beyond 200 items", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-r10-s3-"));
    const repoDir = join(tempDir, "repo-r10");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@xtwork.local"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Xtwork Test"], { cwd: repoDir, stdio: "ignore" });
    await writeFile(join(repoDir, "README.md"), "# R10\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
    await writeFile(join(repoDir, "dirty.txt"), "dirty\n", "utf8");

    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const sql = yield* SqlClient.SqlClient;
          const now = yield* Clock.currentTimeMillis;

          const lMain = yield* leaders.createLeader({
            id: "leader-r10-s3",
            name: "R10 Slice3 Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-r10-a", "proj-r10-b"] },
            dispatchProjectIds: ["proj-r10-a", "proj-r10-b"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(lMain.id, { pinnedThreadId: "xtwork-leader-r10-s3" });

          const lDigest = yield* leaders.createLeader({
            id: "leader-r10-digest",
            name: "R10 Digest Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-r10-a"] },
            dispatchProjectIds: ["proj-r10-a"],
            capabilityTier: "scoped_dispatch",
          });
          yield* leaders.updateLeader(lDigest.id, { pinnedThreadId: "xtwork-leader-r10-digest" });

          const schedNoOrch = yield* makeCrewScheduler({ leaders, items, inquiries });

          yield* sql`
            INSERT INTO xtwork_crew_runs (
              crew_id, thread_id, leader_id, item_id, project_id,
              parent_thread_id, parent_run_id, client_request_id, title, prompt,
              state, approval_grant, lease_epoch, lease_expires_at, auto_coding_used,
              terminal_outcome, digest_state, digest_due_at, last_error,
              dispatched_run_id, interrupt_pending, created_at, updated_at
            ) VALUES (
              'crew-r10-legacy-stale', 'xtwork-crew-r10-legacy-stale', ${lMain.id}, NULL, 'proj-r10-a',
              'xtwork-leader-r10-s3', NULL, 'req-r10-legacy-stale', 'Stale Legacy Crew', 'Work',
              'running', 'desktop_user', 1, NULL, 0,
              NULL, 'none', NULL, NULL,
              NULL, 0, ${now - 120_000}, ${now - 120_000}
            )
          `;
          yield* sql`
            INSERT INTO xtwork_crew_runs (
              crew_id, thread_id, leader_id, item_id, project_id,
              parent_thread_id, parent_run_id, client_request_id, title, prompt,
              state, approval_grant, lease_epoch, lease_expires_at, auto_coding_used,
              terminal_outcome, digest_state, digest_due_at, last_error,
              dispatched_run_id, interrupt_pending, created_at, updated_at
            ) VALUES (
              'crew-r10-legacy-fresh', 'xtwork-crew-r10-legacy-fresh', ${lMain.id}, NULL, 'proj-r10-b',
              'xtwork-leader-r10-s3', NULL, 'req-r10-legacy-fresh', 'Fresh Legacy Crew', 'Work',
              'running', 'desktop_user', 1, NULL, 0,
              NULL, 'none', NULL, NULL,
              NULL, 0, ${now - 5_000}, ${now - 5_000}
            )
          `;

          yield* schedNoOrch.reconcileCrewRuns();
          const staleAfter = yield* schedNoOrch.getCrew("crew-r10-legacy-stale");
          const freshAfter = yield* schedNoOrch.getCrew("crew-r10-legacy-fresh");
          expect(staleAfter?.state).toBe("failed");
          expect(freshAfter?.state).toBe("running");
          const budgetAfterReap = yield* schedNoOrch.getSlotBudget();
          expect(budgetAfterReap.activeByProject["proj-r10-a"] ?? 0).toBe(0);
          expect(budgetAfterReap.activeByProject["proj-r10-b"]).toBe(1);

          const runChild = Effect.runPromiseWith(yield* Effect.context<never>());
          let onBeforeDispatch: (() => Promise<void>) | null = null;
          let failDispatch = false;
          const wakeTexts: string[] = [];

          setActiveXtworkPolicyHook({
            isProtectedThread: () => false,
            getProtectedContext: () => undefined,
            resolveProviderPolicy: () => ({
              protected: false,
              policyDigest: null,
              failClosed: false,
              policyChanged: false,
            }),
            hasPersistedRunPolicy: () => false,
            bindRunPolicyInTxn: (cmdId, tid, rid) =>
              leaders.bindRunPolicy(cmdId, tid, rid).pipe(Effect.mapError((err) => imError(err))),
            publishBoundRunPolicySync: () => {},
            recordNativeThreadPolicy: () => Effect.void,
            findLeaderByDesktopThread: (tid) => leaders.findLeaderByDesktopThreadSync(tid),
            findLeaderById: (id) => leaders.findLeaderByIdSync(id),
            getRunPolicy: (rid) => leaders.getRunPolicySync(rid),
            resolveRunTriggerOrigin: (tid, rid) => leaders.resolveRunTriggerOriginSync(tid, rid),
          });

          try {
            const patrolSvc = yield* makeNavigatorPatrolService({
              leaders,
              items,
              projectStore: {
                listShells: () =>
                  Effect.succeed([
                    { id: ProjectId.make("proj-r10-a"), title: "RepoR10", workspaceRoot: repoDir },
                  ]),
              } as never,
              projection: {
                getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
              } as never,
              orchestrator: {
                dispatch: (cmd: { readonly commandId: string; readonly threadId: string; readonly text?: string }) =>
                  Effect.gen(function* () {
                    if (failDispatch) {
                      return yield* imError("transient orchestrator dispatch outage");
                    }
                    if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                      yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, `run-${cmd.commandId}`);
                    }
                    if (cmd.text) wakeTexts.push(cmd.text);
                    if (onBeforeDispatch) {
                      const cb = onBeforeDispatch;
                      onBeforeDispatch = null;
                      yield* Effect.promise(cb);
                    }
                    return { storedEvents: [] };
                  }),
              } as never,
              commandRunner: async (input) => {
                const stdout = execFileSync(input.command, [...input.args], {
                  cwd: input.cwd,
                  encoding: "utf8",
                });
                return { stdout, stderr: "", ok: true };
              },
            });

            const pDisable = yield* patrolSvc.createPatrol({
              leaderId: lMain.id,
              name: "Concurrent Disable Patrol",
              kind: "git_repo_health",
              projectIds: ["proj-r10-a"],
              intervalMinutes: 30,
              config: { wakeLlmOnDelta: true },
            });
            onBeforeDispatch = async () => {
              await runChild(patrolSvc.updatePatrol(pDisable.id, lMain.id, { enabled: false }));
            };
            const disableRun = yield* patrolSvc.runPatrolNow(pDisable.id, lMain.id);
            expect(disableRun.outcome).toBe("woke_llm");
            const afterDisable = yield* patrolSvc.getPatrol(pDisable.id);
            expect(afterDisable?.enabled).toBe(false);
            expect(afterDisable?.nextRunAt).toBeNull();

            const pRetry = yield* patrolSvc.createPatrol({
              leaderId: lMain.id,
              name: "Transient Dispatch Failure Retry",
              kind: "git_repo_health",
              projectIds: ["proj-r10-a"],
              intervalMinutes: 30,
              config: { wakeLlmOnDelta: true },
            });
            const wakesBeforeRetry = wakeTexts.length;
            failDispatch = true;
            const failRun = yield* patrolSvc.runPatrolNow(pRetry.id, lMain.id);
            expect(failRun.outcome).toBe("flagged");
            const midRetryPatrol = yield* patrolSvc.getPatrol(pRetry.id);
            expect(midRetryPatrol?.lastFingerprint).toBeNull();
            expect(midRetryPatrol?.lastRunAt).toBeNull();
            expect(wakeTexts.length).toBe(wakesBeforeRetry);

            failDispatch = false;
            const okRetryRun = yield* patrolSvc.runPatrolNow(pRetry.id, lMain.id);
            expect(okRetryRun.outcome).toBe("woke_llm");
            expect(wakeTexts.length).toBe(wakesBeforeRetry + 1);

            const beforeDigestTs = (yield* Clock.currentTimeMillis) - 5_000;
            for (let idx = 1; idx <= 205; idx++) {
              yield* items.createItem({
                leaderId: lDigest.id,
                title: `Digest Item ${idx}`,
                doneMeans: "Done",
              });
            }
            const pDigest = yield* patrolSvc.createPatrol({
              leaderId: lDigest.id,
              name: "Digest Over 200 Items",
              kind: "custom_digest",
              projectIds: ["proj-r10-a"],
            });
            yield* sql`UPDATE xtwork_navigator_patrols SET last_run_at = ${beforeDigestTs} WHERE id = ${pDigest.id}`;
            const digestRun = yield* patrolSvc.runPatrolNow(pDigest.id, lDigest.id, {
              nowMs: (yield* Clock.currentTimeMillis) + 10_000,
            });
            expect(digestRun.outcome).toBe("flagged");
            expect(digestRun.summary).toContain("205 项事项变动");
          } finally {
            setActiveXtworkPolicyHook(undefined);
          }
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-11 Slice 3 gaps: custom_digest deduplicates items updated between page queries and paused-leader early return preserves concurrent patrol disable atomically", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const sql = yield* SqlClient.SqlClient;

        const lDedup = yield* leaders.createLeader({
          id: "leader-r11-dedup",
          name: "R11 Dedup Leader",
          awarenessScope: { kind: "projects", projectIds: ["proj-r11-a"] },
          dispatchProjectIds: ["proj-r11-a"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(lDedup.id, { pinnedThreadId: "xtwork-leader-r11-dedup" });

        const beforeTs = (yield* Clock.currentTimeMillis) - 5_000;
        let firstItemId = "";
        for (let idx = 1; idx <= 205; idx++) {
          const created = yield* items.createItem({
            leaderId: lDedup.id,
            title: `R11 Item ${idx}`,
            doneMeans: "Done",
          });
          if (idx === 1) firstItemId = created.item.id;
        }

        let pageCalls = 0;
        const wrappedItems: typeof items = {
          ...items,
          listItems: (input) =>
            Effect.gen(function* () {
              pageCalls += 1;
              const rows = yield* items.listItems(input);
              if (pageCalls === 1 && firstItemId) {
                yield* sql`
                  UPDATE xtwork_items
                  SET updated_at = updated_at + 60000
                  WHERE id = ${firstItemId}
                `;
              }
              return rows;
            }),
        };

        const patrolSvc = yield* makeNavigatorPatrolService({
          leaders,
          items: wrappedItems,
        });
        const pDedup = yield* patrolSvc.createPatrol({
          leaderId: lDedup.id,
          name: "Dedup Cross Page Patrol",
          kind: "custom_digest",
          projectIds: ["proj-r11-a"],
        });
        yield* sql`UPDATE xtwork_navigator_patrols SET last_run_at = ${beforeTs} WHERE id = ${pDedup.id}`;
        const dedupRun = yield* patrolSvc.runPatrolNow(pDedup.id, lDedup.id, {
          nowMs: (yield* Clock.currentTimeMillis) + 120_000,
        });
        expect(pageCalls).toBeGreaterThanOrEqual(2);
        expect(dedupRun.outcome).toBe("flagged");
        expect(dedupRun.summary).toContain("205 项事项变动");

        const lPaused = yield* leaders.createLeader({
          id: "leader-r11-paused",
          name: "R11 Paused Leader",
          awarenessScope: { kind: "projects", projectIds: ["proj-r11-a"] },
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(lPaused.id, { status: "paused" });

        let disableDuringGetLeader: (() => Effect.Effect<void>) | null = null;
        const racingLeaders: typeof leaders = {
          ...leaders,
          getLeader: (id) =>
            Effect.gen(function* () {
              const rec = yield* leaders.getLeader(id);
              if (disableDuringGetLeader && id === lPaused.id) {
                const fn = disableDuringGetLeader;
                disableDuringGetLeader = null;
                yield* fn();
              }
              return rec;
            }),
        };
        const pausedPatrolSvc = yield* makeNavigatorPatrolService({
          leaders: racingLeaders,
          items,
        });
        const pPaused = yield* pausedPatrolSvc.createPatrol({
          leaderId: lPaused.id,
          name: "Paused Concurrent Disable",
          kind: "items_due",
          intervalMinutes: 30,
        });
        disableDuringGetLeader = () =>
          pausedPatrolSvc.updatePatrol(pPaused.id, lPaused.id, { enabled: false }).pipe(Effect.asVoid, Effect.ignore);

        const skippedRun = yield* pausedPatrolSvc.runPatrolNow(pPaused.id, lPaused.id);
        expect(skippedRun.outcome).toBe("skipped_paused");
        const afterPaused = yield* pausedPatrolSvc.getPatrol(pPaused.id);
        expect(afterPaused?.enabled).toBe(false);
        expect(afterPaused?.nextRunAt).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });
});
