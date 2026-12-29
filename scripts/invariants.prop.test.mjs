import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { filterLaunchEnvironment } from "../runtime/pi/launch-env.mjs";
import { checkOverlayPatches } from "./check-repo-invariants.mjs";
import { savePreparedTree, verifyPreparedTree } from "./prepareFingerprint.mjs";
import {
  CANONICAL_R2_UPDATE_PREFIX,
  R2_IMMUTABLE_CACHE_CONTROL,
  R2_MANIFEST_CACHE_CONTROL,
  assertSafeR2ObjectKey,
  compareSemver,
  escapeNsisString,
  executeR2UploadPlan,
} from "./release-verification.mjs";

function resolveSeed(fallback) {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length)];
}

function randomCase(rng, value) {
  let out = "";
  for (const ch of value) {
    out += rng() < 0.5 ? ch.toLowerCase() : ch.toUpperCase();
  }
  return out;
}

test("property: filterLaunchEnvironment is idempotent and excludes canary secrets across platforms", () => {
  const seed = resolveSeed(0x61001);
  const rng = mulberry32(seed);
  const allowedCommon = ["HOME", "PATH", "LANG", "TZ", "LC_ALL", "LC_CTYPE", "T3CODE_THREAD_ID", "XTWORK_WORKSPACE_DIR"];
  const allowedWindows = ["SYSTEMROOT", "COMSPEC", "PATHEXT", "APPDATA", "LOCALAPPDATA", "USERPROFILE"];
  const secrets = [
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "R2_SECRET_ACCESS_KEY",
    "MYGO_UPDATER_PRIVATE_KEY",
    "GITHUB_TOKEN",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "DATABASE_PASSWORD",
  ];
  const platforms = ["darwin", "linux", "win32"];

  for (let iter = 0; iter < 300; iter += 1) {
    const platform = pick(rng, platforms);
    const input = {};
    const count = 4 + Math.floor(rng() * 12);
    for (let i = 0; i < count; i += 1) {
      const kind = Math.floor(rng() * 3);
      if (kind === 0) {
        const base = pick(rng, allowedCommon);
        const key = platform === "win32" ? randomCase(rng, base) : base;
        input[key] = `val-${iter}-${i}`;
      } else if (kind === 1) {
        const base = pick(rng, allowedWindows);
        const key = rng() < 0.5 ? randomCase(rng, base) : base;
        input[key] = `win-${iter}-${i}`;
      } else {
        const base = pick(rng, secrets);
        const key = randomCase(rng, base);
        input[key] = `secret-${iter}-${i}`;
      }
    }

    const once = filterLaunchEnvironment({ ...input }, platform);
    const twice = filterLaunchEnvironment({ ...once }, platform);
    assert.deepEqual(twice, once, `seed=${seed} iter=${iter} platform=${platform} not idempotent`);
    assert.equal(
      once.OPEN_ARTIFACTS_PLUGIN,
      "off",
      `seed=${seed} iter=${iter} platform=${platform} must pin OPEN_ARTIFACTS_PLUGIN to off`,
    );

    for (const [key, value] of Object.entries(once)) {
      if (key === "OPEN_ARTIFACTS_PLUGIN") continue;
      assert.equal(input[key], value, `seed=${seed} iter=${iter} mutated value for ${key}`);
      const normalized = platform === "win32" ? key.toUpperCase() : key;
      assert.equal(
        secrets.includes(normalized),
        false,
        `seed=${seed} iter=${iter} platform=${platform} leaked secret ${key}`,
      );
      if (platform !== "win32") {
        assert.equal(
          allowedWindows.includes(key.toUpperCase()),
          false,
          `seed=${seed} iter=${iter} non-win32 leaked windows key ${key}`,
        );
      }
    }
  }
});

test("property: prepareFingerprint is reflexive, ignores generated outputs, detects mutations, and round-trips reverts", (t) => {
  const seed = resolveSeed(0x61002);
  const rng = mulberry32(seed);
  const root = mkdtempSync(join(tmpdir(), "xtwork-prop-fp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "t3code");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n");
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const base = git("rev-parse", "HEAD");
  savePreparedTree(repo, base);
  verifyPreparedTree(repo);

  const generatedPaths = [
    "node_modules/pkg/index.js",
    "dist/bundle.js",
    ".turbo/cache.json",
    "apps/web/src/routeTree.gen.ts",
    "tsconfig.tsbuildinfo",
  ];
  const sourceTargets = ["src/a.ts", "src/b.ts", "src/extra.ts"];

  for (let iter = 0; iter < 10; iter += 1) {
    const genRel = pick(rng, generatedPaths);
    const genFull = join(repo, genRel);
    mkdirSync(dirname(genFull), { recursive: true });
    writeFileSync(genFull, `gen-${iter}\n`);
    assert.doesNotThrow(() => verifyPreparedTree(repo), `seed=${seed} iter=${iter} generated file triggered error`);

    const srcRel = pick(rng, sourceTargets);
    const srcFull = join(repo, srcRel);
    const isNew = srcRel === "src/extra.ts";
    writeFileSync(srcFull, `export const v = ${iter};\n`);
    assert.throws(
      () => verifyPreparedTree(repo),
      (err) => err instanceof Error && err.message.includes(srcRel),
      `seed=${seed} iter=${iter} failed to detect mutation of ${srcRel}`,
    );

    if (isNew) {
      unlinkSync(srcFull);
    } else {
      const orig = srcRel === "src/a.ts" ? "export const a = 1;\n" : "export const b = 2;\n";
      writeFileSync(srcFull, orig);
    }
    assert.doesNotThrow(() => verifyPreparedTree(repo), `seed=${seed} iter=${iter} revert did not restore cleanliness`);
  }
});

test("property: checkOverlayPatches enforces exact trailing-whitespace lines and canonical numeric prefix uniqueness", (t) => {
  const seed = resolveSeed(0x61003);
  const rng = mulberry32(seed);
  const root = mkdtempSync(join(tmpdir(), "xtwork-prop-patches-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  for (let iter = 0; iter < 250; iter += 1) {
    const caseDir = join(root, `c-${iter}`);
    const patchDir = join(caseDir, "overlay", "patches");
    mkdirSync(patchDir, { recursive: true });

    const eol = rng() < 0.5 ? "\n" : "\r\n";
    const lines = ["diff --git a/src/x.ts b/src/x.ts", "--- a/src/x.ts", "+++ b/src/x.ts", "@@ -1,3 +1,5 @@"];
    const expectedTrailing = [];
    const bodyLen = 3 + Math.floor(rng() * 8);
    for (let i = 0; i < bodyLen; i += 1) {
      const kind = Math.floor(rng() * 4);
      const trail = rng() < 0.4 ? (rng() < 0.5 ? " " : "\t") : "";
      if (kind === 0) {
        lines.push(`-old_${i}${trail}`);
      } else if (kind === 1) {
        lines.push(`+new_${i}${trail}`);
        if (trail) expectedTrailing.push(lines.length);
      } else if (kind === 2) {
        lines.push(` ctx_${i}${trail}`);
        if (trail) expectedTrailing.push(lines.length);
      } else {
        lines.push("");
      }
    }
    writeFileSync(join(patchDir, "099-sample.patch"), lines.join(eol));

    const num = 1 + Math.floor(rng() * 90);
    if (num !== 48) {
      const p1 = String(num).padStart(2, "0");
      const p2 = String(num).padStart(3 + Math.floor(rng() * 2), "0");
      if (p1 !== p2) {
        writeFileSync(join(patchDir, `${p1}-first.patch`), "+++ b/src/a.ts\n");
        writeFileSync(join(patchDir, `${p2}-second.patch`), "+++ b/src/b.ts\n");
      }
    }

    const errors = [];
    checkOverlayPatches(caseDir, errors);
    const trailingLines = errors
      .filter((e) => e.rule === "patch-trailing-whitespace")
      .map((e) => e.line)
      .sort((a, b) => a - b);
    assert.deepEqual(
      trailingLines,
      expectedTrailing,
      `seed=${seed} iter=${iter} trailing whitespace line mismatch`,
    );

    if (num !== 48) {
      const dupErrors = errors.filter((e) => e.rule === "duplicate-patch-prefix");
      assert.equal(
        dupErrors.length > 0,
        true,
        `seed=${seed} iter=${iter} expected canonical numeric collision for ${num}`,
      );
    }
    rmSync(caseDir, { recursive: true, force: true });
  }
});

test("property: R2 semver ordering, key confinement, NSIS escaping, and two-phase upload barrier", async (t) => {
  const seed = resolveSeed(0x61004);
  const rng = mulberry32(seed);
  const genSemver = () => `${Math.floor(rng() * 10)}.${Math.floor(rng() * 20)}.${Math.floor(rng() * 30)}`;

  for (let iter = 0; iter < 300; iter += 1) {
    const a = genSemver();
    const b = genSemver();
    const c = genSemver();
    assert.equal(compareSemver(a, a), 0, `seed=${seed} iter=${iter} semver reflexivity`);
    assert.equal(compareSemver(a, b), -compareSemver(b, a), `seed=${seed} iter=${iter} semver antisymmetry`);
    if (compareSemver(a, b) <= 0 && compareSemver(b, c) <= 0) {
      assert.ok(compareSemver(a, c) <= 0, `seed=${seed} iter=${iter} semver transitivity`);
    }

    const badKeys = [
      "../escape.tar.gz",
      "sub/app-1.0.0.tar.gz",
      "APP.TAR.GZ",
      "app-1.0.0.dmg",
      "update-win.exe",
      "app\x00.tar.gz",
    ];
    const bad = pick(rng, badKeys);
    assert.throws(
      () => assertSafeR2ObjectKey(CANONICAL_R2_UPDATE_PREFIX, bad),
      `seed=${seed} iter=${iter} accepted unsafe key ${bad}`,
    );

    const goodName = `xtwork-${iter}.tar.gz`;
    const safeKey = assertSafeR2ObjectKey(CANONICAL_R2_UPDATE_PREFIX, goodName);
    assert.equal(safeKey, `${CANONICAL_R2_UPDATE_PREFIX}/${goodName}`);

    const alphabet = ["a", "Z", "$", '"', "\\", "\r", "\n", "\t", "小", " ", "%", "`"];
    let raw = "";
    const len = 1 + Math.floor(rng() * 24);
    for (let i = 0; i < len; i += 1) raw += pick(rng, alphabet);
    const escaped = escapeNsisString(raw);
    assert.equal(/[\r\n\t]/.test(escaped), false, `seed=${seed} iter=${iter} raw control char in NSIS escape`);
    assert.equal(/(?<!\$\\)"/.test(escaped), false, `seed=${seed} iter=${iter} unescaped quote in ${escaped}`);
    const stripped = escaped.replace(/\$\$|\$\\["nrt]/g, "");
    assert.equal(/[$"\r\n\t]/.test(stripped), false, `seed=${seed} iter=${iter} unescaped NSIS token in ${escaped}`);
  }

  const stageDir = mkdtempSync(join(tmpdir(), "xtwork-prop-r2-"));
  t.after(() => rmSync(stageDir, { recursive: true, force: true }));

  for (let iter = 0; iter < 10; iter += 1) {
    const immCount = 1 + Math.floor(rng() * 3);
    const immutableFiles = [];
    for (let i = 0; i < immCount; i += 1) {
      const filename = `xtwork-0.2.${iter}-${i}.tar.gz`;
      const localPath = join(stageDir, filename);
      const buf = Buffer.from(`imm-${iter}-${i}`);
      writeFileSync(localPath, buf);
      immutableFiles.push({
        phase: "immutable",
        filename,
        localPath,
        key: `${CANONICAL_R2_UPDATE_PREFIX}/${filename}`,
        cacheControl: R2_IMMUTABLE_CACHE_CONTROL,
        size: buf.length,
        sha256: createHash("sha256").update(buf).digest("hex"),
      });
    }
    const manifestName = "update-darwin-arm64.json";
    const manifestPath = join(stageDir, `${iter}-${manifestName}`);
    const manifestBuf = Buffer.from(JSON.stringify({ version: `0.2.${iter + 1}` }));
    writeFileSync(manifestPath, manifestBuf);
    const manifestFiles = [
      {
        phase: "manifest",
        filename: manifestName,
        localPath: manifestPath,
        key: `${CANONICAL_R2_UPDATE_PREFIX}/${manifestName}`,
        cacheControl: R2_MANIFEST_CACHE_CONTROL,
        size: manifestBuf.length,
        sha256: createHash("sha256").update(manifestBuf).digest("hex"),
      },
    ];

    const plan = {
      ok: true,
      prefix: CANONICAL_R2_UPDATE_PREFIX,
      updateUrl: "https://updates.example.com/xtwork-v2/updates",
      version: `0.2.${iter + 1}`,
      immutableFiles,
      manifestFiles,
    };

    const failImmutable = rng() < 0.5;
    const failIdx = Math.floor(rng() * immCount);
    const phasesSeen = [];
    const runPlan = () =>
      executeR2UploadPlan(plan, {
        bucket: "bucket",
        accountId: "acct",
        accessKeyId: "ak",
        secretAccessKey: "sk",
        fetchImpl: async () => new Response("", { status: 404 }),
        headObject: async () => ({ exists: false }),
        uploadFile: async (op) => {
          phasesSeen.push(op.phase);
          if (failImmutable && op.phase === "immutable" && phasesSeen.length - 1 === failIdx) {
            throw new Error("simulated immutable upload failure");
          }
        },
      });

    if (failImmutable) {
      await assert.rejects(runPlan, /simulated immutable upload failure/);
      assert.equal(
        phasesSeen.includes("manifest"),
        false,
        `seed=${seed} iter=${iter} manifest uploaded despite immutable failure`,
      );
    } else {
      const res = await runPlan();
      assert.equal(res.ok, true);
      const firstManifest = phasesSeen.indexOf("manifest");
      const lastImmutable = phasesSeen.lastIndexOf("immutable");
      assert.ok(
        lastImmutable < firstManifest,
        `seed=${seed} iter=${iter} phase barrier violated: ${JSON.stringify(phasesSeen)}`,
      );
    }
  }
});
