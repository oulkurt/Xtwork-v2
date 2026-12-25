import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseDesktopTargetArg } from "./desktop-packaging.mjs";
import { brand, build, root } from "./project.mjs";
import {
  expectedPublicReleaseAssets,
  inspectMacosAppBundle,
  parseFlagValue,
  parseReleaseBuildOptions,
  stageReleaseBundle,
  validateReleasePreflight,
  validateWindowsReleaseProof,
  verifyEd25519UpdateManifest,
  verifyInstallerArtifactFormat,
} from "./release-verification.mjs";

const argv = process.argv.slice(2);
const options = parseReleaseBuildOptions(argv, process.env, { allowVerifyFlags: true });
const mode = options.mode;
const distDir = parseFlagValue(argv, "--dist-dir") || join(build, "desktop-dist");
const stageDirArg = options.stageDir;
const attestationDir = parseFlagValue(argv, "--attestation-dir");
const verifyBundle = argv.includes("--verify-bundle");
const preflightOnly = argv.includes("--preflight-only");
const jsonOutput = argv.includes("--json");
const publicKeyBase64 = options.updatePublicKey;

const allReleaseTargets = ["darwin-arm64", "windows-amd64", "linux-arm64"];

function loadPlatformAttestations(dir) {
  const result = {};
  if (!dir || !existsSync(dir)) return result;
  for (const target of allReleaseTargets) {
    const candidate = join(dir, target, "release-manifest.json");
    if (!existsSync(candidate)) continue;
    const parsed = JSON.parse(readFileSync(candidate, "utf8"));
    if (parsed?.verificationEvidence?.[target]) {
      result[target] = parsed.verificationEvidence[target];
    }
  }
  return result;
}

const report = {
  mode,
  version: brand.version,
  identifier: brand.identifier,
  releaseRepository: brand.releaseRepository ?? brand.repository,
  downloadUrl: brand.downloadUrl,
  updateUrl: brand.updateUrl,
  checks: {},
  errors: [],
  warnings: [],
};

if (preflightOnly) {
  const target = parseDesktopTargetArg(argv, process.platform, process.arch);
  const preflight = validateReleasePreflight({ target, brand, options, env: process.env });
  report.checks.preflight = preflight;
  report.errors.push(...preflight.errors);
  report.warnings.push(...preflight.warnings);
} else if (verifyBundle) {
  let bundleStage = stageDirArg;
  if (!bundleStage) {
    const stageBase = join(build, "release-stage");
    mkdirSync(stageBase, { recursive: true });
    bundleStage = mkdtempSync(join(stageBase, `v${brand.version}-`));
  }
  const staged = stageReleaseBundle({
    distDir,
    stageDir: bundleStage,
    brand,
    repoRoot: root,
    targets: allReleaseTargets,
    mode,
    publicKeyBase64,
    manualUpdateOnly: options.manualUpdateOnly,
    requireAllPublicInstallers: true,
    platformAttestations: loadPlatformAttestations(attestationDir),
  });
  report.checks.bundle = staged.manifest;
  report.checks.stageDir = bundleStage;
  report.errors.push(...staged.errors);
  report.warnings.push(...staged.warnings);
} else {
  const target = parseDesktopTargetArg(argv, process.platform, process.arch);
  const targetDir = join(distDir, target.mygoReleaseDir);
  if (!existsSync(targetDir)) {
    report.errors.push(`Built target directory not found: ${targetDir}`);
  } else {
    const catalog = expectedPublicReleaseAssets(brand);
    const targetRequired = catalog.required.filter((item) => item.target === target.mygoReleaseDir);
    const targetFound = [];
    for (const item of targetRequired) {
      const fullPath = join(targetDir, item.filename);
      if (existsSync(fullPath) && statSync(fullPath).size > 0) {
        const formatErrors = verifyInstallerArtifactFormat(fullPath, item);
        if (formatErrors.length > 0) {
          report.errors.push(...formatErrors);
        } else {
          targetFound.push(item.filename);
        }
      } else if (mode === "release" || (!options.skipDmg && !options.skipInstaller)) {
        report.errors.push(`Missing expected installer for ${target.mygoReleaseDir}: ${item.filename}`);
      } else {
        report.warnings.push(`Optional in skipped-installer mode: ${item.filename} not found`);
      }
    }
    const unexpectedLegacy = readdirSync(targetDir).filter(
      (name) => /^latest(?:-[a-z0-9-]+)?\.yml$/i.test(name) || /\.blockmap$/i.test(name),
    );
    if (unexpectedLegacy.length > 0) {
      report.errors.push(`Forbidden legacy Electron update files found in ${targetDir}: ${unexpectedLegacy.join(", ")}`);
    }
    report.checks.installers = { target: target.mygoReleaseDir, found: targetFound };

    if (target.goos === "darwin") {
      if (process.platform !== "darwin") {
        report.errors.push("Direct macOS artifact verification requires a macOS host");
      } else {
        const appPath = join(targetDir, `${brand.displayName}.app`);
        const dmgPath = join(targetDir, `${brand.slug}-${brand.version}-${target.arch}.dmg`);
        const macos = inspectMacosAppBundle({
          appPath,
          dmgPath: existsSync(dmgPath) ? dmgPath : null,
          expectedBrand: brand,
          mode,
          maxMinOs: "13.5",
        });
        report.checks.macos = macos;
        report.errors.push(...macos.errors);
        report.warnings.push(...macos.warnings);
      }
    }

    if (target.goos === "windows") {
      const installerPath = join(targetDir, `${brand.slug}-setup-${brand.version}-${target.goarch}.exe`);
      if (existsSync(installerPath)) {
        const installerSha256 = createHash("sha256").update(readFileSync(installerPath)).digest("hex");
        const attestations = loadPlatformAttestations(attestationDir);
        const winProof = validateWindowsReleaseProof({
          targetDir,
          installerPath,
          installerSha256,
          brand,
          attestation: attestations["windows-amd64"] ?? null,
          mode,
        });
        report.checks.windows = {
          ok: winProof.ok,
          hostPlatform: winProof.hostPlatform,
          distribution: winProof.verified,
        };
        report.errors.push(...winProof.errors);
        report.warnings.push(...winProof.warnings);
      }
    }

    const updateManifestPath = join(targetDir, `update-${target.mygoReleaseDir}.json`);
    if (existsSync(updateManifestPath)) {
      if (options.manualUpdateOnly) {
        report.errors.push(
          `Unexpected update manifest update-${target.mygoReleaseDir}.json present while --manual-update-only is enabled`,
        );
      } else {
        const archivePath = join(targetDir, `${brand.slug}-${brand.version}-${target.mygoReleaseDir}.tar.gz`);
        const updateCheck = verifyEd25519UpdateManifest({
          manifestPath: updateManifestPath,
          archivePath,
          publicKeyBase64,
          expectedVersion: brand.version,
          expectedUpdateUrl: brand.updateUrl,
          expectedTarget: target.mygoReleaseDir,
          expectedSlug: brand.slug,
          requireSignatureVerification: mode === "release" || Boolean(publicKeyBase64),
        });
        report.checks.updateManifest = updateCheck;
        report.errors.push(...updateCheck.errors);
      }
    } else if (mode === "release" && !options.manualUpdateOnly) {
      report.errors.push(`Missing signed update manifest update-${target.mygoReleaseDir}.json in release mode`);
    }

    if (stageDirArg) {
      const staged = stageReleaseBundle({
        distDir,
        stageDir: stageDirArg,
        brand,
        repoRoot: root,
        targets: [target.mygoReleaseDir],
        mode,
        publicKeyBase64,
        manualUpdateOnly: options.manualUpdateOnly,
        requireAllPublicInstallers: mode === "release",
        platformAttestations: loadPlatformAttestations(attestationDir),
      });
      report.checks.staged = staged.manifest;
      report.errors.push(...staged.errors);
      report.warnings.push(...staged.warnings);
    }
  }
}

report.errors = [...new Set(report.errors)];
report.warnings = [...new Set(report.warnings)];
const ok = report.errors.length === 0;
if (jsonOutput) {
  console.log(JSON.stringify({ ok, ...report }, null, 2));
} else {
  console.log(`Release artifact verification (${mode}) for ${brand.displayName} ${brand.version}`);
  if (report.checks.macos) {
    const mac = report.checks.macos;
    console.log(
      `  macOS bundle: ${mac.binaries.length} Mach-O binaries, highest minos=${mac.distribution.highestMinOs ?? "unknown"}, deep-verify=${mac.distribution.appCodesignDeepStrict}, adhoc=${mac.distribution.appSignature?.isAdhoc}, same-team=${mac.distribution.sameTeamVerified}, stapled=${mac.distribution.appStapled}, spctl=${mac.distribution.appSpctlAccepted}`,
    );
    if (mac.distribution.dmg) {
      console.log(
        `  macOS DMG (${mac.distribution.dmg.path}): codesign=${mac.distribution.dmg.codesignStrict}, stapled=${mac.distribution.dmg.stapled}, spctl=${mac.distribution.dmg.spctlAccepted}`,
      );
    }
  }
  if (report.checks.windows) {
    const win = report.checks.windows;
    const auth = win.distribution?.installer?.authenticode;
    console.log(
      `  Windows installer: host=${win.hostPlatform}, authenticode=${auth?.status ?? "unverified"}, timestamp=${auth?.hasTimestamp === true}, guard=${win.distribution?.installerGuardVerified === true}`,
    );
  }
  if (report.checks.updateManifest?.archive) {
    const upd = report.checks.updateManifest;
    const deltaList = Array.isArray(upd.deltas) ? upd.deltas : [];
    console.log(
      `  Signed updates: archive=${upd.archive.filename} (${upd.archive.size} bytes), deltas=${deltaList.length}`,
    );
  }
  for (const warning of report.warnings) {
    console.warn(`  [warn] ${warning}`);
  }
  for (const error of report.errors) {
    console.error(`  [error] ${error}`);
  }
  if (ok) {
    console.log("Release artifact verification passed.");
  }
}

if (!ok) {
  process.exitCode = 1;
}
