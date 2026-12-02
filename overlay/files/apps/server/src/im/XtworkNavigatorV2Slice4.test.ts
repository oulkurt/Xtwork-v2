// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectFailure:off preferSucceedSomeOrNone:off anyUnknownInErrorContext:off
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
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
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2, type AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import { makeCrewScheduler } from "./XtworkCrewScheduler.ts";
import { desktopContext, imError } from "./XtworkImSecurity.ts";
import {
  bindXtworkRunPolicyInTxn,
  hasActiveLaunchCommitGuard,
  layer as xtworkImLayer,
  route as xtworkImRoute,
  setActiveXtworkPolicyHook,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { XtworkNavigatorHome, loadNavigatorHomeContextHook } from "./XtworkNavigatorHome.ts";
import { makeNavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import { makeNavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import {
  getActiveNavigatorControlPlaneRuntime,
  runNavigatorTool,
  setActiveNavigatorControlPlaneRuntime,
} from "./XtworkNavigatorMcp.ts";
import { makeNavigatorPatrolService } from "./XtworkNavigatorPatrol.ts";
import {
  SQUAD_HARD_MAX_HOPS,
  SQUAD_LAUNCH_LEASE_TTL_MS,
  evaluateSquadHandoffEscalation,
  makeSquadStore,
  type SquadStore,
} from "./XtworkSquadStore.ts";

function makeDynamicAuthLayer(getSubject: () => string) {
  return Layer.succeed(EnvironmentAuth, {
    authenticateHttpRequest: () =>
      Effect.succeed({
        subject: getSubject(),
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
  readonly activeRunId?: AgentAwarenessThread["activeRunId"];
  readonly latestRunId?: AgentAwarenessThread["latestRunId"];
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
    activeRunId: input.activeRunId ?? null,
    latestRunId: input.latestRunId ?? null,
    hasActionableProposedPlan: false,
  };
}

describe("ADR-014 v2.1 Slice 4: Orthogonal Squad Routing Layer", () => {
  it("keeps member permissions orthogonal, enforces hub_only & max_hops=1, and escalates low-to-high or cross-project handoffs to Needs You", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-leader-default-hub00001",
          awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
          dispatchProjectIds: ["proj-a"],
          capabilityTier: "scoped_dispatch",
        });
        const peerObserver = yield* leaders.createLeader({
          id: "leader-obs",
          name: "Observer Peer",
          awarenessScope: { kind: "none", projectIds: [] },
          dispatchProjectIds: [],
          capabilityTier: "observe",
        });
        yield* leaders.updateLeader(peerObserver.id, {
          pinnedThreadId: "xtwork-leader-leader-obs-00000001",
        });
        const peerFull = yield* leaders.createLeader({
          id: "leader-full",
          name: "Full Crew Peer",
          awarenessScope: { kind: "projects", projectIds: ["proj-a", "proj-b"] },
          dispatchProjectIds: ["proj-a", "proj-b"],
          capabilityTier: "full_crew",
        });
        yield* leaders.updateLeader(peerFull.id, {
          pinnedThreadId: "xtwork-leader-leader-full-00000002",
        });

        const obsScopedProjA = yield* leaders.createLeader({
          id: "leader-obs-proj-a",
          name: "Observer ProjA",
          awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
          dispatchProjectIds: [],
          capabilityTier: "observe",
          pluginToolPolicy: { mode: "none" },
        });
        const peerPluginBroad = yield* leaders.createLeader({
          id: "leader-plugin-broad",
          name: "Plugin Broad",
          awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
          dispatchProjectIds: ["proj-a"],
          capabilityTier: "scoped_dispatch",
          pluginToolPolicy: { mode: "allowlist", tools: ["obsidian__*"] },
        });
        const peerRestrictedSender = yield* leaders.createLeader({
          id: "leader-restricted-sender",
          name: "Restricted Sender",
          awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
          dispatchProjectIds: ["proj-a"],
          capabilityTier: "scoped_dispatch",
          pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
        });

        const updatedHub = (yield* leaders.getLeader(hub.id))!;
        const obsLoaded = (yield* leaders.getLeader(peerObserver.id))!;
        const fullLoaded = (yield* leaders.getLeader(peerFull.id))!;

        const escLowToHigh = evaluateSquadHandoffEscalation({
          fromLeader: obsLoaded,
          toLeader: fullLoaded,
          projectId: "proj-b",
          requestedAction: "dispatch",
        });
        expect(escLowToHigh.requiresApproval).toBe(true);
        expect(escLowToHigh.reasons).toEqual(
          expect.arrayContaining([
            "capability_tier_upgrade",
            "cross_project_awareness_gap",
            "cross_project_dispatch_gap",
            "project_outside_sender_awareness",
            "project_outside_sender_dispatch",
          ]),
        );

        const escTargetMissingProject = evaluateSquadHandoffEscalation({
          fromLeader: updatedHub,
          toLeader: obsLoaded,
          projectId: "proj-a",
          requestedAction: "consult",
        });
        expect(escTargetMissingProject.requiresApproval).toBe(true);
        expect(escTargetMissingProject.reasons).toContain("project_outside_target_awareness");

        const escPluginGap = evaluateSquadHandoffEscalation({
          fromLeader: peerRestrictedSender,
          toLeader: peerPluginBroad,
          projectId: "proj-a",
          requestedAction: "consult",
        });
        expect(escPluginGap.requiresApproval).toBe(true);
        expect(escPluginGap.reasons).toContain("cross_plugin_tool");

        const attenuated = evaluateSquadHandoffEscalation({
          fromLeader: updatedHub,
          toLeader: obsScopedProjA,
          projectId: "proj-a",
          requestedAction: "consult",
        });
        expect(attenuated.requiresApproval).toBe(false);
        expect(attenuated.reasons).toEqual([]);

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        let squadsRef: SquadStore | undefined;
        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          getExternalActiveSlots: (nowMs) =>
            squadsRef
              ? squadsRef.getActiveSlotUsage(nowMs)
              : Effect.succeed({ activeCount: 0, activeByProject: {}, activeIds: [], queuedCount: 0 }),
        });
        const dispatchedCommands: Array<Record<string, unknown>> = [];
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: {
            dispatch: (cmd: Record<string, unknown>) => {
              dispatchedCommands.push(cmd);
              return Effect.succeed({ sequence: dispatchedCommands.length, storedEvents: [] });
            },
            getThreadRecords: () => Effect.succeed({ runs: [] }),
          } as never,
        });
        squadsRef = squads;

        const squad = yield* squads.createSquad({
          id: "squad-alpha",
          name: "Release Squad",
          hubLeaderId: hub.id,
          memberLeaderIds: [peerObserver.id, peerFull.id],
          memberRoles: { [peerObserver.id]: "QA Observer", [peerFull.id]: "Builder" },
        });
        expect(squad.topology).toBe("hub_only");
        expect(squad.maxHops).toBe(SQUAD_HARD_MAX_HOPS);

        const blockedIm = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerObserver.id,
            title: "IM Attempt",
            message: "Must block",
            callerOrigin: "im_inbound",
          })
          .pipe(Effect.result);
        expect(blockedIm._tag).toBe("Failure");

        const blockedAuto = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerObserver.id,
            title: "Auto Attempt",
            message: "Must block",
            callerOrigin: "auto",
          })
          .pipe(Effect.result);
        expect(blockedAuto._tag).toBe("Failure");

        const blockedNonHub = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: peerObserver.id,
            toLeaderId: peerFull.id,
            title: "Direct peer bypass",
            message: "Blocked in hub_only",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        expect(blockedNonHub._tag).toBe("Failure");

        const directAttenuated = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerObserver.id,
          title: "Consult QA",
          message: "Check readiness",
          requestedAction: "consult",
          callerOrigin: "desktop_user",
        });
        expect(directAttenuated.status).toBe("launched");
        expect(directAttenuated.handoff.approvalGrant).toBe("attenuated");
        expect(directAttenuated.handoff.state).toBe("running");

        const secondHopBlocked = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerObserver.id,
            parentHandoffId: directAttenuated.handoff.handoffId,
            title: "Ping-pong hop 2",
            message: "Must fail max_hops=1",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        expect(secondHopBlocked._tag).toBe("Failure");

        yield* squads.updateSquad(squad.id, { topology: "bounded_handoff" });
        const escalated = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: peerObserver.id,
          toLeaderId: peerFull.id,
          title: "Build & deploy proj-b",
          message: "Please dispatch fix in proj-b",
          projectId: "proj-b",
          requestedAction: "dispatch",
          callerOrigin: "desktop_user",
        });
        expect(escalated.status).toBe("pending_approval");
        if (escalated.status !== "pending_approval") throw new Error("Expected escalation inquiry.");
        expect(escalated.inquiry.kind).toBe("squad_handoff");
        expect(escalated.inquiry.leaderId).toBe(peerObserver.id);

        const wrongHash = yield* inquiries.decideInquiry({
          id: escalated.inquiry.id,
          leaderId: peerObserver.id,
          expectedPayloadHash: "stale-hash",
          decision: "accepted",
        });
        expect(wrongHash.ok).toBe(false);

        const decided = yield* inquiries.decideInquiry({
          id: escalated.inquiry.id,
          leaderId: peerObserver.id,
          expectedPayloadHash: escalated.inquiry.payloadHash,
          decision: "accepted",
        });
        expect(decided.ok).toBe(true);
        const approvedHandoff = yield* squads.approvePendingHandoff({
          handoffId: escalated.handoff.handoffId,
          leaderId: peerObserver.id,
        });
        expect(approvedHandoff.approvalGrant).toBe("owner_once");
        expect(approvedHandoff.state).toBe("running");

        expect(leaders.resolveRunTriggerOriginSync("xtwork-leader-leader-full-00000002")).toBe("auto");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("isolates stoppedThroughSequence per member without cancelling siblings and enforces frozenItems", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-leader-default-hub00002",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-1"],
          capabilityTier: "full_crew",
        });
        const memberB = yield* leaders.createLeader({
          id: "leader-b",
          name: "Member B",
          awarenessScope: { kind: "all_local", projectIds: [] },
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(memberB.id, { pinnedThreadId: "xtwork-leader-leader-b-bbbb0001" });
        const memberC = yield* leaders.createLeader({
          id: "leader-c",
          name: "Member C",
          awarenessScope: { kind: "all_local", projectIds: [] },
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(memberC.id, { pinnedThreadId: "xtwork-leader-leader-c-cccc0001" });

        const items = yield* makeNavigatorItemsStore();
        const { item: itemFrozen } = yield* items.createItem({
          leaderId: hub.id,
          title: "Frozen work",
          doneMeans: "Unfrozen & verified",
        });
        const { item: itemOther } = yield* items.createItem({
          leaderId: hub.id,
          title: "Active work",
          doneMeans: "Shipped",
        });

        const inquiries = yield* makeNavigatorInquiriesStore();
        let squadsRef: SquadStore | undefined;
        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          getExternalActiveSlots: (nowMs) =>
            squadsRef
              ? squadsRef.getActiveSlotUsage(nowMs)
              : Effect.succeed({ activeCount: 0, activeByProject: {}, activeIds: [], queuedCount: 0 }),
        });
        const interrupted: Array<Record<string, unknown>> = [];
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: {
            dispatch: (cmd: Record<string, unknown>) => {
              if (cmd.type === "run.interrupt") {
                interrupted.push(cmd);
                return Effect.succeed({
                  sequence: 1,
                  storedEvents: [{ event: { type: "run.interrupted", payload: { id: cmd.runId } } }],
                });
              }
              return Effect.succeed({
                sequence: 1,
                storedEvents:
                  cmd.type === "message.dispatch"
                    ? [
                        {
                          event: {
                            type: "run.created",
                            payload: {
                              id:
                                cmd.threadId === "xtwork-leader-leader-b-bbbb0001"
                                  ? RunId.make("run-active-b")
                                  : RunId.make("run-active-c"),
                            },
                          },
                        },
                      ]
                    : [],
              });
            },
            getThreadRecords: () =>
              Effect.succeed({
                runs: [{ id: RunId.make("run-active-b"), status: "running" }],
              }),
          } as never,
        });
        squadsRef = squads;

        const squad = yield* squads.createSquad({
          id: "squad-stop-test",
          name: "Isolation Squad",
          hubLeaderId: hub.id,
          memberLeaderIds: [memberB.id, memberC.id],
        });

        const hB = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: memberB.id,
          projectId: "proj-1",
          title: "Task for B",
          message: "Inspect logs",
          callerOrigin: "desktop_user",
        });
        const hC = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: memberC.id,
          projectId: "proj-2",
          title: "Task for C",
          message: "Inspect metrics",
          itemId: itemOther.id,
          callerOrigin: "desktop_user",
        });
        expect(hB.handoff.state).toBe("running");
        expect(hC.handoff.state).toBe("running");

        const stoppedSquad = yield* squads.stopMember({
          squadId: squad.id,
          leaderId: memberB.id,
          reason: "Owner stopped B",
        });
        const bMeta = stoppedSquad.members.find((m) => m.leaderId === memberB.id)!;
        const cMeta = stoppedSquad.members.find((m) => m.leaderId === memberC.id)!;
        expect(bMeta.status).toBe("stopped");
        expect(bMeta.stoppedThroughSequence).toBeGreaterThanOrEqual(hB.handoff.squadSequence);
        expect(cMeta.status).toBe("active");
        expect(cMeta.stoppedThroughSequence).toBe(0);

        const reloadedB = yield* squads.getHandoff(hB.handoff.handoffId);
        const reloadedC = yield* squads.getHandoff(hC.handoff.handoffId);
        expect(reloadedB?.state).toBe("cancelled");
        expect(reloadedC?.state).toBe("running");
        expect(interrupted.length).toBe(1);
        expect(interrupted[0]?.threadId).toBe("xtwork-leader-leader-b-bbbb0001");

        const blockedWhileStopped = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: memberB.id,
            title: "Should fail",
            message: "Stopped member",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        expect(blockedWhileStopped._tag).toBe("Failure");

        const resumed = yield* squads.resumeMember(squad.id, memberB.id);
        expect(resumed.members.find((m) => m.leaderId === memberB.id)?.stoppedThroughSequence).toBe(
          bMeta.stoppedThroughSequence,
        );

        const frozenSquad = yield* squads.setItemFrozen({
          squadId: squad.id,
          itemId: itemFrozen.id,
          frozen: true,
        });
        expect(frozenSquad.frozenItems).toContain(itemFrozen.id);

        const frozenBlocked = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: memberB.id,
            itemId: itemFrozen.id,
            title: "Touch frozen item",
            message: "Blocked",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        expect(frozenBlocked._tag).toBe("Failure");

        const otherAllowed = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: memberB.id,
          itemId: itemOther.id,
          title: "Touch active item",
          message: "Allowed",
          callerOrigin: "desktop_user",
        });
        expect(otherAllowed.handoff.state).toBe("running");
        yield* squads.cancelHandoff(otherAllowed.handoff.handoffId, "free slot");

        const unfrozen = yield* squads.setItemFrozen({
          squadId: squad.id,
          itemId: itemFrozen.id,
          frozen: false,
        });
        expect(unfrozen.frozenItems).not.toContain(itemFrozen.id);
        const nowAllowed = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: memberB.id,
          itemId: itemFrozen.id,
          title: "Touch unfrozen item",
          message: "Allowed now",
          callerOrigin: "desktop_user",
        });
        expect(nowAllowed.handoff.state).toBe("running");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("shares the machine-wide 2-slot global & 1-per-project limiter between Crew and Squad handoffs and expires 30s leases", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-leader-default-hub00003",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-a", "proj-b"],
          capabilityTier: "full_crew",
        });
        const peer = yield* leaders.createLeader({
          id: "leader-peer-slots",
          name: "Peer Slots",
          awarenessScope: { kind: "all_local", projectIds: [] },
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(peer.id, {
          pinnedThreadId: "xtwork-leader-leader-peer-slots-0001",
        });

        let snapshotThreads: AgentAwarenessThread[] = [];
        const projection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
        } as unknown as ProjectionStoreV2["Service"];

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        let squadsRef: SquadStore | undefined;
        const squadRunsByThread = new Map<string, Array<{ readonly id: RunId; readonly status: string }>>();
        const orchestrator = {
          dispatch: (cmd: { readonly type: string; readonly threadId: string }) => {
            const runId = RunId.make(`run-${cmd.threadId}-${squadRunsByThread.size + 1}`);
            const list = squadRunsByThread.get(cmd.threadId) ?? [];
            list.push({ id: runId, status: "running" });
            squadRunsByThread.set(cmd.threadId, list);
            return Effect.succeed({
              sequence: 1,
              storedEvents: [{ event: { type: "run.created" as const, payload: { id: runId } } }],
            });
          },
          getThreadRecords: (threadId: ThreadId) =>
            Effect.succeed({ runs: squadRunsByThread.get(String(threadId)) ?? [] }),
        } as unknown as OrchestratorV2["Service"];
        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection,
          orchestrator,
          getExternalActiveSlots: (nowMs) =>
            squadsRef
              ? squadsRef.getActiveSlotUsage(nowMs)
              : Effect.succeed({ activeCount: 0, activeByProject: {}, activeIds: [], queuedCount: 0 }),
        });
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator,
          projection,
        });
        squadsRef = squads;

        const crew1 = yield* crewScheduler.requestCrewDispatch({
          leaderId: hub.id,
          projectId: "proj-a",
          title: "Crew on proj-a",
          prompt: "Work on A",
          parentThreadId: "xtwork-leader-leader-default-hub00003",
          clientRequestId: "slot-crew-1",
          callerOrigin: "desktop_user",
        });
        expect(crew1.status).toBe("launched");
        snapshotThreads = [
          makeThreadSnapshot({
            id: crew1.crew.threadId,
            projectId: "proj-a",
            title: "Crew on proj-a",
            status: "running",
          }),
        ];

        const squad = yield* squads.createSquad({
          id: "squad-shared-slots",
          name: "Shared Slot Squad",
          hubLeaderId: hub.id,
          memberLeaderIds: [peer.id],
        });

        const sqSameProject = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          projectId: "proj-a",
          title: "Handoff queued on proj-a",
          message: "Must queue behind crew1 on proj-a",
          callerOrigin: "desktop_user",
        });
        expect(sqSameProject.status).toBe("queued");

        const sqOtherProject = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          projectId: "proj-b",
          title: "Handoff on proj-b",
          message: "Uses global slot 2/2",
          callerOrigin: "desktop_user",
        });
        expect(sqOtherProject.status).toBe("launched");
        snapshotThreads = [
          ...snapshotThreads,
          makeThreadSnapshot({
            id: sqOtherProject.handoff.targetThreadId!,
            projectId: "proj-b",
            title: "Peer",
            status: "running",
          }),
        ];

        const budgetFull = yield* crewScheduler.getSlotBudget();
        expect(budgetFull.activeGlobal).toBe(2);
        expect(budgetFull.activeByProject["proj-a"]).toBe(1);
        expect(budgetFull.activeByProject["proj-b"]).toBe(1);
        expect(budgetFull.queuedCount).toBe(1);

        const crew2 = yield* crewScheduler.requestCrewDispatch({
          leaderId: hub.id,
          projectId: "proj-b",
          title: "Crew queued at 2/2",
          prompt: "Wait for slot",
          parentThreadId: "xtwork-leader-leader-default-hub00003",
          clientRequestId: "slot-crew-2",
          callerOrigin: "desktop_user",
        });
        expect(crew2.status).toBe("queued");

        snapshotThreads = [
          makeThreadSnapshot({
            id: crew1.crew.threadId,
            projectId: "proj-a",
            title: "Crew on proj-a",
            status: "completed",
            activityRunStatus: null,
          }),
          makeThreadSnapshot({
            id: sqOtherProject.handoff.targetThreadId!,
            projectId: "proj-b",
            title: "Peer",
            status: "running",
          }),
        ];
        yield* crewScheduler.reconcileCrewRuns();
        const promotedBudget = yield* squads.reconcileHandoffs();
        const promotedHandoff = yield* squads.getHandoff(sqSameProject.handoff.handoffId);
        expect(promotedHandoff?.state).toBe("running");
        expect(promotedBudget.activeGlobal).toBe(2);

        const now = Date.now();
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, title, message,
            requested_action, escalation_reasons_json, inquiry_id, approval_grant,
            state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
            outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-stale-lease', ${squad.id}, 99, ${hub.id}, ${peer.id},
            NULL, 1, NULL, NULL, 'Stuck handoff', 'Stuck',
            'consult', '[]', NULL, 'attenuated',
            'launching', NULL, NULL, 1, ${now - SQUAD_LAUNCH_LEASE_TTL_MS - 1_000},
            NULL, NULL, ${now - 40_000}, ${now - 40_000}
          )
        `;
        yield* squads.reconcileHandoffs(now);
        const expired = yield* squads.getHandoff("sqh-stale-lease");
        expect(expired?.state).toBe("failed");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("enforces HTTP desktop-bootstrap 403/409/200, archive block, <navigator_squads> prompt, and navigator__squad_* MCP", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "xtwork-slice4-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const depsLayer = Layer.mergeAll(
            NodeSqliteClient.layer({ filename: ":memory:" }),
            Layer.succeed(ServerConfig, { stateDir: tempDir } as never),
            Layer.succeed(OrchestratorV2, {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-app"), title: "App" } as never,
                ]),
              getShell: (id: ProjectId) =>
                Effect.succeed(Option.some({ id, title: "App" } as never)),
            } as never),
          );
          const serviceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
          let authSubject = "desktop-bootstrap";
          const desktopApp = Layer.mergeAll(
            xtworkImRoute,
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(
            Layer.provideMerge(serviceLayer),
            Layer.provideMerge(makeDynamicAuthLayer(() => authSubject)),
            Layer.provideMerge(NodeServices.layer),
          );

          const { handler, dispose } = yield* Effect.acquireRelease(
            Effect.sync(() => HttpRouter.toWebHandler(desktopApp as never, { disableLogger: true })),
            ({ dispose }) => Effect.promise(dispose),
          );
          void dispose;

          const callHttp = async (
            method: string,
            path: string,
            body?: Record<string, unknown>,
          ) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  authorization: "Bearer test-token",
                  ...(body ? { "content-type": "application/json" } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };

          authSubject = "remote-user";
          const blockedNonDesktop = yield* Effect.promise(() => callHttp("GET", "squads"));
          expect(blockedNonDesktop.status).toBe(403);
          authSubject = "desktop-bootstrap";

          const peerRes = yield* Effect.promise(() =>
            callHttp("POST", "leaders", {
              name: "Sec Reviewer",
              capabilityTier: "full_crew",
              awarenessScope: { kind: "projects", projectIds: ["proj-app"] },
              dispatchProjectIds: ["proj-app"],
            }),
          );
          expect(peerRes.status).toBe(200);
          const peerId = (peerRes.json.leader as { id: string }).id;

          const runtime = getActiveNavigatorControlPlaneRuntime()!;
          expect(runtime.squads).toBeDefined();
          const hubPinned = "xtwork-leader-leader-default-a0000001";
          yield* runtime.leaders.updateLeader("leader-default", { pinnedThreadId: hubPinned });
          yield* runtime.leaders.updateLeader(peerId, { pinnedThreadId: `xtwork-leader-${peerId}-b0000001` });

          const createdRes = yield* Effect.promise(() =>
            callHttp("POST", "squads", {
              name: "Core Squad",
              topology: "hub_only",
              hubLeaderId: "leader-default",
              memberLeaderIds: [peerId],
            }),
          );
          expect(createdRes.status).toBe(200);
          const squadId = (createdRes.json.squad as { id: string }).id;

          const prompt = yield* loadNavigatorHomeContextHook(hubPinned, null);
          expect(prompt).toContain("<navigator_squads>");
          expect(prompt).toContain("Core Squad");

          const mcpList = yield* runNavigatorTool(
            runtime,
            {
              threadId: hubPinned,
              triggerOrigin: "desktop_user",
              leaderId: "leader-default",
            },
            "navigator__squads_list",
            {},
          );
          expect(mcpList.isError).toBe(false);
          expect((mcpList.content[0] as { readonly text?: string } | undefined)?.text).toContain("Core Squad");

          const mcpAutoRead = yield* runNavigatorTool(
            runtime,
            {
              threadId: hubPinned,
              triggerOrigin: "auto",
              leaderId: "leader-default",
            },
            "navigator__squad_get",
            { squadId },
          );
          expect(mcpAutoRead.isError).toBe(false);

          const mcpAutoWriteBlocked = yield* runNavigatorTool(
            runtime,
            {
              threadId: hubPinned,
              triggerOrigin: "auto",
              leaderId: "leader-default",
            },
            "navigator__squad_handoff",
            { squadId, toLeaderId: peerId, title: "Auto", message: "Nope" },
          );
          expect(mcpAutoWriteBlocked.isError).toBe(true);

          const mcpImBlocked = yield* runNavigatorTool(
            runtime,
            {
              threadId: "xtwork-im-dm-1",
              triggerOrigin: "im_inbound",
              leaderId: "leader-default",
            },
            "navigator__squads_list",
            {},
          );
          expect(mcpImBlocked.isError).toBe(true);

          const escalatedHttp = yield* Effect.promise(() =>
            callHttp("POST", `squads/${squadId}/handoffs`, {
              fromLeaderId: "leader-default",
              toLeaderId: peerId,
              title: "Escalated from HTTP",
              message: "Need peer review on proj-app",
              projectId: "proj-app",
              requestedAction: "dispatch",
            }),
          );
          expect(escalatedHttp.status).toBe(200);
          expect(escalatedHttp.json.status).toBe("pending_approval");
          const inquiry = escalatedHttp.json.inquiry as { id: string; payloadHash: string };
          const handoff = escalatedHttp.json.handoff as { handoffId: string };

          const decideRes = yield* Effect.promise(() =>
            callHttp("POST", `leaders/leader-default/inquiries/${inquiry.id}/decide`, {
              expectedPayloadHash: inquiry.payloadHash,
              decision: "accepted",
            }),
          );
          expect(decideRes.status).toBe(200);
          expect((decideRes.json.handoff as { state: string }).state).toBe("running");

          const archiveBlocked = yield* Effect.promise(() =>
            callHttp("POST", `leaders/${peerId}/archive`, {}),
          );
          expect(archiveBlocked.status).toBe(409);

          const cancelHandoff = yield* Effect.promise(() =>
            callHttp("POST", `squads/${squadId}/handoffs/${handoff.handoffId}/cancel`, {}),
          );
          expect(cancelHandoff.status).toBe(200);

          const archiveBlockedWhileActiveMember = yield* Effect.promise(() =>
            callHttp("POST", `leaders/${peerId}/archive`, {}),
          );
          expect(archiveBlockedWhileActiveMember.status).toBe(409);

          const stopMemberRes = yield* Effect.promise(() =>
            callHttp("POST", `squads/${squadId}/members/${peerId}/stop`, { reason: "Offboard" }),
          );
          expect(stopMemberRes.status).toBe(200);

          const archiveAllowed = yield* Effect.promise(() =>
            callHttp("POST", `leaders/${peerId}/archive`, {}),
          );
          expect(archiveAllowed.status).toBe(200);
        }).pipe(Effect.scoped, Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("cancels queued peer handoff on hub_only downgrade, avoids double-wake, enforces shared Crew+Squad SlotArbiter concurrency caps, revokes launching/running handoffs on freeze, hides confidential handoffs in MCP, and removes LIMIT 50 from archive checks", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-leader-default-s4reg",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-x", "proj-y", "proj-z"],
          capabilityTier: "full_crew",
        });
        const createdPeerB = yield* leaders.createLeader({
          id: "leader-s4-b",
          name: "Peer B",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-x", "proj-y", "proj-z"],
          capabilityTier: "full_crew",
        });
        const peerB = (yield* leaders.updateLeader(createdPeerB.id, {
          pinnedThreadId: "xtwork-leader-leader-s4-b-p1",
        }))!;
        const createdPeerC = yield* leaders.createLeader({
          id: "leader-s4-c",
          name: "Peer C",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-x", "proj-y", "proj-z"],
          capabilityTier: "full_crew",
        });
        const peerC = (yield* leaders.updateLeader(createdPeerC.id, {
          pinnedThreadId: "xtwork-leader-leader-s4-c-p1",
        }))!;

        const items = yield* makeNavigatorItemsStore();
        const itemOne = (yield* items.createItem({
          leaderId: hub.id,
          title: "Tracked freeze target",
          doneMeans: "Frozen safely",
        })).item;
        const inquiries = yield* makeNavigatorInquiriesStore();
        let dispatches = 0;
        const interrupted: Array<Record<string, unknown>> = [];
        let snapshotThreads: AgentAwarenessThread[] = [];
        const orchestrator = {
          dispatch: (cmd: Record<string, unknown>) => {
            if (cmd.type === "run.interrupt") {
              interrupted.push(cmd);
              return Effect.succeed({ sequence: dispatches + interrupted.length, storedEvents: [] });
            }
            dispatches += 1;
            const runId = RunId.make(`run-freeze-${dispatches}`);
            return Effect.succeed({
              sequence: dispatches + interrupted.length,
              storedEvents:
                cmd.type === "message.dispatch"
                  ? [{ event: { type: "run.created", payload: { id: runId } } }]
                  : [],
            });
          },
          getThreadRecords: () => Effect.succeed({ runs: [{ id: RunId.make("run-freeze-1"), status: "running" }] }),
        } as never;

        let squadsRef: SquadStore | undefined;
        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          orchestrator,
          getExternalActiveSlots: (nowMs) =>
            squadsRef
              ? squadsRef.getActiveSlotUsage(nowMs)
              : Effect.succeed({ activeCount: 0, activeByProject: {}, activeIds: [], queuedCount: 0 }),
        });
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          } as never,
        });
        squadsRef = squads;

        const squad = yield* squads.createSquad({
          id: "squad-s4-reg",
          name: "Regression Squad",
          topology: "bounded_handoff",
          hubLeaderId: hub.id,
          memberLeaderIds: [peerB.id, peerC.id],
        });

        const concurrentLaunches = yield* Effect.all(
          [
            crewScheduler.requestCrewDispatch({
              leaderId: hub.id,
              projectId: "proj-x",
              title: "Crew X1",
              prompt: "Run X1",
              parentThreadId: hub.pinnedThreadId!,
              clientRequestId: "cr-conc-x1",
              callerOrigin: "desktop_user",
            }),
            squads.requestHandoff({
              squadId: squad.id,
              fromLeaderId: peerB.id,
              toLeaderId: peerC.id,
              projectId: "proj-x",
              title: "Handoff X1",
              message: "Same project X",
              callerOrigin: "desktop_user",
            }),
            crewScheduler.requestCrewDispatch({
              leaderId: hub.id,
              projectId: "proj-y",
              title: "Crew Y1",
              prompt: "Run Y1",
              parentThreadId: hub.pinnedThreadId!,
              clientRequestId: "cr-conc-y1",
              callerOrigin: "desktop_user",
            }),
            squads.requestHandoff({
              squadId: squad.id,
              fromLeaderId: hub.id,
              toLeaderId: peerB.id,
              projectId: "proj-z",
              title: "Handoff Z1",
              message: "Project Z",
              callerOrigin: "desktop_user",
            }),
          ],
          { concurrency: "unbounded" },
        );
        void concurrentLaunches;

        const crewBudgetAfter = yield* crewScheduler.getSlotBudget();
        const squadSlotsAfter = yield* squads.getActiveSlotUsage();
        const runningCrewProjX = crewBudgetAfter.activeByProject["proj-x"] ?? 0;
        const runningSquadProjX = squadSlotsAfter.activeByProject["proj-x"] ?? 0;
        expect(runningCrewProjX + runningSquadProjX).toBeLessThanOrEqual(1);
        expect(crewBudgetAfter.activeGlobal).toBeLessThanOrEqual(2);

        const allHandoffs = (yield* squads.getSquad(squad.id))!.handoffs;
        const peerHandoff = allHandoffs.find((h) => h.title === "Handoff X1");
        expect(peerHandoff).toBeDefined();

        yield* sql`
          UPDATE xtwork_crew_runs
          SET state = 'completed', terminal_outcome = 'done'
        `;
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'completed', lease_expires_at = NULL
          WHERE handoff_id != ${peerHandoff!.handoffId}
        `;

        yield* sql`
          UPDATE xtwork_squads SET topology = 'hub_only', sequence = sequence + 1 WHERE id = ${squad.id}
        `;
        yield* squads.reconcileHandoffs();
        if (peerHandoff!.state === "queued") {
          expect((yield* squads.getHandoff(peerHandoff!.handoffId))?.state).toBe("cancelled");
        }

        const freezeLaunch = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerB.id,
          itemId: itemOne.id,
          title: "Running work before freeze",
          message: "Will be frozen",
          callerOrigin: "desktop_user",
        });
        expect(freezeLaunch.handoff.state).toBe("running");

        const dispatchesBeforeWake = dispatches;
        const concWake = yield* Effect.all(
          [
            squads.reconcileHandoffs(),
            squads.reconcileHandoffs(),
          ],
          { concurrency: "unbounded" },
        );
        expect(concWake.length).toBe(2);
        expect(dispatches).toBe(dispatchesBeforeWake);

        const queuedBeforeConc = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerC.id,
          projectId: "proj-z",
          title: "Queued Double Wake Guard",
          message: "Must wake once",
          callerOrigin: "desktop_user",
          deferLaunch: true,
        });
        expect(queuedBeforeConc.status).toBe("queued");
        const dispatchesBeforePromote = dispatches;
        yield* Effect.all(
          [
            squads.reconcileHandoffs(),
            squads.reconcileHandoffs(),
          ],
          { concurrency: "unbounded" },
        );
        expect(dispatches).toBe(dispatchesBeforePromote + 1);
        yield* squads.cancelHandoff(queuedBeforeConc.handoff.handoffId, "done testing double wake");

        yield* squads.setItemFrozen({
          squadId: squad.id,
          itemId: itemOne.id,
          frozen: true,
        });
        expect((yield* squads.getHandoff(freezeLaunch.handoff.handoffId))?.state).toBe("cancelled");
        expect(interrupted.length).toBeGreaterThanOrEqual(1);

        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'completed', lease_expires_at = NULL
        `;

        const escPending = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerB.id,
          title: "Confidential Escalation",
          message: "Top secret payload for B only after approval",
          requestedAction: "dispatch",
          projectId: "proj-unlisted-secret",
          callerOrigin: "desktop_user",
        });
        expect(escPending.status).toBe("pending_approval");

        const patrols = yield* makeNavigatorPatrolService({ leaders, items });
        const visibleToC = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerC.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerC.id },
          "navigator__squad_get",
          { squadId: squad.id },
        );
        expect(visibleToC.isError).not.toBe(true);
        const visibleToCText = JSON.stringify(visibleToC);
        expect(visibleToCText).not.toContain("Confidential Escalation");

        const visibleToB = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerB.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerB.id },
          "navigator__squad_get",
          { squadId: squad.id },
        );
        expect(visibleToB.isError).not.toBe(true);
        expect(JSON.stringify(visibleToB)).not.toContain("Confidential Escalation");

        const listForC = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerC.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerC.id },
          "navigator__squads_list",
          {},
        );
        expect(listForC.isError).not.toBe(true);
        expect(JSON.stringify(listForC)).not.toContain("Confidential Escalation");

        yield* squads.cancelHandoff(escPending.handoff.handoffId, "Cancelled unapproved");
        const cancelledGetB = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerB.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerB.id },
          "navigator__squad_get",
          { squadId: squad.id },
        );
        expect(cancelledGetB.isError).not.toBe(true);
        expect(JSON.stringify(cancelledGetB)).not.toContain("Confidential Escalation");

        const stopResC = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerC.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerC.id },
          "navigator__squad_stop_member",
          { squadId: squad.id, targetLeaderId: peerC.id },
        );
        expect(stopResC.isError).not.toBe(true);
        expect(JSON.stringify(stopResC)).not.toContain("Confidential Escalation");

        const freezeResC = yield* runNavigatorTool(
          {
            leaders,
            items,
            inquiries,
            home: new XtworkNavigatorHome(tmpdir()),
            crewScheduler,
            patrols,
            squads,
          },
          { threadId: peerC.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerC.id },
          "navigator__squad_freeze_item",
          { squadId: squad.id, itemId: itemOne.id, frozen: false },
        );
        expect(freezeResC.isError).not.toBe(true);
        expect(JSON.stringify(freezeResC)).not.toContain("Confidential Escalation");

        const now = Date.now();
        for (let idx = 0; idx < 55; idx += 1) {
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, title, message,
              requested_action, escalation_reasons_json, inquiry_id, approval_grant,
              state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
              outcome, last_error, created_at, updated_at
            ) VALUES (
              ${`sqh-done-${idx}`}, ${squad.id}, ${idx + 1}, ${hub.id}, ${peerB.id},
              NULL, 1, NULL, NULL, ${`Done ${idx}`}, 'msg',
              'consult', '[]', NULL, 'direct',
              'completed', ${peerB.pinnedThreadId!}, NULL, 1, NULL,
              'done', NULL, ${now - 10_000 + idx}, ${now - 10_000 + idx}
            )
          `;
        }
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, title, message,
            requested_action, escalation_reasons_json, inquiry_id, approval_grant,
            state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
            outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-beyond-50-launching', ${squad.id}, 0, ${hub.id}, ${peerB.id},
            NULL, 1, NULL, NULL, 'Active beyond 50', 'msg',
            'consult', '[]', NULL, 'direct',
            'launching', ${peerB.pinnedThreadId!}, NULL, 1, ${now + 60_000},
            NULL, NULL, ${now - 100_000}, ${now - 100_000}
          )
        `;
        yield* sql`
          UPDATE xtwork_squad_members
          SET status = 'stopped'
          WHERE squad_id = ${squad.id} AND leader_id = ${peerB.id}
        `;
        const prepBlocked = yield* squads.prepareArchiveForLeader(peerB.id);
        expect(prepBlocked.blocked).toBe(true);
        if (prepBlocked.blocked) {
          expect(prepBlocked.activeSquadIds).toEqual([]);
          expect(prepBlocked.activeHandoffs.some((h) => h.handoffId === "sqh-beyond-50-launching")).toBe(true);
        }
        const arcBlocked = yield* squads.archiveSquad(squad.id).pipe(Effect.result);
        expect(arcBlocked._tag).toBe("Failure");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-2 Slice 4 gaps: waiting/queued/preparing runs preserved, pre-dispatch 0-row CAS aborts cleanly, exact run.created targetRunId interrupts only own run, approved_scope_hash blocks drifted grants, omitted-projectId counts toward scratch cap, and invalid/foreign itemId rolls back handoff", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-default-r2s4",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-s4"],
          capabilityTier: "full_crew",
        });
        const createdB = yield* leaders.createLeader({
          id: "leader-r2s4-b",
          name: "R2S4 Peer B",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-s4"],
          capabilityTier: "full_crew",
          pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
        });
        const peerB = (yield* leaders.updateLeader(createdB.id, {
          pinnedThreadId: "xtwork-leader-r2s4-b-p1",
        }))!;
        const createdC = yield* leaders.createLeader({
          id: "leader-r2s4-c",
          name: "R2S4 Peer C",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-s4"],
          capabilityTier: "full_crew",
        });
        const peerC = (yield* leaders.updateLeader(createdC.id, {
          pinnedThreadId: "xtwork-leader-r2s4-c-p1",
        }))!;

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const interruptedRunIds: string[] = [];
        let dispatchedCount = 0;
        const runsByThread = new Map<string, Array<{ id: RunId; status: string; userMessageId?: string }>>();

        const orchestrator = {
          getThreadShell: (threadId: ThreadId) =>
            Effect.succeed({
              id: threadId,
              projectId: ProjectId.make("proj-scratch-r2"),
              deletedAt: null,
              archivedAt: null,
            }),
          getThreadRecords: (threadId: ThreadId) =>
            Effect.succeed({ runs: runsByThread.get(threadId as string) ?? [] }),
          dispatch: (cmd: Record<string, unknown>) => {
            if (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel") {
              interruptedRunIds.push(String(cmd.runId));
              const tid = String(cmd.threadId ?? "");
              const rid = String(cmd.runId ?? "");
              const list = runsByThread.get(tid);
              if (list) {
                const nextStatus = cmd.type === "queued-run.cancel" ? "cancelled" : "interrupted";
                runsByThread.set(
                  tid,
                  list.map((r) => (r.id === rid ? { ...r, status: nextStatus } : r)),
                );
              }
              return Effect.succeed({
                sequence: interruptedRunIds.length,
                storedEvents: [
                  {
                    event: {
                      type: cmd.type === "queued-run.cancel" ? "run.cancelled" : "run.interrupted",
                      payload: { id: cmd.runId },
                    },
                  },
                ],
              });
            }
            dispatchedCount += 1;
            const threadKey = String(cmd.threadId);
            const runId = RunId.make(`run-sq-${dispatchedCount}`);
            const list = runsByThread.get(threadKey) ?? [];
            const userMessageId =
              typeof cmd.messageId === "string"
                ? cmd.messageId
                : cmd.initialMessage && typeof cmd.initialMessage === "object"
                  ? String((cmd.initialMessage as Record<string, unknown>).messageId ?? "")
                  : undefined;
            list.push({
              id: runId,
              status: "queued",
              ...(userMessageId ? { userMessageId } : {}),
            });
            runsByThread.set(threadKey, list);
            return Effect.succeed({
              sequence: dispatchedCount,
              storedEvents: [{ event: { type: "run.created", payload: { id: runId } } }],
            });
          },
        } as never;

        const crewScheduler = yield* makeCrewScheduler({ leaders, items, inquiries, orchestrator });
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator,
        });
        const squad = yield* squads.createSquad({
          id: "squad-r2s4",
          name: "R2S4 Squad",
          topology: "bounded_handoff",
          hubLeaderId: hub.id,
          memberLeaderIds: [peerB.id, peerC.id],
        });

        const foreignItem = (yield* items.createItem({
          leaderId: peerB.id,
          title: "Belongs to Peer B",
          doneMeans: "Owned",
        })).item;
        const invalidItemHandoff = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerC.id,
            itemId: foreignItem.id,
            title: "Wrong owner item",
            message: "Should reject",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.result);
        expect(invalidItemHandoff._tag).toBe("Failure");

        runsByThread.set(peerC.pinnedThreadId!, [
          { id: RunId.make("run-user-desktop-existing"), status: "running" },
        ]);
        const queuedRunRes = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerC.id,
          title: "Queued Run Preserved",
          message: "Do not settle queued run",
          callerOrigin: "desktop_user",
        });
        expect(queuedRunRes.status).toBe("launched");
        expect(queuedRunRes.handoff.targetRunId).not.toBeNull();
        expect(queuedRunRes.handoff.targetRunId).not.toBe("run-user-desktop-existing");

        yield* squads.reconcileHandoffs(Date.now());
        expect((yield* squads.getHandoff(queuedRunRes.handoff.handoffId))?.state).toBe("running");

        yield* squads.cancelHandoff(queuedRunRes.handoff.handoffId, "Cancel exact handoff run");
        expect(interruptedRunIds).toContain(queuedRunRes.handoff.targetRunId!);
        expect(interruptedRunIds).not.toContain("run-user-desktop-existing");

        const om1 = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerC.id,
          title: "Omitted proj 1",
          message: "Uses scratch project",
          callerOrigin: "desktop_user",
        });
        expect(om1.handoff.state).toBe("running");
        const om2 = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: peerC.id,
          toLeaderId: peerB.id,
          title: "Omitted proj 2",
          message: "Same scratch project, capped to 1 per project",
          callerOrigin: "desktop_user",
          deferLaunch: true,
        });
        const omReconcile = yield* squads.reconcileHandoffs(Date.now());
        expect(omReconcile.activeByProject["proj-scratch-r2"]).toBe(1);
        expect((yield* squads.getHandoff(om2.handoff.handoffId))?.state).toBe("queued");

        yield* squads.cancelHandoff(om1.handoff.handoffId);
        yield* squads.cancelHandoff(om2.handoff.handoffId);

        yield* leaders.updateLeader(hub.id, { pluginToolPolicy: { mode: "none" } });
        const pluginEsc = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peerB.id,
          title: "Plugin Hash Guard",
          message: "Single plugin approved initially",
          projectId: "proj-s4",
          callerOrigin: "desktop_user",
        });
        expect(pluginEsc.status).toBe("pending_approval");
        yield* leaders.updateLeader(peerB.id, {
          pluginToolPolicy: { mode: "allowlist", tools: ["todo__list", "obsidian__write"] },
        });
        const driftedApprove = yield* squads
          .approvePendingHandoff({
            handoffId: pluginEsc.handoff.handoffId,
            leaderId: hub.id,
          })
          .pipe(Effect.result);
        expect(driftedApprove._tag).toBe("Failure");
        expect((yield* squads.getHandoff(pluginEsc.handoff.handoffId))?.state).toBe("cancelled");

        yield* leaders.updateLeader(peerB.id, { pluginToolPolicy: { mode: "inherit" } });
        const dispatchesBeforeZeroCas = dispatchedCount;
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-zero-cas', ${squad.id}, 999, ${hub.id}, ${peerC.id},
            NULL, 1, NULL, 'proj-s4', 'proj-s4',
            'Zero CAS row', 'Should not dispatch', 'consult', '[]', NULL,
            'direct', NULL, 'cancelled', NULL, NULL,
            5, ${Date.now() + 60_000}, 'cancelled', NULL, ${Date.now()}, ${Date.now()}
          )
        `;
        yield* squads.reconcileHandoffs(Date.now());
        expect(dispatchedCount).toBe(dispatchesBeforeZeroCas);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-3 Slice 4 gaps: starting orchestrator status keeps handoff running, 90s transient getThreadRecords error skips fail settlement, legacy effective_project_id backfill blocks same-project task, NULL-hash legacy owner_once & sender hash drift fail closed, queued revocation clears grant across all 4 MCP tools, HTTP approval drift cancels both handoff and inquiry, and live pre-dispatch 0-row CAS aborts dispatch and returns cancelled", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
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
          project_id TEXT,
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
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-default-r3s4",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-mig"],
          capabilityTier: "full_crew",
        });
        const peer = (yield* leaders.createLeader({
          id: "leader-r3s4-peer",
          name: "R3S4 Peer",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-mig"],
          capabilityTier: "full_crew",
        }))!;
        const peerUpdated = (yield* leaders.updateLeader(peer.id, {
          pinnedThreadId: "xtwork-leader-r3s4-peer-p1",
        }))!;
        const peer2 = (yield* leaders.createLeader({
          id: "leader-r3s4-peer2",
          name: "R3S4 Peer 2",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-mig"],
          capabilityTier: "full_crew",
        }))!;
        const peer2Updated = (yield* leaders.updateLeader(peer2.id, {
          pinnedThreadId: "xtwork-leader-r3s4-peer2-p1",
        }))!;

        const migNow = Date.now();
        yield* sql`
          INSERT INTO xtwork_squads (
            id, name, description, topology, hub_leader_id, max_hops, sequence, frozen_items_json, status, created_at, updated_at
          ) VALUES ('sq-mig', 'Legacy Squad', '', 'bounded_handoff', ${hub.id}, 1, 1, '[]', 'active', ${migNow}, ${migNow})
        `;
        yield* sql`
          INSERT INTO xtwork_squad_members (squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at)
          VALUES
            ('sq-mig', ${hub.id}, 'hub', 'active', 0, '[]', ${migNow}, ${migNow}),
            ('sq-mig', ${peerUpdated.id}, 'member', 'active', 0, '[]', ${migNow}, ${migNow}),
            ('sq-mig', ${peer2Updated.id}, 'member', 'active', 0, '[]', ${migNow}, ${migNow})
        `;
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, title, message,
            requested_action, escalation_reasons_json, inquiry_id, approval_grant, approved_scope_hash,
            state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
            outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-legacy-omitted-running', 'sq-mig', 1, ${hub.id}, ${peerUpdated.id},
            NULL, 1, NULL, NULL, 'Legacy active omitted proj', 'Keep occupying proj-mig',
            'consult', '[]', NULL, 'direct', NULL,
            'running', ${peerUpdated.pinnedThreadId!}, ${"run-legacy-starting"}, 1, NULL,
            NULL, NULL, ${migNow}, ${migNow}
          )
        `;

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        let throwThreadRecords = false;
        let snapshotThreads: AgentAwarenessThread[] = [];
        let dispatchCalls = 0;

        const sharedOrch = {
          getThreadShell: () =>
            Effect.succeed({
              id: ThreadId.make(peerUpdated.pinnedThreadId!),
              projectId: ProjectId.make("proj-mig"),
              deletedAt: null,
              archivedAt: null,
            }),
          getThreadRecords: () => {
            if (throwThreadRecords) {
              return Effect.fail(new Error("transient orchestrator read error"));
            }
            return Effect.succeed({
              runs: [{ id: RunId.make("run-legacy-starting"), status: "starting" }],
            });
          },
          dispatch: () => {
            dispatchCalls += 1;
            return Effect.succeed({
              sequence: dispatchCalls,
              storedEvents: [{ event: { type: "run.created", payload: { id: RunId.make(`run-s4-r3-${dispatchCalls}`) } } }],
            });
          },
        } as never;

        let casRaceArmed = false;
        const casWrappedLeaders = {
          ...leaders,
          getLeader: (leaderId: string) =>
            Effect.gen(function* () {
              if (casRaceArmed) {
                const launchingRace = yield* sql<{ readonly handoffId: string }>`
                  SELECT handoff_id AS "handoffId"
                  FROM xtwork_squad_handoffs
                  WHERE title = 'CAS Race Cancel' AND state = 'launching'
                  LIMIT 1
                `;
                if (launchingRace.length > 0) {
                  casRaceArmed = false;
                  yield* sql`
                    UPDATE xtwork_squad_handoffs
                    SET state = 'cancelled',
                      approval_grant = 'none',
                      lease_epoch = lease_epoch + 1,
                      lease_expires_at = NULL,
                      outcome = 'cancelled in pre-dispatch CAS race',
                      updated_at = ${Date.now()}
                    WHERE handoff_id = ${launchingRace[0]!.handoffId}
                  `;
                }
              }
              return yield* leaders.getLeader(leaderId);
            }),
        } as typeof leaders;

        const crewScheduler = yield* makeCrewScheduler({
          leaders: casWrappedLeaders,
          items,
          inquiries,
          orchestrator: sharedOrch,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          } as never,
        });
        const squads = yield* makeSquadStore({
          leaders: casWrappedLeaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: sharedOrch,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: snapshotThreads }),
          } as never,
        });

        const backfilled = yield* squads.getHandoff("sqh-legacy-omitted-running");
        expect(backfilled?.effectiveProjectId).toBe("proj-mig");

        const slotUsage = yield* squads.getActiveSlotUsage(Date.now());
        expect(slotUsage.activeCount).toBe(1);
        expect(slotUsage.activeByProject["proj-mig"]).toBe(1);

        snapshotThreads = [
          makeThreadSnapshot({
            id: peerUpdated.pinnedThreadId!,
            projectId: "proj-mig",
            title: "Starting Phase Preserved",
            status: "running",
            activityRunStatus: "starting",
          }),
        ];
        const secondProjMig = yield* squads.requestHandoff({
          squadId: "sq-mig",
          fromLeaderId: hub.id,
          toLeaderId: peer2Updated.id,
          projectId: "proj-mig",
          title: "Queued Behind Backfilled Row",
          message: "Must queue on proj-mig",
          callerOrigin: "desktop_user",
        });
        expect(secondProjMig.status).toBe("queued");
        expect((yield* squads.getHandoff("sqh-legacy-omitted-running"))?.state).toBe("running");

        throwThreadRecords = true;
        yield* squads.reconcileHandoffs(migNow + 95_000);
        expect((yield* squads.getHandoff("sqh-legacy-omitted-running"))?.state).toBe("running");
        throwThreadRecords = false;

        yield* squads.cancelHandoff(secondProjMig.handoff.handoffId);

        const dispatchesBeforeCasRace = dispatchCalls;
        casRaceArmed = true;
        const casOutcome = yield* squads.requestHandoff({
          squadId: "sq-mig",
          fromLeaderId: hub.id,
          toLeaderId: peer2Updated.id,
          projectId: "proj-cas-free",
          title: "CAS Race Cancel",
          message: "Cancelled between reservation and claim",
          callerOrigin: "desktop_user",
        });
        casRaceArmed = false;
        expect(casOutcome.status).toBe("cancelled");
        expect(casOutcome.handoff.state).toBe("cancelled");
        expect(dispatchCalls).toBe(dispatchesBeforeCasRace);

        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'completed', target_run_id = NULL, lease_expires_at = NULL
          WHERE handoff_id = 'sqh-legacy-omitted-running'
        `;
        snapshotThreads = [];

        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-legacy-null-hash', 'sq-mig', 10, ${hub.id}, ${peerUpdated.id},
            NULL, 1, NULL, 'proj-mig', 'proj-mig',
            'Legacy NULL Hash Owner Once', 'Must cancel fail-closed on dequeue',
            'consult', '[]', NULL, 'owner_once', NULL,
            'queued', NULL, NULL, 0, NULL, NULL, NULL, ${Date.now()}, ${Date.now()}
          )
        `;
        yield* squads.reconcileHandoffs(Date.now());
        const nullHashAfter = yield* squads.getHandoff("sqh-legacy-null-hash");
        expect(nullHashAfter?.state).toBe("cancelled");
        expect(nullHashAfter?.approvalGrant).toBe("none");

        yield* leaders.updateLeader(hub.id, {
          capabilityTier: "scoped_dispatch",
          dispatchProjectIds: ["proj-mig"],
          pluginToolPolicy: { mode: "none" },
        });
        const slotFiller = yield* squads.requestHandoff({
          squadId: "sq-mig",
          fromLeaderId: peer2Updated.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-busy-1",
          title: "Fill Project Slot 1",
          message: "Keep proj-busy-1 occupied",
          callerOrigin: "desktop_user",
        });
        expect(slotFiller.status).toBe("launched");

        yield* leaders.updateLeader(hub.id, { pluginToolPolicy: { mode: "none" } });
        yield* leaders.updateLeader(peerUpdated.id, {
          capabilityTier: "scoped_dispatch",
          dispatchProjectIds: ["proj-busy-1"],
          pluginToolPolicy: { mode: "none" },
        });
        const queuedRevokeEsc = yield* squads.requestHandoff({
          squadId: "sq-mig",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-busy-1",
          requestedAction: "dispatch",
          title: "Confidential Queued Grant",
          message: "Top secret queued body that must hide if cancelled",
          callerOrigin: "desktop_user",
        });
        expect(queuedRevokeEsc.status).toBe("pending_approval");
        yield* squads.approvePendingHandoff({
          handoffId: queuedRevokeEsc.handoff.handoffId,
          leaderId: hub.id,
        });
        const queuedWithGrant = yield* squads.getHandoff(queuedRevokeEsc.handoff.handoffId);
        expect(queuedWithGrant?.state).toBe("queued");
        expect(queuedWithGrant?.approvalGrant).toBe("owner_once");

        yield* leaders.updateLeader(hub.id, { dispatchProjectIds: ["proj-mig", "proj-extra-from"] });
        yield* squads.reconcileHandoffs(Date.now());
        const cancelledQueuedRev = yield* squads.getHandoff(queuedRevokeEsc.handoff.handoffId);
        expect(cancelledQueuedRev?.state).toBe("cancelled");
        expect(cancelledQueuedRev?.approvalGrant).toBe("none");
        expect(cancelledQueuedRev?.targetThreadId).toBeNull();

        const patrols = yield* makeNavigatorPatrolService({ leaders, items });
        const mcpRuntime = {
          leaders,
          items,
          inquiries,
          home: new XtworkNavigatorHome(tmpdir()),
          crewScheduler,
          patrols,
          squads,
        };
        const freezeTargetItem = (yield* items.createItem({
          leaderId: hub.id,
          title: "Freeze Check Item",
          doneMeans: "Checked",
        })).item;
        for (const [toolName, args] of [
          ["navigator__squads_list", {}],
          ["navigator__squad_get", { squadId: "sq-mig" }],
          ["navigator__squad_freeze_item", { squadId: "sq-mig", itemId: freezeTargetItem.id, frozen: true }],
          ["navigator__squad_stop_member", { squadId: "sq-mig", targetLeaderId: peerUpdated.id }],
        ] as const) {
          const mcpOut = yield* runNavigatorTool(
            mcpRuntime,
            { threadId: peerUpdated.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerUpdated.id },
            toolName,
            args,
          );
          expect(mcpOut.isError).not.toBe(true);
          expect(JSON.stringify(mcpOut)).not.toContain("Confidential Queued Grant");
          expect(JSON.stringify(mcpOut)).not.toContain("Top secret queued body that must hide if cancelled");
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );

    const tempHttpDir = await mkdtemp(join(tmpdir(), "xtwork-slice4-r3-http-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const depsLayer = Layer.mergeAll(
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(ServerConfig, { stateDir: tempHttpDir } as never),
            Layer.succeed(OrchestratorV2, {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-h1"), title: "H1" } as never,
                  { id: ProjectId.make("proj-h2"), title: "H2" } as never,
                ]),
              getShell: (id: ProjectId) =>
                Effect.succeed(Option.some({ id, title: id } as never)),
            } as never),
          );
          const serviceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
          const desktopApp = Layer.mergeAll(
            xtworkImRoute,
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(
            Layer.provideMerge(serviceLayer),
            Layer.provideMerge(makeDynamicAuthLayer(() => "desktop-bootstrap")),
            Layer.provideMerge(NodeServices.layer),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(desktopApp as never, { disableLogger: true });
          const callHttp = async (method: string, path: string, body?: Record<string, unknown>) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  authorization: "Bearer test-token",
                  ...(body ? { "content-type": "application/json" } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };
          try {
            yield* Effect.promise(() => callHttp("GET", "leaders"));
            const runtime = getActiveNavigatorControlPlaneRuntime()!;
            const hub = (yield* runtime.leaders.updateLeader("leader-default", {
              pinnedThreadId: "xtwork-leader-default-http-r3s4",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-h1"],
              pluginToolPolicy: { mode: "none" },
            }))!;
            const peer = yield* runtime.leaders.createLeader({
              id: "leader-http-r3s4-peer",
              name: "HTTP Peer",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-h1"],
              pluginToolPolicy: { mode: "none" },
            });
            const updatedPeer = (yield* runtime.leaders.updateLeader(peer.id, {
              pinnedThreadId: "xtwork-leader-http-r3s4-peer-p1",
            }))!;
            const sq = yield* runtime.squads!.createSquad({
              id: "sq-http-drift",
              name: "HTTP Drift Squad",
              hubLeaderId: hub.id,
              memberLeaderIds: [updatedPeer.id],
            });
            const esc = yield* runtime.squads!.requestHandoff({
              squadId: sq.id,
              fromLeaderId: hub.id,
              toLeaderId: updatedPeer.id,
              projectId: "proj-h2",
              requestedAction: "dispatch",
              title: "Sender Drift HTTP 409",
              message: "Commit both cancellations on 409",
              callerOrigin: "desktop_user",
            });
            expect(esc.status).toBe("pending_approval");
            yield* runtime.leaders.updateLeader(hub.id, {
              dispatchProjectIds: ["proj-h1", "proj-sender-drifted"],
              pluginToolPolicy: { mode: "allowlist", tools: ["todo__list"] },
            });
            const driftRes = yield* Effect.promise(() =>
              callHttp("POST", `leaders/${hub.id}/inquiries/${esc.inquiry!.id}/decide`, {
                expectedPayloadHash: esc.inquiry!.payloadHash,
                decision: "accepted",
              }),
            );
            expect(driftRes.status).toBe(409);
            expect((yield* runtime.squads!.getHandoff(esc.handoff.handoffId))?.state).toBe("cancelled");
            expect((yield* runtime.inquiries!.getInquiry(esc.inquiry!.id))?.status).toBe("cancelled");
          } finally {
            setActiveXtworkPolicyHook(undefined);
            setActiveNavigatorControlPlaneRuntime(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempHttpDir, { recursive: true, force: true });
    }
  });

  it("closes Round-4 Slice 4 gaps: pre-dispatch revocation clears grant and hides confidential body, requestHandoff returns launching on contested lease, stopMember/setItemFrozen/cancel send queued-run.cancel, 90s reconcile handles transient vs ProjectionStoreThreadNotFoundError and cancelled/interrupted runs, startup backfill prefers getThreadShell projectId over mutated leader default, and HTTP 409 cancel tx failure returns 500", async () => {
    const { ProjectionStoreThreadNotFoundError } = await import("../orchestration-v2/ProjectionStore.ts");
    const { XtworkNavigatorHome } = await import("./XtworkNavigatorHome.ts");

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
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
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-default-r4s4",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-r4-ok", "proj-r4-b", "proj-r4-c"],
          capabilityTier: "scoped_dispatch",
        });
        const peer = yield* leaders.createLeader({
          id: "leader-r4s4-peer",
          name: "R4S4 Peer",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-r4-ok", "proj-r4-b", "proj-r4-c"],
          capabilityTier: "scoped_dispatch",
        });
        const peerUpdated = (yield* leaders.updateLeader(peer.id, {
          pinnedThreadId: "xtwork-leader-r4s4-peer-p1",
        }))!;
        const peer2 = yield* leaders.createLeader({
          id: "leader-r4s4-peer2",
          name: "R4S4 Peer 2",
          awarenessScope: { kind: "all_local", projectIds: [] },
          dispatchProjectIds: ["proj-r4-ok", "proj-r4-b", "proj-r4-c"],
          capabilityTier: "scoped_dispatch",
        });
        const peer2Updated = (yield* leaders.updateLeader(peer2.id, {
          pinnedThreadId: "xtwork-leader-r4s4-peer2-p1",
        }))!;

        const bfNow = Date.now();
        yield* sql`
          INSERT INTO xtwork_squads (
            id, name, description, topology, hub_leader_id, max_hops, sequence, frozen_items_json, status, created_at, updated_at
          ) VALUES ('sq-r4s4', 'Round4 Squad', '', 'bounded_handoff', ${hub.id}, 1, 1, '[]', 'active', ${bfNow}, ${bfNow})
        `;
        yield* sql`
          INSERT INTO xtwork_squad_members (squad_id, leader_id, role_label, status, stopped_through_sequence, frozen_items_json, joined_at, updated_at)
          VALUES
            ('sq-r4s4', ${hub.id}, 'hub', 'active', 0, '[]', ${bfNow}, ${bfNow}),
            ('sq-r4s4', ${peerUpdated.id}, 'member', 'active', 0, '[]', ${bfNow}, ${bfNow}),
            ('sq-r4s4', ${peer2Updated.id}, 'member', 'active', 0, '[]', ${bfNow}, ${bfNow})
        `;
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, title, message,
            requested_action, escalation_reasons_json, inquiry_id, approval_grant, approved_scope_hash,
            state, target_thread_id, target_run_id, lease_epoch, lease_expires_at,
            outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-legacy-shell-backfill', 'sq-r4s4', 1, ${hub.id}, ${peerUpdated.id},
            NULL, 1, NULL, 'Backfill Thread Shell Priority', 'Prefer projection thread shell',
            'consult', '[]', NULL, 'direct', NULL,
            'running', 'thread-legacy-shell-backfill', 'run-legacy-bf', 1, NULL,
            NULL, NULL, ${bfNow}, ${bfNow}
          )
        `;

        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();

        const recordsMode = new Map<
          string,
          | { readonly kind: "runs"; readonly runs: Array<{ id: RunId; status: string }> }
          | { readonly kind: "transient"; readonly msg: string }
          | { readonly kind: "not_found" }
        >();
        const dispatchedCmds: Array<Record<string, unknown>> = [];
        let runSeq = 0;
        let revokeTitleOnPreDispatch: string | null = null;
        let stealLeaseTitleOnPreDispatch: string | null = null;

        const wrappedLeaders = {
          ...leaders,
          persistPolicyBeforeLaunch: (input: Parameters<typeof leaders.persistPolicyBeforeLaunch>[0]) =>
            Effect.gen(function* () {
              yield* leaders.persistPolicyBeforeLaunch(input);
              if (revokeTitleOnPreDispatch) {
                const targetTitle = revokeTitleOnPreDispatch;
                const rows = yield* sql<{ readonly handoffId: string }>`
                  SELECT handoff_id AS "handoffId"
                  FROM xtwork_squad_handoffs
                  WHERE title = ${targetTitle} AND state = 'launching'
                  LIMIT 1
                `;
                if (rows.length > 0) {
                  revokeTitleOnPreDispatch = null;
                  yield* leaders.updateLeader(hub.id, { dispatchProjectIds: [] });
                }
              }
              if (stealLeaseTitleOnPreDispatch) {
                const targetTitle = stealLeaseTitleOnPreDispatch;
                const rows = yield* sql<{ readonly handoffId: string }>`
                  SELECT handoff_id AS "handoffId"
                  FROM xtwork_squad_handoffs
                  WHERE title = ${targetTitle} AND state = 'launching'
                  LIMIT 1
                `;
                if (rows.length > 0) {
                  stealLeaseTitleOnPreDispatch = null;
                  yield* sql`
                    UPDATE xtwork_squad_handoffs
                    SET lease_epoch = lease_epoch + 1,
                        lease_expires_at = ${Date.now() + 60_000},
                        updated_at = ${Date.now()}
                    WHERE handoff_id = ${rows[0]!.handoffId}
                  `;
                }
              }
            }),
        } as typeof leaders;

        const sharedOrch = {
          getThreadShell: (tid: ThreadId) =>
            tid === ThreadId.make("thread-legacy-shell-backfill")
              ? Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-shell-exact"),
                  deletedAt: null,
                  archivedAt: null,
                })
              : Effect.succeed(null),
          getThreadRecords: (tid: ThreadId) => {
            const mode = recordsMode.get(tid as string);
            if (!mode || mode.kind === "runs") {
              return Effect.succeed({ runs: mode?.runs ?? [] });
            }
            if (mode.kind === "transient") {
              return Effect.fail(new Error(mode.msg));
            }
            return Effect.fail(new ProjectionStoreThreadNotFoundError({ threadId: tid }));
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
              return Effect.succeed({
                sequence: dispatchedCmds.length,
                storedEvents: [
                  {
                    event: {
                      type: cmd.type === "queued-run.cancel" ? "run.cancelled" : "run.interrupted",
                      payload: { id: cmd.runId },
                    },
                  },
                ],
              });
            }
            runSeq += 1;
            return Effect.succeed({
              sequence: dispatchedCmds.length,
              storedEvents: [{ event: { type: "run.created", payload: { id: RunId.make(`run-r4s4-${runSeq}`) } } }],
            });
          },
        } as never;

        const projection = {
          getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
          getThreadShell: (tid: ThreadId) =>
            tid === ThreadId.make("thread-legacy-shell-backfill")
              ? Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-shell-exact"),
                  deletedAt: null,
                  archivedAt: null,
                })
              : Effect.succeed(null),
        } as never;

        const crewScheduler = yield* makeCrewScheduler({
          leaders: wrappedLeaders,
          items,
          inquiries,
          orchestrator: sharedOrch,
          projection,
        });
        const squads = yield* makeSquadStore({
          leaders: wrappedLeaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: sharedOrch,
          projection,
        });

        const backfilledRow = yield* squads.getHandoff("sqh-legacy-shell-backfill");
        expect(backfilledRow?.effectiveProjectId).toBe("proj-shell-exact");
        yield* sql`
          UPDATE xtwork_squad_handoffs
          SET state = 'completed', target_run_id = NULL, lease_expires_at = NULL
          WHERE handoff_id = 'sqh-legacy-shell-backfill'
        `;

        revokeTitleOnPreDispatch = "Confidential PreDispatch Secret";
        const secretBody = "Super confidential message that must stay hidden when revoked before dispatch";
        const callsBeforePreRevoke = dispatchedCmds.length;
        const preRevoked = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-ok",
          title: "Confidential PreDispatch Secret",
          message: secretBody,
          callerOrigin: "desktop_user",
        });
        expect(preRevoked.status).toBe("cancelled");
        expect(preRevoked.handoff.approvalGrant).toBe("none");
        expect(preRevoked.handoff.targetThreadId).toBeNull();
        expect(dispatchedCmds.length).toBe(callsBeforePreRevoke);

        const patrols = yield* makeNavigatorPatrolService({ leaders, items });
        const mcpRuntime = {
          leaders,
          items,
          inquiries,
          home: new XtworkNavigatorHome(tmpdir()),
          crewScheduler,
          patrols,
          squads,
        };
        const freezeItem = (yield* items.createItem({
          leaderId: hub.id,
          title: "Freeze Item R4",
          doneMeans: "Done",
        })).item;
        for (const [toolName, args] of [
          ["navigator__squads_list", {}],
          ["navigator__squad_get", { squadId: "sq-r4s4" }],
          ["navigator__squad_freeze_item", { squadId: "sq-r4s4", itemId: freezeItem.id, frozen: true }],
          ["navigator__squad_stop_member", { squadId: "sq-r4s4", targetLeaderId: peerUpdated.id }],
        ] as const) {
          const mcpOut = yield* runNavigatorTool(
            mcpRuntime,
            { threadId: peerUpdated.pinnedThreadId!, triggerOrigin: "desktop_user", leaderId: peerUpdated.id },
            toolName,
            args,
          );
          expect(mcpOut.isError).not.toBe(true);
          expect(JSON.stringify(mcpOut)).not.toContain("Confidential PreDispatch Secret");
          expect(JSON.stringify(mcpOut)).not.toContain(secretBody);
        }

        yield* sql`
          UPDATE xtwork_squad_members
          SET status = 'active', stopped_through_sequence = 0, updated_at = ${Date.now()}
          WHERE squad_id = 'sq-r4s4'
        `;
        yield* leaders.updateLeader(hub.id, { dispatchProjectIds: ["proj-r4-ok", "proj-r4-b", "proj-r4-c"] });

        stealLeaseTitleOnPreDispatch = "Contested Launching Lease";
        const leaseOut = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-b",
          title: "Contested Launching Lease",
          message: "Lease stolen so state stays launching",
          callerOrigin: "desktop_user",
        });
        expect(leaseOut.status).toBe("launching");
        expect(leaseOut.handoff.state).toBe("launching");
        yield* squads.cancelHandoff(leaseOut.handoff.handoffId);

        const queuedCancelTarget = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-ok",
          title: "Queued Run Interrupt Check",
          message: "Cancel queued run properly",
          callerOrigin: "desktop_user",
        });
        expect(queuedCancelTarget.status).toBe("launched");
        recordsMode.set(peerUpdated.pinnedThreadId!, {
          kind: "runs",
          runs: [{ id: RunId.make(queuedCancelTarget.handoff.targetRunId!), status: "queued" }],
        });
        yield* squads.cancelHandoff(queuedCancelTarget.handoff.handoffId);
        expect(
          dispatchedCmds.some(
            (cmd) =>
              cmd.type === "queued-run.cancel" &&
              cmd.threadId === peerUpdated.pinnedThreadId &&
              cmd.runId === queuedCancelTarget.handoff.targetRunId,
          ),
        ).toBe(true);

        const stopQueuedH = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-ok",
          title: "StopMember Queued Cancel",
          message: "stopMember sends queued-run.cancel",
          callerOrigin: "desktop_user",
        });
        recordsMode.set(peerUpdated.pinnedThreadId!, {
          kind: "runs",
          runs: [{ id: RunId.make(stopQueuedH.handoff.targetRunId!), status: "queued" }],
        });
        yield* squads.stopMember({
          squadId: "sq-r4s4",
          leaderId: peerUpdated.id,
        });
        expect(
          dispatchedCmds.some(
            (cmd) =>
              cmd.type === "queued-run.cancel" &&
              cmd.threadId === peerUpdated.pinnedThreadId &&
              cmd.runId === stopQueuedH.handoff.targetRunId,
          ),
        ).toBe(true);

        yield* sql`
          UPDATE xtwork_squad_members
          SET status = 'active', stopped_through_sequence = 0, updated_at = ${Date.now()}
          WHERE squad_id = 'sq-r4s4' AND leader_id = ${peerUpdated.id}
        `;
        const freezeItemH = (yield* items.createItem({
          leaderId: hub.id,
          title: "Freeze Interrupt Item",
          doneMeans: "Check freeze interrupt",
        })).item;
        const freezeQueuedH = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peer2Updated.id,
          itemId: freezeItemH.id,
          projectId: "proj-r4-b",
          title: "FreezeItem Queued Cancel",
          message: "setItemFrozen sends queued-run.cancel",
          callerOrigin: "desktop_user",
        });
        recordsMode.set(peer2Updated.pinnedThreadId!, {
          kind: "runs",
          runs: [{ id: RunId.make(freezeQueuedH.handoff.targetRunId!), status: "queued" }],
        });
        yield* squads.setItemFrozen({
          squadId: "sq-r4s4",
          leaderId: peer2Updated.id,
          itemId: freezeItemH.id,
          frozen: true,
        });
        expect(
          dispatchedCmds.some(
            (cmd) =>
              cmd.type === "queued-run.cancel" &&
              cmd.threadId === peer2Updated.pinnedThreadId &&
              cmd.runId === freezeQueuedH.handoff.targetRunId,
          ),
        ).toBe(true);

        const graceH = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-c",
          title: "Grace Reconcile R4",
          message: "Transient vs ProjectionStoreThreadNotFoundError",
          callerOrigin: "desktop_user",
        });
        expect(graceH.status).toBe("launched");

        recordsMode.set(peerUpdated.pinnedThreadId!, { kind: "transient", msg: "temporary sqlite error" });
        yield* squads.reconcileHandoffs(graceH.handoff.updatedAt + 95_000);
        expect((yield* squads.getHandoff(graceH.handoff.handoffId))?.state).toBe("running");

        recordsMode.set(peerUpdated.pinnedThreadId!, { kind: "not_found" });
        yield* squads.reconcileHandoffs(graceH.handoff.updatedAt + 96_000);
        expect((yield* squads.getHandoff(graceH.handoff.handoffId))?.state).toBe("failed");

        const termCancelH = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peerUpdated.id,
          projectId: "proj-r4-c",
          title: "Terminal Cancelled Handoff",
          message: "Map cancelled",
          callerOrigin: "desktop_user",
        });
        recordsMode.set(peerUpdated.pinnedThreadId!, {
          kind: "runs",
          runs: [{ id: RunId.make(termCancelH.handoff.targetRunId!), status: "cancelled" }],
        });
        yield* squads.reconcileHandoffs(Date.now());
        expect((yield* squads.getHandoff(termCancelH.handoff.handoffId))?.state).toBe("cancelled");

        const termIntH = yield* squads.requestHandoff({
          squadId: "sq-r4s4",
          fromLeaderId: hub.id,
          toLeaderId: peer2Updated.id,
          projectId: "proj-r4-c",
          title: "Terminal Interrupted Handoff",
          message: "Map interrupted",
          callerOrigin: "desktop_user",
        });
        recordsMode.set(peer2Updated.pinnedThreadId!, {
          kind: "runs",
          runs: [{ id: RunId.make(termIntH.handoff.targetRunId!), status: "interrupted" }],
        });
        yield* squads.reconcileHandoffs(Date.now());
        expect((yield* squads.getHandoff(termIntH.handoff.handoffId))?.state).toBe("cancelled");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );

    const tempHttp409Dir = await mkdtemp(join(tmpdir(), "xtwork-slice4-r4-http-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const depsLayer = Layer.mergeAll(
            Layer.succeed(SqlClient.SqlClient, sql),
            Layer.succeed(ServerConfig, { stateDir: tempHttp409Dir } as never),
            Layer.succeed(OrchestratorV2, {
              getThreadShell: () => Effect.succeed(null),
              getThreadRecords: () => Effect.succeed({ runs: [] }),
              dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
            } as never),
            Layer.succeed(ProjectStoreV2, {
              listShells: () =>
                Effect.succeed([
                  { id: ProjectId.make("proj-h1"), title: "H1" } as never,
                  { id: ProjectId.make("proj-h2"), title: "H2" } as never,
                ]),
              getShell: (id: ProjectId) => Effect.succeed(Option.some({ id, title: id } as never)),
            } as never),
          );
          const serviceLayer = xtworkImLayer.pipe(Layer.provide(depsLayer));
          const desktopApp = Layer.mergeAll(xtworkImRoute, HttpPlatform.layer, Etag.layerWeak).pipe(
            Layer.provideMerge(serviceLayer),
            Layer.provideMerge(makeDynamicAuthLayer(() => "desktop-bootstrap")),
            Layer.provideMerge(NodeServices.layer),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(desktopApp as never, { disableLogger: true });
          const callHttp = async (method: string, path: string, body?: Record<string, unknown>) => {
            const res = await handler(
              new Request(`http://localhost/api/xtwork/im/${path}`, {
                method,
                headers: {
                  authorization: "Bearer test-token",
                  ...(body ? { "content-type": "application/json" } : {}),
                },
                ...(body ? { body: JSON.stringify(body) } : {}),
              }),
            );
            return { status: res.status, json: (await res.json()) as Record<string, unknown> };
          };
          try {
            yield* Effect.promise(() => callHttp("GET", "leaders"));
            const runtime = getActiveNavigatorControlPlaneRuntime()!;
            const hub = (yield* runtime.leaders.updateLeader("leader-default", {
              pinnedThreadId: "xtwork-leader-default-http-r4s4",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-h1"],
              pluginToolPolicy: { mode: "none" },
            }))!;
            const peer = yield* runtime.leaders.createLeader({
              id: "leader-http-r4s4-peer",
              name: "HTTP Peer R4",
              awarenessScope: { kind: "all_local", projectIds: [] },
              capabilityTier: "scoped_dispatch",
              dispatchProjectIds: ["proj-h1"],
              pluginToolPolicy: { mode: "none" },
            });
            const updatedPeer = (yield* runtime.leaders.updateLeader(peer.id, {
              pinnedThreadId: "xtwork-leader-http-r4s4-peer-p1",
            }))!;
            const sq = yield* runtime.squads!.createSquad({
              id: "sq-http-409-tx-fail",
              name: "HTTP 409 Cancel Fail Squad",
              hubLeaderId: hub.id,
              memberLeaderIds: [updatedPeer.id],
            });
            const esc = yield* runtime.squads!.requestHandoff({
              squadId: sq.id,
              fromLeaderId: hub.id,
              toLeaderId: updatedPeer.id,
              projectId: "proj-h2",
              requestedAction: "dispatch",
              title: "Trigger HTTP 500 On 409 Cancel Fail",
              message: "Surface DB cancel error instead of swallowing via Effect.ignore",
              callerOrigin: "desktop_user",
            });
            expect(esc.status).toBe("pending_approval");
            yield* runtime.leaders.updateLeader(hub.id, {
              dispatchProjectIds: ["proj-h1", "proj-drifted-r4"],
            });
            yield* sql`
              CREATE TRIGGER abort_handoff_cancel_on_409
              BEFORE UPDATE ON xtwork_navigator_inquiries
              WHEN NEW.status = 'cancelled'
              BEGIN
                SELECT RAISE(ABORT, 'forced cancel tx failure');
              END;
            `;
            const failRes = yield* Effect.promise(() =>
              callHttp("POST", `leaders/${hub.id}/inquiries/${esc.inquiry!.id}/decide`, {
                expectedPayloadHash: esc.inquiry!.payloadHash,
                decision: "accepted",
              }),
            );
            expect(failRes.status).toBe(500);
          } finally {
            setActiveXtworkPolicyHook(undefined);
            setActiveNavigatorControlPlaneRuntime(undefined);
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
      );
    } finally {
      await rm(tempHttp409Dir, { recursive: true, force: true });
    }
  });

  it("closes Round-5 Slice 4 gaps: modelSelection resolved before preDispatchCheck, concurrent cancelHandoff sets interrupt_pending without leaking threadId, queued-to-running interrupt fallback holds slot, filterVisibleSquadHandoffs hides failed/cancelled without thread, concurrent setItemFrozen preserves both items, transient startup backfill skips fallback, and missing orchestrator fails cleanly", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const hub = yield* leaders.ensureDefaultLeader();
        yield* leaders.updateLeader(hub.id, {
          pinnedThreadId: "xtwork-leader-leader-default-r5s4",
          awarenessScope: { kind: "projects", projectIds: ["proj-s4"] },
          capabilityTier: "scoped_dispatch",
          dispatchProjectIds: ["proj-s4"],
        });
        const peer = yield* leaders.createLeader({
          id: "leader-r5-s4-peer",
          name: "R5 Peer",
          awarenessScope: { kind: "projects", projectIds: ["proj-s4"] },
          capabilityTier: "propose",
        });
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();

        let settingsGate: Deferred.Deferred<void> | undefined;
        let dispatchGate: Deferred.Deferred<void> | undefined;
        let failAllInterrupts = false;
        let failRunInterruptOnly = false;
        let runStatusForPeer = "queued";
        const dispatchedTypes: string[] = [];
        const sqRunsByThread = new Map<string, Array<{ readonly id: RunId; readonly status: string }>>();

        const orchestratorMock = {
          dispatch: (cmd: {
            readonly type: string;
            readonly threadId?: string;
            readonly runId?: string;
          }) =>
            Effect.gen(function* () {
              if (cmd.type === "thread.create" || cmd.type === "message.dispatch") {
                if (dispatchGate) {
                  yield* Deferred.await(dispatchGate);
                }
                dispatchedTypes.push(cmd.type);
                const runId = RunId.make(`run-s4-${dispatchedTypes.length}`);
                const tid = String(cmd.threadId ?? "");
                sqRunsByThread.set(tid, [{ id: runId, status: runStatusForPeer }]);
                return {
                  sequence: dispatchedTypes.length,
                  storedEvents: [{ event: { type: "run.created" as const, payload: { id: runId } } }],
                };
              }
              if (failAllInterrupts) {
                return yield* imError("transient interrupt failure");
              }
              if (cmd.type === "queued-run.cancel" && runStatusForPeer === "running") {
                return yield* imError("run already started");
              }
              if (failRunInterruptOnly && cmd.type === "run.interrupt") {
                return yield* imError("run.interrupt disabled");
              }
              dispatchedTypes.push(cmd.type);
              const tid = String(cmd.threadId ?? "");
              sqRunsByThread.set(
                tid,
                (sqRunsByThread.get(tid) ?? []).map((r) =>
                  String(r.id) === String(cmd.runId) ? { ...r, status: "cancelled" } : r,
                ),
              );
              return { sequence: dispatchedTypes.length, storedEvents: [] };
            }),
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({ runs: sqRunsByThread.get(String(tid)) ?? [] }),
        } as unknown as OrchestratorV2["Service"];

        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
            getThreadShell: () => Effect.succeed(null),
          } as never,
        });

        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: orchestratorMock,
          settings: {
            getSettings: Effect.gen(function* () {
              if (settingsGate) {
                yield* Deferred.await(settingsGate);
              }
              return { pi: { defaultModel: "xtwork/standard" } };
            }),
          } as never,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
            getThreadShell: () => Effect.succeed(null),
          } as never,
        });

        const squad = yield* squads.createSquad({
          id: "squad-r5-fixes",
          name: "R5 Squad",
          hubLeaderId: hub.id,
          memberLeaderIds: [peer.id],
        });

        const gate1 = yield* Deferred.make<void>();
        settingsGate = gate1;
        const f1 = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peer.id,
            projectId: "proj-s4",
            title: "Cancel During Model Resolve",
            message: "Confidential body 1",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.forkChild);

        let modelPausedHandoffId = "";
        for (let i = 0; i < 40; i += 1) {
          const sqNow = (yield* squads.getSquad(squad.id))!;
          const target = sqNow.handoffs.find((h) => h.title === "Cancel During Model Resolve");
          if (target?.state === "launching") {
            modelPausedHandoffId = target.handoffId;
            break;
          }
          yield* Effect.sleep("5 millis");
        }
        expect(modelPausedHandoffId).not.toBe("");
        yield* squads.cancelHandoff(modelPausedHandoffId, "Cancelled before model ready");
        yield* Deferred.succeed(gate1, undefined);
        settingsGate = undefined;
        const f1Res = yield* Fiber.join(f1);
        expect(f1Res.handoff.state).toBe("cancelled");
        expect(f1Res.handoff.targetThreadId).toBeNull();
        expect(f1Res.handoff.approvalGrant).toBe("none");
        expect(dispatchedTypes).toEqual([]);

        const gate2 = yield* Deferred.make<void>();
        dispatchGate = gate2;
        runStatusForPeer = "running";
        failAllInterrupts = true;
        const f2 = yield* squads
          .requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peer.id,
            projectId: "proj-s4",
            title: "Cancel During Dispatch",
            message: "Secret during dispatch",
            callerOrigin: "desktop_user",
          })
          .pipe(Effect.forkChild);

        let dispatchPausedId = "";
        for (let i = 0; i < 40; i += 1) {
          const sqNow = (yield* squads.getSquad(squad.id))!;
          const target = sqNow.handoffs.find((h) => h.title === "Cancel During Dispatch");
          if (target?.state === "launching") {
            dispatchPausedId = target.handoffId;
            break;
          }
          yield* Effect.sleep("5 millis");
        }
        expect(dispatchPausedId).not.toBe("");
        yield* Effect.sleep("15 millis");
        yield* squads.cancelHandoff(dispatchPausedId, "Concurrent cancel mid-dispatch", {
          skipReconcile: true,
        });
        yield* Deferred.succeed(gate2, undefined);
        dispatchGate = undefined;
        const f2Res = yield* Fiber.join(f2);
        expect(f2Res.handoff.state).toBe("cancelled");
        expect(f2Res.handoff.targetThreadId).toBeNull();
        expect(f2Res.handoff.approvalGrant).toBe("none");
        expect(f2Res.handoff.targetRunId).not.toBeNull();

        const busyUsage = yield* squads.getActiveSlotUsage(yield* Clock.currentTimeMillis);
        expect(busyUsage.activeCount).toBe(1);
        expect(busyUsage.activeByProject["proj-s4"]).toBe(1);

        failAllInterrupts = false;
        yield* squads.reconcileHandoffs(yield* Clock.currentTimeMillis);
        const freeUsage = yield* squads.getActiveSlotUsage(yield* Clock.currentTimeMillis);
        expect(freeUsage.activeCount).toBe(0);
        expect(dispatchedTypes).toContain("run.interrupt");

        const queuedHandoff = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          projectId: "proj-s4",
          title: "Queued To Running Fallback",
          message: "Test fallback",
          callerOrigin: "desktop_user",
        });
        expect(queuedHandoff.status).toBe("launched");
        const qThread = queuedHandoff.handoff.targetThreadId!;
        const qRunId = queuedHandoff.handoff.targetRunId!;
        sqRunsByThread.set(qThread, [{ id: RunId.make(qRunId), status: "queued" }]);
        runStatusForPeer = "running";
        sqRunsByThread.set(qThread, [{ id: RunId.make(qRunId), status: "running" }]);
        failRunInterruptOnly = false;
        const qCancelled = yield* squads.cancelHandoff(queuedHandoff.handoff.handoffId, "Cancel fallback");
        expect(qCancelled.state).toBe("cancelled");
        expect((yield* squads.getActiveSlotUsage(yield* Clock.currentTimeMillis)).activeCount).toBe(0);

        const nowMs = Date.now();
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, state, target_thread_id, target_run_id, lease_epoch,
            lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES
          (
            'sqh-failed-noleak', ${squad.id}, 88, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-s4', 'proj-s4',
            'Lease Failed Hidden', 'Top Secret Body A', 'consult', '[]', NULL,
            'attenuated', 'launching', NULL, NULL, 1,
            ${nowMs - 5_000}, NULL, NULL, ${nowMs - 40_000}, ${nowMs - 40_000}
          ),
          (
            'sqh-legacy-cancelled-hidden', ${squad.id}, 89, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-s4', 'proj-s4',
            'Legacy Cancel Hidden', 'Top Secret Body B', 'consult', '[]', NULL,
            'none', 'cancelled', NULL, NULL, 1,
            NULL, 'cancelled', NULL, ${nowMs - 40_000}, ${nowMs - 40_000}
          )
        `;
        yield* squads.reconcileHandoffs(nowMs);
        const failedHandoff = yield* squads.getHandoff("sqh-failed-noleak");
        expect(failedHandoff?.state).toBe("failed");
        expect(failedHandoff?.approvalGrant).toBe("none");

        const peerUpdated = (yield* leaders.updateLeader(peer.id, {
          pinnedThreadId: "xtwork-leader-r5-s4-peer-pin",
        }))!;
        const runtimeMockR5 = {
          leaders,
          items,
          inquiries,
          squads,
        } as never;
        setActiveNavigatorControlPlaneRuntime(runtimeMockR5);
        try {
          const peerSquadView = yield* runNavigatorTool(
            runtimeMockR5,
            {
              threadId: peerUpdated.pinnedThreadId!,
              triggerOrigin: "desktop_user",
              leaderId: peerUpdated.id,
            },
            "navigator__squad_get",
            { squadId: squad.id },
          );
          const visibleIds = (
            (peerSquadView.structuredContent as { squad: { handoffs: Array<{ handoffId: string }> } }).squad
              .handoffs
          ).map((h) => h.handoffId);
          expect(visibleIds).not.toContain("sqh-failed-noleak");
          expect(visibleIds).not.toContain("sqh-legacy-cancelled-hidden");
        } finally {
          setActiveNavigatorControlPlaneRuntime(undefined);
        }

        const item1 = yield* items.createItem({ leaderId: hub.id, title: "F1", doneMeans: "d1" });
        const item2 = yield* items.createItem({ leaderId: hub.id, title: "F2", doneMeans: "d2" });
        yield* Effect.all(
          [
            squads.setItemFrozen({ squadId: squad.id, itemId: item1.item.id, frozen: true }),
            squads.setItemFrozen({ squadId: squad.id, itemId: item2.item.id, frozen: true }),
          ],
          { concurrency: 2 },
        );
        const frozenSquad = (yield* squads.getSquad(squad.id))!;
        expect(frozenSquad.frozenItems).toContain(item1.item.id);
        expect(frozenSquad.frozenItems).toContain(item2.item.id);

        const noOrchSquads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
        });
        const noOrchRes = yield* noOrchSquads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          projectId: "proj-s4",
          title: "No Orchestrator Fails Cleanly",
          message: "Must not hang as fake running",
          callerOrigin: "desktop_user",
        });
        expect(noOrchRes.status).toBe("failed");
        expect(noOrchRes.handoff.state).toBe("failed");
        expect(noOrchRes.handoff.approvalGrant).toBe("none");
        expect((yield* noOrchSquads.getActiveSlotUsage(Date.now())).activeCount).toBe(0);

        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, state, target_thread_id, target_run_id, lease_epoch,
            lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-backfill-transient', ${squad.id}, 95, ${hub.id}, ${peer.id},
            NULL, 1, NULL, NULL, NULL,
            'Transient Backfill', 'Keep NULL on transient err', 'consult', '[]', NULL,
            'attenuated', 'running', 'th-transient-lookup', 'run-tr', 1,
            NULL, NULL, NULL, ${nowMs}, ${nowMs}
          )
        `;
        yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          projection: {
            getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
            getThreadShell: () => Effect.fail(imError("sqlite transient read failure")),
          } as never,
        });
        const backfillRow = yield* sql<{ readonly effectiveProjectId: string | null }>`
          SELECT effective_project_id AS "effectiveProjectId"
          FROM xtwork_squad_handoffs
          WHERE handoff_id = 'sqh-backfill-transient'
        `;
        expect(backfillRow[0]?.effectiveProjectId).toBeNull();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-6 Slice 4 gaps: hides legacy un-dispatched handoffs lacking targetRunId, revokes grant on lease expiry, aborts dispatch via commit guard, keeps interrupt_pending & archive block until run terminates, and resolves pinned project via projection fallback", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();

        const hub = yield* leaders.createLeader({
          id: "leader-r6-hub",
          name: "R6 Hub",
          awarenessScope: { kind: "projects", projectIds: ["proj-r6-sq"] },
          capabilityTier: "propose",
        });
        const peer = yield* leaders.createLeader({
          id: "leader-r6-peer",
          name: "R6 Peer",
          awarenessScope: { kind: "projects", projectIds: ["proj-r6-sq"] },
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: `xtwork-leader-${hub.id}-main` });
        yield* leaders.updateLeader(peer.id, { pinnedThreadId: `xtwork-leader-${peer.id}-main` });

        const runsByThread = new Map<string, Array<{ id: RunId; status: string; userMessageId?: string }>>();
        const committedCommands: string[] = [];
        let cancelDuringDispatch = false;
        let runSeq = 0;

        const orch = {
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({ runs: runsByThread.get(tid as string) ?? [] }),
          dispatch: (cmd: Record<string, unknown>) =>
            Effect.gen(function* () {
              if (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel") {
                return { sequence: 1, storedEvents: [] };
              }
              const commandId = String(cmd.commandId);
              const threadId = String(cmd.threadId);
              if (cancelDuringDispatch) {
                cancelDuringDispatch = false;
                yield* sql`
                  UPDATE xtwork_squad_handoffs
                  SET state = 'cancelled', lease_epoch = lease_epoch + 1, lease_expires_at = NULL
                  WHERE state = 'launching'
                `;
              }
              expect(hasActiveLaunchCommitGuard(commandId)).toBe(true);
              runSeq += 1;
              const runId = RunId.make(`run-r6-sq-${runSeq}`);
              yield* sql.withTransaction(
                Effect.gen(function* () {
                  yield* bindXtworkRunPolicyInTxn(commandId, threadId, runId);
                  committedCommands.push(commandId);
                  const list = runsByThread.get(threadId) ?? [];
                  list.push({
                    id: runId,
                    status: "running",
                    ...(typeof cmd.messageId === "string" ? { userMessageId: cmd.messageId } : {}),
                  });
                  runsByThread.set(threadId, list);
                }),
              );
              return {
                sequence: runSeq,
                storedEvents: [{ event: { type: "run.created", payload: { id: runId } } }],
              };
            }),
        };

        const projection = {
          getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
          getThreadShell: (tid: ThreadId) =>
            tid === ThreadId.make(`xtwork-leader-${peer.id}-main`)
              ? Effect.succeed({
                  id: tid,
                  projectId: ProjectId.make("proj-r6-sq"),
                  deletedAt: null,
                  archivedAt: null,
                })
              : Effect.succeed(null),
        };

        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          orchestrator: orch as never,
          projection: projection as never,
        });
        const squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          orchestrator: orch as never,
          projection: projection as never,
        });

        const squad = yield* squads.createSquad({
          id: "sq-r6-main",
          name: "R6 Squad",
          topology: "hub_only",
          hubLeaderId: hub.id,
          memberLeaderIds: [peer.id],
        });

        const nowMs = Date.now();
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, state, target_thread_id, target_run_id, lease_epoch,
            lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-legacy-failed-leak', ${squad.id}, 1, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-r6-sq', 'proj-r6-sq',
            'Legacy Secret Failed', 'NEVER SHOW THIS BODY', 'consult', '[]', NULL,
            'attenuated', 'failed', ${`xtwork-leader-${peer.id}-main`}, NULL, 1,
            NULL, 'expired', 'lease expired', ${nowMs - 60_000}, ${nowMs - 60_000}
          ), (
            'sqh-legacy-launching-exp', ${squad.id}, 2, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-r6-sq', 'proj-r6-sq',
            'Legacy Launching Expired', 'NEVER SHOW LAUNCH BODY', 'consult', '[]', NULL,
            'attenuated', 'launching', ${`xtwork-leader-${peer.id}-main`}, NULL, 1,
            ${nowMs - 10_000}, NULL, NULL, ${nowMs - 60_000}, ${nowMs - 60_000}
          )
        `;

        const usageBeforeReconcile = yield* squads.getActiveSlotUsage(nowMs);
        expect(usageBeforeReconcile.activeIds).toContain("sqh-legacy-launching-exp");

        const runtimeStub = {
          leaders,
          items,
          inquiries,
          squads,
        } as never;
        setActiveNavigatorControlPlaneRuntime(runtimeStub);
        try {
          const peerViewBefore = yield* runNavigatorTool(
            runtimeStub,
            {
              threadId: `xtwork-leader-${peer.id}-main`,
              triggerOrigin: "desktop_user",
              leaderId: peer.id,
            },
            "navigator__squad_get",
            { squadId: squad.id },
          );
          const beforeIds = (
            (peerViewBefore.structuredContent as { squad: { handoffs: Array<{ handoffId: string }> } }).squad
              .handoffs
          ).map((h) => h.handoffId);
          expect(beforeIds).not.toContain("sqh-legacy-failed-leak");
          expect(beforeIds).not.toContain("sqh-legacy-launching-exp");

          yield* squads.reconcileHandoffs(nowMs);
          const expiredRow = (yield* squads.getHandoff("sqh-legacy-launching-exp"))!;
          expect(expiredRow.state).toBe("failed");
          expect(expiredRow.approvalGrant).toBe("none");
          expect(expiredRow.targetThreadId).toBeNull();
        } finally {
          setActiveNavigatorControlPlaneRuntime(undefined);
        }

        cancelDuringDispatch = true;
        const aborted = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          title: "Abort In Commit Guard",
          message: "Must not commit when cancelled",
          callerOrigin: "desktop_user",
        });
        expect(aborted.handoff.state).toBe("cancelled");
        expect(aborted.handoff.effectiveProjectId).toBe("proj-r6-sq");
        expect(committedCommands).toHaveLength(0);

        const liveH = yield* squads.requestHandoff({
          squadId: squad.id,
          fromLeaderId: hub.id,
          toLeaderId: peer.id,
          title: "Live Running Handoff",
          message: "Holds slot while stopping",
          callerOrigin: "desktop_user",
        });
        expect(liveH.handoff.state).toBe("running");
        expect(liveH.handoff.effectiveProjectId).toBe("proj-r6-sq");

        yield* squads.cancelHandoff(liveH.handoff.handoffId, "stop live handoff");
        const [pendRow] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending"
          FROM xtwork_squad_handoffs WHERE handoff_id = ${liveH.handoff.handoffId}
        `;
        expect(pendRow?.interruptPending).toBe(1);
        expect((yield* squads.getActiveSlotUsage(Date.now())).activeIds).toContain(liveH.handoff.handoffId);
        expect((yield* squads.prepareArchiveForLeader(peer.id)).blocked).toBe(true);

        const peerRuns = runsByThread.get(`xtwork-leader-${peer.id}-main`)!;
        runsByThread.set(
          `xtwork-leader-${peer.id}-main`,
          peerRuns.map((r) => (r.id === liveH.handoff.targetRunId ? { ...r, status: "interrupted" } : r)),
        );
        yield* squads.reconcileHandoffs(Date.now());
        const [clearedRow] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending"
          FROM xtwork_squad_handoffs WHERE handoff_id = ${liveH.handoff.handoffId}
        `;
        expect(clearedRow?.interruptPending).toBe(0);
        expect((yield* squads.getActiveSlotUsage(Date.now())).activeCount).toBe(0);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-7 Slice 4 gaps: atomic EventSink running commit & run_policies recovery/cancel, concurrent batch launch without starving sibling, transient getThreadShell rejection, and transactional archive recheck during requestHandoff", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const hub = yield* leaders.createLeader({
          id: "leader-r7-sq-hub",
          name: "Hub R7",
          awarenessScope: { kind: "projects", projectIds: ["proj-r7-a", "proj-r7-b"] },
          dispatchProjectIds: ["proj-r7-a", "proj-r7-b"],
          capabilityTier: "scoped_dispatch",
        });
        const peerA = yield* leaders.createLeader({
          id: "leader-r7-sq-pa",
          name: "Peer A R7",
          awarenessScope: { kind: "projects", projectIds: ["proj-r7-a"] },
          dispatchProjectIds: ["proj-r7-a"],
          capabilityTier: "propose",
        });
        const peerB = yield* leaders.createLeader({
          id: "leader-r7-sq-pb",
          name: "Peer B R7",
          awarenessScope: { kind: "projects", projectIds: ["proj-r7-b"] },
          dispatchProjectIds: ["proj-r7-b"],
          capabilityTier: "propose",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r7-sq-hub" });
        yield* leaders.updateLeader(peerA.id, { pinnedThreadId: "xtwork-leader-r7-sq-pa" });
        yield* leaders.updateLeader(peerB.id, { pinnedThreadId: "xtwork-leader-r7-sq-pb" });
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
          const runsByThread = new Map<string, Array<{ id: string; status: string; userMessageId: string }>>();
          let transientShellError = false;
          let holdFirstDispatch: Deferred.Deferred<void> | null = null;
          let firstDispatchBound: Deferred.Deferred<void> | null = null;
          let secondDispatchDone: Deferred.Deferred<void> | null = null;
          let onProjectList: (() => Promise<void>) | null = null;

          const orchestratorMock = {
            getThreadShell: (tid: ThreadId) =>
              transientShellError
                ? Effect.fail(imError("temporary sqlite busy"))
                : Effect.succeed({
                    id: tid,
                    projectId: (tid as string).includes("pb")
                      ? ProjectId.make("proj-r7-b")
                      : ProjectId.make("proj-r7-a"),
                    deletedAt: null,
                  }),
            getThreadRecords: (tid: ThreadId) =>
              Effect.succeed({ runs: runsByThread.get(tid as string) ?? [] }),
            dispatch: (cmd: {
              readonly type: string;
              readonly commandId: string;
              readonly threadId: string;
              readonly messageId?: string;
            }) =>
              Effect.gen(function* () {
                if (cmd.type === "message.dispatch" || cmd.type === "thread.create") {
                  const runId = `run-${cmd.commandId}`;
                  if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                    yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, runId);
                  }
                  const list = runsByThread.get(cmd.threadId) ?? [];
                  list.push({ id: runId, status: "starting", userMessageId: cmd.messageId ?? "" });
                  runsByThread.set(cmd.threadId, list);
                  if (cmd.threadId === "xtwork-leader-r7-sq-pa" && firstDispatchBound && holdFirstDispatch) {
                    yield* Deferred.succeed(firstDispatchBound, undefined);
                    yield* Deferred.await(holdFirstDispatch);
                  }
                  if (cmd.threadId === "xtwork-leader-r7-sq-pb" && secondDispatchDone) {
                    yield* Deferred.succeed(secondDispatchDone, undefined);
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
          };

          const crewScheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: orchestratorMock as never,
          });
          const squads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            orchestrator: orchestratorMock as never,
            projectStore: {
              listShells: () =>
                Effect.promise(async () => {
                  if (onProjectList) {
                    const cb = onProjectList;
                    onProjectList = null;
                    await cb();
                  }
                  return [
                    { id: ProjectId.make("proj-r7-a"), title: "Proj A" },
                    { id: ProjectId.make("proj-r7-b"), title: "Proj B" },
                  ];
                }),
            } as never,
          });

          const squad = yield* squads.createSquad({
            name: "R7 Squad",
            topology: "hub_only",
            hubLeaderId: hub.id,
            memberLeaderIds: [hub.id, peerA.id, peerB.id],
          });

          firstDispatchBound = yield* Deferred.make<void>();
          holdFirstDispatch = yield* Deferred.make<void>();
          const atomicFiber = yield* Effect.forkChild(
            squads.requestHandoff({
              squadId: squad.id,
              fromLeaderId: hub.id,
              toLeaderId: peerA.id,
              title: "Atomic Commit Handoff",
              message: "Cancel right after EventSink commit",
              projectId: "proj-r7-a",
              callerOrigin: "desktop_user",
            }),
          );
          yield* Deferred.await(firstDispatchBound);
          const committedList = (yield* squads.getSquad(squad.id))!.handoffs;
          const committedRow = committedList[0]!;
          expect(committedRow.state).toBe("running");
          expect(committedRow.targetThreadId).toBe("xtwork-leader-r7-sq-pa");
          expect(committedRow.targetRunId).toBeTruthy();

          const cancelledMidFlight = yield* squads.cancelHandoff(committedRow.handoffId, "cancel after commit");
          expect(cancelledMidFlight.state).toBe("cancelled");
          const paRunsAfterCancel = runsByThread.get("xtwork-leader-r7-sq-pa") ?? [];
          expect(paRunsAfterCancel.every((r) => r.status === "interrupted")).toBe(true);
          yield* Deferred.succeed(holdFirstDispatch, undefined);
          yield* Fiber.join(atomicFiber);
          firstDispatchBound = null;
          holdFirstDispatch = null;
          runsByThread.clear();

          const nowBase = yield* Clock.currentTimeMillis;
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r7-policy-rec', ${squad.id}, 90, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, 'proj-r7-a', 'proj-r7-a',
              'Crash Recovery via Policy', 'Secret', 'consult', '[]', NULL,
              'attenuated', NULL, 'launching', NULL, NULL,
              1, ${nowBase - 1000}, NULL, NULL, ${nowBase - 40_000}, ${nowBase - 40_000}
            )
          `;
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r7-policy-rec:e1",
            threadId: "xtwork-leader-r7-sq-pa",
            context: { ...desktopContext, leaderId: peerA.id, triggerOrigin: "auto" },
          });
          yield* leaders.bindRunPolicy(
            "squad-handoff:sqh-r7-policy-rec:e1",
            "xtwork-leader-r7-sq-pa",
            "run-r7-recovered",
          );
          runsByThread.set("xtwork-leader-r7-sq-pa", [
            { id: "run-r7-recovered", status: "starting", userMessageId: "squad-msg:sqh-r7-policy-rec:e1" },
          ]);
          yield* squads.reconcileHandoffs(nowBase);
          const recoveredH = (yield* squads.getHandoff("sqh-r7-policy-rec"))!;
          expect(recoveredH.state).toBe("running");
          expect(recoveredH.targetThreadId).toBe("xtwork-leader-r7-sq-pa");
          expect(recoveredH.targetRunId).toBe("run-r7-recovered");
          yield* squads.cancelHandoff("sqh-r7-policy-rec", "cleanup recovered");
          runsByThread.clear();

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r7-legacy-cancel', ${squad.id}, 91, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, 'proj-r7-a', 'proj-r7-a',
              'Legacy Un-dispatched Cancel', 'Secret', 'consult', '[]', NULL,
              'attenuated', NULL, 'launching', 'xtwork-leader-r7-sq-pa', NULL,
              1, ${nowBase + 30_000}, NULL, NULL, ${nowBase}, ${nowBase}
            )
          `;
          const cancelledLegacy = yield* squads.cancelHandoff("sqh-r7-legacy-cancel", "cancel legacy");
          expect(cancelledLegacy.approvalGrant).toBe("none");
          expect(cancelledLegacy.targetThreadId).toBeNull();

          const qA = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerA.id,
            title: "Batch A Slow",
            message: "Slow A",
            projectId: "proj-r7-a",
            callerOrigin: "desktop_user",
            deferLaunch: true,
          });
          const qB = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerB.id,
            title: "Batch B Sibling",
            message: "Fast B",
            projectId: "proj-r7-b",
            callerOrigin: "desktop_user",
            deferLaunch: true,
          });
          firstDispatchBound = yield* Deferred.make<void>();
          holdFirstDispatch = yield* Deferred.make<void>();
          secondDispatchDone = yield* Deferred.make<void>();
          const batchFiber = yield* Effect.forkChild(squads.reconcileHandoffs(nowBase + 5_000));
          yield* Deferred.await(firstDispatchBound);
          yield* Deferred.await(secondDispatchDone);
          yield* squads.reconcileHandoffs(nowBase + 5_000 + SQUAD_LAUNCH_LEASE_TTL_MS + 1000);
          const bSibling = (yield* squads.getHandoff(qB.handoff.handoffId))!;
          expect(bSibling.state).toBe("running");
          yield* Deferred.succeed(holdFirstDispatch, undefined);
          yield* Fiber.join(batchFiber);
          yield* squads.cancelHandoff(qA.handoff.handoffId, "cleanup A");
          yield* squads.cancelHandoff(qB.handoff.handoffId, "cleanup B");
          firstDispatchBound = null;
          holdFirstDispatch = null;
          secondDispatchDone = null;
          runsByThread.clear();

          transientShellError = true;
          const transientRes = yield* squads
            .requestHandoff({
              squadId: squad.id,
              fromLeaderId: hub.id,
              toLeaderId: peerA.id,
              title: "Transient Shell Err",
              message: "Must not fall back to proj-scratch",
              callerOrigin: "desktop_user",
            })
            .pipe(Effect.result);
          expect(transientRes._tag).toBe("Failure");
          transientShellError = false;

          onProjectList = async () => {
            await runChild(squads.archiveSquad(squad.id));
          };
          const archivedMidReq = yield* squads
            .requestHandoff({
              squadId: squad.id,
              fromLeaderId: hub.id,
              toLeaderId: peerA.id,
              title: "Race With Archive",
              message: "Must reject inside transaction",
              projectId: "proj-r7-b",
              requestedAction: "dispatch",
              callerOrigin: "desktop_user",
            })
            .pipe(Effect.result);
          expect(archivedMidReq._tag).toBe("Failure");
          const remainingPending = yield* inquiries.listInquiries({
            leaderId: hub.id,
            statuses: ["pending"],
          });
          expect(remainingPending).toHaveLength(0);
        } finally {
          setActiveXtworkPolicyHook(undefined);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-8 Slice 4 gaps: cancels/stops/freezes legacy running & launching rows via xtwork_run_policies, boots cleanly when startup backfill hits transient shell error, fails closed on partial transient shell error & snapshot outage with legacy NULL project, and isolates sibling handoff launch failures", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const hub = yield* leaders.createLeader({
          id: "leader-r8-sq-hub",
          name: "R8 Hub",
          awarenessScope: { kind: "projects", projectIds: ["proj-r8-a", "proj-r8-b"] },
          dispatchProjectIds: ["proj-r8-a", "proj-r8-b"],
          capabilityTier: "scoped_dispatch",
        });
        const peerA = yield* leaders.createLeader({
          id: "leader-r8-sq-pa",
          name: "R8 Peer A",
          awarenessScope: { kind: "projects", projectIds: ["proj-r8-a"] },
          dispatchProjectIds: ["proj-r8-a"],
          capabilityTier: "scoped_dispatch",
        });
        const peerB = yield* leaders.createLeader({
          id: "leader-r8-sq-pb",
          name: "R8 Peer B",
          awarenessScope: { kind: "projects", projectIds: ["proj-r8-b"] },
          dispatchProjectIds: ["proj-r8-b"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r8-sq-hub" });
        yield* leaders.updateLeader(peerA.id, { pinnedThreadId: "xtwork-leader-r8-sq-pa" });
        yield* leaders.updateLeader(peerB.id, { pinnedThreadId: "xtwork-leader-r8-sq-pb" });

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
          const runsByThread = new Map<string, Array<{ readonly id: string; status: string; readonly userMessageId: string }>>();
          const interruptedRuns: string[] = [];
          let orchShellTransient = false;
          let projShellReturnsNull = false;
          let snapshotTransient = false;
          let failPeerBPolicy = false;
          let peerADispatchHold: Deferred.Deferred<void> | null = null;
          let peerADispatchEntered: Deferred.Deferred<void> | null = null;

          const orchMock = {
            getThreadShell: (tid: ThreadId) =>
              orchShellTransient
                ? Effect.fail(imError("orch shell transient"))
                : Effect.succeed({
                    id: tid,
                    projectId: (tid as string).includes("pb")
                      ? ProjectId.make("proj-r8-b")
                      : ProjectId.make("proj-r8-a"),
                    deletedAt: null,
                  }),
            getThreadRecords: (tid: ThreadId) =>
              Effect.succeed({ runs: runsByThread.get(tid as string) ?? [] }),
            dispatch: (cmd: { readonly type: string; readonly commandId: string; readonly threadId: string; readonly runId?: string; readonly messageId?: string }) =>
              Effect.gen(function* () {
                if (cmd.type === "message.dispatch" || cmd.type === "thread.create") {
                  const runId = `run-${cmd.commandId}`;
                  if (hasActiveLaunchCommitGuard(cmd.commandId)) {
                    yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, runId);
                  }
                  const list = runsByThread.get(cmd.threadId) ?? [];
                  list.push({ id: runId, status: "running", userMessageId: cmd.messageId ?? "" });
                  runsByThread.set(cmd.threadId, list);
                  if (cmd.threadId === "xtwork-leader-r8-sq-pa" && peerADispatchEntered && peerADispatchHold) {
                    yield* Deferred.succeed(peerADispatchEntered, undefined);
                    yield* Deferred.await(peerADispatchHold);
                  }
                  return {
                    storedEvents: [
                      {
                        event: { type: "run.created" as const, threadId: cmd.threadId, payload: { id: runId } },
                      },
                    ],
                  };
                }
                if (cmd.type === "run.interrupt") {
                  if (cmd.runId) interruptedRuns.push(cmd.runId);
                  const list = runsByThread.get(cmd.threadId) ?? [];
                  runsByThread.set(
                    cmd.threadId,
                    list.map((r) => ({ ...r, status: "interrupted" })),
                  );
                }
                return { storedEvents: [] };
              }),
          };

          const projectionMock = {
            getThreadShell: (tid: ThreadId) =>
              projShellReturnsNull
                ? Effect.succeed(null)
                : Effect.succeed({
                    id: tid,
                    projectId: (tid as string).includes("pb")
                      ? ProjectId.make("proj-r8-b")
                      : ProjectId.make("proj-r8-a"),
                    deletedAt: null,
                  }),
            getAgentAwarenessSnapshot: () =>
              snapshotTransient
                ? Effect.fail(imError("snapshot temporarily unavailable"))
                : Effect.succeed({ snapshotSequence: 1, threads: [] }),
          };

          const leadersForSibling = {
            ...leaders,
            persistPolicyBeforeLaunch: (input: Parameters<typeof leaders.persistPolicyBeforeLaunch>[0]) =>
              failPeerBPolicy && input.threadId === "xtwork-leader-r8-sq-pb"
                ? Effect.fail(imError("injected sqlite write failure for B"))
                : leaders.persistPolicyBeforeLaunch(input),
          };

          const crewScheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            orchestrator: orchMock as never,
            projection: projectionMock as never,
          });
          const squads = yield* makeSquadStore({
            leaders: leadersForSibling,
            items,
            inquiries,
            crewScheduler,
            orchestrator: orchMock as never,
            projection: projectionMock as never,
          });
          const squad = yield* squads.createSquad({
            name: "R8 Squad",
            topology: "hub_only",
            hubLeaderId: hub.id,
            memberLeaderIds: [hub.id, peerA.id, peerB.id],
          });

          const now = Date.now();
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r8-legacy-run', ${squad.id}, 10, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, 'proj-r8-a', 'proj-r8-a',
              'Legacy Running Missing RunId', 'Secret', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', 'xtwork-leader-r8-sq-pa', NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r8-legacy-run:e1",
            threadId: "xtwork-leader-r8-sq-pa",
            context: { ...desktopContext, leaderId: peerA.id, triggerOrigin: "auto" },
          });
          yield* leaders.bindRunPolicy(
            "squad-handoff:sqh-r8-legacy-run:e1",
            "xtwork-leader-r8-sq-pa",
            "run-r8-legacy-live",
          );
          runsByThread.set("xtwork-leader-r8-sq-pa", [
            { id: "run-r8-legacy-live", status: "running", userMessageId: "squad-msg:sqh-r8-legacy-run:e1" },
          ]);
          yield* squads.cancelHandoff("sqh-r8-legacy-run", "cancel legacy running");
          expect(interruptedRuns).toContain("run-r8-legacy-live");
          runsByThread.clear();

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r8-legacy-stop', ${squad.id}, 11, ${hub.id}, ${peerA.id},
              NULL, 1, 'item-r8-freeze', 'proj-r8-a', 'proj-r8-a',
              'Legacy Launching Stop', 'Secret', 'consult', '[]', NULL,
              'attenuated', NULL, 'launching', NULL, NULL,
              1, ${now + 30_000}, NULL, NULL, ${now}, ${now}
            )
          `;
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r8-legacy-stop:e1",
            threadId: "xtwork-leader-r8-sq-pa",
            context: { ...desktopContext, leaderId: peerA.id, triggerOrigin: "auto" },
          });
          yield* leaders.bindRunPolicy(
            "squad-handoff:sqh-r8-legacy-stop:e1",
            "xtwork-leader-r8-sq-pa",
            "run-r8-legacy-stop",
          );
          runsByThread.set("xtwork-leader-r8-sq-pa", [
            { id: "run-r8-legacy-stop", status: "running", userMessageId: "squad-msg:sqh-r8-legacy-stop:e1" },
          ]);
          yield* squads.setItemFrozen({ squadId: squad.id, itemId: "item-r8-freeze", frozen: true });
          expect(interruptedRuns).toContain("run-r8-legacy-stop");
          yield* squads.setItemFrozen({ squadId: squad.id, itemId: "item-r8-freeze", frozen: false });
          runsByThread.clear();

          orchShellTransient = true;
          projShellReturnsNull = true;
          const partialTransientRes = yield* squads
            .requestHandoff({
              squadId: squad.id,
              fromLeaderId: hub.id,
              toLeaderId: peerA.id,
              title: "Partial Transient Fail Closed",
              message: "Must fail instead of proj-scratch",
              callerOrigin: "desktop_user",
            })
            .pipe(Effect.result);
          expect(partialTransientRes._tag).toBe("Failure");

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r8-backfill-queued', ${squad.id}, 12, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Startup Backfill Transient', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'queued', NULL, NULL,
              0, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          const rebootedSquads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            orchestrator: orchMock as never,
            projection: projectionMock as never,
          });
          expect((yield* rebootedSquads.getHandoff("sqh-r8-backfill-queued"))?.effectiveProjectId).toBeNull();
          yield* squads.cancelHandoff("sqh-r8-backfill-queued", "cleanup", { skipReconcile: true });
          orchShellTransient = false;
          projShellReturnsNull = false;

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r8-null-proj-running', ${squad.id}, 13, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Legacy Running Null Project', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', 'xtwork-leader-r8-sq-pa', 'run-null-proj',
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          runsByThread.set("xtwork-leader-r8-sq-pa", [
            { id: "run-null-proj", status: "running", userMessageId: "squad-msg:sqh-r8-null-proj-running:e1" },
          ]);
          const qBlocked = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerA.id,
            title: "Blocked Under Snapshot Outage",
            message: "Must stay queued",
            projectId: "proj-r8-a",
            callerOrigin: "desktop_user",
            deferLaunch: true,
          });
          snapshotTransient = true;
          yield* squads.reconcileHandoffs(now + 1_000);
          expect((yield* squads.getHandoff(qBlocked.handoff.handoffId))?.state).toBe("queued");
          snapshotTransient = false;
          yield* squads.cancelHandoff("sqh-r8-null-proj-running", "cleanup", { skipReconcile: true });
          yield* squads.cancelHandoff(qBlocked.handoff.handoffId, "cleanup", { skipReconcile: true });
          runsByThread.clear();

          const sibA = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerA.id,
            title: "Sibling Healthy A",
            message: "Must complete",
            projectId: "proj-r8-a",
            callerOrigin: "desktop_user",
            deferLaunch: true,
          });
          const sibB = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerB.id,
            title: "Sibling Failing B",
            message: "Fails policy write",
            projectId: "proj-r8-b",
            callerOrigin: "desktop_user",
            deferLaunch: true,
          });
          failPeerBPolicy = true;
          peerADispatchEntered = yield* Deferred.make<void>();
          peerADispatchHold = yield* Deferred.make<void>();
          const sibFiber = yield* Effect.forkChild(squads.reconcileHandoffs(now + 2_000));
          yield* Deferred.await(peerADispatchEntered);
          yield* Deferred.succeed(peerADispatchHold, undefined);
          yield* Fiber.join(sibFiber);
          expect((yield* squads.getHandoff(sibA.handoff.handoffId))?.state).toBe("running");
          expect((yield* squads.getHandoff(sibB.handoff.handoffId))?.state).toBe("failed");
        } finally {
          setActiveXtworkPolicyHook(undefined);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-9 Slice 4 gaps: legacy NULL-thread/NULL-project handoff blocks same-project Squad & Crew via policy+shell and fails closed when unresolvable, startup backfill skips transient getLeader error, legacy running handoff with NULL target_thread_id settles on completion, and archiveSquad settles without launching queued handoffs", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const sql = yield* SqlClient.SqlClient;
        const now = Date.now();

        const hub = yield* leaders.createLeader({
          id: "leader-r9-sq-hub",
          name: "R9 Hub",
          awarenessScope: { kind: "projects", projectIds: ["proj-r9-a", "proj-r9-b"] },
          dispatchProjectIds: ["proj-r9-a", "proj-r9-b"],
          capabilityTier: "scoped_dispatch",
        });
        const peerA = yield* leaders.createLeader({
          id: "leader-r9-sq-pa",
          name: "R9 Peer A",
          awarenessScope: { kind: "projects", projectIds: ["proj-r9-a"] },
          dispatchProjectIds: ["proj-r9-a"],
          capabilityTier: "scoped_dispatch",
        });
        const peerB = yield* leaders.createLeader({
          id: "leader-r9-sq-pb",
          name: "R9 Peer B",
          awarenessScope: { kind: "projects", projectIds: ["proj-r9-b"] },
          dispatchProjectIds: ["proj-r9-b"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r9-sq-hub" });
        yield* leaders.updateLeader(peerA.id, { pinnedThreadId: "xtwork-leader-r9-sq-pa" });
        yield* leaders.updateLeader(peerB.id, { pinnedThreadId: "xtwork-leader-r9-sq-pb" });

        const runsByThread = new Map<
          string,
          Array<{ readonly id: string; status: string; readonly userMessageId?: string }>
        >();
        const dispatchedThreads: string[] = [];
        const shellByThread = new Map<string, { readonly id: ThreadId; readonly projectId: ProjectId }>([
          [
            "xtwork-leader-r9-sq-pa",
            { id: ThreadId.make("xtwork-leader-r9-sq-pa"), projectId: ProjectId.make("proj-r9-a") },
          ],
          [
            "xtwork-leader-r9-sq-pb",
            { id: ThreadId.make("xtwork-leader-r9-sq-pb"), projectId: ProjectId.make("proj-r9-b") },
          ],
        ]);
        let omitPeerAFromSnapshot = true;

        const projection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              threads: omitPeerAFromSnapshot
                ? []
                : [
                    makeThreadSnapshot({
                      id: "xtwork-leader-r9-sq-pa",
                      projectId: "proj-r9-a",
                      title: "Peer A",
                      status: "running",
                    }),
                  ],
            }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as ProjectionStoreV2["Service"];

        const orchestrator = {
          dispatch: (cmd: { readonly type: string; readonly threadId: string; readonly commandId?: string; readonly messageId?: string }) => {
            if (cmd.type === "message.dispatch" || cmd.type === "thread.create") {
              dispatchedThreads.push(cmd.threadId);
              const runId = `run-r9-${dispatchedThreads.length}`;
              const list = runsByThread.get(cmd.threadId) ?? [];
              list.push({ id: runId, status: "running", ...(cmd.messageId ? { userMessageId: cmd.messageId } : {}) });
              runsByThread.set(cmd.threadId, list);
              return Effect.succeed({
                sequence: dispatchedThreads.length,
                storedEvents: [{ event: { type: "run.created" as const, payload: { id: RunId.make(runId) } } }],
              });
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({
              runs: (runsByThread.get(tid as string) ?? []).map((r) => ({
                id: RunId.make(r.id),
                status: r.status,
                userMessageId: r.userMessageId,
              })),
            }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as OrchestratorV2["Service"];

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
          const crewScheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            projection,
            orchestrator,
          });
          const squads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            projection,
            orchestrator,
          });
          const squad = yield* squads.createSquad({
            id: "squad-r9-main",
            name: "R9 Main Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerA.id, peerB.id],
          });

          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r9-legacy-null:e1",
            threadId: "xtwork-leader-r9-sq-pa",
            context: {
              source: "desktop",
              leaderId: peerA.id,
              triggerOrigin: "auto",
              connectionId: null,
              chatId: null,
              chatKind: "dm",
              senderRole: "owner",
              replyAudience: "local_only",
              isolatedWorkspaceRoot: null,
              companionScope: "private",
            },
          });
          yield* leaders.bindRunPolicy(
            "squad-handoff:sqh-r9-legacy-null:e1",
            "xtwork-leader-r9-sq-pa",
            "run-r9-legacy-1",
          );
          runsByThread.set("xtwork-leader-r9-sq-pa", [
            { id: "run-r9-legacy-1", status: "running", userMessageId: "squad-msg:sqh-r9-legacy-null:e1" },
          ]);
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r9-legacy-null', ${squad.id}, 1, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Legacy Null Thread And Project', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, 'run-r9-legacy-1',
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;

          const blockedCrew = yield* crewScheduler.requestCrewDispatch({
            leaderId: hub.id,
            projectId: "proj-r9-a",
            title: "Blocked Crew On Proj A",
            prompt: "Must stay queued",
            parentThreadId: "xtwork-leader-r9-sq-hub",
            clientRequestId: "r9-crew-proj-a-2",
            callerOrigin: "desktop_user",
          });
          expect(blockedCrew.status).toBe("queued");

          const blockedSquadH = yield* squads.requestHandoff({
            squadId: squad.id,
            fromLeaderId: hub.id,
            toLeaderId: peerA.id,
            title: "Blocked Squad Handoff On Proj A",
            message: "Must stay queued",
            projectId: "proj-r9-a",
            callerOrigin: "desktop_user",
          });
          expect(blockedSquadH.status).toBe("queued");

          yield* crewScheduler.cancelCrew({ crewId: blockedCrew.crew.crewId, leaderId: hub.id });

          runsByThread.set("xtwork-leader-r9-sq-pa", [
            { id: "run-r9-legacy-1", status: "completed", userMessageId: "squad-msg:sqh-r9-legacy-null:e1" },
          ]);
          const dispatchedBeforeArchive = dispatchedThreads.length;
          const archivedSquad = yield* squads.archiveSquad(squad.id);
          expect(archivedSquad.status).toBe("archived");
          expect(dispatchedThreads.length).toBe(dispatchedBeforeArchive);
          expect((yield* squads.getHandoff("sqh-r9-legacy-null"))?.state).toBe("completed");
          expect((yield* squads.getHandoff(blockedSquadH.handoff.handoffId))?.state).toBe("cancelled");

          const squadBackfill = yield* squads.createSquad({
            id: "squad-r9-backfill",
            name: "R9 Backfill Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerA.id],
          });
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r9-transient-ldr', ${squadBackfill.id}, 1, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Transient getLeader Backfill', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          const flakyLeaders: typeof leaders = {
            ...leaders,
            getLeader: (id) =>
              id === peerA.id
                ? (Effect.fail(imError("transient getLeader outage")) as unknown as ReturnType<
                    typeof leaders.getLeader
                  >)
                : leaders.getLeader(id),
          };
          yield* makeSquadStore({
            leaders: flakyLeaders,
            items,
            inquiries,
            crewScheduler,
            projection,
            orchestrator,
          });
          const [afterBackfillRow] = yield* sql<{ readonly effectiveProjectId: string | null }>`
            SELECT effective_project_id AS "effectiveProjectId"
            FROM xtwork_squad_handoffs
            WHERE handoff_id = 'sqh-r9-transient-ldr'
          `;
          expect(afterBackfillRow?.effectiveProjectId).toBeNull();
        } finally {
          setActiveXtworkPolicyHook(undefined);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-10 Slice 4 gaps: stopMember interrupts policy-only thread_id and archive blocks on unresolvable interrupt_pending, startup backfill leaves legacy active effective_project_id NULL, queued handoff re-evaluates target pinned project at admission, legacy running handoff matches squad-msg userMessageId strictly, and getSlotBudget/getActiveSlotUsage resolve legacy null-project handoffs", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const sql = yield* SqlClient.SqlClient;
        const now = Date.now();

        const hub = yield* leaders.createLeader({
          id: "leader-r10-hub",
          name: "R10 Hub",
          awarenessScope: {
            kind: "projects",
            projectIds: ["proj-r10-a", "proj-r10-b", "proj-r10-c", "proj-r10-d", "proj-r10-e"],
          },
          dispatchProjectIds: ["proj-r10-a", "proj-r10-b", "proj-r10-c", "proj-r10-d", "proj-r10-e"],
          capabilityTier: "scoped_dispatch",
        });
        const peerA = yield* leaders.createLeader({
          id: "leader-r10-pa",
          name: "R10 Peer A",
          awarenessScope: { kind: "projects", projectIds: ["proj-r10-a", "proj-r10-b"] },
          dispatchProjectIds: ["proj-r10-a", "proj-r10-b"],
          capabilityTier: "scoped_dispatch",
        });
        const peerC = yield* leaders.createLeader({
          id: "leader-r10-pc",
          name: "R10 Peer C",
          awarenessScope: { kind: "projects", projectIds: ["proj-r10-a", "proj-r10-c"] },
          dispatchProjectIds: ["proj-r10-a", "proj-r10-c"],
          capabilityTier: "scoped_dispatch",
        });
        const peerD = yield* leaders.createLeader({
          id: "leader-r10-pd",
          name: "R10 Peer D",
          awarenessScope: { kind: "projects", projectIds: ["proj-r10-d"] },
          dispatchProjectIds: ["proj-r10-d"],
          capabilityTier: "scoped_dispatch",
        });
        const peerE = yield* leaders.createLeader({
          id: "leader-r10-pe",
          name: "R10 Peer E",
          awarenessScope: { kind: "projects", projectIds: ["proj-r10-e"] },
          dispatchProjectIds: ["proj-r10-e"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r10-hub" });
        yield* leaders.updateLeader(peerA.id, { pinnedThreadId: "xtwork-leader-r10-pa-b" });
        yield* leaders.updateLeader(peerC.id, { pinnedThreadId: "xtwork-leader-r10-pc-a" });
        yield* leaders.updateLeader(peerD.id, { pinnedThreadId: "xtwork-leader-r10-pd" });
        yield* leaders.updateLeader(peerE.id, { pinnedThreadId: "xtwork-leader-r10-pe" });

        const runsByThread = new Map<
          string,
          Array<{ readonly id: string; status: string; readonly userMessageId?: string }>
        >();
        const interruptedThreads: string[] = [];
        const dispatchedThreads: string[] = [];
        const shellByThread = new Map<string, { readonly id: ThreadId; readonly projectId: ProjectId }>([
          ["xtwork-leader-r10-pa-a", { id: ThreadId.make("xtwork-leader-r10-pa-a"), projectId: ProjectId.make("proj-r10-a") }],
          ["xtwork-leader-r10-pa-b", { id: ThreadId.make("xtwork-leader-r10-pa-b"), projectId: ProjectId.make("proj-r10-b") }],
          ["xtwork-leader-r10-pc-a", { id: ThreadId.make("xtwork-leader-r10-pc-a"), projectId: ProjectId.make("proj-r10-a") }],
          ["xtwork-leader-r10-pc-c", { id: ThreadId.make("xtwork-leader-r10-pc-c"), projectId: ProjectId.make("proj-r10-c") }],
          ["xtwork-leader-r10-pd", { id: ThreadId.make("xtwork-leader-r10-pd"), projectId: ProjectId.make("proj-r10-d") }],
          ["xtwork-leader-r10-pe", { id: ThreadId.make("xtwork-leader-r10-pe"), projectId: ProjectId.make("proj-r10-e") }],
        ]);

        const projection = {
          getAgentAwarenessSnapshot: () => Effect.succeed({ snapshotSequence: 1, threads: [] }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as ProjectionStoreV2["Service"];

        const orchestrator = {
          dispatch: (cmd: {
            readonly type: string;
            readonly threadId: string;
            readonly runId?: string;
            readonly commandId?: string;
            readonly messageId?: string;
          }) => {
            if (cmd.type === "run.interrupt" || cmd.type === "queued-run.cancel") {
              interruptedThreads.push(cmd.threadId);
              const list = runsByThread.get(cmd.threadId) ?? [];
              for (const entry of list) {
                if (!cmd.runId || entry.id === cmd.runId) {
                  entry.status = "interrupted";
                }
              }
              return Effect.succeed({ sequence: interruptedThreads.length, storedEvents: [] });
            }
            if (cmd.type === "message.dispatch" || cmd.type === "thread.create") {
              dispatchedThreads.push(cmd.threadId);
              const runId = `run-r10-${dispatchedThreads.length}`;
              const list = runsByThread.get(cmd.threadId) ?? [];
              list.push({ id: runId, status: "running", ...(cmd.messageId ? { userMessageId: cmd.messageId } : {}) });
              runsByThread.set(cmd.threadId, list);
              return Effect.succeed({
                sequence: dispatchedThreads.length,
                storedEvents: [{ event: { type: "run.created" as const, payload: { id: RunId.make(runId) } } }],
              });
            }
            return Effect.succeed({ sequence: 1, storedEvents: [] });
          },
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({
              runs: (runsByThread.get(tid as string) ?? []).map((r) => ({
                id: RunId.make(r.id),
                status: r.status,
                userMessageId: r.userMessageId,
              })),
            }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as OrchestratorV2["Service"];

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
          const crewScheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            projection,
            orchestrator,
          });
          const squads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            projection,
            orchestrator,
          });

          const sqStop = yield* squads.createSquad({
            id: "squad-r10-stop",
            name: "R10 Stop Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerA.id],
          });
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r10-pol-only:e1",
            threadId: "xtwork-leader-r10-pa-a",
            context: desktopContext,
          });
          runsByThread.set("xtwork-leader-r10-pa-a", [
            { id: "run-r10-pol-live", status: "running", userMessageId: "squad-msg:sqh-r10-pol-only:e1" },
          ]);
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r10-pol-only', ${sqStop.id}, 1, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Policy Only Running', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          yield* squads.stopMember({ squadId: sqStop.id, leaderId: peerA.id });
          expect(interruptedThreads).toContain("xtwork-leader-r10-pa-a");
          expect((yield* squads.getHandoff("sqh-r10-pol-only"))?.state).toBe("cancelled");
          yield* squads.reconcileHandoffs();

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at,
              interrupt_pending
            ) VALUES (
              'sqh-r10-orphan-int', ${sqStop.id}, 2, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Orphan Interrupt Pending', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'cancelled', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now},
              1
            )
          `;
          const orphanArchiveRes = yield* squads.archiveSquad(sqStop.id).pipe(Effect.result);
          expect(orphanArchiveRes._tag).toBe("Failure");
          const [orphanIntRow] = yield* sql<{ readonly interruptPending: number }>`
            SELECT interrupt_pending AS "interruptPending"
            FROM xtwork_squad_handoffs
            WHERE handoff_id = 'sqh-r10-orphan-int'
          `;
          expect(orphanIntRow?.interruptPending).toBe(1);
          yield* sql`DELETE FROM xtwork_squad_handoffs WHERE handoff_id = 'sqh-r10-orphan-int'`;

          const sqBackfill = yield* squads.createSquad({
            id: "squad-r10-bf",
            name: "R10 Backfill Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerA.id],
          });
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r10-bf-null', ${sqBackfill.id}, 1, ${hub.id}, ${peerA.id},
              NULL, 1, NULL, NULL, NULL,
              'Legacy Unattributed Running', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            projection,
            orchestrator,
          });
          const [bfRow] = yield* sql<{ readonly effectiveProjectId: string | null }>`
            SELECT effective_project_id AS "effectiveProjectId"
            FROM xtwork_squad_handoffs
            WHERE handoff_id = 'sqh-r10-bf-null'
          `;
          expect(bfRow?.effectiveProjectId).toBeNull();
          const blockedByNullCrew = yield* crewScheduler.requestCrewDispatch({
            leaderId: hub.id,
            projectId: "proj-r10-a",
            title: "Blocked By Legacy Unattributed Handoff",
            prompt: "Must stay queued",
            parentThreadId: "xtwork-leader-r10-hub",
            clientRequestId: "r10-bf-crew-a",
            callerOrigin: "desktop_user",
          });
          expect(blockedByNullCrew.status).toBe("queued");
          yield* crewScheduler.cancelCrew({ crewId: blockedByNullCrew.crew.crewId, leaderId: hub.id });
          yield* sql`DELETE FROM xtwork_squad_handoffs WHERE handoff_id = 'sqh-r10-bf-null'`;

          const sqAdmit = yield* squads.createSquad({
            id: "squad-r10-admit",
            name: "R10 Admission Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerC.id],
          });
          const crewHoldA = yield* crewScheduler.requestCrewDispatch({
            leaderId: hub.id,
            projectId: "proj-r10-a",
            title: "Hold Proj A",
            prompt: "Occupy A",
            parentThreadId: "xtwork-leader-r10-hub",
            clientRequestId: "r10-hold-a",
            callerOrigin: "desktop_user",
          });
          expect(crewHoldA.status).toBe("launched");

          const queuedPinHandoff = yield* squads.requestHandoff({
            squadId: sqAdmit.id,
            fromLeaderId: hub.id,
            toLeaderId: peerC.id,
            title: "Follow Target Pinned Project",
            message: "Check pinned thread at admission",
            callerOrigin: "desktop_user",
          });
          expect(queuedPinHandoff.status).toBe("queued");

          yield* crewScheduler.cancelCrew({ crewId: crewHoldA.crew.crewId, leaderId: hub.id });
          yield* crewScheduler.reconcileCrewRuns();
          yield* leaders.updateLeader(peerC.id, { pinnedThreadId: "xtwork-leader-r10-pc-c" });
          const crewHoldC = yield* crewScheduler.requestCrewDispatch({
            leaderId: hub.id,
            projectId: "proj-r10-c",
            title: "Hold Proj C",
            prompt: "Occupy C",
            parentThreadId: "xtwork-leader-r10-hub",
            clientRequestId: "r10-hold-c",
            callerOrigin: "desktop_user",
          });
          expect(crewHoldC.status).toBe("launched");

          yield* squads.reconcileHandoffs();
          expect((yield* squads.getHandoff(queuedPinHandoff.handoff.handoffId))?.state).toBe("queued");

          yield* crewScheduler.cancelCrew({ crewId: crewHoldC.crew.crewId, leaderId: hub.id });
          yield* crewScheduler.reconcileCrewRuns();
          yield* squads.reconcileHandoffs();
          const launchedPinHandoff = yield* squads.getHandoff(queuedPinHandoff.handoff.handoffId);
          expect(launchedPinHandoff?.state).toBe("running");
          expect(launchedPinHandoff?.targetThreadId).toBe("xtwork-leader-r10-pc-c");
          expect(launchedPinHandoff?.effectiveProjectId).toBe("proj-r10-c");
          yield* sql`UPDATE xtwork_squad_handoffs SET state = 'completed' WHERE handoff_id = ${queuedPinHandoff.handoff.handoffId}`;

          const sqMsgMatch = yield* squads.createSquad({
            id: "squad-r10-msg",
            name: "R10 Message Match Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peerD.id, peerE.id],
          });
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r10-msg-done:e1",
            threadId: "xtwork-leader-r10-pd",
            context: desktopContext,
          });
          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r10-msg-live:e1",
            threadId: "xtwork-leader-r10-pd",
            context: desktopContext,
          });
          runsByThread.set("xtwork-leader-r10-pd", [
            { id: "run-manual-active", status: "running", userMessageId: "manual-msg-1" },
            { id: "run-manual-failed", status: "failed", userMessageId: "manual-msg-2" },
            { id: "run-sqh-done", status: "completed", userMessageId: "squad-msg:sqh-r10-msg-done:e1" },
            { id: "run-sqh-live", status: "running", userMessageId: "squad-msg:sqh-r10-msg-live:e1" },
          ]);
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES
              (
                'sqh-r10-msg-done', ${sqMsgMatch.id}, 1, ${hub.id}, ${peerD.id},
                NULL, 1, NULL, 'proj-r10-d', 'proj-r10-d',
                'Completed Own Run', 'Body', 'consult', '[]', NULL,
                'attenuated', NULL, 'running', NULL, NULL,
                1, NULL, NULL, NULL, ${now}, ${now}
              ),
              (
                'sqh-r10-msg-live', ${sqMsgMatch.id}, 2, ${hub.id}, ${peerD.id},
                NULL, 1, NULL, 'proj-r10-d', 'proj-r10-d',
                'Still Live Own Run', 'Body', 'consult', '[]', NULL,
                'attenuated', NULL, 'running', NULL, NULL,
                1, NULL, NULL, NULL, ${now}, ${now}
              )
          `;
          yield* squads.reconcileHandoffs();
          expect((yield* squads.getHandoff("sqh-r10-msg-done"))?.state).toBe("completed");
          expect((yield* squads.getHandoff("sqh-r10-msg-live"))?.state).toBe("running");
          yield* sql`UPDATE xtwork_squad_handoffs SET state = 'completed' WHERE handoff_id = 'sqh-r10-msg-live'`;

          yield* leaders.persistPolicyBeforeLaunch({
            commandId: "squad-handoff:sqh-r10-budget-e:e1",
            threadId: "xtwork-leader-r10-pe",
            context: desktopContext,
          });
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r10-budget-e', ${sqMsgMatch.id}, 3, ${hub.id}, ${peerE.id},
              NULL, 1, NULL, NULL, NULL,
              'Legacy Budget Resolution', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          const crewBudgetView = yield* crewScheduler.getSlotBudget();
          const squadUsageView = yield* squads.getActiveSlotUsage();
          expect(crewBudgetView.activeByProject["proj-r10-e"]).toBe(1);
          expect(squadUsageView.activeByProject["proj-r10-e"]).toBe(1);
        } finally {
          setActiveXtworkPolicyHook(undefined);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-11 Slice 4 gaps: commit guard requeues handoff when pinnedThreadId drifts mid-launch, legacy null-run handoff does not settle from unattributed runs or snapshot-only status, and Crew budget & Squad usage views agree on unknown-project handoff", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const sql = yield* SqlClient.SqlClient;
        const now = Date.now();

        const hub = yield* leaders.createLeader({
          id: "leader-r11-hub",
          name: "R11 Hub",
          awarenessScope: { kind: "projects", projectIds: ["proj-r11-a", "proj-r11-b"] },
          dispatchProjectIds: ["proj-r11-a", "proj-r11-b"],
          capabilityTier: "scoped_dispatch",
        });
        const peer = yield* leaders.createLeader({
          id: "leader-r11-peer",
          name: "R11 Peer",
          awarenessScope: { kind: "projects", projectIds: ["proj-r11-a", "proj-r11-b"] },
          dispatchProjectIds: ["proj-r11-a", "proj-r11-b"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r11-hub" });
        yield* leaders.updateLeader(peer.id, { pinnedThreadId: "xtwork-leader-r11-peer-a" });

        const shellByThread = new Map<string, { readonly id: ThreadId; readonly projectId: ProjectId }>([
          ["xtwork-leader-r11-peer-a", { id: ThreadId.make("xtwork-leader-r11-peer-a"), projectId: ProjectId.make("proj-r11-a") }],
          ["xtwork-leader-r11-peer-b", { id: ThreadId.make("xtwork-leader-r11-peer-b"), projectId: ProjectId.make("proj-r11-b") }],
          ["thread-r11-ordinary", { id: ThreadId.make("thread-r11-ordinary"), projectId: ProjectId.make("proj-r11-a") }],
        ]);
        const runsByThread = new Map<
          string,
          Array<{ readonly id: string; status: string; readonly userMessageId?: string }>
        >();
        const dispatchedTargets: string[] = [];
        let flipPinnedOnNextDispatch = true;

        const projection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              threads: [
                makeThreadSnapshot({
                  id: "thread-r11-ordinary",
                  projectId: "proj-r11-a",
                  title: "Ordinary Completed Thread",
                  status: "idle",
                  activityRunStatus: null,
                }),
              ],
            }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as ProjectionStoreV2["Service"];

        const orchestrator = {
          dispatch: (cmd: {
            readonly type: string;
            readonly threadId: string;
            readonly commandId?: string;
            readonly messageId?: string;
          }) =>
            Effect.gen(function* () {
              if (cmd.type === "message.dispatch" || cmd.type === "thread.create") {
                if (flipPinnedOnNextDispatch) {
                  flipPinnedOnNextDispatch = false;
                  yield* leaders.updateLeader(peer.id, { pinnedThreadId: "xtwork-leader-r11-peer-b" });
                }
                const runId = `run-r11-${dispatchedTargets.length + 1}`;
                if (cmd.commandId && hasActiveLaunchCommitGuard(cmd.commandId)) {
                  yield* bindXtworkRunPolicyInTxn(cmd.commandId, cmd.threadId, runId);
                }
                dispatchedTargets.push(cmd.threadId);
                const list = runsByThread.get(cmd.threadId) ?? [];
                list.push({ id: runId, status: "running", ...(cmd.messageId ? { userMessageId: cmd.messageId } : {}) });
                runsByThread.set(cmd.threadId, list);
                return {
                  sequence: dispatchedTargets.length,
                  storedEvents: [{ event: { type: "run.created" as const, payload: { id: RunId.make(runId) } } }],
                };
              }
              return { sequence: 1, storedEvents: [] };
            }),
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({
              runs: (runsByThread.get(tid as string) ?? []).map((r) => ({
                id: RunId.make(r.id),
                status: r.status,
                userMessageId: r.userMessageId,
              })),
            }),
          getThreadShell: (tid: ThreadId) => Effect.succeed(shellByThread.get(tid as string) ?? null),
        } as unknown as OrchestratorV2["Service"];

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
          const crewScheduler = yield* makeCrewScheduler({
            leaders,
            items,
            inquiries,
            projection,
            orchestrator,
          });
          const squads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            projection,
            orchestrator,
          });
          const sq = yield* squads.createSquad({
            id: "squad-r11-main",
            name: "R11 Squad",
            hubLeaderId: hub.id,
            memberLeaderIds: [peer.id],
          });

          const driftedRes = yield* squads.requestHandoff({
            squadId: sq.id,
            fromLeaderId: hub.id,
            toLeaderId: peer.id,
            title: "Mid-Launch Pinned Drift",
            message: "Must requeue on commit guard drift",
            callerOrigin: "desktop_user",
          });
          expect(driftedRes.handoff.state).toBe("queued");
          expect(driftedRes.handoff.effectiveProjectId).toBeNull();
          expect(dispatchedTargets).toEqual([]);

          yield* squads.reconcileHandoffs();
          const relaunched = yield* squads.getHandoff(driftedRes.handoff.handoffId);
          expect(relaunched?.state).toBe("running");
          expect(relaunched?.targetThreadId).toBe("xtwork-leader-r11-peer-b");
          expect(relaunched?.effectiveProjectId).toBe("proj-r11-b");
          expect(dispatchedTargets).toEqual(["xtwork-leader-r11-peer-b"]);
          yield* sql`UPDATE xtwork_squad_handoffs SET state = 'completed' WHERE handoff_id = ${driftedRes.handoff.handoffId}`;

          runsByThread.set("thread-r11-ordinary", [
            { id: "run-unattributed-1", status: "completed" },
          ]);
          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r11-unattr', ${sq.id}, 2, ${hub.id}, ${peer.id},
              NULL, 1, NULL, 'proj-r11-a', 'proj-r11-a',
              'Legacy Null Run Ordinary Thread', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', 'thread-r11-ordinary', NULL,
              1, NULL, NULL, NULL, ${now - 10_000}, ${now - 10_000}
            )
          `;
          yield* squads.reconcileHandoffs();
          expect((yield* squads.getHandoff("sqh-r11-unattr"))?.state).toBe("running");

          const snapshotOnlySquads = yield* makeSquadStore({
            leaders,
            items,
            inquiries,
            crewScheduler,
            projection,
          });
          yield* snapshotOnlySquads.reconcileHandoffs();
          expect((yield* snapshotOnlySquads.getHandoff("sqh-r11-unattr"))?.state).toBe("running");
          yield* sql`DELETE FROM xtwork_squad_handoffs WHERE handoff_id = 'sqh-r11-unattr'`;

          yield* sql`
            INSERT INTO xtwork_squad_handoffs (
              handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
              parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
              title, message, requested_action, escalation_reasons_json, inquiry_id,
              approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
              lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
            ) VALUES (
              'sqh-r11-unknown-proj', ${sq.id}, 3, ${hub.id}, ${peer.id},
              NULL, 1, NULL, NULL, NULL,
              'Unknown Legacy Project', 'Body', 'consult', '[]', NULL,
              'attenuated', NULL, 'running', NULL, NULL,
              1, NULL, NULL, NULL, ${now}, ${now}
            )
          `;
          const crewBudget = yield* crewScheduler.getSlotBudget();
          const squadUsage = yield* squads.getActiveSlotUsage();
          expect(crewBudget.activeGlobal).toBe(1);
          expect(squadUsage.activeCount).toBe(1);
          expect(crewBudget.activeByProject).toEqual({});
          expect(squadUsage.activeByProject).toEqual({});
        } finally {
          setActiveXtworkPolicyHook(undefined);
        }
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("closes Round-12/13 Slice 4 gaps: no-orchestrator settlement reads exact run from projection even after a later run overwrites latestRunId, releasing slots without stranding, while pure snapshot-only fallback rejects mismatched latestRunId", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const items = yield* makeNavigatorItemsStore();
        const inquiries = yield* makeNavigatorInquiriesStore();
        const hub = yield* leaders.ensureDefaultLeader();
        const peer = yield* leaders.createLeader({
          id: "leader-r12-peer",
          name: "R12 Peer",
          awarenessScope: { kind: "projects", projectIds: ["proj-r12"] },
          dispatchProjectIds: ["proj-r12"],
          capabilityTier: "scoped_dispatch",
        });
        yield* leaders.updateLeader(hub.id, { pinnedThreadId: "xtwork-leader-r12-hub" });
        yield* leaders.updateLeader(peer.id, { pinnedThreadId: "xtwork-leader-r12-peer" });

        const projectionRuns: Array<{ readonly id: RunId; status: string; readonly userMessageId?: string }> = [
          { id: RunId.make("run-r12-own"), status: "running", userMessageId: "squad-msg:sqh-r12-snap-run:e1" },
          { id: RunId.make("run-r12-later"), status: "completed" },
        ];
        const projectionWithRecords = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 1,
              threads: [
                makeThreadSnapshot({
                  id: "xtwork-leader-r12-peer",
                  projectId: "proj-r12",
                  title: "R12 Peer Pinned Thread",
                  status: "completed",
                  activityRunStatus: null,
                  latestRunId: RunId.make("run-r12-later"),
                }),
              ],
            }),
          getThreadShell: (tid: ThreadId) =>
            Effect.succeed(
              tid === ThreadId.make("xtwork-leader-r12-peer")
                ? { id: tid, projectId: ProjectId.make("proj-r12") }
                : null,
            ),
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({
              runs: tid === ThreadId.make("xtwork-leader-r12-peer") ? projectionRuns : [],
            }),
        } as unknown as ProjectionStoreV2["Service"];

        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection: projectionWithRecords,
        });
        const noOrchSquads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          projection: projectionWithRecords,
        });

        const sq = yield* noOrchSquads.createSquad({
          name: "R12 Snapshot Squad",
          hubLeaderId: hub.id,
          memberLeaderIds: [peer.id],
        });
        const now = Date.now();
        yield* sql`
          INSERT INTO xtwork_run_policies (
            policy_id, run_id, command_id, thread_id, policy_digest, policy_json,
            trigger_origin, pause_generation, created_at
          ) VALUES (
            'pol-r12-snap-run', 'run-r12-own', 'squad-handoff:sqh-r12-snap-run:e1',
            'xtwork-leader-r12-peer', 'digest-r12', '{}', 'auto', 0, ${now - 20_000}
          )
        `;
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-r12-snap-run', ${sq.id}, 1, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-r12', 'proj-r12',
            'Projection Exact Run Settlement', 'Body', 'consult', '[]', NULL,
            'attenuated', NULL, 'running', 'xtwork-leader-r12-peer', NULL,
            1, NULL, NULL, NULL, ${now - 10_000}, ${now - 10_000}
          )
        `;

        yield* noOrchSquads.reconcileHandoffs();
        const whileOwnStillRunning = yield* noOrchSquads.getHandoff("sqh-r12-snap-run");
        expect(whileOwnStillRunning?.state).toBe("running");
        expect(whileOwnStillRunning?.targetRunId).toBe("run-r12-own");
        expect((yield* noOrchSquads.getActiveSlotUsage()).activeCount).toBe(1);

        projectionRuns[0]!.status = "completed";
        yield* noOrchSquads.reconcileHandoffs();
        expect((yield* noOrchSquads.getHandoff("sqh-r12-snap-run"))?.state).toBe("completed");
        expect((yield* noOrchSquads.getActiveSlotUsage()).activeCount).toBe(0);
        expect((yield* crewScheduler.getSlotBudget()).activeGlobal).toBe(0);

        const minimalSnapshotOnlyProjection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 2,
              threads: [
                makeThreadSnapshot({
                  id: "xtwork-leader-r12-peer",
                  projectId: "proj-r12",
                  title: "R12 Peer Pinned Thread",
                  status: "completed",
                  activityRunStatus: null,
                  latestRunId: RunId.make("run-r12-other"),
                }),
              ],
            }),
          getThreadShell: (tid: ThreadId) =>
            Effect.succeed(
              tid === ThreadId.make("xtwork-leader-r12-peer")
                ? { id: tid, projectId: ProjectId.make("proj-r12") }
                : null,
            ),
        } as unknown as ProjectionStoreV2["Service"];
        const minimalSnapshotSquads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler,
          projection: minimalSnapshotOnlyProjection,
        });
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-r13-snap-mismatch', ${sq.id}, 2, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-r12', 'proj-r12',
            'Snapshot Fallback Mismatch Guard', 'Body', 'consult', '[]', NULL,
            'attenuated', NULL, 'running', 'xtwork-leader-r12-peer', 'run-r13-own',
            1, NULL, NULL, NULL, ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* minimalSnapshotSquads.reconcileHandoffs();
        expect((yield* minimalSnapshotSquads.getHandoff("sqh-r13-snap-mismatch"))?.state).toBe("running");

        yield* sql`DELETE FROM xtwork_squad_handoffs WHERE handoff_id = 'sqh-r13-snap-mismatch'`;
        const r14RunsByThread = new Map<
          string,
          Array<{ readonly id: RunId; status: string; readonly userMessageId?: string }>
        >([
          [
            "xtwork-leader-r12-peer",
            [{ id: RunId.make("run-r14-cancel"), status: "running", userMessageId: "squad-msg:sqh-r14-int:e1" }],
          ],
          [
            "thread-r14-crew-missing-snap",
            [{ id: RunId.make("run-r14-crew-done"), status: "completed" }],
          ],
        ]);
        const r14Projection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 3,
              threads: [],
            }),
          getThreadShell: (tid: ThreadId) =>
            Effect.succeed(
              tid === ThreadId.make("xtwork-leader-r12-peer")
                ? { id: tid, projectId: ProjectId.make("proj-r12") }
                : null,
            ),
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({
              runs: r14RunsByThread.get(tid as string) ?? [],
            }),
        } as unknown as ProjectionStoreV2["Service"];
        const r14CrewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection: r14Projection,
        });
        const r14Squads = yield* makeSquadStore({
          leaders,
          items,
          inquiries,
          crewScheduler: r14CrewScheduler,
          projection: r14Projection,
        });
        yield* sql`
          INSERT INTO xtwork_squad_handoffs (
            handoff_id, squad_id, squad_sequence, from_leader_id, to_leader_id,
            parent_handoff_id, hop_count, item_id, project_id, effective_project_id,
            title, message, requested_action, escalation_reasons_json, inquiry_id,
            approval_grant, approved_scope_hash, state, target_thread_id, target_run_id,
            interrupt_thread_id, interrupt_pending,
            lease_epoch, lease_expires_at, outcome, last_error, created_at, updated_at
          ) VALUES (
            'sqh-r14-int', ${sq.id}, 3, ${hub.id}, ${peer.id},
            NULL, 1, NULL, 'proj-r12', 'proj-r12',
            'Cancelled Pending Interrupt', 'Body', 'consult', '[]', NULL,
            'attenuated', NULL, 'cancelled', 'xtwork-leader-r12-peer', 'run-r14-cancel',
            'xtwork-leader-r12-peer', 1,
            1, NULL, '已取消', NULL, ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* r14Squads.reconcileHandoffs();
        expect((yield* r14Squads.getActiveSlotUsage()).activeCount).toBe(1);
        const archiveWhileRunning = yield* r14Squads.archiveSquad(sq.id).pipe(Effect.result);
        expect(archiveWhileRunning._tag).toBe("Failure");

        r14RunsByThread.get("xtwork-leader-r12-peer")![0]!.status = "cancelled";
        yield* r14Squads.reconcileHandoffs();
        expect((yield* r14Squads.getActiveSlotUsage()).activeCount).toBe(0);
        const archivedAfterTerminal = yield* r14Squads.archiveSquad(sq.id);
        expect(archivedAfterTerminal.status).toBe("archived");

        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, leader_id, thread_id, project_id, parent_thread_id, client_request_id,
            item_id, title, prompt, approval_grant, state, dispatched_run_id,
            lease_epoch, lease_expires_at, interrupt_pending, digest_state, created_at, updated_at
          ) VALUES (
            'crew-r14-proj-settle', ${peer.id}, 'thread-r14-crew-missing-snap', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r14-crew-missing-snap',
            NULL, 'Crew Missing Snapshot', 'Prompt', 'scoped_whitelist', 'running',
            'run-r14-crew-done', 1, NULL, 0, 'none', ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* r14CrewScheduler.reconcileCrewRuns();
        expect((yield* r14CrewScheduler.getCrew("crew-r14-proj-settle"))?.state).toBe("completed");
        expect((yield* r14CrewScheduler.getSlotBudget()).activeGlobal).toBe(0);

        r14RunsByThread.set("thread-r15-crew-followup-fail", [
          { id: RunId.make("run-r15-crew-ok"), status: "completed" },
          { id: RunId.make("run-r15-followup-err"), status: "failed" },
        ]);
        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, leader_id, thread_id, project_id, parent_thread_id, client_request_id,
            item_id, title, prompt, approval_grant, state, dispatched_run_id,
            lease_epoch, lease_expires_at, interrupt_pending, digest_state, created_at, updated_at
          ) VALUES (
            'crew-r15-match-run', ${peer.id}, 'thread-r15-crew-followup-fail', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r15-crew-followup-fail',
            NULL, 'Crew Matched Completed Run', 'Prompt', 'scoped_whitelist', 'running',
            'run-r15-crew-ok', 1, NULL, 0, 'none', ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* r14CrewScheduler.reconcileCrewRuns();
        expect((yield* r14CrewScheduler.getCrew("crew-r15-match-run"))?.state).toBe("completed");

        r14RunsByThread.set("thread-r15-crew-int-followup", [
          { id: RunId.make("run-r15-crew-cancelled"), status: "cancelled" },
          { id: RunId.make("run-r15-followup-live"), status: "running" },
        ]);
        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, leader_id, thread_id, project_id, parent_thread_id, client_request_id,
            item_id, title, prompt, approval_grant, state, dispatched_run_id,
            lease_epoch, lease_expires_at, interrupt_pending, digest_state, created_at, updated_at
          ) VALUES (
            'crew-r15-int-clear', ${peer.id}, 'thread-r15-crew-int-followup', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r15-crew-int-followup',
            NULL, 'Crew Cancelled Interrupt Clear', 'Prompt', 'scoped_whitelist', 'cancelled',
            'run-r15-crew-cancelled', 1, NULL, 1, 'skipped', ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* r14CrewScheduler.reconcileCrewRuns();
        const [r15IntRow] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r15-int-clear'
        `;
        expect(r15IntRow?.interruptPending).toBe(0);
        expect((yield* r14CrewScheduler.getSlotBudget()).activeGlobal).toBe(0);

        const r16DispatchedCmds: Array<{ readonly type: string; readonly runId?: string }> = [];
        let r17VerifyReadCount = 0;
        const r16RunsByThread = new Map<string, Array<{ readonly id: RunId; status: string }>>([
          [
            "thread-r16-int-missing-own",
            [{ id: RunId.make("run-r16-unrelated-active"), status: "running" }],
          ],
          [
            "thread-r17-int-unconfirmed",
            [{ id: RunId.make("run-r17-active-then-vanish"), status: "running" }],
          ],
          ["thread-r16-diff-snap-fail", []],
          ["thread-r16-launch-diff-snap", []],
          [
            "thread-r17-launch-immediate-term",
            [{ id: RunId.make("run-r17-launch-done"), status: "completed" }],
          ],
          ["thread-r17-conflict-ids", []],
        ]);
        const r16Projection = {
          getAgentAwarenessSnapshot: () =>
            Effect.succeed({
              snapshotSequence: 4,
              threads: [
                makeThreadSnapshot({
                  id: "thread-r16-diff-snap-fail",
                  projectId: "proj-r12",
                  title: "Follow-up failed run snapshot",
                  status: "failed",
                  activityRunStatus: null,
                  latestRunId: RunId.make("run-r16-other-failed"),
                }),
                makeThreadSnapshot({
                  id: "thread-r16-launch-diff-snap",
                  projectId: "proj-r12",
                  title: "Follow-up active run snapshot",
                  status: "running",
                  activityRunStatus: "running",
                  activeRunId: RunId.make("run-r16-other-active"),
                  latestRunId: RunId.make("run-r16-other-active"),
                }),
                makeThreadSnapshot({
                  id: "thread-r17-launch-immediate-term",
                  projectId: "proj-r12",
                  title: "Mismatched active follow-up while own launch finished",
                  status: "running",
                  activityRunStatus: "running",
                  activeRunId: RunId.make("run-r17-other-live"),
                  latestRunId: RunId.make("run-r17-other-live"),
                }),
                makeThreadSnapshot({
                  id: "thread-r17-conflict-ids",
                  projectId: "proj-r12",
                  title: "Conflicting activeRunId vs latestRunId",
                  status: "failed",
                  activityRunStatus: null,
                  activeRunId: RunId.make("run-r17-conflict-own"),
                  latestRunId: RunId.make("run-r17-conflict-other"),
                }),
              ],
            }),
          getThreadShell: () => Effect.succeed(null),
          getThreadRecords: (tid: ThreadId) =>
            Effect.succeed({ runs: r16RunsByThread.get(tid as string) ?? [] }),
        } as unknown as ProjectionStoreV2["Service"];
        const r16Orchestrator = {
          dispatch: (cmd: { readonly type: string; readonly runId?: string }) => {
            r16DispatchedCmds.push({ type: cmd.type, ...(cmd.runId ? { runId: cmd.runId } : {}) });
            if (cmd.runId === "run-r16-own-missing") {
              return Effect.fail(
                new Error(
                  cmd.type === "queued-run.cancel"
                    ? `Run ${cmd.runId} is not queued.`
                    : `Run ${cmd.runId} is not interruptible.`,
                ),
              );
            }
            if (cmd.runId === "run-r17-active-then-vanish") {
              return Effect.succeed({ sequence: 1, storedEvents: [] });
            }
            return Effect.succeed({
              sequence: 1,
              storedEvents: [
                {
                  event: {
                    type: "run.interrupted" as const,
                    payload: { runId: cmd.runId ?? "" },
                  },
                },
              ],
            });
          },
          getThreadRecords: (tid: ThreadId) => {
            if ((tid as string) === "thread-r17-int-unconfirmed") {
              r17VerifyReadCount += 1;
              if (r17VerifyReadCount >= 2) {
                return Effect.succeed({ runs: [] });
              }
            }
            return Effect.succeed({ runs: r16RunsByThread.get(tid as string) ?? [] });
          },
        } as unknown as OrchestratorV2["Service"];
        const r16CrewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection: r16Projection,
          orchestrator: r16Orchestrator,
        });

        yield* sql`
          INSERT INTO xtwork_crew_runs (
            crew_id, leader_id, thread_id, project_id, parent_thread_id, client_request_id,
            item_id, title, prompt, approval_grant, state, dispatched_run_id,
            lease_epoch, lease_expires_at, interrupt_pending, digest_state, created_at, updated_at
          ) VALUES (
            'crew-r16-int-scoped', ${peer.id}, 'thread-r16-int-missing-own', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r16-int-scoped',
            NULL, 'Scoped Interrupt Only Own Run', 'Prompt', 'scoped_whitelist', 'cancelled',
            'run-r16-own-missing', 1, NULL, 1, 'skipped', ${now - 10_000}, ${now - 10_000}
          ), (
            'crew-r17-int-unconfirmed', ${peer.id}, 'thread-r17-int-unconfirmed', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r17-int-unconfirmed',
            NULL, 'Active Run Accepted Without Terminal Event Then Omitted', 'Prompt', 'scoped_whitelist', 'cancelled',
            'run-r17-active-then-vanish', 1, NULL, 1, 'skipped', ${now - 10_000}, ${now - 10_000}
          ), (
            'crew-r16-diff-snap', ${peer.id}, 'thread-r16-diff-snap-fail', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r16-diff-snap',
            NULL, 'Running Crew With Different Failed Snapshot', 'Prompt', 'scoped_whitelist', 'running',
            'run-r16-own-running', 1, NULL, 0, 'none', ${now - 10_000}, ${now - 10_000}
          ), (
            'crew-r16-launch-diff', ${peer.id}, 'thread-r16-launch-diff-snap', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r16-launch-diff',
            NULL, 'Launching Crew With Different Active Snapshot', 'Prompt', 'scoped_whitelist', 'launching',
            'run-r16-own-launch', 1, ${now + 20_000}, 0, 'none', ${now - 5_000}, ${now - 5_000}
          ), (
            'crew-r17-launch-immediate', ${peer.id}, 'thread-r17-launch-immediate-term', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r17-launch-immediate',
            NULL, 'Launching Crew With Immediate Terminal Record', 'Prompt', 'scoped_whitelist', 'launching',
            'run-r17-launch-done', 1, ${now + 20_000}, 0, 'none', ${now - 5_000}, ${now - 5_000}
          ), (
            'crew-r17-conflict-ids', ${peer.id}, 'thread-r17-conflict-ids', 'proj-r12',
            'xtwork-leader-r12-peer', 'req-r17-conflict-ids',
            NULL, 'Conflicting activeRunId vs latestRunId Snapshot', 'Prompt', 'scoped_whitelist', 'running',
            'run-r17-conflict-own', 1, NULL, 0, 'none', ${now - 10_000}, ${now - 10_000}
          )
        `;
        yield* r16CrewScheduler.reconcileCrewRuns(now);
        expect(r16DispatchedCmds.some((c) => c.runId === "run-r16-unrelated-active")).toBe(false);
        expect(r16DispatchedCmds.some((c) => c.runId === "run-r16-own-missing")).toBe(true);
        const [r16ScopedIntBefore90s] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r16-int-scoped'
        `;
        expect(r16ScopedIntBefore90s?.interruptPending).toBe(1);
        const [r17UnconfirmedInt] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r17-int-unconfirmed'
        `;
        expect(r17UnconfirmedInt?.interruptPending).toBe(1);
        expect((yield* r16CrewScheduler.getCrew("crew-r16-diff-snap"))?.state).toBe("running");
        expect((yield* r16CrewScheduler.getCrew("crew-r16-launch-diff"))?.state).toBe("launching");
        expect((yield* r16CrewScheduler.getCrew("crew-r17-launch-immediate"))?.state).toBe("completed");
        expect((yield* r16CrewScheduler.getCrew("crew-r17-conflict-ids"))?.state).toBe("running");

        yield* r16CrewScheduler.reconcileCrewRuns(now + 25_000);
        expect((yield* r16CrewScheduler.getCrew("crew-r16-launch-diff"))?.state).toBe("failed");
        const [r16ScopedIntAt35s] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r16-int-scoped'
        `;
        expect(r16ScopedIntAt35s?.interruptPending).toBe(1);
        const [r17UnconfirmedIntAt35s] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r17-int-unconfirmed'
        `;
        expect(r17UnconfirmedIntAt35s?.interruptPending).toBe(1);
        expect((yield* r16CrewScheduler.getCrew("crew-r16-diff-snap"))?.state).toBe("running");
        expect((yield* r16CrewScheduler.getCrew("crew-r17-conflict-ids"))?.state).toBe("running");

        yield* r16CrewScheduler.reconcileCrewRuns(now - 10_000 + 89_999);
        const [r16ScopedIntAt89999] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r16-int-scoped'
        `;
        expect(r16ScopedIntAt89999?.interruptPending).toBe(1);
        const [r17UnconfirmedIntAt89999] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r17-int-unconfirmed'
        `;
        expect(r17UnconfirmedIntAt89999?.interruptPending).toBe(1);
        expect((yield* r16CrewScheduler.getCrew("crew-r16-diff-snap"))?.state).toBe("running");
        expect((yield* r16CrewScheduler.getCrew("crew-r17-conflict-ids"))?.state).toBe("running");

        yield* r16CrewScheduler.reconcileCrewRuns(now - 10_000 + 90_000);
        const [r16ScopedIntAfter90s] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r16-int-scoped'
        `;
        expect(r16ScopedIntAfter90s?.interruptPending).toBe(0);
        const [r17UnconfirmedIntAfter90s] = yield* sql<{ readonly interruptPending: number }>`
          SELECT interrupt_pending AS "interruptPending" FROM xtwork_crew_runs WHERE crew_id = 'crew-r17-int-unconfirmed'
        `;
        expect(r17UnconfirmedIntAfter90s?.interruptPending).toBe(0);
        expect((yield* r16CrewScheduler.getCrew("crew-r16-diff-snap"))?.state).toBe("failed");
        expect((yield* r16CrewScheduler.getCrew("crew-r17-conflict-ids"))?.state).toBe("failed");
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });
});
