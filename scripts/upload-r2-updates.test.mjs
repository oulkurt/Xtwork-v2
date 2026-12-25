import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveDesktopTarget } from "./desktop-packaging.mjs";
import {
  CANONICAL_R2_UPDATE_PREFIX,
  R2_IMMUTABLE_CACHE_CONTROL,
  R2_MANIFEST_CACHE_CONTROL,
  assertSafeR2ObjectKey,
  buildSingleTargetR2UploadPlan,
  executeR2UploadPlan,
  planStagedR2Uploads,
  validateR2UpdatePrefix,
} from "./release-verification.mjs";
import { runUploadR2Cli } from "./upload-r2-updates.mjs";

const SAMPLE_BRAND = {
  name: "小瞳 Work",
  displayName: "小瞳 Work v2",
  stageLabel: "Latest",
  version: "0.2.2",
  identifier: "cn.skykale.xtwork.v2",
  slug: "xtwork-v2",
  scheme: "xtwork-v2",
  repository: "oulkurt/Xtwork-v2",
  releaseRepository: "oulkurt/xiaotong-work-releases",
  downloadUrl: "https://xiaotongwork.skykale.cn/index.html",
  supportUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues",
  updateUrl: "https://xiaotongwork.skykale.cn/xtwork-v2/updates",
};

function createKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    publicKeyBase64: pubDer.subarray(pubDer.length - 32).toString("base64"),
    privateKey,
  };
}

function signBytes(bytes, privateKey) {
  const digest = createHash("sha256").update(bytes).digest();
  return cryptoSign(null, digest, privateKey).toString("base64");
}

function createSignedTargetUpdates(outDir, target, version, fromVersions, privateKey, updateUrl) {
  const archiveName = `xtwork-v2-${version}-${target}.tar.gz`;
  const archiveBytes = Buffer.alloc(1024, target.charCodeAt(0));
  writeFileSync(join(outDir, archiveName), archiveBytes);

  const deltas = [];
  const previous = [];
  for (const from of fromVersions) {
    const deltaName = `xtwork-v2-${from}-to-${version}-${target}.delta`;
    const deltaBytes = Buffer.from(`mygo delta 1\n${target}:${from}->${version}`);
    writeFileSync(join(outDir, deltaName), deltaBytes);
    deltas.push({
      from,
      url: `${updateUrl}/${deltaName}`,
      size: deltaBytes.byteLength,
      signature: signBytes(deltaBytes, privateKey),
    });
    previous.push({
      version: from,
      url: `${updateUrl}/xtwork-v2-${from}-${target}.tar.gz`,
      size: 900,
      signature: signBytes(Buffer.from(`prev-${target}-${from}`), privateKey),
    });
  }

  const manifestName = `update-${target}.json`;
  writeFileSync(
    join(outDir, manifestName),
    JSON.stringify(
      {
        version,
        url: `${updateUrl}/${archiveName}`,
        size: archiveBytes.byteLength,
        signature: signBytes(archiveBytes, privateKey),
        deltas,
        previous,
      },
      null,
      2,
    ),
  );
  return { archiveName, manifestName, deltas };
}

test("validateR2UpdatePrefix and assertSafeR2ObjectKey enforce strict xtwork-v2/updates isolation", () => {
  assert.equal(validateR2UpdatePrefix("xtwork-v2/updates"), CANONICAL_R2_UPDATE_PREFIX);
  assert.equal(
    validateR2UpdatePrefix("https://xiaotongwork.skykale.cn/xtwork-v2/updates"),
    CANONICAL_R2_UPDATE_PREFIX,
  );
  assert.equal(
    assertSafeR2ObjectKey("xtwork-v2/updates", "xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta"),
    "xtwork-v2/updates/xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta",
  );

  for (const badPrefix of [
    "",
    "/",
    "latest.yml",
    "latest-linux.yml",
    "latest.json",
    "xtwork-v2",
    "xtwork-v2/other",
    "xtwork-v2/updates/..",
    "/xtwork-v2/updates",
    "https://xiaotongwork.skykale.cn/",
    "https://xiaotongwork.skykale.cn/latest.yml",
    "http://xiaotongwork.skykale.cn/xtwork-v2/updates",
    "https://xiaotongwork.skykale.cn/xtwork-v2/updates?foo=1",
  ]) {
    assert.throws(() => validateR2UpdatePrefix(badPrefix), /Invalid R2|Refusing R2|must use https|query or fragment/);
  }

  for (const badFile of [
    "latest.yml",
    "latest-linux.yml",
    "latest.json",
    "app.blockmap",
    "../latest.yml",
    "nested/update-darwin-arm64.json",
    ".hidden",
  ]) {
    assert.throws(() => assertSafeR2ObjectKey("xtwork-v2/updates", badFile), /forbidden or unsafe/);
  }
});

test("buildSingleTargetR2UploadPlan uploads archive, deltas, and installer as immutable before no-store manifest", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-single-upload-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const target = resolveDesktopTarget("darwin", "arm64");
    createSignedTargetUpdates(dir, target.mygoReleaseDir, "0.2.2", ["0.2.1"], privateKey, SAMPLE_BRAND.updateUrl);
    const dmgName = "xtwork-v2-0.2.2-arm64.dmg";
    writeFileSync(join(dir, dmgName), Buffer.alloc(1024, 0x33));

    const plan = buildSingleTargetR2UploadPlan({
      releaseDir: dir,
      target,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(plan.ok, true, plan.errors.join("; "));

    const recorded = [];
    executeR2UploadPlan(plan, {
      bucket: "xtwork-downloads",
      accountId: "acc123",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      uploadFile: (op) => recorded.push({ filename: op.filename, key: op.key, cacheControl: op.cacheControl }),
    });

    assert.deepEqual(
      recorded.map((item) => item.filename),
      [
        "xtwork-v2-0.2.2-darwin-arm64.tar.gz",
        "xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta",
        dmgName,
        "update-darwin-arm64.json",
      ],
    );
    assert.deepEqual(
      recorded.map((item) => item.cacheControl),
      [
        R2_IMMUTABLE_CACHE_CONTROL,
        R2_IMMUTABLE_CACHE_CONTROL,
        R2_IMMUTABLE_CACHE_CONTROL,
        R2_MANIFEST_CACHE_CONTROL,
      ],
    );
    assert.equal(
      recorded.every((item) => item.key.startsWith("xtwork-v2/updates/")),
      true,
    );

    const partialRecorded = [];
    assert.throws(
      () =>
        executeR2UploadPlan(plan, {
          bucket: "xtwork-downloads",
          accountId: "acc123",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          uploadFile: (op) => {
            partialRecorded.push(op.filename);
            if (op.filename.endsWith(".delta")) {
              throw new Error("simulated network failure on delta");
            }
          },
        }),
      /simulated network failure on delta/,
    );
    assert.equal(partialRecorded.includes("update-darwin-arm64.json"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("planStagedR2Uploads and upload-r2-updates CLI enforce two-phase ordering across all three targets and reject unauthorized paths or tampered deltas", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-staged-r2-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const stageDir = join(dir, "stage-v0.2.2");
    const updatesDir = join(stageDir, "r2-updates", "xtwork-v2", "updates");
    mkdirSync(updatesDir, { recursive: true });

    for (const target of ["darwin-arm64", "windows-amd64", "linux-arm64"]) {
      createSignedTargetUpdates(updatesDir, target, "0.2.2", ["0.2.1"], privateKey, SAMPLE_BRAND.updateUrl);
    }
    writeFileSync(
      join(stageDir, "release-manifest.json"),
      JSON.stringify({
        version: "0.2.2",
        r2UpdatePrefix: "xtwork-v2/updates",
      }),
    );

    const dryRunRes = runUploadR2Cli(
      ["--stage-dir", stageDir, "--version", "0.2.2", "--dry-run"],
      { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
      { brand: SAMPLE_BRAND },
    );
    assert.equal(dryRunRes.ok, true);
    assert.equal(dryRunRes.dryRun, true);
    assert.equal(dryRunRes.targets.length, 3);
    assert.equal(dryRunRes.planned.length, 9);

    const firstManifestIdx = dryRunRes.planned.findIndex((op) => op.phase === "manifest");
    assert.equal(firstManifestIdx, 6);
    for (let i = 0; i < firstManifestIdx; i += 1) {
      assert.equal(dryRunRes.planned[i].phase, "immutable");
      assert.equal(dryRunRes.planned[i].cacheControl, R2_IMMUTABLE_CACHE_CONTROL);
      assert.equal(
        dryRunRes.planned[i].filename.endsWith(".tar.gz") || dryRunRes.planned[i].filename.endsWith(".delta"),
        true,
      );
    }
    for (let i = firstManifestIdx; i < dryRunRes.planned.length; i += 1) {
      assert.equal(dryRunRes.planned[i].phase, "manifest");
      assert.equal(dryRunRes.planned[i].cacheControl, R2_MANIFEST_CACHE_CONTROL);
      assert.equal(dryRunRes.planned[i].filename.startsWith("update-"), true);
    }

    const uploadedLog = [];
    const execRes = runUploadR2Cli(
      ["--stage-dir", stageDir, "--version", "0.2.2"],
      {
        XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64,
        R2_BUCKET: "xtwork-downloads",
        R2_ACCOUNT_ID: "acc123",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sk",
      },
      {
        brand: SAMPLE_BRAND,
        uploadFile: (op) => uploadedLog.push({ phase: op.phase, filename: op.filename, cacheControl: op.cacheControl }),
      },
    );
    assert.equal(execRes.uploaded.length, 9);
    assert.equal(uploadedLog.slice(0, 6).every((op) => op.phase === "immutable"), true);
    assert.equal(uploadedLog.slice(6).every((op) => op.phase === "manifest"), true);

    const cliDryRun = spawnSync(
      process.execPath,
      ["scripts/upload-r2-updates.mjs", "--stage-dir", stageDir, "--version", "0.2.2", "--dry-run", "--json"],
      {
        cwd: process.cwd(),
        env: { ...process.env, XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
        encoding: "utf8",
      },
    );
    assert.equal(cliDryRun.status, 0, cliDryRun.stderr || cliDryRun.stdout);
    const cliJson = JSON.parse(cliDryRun.stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.prefix, "xtwork-v2/updates");
    assert.equal(cliJson.operations.length, 9);

    assert.throws(
      () =>
        runUploadR2Cli(
          ["--stage-dir", stageDir, "--version", "0.2.2", "--prefix", "latest.yml", "--dry-run"],
          { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
          { brand: SAMPLE_BRAND },
        ),
      /unauthorized prefix/,
    );

    assert.throws(
      () =>
        runUploadR2Cli(
          ["--stage-dir", stageDir, "--version", "0.2.2", "--dry-run"],
          {},
          { brand: SAMPLE_BRAND },
        ),
      /XTWORK_UPDATE_PUBLIC_KEY/,
    );

    const rootLeakFile = join(stageDir, "r2-updates", "latest.yml");
    writeFileSync(rootLeakFile, "version: 0.1.20\n");
    const leakPlan = planStagedR2Uploads({
      stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
      expectedVersion: "0.2.2",
    });
    assert.equal(leakPlan.ok, false);
    assert.equal(leakPlan.errors.some((e) => e.includes("outside xtwork-v2/updates/")), true);
    rmSync(rootLeakFile);

    const strayDelta = join(updatesDir, "xtwork-v2-0.1.9-to-0.2.2-darwin-arm64.delta");
    writeFileSync(strayDelta, "unreferenced-delta");
    const strayPlan = planStagedR2Uploads({
      stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
      expectedVersion: "0.2.2",
    });
    assert.equal(strayPlan.ok, false);
    assert.equal(strayPlan.errors.some((e) => e.includes("Unreferenced file")), true);
    rmSync(strayDelta);

    const targetDelta = join(updatesDir, "xtwork-v2-0.2.1-to-0.2.2-linux-arm64.delta");
    writeFileSync(targetDelta, "tampered-delta-contents-mismatch");
    const tamperedPlan = planStagedR2Uploads({
      stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
      expectedVersion: "0.2.2",
    });
    assert.equal(tamperedPlan.ok, false);
    assert.equal(
      tamperedPlan.errors.some((e) => e.includes("Ed25519 signature verification failed") || e.includes("does not match delta file size")),
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
