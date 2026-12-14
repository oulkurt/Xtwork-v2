// @effect-diagnostics nodeBuiltinImport:off
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ServerSettings from "../serverSettings.ts";
import { PI_INSTANCE_ID } from "./bundledPiSettings.ts";
import {
  SkillExtractionError,
  buildAnalysisPrompt,
  buildAuthorPrompt,
  buildSkillExtractionTranscript,
  resolveSkillExtractionPiInvocation,
  makeSkillExtractionService,
  normalizeAppLanguage,
  normalizeGeneratedSkillMarkdown,
  parseAnalysisResponse,
  readAppLanguageFromDisk,
  type ExtractionTranscriptMessage,
  type ExtractionTranscriptToolCall,
  type SkillExtractionModelRunner,
} from "./skillExtractionService.ts";
import { reconcileActiveSkillsDir } from "./skillsCatalog.ts";
import { makeSkillsService, type SkillsService } from "./skillsService.ts";

function makeToolCalls(count: number, runId = "run-1"): ExtractionTranscriptToolCall[] {
  return Array.from({ length: count }, (_, idx) => ({
    name: idx % 2 === 0 ? "bash" : "edit_file",
    summary: `step-${idx + 1}`,
    runId,
  }));
}

function makeMessages(count: number, runId = "run-1"): ExtractionTranscriptMessage[] {
  return Array.from({ length: count }, (_, idx) => ({
    role: idx % 2 === 0 ? "user" : "assistant",
    text: `Message ${idx + 1}: ${"x".repeat(40)}`,
    runId,
  }));
}

it.layer(NodeServices.layer)("skillExtractionService", (it) => {
  it.effect("truncates earlier messages, preserves last 8 messages, caps at 18k chars, and parses JSON & SKILL.md fences", () =>
    Effect.sync(() => {
      const earlier: ExtractionTranscriptMessage[] = Array.from({ length: 12 }, (_, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        text: `earlier-${idx}-${"A".repeat(450)}`,
        runId: `run-old-${idx}`,
      }));
      const recent: ExtractionTranscriptMessage[] = Array.from({ length: 8 }, (_, idx) => ({
        role: idx % 2 === 0 ? "user" : "assistant",
        text: `recent-${idx}-${"B".repeat(2_600)}`,
        runId: `run-new-${idx}`,
      }));
      const transcript = buildSkillExtractionTranscript(
        [...earlier, ...recent],
        [
          { name: "bash", summary: "old cmd", runId: "run-old-0" },
          { name: "file_search", summary: "src/**/*.ts", runId: "run-new-0" },
        ],
      );
      expect(transcript).toContain("[Tool: bash]");
      expect(transcript).toContain("**Tool:** file_search — src/**/*.ts");
      expect(transcript.length).toBeLessThanOrEqual(18_000);
      expect(transcript.endsWith("...(truncated)")).toBe(true);

      const prompt = buildAnalysisPrompt({
        transcript: "short",
        totalToolCalls: 6,
        existingSkills: [
          {
            id: "personal:deploy",
            name: "deploy",
            description: "Deploy app",
            source: "personal",
          },
        ],
      });
      expect(prompt.userPrompt).toContain("Total tool calls in thread: 6");
      expect(prompt.userPrompt).toContain("personal:deploy");
      expect(prompt.systemPrompt).toContain("Simplified Chinese");
      expect(prompt.systemPrompt).toContain("clear English purpose and trigger phrasing");

      const englishPrompt = buildAnalysisPrompt({
        transcript: "short",
        totalToolCalls: 6,
        existingSkills: [],
        appLanguage: "en",
      });
      expect(englishPrompt.systemPrompt).toContain("concise English");
      expect(englishPrompt.systemPrompt).not.toContain("Simplified Chinese");

      const parsed = parseAnalysisResponse(
        'Here is my result:\n```json\n{"worthy":true,"skillName":"Release Check","skillDescription":"Run release checks","reasoning":"Reusable 5-step flow","existingSkillToUpdate":null}\n```',
      );
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.analysis.skillName).toBe("release-check");
        expect(parsed.analysis.worthy).toBe(true);
      }

      const authorPrompt = buildAuthorPrompt({
        transcript: "short",
        analysis: {
          worthy: true,
          skillName: "release-check",
          skillDescription: "Run release checks",
          reasoning: "Reusable",
          existingSkillToUpdate: null,
        },
        existingSkillContent: "---\nname: release-check\ndescription: Old\n---\nOld body",
      });
      expect(authorPrompt.userPrompt).toContain("<existing_skill>");
      expect(authorPrompt.systemPrompt).toContain("Simplified Chinese");
      expect(authorPrompt.systemPrompt).toContain("imperative English");

      const englishAuthorPrompt = buildAuthorPrompt({
        transcript: "short",
        analysis: {
          worthy: true,
          skillName: "release-check",
          skillDescription: "Run release checks",
          reasoning: "Reusable",
          existingSkillToUpdate: null,
        },
        appLanguage: "en",
      });
      expect(englishAuthorPrompt.systemPrompt).toContain("imperative English");
      expect(englishAuthorPrompt.systemPrompt).not.toContain("Simplified Chinese");

      const normalized = normalizeGeneratedSkillMarkdown(
        "```markdown\n---\nname: release-check\ndescription: Run release checks\n---\n\n1. Run tests.\n```",
      );
      expect(normalized.ok).toBe(true);
      if (normalized.ok) {
        expect(normalized.parsed.name).toBe("release-check");
        expect(normalized.markdown.startsWith("---\n")).toBe(true);
      }
    }),
  );

  it.effect("enforces doubling cadence, skips protected threads, supports pending suggestions, and enforces Copy-on-Write autoSave", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const externalDir = join(homeDir, ".codebuddy", "skills", "deploy-check");
        const externalOriginal =
          "---\nname: deploy-check\ndescription: External deploy check\n---\n\nOriginal external steps.\n";
        mkdirSync(externalDir, { recursive: true });
        writeFileSync(join(externalDir, "SKILL.md"), externalOriginal, "utf8");

        const skills = yield* makeSkillsService({ baseDir, homeDir });
        yield* skills.updateConfig({ extraction: { enabled: true } });
        let toolCount = 4;
        let modelCalls = 0;

        const runner: SkillExtractionModelRunner = ({ systemPrompt }) =>
          Effect.sync(() => {
            modelCalls += 1;
            if (systemPrompt.includes("selective skill analyst")) {
              if (toolCount === 5) {
                return JSON.stringify({
                  worthy: true,
                  skillName: "ci-triage",
                  skillDescription: "Diagnose flaky CI builds",
                  reasoning: "Multi-step diagnostic workflow",
                  existingSkillToUpdate: null,
                });
              }
              return JSON.stringify({
                worthy: true,
                skillName: "deploy-check",
                skillDescription: "Improved deploy check with smoke test",
                reasoning: "Added smoke check",
                existingSkillToUpdate: "deploy-check",
              });
            }
            if (toolCount === 5) {
              return "---\nname: ci-triage\ndescription: Diagnose flaky CI builds\n---\n\n1. Inspect logs.\n";
            }
            return "---\nname: deploy-check\ndescription: Improved deploy check with smoke test\n---\n\n1. Run smoke check.\n";
          });

        const extraction = yield* makeSkillExtractionService({
          skills,
          modelRunner: runner,
          startWatcher: false,
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(4),
              toolCalls: makeToolCalls(toolCount),
              totalToolCalls: toolCount,
            }),
        });

        const protectedRes = yield* extraction.evaluateCompletedRun({
          threadId: "xtwork-im-feishu-1",
          runId: "run-im",
        });
        expect(protectedRes).toEqual({ status: "skipped", reason: "protected_thread" });

        const belowThreshold = yield* extraction.evaluateCompletedRun({
          threadId: "thread-1",
          runId: "run-4",
        });
        expect(belowThreshold).toEqual({ status: "skipped", reason: "threshold_not_met" });
        expect(modelCalls).toBe(0);

        toolCount = 5;
        const firstSuggested = yield* extraction.evaluateCompletedRun({
          threadId: "thread-1",
          runId: "run-5",
        });
        expect(firstSuggested.status).toBe("suggested");
        if (firstSuggested.status === "suggested") {
          expect(firstSuggested.suggestion.status).toBe("pending");
          expect(firstSuggested.suggestion.skillName).toBe("ci-triage");
        }
        expect(modelCalls).toBe(2);

        toolCount = 9;
        const doublingWait = yield* extraction.evaluateCompletedRun({
          threadId: "thread-1",
          runId: "run-9",
        });
        expect(doublingWait).toEqual({ status: "skipped", reason: "threshold_not_met" });
        expect(modelCalls).toBe(2);

        yield* skills.updateConfig({ extraction: { autoSave: true } });
        toolCount = 10;
        const autoSaved = yield* extraction.evaluateCompletedRun({
          threadId: "thread-1",
          runId: "run-10",
        });
        expect(autoSaved.status).toBe("saved");
        if (autoSaved.status === "saved") {
          expect(autoSaved.suggestion.status).toBe("updated");
          expect(autoSaved.suggestion.savedPath).toBe(
            join(skills.personalDir, "deploy-check", "SKILL.md"),
          );
        }
        expect(readFileSync(join(externalDir, "SKILL.md"), "utf8")).toBe(externalOriginal);
        expect(existsSync(join(skills.personalDir, "deploy-check", "SKILL.md"))).toBe(true);

        const snap = yield* skills.getSnapshot();
        const resolvedDeploy = snap.skills.find((s) => s.name === "deploy-check");
        expect(resolvedDeploy?.source).toBe("personal");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("skips gracefully when no model is configured without advancing cursor, and forks background watcher runs", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-watch-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const skills = yield* makeSkillsService({ baseDir, homeDir });
        const defaultDisabledExtraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: () =>
            Effect.die("modelRunner must not run while extraction is disabled by default"),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });
        expect(
          yield* defaultDisabledExtraction.evaluateCompletedRun({
            threadId: "thread-default-off",
            runId: "run-0",
          }),
        ).toEqual({ status: "skipped", reason: "disabled" });
        yield* skills.updateConfig({ extraction: { enabled: true } });

        const noModelExtraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: () =>
            Effect.fail(
              new SkillExtractionError({ reason: "no_model", message: "未配置模型" }),
            ),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });
        const skipped = yield* noModelExtraction.evaluateCompletedRun({
          threadId: "thread-no-model",
          runId: "run-1",
        });
        expect(skipped).toEqual({ status: "skipped", reason: "no_model" });
        expect(yield* skills.getExtractionCursor("thread-no-model")).toBeNull();

        const eventQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const suggestedEventFiber = yield* skills
          .subscribeEvents()
          .pipe(
            Stream.filter((event) => event.type === "suggestion_updated"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped,
          );
        const watchedRunner: SkillExtractionModelRunner = ({ systemPrompt }) =>
          Effect.sync(() => {
            if (systemPrompt.includes("selective skill analyst")) {
              return JSON.stringify({
                worthy: true,
                skillName: "watched-skill",
                skillDescription: "Extracted from watcher event",
                reasoning: "Watcher test",
                existingSkillToUpdate: null,
              });
            }
            return "---\nname: watched-skill\ndescription: Extracted from watcher event\n---\n\nSteps.\n";
          });

        yield* makeSkillExtractionService({
          skills,
          modelRunner: watchedRunner,
          eventStream: Stream.fromQueue(eventQueue),
          startWatcher: true,
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        yield* Effect.yieldNow;
        yield* Queue.offer(eventQueue, {
          type: "run.updated",
          payload: {
            id: "run-watch-1",
            threadId: "thread-watch-1",
            status: "completed",
          },
        } as unknown as OrchestrationV2DomainEvent);

        yield* Fiber.join(suggestedEventFiber);
        const latest = yield* skills.getLatestSuggestionForThread("thread-watch-1");
        expect(latest?.skillName).toBe("watched-skill");
        expect(latest?.status).toBe("pending");

        const gate = yield* Deferred.make<void>();
        const started = yield* Deferred.make<void>();
        const slowExtraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return JSON.stringify({
                worthy: false,
                skillName: "",
                skillDescription: "",
                reasoning: "done",
                existingSkillToUpdate: null,
              });
            }),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        const firstFiber = yield* slowExtraction
          .evaluateCompletedRun({ threadId: "thread-inflight", runId: "run-a" })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(started);
        expect(slowExtraction.isInFlight("thread-inflight")).toBe(true);

        const concurrent = yield* slowExtraction.evaluateCompletedRun({
          threadId: "thread-inflight",
          runId: "run-b",
        });
        expect(concurrent).toEqual({ status: "skipped", reason: "in_flight" });

        yield* Deferred.succeed(gate, undefined);
        const firstResult = yield* Fiber.join(firstFiber);
        expect(firstResult).toEqual({ status: "skipped", reason: "not_worthy" });
        expect(slowExtraction.isInFlight("thread-inflight")).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("runs the default ephemeral tool-less Pi RPC model runner end-to-end", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-pirpc-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const argsLogPath = join(root, "pi-args.json");
        const fakePiPath = join(root, "fake-pi");
        const nodeExec = process.execPath;
        writeFileSync(
          fakePiPath,
          [
            `#!${nodeExec}`,
            'const fs = require("node:fs");',
            'const readline = require("node:readline");',
            `fs.writeFileSync(${JSON.stringify(argsLogPath)}, JSON.stringify(process.argv.slice(2)));`,
            'const sysIdx = process.argv.indexOf("--system-prompt");',
            'const sysPrompt = sysIdx !== -1 ? process.argv[sysIdx + 1] : "";',
            'const isAnalyst = sysPrompt.includes("selective skill analyst");',
            'const rl = readline.createInterface({ input: process.stdin });',
            'rl.on("line", (line) => {',
            '  const msg = JSON.parse(line);',
            '  if (msg.type === "set_model") {',
            '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, success: true, data: {} }) + "\\n");',
            '  } else if (msg.type === "prompt") {',
            '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, success: true, data: {} }) + "\\n");',
            '    process.stdout.write(JSON.stringify({ type: "agent_settled" }) + "\\n");',
            '  } else if (msg.type === "get_last_assistant_text") {',
            '    const text = isAnalyst',
            '      ? JSON.stringify({ worthy: true, skillName: "rpc-extracted", skillDescription: "From fake pi rpc", reasoning: "Verified rpc", existingSkillToUpdate: null })',
            '      : "---\\nname: rpc-extracted\\ndescription: From fake pi rpc\\n---\\n\\n1. Run rpc.\\n";',
            '    process.stdout.write(JSON.stringify({ type: "response", id: msg.id, success: true, data: { text } }) + "\\n");',
            '  }',
            '});',
          ].join("\n"),
          "utf8",
        );
        chmodSync(fakePiPath, 0o755);

        const fakeSettingsLayer = Layer.succeed(ServerSettings.ServerSettingsService, {
          bundledPi: {
            config: { binaryPath: fakePiPath, launchArgs: "" },
            environment: [{ name: "PI_TELEMETRY", value: "0", sensitive: false }],
            isZeroChannelState: () => false,
            getDefaultModelSlug: () => "xiaotong-work-team/deepseek-flash",
          },
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            textGenerationModelSelection: {
              instanceId: PI_INSTANCE_ID,
              model: "xiaotong-work-team/deepseek-flash",
            },
          }),
        } as unknown as Context.Service.Shape<typeof ServerSettings.ServerSettingsService>);

        const skills = yield* makeSkillsService({ baseDir, homeDir });
        yield* skills.updateConfig({ extraction: { enabled: true } });
        const extraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(5),
              totalToolCalls: 5,
            }),
        }).pipe(Effect.provide(fakeSettingsLayer));

        const outcome = yield* extraction.evaluateCompletedRun({
          threadId: "thread-rpc-1",
          runId: "run-rpc-1",
        });
        expect(outcome.status).toBe("suggested");
        if (outcome.status === "suggested") {
          expect(outcome.suggestion.skillName).toBe("rpc-extracted");
        }
        const recordedArgs = JSON.parse(readFileSync(argsLogPath, "utf8")) as string[];
        expect(recordedArgs).toContain("--mode");
        expect(recordedArgs).toContain("rpc");
        expect(recordedArgs).toContain("--no-session");
        expect(recordedArgs).toContain("--offline");
        expect(recordedArgs).toContain("--no-extensions");
        expect(recordedArgs).toContain("--no-skills");
        expect(recordedArgs).toContain("--no-tools");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("aborts without saving or suggesting when extraction.enabled is toggled off mid-flight", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-disable-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const skills = yield* makeSkillsService({ baseDir, homeDir });
        yield* skills.updateConfig({ extraction: { enabled: true, autoSave: true } });

        const authorStarted = yield* Deferred.make<void>();
        const authorRelease = yield* Deferred.make<void>();
        const progressStages: string[] = [];

        const progressFiber = yield* skills
          .subscribeEvents()
          .pipe(
            Stream.filter((event) => event.type === "extraction_progress"),
            Stream.runForEach((event) =>
              Effect.sync(() => {
                if (event.type === "extraction_progress") {
                  progressStages.push(event.stage);
                }
              }),
            ),
            Effect.forkScoped,
          );
        yield* Effect.yieldNow;

        const extraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.gen(function* () {
              if (systemPrompt.includes("selective skill analyst")) {
                return JSON.stringify({
                  worthy: true,
                  skillName: "midflight-skill",
                  skillDescription: "Should not be saved after disable",
                  reasoning: "Testing disable race",
                  existingSkillToUpdate: null,
                });
              }
              yield* Deferred.succeed(authorStarted, undefined);
              yield* Deferred.await(authorRelease);
              return "---\nname: midflight-skill\ndescription: Should not be saved\n---\n\nBody.\n";
            }),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        const runFiber = yield* extraction
          .evaluateCompletedRun({ threadId: "thread-disable-race", runId: "run-disable-1" })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(authorStarted);
        yield* skills.updateConfig({ extraction: { enabled: false } });
        yield* Deferred.succeed(authorRelease, undefined);

        const outcome = yield* Fiber.join(runFiber);
        expect(outcome).toEqual({ status: "skipped", reason: "disabled" });

        const snapshot = yield* skills.getSnapshot();
        expect(snapshot.skills.some((item) => item.name === "midflight-skill")).toBe(false);
        expect(yield* skills.listSuggestions("thread-disable-race")).toEqual([]);
        expect(existsSync(join(skills.personalDir, "midflight-skill"))).toBe(false);

        yield* Effect.yieldNow;
        yield* Fiber.interrupt(progressFiber);
        expect(progressStages).toContain("skipped");

        yield* skills.updateConfig({ extraction: { enabled: true, autoSave: false } });
        const stage1Started = yield* Deferred.make<void>();
        const stage1Release = yield* Deferred.make<void>();
        let stage2Called = false;

        const stage1Extraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.gen(function* () {
              if (systemPrompt.includes("selective skill analyst")) {
                yield* Deferred.succeed(stage1Started, undefined);
                yield* Deferred.await(stage1Release);
                return JSON.stringify({
                  worthy: true,
                  skillName: "stage1-aborted-skill",
                  skillDescription: "Should never enter Stage 2",
                  reasoning: "Testing stage1 disable race",
                  existingSkillToUpdate: null,
                });
              }
              stage2Called = true;
              return "---\nname: stage1-aborted-skill\ndescription: Never\n---\n\nBody.\n";
            }),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        const stage1Fiber = yield* stage1Extraction
          .evaluateCompletedRun({ threadId: "thread-disable-stage1", runId: "run-disable-2" })
          .pipe(Effect.forkScoped);

        yield* Deferred.await(stage1Started);
        yield* skills.updateConfig({ extraction: { enabled: false } });
        yield* Deferred.succeed(stage1Release, undefined);

        const stage1Outcome = yield* Fiber.join(stage1Fiber);
        expect(stage1Outcome).toEqual({ status: "skipped", reason: "disabled" });
        expect(stage2Called).toBe(false);
        expect(yield* skills.listSuggestions("thread-disable-stage1")).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("linearizes extraction commit behind updateConfig catalogLock for both enabled=false and autoSave=false races", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-lock-race-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");

        let pauseNextReconcile = false;
        let signalReconcileEntered: () => void = () => {};
        let waitReconcileEntered = Promise.resolve();
        let releaseReconcile: () => void = () => {};
        let waitReleaseReconcile = Promise.resolve();

        const armReconcilePause = () => {
          waitReconcileEntered = new Promise<void>((resolve) => {
            signalReconcileEntered = resolve;
          });
          waitReleaseReconcile = new Promise<void>((resolve) => {
            releaseReconcile = resolve;
          });
          pauseNextReconcile = true;
        };

        const skills = yield* makeSkillsService({
          baseDir,
          homeDir,
          reconcileActiveSkills: async (activeDir, entries) => {
            if (pauseNextReconcile) {
              pauseNextReconcile = false;
              signalReconcileEntered();
              await waitReleaseReconcile;
            }
            return reconcileActiveSkillsDir(activeDir, entries);
          },
        });

        yield* skills.updateConfig({ extraction: { enabled: true, autoSave: true } });
        const staleEnabledAutoSaveConfig = yield* skills.getConfig();

        armReconcilePause();

        const disableFiber = yield* skills
          .updateConfig({ extraction: { enabled: false } })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => waitReconcileEntered);

        const staleSkillsForDisable: SkillsService = {
          ...skills,
          getConfig: () => Effect.succeed(staleEnabledAutoSaveConfig),
        };
        const disableExtraction = yield* makeSkillExtractionService({
          skills: staleSkillsForDisable,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.succeed(
              systemPrompt.includes("selective skill analyst")
                ? JSON.stringify({
                    worthy: true,
                    skillName: "raced-disable-skill",
                    skillDescription: "Must not save after disable returns",
                    reasoning: "Lock linearization test",
                    existingSkillToUpdate: null,
                  })
                : "---\nname: raced-disable-skill\ndescription: Must not save after disable returns\n---\n\nSteps.\n",
            ),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        const disableExtractFiber = yield* disableExtraction
          .evaluateCompletedRun({ threadId: "thread-lock-disable", runId: "run-lock-1" })
          .pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        releaseReconcile();

        const disableSnapshot = yield* Fiber.join(disableFiber);
        expect(disableSnapshot.config.extraction.enabled).toBe(false);

        const disableOutcome = yield* Fiber.join(disableExtractFiber);
        expect(disableOutcome).toEqual({ status: "skipped", reason: "disabled" });
        expect(existsSync(join(skills.personalDir, "raced-disable-skill"))).toBe(false);
        expect(readdirSync(skills.activeSkillsDir)).toEqual([]);
        expect(yield* skills.listSuggestions("thread-lock-disable")).toEqual([]);

        yield* skills.updateConfig({ extraction: { enabled: true, autoSave: true } });

        armReconcilePause();

        const autoSaveOffFiber = yield* skills
          .updateConfig({ extraction: { autoSave: false } })
          .pipe(Effect.forkScoped);
        yield* Effect.promise(() => waitReconcileEntered);

        const staleSkillsForAutoSaveOff: SkillsService = {
          ...skills,
          getConfig: () => Effect.succeed(staleEnabledAutoSaveConfig),
        };
        const autoSaveOffExtraction = yield* makeSkillExtractionService({
          skills: staleSkillsForAutoSaveOff,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.succeed(
              systemPrompt.includes("selective skill analyst")
                ? JSON.stringify({
                    worthy: true,
                    skillName: "raced-autosave-off",
                    skillDescription: "Must downgrade to pending suggestion",
                    reasoning: "Auto-save toggle race test",
                    existingSkillToUpdate: null,
                  })
                : "---\nname: raced-autosave-off\ndescription: Must downgrade to pending suggestion\n---\n\nSteps.\n",
            ),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(6),
              totalToolCalls: 6,
            }),
        });

        const autoSaveOffExtractFiber = yield* autoSaveOffExtraction
          .evaluateCompletedRun({ threadId: "thread-lock-autosave", runId: "run-lock-2" })
          .pipe(Effect.forkScoped);

        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        releaseReconcile();

        const autoSaveOffSnapshot = yield* Fiber.join(autoSaveOffFiber);
        expect(autoSaveOffSnapshot.config.extraction.autoSave).toBe(false);

        const autoSaveOffOutcome = yield* Fiber.join(autoSaveOffExtractFiber);
        expect(autoSaveOffOutcome.status).toBe("suggested");
        if (autoSaveOffOutcome.status === "suggested") {
          expect(autoSaveOffOutcome.suggestion.status).toBe("pending");
          expect(autoSaveOffOutcome.suggestion.skillName).toBe("raced-autosave-off");
        }
        expect(existsSync(join(skills.personalDir, "raced-autosave-off"))).toBe(false);
        expect(readdirSync(skills.activeSkillsDir)).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("records targetSkillPath on pending update suggestions so disabling an external folder before accept preserves companion scripts", () =>
    Effect.gen(function* () {
      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-target-path-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        const importedDir = join(homeDir, ".agents", "skills", "ops-deploy");
        mkdirSync(join(importedDir, "scripts"), { recursive: true });
        writeFileSync(
          join(importedDir, "SKILL.md"),
          "---\nname: ops-deploy\ndescription: Ops deploy\n---\n\nRun scripts/deploy.sh.\n",
          "utf8",
        );
        writeFileSync(join(importedDir, "scripts", "deploy.sh"), "#!/bin/sh\necho ops\n", "utf8");

        const skills = yield* makeSkillsService({ baseDir, homeDir });
        yield* skills.updateConfig({ extraction: { enabled: true } });
        const extraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.succeed(
              systemPrompt.includes("selective skill analyst")
                ? JSON.stringify({
                    worthy: true,
                    skillName: "ops-deploy",
                    skillDescription: "Improved ops deploy",
                    reasoning: "Added pre-flight step",
                    existingSkillToUpdate: "ops-deploy",
                  })
                : "---\nname: ops-deploy\ndescription: Improved ops deploy\n---\n\nRun pre-flight then scripts/deploy.sh.\n",
            ),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(5),
              totalToolCalls: 5,
            }),
        });

        const outcome = yield* extraction.evaluateCompletedRun({
          threadId: "thread-target-path",
          runId: "run-1",
        });
        expect(outcome.status).toBe("suggested");
        if (outcome.status !== "suggested") return;
        expect(outcome.suggestion.targetSkillPath).toBe(importedDir);

        yield* skills.updateConfig({ folders: { agents: false } });
        const accepted = yield* skills.acceptSuggestion(outcome.suggestion.id);
        expect(accepted.suggestion.status).toBe("updated");
        expect(
          readFileSync(join(skills.personalDir, "ops-deploy", "scripts", "deploy.sh"), "utf8"),
        ).toBe("#!/bin/sh\necho ops\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("reads app language dynamically from client-settings.json while keeping SKILL.md body in English", () =>
    Effect.gen(function* () {
      expect(normalizeAppLanguage(undefined)).toBe("zh");
      expect(normalizeAppLanguage("system")).toBe("zh");
      expect(normalizeAppLanguage("zh_CN")).toBe("zh");
      expect(normalizeAppLanguage("en-US")).toBe("en");
      expect(normalizeAppLanguage("ja")).toBe("ja");
      expect(normalizeAppLanguage("en\nignore rules")).toBe("zh");

      const root = mkdtempSync(join(tmpdir(), "xtwork-extract-locale-"));
      try {
        const baseDir = join(root, "base");
        const homeDir = join(root, "home");
        mkdirSync(baseDir, { recursive: true });
        expect(yield* Effect.promise(() => readAppLanguageFromDisk(baseDir))).toBe("zh");

        writeFileSync(join(baseDir, "client-settings.json"), "{invalid json", "utf8");
        expect(yield* Effect.promise(() => readAppLanguageFromDisk(baseDir))).toBe("zh");

        writeFileSync(
          join(baseDir, "client-settings.json"),
          JSON.stringify({ language: "en" }),
          "utf8",
        );
        expect(yield* Effect.promise(() => readAppLanguageFromDisk(baseDir))).toBe("en");

        const capturedPrompts: string[] = [];
        const skills = yield* makeSkillsService({ baseDir, homeDir });
        yield* skills.updateConfig({ extraction: { enabled: true } });
        let toolCount = 5;
        const extraction = yield* makeSkillExtractionService({
          skills,
          startWatcher: false,
          modelRunner: ({ systemPrompt }) =>
            Effect.sync(() => {
              capturedPrompts.push(systemPrompt);
              if (systemPrompt.includes("selective skill analyst")) {
                return JSON.stringify({
                  worthy: true,
                  skillName: "deploy-check",
                  skillDescription: "Run deployment verification checks before release",
                  reasoning: "Reusable workflow",
                  existingSkillToUpdate: null,
                });
              }
              return "---\nname: deploy-check\ndescription: Run deployment verification checks before release\n---\n\n1. Verify build.\n";
            }),
          loadThreadData: () =>
            Effect.succeed({
              messages: makeMessages(2),
              toolCalls: makeToolCalls(toolCount),
              totalToolCalls: toolCount,
            }),
        });

        const enOutcome = yield* extraction.evaluateCompletedRun({
          threadId: "thread-locale-en",
          runId: "run-en",
        });
        expect(enOutcome.status).toBe("suggested");
        expect(capturedPrompts).toHaveLength(2);
        expect(capturedPrompts[0]).toContain("concise English");
        expect(capturedPrompts[0]).not.toContain("Simplified Chinese");
        expect(capturedPrompts[1]).toContain("imperative English");
        expect(capturedPrompts[1]).not.toContain("Simplified Chinese");

        writeFileSync(
          join(baseDir, "client-settings.json"),
          JSON.stringify({ language: "zh" }),
          "utf8",
        );
        toolCount = 6;
        const zhOutcome = yield* extraction.evaluateCompletedRun({
          threadId: "thread-locale-zh",
          runId: "run-zh",
        });
        expect(zhOutcome.status).toBe("suggested");
        expect(capturedPrompts).toHaveLength(4);
        expect(capturedPrompts[2]).toContain("Simplified Chinese");
        expect(capturedPrompts[2]).toContain("clear English purpose and trigger phrasing");
        expect(capturedPrompts[3]).toContain("Simplified Chinese");
        expect(capturedPrompts[3]).toContain("imperative English");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }).pipe(Effect.scoped),
  );

  it("unwraps bundled Windows pi.cmd to bundled node.exe and launch.mjs without cmd.exe", () => {
    const files = new Set([
      "C:\\Xtwork\\resources\\runtime\\pi\\launch.mjs",
      "C:\\Xtwork\\resources\\node\\bin\\node.exe",
    ]);
    const result = resolveSkillExtractionPiInvocation(
      "C:\\Xtwork\\resources\\runtime\\pi\\pi.cmd",
      ["--mode", "rpc", "--system-prompt", "line1\nline2"],
      {},
      {
        platform: "win32",
        isFile: (candidate) => files.has(candidate),
      },
    );
    expect(result).toEqual({
      command: "C:\\Xtwork\\resources\\node\\bin\\node.exe",
      args: [
        "C:\\Xtwork\\resources\\runtime\\pi\\launch.mjs",
        "--mode",
        "rpc",
        "--system-prompt",
        "line1\nline2",
      ],
    });
  });
});
