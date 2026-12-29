import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { OPEN_ARTIFACTS_BUILTIN_TYPES } from "@t3tools/shared/xtworkArtifacts";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import {
  classifyTurnOutput,
  evaluateWritePolicy,
  finalizeTurnWithEnforcer,
  isInsideRegisteredArtifactRoot,
} from "./artifactsEnforcer.ts";
import { makeService, type ArtifactsService } from "./artifactsService.ts";
import { validateArtifactStorageRootPath } from "./artifactsStorage.ts";

function resolveSeed(fallback: number): number {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildStructuredMarkdown(options: {
  readonly headingCount: number;
  readonly fillerRepeat: number;
  readonly includeTable: boolean;
  readonly includeMermaid: boolean;
  readonly headingLevel: number;
}): string {
  const hashes = "#".repeat(Math.min(Math.max(options.headingLevel, 1), 6));
  const parts: string[] = ["# 主题\n"];
  for (let index = 0; index < options.headingCount; index += 1) {
    parts.push(`${hashes} 小节 ${index}\n\n${"填充内容".repeat(options.fillerRepeat)}\n`);
  }
  if (options.includeTable) {
    parts.push("\n| 列一 | 列二 |\n| --- | --- |\n| a | b |\n| c | d |\n");
  }
  if (options.includeMermaid) {
    parts.push("\n```mermaid\ngraph TD\n  A --> B\n```\n");
  }
  return parts.join("\n");
}

const intArbitrary = Arbitrary.schema(Schema.Int);

const structuredCaseArbitrary = intArbitrary.pipe(
  Arbitrary.map((n) => {
    const headingCount = 2 + (Math.abs(n) % 4);
    const fillerRepeat = 30 + (Math.abs(n >> 4) % 300);
    const includeTable = (n & 1) === 1;
    const includeMermaid = (n & 2) === 2;
    const headingLevel = 2 + (Math.abs(n >> 6) % 2);
    return {
      text: buildStructuredMarkdown({ headingCount, fillerRepeat, includeTable, includeMermaid, headingLevel }),
      headingCount,
      fillerRepeat,
      includeTable,
    };
  }),
);

const strictCaseArbitrary = intArbitrary.pipe(
  Arbitrary.map((n) => {
    const fillerRepeat = 15 + (Math.abs(n) % 60);
    const useBullets = (n & 1) === 1;
    const bullets = useBullets ? Array.from({ length: 5 + (Math.abs(n) % 4) }, (_, i) => `- 项目 ${i}`).join("\n") : "";
    const heading = useBullets ? "" : "# 单标题\n\n";
    const text = `${heading}${bullets}\n\n${"严格模式填充".repeat(fillerRepeat)}`;
    return { text, fillerRepeat };
  }),
);

const shortAnswerArbitrary = intArbitrary.pipe(
  Arbitrary.map((n) => {
    const templates = [
      "你好，今天怎么样？",
      "收到。",
      "已运行 go test，全部通过。",
      "好的，明白了。",
      "这个结果是对的。",
      "没问题，继续。",
    ];
    return { text: templates[Math.abs(n) % templates.length] ?? "收到。" };
  }),
);

const sourceFileListArbitrary = intArbitrary.pipe(
  Arbitrary.map((n) => {
    const extensions = ["ts", "tsx", "js", "go", "py", "rs", "json", "yaml", "css", "sh"];
    const count = 1 + (Math.abs(n) % 4);
    const files: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const ext = extensions[Math.abs(n >> (index + 1)) % extensions.length] ?? "ts";
      files.push(`/proj/src/module-${index}/file-${index}.${ext}`);
    }
    return { files };
  }),
);

const maliciousPathArbitrary = intArbitrary.pipe(
  Arbitrary.map((n) => {
    const candidates = [
      "/data/../etc/passwd",
      "/../escape",
      "C:\\data\\..\\Windows",
      "/data/ab\0c",
      "relative/path",
      "./outputs/x",
      "D:\\",
      "/",
      "C:\\Windows\\system32",
      "/etc/artifacts",
      "/usr/local/x",
      "/System/Library/x",
      "~/artifacts",
      "\\\\",
      "\\\\server\\share\\artifacts",
      "//server/share/artifacts",
      "\\\\?\\UNC\\server\\share\\artifacts",
      "\\\\?\\unc\\SERVER\\Share",
      "\\\\.\\pipe\\artifacts",
      "\\/server/share",
      "/\\server\\share",
    ];
    return { path: candidates[Math.abs(n) % candidates.length] ?? "/" };
  }),
);

describe("artifactsEnforcer classifier properties", () => {
  it.prop(
    "structured markdown above the balanced threshold always requires an artifact",
    { input: structuredCaseArbitrary },
    ({ input }) => {
      if (input.text.length < 1200) return;
      const result = classifyTurnOutput({ text: input.text, mode: "balanced" });
      expect(result.requiresArtifact).toBe(true);
      expect(result.suggestedType).toBe("docs");
    },
    { arbitrary: { runs: 40, seed: "xtwork-artifacts-classify-balanced" } },
  );

  it.prop(
    "strict mode converges single-heading or bullet-heavy structured output above 400 chars",
    { input: strictCaseArbitrary },
    ({ input }) => {
      if (input.text.length < 400) return;
      const result = classifyTurnOutput({ text: input.text, mode: "strict" });
      expect(result.requiresArtifact).toBe(true);
      expect(result.suggestedType).toBe("docs");
    },
    { arbitrary: { runs: 40, seed: "xtwork-artifacts-classify-strict" } },
  );

  it.prop(
    "short Q&A is never classified as requiring an artifact",
    { input: shortAnswerArbitrary },
    ({ input }) => {
      for (const mode of ["balanced", "strict"] as const) {
        const result = classifyTurnOutput({ text: input.text, mode });
        expect(result.requiresArtifact).toBe(false);
      }
    },
    { arbitrary: { runs: 20, seed: "xtwork-artifacts-classify-short" } },
  );

  it.prop(
    "pure source-code edits never trigger auto-wrap",
    { input: sourceFileListArbitrary },
    ({ input }) => {
      for (const mode of ["balanced", "strict"] as const) {
        const result = classifyTurnOutput({
          text: "已完成修改。",
          mode,
          writtenFiles: input.files,
          isGitSourceOnly: true,
        });
        expect(result.requiresArtifact).toBe(false);
      }
    },
    { arbitrary: { runs: 30, seed: "xtwork-artifacts-classify-source" } },
  );

  it.prop(
    "existing artifacts always short-circuit the classifier",
    { input: structuredCaseArbitrary },
    ({ input }) => {
      const result = classifyTurnOutput({
        text: input.text,
        mode: "strict",
        existingArtifactsCount: 1,
        isDiscussionSummary: true,
      });
      expect(result.requiresArtifact).toBe(false);
      expect(result.reason).toBe("already_produced_native_artifact");
    },
    { arbitrary: { runs: 20, seed: "xtwork-artifacts-classify-existing" } },
  );

  it.prop(
    "malicious paths are always rejected by storage root validation",
    { input: maliciousPathArbitrary },
    ({ input }) => {
      for (const platform of ["darwin", "linux", "win32"] as const) {
        const result = validateArtifactStorageRootPath(input.path, {
          platform,
          realpathSync: () => {
            throw new Error("missing");
          },
        });
        expect(result).toBeNull();
      }
    },
    { arbitrary: { runs: 40, seed: "xtwork-artifacts-validate-malicious" } },
  );

  it.prop(
    "symlink escapes into system directories are always rejected",
    { input: intArbitrary },
    ({ input }) => {
      const depth = 1 + (Math.abs(input) % 4);
      const suffix = Array.from({ length: depth }, (_, i) => `sub${i}`).join("/");
      const candidate = `/data/link/${suffix}`;
      const realpathSync = (target: string): string => {
        if (target === "/data/link") return "/etc/escaped";
        if (target === "/data") return "/data";
        throw new Error("missing");
      };
      for (const platform of ["darwin", "linux", "win32"] as const) {
        expect(validateArtifactStorageRootPath(candidate, { platform, realpathSync })).toBeNull();
      }
    },
    { arbitrary: { runs: 30, seed: "xtwork-artifacts-validate-symlink" } },
  );

  it("honest roots inside registered artifact roots are allowed even in strict mode", () => {
    expect(isInsideRegisteredArtifactRoot("/root/art/doc/x.json", ["/root/art"])).toBe(true);
    expect(isInsideRegisteredArtifactRoot("D:\\art\\doc\\x.json", ["D:/art"])).toBe(true);
    expect(isInsideRegisteredArtifactRoot("/root/artistic/x.md", ["/root/art"])).toBe(false);
    expect(
      evaluateWritePolicy({
        toolName: "write",
        filePath: "/root/art/outputs/report.md",
        mode: "strict",
        registeredArtifactRoots: ["/root/art"],
      }).allowed,
    ).toBe(true);
  });

  it("strict mode blocks raw deliverable writes outside artifact roots and nowhere else", () => {
    const blockedTargets = [
      "/proj/outputs/report.md",
      "/proj/outputs/deck.pptx",
      "/proj/outputs/data.xlsx",
      "/proj/outputs/page.html",
      "/proj/demo.deck.html",
      "/proj/quarterly-report.html",
      "/proj/ops-dashboard.html",
    ];
    for (const target of blockedTargets) {
      const verdict = evaluateWritePolicy({
        toolName: "write",
        filePath: target,
        mode: "strict",
        registeredArtifactRoots: [],
      });
      expect(verdict.allowed).toBe(false);
      expect(verdict.reason).toContain("Artifact {action:'publish'");
    }
    const allowedTargets = [
      "/proj/outputs/code.ts",
      "/proj/src/report.html.md.ts",
      "/proj/README.md",
      "/proj/docs/guide.md",
    ];
    for (const target of allowedTargets) {
      expect(
        evaluateWritePolicy({
          toolName: "write",
          filePath: target,
          mode: "strict",
          registeredArtifactRoots: [],
        }).allowed,
      ).toBe(true);
    }
    for (const target of blockedTargets) {
      expect(
        evaluateWritePolicy({
          toolName: "write",
          filePath: target,
          mode: "balanced",
          registeredArtifactRoots: [],
        }).allowed,
      ).toBe(true);
      expect(
        evaluateWritePolicy({
          toolName: "bash",
          filePath: target,
          mode: "strict",
          registeredArtifactRoots: [],
        }).allowed,
      ).toBe(true);
    }
  });
});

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

it.layer(NodeServices.layer)("artifactsEnforcer daemon convergence properties", (it) => {
  const bootHarness = Effect.fnUntraced(function* (
    dir: string,
    options?: { readonly checkBehavior?: "pass" | "fail" },
  ) {
    const home = `${dir}/oa-home`;
    let publishCounter = 0;
    const checkBehavior = options?.checkBehavior ?? "pass";
    const fake = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startFakeDaemon({
          home,
          host: fakeHostDeclaration,
          onToolCall: (name, args) => {
            if (name === "Artifact" && args.action === "publish") {
              publishCounter += 1;
              const id = `art_prop${publishCounter}`;
              return {
                content: [{ type: "text", text: "published" }],
                structuredContent: { url: `open-artifacts://artifact/${id}`, id },
              };
            }
            if (name === "Artifact" && args.action === "adopt") {
              publishCounter += 1;
              const id = `art_adopt${publishCounter}`;
              return {
                content: [{ type: "text", text: "adopted" }],
                structuredContent: { url: `open-artifacts://artifact/${id}`, id },
              };
            }
            if (name === "Artifact" && args.action === "call" && args.name === "check") {
              return checkBehavior === "fail"
                ? { content: [{ type: "text", text: "check failed: layout overflow on slide 2" }] }
                : { content: [{ type: "text", text: "check passed" }] };
            }
            return { content: [{ type: "text", text: "ok" }] };
          },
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

  it.effect("random structured markdown always converges to a valid artifact under the authorized root", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-prop-conv-" });
      const { service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-prop", workspace: dir });

      const rng = mulberry32(resolveSeed(0xbea71));
      const status = yield* service.getSettingsStatus({ workspaceRoot: dir });
      const authorizedRoot = status.effectiveRoot;

      for (let iteration = 0; iteration < 24; iteration += 1) {
        const headingCount = 2 + Math.floor(rng() * 4);
        const fillerRepeat = 30 + Math.floor(rng() * 260);
        const includeTable = rng() < 0.5;
        const includeMermaid = rng() < 0.3;
        const text = buildStructuredMarkdown({
          headingCount,
          fillerRepeat,
          includeTable,
          includeMermaid,
          headingLevel: rng() < 0.5 ? 2 : 3,
        });
        if (text.length < 1200) continue;
        const result = yield* finalizeTurnWithEnforcer(service, {
          threadId: "thread-prop",
          workspace: dir,
          runId: `run-conv-${iteration}`,
          text,
          isDiscussionSummary: rng() < 0.3,
        });
        expect(result.autoWrapped).toBe(true);
        expect(result.artifactsCreated).toHaveLength(1);
        const artifact = result.artifactsCreated[0];
        expect(artifact).toBeDefined();
        if (artifact === undefined) continue;
        expect(/^open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+$/u.test(artifact.artifactUrl)).toBe(true);
        expect(artifact.rootPath.startsWith(authorizedRoot)).toBe(true);
        expect(artifact.sourceMode).toBe("auto_wrapped");
        expect(artifact.threadId).toBe("thread-prop");

        const secondPass = yield* finalizeTurnWithEnforcer(service, {
          threadId: "thread-prop",
          workspace: dir,
          runId: `run-conv-${iteration}`,
          text,
        });
        expect(secondPass.autoWrapped).toBe(false);
        const forRun = yield* service.listArtifacts({ threadId: "thread-prop", runId: `run-conv-${iteration}` });
        expect(forRun.length).toBeGreaterThanOrEqual(1);
        expect(new Set(forRun.map((entry) => entry.artifactId)).size).toBe(forRun.length);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("short answers and pure source edits never produce artifacts end-to-end", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-prop-exempt-" });
      const { fake, service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-exempt", workspace: dir });

      const rng = mulberry32(resolveSeed(0x5eed2));
      const shortTexts = [
        "你好",
        "收到，谢谢。",
        "已运行 go test ./... 全部通过。",
        "这个问题的答案是 42。",
        "没问题！",
      ];
      const sourceExts = ["ts", "tsx", "go", "py", "rs", "json", "sh", "css"];

      for (let iteration = 0; iteration < 16; iteration += 1) {
        const useShortText = rng() < 0.5;
        const text = useShortText
          ? shortTexts[Math.floor(rng() * shortTexts.length)] ?? "收到"
          : "已完成全部修改，测试通过。";
        const files = useShortText
          ? []
          : [`/proj/src/a-${iteration}.${sourceExts[Math.floor(rng() * sourceExts.length)]}`];
        const result = yield* finalizeTurnWithEnforcer(service, {
          threadId: "thread-exempt",
          workspace: dir,
          runId: `run-exempt-${iteration}`,
          text,
          writtenFiles: files,
          isGitSourceOnly: true,
        });
        expect(result.autoWrapped).toBe(false);
        expect(result.artifactsCreated).toHaveLength(0);
      }

      const toolCalls = fake.calls.filter((call) => call.method === "tools.call");
      expect(toolCalls).toHaveLength(0);
      const allArtifacts = yield* service.listArtifacts({ threadId: "thread-exempt" });
      expect(allArtifacts).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("bounded repair guard never exceeds one repair request per turn and stops after attempt 1", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-prop-repair-" });
      const { service } = yield* bootHarness(dir, { checkBehavior: "fail" });
      yield* service.attachSession({ threadId: "thread-repair", workspace: dir });

      const now = 1_000_000;
      const seedRecord = (id: string): Parameters<ArtifactsService["recordArtifact"]>[0] => ({
        artifactId: id,
        artifactUrl: `open-artifacts://artifact/${id}`,
        artifactType: "slides",
        title: "汇报",
        rootPath: `${dir}/.xtwork/artifacts/x`,
        workspaceRoot: dir,
        projectId: null,
        threadId: "thread-repair",
        runId: "run-repair-1",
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
        createdAt: now,
        updatedAt: now,
      });
      yield* service.recordArtifact(seedRecord("art_rep1"));
      yield* service.recordArtifact(seedRecord("art_rep2"));

      let repairCalls = 0;
      const requestRepair = () => {
        repairCalls += 1;
      };

      const first = yield* finalizeTurnWithEnforcer(service, {
        threadId: "thread-repair",
        workspace: dir,
        runId: "run-repair-1",
        text: "done",
        repairAttempt: 0,
        requestRepair,
      });
      expect(first.repairRequested).toBe(true);
      expect(repairCalls).toBe(1);
      expect(first.validations.length).toBe(2);
      expect(first.validations.every((entry) => entry.status === "failed")).toBe(true);

      const recorded = yield* service.getArtifact("art_rep1");
      expect(recorded?.validationStatus).toBe("failed");

      for (let iteration = 0; iteration < 5; iteration += 1) {
        const followUp = yield* finalizeTurnWithEnforcer(service, {
          threadId: "thread-repair",
          workspace: dir,
          runId: "run-repair-1",
          text: "done",
          repairAttempt: 1,
          requestRepair,
        });
        expect(followUp.repairRequested).toBe(false);
      }
      expect(repairCalls).toBe(1);
    }).pipe(Effect.scoped),
  );

  it.effect("raw deliverable files are adopted with auto_adopted provenance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-prop-adopt-" });
      const { service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-adopt", workspace: dir });

      const result = yield* finalizeTurnWithEnforcer(service, {
        threadId: "thread-adopt",
        workspace: dir,
        runId: "run-adopt-1",
        text: "已生成报告文件。",
        writtenFiles: [`${dir}/outputs/report.md`],
      });
      expect(result.classification.requiresArtifact).toBe(true);
      expect(result.autoWrapped).toBe(true);
      const artifact = result.artifactsCreated[0];
      expect(artifact).toBeDefined();
      expect(artifact?.sourceMode).toBe("auto_adopted");
      expect(/^open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+$/u.test(artifact?.artifactUrl ?? "")).toBe(true);
    }).pipe(Effect.scoped),
  );
});
