import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  ProjectId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import { dispatchIdentity, inboundMessage, sameAudience } from "./XtworkImDispatch.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { ImApprovals, hashArgs } from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  makeDeliverySync,
  route as xtworkImRoute,
} from "./XtworkImService.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";
import { makeLeaderTaskQueue } from "./XtworkLeaderTaskQueue.ts";
import {
  makeLeaderTaskProjection,
  type WorkCard,
} from "./XtworkLeaderTaskProjection.ts";
import { makeLeaderWorkThreads } from "./XtworkLeaderWorkThreads.ts";

function createAbortController(): AbortController {
  return new AbortController();
}

describe("XtworkImService routing", () => {
  it("normalizes the end-to-end idempotency key", () => {
    const route = inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "dm",
      senderRole: "owner",
      text: "hello",
    });
    const identity = dispatchIdentity(route, "/tmp/im");
    expect(route.key).toBe("im:connection:message");
    expect(route.replyAudience).toBe("owner_dm");
    expect(identity.threadId).toContain("xtwork-im-dm-");
    expect(identity.context.companionScope).toBe("private");
    expect(identity.context.isolatedWorkspaceRoot).toContain("/workspaces/private/");
  });

  it("isolates non-owner DMs and owner group messages from owner private scope", () => {
    const memberDm = inboundMessage({
      connectionId: "connection",
      platformMsgId: "dm-member",
      chatId: "chat-member",
      chatKind: "dm",
      senderRole: "member",
      replyAudience: "owner_dm",
    });
    const memberIdentity = dispatchIdentity(memberDm, "/tmp/im");
    expect(memberIdentity.context.replyAudience).toBe("group");
    expect(memberIdentity.context.companionScope).toMatch(/^group:/u);
    expect(memberIdentity.context.isolatedWorkspaceRoot).not.toContain("/workspaces/private/");

    const ownerGroup = inboundMessage({
      connectionId: "connection",
      platformMsgId: "grp-owner",
      chatId: "chat-group",
      chatKind: "group",
      senderRole: "owner",
      replyAudience: "owner_dm",
    });
    const ownerGroupIdentity = dispatchIdentity(ownerGroup, "/tmp/im");
    expect(ownerGroupIdentity.context.replyAudience).toBe("group");
    expect(ownerGroupIdentity.context.companionScope).toMatch(/^group:/u);
    expect(ownerGroupIdentity.context.isolatedWorkspaceRoot).not.toContain("/workspaces/private/");
  });

  it("keeps group and private audiences separate", () => {
    const group = inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "group",
      senderRole: "member",
    });
    const identity = dispatchIdentity(group, "/tmp/im");
    expect(identity.context.replyAudience).toBe("group");
    expect(identity.context.companionScope).toMatch(/^group:/u);
    expect(sameAudience(identity.context, { ...identity.context, replyAudience: "owner_dm" })).toBe(false);
  });

  it("rejects a mismatched idempotency key", () => {
    expect(() => inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "dm",
      senderRole: "owner",
      idempotencyKey: "wrong",
    })).toThrow("delivery key");
  });

  it.each<OrchestrationV2Run["status"]>(["starting", "running", "waiting", "completed", "failed", "interrupted", "cancelled", "rolled_back"])("preserves empty-response settlement for %s amid unrelated completed runs", async (status) => {
    const inbound = inboundMessage({ connectionId: "connection", platformMsgId: "message", messageId: "reply-to", chatId: "chat", chatKind: "dm", senderRole: "owner" });
    const userMessageId = `xtwork-im:${hashArgs(inbound.key)}`;
    const allRuns = [
      { id: "target", userMessageId, status },
      ...Array.from({ length: 200 }, (_, i) => ({ id: `other-${i}`, userMessageId: `other-user-${i}`, status: "completed" })),
    ];
    const allMessages = [
      { id: userMessageId, runId: "target", role: "user", text: "request" },
      ...allRuns.slice(1).flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({ id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated reply" }))),
    ];
    const reads: Array<{ runs: number; messages: number }> = [];
    const calls: Array<{ method: string; event: unknown }> = [];
    const settled: string[] = [];
    const { sync } = makeDeliverySync({
      available: true,
      request: async (method, params) => {
        calls.push({ method, event: params?.event });
        return method === "inbound.ack" ? { message: { state: "delivered" } } : { moved: true };
      },
    }, {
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
      settle: (key: string) => Effect.sync(() => { settled.push(key); }),
    } as never, () => false);
    await Effect.runPromise(sync({ key: inbound.key, threadId: "thread", payloadJson: JSON.stringify(inbound), contextJson: "{}" }));
    const active = ["starting", "running", "waiting"].includes(status);
    expect(calls.filter((call) => call.method === "inbound.settle")).toEqual(active ? [] : [{ method: "inbound.settle", event: status === "failed" ? "fail" : "give_up" }]);
    expect(settled).toEqual(active ? [] : [inbound.key]);
    expect(calls.some((call) => call.method.startsWith("messages."))).toBe(false);
    expect(reads.every((read) => read.runs <= 1 && read.messages <= 1)).toBe(true);
  });

  it("serves WorkCard HTTP snapshot, race-free buffered SSE stream with heartbeat/unsubscribe, and POST /continue", async () => {
    const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-sse-1",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-sse" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const projectTitles = new Map<string, string>([["proj-web", "官网项目"]]);
          const baseProjection = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            projectService: {
              getById: (pid) => {
                const title = projectTitles.get(pid);
                return title
                  ? Effect.succeedSome({
                      id: pid,
                      title,
                      workspaceRoot: `/tmp/${pid}`,
                    } as never)
                  : Effect.succeedNone;
              },
            },
          });

          const now = yield* Clock.currentTimeMillis;
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, project_id, status, tags_json,
              thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, outcome_kind, result_summary, deliverables_json,
              created_at, updated_at, revision
            )
            VALUES (
              'wt-sse-1', ${chief.leader.id}, '首页改版', 'desc', 'proj-web',
              'done', '[]', 'thr-work-sse-1', NULL, ${chief.leader.id}, 'thr-chief-sse',
              'run-chief-sse', 'msg-req-sse', 'msg-asst-sse', 'dg-sse', 'hash-sse',
              'write', 'completed', '已完成首屏布局', '[{"path":"index.html","title":"首页"}]',
              ${now}, ${now}, 2
            )
          `;
          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, project_id, status, tags_json,
              thread_id, run_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, outcome_kind, result_summary, deliverables_json,
              created_at, updated_at, revision
            )
            VALUES (
              'wt-scratch-http', ${chief.leader.id}, '竞品资料整理', 'desc', NULL,
              'done', '[]', 'thr-work-scratch-http', NULL, ${chief.leader.id}, 'thr-chief-sse',
              'run-chief-sse', 'msg-req-sse', 'msg-asst-sse', 'dg-sse', 'hash-sse',
              'write', 'completed', '已生成分析文档', '[]',
              ${now + 1}, ${now + 1}, 1
            )
          `;

          let approvalBlocking = false;
          const fakeOrch = {
            getThreadShell: (tid: ThreadId) =>
              Effect.succeed({
                id: tid,
                projectId: ProjectId.make("proj-web"),
                title: "Work",
                worktreePath: null,
                deletedAt: null,
                archivedAt: null,
              }),
            getThreadRecords: () =>
              Effect.succeed({
                runs: [],
                messages: [],
                runtimeRequests: approvalBlocking
                  ? [{ id: "rr-1", nodeId: "n-1", kind: "permission", status: "pending" }]
                  : [],
              }),
            dispatch: () =>
              Effect.succeed({
                sequence: 30,
                storedEvents: [
                  {
                    sequence: 30,
                    event: {
                      type: "run.created",
                      payload: { id: RunId.make("run-cont-sse-1"), status: "starting" },
                    },
                  },
                ],
              }),
          };

          const workThreads = yield* makeLeaderWorkThreads({
            leaders,
            taskQueue,
            orchestrator: fakeOrch as never,
            scratchPromotion: {
              promote: () =>
                Effect.sync(() => {
                  projectTitles.set("proj-http-promoted", "竞品资料整理");
                  return { projectId: ProjectId.make("proj-http-promoted") };
                }),
            },
            onTasksChanged: (ids, opts) => baseProjection.notifyTasksChanged(ids, opts),
          });

          let activeSubscribers = 0;
          const snapshotEntered = yield* Deferred.make<void>();
          const releaseSnapshot = yield* Deferred.make<void>();
          let holdFirstSnapshot = false;

          const wrappedProjection: typeof baseProjection = {
            ...baseProjection,
            subscribeWorkCards: (originThreadId, listener, onShutdown) => {
              activeSubscribers += 1;
              const unsub = baseProjection.subscribeWorkCards(originThreadId, listener, onShutdown);
              return () => {
                activeSubscribers -= 1;
                unsub();
              };
            },
            listWorkCardsForOriginThread: (originThreadId) =>
              Effect.gen(function* () {
                const cards = yield* baseProjection.listWorkCardsForOriginThread(originThreadId);
                if (holdFirstSnapshot) {
                  holdFirstSnapshot = false;
                  yield* Deferred.succeed(snapshotEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseSnapshot);
                }
                return cards;
              }),
          };

          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            taskQueue,
            taskProjection: wrappedProjection,
            workThreads,
            navigatorCardsHeartbeatMs: 30,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });

          let authSubject = "desktop-bootstrap";
          let authScopes: readonly string[] = [
            AuthOrchestrationReadScope,
            AuthOrchestrationOperateScope,
          ];
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "s-sse",
                subject: authSubject,
                method: "bearer-access-token",
                scopes: authScopes,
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
            const cardsRes = yield* Effect.promise(async () => {
              const res = await handler(
                new Request("http://localhost/api/xtwork/im/threads/thr-chief-sse/navigator-cards", {
                  method: "GET",
                  headers: { authorization: "Bearer desktop-token" },
                }),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(cardsRes.status).toBe(200);
            expect(cardsRes.json.mentions).toEqual([]);
            expect(cardsRes.json.memoryReceipts).toEqual([]);
            const tasks = cardsRes.json.tasks as readonly WorkCard[];
            expect(tasks.length).toBe(2);
            expect(tasks[0]).toEqual({
              taskId: "wt-sse-1",
              threadId: "thr-work-sse-1",
              originMessageId: "msg-asst-sse",
              dispatchGroupId: "dg-sse",
              assigneeLeaderId: chief.leader.id,
              assigneeName: "小瞳总主管",
              title: "首页改版",
              projectId: "proj-web",
              projectTitle: "官网项目",
              isNoProject: false,
              workspaceMode: "write",
              status: "done",
              outcomeKind: "completed",
              waitingReason: null,
              resultSummary: "已完成首屏布局",
              blockedReason: null,
              deliverables: [{ path: "index.html", title: "首页" }],
              reportState: null,
              revision: 2,
            });

            authSubject = "remote-client";
            const forbiddenCards = yield* Effect.promise(async () =>
              (
                await handler(
                  new Request(
                    "http://localhost/api/xtwork/im/threads/thr-chief-sse/navigator-cards",
                    {
                      method: "GET",
                      headers: { authorization: "Bearer remote-token" },
                    },
                  ),
                )
              ).status,
            );
            expect(forbiddenCards).toBe(403);
            authSubject = "desktop-bootstrap";

            holdFirstSnapshot = true;
            const ac = createAbortController();
            const sseResponsePromise = handler(
              new Request(
                "http://localhost/api/xtwork/im/threads/thr-chief-sse/navigator-cards/events",
                {
                  method: "GET",
                  headers: { authorization: "Bearer desktop-token" },
                  signal: ac.signal,
                },
              ),
            );
            yield* Deferred.await(snapshotEntered);
            expect(activeSubscribers).toBe(1);

            yield* sql`
              UPDATE xtwork_leader_tasks
              SET result_summary = '并发增量更新', revision = 3
              WHERE id = 'wt-sse-1'
            `;
            yield* baseProjection.notifyTaskChanged("wt-sse-1");
            yield* Deferred.succeed(releaseSnapshot, undefined);

            const sseResult = yield* Effect.promise(async () => {
              const res = await sseResponsePromise;
              expect(res.status).toBe(200);
              expect(res.headers.get("content-type")).toContain("text/event-stream");
              const reader = res.body!.getReader();
              const decoder = new TextDecoder();
              let text = "";
              while (
                !text.includes("event: snapshot") ||
                !text.includes("event: upsert") ||
                !text.includes("event: heartbeat")
              ) {
                const chunk = await reader.read();
                if (chunk.done) break;
                text += decoder.decode(chunk.value, { stream: true });
              }
              await reader.cancel();
              ac.abort();
              return text;
            });

            const snapshotIdx = sseResult.indexOf("event: snapshot");
            const upsertIdx = sseResult.indexOf("event: upsert");
            expect(snapshotIdx).toBeGreaterThanOrEqual(0);
            expect(upsertIdx).toBeGreaterThan(snapshotIdx);
            expect(sseResult).toContain("并发增量更新");
            expect(sseResult).toContain("event: heartbeat\ndata: {}");

            yield* Effect.sleep("30 millis");
            expect(activeSubscribers).toBe(0);

            approvalBlocking = true;
            const approvalRes = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-chief-sse/tasks/wt-sse-1/continue",
                  {
                    method: "POST",
                    headers: {
                      authorization: "Bearer desktop-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      text: "批准执行",
                      clientRequestId: "http-cont-app-1",
                    }),
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(approvalRes.status).toBe(409);
            expect(approvalRes.json.code).toBe("WORK_THREAD_APPROVAL_REQUIRED");

            approvalBlocking = false;
            const wrongOriginRes = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-wrong-origin/tasks/wt-sse-1/continue",
                  {
                    method: "POST",
                    headers: {
                      authorization: "Bearer desktop-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      text: "继续",
                      clientRequestId: "http-cont-wrong-1",
                    }),
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(wrongOriginRes.status).toBe(404);

            const continueRes = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-chief-sse/tasks/wt-sse-1/continue",
                  {
                    method: "POST",
                    headers: {
                      authorization: "Bearer desktop-token",
                      "content-type": "application/json",
                    },
                    body: JSON.stringify({
                      text: "再优化一下移动端间距",
                      clientRequestId: "http-cont-ok-1",
                    }),
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(continueRes.status).toBe(200);
            const contBody = continueRes.json as {
              readonly task: { readonly status: string };
              readonly card: WorkCard;
              readonly continuation: { readonly delivery: string; readonly runId: string };
            };
            expect(contBody.task.status).toBe("queued");
            expect(contBody.card.taskId).toBe("wt-sse-1");
            expect(contBody.card.status).toBe("queued");
            expect(contBody.continuation.delivery).toBe("started");
            expect(contBody.continuation.runId).toBe("run-cont-sse-1");

            const promoteWrongOrigin = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-wrong-origin/tasks/wt-scratch-http/promote",
                  {
                    method: "POST",
                    headers: { authorization: "Bearer desktop-token" },
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(promoteWrongOrigin.status).toBe(404);

            const promoteRunning = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-chief-sse/tasks/wt-sse-1/promote",
                  {
                    method: "POST",
                    headers: { authorization: "Bearer desktop-token" },
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(promoteRunning.status).toBe(409);
            expect(promoteRunning.json.code).toBe("WORK_THREAD_ACTIVE");

            authScopes = [AuthOrchestrationReadScope];
            const promoteReadOnly = yield* Effect.promise(async () =>
              (
                await handler(
                  new Request(
                    "http://localhost/api/xtwork/im/threads/thr-chief-sse/tasks/wt-scratch-http/promote",
                    {
                      method: "POST",
                      headers: { authorization: "Bearer desktop-token" },
                    },
                  ),
                )
              ).status,
            );
            expect(promoteReadOnly).toBe(403);
            authScopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];

            const promoteOk = yield* Effect.promise(async () => {
              const res = await handler(
                new Request(
                  "http://localhost/api/xtwork/im/threads/thr-chief-sse/tasks/wt-scratch-http/promote",
                  {
                    method: "POST",
                    headers: { authorization: "Bearer desktop-token" },
                  },
                ),
              );
              return { status: res.status, json: (await res.json()) as Record<string, unknown> };
            });
            expect(promoteOk.status).toBe(200);
            const promoteBody = promoteOk.json as {
              readonly projectId: string;
              readonly threadId: string;
              readonly task: { readonly projectId: string };
              readonly card: WorkCard;
            };
            expect(promoteBody.projectId).toBe("proj-http-promoted");
            expect(promoteBody.threadId).toBe("thr-work-scratch-http");
            expect(promoteBody.task.projectId).toBe("proj-http-promoted");
            expect(promoteBody.card.isNoProject).toBe(false);
            expect(promoteBody.card.projectTitle).toBe("竞品资料整理");
          } finally {
            yield* Effect.promise(() => dispose());
          }
          yield* baseProjection.shutdown();
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("preserves snapshot frame #1 under 300 concurrent deltas, deduplicates same-revision removes, and terminates SSE stream on shutdown", async () => {
    const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-sse-p2",
            name: "小瞳",
          });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const baseProjection = yield* makeLeaderTaskProjection({
            leaders,
            taskQueue,
            projectService: {
              getById: () => Effect.succeedNone,
            } as never,
          });

          const now = yield* Clock.currentTimeMillis;
          for (let i = 0; i < 300; i += 1) {
            const taskId = `w${i}`;
            yield* sql`
              INSERT INTO xtwork_leader_tasks (
                id, leader_id, title, description, project_id, status, tags_json,
                thread_id, origin_leader_id, origin_thread_id, origin_run_id,
                origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
                workspace_mode, created_at, updated_at, revision
              )
              VALUES (
                ${taskId}, ${chief.leader.id}, ${`Task ${i}`}, 'desc', NULL, 'in_progress', '[]',
                ${`thr-${taskId}`}, ${chief.leader.id}, 'thr-chief-300', 'run-c',
                'msg-req', 'msg-asst', 'dg-300', 'hash-300', 'write', ${now + i}, ${now + i}, 1
              )
            `;
          }

          const snapshotEntered = yield* Deferred.make<void>();
          const releaseSnapshot = yield* Deferred.make<void>();
          let holdSnapshot = true;

          const wrappedProjection: typeof baseProjection = {
            ...baseProjection,
            listWorkCardsForOriginThread: (originThreadId) =>
              Effect.gen(function* () {
                const cards = yield* baseProjection.listWorkCardsForOriginThread(originThreadId);
                if (holdSnapshot) {
                  holdSnapshot = false;
                  yield* Deferred.succeed(snapshotEntered, undefined).pipe(Effect.ignore);
                  yield* Deferred.await(releaseSnapshot);
                }
                return cards;
              }),
          };

          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            taskQueue,
            taskProjection: wrappedProjection,
            navigatorCardsHeartbeatMs: 25,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "s-sse-p2",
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
            const ac = createAbortController();
            const ssePromise = handler(
              new Request("http://localhost/api/xtwork/im/threads/thr-chief-300/navigator-cards/events", {
                method: "GET",
                headers: { authorization: "Bearer desktop-token" },
                signal: ac.signal,
              }),
            );
            yield* Deferred.await(snapshotEntered);

            for (let i = 0; i < 300; i += 1) {
              const taskId = `w${i}`;
              yield* sql`
                UPDATE xtwork_leader_tasks
                SET result_summary = ${`updated-${i}`}, revision = 2
                WHERE id = ${taskId}
              `;
              yield* baseProjection.notifyTaskChanged(taskId);
            }
            yield* Deferred.succeed(releaseSnapshot, undefined);

            const res = yield* Effect.promise(() => ssePromise);
            expect(res.status).toBe(200);
            const reader = res.body!.getReader();
            const decoder = new TextDecoder();
            let rawText = "";

            const readUntil = async (predicate: (text: string) => boolean, maxReads = 500) => {
              for (let step = 0; step < maxReads && !predicate(rawText); step += 1) {
                const chunk = await reader.read();
                if (chunk.done) break;
                rawText += decoder.decode(chunk.value, { stream: true });
              }
            };

            yield* Effect.promise(() =>
              readUntil((t) => {
                const matches = t.match(/event: upsert\n/g);
                return t.includes("event: snapshot\n") && (matches?.length ?? 0) >= 300;
              }),
            );

            const firstFrames = rawText
              .split("\n\n")
              .filter((chunk) => chunk.trim().length > 0);
            expect(firstFrames[0]?.startsWith("event: snapshot\n")).toBe(true);

            const receivedUpsertIds = new Set<string>();
            for (const frame of firstFrames) {
              if (!frame.startsWith("event: upsert\n")) continue;
              const dataLine = frame.split("\n").find((l) => l.startsWith("data: "));
              if (!dataLine) continue;
              const parsed = JSON.parse(dataLine.slice("data: ".length)) as {
                readonly task: { readonly taskId: string; readonly revision: number };
              };
              if (parsed.task.revision === 2) {
                receivedUpsertIds.add(parsed.task.taskId);
              }
            }
            expect(receivedUpsertIds.size).toBe(300);
            expect(receivedUpsertIds.has("w0")).toBe(true);
            expect(receivedUpsertIds.has("w299")).toBe(true);

            yield* baseProjection.notifyTaskRemoved("thr-chief-300", "w0", 3);
            yield* baseProjection.notifyTaskRemoved("thr-chief-300", "w0", 3);
            yield* baseProjection.notifyTaskRemoved("thr-chief-300", "w1", 2);
            yield* baseProjection.notifyTaskRemoved("thr-chief-300", "w1", 2);
            yield* sql`
              UPDATE xtwork_leader_tasks
              SET result_summary = 'sentinel-after-removes', revision = 3
              WHERE id = 'w2'
            `;
            yield* baseProjection.notifyTaskChanged("w2");

            yield* Effect.promise(() =>
              readUntil((t) => t.includes("sentinel-after-removes") && t.includes("event: heartbeat")),
            );

            const removeMatchesW0 = rawText.match(/"taskId":"w0","revision":3/g) ?? [];
            expect(removeMatchesW0.length).toBe(1);
            const removeMatchesW1 = rawText.match(/"taskId":"w1","revision":2/g) ?? [];
            expect(removeMatchesW1.length).toBe(1);

            yield* baseProjection.shutdown();
            const terminatedOpt = yield* Effect.promise(async () => {
              while (true) {
                const chunk = await reader.read();
                if (chunk.done) return true;
              }
            }).pipe(Effect.timeoutOption("1500 millis"));
            expect(Option.isSome(terminatedOpt) && terminatedOpt.value).toBe(true);
            ac.abort();
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });

  it("guarantees snapshot before heartbeat on slow snapshot, halts cleanly on shutdown during slow snapshot, and delivers buffered same-revision remove once", async () => {
    const sqliteMemoryLayer = NodeSqliteClient.layer({ filename: ":memory:" }).pipe(
      Layer.provide(NodeServices.layer),
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const leaders = yield* makeLeaderStore();
          const chief = yield* leaders.createPrimaryLeader({
            clientRequestId: "chief-sse-r2-15",
            name: "小瞳总主管",
          });
          yield* leaders.updateLeader(chief.leader.id, { pinnedThreadId: "thr-chief-sse-r2" });
          const taskQueue = yield* makeLeaderTaskQueue({ leaders });
          const baseProjection = yield* makeLeaderTaskProjection({ leaders, taskQueue });
          const now = yield* Clock.currentTimeMillis;

          yield* sql`
            INSERT INTO xtwork_leader_tasks (
              id, leader_id, title, description, status, tags_json,
              thread_id, origin_leader_id, origin_thread_id, origin_run_id,
              origin_request_message_id, origin_message_id, dispatch_group_id, dispatch_hash,
              workspace_mode, created_at, updated_at, revision
            )
            VALUES (
              'w-same-rev', ${chief.leader.id}, '同版本删除测试', 'desc', 'in_progress', '[]',
              'thr-w-same-rev', ${chief.leader.id}, 'thr-chief-sse-r2', 'run-sse-r2',
              'msg-sse-r2', 'msg-sse-r2', 'dg-sse-r2', 'h-sse-r2',
              'write', ${now}, ${now}, 1
            )
          `;

          const snapEntered1 = yield* Deferred.make<void>();
          const snapRelease1 = yield* Deferred.make<void>();
          const snapEntered2 = yield* Deferred.make<void>();
          const snapNeverRelease = yield* Deferred.make<void>();
          let snapshotCall = 0;

          const wrappedProjection: typeof baseProjection = {
            ...baseProjection,
            listWorkCardsForOriginThread: (originThreadId) =>
              Effect.gen(function* () {
                const callNum = ++snapshotCall;
                const cards = yield* baseProjection.listWorkCardsForOriginThread(originThreadId);
                if (callNum === 1) {
                  yield* Deferred.succeed(snapEntered1, undefined);
                  yield* Deferred.await(snapRelease1);
                } else if (callNum === 2) {
                  yield* Deferred.succeed(snapEntered2, undefined);
                  yield* Deferred.await(snapNeverRelease);
                }
                return cards;
              }),
          };

          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            taskQueue,
            taskProjection: wrappedProjection,
            navigatorCardsHeartbeatMs: 25,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: () =>
              Effect.succeed({
                sessionId: "s-sse-r2",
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
            const ac1 = createAbortController();
            const sse1Promise = handler(
              new Request("http://localhost/api/xtwork/im/threads/thr-chief-sse-r2/navigator-cards/events", {
                method: "GET",
                headers: { authorization: "Bearer desktop-token" },
                signal: ac1.signal,
              }),
            );
            yield* Deferred.await(snapEntered1);
            yield* Effect.sleep("85 millis");
            yield* baseProjection.notifyTaskRemoved("thr-chief-sse-r2", "w-same-rev", 1);
            yield* baseProjection.notifyTaskRemoved("thr-chief-sse-r2", "w-same-rev", 1);
            yield* Deferred.succeed(snapRelease1, undefined);

            const res1 = yield* Effect.promise(() => sse1Promise);
            expect(res1.status).toBe(200);
            const reader1 = res1.body!.getReader();
            const decoder = new TextDecoder();
            let raw1 = "";
            yield* Effect.promise(async () => {
              for (let i = 0; i < 60 && !(raw1.includes("event: snapshot\n") && raw1.includes("event: remove\n") && raw1.includes("event: heartbeat\n")); i += 1) {
                const chunk = await reader1.read();
                if (chunk.done) break;
                raw1 += decoder.decode(chunk.value, { stream: true });
              }
            });

            yield* baseProjection.notifyTaskRemoved("thr-chief-sse-r2", "w-same-rev", 1);
            yield* Effect.sleep("40 millis");
            yield* Effect.promise(async () => {
              const chunk = await reader1.read();
              if (!chunk.done) {
                raw1 += decoder.decode(chunk.value, { stream: true });
              }
            });

            const frames1 = raw1.split("\n\n").filter((f) => f.trim().length > 0);
            expect(frames1[0]?.startsWith("event: snapshot\n")).toBe(true);
            const removeFrames1 = frames1.filter((f) => f.startsWith("event: remove\n"));
            expect(removeFrames1.length).toBe(1);
            expect(removeFrames1[0]).toContain('"taskId":"w-same-rev","revision":1');
            ac1.abort();

            const ac2 = createAbortController();
            const sse2Promise = handler(
              new Request("http://localhost/api/xtwork/im/threads/thr-chief-sse-r2/navigator-cards/events", {
                method: "GET",
                headers: { authorization: "Bearer desktop-token" },
                signal: ac2.signal,
              }),
            );
            yield* Deferred.await(snapEntered2);
            yield* Effect.sleep("60 millis");
            yield* baseProjection.shutdown();

            const res2 = yield* Effect.promise(() => sse2Promise);
            const reader2 = res2.body!.getReader();
            const raw2Opt = yield* Effect.promise(async () => {
              let collected = "";
              while (true) {
                const chunk = await reader2.read();
                if (chunk.done) return collected;
                collected += decoder.decode(chunk.value, { stream: true });
              }
            }).pipe(Effect.timeoutOption("1000 millis"));
            expect(Option.isSome(raw2Opt)).toBe(true);
            if (Option.isSome(raw2Opt)) {
              expect(raw2Opt.value).toBe("");
            }
            ac2.abort();
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(sqliteMemoryLayer)),
      ),
    );
  });
});
