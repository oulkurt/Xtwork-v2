import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  isValidArtifactUrl,
  type ArtifactRecord,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import {
  ensureTaskDeliverablesRegistered,
  synthesizeComparisonArtifact,
} from "../xtwork/artifactsEnforcer.ts";
import { makeService, type ArtifactsService } from "../xtwork/artifactsService.ts";
import { imToolAllowed } from "./XtworkImMcp.ts";
import { resolveTaskDoneDeliverables } from "./XtworkLeaderTaskProjection.ts";
import {
  buildWorkThreadPrompt,
  sanitizeDeliverablesInput,
} from "./XtworkLeaderWorkThreads.ts";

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

const bootArtifacts = Effect.fnUntraced(function* (
  dir: string,
  options?: {
    readonly onToolCall?: (
      name: string,
      args: Record<string, unknown>,
    ) => { content: Array<{ type: string; text: string }>; structuredContent?: Record<string, unknown> };
  },
) {
  const home = `${dir}/oa-home`;
  const fake = yield* Effect.acquireRelease(
    Effect.promise(() =>
      startFakeDaemon({
        home,
        host: fakeHostDeclaration,
        ...(options?.onToolCall !== undefined ? { onToolCall: options.onToolCall } : {}),
      }),
    ),
    (daemon) => Effect.promise(() => daemon.close()),
  );
  const service = yield* Effect.acquireRelease(
    makeService({ stateDir: dir, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
    (s) => s.dispose(),
  );
  return { fake, service };
});

const makeArtifactRecord = (overrides?: Partial<ArtifactRecord>): ArtifactRecord => ({
  artifactId: "art_seed1",
  artifactUrl: "open-artifacts://artifact/art_seed1",
  artifactType: "docs",
  title: "已有作品",
  rootPath: "",
  workspaceRoot: "/tmp/ws-task",
  projectId: null,
  threadId: "thread-work-1",
  runId: "run-work-1",
  messageId: null,
  teamChannelId: null,
  teamMessageId: null,
  leaderTaskId: null,
  discussionGroupId: null,
  sourceMode: "native_tool",
  validationStatus: "pending",
  validationSummary: null,
  viewUrl: null,
  thumbnailUrl: null,
  createdAt: 1000,
  updatedAt: 1000,
  ...overrides,
});

describe("sanitizeDeliverablesInput open-artifacts validation", () => {
  it("accepts deliverables with valid artifactUrl and artifactType", () => {
    const result = sanitizeDeliverablesInput([
      {
        path: "report.md",
        title: "竞品分析",
        artifactUrl: "open-artifacts://artifact/art_123",
        artifactType: "docs",
      },
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]?.artifactUrl).toBe("open-artifacts://artifact/art_123");
    expect(result[0]?.artifactType).toBe("docs");
  });

  it("accepts plain deliverables without artifact fields unchanged", () => {
    const result = sanitizeDeliverablesInput([{ path: "report.md", title: "竞品分析" }]);
    expect(result).toEqual([{ path: "report.md", title: "竞品分析" }]);
    expect(result[0]?.artifactUrl).toBeUndefined();
    expect(result[0]?.artifactType).toBeUndefined();
  });

  it("rejects non-open-artifacts URL schemes in artifactUrl", () => {
    const cases = [
      "http://evil.example.com/artifact/art_123",
      "https://evil.example.com/artifact/art_123",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "../secret/artifact",
      "open-artifacts://artifact/",
      "open-artifacts://artifact/has space",
      "open-artifacts://type/docs",
      "open-artifacts://artifact/art_123/extra",
    ];
    for (const artifactUrl of cases) {
      expect(() =>
        sanitizeDeliverablesInput([{ path: "report.md", title: "竞品分析", artifactUrl }]),
      ).toThrow();
    }
  });

  it("rejects non-string artifactUrl values", () => {
    expect(() =>
      sanitizeDeliverablesInput([{ path: "report.md", title: "竞品分析", artifactUrl: 42 }]),
    ).toThrow();
    expect(() =>
      sanitizeDeliverablesInput([{ path: "report.md", title: "竞品分析", artifactUrl: null }]),
    ).toThrow();
  });

  it("rejects unknown artifactType values", () => {
    expect(() =>
      sanitizeDeliverablesInput([
        { path: "report.md", title: "竞品分析", artifactType: "executable" },
      ]),
    ).toThrow();
    expect(() =>
      sanitizeDeliverablesInput([
        { path: "report.md", title: "竞品分析", artifactType: "html" },
      ]),
    ).toThrow();
  });

  it("accepts every builtin artifactType", () => {
    for (const artifactType of OPEN_ARTIFACTS_BUILTIN_TYPES) {
      const result = sanitizeDeliverablesInput([
        { path: "report.md", title: "竞品分析", artifactType },
      ]);
      expect(result[0]?.artifactType).toBe(artifactType);
    }
  });
});

describe("buildWorkThreadPrompt artifact mandates", () => {
  const baseTask = {
    id: "task-prompt-1",
    title: "调研竞品",
    description: "输出对比报告",
  };

  it("write mode mandates artifact production and artifactUrl reporting", () => {
    const prompt = buildWorkThreadPrompt({ ...baseTask, workspaceMode: "write" });
    expect(prompt).toContain("read-write");
    expect(prompt).toContain("Artifact");
    expect(prompt).toContain("artifactUrl");
    expect(prompt).toContain("artifactType");
    expect(prompt).toContain("open-artifacts://artifact/<id>");
    expect(prompt).toContain("docs");
    expect(prompt).toContain("whiteboard");
  });

  it("read mode restricts artifact usage to read-only inspection", () => {
    const prompt = buildWorkThreadPrompt({ ...baseTask, workspaceMode: "read" });
    expect(prompt).toContain("read-only");
    expect(prompt).toContain("create: false");
    expect(prompt).toContain("must not create");
    expect(prompt).toContain("resultSummary");
    expect(prompt).not.toContain("artifactUrl (open-artifacts://artifact/<id>) and artifactType inside");
  });
});

describe("read_only_work_thread artifact tool gating", () => {
  it("allows artifact tools and own-task reporting for read-only work threads", () => {
    for (const tool of ["Artifact", "ArtifactData", "ArtifactComments"]) {
      expect(imToolAllowed("thr-ro", tool, false, false, true, "read_only_work_thread")).toBe(true);
      expect(imToolAllowed("thr-ro", tool, true, false, true, "read_only_work_thread")).toBe(true);
    }
    expect(imToolAllowed("thr-ro", "navigator__task_update", false, false, true, "read_only_work_thread")).toBe(true);
    expect(imToolAllowed("thr-ro", "navigator__task_status", false, false, true, "read_only_work_thread")).toBe(true);
  });

  it("rejects delegation, team and dispatch tools for read-only work threads", () => {
    expect(imToolAllowed("thr-ro", "delegate_task", false, false, true, "read_only_work_thread")).toBe(false);
    expect(imToolAllowed("thr-ro", "navigator__task_dispatch", false, false, true, "read_only_work_thread")).toBe(false);
    expect(imToolAllowed("thr-ro", "team__channels_list", false, false, true, "read_only_work_thread")).toBe(false);
    expect(imToolAllowed("thr-ro", "team__send", false, false, true, "read_only_work_thread")).toBe(false);
    expect(imToolAllowed("thr-ro", "thread_launch", false, false, true, "read_only_work_thread")).toBe(false);
  });

  it("hides internal artifact hooks from listings but keeps them invocable for work threads", () => {
    for (const internal of ["artifact__native_policy", "artifact__report_writes"]) {
      expect(imToolAllowed("thr-work", internal, true, false, true, "work_thread")).toBe(false);
      expect(imToolAllowed("thr-work", internal, false, false, true, "work_thread")).toBe(true);
      expect(imToolAllowed("thr-ro", internal, true, false, true, "read_only_work_thread")).toBe(false);
    }
  });
});

it.layer(NodeServices.layer)("Xtwork leader artifact registration", (it) => {
  it.effect("ensureTaskDeliverablesRegistered preserves native artifactUrl, stamps leaderTaskId and wraps nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-leader-art-native-" });
      const { service } = yield* bootArtifacts(dir);
      const seeded = makeArtifactRecord({
        artifactId: "art_native1",
        artifactUrl: "open-artifacts://artifact/art_native1",
      });
      yield* service.recordArtifact(seeded);

      const result = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-native-1",
        taskTitle: "竞品分析",
        threadId: "thread-work-1",
        runId: "run-work-1",
        workspace: dir,
        deliverables: [
          {
            path: "report.md",
            title: "竞品分析",
            artifactUrl: "open-artifacts://artifact/art_native1",
            artifactType: "docs",
          },
        ],
      });

      expect(result.autoWrappedCount).toBe(0);
      expect(result.deliverables).toHaveLength(1);
      expect(result.deliverables[0]?.artifactUrl).toBe("open-artifacts://artifact/art_native1");
      expect(result.deliverables[0]?.artifactType).toBe("docs");

      const stored = yield* service.getArtifact("art_native1");
      expect(stored?.leaderTaskId).toBe("task-native-1");
    }).pipe(Effect.scoped),
  );

  it.effect("ensureTaskDeliverablesRegistered auto-wraps plain text deliverables into valid docs artifacts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-leader-art-wrap-" });
      let publishCounter = 0;
      const { service } = yield* bootArtifacts(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            publishCounter += 1;
            const id = `art_wrap${publishCounter}`;
            return {
              content: [{ type: "text", text: "published" }],
              structuredContent: { url: `open-artifacts://artifact/${id}`, id },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const result = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-wrap-1",
        taskTitle: "缓存方案调研",
        threadId: "thread-work-2",
        runId: "run-work-2",
        workspace: dir,
        summary: "结论：Redis 方案在吞吐与运维成本上优于内存 LRU。",
        deliverables: [],
      });

      expect(result.autoWrappedCount).toBeGreaterThanOrEqual(1);
      expect(result.deliverables).toHaveLength(1);
      const wrapped = result.deliverables[0];
      expect(wrapped?.artifactType).toBe("docs");
      expect(wrapped?.artifactUrl !== undefined && isValidArtifactUrl(wrapped.artifactUrl)).toBe(true);

      expect(result.artifacts.length).toBeGreaterThanOrEqual(1);
      const artifact = result.artifacts[0];
      expect(artifact?.artifactType).toBe("docs");
      expect(artifact?.leaderTaskId).toBe("task-wrap-1");
      expect(artifact && isValidArtifactUrl(artifact.artifactUrl)).toBe(true);

      if (artifact) {
        const stored = yield* service.getArtifact(artifact.artifactId);
        expect(stored?.leaderTaskId).toBe("task-wrap-1");
      }
    }).pipe(Effect.scoped),
  );

  it.effect("read-only sessions propagate may flags, allow read actions and reject writes with 403", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-leader-art-ro-" });
      const { fake, service } = yield* bootArtifacts(dir);

      yield* service.attachSession({
        threadId: "thread-ro-task",
        workspace: dir,
        readOnly: true,
      });

      const entry = [...fake.sessions.values()].find(
        (session) => session.session === "thread-ro-task",
      );
      expect(entry?.may).toEqual({ create: false, modify: false, remove: false });

      const caller = { threadId: "thread-ro-task", workspace: dir };
      const listResult = yield* service.callTool("Artifact", { action: "list" }, caller);
      expect(listResult.isError).not.toBe(true);

      const publishFailure = yield* service
        .callTool("Artifact", { action: "publish", type_url: "open-artifacts://type/docs", title: "x" }, caller)
        .pipe(Effect.flip);
      expect(publishFailure.status).toBe(403);
      expect(publishFailure.code).toBe("ARTIFACTS_READ_ONLY");

      const dataWriteFailure = yield* service
        .callTool("ArtifactData", { action: "set", url: "open-artifacts://artifact/art_x" }, caller)
        .pipe(Effect.flip);
      expect(dataWriteFailure.status).toBe(403);
      expect(dataWriteFailure.code).toBe("ARTIFACTS_READ_ONLY");

      const commentWriteFailure = yield* service
        .callTool("ArtifactComments", { action: "add", url: "open-artifacts://artifact/art_x" }, caller)
        .pipe(Effect.flip);
      expect(commentWriteFailure.status).toBe(403);
    }).pipe(Effect.scoped),
  );

  it.effect("synthesizeComparisonArtifact merges model outputs into a docs artifact bound to the discussion group", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-leader-art-synth-" });
      let publishCounter = 0;
      const importedContents: string[] = [];
      const { service } = yield* bootArtifacts(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            publishCounter += 1;
            const id = `art_synth${publishCounter}`;
            return {
              content: [{ type: "text", text: "published" }],
              structuredContent: { url: `open-artifacts://artifact/${id}`, id },
            };
          }
          if (name === "Artifact" && args.action === "call" && args.name === "import") {
            const callArgs = args.args as { content?: unknown } | undefined;
            if (typeof callArgs?.content === "string") {
              importedContents.push(callArgs.content);
            }
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const result = yield* synthesizeComparisonArtifact(service, {
        threadId: "thread-origin-1",
        workspace: dir,
        projectId: null,
        title: "缓存层设计 · 多模型对比",
        prompt: "为高并发读场景设计缓存层",
        discussionGroupId: "multi-model-test-1",
        items: [
          { label: "GPT · gpt-x", threadId: "thread-fan-1", model: "gpt-x", text: "使用 Redis 集中式缓存。" },
          { label: "Claude · claude-y", threadId: "thread-fan-2", model: "claude-y", text: "使用进程内 LRU 加失效广播。" },
        ],
      });

      expect(result.artifact.artifactType).toBe("docs");
      expect(result.artifact.discussionGroupId).toBe("multi-model-test-1");
      expect(isValidArtifactUrl(result.artifact.artifactUrl)).toBe(true);
      expect(result.artifact.title).toBe("缓存层设计 · 多模型对比");

      const groupArtifacts = yield* service.listArtifacts({ discussionGroupId: "multi-model-test-1" });
      expect(groupArtifacts.some((entry) => entry.artifactId === result.artifact.artifactId)).toBe(true);

      expect(importedContents).toHaveLength(1);
      const merged = importedContents[0] ?? "";
      expect(merged).toContain("Redis 集中式缓存");
      expect(merged).toContain("进程内 LRU");
      expect(merged).toContain("GPT · gpt-x");
      expect(merged).toContain("Claude · claude-y");
    }).pipe(Effect.scoped),
  );

  it.effect("resolveTaskDoneDeliverables enriches empty deliverables through the auto-wrap path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-leader-art-helper-" });
      let publishCounter = 0;
      const { service } = yield* bootArtifacts(dir, {
        onToolCall: (name, args) => {
          if (name === "Artifact" && args.action === "publish") {
            publishCounter += 1;
            const id = `art_helper${publishCounter}`;
            return {
              content: [{ type: "text", text: "published" }],
              structuredContent: { url: `open-artifacts://artifact/${id}`, id },
            };
          }
          return { content: [{ type: "text", text: "ok" }] };
        },
      });

      const resolved = yield* resolveTaskDoneDeliverables(service, {
        taskId: "task-helper-1",
        taskTitle: "缓存方案调研",
        threadId: "thread-work-9",
        runId: "run-work-9",
        workspace: dir,
        summary: "结论摘要文本。",
        deliverables: [],
      });

      expect(resolved).not.toBeNull();
      expect(resolved?.autoWrappedCount).toBeGreaterThanOrEqual(1);
      expect(resolved?.deliverables).toHaveLength(1);
      const enriched = resolved?.deliverables[0];
      expect(enriched?.artifactType).toBe("docs");
      expect(enriched?.artifactUrl !== undefined && isValidArtifactUrl(enriched.artifactUrl)).toBe(true);
    }).pipe(Effect.scoped),
  );
});
