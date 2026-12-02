// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectFailure:off preferSucceedSomeOrNone:off anyUnknownInErrorContext:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as Fiber from "effect/Fiber";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { McpProtocol, McpServer } from "effect/ai";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import {
  DEFAULT_CREW_BUDGET,
  RemoteLaunchDispatchTracker,
  checkNavigatorDelegationAllowedHook,
  makeCrewScheduler,
  setActiveCrewHookController,
  withCrewAutoDelegationHook,
} from "./XtworkCrewScheduler.ts";
import * as XtworkImMcp from "./XtworkImMcp.ts";
import { isValidMarkdownName, XtworkImMemory } from "./XtworkImMemory.ts";
import { imError, isLeaderDesktopThread } from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  findXtworkLeaderByDesktopThread,
  isProtectedXtworkThread,
  layer as xtworkImLayer,
  reconcileAndBootstrapLeaderRoles,
  route as xtworkImRoute,
  setActiveXtworkPolicyHook,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import {
  MAX_HOME_PROMPT_BYTES,
  XtworkNavigatorHome,
  evaluateMemoryDegradation,
  loadNavigatorHomeContextHook,
  normalizeMemoryGuardInquiryKey,
  normalizeMemoryGuardPathKey,
  reconcilePendingRoleSync,
  setActiveNavigatorHomeContextHook,
  sha256Hex,
  syncLeaderSoulFilesAndDb,
} from "./XtworkNavigatorHome.ts";
import { makeNavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import { makeNavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import {
  getActiveNavigatorControlPlaneRuntime,
  isNavigatorToolVisible,
  layer as navigatorMcpLayer,
  navigatorToolAllowed,
  runNavigatorTool,
  setActiveNavigatorControlPlaneRuntime,
} from "./XtworkNavigatorMcp.ts";
import { makeNavigatorPatrolService } from "./XtworkNavigatorPatrol.ts";

function makeDesktopAuthLayer() {
  return Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        subject: "desktop-bootstrap",
        scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
      }),
  } as unknown as EnvironmentAuth["Service"]);
}

function makeThreadSnapshot(input: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status: AgentAwarenessThread["status"];
  readonly activityRunStatus?: AgentAwarenessThread["activityRunStatus"];
}): AgentAwarenessThread {
  const now = DateTime.nowUnsafe();
  return {
    id: ThreadId.make(input.id),
    projectId: ProjectId.make(input.projectId),
    title: input.title,
    status: input.status,
    activityRunStatus: input.activityRunStatus ?? (input.status === "running" ? "running" : null),
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make(input.id),
      relationshipToParent: null,
    },
    latestRunBackgroundWake: false,
    latestRunStopRequested: false,
    modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
    pendingBackgroundTasks: [],
    pendingRuntimeRequest: null,
    settledOverride: null,
    updatedAt: now,
    creationSource: "web",
    latestRunCompletedAt: null,
    archivedAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pendingGuestMessageCount: 0,
    activeRunId: null,
    latestRunId: null,
    hasActionableProposedPlan: false,
  };
}

describe("ADR-014 v2.1 Slice 2: Items, Unified Home, Inquiry Gates, Crew Scheduler, and Navigator MCP", () => {
  it("enforces mandatory done_means, OCC 409 conflicts, Owner cancel absorbing lock, Snooze auto-wake, and transactional outbox", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const leader = yield* leaders.ensureDefaultLeader();
        const items = yield* makeNavigatorItemsStore();

        const missingCriteria = yield* items
          .createItem({ leaderId: leader.id, title: "Fix CI", doneMeans: "   " })
          .pipe(Effect.result);
        expect(missingCriteria._tag).toBe("Failure");

        const { item: created } = yield* items.createItem({
          leaderId: leader.id,
          title: "Release Slice 2",
          description: "Ship Navigator v2 Slice 2",
          doneMeans: "All typecheck and Vitest checks green",
          priority: "high",
        });
        expect(created.version).toBe(1);
        expect(created.status).toBe("open");

        const updatedV2 = yield* items.updateItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 1,
          patch: { status: "in_progress" },
          actorKind: "navigator",
        });
        expect(updatedV2.ok).toBe(true);
        if (updatedV2.ok) {
          expect(updatedV2.item.version).toBe(2);
        }

        const staleConflict = yield* items.updateItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 1,
          patch: { title: "Stale update" },
          actorKind: "navigator",
        });
        expect(staleConflict.ok).toBe(false);
        if (!staleConflict.ok) {
          expect(staleConflict.code).toBe("version_conflict");
        }

        const ownerCancelled = yield* items.updateItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 2,
          patch: { status: "cancelled" },
          actorKind: "owner",
        });
        expect(ownerCancelled.ok).toBe(true);
        if (ownerCancelled.ok) {
          expect(ownerCancelled.item.cancelledBy).toBe("owner");
        }

        const navigatorReopenDenied = yield* items.updateItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 3,
          patch: { status: "open" },
          actorKind: "navigator",
        });
        expect(navigatorReopenDenied.ok).toBe(false);
        if (!navigatorReopenDenied.ok) {
          expect(navigatorReopenDenied.code).toBe("owner_cancelled_locked");
        }

        const ownerReopened = yield* items.updateItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 3,
          patch: { status: "open" },
          actorKind: "owner",
        });
        expect(ownerReopened.ok).toBe(true);
        if (ownerReopened.ok) {
          expect(ownerReopened.item.cancelledBy).toBeNull();
          expect(ownerReopened.item.version).toBe(4);
        }

        const pastSnooze = yield* items.snoozeItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 4,
          snoozedUntil: Date.now() - 10_000,
          actorKind: "navigator",
        });
        expect(pastSnooze.ok).toBe(false);

        const futureTs = Date.now() + 5_000;
        const snoozed = yield* items.snoozeItem({
          itemId: created.id,
          leaderId: leader.id,
          expectedVersion: 4,
          snoozedUntil: futureTs,
          reason: "Wait for CI",
          actorKind: "navigator",
        });
        expect(snoozed.ok).toBe(true);

        const woken = yield* items.wakeDueSnoozedItems(futureTs + 1);
        expect(woken).toHaveLength(1);
        expect(woken[0]?.status).toBe("open");

        const owed = yield* items.listOwedMailEvents(leader.id);
        expect(owed.some((e) => e.itemId === created.id && e.action === "unsnoozed" && e.mail === "owed")).toBe(true);

        const marked = yield* items.markMailSent(owed.map((e) => e.eventId));
        expect(marked).toBe(owed.length);
        expect(yield* items.listOwedMailEvents(leader.id)).toHaveLength(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("manages unified home layout, ROLE.md fallback, desktop-only CREW.md, read-only NAVIGATOR.md, and dual-threshold memory guard", async () => {
    const rootDir = await mkdtemp(join(tmpdir(), "xtwork-home-test-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const leader = yield* leaders.ensureDefaultLeader();
          const home = new XtworkNavigatorHome(rootDir);
          const leaderDir = yield* Effect.promise(() => home.ensureLeaderHome(leader.id));
          yield* Effect.promise(() => writeFile(join(leaderDir, "ROLE.md"), "# Legacy Soul\nKeep careful.", "utf8"));

          const manifest = yield* Effect.promise(() => home.syncNavigatorManifest(leader));
          expect(manifest).toContain(leader.id);

          const soulRead = yield* Effect.promise(() => home.readFile({ leaderId: leader.id, kind: "soul" }));
          expect(soulRead.content).toContain("Legacy Soul");

          const writeManifestDenied = yield* Effect.tryPromise(() =>
            home.writeStaticFile({ leaderId: leader.id, kind: "navigator_manifest", content: "hacked" }),
          ).pipe(Effect.result);
          expect(writeManifestDenied._tag).toBe("Failure");

          yield* Effect.promise(() =>
            home.writeStaticFile({ leaderId: leader.id, kind: "crew", content: "# Crew Playbook\nRun focused checks." }),
          );
          const imCrewBlocked = yield* Effect.tryPromise(() =>
            home.readFile({ leaderId: leader.id, kind: "crew", triggerOrigin: "im_inbound" }),
          ).pipe(Effect.result);
          expect(imCrewBlocked._tag).toBe("Failure");

          const desktopCrewRead = yield* Effect.promise(() =>
            home.readFile({ leaderId: leader.id, kind: "crew", triggerOrigin: "desktop_user" }),
          );
          expect(desktopCrewRead.content).toContain("Crew Playbook");

          const richMemory = [
            "# Goals",
            "Track platform roadmap and milestones carefully across repositories.",
            "# Constraints",
            "Never deploy unverified migrations without smoke testing first.",
            "# Decisions",
            "Keep Slice 2 Crew queue bounded to two global concurrent runs.",
            "# Contacts",
            "Engineering leads across frontend, backend, and infrastructure teams.",
          ].join("\n\n");

          const initialWrite = yield* Effect.promise(() =>
            home.writeMemoryChecked({ leaderId: leader.id, scope: "private", nextText: richMemory }),
          );
          expect(initialWrite.status).toBe("written");

          const minorAppend = yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: leader.id,
              scope: "private",
              nextText: `${richMemory}\n\n# Extra\nVerified Slice 2 unit suite.`,
            }),
          );
          expect(minorAppend.status).toBe("written");
          const currentSha = minorAppend.status === "written" ? minorAppend.sha256 : "";

          const conflictWrite = yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: leader.id,
              scope: "private",
              expectedSha256: "stale-sha",
              nextText: `${richMemory}\n\nstale`,
            }),
          );
          expect(conflictWrite.status).toBe("conflict");

          const destructive = "# Reset\nEmpty.";
          const evalReport = evaluateMemoryDegradation(`${richMemory}\n\n# Extra\nVerified Slice 2 unit suite.`, destructive);
          expect(evalReport.shrinkRatio).toBeGreaterThan(0.3);
          expect(evalReport.headingDrop).toBeGreaterThanOrEqual(3);
          expect(evalReport.degraded).toBe(true);

          const guarded = yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: leader.id,
              scope: "private",
              expectedSha256: currentSha,
              nextText: destructive,
            }),
          );
          expect(guarded.status).toBe("needs_approval");

          const bypassed = yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: leader.id,
              scope: "private",
              expectedSha256: currentSha,
              nextText: destructive,
              bypassDegradationCheck: true,
            }),
          );
          expect(bypassed.status).toBe("written");
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  });

  it("enforces Crew 2-slot global + 1-per-project serialization, 30s lease recovery, 1-per-Crew auto coding quota & tracker refund, debounced auto digest, and archive blocking", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const leader = yield* leaders.ensureDefaultLeader();
        const pinnedId = "xtwork-leader-leader-default-main";
        yield* leaders.updateLeader(leader.id, {
          pinnedThreadId: pinnedId,
          awarenessScope: { kind: "all_local", projectIds: [] },
          capabilityTier: "scoped_dispatch",
          dispatchProjectIds: ["proj-a", "proj-b", "proj-c"],
        });

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        let snapshotThreads: AgentAwarenessThread[] = [];
        const dispatched: Array<Record<string, unknown>> = [];

        const scheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          } as never,
          projectStore: {
            getShell: (id: ProjectId) =>
              Effect.succeed(Option.some({ id, title: `Project ${String(id)}` } as never)),
          } as never,
          orchestrator: {
            dispatch: (cmd: Record<string, unknown>) => {
              dispatched.push(cmd);
              return Effect.succeed({ sequence: dispatched.length, storedEvents: [] });
            },
            getThreadRecords: () => Effect.succeed({ runs: [] }),
          } as never,
          resolveTriggerOrigin: () => "desktop_user",
        });

        expect(DEFAULT_CREW_BUDGET.maxGlobalConcurrentCrew).toBe(2);
        expect(DEFAULT_CREW_BUDGET.maxPerProjectConcurrentCrew).toBe(1);
        expect(DEFAULT_CREW_BUDGET.maxAutoDelegationsPerCrew).toBe(1);

        const crewA1 = yield* scheduler.requestCrewDispatch({
          leaderId: leader.id,
          projectId: "proj-a",
          title: "Crew A1",
          prompt: "Inspect proj-a",
          parentThreadId: pinnedId,
          clientRequestId: "cr-a1",
          callerOrigin: "desktop_user",
        });
        expect(crewA1.status).toBe("launched");
        expect(crewA1.crew.state).toBe("running");

        const crewA2 = yield* scheduler.requestCrewDispatch({
          leaderId: leader.id,
          projectId: "proj-a",
          title: "Crew A2",
          prompt: "Queued behind A1 on proj-a",
          parentThreadId: pinnedId,
          clientRequestId: "cr-a2",
          callerOrigin: "desktop_user",
        });
        expect(crewA2.status).toBe("queued");

        const crewB1 = yield* scheduler.requestCrewDispatch({
          leaderId: leader.id,
          projectId: "proj-b",
          title: "Crew B1",
          prompt: "Inspect proj-b",
          parentThreadId: pinnedId,
          clientRequestId: "cr-b1",
          callerOrigin: "desktop_user",
        });
        expect(crewB1.status).toBe("launched");

        const crewC1 = yield* scheduler.requestCrewDispatch({
          leaderId: leader.id,
          projectId: "proj-c",
          title: "Crew C1",
          prompt: "Blocked by 2-slot global cap",
          parentThreadId: pinnedId,
          clientRequestId: "cr-c1",
          callerOrigin: "desktop_user",
        });
        expect(crewC1.status).toBe("queued");

        const budgetBusy = yield* scheduler.getSlotBudget();
        expect(budgetBusy.activeGlobal).toBe(2);
        expect(budgetBusy.queuedCount).toBe(2);

        const preDispatchFail = yield* scheduler
          .withAutoDelegation(
            crewA1.crew.threadId,
            null,
            Effect.fail(new Error("pre-dispatch validation failed")),
          )
          .pipe(Effect.result);
        expect(preDispatchFail._tag).toBe("Failure");
        expect((yield* scheduler.getCrew(crewA1.crew.crewId))?.autoCodingUsed).toBe(0);

        const postDispatchFail = yield* scheduler
          .withAutoDelegation(
            crewA1.crew.threadId,
            null,
            Effect.gen(function* () {
              const tracker = yield* Effect.serviceOption(RemoteLaunchDispatchTracker);
              if (Option.isSome(tracker)) tracker.value.markDispatched();
              return yield* Effect.fail(new Error("remote stream dropped after launch"));
            }),
          )
          .pipe(Effect.result);
        expect(postDispatchFail._tag).toBe("Failure");
        expect((yield* scheduler.getCrew(crewA1.crew.crewId))?.autoCodingUsed).toBe(1);

        const secondAuto = yield* scheduler
          .withAutoDelegation(crewA1.crew.threadId, null, Effect.succeed("should-block"))
          .pipe(Effect.result);
        expect(secondAuto._tag).toBe("Failure");
        const pendingOffers = yield* inquiries.listInquiries({ leaderId: leader.id, kinds: ["offer"] });
        expect(pendingOffers.some((i) => i.idempotencyKey === `crew_delegation_cap:${crewA1.crew.crewId}`)).toBe(true);

        snapshotThreads = [
          makeThreadSnapshot({
            id: crewA1.crew.threadId,
            projectId: "proj-a",
            title: "Crew A1",
            status: "completed",
            activityRunStatus: null,
          }),
          makeThreadSnapshot({
            id: crewB1.crew.threadId,
            projectId: "proj-b",
            title: "Crew B1",
            status: "running",
          }),
        ];
        const afterCompleteBudget = yield* scheduler.reconcileCrewRuns();
        expect(afterCompleteBudget.activeGlobal).toBe(2);
        expect((yield* scheduler.getCrew(crewA1.crew.crewId))?.state).toBe("completed");
        expect((yield* scheduler.getCrew(crewA2.crew.crewId))?.state).toBe("running");

        const digestSent = yield* scheduler.flushPendingDigests(Date.now() + 10_000);
        expect(digestSent).toBe(1);
        const digestCmd = dispatched.find((cmd) => cmd.type === "message.dispatch");
        expect(digestCmd?.threadId).toBe(pinnedId);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("enforces Crew 30s lease expiration, HTTP inquiry CAS across all 5 kinds, archive 409/cleanup, and Navigator MCP visibility + auto caps", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice2-http-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const fakeOrchestrator = {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                id === "xtwork-leader-leader-default-active"
                  ? { id, deletedAt: null, archivedAt: null }
                  : null,
              ),
            getThreadRecords: () => Effect.succeed({ runs: [] }),
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          };
          const dbLayer = NodeSqliteClient.layer({ filename: ":memory:" });
          const depsLayer = Layer.mergeAll(
            dbLayer,
            Layer.succeed(ServerConfig, { stateDir: tempDir } as never),
            Layer.succeed(OrchestratorV2, fakeOrchestrator as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-1"), title: "Core App", workspaceRoot: tempDir },
                  { id: ProjectId.make("proj-unlisted"), title: "Infra Ops", workspaceRoot: tempDir },
                ]),
              getShell: (id: ProjectId) =>
                Effect.succeed(
                  Option.some({
                    id,
                    title: id === "proj-1" ? "Core App" : "Infra Ops",
                    workspaceRoot: tempDir,
                  } as never),
                ),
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
          const api = async (method: "GET" | "POST", path: string, body?: unknown) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  ...authHeader,
                  ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };

          try {
            const initialList = yield* Effect.promise(() => api("GET", "leaders"));
            expect(initialList.status).toBe(200);
            const runtime = getActiveNavigatorControlPlaneRuntime()!;
            expect(runtime).toBeDefined();

            yield* runtime.leaders.updateLeader("leader-default", {
              pinnedThreadId: "xtwork-leader-leader-default-active",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-1"],
            });

            const createSecondary = yield* Effect.promise(() =>
              api("POST", "leaders", {
                name: "Ops Steward",
                awarenessScope: { kind: "projects", projectIds: ["proj-1", "proj-unlisted"] },
                capabilityTier: "propose",
              }),
            );
            expect(createSecondary.status).toBe(200);
            const secLeader = createSecondary.json.leader as { id: string };
            const secThreadId = `xtwork-leader-${secLeader.id}-active`;
            yield* runtime.leaders.updateLeader(secLeader.id, { pinnedThreadId: secThreadId });

            const askInq = yield* runtime.inquiries.createInquiry({
              leaderId: "leader-default",
              threadId: "xtwork-leader-leader-default-active",
              runId: "run-http-1",
              kind: "ask",
              title: "Choose strategy",
              payload: {
                question: "How to deploy?",
                options: [
                  { id: "canary", label: "Canary", recommended: true },
                  { id: "bluegreen", label: "Blue-Green" },
                ],
                multiSelect: false,
                allowCustomText: true,
              },
            });

            const badHashAsk = yield* Effect.promise(() =>
              api("POST", `leaders/leader-default/inquiries/${askInq.id}/decide`, {
                expectedPayloadHash: "wrong-hash",
                decision: "accepted",
                result: { selectedOptionIds: ["canary"] },
              }),
            );
            expect(badHashAsk.status).toBe(409);

            const okAsk = yield* Effect.promise(() =>
              api("POST", `leaders/leader-default/inquiries/${askInq.id}/decide`, {
                expectedPayloadHash: askInq.payloadHash,
                decision: "accepted",
                result: { selectedOptionIds: ["canary"], customText: "10% first" },
              }),
            );
            expect(okAsk.status).toBe(200);

            const duplicateAsk = yield* Effect.promise(() =>
              api("POST", `leaders/leader-default/inquiries/${askInq.id}/decide`, {
                expectedPayloadHash: askInq.payloadHash,
                decision: "rejected",
              }),
            );
            expect(duplicateAsk.status).toBe(409);

            const peer1 = yield* runtime.inquiries.createInquiry({
              leaderId: "leader-default",
              threadId: "xtwork-leader-leader-default-active",
              runId: "run-peer-limit",
              kind: "peer_create",
              title: "Create QA Nav",
              payload: {
                name: "QA Navigator",
                role: "Verify tests",
                awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
                dispatchProjectIds: [],
                capabilityTier: "propose",
              },
            });
            const secondPeerSameRun = yield* runtime.inquiries
              .createInquiry({
                leaderId: "leader-default",
                threadId: "xtwork-leader-leader-default-active",
                runId: "run-peer-limit",
                kind: "peer_create",
                title: "Second peer",
                payload: {
                  name: "Blocked Second",
                  role: "Should fail",
                  awarenessScope: { kind: "none", projectIds: [] },
                  dispatchProjectIds: [],
                  capabilityTier: "observe",
                },
              })
              .pipe(Effect.result);
            expect(secondPeerSameRun._tag).toBe("Failure");

            const approvePeer = yield* Effect.promise(() =>
              api("POST", `leaders/leader-default/inquiries/${peer1.id}/decide`, {
                expectedPayloadHash: peer1.payloadHash,
                decision: "accepted",
                edits: { name: "QA Specialist", capabilityTier: "scoped_dispatch" },
              }),
            );
            expect(approvePeer.status).toBe(200);
            expect((approvePeer.json.createdLeader as { name: string; capabilityTier: string }).name).toBe(
              "QA Specialist",
            );

            const dispatchPending = yield* runtime.crewScheduler.requestCrewDispatch({
              leaderId: secLeader.id,
              projectId: "proj-unlisted",
              title: "Run unlisted check",
              prompt: "Check infra",
              parentThreadId: secThreadId,
              clientRequestId: "cr-sec-approval",
              callerOrigin: "desktop_user",
            });
            expect(dispatchPending.status).toBe("pending_approval");
            expect(dispatchPending.inquiryId).toBeDefined();

            const crewInq = (yield* runtime.inquiries.getInquiry(dispatchPending.inquiryId!))!;
            const realApproveDispatch = yield* Effect.promise(() =>
              api("POST", `leaders/${secLeader.id}/inquiries/${crewInq.id}/decide`, {
                expectedPayloadHash: crewInq.payloadHash,
                decision: "accepted",
                result: { addProjectToWhitelist: true },
              }),
            );
            expect(realApproveDispatch.status).toBe(200);
            expect((realApproveDispatch.json.crew as { state: string }).state).toBe("running");

            const updatedSec = (yield* runtime.leaders.getLeader(secLeader.id))!;
            expect(updatedSec.dispatchProjectIds).toContain("proj-unlisted");

            const blockedArchive = yield* Effect.promise(() => api("POST", `leaders/${secLeader.id}/archive`, {}));
            expect(blockedArchive.status).toBe(409);

            const cancelRes = yield* Effect.promise(() =>
              api("POST", `leaders/${secLeader.id}/crews/${dispatchPending.crew.crewId}/cancel`, {}),
            );
            expect(cancelRes.status).toBe(200);

            yield* runtime.patrols.createPatrol({
              leaderId: secLeader.id,
              name: "Temp patrol",
              kind: "items_due",
              intervalMinutes: 30,
            });
            yield* runtime.inquiries.createInquiry({
              leaderId: secLeader.id,
              threadId: secThreadId,
              kind: "offer",
              title: "Cleanup check",
              payload: { actionType: "custom", rationale: "test cleanup" },
            });

            const cleanArchive = yield* Effect.promise(() => api("POST", `leaders/${secLeader.id}/archive`, {}));
            expect(cleanArchive.status).toBe(200);
            expect(yield* runtime.inquiries.listInquiries({ leaderId: secLeader.id, statuses: ["pending"] })).toHaveLength(0);
            const disabledPatrols = yield* runtime.patrols.listPatrols(secLeader.id);
            expect(disabledPatrols.every((p) => !p.enabled)).toBe(true);

            yield* Effect.promise(() =>
              runtime.home.writeMemoryChecked({
                leaderId: "leader-default",
                scope: "private",
                nextText: "# H1\naaaaa\n# H2\nbbbbb\n# H3\nccccc\n# H4\nddddd\n# H5\neeeee\n",
              }),
            );
            const currentMem = yield* Effect.promise(() =>
              runtime.home.readFile({ leaderId: "leader-default", kind: "memory", scope: "private" }),
            );
            const memInq = yield* runtime.inquiries.createInquiry({
              leaderId: "leader-default",
              threadId: "xtwork-leader-leader-default-active",
              kind: "memory_guard",
              title: "Shrink check",
              payload: {
                scope: "private",
                relativePath: "private/MEMORY.md",
                previousSha256: currentMem.sha256,
                nextSha256: "next-sha",
                proposedText: "# Tiny\nshort",
                shrinkRatio: 0.85,
                previousChars: 100,
                nextChars: 15,
                previousHeadings: 5,
                nextHeadings: 1,
                diffPreview: "- H2..H5",
              },
            });
            yield* Effect.promise(() =>
              runtime.home.writeMemoryChecked({
                leaderId: "leader-default",
                scope: "private",
                nextText: `${currentMem.content}\nconcurrent edit`,
                bypassDegradationCheck: true,
              }),
            );
            const driftedDecision = yield* Effect.promise(() =>
              api("POST", `leaders/leader-default/inquiries/${memInq.id}/decide`, {
                expectedPayloadHash: memInq.payloadHash,
                decision: "accepted",
              }),
            );
            expect(driftedDecision.status).toBe(409);

            const readOnlyManifest = yield* Effect.promise(() =>
              api("POST", "leaders/leader-default/home/write", {
                kind: "navigator_manifest",
                content: "tampered",
              }),
            );
            expect(readOnlyManifest.status).toBe(403);

            expect(
              navigatorToolAllowed("thread-ordinary", "navigator__items_list", false, true, false),
            ).toBe(false);
            expect(
              navigatorToolAllowed("xtwork-im-dm-1", "navigator__items_list", true, true, false),
            ).toBe(false);
            expect(
              navigatorToolAllowed("xtwork-leader-leader-default-old", "navigator__items_list", false, true, false),
            ).toBe(false);
            expect(
              navigatorToolAllowed("xtwork-leader-leader-default-active", "navigator__items_list", false, true, true),
            ).toBe(true);
            expect(
              navigatorToolAllowed("xtwork-leader-leader-default-active", "t3_thread_launch", false, true, true),
            ).toBe(false);
            expect(
              navigatorToolAllowed("xtwork-leader-leader-default-active", "create_threads", false, true, true),
            ).toBe(false);

            const autoMutate = yield* runNavigatorTool(
              runtime,
              {
                threadId: "xtwork-leader-leader-default-active",
                runId: "run-auto-flags",
                triggerOrigin: "auto",
                leaderId: "leader-default",
              },
              "navigator__home_write",
              { kind: "soul", content: "hacked" },
            );
            expect(autoMutate.isError).toBe(true);

            for (let i = 1; i <= 3; i += 1) {
              const flagOk = yield* runNavigatorTool(
                runtime,
                {
                  threadId: "xtwork-leader-leader-default-active",
                  runId: "run-auto-flags",
                  triggerOrigin: "auto",
                  leaderId: "leader-default",
                },
                "navigator__item_flag",
                { summary: `Auto flag #${i}` },
              );
              expect(flagOk.isError).toBe(false);
            }
            const flag4thBlocked = yield* runNavigatorTool(
              runtime,
              {
                threadId: "xtwork-leader-leader-default-active",
                runId: "run-auto-flags",
                triggerOrigin: "auto",
                leaderId: "leader-default",
              },
              "navigator__item_flag",
              { summary: "Auto flag #4 blocked" },
            );
            expect(flag4thBlocked.isError).toBe(true);

            const autoHookBlocked = yield* withCrewAutoDelegationHook(
              "xtwork-leader-leader-default-active",
              "run-auto-flags",
              Effect.succeed("no"),
            ).pipe(Effect.result);
            void autoHookBlocked;
            const gate = yield* checkNavigatorDelegationAllowedHook(
              "xtwork-leader-leader-default-active",
              "run-auto-flags",
            );
            void gate;
            expect(isProtectedXtworkThread("xtwork-im-dm-1")).toBe(true);
            expect(isLeaderDesktopThread("xtwork-leader-leader-default-active")).toBe(true);
            expect(findXtworkLeaderByDesktopThread("xtwork-leader-leader-default-active")?.id).toBe(
              "leader-default",
            );

            const leaseExpiredCrew = yield* runtime.crewScheduler.requestCrewDispatch({
              leaderId: "leader-default",
              projectId: "proj-1",
              title: "Lease test",
              prompt: "Check lease",
              parentThreadId: "xtwork-leader-leader-default-active",
              clientRequestId: "cr-lease-test",
              callerOrigin: "desktop_user",
            });
            expect(leaseExpiredCrew.status).toBe("launched");
          } finally {
            setActiveXtworkPolicyHook(undefined);
            setActiveCrewHookController(undefined);
            setActiveNavigatorControlPlaneRuntime(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("recovers expired 30s Crew launch leases cleanly and advertises navigator__* only on active desktop Navigator threads over MCP HTTP", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const leader = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(leader.id, {
          pinnedThreadId: "xtwork-leader-leader-default-pinned",
          capabilityTier: "scoped_dispatch",
          dispatchProjectIds: ["proj-lease"],
        });
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const scheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
        });

        const now = Date.now();
        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, thread_id, leader_id, item_id, project_id, parent_thread_id, parent_run_id,
            client_request_id, title, prompt, state, approval_grant, lease_epoch, lease_expires_at,
            auto_coding_used, terminal_outcome, digest_state, digest_due_at, last_error, created_at, updated_at
          ) VALUES (
            'crew-stuck-lease', 'xtwork-crew-stuck', ${leader.id}, NULL, 'proj-lease',
            'xtwork-leader-leader-default-pinned', NULL, 'cr-stuck', 'Stuck launch', 'Prompt',
            'launching', 'whitelist', 1, ${now - 35_000}, 0, NULL, 'none', NULL, NULL, ${now - 40_000}, ${now - 40_000}
          )
        `;
        const beforeBudget = yield* scheduler.getSlotBudget(now - 50_000);
        expect(beforeBudget.activeGlobal).toBe(1);

        const reconciledBudget = yield* scheduler.reconcileCrewRuns(now);
        expect(reconciledBudget.activeGlobal).toBe(0);
        const recovered = yield* scheduler.getCrew("crew-stuck-lease");
        expect(recovered?.state).toBe("failed");
        expect(recovered?.leaseExpiresAt).toBeNull();

        const home = new XtworkNavigatorHome(join(tmpdir(), "xtwork-unused-home"));
        const patrols = yield* makeNavigatorPatrolService({ leaders, items });
        setActiveNavigatorControlPlaneRuntime({
          leaders,
          items,
          inquiries,
          home,
          crewScheduler: scheduler,
          patrols,
        });

        try {
          let activeThread = ThreadId.make("xtwork-leader-leader-default-pinned");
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

          const mcpLayer = McpServer.layerHttp({
            name: "nav-test-mcp",
            version: "1.0.0",
            path: "/mcp",
            protocols: [McpProtocol.v2025_06_18],
            registrations: Layer.mergeAll(
              navigatorMcpLayer,
              McpServer.visibility(
                Effect.succeed(({ method, target }: McpServer.MiddlewareOptions) =>
                  Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
                    Effect.map((scope) => {
                      const threadId = Option.getOrUndefined(scope)?.thread?.threadId;
                      const navReady = getActiveNavigatorControlPlaneRuntime() !== undefined;
                      const matchedLeader = threadId
                        ? leaders.findLeaderByDesktopThreadSync(threadId)
                        : undefined;
                      const activePinned = matchedLeader ? matchedLeader.pinnedThreadId === threadId : false;
                      const isProtected =
                        (typeof threadId === "string" && threadId.startsWith("xtwork-im-")) ||
                        leaders.isProtectedThreadSync(threadId);
                      return method.startsWith("tools/") &&
                        !navigatorToolAllowed(threadId, target, isProtected, navReady, activePinned)
                        ? false
                        : true;
                    }),
                  ),
                ),
                { global: true },
              ),
              dynamicMiddleware,
            ),
          }).pipe(Layer.provide(NodeHttpPlatform.layer.pipe(Layer.provideMerge(NodeServices.layer))));

          const { handler, dispose } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(mcpLayer, { disableLogger: true })),
            ({ dispose }) => Effect.promise(dispose),
          );
          void dispose;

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
          expect(initRes.status).toBe(200);
          const sessionId = initRes.headers.get("mcp-session-id")!;

          const listToolsFor = async (tid: string) => {
            activeThread = ThreadId.make(tid);
            const res = await handler(
              new Request("http://t3.test/mcp", {
                method: "POST",
                headers: { ...headers, "mcp-session-id": sessionId },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
              }),
            );
            const json = (await res.json()) as { result: { tools: Array<{ name: string }> } };
            return json.result.tools.map((entry) => entry.name);
          };

          const pinnedTools = yield* Effect.promise(() =>
            listToolsFor("xtwork-leader-leader-default-pinned"),
          );
          expect(pinnedTools).toContain("navigator__items_list");
          expect(pinnedTools).toContain("navigator__dispatch_crew");

          const retiredTools = yield* Effect.promise(() =>
            listToolsFor("xtwork-leader-leader-default-retired"),
          );
          expect(retiredTools).not.toContain("navigator__items_list");

          const ordinaryTools = yield* Effect.promise(() => listToolsFor("thread-ordinary"));
          expect(ordinaryTools).not.toContain("navigator__items_list");

          const imTools = yield* Effect.promise(() => listToolsFor("xtwork-im-dm-1"));
          expect(imTools).not.toContain("navigator__items_list");
        } finally {
          setActiveNavigatorControlPlaneRuntime(undefined);
        }
      }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("enforces Slice 2 pinned/tier gates, whitelist independence, cross-leader item ownership, memory guard HTTP 409, notes/CJK parity, item link CAS, ack-mail, peer_create runId, and offer preserveStatus", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice2-remediation-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fakeOrchestrator = {
            getThreadShell: (id: ThreadId) =>
              Effect.succeed(
                id.startsWith("xtwork-leader-")
                  ? { id, deletedAt: null, archivedAt: null }
                  : null,
              ),
            getThreadRecords: () => Effect.succeed({ runs: [] }),
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
          };
          const depsLayer = Layer.mergeAll(
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(ServerConfig, { stateDir: tempDir } as never),
            Layer.succeed(OrchestratorV2, fakeOrchestrator as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-1"), title: "Core App", workspaceRoot: tempDir },
                  { id: ProjectId.make("proj-unlisted"), title: "Infra Ops", workspaceRoot: tempDir },
                ]),
              getShell: (id: ProjectId) =>
                Effect.succeed(
                  Option.some({
                    id,
                    title: id === "proj-1" ? "Core App" : "Infra Ops",
                    workspaceRoot: tempDir,
                  } as never),
                ),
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
          const api = async (method: "GET" | "POST", path: string, body?: unknown) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  ...authHeader,
                  ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };

          try {
            yield* Effect.promise(() => api("GET", "leaders"));
            const runtime = getActiveNavigatorControlPlaneRuntime()!;
            const defaultLeader = (yield* runtime.leaders.updateLeader("leader-default", {
              pinnedThreadId: "xtwork-leader-leader-default-active",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "propose",
              dispatchProjectIds: ["proj-1"],
            }))!;
            const observeLeader = yield* runtime.leaders.createLeader({
              id: "leader-observe",
              name: "Observer",
              capabilityTier: "observe",
              awarenessScope: { kind: "all_local", projectIds: [] },
            });
            yield* runtime.leaders.updateLeader(observeLeader.id, {
              pinnedThreadId: "xtwork-leader-leader-observe-active",
            });
            const fullLeader = yield* runtime.leaders.createLeader({
              id: "leader-full",
              name: "Full Nav",
              capabilityTier: "full_crew",
              awarenessScope: { kind: "all_local", projectIds: [] },
              dispatchProjectIds: [],
            });
            yield* runtime.leaders.updateLeader(fullLeader.id, {
              pinnedThreadId: "xtwork-leader-leader-full-active",
            });

            const secMod = yield* Effect.promise(() => import("./XtworkImSecurity.ts"));
            yield* runtime.leaders.persistPolicyBeforeLaunch({
              commandId: "cmd-auto-mcp-1",
              runId: "run-auto-mcp-1",
              threadId: defaultLeader.pinnedThreadId!,
              context: { ...secMod.desktopContext, leaderId: defaultLeader.id, triggerOrigin: "auto" },
            });

            const orphanThread = "xtwork-leader-leader-default-orphan";
            expect(yield* loadNavigatorHomeContextHook(orphanThread)).toBe("");
            expect(
              isNavigatorToolVisible({ threadId: orphanThread, tool: "navigator__items_list", isProtected: false }),
            ).toBe(false);
            expect(
              (
                yield* runNavigatorTool(
                  runtime,
                  { threadId: orphanThread, triggerOrigin: "desktop_user", leaderId: defaultLeader.id },
                  "navigator__items_list",
                  {},
                )
              ).isError,
            ).toBe(true);
            expect(
              (
                yield* runNavigatorTool(
                  runtime,
                  { threadId: orphanThread, triggerOrigin: "desktop_user", leaderId: defaultLeader.id },
                  "navigator__item_create",
                  { title: "Nope", doneMeans: "Never" },
                )
              ).isError,
            ).toBe(true);

            expect(
              isNavigatorToolVisible({
                threadId: "xtwork-leader-leader-observe-active",
                tool: "navigator__item_create",
                isProtected: false,
              }),
            ).toBe(false);
            expect(
              isNavigatorToolVisible({
                threadId: "xtwork-leader-leader-observe-active",
                tool: "navigator__item_flag",
                isProtected: false,
              }),
            ).toBe(false);
            expect(
              (
                yield* runNavigatorTool(
                  runtime,
                  {
                    threadId: "xtwork-leader-leader-observe-active",
                    triggerOrigin: "desktop_user",
                    leaderId: observeLeader.id,
                  },
                  "navigator__item_create",
                  { title: "Obs", doneMeans: "No" },
                )
              ).isError,
            ).toBe(true);

            expect(
              isNavigatorToolVisible({
                threadId: defaultLeader.pinnedThreadId!,
                runId: "run-auto-mcp-1",
                tool: "navigator__item_flag",
                isProtected: false,
              }),
            ).toBe(true);
            expect(
              isNavigatorToolVisible({
                threadId: defaultLeader.pinnedThreadId!,
                runId: "run-auto-mcp-1",
                tool: "navigator__item_create",
                isProtected: false,
              }),
            ).toBe(false);

            const wlCheck = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: fullLeader.id,
              projectId: "proj-unlisted",
              title: "Needs Whitelist",
              prompt: "Check unlisted",
              parentThreadId: "xtwork-leader-leader-full-active",
              clientRequestId: "cr-wl-unlisted",
              callerOrigin: "desktop_user",
            });
            expect(wlCheck.status).toBe("pending_approval");

            const foreignItem = (yield* runtime.items!.createItem({
              leaderId: observeLeader.id,
              title: "Secret observe item",
              doneMeans: "Private to observer",
            })).item;
            const crossItemErr = yield* runtime.crewScheduler!
              .requestCrewDispatch({
                leaderId: defaultLeader.id,
                projectId: "proj-1",
                itemId: foreignItem.id,
                title: "Steal item",
                prompt: "Attempt steal",
                parentThreadId: defaultLeader.pinnedThreadId!,
                clientRequestId: "cr-cross-item",
                callerOrigin: "desktop_user",
              })
              .pipe(Effect.result);
            expect(crossItemErr._tag).toBe("Failure");

            const richMem = "# One\na\n# Two\nb\n# Three\nc\n# Four\nd\n" + "context line\n".repeat(40);
            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: defaultLeader.id,
                scope: "private",
                nextText: richMem,
                bypassDegradationCheck: true,
              }),
            );
            const guardRes = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/home/write`, {
                kind: "memory",
                scope: "private",
                content: "tiny",
                bypassDegradationCheck: true,
              }),
            );
            expect(guardRes.status).toBe(409);
            expect(guardRes.json.code).toBe("memory_guard_required");
            expect(guardRes.json.inquiry).toBeDefined();

            const snap = yield* Effect.promise(() => runtime.home!.getHomeSnapshot(defaultLeader));
            const legacyDir = join(snap.rootDir, "private", "notes");
            yield* Effect.promise(() => mkdir(legacyDir, { recursive: true }));
            yield* Effect.promise(() => writeFile(join(legacyDir, "legacy.md"), "# Legacy Note", "utf8"));
            const legacyRead = yield* Effect.promise(() =>
              runtime.home!.readFile({
                leaderId: defaultLeader.id,
                kind: "memory",
                scope: "private",
                name: "legacy.md",
              }),
            );
            expect(legacyRead.content).toBe("# Legacy Note");
            const parityWrite = yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: defaultLeader.id,
                scope: "private",
                note: "legacy.md",
                nextText: "# Updated Legacy Note",
                bypassDegradationCheck: true,
              }),
            );
            expect(parityWrite.status).toBe("written");
            const syncedLegacy = yield* Effect.promise(() => readFile(join(legacyDir, "legacy.md"), "utf8"));
            expect(sha256Hex(syncedLegacy)).toBe(
              parityWrite.status === "written" ? parityWrite.sha256 : "",
            );

            const cjkPrompt = yield* Effect.promise(() =>
              runtime.home!.buildDesktopPromptContext({
                leader: { ...defaultLeader, name: "领".repeat(4000) },
                triggerOrigin: "desktop_user",
                itemsSummaryText: "中文事项摘要".repeat(3000),
              }),
            );
            expect(Buffer.byteLength(cjkPrompt, "utf8")).toBeLessThanOrEqual(MAX_HOME_PROMPT_BYTES);

            const createItemRes = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items`, {
                title: "Link CAS Item",
                doneMeans: "Linked",
              }),
            );
            expect(createItemRes.status).toBe(200);
            const itemObj = createItemRes.json.item as { id: string; version: number };
            const badCas = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items/${itemObj.id}/link`, {
                expectedVersion: 99,
                linkKind: "thread",
                targetId: "t-cas",
              }),
            );
            expect(badCas.status).toBe(409);
            const goodCas = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items/${itemObj.id}/link`, {
                expectedVersion: itemObj.version,
                linkKind: "thread",
                targetId: "t-cas",
              }),
            );
            expect(goodCas.status).toBe(200);
            expect((goodCas.json.item as { version: number }).version).toBe(itemObj.version + 1);

            const preserved = yield* runtime.items!.appendFlagEvent({
              leaderId: defaultLeader.id,
              itemId: itemObj.id,
              summary: "Preserve open status",
              action: "flagged",
              actorKind: "auto",
              mail: "owed",
              preserveStatus: true,
            });
            expect(preserved?.item.status).toBe("open");

            const beforeAck = yield* Effect.promise(() =>
              api("GET", `leaders/${defaultLeader.id}/items`),
            );
            expect((beforeAck.json.owedMailEvents as unknown[]).length).toBe(1);
            const ackRes = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items/ack-mail`, { all: true }),
            );
            expect(ackRes.status).toBe(200);
            const afterAck = yield* Effect.promise(() =>
              api("GET", `leaders/${defaultLeader.id}/items`),
            );
            expect((afterAck.json.owedMailEvents as unknown[]).length).toBe(0);

            const peerNoRun = yield* runtime.inquiries!
              .createInquiry({
                leaderId: defaultLeader.id,
                threadId: defaultLeader.pinnedThreadId!,
                kind: "peer_create",
                title: "Missing runId",
                summary: "Needs runId",
                payload: {
                  name: "Peer",
                  role: "Helper",
                  awarenessScope: { kind: "none", projectIds: [] },
                  dispatchProjectIds: [],
                  capabilityTier: "propose",
                },
              })
              .pipe(Effect.result);
            expect(peerNoRun._tag).toBe("Failure");

            const peerPayload = {
              name: "Dedup Peer",
              role: "Helper",
              awarenessScope: { kind: "none", projectIds: [] },
              dispatchProjectIds: [],
              capabilityTier: "propose",
            };
            const peerOne = yield* runtime.inquiries!.createInquiry({
              leaderId: defaultLeader.id,
              threadId: defaultLeader.pinnedThreadId!,
              runId: "run-peer-dedup",
              kind: "peer_create",
              title: "Peer One",
              summary: "Dedup",
              payload: peerPayload,
            });
            const peerTwo = yield* runtime.inquiries!.createInquiry({
              leaderId: defaultLeader.id,
              threadId: defaultLeader.pinnedThreadId!,
              runId: "run-peer-dedup",
              kind: "peer_create",
              title: "Peer One",
              summary: "Dedup",
              payload: peerPayload,
            });
            expect(peerTwo.id).toBe(peerOne.id);

            const offerInq = yield* runtime.inquiries!.createInquiry({
              leaderId: defaultLeader.id,
              threadId: defaultLeader.pinnedThreadId!,
              kind: "offer",
              title: "Create follow-up item",
              summary: "Track deploy follow-up",
              itemId: itemObj.id,
              payload: {
                actionType: "create_item",
                rationale: "Track deploy work",
                doneMeans: "Deploy done",
                fields: { title: "Offer Created Item", doneMeans: "Verified in prod" },
              },
            });
            const offerDecide = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/inquiries/${offerInq.id}/decide`, {
                expectedPayloadHash: offerInq.payloadHash,
                decision: "accepted",
              }),
            );
            expect(offerDecide.status).toBe(200);
            const itemsAfterOffer = yield* runtime.items!.listItems({ leaderId: defaultLeader.id });
            expect(itemsAfterOffer.some((i) => i.title === "Offer Created Item")).toBe(true);
            expect(itemsAfterOffer.find((i) => i.id === itemObj.id)?.status).toBe("open");

            const freshLeader = yield* runtime.leaders.createLeader({
              id: "leader-fresh-notes",
              name: "Fresh Notes Nav",
              capabilityTier: "propose",
            });
            const updatedFresh = (yield* runtime.leaders.updateLeader(freshLeader.id, {
              pinnedThreadId: `xtwork-leader-${freshLeader.id}-p1`,
            }))!;
            const writePrivNote = yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: updatedFresh.id,
                scope: "private",
                note: "first-note.md",
                nextText: "# First Private Note\ncreated cleanly",
              }),
            );
            expect(writePrivNote.status).toBe("written");
            const writeGroupNote = yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: updatedFresh.id,
                scope: "group:g1",
                note: "team-note.md",
                nextText: "# Group Note\ncreated cleanly",
              }),
            );
            expect(writeGroupNote.status).toBe("written");
            const memReader = new XtworkImMemory(join(tempDir, "companion"));
            expect(yield* Effect.promise(() => memReader.read("private", "first-note.md", updatedFresh.id))).toContain(
              "First Private Note",
            );
            expect(yield* Effect.promise(() => memReader.read("group:g1", "team-note.md", updatedFresh.id))).toContain(
              "Group Note",
            );

            const rollbackItem = (yield* runtime.items!.createItem({
              leaderId: updatedFresh.id,
              title: "Rollback Offer Target",
              doneMeans: "Done",
            })).item;
            const rollbackOffer = yield* runtime.inquiries!.createInquiry({
              leaderId: updatedFresh.id,
              threadId: updatedFresh.pinnedThreadId!,
              kind: "offer",
              title: "Apply Template Rollback",
              summary: "Test cache rollback",
              itemId: rollbackItem.id,
              payload: {
                actionType: "apply_template",
                rationale: "Apply pr_reviewer template",
                fields: { templateId: "pr_reviewer", capabilityTier: "scoped_dispatch" },
              },
            });
            yield* sql.unsafe(
              `CREATE TEMP TRIGGER trig_fail_offer_evt BEFORE INSERT ON xtwork_item_events WHEN NEW.item_id = '${rollbackItem.id}' AND NEW.action = 'inquiry_decided' BEGIN SELECT RAISE(ABORT, 'simulated-tx-failure'); END`,
            );
            const failedOfferRes = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/inquiries/${rollbackOffer.id}/decide`, {
                expectedPayloadHash: rollbackOffer.payloadHash,
                decision: "accepted",
              }),
            );
            yield* sql`DROP TRIGGER IF EXISTS trig_fail_offer_evt`;
            expect(failedOfferRes.status).toBe(400);
            expect((yield* runtime.leaders.getLeader(updatedFresh.id))?.templateId).toBeNull();
            expect(runtime.leaders.getLeaderSync(updatedFresh.id)?.templateId).toBeNull();

            const seedLong = [
              "# Memory Head",
              "## Sec A",
              "alpha line 1234567890",
              "## Sec B",
              "beta line 1234567890",
              "## Sec C",
              "gamma line 1234567890",
              "## Sec D",
              "delta line 1234567890",
            ].join("\n");
            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: updatedFresh.id,
                scope: "private",
                nextText: seedLong,
              }),
            );
            const mgGuard1 = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/home/write`, {
                kind: "memory",
                scope: "private",
                content: "tiny",
              }),
            );
            expect(mgGuard1.status).toBe(409);
            const guardInq1Id = String((mgGuard1.json.inquiry as Record<string, unknown>).id);
            yield* sql`UPDATE xtwork_navigator_inquiries SET item_id = ${rollbackItem.id} WHERE id = ${guardInq1Id}`;
            const guardInq1 = (yield* runtime.inquiries!.getInquiry(guardInq1Id))!;
            yield* sql.unsafe(
              `CREATE TEMP TRIGGER trig_fail_mg_evt BEFORE INSERT ON xtwork_item_events WHEN NEW.action = 'inquiry_decided' AND NEW.leader_id = '${updatedFresh.id}' BEGIN SELECT RAISE(ABORT, 'simulated-mg-tx-fail'); END`,
            );
            const mgFailAccept = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/inquiries/${guardInq1.id}/decide`, {
                expectedPayloadHash: guardInq1.payloadHash,
                decision: "accepted",
              }),
            );
            yield* sql`DROP TRIGGER IF EXISTS trig_fail_mg_evt`;
            expect(mgFailAccept.status).toBe(400);
            const fileAfterFailedMg = yield* Effect.promise(() =>
              runtime.home!.readFile({ leaderId: updatedFresh.id, kind: "memory", scope: "private" }),
            );
            expect(fileAfterFailedMg.content).toBe(seedLong);

            const mgReject = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/inquiries/${guardInq1.id}/decide`, {
                expectedPayloadHash: guardInq1.payloadHash,
                decision: "rejected",
              }),
            );
            expect(mgReject.status).toBe(200);
            const mgGuard2 = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/home/write`, {
                kind: "memory",
                scope: "private",
                content: "tiny",
              }),
            );
            expect(mgGuard2.status).toBe(409);
            const guardInq2 = mgGuard2.json.inquiry as Record<string, unknown>;
            expect(guardInq2.id).not.toBe(guardInq1.id);
            expect(guardInq2.status).toBe("pending");

            const missingVerLink = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items/${itemObj.id}/link`, {
                linkKind: "thread",
                targetId: "thread-no-ver",
              }),
            );
            expect(missingVerLink.status).toBe(400);
            const strVerLink = yield* Effect.promise(() =>
              api("POST", `leaders/${defaultLeader.id}/items/${itemObj.id}/link`, {
                expectedVersion: "1",
                linkKind: "thread",
                targetId: "thread-str-ver",
              }),
            );
            expect(strVerLink.status).toBe(400);

            const ackItemA = (yield* runtime.items!.createItem({
              leaderId: updatedFresh.id,
              title: "Ack Item A",
              doneMeans: "Done A",
            })).item;
            const ackItemB = (yield* runtime.items!.createItem({
              leaderId: updatedFresh.id,
              title: "Ack Item B",
              doneMeans: "Done B",
            })).item;
            const evtA = (yield* runtime.items!.appendFlagEvent({
              leaderId: updatedFresh.id,
              itemId: ackItemA.id,
              summary: "Event on A",
              actorKind: "auto",
              mail: "owed",
            }))!;
            const evtB = (yield* runtime.items!.appendFlagEvent({
              leaderId: updatedFresh.id,
              itemId: ackItemB.id,
              summary: "Event on B",
              actorKind: "auto",
              mail: "owed",
            }))!;
            expect(evtB.event.seq).toBeGreaterThan(evtA.event.seq);
            const ackOnlyB = yield* Effect.promise(() =>
              api("POST", `leaders/${updatedFresh.id}/items/ack-mail`, {
                eventIds: [evtB.event.eventId],
              }),
            );
            expect(ackOnlyB.status).toBe(200);
            const refreshedA = (yield* runtime.items!.getItem(ackItemA.id))!;
            const refreshedB = (yield* runtime.items!.getItem(ackItemB.id))!;
            expect(refreshedB.othersLastEventId).toBe(evtB.event.seq);
            expect(refreshedA.othersLastEventId).toBeLessThan(evtB.event.seq);

            const concurrentFlags = yield* Effect.all(
              Array.from({ length: 5 }, (_, idx) =>
                runNavigatorTool(
                  runtime,
                  {
                    threadId: updatedFresh.pinnedThreadId!,
                    runId: "run-conc-flag-cap",
                    triggerOrigin: "auto",
                    leaderId: updatedFresh.id,
                  },
                  "navigator__item_flag",
                  { itemId: ackItemA.id, summary: `Concurrent flag ${idx}` },
                ),
              ),
              { concurrency: "unbounded" },
            );
            expect(concurrentFlags.filter((r) => !r.isError)).toHaveLength(3);
            expect(concurrentFlags.filter((r) => r.isError)).toHaveLength(2);

            const emojiBorder = "a".repeat(3499) + "🚀TAIL";
            const emojiPrompt = yield* Effect.promise(() =>
              runtime.home!.buildDesktopPromptContext({
                leader: updatedFresh,
                triggerOrigin: "desktop_user",
                itemsSummaryText: "b".repeat(1999) + "🧩END",
                crewSummaryText: "",
                squadsSummaryText: "",
              }),
            );
            expect(emojiPrompt).not.toContain("\uFFFD");
            yield* Effect.promise(() =>
              runtime.home!.writeStaticFile({
                leaderId: updatedFresh.id,
                kind: "soul",
                content: emojiBorder,
              }),
            );
            const emojiSoulPrompt = yield* Effect.promise(() =>
              runtime.home!.buildDesktopPromptContext({
                leader: updatedFresh,
                triggerOrigin: "desktop_user",
              }),
            );
            expect(emojiSoulPrompt).not.toContain("\uFFFD");

            const termCrew = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: defaultLeader.id,
              projectId: "proj-a",
              title: "Terminal Crew Isolation",
              prompt: "Do work",
              parentThreadId: defaultLeader.pinnedThreadId!,
              clientRequestId: "cr-term-ctx",
              callerOrigin: "desktop_user",
            });
            yield* sql`
              UPDATE xtwork_crew_runs SET state = 'completed' WHERE crew_id = ${termCrew.crew.crewId}
            `;
            yield* runtime.crewScheduler!.getCrew(termCrew.crew.crewId);
            const termCrewCtx = yield* loadNavigatorHomeContextHook(termCrew.crew.threadId, null, null);
            expect(termCrewCtx).toBe("");

            const symOutsideDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "xtwork-sym-outside-")));
            try {
              yield* Effect.promise(() => writeFile(join(symOutsideDir, "leak.md"), "# Secret"));
              const notesSymPath = join(tempDir, "companion", "leaders", updatedFresh.id, "private", "notes");
              const symStat = yield* Effect.promise(() => lstat(notesSymPath).catch(() => null));
              if (!symStat) {
                yield* Effect.promise(() => symlink(symOutsideDir, notesSymPath));
              }
              const homeWithSym = yield* Effect.promise(() => runtime.home!.getHomeSnapshot(updatedFresh));
              expect(homeWithSym.privateNotes).not.toContain("leak.md");
            } finally {
              yield* Effect.promise(() => rm(symOutsideDir, { recursive: true, force: true }));
            }

            const mirrorLeaderRaw = yield* runtime.leaders.createLeader({
              id: "leader-r3-s2",
              name: "R3 Slice 2",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "propose",
              dispatchProjectIds: ["proj-1"],
            });
            const mirrorLeader = (yield* runtime.leaders.updateLeader(mirrorLeaderRaw.id, {
              pinnedThreadId: `xtwork-leader-${mirrorLeaderRaw.id}-p1`,
            }))!;
            const origMirrorNote = [
              "# Mirror Head",
              "## One",
              "alpha 1234567890",
              "## Two",
              "beta 1234567890",
              "## Three",
              "gamma 1234567890",
              "## Four",
              "delta 1234567890",
            ].join("\n");
            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: mirrorLeader.id,
                scope: "private",
                note: "mirror-safe.md",
                nextText: origMirrorNote,
                bypassDegradationCheck: true,
              }),
            );
            const mirrorLeaderDir = (yield* Effect.promise(() => runtime.home!.getHomeSnapshot(mirrorLeader)))
              .rootDir;
            const mirrorNotesDir = join(mirrorLeaderDir, "private", "notes");
            yield* Effect.promise(() => mkdir(mirrorNotesDir, { recursive: true }));
            yield* Effect.promise(() =>
              writeFile(join(mirrorNotesDir, "mirror-safe.md"), origMirrorNote, "utf8"),
            );
            const mirrorGuardRes = yield* Effect.promise(() =>
              api("POST", `leaders/${mirrorLeader.id}/home/write`, {
                kind: "memory",
                scope: "private",
                name: "mirror-safe.md",
                content: "short",
              }),
            );
            expect(mirrorGuardRes.status).toBe(409);
            const mirrorInq = mirrorGuardRes.json.inquiry as { id: string; payloadHash: string };
            if (process.platform !== "win32") {
              try {
                yield* Effect.promise(() => chmod(mirrorNotesDir, 0o500));
                const failMirrorAccept = yield* Effect.promise(() =>
                  api("POST", `leaders/${mirrorLeader.id}/inquiries/${mirrorInq.id}/decide`, {
                    expectedPayloadHash: mirrorInq.payloadHash,
                    decision: "accepted",
                  }),
                );
                expect(failMirrorAccept.status).toBe(400);
                expect((yield* runtime.inquiries!.getInquiry(mirrorInq.id))?.status).toBe("pending");
                const canonicalAfterFail = yield* Effect.promise(() =>
                  runtime.home!.readFile({
                    leaderId: mirrorLeader.id,
                    kind: "memory",
                    scope: "private",
                    name: "mirror-safe.md",
                  }),
                );
                expect(canonicalAfterFail.content).toBe(origMirrorNote);
              } finally {
                yield* Effect.promise(() => chmod(mirrorNotesDir, 0o700).catch(() => undefined));
              }
            }
            const retryMirrorAccept = yield* Effect.promise(() =>
              api("POST", `leaders/${mirrorLeader.id}/inquiries/${mirrorInq.id}/decide`, {
                expectedPayloadHash: mirrorInq.payloadHash,
                decision: "accepted",
              }),
            );
            expect(retryMirrorAccept.status).toBe(200);
            expect(
              (
                yield* Effect.promise(() =>
                  runtime.home!.readFile({
                    leaderId: mirrorLeader.id,
                    kind: "memory",
                    scope: "private",
                    name: "mirror-safe.md",
                  }),
                )
              ).content,
            ).toBe("short");

            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: mirrorLeader.id,
                scope: "private",
                note: "journal-crash.md",
                nextText: "overwritten-on-disk",
                bypassDegradationCheck: true,
              }),
            );
            const crashPendingInq = yield* runtime.inquiries!.createInquiry({
              leaderId: mirrorLeader.id,
              threadId: `xtwork-leader-${mirrorLeader.id}-p1`,
              kind: "memory_guard",
              title: "Journal Pending Crash",
              summary: "Crash before commit",
              payload: {
                relativePath: "private/memory/journal-crash.md",
                scope: "private",
                note: "journal-crash.md",
                previousSha256: sha256Hex("original-before-crash"),
                nextSha256: sha256Hex("overwritten-on-disk"),
                proposedText: "overwritten-on-disk",
                report: { degraded: true, reasons: ["shrink"], previousBytes: 21, nextBytes: 19, previousHeadings: 0, nextHeadings: 0 },
              },
            });
            yield* runtime.inquiries!.recordHomeWriteJournal({
              inquiryId: crashPendingInq.id,
              leaderId: mirrorLeader.id,
              scope: "private",
              note: "journal-crash.md",
              prevContent: "original-before-crash",
              prevSha256: sha256Hex("original-before-crash"),
              nextSha256: sha256Hex("overwritten-on-disk"),
            });
            const acceptedJournalInq = yield* runtime.inquiries!.createInquiry({
              leaderId: mirrorLeader.id,
              threadId: `xtwork-leader-${mirrorLeader.id}-p1`,
              kind: "memory_guard",
              title: "Journal Already Accepted",
              summary: "Keep accepted write",
              payload: {
                relativePath: "private/memory/journal-keep.md",
                scope: "private",
                note: "journal-keep.md",
                previousSha256: sha256Hex("old"),
                nextSha256: sha256Hex("accepted-text"),
                proposedText: "accepted-text",
                report: { degraded: true, reasons: ["shrink"], previousBytes: 10, nextBytes: 13, previousHeadings: 0, nextHeadings: 0 },
              },
            });
            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: mirrorLeader.id,
                scope: "private",
                note: "journal-keep.md",
                nextText: "accepted-text",
                bypassDegradationCheck: true,
              }),
            );
            yield* runtime.inquiries!.decideInquiry({
              id: acceptedJournalInq.id,
              leaderId: mirrorLeader.id,
              expectedPayloadHash: acceptedJournalInq.payloadHash,
              decision: "accepted",
            });
            yield* runtime.inquiries!.recordHomeWriteJournal({
              inquiryId: acceptedJournalInq.id,
              leaderId: mirrorLeader.id,
              scope: "private",
              note: "journal-keep.md",
              prevContent: "old",
              prevSha256: sha256Hex("old"),
              nextSha256: sha256Hex("accepted-text"),
            });
            const recoveredCount = yield* runtime.inquiries!.reconcilePendingHomeWriteJournals(runtime.home!);
            expect(recoveredCount).toBe(1);
            expect(
              (
                yield* Effect.promise(() =>
                  runtime.home!.readFile({
                    leaderId: mirrorLeader.id,
                    kind: "memory",
                    scope: "private",
                    name: "journal-crash.md",
                  }),
                )
              ).content,
            ).toBe("original-before-crash");
            expect(
              (
                yield* Effect.promise(() =>
                  runtime.home!.readFile({
                    leaderId: mirrorLeader.id,
                    kind: "memory",
                    scope: "private",
                    name: "journal-keep.md",
                  }),
                )
              ).content,
            ).toBe("accepted-text");
            expect(
              yield* sql<{ readonly cnt: number }>`SELECT COUNT(*) AS cnt FROM xtwork_home_write_journal`,
            ).toEqual([{ cnt: 0 }]);

            const symRoot = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "xtwork-r3-sym-root-")));
            try {
              const symMem = new XtworkImMemory(symRoot);
              const symHome = new XtworkNavigatorHome(join(symRoot, "nav"));
              yield* Effect.promise(() => symMem.write("private", "secret-B", undefined, "leaderB"));
              yield* Effect.promise(() => symMem.write("private", "seed-A", "keep.md", "leaderA"));
              yield* Effect.promise(() => symHome.writeMemoryChecked({
                leaderId: "leaderB",
                scope: "private",
                nextText: "nav-secret-B",
                bypassDegradationCheck: true,
              }));
              yield* Effect.promise(() => symHome.ensureLeaderHome("leaderA"));
              yield* Effect.promise(() =>
                symlink(
                  join(symRoot, "leaders", "leaderB", "private", "MEMORY.md"),
                  join(symRoot, "leaders", "leaderA", "private", "memory", "evil-leaf.md"),
                ),
              );
              yield* Effect.promise(() =>
                symlink(
                  join(symRoot, "nav", "leaders", "leaderB", "private", "MEMORY.md"),
                  join(symRoot, "nav", "leaders", "leaderA", "private", "memory", "evil-leaf.md"),
                ),
              );
              const memLeafRead = yield* Effect.tryPromise(() =>
                symMem.read("private", "evil-leaf.md", "leaderA"),
              ).pipe(Effect.result);
              expect(memLeafRead._tag).toBe("Failure");
              const homeLeafRead = yield* Effect.tryPromise(() =>
                symHome.readFile({ leaderId: "leaderA", kind: "memory", scope: "private", name: "evil-leaf.md" }),
              ).pipe(Effect.result);
              expect(homeLeafRead._tag).toBe("Failure");

              const badMigMemRoot = join(symRoot, "mig-mem");
              yield* Effect.promise(() => mkdir(join(badMigMemRoot, "private", "memory"), { recursive: true }));
              yield* Effect.promise(() => writeFile(join(badMigMemRoot, "private", "memory", "x.md"), "x", "utf8"));
              yield* Effect.promise(() => mkdir(join(badMigMemRoot, "leaders", "default-sym"), { recursive: true }));
              yield* Effect.promise(() =>
                symlink(symRoot, join(badMigMemRoot, "leaders", "default-sym", "private")),
              );
              const migMemErr = yield* Effect.tryPromise(() =>
                new XtworkImMemory(badMigMemRoot).ensureMigrated("default-sym"),
              ).pipe(Effect.result);
              expect(migMemErr._tag).toBe("Failure");

              const badMigHomeRoot = join(symRoot, "mig-home");
              const badLeaderDir = join(badMigHomeRoot, "leaders", "home-sym");
              yield* Effect.promise(() => mkdir(join(badLeaderDir, "groups", "grp1", "notes"), { recursive: true }));
              yield* Effect.promise(() => writeFile(join(badLeaderDir, "groups", "grp1", "notes", "old.md"), "old", "utf8"));
              yield* Effect.promise(() =>
                symlink(symRoot, join(badLeaderDir, "groups", "grp1", "memory")),
              );
              const migHomeErr = yield* Effect.tryPromise(() =>
                new XtworkNavigatorHome(badMigHomeRoot).ensureLeaderHome("home-sym"),
              ).pipe(Effect.result);
              expect(migHomeErr._tag).toBe("Failure");
            } finally {
              yield* Effect.promise(() => rm(symRoot, { recursive: true, force: true }));
            }

            const freshGroupRead = yield* Effect.promise(() =>
              runtime.home!.readFile({
                leaderId: mirrorLeader.id,
                kind: "memory",
                scope: "group:never-created-yet",
                name: "intro.md",
              }),
            );
            expect(freshGroupRead.content).toBe("");
            const emptyCanDir = join(mirrorLeaderDir, "private");
            yield* Effect.promise(() => mkdir(join(emptyCanDir, "notes"), { recursive: true }));
            yield* Effect.promise(() =>
              writeFile(join(emptyCanDir, "notes", "cleared.md"), "stale-legacy-content", "utf8"),
            );
            yield* Effect.promise(() =>
              runtime.home!.writeMemoryChecked({
                leaderId: mirrorLeader.id,
                scope: "private",
                note: "cleared.md",
                nextText: "",
                bypassDegradationCheck: true,
              }),
            );
            expect(
              (
                yield* Effect.promise(() =>
                  runtime.home!.readFile({
                    leaderId: mirrorLeader.id,
                    kind: "memory",
                    scope: "private",
                    name: "cleared.md",
                  }),
                )
              ).content,
            ).toBe("");
            const imMemCheck = new XtworkImMemory(join(tempDir, "companion"));
            expect(yield* Effect.promise(() => imMemCheck.read("private", "cleared.md", mirrorLeader.id))).toBe("");

            const ackRollbackItem = (yield* runtime.items!.createItem({
              leaderId: mirrorLeader.id,
              title: "Ack Tx Atomicity",
              doneMeans: "Rollback together",
            })).item;
            const owedEvt = (yield* runtime.items!.appendFlagEvent({
              leaderId: mirrorLeader.id,
              itemId: ackRollbackItem.id,
              summary: "Must remain owed on 500",
              actorKind: "auto",
              mail: "owed",
            }))!;
            yield* sql.unsafe(
              `CREATE TEMP TRIGGER trig_fail_ack_cursor BEFORE UPDATE OF others_last_event_id ON xtwork_items WHEN NEW.id = '${ackRollbackItem.id}' BEGIN SELECT RAISE(ABORT, 'simulated-cursor-fail'); END`,
            );
            const failedAckRes = yield* Effect.promise(() =>
              api("POST", `leaders/${mirrorLeader.id}/items/ack-mail`, {
                eventIds: [owedEvt.event.eventId],
              }),
            );
            yield* sql`DROP TRIGGER IF EXISTS trig_fail_ack_cursor`;
            expect(failedAckRes.status).toBe(500);
            expect((yield* runtime.items!.listOwedMailEvents(mirrorLeader.id)).map((e) => e.eventId)).toContain(
              owedEvt.event.eventId,
            );

            const patrolNew = (yield* runtime.items!.appendFlagEvent({
              leaderId: mirrorLeader.id,
              title: "Patrol Auto Created Item",
              doneMeans: "Inspect",
              summary: "Detects change",
              action: "patrol_alert",
              actorKind: "patrol",
              sourcePatrolId: "patrol-trace-9",
              mail: "owed",
            }))!;
            const patrolEvents = yield* runtime.items!.getItemEvents(patrolNew.item.id);
            const createdEvt = patrolEvents.find((ev) => ev.action === "created");
            const createdPayload = createdEvt
              ? (JSON.parse(createdEvt.payloadJson) as Record<string, unknown>)
              : {};
            expect(createdPayload.sourcePatrolId).toBe("patrol-trace-9");

            const gateDeferred = yield* Deferred.make<void>();
            const releaseDeferred = yield* Deferred.make<void>();
            const origAppend = runtime.items!.appendFlagEvent;
            let holdNext = true;
            const fakeFlagRuntime = {
              ...runtime,
              items: {
                ...runtime.items!,
                appendFlagEvent: ((arg: Parameters<typeof origAppend>[0]) => {
                  if (holdNext) {
                    holdNext = false;
                    return Deferred.succeed(gateDeferred, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseDeferred)),
                      Effect.andThen(origAppend(arg)),
                    );
                  }
                  return origAppend(arg);
                }) as typeof origAppend,
              },
            };
            const flagFiber = yield* Effect.forkChild(
              runNavigatorTool(
                fakeFlagRuntime,
                {
                  threadId: mirrorLeader.pinnedThreadId!,
                  runId: "run-flag-interrupt-refund",
                  triggerOrigin: "auto",
                  leaderId: mirrorLeader.id,
                },
                "navigator__item_flag",
                { itemId: ackRollbackItem.id, summary: "Interrupted 1" },
              ),
            );
            yield* Deferred.await(gateDeferred);
            yield* Fiber.interrupt(flagFiber);
            const afterInterruptFlags = yield* Effect.all(
              Array.from({ length: 3 }, (_, idx) =>
                runNavigatorTool(
                  fakeFlagRuntime,
                  {
                    threadId: mirrorLeader.pinnedThreadId!,
                    runId: "run-flag-interrupt-refund",
                    triggerOrigin: "auto",
                    leaderId: mirrorLeader.id,
                  },
                  "navigator__item_flag",
                  { itemId: ackRollbackItem.id, summary: `Refunded flag ${idx}` },
                ),
              ),
            );
            expect(afterInterruptFlags.every((r) => !r.isError)).toBe(true);

            yield* runtime.leaders.updateLeader(mirrorLeader.id, {
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-1"],
            });
            yield* Effect.promise(() =>
              runtime.home!.writeStaticFile({
                leaderId: mirrorLeader.id,
                kind: "crew",
                content: "c".repeat(2999) + "🚀CREW_END",
              }),
            );
            const crewManualEmoji = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: mirrorLeader.id,
              projectId: "proj-1",
              title: "Crew Surrogate Check",
              prompt: "Check CREW.md truncation",
              parentThreadId: mirrorLeader.pinnedThreadId!,
              clientRequestId: "cr-crew-emoji-3000",
              callerOrigin: "desktop_user",
            });
            const crewCtxText = yield* loadNavigatorHomeContextHook(crewManualEmoji.crew.threadId, null, null);
            expect(crewCtxText).toContain("<crew_manual>");
            expect(crewCtxText).not.toContain("\uFFFD");
            const extractedCrewManual = crewCtxText.match(/<crew_manual>\n([\s\S]*?)\n<\/crew_manual>/)?.[1] ?? "";
            const lastCodeUnit = extractedCrewManual.charCodeAt(extractedCrewManual.length - 1);
            expect(lastCodeUnit < 0xd800 || lastCodeUnit > 0xdbff).toBe(true);
            yield* runtime.crewScheduler!.cancelCrew({ crewId: crewManualEmoji.crew.crewId, leaderId: mirrorLeader.id });

            yield* runtime.leaders.updateLeader(mirrorLeader.id, { capabilityTier: "propose" });
            const tplOffer = yield* runtime.inquiries!.createInquiry({
              leaderId: mirrorLeader.id,
              threadId: mirrorLeader.pinnedThreadId!,
              kind: "offer",
              title: "Apply Template Implicit Tier And Plugins",
              summary: "Applies defaultCapabilityTier and pluginToolPolicy",
              payload: {
                actionType: "apply_template",
                rationale: "Need doc_maintainer defaults",
                fields: {
                  templateId: "doc_maintainer",
                  pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
                },
              },
            });
            expect((tplOffer.payload as { fields?: Record<string, unknown> }).fields?.capabilityTier).toBe("scoped_dispatch");
            const tplDecideRes = yield* Effect.promise(() =>
              api("POST", `leaders/${mirrorLeader.id}/inquiries/${tplOffer.id}/decide`, {
                expectedPayloadHash: tplOffer.payloadHash,
                decision: "accepted",
              }),
            );
            expect(tplDecideRes.status).toBe(200);
            const afterTplLeader = (yield* runtime.leaders.getLeader(mirrorLeader.id))!;
            expect(afterTplLeader.templateId).toBe("doc_maintainer");
            expect(afterTplLeader.capabilityTier).toBe("scoped_dispatch");
            expect(afterTplLeader.pluginToolPolicy).toEqual({ mode: "allowlist", tools: ["todo__list"] });

            yield* runtime.leaders.updateLeader(mirrorLeader.id, {
              capabilityTier: "propose",
              dispatchProjectIds: [],
            });
            const crewRbItem = (yield* runtime.items!.createItem({
              leaderId: mirrorLeader.id,
              title: "Crew Approval Cache Rollback",
              doneMeans: "Cache matches DB",
            })).item;
            const pendingCrewRb = yield* runtime.crewScheduler!.requestCrewDispatch({
              leaderId: mirrorLeader.id,
              projectId: "proj-unlisted",
              itemId: crewRbItem.id,
              title: "Crew Cache Rollback Test",
              prompt: "Must stay pending_approval on tx abort",
              parentThreadId: mirrorLeader.pinnedThreadId!,
              clientRequestId: "cr-crew-tx-rb",
              callerOrigin: "desktop_user",
            });
            expect(pendingCrewRb.inquiryId).toBeDefined();
            const rbInquiry = (yield* runtime.inquiries!.getInquiry(pendingCrewRb.inquiryId!))!;
            yield* sql.unsafe(
              `CREATE TEMP TRIGGER trig_fail_crew_evt BEFORE INSERT ON xtwork_item_events WHEN NEW.item_id = '${crewRbItem.id}' AND NEW.action = 'inquiry_decided' BEGIN SELECT RAISE(ABORT, 'simulated-crew-tx-fail'); END`,
            );
            const failedCrewAccept = yield* Effect.promise(() =>
              api("POST", `leaders/${mirrorLeader.id}/inquiries/${rbInquiry.id}/decide`, {
                expectedPayloadHash: rbInquiry.payloadHash,
                decision: "accepted",
              }),
            );
            yield* sql`DROP TRIGGER IF EXISTS trig_fail_crew_evt`;
            expect(failedCrewAccept.status).toBe(400);
            expect((yield* runtime.crewScheduler!.getCrew(pendingCrewRb.crew.crewId))?.state).toBe("pending_approval");
            expect(runtime.crewScheduler!.getCrewByThreadIdSync(pendingCrewRb.crew.threadId)?.state).toBe(
              "pending_approval",
            );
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

  it("closes Round-4 Slice 2 gaps: surrogate-safe truncateCodePoints, symlinked root rejection, intentionally empty SOUL/CREW preserved, dual-file memory journal recovery, strict apply_template validation, offer(dispatch_crew) rollback cleans Crew cache, and soul/role sync", async () => {
    const SqlClientMod = await import("effect/sql/SqlClient");
    const HomeMod = await import("./XtworkNavigatorHome.ts");
    const MemMod = await import("./XtworkImMemory.ts");
    const InqMod = await import("./XtworkNavigatorInquiries.ts");
    const CrewMod = await import("./XtworkCrewScheduler.ts");
    const ItemsMod = await import("./XtworkNavigatorItems.ts");
    const SecMod = await import("./XtworkImSecurity.ts");
    const { symlinkSync, chmodSync } = await import("node:fs");

    const emojiStr = "😀😁😂😃";
    expect(HomeMod.truncateCodePoints(emojiStr, 2)).toBe("😀😁");
    expect(Array.from(HomeMod.truncateCodePoints(emojiStr, 3))).toHaveLength(3);

    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-s2-r4-"));
    try {
      const realTargetDir = join(tempDir, "real-target");
      await mkdir(realTargetDir, { recursive: true });
      const symlinkRoot = join(tempDir, "symlink-root");
      symlinkSync(realTargetDir, symlinkRoot);

      const symHome = new HomeMod.XtworkNavigatorHome(symlinkRoot);
      await expect(symHome.ensureLeaderHome(SecMod.DEFAULT_LEADER_ID)).rejects.toThrow(/outside the allowed directory/iu);
      const symMem = new MemMod.XtworkImMemory(symlinkRoot);
      await expect(symMem.ensureMigrated(SecMod.DEFAULT_LEADER_ID)).rejects.toThrow(/outside the allowed directory/iu);
      await expect(symMem.read("private")).rejects.toThrow(/outside the allowed directory/iu);

      const homeRoot = join(tempDir, "home-ok");
      const home = new HomeMod.XtworkNavigatorHome(homeRoot);
      await home.ensureLeaderHome(SecMod.DEFAULT_LEADER_ID);
      await home.writeStaticFile({ leaderId: SecMod.DEFAULT_LEADER_ID, kind: "soul", content: "" });
      await home.writeStaticFile({ leaderId: SecMod.DEFAULT_LEADER_ID, kind: "crew", content: "" });
      const soulRead = await home.readFile({ leaderId: SecMod.DEFAULT_LEADER_ID, kind: "soul" });
      const crewRead = await home.readFile({ leaderId: SecMod.DEFAULT_LEADER_ID, kind: "crew" });
      expect(soulRead.exists).toBe(true);
      expect(soulRead.content).toBe("");
      expect(crewRead.exists).toBe(true);
      expect(crewRead.content).toBe("");

      const privDir = join(homeRoot, "leaders", "leader-r4-dual", "private");
      const memDir = join(privDir, "memory");
      const notesDir = join(privDir, "notes");
      await mkdir(memDir, { recursive: true });
      await mkdir(notesDir, { recursive: true });
      await writeFile(join(memDir, "dual.md"), "Primary Version A\n# H1\n# H2\n# H3\n# H4", "utf8");
      await writeFile(join(notesDir, "dual.md"), "Legacy Mirror B", "utf8");

      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClientMod.SqlClient;
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const l1 = yield* leaders.createLeader({
            id: "leader-r4-dual",
            name: "R4 Dual",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "scoped_dispatch",
            dispatchProjectIds: ["proj-1"],
          });
          const items = yield* ItemsMod.makeNavigatorItemsStore();
          const inquiries = yield* InqMod.makeNavigatorInquiriesStore();
          const crewScheduler = yield* CrewMod.makeCrewScheduler({ leaders, items, inquiries });

          const snapBoth = yield* Effect.promise(() =>
            home.inspectMemoryFiles({ leaderId: l1.id, scope: "private", note: "dual.md" }),
          );
          expect(snapBoth.primaryExists).toBe(true);
          expect(snapBoth.primaryContent).toContain("Primary Version A");
          expect(snapBoth.fallbackExists).toBe(true);
          expect(snapBoth.fallbackContent).toBe("Legacy Mirror B");

          const shrunkSha = HomeMod.sha256Hex("tiny");
          yield* inquiries.recordHomeWriteJournal({
            inquiryId: "inq-crash-dual-1",
            leaderId: l1.id,
            scope: "private",
            note: "dual.md",
            prevContent: snapBoth.effectiveContent,
            prevSha256: snapBoth.effectiveSha256,
            nextSha256: shrunkSha,
            prevPrimaryExists: snapBoth.primaryExists,
            prevPrimaryContent: snapBoth.primaryContent,
            prevFallbackExists: snapBoth.fallbackExists,
            prevFallbackContent: snapBoth.fallbackContent,
          });
          yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: l1.id,
              scope: "private",
              note: "dual.md",
              nextText: "tiny",
              bypassDegradationCheck: true,
            }),
          );
          expect(yield* Effect.promise(() => readFile(join(memDir, "dual.md"), "utf8"))).toBe("tiny");
          expect(yield* Effect.promise(() => readFile(join(notesDir, "dual.md"), "utf8"))).toBe("tiny");

          const recCount = yield* inquiries.reconcilePendingHomeWriteJournals(home);
          expect(recCount).toBe(1);
          expect(yield* Effect.promise(() => readFile(join(memDir, "dual.md"), "utf8"))).toBe(
            "Primary Version A\n# H1\n# H2\n# H3\n# H4",
          );
          expect(yield* Effect.promise(() => readFile(join(notesDir, "dual.md"), "utf8"))).toBe("Legacy Mirror B");

          yield* Effect.promise(() =>
            writeFile(join(notesDir, "only-legacy.md"), "Legacy Only B\n# H1\n# H2\n# H3", "utf8"),
          );
          const snapMissingPrimary = yield* Effect.promise(() =>
            home.inspectMemoryFiles({ leaderId: l1.id, scope: "private", note: "only-legacy.md" }),
          );
          expect(snapMissingPrimary.primaryExists).toBe(false);
          expect(snapMissingPrimary.fallbackExists).toBe(true);
          yield* inquiries.recordHomeWriteJournal({
            inquiryId: "inq-crash-missing-prim",
            leaderId: l1.id,
            scope: "private",
            note: "only-legacy.md",
            prevContent: snapMissingPrimary.effectiveContent,
            prevSha256: snapMissingPrimary.effectiveSha256,
            nextSha256: shrunkSha,
            prevPrimaryExists: snapMissingPrimary.primaryExists,
            prevPrimaryContent: snapMissingPrimary.primaryContent,
            prevFallbackExists: snapMissingPrimary.fallbackExists,
            prevFallbackContent: snapMissingPrimary.fallbackContent,
          });
          yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: l1.id,
              scope: "private",
              note: "only-legacy.md",
              nextText: "tiny",
              bypassDegradationCheck: true,
            }),
          );
          const recCount2 = yield* inquiries.reconcilePendingHomeWriteJournals(home);
          expect(recCount2).toBe(1);
          const primStat = yield* Effect.tryPromise(() => readFile(join(memDir, "only-legacy.md"), "utf8")).pipe(
            Effect.result,
          );
          expect(primStat._tag).toBe("Failure");
          expect(yield* Effect.promise(() => readFile(join(notesDir, "only-legacy.md"), "utf8"))).toBe(
            "Legacy Only B\n# H1\n# H2\n# H3",
          );

          if (process.platform !== "win32") {
            yield* Effect.promise(() => writeFile(join(notesDir, "locked.md"), "MirrorLockedB", "utf8"));
            chmodSync(join(notesDir, "locked.md"), 0o444);
            chmodSync(notesDir, 0o555);
            const writeLockedRes = yield* Effect.tryPromise(() =>
              home.writeMemoryChecked({
                leaderId: l1.id,
                scope: "private",
                note: "locked.md",
                nextText: "UpdatedLocked",
                bypassDegradationCheck: true,
              }),
            ).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  chmodSync(notesDir, 0o700);
                  chmodSync(join(notesDir, "locked.md"), 0o644);
                }),
              ),
              Effect.result,
            );
            expect(writeLockedRes._tag).toBe("Failure");
          }

          const badTplRes = yield* inquiries
            .createInquiry({
              leaderId: l1.id,
              threadId: `xtwork-leader-${l1.id}-t`,
              kind: "offer",
              title: "Bad Template",
              payload: {
                actionType: "apply_template",
                rationale: "bad tpl",
                fields: { templateId: "nonexistent_tpl_id" },
              },
            })
            .pipe(Effect.result);
          expect(badTplRes._tag).toBe("Failure");

          const badScopeRes = yield* inquiries
            .createInquiry({
              leaderId: l1.id,
              threadId: `xtwork-leader-${l1.id}-t`,
              kind: "offer",
              title: "Bad Scope",
              payload: {
                actionType: "apply_template",
                rationale: "bad scope",
                fields: {
                  templateId: "doc_maintainer",
                  awarenessScope: { kind: "all_local", projectIds: ["p1"] },
                },
              },
            })
            .pipe(Effect.result);
          expect(badScopeRes._tag).toBe("Failure");

          let rolledBackThreadId = "";
          const offerDispatchRes = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                const dispatchedOffer = yield* crewScheduler.requestCrewDispatch({
                  leaderId: l1.id,
                  projectId: "proj-1",
                  title: "Phantom Crew Should Rollback",
                  prompt: "run",
                  clientRequestId: "cr-phantom-r4",
                  callerOrigin: "desktop_user",
                  bypassWhitelist: true,
                  deferLaunch: true,
                  skipCacheUpdate: true,
                });
                rolledBackThreadId = dispatchedOffer.crew.threadId;
                return yield* Effect.fail(new Error("force-tx-rollback"));
              }),
            )
            .pipe(Effect.result);
          expect(offerDispatchRes._tag).toBe("Failure");
          expect(rolledBackThreadId).not.toBe("");
          expect(
            (yield* crewScheduler.listCrews({ leaderId: l1.id })).some(
              (c) => c.clientRequestId === "cr-phantom-r4",
            ),
          ).toBe(false);
          const allPhantomCached = yield* sql<{ readonly crewId: string }>`
            SELECT crew_id AS "crewId" FROM xtwork_crew_runs WHERE client_request_id = 'cr-phantom-r4'
          `;
          expect(allPhantomCached).toHaveLength(0);
          expect(crewScheduler.getCrewByThreadIdSync(rolledBackThreadId)).toBeUndefined();
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-5 Slice 2 gaps: nullable v1 journal preserves legacy mirror, 409 pre-write conflict skips rollback, unverified restore preserves journal, update_item offer binds expectedVersion, IM guard dedup includes prevSha256, role scope syncs SOUL+ROLE+DB, home/write soul rolls back on 500, and code-point degradation ratio", async () => {
    const emojiDegraded = evaluateMemoryDegradation("🎉".repeat(10), "🎉".repeat(6));
    expect(emojiDegraded.previousChars).toBe(10);
    expect(emojiDegraded.nextChars).toBe(6);
    expect(emojiDegraded.degraded).toBe(true);

    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice2-r5-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          yield* sql`DROP TABLE IF EXISTS xtwork_home_write_journal`;
          yield* sql`
            CREATE TABLE xtwork_home_write_journal (
              inquiry_id TEXT PRIMARY KEY,
              leader_id TEXT NOT NULL,
              scope TEXT NOT NULL,
              note TEXT,
              prev_content TEXT NOT NULL,
              prev_sha256 TEXT NOT NULL,
              next_sha256 TEXT NOT NULL,
              created_at INTEGER NOT NULL
            )
          `;
          const v1Sha = sha256Hex("Shared V1 Content");
          const v1NextSha = sha256Hex("New V1 Shrunk");
          yield* sql`
            INSERT INTO xtwork_home_write_journal (
              inquiry_id, leader_id, scope, note, prev_content, prev_sha256, next_sha256, created_at
            ) VALUES (
              'inq-legacy-v1', 'leader-v1', 'private', 'v1note.md', 'Shared V1 Content', ${v1Sha}, ${v1NextSha}, ${Date.now()}
            )
          `;
          const v1Inquiries = yield* makeNavigatorInquiriesStore();
          const v1Home = new XtworkNavigatorHome(tempDir);
          const v1NotesDir = join(tempDir, "leaders", "leader-v1", "private", "notes");
          const v1MemDir = join(tempDir, "leaders", "leader-v1", "private", "memory");
          yield* Effect.promise(() => mkdir(v1NotesDir, { recursive: true }));
          yield* Effect.promise(() => mkdir(v1MemDir, { recursive: true }));
          yield* Effect.promise(() => writeFile(join(v1MemDir, "v1note.md"), "New V1 Shrunk", "utf8"));
          yield* Effect.promise(() => writeFile(join(v1NotesDir, "v1note.md"), "New V1 Shrunk", "utf8"));

          const migratedCount = yield* v1Inquiries.reconcilePendingHomeWriteJournals(v1Home);
          expect(migratedCount).toBe(1);
          expect(yield* Effect.promise(() => readFile(join(v1MemDir, "v1note.md"), "utf8"))).toBe(
            "Shared V1 Content",
          );
          expect(yield* Effect.promise(() => readFile(join(v1NotesDir, "v1note.md"), "utf8"))).toBe(
            "Shared V1 Content",
          );
          const v1Remaining = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM xtwork_home_write_journal WHERE inquiry_id = 'inq-legacy-v1'
          `;
          expect(v1Remaining[0]?.cnt).toBe(0);

          const strayDir = join(tempDir, "leaders", "leader-stray", "private");
          const strayNotes = join(strayDir, "notes");
          const strayMem = join(strayDir, "memory");
          yield* Effect.promise(() => mkdir(strayNotes, { recursive: true }));
          yield* Effect.promise(() => mkdir(strayMem, { recursive: true }));
          yield* Effect.promise(() => writeFile(join(strayNotes, "orphan.md"), "Orphan Mirror", "utf8"));
          yield* Effect.promise(() => writeFile(join(strayMem, "orphan.md"), "Orphan Mirror", "utf8"));
          const resStray = yield* Effect.promise(() =>
            v1Home.restoreMemoryFiles({
              leaderId: "leader-stray",
              scope: "private",
              note: "orphan.md",
              expectedNextSha256: sha256Hex("shrunk"),
              primaryExists: false,
              primaryContent: null,
              fallbackExists: true,
              fallbackContent: "Orphan Mirror",
            }),
          );
          expect(resStray.restored).toBe(true);
          const strayMemCheck = yield* Effect.tryPromise(() =>
            readFile(join(strayMem, "orphan.md"), "utf8"),
          ).pipe(Effect.result);
          expect(strayMemCheck._tag).toBe("Failure");

          yield* Effect.promise(() => writeFile(join(v1MemDir, "mismatch.md"), "Concurrent External Edit", "utf8"));
          yield* v1Inquiries.recordHomeWriteJournal({
            inquiryId: "inq-mismatch",
            leaderId: "leader-v1",
            scope: "private",
            note: "mismatch.md",
            prevContent: "Expected Prev",
            prevSha256: sha256Hex("Expected Prev"),
            nextSha256: sha256Hex("Shrunk Text"),
            prevPrimaryExists: true,
            prevPrimaryContent: "Expected Prev",
            prevFallbackExists: false,
            prevFallbackContent: null,
          });
          const mismatchRecovered = yield* v1Inquiries.reconcilePendingHomeWriteJournals(v1Home);
          expect(mismatchRecovered).toBe(0);
          const mismatchJournalRows = yield* sql<{ readonly cnt: number }>`
            SELECT COUNT(*) AS cnt FROM xtwork_home_write_journal WHERE inquiry_id = 'inq-mismatch'
          `;
          expect(mismatchJournalRows[0]?.cnt).toBe(1);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );

      const httpDir = await mkdtemp(join(tmpdir(), "xtwork-slice2-r5-http-"));
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            let forceConcurrentOverwrite = false;
            const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
            const fakeOrchestrator = {
              getThreadShell: (id: ThreadId) =>
                Effect.succeed(
                  id === "xtwork-leader-leader-default-r5http"
                    ? { id, deletedAt: null, archivedAt: null }
                    : null,
                ),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            };
            const depsLayer = Layer.mergeAll(
              dbLayer,
              Layer.succeed(ServerConfig, { stateDir: httpDir } as never),
              Layer.succeed(OrchestratorV2, fakeOrchestrator as never),
              Layer.succeed(ProjectStoreV2, {
                listShells: () => Effect.succeed([{ id: ProjectId.make("proj-1"), title: "App", workspaceRoot: httpDir }]),
                getShell: (id: ProjectId) => Effect.succeed(Option.some({ id, title: "App", workspaceRoot: httpDir } as never)),
              } as never),
            );
            const rawServiceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
            const appLayer = Layer.mergeAll(xtworkImRoute, HttpPlatform.layer, Etag.layerWeak).pipe(
              Layer.provideMerge(rawServiceLayer),
              Layer.provideMerge(makeDesktopAuthLayer()),
              Layer.provideMerge(NodeServices.layer),
            );
            const { handler, dispose } = HttpRouter.toWebHandler(appLayer as never);
            const api = async (method: "GET" | "POST", path: string, body?: unknown) => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/${path}`, {
                  method,
                  headers: {
                    Authorization: "Bearer test-token",
                    ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                  },
                  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            };

            try {
              expect((yield* Effect.promise(() => api("GET", "leaders"))).status).toBe(200);
              const runtime = getActiveNavigatorControlPlaneRuntime()!;
              const origWrite = runtime.home!.writeMemoryChecked.bind(runtime.home!);
              runtime.home!.writeMemoryChecked = async (input) => {
                if (forceConcurrentOverwrite) {
                  forceConcurrentOverwrite = false;
                  await origWrite({
                    leaderId: input.leaderId,
                    scope: input.scope,
                    ...(input.note ? { note: input.note } : {}),
                    nextText: "Concurrent Winner Content",
                    bypassDegradationCheck: true,
                  });
                }
                return origWrite(input);
              };
              yield* runtime.leaders.updateLeader("leader-default", {
                pinnedThreadId: "xtwork-leader-leader-default-r5http",
                capabilityTier: "scoped_dispatch",
                awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
              });
              const leader = (yield* runtime.leaders.getLeader("leader-default"))!;

              const initialMem = "# Section 1\n# Section 2\n# Section 3\n# Section 4\nBody text long enough";
              const wInit = yield* Effect.promise(() =>
                runtime.home!.writeMemoryChecked({
                  leaderId: leader.id,
                  scope: "private",
                  nextText: initialMem,
                  bypassDegradationCheck: true,
                }),
              );
              expect(wInit.status).toBe("written");
              const proposedSmall = "Tiny";
              const guardInq = yield* runtime.inquiries.createInquiry({
                leaderId: leader.id,
                threadId: leader.pinnedThreadId!,
                runId: "run-r5-mg",
                kind: "memory_guard",
                title: "Confirm memory shrink",
                payload: {
                  scope: "private",
                  relativePath: "private/MEMORY.md",
                  previousSha256: sha256Hex(initialMem),
                  nextSha256: sha256Hex(proposedSmall),
                  proposedText: proposedSmall,
                  shrinkRatio: 0.9,
                  previousChars: initialMem.length,
                  nextChars: proposedSmall.length,
                  previousHeadings: 4,
                  nextHeadings: 0,
                  diffPreview: "- removed",
                },
              });

              forceConcurrentOverwrite = true;
              const conflictRes = yield* Effect.promise(() =>
                api("POST", `leaders/${leader.id}/inquiries/${guardInq.id}/decide`, {
                  expectedPayloadHash: guardInq.payloadHash,
                  decision: "accepted",
                }),
              );
              expect(conflictRes.status).toBe(409);
              const afterMem = yield* Effect.promise(() =>
                runtime.home!.readFile({ leaderId: leader.id, kind: "memory", scope: "private" }),
              );
              expect(afterMem.content).toBe("Concurrent Winner Content");
              const conflictJournals = yield* sql<{ readonly cnt: number }>`
                SELECT COUNT(*) AS cnt FROM xtwork_home_write_journal WHERE inquiry_id = ${guardInq.id}
              `;
              expect(conflictJournals[0]?.cnt).toBe(0);

              const createdItem = yield* runtime.items.createItem({
                leaderId: leader.id,
                title: "Offer Item v1",
                doneMeans: "Check OCC",
              });
              expect(createdItem.item.version).toBe(1);
              const offerRes = yield* runNavigatorTool(
                runtime,
                { threadId: leader.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: leader.id },
                "navigator__offer",
                {
                  actionType: "update_item",
                  title: "Update Item Title",
                  rationale: "Update title cleanly",
                  itemId: createdItem.item.id,
                  fields: { title: "Stale Title Proposal" },
                },
              );
              const offerInquiry = (offerRes.structuredContent as { inquiry: { id: string; payloadHash: string; payload: { fields: { expectedVersion: number } } } }).inquiry;
              expect(offerInquiry.payload.fields.expectedVersion).toBe(1);
              yield* runtime.items.updateItem({
                itemId: createdItem.item.id,
                leaderId: leader.id,
                expectedVersion: 1,
                patch: { title: "Owner V2 Title" },
                actorKind: "owner",
              });
              const staleDecide = yield* Effect.promise(() =>
                api("POST", `leaders/${leader.id}/inquiries/${offerInquiry.id}/decide`, {
                  expectedPayloadHash: offerInquiry.payloadHash,
                  decision: "accepted",
                }),
              );
              expect(staleDecide.status).toBe(409);
              expect((yield* runtime.items.getItem(createdItem.item.id))?.title).toBe("Owner V2 Title");

              const memA = "# A1\n# A2\n# A3\n# A4\nOriginal memory alpha";
              const memB = "# B1\n# B2\n# B3\n# B4\nOriginal memory beta";
              yield* Effect.promise(() =>
                runtime.home!.writeMemoryChecked({
                  leaderId: leader.id,
                  scope: "private",
                  note: "dedup.md",
                  nextText: memA,
                  bypassDegradationCheck: true,
                }),
              );
              const imMemService = {
                approvals: { require: async () => undefined },
                host: undefined,
                memory: new XtworkImMemory(join(httpDir, "companion")),
                home: runtime.home,
                inquiries: runtime.inquiries,
                leaders: runtime.leaders,
                markReplySucceeded: () => undefined,
              } as unknown as Parameters<typeof XtworkImMcp.runImTool>[0];
              const imExec = {
                turnId: "turn-r5-im-1",
                threadId: "xtwork-im-r5-1",
                context: {
                  source: "im" as const,
                  triggerOrigin: "im_inbound" as const,
                  replyAudience: "owner" as const,
                  senderRole: "owner" as const,
                  companionScope: "private" as const,
                  leaderId: leader.id,
                  connectionId: "conn-1",
                  chatId: "chat-1",
                },
              } as unknown as Parameters<typeof XtworkImMcp.runImTool>[1];
              const guard1 = (yield* Effect.promise(() =>
                XtworkImMcp.runImTool(
                  imMemService,
                  imExec,
                  "im__memory_write",
                  { scope: "private", note: "dedup.md", text: "tiny" },
                  new AbortController().signal,
                ),
              )) as { inquiryId?: string };
              yield* Effect.promise(() =>
                runtime.home!.writeMemoryChecked({
                  leaderId: leader.id,
                  scope: "private",
                  note: "dedup.md",
                  nextText: memB,
                  bypassDegradationCheck: true,
                }),
              );
              const guard2 = (yield* Effect.promise(() =>
                XtworkImMcp.runImTool(
                  imMemService,
                  imExec,
                  "im__memory_write",
                  { scope: "private", note: "dedup.md", text: "tiny" },
                  new AbortController().signal,
                ),
              )) as { inquiryId?: string };
              expect(guard1.inquiryId).toBeDefined();
              expect(guard2.inquiryId).toBeDefined();
              expect(guard2.inquiryId).not.toBe(guard1.inquiryId);

              yield* Effect.promise(() =>
                XtworkImMcp.runImTool(
                  imMemService,
                  imExec,
                  "im__memory_write",
                  { scope: "role", text: "Synced Role V2" },
                  new AbortController().signal,
                ),
              );
              expect((yield* runtime.leaders.getLeader(leader.id))?.role).toBe("Synced Role V2");
              const leaderRoot = join(httpDir, "companion", "leaders", leader.id);
              expect(yield* Effect.promise(() => readFile(join(leaderRoot, "SOUL.md"), "utf8"))).toBe(
                "Synced Role V2",
              );
              expect(yield* Effect.promise(() => readFile(join(leaderRoot, "ROLE.md"), "utf8"))).toBe(
                "Synced Role V2",
              );

              yield* sql`
                CREATE TRIGGER abort_leader_role_update
                BEFORE UPDATE ON xtwork_leaders
                WHEN NEW.role = 'Broken Role V3'
                BEGIN
                  SELECT RAISE(ABORT, 'leader update failed');
                END;
              `;
              const soulFailHttp = yield* Effect.promise(() =>
                api("POST", `leaders/${leader.id}/home/write`, {
                  kind: "soul",
                  content: "Broken Role V3",
                }),
              );
              expect(soulFailHttp.status).toBe(500);
              expect(yield* Effect.promise(() => readFile(join(leaderRoot, "SOUL.md"), "utf8"))).toBe(
                "Synced Role V2",
              );
              expect(yield* Effect.promise(() => readFile(join(leaderRoot, "ROLE.md"), "utf8"))).toBe(
                "Synced Role V2",
              );
            } finally {
              yield* Effect.promise(() => dispose());
              setActiveNavigatorControlPlaneRuntime(undefined);
              setActiveXtworkPolicyHook(undefined);
            }
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
        );
      } finally {
        await rm(httpDir, { recursive: true, force: true });
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("closes Round-6 Slice 2 gaps: oversized 128 KiB MEMORY.md reads/writes without truncation, rejects symlinks via O_NOFOLLOW, rejects im__memory_write(role) with note, enforces update_item expectedVersion, preserves mirror on c63b179-migrated journal, and reconciles pending mirror sync files", async () => {
    const { runNavigatorTool, setActiveNavigatorControlPlaneRuntime } = await import("./XtworkNavigatorMcp.ts");
    const r6Dir = await realpath(await mkdtemp(join(tmpdir(), "xtwork-r6-s2-")));
    try {
      const home = new XtworkNavigatorHome(r6Dir);
      const leaderId = "leader-r6-s2";
      await home.ensureLeaderHome(leaderId);

      const bigBody = "# Large Memory\n" + "A".repeat(128 * 1024);
      const memFile = join(r6Dir, "leaders", leaderId, "private", "MEMORY.md");
      await writeFile(memFile, bigBody, "utf8");
      const readBig = await home.readFile({ leaderId, kind: "memory", scope: "private" });
      expect(readBig.content.length).toBe(bigBody.length);
      await expect(
        home.writeMemoryChecked({
          leaderId,
          scope: "private",
          nextText: bigBody,
          expectedSha256: sha256Hex(bigBody),
          bypassDegradationCheck: false,
        }),
      ).rejects.toThrow(/64 KiB/u);
      const truncatedSlice = bigBody.slice(0, 64 * 1024);
      const truncatedConflict = await home.writeMemoryChecked({
        leaderId,
        scope: "private",
        nextText: truncatedSlice,
        expectedSha256: sha256Hex(truncatedSlice),
        bypassDegradationCheck: false,
      });
      expect(truncatedConflict.status).toBe("conflict");
      const shrinkGuard = await home.writeMemoryChecked({
        leaderId,
        scope: "private",
        nextText: truncatedSlice,
        expectedSha256: sha256Hex(bigBody),
        bypassDegradationCheck: false,
      });
      expect(shrinkGuard.status).toBe("needs_approval");
      expect((await readFile(memFile, "utf8")).length).toBe(bigBody.length);

      const outsideTarget = join(r6Dir, "outside-secret.txt");
      await writeFile(outsideTarget, "ORIGINAL-OUTSIDE", "utf8");
      const symlinkNote = join(r6Dir, "leaders", leaderId, "private", "memory", "evil.md");
      await mkdir(join(r6Dir, "leaders", leaderId, "private", "memory"), { recursive: true });
      await symlink(outsideTarget, symlinkNote);
      await expect(home.readFile({ leaderId, kind: "memory", scope: "private", name: "evil.md" })).rejects.toThrow(
        /outside the allowed directory/i,
      );
      await expect(
        home.writeMemoryChecked({
          leaderId,
          scope: "private",
          note: "evil.md",
          nextText: "OVERWRITTEN",
          bypassDegradationCheck: true,
        }),
      ).rejects.toThrow(/outside the allowed directory/i);
      expect(await readFile(outsideTarget, "utf8")).toBe("ORIGINAL-OUTSIDE");

      const legacyNotesDir = join(r6Dir, "leaders", leaderId, "private", "notes");
      const primaryMemDir = join(r6Dir, "leaders", leaderId, "private", "memory");
      await mkdir(legacyNotesDir, { recursive: true });
      const primaryNote = join(primaryMemDir, "mig-r6.md");
      const mirrorNote = join(legacyNotesDir, "mig-r6.md");
      await writeFile(primaryNote, "New Content", "utf8");
      await writeFile(mirrorNote, "New Content", "utf8");
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const inquiries = yield* makeNavigatorInquiriesStore();
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const l1 = yield* leaders.createLeader({
            id: leaderId,
            name: "R6 S2 Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: `xtwork-leader-${l1.id}-main` });

          yield* sql`
            INSERT INTO xtwork_home_write_journal (
              inquiry_id, leader_id, scope, note,
              prev_content, prev_sha256, next_sha256,
              prev_primary_content, prev_primary_exists,
              prev_fallback_content, prev_fallback_exists,
              created_at
            ) VALUES (
              'inq-c63b-mig', ${leaderId}, 'private', 'mig-r6.md',
              'Old Shared', ${sha256Hex("Old Shared")}, ${sha256Hex("New Content")},
              NULL, 1, NULL, 0, 1000
            )
          `;
          const recovered = yield* inquiries.reconcilePendingHomeWriteJournals(home);
          expect(recovered).toBeGreaterThanOrEqual(1);
          const restoredPrimary = yield* Effect.promise(() => readFile(primaryNote, "utf8"));
          const restoredMirror = yield* Effect.promise(() => readFile(mirrorNote, "utf8"));
          expect(restoredPrimary).toBe("Old Shared");
          expect(restoredMirror).toBe("Old Shared");

          const imMem = new XtworkImMemory(r6Dir);
          const roleNoteRes = yield* Effect.tryPromise(() =>
            XtworkImMcp.runImTool(
              { memory: imMem, leaders, home } as never,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                turnId: "turn-r6-role",
                context: {
                  source: "desktop",
                  leaderId: l1.id,
                  replyAudience: "local_only",
                  companionScope: "private",
                  triggerOrigin: "desktop_user",
                },
              } as never,
              "im__memory_write",
              { scope: "role", note: "forbidden-note", text: "Should fail" },
              new AbortController().signal,
            ),
          ).pipe(Effect.result);
          expect(roleNoteRes._tag).toBe("Failure");
          if (roleNoteRes._tag === "Failure") {
            expect(String(roleNoteRes.failure.cause)).toMatch(/Role memory does not support named notes/);
          }

          const item = yield* items.createItem({
            leaderId: l1.id,
            title: "Versioned Item",
            doneMeans: "Done",
          });
          yield* items.updateItem({
            leaderId: l1.id,
            itemId: item.item.id,
            expectedVersion: item.item.version,
            patch: { title: "Updated V2" },
            actorKind: "owner",
          });
          const runtimeStub = {
            leaders,
            items,
            inquiries,
            home,
          } as never;
          setActiveNavigatorControlPlaneRuntime(runtimeStub);
          try {
            const staleOffer = yield* runNavigatorTool(
              runtimeStub,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                triggerOrigin: "desktop_user",
                leaderId: l1.id,
              },
              "navigator__offer",
              {
                title: "Stale update offer",
                rationale: "Should fail on mismatched expectedVersion",
                actionType: "update_item",
                itemId: item.item.id,
                fields: { expectedVersion: 1, title: "Stale V1" },
              },
            );
            expect(staleOffer.isError).toBe(true);
            expect(JSON.stringify(staleOffer.content)).toMatch(/version conflict/i);
          } finally {
            setActiveNavigatorControlPlaneRuntime(undefined);
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );

      const syncPrimary = join(primaryMemDir, "sync-r6.md");
      const syncMirror = join(legacyNotesDir, "sync-r6.md");
      await writeFile(syncPrimary, "Crashed Primary Note", "utf8");
      await writeFile(syncMirror, "Stale Mirror Note", "utf8");
      const syncJournalFile = join(primaryMemDir, ".xtwork-sync-deadbeef12345678.json");
      await writeFile(
        syncJournalFile,
        JSON.stringify({
          target: syncPrimary,
          fallbackTarget: syncMirror,
          nextSha256: sha256Hex("Crashed Primary Note"),
          nextText: "Crashed Primary Note",
        }),
        "utf8",
      );
      await home.reconcilePendingMirrorSyncs(leaderId);
      expect(await readFile(syncMirror, "utf8")).toBe("Crashed Primary Note");
    } finally {
      await rm(r6Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-7 Slice 2 gaps: rejects missing home_write content, restores >64KiB rollback/migration, serializes & recovers role sync, deduplicates memory_guard by relativePath, preserves newer mirror markers, copies verified primary, preserves >64KiB im__memory_share, and rejects fractional expectedVersion & whitespace role note", async () => {
    const r7Dir = await realpath(await mkdtemp(join(tmpdir(), "xtwork-r7-s2-")));
    try {
      const home = new XtworkNavigatorHome(r7Dir);
      const leaderId = "leader-r7-s2";
      const legacyNotesDir = join(r7Dir, "leaders", leaderId, "private", "notes");
      await mkdir(legacyNotesDir, { recursive: true });
      const oversizedLegacy = "L".repeat(80_000);
      await writeFile(join(legacyNotesDir, "huge-legacy.md"), oversizedLegacy, "utf8");
      await home.ensureLeaderHome(leaderId);
      const migratedHuge = await home.readFile({
        leaderId,
        kind: "memory",
        scope: "private",
        name: "huge-legacy.md",
      });
      expect(migratedHuge.content.length).toBe(oversizedLegacy.length);

      const primaryMemDir = join(r7Dir, "leaders", leaderId, "private", "memory");
      if (process.platform !== "win32") {
        const bigPrimaryPath = join(primaryMemDir, "rollback-huge.md");
        const bigMirrorPath = join(legacyNotesDir, "rollback-huge.md");
        const big75k = "P".repeat(75_456);
        await writeFile(bigPrimaryPath, big75k, "utf8");
        await writeFile(bigMirrorPath, big75k, "utf8");
        await chmod(bigMirrorPath, 0o444);
        await chmod(legacyNotesDir, 0o555);
        try {
          await expect(
            home.writeMemoryChecked({
              leaderId,
              scope: "private",
              note: "rollback-huge.md",
              nextText: "short",
              bypassDegradationCheck: true,
            }),
          ).rejects.toThrow();
        } finally {
          await chmod(legacyNotesDir, 0o700);
          await chmod(bigMirrorPath, 0o600);
        }
        expect((await readFile(bigPrimaryPath, "utf8")).length).toBe(75_456);
      }

      const mem128kPath = join(r7Dir, "leaders", leaderId, "private", "MEMORY.md");
      const mem128k = "M".repeat(131_083);
      await writeFile(mem128kPath, "tiny", "utf8");
      const restoredBig = await home.restoreMemoryFiles({
        leaderId,
        scope: "private",
        expectedNextSha256: sha256Hex("tiny"),
        primaryExists: true,
        primaryContent: mem128k,
        fallbackExists: false,
        fallbackContent: null,
      });
      expect(restoredBig.restored).toBe(true);
      expect((await readFile(mem128kPath, "utf8")).length).toBe(131_083);

      const preservePrimary = join(primaryMemDir, "preserve-sync.md");
      const preserveMirror = join(legacyNotesDir, "preserve-sync.md");
      await writeFile(preservePrimary, "Newer-V3", "utf8");
      await writeFile(preserveMirror, "Older-V2", "utf8");
      const preserveSyncFile = join(
        primaryMemDir,
        `.xtwork-sync-${sha256Hex(process.platform === "darwin" || process.platform === "win32" ? preservePrimary.toLowerCase() : preservePrimary).slice(0, 16)}.json`,
      );
      await writeFile(
        preserveSyncFile,
        JSON.stringify({
          target: preservePrimary,
          fallbackTarget: preserveMirror,
          nextSha256: sha256Hex("Newer-V3"),
          nextText: "CORRUPT-TEXT-MUST-BE-IGNORED",
        }),
        "utf8",
      );
      await home.restoreMemoryFiles({
        leaderId,
        scope: "private",
        note: "preserve-sync.md",
        expectedNextSha256: sha256Hex("Old-Conflicted-V1"),
        primaryExists: true,
        primaryContent: "V0",
        fallbackExists: true,
        fallbackContent: "V0",
      });
      await home.reconcilePendingMirrorSyncs(leaderId);
      expect(await readFile(preserveMirror, "utf8")).toBe("Newer-V3");

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const l1 = yield* leaders.createLeader({
            id: leaderId,
            name: "R7 S2 Leader",
            role: "Original Role",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          yield* leaders.updateLeader(l1.id, { pinnedThreadId: `xtwork-leader-${l1.id}-main` });
          yield* Effect.promise(() =>
            syncLeaderSoulFilesAndDb({
              home,
              leaders,
              leaderId: l1.id,
              content: "Original Role",
            }),
          );

          const runtimeStub = { leaders, items, inquiries, home } as never;
          setActiveNavigatorControlPlaneRuntime(runtimeStub);
          try {
            const missingContent = yield* runNavigatorTool(
              runtimeStub,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                triggerOrigin: "desktop_user",
                leaderId: l1.id,
              },
              "navigator__home_write",
              { kind: "soul" },
            );
            expect(missingContent.isError).toBe(true);
            const afterMissing = yield* leaders.getLeader(l1.id);
            expect(afterMissing?.role).toBe("Original Role");

            const sharedBody = "# H1\n## H2\n### H3\n#### H4\n" + "Body line content ".repeat(10);
            yield* Effect.promise(() =>
              home.writeMemoryChecked({
                leaderId: l1.id,
                scope: "private",
                nextText: sharedBody,
                bypassDegradationCheck: true,
              }),
            );
            yield* Effect.promise(() =>
              home.writeMemoryChecked({
                leaderId: l1.id,
                scope: "private",
                note: "MEMORY.md",
                nextText: sharedBody,
                bypassDegradationCheck: true,
              }),
            );
            const g1 = yield* runNavigatorTool(
              runtimeStub,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                triggerOrigin: "desktop_user",
                leaderId: l1.id,
              },
              "navigator__home_write",
              { kind: "memory", content: "short" },
            );
            const g2 = yield* runNavigatorTool(
              runtimeStub,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                triggerOrigin: "desktop_user",
                leaderId: l1.id,
              },
              "navigator__home_write",
              { kind: "memory", name: "MEMORY.md", content: "short" },
            );
            const inq1 = (g1.structuredContent as { inquiryId?: string } | undefined)?.inquiryId;
            const inq2 = (g2.structuredContent as { inquiryId?: string } | undefined)?.inquiryId;
            expect(inq1).toBeTruthy();
            expect(inq2).toBeTruthy();
            expect(inq1).not.toBe(inq2);

            const versionedItem = yield* items.createItem({
              leaderId: l1.id,
              title: "Frac Version",
              doneMeans: "Done",
            });
            yield* items.updateItem({
              leaderId: l1.id,
              itemId: versionedItem.item.id,
              expectedVersion: versionedItem.item.version,
              patch: { title: "Frac V2" },
              actorKind: "owner",
            });
            const fracOffer = yield* runNavigatorTool(
              runtimeStub,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                triggerOrigin: "desktop_user",
                leaderId: l1.id,
              },
              "navigator__offer",
              {
                title: "Fractional version",
                rationale: "Must reject 1.6",
                actionType: "update_item",
                itemId: versionedItem.item.id,
                fields: { expectedVersion: 1.6, description: "" },
              },
            );
            expect(fracOffer.isError).toBe(true);
            expect(JSON.stringify(fracOffer.content)).toMatch(/version conflict/i);
          } finally {
            setActiveNavigatorControlPlaneRuntime(undefined);
          }

          const roleJournalPath = join(r7Dir, "leaders", l1.id, ".xtwork-role-sync.json");
          yield* Effect.promise(() =>
            writeFile(
              roleJournalPath,
              JSON.stringify({
                leaderId: l1.id,
                nextRole: "Crashed Uncommitted Role",
                prevSoulExists: true,
                prevSoulContent: "Original Role",
                prevRoleExists: true,
                prevRoleContent: "Original Role",
              }),
              "utf8",
            ),
          );
          yield* Effect.promise(() =>
            writeFile(join(r7Dir, "leaders", l1.id, "SOUL.md"), "Crashed Uncommitted Role", "utf8"),
          );
          yield* Effect.promise(() =>
            writeFile(join(r7Dir, "leaders", l1.id, "ROLE.md"), "Crashed Uncommitted Role", "utf8"),
          );
          const recRole = yield* Effect.promise(() =>
            reconcilePendingRoleSync({ home, leaders, leaderId: l1.id }),
          );
          expect(recRole.reconciled).toBe(true);
          expect(yield* Effect.promise(() => readFile(join(r7Dir, "leaders", l1.id, "SOUL.md"), "utf8"))).toBe(
            "Original Role",
          );
          expect(yield* Effect.promise(() => readFile(join(r7Dir, "leaders", l1.id, "ROLE.md"), "utf8"))).toBe(
            "Original Role",
          );

          const imMem = new XtworkImMemory(r7Dir);
          const wsRoleRes = yield* Effect.tryPromise(() =>
            XtworkImMcp.runImTool(
              { memory: imMem, leaders, home } as never,
              {
                threadId: `xtwork-leader-${l1.id}-main`,
                turnId: "turn-r7-ws",
                context: {
                  source: "desktop",
                  leaderId: l1.id,
                  replyAudience: "local_only",
                  companionScope: "private",
                  triggerOrigin: "desktop_user",
                },
              } as never,
              "im__memory_write",
              { scope: "role", note: "   ", text: "Should fail" },
              new AbortController().signal,
            ),
          ).pipe(Effect.result);
          expect(wsRoleRes._tag).toBe("Failure");

          yield* Effect.promise(() => writeFile(mem128kPath, mem128k, "utf8"));
          let capturedSnapshotLen = 0;
          const shareRes = yield* Effect.promise(() =>
            XtworkImMcp.runImTool(
              {
                memory: imMem,
                home,
                approvals: {
                  require: async (_exec: unknown, _tool: string, _details: unknown, _sig: AbortSignal, meta?: { readonly contentSnapshot?: string }) => {
                    capturedSnapshotLen = meta?.contentSnapshot?.length ?? 0;
                  },
                },
              } as never,
              {
                threadId: "xtwork-im-grp-r7",
                turnId: "turn-r7-share",
                context: {
                  source: "im",
                  leaderId: l1.id,
                  replyAudience: "group",
                  companionScope: "group:grp-r7",
                  chatId: "grp-r7",
                  triggerOrigin: "im_inbound",
                },
              } as never,
              "im__memory_share",
              {},
              new AbortController().signal,
            ),
          );
          expect(capturedSnapshotLen).toBe(131_083);
          const sharedNoteName = (shareRes as { note?: string }).note!;
          const sharedCopy = yield* Effect.promise(() =>
            imMem.read("group:grp-r7", sharedNoteName, l1.id),
          );
          expect(sharedCopy.length).toBe(131_083);
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r7Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-8 Slice 2 gaps: >64 KiB legacy ROLE migration & rollback without losing journal, >4 MiB role sync journal recovery, dual-file DB convergence, preserving unreadable/unparseable mirror journals, writeSharedSnapshot mirror rollback, explicit null snoozedUntil rejection, strict integer HTTP expectedVersion, and case-normalized memory_guard keys", async () => {
    const r8Dir = await mkdtemp(join(tmpdir(), "xtwork-r8-s2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const home = new XtworkNavigatorHome(r8Dir);
          const imMem = new XtworkImMemory(r8Dir);

          const lBig = yield* leaders.createLeader({
            id: "leader-r8-big",
            name: "Big Role Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          const bigLeaderDir = join(r8Dir, "leaders", lBig.id);
          yield* Effect.promise(() => mkdir(bigLeaderDir, { recursive: true }));
          const role80k = "R".repeat(80_000);
          yield* Effect.promise(() => writeFile(join(bigLeaderDir, "ROLE.md"), role80k, "utf8"));
          yield* Effect.promise(() => writeFile(join(bigLeaderDir, "CREW.md"), "# Crew OK", "utf8"));
          const crewRead = yield* Effect.promise(() => home.readFile({ leaderId: lBig.id, kind: "crew" }));
          expect(crewRead.content).toBe("# Crew OK");
          expect(yield* Effect.promise(() => readFile(join(bigLeaderDir, "SOUL.md"), "utf8"))).toBe(role80k);

          const failingLeaders: Pick<typeof leaders, "updateLeader"> = {
            updateLeader: () =>
              Effect.fail(imError("simulated db failure")) as unknown as ReturnType<typeof leaders.updateLeader>,
          };
          const failedSync = yield* Effect.promise(() =>
            syncLeaderSoulFilesAndDb({
              home,
              leaders: failingLeaders,
              leaderId: lBig.id,
              content: "# Smaller Next Role",
            }),
          );
          expect(failedSync.ok).toBe(false);
          expect(yield* Effect.promise(() => readFile(join(bigLeaderDir, "SOUL.md"), "utf8"))).toBe(role80k);
          expect(yield* Effect.promise(() => readFile(join(bigLeaderDir, "ROLE.md"), "utf8"))).toBe(role80k);

          if (process.platform !== "win32") {
            const lockedDirLeaders: Pick<typeof leaders, "updateLeader"> = {
              updateLeader: () =>
                Effect.promise(() => chmod(bigLeaderDir, 0o500)).pipe(
                  Effect.flatMap(() => Effect.fail(imError("simulated db failure with locked rollback"))),
                ) as unknown as ReturnType<typeof leaders.updateLeader>,
            };
            try {
              const failedRollbackSync = yield* Effect.promise(() =>
                syncLeaderSoulFilesAndDb({
                  home,
                  leaders: lockedDirLeaders,
                  leaderId: lBig.id,
                  content: "# Uncommitted While Locked",
                }),
              );
              expect(failedRollbackSync.ok).toBe(false);
              if (!failedRollbackSync.ok) {
                expect(failedRollbackSync.message).toContain("rollback failed");
              }
              expect(
                (yield* Effect.promise(() => lstat(join(bigLeaderDir, ".xtwork-role-sync.json")))).isFile(),
              ).toBe(true);
            } finally {
              yield* Effect.promise(() => chmod(bigLeaderDir, 0o700));
              yield* Effect.promise(() => rm(join(bigLeaderDir, ".xtwork-role-sync.json"), { force: true }));
            }
          }

          const lJournal = yield* leaders.createLeader({
            id: "leader-r8-journal",
            name: "Large Journal Leader",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          const largeOld = "A".repeat(2_200_000);
          yield* leaders.updateLeader(lJournal.id, { role: largeOld });
          const journalDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(lJournal.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );
          yield* Effect.promise(() => writeFile(join(journalDir, "SOUL.md"), "# Uncommitted", "utf8"));
          yield* Effect.promise(() => writeFile(join(journalDir, "ROLE.md"), "# Uncommitted", "utf8"));
          yield* Effect.promise(() =>
            writeFile(
              join(journalDir, ".xtwork-role-sync.json"),
              JSON.stringify({
                leaderId: lJournal.id,
                nextRole: "# Uncommitted",
                prevSoulExists: true,
                prevSoulContent: largeOld,
                prevRoleExists: true,
                prevRoleContent: largeOld,
              }),
              "utf8",
            ),
          );
          const recLarge = yield* Effect.promise(() =>
            reconcilePendingRoleSync({ home, leaders, leaderId: lJournal.id }),
          );
          expect(recLarge.reconciled).toBe(true);
          expect((yield* Effect.promise(() => readFile(join(journalDir, "SOUL.md"), "utf8"))).length).toBe(
            2_200_000,
          );

          yield* leaders.updateLeader(lJournal.id, { role: "# Authoritative DB" });
          yield* Effect.promise(() => writeFile(join(journalDir, "SOUL.md"), "# Stale Half", "utf8"));
          yield* Effect.promise(() => writeFile(join(journalDir, "ROLE.md"), "# Authoritative DB", "utf8"));
          yield* Effect.promise(() =>
            writeFile(
              join(journalDir, ".xtwork-role-sync.json"),
              JSON.stringify({
                leaderId: lJournal.id,
                nextRole: "# Failed Next",
                prevSoulExists: true,
                prevSoulContent: "# Stale Half",
                prevRoleExists: true,
                prevRoleContent: "# Authoritative DB",
              }),
              "utf8",
            ),
          );
          const recMismatch = yield* Effect.promise(() =>
            reconcilePendingRoleSync({ home, leaders, leaderId: lJournal.id }),
          );
          expect(recMismatch.reconciled).toBe(true);
          expect(yield* Effect.promise(() => readFile(join(journalDir, "SOUL.md"), "utf8"))).toBe(
            "# Authoritative DB",
          );
          expect(yield* Effect.promise(() => readFile(join(journalDir, "ROLE.md"), "utf8"))).toBe(
            "# Authoritative DB",
          );

          const privMemDir = join(journalDir, "private", "memory");
          const privNotesDir = join(journalDir, "private", "notes");
          yield* Effect.promise(() => mkdir(privMemDir, { recursive: true }));
          yield* Effect.promise(() => mkdir(privNotesDir, { recursive: true }));
          const primaryNote = join(privMemDir, "keep.md");
          const mirrorNote = join(privNotesDir, "keep.md");
          yield* Effect.promise(() => writeFile(primaryNote, "New Primary", "utf8"));
          yield* Effect.promise(() => writeFile(mirrorNote, "Old Mirror", "utf8"));
          const syncName = `.xtwork-sync-${sha256Hex(
            process.platform === "darwin" || process.platform === "win32"
              ? primaryNote.toLowerCase()
              : primaryNote,
          ).slice(0, 16)}.json`;
          const syncFile = join(privMemDir, syncName);
          yield* Effect.promise(() =>
            writeFile(
              syncFile,
              JSON.stringify({
                target: primaryNote,
                fallbackTarget: mirrorNote,
                nextSha256: sha256Hex("New Primary"),
              }),
              "utf8",
            ),
          );
          if (process.platform !== "win32") {
            yield* Effect.promise(() => chmod(syncFile, 0o000));
            try {
              yield* Effect.promise(() => home.reconcilePendingMirrorSyncs(lJournal.id));
              const stillThere = yield* Effect.promise(() => lstat(syncFile));
              expect(stillThere.isFile()).toBe(true);
            } finally {
              yield* Effect.promise(() => chmod(syncFile, 0o600));
            }
          }
          yield* Effect.promise(() => home.reconcilePendingMirrorSyncs(lJournal.id));
          expect(yield* Effect.promise(() => readFile(mirrorNote, "utf8"))).toBe("New Primary");

          const corruptSync = join(privMemDir, syncName);
          yield* Effect.promise(() => writeFile(corruptSync, "{broken-json", "utf8"));
          yield* Effect.promise(() =>
            home.restoreMemoryFiles({
              leaderId: lJournal.id,
              scope: "private",
              note: "keep.md",
              expectedNextSha256: sha256Hex("Other"),
              primaryExists: true,
              primaryContent: "Other",
              fallbackExists: true,
              fallbackContent: "Other",
            }),
          );
          expect((yield* Effect.promise(() => lstat(corruptSync))).isFile()).toBe(true);
          yield* Effect.promise(() => rm(corruptSync, { force: true }));

          if (process.platform !== "win32") {
            const grpNotesDir = join(r8Dir, "leaders", lJournal.id, "groups", "grp-r8-snap", "notes");
            yield* Effect.promise(() => mkdir(grpNotesDir, { recursive: true }));
            const snapHash = "abcdef1234567890";
            const snapMirror = join(grpNotesDir, "shared-abcdef123456.md");
            yield* Effect.promise(() => writeFile(snapMirror, "Old Mirror", "utf8"));
            yield* Effect.promise(() => chmod(grpNotesDir, 0o500));
            try {
              const snapFail = yield* Effect.tryPromise(() =>
                imMem.writeSharedSnapshot("group:grp-r8-snap", snapHash, "S".repeat(100_000), lJournal.id),
              ).pipe(Effect.result);
              expect(snapFail._tag).toBe("Failure");
              const readAfterRollback = yield* Effect.promise(() =>
                imMem.read("group:grp-r8-snap", "shared-abcdef123456.md", lJournal.id),
              );
              expect(readAfterRollback).toBe("Old Mirror");
            } finally {
              yield* Effect.promise(() => chmod(grpNotesDir, 0o700));
            }
          }

          const createdItem = yield* items.createItem({
            leaderId: lJournal.id,
            title: "Snooze Null Check",
            doneMeans: "Clear check",
            status: "snoozed",
            snoozedUntil: Date.now() + 60_000,
          });
          const clearNullRes = yield* items.updateItem({
            itemId: createdItem.item.id,
            leaderId: lJournal.id,
            expectedVersion: createdItem.item.version,
            patch: { snoozedUntil: null },
            actorKind: "owner",
          });
          expect(clearNullRes.ok).toBe(false);
          if (!clearNullRes.ok) {
            expect(clearNullRes.code).toBe("invalid_snooze_until");
          }

          if (process.platform === "darwin" || process.platform === "win32") {
            expect(normalizeMemoryGuardPathKey("private/memory/Work.md")).toBe(
              normalizeMemoryGuardPathKey("private/memory/work.md"),
            );
          }

          const imAppLayer = Layer.mergeAll(xtworkImRoute, HttpPlatform.layer, Etag.layerWeak).pipe(
            Layer.provideMerge(
              Layer.succeed(XtworkIm, {
                leaders,
                items,
                inquiries,
                home,
                memory: imMem,
              } as never),
            ),
            Layer.provideMerge(makeDesktopAuthLayer()),
            Layer.provideMerge(NodeServices.layer),
          );
          const imHttpLayer = HttpRouter.toWebHandler(imAppLayer as never);
          try {
            const fracUpdate = yield* Effect.promise(() =>
              imHttpLayer.handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${lJournal.id}/items/${createdItem.item.id}/update`, {
                  method: "POST",
                  headers: { Authorization: "Bearer test-token", "content-type": "application/json" },
                  body: JSON.stringify({ expectedVersion: 1.2, title: "Fractional" }),
                }),
              ),
            );
            expect(fracUpdate.status).toBe(400);
            const fracSnooze = yield* Effect.promise(() =>
              imHttpLayer.handler(
                new Request(`http://localhost/api/xtwork/im/leaders/${lJournal.id}/items/${createdItem.item.id}/snooze`, {
                  method: "POST",
                  headers: { Authorization: "Bearer test-token", "content-type": "application/json" },
                  body: JSON.stringify({ expectedVersion: 1.6, snoozedUntil: Date.now() + 120_000 }),
                }),
              ),
            );
            expect(fracSnooze.status).toBe(400);
          } finally {
            yield* Effect.promise(() => imHttpLayer.dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r8Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-9 Slice 2 gaps: second save preserves original role-sync baseline, escaped >16 MiB role-sync journal recovers, fresh DB converges to canonical SOUL.md and skips backfill on unreadable journal, writeSharedSnapshot rolls back on mirror ENOENT, mixed-case memory_guard deduplicates, and offer update_item returns 400 on invalid expectedVersion", async () => {
    const r9Dir = await mkdtemp(join(tmpdir(), "xtwork-r9-s2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const items = yield* makeNavigatorItemsStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const home = new XtworkNavigatorHome(r9Dir);
          const imMem = new XtworkImMemory(r9Dir);

          const lChain = yield* leaders.createLeader({
            id: "leader-r9-chain",
            name: "Chain Rollback Leader",
            role: "# Original Committed Role",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          const chainDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(lChain.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );
          yield* Effect.promise(() => writeFile(join(chainDir, "SOUL.md"), "# Original Committed Role", "utf8"));
          yield* Effect.promise(() => writeFile(join(chainDir, "ROLE.md"), "# Original Committed Role", "utf8"));

          if (process.platform !== "win32") {
            const lockFailLeaders: Pick<typeof leaders, "updateLeader" | "getLeader"> = {
              getLeader: (id) => leaders.getLeader(id),
              updateLeader: () =>
                Effect.promise(() => chmod(chainDir, 0o500)).pipe(
                  Effect.flatMap(() => Effect.fail(imError("db fail 1"))),
                ) as unknown as ReturnType<typeof leaders.updateLeader>,
            };
            const fail1 = yield* Effect.promise(() =>
              syncLeaderSoulFilesAndDb({
                home,
                leaders: lockFailLeaders,
                leaderId: lChain.id,
                content: "# Uncommitted Save 1",
              }),
            );
            expect(fail1.ok).toBe(false);
            yield* Effect.promise(() => chmod(chainDir, 0o700));
            expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(lChain.id))).toBe(true);

            const fail2Leaders: Pick<typeof leaders, "updateLeader" | "getLeader"> = {
              getLeader: (id) => leaders.getLeader(id),
              updateLeader: () =>
                Effect.fail(imError("db fail 2")) as unknown as ReturnType<typeof leaders.updateLeader>,
            };
            const fail2 = yield* Effect.promise(() =>
              syncLeaderSoulFilesAndDb({
                home,
                leaders: fail2Leaders,
                leaderId: lChain.id,
                content: "# Uncommitted Save 2",
              }),
            );
            expect(fail2.ok).toBe(false);
            expect(yield* Effect.promise(() => readFile(join(chainDir, "SOUL.md"), "utf8"))).toBe("# Original Committed Role");
            expect(yield* Effect.promise(() => readFile(join(chainDir, "ROLE.md"), "utf8"))).toBe("# Original Committed Role");
          }

          if (process.platform !== "win32") {
            const lBigEsc = yield* leaders.createLeader({
              id: "leader-r9-esc",
              name: "Escaped Big Journal Leader",
              awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
              capabilityTier: "propose",
            });
            const escContent = '"'.repeat(4_194_304);
            yield* leaders.updateLeader(lBigEsc.id, { role: escContent });
            const escDir = yield* Effect.promise(() =>
              home.ensureLeaderHome(lBigEsc.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
            );
            yield* Effect.promise(() => writeFile(join(escDir, "SOUL.md"), escContent, "utf8"));
            yield* Effect.promise(() => writeFile(join(escDir, "ROLE.md"), escContent, "utf8"));
            const escFail = yield* Effect.promise(() =>
              syncLeaderSoulFilesAndDb({
                home,
                leaders: {
                  getLeader: (id) => leaders.getLeader(id),
                  updateLeader: () =>
                    Effect.promise(() => chmod(escDir, 0o500)).pipe(
                      Effect.flatMap(() => Effect.fail(imError("esc db fail"))),
                    ) as unknown as ReturnType<typeof leaders.updateLeader>,
                },
                leaderId: lBigEsc.id,
                content: "# Small Next",
              }),
            );
            expect(escFail.ok).toBe(false);
            yield* Effect.promise(() => chmod(escDir, 0o700));
            const escStat = yield* Effect.promise(() => lstat(join(escDir, ".xtwork-role-sync.json")));
            expect(escStat.size).toBeGreaterThan(16 * 1024 * 1024);
            const recEsc = yield* Effect.promise(() =>
              reconcilePendingRoleSync({ home, leaders, leaderId: lBigEsc.id }),
            );
            expect(recEsc.reconciled).toBe(true);
            expect(yield* Effect.promise(() => readFile(join(escDir, "SOUL.md"), "utf8"))).toBe(escContent);
          }

          const snapDir = join(r9Dir, "leaders", lChain.id, "groups", "grp-r9-enoent", "notes");
          yield* Effect.promise(() => mkdir(snapDir, { recursive: true }));
          const snapMirrorPath = join(snapDir, "shared-112233445566.md");
          yield* Effect.promise(() => writeFile(snapMirrorPath, "Old Mirror Content", "utf8"));
          const origAtomicWrite = (imMem as unknown as { atomicWrite: (p: string, c: string) => Promise<void> }).atomicWrite.bind(imMem);
          let writeIdx = 0;
          (imMem as unknown as { atomicWrite: (p: string, c: string) => Promise<void> }).atomicWrite = async (
            p: string,
            c: string,
          ) => {
            writeIdx += 1;
            if (writeIdx === 2) {
              const err = Object.assign(new Error("simulated ENOENT on mirror write"), { code: "ENOENT" });
              throw err;
            }
            return origAtomicWrite(p, c);
          };
          const enoentSnapRes = yield* Effect.tryPromise(() =>
            imMem.writeSharedSnapshot("group:grp-r9-enoent", "1122334455667788", "New Content", lChain.id),
          ).pipe(Effect.result);
          (imMem as unknown as { atomicWrite: (p: string, c: string) => Promise<void> }).atomicWrite = origAtomicWrite;
          expect(enoentSnapRes._tag).toBe("Failure");
          expect(
            yield* Effect.promise(() => imMem.read("group:grp-r9-enoent", "shared-112233445566.md", lChain.id)),
          ).toBe("Old Mirror Content");

          if (process.platform === "darwin" || process.platform === "win32") {
            const preUpgradeInq = yield* inquiries.createInquiry({
              leaderId: lChain.id,
              threadId: "xtwork-leader-r9-chain",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/MEMORY.md",
              summary: "Pre-upgrade mixed-case key",
              payload: {
                relativePath: "private/MEMORY.md",
                previousSha256: "shaA",
                nextSha256: "shaB",
                proposedText: "x",
              },
              idempotencyKey: `memory_guard:${lChain.id}:private/MEMORY.md:shaA:shaB`,
            });
            const retryInq = yield* inquiries.createInquiry({
              leaderId: lChain.id,
              threadId: "xtwork-leader-r9-chain",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/MEMORY.md",
              summary: "Normalized lowercase key",
              payload: {
                relativePath: "private/MEMORY.md",
                previousSha256: "shaA",
                nextSha256: "shaB",
                proposedText: "x",
              },
              idempotencyKey: `memory_guard:${lChain.id}:${normalizeMemoryGuardPathKey("private/MEMORY.md")}:shaA:shaB`,
            });
            expect(retryInq.id).toBe(preUpgradeInq.id);
          }

          const offerItem = yield* items.createItem({
            leaderId: lChain.id,
            title: "Offer Version Validation Item",
            doneMeans: "Check 400",
          });
          const badOfferInq = yield* inquiries.createInquiry({
            leaderId: lChain.id,
            threadId: "xtwork-leader-r9-chain",
            kind: "offer",
            title: "Fractional Offer Version",
            summary: "Bad version",
            payload: {
              actionType: "update_item",
              rationale: "Test invalid expectedVersion HTTP 400",
              fields: {
                itemId: offerItem.item.id,
                title: "Should Fail 400",
                expectedVersion: 1.5,
              },
            },
            itemId: offerItem.item.id,
          });
          const imAppLayer = Layer.mergeAll(xtworkImRoute, HttpPlatform.layer, Etag.layerWeak).pipe(
            Layer.provideMerge(
              Layer.succeed(XtworkIm, {
                leaders,
                items,
                inquiries,
                home,
                memory: imMem,
              } as never),
            ),
            Layer.provideMerge(makeDesktopAuthLayer()),
            Layer.provideMerge(NodeServices.layer),
          );
          const imHttpLayer = HttpRouter.toWebHandler(imAppLayer as never);
          try {
            const badOfferRes = yield* Effect.promise(() =>
              imHttpLayer.handler(
                new Request(
                  `http://localhost/api/xtwork/im/leaders/${lChain.id}/inquiries/${badOfferInq.id}/decide`,
                  {
                    method: "POST",
                    headers: { Authorization: "Bearer test-token", "content-type": "application/json" },
                    body: JSON.stringify({
                      decision: "accepted",
                      expectedPayloadHash: badOfferInq.payloadHash,
                    }),
                  },
                ),
              ),
            );
            expect(badOfferRes.status).toBe(400);
          } finally {
            yield* Effect.promise(() => imHttpLayer.dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r9Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-10 Slice 2 gaps: crashed first-import journal restores legacy SOUL.md and converges on restart, malformed role-sync journal is retained and blocks backfill, and non-ASCII Unicode memory_guard keys deduplicate across case and NFC/NFD", async () => {
    const r10Dir = await mkdtemp(join(tmpdir(), "xtwork-r10-s2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const home = new XtworkNavigatorHome(r10Dir);

          const defLeader = yield* leaders.ensureDefaultLeader();
          expect(defLeader.role).toBe("");
          const defDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(defLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );
          const legacySoul = "# Legacy Soul Content To Preserve";
          const legacyRole = "# Legacy Role Previous Mirror";
          yield* Effect.promise(() => writeFile(join(defDir, "SOUL.md"), legacySoul, "utf8"));
          yield* Effect.promise(() => writeFile(join(defDir, "ROLE.md"), legacyRole, "utf8"));

          if (process.platform !== "win32") {
            const crashOnImportLeaders: Pick<typeof leaders, "updateLeader" | "getLeader"> = {
              getLeader: (id) => leaders.getLeader(id),
              updateLeader: () =>
                Effect.promise(() => chmod(defDir, 0o500)).pipe(
                  Effect.flatMap(() => Effect.fail(imError("simulated crash before db commit"))),
                ) as unknown as ReturnType<typeof leaders.updateLeader>,
            };
            const importFail = yield* Effect.promise(() =>
              syncLeaderSoulFilesAndDb({
                home,
                leaders: crashOnImportLeaders,
                leaderId: defLeader.id,
                content: legacySoul,
                mode: "import",
              }),
            );
            expect(importFail.ok).toBe(false);
            yield* Effect.promise(() => chmod(defDir, 0o700));
            expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(defLeader.id))).toBe(true);
            expect((yield* leaders.getLeader(defLeader.id))?.role).toBe("");
          }

          yield* reconcileAndBootstrapLeaderRoles({ home, leaders });
          expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(defLeader.id))).toBe(false);
          expect((yield* leaders.getLeader(defLeader.id))?.role).toBe(legacySoul);
          expect(yield* Effect.promise(() => readFile(join(defDir, "SOUL.md"), "utf8"))).toBe(legacySoul);
          expect(yield* Effect.promise(() => readFile(join(defDir, "ROLE.md"), "utf8"))).toBe(legacySoul);

          const corruptLeader = yield* leaders.createLeader({
            id: "leader-r10-corrupt",
            name: "Corrupt Journal Leader",
            role: "",
            awarenessScope: { kind: "projects", projectIds: ["proj-1"] },
            capabilityTier: "propose",
          });
          const corruptDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(corruptLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );
          yield* Effect.promise(() => writeFile(join(corruptDir, "SOUL.md"), "# Uncommitted Draft", "utf8"));
          yield* Effect.promise(() => writeFile(join(corruptDir, ".xtwork-role-sync.json"), "{corrupt-json", "utf8"));

          const directCorrupt = yield* Effect.tryPromise(() =>
            reconcilePendingRoleSync({ home, leaders, leaderId: corruptLeader.id }),
          ).pipe(Effect.result);
          expect(directCorrupt._tag).toBe("Failure");
          expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(corruptLeader.id))).toBe(true);

          yield* reconcileAndBootstrapLeaderRoles({ home, leaders });
          expect((yield* leaders.getLeader(corruptLeader.id))?.role).toBe("");
          expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(corruptLeader.id))).toBe(true);

          if (process.platform === "darwin" || process.platform === "win32") {
            const nfcUpper = "private/RÉSUMÉ.md";
            const nfcLower = "private/résumé.md";
            const nfdLower = "private/re\u0301sume\u0301.md";
            expect(normalizeMemoryGuardPathKey(nfcUpper)).toBe(normalizeMemoryGuardPathKey(nfcLower));
            const aliasPath = process.platform === "darwin" ? nfdLower : nfcLower;
            if (process.platform === "darwin") {
              expect(normalizeMemoryGuardPathKey(nfcUpper)).toBe(normalizeMemoryGuardPathKey(nfdLower));
            } else {
              expect(normalizeMemoryGuardPathKey(nfcUpper)).not.toBe(normalizeMemoryGuardPathKey(nfdLower));
            }
            const firstUni = yield* inquiries.createInquiry({
              leaderId: defLeader.id,
              threadId: "xtwork-leader-r10-uni",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/RÉSUMÉ.md",
              summary: "Pre-upgrade Unicode upper key",
              payload: {
                relativePath: nfcUpper,
                previousSha256: "shaU1",
                nextSha256: "shaU2",
                proposedText: "u",
              },
              idempotencyKey: `memory_guard:${defLeader.id}:${nfcUpper}:shaU1:shaU2`,
            });
            const secondUni = yield* inquiries.createInquiry({
              leaderId: defLeader.id,
              threadId: "xtwork-leader-r10-uni",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/résumé.md",
              summary: "Normalized Unicode key",
              payload: {
                relativePath: aliasPath,
                previousSha256: "shaU1",
                nextSha256: "shaU2",
                proposedText: "u",
              },
              idempotencyKey: `memory_guard:${defLeader.id}:${normalizeMemoryGuardPathKey(aliasPath)}:shaU1:shaU2`,
            });
            expect(secondUni.id).toBe(firstUni.id);
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r10Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-11 Slice 2 gaps: real startup first-import crash writes mode=import and recovers, legacy mode-less import journal recovers on empty DB, structurally corrupt journal on default leader blocks backfill, >64KiB first import uses journal, NFD markdown names validate, darwin folds Greek sigma aliases, and linux keeps NFC/NFD distinct", async () => {
    const r11Dir = await mkdtemp(join(tmpdir(), "xtwork-r11-s2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const inquiries = yield* makeNavigatorInquiriesStore();
          const home = new XtworkNavigatorHome(r11Dir);

          const defLeader = yield* leaders.ensureDefaultLeader();
          const defDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(defLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );
          const realImportSoul = "# Real Startup Import Soul";
          const realImportOldRole = "# Real Startup Old Role Mirror";
          yield* Effect.promise(() => writeFile(join(defDir, "SOUL.md"), realImportSoul, "utf8"));
          yield* Effect.promise(() => writeFile(join(defDir, "ROLE.md"), realImportOldRole, "utf8"));

          if (process.platform !== "win32") {
            const crashingStartupLeaders: typeof leaders = {
              ...leaders,
              updateLeader: () =>
                Effect.promise(() => chmod(defDir, 0o500)).pipe(
                  Effect.flatMap(() => Effect.fail(imError("simulated startup crash before db commit"))),
                ) as unknown as ReturnType<typeof leaders.updateLeader>,
            };
            yield* reconcileAndBootstrapLeaderRoles({ home, leaders: crashingStartupLeaders });
            yield* Effect.promise(() => chmod(defDir, 0o700));
            expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(defLeader.id))).toBe(true);
            const writtenJournalRaw = yield* Effect.promise(() =>
              readFile(join(defDir, ".xtwork-role-sync.json"), "utf8"),
            );
            expect((JSON.parse(writtenJournalRaw) as { readonly mode?: string }).mode).toBe("import");
            expect((yield* leaders.getLeader(defLeader.id))?.role).toBe("");
          }

          yield* reconcileAndBootstrapLeaderRoles({ home, leaders });
          expect(yield* Effect.promise(() => home.hasPendingRoleSyncJournal(defLeader.id))).toBe(false);
          expect((yield* leaders.getLeader(defLeader.id))?.role).toBe(realImportSoul);
          expect(yield* Effect.promise(() => readFile(join(defDir, "SOUL.md"), "utf8"))).toBe(realImportSoul);
          expect(yield* Effect.promise(() => readFile(join(defDir, "ROLE.md"), "utf8"))).toBe(realImportSoul);

          const r11LegacyDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "xtwork-r11-s2-legacy-")));
          try {
            const legacyHome = new XtworkNavigatorHome(r11LegacyDir);
            const legacyLeaders = yield* makeLeaderStore();
            const legacyDef = yield* legacyLeaders.ensureDefaultLeader();
            yield* legacyLeaders.updateLeader(legacyDef.id, { role: "" });
            const legacyDefDir = yield* Effect.promise(() =>
              legacyHome.ensureLeaderHome(legacyDef.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
            );
            const legacyText = "# Upgraded 7a8d8d0 Import Soul";
            yield* Effect.promise(() => writeFile(join(legacyDefDir, "SOUL.md"), legacyText, "utf8"));
            yield* Effect.promise(() => writeFile(join(legacyDefDir, "ROLE.md"), legacyText, "utf8"));
            yield* Effect.promise(() =>
              writeFile(
                join(legacyDefDir, ".xtwork-role-sync.json"),
                JSON.stringify({
                  leaderId: legacyDef.id,
                  nextRole: legacyText,
                  prevSoulExists: true,
                  prevSoulContent: legacyText,
                  prevRoleExists: true,
                  prevRoleContent: "# Old Mirror",
                }),
                "utf8",
              ),
            );
            yield* reconcileAndBootstrapLeaderRoles({ home: legacyHome, leaders: legacyLeaders });
            expect((yield* legacyLeaders.getLeader(legacyDef.id))?.role).toBe(legacyText);
            expect(yield* Effect.promise(() => readFile(join(legacyDefDir, "SOUL.md"), "utf8"))).toBe(legacyText);
            expect(yield* Effect.promise(() => readFile(join(legacyDefDir, "ROLE.md"), "utf8"))).toBe(legacyText);
          } finally {
            yield* Effect.promise(() => rm(r11LegacyDir, { recursive: true, force: true }));
          }

          const r11CorruptDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "xtwork-r11-s2-corrupt-")));
          try {
            const corruptHome = new XtworkNavigatorHome(r11CorruptDir);
            yield* leaders.updateLeader(defLeader.id, { role: "" });
            const corruptDefDir = yield* Effect.promise(() =>
              corruptHome.ensureLeaderHome(defLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
            );
            yield* Effect.promise(() => writeFile(join(corruptDefDir, "SOUL.md"), "# Keep Untouched Soul", "utf8"));
            yield* Effect.promise(() => writeFile(join(corruptDefDir, "ROLE.md"), "# Keep Untouched Role", "utf8"));
            yield* Effect.promise(() =>
              writeFile(
                join(corruptDefDir, ".xtwork-role-sync.json"),
                JSON.stringify({
                  leaderId: defLeader.id,
                  nextRole: "# Keep Untouched Soul",
                  mode: "import",
                  prevSoulExists: true,
                  prevSoulContent: null,
                  prevRoleExists: true,
                  prevRoleContent: null,
                }),
                "utf8",
              ),
            );
            const structErr = yield* Effect.tryPromise(() =>
              reconcilePendingRoleSync({ home: corruptHome, leaders, leaderId: defLeader.id }),
            ).pipe(Effect.result);
            expect(structErr._tag).toBe("Failure");
            expect(yield* Effect.promise(() => corruptHome.hasPendingRoleSyncJournal(defLeader.id))).toBe(true);
            yield* reconcileAndBootstrapLeaderRoles({ home: corruptHome, leaders });
            expect((yield* leaders.getLeader(defLeader.id))?.role).toBe("");
            expect(yield* Effect.promise(() => readFile(join(corruptDefDir, "SOUL.md"), "utf8"))).toBe("# Keep Untouched Soul");
            expect(yield* Effect.promise(() => readFile(join(corruptDefDir, "ROLE.md"), "utf8"))).toBe("# Keep Untouched Role");
            expect(yield* Effect.promise(() => corruptHome.hasPendingRoleSyncJournal(defLeader.id))).toBe(true);
          } finally {
            yield* Effect.promise(() => rm(r11CorruptDir, { recursive: true, force: true }));
          }

          const r11BigDir = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "xtwork-r11-s2-big-")));
          try {
            const bigHome = new XtworkNavigatorHome(r11BigDir);
            yield* leaders.updateLeader(defLeader.id, { role: "" });
            const bigDefDir = yield* Effect.promise(() =>
              bigHome.ensureLeaderHome(defLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
            );
            const oversizedSoul = `# Big\n${"x".repeat(65_537)}`;
            const oldMirrorRole = "# Previous Mirror Before Big Import";
            yield* Effect.promise(() => writeFile(join(bigDefDir, "SOUL.md"), oversizedSoul, "utf8"));
            yield* Effect.promise(() => writeFile(join(bigDefDir, "ROLE.md"), oldMirrorRole, "utf8"));
            const failBigLeaders: typeof leaders = {
              ...leaders,
              updateLeader: () =>
                Effect.fail(imError("db fail on oversized import")) as unknown as ReturnType<
                  typeof leaders.updateLeader
                >,
            };
            yield* reconcileAndBootstrapLeaderRoles({ home: bigHome, leaders: failBigLeaders });
            expect((yield* leaders.getLeader(defLeader.id))?.role).toBe("");
            expect(yield* Effect.promise(() => readFile(join(bigDefDir, "ROLE.md"), "utf8"))).toBe(oldMirrorRole);
            yield* reconcileAndBootstrapLeaderRoles({ home: bigHome, leaders });
            expect((yield* leaders.getLeader(defLeader.id))?.role).toBe(oversizedSoul);
            expect(yield* Effect.promise(() => readFile(join(bigDefDir, "ROLE.md"), "utf8"))).toBe(oversizedSoul);
          } finally {
            yield* Effect.promise(() => rm(r11BigDir, { recursive: true, force: true }));
          }

          const nfdWriteRes = yield* Effect.promise(() =>
            home.writeMemoryChecked({
              leaderId: defLeader.id,
              scope: "private",
              note: "re\u0301sume\u0301.md",
              nextText: "# NFD Note\nLine 1\n",
            }),
          );
          expect(nfdWriteRes.status).toBe("written");
          if (nfdWriteRes.status === "written") {
            expect(nfdWriteRes.relativePath).toContain(".md");
          }

          expect(normalizeMemoryGuardPathKey("private/가.md", "linux")).not.toBe(
            normalizeMemoryGuardPathKey("private/가.md", "linux"),
          );
          expect(normalizeMemoryGuardPathKey("private/Σ.md", "darwin")).toBe(
            normalizeMemoryGuardPathKey("private/ς.md", "darwin"),
          );
          expect(normalizeMemoryGuardPathKey("private/ß.md", "darwin")).toBe(
            normalizeMemoryGuardPathKey("private/ẞ.md", "darwin"),
          );
          expect(normalizeMemoryGuardPathKey("private/ß.md", "darwin")).not.toBe(
            normalizeMemoryGuardPathKey("private/ss.md", "darwin"),
          );

          if (process.platform === "darwin") {
            const sig1 = yield* inquiries.createInquiry({
              leaderId: defLeader.id,
              threadId: "xtwork-leader-r11-sig",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/Σ.md",
              summary: "Sigma upper",
              payload: {
                relativePath: "private/Σ.md",
                previousSha256: "sigA",
                nextSha256: "sigB",
                proposedText: "s",
              },
              idempotencyKey: `memory_guard:${defLeader.id}:private/Σ.md:sigA:sigB`,
            });
            const sig2 = yield* inquiries.createInquiry({
              leaderId: defLeader.id,
              threadId: "xtwork-leader-r11-sig",
              kind: "memory_guard",
              title: "Confirm memory rewrite: private/ς.md",
              summary: "Sigma final",
              payload: {
                relativePath: "private/ς.md",
                previousSha256: "sigA",
                nextSha256: "sigB",
                proposedText: "s",
              },
              idempotencyKey: `memory_guard:${defLeader.id}:private/ς.md:sigA:sigB`,
            });
            expect(sig2.id).toBe(sig1.id);
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r11Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-12 Slice 2 gaps: NFD mirror sync journals reconcile instead of being discarded, XtworkImMemory accepts NFD note names, and win32 ordinal uppercase preserves I-dot/NFC-NFD separation", async () => {
    const r12Dir = await mkdtemp(join(tmpdir(), "xtwork-r12-s2-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const defLeader = yield* leaders.ensureDefaultLeader();
          const home = new XtworkNavigatorHome(r12Dir);
          const leaderDir = yield* Effect.promise(() =>
            home.ensureLeaderHome(defLeader.id, { skipLegacyMigration: true, skipMirrorReconcile: true }),
          );

          const nfdName = "re\u0301sume\u0301.md";
          expect(isValidMarkdownName(nfdName)).toBe(true);
          expect(isValidMarkdownName("../evil.md")).toBe(false);

          const memDir = join(leaderDir, "private", "memory");
          const notesDir = join(leaderDir, "private", "notes");
          yield* Effect.promise(() => mkdir(memDir, { recursive: true, mode: 0o700 }));
          yield* Effect.promise(() => mkdir(notesDir, { recursive: true, mode: 0o700 }));

          const primaryPath = join(memDir, nfdName);
          const mirrorPath = join(notesDir, nfdName);
          const updatedPrimary = "# NFD Synced Body\nRecovered cleanly.\n";
          yield* Effect.promise(() => writeFile(primaryPath, updatedPrimary, "utf8"));
          yield* Effect.promise(() => writeFile(mirrorPath, "# Stale Mirror\n", "utf8"));
          const syncJournalPath = join(memDir, ".xtwork-sync-0123456789abcdef.json");
          yield* Effect.promise(() =>
            writeFile(
              syncJournalPath,
              JSON.stringify({
                target: primaryPath,
                fallbackTarget: mirrorPath,
                nextSha256: sha256Hex(updatedPrimary),
              }),
              "utf8",
            ),
          );

          yield* Effect.promise(() => home.reconcilePendingMirrorSyncs(defLeader.id));
          expect(yield* Effect.promise(() => readFile(mirrorPath, "utf8"))).toBe(updatedPrimary);
          const journalStillExists = yield* Effect.promise(() =>
            lstat(syncJournalPath)
              .then(() => true)
              .catch(() => false),
          );
          expect(journalStillExists).toBe(false);

          const legacyMemory = new XtworkImMemory(r12Dir);
          yield* Effect.promise(() =>
            legacyMemory.write("private", "# NFD Legacy Memory\n", nfdName, defLeader.id),
          );
          expect(
            yield* Effect.promise(() => legacyMemory.read("private", nfdName, defLeader.id)),
          ).toBe("# NFD Legacy Memory\n");

          expect(normalizeMemoryGuardPathKey("private/İ.md", "win32")).not.toBe(
            normalizeMemoryGuardPathKey("private/I\u0307.md", "win32"),
          );
          expect(
            normalizeMemoryGuardInquiryKey("memory_guard:l:private/İ.md:a:b", "win32"),
          ).not.toBe(
            normalizeMemoryGuardInquiryKey("memory_guard:l:private/I\u0307.md:a:b", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/RÉSUMÉ.md", "win32")).toBe(
            normalizeMemoryGuardPathKey("private/résumé.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/RÉSUMÉ.md", "win32")).not.toBe(
            normalizeMemoryGuardPathKey("private/re\u0301sume\u0301.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/ß.md", "win32")).not.toBe(
            normalizeMemoryGuardPathKey("private/ss.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/Σ.md", "win32")).not.toBe(
            normalizeMemoryGuardPathKey("private/ς.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/Σ.md", "win32")).toBe(
            normalizeMemoryGuardPathKey("private/σ.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/ᾀ.md", "win32")).toBe(
            normalizeMemoryGuardPathKey("private/ᾈ.md", "win32"),
          );
          expect(normalizeMemoryGuardPathKey("private/İ.md", "darwin")).toBe(
            normalizeMemoryGuardPathKey("private/I\u0307.md", "darwin"),
          );
          expect(normalizeMemoryGuardPathKey("private/RÉSUMÉ.md", "darwin")).toBe(
            normalizeMemoryGuardPathKey("private/re\u0301sume\u0301.md", "darwin"),
          );

          const devanagariQaName = "\u0958.md";
          expect(isValidMarkdownName(devanagariQaName)).toBe(true);
          expect(isValidMarkdownName("\u0301leading-mark.md")).toBe(false);
          yield* Effect.promise(() =>
            legacyMemory.write("private", "# Devanagari Qa Note\n", devanagariQaName, defLeader.id),
          );
          expect(
            yield* Effect.promise(() => legacyMemory.read("private", devanagariQaName, defLeader.id)),
          ).toBe("# Devanagari Qa Note\n");

          const sql = yield* SqlClient.SqlClient;
          const winInquiries = yield* makeNavigatorInquiriesStore({ platform: "win32" });
          const nowWin = Date.now();
          yield* sql`
            INSERT INTO xtwork_navigator_inquiries (
              id, leader_id, thread_id, run_id, kind, status, title, summary,
              payload_json, payload_hash, result_json, idempotency_key, item_id,
              created_at, updated_at, decided_at
            ) VALUES (
              'inq-r13-win-idot', ${defLeader.id}, 'xtwork-leader-r13-win', NULL,
              'memory_guard', 'pending', 'Confirm İ.md', 'Legacy folded key',
              ${JSON.stringify({
                scope: "private",
                note: "İ.md",
                relativePath: "private/memory/İ.md",
                previousSha256: "shaWin1",
                nextSha256: "shaWin2",
                proposedText: "new-idot",
              })},
              'hash-r13-idot', NULL,
              ${`memory_guard:${defLeader.id}:private/memory/i\u0307.md:shaWin1:shaWin2`},
              NULL, ${nowWin}, ${nowWin}, NULL
            )
          `;
          const winInquiriesAfterUpgrade = yield* makeNavigatorInquiriesStore({ platform: "win32" });
          const decomposedCard = yield* winInquiriesAfterUpgrade.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm İ.md",
            summary: "Decomposed I+dot should not reuse İ.md card",
            payload: {
              scope: "private",
              note: "I\u0307.md",
              relativePath: "private/memory/I\u0307.md",
              previousSha256: "shaWin1",
              nextSha256: "shaWin2",
              proposedText: "new-decomposed",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:${normalizeMemoryGuardPathKey("private/memory/I\u0307.md", "win32")}:shaWin1:shaWin2`,
          });
          expect(decomposedCard.id).not.toBe("inq-r13-win-idot");
          expect((decomposedCard.payload as { readonly relativePath: string }).relativePath).toBe(
            "private/memory/I\u0307.md",
          );
          const sameIdotCard = yield* winInquiriesAfterUpgrade.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm İ.md again",
            summary: "Same İ.md should match upgraded card",
            payload: {
              scope: "private",
              note: "İ.md",
              relativePath: "private/memory/İ.md",
              previousSha256: "shaWin1",
              nextSha256: "shaWin2",
              proposedText: "new-idot",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:${normalizeMemoryGuardPathKey("private/memory/İ.md", "win32")}:shaWin1:shaWin2`,
          });
          expect(sameIdotCard.id).toBe("inq-r13-win-idot");

          const greekBase = yield* winInquiries.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm ᾀ.md",
            summary: "Greek small alpha ypogegrammeni",
            payload: {
              scope: "private",
              note: "ᾀ.md",
              relativePath: "private/memory/ᾀ.md",
              previousSha256: "shaG1",
              nextSha256: "shaG2",
              proposedText: "g",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:private/memory/ᾀ.md:shaG1:shaG2`,
          });
          const greekAlias = yield* winInquiries.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm ᾈ.md",
            summary: "Greek capital alpha prosgegrammeni",
            payload: {
              scope: "private",
              note: "ᾈ.md",
              relativePath: "private/memory/ᾈ.md",
              previousSha256: "shaG1",
              nextSha256: "shaG2",
              proposedText: "g",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:private/memory/ᾈ.md:shaG1:shaG2`,
          });
          expect(greekAlias.id).toBe(greekBase.id);

          const sigmaUpper = yield* winInquiries.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm Σ.md",
            summary: "Greek capital sigma",
            payload: {
              scope: "private",
              note: "Σ.md",
              relativePath: "private/memory/Σ.md",
              previousSha256: "shaS1",
              nextSha256: "shaS2",
              proposedText: "s",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:private/memory/Σ.md:shaS1:shaS2`,
          });
          const sigmaFinal = yield* winInquiries.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r13-win",
            kind: "memory_guard",
            title: "Confirm ς.md",
            summary: "Greek final sigma distinct on NTFS",
            payload: {
              scope: "private",
              note: "ς.md",
              relativePath: "private/memory/ς.md",
              previousSha256: "shaS1",
              nextSha256: "shaS2",
              proposedText: "s",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:private/memory/ς.md:shaS1:shaS2`,
          });
          expect(sigmaFinal.id).not.toBe(sigmaUpper.id);

          expect(isValidMarkdownName(`${"कि".repeat(43)}.md`)).toBe(false);
          expect(isValidMarkdownName(`${"कि".repeat(42)}.md`)).toBe(true);
          const qa43Name = `${"\u0958".repeat(43)}.md`;
          expect(Buffer.byteLength(qa43Name, "utf8")).toBe(132);
          expect(isValidMarkdownName(qa43Name)).toBe(true);
          yield* Effect.promise(() =>
            legacyMemory.write("private", "# 43x Qa Pre-existing Note\n", qa43Name, defLeader.id),
          );
          expect(
            yield* Effect.promise(() => legacyMemory.read("private", qa43Name, defLeader.id)),
          ).toBe("# 43x Qa Pre-existing Note\n");

          yield* sql`
            INSERT INTO xtwork_navigator_inquiries (
              id, leader_id, thread_id, run_id, kind, status, title, summary,
              payload_json, payload_hash, result_json, idempotency_key, item_id,
              created_at, updated_at, decided_at
            ) VALUES (
              'inq-r14-dup-1', ${defLeader.id}, 'xtwork-leader-r14-win', NULL,
              'memory_guard', 'pending', 'Confirm ςᾀ.md', 'First pre-upgrade alias',
              ${JSON.stringify({
                scope: "private",
                note: "ςᾀ.md",
                relativePath: "private/memory/ςᾀ.md",
                previousSha256: "shaDup1",
                nextSha256: "shaDup2",
                proposedText: "dup1",
              })},
              'hash-r14-dup-1', NULL,
              ${`memory_guard:${defLeader.id}:PRIVATE/MEMORY/Σᾀ.MD:shaDup1:shaDup2`},
              NULL, ${nowWin + 1}, ${nowWin + 1}, NULL
            ), (
              'inq-r14-dup-2', ${defLeader.id}, 'xtwork-leader-r14-win', NULL,
              'memory_guard', 'pending', 'Confirm ςᾈ.md', 'Second pre-upgrade alias holding stale Σᾈ key',
              ${JSON.stringify({
                scope: "private",
                note: "ςᾈ.md",
                relativePath: "private/memory/ςᾈ.md",
                previousSha256: "shaDup1",
                nextSha256: "shaDup2",
                proposedText: "dup2",
              })},
              'hash-r14-dup-2', NULL,
              ${`memory_guard:${defLeader.id}:PRIVATE/MEMORY/Σᾈ.MD:shaDup1:shaDup2`},
              NULL, ${nowWin + 2}, ${nowWin + 2}, NULL
            )
          `;
          const winInquiriesR14 = yield* makeNavigatorInquiriesStore({ platform: "win32" });
          const distinctSigmaAlpha = yield* winInquiriesR14.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r14-win",
            kind: "memory_guard",
            title: "Confirm Σᾈ.md",
            summary: "Distinct uppercase sigma note must not hit UNIQUE constraint",
            payload: {
              scope: "private",
              note: "Σᾈ.md",
              relativePath: "private/memory/Σᾈ.md",
              previousSha256: "shaDup1",
              nextSha256: "shaDup2",
              proposedText: "distinct",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:private/memory/Σᾈ.md:shaDup1:shaDup2`,
          });
          expect(distinctSigmaAlpha.id).not.toBe("inq-r14-dup-1");
          expect(distinctSigmaAlpha.id).not.toBe("inq-r14-dup-2");

          const preferredKeyedBeforeReject = yield* winInquiriesR14.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r14-win",
            kind: "memory_guard",
            title: "Confirm ςᾈ.md before rejecting retained card",
            summary: "Must prefer keyed retained card while it is still pending",
            payload: {
              scope: "private",
              note: "ςᾈ.md",
              relativePath: "private/memory/ςᾈ.md",
              previousSha256: "shaDup1",
              nextSha256: "shaDup2",
              proposedText: "dup2",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:${normalizeMemoryGuardPathKey("private/memory/ςᾈ.md", "win32")}:shaDup1:shaDup2`,
          });
          expect(preferredKeyedBeforeReject.id).toBe("inq-r14-dup-1");

          const rejectFirstDup = yield* winInquiriesR14.decideInquiry({
            id: "inq-r14-dup-1",
            leaderId: defLeader.id,
            expectedPayloadHash: "hash-r14-dup-1",
            decision: "rejected",
          });
          expect(rejectFirstDup.ok).toBe(true);
          const resubmittedNullKeyAlias = yield* winInquiriesR14.createInquiry({
            leaderId: defLeader.id,
            threadId: "xtwork-leader-r14-win",
            kind: "memory_guard",
            title: "Confirm ςᾈ.md again",
            summary: "Must deduplicate to still-pending migrated alias with NULL idempotency_key",
            payload: {
              scope: "private",
              note: "ςᾈ.md",
              relativePath: "private/memory/ςᾈ.md",
              previousSha256: "shaDup1",
              nextSha256: "shaDup2",
              proposedText: "dup2",
            },
            idempotencyKey: `memory_guard:${defLeader.id}:${normalizeMemoryGuardPathKey("private/memory/ςᾈ.md", "win32")}:shaDup1:shaDup2`,
          });
          expect(resubmittedNullKeyAlias.id).toBe("inq-r14-dup-2");
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(r12Dir, { recursive: true, force: true });
    }
  });
});

