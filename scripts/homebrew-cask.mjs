import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brand as defaultBrand, build, root } from "./project.mjs";
import {
  assertKnownFlags,
  assertSafeEmptyStageDir,
  expectedPublicReleaseAssets,
  inspectMacosAppBundle,
  parseFlagValue,
  sha256File,
  validateMacosReleaseProof,
  verifyInstallerArtifactFormat,
} from "./release-verification.mjs";

export const TAP_REPOSITORY = "oulkurt/homebrew-tap";
export const TAP_NAME = "oulkurt/tap";
export const CASK_TOKEN = "xtwork";
export const CASK_REL_PATH = "Casks/xtwork.rb";
export const REQUIRED_MIN_MACOS = "13.5";

const FORMAL_SEMVER = /^\d+\.\d+\.\d+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export function renderXtworkCask({ brand = defaultBrand, sha256, mode = "release" }) {
  const normalizedSha = String(sha256 ?? "").trim().toLowerCase();
  if (!SHA256_HEX.test(normalizedSha)) {
    throw new Error(`Invalid DMG SHA-256 "${sha256}"; expected 64 lowercase hex chars`);
  }
  const caveatLines =
    mode === "manual-unsigned"
      ? [
          `    仅支持 Apple Silicon（arm64）与 macOS ${REQUIRED_MIN_MACOS}（Ventura）及以上系统。`,
          "    当前版本为本机签名、未经 Apple 公证的手动分发安装包，首次打开时系统安全机制可能会提示无法验证开发者。",
        ]
      : [`    仅支持 Apple Silicon（arm64）与 macOS ${REQUIRED_MIN_MACOS}（Ventura）及以上系统。`];

  return [
    `cask "${CASK_TOKEN}" do`,
    `  version "${brand.version}"`,
    `  sha256 "${normalizedSha}"`,
    "",
    `  url "https://github.com/${brand.releaseRepository}/releases/download/v#{version}/${brand.slug}-#{version}-arm64.dmg"`,
    `  name "${brand.displayName}"`,
    '  desc "AI desktop workspace"',
    `  homepage "${brand.downloadUrl}"`,
    "",
    "  depends_on arch: :arm64",
    "  depends_on macos: :ventura",
    "",
    `  app "${brand.displayName}.app"`,
    "",
    "  caveats <<~EOS",
    ...caveatLines,
    "  EOS",
    "end",
    "",
  ].join("\n");
}

function attachDmgReadOnly(dmgPath, mountPoint) {
  const diskutil = spawnSync(
    "diskutil",
    ["image", "attach", "--readOnly", "--nobrowse", "--mountPoint", mountPoint, dmgPath],
    { encoding: "utf8" },
  );
  if (!diskutil.error && diskutil.status === 0) return { ok: true };
  const hdiutil = spawnSync(
    "hdiutil",
    ["attach", "-nobrowse", "-noautoopen", "-readonly", "-mountpoint", mountPoint, dmgPath],
    { encoding: "utf8" },
  );
  if (!hdiutil.error && hdiutil.status === 0) return { ok: true };
  return {
    ok: false,
    error: (hdiutil.stderr || diskutil.stderr || "Failed to mount DMG read-only").trim(),
  };
}

function detachDmgMount(mountPoint) {
  const res = spawnSync("hdiutil", ["detach", mountPoint, "-quiet"], { encoding: "utf8" });
  if (res.error || res.status !== 0) {
    spawnSync("hdiutil", ["detach", mountPoint, "-force", "-quiet"], { encoding: "utf8" });
  }
}

export function inspectFormalMacosDmg({ dmgPath, brand = defaultBrand, mode = "release", platformOverride = process.platform }) {
  const errors = [];
  const warnings = [];
  const expectedAsset = expectedPublicReleaseAssets(brand).required.find(
    (item) => item.target === "darwin-arm64" && item.kind === "dmg",
  );
  const expectedFilename = expectedAsset.filename;
  const expectedAppName = `${brand.displayName}.app`;

  if (!dmgPath || !existsSync(dmgPath)) {
    return { ok: false, errors: [`DMG not found: ${dmgPath ?? ""}`], warnings, sha256: null, distribution: null };
  }
  const stat = lstatSync(dmgPath);
  if (!stat.isFile() || stat.size <= 0) {
    return { ok: false, errors: [`DMG must be a non-empty regular file: ${dmgPath}`], warnings, sha256: null, distribution: null };
  }
  const actualFilename = basename(dmgPath);
  if (actualFilename !== expectedFilename) {
    errors.push(`DMG filename "${actualFilename}" does not match expected "${expectedFilename}"`);
  }
  const formatErrors = verifyInstallerArtifactFormat(dmgPath, expectedAsset);
  errors.push(...formatErrors);
  const sha256 = sha256File(dmgPath).toString("hex");
  if (formatErrors.length > 0 || platformOverride !== "darwin") {
    if (platformOverride !== "darwin") {
      warnings.push("Non-macOS host skipped live DMG mount and codesign inspection");
    }
    return { ok: errors.length === 0, errors, warnings, sha256, distribution: null };
  }

  const mountRoot = mkdtempSync(join(tmpdir(), "xtwork-cask-dmg-"));
  const mountPoint = join(mountRoot, "mnt");
  mkdirSync(mountPoint, { recursive: true });
  let mounted = false;
  let distribution = null;

  try {
    const attach = attachDmgReadOnly(dmgPath, mountPoint);
    if (!attach.ok) {
      errors.push(`Failed to mount DMG read-only: ${attach.error}`);
      return { ok: false, errors, warnings, sha256, distribution: null };
    }
    mounted = true;

    const appBundles = readdirSync(mountPoint, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".app"))
      .map((entry) => entry.name)
      .sort();
    if (appBundles.length !== 1 || appBundles[0] !== expectedAppName) {
      errors.push(`Expected single app "${expectedAppName}" in DMG, found: ${appBundles.join(", ") || "none"}`);
      return { ok: false, errors, warnings, sha256, distribution: null };
    }

    const appPath = join(mountPoint, expectedAppName);
    const embeddedBrandPath = join(appPath, "Contents", "Resources", "brand.json");
    if (!existsSync(embeddedBrandPath)) {
      errors.push("Formal app bundle is missing Contents/Resources/brand.json");
    } else {
      const embedded = JSON.parse(readFileSync(embeddedBrandPath, "utf8"));
      for (const field of ["displayName", "version", "identifier", "slug", "scheme", "releaseRepository"]) {
        if (embedded[field] !== brand[field]) {
          errors.push(`Embedded brand.json ${field} "${embedded[field] ?? ""}" does not match "${brand[field]}"`);
        }
      }
      if (String(embedded.stageLabel ?? "").trim().toLowerCase() === "alpha") {
        errors.push(`Embedded brand.json must not use Alpha stageLabel`);
      }
    }

    const inspectMode = mode === "release" ? "release" : "candidate";
    const audit = inspectMacosAppBundle({
      appPath,
      dmgPath,
      expectedBrand: brand,
      mode: inspectMode,
      maxMinOs: REQUIRED_MIN_MACOS,
    });
    distribution = audit.distribution;
    errors.push(...audit.errors);
    warnings.push(...audit.warnings);

    if (audit.infoPlist?.LSEnvironment && Object.keys(audit.infoPlist.LSEnvironment).length > 0) {
      errors.push("App bundle Info.plist contains LSEnvironment; isolated trial bundles must not be published");
    }
    const execName = String(audit.infoPlist?.CFBundleExecutable ?? "").trim();
    const execPath = execName ? join(appPath, "Contents", "MacOS", execName) : "";
    if (!execPath || !existsSync(execPath)) {
      errors.push(`Missing app executable "${execName}" inside DMG`);
    } else {
      const lipo = spawnSync("lipo", ["-archs", execPath], { encoding: "utf8" });
      const archs = lipo.status === 0 ? lipo.stdout.trim().split(/\s+/).filter(Boolean) : [];
      if (!archs.includes("arm64")) {
        errors.push(`App executable architecture "${archs.join(", ") || "unknown"}" does not include arm64`);
      }
    }
  } finally {
    if (mounted) detachDmgMount(mountPoint);
    rmSync(mountRoot, { recursive: true, force: true });
  }

  return {
    ok: errors.length === 0,
    errors: [...new Set(errors)],
    warnings: [...new Set(warnings)],
    sha256,
    distribution,
  };
}

export function generateHomebrewCaskStage({
  dmgPath,
  outDir,
  brand = defaultBrand,
  releaseManifestPath = null,
  mode = "release",
  allowUnnotarizedRelease = false,
  repoRoot = root,
  distDir = null,
  platformOverride = process.platform,
  inspectDmg = inspectFormalMacosDmg,
  checkRuby = true,
}) {
  const errors = [];
  const warnings = [];

  if (mode !== "release" && mode !== "manual-unsigned") {
    return { ok: false, mode, errors: [`Invalid --mode "${mode}"; expected "release" or "manual-unsigned"`], warnings };
  }
  if (mode === "manual-unsigned" && !allowUnnotarizedRelease) {
    return {
      ok: false,
      mode,
      errors: ["Manual unsigned mode requires explicit --allow-unnotarized-release acknowledgement"],
      warnings,
    };
  }
  if (!FORMAL_SEMVER.test(String(brand.version ?? "").trim())) {
    errors.push(`Formal Homebrew Cask requires stable X.Y.Z brand.version, got "${brand.version}"`);
  }
  if (String(brand.stageLabel ?? "").trim().toLowerCase() === "alpha") {
    errors.push(`Formal Homebrew Cask must not use Alpha stageLabel`);
  }

  let safeOutDir = null;
  try {
    safeOutDir = assertSafeEmptyStageDir(outDir, { distDir, repoRoot });
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const inspected = inspectDmg({ dmgPath, brand, mode, platformOverride });
  errors.push(...inspected.errors);
  warnings.push(...inspected.warnings);

  if (mode === "release") {
    if (releaseManifestPath) {
      if (!existsSync(releaseManifestPath)) {
        errors.push(`Release manifest not found: ${releaseManifestPath}`);
      } else {
        const manifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
        if (manifest.mode !== "release" || manifest.verified !== true) {
          errors.push("Release manifest must have mode === \"release\" and verified === true");
        }
        const expectedFilename = `${brand.slug}-${brand.version}-arm64.dmg`;
        const asset = (manifest.publicAssets ?? []).find((item) => item?.filename === expectedFilename);
        if (!asset || asset.sha256 !== inspected.sha256) {
          errors.push(`Release manifest publicAssets SHA-256 does not match ${expectedFilename}`);
        }
        const proof = validateMacosReleaseProof({
          dmgPath,
          dmgSha256: inspected.sha256,
          appPath: null,
          brand,
          attestation: manifest.verificationEvidence?.["darwin-arm64"] ?? null,
          mode: "release",
        });
        errors.push(...proof.errors);
      }
    } else if (platformOverride !== "darwin") {
      errors.push("Formal release mode on non-macOS host requires --release-manifest");
    }
  } else {
    warnings.push("Authorized manual-unsigned distribution: local ad-hoc signed, NOT Apple notarized");
  }

  if (errors.length > 0 || !safeOutDir || !inspected.sha256) {
    return { ok: false, mode, errors: [...new Set(errors)], warnings: [...new Set(warnings)], caskPath: null };
  }

  const caskSource = renderXtworkCask({ brand, sha256: inspected.sha256, mode });
  const caskPath = join(safeOutDir, CASK_REL_PATH);
  mkdirSync(dirname(caskPath), { recursive: true });
  writeFileSync(caskPath, caskSource, { flag: "wx" });

  if (checkRuby) {
    const rubyRes = spawnSync("ruby", ["-c", caskPath], { encoding: "utf8" });
    if (rubyRes.error || rubyRes.status !== 0) {
      errors.push(`ruby -c failed: ${(rubyRes.stderr || rubyRes.stdout || rubyRes.error?.message || "").trim()}`);
      return { ok: false, mode, errors: [...new Set(errors)], warnings: [...new Set(warnings)], caskPath };
    }
  }

  const dist = inspected.distribution;
  const manifest = {
    schemaVersion: 1,
    mode,
    tapRepository: TAP_REPOSITORY,
    tapName: TAP_NAME,
    caskPath: CASK_REL_PATH,
    version: brand.version,
    tag: `v${brand.version}`,
    filename: `${brand.slug}-${brand.version}-arm64.dmg`,
    sha256: inspected.sha256,
    appName: `${brand.displayName}.app`,
    arch: "arm64",
    minMacOs: REQUIRED_MIN_MACOS,
    installCommand: `brew install --cask ${TAP_NAME}/${CASK_TOKEN}`,
    upgradeCommand: `brew upgrade --cask ${TAP_NAME}/${CASK_TOKEN}`,
    developerIdSigned: Boolean(dist?.appSignature && !dist.appSignature.isAdhoc && dist.appSignature.teamIdentifier),
    notarized: Boolean(dist?.appStapled && dist?.dmg?.stapled),
    gatekeeperSpctlAccepted: Boolean(dist?.appSpctlAccepted && dist?.dmg?.spctlAccepted),
    localCodesignDeepStrict: Boolean(dist?.appCodesignDeepStrict),
  };
  writeFileSync(join(safeOutDir, "homebrew-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });

  return {
    ok: true,
    mode,
    errors: [],
    warnings: [...new Set(warnings)],
    caskPath,
    manifest,
  };
}

const VALUE_FLAGS = new Set(["--dmg", "--out-dir", "--release-manifest", "--mode"]);
const BOOL_FLAGS = new Set(["--allow-unnotarized-release", "--json"]);

function runCli(argv) {
  assertKnownFlags(argv, VALUE_FLAGS, BOOL_FLAGS);
  const dmgPath = parseFlagValue(argv, "--dmg");
  const outDir = parseFlagValue(argv, "--out-dir");
  const releaseManifestPath = parseFlagValue(argv, "--release-manifest");
  const mode = parseFlagValue(argv, "--mode") || "release";
  const allowUnnotarizedRelease = argv.includes("--allow-unnotarized-release");
  const jsonOutput = argv.includes("--json");

  if (!dmgPath) throw new Error("Missing required --dmg <path>");
  if (!outDir) throw new Error("Missing required --out-dir <empty-dir>");

  const result = generateHomebrewCaskStage({
    dmgPath,
    outDir,
    brand: defaultBrand,
    releaseManifestPath,
    mode,
    allowUnnotarizedRelease,
    repoRoot: root,
    distDir: join(build, "desktop-dist"),
  });

  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Homebrew Cask (${result.mode}) for ${defaultBrand.displayName} ${defaultBrand.version}`);
    if (result.caskPath) console.log(`  cask: ${result.caskPath}`);
    if (result.manifest) console.log(`  sha256: ${result.manifest.sha256}`);
    for (const w of result.warnings) console.warn(`  [warn] ${w}`);
    for (const e of result.errors) console.error(`  [error] ${e}`);
    if (result.ok) console.log("Homebrew Cask generation passed.");
  }
  if (!result.ok) process.exitCode = 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[homebrew-cask] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
