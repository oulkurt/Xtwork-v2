import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveDesktopTarget } from "./desktop-packaging.mjs";
import {
  DEFAULT_UPDATE_DELTAS,
  WINDOWS_BUILD_EVIDENCE_FILENAME,
  assertSafeEmptyStageDir,
  buildSanitizedAwsEnv,
  compareOsVersions,
  compareSemver,
  expectedPublicReleaseAssets,
  inspectWindowsReleaseArtifacts,
  isForbiddenPublicReleaseFile,
  parseCodesignDetails,
  parseEntitlementsSummary,
  parseOtoolMachOInfo,
  parseReleaseBuildOptions,
  parseSecurityIdentities,
  parseUpdateDeltasCount,
  parseWindowsAuthenticodeResult,
  renderWindowsInstallerEntryNsh,
  stageReleaseBundle,
  validateReleasePreflight,
  validateWindowsAttestationPayload,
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

test("renderWindowsInstallerEntryNsh inlines single-source guard with UTF-8 BOM and compiles with separate work dir when makensis is available", async (t) => {
  const scriptPath = join(process.cwd(), "shell", "installer.windows.nsh");
  const guardSource = readFileSync(scriptPath, "utf8");

  assert.throws(() => renderWindowsInstallerEntryNsh(SAMPLE_BRAND, ""), /non-empty/);

  const entry = renderWindowsInstallerEntryNsh(SAMPLE_BRAND, guardSource);
  assert.equal(entry.startsWith("\uFEFF"), true);
  assert.equal(entry.includes('!define XTWORK_APP_ID "cn.skykale.xtwork.v2"'), true);
  assert.equal(entry.includes('!define XTWORK_APP_EXE "小瞳 Work v2.exe"'), true);
  assert.equal(entry.includes('!include "installer.windows.nsh"'), false);
  assert.equal(entry.includes("Function XtworkCheckWebView2Runtime"), true);
  assert.equal(entry.includes("XTWORK_WEBVIEW2_MIN_MAJOR"), true);
  assert.equal(entry.includes("https://go.microsoft.com/fwlink/p/?LinkId=2124703"), true);
  assert.equal(entry.includes("IfSilent wv2_done"), true);
  assert.equal(entry.endsWith(guardSource), true);

  const escaped = renderWindowsInstallerEntryNsh(
    { ...SAMPLE_BRAND, displayName: 'Test $1 "App"' },
    guardSource,
  );
  assert.equal(escaped.includes('Test $$1 $\\"App$\\".exe'), true);
  assert.equal(isForbiddenPublicReleaseFile(WINDOWS_BUILD_EVIDENCE_FILENAME), true);

  await t.test("compiles installer entry with makensis", (sub) => {
    const makensisBin = process.env.XTWORK_MAKENSIS_BIN || "makensis";
    const probe = spawnSync(makensisBin, ["-VERSION"], { encoding: "utf8" });
    if (probe.error?.code === "ENOENT") {
      sub.skip(`makensis binary not found: ${makensisBin}`);
      return;
    }
    if (probe.error) {
      throw probe.error;
    }
    assert.equal(
      probe.status,
      0,
      `makensis version probe failed for ${makensisBin}: ${probe.stderr || probe.stdout}`,
    );

    const tmpBase = mkdtempSync(join(tmpdir(), "xtwork-nsis-compile-"));
  try {
    const projectDir = join(tmpBase, "产品 目录 小瞳 Work v2");
    const workDir = join(tmpBase, "build work dir");
    const stageDir = join(tmpBase, "stage 小瞳");
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(stageDir, { recursive: true });

    const exeName = `${SAMPLE_BRAND.displayName}.exe`;
    const entryPath = join(projectDir, "installer.entry.nsh");
    const outExe = join(stageDir, `${SAMPLE_BRAND.slug}-setup-${SAMPLE_BRAND.version}-amd64.exe`);
    writeFileSync(entryPath, entry, "utf8");
    writeFileSync(join(stageDir, exeName), fakeValidPeBytes());
    writeFileSync(join(stageDir, "brand.json"), `${JSON.stringify(SAMPLE_BRAND, null, 2)}\n`);
    writeFileSync(join(stageDir, ".mygo-files"), `${exeName}\nbrand.json\n`);

    const nsiScript = [
      "Unicode true",
      "ManifestDPIAware true",
      "SetCompressor /SOLID lzma",
      `Name "${SAMPLE_BRAND.displayName}"`,
      `OutFile "${outExe}"`,
      `InstallDir "$LOCALAPPDATA\\Programs\\${SAMPLE_BRAND.displayName}"`,
      `InstallDirRegKey HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${SAMPLE_BRAND.identifier}" "InstallLocation"`,
      "RequestExecutionLevel user",
      'BrandingText " "',
      `!define MUI_FINISHPAGE_RUN "$INSTDIR\\${exeName}"`,
      "!define MUI_FINISHPAGE_SHOWREADME",
      '!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(MYGO_DESKTOP_SHORTCUT)"',
      "!define MUI_FINISHPAGE_SHOWREADME_FUNCTION CreateDesktopShortcut",
      '!include "MUI2.nsh"',
      "!insertmacro MUI_PAGE_DIRECTORY",
      "!insertmacro MUI_PAGE_INSTFILES",
      "!insertmacro MUI_PAGE_FINISH",
      "!insertmacro MUI_UNPAGE_CONFIRM",
      "!insertmacro MUI_UNPAGE_INSTFILES",
      '!insertmacro MUI_LANGUAGE "English"',
      'LangString MYGO_DESKTOP_SHORTCUT ${LANG_ENGLISH} "Create a desktop shortcut"',
      `!include "${entryPath}"`,
      "!ifmacrodef customInit",
      "Function .onInit",
      "  !insertmacro customInit",
      "FunctionEnd",
      "!endif",
      "Function CloseApp",
      "  Exch $0",
      "  Pop $0",
      "FunctionEnd",
      "Function un.CloseApp",
      "  Exch $0",
      "  Pop $0",
      "FunctionEnd",
      "Section",
      '  Push "$INSTDIR"',
      "  Call CloseApp",
      '  SetOutPath "$INSTDIR"',
      `  File "${join(stageDir, exeName)}"`,
      `  File "${join(stageDir, "brand.json")}"`,
      `  File "${join(stageDir, ".mygo-files")}"`,
      '  WriteUninstaller "$INSTDIR\\Uninstall.exe"',
      "  !ifmacrodef customInstall",
      "    !insertmacro customInstall",
      "  !endif",
      "SectionEnd",
      "Function CreateDesktopShortcut",
      '  SetOutPath "$INSTDIR"',
      `  CreateShortCut "$DESKTOP\\${SAMPLE_BRAND.displayName}.lnk" "$INSTDIR\\${exeName}"`,
      "FunctionEnd",
      'Section "Uninstall"',
      '  Push "$INSTDIR"',
      "  Call un.CloseApp",
      "  !ifmacrodef customUnInstall",
      "    !insertmacro customUnInstall",
      "  !endif",
      '  RMDir /r "$INSTDIR"',
      "SectionEnd",
      "",
    ].join("\n");
    const nsiPath = join(workDir, "installer.nsi");
    writeFileSync(nsiPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(nsiScript, "utf8")]));
    const compiled = spawnSync(makensisBin, ["-V3", nsiPath], { encoding: "utf8" });
    const output = `${compiled.stdout ?? ""}\n${compiled.stderr ?? ""}`;
    assert.equal(compiled.status, 0, output);
    assert.equal(/\bwarning\b/i.test(output), false, output);
    assert.deepEqual(
      verifyInstallerArtifactFormat(outExe, {
        filename: `${SAMPLE_BRAND.slug}-setup-${SAMPLE_BRAND.version}-amd64.exe`,
        kind: "nsis-exe",
      }),
      [],
    );
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
  });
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

    const guardSource = readFileSync(join(process.cwd(), "shell", "installer.windows.nsh"), "utf8");
    const guardSha256 = createHash("sha256").update(guardSource, "utf8").digest("hex");
    const entrySha256 = createHash("sha256")
      .update(renderWindowsInstallerEntryNsh(SAMPLE_BRAND, guardSource), "utf8")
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
        installerEntrySha256: entrySha256,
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

    if (process.platform === "win32") {
      const liveCandidate = inspectWindowsReleaseArtifacts({
        targetDir,
        installerPath,
        expectedBrand: SAMPLE_BRAND,
        mode: "candidate",
      });
      assert.equal(liveCandidate.ok, true, liveCandidate.errors.join("; "));
      assert.notEqual(liveCandidate.distribution.installer.authenticode.status, "Valid");
      assert.notEqual(liveCandidate.distribution.appExecutable.authenticode.status, "Valid");

      const liveRelease = inspectWindowsReleaseArtifacts({
        targetDir,
        installerPath,
        expectedBrand: SAMPLE_BRAND,
        mode: "release",
      });
      assert.equal(liveRelease.ok, false);
      assert.equal(liveRelease.errors.some((e) => e.includes("Authenticode")), true);
    }

    const installerSha256 = createHash("sha256").update(peBytes).digest("hex");
    const nonWinReleaseNoAttestation = validateWindowsReleaseProof({
      targetDir,
      installerPath,
      installerSha256,
      brand: SAMPLE_BRAND,
      attestation: null,
      mode: "release",
      expectedInstallerGuardSha256: guardSha256,
      expectedInstallerEntrySha256: entrySha256,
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
      expectedInstallerEntrySha256: entrySha256,
      platformOverride: "linux",
    });
    assert.equal(nonWinReleaseValid.ok, true, nonWinReleaseValid.errors.join("; "));

    const forgedHostErrors = validateWindowsAttestationPayload(
      { ...validAttestation, hostPlatform: "linux" },
      SAMPLE_BRAND,
      installerSha256,
      guardSha256,
      entrySha256,
    );
    assert.equal(forgedHostErrors.some((e) => e.includes("trusted win32 host")), true);

    const driftedGuardErrors = validateWindowsAttestationPayload(
      validAttestation,
      SAMPLE_BRAND,
      installerSha256,
      "0".repeat(64),
      entrySha256,
    );
    assert.equal(driftedGuardErrors.some((e) => e.includes("NSIS guard SHA-256")), true);

    const driftedEntryErrors = validateWindowsAttestationPayload(
      validAttestation,
      SAMPLE_BRAND,
      installerSha256,
      guardSha256,
      "1".repeat(64),
    );
    assert.equal(driftedEntryErrors.some((e) => e.includes("installer.entry.nsh SHA-256")), true);

    const wrongShaErrors = validateWindowsAttestationPayload(
      validAttestation,
      SAMPLE_BRAND,
      "f".repeat(64),
      guardSha256,
      entrySha256,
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

function createEd25519Keypair() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  return {
    publicKeyBase64: pubDer.subarray(pubDer.length - 32).toString("base64"),
    privateKey,
  };
}

function signPayloadSha256(payload, privateKey) {
  const digest = createHash("sha256").update(payload).digest();
  return cryptoSign(null, digest, privateKey).toString("base64");
}

test("parseUpdateDeltasCount defaults to 3, supports 0..10 overrides, and rejects invalid XTWORK_UPDATE_DELTAS without fallback", () => {
  assert.equal(DEFAULT_UPDATE_DELTAS, 3);
  assert.equal(parseUpdateDeltasCount(undefined), 3);
  assert.equal(parseUpdateDeltasCount(""), 3);
  assert.equal(parseUpdateDeltasCount("   "), 3);
  assert.equal(parseUpdateDeltasCount("0"), 0);
  assert.equal(parseUpdateDeltasCount("3"), 3);
  assert.equal(parseUpdateDeltasCount("10"), 10);

  for (const invalid of ["-1", "11", "1.5", "abc", "3px", "NaN", "0x3", "1 2"]) {
    assert.throws(() => parseUpdateDeltasCount(invalid), /Invalid XTWORK_UPDATE_DELTAS/);
    assert.throws(
      () => parseReleaseBuildOptions([], { XTWORK_UPDATE_DELTAS: invalid }),
      /Invalid XTWORK_UPDATE_DELTAS/,
    );
  }

  const defaultOpts = parseReleaseBuildOptions([], {});
  assert.equal(defaultOpts.updateDeltas, 3);
  const overrideOpts = parseReleaseBuildOptions(["--manual-update-only"], { XTWORK_UPDATE_DELTAS: "5" });
  assert.equal(overrideOpts.updateDeltas, 5);
  assert.equal(overrideOpts.updatePublicKey, "");
});

test("verifyEd25519UpdateManifest and stageReleaseBundle support v0.2.1 baseline and v0.2.2 incremental deltas with previous metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-delta-verify-"));
  try {
    const { publicKeyBase64, privateKey } = createEd25519Keypair();
    const target = "linux-arm64";

    const v021Brand = { ...SAMPLE_BRAND, version: "0.2.1" };
    const dist021 = join(dir, "dist-021");
    const target021Dir = join(dist021, target);
    mkdirSync(target021Dir, { recursive: true });
    writeFileSync(join(target021Dir, "xtwork-v2_0.2.1_arm64.deb"), fakeValidDebBytes());
    writeFileSync(join(target021Dir, "xtwork-v2-0.2.1-1.aarch64.rpm"), fakeValidRpmBytes());

    const archive021Name = "xtwork-v2-0.2.1-linux-arm64.tar.gz";
    const archive021Bytes = Buffer.concat([fakeValidGzipBytes(), Buffer.alloc(1024, 0x21)]);
    const archive021Path = join(target021Dir, archive021Name);
    writeFileSync(archive021Path, archive021Bytes);
    const sig021 = signPayloadSha256(archive021Bytes, privateKey);
    const manifest021Path = join(target021Dir, `update-${target}.json`);
    writeFileSync(
      manifest021Path,
      JSON.stringify({
        version: "0.2.1",
        url: `${v021Brand.updateUrl}/${archive021Name}`,
        size: archive021Bytes.byteLength,
        signature: sig021,
        deltas: [],
      }),
    );

    const check021 = verifyEd25519UpdateManifest({
      manifestPath: manifest021Path,
      archivePath: archive021Path,
      publicKeyBase64,
      expectedVersion: "0.2.1",
      expectedUpdateUrl: v021Brand.updateUrl,
      expectedTarget: target,
      expectedSlug: v021Brand.slug,
    });
    assert.equal(check021.ok, true, check021.errors.join("; "));
    assert.deepEqual(check021.deltas, []);
    assert.equal(check021.archive.filename, archive021Name);

    const stage021 = join(dir, "stage-021");
    const staged021 = stageReleaseBundle({
      distDir: dist021,
      stageDir: stage021,
      brand: v021Brand,
      targets: [target],
      mode: "release",
      publicKeyBase64,
      requireAllPublicInstallers: true,
    });
    assert.equal(staged021.ok, true, staged021.errors.join("; "));
    assert.equal(existsSync(join(stage021, "r2-updates", "xtwork-v2", "updates", archive021Name)), true);
    assert.equal(existsSync(join(stage021, "r2-updates", "xtwork-v2", "updates", `update-${target}.json`)), true);
    assert.deepEqual(staged021.manifest.signedUpdateAssets[0].deltas, []);

    const v022Brand = { ...SAMPLE_BRAND, version: "0.2.2" };
    const dist022 = join(dir, "dist-022");
    const target022Dir = join(dist022, target);
    mkdirSync(target022Dir, { recursive: true });
    writeFileSync(join(target022Dir, "xtwork-v2_0.2.2_arm64.deb"), fakeValidDebBytes());
    writeFileSync(join(target022Dir, "xtwork-v2-0.2.2-1.aarch64.rpm"), fakeValidRpmBytes());

    const archive022Name = "xtwork-v2-0.2.2-linux-arm64.tar.gz";
    const archive022Bytes = Buffer.concat([fakeValidGzipBytes(), Buffer.alloc(2048, 0x22)]);
    const archive022Path = join(target022Dir, archive022Name);
    writeFileSync(archive022Path, archive022Bytes);

    const deltaName = "xtwork-v2-0.2.1-to-0.2.2-linux-arm64.delta";
    const deltaBytes = Buffer.from("mygo delta 1\nfake-bsdiff-payload-0.2.1-to-0.2.2");
    const deltaPath = join(target022Dir, deltaName);
    writeFileSync(deltaPath, deltaBytes);

    const sig022 = signPayloadSha256(archive022Bytes, privateKey);
    const deltaSig = signPayloadSha256(deltaBytes, privateKey);
    const deltaSha256 = createHash("sha256").update(deltaBytes).digest("hex");
    const manifest022Path = join(target022Dir, `update-${target}.json`);
    writeFileSync(
      manifest022Path,
      JSON.stringify({
        version: "0.2.2",
        url: `${v022Brand.updateUrl}/${archive022Name}`,
        size: archive022Bytes.byteLength,
        signature: sig022,
        deltas: [
          {
            from: "0.2.1",
            url: `${v022Brand.updateUrl}/${deltaName}`,
            size: deltaBytes.byteLength,
            signature: deltaSig,
          },
        ],
        previous: [
          {
            version: "0.2.1",
            url: `${v022Brand.updateUrl}/${archive021Name}`,
            size: archive021Bytes.byteLength,
            signature: sig021,
          },
        ],
      }),
    );

    const check022 = verifyEd25519UpdateManifest({
      manifestPath: manifest022Path,
      archivePath: archive022Path,
      publicKeyBase64,
      expectedVersion: "0.2.2",
      expectedUpdateUrl: v022Brand.updateUrl,
      expectedTarget: target,
      expectedSlug: v022Brand.slug,
    });
    assert.equal(check022.ok, true, check022.errors.join("; "));
    assert.deepEqual(check022.deltas, [
      {
        filename: deltaName,
        from: "0.2.1",
        url: `${v022Brand.updateUrl}/${deltaName}`,
        size: deltaBytes.byteLength,
        sha256: deltaSha256,
      },
    ]);

    const stage022 = join(dir, "stage-022");
    const staged022 = stageReleaseBundle({
      distDir: dist022,
      stageDir: stage022,
      brand: v022Brand,
      targets: [target],
      mode: "release",
      publicKeyBase64,
      requireAllPublicInstallers: true,
    });
    assert.equal(staged022.ok, true, staged022.errors.join("; "));
    assert.equal(existsSync(join(stage022, "r2-updates", "xtwork-v2", "updates", archive022Name)), true);
    assert.equal(existsSync(join(stage022, "r2-updates", "xtwork-v2", "updates", deltaName)), true);
    assert.equal(existsSync(join(stage022, "r2-updates", "xtwork-v2", "updates", `update-${target}.json`)), true);
    assert.equal(existsSync(join(stage022, "github-release", deltaName)), false);

    const releaseManifest = JSON.parse(readFileSync(join(stage022, "release-manifest.json"), "utf8"));
    assert.deepEqual(releaseManifest.signedUpdateAssets[0].deltas, [
      {
        filename: deltaName,
        from: "0.2.1",
        url: `${v022Brand.updateUrl}/${deltaName}`,
        size: deltaBytes.byteLength,
        sha256: deltaSha256,
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyEd25519UpdateManifest rejects tampered delta bytes, bad delta signature, missing delta, oversized delta, bad URL prefix, duplicate from, and invalid previous", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-delta-negative-"));
  try {
    const { publicKeyBase64, privateKey } = createEd25519Keypair();
    const otherKey = createEd25519Keypair();
    const target = "darwin-arm64";
    const archiveName = `xtwork-v2-0.2.2-${target}.tar.gz`;
    const archivePath = join(dir, archiveName);
    const archiveBytes = Buffer.alloc(512, 0x41);
    writeFileSync(archivePath, archiveBytes);
    const archiveSig = signPayloadSha256(archiveBytes, privateKey);

    const deltaName = `xtwork-v2-0.2.1-to-0.2.2-${target}.delta`;
    const deltaPath = join(dir, deltaName);
    const deltaBytes = Buffer.from("mygo delta 1\nsmall-delta-bytes");
    writeFileSync(deltaPath, deltaBytes);
    const deltaSig = signPayloadSha256(deltaBytes, privateKey);
    const prevSig = signPayloadSha256(Buffer.from("prev-archive-0.2.1"), privateKey);

    const manifestPath = join(dir, `update-${target}.json`);
    const writeManifest = (override) => {
      writeFileSync(
        manifestPath,
        JSON.stringify({
          version: "0.2.2",
          url: `${SAMPLE_BRAND.updateUrl}/${archiveName}`,
          size: archiveBytes.byteLength,
          signature: archiveSig,
          deltas: [
            {
              from: "0.2.1",
              url: `${SAMPLE_BRAND.updateUrl}/${deltaName}`,
              size: deltaBytes.byteLength,
              signature: deltaSig,
            },
          ],
          previous: [
            {
              version: "0.2.1",
              url: `${SAMPLE_BRAND.updateUrl}/xtwork-v2-0.2.1-${target}.tar.gz`,
              size: 400,
              signature: prevSig,
            },
          ],
          ...override,
        }),
      );
    };

    const runVerify = () =>
      verifyEd25519UpdateManifest({
        manifestPath,
        archivePath,
        publicKeyBase64,
        expectedVersion: "0.2.2",
        expectedUpdateUrl: SAMPLE_BRAND.updateUrl,
        expectedTarget: target,
        expectedSlug: SAMPLE_BRAND.slug,
      });

    writeManifest({});
    assert.equal(runVerify().ok, true);

    const tamperedBytes = Buffer.from(deltaBytes);
    tamperedBytes[tamperedBytes.length - 1] ^= 0xff;
    writeFileSync(deltaPath, tamperedBytes);
    const tamperedRes = runVerify();
    assert.equal(tamperedRes.ok, false);
    assert.equal(tamperedRes.errors.some((e) => e.includes("Ed25519 signature verification failed")), true);
    writeFileSync(deltaPath, deltaBytes);

    writeManifest({
      deltas: [
        {
          from: "0.2.1",
          url: `${SAMPLE_BRAND.updateUrl}/${deltaName}`,
          size: deltaBytes.byteLength,
          signature: signPayloadSha256(deltaBytes, otherKey.privateKey),
        },
      ],
    });
    const wrongSigRes = runVerify();
    assert.equal(wrongSigRes.ok, false);
    assert.equal(wrongSigRes.errors.some((e) => e.includes("Ed25519 signature verification failed")), true);

    rmSync(deltaPath);
    writeManifest({});
    const missingRes = runVerify();
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.errors.some((e) => e.includes("Missing delta file")), true);

    const oversizedBytes = Buffer.alloc(archiveBytes.byteLength + 16, 0x55);
    writeFileSync(deltaPath, oversizedBytes);
    writeManifest({
      deltas: [
        {
          from: "0.2.1",
          url: `${SAMPLE_BRAND.updateUrl}/${deltaName}`,
          size: oversizedBytes.byteLength,
          signature: signPayloadSha256(oversizedBytes, privateKey),
        },
      ],
    });
    const oversizedRes = runVerify();
    assert.equal(oversizedRes.ok, false);
    assert.equal(oversizedRes.errors.some((e) => e.includes("must be smaller than archive size")), true);
    writeFileSync(deltaPath, deltaBytes);

    writeManifest({
      deltas: [
        {
          from: "0.2.1",
          url: `https://xiaotongwork.skykale.cn/${deltaName}`,
          size: deltaBytes.byteLength,
          signature: deltaSig,
        },
      ],
    });
    const badUrlRes = runVerify();
    assert.equal(badUrlRes.ok, false);
    assert.equal(badUrlRes.errors.some((e) => e.includes("/xtwork-v2/")), true);

    writeManifest({
      deltas: [
        {
          from: "0.2.1",
          url: `${SAMPLE_BRAND.updateUrl}/${deltaName}`,
          size: deltaBytes.byteLength,
          signature: deltaSig,
        },
        {
          from: "0.2.1",
          url: `${SAMPLE_BRAND.updateUrl}/${deltaName}`,
          size: deltaBytes.byteLength,
          signature: deltaSig,
        },
      ],
    });
    const dupFromRes = runVerify();
    assert.equal(dupFromRes.ok, false);
    assert.equal(dupFromRes.errors.some((e) => e.includes("duplicate source version")), true);

    writeManifest({
      deltas: [
        {
          from: "0.2.2",
          url: `${SAMPLE_BRAND.updateUrl}/xtwork-v2-0.2.2-to-0.2.2-${target}.delta`,
          size: deltaBytes.byteLength,
          signature: deltaSig,
        },
      ],
    });
    const sameFromRes = runVerify();
    assert.equal(sameFromRes.ok, false);
    assert.equal(sameFromRes.errors.some((e) => e.includes("must differ from target version")), true);

    writeManifest({
      previous: [
        {
          version: "0.2.1",
          url: `https://xiaotongwork.skykale.cn/xtwork-v2-0.2.1-${target}.tar.gz`,
          size: 0,
          signature: "not-valid-base64",
        },
      ],
    });
    const badPrevRes = runVerify();
    assert.equal(badPrevRes.ok, false);
    assert.equal(badPrevRes.errors.some((e) => e.includes("previous[0] URL")), true);
    assert.equal(badPrevRes.errors.some((e) => e.includes("previous[0] size")), true);
    assert.equal(badPrevRes.errors.some((e) => e.includes("previous[0] signature")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verifyEd25519UpdateManifest handles real mygo omitempty manifests, trailing-slash updateUrl, and prerelease versions", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-manifest-edge-"));
  try {
    const { publicKeyBase64, privateKey } = createEd25519Keypair();
    const target = "darwin-arm64";
    const archiveName = `xtwork-v2-0.2.1-${target}.tar.gz`;
    const archivePath = join(dir, archiveName);
    const archiveBytes = Buffer.alloc(512, 0x11);
    writeFileSync(archivePath, archiveBytes);
    const manifestPath = join(dir, `update-${target}.json`);
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: "0.2.1",
        date: "2026-12-25T00:00:00Z",
        url: `${SAMPLE_BRAND.updateUrl}/${archiveName}`,
        size: archiveBytes.byteLength,
        signature: signPayloadSha256(archiveBytes, privateKey),
      }),
    );

    const omittedRes = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64,
      expectedVersion: "0.2.1",
      expectedUpdateUrl: `${SAMPLE_BRAND.updateUrl}/`,
      expectedTarget: target,
      expectedSlug: SAMPLE_BRAND.slug,
    });
    assert.equal(omittedRes.ok, true, omittedRes.errors.join("; "));
    assert.deepEqual(omittedRes.deltas, []);

    const preArchiveName = `xtwork-v2-0.2.2-beta.1-${target}.tar.gz`;
    const preArchivePath = join(dir, preArchiveName);
    const preArchiveBytes = Buffer.alloc(600, 0x12);
    writeFileSync(preArchivePath, preArchiveBytes);
    const preDeltaName = `xtwork-v2-0.2.1-to-0.2.2-beta.1-${target}.delta`;
    const preDeltaPath = join(dir, preDeltaName);
    const preDeltaBytes = Buffer.from("mygo delta 1\nbeta-delta");
    writeFileSync(preDeltaPath, preDeltaBytes);
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: "0.2.2-beta.1",
        url: `${SAMPLE_BRAND.updateUrl}/${preArchiveName}`,
        size: preArchiveBytes.byteLength,
        signature: signPayloadSha256(preArchiveBytes, privateKey),
        deltas: [
          {
            from: "0.2.1",
            url: `${SAMPLE_BRAND.updateUrl}/${preDeltaName}`,
            size: preDeltaBytes.byteLength,
            signature: signPayloadSha256(preDeltaBytes, privateKey),
          },
        ],
      }),
    );

    const preRes = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath: preArchivePath,
      publicKeyBase64,
      expectedVersion: "0.2.2-beta.1",
      expectedUpdateUrl: `${SAMPLE_BRAND.updateUrl}/`,
      expectedTarget: target,
      expectedSlug: SAMPLE_BRAND.slug,
    });
    assert.equal(preRes.ok, true, preRes.errors.join("; "));
    assert.equal(preRes.deltas.length, 1);
    assert.equal(preRes.deltas[0].from, "0.2.1");

    assert.equal(compareSemver("0.2.2", "0.2.1") > 0, true);
    assert.equal(compareSemver("0.2.2-beta.2", "0.2.2-beta.10") < 0, true);
    assert.equal(compareSemver("0.2.2-beta.10", "0.2.2") < 0, true);
    assert.equal(compareSemver("v0.2.2+build.1", "0.2.2") === 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("validateReleasePreflight blocks cross-host Windows --upload unless opted in, and updater private key is scrubbed from non-mygo subprocesses", () => {
  const winTarget = resolveDesktopTarget("win32", "x64");
  const fullEnv = {
    XTWORK_UPDATE_PUBLIC_KEY: "pub",
    MYGO_UPDATER_PRIVATE_KEY: "super-secret-updater-priv",
    MYGO_WINDOWS_CERTIFICATE_PASSWORD: "super-secret-pfx-pass",
    XTWORK_WINDOWS_SIGN_COMMAND: "signtool-wrapper",
    R2_ACCOUNT_ID: "acc",
    R2_BUCKET: "bucket",
    R2_ACCESS_KEY_ID: "ak",
    R2_SECRET_ACCESS_KEY: "sk",
  };

  const blocked = validateReleasePreflight({
    target: winTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--upload"], fullEnv),
    env: fullEnv,
    hostPlatform: "darwin",
  });
  assert.equal(blocked.ok, false);
  assert.equal(
    blocked.errors.some((e) => e.includes("non-Windows host without live Authenticode")),
    true,
  );

  const optedIn = validateReleasePreflight({
    target: winTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--upload", "--allow-unsigned-windows-cross-upload"], fullEnv),
    env: fullEnv,
    hostPlatform: "darwin",
  });
  assert.equal(optedIn.ok, true, optedIn.errors.join("; "));
  assert.equal(
    optedIn.warnings.some((w) => w.includes("--allow-unsigned-windows-cross-upload")),
    true,
  );

  const nativeWin = validateReleasePreflight({
    target: winTarget,
    brand: SAMPLE_BRAND,
    options: parseReleaseBuildOptions(["--upload"], fullEnv),
    env: fullEnv,
    hostPlatform: "win32",
  });
  assert.equal(nativeWin.ok, true, nativeWin.errors.join("; "));

  const sanitizedAwsEnv = buildSanitizedAwsEnv(
    { accessKeyId: "ak", secretAccessKey: "sk" },
    fullEnv,
  );
  assert.equal("MYGO_UPDATER_PRIVATE_KEY" in sanitizedAwsEnv, false);
  assert.equal("MYGO_WINDOWS_CERTIFICATE_PASSWORD" in sanitizedAwsEnv, false);
  assert.equal(sanitizedAwsEnv.AWS_ACCESS_KEY_ID, "ak");
  assert.equal(sanitizedAwsEnv.AWS_SECRET_ACCESS_KEY, "sk");

  const buildDesktopSrc = readFileSync(join(process.cwd(), "scripts", "build-desktop.mjs"), "utf8");
  const deleteIdx = buildDesktopSrc.indexOf("delete process.env.MYGO_UPDATER_PRIVATE_KEY;");
  const pnpmIdx = buildDesktopSrc.indexOf('run("pnpm"');
  const mygoEnvIdx = buildDesktopSrc.indexOf("mygoBuildEnv.MYGO_UPDATER_PRIVATE_KEY = updaterPrivateKey;");
  assert.equal(deleteIdx > 0, true);
  assert.equal(deleteIdx < pnpmIdx, true);
  assert.equal(mygoEnvIdx > pnpmIdx, true);
});
