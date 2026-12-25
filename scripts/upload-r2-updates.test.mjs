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
  stageReleaseBundle,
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

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function createSignedTargetUpdates(outDir, target, version, fromVersions, privateKey, updateUrl) {
  const normalizedBase = updateUrl.replace(/\/+$/, "");
  const archiveName = `xtwork-v2-${version}-${target}.tar.gz`;
  const archiveBytes = Buffer.alloc(1024, target.charCodeAt(0));
  writeFileSync(join(outDir, archiveName), archiveBytes);
  const archiveSha256 = sha256Hex(archiveBytes);

  const deltas = [];
  const deltaAudit = [];
  const previous = [];
  for (const from of fromVersions) {
    const deltaName = `xtwork-v2-${from}-to-${version}-${target}.delta`;
    const deltaBytes = Buffer.from(`mygo delta 1\n${target}:${from}->${version}`);
    writeFileSync(join(outDir, deltaName), deltaBytes);
    const deltaSha256 = sha256Hex(deltaBytes);
    const deltaUrl = `${normalizedBase}/${deltaName}`;
    deltas.push({
      from,
      url: deltaUrl,
      size: deltaBytes.byteLength,
      signature: signBytes(deltaBytes, privateKey),
    });
    deltaAudit.push({
      filename: deltaName,
      from,
      url: deltaUrl,
      size: deltaBytes.byteLength,
      sha256: deltaSha256,
    });
    previous.push({
      version: from,
      url: `${normalizedBase}/xtwork-v2-${from}-${target}.tar.gz`,
      size: 900,
      signature: signBytes(Buffer.from(`prev-${target}-${from}`), privateKey),
    });
  }

  const manifestName = `update-${target}.json`;
  const manifestObj = {
    version,
    url: `${normalizedBase}/${archiveName}`,
    size: archiveBytes.byteLength,
    signature: signBytes(archiveBytes, privateKey),
  };
  if (deltas.length > 0) manifestObj.deltas = deltas;
  if (previous.length > 0) manifestObj.previous = previous;
  writeFileSync(join(outDir, manifestName), JSON.stringify(manifestObj, null, 2));

  return {
    target,
    manifest: manifestName,
    archive: archiveName,
    url: manifestObj.url,
    size: archiveBytes.byteLength,
    sha256: archiveSha256,
    deltas: deltaAudit,
  };
}

function createVerifiedStageDir(baseDir, { targets, version, fromVersions, privateKey, updateUrl, mode = "release", overrides = {} }) {
  const stageDir = join(baseDir, `stage-${version}-${Math.random().toString(16).slice(2, 8)}`);
  const updatesDir = join(stageDir, "r2-updates", "xtwork-v2", "updates");
  mkdirSync(updatesDir, { recursive: true });
  const signedUpdateAssets = targets.map((target) =>
    createSignedTargetUpdates(updatesDir, target, version, fromVersions, privateKey, updateUrl),
  );
  const releaseManifest = {
    schemaVersion: 1,
    mode,
    manualUpdateOnly: false,
    verified: true,
    version,
    r2UpdatePrefix: CANONICAL_R2_UPDATE_PREFIX,
    signedUpdateAssets,
    errors: [],
    warnings: [],
    ...overrides,
  };
  writeFileSync(join(stageDir, "release-manifest.json"), JSON.stringify(releaseManifest, null, 2));
  return { stageDir, updatesDir, releaseManifest, signedUpdateAssets };
}

function mockFetchStatus(status, bodyObj = null) {
  return async () => ({
    status,
    json: async () => {
      if (bodyObj instanceof Error) throw bodyObj;
      return bodyObj;
    },
  });
}

function mockHeadNotFound() {
  return async () => ({ exists: false });
}

test("validateR2UpdatePrefix and assertSafeR2ObjectKey enforce strict xtwork-v2/updates isolation and reject installers", () => {
  assert.equal(validateR2UpdatePrefix("xtwork-v2/updates"), CANONICAL_R2_UPDATE_PREFIX);
  assert.equal(
    validateR2UpdatePrefix("https://xiaotongwork.skykale.cn/xtwork-v2/updates/"),
    CANONICAL_R2_UPDATE_PREFIX,
  );
  assert.equal(
    assertSafeR2ObjectKey("xtwork-v2/updates", "xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta"),
    "xtwork-v2/updates/xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta",
  );
  assert.equal(
    assertSafeR2ObjectKey("xtwork-v2/updates", "update-darwin-arm64.json"),
    "xtwork-v2/updates/update-darwin-arm64.json",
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
    "xtwork-v2-0.2.2-arm64.dmg",
    "xtwork-v2-setup-0.2.2-amd64.exe",
  ]) {
    assert.throws(() => assertSafeR2ObjectKey("xtwork-v2/updates", badFile), /forbidden or unsafe/);
  }
});

test("buildSingleTargetR2UploadPlan uploads only archive and deltas as immutable before no-store manifest (never installers)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-single-upload-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const target = resolveDesktopTarget("darwin", "arm64");
    createSignedTargetUpdates(dir, target.mygoReleaseDir, "0.2.2", ["0.2.1"], privateKey, SAMPLE_BRAND.updateUrl);
    writeFileSync(join(dir, "xtwork-v2-0.2.2-arm64.dmg"), Buffer.alloc(1024, 0x33));

    const plan = buildSingleTargetR2UploadPlan({
      releaseDir: dir,
      target,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(plan.ok, true, plan.errors.join("; "));
    assert.equal(plan.immutableFiles.every((op) => /^[0-9a-f]{64}$/.test(op.sha256) && op.size > 0), true);

    const recorded = [];
    await executeR2UploadPlan(plan, {
      bucket: "xtwork-downloads",
      accountId: "acc123",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      fetchImpl: mockFetchStatus(404),
      headObject: mockHeadNotFound(),
      uploadFile: (op) => recorded.push({ filename: op.filename, key: op.key, cacheControl: op.cacheControl }),
    });

    assert.deepEqual(
      recorded.map((item) => item.filename),
      [
        "xtwork-v2-0.2.2-darwin-arm64.tar.gz",
        "xtwork-v2-0.2.1-to-0.2.2-darwin-arm64.delta",
        "update-darwin-arm64.json",
      ],
    );
    assert.deepEqual(
      recorded.map((item) => item.cacheControl),
      [
        R2_IMMUTABLE_CACHE_CONTROL,
        R2_IMMUTABLE_CACHE_CONTROL,
        R2_MANIFEST_CACHE_CONTROL,
      ],
    );

    const partialRecorded = [];
    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          bucket: "xtwork-downloads",
          accountId: "acc123",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          fetchImpl: mockFetchStatus(404),
          headObject: mockHeadNotFound(),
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

test("planStagedR2Uploads strictly enforces release-manifest.json verification gate, mode opt-in, and full asset hash parity", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-manifest-gate-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const targets = ["darwin-arm64", "windows-amd64", "linux-arm64"];

    const valid = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
    });
    rmSync(join(valid.stageDir, "release-manifest.json"));
    const missingManifest = planStagedR2Uploads({
      stageDir: valid.stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(missingManifest.ok, false);
    assert.equal(missingManifest.errors.some((e) => e.includes("Missing required release-manifest.json")), true);

    const unverified = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
      overrides: { verified: false, errors: ["macOS notarization failed"] },
    });
    const unverifiedPlan = planStagedR2Uploads({
      stageDir: unverified.stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(unverifiedPlan.ok, false);
    assert.equal(unverifiedPlan.errors.some((e) => e.includes("verified !== true")), true);
    assert.equal(unverifiedPlan.errors.some((e) => e.includes("non-empty or invalid errors")), true);

    const manualOnly = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: [],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
      overrides: { manualUpdateOnly: true },
    });
    assert.equal(
      planStagedR2Uploads({ stageDir: manualOnly.stageDir, brand: SAMPLE_BRAND, publicKeyBase64 }).ok,
      false,
    );

    const candidate = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
      mode: "candidate",
    });
    const candidateBlocked = planStagedR2Uploads({
      stageDir: candidate.stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(candidateBlocked.ok, false);
    assert.equal(candidateBlocked.errors.some((e) => e.includes('mode "candidate" is not allowed')), true);

    const candidateAllowed = await runUploadR2Cli(
      ["--stage-dir", candidate.stageDir, "--allow-candidate-signed-updates", "--dry-run"],
      { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
      { brand: SAMPLE_BRAND },
    );
    assert.equal(candidateAllowed.ok, true);
    assert.equal(candidateAllowed.mode, "candidate");

    const unverifiedCandidate = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
      mode: "candidate",
      overrides: { verified: false, errors: ["broken"] },
    });
    assert.equal(
      planStagedR2Uploads({
        stageDir: unverifiedCandidate.stageDir,
        brand: SAMPLE_BRAND,
        publicKeyBase64,
        allowCandidateSignedUpdates: true,
      }).ok,
      false,
    );

    const targetMismatch = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
    });
    targetMismatch.releaseManifest.signedUpdateAssets = targetMismatch.signedUpdateAssets.slice(0, 2);
    writeFileSync(
      join(targetMismatch.stageDir, "release-manifest.json"),
      JSON.stringify(targetMismatch.releaseManifest, null, 2),
    );
    const extraTargetPlan = planStagedR2Uploads({
      stageDir: targetMismatch.stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(extraTargetPlan.ok, false);
    assert.equal(extraTargetPlan.errors.some((e) => e.includes("not listed in release-manifest.json")), true);

    const hashDrift = createVerifiedStageDir(dir, {
      targets,
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
    });
    hashDrift.releaseManifest.signedUpdateAssets[0].deltas[0].sha256 = "0".repeat(64);
    writeFileSync(
      join(hashDrift.stageDir, "release-manifest.json"),
      JSON.stringify(hashDrift.releaseManifest, null, 2),
    );
    const hashDriftPlan = planStagedR2Uploads({
      stageDir: hashDrift.stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(hashDriftPlan.ok, false);
    assert.equal(hashDriftPlan.errors.some((e) => e.includes("delta metadata")), true);

    const failedDistDir = join(dir, "failed-dist");
    mkdirSync(join(failedDistDir, "linux-arm64"), { recursive: true });
    createSignedTargetUpdates(
      join(failedDistDir, "linux-arm64"),
      "linux-arm64",
      "0.2.2",
      [],
      privateKey,
      SAMPLE_BRAND.updateUrl,
    );
    const failedStageDir = join(dir, "failed-stage");
    const failedStaged = stageReleaseBundle({
      distDir: failedDistDir,
      stageDir: failedStageDir,
      brand: SAMPLE_BRAND,
      targets: ["linux-arm64"],
      mode: "release",
      publicKeyBase64,
      requireAllPublicInstallers: true,
    });
    assert.equal(failedStaged.ok, false);
    assert.equal(failedStaged.manifest.verified, false);
    const blockedFailedStage = planStagedR2Uploads({
      stageDir: failedStageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(blockedFailedStage.ok, false);
    assert.equal(blockedFailedStage.errors.some((e) => e.includes("verified !== true")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executeR2UploadPlan enforces immutable head-object idempotent skip, overwrite rejection, and online anti-downgrade guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-r2-guards-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const { stageDir, signedUpdateAssets } = createVerifiedStageDir(dir, {
      targets: ["darwin-arm64", "linux-arm64"],
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
    });
    const plan = planStagedR2Uploads({
      stageDir,
      brand: SAMPLE_BRAND,
      publicKeyBase64,
    });
    assert.equal(plan.ok, true, plan.errors.join("; "));

    const baseCreds = {
      bucket: "xtwork-downloads",
      accountId: "acc123",
      accessKeyId: "ak",
      secretAccessKey: "sk",
    };

    const existingArchive = signedUpdateAssets[0];
    const uploadedOnSkip = [];
    const skipRes = await executeR2UploadPlan(plan, {
      ...baseCreds,
      fetchImpl: mockFetchStatus(200, { version: "0.2.1" }),
      headObject: async (op) => {
        if (op.filename === existingArchive.archive) {
          return {
            exists: true,
            contentLength: existingArchive.size,
            metadata: { SHA256: existingArchive.sha256.toUpperCase() },
          };
        }
        return { exists: false };
      },
      uploadFile: (op) => uploadedOnSkip.push(op.filename),
    });
    assert.equal(skipRes.skippedImmutable.length, 1);
    assert.equal(skipRes.skippedImmutable[0].filename, existingArchive.archive);
    assert.equal(uploadedOnSkip.includes(existingArchive.archive), false);
    assert.equal(uploadedOnSkip.includes("update-darwin-arm64.json"), true);

    const conflictUploads = [];
    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(404),
          headObject: async (op) => {
            if (op.filename === existingArchive.archive) {
              return {
                exists: true,
                contentLength: existingArchive.size,
                metadata: { sha256: "f".repeat(64) },
              };
            }
            return { exists: false };
          },
          uploadFile: (op) => conflictUploads.push(op.filename),
        }),
      /Refusing to overwrite existing immutable R2 object/,
    );
    assert.equal(conflictUploads.length, 0);

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(404),
          headObject: async () => ({
            exists: true,
            contentLength: existingArchive.size,
            metadata: {},
          }),
          uploadFile: () => {
            throw new Error("should not upload");
          },
        }),
      /Refusing to overwrite existing immutable R2 object/,
    );

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(404),
          headObject: async () => {
            throw new Error("aws s3api head-object failed: 403 Forbidden");
          },
          uploadFile: () => {
            throw new Error("should not upload");
          },
        }),
      /403 Forbidden/,
    );

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          allowRepublish: true,
          fetchImpl: mockFetchStatus(200, { version: "0.2.3" }),
          headObject: mockHeadNotFound(),
          uploadFile: () => {
            throw new Error("should not upload on downgrade");
          },
        }),
      /Refusing downgrade/,
    );

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(200, { version: "0.2.2" }),
          headObject: mockHeadNotFound(),
          uploadFile: () => {
            throw new Error("should not upload same version without allowRepublish");
          },
        }),
      /Refusing to republish existing version 0\.2\.2/,
    );

    const republishUploads = [];
    const republishRes = await executeR2UploadPlan(plan, {
      ...baseCreds,
      allowRepublish: true,
      fetchImpl: mockFetchStatus(200, { version: "0.2.2" }),
      headObject: mockHeadNotFound(),
      uploadFile: (op) => republishUploads.push(op.filename),
    });
    assert.equal(republishRes.ok, true);
    assert.equal(republishUploads.length, 6);

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(503),
          headObject: mockHeadNotFound(),
          uploadFile: () => {
            throw new Error("should not upload on 503");
          },
        }),
      /Unexpected HTTP 503/,
    );

    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          fetchImpl: mockFetchStatus(200, new SyntaxError("Unexpected token")),
          headObject: mockHeadNotFound(),
          uploadFile: () => {
            throw new Error("should not upload on invalid JSON");
          },
        }),
      /Invalid JSON in published manifest/,
    );

    const tamperedFilePath = plan.immutableFiles[0].localPath;
    writeFileSync(tamperedFilePath, Buffer.alloc(1024, 0x99));
    await assert.rejects(
      () =>
        executeR2UploadPlan(plan, {
          ...baseCreds,
          dryRun: true,
        }),
      /changed after verification/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upload-r2-updates CLI enforces two-phase ordering across all three targets, rejects --version, and rejects unauthorized paths or tampered deltas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-staged-r2-"));
  try {
    const { publicKeyBase64, privateKey } = createKeypair();
    const { stageDir, updatesDir } = createVerifiedStageDir(dir, {
      targets: ["darwin-arm64", "windows-amd64", "linux-arm64"],
      version: "0.2.2",
      fromVersions: ["0.2.1"],
      privateKey,
      updateUrl: SAMPLE_BRAND.updateUrl,
    });

    await assert.rejects(
      () =>
        runUploadR2Cli(
          ["--stage-dir", stageDir, "--version", "0.2.2", "--dry-run"],
          { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
          { brand: SAMPLE_BRAND },
        ),
      /Unknown or malformed CLI flag "--version"/,
    );

    const dryRunRes = await runUploadR2Cli(
      ["--stage-dir", stageDir, "--dry-run"],
      { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
      { brand: SAMPLE_BRAND },
    );
    assert.equal(dryRunRes.ok, true);
    assert.equal(dryRunRes.dryRun, true);
    assert.equal(dryRunRes.version, "0.2.2");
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
    const execRes = await runUploadR2Cli(
      ["--stage-dir", stageDir],
      {
        XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64,
        R2_BUCKET: "xtwork-downloads",
        R2_ACCOUNT_ID: "acc123",
        R2_ACCESS_KEY_ID: "ak",
        R2_SECRET_ACCESS_KEY: "sk",
      },
      {
        brand: SAMPLE_BRAND,
        fetchImpl: mockFetchStatus(404),
        headObject: mockHeadNotFound(),
        uploadFile: (op) => uploadedLog.push({ phase: op.phase, filename: op.filename, cacheControl: op.cacheControl }),
      },
    );
    assert.equal(execRes.uploaded.length, 9);
    assert.equal(uploadedLog.slice(0, 6).every((op) => op.phase === "immutable"), true);
    assert.equal(uploadedLog.slice(6).every((op) => op.phase === "manifest"), true);

    const cliDryRun = spawnSync(
      process.execPath,
      ["scripts/upload-r2-updates.mjs", "--stage-dir", stageDir, "--dry-run", "--json"],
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
    assert.equal(cliJson.version, "0.2.2");
    assert.equal(cliJson.operations.length, 9);

    await assert.rejects(
      () =>
        runUploadR2Cli(
          ["--stage-dir", stageDir, "--prefix", "latest.yml", "--dry-run"],
          { XTWORK_UPDATE_PUBLIC_KEY: publicKeyBase64 },
          { brand: SAMPLE_BRAND },
        ),
      /unauthorized prefix/,
    );

    await assert.rejects(
      () =>
        runUploadR2Cli(
          ["--stage-dir", stageDir, "--dry-run"],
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
