#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const TLC_TOOL =
  "http:tla2tools[url=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar,checksum=sha256:936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88]@1.7.4";
const JAVA_TOOL = "java@temurin-25";

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

function resolveTlcToolchain(cwd) {
  if (process.env.TLA2TOOLS) {
    const jar = resolve(process.env.TLA2TOOLS);
    if (!existsSync(jar)) {
      throw new Error(`TLA2TOOLS not found at ${jar}`);
    }
    return { jar, java: process.env.JAVA || "java", source: "env" };
  }

  const runMise = (args) =>
    spawnSync("mise", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, MISE_CEILING_PATHS: cwd },
    });

  let whereTlc = runMise(["where", TLC_TOOL]);
  let whichJava = runMise(["which", "java", "--tool", JAVA_TOOL]);
  if (whereTlc.status !== 0 || whichJava.status !== 0) {
    const install = runMise(["install", JAVA_TOOL, TLC_TOOL]);
    if (install.status !== 0) {
      throw new Error(
        `Unable to locate TLC 1.7.4 via mise (${install.stderr?.trim() || install.error?.message || "mise missing"}). Install mise or set TLA2TOOLS and JAVA.`,
      );
    }
    whereTlc = runMise(["where", TLC_TOOL]);
    whichJava = runMise(["which", "java", "--tool", JAVA_TOOL]);
  }
  const jar = join(whereTlc.stdout.trim(), "tla2tools.jar");
  const java = process.env.JAVA || whichJava.stdout.trim();
  if (!existsSync(jar) || !existsSync(java)) {
    throw new Error(`Resolved toolchain incomplete: jar=${jar}, java=${java}`);
  }
  return { jar, java, source: "mise(tla2tools@1.7.4,java@temurin-25)" };
}

function readConfigInvariants(cfgPath) {
  const lines = readFileSync(cfgPath, "utf8").split(/\r?\n/);
  const invariants = [];
  let inInv = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(SPECIFICATION|INIT|NEXT|CONSTANTS|CONSTANT|PROPERTIES|PROPERTY|CONSTRAINT|ACTION_CONSTRAINT|VIEW|SYMMETRY)\b/.test(line)) {
      inInv = false;
      continue;
    }
    if (/^INVARIANTS?\b/.test(line)) {
      inInv = true;
      const rest = line.replace(/^INVARIANTS?\b/, "").trim();
      if (rest) invariants.push(...rest.split(/\s+/));
      continue;
    }
    if (inInv) {
      invariants.push(line);
    }
  }
  return invariants;
}

function runTlcCheck(toolchain, specPath, cfgText, runDir) {
  const metaDir = join(runDir, "meta");
  const tmpDir = join(runDir, "tmp");
  mkdirSync(metaDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  const localSpec = join(runDir, basename(specPath));
  const localCfg = join(runDir, "check.cfg");
  copyFileSync(specPath, localSpec);
  writeFileSync(localCfg, cfgText, "utf8");

  const result = spawnSync(
    toolchain.java,
    [
      "-XX:+UseParallelGC",
      `-Djava.io.tmpdir=${tmpDir}`,
      `-DTLA-Library=${dirname(specPath)}`,
      "-cp",
      toolchain.jar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-fp",
      "0",
      "-cleanup",
      "-metadir",
      metaDir,
      "-config",
      "check.cfg",
      localSpec,
    ],
    {
      cwd: runDir,
      encoding: "utf8",
      maxBuffer: 64 << 20,
    },
  );
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const statesMatch = output.match(/(\d+)\s+states generated,\s+(\d+)\s+distinct states found/);
  const violatedMatch = output.match(/Error:\s+Invariant\s+(\S+)\s+is violated\./);
  const deadlock = /Error:\s+Deadlock reached\./.test(output);
  const violated = violatedMatch ? violatedMatch[1] : deadlock ? "NoDeadlock" : null;
  const status = result.status === 0 ? "HOLD" : violated ? "VIOLATED" : "ERROR";
  return {
    exitCode: result.status ?? 2,
    status,
    violated,
    statesGenerated: statesMatch ? Number.parseInt(statesMatch[1], 10) : null,
    distinctStates: statesMatch ? Number.parseInt(statesMatch[2], 10) : null,
    output,
  };
}

function buildFilteredConfig(baseCfgText, selectedInvariants) {
  const lines = baseCfgText.split(/\r?\n/);
  const kept = [];
  let skippingInv = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^INVARIANTS?\b/.test(trimmed)) {
      skippingInv = true;
      continue;
    }
    if (skippingInv) {
      if (/^(SPECIFICATION|INIT|NEXT|CONSTANTS|CONSTANT|PROPERTIES|PROPERTY|CONSTRAINT|ACTION_CONSTRAINT|VIEW|SYMMETRY)\b/.test(trimmed)) {
        skippingInv = false;
      } else {
        continue;
      }
    }
    kept.push(raw);
  }
  kept.push("INVARIANTS");
  for (const inv of selectedInvariants) {
    kept.push(`  ${inv}`);
  }
  return `${kept.join("\n").trim()}\n`;
}

const flags = parseArgs(process.argv.slice(2));
const skillDir = resolve(import.meta.dirname, "..");
const specPath = resolve(typeof flags.spec === "string" ? flags.spec : join(skillDir, "spec", "PluginHostLifecycle.tla"));
const cfgPath = resolve(typeof flags.config === "string" ? flags.config : join(skillDir, "spec", "PluginHostLifecycle.cfg"));
const repoRoot = resolve(skillDir, "..", "..", "..");
const workDir = mkdtempSync(join(tmpdir(), "xtwork-formal-"));

try {
  const toolchain = resolveTlcToolchain(workDir);
  const baseCfgText = readFileSync(cfgPath, "utf8");
  const allInvariants = readConfigInvariants(cfgPath);
  const targetInvariants =
    typeof flags.invariant === "string"
      ? flags.invariant.split(",").map((s) => s.trim()).filter(Boolean)
      : allInvariants;

  const gitHead = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const results = [];
  let anyFailed = false;
  let anyError = false;

  for (const inv of targetInvariants) {
    const invDir = join(workDir, `run-${inv}`);
    mkdirSync(invDir, { recursive: true });
    const run = runTlcCheck(toolchain, specPath, buildFilteredConfig(baseCfgText, [inv]), invDir);
    if (run.status === "VIOLATED") anyFailed = true;
    if (run.status === "ERROR") anyError = true;
    results.push({
      invariant: inv,
      status: run.status,
      violated: run.violated,
      distinctStates: run.distinctStates,
      statesGenerated: run.statesGenerated,
      ...(flags.verbose || run.status === "ERROR" ? { output: run.output.trim() } : {}),
    });
  }

  console.log(
    JSON.stringify(
      {
        ok: !anyFailed && !anyError,
        gitHead,
        toolchain: toolchain.source,
        spec: specPath,
        config: cfgPath,
        checkedCount: results.length,
        holding: results.filter((r) => r.status === "HOLD").map((r) => r.invariant),
        violated: results.filter((r) => r.status === "VIOLATED").map((r) => r.invariant),
        errored: results.filter((r) => r.status === "ERROR").map((r) => r.invariant),
        results,
      },
      null,
      2,
    ),
  );

  if (anyError) {
    process.exitCode = 2;
  } else if (anyFailed) {
    process.exitCode = 1;
  }
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
