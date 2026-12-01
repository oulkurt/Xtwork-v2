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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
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
import { layer as xtworkImLayer, route as xtworkImRoute } from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { XtworkNavigatorHome, loadNavigatorHomeContextHook } from "./XtworkNavigatorHome.ts";
import { makeNavigatorInquiriesStore } from "./XtworkNavigatorInquiries.ts";
import { makeNavigatorItemsStore } from "./XtworkNavigatorItems.ts";
import {
  getActiveNavigatorControlPlaneRuntime,
  runNavigatorTool,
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
              if (cmd.type === "run.interrupt") interrupted.push(cmd);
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
        const crewScheduler = yield* makeCrewScheduler({
          leaders,
          items,
          inquiries,
          projection,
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
        const prepBlocked = yield* squads.prepareArchiveForLeader(peerB.id);
        expect(prepBlocked.blocked).toBe(true);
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
            if (cmd.type === "run.interrupt") {
              interruptedRunIds.push(String(cmd.runId));
              return Effect.succeed({ sequence: interruptedRunIds.length, storedEvents: [] });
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
});
