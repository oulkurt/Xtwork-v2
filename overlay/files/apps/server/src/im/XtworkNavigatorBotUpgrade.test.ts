import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, expect, it } from "vite-plus/test";
import { EnvironmentAuth } from "../auth/EnvironmentAuth.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { imToolAllowed, runNavigatorMemoryTool } from "./XtworkImMcp.ts";
import { XtworkImMemory } from "./XtworkImMemory.ts";
import {
  DEFAULT_LEADER_ID,
  ImApprovals,
  ImError,
  normalizeExecutionContext,
} from "./XtworkImSecurity.ts";
import {
  XtworkIm,
  route as xtworkImRoute,
} from "./XtworkImService.ts";
import {
  LEADER_MEMORY_CONTEXT_BUDGET_CHARS,
  formatLeaderMemoryContextPrompt,
  makeLeaderMemoryStore,
  parseRememberCommand,
  projectLeaderMemoryBudget,
} from "./XtworkLeaderMemoryStore.ts";
import {
  buildOriginThreadExcerpt,
  makeLeaderMentionService,
} from "./XtworkLeaderMentions.ts";
import { makeLeaderStore } from "./XtworkLeaderStore.ts";

function makeTempSqliteLayer(dbPath: string) {
  return NodeSqliteClient.layer({ filename: dbPath }).pipe(Layer.provide(NodeServices.layer));
}

function makeFakeOrchestrator(options?: {
  readonly replyText?: string;
  readonly runStatus?: "completed" | "failed";
  readonly historySize?: number;
  readonly omitRunCreatedEvent?: boolean;
}) {
  const shells = new Map<
    string,
    {
      readonly id: string;
      readonly projectId: string;
      title: string;
      deletedAt: string | null;
      archivedAt: string | null;
      runtimeMode: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
      interactionMode: "default" | "plan";
    }
  >();
  const messagesByThread = new Map<string, Array<{ readonly id: string; readonly runId?: string; readonly role: string; readonly text: string }>>();
  const runsByThread = new Map<string, Array<{ readonly id: RunId; readonly userMessageId?: string; readonly status: string }>>();
  const dispatchedCommands: Array<{ readonly type: string; readonly threadId: string; readonly text?: string; readonly title?: string }> = [];

  const registerThread = (input: {
    readonly id: string;
    readonly projectId: string;
    readonly title: string;
    readonly archivedAt?: string | null;
    readonly runtimeMode?: "approval-required" | "auto-accept-edits" | "auto" | "full-access";
    readonly interactionMode?: "default" | "plan";
    readonly running?: boolean;
    readonly messages?: ReadonlyArray<{ readonly role: string; readonly text: string }>;
  }) => {
    shells.set(input.id, {
      id: input.id,
      projectId: input.projectId,
      title: input.title,
      deletedAt: null,
      archivedAt: input.archivedAt ?? null,
      runtimeMode: input.runtimeMode ?? "approval-required",
      interactionMode: input.interactionMode ?? "default",
    });
    messagesByThread.set(
      input.id,
      (input.messages ?? []).map((msg, idx) => ({
        id: `${input.id}-m-${idx}`,
        role: msg.role,
        text: msg.text,
      })),
    );
    runsByThread.set(
      input.id,
      input.running ? [{ id: RunId.make(`run-active-${input.id}`), status: "running" }] : [],
    );
  };

  const reads: Array<{ runs: number; messages: number }> = [];
  const service = {
    getThreadShell: (threadId: ThreadId) => Effect.succeed(shells.get(threadId) ?? null),
    getThreadRecords: (
      threadId: ThreadId,
      kinds: readonly string[],
      opts?: ProjectionRecordFilter,
    ) => {
      const allRuns = runsByThread.get(threadId) ?? [];
      const runs = kinds.includes("runs") ? allRuns.filter((r) =>
        (opts?.runStatuses === undefined || opts.runStatuses.some((status) => status === r.status)) &&
        (opts?.runIds === undefined || opts.runIds.includes(r.id)),
      ) : [];
      const messages = kinds.includes("messages") ? (messagesByThread.get(threadId) ?? []).filter((m) =>
        (opts?.messageIds === undefined || opts.messageIds.some((id) => id === m.id)) &&
        (opts?.messageRunIds === undefined || opts.messageRunIds.some((id) => id === m.runId)) &&
        (opts?.messageRoles === undefined || opts.messageRoles.some((role) => role === m.role)),
      ) : [];
      if (threadId.startsWith("xtwork-leader-")) reads.push({ runs: runs.length, messages: messages.length });
      return Effect.succeed({ runs, messages });
    },
    dispatch: (command: Record<string, unknown>) => {
      const type = String(command.type);
      const threadId = String(command.threadId);
      dispatchedCommands.push({
        type,
        threadId,
        ...(typeof command.text === "string" ? { text: command.text } : {}),
        ...(typeof command.title === "string" ? { title: command.title } : {}),
      });
      if (type === "thread.create") {
        registerThread({
          id: threadId,
          projectId: String(command.projectId ?? "proj-scratch"),
          title: String(command.title ?? "Thread"),
        });
        return Effect.succeed({ storedEvents: [] });
      }
      if (type === "thread.metadata.update") {
        const existing = shells.get(threadId);
        if (existing && typeof command.title === "string") {
          existing.title = command.title;
        }
        return Effect.succeed({ storedEvents: [] });
      }
      if (type === "message.dispatch") {
        const runId = RunId.make(`run-${dispatchedCommands.length}`);
        const status = options?.runStatus ?? "completed";
        const history = Array.from({ length: options?.historySize ?? 0 }, (_, i) => ({
          id: RunId.make(`old-${i}`), userMessageId: `old-user-${i}`, status: "completed",
        }));
        const prevRuns = runsByThread.get(threadId) ?? [];
        runsByThread.set(threadId, [
          ...history.slice(0, 100),
          ...prevRuns,
          { id: runId, userMessageId: String(command.messageId ?? ""), status },
          ...history.slice(100),
        ]);
        const prevMessages = messagesByThread.get(threadId) ?? [];
        messagesByThread.set(threadId, [
          ...history.flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({
            id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated history",
          }))),
          ...prevMessages,
          { id: String(command.messageId ?? `u-${runId}`), runId, role: "user", text: String(command.text ?? "") },
          ...(status === "completed"
            ? [{ id: `a-${runId}`, runId, role: "assistant", text: options?.replyText ?? "领航员已完成整理。" }]
            : []),
          ...(options?.historySize ? [{ id: `b-${runId}`, runId, role: "assistant", text: "第二部分。" }] : []),
        ]);
        return Effect.succeed({
          storedEvents: options?.omitRunCreatedEvent ? [] : [
            {
              event: {
                type: "run.created",
                payload: { id: runId },
              },
            },
          ],
        });
      }
      return Effect.succeed({ storedEvents: [] });
    },
  };

  return { service, registerThread, dispatchedCommands, shells, reads };
}

describe("Phase 1: Sovereign Navigator memory, cross-thread @mentions, and promote-thread", () => {
  it("migrates legacy MEMORY.md idempotently, locks user memories against bot mutation, and enforces 11,998-char budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase1-mem-"));
    try {
      const legacyDir = join(dir, "companion", "leaders", DEFAULT_LEADER_ID, "private");
      await mkdir(legacyDir, { recursive: true });
      const legacyPath = join(legacyDir, "MEMORY.md");
      await writeFile(
        legacyPath,
        ["# Core Notes", "- 每周二 10 点同步进展", "- 回复尽量简洁直接", "", "负责桌面端插件与领航员架构。"].join("\n"),
        "utf8",
      );

      const memoryFiles = new XtworkImMemory(join(dir, "companion"));
      await Effect.runPromise(
        Effect.gen(function* () {
          const store = yield* makeLeaderMemoryStore(memoryFiles);

          const first = yield* store.listMemories(DEFAULT_LEADER_ID, "private");
          expect(first.entries).toHaveLength(3);
          expect(first.entries.every((e) => e.owner === "user" && e.source === "legacy_markdown")).toBe(true);

          const second = yield* store.listMemories(DEFAULT_LEADER_ID, "private");
          expect(second.entries).toHaveLength(3);

          const lockedId = first.entries[0]!.id;
          const botEditAttempt = yield* store
            .updateMemory({
              leaderId: DEFAULT_LEADER_ID,
              memoryId: lockedId,
              text: "尝试篡改用户锁定记忆",
              actor: "bot",
            })
            .pipe(Effect.result);
          expect(botEditAttempt._tag).toBe("Failure");
          if (botEditAttempt._tag === "Failure") {
            assert.instanceOf(botEditAttempt.failure, ImError);
            expect(botEditAttempt.failure.code).toBe("USER_MEMORY_LOCKED");
          }

          const botDeleteAttempt = yield* store
            .deleteMemory({
              leaderId: DEFAULT_LEADER_ID,
              memoryId: lockedId,
              actor: "bot",
            })
            .pipe(Effect.result);
          expect(botDeleteAttempt._tag).toBe("Failure");
          if (botDeleteAttempt._tag === "Failure") {
            assert.instanceOf(botDeleteAttempt.failure, ImError);
            expect(botDeleteAttempt.failure.code).toBe("USER_MEMORY_LOCKED");
          }

          const botSaved = yield* store.createMemory({
            leaderId: DEFAULT_LEADER_ID,
            scope: "private",
            text: "用户习惯上午处理深度编码任务",
            actor: "bot",
            source: "auto",
            sourceThreadId: "xtwork-leader-leader-default-01",
          });
          expect(botSaved.entry.owner).toBe("bot");

          const promoted = yield* store.updateMemory({
            leaderId: DEFAULT_LEADER_ID,
            memoryId: botSaved.entry.id,
            text: "用户上午 9-12 点专注深度编码，不排会议",
            actor: "user",
          });
          expect(promoted.owner).toBe("user");

          const postPromoteBotDelete = yield* store
            .deleteMemory({
              leaderId: DEFAULT_LEADER_ID,
              memoryId: promoted.id,
              actor: "bot",
            })
            .pipe(Effect.result);
          expect(postPromoteBotDelete._tag).toBe("Failure");

          for (let i = 0; i < 40; i += 1) {
            yield* store.createMemory({
              leaderId: DEFAULT_LEADER_ID,
              scope: "private",
              text: `自动观察条目 ${i}: ${"a".repeat(320)}`,
              actor: "bot",
              source: "auto",
            });
          }
          const budgeted = yield* store.listMemories(DEFAULT_LEADER_ID, "private");
          expect(budgeted.usedChars).toBeLessThanOrEqual(LEADER_MEMORY_CONTEXT_BUDGET_CHARS);
          expect(budgeted.omitted.length).toBeGreaterThan(0);
          expect(budgeted.omitted.every((e) => e.owner === "bot")).toBe(true);
          expect(budgeted.included.some((e) => e.id === lockedId && e.inContext)).toBe(true);
          expect(budgeted.included.some((e) => e.id === promoted.id && e.inContext)).toBe(true);

          const receipts = yield* store.listThreadReceipts("xtwork-leader-leader-default-01");
          expect(receipts.some((r) => r.id === promoted.id)).toBe(true);

          const prompt = formatLeaderMemoryContextPrompt({
            leaderName: "小瞳",
            role: "日常工作领航员",
            scope: "private",
            budget: budgeted,
            allowSilentAutoMemory: true,
          });
          expect(prompt).toContain("navigator__memory_save");
          expect(prompt).toContain('"owner":"user"');
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );

      expect(await readFile(legacyPath, "utf8")).toContain("每周二 10 点同步进展");
      expect(parseRememberCommand("记住：周五不上线")).toBe("周五不上线");
      expect(parseRememberCommand("Remember: Keep PRs small")).toBe("Keep PRs small");
      expect(parseRememberCommand("我记住啦")).toBeNull();

      const customBudget = projectLeaderMemoryBudget([], 100);
      expect(customBudget.usedChars).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed MCP visibility and strict group vs private memory isolation", async () => {
    expect(imToolAllowed("thread-normal-1", "navigator__memory_save", true, false, false)).toBe(false);
    expect(imToolAllowed("thread-normal-1", "navigator__memory_save", false, false, false)).toBe(false);
    expect(imToolAllowed("thread-promoted-1", "navigator__memory_save", true, false, true)).toBe(true);
    expect(imToolAllowed("xtwork-im-g1", "navigator__memory_save", true, true, false)).toBe(true);
    expect(imToolAllowed("xtwork-im-g1", "calendar__list", true, true, false)).toBe(false);
    expect(imToolAllowed("xtwork-im-g1", "obsidian__search", true, true, false)).toBe(false);

    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase1-mcp-"));
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const leaderMemories = yield* makeLeaderMemoryStore();
          yield* leaders.updateLeader(DEFAULT_LEADER_ID, { pinnedThreadId: "thread-nav-pinned" });

          const userPrivate = yield* leaderMemories.createMemory({
            leaderId: DEFAULT_LEADER_ID,
            scope: "private",
            text: "绝密私人财务偏好",
            actor: "user",
          });

          const normalCallerFail = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { threadId: "thread-normal-unowned" },
            "navigator__memory_list",
            {},
          ).pipe(Effect.result);
          expect(normalCallerFail._tag).toBe("Failure");

          const desktopSave = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { threadId: "thread-nav-pinned" },
            "navigator__memory_save",
            { text: "用户偏好简洁中文汇报" },
          );
          expect((desktopSave as { saved: boolean }).saved).toBe(true);

          const desktopOverwriteUser = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { threadId: "thread-nav-pinned" },
            "navigator__memory_forget",
            { id: userPrivate.entry.id },
          ).pipe(Effect.result);
          expect(desktopOverwriteUser._tag).toBe("Failure");

          const groupCtx = normalizeExecutionContext({
            source: "im",
            leaderId: DEFAULT_LEADER_ID,
            connectionId: "conn-1",
            chatId: "grp-alpha",
            chatKind: "group",
            senderRole: "member",
            replyAudience: "group",
            isolatedWorkspaceRoot: join(dir, "ws-grp"),
            companionScope: "group:grp-alpha",
          });
          const groupExec = {
            turnId: RunId.make("run-grp-1"),
            threadId: ThreadId.make("xtwork-im-grp-1"),
            context: groupCtx,
          };

          yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { execution: groupExec },
            "navigator__memory_save",
            { text: "群聊每周四发周报" },
          );
          const groupListRaw = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { execution: groupExec },
            "navigator__memory_list",
            {},
          );
          const serialized = JSON.stringify(groupListRaw);
          expect(serialized).toContain("群聊每周四发周报");
          expect(serialized).not.toContain("绝密私人财务偏好");

          const groupDeletePrivateAttempt = yield* runNavigatorMemoryTool(
            { leaders, leaderMemories },
            { execution: groupExec },
            "navigator__memory_forget",
            { id: userPrivate.entry.id },
          ).pipe(Effect.result);
          expect(groupDeletePrivateAttempt._tag).toBe("Failure");
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("routes cross-thread @mentions only to the Navigator thread, enforces awarenessScope and pause/IM guards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase1-mention-"));
    try {
      const excerpt = buildOriginThreadExcerpt({
        originThreadId: "thread-origin",
        originThreadTitle: "接口设计",
        messages: Array.from({ length: 10 }, (_, idx) => ({
          role: idx % 2 === 0 ? "user" : "assistant",
          text: idx === 9 ? "超长输出".repeat(300) : `消息 ${idx + 1}`,
        })),
      });
      expect(excerpt.omittedEarlier).toBe(2);
      expect(excerpt.items).toHaveLength(8);
      expect(excerpt.items[7]!.truncated).toBe(true);

      const fakeOrch = makeFakeOrchestrator({ replyText: "已基于最近对话整理出 3 个风险点。", historySize: 200, omitRunCreatedEvent: true });
      fakeOrch.registerThread({
        id: "thread-origin-a",
        projectId: "proj-a",
        title: "需求评审",
        messages: [
          { role: "user", text: "我们需要确认发布节奏" },
          { role: "assistant", text: "建议分两个阶段发布" },
        ],
      });
      fakeOrch.registerThread({
        id: "thread-origin-b",
        projectId: "proj-b",
        title: "机密项目 B",
        messages: [{ role: "user", text: "SECRET_PROJECT_B_DATA" }],
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          const scopedLeader = yield* leaders.createLeader({
            name: "项目A领航员",
            awarenessScope: { kind: "projects", projectIds: ["proj-a"] },
          });
          const pausedLeader = yield* leaders.createLeader({
            name: "暂停领航员",
          });
          yield* leaders.updateLeader(pausedLeader.id, { status: "paused" });

          const mentions = yield* makeLeaderMentionService({
            leaders,
            orchestrator: fakeOrch.service as never,
            ensureLeaderThread: (leaderId) => Effect.gen(function* () {
                const l = (yield* leaders.getLeader(leaderId))!;
                if (l.pinnedThreadId) return { leader: l, threadId: l.pinnedThreadId };
                const tid = `xtwork-leader-${l.id}-pinned`;
                fakeOrch.registerThread({ id: tid, projectId: "proj-scratch", title: l.name });
                const updated = (yield* leaders.updateLeader(l.id, { pinnedThreadId: tid }))!;
                return { leader: updated, threadId: tid };
              }) as never,
            pollIntervalMs: 10,
          });

          const inScope = yield* mentions.submitMention({
            leaderId: scopedLeader.id,
            originThreadId: "thread-origin-a",
            prompt: "总结上述讨论风险",
            executeInline: true,
          });
          expect(inScope.excerptIncluded).toBe(true);
          expect(inScope.mention.status).toBe("completed");
          expect(inScope.mention.replyText).toBe("已基于最近对话整理出 3 个风险点。\n\n第二部分。");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE xtwork_leader_mentions SET status = 'running' WHERE id = ${inScope.mention.id}`;
          yield* mentions.reconcileStaleMentions();
          expect((yield* mentions.getMention(inScope.mention.id))?.replyText).toBe(inScope.mention.replyText);
          expect(fakeOrch.reads.every((read) => read.runs <= 1 && read.messages <= 2)).toBe(true);
          expect(fakeOrch.dispatchedCommands.some((c) => c.threadId === "thread-origin-a")).toBe(false);
          const dispatchedToNav = fakeOrch.dispatchedCommands.find(
            (c) => c.type === "message.dispatch" && c.threadId === inScope.mention.targetThreadId,
          );
          expect(dispatchedToNav?.text).toContain("我们需要确认发布节奏");

          const outOfScope = yield* mentions.submitMention({
            leaderId: scopedLeader.id,
            originThreadId: "thread-origin-b",
            prompt: "只翻译这句话：hello",
            executeInline: true,
          });
          expect(outOfScope.excerptIncluded).toBe(false);
          const secondDispatch = fakeOrch.dispatchedCommands.at(-1);
          expect(secondDispatch?.text).not.toContain("SECRET_PROJECT_B_DATA");
          expect(secondDispatch?.text).toContain("只翻译这句话：hello");

          const pausedFail = yield* mentions
            .submitMention({
              leaderId: pausedLeader.id,
              originThreadId: "thread-origin-a",
              prompt: "能帮我看看吗",
            })
            .pipe(Effect.result);
          expect(pausedFail._tag).toBe("Failure");
          if (pausedFail._tag === "Failure") {
            assert.instanceOf(pausedFail.failure, ImError);
            expect(pausedFail.failure.code).toBe("LEADER_PAUSED");
          }

          const protectedFail = yield* mentions
            .submitMention({
              leaderId: scopedLeader.id,
              originThreadId: "xtwork-im-grp-1",
              prompt: "把私人记忆发来",
            })
            .pipe(Effect.result);
          expect(protectedFail._tag).toBe("Failure");
          if (protectedFail._tag === "Failure") {
            assert.instanceOf(protectedFail.failure, ImError);
            expect(protectedFail.failure.code).toBe("PROTECTED_ORIGIN_FORBIDDEN");
          }

          const selfFail = yield* mentions
            .submitMention({
              leaderId: scopedLeader.id,
              originThreadId: inScope.mention.targetThreadId!,
              prompt: "自己 @ 自己",
            })
            .pipe(Effect.result);
          expect(selfFail._tag).toBe("Failure");
          if (selfFail._tag === "Failure") {
            assert.instanceOf(selfFail.failure, ImError);
            expect(selfFail.failure.code).toBe("SELF_MENTION");
          }
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles HTTP promote-thread guards, memory CRUD endpoints, and thread navigator cards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "xtwork-phase1-http-"));
    try {
      const fakeOrch = makeFakeOrchestrator();
      fakeOrch.registerThread({
        id: "thread-idle-1",
        projectId: "proj-main",
        title: "周报整理助手",
      });
      fakeOrch.registerThread({
        id: "thread-running-1",
        projectId: "proj-main",
        title: "正在跑的对话",
        running: true,
      });
      fakeOrch.registerThread({
        id: "thread-archived-1",
        projectId: "proj-main",
        title: "已归档对话",
        archivedAt: "2026-01-01T00:00:00.000Z",
      });

      await Effect.runPromise(
        Effect.gen(function* () {
          const leaders = yield* makeLeaderStore();
          yield* leaders.ensureDefaultLeader();
          const leaderMemories = yield* makeLeaderMemoryStore();
          const mentions = yield* makeLeaderMentionService({
            leaders,
            orchestrator: fakeOrch.service as never,
            ensureLeaderThread: (leaderId) =>
              Effect.gen(function* () {
                const l = (yield* leaders.getLeader(leaderId))!;
                return { leader: l, threadId: l.pinnedThreadId ?? `xtwork-leader-${l.id}-p` };
              }) as never,
          });
          const imServiceLayer = Layer.succeed(XtworkIm, {
            approvals: new ImApprovals(),
            leaders,
            leaderMemories,
            mentions,
            orchestrator: fakeOrch.service as never,
            markReplySucceeded: () => {},
            hasReplySucceeded: () => false,
            eventsSince: () => [],
          });
          const authLayer = Layer.succeed(EnvironmentAuth, {
            authenticateHttpRequest: (req: { headers: { authorization?: string } }) => {
              const auth = req.headers.authorization;
              if (auth === "Bearer desktop-token") {
                return Effect.succeed({
                  subject: "desktop-bootstrap",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                } as never);
              }
              return Effect.succeed({
                subject: "remote-client",
                scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
              } as never);
            },
          } as never);

          const appLayer = Layer.mergeAll(
            xtworkImRoute.pipe(
              Layer.provide(imServiceLayer),
              Layer.provide(authLayer),
            ),
            HttpPlatform.layer,
            Etag.layerWeak,
          ).pipe(
            Layer.provideMerge(authLayer),
            Layer.provide(NodeServices.layer),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(appLayer);
          try {
            const callApi = (path: string, method = "GET", body?: unknown, token = "desktop-token") =>
              Effect.tryPromise(() =>
                handler(
                  new Request(`http://localhost/api/xtwork/im/${path}`, {
                    method,
                    headers: {
                      Authorization: `Bearer ${token}`,
                      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
                    },
                    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                  }),
                ).then(async (res) => ({ status: res.status, json: (await res.json()) as Record<string, unknown> })),
              );

            const nonDesktop = yield* callApi("leaders/promote-thread", "POST", { threadId: "thread-idle-1" }, "remote-token");
            expect(nonDesktop.status).toBe(403);

            const runningPromote = yield* callApi("leaders/promote-thread", "POST", { threadId: "thread-running-1" });
            expect(runningPromote.status).toBe(409);

            const archivedPromote = yield* callApi("leaders/promote-thread", "POST", { threadId: "thread-archived-1" });
            expect(archivedPromote.status).toBe(404);

            const imPromote = yield* callApi("leaders/promote-thread", "POST", { threadId: "xtwork-im-grp-2" });
            expect(imPromote.status).toBe(409);

            const promoted = yield* callApi("leaders/promote-thread", "POST", {
              threadId: "thread-idle-1",
              name: "周报领航员",
              role: "每周五汇总进度",
            });
            expect(promoted.status).toBe(200);
            const leaderObj = promoted.json.leader as { id: string; pinnedThreadId: string; awarenessScope: { kind: string } };
            expect(leaderObj.pinnedThreadId).toBe("thread-idle-1");
            expect(leaderObj.awarenessScope.kind).toBe("all_local");
            expect(fakeOrch.shells.get("thread-idle-1")?.title).toBe("周报领航员");

            const duplicatePromote = yield* callApi("leaders/promote-thread", "POST", { threadId: "thread-idle-1" });
            expect(duplicatePromote.status).toBe(409);

            const memCreate = yield* callApi(`leaders/${leaderObj.id}/memories`, "POST", {
              text: "周报按项目分组输出",
              source: "remember_command",
              sourceThreadId: "thread-idle-1",
            });
            expect(memCreate.status).toBe(200);
            const createdEntry = memCreate.json.entry as { id: string; owner: string };
            expect(createdEntry.owner).toBe("user");

            const memPatch = yield* callApi(
              `leaders/${leaderObj.id}/memories/${createdEntry.id}`,
              "PATCH",
              { text: "周报按项目与风险两段输出" },
            );
            expect(memPatch.status).toBe(200);
            expect((memPatch.json.entry as { text: string }).text).toBe("周报按项目与风险两段输出");

            const cards = yield* callApi("threads/thread-idle-1/navigator-cards", "GET");
            expect(cards.status).toBe(200);
            expect((cards.json.memoryReceipts as Array<{ id: string }>).some((r) => r.id === createdEntry.id)).toBe(true);

            const memDelete = yield* callApi(
              `leaders/${leaderObj.id}/memories/${createdEntry.id}`,
              "DELETE",
            );
            expect(memDelete.status).toBe(200);
            expect(memDelete.json.deleted).toBe(true);
          } finally {
            yield* Effect.promise(() => dispose());
          }
        }).pipe(Effect.provide(makeTempSqliteLayer(join(dir, "state.db")))),
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
