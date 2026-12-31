// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalJsonInEffect:off effectTryWithoutCatch:off
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, EnvironmentId, ProjectId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import type { AgentAwarenessThread, ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { PI_DRIVER, PI_INSTANCE_ID } from "../xtwork/bundledPiSettings.ts";
import { bridgeRpcError } from "./XtworkImBridgeHost.ts";
import { dispatchIdentity, inboundMessage, makeDispatcher, sameAudience } from "./XtworkImDispatch.ts";
import { imToolAllowed, runImTool } from "./XtworkImMcp.ts";
import { XtworkImMemory } from "./XtworkImMemory.ts";
import { makeProactiveNavigator } from "./XtworkProactiveNavigator.ts";
import {
  DEFAULT_LEADER_ID,
  ImApprovals,
  PRIMARY_LEADER_REQUIRED_ERROR,
  canReuseProviderSession,
  containsLeaderPausedError,
  containsPrimaryLeaderRequiredError,
  desktopContext,
  evaluateThreadAccess,
  hashArgs,
  imError,
  narrowDelegatedPolicy,
  normalizeExecutionContext,
  type Execution,
  type TurnExecutionContext,
} from "./XtworkImSecurity.ts";
import { XtworkIm, classifyDeliverySendOutcome, makeBridgeEventHandler, makeDeliverySync, route as xtworkImRoute } from "./XtworkImService.ts";
import { buildOwnerNeedsYou, buildScopedAwareness, redactDiagnosticText } from "./XtworkLeaderAwareness.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";

function makeAwarenessThread(input: {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly status?: AgentAwarenessThread["status"];
  readonly activityRunStatus?: AgentAwarenessThread["activityRunStatus"];
  readonly pendingRuntimeRequest?: AgentAwarenessThread["pendingRuntimeRequest"];
}): AgentAwarenessThread {
  const now = DateTime.nowUnsafe();
  return {
    id: ThreadId.make(input.id),
    projectId: ProjectId.make(input.projectId),
    title: input.title,
    status: input.status ?? "running",
    activityRunStatus: input.activityRunStatus ?? "running",
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make(input.id),
      relationshipToParent: null,
    },
    latestRunBackgroundWake: false,
    latestRunStopRequested: false,
    modelSelection: { instanceId: "pi-bundled", model: "xtwork/standard" } as AgentAwarenessThread["modelSelection"],
    pendingBackgroundTasks: [],
    pendingRuntimeRequest: input.pendingRuntimeRequest ?? null,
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

describe("ADR-013 Slice 1: Leader security, persistence, awareness, and isolation", () => {
  it("blocks guessed thread IDs and enforces strict cross-group isolation before counting", () => {
    const groupACaller = normalizeExecutionContext({
      source: "im",
      leaderId: DEFAULT_LEADER_ID,
      bindingId: "bind-1",
      bindingEpoch: 1,
      connectionId: "conn-feishu",
      chatId: "chat-A",
      chatKind: "group",
      senderRole: "member",
      replyAudience: "group",
      isolatedWorkspaceRoot: "/tmp/ws/a",
      companionScope: "group:a",
    });

    // Guessed Group B thread ID
    expect(
      evaluateThreadAccess({
        caller: groupACaller,
        awarenessScope: { kind: "all_local", projectIds: [] },
        action: "status_read",
        target: {
          threadId: "xtwork-im-group-secret-b",
          projectId: "proj-scratch",
          isProtected: true,
          replyAudience: "group",
          leaderId: DEFAULT_LEADER_ID,
          connectionId: "conn-feishu",
          chatId: "chat-B",
        },
      }).allowed,
    ).toBe(false);

    // Guessed desktop private thread ID
    expect(
      evaluateThreadAccess({
        caller: groupACaller,
        awarenessScope: { kind: "all_local", projectIds: [] },
        action: "status_read",
        target: {
          threadId: "thread-local-finance",
          projectId: "proj-finance",
          isProtected: false,
          replyAudience: "local_only",
          leaderId: null,
        },
      }).allowed,
    ).toBe(false);

    // Owner DM cannot see desktop local sessions by default unless explicitly granted
    const ownerDmCaller = normalizeExecutionContext({
      source: "im",
      leaderId: DEFAULT_LEADER_ID,
      connectionId: "conn-feishu",
      chatId: "dm-owner",
      chatKind: "dm",
      senderRole: "owner",
      replyAudience: "owner_dm",
      isolatedWorkspaceRoot: "/tmp/ws/dm",
      companionScope: "private",
    });
    expect(
      evaluateThreadAccess({
        caller: ownerDmCaller,
        awarenessScope: { kind: "all_local", projectIds: [] },
        action: "status_read",
        target: {
          threadId: "thread-local-finance",
          projectId: "proj-finance",
          isProtected: false,
          replyAudience: "local_only",
        },
      }).allowed,
    ).toBe(false);

    // Explicit grant allows Owner DM to inspect granted local thread
    expect(
      evaluateThreadAccess({
        caller: ownerDmCaller,
        awarenessScope: { kind: "all_local", projectIds: [] },
        ownerDmDesktopGrants: new Set(["thread-local-finance"]),
        action: "status_read",
        target: {
          threadId: "thread-local-finance",
          projectId: "proj-finance",
          isProtected: false,
          replyAudience: "local_only",
        },
      }).allowed,
    ).toBe(true);
  });

  it("protects prefixless derived threads, fails closed on missing run policy, and detects policy digest changes", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeLeaderStore();
        yield* store.ensureDefaultLeader();
        const derivedThreadId = "derived-subagent-9821"; // intentionally NO `xtwork-im-` prefix!
        const ctx1 = normalizeExecutionContext({
          source: "im",
          leaderId: DEFAULT_LEADER_ID,
          bindingId: "bind-1",
          bindingEpoch: 1,
          connectionId: "conn-feishu",
          chatId: "chat-ops",
          chatKind: "group",
          senderRole: "member",
          replyAudience: "group",
          isolatedWorkspaceRoot: "/tmp/ws/ops",
          companionScope: "group:ops",
        });

        // Persist execution policy BEFORE launch (unattached — run_id IS NULL)
        const pol1 = yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-feishu:msg-1",
          threadId: derivedThreadId,
          context: ctx1,
        });
        expect(store.isProtectedThreadSync(derivedThreadId)).toBe(true);
        expect(imToolAllowed(derivedThreadId, "im__reply", true, store.isProtectedThreadSync(derivedThreadId))).toBe(true);
        expect(imToolAllowed(derivedThreadId, "im__native_policy", true, store.isProtectedThreadSync(derivedThreadId))).toBe(false);
        expect(imToolAllowed(derivedThreadId, "im__native_policy", false, store.isProtectedThreadSync(derivedThreadId))).toBe(true);

        // S1: Unattached policy (no bindRunPolicy yet, or missing runId) MUST fail closed!
        expect(store.resolveProviderPolicySync(derivedThreadId)).toEqual({
          protected: true,
          policyDigest: null,
          failClosed: true,
          policyChanged: false,
        });
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-1")).toEqual({
          protected: true,
          policyDigest: null,
          failClosed: true,
          policyChanged: false,
        });

        // S1: Binding wrong commandId/threadId fails closed
        const badBind = yield* store.bindRunPolicy("im:conn-feishu:unknown", derivedThreadId, "run-1").pipe(Effect.result);
        expect(badBind._tag).toBe("Failure");

        // Bind exact (commandId, threadId) -> run-1 before provider launch
        yield* store.bindRunPolicy("im:conn-feishu:msg-1", derivedThreadId, "run-1");
        expect(store.hasRunPolicySync({ runId: "run-1" })).toBe(true);
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-1")).toEqual({
          protected: true,
          policyDigest: pol1.policyDigest,
          failClosed: false,
          policyChanged: false,
        });

        // A rogue/scheduled run on the SAME protected thread without its own bound policy MUST fail closed!
        expect(store.hasRunPolicySync({ commandId: "scheduled-unpersisted-cmd" })).toBe(false);
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-rogue")).toEqual({
          protected: true,
          policyDigest: null,
          failClosed: true,
          policyChanged: false,
        });

        // An unpersisted xtwork-im-* thread also fails closed
        expect(store.resolveProviderPolicySync("xtwork-im-group-unpersisted", "run-x")).toEqual({
          protected: true,
          policyDigest: null,
          failClosed: true,
          policyChanged: false,
        });

        // S2: Run A opens Pi with policy X -> Run B queues with policy Y and is cancelled before opening Pi ->
        // Run C also uses policy Y -> comparing against native session A ("native-pi-1") MUST STILL detect policyChanged=true!
        const narrower = narrowDelegatedPolicy(ctx1, { isolatedWorkspaceRoot: "/tmp/ws/ops/sub" });
        expect(canReuseProviderSession(ctx1.policyDigest, narrower.policyDigest)).toBe(false);
        expect(canReuseProviderSession(ctx1.policyDigest, ctx1.policyDigest)).toBe(true);
        yield* store.recordNativeThreadPolicy(derivedThreadId, "native-pi-1", pol1.policyDigest);

        // Run B binds policy Y (never opens Pi / cancelled)
        yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-feishu:msg-2",
          threadId: derivedThreadId,
          context: narrower,
        });
        yield* store.bindRunPolicy("im:conn-feishu:msg-2", derivedThreadId, "run-2");

        // Run C also binds policy Y and tries to resume native-pi-1 (which belongs to policy X!)
        yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-feishu:msg-3",
          threadId: derivedThreadId,
          context: narrower,
        });
        yield* store.bindRunPolicy("im:conn-feishu:msg-3", derivedThreadId, "run-3");

        expect(store.resolveProviderPolicySync(derivedThreadId, "run-3", "native-pi-1")).toEqual({
          protected: true,
          policyDigest: narrower.policyDigest!,
          failClosed: false,
          policyChanged: true,
        });
        // Once Run C opens a clean conversation "native-pi-2" and records policy Y, subsequent turns with Y reuse it cleanly!
        yield* store.recordNativeThreadPolicy(derivedThreadId, "native-pi-2", narrower.policyDigest!);
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-3", "native-pi-2")).toEqual({
          protected: true,
          policyDigest: narrower.policyDigest!,
          failClosed: false,
          policyChanged: false,
        });
        // Unknown / unrecorded native session also triggers policyChanged=true (fail-closed)
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-3", "native-unknown").policyChanged).toBe(true);
        // Run-1 retains its exact original policy digest even after run-2/run-3 are queued/bound!
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-1", "native-pi-1")).toEqual({
          protected: true,
          policyDigest: pol1.policyDigest,
          failClosed: false,
          policyChanged: false,
        });

        // S12: bindRunPolicySql inside a rolled-back transaction leaves BOTH SQLite and in-memory cache untouched!
        yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-feishu:msg-rollback",
          threadId: derivedThreadId,
          context: ctx1,
        });
        const sqlClient = yield* SqlClient.SqlClient;
        const rolledBack = yield* sqlClient.withTransaction(
          Effect.gen(function* () {
            yield* store.bindRunPolicySql("im:conn-feishu:msg-rollback", derivedThreadId, "run-reusable-ordinal");
            return yield* Effect.fail("simulated-crash-before-commit");
          }),
        ).pipe(Effect.result);
        expect(rolledBack._tag).toBe("Failure");
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-reusable-ordinal").failClosed).toBe(true);
        // Another message after restart can bind the exact same ordinal run_id without hitting UNIQUE constraint!
        yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-feishu:msg-after-crash",
          threadId: derivedThreadId,
          context: ctx1,
        });
        const boundAfterCrash = yield* store.bindRunPolicy("im:conn-feishu:msg-after-crash", derivedThreadId, "run-reusable-ordinal");
        expect(boundAfterCrash.runId).toBe("run-reusable-ordinal");
        expect(store.resolveProviderPolicySync(derivedThreadId, "run-reusable-ordinal").failClosed).toBe(false);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("isolates Leader rebinding epochs so crash replays never collide with a new Leader's thread or session", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeLeaderStore();
        const leaderA = yield* store.ensureDefaultLeader();
        const leaderB = yield* store.createLeader({ name: "研发主管", avatar: "研", role: "工程交付主管" });

        const binding1 = yield* store.ensureBinding("conn-wecom", leaderA.id);
        expect(binding1.epoch).toBe(1);
        expect(binding1.leaderId).toBe(leaderA.id);

        const route = inboundMessage({
          connectionId: "conn-wecom",
          platformMsgId: "msg-100",
          chatId: "group-eng",
          chatKind: "group",
          senderRole: "member",
          text: "Check CI",
        });
        const idEpoch1 = dispatchIdentity(route, "/tmp/im", undefined, binding1);

        // Rebind connection to Leader B -> bumps epoch and assigns new bindingId
        const binding2 = yield* store.rebindConnection("conn-wecom", leaderB.id);
        expect(binding2).toBeDefined();
        expect(binding2!.epoch).toBe(2);
        expect(binding2!.bindingId).not.toBe(binding1.bindingId);
        expect(binding2!.leaderId).toBe(leaderB.id);

        const idEpoch2 = dispatchIdentity(route, "/tmp/im", undefined, binding2!);
        expect(idEpoch2.threadId).not.toBe(idEpoch1.threadId);
        expect(sameAudience(idEpoch1.context, idEpoch2.context)).toBe(false);
        expect(idEpoch1.context.leaderId).toBe(leaderA.id);
        expect(idEpoch2.context.leaderId).toBe(leaderB.id);

        // S7: Legacy pre-ADR-013 context (bindingId=null, bindingEpoch=null) matches initial default epoch-1 binding,
        // preserving linked chat threads on upgrade while NEVER matching rebound epoch-2!
        const legacyCtx = dispatchIdentity(route, "/tmp/im").context;
        expect(legacyCtx.bindingId).toBeNull();
        expect(legacyCtx.bindingEpoch).toBeNull();
        expect(sameAudience(legacyCtx, idEpoch1.context)).toBe(true);
        expect(sameAudience(legacyCtx, idEpoch2.context)).toBe(false);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("binds group private-memory sharing to an exact full content snapshot hash, enforces runId+audience, and never grants live read access (S8/S9)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-snapshot-share-"));
    const memory = new XtworkImMemory(dir);
    // S9: Ensure snapshot > 1200 chars is NOT truncated in approval payload!
    const fullNote = `Q4 roadmap: launch Leader Slice 1.\n${"detail-line ".repeat(150)}END_OF_COMPLETE_SNAPSHOT`;
    expect(fullNote.length).toBeGreaterThan(1500);
    await memory.write("private", fullNote, "roadmap.md", DEFAULT_LEADER_ID);

    const approvals = new ImApprovals();
    const groupCtx = normalizeExecutionContext({
      source: "im",
      leaderId: DEFAULT_LEADER_ID,
      connectionId: "conn-feishu",
      chatId: "chat-team",
      chatKind: "group",
      senderRole: "member",
      replyAudience: "group",
      isolatedWorkspaceRoot: dir,
      companionScope: "group:team",
    });
    const execution: Execution & { readonly inbound?: ReturnType<typeof inboundMessage> } = {
      turnId: "run-share-1",
      threadId: "xtwork-im-group-team",
      context: groupCtx,
      inbound: inboundMessage({
        connectionId: "conn-feishu",
        platformMsgId: "pm-share-1",
        chatId: "chat-team",
        chatName: "核心研发群",
        chatKind: "group",
        senderRole: "member",
      }),
    };

    const controller = new AbortController();
    const sharePromise = runImTool(
      { approvals, memory, markReplySucceeded: () => {} },
      execution,
      "im__memory_read",
      { scope: "private", note: "roadmap.md" },
      controller.signal,
    );

    // Wait a microtask for approval request to register
    await new Promise((r) => setTimeout(r, 10));
    const pending = approvals.list();
    expect(pending).toHaveLength(1);
    const req = pending[0]!;
    expect(req.toolName).toBe("im__memory_share");
    expect(req.snapshotHash).toBeTruthy();
    const snapshotHash = req.snapshotHash!;
    expect(req.targetScope).toBe("group:team");
    expect(req.targetChatName).toBe("核心研发群");
    expect(req.contentSnapshot).toBe(fullNote);
    expect(req.contentSnapshot).toContain("END_OF_COMPLETE_SNAPSHOT");

    // 1. status_read summary MUST NEVER expose raw details or contentSnapshot
    const summary = approvals.listStatusSummary(new Set(["xtwork-im-group-team"]));
    expect(summary).toEqual({ totalCount: 1, countByThreadId: { "xtwork-im-group-team": 1 } });
    expect(JSON.stringify(summary)).not.toContain("Q4 roadmap");

    // 2. S8: Missing expectedRunId or missing expectedAudience MUST be rejected!
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: undefined,
        expectedAudience: "group",
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(false);
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-share-1",
        expectedAudience: undefined,
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(false);

    // 2. Non-desktop caller MUST be rejected
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: false,
        expectedRunId: "run-share-1",
        expectedAudience: "group",
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(false);

    // 3. Approving WITHOUT expectedSnapshotHash MUST be rejected
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-share-1",
        expectedAudience: "group",
      }),
    ).toBe(false);

    // 4. Wrong snapshotHash or wrong runId or wrong audience MUST be rejected
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-other",
        expectedAudience: "group",
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(false);
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-share-1",
        expectedAudience: "owner_dm",
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(false);
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-share-1",
        expectedAudience: "group",
        expectedSnapshotHash: "tampered-hash",
      }),
    ).toBe(false);

    // 5. Verified desktop Owner with matching runId, audience, and snapshotHash succeeds
    expect(
      approvals.decide(req.id, true, {
        desktopOwnerVerified: true,
        expectedRunId: "run-share-1",
        expectedAudience: "group",
        expectedSnapshotHash: snapshotHash,
      }),
    ).toBe(true);

    const result = (await sharePromise) as { shared: boolean; note: string; snapshotHash: string; content: string };
    expect(result.shared).toBe(true);
    expect(result.snapshotHash).toBe(req.snapshotHash);
    expect(result.note).toMatch(/^shared-[a-f0-9]+\.md$/u);

    // 6. Snapshot was copied into group scope; mutating private note afterwards does NOT alter group snapshot
    await memory.write("private", "TOP SECRET SALARY DATA", "roadmap.md", DEFAULT_LEADER_ID);
    const groupCopy = await memory.read("group:team", result.note, DEFAULT_LEADER_ID);
    expect(groupCopy).toContain("launch Leader Slice 1");
    expect(groupCopy).not.toContain("TOP SECRET SALARY DATA");
  });

  it("migrates legacy companion/ directory per-file idempotently and finishes interrupted partial copies (S10)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-legacy-migrate-"));
    await mkdir(join(dir, "private", "notes"), { recursive: true });
    await mkdir(join(dir, "groups", "g1"), { recursive: true });
    await mkdir(join(dir, "groups", "g2"), { recursive: true });
    await writeFile(join(dir, "ROLE.md"), "Legacy role prompt", "utf8");
    await writeFile(join(dir, "private", "MEMORY.md"), "Legacy private memory", "utf8");
    await writeFile(join(dir, "private", "notes", "plan.md"), "Legacy note", "utf8");
    await writeFile(join(dir, "groups", "g1", "MEMORY.md"), "Legacy group g1 memory", "utf8");
    await writeFile(join(dir, "groups", "g2", "MEMORY.md"), "Legacy group g2 memory", "utf8");

    // Simulate a crash mid-migration where `leaders/leader-default/private/` and `groups/g1/`
    // were partially created with ONE file, leaving the remaining files uncopied!
    await mkdir(join(dir, "leaders", DEFAULT_LEADER_ID, "private"), { recursive: true });
    await writeFile(join(dir, "leaders", DEFAULT_LEADER_ID, "private", "MEMORY.md"), "Newer existing memory", "utf8");

    const memory = new XtworkImMemory(dir);
    await memory.ensureMigrated(DEFAULT_LEADER_ID);

    expect(await memory.read("role", undefined, DEFAULT_LEADER_ID)).toBe("Legacy role prompt");
    // Existing Leader file MUST NOT be clobbered!
    expect(await memory.read("private", undefined, DEFAULT_LEADER_ID)).toBe("Newer existing memory");
    // Missing sibling files inside already-existing directories MUST still be copied!
    expect(await memory.read("private", "plan.md", DEFAULT_LEADER_ID)).toBe("Legacy note");
    expect(await memory.read("group:g1", undefined, DEFAULT_LEADER_ID)).toBe("Legacy group g1 memory");
    expect(await memory.read("group:g2", undefined, DEFAULT_LEADER_ID)).toBe("Legacy group g2 memory");

    // Original legacy file remains untouched as backup
    expect(await readFile(join(dir, "ROLE.md"), "utf8")).toBe("Legacy role prompt");
  });

  it("prevents narrowDelegatedPolicy from widening authority and redacts secrets/home paths in diagnostics", () => {
    const groupCtx = normalizeExecutionContext({
      source: "im",
      leaderId: DEFAULT_LEADER_ID,
      connectionId: "conn-1",
      chatId: "chat-1",
      chatKind: "group",
      senderRole: "member",
      replyAudience: "group",
      isolatedWorkspaceRoot: "/tmp/ws/group1",
      companionScope: "group:g1",
    });

    // Attempt to widen group -> owner_dm / desktop / private scope MUST stay strictly narrowed
    const attempted = narrowDelegatedPolicy(groupCtx, {
      source: "desktop",
      senderRole: "owner",
      replyAudience: "owner_dm",
      companionScope: "private",
      isolatedWorkspaceRoot: "/etc",
    });
    expect(attempted.source).toBe("im");
    expect(attempted.senderRole).toBe("member");
    expect(attempted.replyAudience).toBe("group");
    expect(attempted.companionScope).toBe("group:g1");
    expect(attempted.isolatedWorkspaceRoot).toBe("/tmp/ws/group1");

    const redacted = redactDiagnosticText(
      JSON.stringify({
        auth: "Bearer super_secret_token_987654321",
        appSecret: "my-feishu-app-secret",
        key: "sk_live_abcdefgh123456",
        macPath: "/Users/alice/Documents/secret.txt",
        linuxPath: "/home/bob/.ssh/id_rsa",
        winPath: "C:\\Users\\charlie\\secrets.env",
      }),
    );
    expect(redacted).not.toContain("super_secret_token_987654321");
    expect(redacted).not.toContain("my-feishu-app-secret");
    expect(redacted).not.toContain("sk_live_abcdefgh123456");
    expect(redacted).not.toContain("/Users/alice");
    expect(redacted).not.toContain("/home/bob");
    expect(redacted).not.toContain("C:\\Users\\charlie");
    expect(redacted).toContain("[REDACTED]");
  });

  it("aggregates Needs You across local and IM threads for desktop Owner while keeping group views isolated", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeLeaderStore();
        const leader = yield* store.ensureDefaultLeader();

        const groupAThreadId = "xtwork-im-group-a";
        const groupBThreadId = "xtwork-im-group-b";
        const localThreadId = "local-thread-build";

        const groupACtx: TurnExecutionContext = normalizeExecutionContext({
          source: "im",
          leaderId: leader.id,
          connectionId: "conn-feishu",
          chatId: "chat-A",
          chatKind: "group",
          senderRole: "member",
          replyAudience: "group",
          isolatedWorkspaceRoot: "/tmp/ws/a",
          companionScope: "group:a",
        });
        const groupBCtx: TurnExecutionContext = normalizeExecutionContext({
          source: "im",
          leaderId: leader.id,
          connectionId: "conn-feishu",
          chatId: "chat-B",
          chatKind: "group",
          senderRole: "member",
          replyAudience: "group",
          isolatedWorkspaceRoot: "/tmp/ws/b",
          companionScope: "group:b",
        });

        yield* store.persistPolicyBeforeLaunch({ commandId: "im:conn-feishu:a1", threadId: groupAThreadId, context: groupACtx, runId: "run-a1" });
        yield* store.persistPolicyBeforeLaunch({ commandId: "im:conn-feishu:b1", threadId: groupBThreadId, context: groupBCtx, runId: "run-b1" });

        const approvals = new ImApprovals();
        const pendingApproval = approvals.require(
          { turnId: "run-a1", threadId: groupAThreadId, context: groupACtx },
          "bash",
          { command: "cat /etc/hosts" },
        );

        const snapshotThreads: AgentAwarenessThread[] = [
          makeAwarenessThread({ id: groupAThreadId, projectId: "proj-scratch", title: "群聊 A 任务", status: "running", activityRunStatus: "running" }),
          makeAwarenessThread({ id: groupBThreadId, projectId: "proj-scratch", title: "群聊 B 机密任务", status: "running", activityRunStatus: "running" }),
          makeAwarenessThread({
            id: localThreadId,
            projectId: "proj-app",
            title: "本机发版检查",
            status: "waiting",
            activityRunStatus: "waiting",
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("req-1"),
              kind: "user_input",
              createdAt: DateTime.nowUnsafe(),
            },
          }),
        ];

        // 1. Desktop Owner sees all authorized tasks + Group A approval in Needs You
        const ownerView = buildOwnerNeedsYou({
          caller: { ...desktopContext, leaderId: leader.id },
          leader,
          snapshotSequence: 42,
          snapshotThreads,
          leaderStore: store,
          approvals,
          environmentId: EnvironmentId.make("local"),
        });
        expect(ownerView.approvals).toHaveLength(1);
        expect(ownerView.awareness.threads.map((t) => t.threadId)).toEqual(
          expect.arrayContaining([groupAThreadId, groupBThreadId, localThreadId]),
        );
        expect(ownerView.awareness.needsYouCount).toBe(2); // Group A (IM approval) + Local (waiting_for_input)

        // 2. Group B caller MUST see ONLY Group B — zero leak of Group A title, approval, or Local task!
        const groupBView = buildScopedAwareness({
          caller: groupBCtx,
          leader,
          snapshotSequence: 42,
          snapshotThreads,
          leaderStore: store,
          approvals,
          environmentId: EnvironmentId.make("local"),
        });
        expect(groupBView.threads.map((t) => t.threadId)).toEqual([groupBThreadId]);
        expect(groupBView.pendingApprovalCount).toBe(0);
        expect(groupBView.needsYouCount).toBe(0);
        expect(JSON.stringify(groupBView)).not.toContain("群聊 A");
        expect(JSON.stringify(groupBView)).not.toContain("本机发版检查");
        expect(JSON.stringify(groupBView)).not.toContain("/etc/hosts");

        // 3. Approve Group A's pending request -> clears from Owner Needs You
        const req = ownerView.approvals[0]!;
        expect(
          approvals.decide(req.id, true, {
            desktopOwnerVerified: true,
            expectedRunId: "run-a1",
            expectedAudience: "group",
          }),
        ).toBe(true);
        yield* Effect.promise(() => pendingApproval);

        const afterView = buildOwnerNeedsYou({
          caller: { ...desktopContext, leaderId: leader.id },
          leader,
          snapshotSequence: 43,
          snapshotThreads,
          leaderStore: store,
          approvals,
          environmentId: EnvironmentId.make("local"),
        });
        expect(afterView.approvals).toHaveLength(0);
        expect(afterView.awareness.pendingApprovalCount).toBe(0);
        expect(afterView.awareness.needsYouCount).toBe(1); // Only local waiting_for_input remains
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("persists Leaders, bindings, protected threads, and run policies across SQLite restarts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-leader-sqlite-"));
    const dbPath = join(dir, "state.sqlite");

    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeLeaderStore();
        yield* store.ensureDefaultLeader();
        yield* store.updateLeader(DEFAULT_LEADER_ID, { name: "小瞳总管", status: "paused" });
        yield* store.ensureBinding("conn-wechat", DEFAULT_LEADER_ID);
        const persisted = yield* store.persistPolicyBeforeLaunch({
          commandId: "im:conn-wechat:m1",
          threadId: "derived-restart-thread",
          runId: "run-restart-1",
          context: normalizeExecutionContext({
            source: "im",
            leaderId: DEFAULT_LEADER_ID,
            connectionId: "conn-wechat",
            chatId: "wx-dm",
            chatKind: "dm",
            senderRole: "owner",
            replyAudience: "owner_dm",
            isolatedWorkspaceRoot: "/tmp/ws/wx",
            companionScope: "private",
          }),
        });
        yield* store.recordNativeThreadPolicy("derived-restart-thread", "native-restart-1", persisted.policyDigest);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
    );

    // Reopen fresh LeaderStore against the exact same SQLite file
    await Effect.runPromise(
      Effect.gen(function* () {
        const reopened = yield* makeLeaderStore();
        const leader = yield* reopened.getLeader(DEFAULT_LEADER_ID);
        expect(leader?.name).toBe("小瞳总管");
        expect(leader?.status).toBe("paused");
        expect(reopened.isProtectedThreadSync("derived-restart-thread")).toBe(true);
        const sameNative = reopened.resolveProviderPolicySync("derived-restart-thread", "run-restart-1", "native-restart-1");
        expect(sameNative.failClosed).toBe(false);
        expect(sameNative.policyChanged).toBe(false);
        // Unknown native session fails closed (`policyChanged: true`) even after restart
        const unknownNative = reopened.resolveProviderPolicySync("derived-restart-thread", "run-restart-1", "native-unseen");
        expect(unknownNative.failClosed).toBe(false);
        expect(unknownNative.policyChanged).toBe(true);
        expect(reopened.resolveProviderPolicySync("derived-restart-thread", "run-unknown").failClosed).toBe(true);
        // S6: Historical binding tuple lookup survives restart
        const tuple = yield* reopened.findBindingByTuple("conn-wechat", DEFAULT_LEADER_ID, 1);
        expect(tuple?.leaderId).toBe(DEFAULT_LEADER_ID);
        expect(yield* reopened.findBindingByTuple("conn-wechat", "leader-other", 1)).toBeUndefined();
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath }))),
    );
  });

  it("keeps lost-ACK runs pending across temporary CONNECTION_OFFLINE errors and never settles unsent replies as replied (S3)", async () => {
    const inbound = inboundMessage({
      connectionId: "conn-feishu",
      platformMsgId: "pm-offline-1",
      messageId: "m-offline-1",
      chatId: "chat-1",
      chatKind: "dm",
      senderRole: "owner",
    });
    const threadId = "xtwork-im-dm-offline";
    const userMessageId = `xtwork-im:${hashArgs(inbound.key)}`;
    const settledKeys: string[] = [];
    const bridgeCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
    let bridgeOnline = false;
    let bridgeMsgState = "paused_pending";

    const fakeHost = {
      available: true,
      async request(method: string, params?: Record<string, unknown>) {
        bridgeCalls.push({ method, params });
        if (method === "inbound.ack") {
          if (bridgeMsgState === "paused_pending") bridgeMsgState = "delivered";
          return { message: { state: bridgeMsgState } };
        }
        if (method === "messages.reply") {
          if (!bridgeOnline) {
            throw bridgeRpcError('Connection "conn-feishu" is not currently connected', "CONNECTION_OFFLINE");
          }
          bridgeMsgState = "replied";
          return { result: { kind: "sent", platformId: "out-1" } };
        }
        if (method === "inbound.settle") {
          const event = String(params?.event ?? "");
          if (event === "reply" && bridgeMsgState === "replied") {
            return { moved: false, message: { state: "replied" } };
          }
          if (event === "fail" && bridgeMsgState === "delivered") {
            bridgeMsgState = "failed";
            return { moved: true, message: { state: "failed" } };
          }
          return { moved: false, message: { state: bridgeMsgState } };
        }
        return {};
      },
    };

    const reads: Array<{ runs: number; messages: number }> = [];
    const history = Array.from({ length: 200 }, (_, i) => ({ id: `old-${i}`, userMessageId: `old-user-${i}`, status: "completed" }));
    const allRuns = [...history, { id: "run-s3-1", userMessageId, status: "completed" }];
    const allMessages = [
      ...history.flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({ id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated history" }))),
      { id: userMessageId, runId: "run-s3-1", role: "user", text: "request" },
      { id: "part-1", runId: "run-s3-1", role: "assistant", text: "Task finished!" },
      { id: "part-2", runId: "run-s3-1", role: "assistant", text: "All pieces retained." },
    ];
    const fakeDispatch = {
      orchestrator: {
        getThreadRecords: (_threadId: ThreadId, fields: readonly string[], filter?: ProjectionRecordFilter) => {
          const runs = fields.includes("runs") ? allRuns.filter((run) => filter?.runIds === undefined || filter.runIds.some((id) => id === run.id)) : [];
          const messages = fields.includes("messages") ? allMessages.filter((message) =>
            (filter?.messageIds === undefined || filter.messageIds.some((id) => id === message.id)) &&
            (filter?.messageRunIds === undefined || filter.messageRunIds.some((id) => id === message.runId)) &&
            (filter?.messageRoles === undefined || filter.messageRoles.some((role) => role === message.role)),
          ) : [];
          reads.push({ runs: runs.length, messages: messages.length });
          return Effect.succeed({ runs, messages });
        },
      },
      settle: (key: string) =>
        Effect.sync(() => {
          settledKeys.push(key);
        }),
    } as never;

    const { sync } = makeDeliverySync(fakeHost, fakeDispatch, () => false);
    const row = {
      key: inbound.key,
      threadId,
      contextJson: "{}",
      payloadJson: JSON.stringify(inbound),
    };

    // Tick 1: Lost ACK reconciled (`paused_pending` -> `delivered`), reply hits CONNECTION_OFFLINE -> MUST NOT settle!
    await Effect.runPromise(sync(row));
    expect(bridgeMsgState).toBe("delivered");
    expect(settledKeys).toEqual([]);
    expect(bridgeCalls.filter((c) => c.method === "inbound.settle")).toHaveLength(0);

    // Tick 2: Connection comes back online -> reply succeeds -> settles locally cleanly!
    bridgeOnline = true;
    await Effect.runPromise(sync(row));
    expect(bridgeMsgState).toBe("replied");
    expect(settledKeys).toEqual([inbound.key]);
    expect(bridgeCalls.filter((call) => call.method === "messages.reply").map((call) => call.params?.text)).toEqual([
      "Task finished!\n\nAll pieces retained.", "Task finished!\n\nAll pieces retained.",
    ]);
    expect(reads.every((read) => read.runs <= 1 && read.messages <= 2)).toBe(true);

    // Permanent failure classification settles as "fail", never "reply"
    expect(classifyDeliverySendOutcome(undefined, { code: "CONNECTION_OFFLINE" })).toBe("temporary_failure");
    expect(classifyDeliverySendOutcome({ result: { kind: "failed", code: "rate_limited", retryable: true } })).toBe(
      "temporary_failure",
    );
    expect(classifyDeliverySendOutcome(undefined, { code: "CHAT_BLOCKED" })).toBe("permanent_failure");
    expect(classifyDeliverySendOutcome({ result: { kind: "failed", code: "forbidden", retryable: false } })).toBe(
      "permanent_failure",
    );
    expect(classifyDeliverySendOutcome({ result: { kind: "uncertain" } })).toBe("sent");
  });

  it("preserves same-policy reuse across mid-turn Pi native session switches while still failing closed on policy change (S16)", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* makeLeaderStore();
        yield* store.ensureDefaultLeader();

        const policyX = normalizeExecutionContext({
          source: "im",
          leaderId: DEFAULT_LEADER_ID,
          connectionId: "conn-feishu",
          chatId: "chat-handoff",
          chatKind: "group",
          senderRole: "member",
          replyAudience: "group",
          isolatedWorkspaceRoot: "/tmp/ws/handoff",
          companionScope: "group:handoff",
        });
        const policyY = normalizeExecutionContext({
          ...policyX,
          isolatedWorkspaceRoot: "/tmp/ws/handoff-v2",
        });

        // Turn 1 starts on native-pi-1 under policy X
        const run1 = yield* store.persistPolicyBeforeLaunch({
          commandId: "cmd-s16-1",
          threadId: "thread-s16",
          runId: "run-s16-1",
          context: policyX,
        });
        yield* store.recordNativeThreadPolicy("thread-s16", "native-pi-1", run1.policyDigest);

        // Mid-turn Pi extension calls ctx.newSession() -> replacement native-pi-child recorded with active run's digest
        const activePolicy = store.resolveProviderPolicySync("thread-s16", "run-s16-1");
        expect(activePolicy.failClosed).toBe(false);
        expect(activePolicy.policyDigest).toBe(run1.policyDigest);
        yield* store.recordNativeThreadPolicy("thread-s16", "native-pi-child", activePolicy.policyDigest!);

        // Turn 2 with SAME policy X resumes native-pi-child WITHOUT forcing a fresh conversation!
        yield* store.persistPolicyBeforeLaunch({
          commandId: "cmd-s16-2",
          threadId: "thread-s16",
          runId: "run-s16-2",
          context: policyX,
        });
        const turn2Check = store.resolveProviderPolicySync("thread-s16", "run-s16-2", "native-pi-child");
        expect(turn2Check.failClosed).toBe(false);
        expect(turn2Check.policyChanged).toBe(false);

        // Turn 3 with DIFFERENT policy Y MUST still see policyChanged: true on native-pi-child!
        yield* store.persistPolicyBeforeLaunch({
          commandId: "cmd-s16-3",
          threadId: "thread-s16",
          runId: "run-s16-3",
          context: policyY,
        });
        const turn3Check = store.resolveProviderPolicySync("thread-s16", "run-s16-3", "native-pi-child");
        expect(turn3Check.failClosed).toBe(false);
        expect(turn3Check.policyChanged).toBe(true);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
    );
  });

  it("rejects replayed known delivery keys when bindingId is supplied without matching leaderId and bindingEpoch (S6)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-s6-replay-"));
    const memory = new XtworkImMemory(dir);
    const fakeDeps = Layer.mergeAll(
      NodeFileSystem.layer,
      NodeSqliteClient.layer({ filename: ":memory:" }),
      Layer.succeed(OrchestratorV2, {
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
        dispatch: () => Effect.succeed({}),
      } as never),
      Layer.succeed(ManagedProjectFolders, {
        ensure: () => Effect.succeed(ProjectId.make("proj-1")),
      } as never),
      Layer.succeed(ServerSettingsService, {
        getSettings: Effect.succeed({}),
      } as never),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        yield* leaders.ensureDefaultLeader();
        const binding = yield* leaders.ensureBinding("conn-feishu", DEFAULT_LEADER_ID);
        const dispatcher = yield* makeDispatcher(dir, memory, leaders);

        const inbound = inboundMessage({
          connectionId: "conn-feishu",
          platformMsgId: "pm-replay-1",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
        });
        const storedCtx = normalizeExecutionContext({
          source: "im",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
          connectionId: "conn-feishu",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          replyAudience: "owner_dm",
          isolatedWorkspaceRoot: dir,
          companionScope: "private",
        });
        // Seed existing committed delivery row under `inbound.key`
        yield* sql`INSERT INTO xtwork_im_delivery (key, thread_id, message_id, context_json, payload_json, settled)
          VALUES (${inbound.key}, 'xtwork-im-dm-replay', 'msg-1', ${JSON.stringify(storedCtx)}, ${JSON.stringify(inbound)}, 0)`;

        // Replaying the SAME key with bindingId but OMITTED leaderId/bindingEpoch MUST be rejected BEFORE dedupe!
        const missingFields = yield* dispatcher
          .accept({
            connectionId: "conn-feishu",
            platformMsgId: "pm-replay-1",
            chatId: "chat-dm",
            chatKind: "dm",
            senderRole: "owner",
            bindingId: binding.bindingId,
          })
          .pipe(Effect.result);
        expect(missingFields._tag).toBe("Failure");
        if (missingFields._tag === "Failure") {
          expect(missingFields.failure.message).toContain("mismatched Leader binding tuple");
        }

        // Replaying the SAME key with mismatched epoch MUST also be rejected!
        const wrongEpoch = yield* dispatcher
          .accept({
            connectionId: "conn-feishu",
            platformMsgId: "pm-replay-1",
            chatId: "chat-dm",
            chatKind: "dm",
            senderRole: "owner",
            leaderId: binding.leaderId,
            bindingId: binding.bindingId,
            bindingEpoch: 99,
          })
          .pipe(Effect.result);
        expect(wrongEpoch._tag).toBe("Failure");

        // S21: When a prior failed dispatch left a delivery row WITHOUT committing a run,
        // rebinding to Leader B and pausing Leader A MUST refuse starting a new run on replay!
        yield* leaders.createLeader({ id: "leader-b", name: "Leader B" });
        yield* leaders.rebindConnection("conn-feishu", "leader-b");
        yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
        const pausedReplay = yield* dispatcher
          .accept({
            connectionId: "conn-feishu",
            platformMsgId: "pm-replay-1",
            chatId: "chat-dm",
            chatKind: "dm",
            senderRole: "owner",
            leaderId: binding.leaderId,
            bindingId: binding.bindingId,
            bindingEpoch: binding.epoch,
          })
          .pipe(Effect.result);
        expect(pausedReplay._tag).toBe("Failure");
        if (pausedReplay._tag === "Failure") {
          expect(pausedReplay.failure.message).toContain("LEADER_PAUSED");
        }

        // S22: Transactional `bindRunPolicySql` check inside SQLite transaction MUST reject paused Leader and roll back!
        const txnPolicy = yield* leaders.persistPolicyBeforeLaunch({
          commandId: "cmd-s22-txn",
          threadId: "xtwork-im-dm-s22",
          context: storedCtx,
        });
        expect(txnPolicy.policyDigest).toBeTruthy();
        const txnRes = yield* sql
          .withTransaction(leaders.bindRunPolicySql("cmd-s22-txn", "xtwork-im-dm-s22", "run-s22-1"))
          .pipe(Effect.result);
        expect(txnRes._tag).toBe("Failure");
        if (txnRes._tag === "Failure") {
          expect(containsLeaderPausedError(txnRes.failure)).toBe(true);
          // Even when wrapped in EventSinkWriteError -> OrchestratorDispatchError style nested `.cause`:
          const wrapped = { message: "Dispatch failed", cause: { message: "EventSinkWriteError", cause: txnRes.failure } };
          expect(containsLeaderPausedError(wrapped)).toBe(true);
        }
        // Rollback left run_id unbound!
        const [afterTxn] = yield* sql<{ readonly runId: string | null }>`
          SELECT run_id AS "runId" FROM xtwork_run_policies WHERE command_id = 'cmd-s22-txn'
        `;
        expect(afterTxn?.runId).toBeNull();
      }).pipe(Effect.provide(fakeDeps)),
    );
  });

  it("blocks concurrent pause during role-memory read before dispatching a new run (S22)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-s22-race-"));
    const memory = new XtworkImMemory(dir);
    let dispatchCalls = 0;
    let enteredRoleRead!: () => void;
    const roleReadEntered = new Promise<void>((r) => {
      enteredRoleRead = r;
    });
    let releaseRoleRead!: () => void;
    const roleReadGate = new Promise<void>((r) => {
      releaseRoleRead = r;
    });
    const origRead = memory.read.bind(memory);
    memory.read = async (scope, note, leaderIdArg) => {
      if (scope === "role") {
        enteredRoleRead();
        await roleReadGate;
      }
      return origRead(scope, note, leaderIdArg);
    };

    const fakeDeps = Layer.mergeAll(
      NodeFileSystem.layer,
      NodeSqliteClient.layer({ filename: ":memory:" }),
      Layer.succeed(OrchestratorV2, {
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
        getThreadShell: () => Effect.succeed(null),
        dispatch: () =>
          Effect.sync(() => {
            dispatchCalls++;
            return { storedEvents: [] };
          }),
      } as never),
      Layer.succeed(ManagedProjectFolders, {
        ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj-scratch") }),
      } as never),
      Layer.succeed(ServerSettingsService, {
        bundledPi: { instanceId: PI_INSTANCE_ID },
        getSettings: Effect.succeed({
          providerInstances: {
            [PI_INSTANCE_ID]: { driver: PI_DRIVER, enabled: true },
          },
        }),
      } as never),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        yield* leaders.ensureDefaultLeader();
        const binding = yield* leaders.ensureBinding("conn-feishu", DEFAULT_LEADER_ID);
        yield* leaders.createLeader({ id: "leader-b", name: "Leader B" });
        yield* leaders.rebindConnection("conn-feishu", "leader-b");
        const dispatcher = yield* makeDispatcher(dir, memory, leaders);

        const inbound = inboundMessage({
          connectionId: "conn-feishu",
          platformMsgId: "pm-s22-race",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
        });
        const storedCtx = normalizeExecutionContext({
          source: "im",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
          connectionId: "conn-feishu",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          replyAudience: "owner_dm",
          isolatedWorkspaceRoot: dir,
          companionScope: "private",
        });
        yield* sql`INSERT INTO xtwork_im_delivery (key, thread_id, message_id, context_json, payload_json, settled)
          VALUES (${inbound.key}, 'xtwork-im-dm-s22-race', 'msg-s22', ${JSON.stringify(storedCtx)}, ${JSON.stringify(inbound)}, 0)`;

        // Launch uncommitted replay while Leader A is active; hold at role-memory read
        const fiber = yield* Effect.forkChild(
          dispatcher
            .accept({
              connectionId: "conn-feishu",
              platformMsgId: "pm-s22-race",
              chatId: "chat-dm",
              chatKind: "dm",
              senderRole: "owner",
              leaderId: binding.leaderId,
              bindingId: binding.bindingId,
              bindingEpoch: binding.epoch,
            })
            .pipe(Effect.result),
        );
        yield* Effect.promise(() => roleReadEntered);
        // Concurrently pause historical Leader A while replay is held in memory.read("role")!
        yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
        releaseRoleRead();

        const outcome = yield* Fiber.await(fiber);
        expect(outcome._tag).toBe("Success");
        if (outcome._tag === "Success") {
          expect(outcome.value._tag).toBe("Failure");
          if (outcome.value._tag === "Failure") {
            expect(containsLeaderPausedError(outcome.value.failure)).toBe(true);
          }
        }
        expect(dispatchCalls).toBe(0);
      }).pipe(Effect.provide(fakeDeps)),
    );
  });

  it("blocks in-flight dispatch across pause -> resume without replay via pause_generation and allows explicit replay afterwards (S23)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-s23-aba-"));
    const memory = new XtworkImMemory(dir);
    let dispatchCalls = 0;
    let holdFirstRead = true;
    let enteredRoleRead!: () => void;
    const roleReadEntered = new Promise<void>((r) => {
      enteredRoleRead = r;
    });
    let releaseRoleRead!: () => void;
    const roleReadGate = new Promise<void>((r) => {
      releaseRoleRead = r;
    });
    const origRead = memory.read.bind(memory);
    memory.read = async (scope, note, leaderIdArg) => {
      if (scope === "role" && holdFirstRead) {
        holdFirstRead = false;
        enteredRoleRead();
        await roleReadGate;
      }
      return origRead(scope, note, leaderIdArg);
    };

    const fakeDeps = Layer.mergeAll(
      NodeFileSystem.layer,
      NodeSqliteClient.layer({ filename: ":memory:" }),
      Layer.succeed(OrchestratorV2, {
        getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
        getThreadShell: () => Effect.succeed(null),
        dispatch: () =>
          Effect.sync(() => {
            dispatchCalls++;
            return {
              storedEvents: [
                {
                  event: {
                    type: "run.created",
                    payload: { id: `run-s23-replayed-${dispatchCalls}` },
                  },
                },
              ],
            };
          }),
      } as never),
      Layer.succeed(ManagedProjectFolders, {
        ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj-scratch") }),
      } as never),
      Layer.succeed(ServerSettingsService, {
        bundledPi: { instanceId: PI_INSTANCE_ID },
        getSettings: Effect.succeed({
          providerInstances: {
            [PI_INSTANCE_ID]: { driver: PI_DRIVER, enabled: true },
          },
        }),
      } as never),
    );

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const leaders = yield* makeLeaderStore();
        const initialLeader = yield* leaders.ensureDefaultLeader();
        expect(initialLeader.pauseGeneration).toBe(0);
        expect(initialLeader.pauseVersion).toBe(0);
        const binding = yield* leaders.ensureBinding("conn-feishu", DEFAULT_LEADER_ID);
        const dispatcher = yield* makeDispatcher(dir, memory, leaders);

        const payload = {
          connectionId: "conn-feishu",
          platformMsgId: "pm-s23-aba",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
        };

        // 1. Start dispatch while Leader is active (gen=0); hold inside role-memory read
        const fiber = yield* Effect.forkChild(dispatcher.accept(payload, 0).pipe(Effect.result));
        yield* Effect.promise(() => roleReadEntered);

        // 2. Pause Leader (gen 0 -> 1, ver 0 -> 1), then RESUME without selecting Replay (status=active, gen=1, ver 1 -> 2)
        const paused = yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
        expect(paused?.pauseGeneration).toBe(1);
        expect(paused?.pauseVersion).toBe(1);
        const resumed = yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "active" });
        expect(resumed?.status).toBe("active");
        expect(resumed?.pauseGeneration).toBe(1);
        expect(resumed?.pauseVersion).toBe(2);

        // 3. Release role-memory read -> MUST reject stale gen=0 attempt with LEADER_PAUSED!
        releaseRoleRead();
        const staleOutcome = yield* Fiber.await(fiber);
        expect(staleOutcome._tag).toBe("Success");
        if (staleOutcome._tag === "Success") {
          expect(staleOutcome.value._tag).toBe("Failure");
          if (staleOutcome.value._tag === "Failure") {
            expect(containsLeaderPausedError(staleOutcome.value.failure)).toBe(true);
          }
        }
        expect(dispatchCalls).toBe(0);

        // 4. Transactional check (`bindRunPolicySql`) ALSO rejects a stale pause_generation=0 policy
        //    even while Leader is `active` at generation=1!
        const staleTxnRes = yield* sql
          .withTransaction(
            leaders.bindRunPolicySql(
              `im:conn-feishu:pm-s23-aba`,
              dispatchIdentity(inboundMessage(payload), dir, undefined, binding).threadId,
              "run-s23-stale",
            ),
          )
          .pipe(Effect.result);
        expect(staleTxnRes._tag).toBe("Failure");
        if (staleTxnRes._tag === "Failure") {
          expect(containsLeaderPausedError(staleTxnRes.failure)).toBe(true);
        }

        // 5. Explicit Replay issues a fresh attempt with the original idempotencyKey at gen=1 -> SUCCEEDS!
        const replayedOutcome = yield* dispatcher.accept(payload, 1).pipe(Effect.result);
        expect(replayedOutcome._tag).toBe("Success");
        expect(dispatchCalls).toBe(1);

        // 6. S23 service-queue race: T3 pauses Leader (gen 1 -> 2), BEFORE bridge receives pause
        //    bridge emits `inbound.dispatch` stamped with `pauseGeneration: 1` into the service queue,
        //    bridge then applies pause (`paused_pending`), T3 resumes Leader (active, gen=2) WITHOUT Replay,
        //    and THEN the service queue drains -> MUST NOT dispatch or ACK! Explicit Replay (gen=2) DOES run!
        const serviceQueue = yield* Queue.unbounded<{
          readonly sequence: number;
          readonly event: string;
          readonly payload: Record<string, unknown>;
        }>();
        const bridgeRpcCalls: Array<{ method: string; params: Record<string, unknown> | undefined }> = [];
        let simulatedBridgeState = "received";
        const fakeServiceHost = {
          available: true,
          async request(method: string, params?: Record<string, unknown>) {
            bridgeRpcCalls.push({ method, params });
            if (method === "inbound.settle" && params?.event === "pause") {
              if (simulatedBridgeState === "received") simulatedBridgeState = "paused_pending";
              return { moved: true, message: { state: simulatedBridgeState } };
            }
            if (method === "inbound.ack") {
              simulatedBridgeState = "delivered";
              return { message: { state: simulatedBridgeState } };
            }
            return {};
          },
        };
        const handleEvent = makeBridgeEventHandler(fakeServiceHost, dispatcher, leaders);

        // T3 records Pause (gen 1 -> 2, ver 2 -> 3) FIRST
        const paused2 = yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "paused" });
        expect(paused2?.pauseGeneration).toBe(2);
        expect(paused2?.pauseVersion).toBe(3);

        // Bridge (still at gen 1 before pause sync reaches it) emits `inbound.dispatch` with `pauseGeneration: 1`!
        const queuedPayload = {
          connectionId: "conn-feishu",
          platformMsgId: "pm-s23-queue-race",
          idempotencyKey: "im:conn-feishu:pm-s23-queue-race",
          chatId: "chat-dm",
          chatKind: "dm",
          senderRole: "owner",
          leaderId: binding.leaderId,
          bindingId: binding.bindingId,
          bindingEpoch: binding.epoch,
          pauseGeneration: 1,
        };
        Queue.offerUnsafe(serviceQueue, { sequence: 1, event: "inbound.dispatch", payload: queuedPayload });
        // Bridge receives pause sync and moves message to `paused_pending`
        simulatedBridgeState = "paused_pending";
        // T3 resumes Leader WITHOUT selecting Replay (status=active, gen=2, ver 3 -> 4)
        const resumed2 = yield* leaders.updateLeader(DEFAULT_LEADER_ID, { status: "active" });
        expect(resumed2?.status).toBe("active");
        expect(resumed2?.pauseGeneration).toBe(2);
        expect(resumed2?.pauseVersion).toBe(4);

        // Now the held service queue drains -> MUST reject stale gen=1 dispatch, NOT ACK, keep `paused_pending`,
        // AND sync authoritative pauseVersion=4 + leaderStates back to the bridge!
        const drained = yield* Queue.take(serviceQueue);
        yield* handleEvent(drained);
        expect(dispatchCalls).toBe(1); // unchanged!
        expect(simulatedBridgeState).toBe("paused_pending");
        expect(bridgeRpcCalls.some((c) => c.method === "inbound.ack")).toBe(false);
        expect(
          bridgeRpcCalls.some(
            (c) => c.method === "inbound.settle" && c.params?.event === "pause" && c.params?.idempotencyKey === queuedPayload.idempotencyKey,
          ),
        ).toBe(true);
        const syncCall = bridgeRpcCalls.find((c) => c.method === "connections.syncBindings");
        expect(syncCall?.params?.leaderPauseVersions).toEqual({ [DEFAULT_LEADER_ID]: 4 });
        expect(syncCall?.params?.leaderStates).toEqual({
          [DEFAULT_LEADER_ID]: { paused: false, pauseGeneration: 2, pauseVersion: 4 },
        });

        // Explicit Replay emits fresh `pauseGeneration: 2` with the ORIGINAL idempotencyKey -> commits & ACKs!
        Queue.offerUnsafe(serviceQueue, {
          sequence: 2,
          event: "inbound.dispatch",
          payload: { ...queuedPayload, pauseGeneration: 2 },
        });
        yield* handleEvent(yield* Queue.take(serviceQueue));
        expect(dispatchCalls).toBe(2);
        expect(simulatedBridgeState).toBe("delivered");
        expect(bridgeRpcCalls.some((c) => c.method === "inbound.ack")).toBe(true);
      }).pipe(Effect.provide(fakeDeps)),
    );
  });

  it("shares one final operationKey across liveFinish and fallback reply and clears cached ACK on dropped send response (S17)", async () => {
    const inbound = inboundMessage({
      connectionId: "conn-feishu",
      platformMsgId: "pm-s17-drop",
      messageId: "m-s17-drop",
      chatId: "chat-1",
      chatKind: "dm",
      senderRole: "owner",
    });
    const threadId = "xtwork-im-dm-s17";
    const userMessageId = `xtwork-im:${hashArgs(inbound.key)}`;
    const settledKeys: string[] = [];
    const opKeysSeen: Array<{ method: string; operationKey: unknown }> = [];
    let platformSendCount = 0;
    let bridgeCommittedKey: string | null = null;
    let dropFirstReplyResponse = true;

    const fakeHost = {
      available: true,
      async request(method: string, params?: Record<string, unknown>) {
        if (method === "inbound.ack") {
          return { message: { state: bridgeCommittedKey ? "replied" : "delivered" } };
        }
        if (method === "messages.liveStart") {
          return { supported: true, liveId: "live-1" };
        }
        if (method === "messages.liveFinish") {
          opKeysSeen.push({ method, operationKey: params?.operationKey });
          // Simulate bridge committing liveFinish on platform, THEN dropping the RPC response!
          platformSendCount++;
          bridgeCommittedKey = String(params?.operationKey ?? "");
          throw new Error("The IM bridge disconnected.");
        }
        if (method === "messages.reply") {
          opKeysSeen.push({ method, operationKey: params?.operationKey });
          const opKey = String(params?.operationKey ?? "");
          if (bridgeCommittedKey === opKey) {
            return { result: { kind: "sent", platformId: "live-out-1" }, deduplicated: true };
          }
          platformSendCount++;
          bridgeCommittedKey = opKey;
          if (dropFirstReplyResponse) {
            dropFirstReplyResponse = false;
            throw new Error("The IM bridge disconnected.");
          }
          return { result: { kind: "sent", platformId: "out-1" } };
        }
        if (method === "inbound.settle") {
          return { moved: true, message: { state: "replied" } };
        }
        return {};
      },
    };

    let runStatus = "running";
    const fakeDispatch = {
      orchestrator: {
        getThreadRecords: () =>
          Effect.succeed({
            runs: [{ id: "run-s17-1", userMessageId, status: runStatus }],
            messages: [
              { id: userMessageId, runId: "run-s17-1", role: "user", text: "request" },
              { runId: "run-s17-1", role: "assistant", text: "Final output" },
            ],
          }),
      },
      settle: (key: string) =>
        Effect.sync(() => {
          settledKeys.push(key);
        }),
    } as never;

    const { sync } = makeDeliverySync(fakeHost, fakeDispatch, () => false);
    const row = {
      key: inbound.key,
      threadId,
      contextJson: "{}",
      payloadJson: JSON.stringify(inbound),
    };

    // Tick 1 (running): starts live card
    await Effect.runPromise(sync(row));
    // Tick 2 (completed): liveFinish commits then drops response -> fallback reply uses SAME operationKey -> deduplicated!
    runStatus = "completed";
    await Effect.runPromise(sync(row));

    expect(platformSendCount).toBe(1);
    expect(settledKeys).toEqual([inbound.key]);
    expect(opKeysSeen).toEqual([
      { method: "messages.liveFinish", operationKey: `${inbound.key}:final` },
      { method: "messages.reply", operationKey: `${inbound.key}:final` },
    ]);
  });

  it("returns exact atomic tuples on concurrent Pause/Resume and preserves status during concurrent metadata edits (S29)", async () => {
    const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const leaderA = yield* leaders.createLeader({ name: "Leader Concurrent A" });
        expect(leaderA.pauseVersion).toBe(0);
        expect(leaderA.pauseGeneration).toBe(0);

        // S29a: Concurrent Pause & Resume MUST each return the exact status+version committed by its own write!
        const [pauseTuple, resumeTuple] = yield* Effect.all(
          [
            leaders.updateLeader(leaderA.id, { status: "paused" }),
            leaders.updateLeader(leaderA.id, { status: "active" }),
          ],
          { concurrency: "unbounded" },
        );
        expect(pauseTuple).toBeDefined();
        expect(resumeTuple).toBeDefined();
        expect(pauseTuple!.status).toBe("paused");
        expect(resumeTuple!.status).toBe("active");
        expect(pauseTuple!.pauseVersion).not.toBe(resumeTuple!.pauseVersion);
        expect(new Set([pauseTuple!.pauseVersion, resumeTuple!.pauseVersion])).toEqual(new Set([1, 2]));
        const latestA = yield* leaders.getLeader(leaderA.id);
        const winner = pauseTuple!.pauseVersion > resumeTuple!.pauseVersion ? pauseTuple! : resumeTuple!;
        expect(latestA?.status).toBe(winner.status);
        expect(latestA?.pauseVersion).toBe(winner.pauseVersion);
        expect(latestA?.pauseGeneration).toBe(winner.pauseGeneration);

        // S29b: Concurrent Pause & name-only edit MUST preserve BOTH the Pause status and the new name!
        const leaderB = yield* leaders.createLeader({ name: "Leader Concurrent B" });
        const [pausedB, renamedB] = yield* Effect.all(
          [
            leaders.updateLeader(leaderB.id, { status: "paused" }),
            leaders.updateLeader(leaderB.id, { name: "Renamed Leader B" }),
          ],
          { concurrency: "unbounded" },
        );
        expect(pausedB?.status).toBe("paused");
        expect(pausedB?.pauseVersion).toBe(1);
        expect(renamedB?.name).toBe("Renamed Leader B");
        const latestB = yield* leaders.getLeader(leaderB.id);
        expect(latestB?.name).toBe("Renamed Leader B");
        expect(latestB?.status).toBe("paused");
        expect(latestB?.pauseGeneration).toBe(1);
        expect(latestB?.pauseVersion).toBe(1);

        // S29b (avatar fallback): Passing blank/whitespace avatar `{ avatar: " " }` resets badge to the
        // first character of the stored name while still preserving `status` / `pauseVersion`!
        const leaderC = yield* leaders.createLeader({ name: "Alice", avatar: "★" });
        expect(leaderC.avatar).toBe("★");
        const pausedC = yield* leaders.updateLeader(leaderC.id, { status: "paused" });
        expect(pausedC?.pauseVersion).toBe(1);
        const resetAvatarC = yield* leaders.updateLeader(leaderC.id, { avatar: "   " });
        expect(resetAvatarC?.avatar).toBe("A");
        expect(resetAvatarC?.status).toBe("paused");
        expect(resetAvatarC?.pauseVersion).toBe(1);
      }).pipe(Effect.provide(sqlLayer)),
    );
  });

  it("serializes concurrent ensureBinding with a single active SQLite binding and keeps role DB + ROLE.md consistent on size/write errors", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-capy-fixes-"));
    const memory = new XtworkImMemory(join(dir, "companion"));
    const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        // Pre-seed duplicate active/epoch rows from a pre-fix race to verify upgrade migration succeeds cleanly!
        yield* sql`CREATE TABLE IF NOT EXISTS xtwork_leader_bindings (
          binding_id TEXT PRIMARY KEY,
          leader_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          epoch INTEGER NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          unbound_at INTEGER
        )`;
        yield* sql`INSERT INTO xtwork_leader_bindings (binding_id, leader_id, connection_id, epoch, active, created_at, unbound_at)
          VALUES (${"bind-dup-1"}, ${DEFAULT_LEADER_ID}, ${"conn-legacy-dup"}, ${1}, 1, ${1_700_000_000_000}, ${null})`;
        yield* sql`INSERT INTO xtwork_leader_bindings (binding_id, leader_id, connection_id, epoch, active, created_at, unbound_at)
          VALUES (${"bind-dup-2"}, ${DEFAULT_LEADER_ID}, ${"conn-legacy-dup"}, ${1}, 1, ${1_700_000_000_001}, ${null})`;
        const leaders = yield* makeLeaderStore();
        yield* leaders.ensureDefaultLeader();
        const [legacyCounts] = yield* sql<{ readonly total: number; readonly activeCount: number }>`
          SELECT COUNT(*) AS "total", SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS "activeCount"
          FROM xtwork_leader_bindings
          WHERE connection_id = ${"conn-legacy-dup"}
        `;
        expect(Number(legacyCounts?.total)).toBe(1);
        expect(Number(legacyCounts?.activeCount)).toBe(1);

        // 1. Concurrent ensureBinding calls MUST converge to ONE single active binding row and identical bindingId.
        const racers = yield* Effect.all(
          Array.from({ length: 10 }, () => leaders.ensureBinding("conn-race-1", DEFAULT_LEADER_ID)),
          { concurrency: "unbounded" },
        );
        const uniqueIds = new Set(racers.map((b) => b.bindingId));
        expect(uniqueIds.size).toBe(1);
        expect(racers.every((b) => b.epoch === 1 && b.active)).toBe(true);
        const [counts] = yield* sql<{ readonly total: number; readonly activeCount: number }>`
          SELECT COUNT(*) AS "total", SUM(CASE WHEN active = 1 THEN 1 ELSE 0 END) AS "activeCount"
          FROM xtwork_leader_bindings
          WHERE connection_id = ${"conn-race-1"}
        `;
        expect(Number(counts?.total)).toBe(1);
        expect(Number(counts?.activeCount)).toBe(1);

        // Partial unique index physically blocks a second active binding for the same connection!
        const dupInsert = yield* sql`
          INSERT INTO xtwork_leader_bindings (
            binding_id, leader_id, connection_id, epoch, active, created_at, unbound_at
          ) VALUES (${"bind-illegal-dup"}, ${DEFAULT_LEADER_ID}, ${"conn-race-1"}, ${2}, 1, ${1_700_000_000_000}, ${null})
        `.pipe(Effect.result);
        expect(dupInsert._tag).toBe("Failure");

        // 2. HTTP create/update role validation (>64 KiB) & ROLE.md write-failure propagation keep DB and disk consistent!
        let failRoleWrite = false;
        const guardedMemory = {
          read: memory.read.bind(memory),
          write: async (scope: Parameters<XtworkImMemory["write"]>[0], text: string, note?: string, leaderId?: string) => {
            if (scope === "role" && failRoleWrite) {
              throw new Error("Simulated disk write error");
            }
            return memory.write(scope, text, note, leaderId);
          },
          writeSharedSnapshot: memory.writeSharedSnapshot.bind(memory),
          ensureMigrated: memory.ensureMigrated.bind(memory),
        } as unknown as XtworkImMemory;

        const imServiceLayer = Layer.succeed(XtworkIm, {
          memory: guardedMemory,
          approvals: new ImApprovals(),
          leaders,
          markReplySucceeded: () => {},
          hasReplySucceeded: () => false,
          eventsSince: () => [],
        });
        const authLayer = Layer.succeed(EnvironmentAuth, {
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: "test-session",
              subject: "desktop-bootstrap",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        } as never);

        const appLayer = Layer.mergeAll(
          xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
          authLayer,
        ).pipe(
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
        try {
          const postJson = (path: string, body: Record<string, unknown>) =>
            handler(
              new Request(`http://localhost${path}`, {
                method: "POST",
                headers: {
                  authorization: "Bearer test-token",
                  "content-type": "application/json",
                },
                body: JSON.stringify(body),
              }),
            );

          // Valid update writes BOTH SQLite and ROLE.md
          const okUpdate = yield* Effect.promise(() =>
            postJson(`/api/xtwork/im/leaders/${DEFAULT_LEADER_ID}/update`, { role: "Initial role" }),
          );
          expect(okUpdate.status).toBe(200);
          expect((yield* leaders.getLeader(DEFAULT_LEADER_ID))?.role).toBe("Initial role");
          expect(yield* Effect.promise(() => memory.read("role", undefined, DEFAULT_LEADER_ID))).toBe("Initial role");

          // Oversized role (65,537 bytes > 64 KiB, fits inside 80 KiB HTTP body limit) MUST fail 400 on BOTH update and create!
          const oversizedRole = "x".repeat(65_537);
          const badUpdate = yield* Effect.promise(() =>
            postJson(`/api/xtwork/im/leaders/${DEFAULT_LEADER_ID}/update`, { role: oversizedRole }),
          );
          expect(badUpdate.status).toBe(400);
          expect((yield* leaders.getLeader(DEFAULT_LEADER_ID))?.role).toBe("Initial role");
          expect(yield* Effect.promise(() => memory.read("role", undefined, DEFAULT_LEADER_ID))).toBe("Initial role");

          const leadersBefore = yield* leaders.listLeaders();
          const badCreate = yield* Effect.promise(() =>
            postJson("/api/xtwork/im/leaders", { name: "Oversized Leader", role: oversizedRole }),
          );
          expect(badCreate.status).toBe(400);
          expect((yield* leaders.listLeaders()).length).toBe(leadersBefore.length);

          // Disk write error on ROLE.md MUST propagate 400 and leave SQLite + ROLE.md unchanged!
          failRoleWrite = true;
          const ioErrUpdate = yield* Effect.promise(() =>
            postJson(`/api/xtwork/im/leaders/${DEFAULT_LEADER_ID}/update`, { role: "Should not commit" }),
          );
          expect(ioErrUpdate.status).toBe(400);
          expect((yield* leaders.getLeader(DEFAULT_LEADER_ID))?.role).toBe("Initial role");
          expect(yield* Effect.promise(() => memory.read("role", undefined, DEFAULT_LEADER_ID))).toBe("Initial role");

          const ioErrCreate = yield* Effect.promise(() =>
            postJson("/api/xtwork/im/leaders", { name: "IO Err Leader", role: "Should not commit" }),
          );
          expect(ioErrCreate.status).toBe(400);
          expect((yield* leaders.listLeaders()).length).toBe(leadersBefore.length);
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.provide(sqlLayer)),
    );
  });

  it("keeps fresh DB empty without implicit leader creation and guards IM bindings with PRIMARY_LEADER_REQUIRED", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chief-fresh-"));
    const memory = new XtworkImMemory(join(dir, "companion"));
    const sqlLayer = NodeSqliteClient.layer({ filename: join(dir, "state.db") });

    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        expect(yield* leaders.listLeaders()).toEqual([]);
        expect(yield* leaders.getPrimaryLeaderId()).toBeNull();
        expect(yield* leaders.getPrimaryLeader()).toBeUndefined();
        expect(leaders.getPrimaryLeaderIdSync()).toBeNull();

        const bindingRes = yield* leaders.ensureBinding("conn-fresh-1").pipe(Effect.result);
        expect(bindingRes._tag).toBe("Failure");
        if (bindingRes._tag === "Failure") {
          expect(imError(bindingRes.failure).code).toBe(PRIMARY_LEADER_REQUIRED_ERROR);
          expect(containsPrimaryLeaderRequiredError(bindingRes.failure)).toBe(true);
        }
        expect(yield* leaders.activeBindingForConnection("conn-fresh-1")).toBeUndefined();
        expect(yield* leaders.listLeaders()).toEqual([]);

        const fakeOrchestrator = {
          getThreadShell: () => Effect.succeed(null),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
          dispatch: () => Effect.succeed({ storedEvents: [] }),
        };
        const fakeProjects = {
          ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj-scratch") }),
        };
        const fakeSettings = {
          bundledPi: {},
          getSettings: Effect.succeed({
            providerInstances: { [PI_INSTANCE_ID]: { driver: PI_DRIVER, enabled: true } },
          }),
        };
        const dispatcher = yield* makeDispatcher(dir, memory, leaders).pipe(
          Effect.provideService(OrchestratorV2, fakeOrchestrator as never),
          Effect.provideService(ManagedProjectFolders, fakeProjects as never),
          Effect.provideService(ServerSettingsService, fakeSettings as never),
          Effect.provide(NodeFileSystem.layer),
        );
        const dispatchRes = yield* dispatcher
          .accept({
            connectionId: "conn-fresh-1",
            platformMsgId: "pm-fresh-1",
            chatId: "dm-fresh",
            chatKind: "dm",
            senderRole: "owner",
            body: "hello",
          })
          .pipe(Effect.result);
        expect(dispatchRes._tag).toBe("Failure");
        if (dispatchRes._tag === "Failure") {
          expect(containsPrimaryLeaderRequiredError(dispatchRes.failure)).toBe(true);
        }
        expect(yield* leaders.listLeaders()).toEqual([]);

        const proactiveNavigator = yield* makeProactiveNavigator();
        const imServiceLayer = Layer.succeed(XtworkIm, {
          approvals: new ImApprovals(),
          leaders,
          proactiveNavigator,
          orchestrator: fakeOrchestrator as never,
          projects: fakeProjects as never,
          markReplySucceeded: () => {},
          hasReplySucceeded: () => false,
          eventsSince: () => [],
        });
        const authLayer = Layer.succeed(EnvironmentAuth, {
          authenticateHttpRequest: (req: { readonly headers: { readonly authorization?: string } }) =>
            Effect.succeed({
              sessionId: "s-1",
              subject: req.headers.authorization === "Bearer desktop-token" ? "desktop-bootstrap" : "remote-client",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        } as never);
        const appLayer = Layer.mergeAll(
          xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
          authLayer,
        ).pipe(
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
        try {
          const callApi = (method: string, path: string, body?: unknown, token = "desktop-token") =>
            Effect.promise(async () => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/${path}`, {
                  method,
                  headers: {
                    authorization: `Bearer ${token}`,
                    ...(body !== undefined ? { "content-type": "application/json" } : {}),
                  },
                  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });

          const primaryBefore = yield* callApi("GET", "leaders/primary");
          expect(primaryBefore.status).toBe(200);
          expect(primaryBefore.json).toEqual({
            primaryLeaderId: null,
            leader: null,
            onboardingRequired: true,
          });

          const listBefore = yield* callApi("GET", "leaders");
          expect(listBefore.status).toBe(200);
          expect(listBefore.json.leaders).toEqual([]);

          const overviewBefore = yield* callApi("GET", `leaders/${DEFAULT_LEADER_ID}/overview`);
          expect(overviewBefore.status).toBe(404);
          expect(yield* leaders.listLeaders()).toEqual([]);

          const remoteBlocked = yield* callApi("GET", "leaders/primary", undefined, "remote-token");
          expect(remoteBlocked.status).toBe(403);
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.provide(sqlLayer)),
    );
  });

  it("migrates legacy DBs without data loss, preserves IM epoch and pause state, and keeps double migration idempotent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chief-migrate-"));
    const dbPath = join(dir, "legacy.db");
    const sqlLayer = NodeSqliteClient.layer({ filename: dbPath });

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE xtwork_leaders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          avatar TEXT NOT NULL DEFAULT '瞳',
          role TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          pause_generation INTEGER NOT NULL DEFAULT 0,
          pause_version INTEGER NOT NULL DEFAULT 0,
          pinned_thread_id TEXT,
          awareness_scope_json TEXT NOT NULL DEFAULT '{"kind":"all_local","projectIds":[]}',
          owner_dm_grants_json TEXT NOT NULL DEFAULT '[]',
          im_policy_json TEXT NOT NULL DEFAULT '{"ownerDm":{"delegationMode":"always_ask","progressReportMode":"completion_and_blocked","allowedProjectIds":[]},"group":{"delegationMode":"always_ask","progressReportMode":"completion_and_blocked","allowedProjectIds":[]}}',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`;
        yield* sql`INSERT INTO xtwork_leaders (
          id, name, avatar, role, status, pause_generation, pause_version, pinned_thread_id, created_at, updated_at
        ) VALUES (
          ${DEFAULT_LEADER_ID}, ${"老小瞳"}, ${"瞳"}, ${"旧版职责"}, ${"paused"}, ${2}, ${5}, ${"xtwork-leader-legacy-1"}, ${1000}, ${2000}
        )`;
        yield* sql`INSERT INTO xtwork_leaders (
          id, name, avatar, role, status, pause_generation, pause_version, pinned_thread_id, created_at, updated_at
        ) VALUES (
          ${"leader-design"}, ${"设计领航员"}, ${"设"}, ${"视觉设计"}, ${"active"}, ${0}, ${0}, ${"xtwork-leader-design-1"}, ${1500}, ${2000}
        )`;
        yield* sql`CREATE TABLE xtwork_leader_bindings (
          binding_id TEXT PRIMARY KEY,
          leader_id TEXT NOT NULL,
          connection_id TEXT NOT NULL,
          platform TEXT,
          claimed INTEGER NOT NULL DEFAULT 0,
          epoch INTEGER NOT NULL,
          active INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          unbound_at INTEGER,
          disconnected_at INTEGER
        )`;
        yield* sql`INSERT INTO xtwork_leader_bindings (
          binding_id, leader_id, connection_id, platform, claimed, epoch, active, created_at, unbound_at, disconnected_at
        ) VALUES (
          ${"bind-legacy-epoch2"}, ${DEFAULT_LEADER_ID}, ${"conn-feishu-legacy"}, ${"feishu"}, ${1}, ${2}, ${1}, ${1800}, ${null}, ${null}
        )`;

        const store1 = yield* makeLeaderStore();
        expect(yield* store1.getPrimaryLeaderId()).toBe(DEFAULT_LEADER_ID);
        const migratedDefault = (yield* store1.getLeader(DEFAULT_LEADER_ID))!;
        expect(migratedDefault.name).toBe("老小瞳");
        expect(migratedDefault.role).toBe("旧版职责");
        expect(migratedDefault.status).toBe("paused");
        expect(migratedDefault.pauseGeneration).toBe(2);
        expect(migratedDefault.pauseVersion).toBe(5);
        expect(migratedDefault.pinnedThreadId).toBe("xtwork-leader-legacy-1");
        expect(migratedDefault.defaultProjectId).toBeNull();

        const bindingBeforeSwitch = yield* store1.activeBindingForConnection("conn-feishu-legacy");
        expect(bindingBeforeSwitch?.leaderId).toBe(DEFAULT_LEADER_ID);
        expect(bindingBeforeSwitch?.epoch).toBe(2);

        yield* store1.setPrimaryLeader("leader-design");
        expect(yield* store1.getPrimaryLeaderId()).toBe("leader-design");

        const bindingAfterSwitch = yield* store1.activeBindingForConnection("conn-feishu-legacy");
        expect(bindingAfterSwitch?.leaderId).toBe(DEFAULT_LEADER_ID);
        expect(bindingAfterSwitch?.epoch).toBe(2);

        const store2 = yield* makeLeaderStore();
        expect(yield* store2.getPrimaryLeaderId()).toBe("leader-design");
        expect(store2.getPrimaryLeaderIdSync()).toBe("leader-design");
        const ordered = yield* store2.listLeaders();
        expect(ordered.map((item) => item.id)).toEqual(["leader-design", DEFAULT_LEADER_ID]);
      }).pipe(Effect.provide(sqlLayer)),
    );

    const noDefaultLayer = NodeSqliteClient.layer({ filename: join(dir, "no-default.db") });
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TABLE xtwork_leaders (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          avatar TEXT NOT NULL DEFAULT '瞳',
          role TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'active',
          pinned_thread_id TEXT,
          awareness_scope_json TEXT NOT NULL DEFAULT '{"kind":"all_local","projectIds":[]}',
          owner_dm_grants_json TEXT NOT NULL DEFAULT '[]',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`;
        yield* sql`INSERT INTO xtwork_leaders (id, name, status, created_at, updated_at) VALUES (${"leader-arch"}, ${"已归档"}, ${"archived"}, ${500}, ${500})`;
        yield* sql`INSERT INTO xtwork_leaders (id, name, status, created_at, updated_at) VALUES (${"leader-early"}, ${"早创建"}, ${"active"}, ${1000}, ${1000})`;
        yield* sql`INSERT INTO xtwork_leaders (id, name, status, created_at, updated_at) VALUES (${"leader-late"}, ${"晚创建"}, ${"active"}, ${2000}, ${2000})`;

        const migrated = yield* makeLeaderStore();
        expect(yield* migrated.getPrimaryLeaderId()).toBe("leader-early");
      }).pipe(Effect.provide(noDefaultLayer)),
    );
  });

  it("supports idempotent concurrent first-run primary creation, defaultProjectId updates, and archive-primary guard", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chief-primary-"));
    const memory = new XtworkImMemory(join(dir, "companion"));
    const sqlLayer = NodeSqliteClient.layer({ filename: join(dir, "state.db") });

    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        let failNextThreadCreate = true;
        const createdThreads = new Map<string, { readonly id: string; readonly title: string; readonly deletedAt: null; readonly archivedAt: null }>();
        let threadCreateCalls = 0;
        const fakeOrchestrator = {
          getThreadShell: (threadId: ThreadId) => Effect.succeed(createdThreads.get(threadId) ?? null),
          getThreadRecords: () => Effect.succeed({ runs: [], messages: [] }),
          dispatch: (cmd: Record<string, unknown>) =>
            Effect.gen(function* () {
              if (cmd.type === "thread.create") {
                threadCreateCalls += 1;
                if (failNextThreadCreate) {
                  failNextThreadCreate = false;
                  return yield* imError("Temporary thread launch failure");
                }
                const tid = String(cmd.threadId);
                createdThreads.set(tid, { id: tid, title: String(cmd.title ?? ""), deletedAt: null, archivedAt: null });
              }
              return { storedEvents: [] };
            }),
        };
        const fakeProjects = {
          ensureScratchProject: Effect.succeed({ projectId: ProjectId.make("proj-scratch") }),
        };
        const fakeHost = {
          available: true,
          request: async (method: string) => {
            if (method === "paused.list") return { items: [], heldCount: 0 };
            if (method === "connections.list") return { connections: [] };
            return { ok: true };
          },
        };
        const imServiceLayer = Layer.succeed(XtworkIm, {
          host: fakeHost as never,
          memory,
          approvals: new ImApprovals(),
          leaders,
          orchestrator: fakeOrchestrator as never,
          projects: fakeProjects as never,
          markReplySucceeded: () => {},
          hasReplySucceeded: () => false,
          eventsSince: () => [],
        });
        const authLayer = Layer.succeed(EnvironmentAuth, {
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: "s-1",
              subject: "desktop-bootstrap",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        } as never);
        const appLayer = Layer.mergeAll(
          xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
          authLayer,
        ).pipe(
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
        try {
          const callApi = (method: string, path: string, body?: unknown) =>
            Effect.promise(async () => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/${path}`, {
                  method,
                  headers: {
                    authorization: "Bearer desktop-token",
                    ...(body !== undefined ? { "content-type": "application/json" } : {}),
                  },
                  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });

          const failedFirst = yield* callApi("POST", "leaders/primary", {
            clientRequestId: "onboard-req-1",
            name: "小瞳总主管",
            role: "统筹全局与跟进进度",
            defaultProjectId: "proj-alpha",
          });
          expect(failedFirst.status).toBe(503);
          expect((yield* leaders.listLeaders()).length).toBe(1);
          expect((yield* leaders.getLeader(DEFAULT_LEADER_ID))?.pinnedThreadId).toBeNull();

          const concurrentRetries = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              callApi("POST", "leaders/primary", {
                clientRequestId: "onboard-req-1",
                name: "小瞳总主管",
                role: "统筹全局与跟进进度",
                defaultProjectId: "proj-alpha",
              }),
            ),
            { concurrency: "unbounded" },
          );
          expect(concurrentRetries.every((r) => r.status === 200)).toBe(true);
          const returnedThreadIds = new Set(concurrentRetries.map((r) => String(r.json.threadId)));
          expect(returnedThreadIds.size).toBe(1);
          expect(concurrentRetries.every((r) => r.json.primaryLeaderId === DEFAULT_LEADER_ID)).toBe(true);
          expect(threadCreateCalls).toBe(2);
          expect((yield* leaders.listLeaders()).length).toBe(1);
          const createdChief = (yield* leaders.getLeader(DEFAULT_LEADER_ID))!;
          expect(createdChief.defaultProjectId).toBe("proj-alpha");
          expect(createdChief.pinnedThreadId).toBe([...returnedThreadIds][0]);

          const conflictDifferentReq = yield* callApi("POST", "leaders/primary", {
            clientRequestId: "onboard-req-2",
            name: "另一个总主管",
          });
          expect(conflictDifferentReq.status).toBe(409);
          expect(conflictDifferentReq.json.code).toBe("PRIMARY_LEADER_ALREADY_EXISTS");

          const patchedProject = yield* callApi("PATCH", `leaders/${DEFAULT_LEADER_ID}`, {
            defaultProjectId: "proj-beta",
          });
          expect(patchedProject.status).toBe(200);
          expect((patchedProject.json.leader as { defaultProjectId: string | null }).defaultProjectId).toBe("proj-beta");

          const clearedProject = yield* callApi("PATCH", `leaders/${DEFAULT_LEADER_ID}`, {
            defaultProjectId: null,
          });
          expect(clearedProject.status).toBe(200);
          expect((clearedProject.json.leader as { defaultProjectId: string | null }).defaultProjectId).toBeNull();

          const badProject = yield* callApi("PATCH", `leaders/${DEFAULT_LEADER_ID}`, {
            defaultProjectId: "   ",
          });
          expect(badProject.status).toBe(400);

          const specialist = yield* leaders.createLeader({ name: "研发领航员", role: "写代码" });
          const switched = yield* callApi("PATCH", "leaders/primary", {
            primaryLeaderId: specialist.id,
          });
          expect(switched.status).toBe(200);
          expect(switched.json.primaryLeaderId).toBe(specialist.id);

          const replayOldPrimaryReq = yield* callApi("POST", "leaders/primary", {
            clientRequestId: "onboard-req-1",
            name: "小瞳总主管",
          });
          expect(replayOldPrimaryReq.status).toBe(409);
          expect(replayOldPrimaryReq.json.code).toBe("PRIMARY_LEADER_ALREADY_EXISTS");

          const directArchivePrimary = yield* leaders.archiveLeader(specialist.id).pipe(Effect.result);
          expect(directArchivePrimary._tag).toBe("Failure");
          if (directArchivePrimary._tag === "Failure") {
            expect(imError(directArchivePrimary.failure).code).toBe("PRIMARY_LEADER_ARCHIVE_FORBIDDEN");
          }

          const httpArchivePrimary = yield* callApi("POST", `leaders/${specialist.id}/archive`, {});
          expect(httpArchivePrimary.status).toBe(409);
          expect(httpArchivePrimary.json.code).toBe("PRIMARY_LEADER_ARCHIVE_FORBIDDEN");

          const switchedBack = yield* callApi("PATCH", "leaders/primary", {
            primaryLeaderId: DEFAULT_LEADER_ID,
          });
          expect(switchedBack.status).toBe(200);

          const archiveAfterSwitch = yield* callApi("POST", `leaders/${specialist.id}/archive`, {});
          expect(archiveAfterSwitch.status).toBe(200);
          expect((archiveAfterSwitch.json.leader as { status: string }).status).toBe("archived");
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.provide(sqlLayer)),
    );
  });

  it("establishes leader-default as primary via POST /leaders on empty DB and keeps unbound IM connections visible with PRIMARY_LEADER_REQUIRED", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-chief-firstrun-im-"));
    const memory = new XtworkImMemory(join(dir, "companion"));
    const sqlLayer = NodeSqliteClient.layer({ filename: join(dir, "state.db") });

    await Effect.runPromise(
      Effect.gen(function* () {
        const leaders = yield* makeLeaderStore();
        const fakeHost = {
          available: true,
          request: async (method: string) => {
            if (method === "connections.list") {
              return {
                connections: [
                  {
                    id: "conn-feishu-unbound",
                    platform: "feishu",
                    state: "connected",
                    lifecycleState: "connected",
                    claimed: true,
                  },
                ],
              };
            }
            if (method === "connections.syncBindings") {
              return { ok: true, confirmed: [] };
            }
            return { ok: true };
          },
        };
        const imServiceLayer = Layer.succeed(XtworkIm, {
          host: fakeHost as never,
          memory,
          approvals: new ImApprovals(),
          leaders,
          markReplySucceeded: () => {},
          hasReplySucceeded: () => false,
          eventsSince: () => [],
        });
        const authLayer = Layer.succeed(EnvironmentAuth, {
          authenticateHttpRequest: () =>
            Effect.succeed({
              sessionId: "s-1",
              subject: "desktop-bootstrap",
              method: "bearer-access-token",
              scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
            }),
        } as never);
        const appLayer = Layer.mergeAll(
          xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
          authLayer,
        ).pipe(
          Layer.provide(HttpPlatform.layer),
          Layer.provide(Etag.layerWeak),
          Layer.provide(NodeServices.layer),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
        try {
          const callApi = (method: string, path: string, body?: unknown) =>
            Effect.promise(async () => {
              const res = await handler(
                new Request(`http://localhost/api/xtwork/im/${path}`, {
                  method,
                  headers: {
                    authorization: "Bearer desktop-token",
                    ...(body !== undefined ? { "content-type": "application/json" } : {}),
                  },
                  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });

          const connsBefore = yield* callApi("GET", "connections");
          expect(connsBefore.status).toBe(200);
          expect(connsBefore.json.primaryLeaderRequired).toBe(true);
          expect(connsBefore.json.code).toBe(PRIMARY_LEADER_REQUIRED_ERROR);
          const listedConns = connsBefore.json.connections as Array<Record<string, unknown>>;
          expect(listedConns).toHaveLength(1);
          expect(listedConns[0]!.id).toBe("conn-feishu-unbound");
          expect(listedConns[0]!.unbound).toBe(true);
          expect(listedConns[0]!.bindingErrorCode).toBe(PRIMARY_LEADER_REQUIRED_ERROR);
          expect(yield* leaders.listLeaders()).toEqual([]);

          const concurrentPosts = yield* Effect.all(
            [
              callApi("POST", "leaders", { name: "首任总主管", role: "全局统筹" }),
              callApi("POST", "leaders", { name: "第二领航员", role: "专项支持" }),
            ],
            { concurrency: "unbounded" },
          );
          expect(concurrentPosts.every((r) => r.status === 200)).toBe(true);
          const createdIds = concurrentPosts.map((r) => (r.json.leader as { id: string }).id);
          expect(createdIds).toContain(DEFAULT_LEADER_ID);
          expect(yield* leaders.getPrimaryLeaderId()).toBe(DEFAULT_LEADER_ID);

          const primaryAfter = yield* callApi("GET", "leaders/primary");
          expect(primaryAfter.status).toBe(200);
          expect(primaryAfter.json.primaryLeaderId).toBe(DEFAULT_LEADER_ID);
          expect(primaryAfter.json.onboardingRequired).toBe(false);

          const connsAfter = yield* callApi("GET", "connections");
          expect(connsAfter.status).toBe(200);
          expect(connsAfter.json.primaryLeaderRequired).toBeUndefined();
          const boundConns = connsAfter.json.connections as Array<Record<string, unknown>>;
          expect(boundConns).toHaveLength(1);
          expect(boundConns[0]!.id).toBe("conn-feishu-unbound");
          expect(boundConns[0]!.unbound).toBeUndefined();
          const binding = yield* leaders.activeBindingForConnection("conn-feishu-unbound");
          expect(binding?.leaderId).toBe(DEFAULT_LEADER_ID);
        } finally {
          yield* Effect.promise(() => dispose());
        }
      }).pipe(Effect.provide(sqlLayer)),
    );
  });

  it("never overwrites the primary leader ROLE.md when two concurrent POST /leaders race on an empty DB", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-concurrent-role-"));
    try {
      const memory = new XtworkImMemory(dir);
      const sqlLayer = NodeSqliteClient.layer({ filename: ":memory:" });
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const fakeHost = {
            available: true,
            request: async (method: string) => {
              if (method === "connections.list") return { connections: [] };
              if (method === "paused.list") return { items: [], heldCount: 0 };
              return { ok: true };
            },
          };
          const imServiceLayer = Layer.succeed(XtworkIm, {
            host: fakeHost as never,
            memory,
            approvals: new ImApprovals(),
            leaders,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "s-role-race",
                subject: "desktop-bootstrap",
                method: "bearer-access-token",
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              }),
          } as never);
          const appLayer = Layer.mergeAll(
            xtworkImRoute.pipe(Layer.provide(imServiceLayer)),
            authLayer,
          ).pipe(
            Layer.provide(HttpPlatform.layer),
            Layer.provide(Etag.layerWeak),
            Layer.provide(NodeServices.layer),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(appLayer, { disableLogger: true });
          try {
            const postLeader = (name: string, role: string) =>
              Effect.promise(async () => {
                const res = await handler(
                  new Request("http://localhost/api/xtwork/im/leaders", {
                    method: "POST",
                    headers: {
                      authorization: "Bearer desktop-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({ name, role }),
                  }),
                );
                return { status: res.status, json: (await res.json()) as { leader: { id: string; role: string } } };
              });

            const results = yield* Effect.all(
              [
                postLeader("甲主管", "甲的专属职责"),
                postLeader("乙成员", "乙的专属职责"),
              ],
              { concurrency: "unbounded" },
            );
            expect(results.every((r) => r.status === 200)).toBe(true);
            const primaryRes = results.find((r) => r.json.leader.id === DEFAULT_LEADER_ID)!;
            const secondRes = results.find((r) => r.json.leader.id !== DEFAULT_LEADER_ID)!;
            expect(primaryRes).toBeDefined();
            expect(secondRes).toBeDefined();

            const primaryRoleFile = yield* Effect.promise(() =>
              memory.read("role", undefined, primaryRes.json.leader.id),
            );
            const secondRoleFile = yield* Effect.promise(() =>
              memory.read("role", undefined, secondRes.json.leader.id),
            );
            expect(primaryRoleFile.trim()).toBe(primaryRes.json.leader.role);
            expect(secondRoleFile.trim()).toBe(secondRes.json.leader.role);
            expect(primaryRoleFile.trim()).not.toBe(secondRoleFile.trim());
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(sqlLayer)),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
