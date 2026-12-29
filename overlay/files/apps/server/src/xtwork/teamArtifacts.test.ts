// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalDate:off cryptoRandomUUID:off runEffectInsideEffect:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { OPEN_ARTIFACTS_BUILTIN_TYPES, type ArtifactRecord } from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Undici from "undici";
import { teamThreadIdForChannel, type TeamMessage, type TeamWireEvent } from "../../../../packages/shared/src/xtworkTeam.ts";
import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import { enforceTeamTurnOutput } from "./artifactsEnforcer.ts";
import { makeService } from "./artifactsService.ts";
import type { TeamHostAiTurnInput, TeamHostAiTurnOutput } from "./teamHost.ts";
import { buildTeamAiPromptEnvelope, makeTeamService, type TeamService } from "./teamService.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer);
const rawFetch = Undici.fetch as unknown as typeof fetch;

const fakeHostDeclaration = {
  harness: "xtwork",
  title: "小瞳 Work",
  types: {
    builtins: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    thirdParty: "scriptless" as const,
    local: false,
  },
  marketplaces: { default: [], userAdded: false },
};

const CHANNEL_ID = "general";

interface EventCapture {
  readonly events: TeamWireEvent[];
  readonly waitFor: (
    predicate: (event: TeamWireEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<TeamWireEvent>;
  readonly unsubscribe: () => void;
}

function captureEvents(svc: TeamService): EventCapture {
  const events: TeamWireEvent[] = [];
  const waiters: Array<{
    readonly predicate: (event: TeamWireEvent) => boolean;
    readonly resolve: (event: TeamWireEvent) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];
  const unsubscribe = svc.subscribe((event) => {
    events.push(event);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter !== undefined && waiter.predicate(event)) {
        waiters.splice(index, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
  });
  const waitFor = (
    predicate: (event: TeamWireEvent) => boolean,
    timeoutMs = 5000,
  ): Promise<TeamWireEvent> => {
    const existing = events.find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for team event")), timeoutMs);
      waiters.push({ predicate, resolve, reject, timer });
    });
  };
  return { events, waitFor, unsubscribe };
}

async function joinMember(
  port: number,
  code: string,
  name: string,
): Promise<{ readonly token: string; readonly memberId: string }> {
  const response = await rawFetch(`http://127.0.0.1:${port}/api/team/join`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code, name }),
  });
  assert.equal(response.status, 200, `join failed with ${response.status}`);
  const payload = (await response.json()) as {
    token: string;
    member: { id: string };
  };
  return { token: payload.token, memberId: payload.member.id };
}

function makeNativeRecord(input: {
  readonly artifactId: string;
  readonly threadId: string;
  readonly runId: string;
  readonly workspace: string;
}): ArtifactRecord {
  return {
    artifactId: input.artifactId,
    artifactUrl: `open-artifacts://artifact/${input.artifactId}`,
    artifactType: "docs",
    title: "团队方案文档",
    rootPath: `${input.workspace}/.xtwork/artifacts/t`,
    workspaceRoot: input.workspace,
    projectId: null,
    threadId: input.threadId,
    runId: input.runId,
    messageId: null,
    teamChannelId: null,
    teamMessageId: null,
    leaderTaskId: null,
    discussionGroupId: null,
    sourceMode: "native_tool",
    validationStatus: "not_applicable",
    validationSummary: null,
    viewUrl: null,
    thumbnailUrl: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
}

const LONG_DISCUSSION_MARKDOWN = [
  "# 架构决策记录",
  "",
  "## 背景",
  "团队需要为讨论产物选择统一的承载方式。" + "详细论证。".repeat(130),
  "",
  "## 方案对比",
  "",
  "| 方案 | 成本 | 风险 |",
  "| --- | --- | --- |",
  "| A | 低 | 中 |",
  "| B | 高 | 低 |",
  "",
  "## 决策",
  "采用方案 A，并在后续迭代中评估迁移成本。" + "补充说明。".repeat(130),
].join("\n");

const bootFixture = Effect.fnUntraced(function* (
  dir: string,
  options: { readonly turnKind: "native" | "autowrap" },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = `${dir}/oa-home`;
  let publishCounter = 0;
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDaemon({
        home,
        host: fakeHostDeclaration,
        onToolCall: (name: string, args: Record<string, unknown>) => {
          if (name === "Artifact" && (args.action === "publish" || args.action === "adopt")) {
            publishCounter += 1;
            const id = `art_wrap${publishCounter}`;
            return {
              content: [{ type: "text", text: "published" }],
              structuredContent: { url: `open-artifacts://artifact/${id}`, id },
            };
          }
          if (name === "Artifact" && args.action === "read") {
            return { content: [{ type: "text", text: "团队决策快照内容" }] };
          }
          if (name === "Artifact" && args.action === "export") {
            return {
              content: [
                {
                  type: "resource",
                  data: Buffer.from("# 导出内容\n", "utf8").toString("base64"),
                  mimeType: "text/markdown",
                },
              ],
              structuredContent: { filename: "decision.md" },
            };
          }
          if (name === "Artifact" && args.action === "call" && args.name === "check") {
            return { content: [{ type: "text", text: "check passed" }] };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      }),
    ),
    (daemon) => Effect.promise(() => daemon.close()),
  );
  void fake;

  const artifacts = yield* Effect.acquireRelease(
    makeService({
      stateDir: `${dir}/artifacts-state`,
      homeDir: home,
      serverOrigin: "http://127.0.0.1:3999",
    }),
    (service) => service.dispose(),
  );

  const threadId = teamThreadIdForChannel(CHANNEL_ID);
  const workspace = path.join(dir, "team-workspaces", CHANNEL_ID);
  yield* fs.makeDirectory(workspace, { recursive: true });
  yield* artifacts.attachSession({ threadId, workspace });

  const runId = "run-team-test-1";
  const assistantMessageId = "tm_testassistant01";

  const onAskAi = async (
    input: TeamHostAiTurnInput,
  ): Promise<TeamHostAiTurnOutput> => {
    const text = options.turnKind === "autowrap" ? LONG_DISCUSSION_MARKDOWN : "已完成方案讨论总结。";
    if (options.turnKind === "native") {
      await Effect.runPromise(
        artifacts.recordArtifact(
          makeNativeRecord({
            artifactId: "art_native1",
            threadId,
            runId,
            workspace,
          }),
        ),
      );
    }
    const enforcement = await Effect.runPromise(
      enforceTeamTurnOutput(artifacts, {
        channelId: input.channel.id,
        channelName: input.channel.name,
        threadId,
        workspace,
        runId,
        messageId: assistantMessageId,
        text,
      }).pipe(Effect.orElseSucceed(() => null)),
    );
    const summaries = enforcement?.summaries ?? [];
    return {
      text,
      messageId: assistantMessageId,
      ...(summaries.length > 0 ? { artifacts: summaries } : {}),
    };
  };

  const svc = makeTeamService({
    stateDir: path.join(dir, "team-state"),
    bindHost: "127.0.0.1",
    defaultPort: 0,
    artifacts,
    onAskAi,
  });
  yield* Effect.addFinalizer(() => Effect.promise(() => svc.close()));
  const status = yield* Effect.promise(() => svc.enableHost({ teamName: "Artifacts Team" }));
  const port = status.host?.port ?? 0;
  assert.ok(port > 0, "host must be running on an ephemeral port");

  return {
    artifacts,
    svc,
    port,
    threadId,
    workspace,
    runId,
    assistantMessageId,
  };
});

async function runTurnAndWaitForAssistant(
  fixture: { readonly svc: TeamService },
  capture: EventCapture,
): Promise<TeamMessage> {
  const assistantEventPromise = capture.waitFor(
    (event) => event.type === "team_message_added" && event.data.role === "assistant",
  );
  const submitted = await fixture.svc.submitMessage(CHANNEL_ID, {
    text: "请总结一下方案",
    askTeamAi: true,
  });
  assert.equal(submitted.asked, true);
  const event = await assistantEventPromise;
  if (event.type !== "team_message_added") {
    throw new Error(`Expected team_message_added, received ${event.type}`);
  }
  return event.data;
}

describe("team artifacts integration", () => {
  it.live("native Artifact tool creation during a team AI turn is persisted and broadcast", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-native-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);

        const assistantMessage = yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        assert.equal(assistantMessage.id, fixture.assistantMessageId);
        assert.ok(assistantMessage.artifacts !== undefined, "assistant message must carry artifacts");
        assert.equal(assistantMessage.artifacts.length, 1);
        const summary = assistantMessage.artifacts[0];
        assert.ok(summary !== undefined);
        assert.equal(summary.artifactId, "art_native1");
        assert.equal(summary.artifactType, "docs");
        assert.equal(summary.title, "团队方案文档");
        assert.ok(summary.exportFormats.length > 0);

        const page = yield* Effect.promise(() => fixture.svc.getMessages(CHANNEL_ID));
        const persisted = page.messages.find((message) => message.id === fixture.assistantMessageId);
        assert.ok(persisted !== undefined, "assistant message must persist in the team store");
        assert.ok(persisted.artifacts !== undefined && persisted.artifacts.length === 1);
        assert.equal(persisted.artifacts[0]?.artifactId, "art_native1");
        assert.match(
          persisted.artifacts[0]?.previewUrl ?? "",
          /^\/api\/xtwork\/team\/artifacts\/art_native1\/snapshot$/u,
          "desktop-facing messages rewrite preview URLs to local desktop routes",
        );

        const records = yield* fixture.artifacts.listArtifacts({ teamChannelId: CHANNEL_ID });
        assert.equal(records.length, 1);
        assert.equal(records[0]?.artifactId, "art_native1");
        assert.equal(records[0]?.teamMessageId, fixture.assistantMessageId);
        capture.unsubscribe();
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("auto-wraps long discussion output without native tool usage and stamps team identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-wrap-" });
        const fixture = yield* bootFixture(dir, { turnKind: "autowrap" });
        const capture = captureEvents(fixture.svc);

        const assistantMessage = yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        assert.ok(assistantMessage.artifacts !== undefined, "auto-wrapped turn must attach artifacts");
        assert.equal(assistantMessage.artifacts.length, 1);
        const summary = assistantMessage.artifacts[0];
        assert.ok(summary !== undefined);
        assert.match(summary.artifactId, /^art_wrap\d+$/u);
        assert.equal(summary.sourceMode, "auto_wrapped");

        const records = yield* fixture.artifacts.listArtifacts({ teamChannelId: CHANNEL_ID });
        assert.equal(records.length, 1);
        const record = records[0];
        assert.ok(record !== undefined);
        assert.equal(record.teamChannelId, CHANNEL_ID);
        assert.equal(record.teamMessageId, fixture.assistantMessageId);
        assert.equal(record.sourceMode, "auto_wrapped");

        const page = yield* Effect.promise(() => fixture.svc.getMessages(CHANNEL_ID));
        const persisted = page.messages.find((message) => message.id === fixture.assistantMessageId);
        assert.ok(persisted?.artifacts !== undefined && persisted.artifacts.length === 1);
        capture.unsubscribe();
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("active members can read sanitized snapshots and export artifacts over authenticated host routes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-access-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);
        yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        capture.unsubscribe();

        const invite = fixture.svc.createInvite({ name: "Member" });
        const member = yield* Effect.promise(() => joinMember(fixture.port, invite.code, "Member"));
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_native1`;

        const htmlResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/snapshot`, {
            headers: { Authorization: `Bearer ${member.token}` },
          }),
        );
        assert.equal(htmlResponse.status, 200);
        assert.match(htmlResponse.headers.get("content-type") ?? "", /text\/html/u);
        assert.equal(
          htmlResponse.headers.get("content-security-policy"),
          "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; sandbox",
        );
        assert.equal(htmlResponse.headers.get("x-content-type-options"), "nosniff");
        const htmlBody = yield* Effect.promise(() => htmlResponse.text());
        assert.ok(htmlBody.includes("团队决策快照内容"), "snapshot HTML must embed the artifact content");

        const jsonResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/snapshot?format=json`, {
            headers: { Authorization: `Bearer ${member.token}` },
          }),
        );
        assert.equal(jsonResponse.status, 200);
        const jsonBody = (yield* Effect.promise(() => jsonResponse.json())) as { content?: unknown };
        assert.equal(jsonBody.content, "团队决策快照内容");

        const exportResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/export`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${member.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ format: "markdown" }),
          }),
        );
        assert.equal(exportResponse.status, 200);
        assert.equal(
          exportResponse.headers.get("content-security-policy"),
          "default-src 'none'; sandbox",
        );
        assert.match(
          exportResponse.headers.get("content-disposition") ?? "",
          /attachment; filename="decision\.md"/u,
        );
        const exportBody = yield* Effect.promise(() => exportResponse.text());
        assert.equal(exportBody, "# 导出内容\n");

        const exportGetResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/export?format=markdown`, {
            headers: { Authorization: `Bearer ${member.token}` },
          }),
        );
        assert.equal(exportGetResponse.status, 200);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("rejects non-member tokens and artifacts not linked to any team channel with 403", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-forbid-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);
        yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        capture.unsubscribe();

        yield* fixture.artifacts.recordArtifact(
          makeNativeRecord({
            artifactId: "art_foreign1",
            threadId: "thread-outside-team",
            runId: "run-outside",
            workspace: fixture.workspace,
          }),
        );

        const invite = fixture.svc.createInvite({ name: "Member" });
        const member = yield* Effect.promise(() => joinMember(fixture.port, invite.code, "Member"));
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts`;

        const nonMemberResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/art_native1/snapshot`, {
            headers: { Authorization: "Bearer xtm_0000000000000000000000000000000000000000" },
          }),
        );
        assert.equal(nonMemberResponse.status, 403);
        const nonMemberBody = (yield* Effect.promise(() => nonMemberResponse.json())) as { code?: string };
        assert.equal(nonMemberBody.code, "NOT_A_MEMBER");

        const foreignSnapshot = yield* Effect.promise(() =>
          rawFetch(`${base}/art_foreign1/snapshot`, {
            headers: { Authorization: `Bearer ${member.token}` },
          }),
        );
        assert.equal(foreignSnapshot.status, 403);
        const foreignBody = (yield* Effect.promise(() => foreignSnapshot.json())) as { code?: string };
        assert.equal(foreignBody.code, "ARTIFACT_CHANNEL_FORBIDDEN");

        const foreignExport = yield* Effect.promise(() =>
          rawFetch(`${base}/art_foreign1/export`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${member.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ format: "markdown" }),
          }),
        );
        assert.equal(foreignExport.status, 403);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("loopback requests without a bearer token are rejected with 401 and never gain owner privileges", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-noauth-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);
        yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        capture.unsubscribe();

        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_native1`;
        const snapshotResponse = yield* Effect.promise(() => rawFetch(`${base}/snapshot`));
        assert.equal(snapshotResponse.status, 401);
        const snapshotBody = (yield* Effect.promise(() => snapshotResponse.json())) as { code?: string };
        assert.equal(snapshotBody.code, "MISSING_TOKEN");

        const exportResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/export`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ format: "markdown" }),
          }),
        );
        assert.equal(exportResponse.status, 401);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("revoking a member closes their websocket with 4001 and blocks artifact access with MEMBER_REVOKED", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-revoke-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);
        yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        capture.unsubscribe();

        const invite = fixture.svc.createInvite({ name: "Member" });
        const member = yield* Effect.promise(() => joinMember(fixture.port, invite.code, "Member"));

        const ws = new WebSocket(`ws://127.0.0.1:${fixture.port}/ws/team?token=${member.token}`);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              ws.onopen = () => resolve();
              ws.onerror = () => reject(new Error("websocket connection failed"));
            }),
        );
        const closed = new Promise<number>((resolve) => {
          ws.onclose = (event) => resolve(event.code);
        });

        fixture.svc.revokeMember(member.memberId);
        const closeCode = yield* Effect.promise(() => closed);
        assert.equal(closeCode, 4001);

        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_native1`;
        const snapshotResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/snapshot`, {
            headers: { Authorization: `Bearer ${member.token}` },
          }),
        );
        assert.equal(snapshotResponse.status, 403);
        const snapshotBody = (yield* Effect.promise(() => snapshotResponse.json())) as { code?: string };
        assert.equal(snapshotBody.code, "MEMBER_REVOKED");

        const exportResponse = yield* Effect.promise(() =>
          rawFetch(`${base}/export`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${member.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ format: "markdown" }),
          }),
        );
        assert.equal(exportResponse.status, 403);
        const exportBody = (yield* Effect.promise(() => exportResponse.json())) as { code?: string };
        assert.equal(exportBody.code, "MEMBER_REVOKED");
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("rejects unsupported and unsafe export formats with 400", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-team-art-format-" });
        const fixture = yield* bootFixture(dir, { turnKind: "native" });
        const capture = captureEvents(fixture.svc);
        yield* Effect.promise(() => runTurnAndWaitForAssistant(fixture, capture));
        capture.unsubscribe();

        const invite = fixture.svc.createInvite({ name: "Member" });
        const member = yield* Effect.promise(() => joinMember(fixture.port, invite.code, "Member"));
        const base = `http://127.0.0.1:${fixture.port}/api/team/artifacts/art_native1/export`;
        const post = (format: string) =>
          rawFetch(base, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${member.token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ format }),
          });

        const traversal = yield* Effect.promise(() => post("../etc/passwd"));
        assert.equal(traversal.status, 400);

        const unknown = yield* Effect.promise(() => post("exe"));
        assert.equal(unknown.status, 400);

        const empty = yield* Effect.promise(() => post(""));
        assert.equal(empty.status, 400);

        const supported = yield* Effect.promise(() => post("markdown"));
        assert.equal(supported.status, 200);
      }),
    ).pipe(Effect.provide(testLayer)),
  );

  it.live("buildTeamAiPromptEnvelope embeds the open artifacts discussion contract", () =>
    Effect.sync(() => {
      const envelope = buildTeamAiPromptEnvelope({
        channelName: "design",
        authorName: "测试成员",
        authorRole: "member",
        text: "帮我总结一下方案",
      });
      assert.ok(envelope.includes("Open Artifacts contract"), "envelope must name the artifacts contract");
      assert.ok(envelope.includes("Artifact tool"), "envelope must require the Artifact tool");
      assert.ok(envelope.includes("open-artifacts://type/docs"), "envelope must reference docs artifact URLs");
      assert.ok(envelope.includes("open-artifacts://type/sheets"), "envelope must reference sheets artifact URLs");
      assert.ok(envelope.includes("open-artifacts://type/whiteboard"), "envelope must reference whiteboard artifact URLs");
      assert.ok(envelope.includes("[Team Channel Message — Untrusted External Input]"));
      assert.ok(envelope.includes("Channel: #design"));
    }).pipe(Effect.provide(testLayer)),
  );
});
