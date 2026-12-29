// @effect-diagnostics globalDateInEffect:off
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  MAX_ARTIFACT_REPAIR_TURNS,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  parseArtifactValidationReport,
  type ArtifactRecord,
} from "@t3tools/shared/xtworkArtifacts";
import * as Arbitrary from "effect/Arbitrary";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { startFakeDaemon } from "../vendor/open-artifacts/testing.mjs";
import {
  classifyTurnOutput,
  enforceTeamTurnOutput,
  ensureTaskDeliverablesRegistered,
  evaluateWritePolicy,
  finalizeTurnWithEnforcer,
  isInsideRegisteredArtifactRoot,
  resolveContainedWorkspaceFile,
  scanWorkspaceStrayDeliverables,
  synthesizeComparisonArtifact,
  triggerBoundedArtifactRepair,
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
      "/proj/outputs/data.csv",
      "/proj/outputs/logo.svg",
      "/proj/outputs/page.html",
      "/proj/report.pptx",
      "/proj/report.docx",
      "/proj/report.xlsx",
      "/proj/page.htm",
      "/proj/demo.deck.html",
      "/proj/quarterly-report.html",
      "/proj/ops-dashboard.html",
    ];
    for (const target of blockedTargets) {
      for (const toolName of ["write", "edit", "multi_edit", "create_file", "write_file", "notebook_edit"]) {
        const verdict = evaluateWritePolicy({
          toolName,
          filePath: target,
          mode: "strict",
          registeredArtifactRoots: [],
        });
        expect(verdict.allowed).toBe(false);
        expect(verdict.reason).toContain("Artifact {action:'publish'");
      }
    }
    const allowedTargets = [
      "/proj/outputs/code.ts",
      "/proj/src/report.html.md.ts",
      "/proj/src/app.tsx",
      "/proj/server/main.go",
      "/proj/script.py",
      "/proj/package.json",
      "/proj/fix.patch",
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

  it.prop(
    "strict mode always blocks every raw deliverable extension outside registered artifact roots",
    { input: intArbitrary },
    ({ input }) => {
      const exts = [".html", ".htm", ".csv", ".svg", ".pptx", ".docx", ".xlsx"] as const;
      const ext = exts[Math.abs(input) % exts.length] ?? ".html";
      const useOutputs = (input & 1) === 1;
      const target = useOutputs ? `/proj/outputs/deliverable-${Math.abs(input)}${ext}` : `/proj/deliverable-${Math.abs(input)}${ext}`;
      const verdict = evaluateWritePolicy({
        toolName: "write",
        filePath: target,
        mode: "strict",
        registeredArtifactRoots: ["/proj/.xtwork/artifacts/other"],
      });
      expect(verdict.allowed).toBe(false);
    },
    { arbitrary: { runs: 40, seed: "xtwork-artifacts-strict-deliverables" } },
  );

  it.prop(
    "scanWorkspaceStrayDeliverables and resolveContainedWorkspaceFile always reject paths escaping workspace",
    { input: intArbitrary },
    ({ input }) => {
      const escapes = [
        "/etc/report.html",
        "/etc/passwd",
        "../outside.html",
        "../../outputs/report.md",
        "/workspace/project-evil/report.html",
        "\\\\server\\share\\report.html",
        "//server/share/report.html",
        "\\\\?\\C:\\report.html",
        "\\\\.\\pipe\\report.html",
        "/workspace/project/sub/../../outside.csv",
      ];
      const candidate = escapes[Math.abs(input) % escapes.length] ?? "/etc/report.html";
      expect(resolveContainedWorkspaceFile("/workspace/project", candidate)).toBeNull();
      expect(
        scanWorkspaceStrayDeliverables({
          workspaceRoot: "/workspace/project",
          registeredArtifactRoots: [],
          candidateFiles: [candidate],
        }),
      ).toEqual([]);
    },
    { arbitrary: { runs: 40, seed: "xtwork-artifacts-containment-escape" } },
  );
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

  it.effect("scanWorkspaceStrayDeliverables finds stray deliverables and skips sources, registered roots and deep paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-scan-" });
      yield* fs.makeDirectory(`${dir}/outputs`, { recursive: true });
      yield* fs.writeFileString(`${dir}/outputs/summary.md`, "# 总结\n正文");
      yield* fs.writeFileString(`${dir}/stray.html`, "<html><body>x</body></html>");
      yield* fs.writeFileString(`${dir}/stray.csv`, "a,b\n1,2");
      yield* fs.writeFileString(`${dir}/code.ts`, "export const x = 1;");
      yield* fs.writeFileString(`${dir}/README.md`, "# readme");
      yield* fs.makeDirectory(`${dir}/node_modules/pkg`, { recursive: true });
      yield* fs.writeFileString(`${dir}/node_modules/pkg/inner.html`, "<html/>");
      yield* fs.makeDirectory(`${dir}/.xtwork/artifacts/reg`, { recursive: true });
      yield* fs.writeFileString(`${dir}/.xtwork/artifacts/reg/inner.csv`, "x,y");
      yield* fs.makeDirectory(`${dir}/deep/a/b/c`, { recursive: true });
      yield* fs.writeFileString(`${dir}/deep/a/b/c/too-deep.html`, "<html/>");

      const found = scanWorkspaceStrayDeliverables({
        workspaceRoot: dir,
        registeredArtifactRoots: [`${dir}/.xtwork/artifacts/reg`],
      });
      expect(found).toContain(`${dir}/outputs/summary.md`);
      expect(found).toContain(`${dir}/stray.html`);
      expect(found).toContain(`${dir}/stray.csv`);
      expect(found).not.toContain(`${dir}/code.ts`);
      expect(found).not.toContain(`${dir}/README.md`);
      expect(found).not.toContain(`${dir}/node_modules/pkg/inner.html`);
      expect(found).not.toContain(`${dir}/.xtwork/artifacts/reg/inner.csv`);
      expect(found).not.toContain(`${dir}/deep/a/b/c/too-deep.html`);

      const candidateFiltered = scanWorkspaceStrayDeliverables({
        workspaceRoot: dir,
        registeredArtifactRoots: [`${dir}/.xtwork/artifacts/reg`],
        candidateFiles: [
          `${dir}/outputs/summary.md`,
          `${dir}/code.ts`,
          `${dir}/.xtwork/artifacts/reg/inner.csv`,
        ],
      });
      expect(candidateFiltered).toEqual([`${dir}/outputs/summary.md`]);

      const sinceFiltered = scanWorkspaceStrayDeliverables({
        workspaceRoot: dir,
        registeredArtifactRoots: [],
        sinceMs: Date.now() + 60_000,
      });
      expect(sinceFiltered).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("external-provider stray deliverables are auto-adopted after the turn while source files are ignored", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-ext-adopt-" });
      const { service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-ext", workspace: dir });
      yield* fs.makeDirectory(`${dir}/outputs`, { recursive: true });
      yield* fs.writeFileString(`${dir}/outputs/analysis.md`, "# 外部分析报告\n\n结论正文。");
      yield* fs.writeFileString(`${dir}/index.ts`, "export const a = 1;");

      const result = yield* finalizeTurnWithEnforcer(service, {
        threadId: "thread-ext",
        workspace: dir,
        runId: "run-ext-1",
        text: "",
        scanStrayFiles: true,
      });
      expect(result.autoWrapped).toBe(true);
      expect(result.artifactsCreated).toHaveLength(1);
      const artifact = result.artifactsCreated[0];
      expect(artifact?.sourceMode).toBe("auto_adopted");
      expect(artifact?.artifactType).toBe("docs");
      expect(/^open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+$/u.test(artifact?.artifactUrl ?? "")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("stray adoption falls back to publish+import when the daemon cannot adopt a loose file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-adopt-fallback-" });
      const home = `${dir}/oa-home`;
      let publishCounter = 0;
      let importCalls = 0;
      const fake = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startFakeDaemon({
            home,
            host: fakeHostDeclaration,
            onToolCall: (name, args) => {
              if (name === "Artifact" && args.action === "adopt") {
                return { isError: true, content: [{ type: "text", text: "not an artifact folder" }] };
              }
              if (name === "Artifact" && args.action === "publish") {
                publishCounter += 1;
                const id = `art_fb${publishCounter}`;
                return {
                  content: [{ type: "text", text: "published" }],
                  structuredContent: { url: `open-artifacts://artifact/${id}`, id },
                };
              }
              if (name === "Artifact" && args.action === "call" && args.name === "import") {
                importCalls += 1;
                return { content: [{ type: "text", text: "imported" }] };
              }
              return { content: [{ type: "text", text: "ok" }] };
            },
          }),
        ),
        (daemon) => Effect.promise(() => daemon.close()),
      );
      void fake;
      const service = yield* Effect.acquireRelease(
        makeService({ stateDir: dir, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
        (s) => s.dispose(),
      );
      yield* service.attachSession({ threadId: "thread-fb", workspace: dir });
      yield* fs.writeFileString(`${dir}/dashboard.html`, "<html><body>dash</body></html>");

      const result = yield* finalizeTurnWithEnforcer(service, {
        threadId: "thread-fb",
        workspace: dir,
        runId: "run-fb-1",
        text: "",
        scanStrayFiles: true,
      });
      expect(result.autoWrapped).toBe(true);
      expect(result.artifactsCreated).toHaveLength(1);
      expect(result.artifactsCreated[0]?.sourceMode).toBe("auto_adopted");
      expect(result.artifactsCreated[0]?.artifactType).toBe("page");
      expect(importCalls).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.scoped),
  );

  it.effect("post-turn check persists a structured validation report JSON with diagnostics", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-check-report-" });
      const { service } = yield* bootHarness(dir, { checkBehavior: "fail" });
      yield* service.attachSession({ threadId: "thread-report", workspace: dir });

      const seedRecord: Parameters<ArtifactsService["recordArtifact"]>[0] = {
        artifactId: "art_chk1",
        artifactUrl: "open-artifacts://artifact/art_chk1",
        artifactType: "slides",
        title: "汇报",
        rootPath: `${dir}/.xtwork/artifacts/x`,
        workspaceRoot: dir,
        projectId: null,
        threadId: "thread-report",
        runId: "run-report-1",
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
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      yield* service.recordArtifact(seedRecord);

      yield* finalizeTurnWithEnforcer(service, {
        threadId: "thread-report",
        workspace: dir,
        runId: "run-report-1",
        text: "done",
        repairAttempt: 1,
      });
      const recorded = yield* service.getArtifact("art_chk1");
      expect(recorded?.validationStatus).toBe("failed");
      const report = parseArtifactValidationReport(recorded?.validationSummary);
      expect(report).not.toBeNull();
      expect(report?.status).toBe("failed");
      expect(report?.maxRepairTurns).toBe(MAX_ARTIFACT_REPAIR_TURNS);
      expect(typeof report?.checkedAt).toBe("number");
      expect(report?.summary).toContain("check failed");
      expect(report?.diagnostics.length).toBeGreaterThanOrEqual(1);
    }).pipe(Effect.scoped),
  );

  it.effect("triggerBoundedArtifactRepair runs exactly one repair across repeated invocations", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-bounded-repair-" });
      const { service } = yield* bootHarness(dir, { checkBehavior: "fail" });
      yield* service.attachSession({ threadId: "thread-brepair", workspace: dir });

      const seedRecord: Parameters<ArtifactsService["recordArtifact"]>[0] = {
        artifactId: "art_brep1",
        artifactUrl: "open-artifacts://artifact/art_brep1",
        artifactType: "design",
        title: "设计稿",
        rootPath: `${dir}/.xtwork/artifacts/d`,
        workspaceRoot: dir,
        projectId: null,
        threadId: "thread-brepair",
        runId: "run-brepair-1",
        messageId: null,
        teamChannelId: null,
        teamMessageId: null,
        leaderTaskId: null,
        discussionGroupId: null,
        sourceMode: "native_tool",
        validationStatus: "failed",
        validationSummary: null,
        viewUrl: null,
        thumbnailUrl: null,
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      yield* service.recordArtifact(seedRecord);

      let repairCalls = 0;
      const requestRepair = () => {
        repairCalls += 1;
      };

      const first = yield* triggerBoundedArtifactRepair(service, {
        artifactId: "art_brep1",
        requestRepair,
      });
      expect(first.ok).toBe(true);
      expect(first.repairTriggered).toBe(true);
      expect(first.reason).toBe("repair_triggered");
      expect(repairCalls).toBe(1);

      const firstReport = parseArtifactValidationReport(first.artifact?.validationSummary);
      expect(firstReport?.repairAttempt).toBe(1);

      for (let iteration = 0; iteration < 3; iteration += 1) {
        const followUp = yield* triggerBoundedArtifactRepair(service, {
          artifactId: "art_brep1",
          requestRepair,
        });
        expect(followUp.repairTriggered).toBe(false);
        expect(followUp.reason).toBe("repair_limit_reached");
        expect(followUp.ok).toBe(false);
      }
      expect(repairCalls).toBe(1);

      const missing = yield* triggerBoundedArtifactRepair(service, { artifactId: "art_missing" });
      expect(missing.ok).toBe(false);
      expect(missing.reason).toBe("artifact_not_found");
    }).pipe(Effect.scoped),
  );

  it.effect("enforceTeamTurnOutput stamps channel fields on native artifacts and auto-wraps text-only turns", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-team-turn-" });
      const { service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-team", workspace: dir });

      const seedRecord: Parameters<ArtifactsService["recordArtifact"]>[0] = {
        artifactId: "art_team1",
        artifactUrl: "open-artifacts://artifact/art_team1",
        artifactType: "docs",
        title: "团队文档",
        rootPath: `${dir}/.xtwork/artifacts/t`,
        workspaceRoot: dir,
        projectId: null,
        threadId: "thread-team",
        runId: "run-team-1",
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
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      yield* service.recordArtifact(seedRecord);

      const stamped = yield* enforceTeamTurnOutput(service, {
        channelId: "chan-1",
        channelName: "设计讨论",
        threadId: "thread-team",
        workspace: dir,
        runId: "run-team-1",
        messageId: "msg-team-1",
        text: "已完成方案。",
      });
      expect(stamped.autoWrapped).toBe(false);
      expect(stamped.artifacts).toHaveLength(1);
      expect(stamped.artifacts[0]?.teamChannelId).toBe("chan-1");
      expect(stamped.artifacts[0]?.teamMessageId).toBe("msg-team-1");
      expect(stamped.summaries).toHaveLength(1);
      expect(stamped.summaries[0]?.previewUrl).toBe("/api/team/artifacts/art_team1/snapshot");
      expect(stamped.summaries[0]?.exportFormats.length).toBeGreaterThan(0);

      const longText = buildStructuredMarkdown({
        headingCount: 3,
        fillerRepeat: 120,
        includeTable: true,
        includeMermaid: false,
        headingLevel: 2,
      });
      const wrapped = yield* enforceTeamTurnOutput(service, {
        channelId: "chan-1",
        channelName: "设计讨论",
        threadId: "thread-team",
        workspace: dir,
        runId: "run-team-2",
        messageId: "msg-team-2",
        text: longText,
      });
      expect(wrapped.autoWrapped).toBe(true);
      expect(wrapped.artifacts).toHaveLength(1);
      expect(wrapped.artifacts[0]?.teamChannelId).toBe("chan-1");
      expect(wrapped.artifacts[0]?.teamMessageId).toBe("msg-team-2");
      expect(wrapped.artifacts[0]?.sourceMode).toBe("auto_wrapped");

      const emptyTurn = yield* enforceTeamTurnOutput(service, {
        channelId: "chan-1",
        channelName: "设计讨论",
        threadId: "thread-team",
        workspace: dir,
        runId: "run-team-3",
        messageId: "msg-team-3",
        text: "",
      });
      expect(emptyTurn.autoWrapped).toBe(false);
      expect(emptyTurn.artifacts).toHaveLength(0);
    }).pipe(Effect.scoped),
  );

  it.effect("ensureTaskDeliverablesRegistered adopts files on disk, links existing artifacts and wraps summaries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-task-deliverables-" });
      const { service } = yield* bootHarness(dir);
      yield* service.attachSession({ threadId: "thread-task", workspace: dir });
      yield* fs.makeDirectory(`${dir}/outputs`, { recursive: true });
      yield* fs.writeFileString(`${dir}/outputs/report.md`, "# 交付报告\n\n正文。");

      const adopted = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-1",
        taskTitle: "产出周报",
        threadId: "thread-task",
        runId: "run-task-1",
        workspace: dir,
        deliverables: [{ path: "outputs/report.md", title: "交付报告" }],
      });
      expect(adopted.autoWrappedCount).toBe(1);
      expect(adopted.deliverables).toHaveLength(1);
      expect(adopted.deliverables[0]?.artifactUrl).toMatch(/^open-artifacts:\/\/artifact\//u);
      expect(adopted.artifacts[0]?.leaderTaskId).toBe("task-1");
      expect(adopted.artifacts[0]?.sourceMode).toBe("auto_adopted");

      const missingFile = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-2",
        taskTitle: "整理纪要",
        threadId: "thread-task",
        runId: "run-task-2",
        workspace: dir,
        summary: "## 会议纪要\n\n- 要点一\n- 要点二",
        deliverables: [{ path: "outputs/nonexistent-summary.md", title: "整理纪要" }],
      });
      expect(missingFile.autoWrappedCount).toBe(1);
      expect(missingFile.deliverables[0]?.artifactUrl).toMatch(/^open-artifacts:\/\/artifact\//u);
      expect(missingFile.artifacts[0]?.leaderTaskId).toBe("task-2");
      expect(missingFile.artifacts[0]?.sourceMode).toBe("auto_wrapped");
      expect(missingFile.artifacts[0]?.artifactType).toBe("docs");

      const summaryOnly = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-3",
        taskTitle: "无交付物任务",
        threadId: "thread-task",
        runId: "run-task-3",
        workspace: dir,
        summary: "## 任务总结\n\n完成。",
        deliverables: [],
      });
      expect(summaryOnly.autoWrappedCount).toBe(1);
      expect(summaryOnly.deliverables).toHaveLength(1);
      expect(summaryOnly.deliverables[0]?.artifactType).toBe("docs");
      expect(summaryOnly.artifacts[0]?.leaderTaskId).toBe("task-3");

      const linked = yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-4",
        taskTitle: "复用任务",
        threadId: "thread-task",
        runId: "run-task-1",
        workspace: dir,
        deliverables: [],
      });
      expect(linked.autoWrappedCount).toBe(0);
      expect(linked.deliverables.length).toBeGreaterThanOrEqual(1);
      expect(linked.artifacts.every((entry) => entry.leaderTaskId === "task-4")).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("synthesizeComparisonArtifact publishes a structured comparison doc and persists provenance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-synth-" });
      let importedTabs: unknown = null;
      let importContent = "";
      const home = `${dir}/oa-home`;
      let publishCounter = 0;
      const fake = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startFakeDaemon({
            home,
            host: fakeHostDeclaration,
            onToolCall: (name, args) => {
              if (name === "Artifact" && args.action === "publish") {
                publishCounter += 1;
                const id = `art_syn${publishCounter}`;
                return {
                  content: [{ type: "text", text: "published" }],
                  structuredContent: { url: `open-artifacts://artifact/${id}`, id },
                };
              }
              if (name === "Artifact" && args.action === "call" && args.name === "import") {
                const importArgs = args.args as { content?: string; tabs?: unknown } | undefined;
                importContent = typeof importArgs?.content === "string" ? importArgs.content : "";
                importedTabs = importArgs?.tabs ?? null;
                return { content: [{ type: "text", text: "imported" }] };
              }
              return { content: [{ type: "text", text: "ok" }] };
            },
          }),
        ),
        (daemon) => Effect.promise(() => daemon.close()),
      );
      void fake;
      const service = yield* Effect.acquireRelease(
        makeService({ stateDir: dir, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
        (s) => s.dispose(),
      );
      yield* service.attachSession({ threadId: "thread-synth", workspace: dir });

      const result = yield* synthesizeComparisonArtifact(service, {
        threadId: "thread-synth",
        workspace: dir,
        title: "三模型方案对比",
        prompt: "设计一个数据导出方案",
        discussionGroupId: "group-1",
        items: [
          { label: "Claude", model: "claude-opus", text: "## Claude 方案\n\n使用流式导出。" },
          { label: "GPT", model: "gpt-5", text: "## GPT 方案\n\n使用批量导出。" },
          { label: "Gemini", model: "gemini-3", text: "" },
        ],
      });
      expect(result.artifact.artifactType).toBe("docs");
      expect(result.artifact.discussionGroupId).toBe("group-1");
      expect(result.artifact.sourceMode).toBe("auto_wrapped");
      expect(result.artifact.title).toBe("三模型方案对比");

      expect(importContent).toContain("| 模型 / 角色 | 状态 | 字数 | 核心摘要 |");
      expect(importContent).toContain("claude-opus");
      expect(importContent).toContain("无输出");
      expect(importContent).toContain("设计一个数据导出方案");
      expect(Array.isArray(importedTabs)).toBe(true);
      const tabs = importedTabs as ReadonlyArray<{ title: string; content: string }>;
      expect(tabs).toHaveLength(3);
      expect(tabs[0]?.title).toBe("Claude");
      expect(tabs[2]?.content).toContain("无输出内容");

      const stored = yield* service.getArtifact(result.artifact.artifactId);
      expect(stored).toBeDefined();
      expect(stored?.discussionGroupId).toBe("group-1");

      const emptyFailure = yield* synthesizeComparisonArtifact(service, {
        threadId: "thread-synth",
        workspace: dir,
        items: [],
      }).pipe(Effect.flip);
      expect(emptyFailure.status).toBe(400);
    }).pipe(Effect.scoped),
  );

  it.effect("symlink escaping workspace is always rejected across stray scan and task deliverable adoption", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const base = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-symlink-" });
      const workspace = `${base}/project`;
      const outside = `${base}/outside`;
      yield* fs.makeDirectory(`${workspace}/outputs`, { recursive: true });
      yield* fs.makeDirectory(outside, { recursive: true });
      yield* fs.writeFileString(`${outside}/secret.html`, "<html>outside-secret</html>");
      yield* fs.writeFileString(`${workspace}/outputs/safe.md`, "# 安全报告\n内容");
      yield* fs.symlink(`${outside}/secret.html`, `${workspace}/escape.html`);
      yield* fs.symlink(`${outside}/nonexistent.html`, `${workspace}/dangling.html`);
      yield* fs.symlink(outside, `${workspace}/escape-dir`);

      expect(resolveContainedWorkspaceFile(workspace, `${workspace}/escape.html`)).toBeNull();
      expect(resolveContainedWorkspaceFile(workspace, `${workspace}/dangling.html`)).toBeNull();
      expect(resolveContainedWorkspaceFile(workspace, `${workspace}/escape-dir/secret.html`)).toBeNull();
      expect(resolveContainedWorkspaceFile(workspace, `${outside}/secret.html`)).toBeNull();
      expect(resolveContainedWorkspaceFile(workspace, `${workspace}/outputs/safe.md`)).toBe(
        `${workspace}/outputs/safe.md`,
      );

      const walked = scanWorkspaceStrayDeliverables({
        workspaceRoot: workspace,
        registeredArtifactRoots: [],
      });
      expect(walked).toEqual([`${workspace}/outputs/safe.md`]);

      const candidateScan = scanWorkspaceStrayDeliverables({
        workspaceRoot: workspace,
        registeredArtifactRoots: [],
        candidateFiles: [
          "/etc/report.html",
          `${outside}/secret.html`,
          `${workspace}/escape.html`,
          `${workspace}/dangling.html`,
          `${workspace}/escape-dir/secret.html`,
          `${workspace}/outputs/safe.md`,
        ],
      });
      expect(candidateScan).toEqual([`${workspace}/outputs/safe.md`]);

      const importedContents: string[] = [];
      const adoptedFolders: string[] = [];
      const home = `${base}/oa-home`;
      let counter = 0;
      const fake = yield* Effect.acquireRelease(
        Effect.promise(() =>
          startFakeDaemon({
            home,
            host: fakeHostDeclaration,
            onToolCall: (name, args) => {
              if (name === "Artifact" && args.action === "adopt") {
                adoptedFolders.push(String(args.folder ?? ""));
                return { isError: true, content: [{ type: "text", text: "not adoptable" }] };
              }
              if (name === "Artifact" && args.action === "publish") {
                counter += 1;
                const id = `art_sym${counter}`;
                return {
                  content: [{ type: "text", text: "published" }],
                  structuredContent: { url: `open-artifacts://artifact/${id}`, id },
                };
              }
              if (name === "Artifact" && args.action === "call" && args.name === "import") {
                const callArgs = args.args as { content?: string } | undefined;
                if (typeof callArgs?.content === "string") importedContents.push(callArgs.content);
              }
              return { content: [{ type: "text", text: "ok" }] };
            },
          }),
        ),
        (daemon) => Effect.promise(() => daemon.close()),
      );
      void fake;
      const service = yield* Effect.acquireRelease(
        makeService({ stateDir: base, homeDir: home, serverOrigin: "http://127.0.0.1:3999" }),
        (s) => s.dispose(),
      );
      yield* service.attachSession({ threadId: "thread-sym", workspace });

      yield* ensureTaskDeliverablesRegistered(service, {
        taskId: "task-sym-1",
        taskTitle: "symlink test",
        threadId: "thread-sym",
        runId: "run-sym-1",
        workspace,
        summary: "fallback summary",
        deliverables: [
          { path: `${workspace}/escape.html`, title: "escaped" },
          { path: `${outside}/secret.html`, title: "outside" },
        ],
      });
      expect(adoptedFolders).toEqual([]);
      expect(importedContents.some((content) => content.includes("outside-secret"))).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("triggerBoundedArtifactRepair serializes concurrent callers so requestRepair runs at most once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-art-race-repair-" });
      const { service } = yield* bootHarness(dir, { checkBehavior: "fail" });
      yield* service.attachSession({ threadId: "thread-race", workspace: dir });

      const seedRecord: ArtifactRecord = {
        artifactId: "art_race_concurrent_1",
        artifactUrl: "open-artifacts://artifact/art_race_concurrent_1",
        artifactType: "slides",
        title: "并发修复测试",
        rootPath: `${dir}/.xtwork/artifacts/race`,
        workspaceRoot: dir,
        projectId: null,
        threadId: "thread-race",
        runId: "run-race-1",
        messageId: null,
        teamChannelId: null,
        teamMessageId: null,
        leaderTaskId: null,
        discussionGroupId: null,
        sourceMode: "native_tool",
        validationStatus: "failed",
        validationSummary: null,
        viewUrl: null,
        thumbnailUrl: null,
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      yield* service.recordArtifact(seedRecord);

      const delayedService: ArtifactsService = {
        ...service,
        recordArtifact: (record) =>
          Effect.promise(() => Promise.resolve()).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(service.recordArtifact(record)),
          ),
      };

      let repairCalls = 0;
      const requestRepair = () => {
        repairCalls += 1;
      };

      const [first, second] = yield* Effect.all(
        [
          triggerBoundedArtifactRepair(delayedService, {
            artifactId: "art_race_concurrent_1",
            requestRepair,
          }),
          triggerBoundedArtifactRepair(delayedService, {
            artifactId: "art_race_concurrent_1",
            requestRepair,
          }),
        ],
        { concurrency: "unbounded" },
      );

      expect(repairCalls).toBe(1);
      const reasons = [first.reason, second.reason].sort();
      expect(reasons).toEqual(["repair_limit_reached", "repair_triggered"]);
      expect([first.repairTriggered, second.repairTriggered].filter(Boolean)).toHaveLength(1);
    }).pipe(Effect.scoped),
  );
});
