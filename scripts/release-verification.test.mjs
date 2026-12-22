import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveDesktopTarget } from "./desktop-packaging.mjs";
import {
  WINDOWS_BUILD_EVIDENCE_FILENAME,
  assertSafeEmptyStageDir,
  compareOsVersions,
  expectedPublicReleaseAssets,
  inspectWindowsReleaseArtifacts,
  isForbiddenPublicReleaseFile,
  parseCodesignDetails,
  parseEntitlementsSummary,
  parseOtoolMachOInfo,
  parseReleaseBuildOptions,
  parseSecurityIdentities,
  parseWindowsAuthenticodeResult,
  renderWindowsInstallerEntryNsh,
  stageReleaseBundle,
  validateReleasePreflight,
  validateWindowsAttestationPayload,
  validateWindowsInstallerGuardScript,
  validateWindowsReleaseProof,
  verifyEd25519UpdateManifest,
  verifyInstallerArtifactFormat,
} from "./release-verification.mjs";

const SAMPLE_BRAND = {
  name: "小瞳 Work",
  displayName: "小瞳 Work v2",
  stageLabel: "Latest",
  version: "0.2.0",
  identifier: "cn.skykale.xtwork.v2",
  slug: "xtwork-v2",
  scheme: "xtwork-v2",
  repository: "oulkurt/Xtwork-v2",
  releaseRepository: "oulkurt/xiaotong-work-releases",
  feedbackRepository: "oulkurt/Xtwork-v2-feedback",
  feedbackApiUrl: "https://feedback.skykale.cn",
  downloadUrl: "https://xiaotongwork.skykale.cn/index.html",
  supportUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues",
  updateUrl: "https://xiaotongwork.skykale.cn/xtwork-v2/updates",
};

function fakeValidDmgBytes() {
  const buf = Buffer.alloc(1024, 0);
  buf.write("koly", 512, "ascii");
  return buf;
}

function fakeValidPeBytes() {
  const buf = Buffer.alloc(128, 0);
  buf.set([0x4d, 0x5a], 0);
  buf.writeUInt32LE(64, 60);
  buf.set([0x50, 0x45, 0x00, 0x00], 64);
  buf.writeUInt16LE(0x8664, 68);
  return buf;
}

function fakeValidDebBytes() {
  return Buffer.from("!<arch>\ndebian-binary/  0           0     0     100644  4         `\n2.0\n", "latin1");
}

function fakeValidRpmBytes() {
  const buf = Buffer.alloc(128, 0);
  buf.set([0xed, 0xab, 0xee, 0xdb], 0);
  return buf;
}

function fakeValidGzipBytes() {
  const buf = Buffer.alloc(32, 0);
  buf.set([0x1f, 0x8b, 0x08], 0);
  return buf;
}

test("validateReleasePreflight allows local candidate macOS build without certs and stops formal release safely when missing", () => {
  const macTarget = resolveDesktopTarget("darwin", "arm64");
  const candidateOpts = parseReleaseBuildOptions([], {});
  const candidate = validateReleasePreflight({
    target: macTarget,
    brand: SAMPLE_BRAND,
    options: candidateOpts,
    env: {},
    availableIdentities: [],
  });
  assert.equal(candidate.ok, true);
  assert.equal(candidate.warnings.length > 0, true);

  const releaseOpts = parseReleaseBuildOptions(["--release"], {});
  const releaseMissing = validateReleasePreflight({
    target: macTarget,
    brand: SAMPLE_BRAND,
    options: releaseOpts,
    env: {},
    availableIdentities: [],
  });
  assert.equal(releaseMissing.ok, false);
  assert.equal(
    releaseMissing.errors.some((e) => e.includes("XTWORK_MACOS_SIGN_IDENTITY")),
    true,
  );
  assert.equal(
    releaseMissing.errors.some((e) => e.includes("XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE")),
    true,
  );
  assert.equal(
    releaseMissing.errors.some((e) => e.includes("XTWORK_UPDATE_PUBLIC_KEY")),
    true,
  );

  const zeroCertEnv = {
    XTWORK_MACOS_SIGN_IDENTITY: "Developer ID Application: Example (TEAM123)",
    XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE: "xtwork-notary",
    XTWORK_UPDATE_PUBLIC_KEY: "pub",
    MYGO_UPDATER_PRIVATE_KEY: "priv",
  };
  const zeroCertCheck = validateReleasePreflight({
    target: macTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--release"], zeroCertEnv),
    env: zeroCertEnv,
    availableIdentities: [],
  });
  assert.equal(zeroCertCheck.ok, false);
  assert.equal(
    zeroCertCheck.errors.some((e) => e.includes("0 valid codesigning identities")),
    true,
  );

  const validIdentities = parseSecurityIdentities(
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example (TEAM123)"\n     1 valid identities found\n',
  );
  const validRelease = validateReleasePreflight({
    target: macTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--release"], zeroCertEnv),
    env: zeroCertEnv,
    availableIdentities: validIdentities,
  });
  assert.equal(validRelease.ok, true);
  assert.deepEqual(validRelease.errors, []);
});

test("validateReleasePreflight rejects Alpha stageLabel, prerelease version, supportUrl pointing to release repo, and half-configured update keys", () => {
  const linuxTarget = resolveDesktopTarget("linux", "arm64");
  const badBrand = {
    ...SAMPLE_BRAND,
    version: "0.2.0-alpha.1",
    stageLabel: "Alpha",
    supportUrl: "https://github.com/oulkurt/xiaotong-work-releases/issues",
    downloadUrl: "https://t3.codes/download",
  };
  const res = validateReleasePreflight({
    target: linuxTarget,
    brand: badBrand,
    options: parseReleaseBuildOptions(["--release"], { XTWORK_UPDATE_PUBLIC_KEY: "only-pub" }),
    env: { XTWORK_UPDATE_PUBLIC_KEY: "only-pub" },
    availableIdentities: [],
  });
  assert.equal(res.ok, false);
  assert.equal(res.errors.some((e) => e.includes("stable X.Y.Z")), true);
  assert.equal(res.errors.some((e) => e.includes("stageLabel")), true);
  assert.equal(res.errors.some((e) => e.includes("must not point to release repository")), true);
  assert.equal(res.errors.some((e) => e.includes("t3.codes")), true);
  assert.equal(res.errors.some((e) => e.includes("MYGO_UPDATER_PRIVATE_KEY")), true);
});

test("parseOtoolMachOInfo, parseCodesignDetails, and parseEntitlementsSummary detect minos drift, local paths, adhoc, and disallowed entitlements", () => {
  const sampleOtool = [
    "Load command 4",
    "          cmd LC_ID_DYLIB",
    "      cmdsize 72",
    "         name @loader_path/libxtwork-eventkit.dylib (offset 24)",
    "Load command 9",
    "      cmd LC_BUILD_VERSION",
    "  cmdsize 32",
    " platform 1",
    "    minos 13.5",
    "      sdk 27.3",
  ].join("\n");
  const info = parseOtoolMachOInfo(sampleOtool);
  assert.deepEqual(info.minOsList, ["13.5"]);
  assert.equal(info.installName, "@loader_path/libxtwork-eventkit.dylib");
  assert.equal(compareOsVersions("13.5", "13.5"), 0);
  assert.equal(compareOsVersions("27.3", "13.5") > 0, true);
  assert.equal(compareOsVersions("11.0", "13.5") < 0, true);

  const adhoc = parseCodesignDetails("Signature=adhoc\nCodeDirectory v=20400 size=100 flags=0x2(adhoc)\nTeamIdentifier=not set\n");
  assert.equal(adhoc.isAdhoc, true);
  assert.equal(adhoc.hasHardenedRuntime, false);
  assert.equal(adhoc.hasTimestamp, false);

  const devId = parseCodesignDetails(
    "Authority=Developer ID Application: Example (TEAM123)\nCodeDirectory v=20500 size=200 flags=0x10000(runtime)\nTeamIdentifier=TEAM123\nTimestamp=Dec 22, 2026 at 19:00:00\n",
  );
  assert.equal(devId.isAdhoc, false);
  assert.equal(devId.hasHardenedRuntime, true);
  assert.equal(devId.hasTimestamp, true);
  assert.equal(devId.teamIdentifier, "TEAM123");

  const unsafeEnt = parseEntitlementsSummary(
    "<dict><key>com.apple.security.cs.allow-jit</key><true/><key>com.apple.security.get-task-allow</key><true/><key>com.apple.security.cs.disable-library-validation</key><true/><key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/></dict>",
  );
  assert.equal(unsafeEnt.hasGetTaskAllow, true);
  assert.deepEqual(unsafeEnt.forbiddenHardenedEntitlements, [
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.cs.allow-unsigned-executable-memory",
  ]);

  const safeEnt = parseEntitlementsSummary(
    "<dict><key>com.apple.security.cs.allow-jit</key><true/></dict>",
  );
  assert.equal(safeEnt.hasGetTaskAllow, false);
  assert.deepEqual(safeEnt.forbiddenHardenedEntitlements, []);
});

test("verifyEd25519UpdateManifest verifies valid mygo Ed25519 signature and rejects missing key, tampered archive, or unisolated URL", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-update-sig-"));
  try {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubDer = publicKey.export({ format: "der", type: "spki" });
    const rawPubBase64 = pubDer.subarray(pubDer.length - 32).toString("base64");

    const archiveName = "xtwork-v2-0.2.0-darwin-arm64.tar.gz";
    const archivePath = join(dir, archiveName);
    const payload = Buffer.from("fake-tar-gz-content-v0.2.0");
    writeFileSync(archivePath, payload);

    const digest = createHash("sha256").update(payload).digest();
    const signature = cryptoSign(null, digest, privateKey).toString("base64");
    const manifestPath = join(dir, "update-darwin-arm64.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: "0.2.0",
        url: `${SAMPLE_BRAND.updateUrl}/${archiveName}`,
        size: payload.byteLength,
        signature,
      }),
    );

    const missingKey = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64: "",
      expectedVersion: "0.2.0",
      expectedUpdateUrl: SAMPLE_BRAND.updateUrl,
      expectedTarget: "darwin-arm64",
      expectedSlug: "xtwork-v2",
      requireSignatureVerification: true,
    });
    assert.equal(missingKey.ok, false);
    assert.equal(missingKey.errors.some((e) => e.includes("XTWORK_UPDATE_PUBLIC_KEY")), true);

    const okResult = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64: rawPubBase64,
      expectedVersion: "0.2.0",
      expectedUpdateUrl: SAMPLE_BRAND.updateUrl,
      expectedTarget: "darwin-arm64",
      expectedSlug: "xtwork-v2",
    });
    assert.equal(okResult.ok, true);

    writeFileSync(archivePath, Buffer.from("tampered-tar-gz-content-00"));
    const tampered = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64: rawPubBase64,
      expectedVersion: "0.2.0",
      expectedUpdateUrl: SAMPLE_BRAND.updateUrl,
      expectedTarget: "darwin-arm64",
      expectedSlug: "xtwork-v2",
    });
    assert.equal(tampered.ok, false);
    assert.equal(tampered.errors.some((e) => e.includes("Ed25519 signature verification failed")), true);

    writeFileSync(archivePath, payload);
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: "0.2.0",
        url: `https://xiaotongwork.skykale.cn/${archiveName}`,
        size: payload.byteLength,
        signature,
      }),
    );
    const leakedRoot = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64: rawPubBase64,
      expectedVersion: "0.2.0",
      expectedUpdateUrl: SAMPLE_BRAND.updateUrl,
      expectedTarget: "darwin-arm64",
      expectedSlug: "xtwork-v2",
    });
    assert.equal(leakedRoot.ok, false);
    assert.equal(leakedRoot.errors.some((e) => e.includes("/xtwork-v2/")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertSafeEmptyStageDir refuses non-empty dirs, ancestors, distDir, root, and symlinks without deleting marker files", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "xtwork-safe-stage-"));
  try {
    const distDir = join(rootDir, "dist");
    const nonEmptyDir = join(rootDir, "existing-user-data");
    const sentinel = join(nonEmptyDir, "keep-me.txt");
    const emptyTarget = join(rootDir, "fresh-empty");
    const symlinkDir = join(rootDir, "link-stage");
    mkdirSync(distDir, { recursive: true });
    mkdirSync(nonEmptyDir, { recursive: true });
    mkdirSync(emptyTarget, { recursive: true });
    writeFileSync(sentinel, "do-not-delete");
    symlinkSync(emptyTarget, symlinkDir);

    assert.throws(
      () => assertSafeEmptyStageDir(nonEmptyDir, { distDir, repoRoot: rootDir }),
      /non-empty directory/,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "do-not-delete");

    assert.throws(
      () => assertSafeEmptyStageDir(rootDir, { distDir, repoRoot: rootDir }),
      /protected path/,
    );
    assert.throws(
      () => assertSafeEmptyStageDir(distDir, { distDir, repoRoot: rootDir }),
      /protected path|source distDir/,
    );
    assert.throws(
      () => assertSafeEmptyStageDir(join(distDir, "sub"), { distDir, repoRoot: rootDir }),
      /inside source distDir/,
    );
    assert.throws(
      () => assertSafeEmptyStageDir("/", { distDir, repoRoot: rootDir }),
      /filesystem root/,
    );
    assert.throws(
      () => assertSafeEmptyStageDir(symlinkDir, { distDir, repoRoot: rootDir }),
      /symlink/,
    );
    assert.equal(readFileSync(sentinel, "utf8"), "do-not-delete");

    const okEmpty = assertSafeEmptyStageDir(emptyTarget, { distDir, repoRoot: rootDir });
    assert.ok(okEmpty.endsWith("fresh-empty"));
    const okNew = assertSafeEmptyStageDir(join(rootDir, "brand-new-stage"), { distDir, repoRoot: rootDir });
    assert.ok(okNew.endsWith("brand-new-stage"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("stageReleaseBundle stages valid candidate installers, refuses unsigned release mode, and validates real binary headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-stage-bundle-"));
  try {
    const distDir = join(dir, "dist");
    mkdirSync(join(distDir, "darwin-arm64"), { recursive: true });
    mkdirSync(join(distDir, "windows-amd64"), { recursive: true });
    mkdirSync(join(distDir, "linux-arm64"), { recursive: true });

    const expected = expectedPublicReleaseAssets(SAMPLE_BRAND);
    assert.deepEqual(
      expected.required.map((item) => item.filename),
      [
        "xtwork-v2-0.2.0-arm64.dmg",
        "xtwork-v2-setup-0.2.0-amd64.exe",
        "xtwork-v2_0.2.0_arm64.deb",
        "xtwork-v2-0.2.0-1.aarch64.rpm",
      ],
    );

    writeFileSync(join(distDir, "darwin-arm64", "xtwork-v2-0.2.0-arm64.dmg"), fakeValidDmgBytes());
    writeFileSync(join(distDir, "windows-amd64", "xtwork-v2-setup-0.2.0-amd64.exe"), fakeValidPeBytes());
    writeFileSync(join(distDir, "windows-amd64", "latest.yml"), "legacy-should-not-stage");
    writeFileSync(join(distDir, "linux-arm64", "xtwork-v2_0.2.0_arm64.deb"), fakeValidDebBytes());
    writeFileSync(join(distDir, "linux-arm64", "xtwork-v2-0.2.0-1.aarch64.rpm"), fakeValidRpmBytes());
    writeFileSync(join(distDir, "linux-arm64", "xtwork-v2-0.2.0-linux-arm64.tar.gz"), fakeValidGzipBytes());
    writeFileSync(join(distDir, "linux-arm64", "PKGBUILD"), "pkgbuild-should-not-stage");

    assert.equal(isForbiddenPublicReleaseFile("latest.yml"), true);
    assert.equal(isForbiddenPublicReleaseFile("latest-linux.yml"), true);
    assert.equal(isForbiddenPublicReleaseFile("Xiaotong-Work-0.1.20-arm64-mac.dmg"), true);
    assert.equal(isForbiddenPublicReleaseFile("bundle.js.map"), true);
    assert.equal(isForbiddenPublicReleaseFile("xtwork-v2-0.2.0-arm64.dmg"), false);

    const candidateStage = join(dir, "candidate-stage");
    const candidateResult = stageReleaseBundle({
      distDir,
      stageDir: candidateStage,
      brand: SAMPLE_BRAND,
      mode: "candidate",
      requireAllPublicInstallers: true,
    });
    assert.equal(candidateResult.ok, true, candidateResult.errors.join("; "));
    assert.equal(existsSync(join(candidateStage, "github-release", "xtwork-v2-0.2.0-arm64.dmg")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "xtwork-v2-setup-0.2.0-amd64.exe")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "xtwork-v2_0.2.0_arm64.deb")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "xtwork-v2-0.2.0-1.aarch64.rpm")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "xtwork-v2-0.2.0-linux-arm64.tar.gz")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "SHA256SUMS.txt")), true);
    assert.equal(existsSync(join(candidateStage, "github-release", "latest.yml")), false);
    assert.equal(existsSync(join(candidateStage, "github-release", "PKGBUILD")), false);
    const sums = readFileSync(join(candidateStage, "github-release", "SHA256SUMS.txt"), "utf8");
    assert.equal(sums.includes("xtwork-v2-0.2.0-arm64.dmg"), true);

    const releaseStage = join(dir, "release-stage-unverified");
    const unverifiedRelease = stageReleaseBundle({
      distDir,
      stageDir: releaseStage,
      brand: SAMPLE_BRAND,
      mode: "release",
      requireAllPublicInstallers: true,
    });
    assert.equal(unverifiedRelease.ok, false);
    assert.equal(unverifiedRelease.errors.length > 0, true);
    assert.equal(
      unverifiedRelease.errors.some((e) => /codesign|spctl|attestation|notarization/i.test(e)),
      true,
    );
    assert.equal(
      unverifiedRelease.errors.some((e) => e.includes("Missing signed update manifest")),
      true,
    );

    const badExe = join(dir, "fake.exe");
    writeFileSync(badExe, "not-a-pe-binary");
    assert.equal(
      verifyInstallerArtifactFormat(badExe, { filename: "fake.exe", kind: "nsis-exe" }).length > 0,
      true,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseReleaseBuildOptions rejects typoed mode or flags and conflicting manual-update-only options without leaking secrets", () => {
  assert.throws(
    () => parseReleaseBuildOptions(["--mode", "relase"], {}, { allowVerifyFlags: true }),
    /Invalid --mode/,
  );
  assert.throws(
    () => parseReleaseBuildOptions(["--mode", "candidate", "--release"], {}, { allowVerifyFlags: true }),
    /Conflicting flags/,
  );
  assert.throws(
    () => parseReleaseBuildOptions(["--relase"], {}, { allowVerifyFlags: true }),
    /Unknown or malformed CLI flag/,
  );

  const linuxTarget = resolveDesktopTarget("linux", "arm64");
  const secretEnv = {
    XTWORK_UPDATE_PUBLIC_KEY: "super-public-token",
    MYGO_UPDATER_PRIVATE_KEY: "super-secret-private-key-do-not-print",
  };
  const conflict = validateReleasePreflight({
    target: linuxTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--release", "--manual-update-only"], secretEnv),
    env: secretEnv,
    availableIdentities: [],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.errors.some((e) => e.includes("--manual-update-only")), true);
  assert.equal(JSON.stringify(conflict).includes("super-secret-private-key-do-not-print"), false);
});

test("Windows NSIS pre-install and uninstall guard script and BOM entry generator validate cleanly", () => {
  const scriptPath = join(process.cwd(), "shell", "installer.windows.nsh");
  const script = readFileSync(scriptPath, "utf8");
  const checked = validateWindowsInstallerGuardScript(script);
  assert.equal(checked.ok, true, checked.errors.join("; "));

  const broken = validateWindowsInstallerGuardScript("; comment\nFunction Foo\n");
  assert.equal(broken.ok, false);
  assert.equal(broken.errors.some((e) => e.includes("Unbalanced NSIS Function")), true);

  const entry = renderWindowsInstallerEntryNsh(SAMPLE_BRAND);
  assert.equal(entry.startsWith("\uFEFF"), true);
  assert.equal(entry.includes('!define XTWORK_APP_ID "cn.skykale.xtwork.v2"'), true);
  assert.equal(entry.includes('!define XTWORK_APP_EXE "小瞳 Work v2.exe"'), true);
  assert.equal(entry.includes('!include "installer.windows.nsh"'), true);

  const escaped = renderWindowsInstallerEntryNsh({
    ...SAMPLE_BRAND,
    displayName: 'Test $1 "App"',
  });
  assert.equal(escaped.includes('Test $$1 $\\"App$\\".exe'), true);
  assert.equal(isForbiddenPublicReleaseFile(WINDOWS_BUILD_EVIDENCE_FILENAME), true);
});

test("Windows release preflight, Authenticode verification, and cross-host attestation reject unsigned or PE-only formal builds", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-win-verify-"));
  try {
    const winTarget = resolveDesktopTarget("win32", "x64");
    const candidatePreflight = validateReleasePreflight({
      target: winTarget,
      brand: SAMPLE_BRAND,
      options: parseReleaseBuildOptions([], {}),
      env: {},
    });
    assert.equal(candidatePreflight.ok, true);
    assert.equal(candidatePreflight.warnings.some((w) => w.includes("unsigned")), true);

    const releaseNoCert = validateReleasePreflight({
      target: winTarget,
      brand: SAMPLE_BRAND,
      options: parseReleaseBuildOptions(["--release", "--manual-update-only"], {}),
      env: {},
    });
    assert.equal(releaseNoCert.ok, false);
    assert.equal(
      releaseNoCert.errors.some((e) => e.includes("XTWORK_WINDOWS_SIGN_CERTIFICATE")),
      true,
    );

    const fakePfx = join(dir, "sign.pfx");
    writeFileSync(fakePfx, "dummy-pfx");
    const pfxNoPassEnv = { XTWORK_WINDOWS_SIGN_CERTIFICATE: fakePfx };
    const releaseNoPass = validateReleasePreflight({
      target: winTarget,
      brand: SAMPLE_BRAND,
      options: parseReleaseBuildOptions(["--release", "--manual-update-only"], pfxNoPassEnv),
      env: pfxNoPassEnv,
    });
    assert.equal(releaseNoPass.ok, false);
    assert.equal(
      releaseNoPass.errors.some((e) => e.includes("MYGO_WINDOWS_CERTIFICATE_PASSWORD")),
      true,
    );

    const pfxWithPassEnv = {
      XTWORK_WINDOWS_SIGN_CERTIFICATE: fakePfx,
      MYGO_WINDOWS_CERTIFICATE_PASSWORD: "secret-password",
    };
    const releaseWithPfx = validateReleasePreflight({
      target: winTarget,
      brand: SAMPLE_BRAND,
      options: parseReleaseBuildOptions(["--release", "--manual-update-only"], pfxWithPassEnv),
      env: pfxWithPassEnv,
    });
    assert.equal(releaseWithPfx.ok, true, releaseWithPfx.errors.join("; "));
    assert.equal(JSON.stringify(releaseWithPfx).includes("secret-password"), false);

    const targetDir = join(dir, "windows-amd64");
    mkdirSync(join(targetDir, "plugin-host"), { recursive: true });
    const installerPath = join(targetDir, "xtwork-v2-setup-0.2.0-amd64.exe");
    const appExePath = join(targetDir, "小瞳 Work v2.exe");
    const pluginHostPath = join(targetDir, "plugin-host", "xtwork-plugin-host.exe");
    const peBytes = fakeValidPeBytes();
    writeFileSync(installerPath, peBytes);
    writeFileSync(appExePath, peBytes);
    writeFileSync(pluginHostPath, peBytes);

    const guardSha256 = createHash("sha256")
      .update(readFileSync(join(process.cwd(), "shell", "installer.windows.nsh"), "utf8"), "utf8")
      .digest("hex");
    writeFileSync(
      join(targetDir, WINDOWS_BUILD_EVIDENCE_FILENAME),
      JSON.stringify({
        schemaVersion: 1,
        mode: "release",
        hostPlatform: "win32",
        targetArch: "x64",
        version: "0.2.0",
        identifier: "cn.skykale.xtwork.v2",
        installerGuardIncluded: true,
        installerGuardSha256: guardSha256,
      }),
    );

    const parsedValid = parseWindowsAuthenticodeResult(
      JSON.stringify({
        Status: "Valid",
        StatusMessage: "Signature verified.",
        SignerSubject: "CN=Example Publisher",
        SignerIssuer: "CN=Trusted CA",
        SignerThumbprint: "aabbccddeeff00112233445566778899aabbccdd",
        HasTimestamp: true,
        TimestamperSubject: "CN=DigiCert Timestamp",
        IsOSBinary: false,
        FileVersion: "0.2.0.0",
        ProductVersion: "0.2.0",
        ProductName: "小瞳 Work v2",
      }),
    );
    assert.equal(parsedValid.status, "Valid");
    assert.equal(parsedValid.signerThumbprint, "AABBCCDDEEFF00112233445566778899AABBCCDD");

    const signedAudit = inspectWindowsReleaseArtifacts({
      targetDir,
      installerPath,
      expectedBrand: SAMPLE_BRAND,
      mode: "release",
      platformOverride: "win32",
      runProbe: () => parsedValid,
    });
    assert.equal(signedAudit.ok, true, signedAudit.errors.join("; "));
    assert.equal(signedAudit.distribution.installerGuardVerified, true);

    const unsignedRelease = inspectWindowsReleaseArtifacts({
      targetDir,
      installerPath,
      expectedBrand: SAMPLE_BRAND,
      mode: "release",
      platformOverride: "win32",
      runProbe: () =>
        parseWindowsAuthenticodeResult(
          JSON.stringify({
            Status: "NotSigned",
            StatusMessage: "File is not signed.",
            HasTimestamp: false,
          }),
        ),
    });
    assert.equal(unsignedRelease.ok, false);
    assert.equal(unsignedRelease.errors.some((e) => e.includes("Authenticode")), true);

    const unsignedCandidate = inspectWindowsReleaseArtifacts({
      targetDir,
      installerPath,
      expectedBrand: SAMPLE_BRAND,
      mode: "candidate",
      platformOverride: "win32",
      runProbe: () =>
        parseWindowsAuthenticodeResult(
          JSON.stringify({
            Status: "NotSigned",
            StatusMessage: "File is not signed.",
            HasTimestamp: false,
          }),
        ),
    });
    assert.equal(unsignedCandidate.ok, true);
    assert.equal(unsignedCandidate.warnings.some((w) => w.includes("not Authenticode-signed")), true);

    const installerSha256 = createHash("sha256").update(peBytes).digest("hex");
    const nonWinReleaseNoAttestation = validateWindowsReleaseProof({
      targetDir,
      installerPath,
      installerSha256,
      brand: SAMPLE_BRAND,
      attestation: null,
      mode: "release",
      expectedInstallerGuardSha256: guardSha256,
      platformOverride: "linux",
    });
    assert.equal(nonWinReleaseNoAttestation.ok, false);
    assert.equal(
      nonWinReleaseNoAttestation.errors.some((e) => e.includes("cannot rely on PE headers")),
      true,
    );

    const validAttestation = {
      hostPlatform: "win32",
      mode: "release",
      version: "0.2.0",
      identifier: "cn.skykale.xtwork.v2",
      distribution: signedAudit.distribution,
    };
    const nonWinReleaseValid = validateWindowsReleaseProof({
      targetDir,
      installerPath,
      installerSha256,
      brand: SAMPLE_BRAND,
      attestation: validAttestation,
      mode: "release",
      expectedInstallerGuardSha256: guardSha256,
      platformOverride: "linux",
    });
    assert.equal(nonWinReleaseValid.ok, true, nonWinReleaseValid.errors.join("; "));

    const forgedHostErrors = validateWindowsAttestationPayload(
      { ...validAttestation, hostPlatform: "linux" },
      SAMPLE_BRAND,
      installerSha256,
      guardSha256,
    );
    assert.equal(forgedHostErrors.some((e) => e.includes("trusted win32 host")), true);

    const driftedGuardErrors = validateWindowsAttestationPayload(
      validAttestation,
      SAMPLE_BRAND,
      installerSha256,
      "0".repeat(64),
    );
    assert.equal(driftedGuardErrors.some((e) => e.includes("NSIS guard SHA-256")), true);

    const wrongShaErrors = validateWindowsAttestationPayload(
      validAttestation,
      SAMPLE_BRAND,
      "f".repeat(64),
      guardSha256,
    );
    assert.equal(wrongShaErrors.some((e) => e.includes("SHA-256 does not match")), true);

    const nonWinCandidate = validateWindowsReleaseProof({
      targetDir,
      installerPath,
      installerSha256,
      brand: SAMPLE_BRAND,
      attestation: null,
      mode: "candidate",
      platformOverride: "darwin",
    });
    assert.equal(nonWinCandidate.ok, true);
    assert.equal(nonWinCandidate.warnings.some((w) => w.includes("candidate mode")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
