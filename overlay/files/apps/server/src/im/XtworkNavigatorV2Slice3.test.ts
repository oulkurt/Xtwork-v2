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
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { McpProtocol, McpServer } from "effect/ai";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { isNavigatorPluginToolAllowed } from "./XtworkImSecurity.ts";
import {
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
            commandRunner: async () => ({ stdout: "", stderr: "gh auth failed", ok: false }),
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
});
