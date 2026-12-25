import { execFileSync, spawnSync } from "node:child_process";
import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse as parsePath, relative, resolve } from "node:path";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FORMAL_SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const REQUIRED_MACOS_USAGE_KEYS = [
  "NSMicrophoneUsageDescription",
  "NSCalendarsUsageDescription",
  "NSCalendarsFullAccessUsageDescription",
  "NSRemindersUsageDescription",
  "NSRemindersFullAccessUsageDescription",
];

export const WINDOWS_BUILD_EVIDENCE_FILENAME = ".xtwork-windows-build-evidence.json";
export const DEFAULT_UPDATE_DELTAS = 3;
export const MAX_UPDATE_DELTAS = 10;
export const CANONICAL_R2_UPDATE_PREFIX = "xtwork-v2/updates";
export const R2_IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const R2_MANIFEST_CACHE_CONTROL = "no-store";

const FORBIDDEN_R2_UPLOAD_FILENAMES = [
  /^latest(?:-[a-z0-9-]+)?\.yml$/i,
  /^latest(?:-[a-z0-9-]+)?\.json$/i,
  /\.blockmap$/i,
  /^xiaotong-work[-_]/i,
  /\.map$/i,
  /\.pdb$/i,
  /\.dsym$/i,
  /\.log$/i,
  /\.appimage$/i,
  /-mac\.zip$/i,
];

export function parseUpdateDeltasCount(rawValue) {
  if (rawValue === undefined || rawValue === null) {
    return DEFAULT_UPDATE_DELTAS;
  }
  const trimmed = String(rawValue).trim();
  if (trimmed === "") {
    return DEFAULT_UPDATE_DELTAS;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid XTWORK_UPDATE_DELTAS "${rawValue}": expected an integer between 0 and ${MAX_UPDATE_DELTAS}`,
    );
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_UPDATE_DELTAS) {
    throw new Error(
      `Invalid XTWORK_UPDATE_DELTAS "${rawValue}": expected an integer between 0 and ${MAX_UPDATE_DELTAS}`,
    );
  }
  return parsed;
}

const FORBIDDEN_PUBLIC_ASSET_PATTERNS = [
  /^latest(?:-[a-z0-9-]+)?\.yml$/i,
  /\.blockmap$/i,
  /^xiaotong-work[-_]/i,
  /\.map$/i,
  /\.pdb$/i,
  /\.dsym$/i,
  /\.log$/i,
  /\.syso$/i,
  /^update-.*\.json$/i,
  /\.delta$/i,
  /^pkgbuild$/i,
  /^install\.(?:sh|ps1)$/i,
  /^\.xtwork-.*$/i,
];

export function escapeNsisString(value) {
  return String(value ?? "").replace(/[$"\n\r\t]/g, (ch) => {
    if (ch === "$") return "$$";
    if (ch === '"') return '$\\"';
    if (ch === "\n") return "$\\n";
    if (ch === "\r") return "$\\r";
    return "$\\t";
  });
}

export function renderWindowsInstallerEntryNsh(brand, guardSource) {
  if (typeof guardSource !== "string" || guardSource.trim().length === 0) {
    throw new Error("Windows NSIS guard source must be a non-empty string");
  }
  const normalizedGuard = guardSource.replace(/^\uFEFF/, "");
  const appId = escapeNsisString(brand.identifier);
  const appExe = escapeNsisString(`${brand.displayName}.exe`);
  return `\uFEFF!define XTWORK_APP_ID "${appId}"\r\n!define XTWORK_APP_EXE "${appExe}"\r\n!define XTWORK_INSTALL_MARKER ".xtwork-v2-install-marker"\r\n${normalizedGuard}`;
}

export function parseFlagValue(argv, flagName) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flagName) {
      return argv[i + 1] ?? "";
    }
    if (arg.startsWith(`${flagName}=`)) {
      return arg.slice(flagName.length + 1);
    }
  }
  return null;
}

const BUILD_DESKTOP_VALUE_FLAGS = new Set(["--target", "--stage-dir"]);
const BUILD_DESKTOP_BOOL_FLAGS = new Set([
  "--release",
  "--upload",
  "--skip-dmg",
  "--skip-installer",
  "--manual-update-only",
  "--require-windows-sign",
  "--allow-prerelease",
  "--allow-unsigned-windows-cross-upload",
  "--allow-republish",
]);

export function assertKnownFlags(argv, valueFlags, boolFlags) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("-")) {
      throw new Error(`Unexpected positional argument "${arg}"`);
    }
    const eqIdx = arg.indexOf("=");
    const flagName = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
    if (valueFlags.has(flagName)) {
      if (eqIdx === -1) {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) {
          throw new Error(`Flag "${flagName}" requires a value`);
        }
        i += 1;
      }
      continue;
    }
    if (boolFlags.has(flagName) && eqIdx === -1) {
      continue;
    }
    throw new Error(`Unknown or malformed CLI flag "${arg}"`);
  }
}

export function resolveExplicitMode(argv) {
  const modeArg = parseFlagValue(argv, "--mode");
  const hasReleaseFlag = argv.includes("--release");
  if (modeArg !== null) {
    const trimmed = modeArg.trim();
    if (trimmed !== "candidate" && trimmed !== "release") {
      throw new Error(`Invalid --mode "${modeArg}"; expected "candidate" or "release"`);
    }
    if (trimmed === "candidate" && hasReleaseFlag) {
      throw new Error('Conflicting flags: --mode candidate cannot be combined with --release');
    }
    return trimmed;
  }
  return hasReleaseFlag ? "release" : "candidate";
}

export function parseReleaseBuildOptions(argv, env = process.env, { allowVerifyFlags = false } = {}) {
  const valueFlags = new Set(BUILD_DESKTOP_VALUE_FLAGS);
  const boolFlags = new Set(BUILD_DESKTOP_BOOL_FLAGS);
  if (allowVerifyFlags) {
    for (const f of ["--mode", "--dist-dir", "--attestation-dir"]) valueFlags.add(f);
    for (const f of ["--verify-bundle", "--preflight-only", "--json"]) boolFlags.add(f);
  }
  assertKnownFlags(argv, valueFlags, boolFlags);
  const upload = argv.includes("--upload");
  const explicitMode = resolveExplicitMode(argv);
  const release = explicitMode === "release" || upload;
  const skipDmg = argv.includes("--skip-dmg");
  const skipInstaller = argv.includes("--skip-installer");
  const manualUpdateOnly = argv.includes("--manual-update-only");
  const requireWindowsSign = argv.includes("--require-windows-sign");
  const allowPrerelease = argv.includes("--allow-prerelease");
  const allowUnsignedWindowsCrossUpload = argv.includes("--allow-unsigned-windows-cross-upload");
  const allowRepublish = argv.includes("--allow-republish");
  const stageDir = parseFlagValue(argv, "--stage-dir");
  const macSignIdentity = (env.XTWORK_MACOS_SIGN_IDENTITY ?? "").trim();
  const macNotaryProfile = (env.XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE ?? "").trim();
  const macNotaryKeychain = (env.XTWORK_MACOS_NOTARY_KEYCHAIN ?? "").trim();
  const winSignCertificate = (env.XTWORK_WINDOWS_SIGN_CERTIFICATE ?? "").trim();
  const winSignCommand = (env.XTWORK_WINDOWS_SIGN_COMMAND ?? "").trim();
  const winTimestampUrl = (env.XTWORK_WINDOWS_TIMESTAMP_URL ?? "").trim();
  const updatePublicKey = (env.XTWORK_UPDATE_PUBLIC_KEY ?? "").trim();
  const updatePrivateKey = (env.MYGO_UPDATER_PRIVATE_KEY ?? "").trim();
  const updateDeltas = parseUpdateDeltasCount(env.XTWORK_UPDATE_DELTAS);
  return {
    mode: release ? "release" : "candidate",
    release,
    upload,
    skipDmg,
    skipInstaller,
    manualUpdateOnly,
    requireWindowsSign,
    allowPrerelease,
    allowUnsignedWindowsCrossUpload,
    allowRepublish,
    stageDir,
    macSignIdentity,
    macNotaryProfile,
    macNotaryKeychain,
    winSignCertificate,
    winSignCommand,
    winTimestampUrl,
    updatePublicKey,
    updatePrivateKey,
    updateDeltas,
  };
}

export function listCodesigningIdentities() {
  if (process.platform !== "darwin") return [];
  const res = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  if (res.error || res.status !== 0) return [];
  return parseSecurityIdentities(res.stdout ?? "");
}

export function parseSecurityIdentities(output) {
  const identities = [];
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const match = line.match(/^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"([^"]+)"/);
    if (match) {
      identities.push({ sha1: match[1].toUpperCase(), name: match[2] });
    }
  }
  return identities;
}

function matchesSigningIdentity(configured, identities) {
  const normalized = configured.trim();
  if (!normalized || normalized === "-") return false;
  const upper = normalized.toUpperCase();
  return identities.some(
    (entry) =>
      entry.sha1 === upper ||
      entry.name === normalized ||
      entry.name.includes(normalized),
  );
}

export function validateReleasePreflight({
  target,
  brand,
  options,
  env = process.env,
  availableIdentities,
  checkCertFiles = true,
  hostPlatform = process.platform,
}) {
  const errors = [];
  const warnings = [];

  if (typeof brand.version !== "string" || !SEMVER_PATTERN.test(brand.version.trim())) {
    errors.push(`Invalid brand.version "${brand.version}"`);
  }
  if (typeof brand.updateUrl !== "string" || !/^https:\/\/.+\/xtwork-v2\//.test(brand.updateUrl)) {
    errors.push(`brand.updateUrl must use https:// with isolated /xtwork-v2/ prefix, got "${brand.updateUrl}"`);
  }

  const hasPubKey = Boolean(options.updatePublicKey);
  const hasPrivKey = Boolean(options.updatePrivateKey);
  if (
    options.updateDeltas !== undefined &&
    (!Number.isInteger(options.updateDeltas) ||
      options.updateDeltas < 0 ||
      options.updateDeltas > MAX_UPDATE_DELTAS)
  ) {
    errors.push(
      `Invalid XTWORK_UPDATE_DELTAS "${options.updateDeltas}": expected an integer between 0 and ${MAX_UPDATE_DELTAS}`,
    );
  }
  if (hasPubKey && !hasPrivKey) {
    errors.push("Signed update artifacts need MYGO_UPDATER_PRIVATE_KEY when XTWORK_UPDATE_PUBLIC_KEY is set");
  }
  if (!hasPubKey && hasPrivKey) {
    errors.push("Signed update artifacts need XTWORK_UPDATE_PUBLIC_KEY when MYGO_UPDATER_PRIVATE_KEY is set");
  }

  if (options.manualUpdateOnly && options.upload) {
    errors.push("--manual-update-only cannot be combined with --upload");
  }
  if (options.manualUpdateOnly && (hasPubKey || hasPrivKey)) {
    errors.push("--manual-update-only cannot be used when XTWORK_UPDATE_PUBLIC_KEY or MYGO_UPDATER_PRIVATE_KEY is set");
  }

  if (options.upload) {
    const missingUploadEnv = [
      "XTWORK_UPDATE_PUBLIC_KEY",
      "MYGO_UPDATER_PRIVATE_KEY",
      "R2_ACCOUNT_ID",
      "R2_BUCKET",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
    ].filter((key) => !(env[key] ?? "").trim());
    if (missingUploadEnv.length > 0) {
      errors.push(`R2 upload needs ${missingUploadEnv.join(", ")}`);
    }
    if (target.goos === "windows" && hostPlatform !== "win32") {
      if (options.allowUnsignedWindowsCrossUpload) {
        warnings.push(
          "Cross-host Windows --upload enabled without live Authenticode verification (--allow-unsigned-windows-cross-upload)",
        );
      } else {
        errors.push(
          "Refusing Windows --upload from non-Windows host without live Authenticode verification (pass --allow-unsigned-windows-cross-upload to override)",
        );
      }
    }
  }

  if (options.release) {
    if (!options.allowPrerelease && !FORMAL_SEMVER_PATTERN.test(String(brand.version ?? "").trim())) {
      errors.push(`Formal release requires stable X.Y.Z brand.version, got "${brand.version}"`);
    }
    if (String(brand.stageLabel ?? "").trim().toLowerCase() === "alpha" && !options.allowPrerelease) {
      errors.push(`Formal release must not use stageLabel "${brand.stageLabel}"`);
    }
    const downloadUrl = String(brand.downloadUrl ?? "").trim();
    if (!/^https:\/\/.+/.test(downloadUrl)) {
      errors.push(`Formal release requires an https:// brand.downloadUrl, got "${downloadUrl}"`);
    }
    const releaseRepo = String(brand.releaseRepository ?? "").trim();
    if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(releaseRepo)) {
      errors.push(`Formal release requires owner/repo in brand.releaseRepository, got "${releaseRepo}"`);
    }
    const supportUrl = String(brand.supportUrl ?? "").trim();
    if (!/^https:\/\/.+/.test(supportUrl)) {
      errors.push(`Formal release requires an https:// brand.supportUrl, got "${supportUrl}"`);
    }
    if (releaseRepo && supportUrl.toLowerCase().includes(`github.com/${releaseRepo.toLowerCase()}`)) {
      errors.push(`Formal release brand.supportUrl must not point to release repository ${releaseRepo}`);
    }
    if (/(?:t3\.codes|pingdotgg\/t3code)/i.test(`${downloadUrl} ${supportUrl} ${releaseRepo}`)) {
      errors.push("Formal release brand URLs must not reference upstream t3.codes or pingdotgg/t3code");
    }

    if (!options.manualUpdateOnly && (!hasPubKey || !hasPrivKey)) {
      errors.push(
        "Formal release requires XTWORK_UPDATE_PUBLIC_KEY and MYGO_UPDATER_PRIVATE_KEY (or pass --manual-update-only for a manual-install-only build)",
      );
    }

    if (target.goos === "darwin") {
      if (options.skipDmg) {
        errors.push("Formal macOS release cannot use --skip-dmg");
      }
      if (!options.macSignIdentity || options.macSignIdentity === "-") {
        errors.push(
          "Formal macOS release requires a Developer ID signing identity in XTWORK_MACOS_SIGN_IDENTITY (ad-hoc '-' is forbidden)",
        );
      } else {
        const identities = availableIdentities ?? listCodesigningIdentities();
        if (identities.length === 0) {
          errors.push(
            "Formal macOS release stopped safely: 0 valid codesigning identities found in keychain",
          );
        } else if (!matchesSigningIdentity(options.macSignIdentity, identities)) {
          errors.push(
            `Formal macOS release stopped safely: configured XTWORK_MACOS_SIGN_IDENTITY was not found among ${identities.length} keychain identit${identities.length === 1 ? "y" : "ies"}`,
          );
        }
      }
      if (!options.macNotaryProfile) {
        errors.push(
          "Formal macOS release requires XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE for Apple notarization and stapling",
        );
      }
    }

    if (target.goos === "windows") {
      if (options.skipInstaller || options.skipDmg) {
        errors.push("Formal Windows release cannot skip the NSIS installer");
      }
      if (!options.winSignCertificate && !options.winSignCommand) {
        errors.push(
          "Formal Windows release requires Authenticode signing credentials in XTWORK_WINDOWS_SIGN_CERTIFICATE or XTWORK_WINDOWS_SIGN_COMMAND",
        );
      } else if (options.winSignCertificate && !options.winSignCommand) {
        if (checkCertFiles && !existsSync(options.winSignCertificate)) {
          errors.push("Formal Windows release signing certificate file configured in XTWORK_WINDOWS_SIGN_CERTIFICATE was not found");
        }
        if (!(env.MYGO_WINDOWS_CERTIFICATE_PASSWORD ?? "").trim()) {
          errors.push(
            "Formal Windows release with XTWORK_WINDOWS_SIGN_CERTIFICATE requires MYGO_WINDOWS_CERTIFICATE_PASSWORD",
          );
        }
      }
    }
  } else if (target.goos === "darwin") {
    if (!options.macSignIdentity || options.macSignIdentity === "-") {
      warnings.push(
        "Local candidate macOS build uses ad-hoc signing without Apple notarization; Gatekeeper will reject downloads on other Macs",
      );
    } else if (!options.macNotaryProfile) {
      warnings.push(
        "Candidate macOS build has a signing identity but no XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE; bundle will not be notarized",
      );
    }
  } else if (target.goos === "windows") {
    if (!options.winSignCertificate && !options.winSignCommand) {
      warnings.push(
        "Local candidate Windows build has no Authenticode certificate; installer is unsigned and not suitable for formal public distribution",
      );
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

export function compareOsVersions(a, b) {
  const left = String(a).trim().split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = String(b).trim().split(".").map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] ?? 0;
    const r = right[i] ?? 0;
    if (l !== r) return l < r ? -1 : 1;
  }
  return 0;
}

export function parseOtoolMachOInfo(otoolOutput) {
  const lines = String(otoolOutput ?? "").split(/\r?\n/);
  const minOsList = [];
  let installName = null;
  let currentCmd = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith("cmd ")) {
      currentCmd = line.slice(4).trim();
      continue;
    }
    if (currentCmd === "LC_BUILD_VERSION" && line.startsWith("minos ")) {
      minOsList.push(line.slice("minos ".length).trim());
    } else if (currentCmd === "LC_VERSION_MIN_MACOSX" && line.startsWith("version ")) {
      minOsList.push(line.slice("version ".length).trim());
    } else if (currentCmd === "LC_ID_DYLIB" && line.startsWith("name ")) {
      const rest = line.slice("name ".length).trim();
      installName = rest.replace(/\s+\(offset\s+\d+\)$/, "").trim();
    }
  }

  return { minOsList, installName };
}

export function parseCodesignDetails(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  let isAdhoc = false;
  const authorities = [];
  let teamIdentifier = null;
  let flags = "";
  let hasTimestamp = false;

  for (const line of lines) {
    if (line.startsWith("Signature=")) {
      if (line.slice("Signature=".length).trim() === "adhoc") isAdhoc = true;
    } else if (line.startsWith("Authority=")) {
      authorities.push(line.slice("Authority=".length).trim());
    } else if (line.startsWith("TeamIdentifier=")) {
      const value = line.slice("TeamIdentifier=".length).trim();
      teamIdentifier = value === "not set" ? null : value;
    } else if (line.startsWith("CodeDirectory ")) {
      const match = line.match(/flags=0x[0-9a-f]+\(([^)]*)\)/i);
      if (match) flags = match[1];
    } else if (line.startsWith("Timestamp=")) {
      hasTimestamp = true;
    }
  }

  const hasHardenedRuntime = flags.split(",").map((part) => part.trim()).includes("runtime");
  return {
    isAdhoc,
    authorities,
    teamIdentifier,
    flags,
    hasHardenedRuntime,
    hasTimestamp,
  };
}

export function parseEntitlementsSummary(rawOutput) {
  const text = String(rawOutput ?? "");
  const enabledKeys = [];
  const xmlRegex = /<key>([^<]+)<\/key>\s*<true\s*\/>/g;
  let match;
  while ((match = xmlRegex.exec(text)) !== null) {
    enabledKeys.push(match[1]);
  }
  const diagRegex = /\[Key\]\s+([^\r\n]+)\r?\n\s*\[Value\]\r?\n\s*\[Bool\]\s+true/g;
  while ((match = diagRegex.exec(text)) !== null) {
    const key = match[1].trim();
    if (!enabledKeys.includes(key)) enabledKeys.push(key);
  }
  const forbiddenHardenedEntitlements = [
    "com.apple.security.get-task-allow",
    "com.apple.security.cs.disable-library-validation",
    "com.apple.security.cs.allow-unsigned-executable-memory",
  ].filter((key) => enabledKeys.includes(key));
  return {
    enabledKeys,
    hasGetTaskAllow: enabledKeys.includes("com.apple.security.get-task-allow"),
    forbiddenHardenedEntitlements,
  };
}

export function isMachOFile(filePath) {
  const fd = openSync(filePath, "r");
  try {
    const head = Buffer.alloc(8);
    const bytesRead = readSync(fd, head, 0, 8, 0);
    if (bytesRead < 8) return false;
    const magic = head.readUInt32BE(0);
    if (MACHO_MAGICS.has(magic)) return true;
    if (magic === 0xcafebabf) return true;
    if (magic === 0xcafebabe) {
      const archCount = head.readUInt32BE(4);
      return archCount > 0 && archCount < 20;
    }
    return false;
  } finally {
    closeSync(fd);
  }
}

export function findMachOFiles(rootDir) {
  if (!existsSync(rootDir)) return [];
  const found = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && isMachOFile(fullPath)) {
        found.push(fullPath);
      }
    }
  }
  return found.sort();
}

export function inspectMacosDmgOnly({ dmgPath, mode = "candidate" }) {
  const errors = [];
  const warnings = [];
  if (process.platform !== "darwin") {
    return {
      ok: false,
      errors: [`Direct macOS DMG signature verification requires macOS host for ${dmgPath}`],
      warnings,
      dmg: null,
    };
  }
  if (!existsSync(dmgPath)) {
    return {
      ok: false,
      errors: [`macOS DMG not found at ${dmgPath}`],
      warnings,
      dmg: null,
    };
  }
  const dmgVerify = spawnSync("codesign", ["--verify", "--strict", dmgPath], { encoding: "utf8" });
  const dmgDetailsRes = spawnSync("codesign", ["-dvv", dmgPath], { encoding: "utf8" });
  const dmgDetails = parseCodesignDetails(`${dmgDetailsRes.stderr ?? ""}\n${dmgDetailsRes.stdout ?? ""}`);
  const dmgStapler = spawnSync("xcrun", ["stapler", "validate", dmgPath], { encoding: "utf8" });
  const dmgSpctl = spawnSync(
    "spctl",
    ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=4", dmgPath],
    { encoding: "utf8" },
  );
  const dmg = {
    path: basename(dmgPath),
    sha256: sha256File(dmgPath).toString("hex"),
    codesignStrict: dmgVerify.status === 0,
    signature: dmgDetails,
    stapled: dmgStapler.status === 0,
    spctlAccepted: dmgSpctl.status === 0,
    spctlOutput: `${dmgSpctl.stdout ?? ""}${dmgSpctl.stderr ?? ""}`.trim(),
  };
  if (mode === "release") {
    if (!dmg.codesignStrict) errors.push(`Formal release DMG failed codesign --verify --strict: ${dmg.path}`);
    if (dmgDetails.isAdhoc || !dmgDetails.teamIdentifier) {
      errors.push(`Formal release DMG must be signed with a Developer ID TeamIdentifier: ${dmg.path}`);
    }
    if (!dmgDetails.hasTimestamp) errors.push(`Formal release DMG is missing secure timestamp: ${dmg.path}`);
    if (!dmg.stapled) errors.push(`Formal release DMG has no valid stapled notarization ticket: ${dmg.path}`);
    if (!dmg.spctlAccepted) errors.push(`Gatekeeper spctl rejected DMG: ${dmg.spctlOutput}`);
  } else if (!dmg.spctlAccepted) {
    warnings.push(`DMG Gatekeeper spctl status (candidate): ${dmg.spctlOutput || "rejected"}`);
  }
  return { ok: errors.length === 0, errors, warnings, dmg };
}

export function inspectMacosAppBundle({
  appPath,
  dmgPath = null,
  expectedBrand,
  mode = "candidate",
  maxMinOs = "13.5",
}) {
  const errors = [];
  const warnings = [];
  const isRelease = mode === "release";

  if (process.platform !== "darwin") {
    return {
      ok: false,
      mode,
      errors: ["Direct macOS bundle verification requires a macOS host"],
      warnings,
      infoPlist: null,
      binaries: [],
      distribution: {},
    };
  }

  if (!existsSync(appPath)) {
    return {
      ok: false,
      mode,
      errors: [`macOS app bundle not found at ${appPath}`],
      warnings,
      infoPlist: null,
      binaries: [],
      distribution: {},
    };
  }

  const infoPlistPath = join(appPath, "Contents", "Info.plist");
  let infoPlist = null;
  if (!existsSync(infoPlistPath)) {
    errors.push(`Missing Info.plist at ${infoPlistPath}`);
  } else {
    const plistJson = execFileSync("plutil", ["-convert", "json", "-o", "-", infoPlistPath], {
      encoding: "utf8",
    });
    infoPlist = JSON.parse(plistJson);
    if (infoPlist.CFBundleIdentifier !== expectedBrand.identifier) {
      errors.push(
        `Info.plist CFBundleIdentifier "${infoPlist.CFBundleIdentifier}" does not match brand.identifier "${expectedBrand.identifier}"`,
      );
    }
    if (infoPlist.CFBundleName !== expectedBrand.displayName || infoPlist.CFBundleDisplayName !== expectedBrand.displayName) {
      errors.push(
        `Info.plist bundle name "${infoPlist.CFBundleName}" / "${infoPlist.CFBundleDisplayName}" does not match "${expectedBrand.displayName}"`,
      );
    }
    if (infoPlist.CFBundleShortVersionString !== expectedBrand.version || infoPlist.CFBundleVersion !== expectedBrand.version) {
      errors.push(
        `Info.plist version "${infoPlist.CFBundleShortVersionString}" / "${infoPlist.CFBundleVersion}" does not match brand.version "${expectedBrand.version}"`,
      );
    }
    if (infoPlist.LSMinimumSystemVersion !== maxMinOs) {
      errors.push(
        `Info.plist LSMinimumSystemVersion "${infoPlist.LSMinimumSystemVersion}" does not match expected "${maxMinOs}"`,
      );
    }
    if (infoPlist.CFBundleIconName !== "AppIcon") {
      errors.push(`Info.plist CFBundleIconName must be "AppIcon", got "${infoPlist.CFBundleIconName ?? ""}"`);
    }
    for (const key of REQUIRED_MACOS_USAGE_KEYS) {
      if (typeof infoPlist[key] !== "string" || infoPlist[key].trim() === "") {
        errors.push(`Info.plist is missing required usage description "${key}"`);
      }
    }
  }

  const appDetailsRes = spawnSync("codesign", ["-dvv", appPath], { encoding: "utf8" });
  const appDetails = parseCodesignDetails(`${appDetailsRes.stderr ?? ""}\n${appDetailsRes.stdout ?? ""}`);
  const appEntRes = spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", appPath], { encoding: "utf8" });
  const appEntitlements = parseEntitlementsSummary(`${appEntRes.stdout ?? ""}\n${appEntRes.stderr ?? ""}`);
  for (const forbiddenEnt of appEntitlements.forbiddenHardenedEntitlements) {
    errors.push(`App bundle carries disallowed entitlement ${forbiddenEnt}`);
  }
  for (const requiredAppEnt of [
    "com.apple.security.device.audio-input",
    "com.apple.security.personal-information.calendars",
  ]) {
    if (!appEntitlements.enabledKeys.includes(requiredAppEnt)) {
      errors.push(`App bundle is missing entitlement ${requiredAppEnt}`);
    }
  }
  if (isRelease && (!appDetails.teamIdentifier || appDetails.isAdhoc)) {
    errors.push("Formal release app bundle must be signed with a Developer ID TeamIdentifier");
  }

  const machOFiles = findMachOFiles(appPath);
  const binaries = [];
  let highestMinOs = null;
  let foundEventKitDylib = false;
  let sameTeamVerified = Boolean(appDetails.teamIdentifier && !appDetails.isAdhoc);

  for (const filePath of machOFiles) {
    const relPath = relative(appPath, filePath).replaceAll("\\", "/");
    const otoolRes = spawnSync("otool", ["-l", filePath], { encoding: "utf8" });
    const otoolInfo = otoolRes.status === 0
      ? parseOtoolMachOInfo(otoolRes.stdout)
      : { minOsList: [], installName: null };
    if (otoolRes.status !== 0) {
      errors.push(`otool -l failed for ${relPath}: ${(otoolRes.stderr || "").trim()}`);
    }
    for (const minOs of otoolInfo.minOsList) {
      if (!highestMinOs || compareOsVersions(minOs, highestMinOs) > 0) {
        highestMinOs = minOs;
      }
      if (compareOsVersions(minOs, maxMinOs) > 0) {
        errors.push(`Mach-O binary ${relPath} declares minos ${minOs}, exceeding bundle LSMinimumSystemVersion ${maxMinOs}`);
      }
    }
    if (relPath === "Contents/Resources/eventkit/libxtwork-eventkit.dylib") {
      foundEventKitDylib = true;
      if (otoolInfo.installName !== "@loader_path/libxtwork-eventkit.dylib") {
        errors.push(
          `EventKit dylib LC_ID_DYLIB must be "@loader_path/libxtwork-eventkit.dylib", got "${otoolInfo.installName ?? ""}"`,
        );
      }
      const otoolBody = otoolRes.stdout.split(/\r?\n/).slice(1).join("\n");
      if (/\/Users\/|\/home\/|[A-Za-z]:\\Users\\/i.test(otoolBody)) {
        errors.push(`EventKit dylib load commands leaked a local build path in ${relPath}`);
      }
    }

    const verifyRes = spawnSync("codesign", ["--verify", "--strict", filePath], { encoding: "utf8" });
    const verifyOk = verifyRes.status === 0;
    if (!verifyOk) {
      errors.push(`codesign --verify --strict failed for ${relPath}: ${(verifyRes.stderr || verifyRes.stdout || "").trim()}`);
    }

    const detailsRes = spawnSync("codesign", ["-dvv", filePath], { encoding: "utf8" });
    const details = parseCodesignDetails(`${detailsRes.stderr ?? ""}\n${detailsRes.stdout ?? ""}`);
    const entRes = spawnSync("codesign", ["-d", "--entitlements", "-", "--xml", filePath], { encoding: "utf8" });
    const entitlements = parseEntitlementsSummary(`${entRes.stdout ?? ""}\n${entRes.stderr ?? ""}`);
    for (const forbiddenEnt of entitlements.forbiddenHardenedEntitlements) {
      errors.push(`Mach-O binary ${relPath} carries disallowed entitlement ${forbiddenEnt}`);
    }

    if (
      !details.teamIdentifier ||
      details.isAdhoc ||
      !appDetails.teamIdentifier ||
      details.teamIdentifier !== appDetails.teamIdentifier
    ) {
      sameTeamVerified = false;
    }

    if (isRelease) {
      if (details.isAdhoc || !details.teamIdentifier) {
        errors.push(`Formal release binary ${relPath} must not be ad-hoc signed`);
      }
      if (appDetails.teamIdentifier && details.teamIdentifier && details.teamIdentifier !== appDetails.teamIdentifier) {
        errors.push(
          `Formal release binary ${relPath} TeamIdentifier "${details.teamIdentifier}" does not match app TeamIdentifier "${appDetails.teamIdentifier}"`,
        );
      }
      if (!details.hasHardenedRuntime) {
        errors.push(`Formal release binary ${relPath} is missing Hardened Runtime flag`);
      }
      if (!details.hasTimestamp) {
        errors.push(`Formal release binary ${relPath} is missing a secure signing timestamp`);
      }
    }

    binaries.push({
      path: relPath,
      minOs: otoolInfo.minOsList,
      installName: otoolInfo.installName,
      verifyOk,
      signature: details,
      entitlements: entitlements.enabledKeys,
    });
  }

  if (!foundEventKitDylib) {
    errors.push("Expected macOS bundle to include Contents/Resources/eventkit/libxtwork-eventkit.dylib");
  }

  const appDeepVerify = spawnSync("codesign", ["--verify", "--deep", "--strict", appPath], { encoding: "utf8" });
  if (appDeepVerify.status !== 0) {
    errors.push(`codesign --verify --deep --strict failed on bundle: ${(appDeepVerify.stderr || appDeepVerify.stdout || "").trim()}`);
  }

  const appStapler = spawnSync("xcrun", ["stapler", "validate", appPath], { encoding: "utf8" });
  const appSpctl = spawnSync("spctl", ["--assess", "--type", "execute", "--verbose=4", appPath], {
    encoding: "utf8",
  });
  const syspolicyCheck = spawnSync("syspolicy_check", ["distribution", appPath], { encoding: "utf8" });
  const hasSyspolicy = !syspolicyCheck.error;

  const distribution = {
    appCodesignDeepStrict: appDeepVerify.status === 0,
    appSignature: appDetails,
    appEntitlements: appEntitlements.enabledKeys,
    sameTeamVerified: machOFiles.length > 0 && sameTeamVerified,
    appStapled: appStapler.status === 0,
    appSpctlAccepted: appSpctl.status === 0,
    appSpctlOutput: `${appSpctl.stdout ?? ""}${appSpctl.stderr ?? ""}`.trim(),
    appSyspolicyChecked: hasSyspolicy,
    appSyspolicyAccepted: hasSyspolicy ? syspolicyCheck.status === 0 : null,
    appSyspolicyOutput: hasSyspolicy
      ? `${syspolicyCheck.stdout ?? ""}${syspolicyCheck.stderr ?? ""}`.trim()
      : null,
    highestMinOs,
    dmg: null,
  };

  if (dmgPath && existsSync(dmgPath)) {
    const dmgAudit = inspectMacosDmgOnly({ dmgPath, mode });
    distribution.dmg = dmgAudit.dmg;
    errors.push(...dmgAudit.errors);
    warnings.push(...dmgAudit.warnings);
    if (
      isRelease &&
      appDetails.teamIdentifier &&
      dmgAudit.dmg?.signature?.teamIdentifier &&
      dmgAudit.dmg.signature.teamIdentifier !== appDetails.teamIdentifier
    ) {
      errors.push(
        `Formal release DMG TeamIdentifier "${dmgAudit.dmg.signature.teamIdentifier}" does not match app TeamIdentifier "${appDetails.teamIdentifier}"`,
      );
    }
  }

  if (isRelease) {
    if (!distribution.appStapled) {
      errors.push("Formal release app bundle has no valid stapled notarization ticket");
    }
    if (!distribution.appSpctlAccepted) {
      errors.push(`Gatekeeper spctl rejected app bundle: ${distribution.appSpctlOutput}`);
    }
    if (distribution.appSyspolicyChecked && !distribution.appSyspolicyAccepted) {
      errors.push(`syspolicy_check distribution failed: ${distribution.appSyspolicyOutput}`);
    }
    if (!distribution.dmg) {
      errors.push("Formal macOS release requires a verified .dmg disk image");
    }
  } else {
    if (appDetails.isAdhoc) {
      warnings.push("App bundle uses ad-hoc signature (local candidate only; not notarized for public distribution)");
    }
    if (!distribution.appStapled) {
      warnings.push("App bundle has no notarization ticket (expected for local candidate build without Developer ID)");
    }
    if (!distribution.appSpctlAccepted) {
      warnings.push(`Gatekeeper spctl status (candidate): ${distribution.appSpctlOutput || "rejected"}`);
    }
  }

  return {
    ok: errors.length === 0,
    mode,
    errors,
    warnings,
    infoPlist,
    binaries,
    distribution,
  };
}

export function verifyInstallerArtifactFormat(filePath, item) {
  const buf = readFileSync(filePath);
  if (buf.byteLength === 0) {
    return [`Empty installer artifact: ${item.filename}`];
  }
  if (item.kind === "nsis-exe") {
    if (buf.byteLength < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
      return [`Expected Windows PE header (MZ) for ${item.filename}`];
    }
    const peOffset = buf.readUInt32LE(60);
    if (
      peOffset + 6 > buf.byteLength ||
      buf[peOffset] !== 0x50 ||
      buf[peOffset + 1] !== 0x45 ||
      buf[peOffset + 2] !== 0 ||
      buf[peOffset + 3] !== 0
    ) {
      return [`Expected valid PE signature for ${item.filename}`];
    }
    const machine = buf.readUInt16LE(peOffset + 4);
    if (machine !== 0x014c && machine !== 0x8664 && machine !== 0xaa64) {
      return [`Unexpected Windows PE machine 0x${machine.toString(16)} for ${item.filename}`];
    }
    return [];
  }
  if (item.kind === "deb") {
    const header = buf.subarray(0, 8).toString("ascii");
    if (header !== "!<arch>\n") {
      return [`Expected Debian ar archive header (!<arch>\\n) for ${item.filename}`];
    }
    if (!buf.subarray(0, Math.min(buf.byteLength, 256)).toString("latin1").includes("debian-binary")) {
      return [`Debian package ${item.filename} is missing debian-binary member`];
    }
    return [];
  }
  if (item.kind === "rpm") {
    if (
      buf.byteLength < 96 ||
      buf[0] !== 0xed ||
      buf[1] !== 0xab ||
      buf[2] !== 0xee ||
      buf[3] !== 0xdb
    ) {
      return [`Expected RPM lead magic (ed ab ee db) for ${item.filename}`];
    }
    return [];
  }
  if (item.kind === "tar.gz") {
    if (buf.byteLength < 10 || buf[0] !== 0x1f || buf[1] !== 0x8b) {
      return [`Expected gzip magic (1f 8b) for ${item.filename}`];
    }
    return [];
  }
  if (item.kind === "dmg") {
    const tail = buf.byteLength >= 512 ? buf.subarray(buf.byteLength - 512) : buf;
    const isKoly = tail.subarray(0, 4).toString("ascii") === "koly";
    const isXarOrUdif = buf.subarray(0, 4).toString("ascii") === "xar!";
    if (!isKoly && !isXarOrUdif) {
      return [`Expected macOS UDIF disk image (koly trailer) for ${item.filename}`];
    }
    return [];
  }
  return [];
}

export function validateMacosReleaseProof({
  dmgPath,
  dmgSha256,
  appPath,
  brand,
  attestation,
  mode,
}) {
  const errors = [];
  const warnings = [];
  if (process.platform === "darwin") {
    if (appPath && existsSync(appPath)) {
      const live = inspectMacosAppBundle({
        appPath,
        dmgPath,
        expectedBrand: brand,
        mode,
        maxMinOs: "13.5",
      });
      return { ok: live.ok, errors: live.errors, warnings: live.warnings, verified: live.distribution };
    }
    const dmgCheck = inspectMacosDmgOnly({ dmgPath, mode });
    errors.push(...dmgCheck.errors);
    warnings.push(...dmgCheck.warnings);
    if (mode === "release") {
      if (!attestation) {
        errors.push(
          "Formal release bundle lacks macOS app bundle and macOS verification proof (cannot verify nested signatures, Info.plist, and minos without .app or verified macOS attestation)",
        );
      } else {
        errors.push(...validateMacosAttestationPayload(attestation, brand, dmgSha256));
      }
    }
    return { ok: errors.length === 0, errors, warnings, verified: dmgCheck.dmg };
  }

  if (mode === "release") {
    if (!attestation) {
      errors.push(
        "Formal macOS release verification cannot run on a non-macOS host without a verified macOS attestation matching the DMG SHA-256",
      );
      return { ok: false, errors, warnings, verified: null };
    }
    errors.push(...validateMacosAttestationPayload(attestation, brand, dmgSha256));
    return { ok: errors.length === 0, errors, warnings, verified: attestation.distribution ?? null };
  }

  warnings.push("Non-macOS host skipped live codesign/spctl inspection in candidate mode");
  return { ok: true, errors, warnings, verified: attestation?.distribution ?? null };
}

function validateMacosAttestationPayload(attestation, brand, expectedDmgSha256) {
  const errors = [];
  if (!attestation || typeof attestation !== "object") {
    return ["Missing macOS release verification attestation"];
  }
  if (attestation.hostPlatform !== "darwin") {
    errors.push(`macOS attestation must be produced on darwin host, got "${attestation.hostPlatform ?? ""}"`);
  }
  if (attestation.mode !== "release") {
    errors.push(`macOS attestation mode must be "release", got "${attestation.mode ?? ""}"`);
  }
  if (attestation.version !== brand.version) {
    errors.push(`macOS attestation version "${attestation.version ?? ""}" does not match "${brand.version}"`);
  }
  if (attestation.identifier !== brand.identifier) {
    errors.push(`macOS attestation identifier "${attestation.identifier ?? ""}" does not match "${brand.identifier}"`);
  }
  const dist = attestation.distribution;
  if (!dist || typeof dist !== "object") {
    errors.push("macOS attestation is missing distribution verification results");
    return errors;
  }
  if (dist.appCodesignDeepStrict !== true) errors.push("macOS attestation did not pass app codesign --verify --deep --strict");
  if (dist.sameTeamVerified !== true) errors.push("macOS attestation did not verify same-Team signing across all nested Mach-O binaries");
  if (!dist.appSignature || dist.appSignature.isAdhoc || !dist.appSignature.teamIdentifier) {
    errors.push("macOS attestation lacks valid Developer ID TeamIdentifier");
  }
  if (dist.appStapled !== true) errors.push("macOS attestation did not pass app stapler validation");
  if (dist.appSpctlAccepted !== true) errors.push("macOS attestation did not pass app Gatekeeper spctl assessment");
  if (dist.appSyspolicyChecked === true && dist.appSyspolicyAccepted !== true) {
    errors.push("macOS attestation failed syspolicy_check distribution");
  }
  if (!dist.highestMinOs || compareOsVersions(dist.highestMinOs, "13.5") > 0) {
    errors.push(`macOS attestation highestMinOs "${dist.highestMinOs ?? ""}" exceeds 13.5`);
  }
  if (!dist.dmg || dist.dmg.sha256 !== expectedDmgSha256) {
    errors.push("macOS attestation DMG SHA-256 does not match the staged DMG file");
  }
  if (dist.dmg?.codesignStrict !== true) errors.push("macOS attestation did not pass DMG codesign verification");
  if (dist.dmg?.stapled !== true) errors.push("macOS attestation did not pass DMG stapler validation");
  if (dist.dmg?.spctlAccepted !== true) errors.push("macOS attestation did not pass DMG Gatekeeper spctl assessment");
  return errors;
}

export function parseWindowsAuthenticodeResult(rawOutput) {
  const trimmed = String(rawOutput ?? "").replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return {
      status: "Unknown",
      statusMessage: "Empty PowerShell Authenticode response",
      signerSubject: null,
      signerIssuer: null,
      signerThumbprint: null,
      hasTimestamp: false,
      timestamperSubject: null,
      isOSBinary: false,
      fileVersion: null,
      productVersion: null,
      productName: null,
    };
  }
  const parsed = JSON.parse(trimmed);
  return {
    status: typeof parsed.Status === "string" ? parsed.Status : "Unknown",
    statusMessage: typeof parsed.StatusMessage === "string" ? parsed.StatusMessage : "",
    signerSubject: typeof parsed.SignerSubject === "string" && parsed.SignerSubject.trim() ? parsed.SignerSubject.trim() : null,
    signerIssuer: typeof parsed.SignerIssuer === "string" && parsed.SignerIssuer.trim() ? parsed.SignerIssuer.trim() : null,
    signerThumbprint:
      typeof parsed.SignerThumbprint === "string" && parsed.SignerThumbprint.trim()
        ? parsed.SignerThumbprint.trim().toUpperCase()
        : null,
    hasTimestamp: parsed.HasTimestamp === true,
    timestamperSubject:
      typeof parsed.TimestamperSubject === "string" && parsed.TimestamperSubject.trim()
        ? parsed.TimestamperSubject.trim()
        : null,
    isOSBinary: parsed.IsOSBinary === true,
    fileVersion: typeof parsed.FileVersion === "string" && parsed.FileVersion.trim() ? parsed.FileVersion.trim() : null,
    productVersion:
      typeof parsed.ProductVersion === "string" && parsed.ProductVersion.trim() ? parsed.ProductVersion.trim() : null,
    productName: typeof parsed.ProductName === "string" && parsed.ProductName.trim() ? parsed.ProductName.trim() : null,
  };
}

function buildWindowsAuthenticodeProbeScript() {
  const fields = [
    "Status = [string]$sig.Status",
    "StatusMessage = [string]$sig.StatusMessage",
    "SignerSubject = $signerSubject",
    "SignerIssuer = $signerIssuer",
    "SignerThumbprint = $signerThumbprint",
    "HasTimestamp = [bool]($null -ne $timestamper)",
    "TimestamperSubject = $timestamperSubject",
    "IsOSBinary = [bool]$sig.IsOSBinary",
    "FileVersion = [string]$vi.FileVersion",
    "ProductVersion = [string]$vi.ProductVersion",
    "ProductName = [string]$vi.ProductName",
  ];
  return [
    "$ErrorActionPreference = 'Stop'",
    "$utf8 = [System.Text.UTF8Encoding]::new($false)",
    "$p = $env:XTWORK_INSPECT_FILE",
    "$sig = Get-AuthenticodeSignature -LiteralPath $p",
    "$vi = (Get-Item -LiteralPath $p).VersionInfo",
    "$signer = $sig.SignerCertificate",
    "$timestamper = $sig.TimeStamperCertificate",
    "$signerSubject = if ($signer) { [string]$signer.Subject } else { $null }",
    "$signerIssuer = if ($signer) { [string]$signer.Issuer } else { $null }",
    "$signerThumbprint = if ($signer) { [string]$signer.Thumbprint } else { $null }",
    "$timestamperSubject = if ($timestamper) { [string]$timestamper.Subject } else { $null }",
    `$obj = [ordered]@{ ${fields.join("; ")} }`,
    "$json = [string](ConvertTo-Json -InputObject $obj -Compress)",
    "$bytes = $utf8.GetBytes($json)",
    "$stdout = [Console]::OpenStandardOutput()",
    "$stdout.Write($bytes, 0, $bytes.Length)",
    "$stdout.Flush()",
  ].join("; ");
}

function defaultWindowsAuthenticodeProbe(filePath) {
  const script = buildWindowsAuthenticodeProbeScript();
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, XTWORK_INSPECT_FILE: filePath },
  });
  if (res.error || res.status !== 0) {
    throw new Error(
      `PowerShell Get-AuthenticodeSignature failed for ${basename(filePath)}: ${(res.stderr || res.stdout || res.error?.message || "").trim()}`,
    );
  }
  return parseWindowsAuthenticodeResult(res.stdout);
}

export function inspectWindowsReleaseArtifacts({
  targetDir,
  installerPath,
  expectedBrand,
  mode = "candidate",
  runProbe = defaultWindowsAuthenticodeProbe,
  platformOverride = process.platform,
}) {
  const errors = [];
  const warnings = [];
  const isRelease = mode === "release";

  if (platformOverride !== "win32") {
    return {
      ok: false,
      mode,
      errors: ["Direct Windows Authenticode verification requires a trusted Windows host"],
      warnings,
      distribution: null,
    };
  }
  if (!installerPath || !existsSync(installerPath)) {
    return {
      ok: false,
      mode,
      errors: [`Windows NSIS installer not found at ${installerPath}`],
      warnings,
      distribution: null,
    };
  }

  const installerItem = expectedPublicReleaseAssets(expectedBrand).required.find(
    (item) => item.target === "windows-amd64" && item.kind === "nsis-exe",
  );
  const formatErrors = verifyInstallerArtifactFormat(installerPath, installerItem ?? { filename: basename(installerPath), kind: "nsis-exe" });
  errors.push(...formatErrors);
  const installerSha256 = sha256File(installerPath).toString("hex");

  let installerAuth = null;
  try {
    installerAuth = runProbe(installerPath);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }

  const appExeName = `${expectedBrand.displayName}.exe`;
  const appExePath = targetDir ? join(targetDir, appExeName) : null;
  let appExecutable = null;
  if (appExePath && existsSync(appExePath)) {
    try {
      const appAuth = runProbe(appExePath);
      appExecutable = {
        filename: appExeName,
        sha256: sha256File(appExePath).toString("hex"),
        authenticode: appAuth,
      };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  } else if (isRelease) {
    errors.push(`Formal Windows release verification requires built application executable ${appExeName} alongside the installer`);
  }

  const pluginHostPath = targetDir ? join(targetDir, "plugin-host", "xtwork-plugin-host.exe") : null;
  let pluginHost = null;
  if (pluginHostPath && existsSync(pluginHostPath)) {
    try {
      const hostAuth = runProbe(pluginHostPath);
      pluginHost = {
        filename: "plugin-host/xtwork-plugin-host.exe",
        sha256: sha256File(pluginHostPath).toString("hex"),
        authenticode: hostAuth,
      };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  let buildEvidence = null;
  const evidencePath = targetDir ? join(targetDir, WINDOWS_BUILD_EVIDENCE_FILENAME) : null;
  if (evidencePath && existsSync(evidencePath)) {
    try {
      buildEvidence = JSON.parse(readFileSync(evidencePath, "utf8"));
    } catch (error) {
      errors.push(`Failed to parse ${WINDOWS_BUILD_EVIDENCE_FILENAME}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const installerGuardVerified = Boolean(
    buildEvidence &&
      buildEvidence.installerGuardIncluded === true &&
      typeof buildEvidence.installerGuardSha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(buildEvidence.installerGuardSha256) &&
      typeof buildEvidence.installerEntrySha256 === "string" &&
      /^[0-9a-f]{64}$/i.test(buildEvidence.installerEntrySha256) &&
      buildEvidence.version === expectedBrand.version &&
      buildEvidence.identifier === expectedBrand.identifier,
  );

  if (isRelease) {
    if (!installerAuth || installerAuth.status !== "Valid") {
      errors.push(
        `Formal Windows release installer ${basename(installerPath)} failed Authenticode verification (status=${installerAuth?.status ?? "unknown"}: ${installerAuth?.statusMessage ?? ""})`,
      );
    }
    if (!installerAuth?.signerSubject || !installerAuth?.signerThumbprint) {
      errors.push(`Formal Windows release installer ${basename(installerPath)} is missing a valid Authenticode signer certificate`);
    }
    if (!installerAuth?.hasTimestamp) {
      errors.push(`Formal Windows release installer ${basename(installerPath)} is missing a trusted RFC 3161 signing timestamp`);
    }
    if (appExecutable) {
      const appAuth = appExecutable.authenticode;
      if (appAuth.status !== "Valid") {
        errors.push(
          `Formal Windows release app executable ${appExeName} failed Authenticode verification (status=${appAuth.status}: ${appAuth.statusMessage})`,
        );
      }
      if (!appAuth.signerThumbprint) {
        errors.push(`Formal Windows release app executable ${appExeName} is missing a signer certificate`);
      } else if (installerAuth?.signerThumbprint && appAuth.signerThumbprint !== installerAuth.signerThumbprint) {
        errors.push(
          `Formal Windows release app executable signer thumbprint "${appAuth.signerThumbprint}" does not match installer thumbprint "${installerAuth.signerThumbprint}"`,
        );
      }
      if (!appAuth.hasTimestamp) {
        errors.push(`Formal Windows release app executable ${appExeName} is missing a signing timestamp`);
      }
      const embeddedVer = appAuth.productVersion || appAuth.fileVersion || "";
      if (embeddedVer && !embeddedVer.startsWith(expectedBrand.version)) {
        errors.push(
          `Windows app executable embedded version "${embeddedVer}" does not match brand.version "${expectedBrand.version}"`,
        );
      }
    }
    if (pluginHost) {
      if (pluginHost.authenticode.status !== "Valid") {
        errors.push(
          `Formal Windows release plugin-host executable failed Authenticode verification (status=${pluginHost.authenticode.status})`,
        );
      }
      if (!pluginHost.authenticode.hasTimestamp) {
        errors.push("Formal Windows release plugin-host executable is missing a signing timestamp");
      }
    }
    if (!installerGuardVerified) {
      errors.push(
        `Formal Windows release is missing verified NSIS install/uninstall guard build evidence (${WINDOWS_BUILD_EVIDENCE_FILENAME})`,
      );
    }
  } else {
    if (!installerAuth || installerAuth.status !== "Valid") {
      warnings.push(
        `Windows installer is not Authenticode-signed (local candidate only; status=${installerAuth?.status ?? "NotSigned"})`,
      );
    }
    if (!installerGuardVerified) {
      warnings.push(`Windows build evidence ${WINDOWS_BUILD_EVIDENCE_FILENAME} not found in candidate dist`);
    }
  }

  return {
    ok: errors.length === 0,
    mode,
    errors,
    warnings,
    distribution: {
      installer: {
        filename: basename(installerPath),
        sha256: installerSha256,
        authenticode: installerAuth,
      },
      appExecutable,
      pluginHost,
      installerGuardVerified,
      installerGuardSha256: buildEvidence?.installerGuardSha256 ?? null,
      installerEntrySha256: buildEvidence?.installerEntrySha256 ?? null,
    },
  };
}

export function validateWindowsAttestationPayload(
  attestation,
  brand,
  expectedInstallerSha256,
  expectedInstallerGuardSha256 = null,
  expectedInstallerEntrySha256 = null,
) {
  const errors = [];
  if (!attestation || typeof attestation !== "object") {
    return ["Missing trusted Windows release verification attestation"];
  }
  if (attestation.hostPlatform !== "win32") {
    errors.push(`Windows attestation must be produced on a trusted win32 host, got "${attestation.hostPlatform ?? ""}"`);
  }
  if (attestation.mode !== "release") {
    errors.push(`Windows attestation mode must be "release", got "${attestation.mode ?? ""}"`);
  }
  if (attestation.version !== brand.version) {
    errors.push(`Windows attestation version "${attestation.version ?? ""}" does not match "${brand.version}"`);
  }
  if (attestation.identifier !== brand.identifier) {
    errors.push(`Windows attestation identifier "${attestation.identifier ?? ""}" does not match "${brand.identifier}"`);
  }
  const dist = attestation.distribution;
  if (!dist || typeof dist !== "object") {
    errors.push("Windows attestation is missing distribution verification results");
    return errors;
  }
  const installer = dist.installer;
  const expectedInstallerName = `${brand.slug}-setup-${brand.version}-amd64.exe`;
  if (!installer || typeof installer !== "object") {
    errors.push("Windows attestation is missing installer verification evidence");
  } else {
    if (installer.filename && installer.filename !== expectedInstallerName) {
      errors.push(`Windows attestation installer filename "${installer.filename}" does not match "${expectedInstallerName}"`);
    }
    if (installer.sha256 !== expectedInstallerSha256) {
      errors.push("Windows attestation installer SHA-256 does not match the staged .exe installer");
    }
    const auth = installer.authenticode;
    if (!auth || auth.status !== "Valid") {
      errors.push(`Windows attestation installer Authenticode status must be "Valid", got "${auth?.status ?? ""}"`);
    }
    if (!auth?.signerSubject || !auth?.signerThumbprint) {
      errors.push("Windows attestation installer is missing Authenticode signer subject/thumbprint");
    }
    if (auth?.hasTimestamp !== true) {
      errors.push("Windows attestation installer is missing RFC 3161 signing timestamp proof");
    }
  }
  const appExe = dist.appExecutable;
  if (!appExe || typeof appExe !== "object") {
    errors.push("Windows attestation is missing signed application executable evidence");
  } else {
    const appAuth = appExe.authenticode;
    if (!appAuth || appAuth.status !== "Valid") {
      errors.push(`Windows attestation app executable Authenticode status must be "Valid", got "${appAuth?.status ?? ""}"`);
    }
    if (!appAuth?.signerThumbprint || (installer?.authenticode?.signerThumbprint && appAuth.signerThumbprint !== installer.authenticode.signerThumbprint)) {
      errors.push("Windows attestation app executable signer thumbprint does not match installer thumbprint");
    }
    if (appAuth?.hasTimestamp !== true) {
      errors.push("Windows attestation app executable is missing signing timestamp proof");
    }
  }
  if (dist.pluginHost) {
    const hostAuth = dist.pluginHost.authenticode;
    if (!hostAuth || hostAuth.status !== "Valid") {
      errors.push(`Windows attestation plugin-host Authenticode status must be "Valid", got "${hostAuth?.status ?? ""}"`);
    }
    if (hostAuth?.hasTimestamp !== true) {
      errors.push("Windows attestation plugin-host is missing signing timestamp proof");
    }
  }
  if (
    dist.installerGuardVerified !== true ||
    !/^[0-9a-f]{64}$/i.test(String(dist.installerGuardSha256 ?? "")) ||
    !/^[0-9a-f]{64}$/i.test(String(dist.installerEntrySha256 ?? ""))
  ) {
    errors.push("Windows attestation did not verify NSIS pre-install and uninstall guard build evidence");
  } else {
    if (
      expectedInstallerGuardSha256 &&
      dist.installerGuardSha256.toLowerCase() !== expectedInstallerGuardSha256.toLowerCase()
    ) {
      errors.push("Windows attestation NSIS guard SHA-256 does not match repository shell/installer.windows.nsh");
    }
    if (
      expectedInstallerEntrySha256 &&
      dist.installerEntrySha256.toLowerCase() !== expectedInstallerEntrySha256.toLowerCase()
    ) {
      errors.push("Windows attestation rendered installer.entry.nsh SHA-256 does not match repository single-source guard");
    }
  }
  return errors;
}

export function validateWindowsReleaseProof({
  targetDir,
  installerPath,
  installerSha256,
  brand,
  attestation,
  mode,
  expectedInstallerGuardSha256 = null,
  expectedInstallerEntrySha256 = null,
  runProbe = defaultWindowsAuthenticodeProbe,
  platformOverride = process.platform,
}) {
  const errors = [];
  const warnings = [];
  if (platformOverride === "win32") {
    const live = inspectWindowsReleaseArtifacts({
      targetDir,
      installerPath,
      expectedBrand: brand,
      mode,
      runProbe,
      platformOverride,
    });
    if (
      mode === "release" &&
      expectedInstallerGuardSha256 &&
      live.distribution?.installerGuardSha256 &&
      live.distribution.installerGuardSha256.toLowerCase() !== expectedInstallerGuardSha256.toLowerCase()
    ) {
      live.errors.push("Windows build evidence NSIS guard SHA-256 does not match repository shell/installer.windows.nsh");
    }
    if (
      mode === "release" &&
      expectedInstallerEntrySha256 &&
      live.distribution?.installerEntrySha256 &&
      live.distribution.installerEntrySha256.toLowerCase() !== expectedInstallerEntrySha256.toLowerCase()
    ) {
      live.errors.push("Windows build evidence rendered installer.entry.nsh SHA-256 does not match repository single-source guard");
    }
    return {
      ok: live.errors.length === 0,
      errors: live.errors,
      warnings: live.warnings,
      hostPlatform: "win32",
      verified: live.distribution,
    };
  }

  if (mode === "release") {
    if (!attestation) {
      errors.push(
        "Formal Windows release verification cannot rely on PE headers or mode name on a non-Windows host; provide a trusted win32 Authenticode attestation matching the installer SHA-256",
      );
      return { ok: false, errors, warnings, hostPlatform: platformOverride, verified: null };
    }
    errors.push(
      ...validateWindowsAttestationPayload(
        attestation,
        brand,
        installerSha256,
        expectedInstallerGuardSha256,
        expectedInstallerEntrySha256,
      ),
    );
    return {
      ok: errors.length === 0,
      errors,
      warnings,
      hostPlatform: attestation.hostPlatform ?? platformOverride,
      verified: attestation.distribution ?? null,
    };
  }

  warnings.push("Non-Windows host skipped live Windows Authenticode verification in candidate mode (PE header only)");
  return {
    ok: true,
    errors,
    warnings,
    hostPlatform: attestation?.hostPlatform ?? platformOverride,
    verified: attestation?.distribution ?? null,
  };
}

export function expectedPublicReleaseAssets(brand) {
  const slug = brand.slug;
  const version = brand.version;
  return {
    required: [
      {
        target: "darwin-arm64",
        platform: "macos",
        arch: "arm64",
        kind: "dmg",
        filename: `${slug}-${version}-arm64.dmg`,
      },
      {
        target: "windows-amd64",
        platform: "windows",
        arch: "amd64",
        kind: "nsis-exe",
        filename: `${slug}-setup-${version}-amd64.exe`,
      },
      {
        target: "linux-arm64",
        platform: "linux",
        arch: "arm64",
        kind: "deb",
        filename: `${slug}_${version}_arm64.deb`,
      },
      {
        target: "linux-arm64",
        platform: "linux",
        arch: "arm64",
        kind: "rpm",
        filename: `${slug}-${version}-1.aarch64.rpm`,
      },
    ],
    optional: [
      {
        target: "linux-arm64",
        platform: "linux",
        arch: "arm64",
        kind: "tar.gz",
        filename: `${slug}-${version}-linux-arm64.tar.gz`,
      },
      {
        target: "linux-amd64",
        platform: "linux",
        arch: "amd64",
        kind: "deb",
        filename: `${slug}_${version}_amd64.deb`,
      },
      {
        target: "linux-amd64",
        platform: "linux",
        arch: "amd64",
        kind: "rpm",
        filename: `${slug}-${version}-1.x86_64.rpm`,
      },
      {
        target: "linux-amd64",
        platform: "linux",
        arch: "amd64",
        kind: "tar.gz",
        filename: `${slug}-${version}-linux-amd64.tar.gz`,
      },
    ],
  };
}

export function isForbiddenPublicReleaseFile(filename) {
  return FORBIDDEN_PUBLIC_ASSET_PATTERNS.some((pattern) => pattern.test(filename));
}

export function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest();
}

function decodeStrictBase64(value, expectedByteLength) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) {
    return null;
  }
  const decoded = Buffer.from(trimmed, "base64");
  if (decoded.toString("base64") !== trimmed) {
    return null;
  }
  if (expectedByteLength !== undefined && decoded.byteLength !== expectedByteLength) {
    return null;
  }
  return decoded;
}

export function verifyEd25519UpdateManifest({
  manifestPath,
  archivePath,
  publicKeyBase64,
  expectedVersion,
  expectedUpdateUrl,
  expectedTarget,
  expectedSlug,
  requireSignatureVerification = true,
}) {
  const errors = [];
  if (!existsSync(manifestPath)) {
    return {
      ok: false,
      errors: [`Missing update manifest at ${manifestPath}`],
      manifest: null,
      archive: null,
      deltas: [],
    };
  }
  if (!existsSync(archivePath)) {
    return {
      ok: false,
      errors: [`Missing update archive at ${archivePath}`],
      manifest: null,
      archive: null,
      deltas: [],
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Invalid JSON in update manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      manifest: null,
      archive: null,
      deltas: [],
    };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return {
      ok: false,
      errors: [`Update manifest must be a JSON object: ${manifestPath}`],
      manifest: null,
      archive: null,
      deltas: [],
    };
  }

  const archiveName = `${expectedSlug}-${expectedVersion}-${expectedTarget}.tar.gz`;
  const normalizedBase = expectedUpdateUrl.replace(/\/+$/, "");
  const expectedUrl = `${normalizedBase}/${archiveName}`;

  if (manifest.version !== expectedVersion) {
    errors.push(`Update manifest version "${manifest.version}" does not match "${expectedVersion}"`);
  }
  if (!/^https:\/\/.+\/xtwork-v2\//.test(String(manifest.url ?? ""))) {
    errors.push(`Update manifest URL "${manifest.url}" must stay under isolated https://.../xtwork-v2/ prefix`);
  }
  if (manifest.url !== expectedUrl) {
    errors.push(`Update manifest URL "${manifest.url}" does not match expected "${expectedUrl}"`);
  }
  const actualSize = statSync(archivePath).size;
  if (!Number.isInteger(manifest.size) || manifest.size <= 0) {
    errors.push(`Update manifest size must be a positive integer, got "${manifest.size}"`);
  } else if (manifest.size !== actualSize) {
    errors.push(`Update manifest size ${manifest.size} does not match archive size ${actualSize}`);
  }

  let pubKey = null;
  const trimmedPublicKey = typeof publicKeyBase64 === "string" ? publicKeyBase64.trim() : "";
  if (!trimmedPublicKey) {
    if (requireSignatureVerification) {
      errors.push("Ed25519 signature verification requires XTWORK_UPDATE_PUBLIC_KEY");
    }
  } else {
    const rawPub = decodeStrictBase64(trimmedPublicKey, 32);
    if (!rawPub) {
      const rawLen = Buffer.from(trimmedPublicKey, "base64").byteLength;
      errors.push(`Invalid Ed25519 public key length ${rawLen}, expected 32 bytes`);
    } else {
      pubKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
        format: "der",
        type: "spki",
      });
    }
  }

  const archiveDigest = sha256File(archivePath);
  const archiveSha256 = archiveDigest.toString("hex");
  if (typeof manifest.signature !== "string" || manifest.signature.trim() === "") {
    errors.push("Update manifest is missing Ed25519 signature");
  } else {
    const sig = decodeStrictBase64(manifest.signature, 64);
    if (!sig) {
      errors.push(`Update manifest signature for ${archiveName} must be valid 64-byte base64`);
    } else if (pubKey) {
      const valid = cryptoVerify(null, archiveDigest, pubKey, sig);
      if (!valid) {
        errors.push(`Ed25519 signature verification failed for ${archiveName}`);
      }
    }
  }

  const verifiedDeltas = [];
  if (manifest.deltas !== undefined) {
    if (!Array.isArray(manifest.deltas)) {
      errors.push("Update manifest deltas must be an array when present");
    } else {
      const manifestDir = dirname(manifestPath);
      const seenFrom = new Set();
      for (let i = 0; i < manifest.deltas.length; i += 1) {
        const delta = manifest.deltas[i];
        const label = `deltas[${i}]`;
        if (!delta || typeof delta !== "object" || Array.isArray(delta)) {
          errors.push(`Update manifest ${label} must be an object`);
          continue;
        }
        const deltaErrorsStart = errors.length;
        const from = typeof delta.from === "string" ? delta.from : "";
        if (!from || from !== from.trim() || !SEMVER_PATTERN.test(from)) {
          errors.push(`Update manifest ${label} has invalid source version "${delta.from}"`);
          continue;
        }
        if (from === manifest.version || from === expectedVersion) {
          errors.push(
            `Update manifest ${label} source version "${from}" must differ from target version "${expectedVersion}"`,
          );
        }
        if (seenFrom.has(from)) {
          errors.push(`Update manifest ${label} has duplicate source version "${from}"`);
        } else {
          seenFrom.add(from);
        }

        const deltaFilename = `${expectedSlug}-${from}-to-${expectedVersion}-${expectedTarget}.delta`;
        const expectedDeltaUrl = `${normalizedBase}/${deltaFilename}`;
        if (!/^https:\/\/.+\/xtwork-v2\//.test(String(delta.url ?? ""))) {
          errors.push(
            `Update manifest ${label} URL "${delta.url}" must stay under isolated https://.../xtwork-v2/ prefix`,
          );
        }
        if (delta.url !== expectedDeltaUrl) {
          errors.push(`Update manifest ${label} URL "${delta.url}" does not match expected "${expectedDeltaUrl}"`);
        }

        if (!Number.isInteger(delta.size) || delta.size <= 0) {
          errors.push(`Update manifest ${label} size must be a positive integer, got "${delta.size}"`);
        } else if (Number.isInteger(manifest.size) && manifest.size > 0 && delta.size >= manifest.size) {
          errors.push(`Update manifest ${label} size ${delta.size} must be smaller than archive size ${manifest.size}`);
        }

        const deltaPath = join(manifestDir, deltaFilename);
        let deltaDigest = null;
        let deltaSha256 = null;
        if (!existsSync(deltaPath) || !lstatSync(deltaPath).isFile()) {
          errors.push(`Missing delta file for ${label}: ${deltaFilename}`);
        } else {
          const deltaActualSize = statSync(deltaPath).size;
          if (deltaActualSize <= 0) {
            errors.push(`Delta file ${deltaFilename} is empty`);
          }
          if (Number.isInteger(delta.size) && deltaActualSize !== delta.size) {
            errors.push(
              `Update manifest ${label} size ${delta.size} does not match delta file size ${deltaActualSize}`,
            );
          }
          if (deltaActualSize >= actualSize) {
            errors.push(
              `Delta file ${deltaFilename} size ${deltaActualSize} must be smaller than archive size ${actualSize}`,
            );
          }
          deltaDigest = sha256File(deltaPath);
          deltaSha256 = deltaDigest.toString("hex");
        }

        if (typeof delta.signature !== "string" || delta.signature.trim() === "") {
          errors.push(`Update manifest ${label} is missing Ed25519 signature`);
        } else {
          const deltaSig = decodeStrictBase64(delta.signature, 64);
          if (!deltaSig) {
            errors.push(`Update manifest ${label} signature for ${deltaFilename} must be valid 64-byte base64`);
          } else if (pubKey && deltaDigest) {
            const validDelta = cryptoVerify(null, deltaDigest, pubKey, deltaSig);
            if (!validDelta) {
              errors.push(`Ed25519 signature verification failed for ${deltaFilename}`);
            }
          }
        }

        if (errors.length === deltaErrorsStart && deltaSha256) {
          verifiedDeltas.push({
            filename: deltaFilename,
            from,
            url: delta.url,
            size: delta.size,
            sha256: deltaSha256,
          });
        }
      }
    }
  }

  if (manifest.previous !== undefined) {
    if (!Array.isArray(manifest.previous)) {
      errors.push("Update manifest previous must be an array when present");
    } else {
      const seenPrevious = new Set();
      const prevPrefix = `${normalizedBase}/`;
      for (let i = 0; i < manifest.previous.length; i += 1) {
        const prev = manifest.previous[i];
        const label = `previous[${i}]`;
        if (!prev || typeof prev !== "object" || Array.isArray(prev)) {
          errors.push(`Update manifest ${label} must be an object`);
          continue;
        }
        const prevVer = typeof prev.version === "string" ? prev.version : "";
        if (!prevVer || prevVer !== prevVer.trim() || !SEMVER_PATTERN.test(prevVer)) {
          errors.push(`Update manifest ${label} has invalid version "${prev.version}"`);
        } else if (prevVer === manifest.version || prevVer === expectedVersion) {
          errors.push(
            `Update manifest ${label} version "${prevVer}" must differ from target version "${expectedVersion}"`,
          );
        } else if (seenPrevious.has(prevVer)) {
          errors.push(`Update manifest ${label} has duplicate version "${prevVer}"`);
        } else {
          seenPrevious.add(prevVer);
        }

        const prevUrl = typeof prev.url === "string" ? prev.url : "";
        const prevSuffix = prevUrl.startsWith(prevPrefix) ? prevUrl.slice(prevPrefix.length) : "";
        if (
          !/^https:\/\/.+\/xtwork-v2\//.test(prevUrl) ||
          !prevUrl.startsWith(prevPrefix) ||
          !prevSuffix ||
          prevSuffix.includes("/") ||
          prevSuffix.includes("..")
        ) {
          errors.push(`Update manifest ${label} URL "${prev.url}" must be a direct file under "${prevPrefix}"`);
        }

        if (!Number.isInteger(prev.size) || prev.size <= 0) {
          errors.push(`Update manifest ${label} size must be a positive integer, got "${prev.size}"`);
        }

        if (!decodeStrictBase64(prev.signature, 64)) {
          errors.push(`Update manifest ${label} signature must be valid 64-byte base64`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    manifest,
    archive: {
      filename: archiveName,
      url: manifest.url,
      size: actualSize,
      sha256: archiveSha256,
    },
    deltas: verifiedDeltas,
  };
}

export function validateR2UpdatePrefix(prefixOrUrl) {
  if (typeof prefixOrUrl !== "string" || prefixOrUrl.trim() === "") {
    throw new Error(`Invalid R2 update prefix: must be "${CANONICAL_R2_UPDATE_PREFIX}"`);
  }
  const raw = prefixOrUrl.trim();
  let normalized = raw;
  if (/^https?:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      throw new Error(`Invalid R2 update URL "${prefixOrUrl}"`);
    }
    if (parsed.protocol !== "https:") {
      throw new Error(`R2 update URL must use https://, got "${prefixOrUrl}"`);
    }
    if (parsed.search || parsed.hash) {
      throw new Error(`R2 update URL must not contain query or fragment: "${prefixOrUrl}"`);
    }
    normalized = parsed.pathname.replace(/^\/+|\/+$/g, "");
  } else {
    if (raw.includes("\\") || raw.includes("..") || raw.startsWith("/")) {
      throw new Error(`Invalid R2 update prefix "${prefixOrUrl}": must be "${CANONICAL_R2_UPDATE_PREFIX}"`);
    }
    normalized = raw.replace(/\/+$/, "");
  }
  if (normalized !== CANONICAL_R2_UPDATE_PREFIX) {
    throw new Error(
      `Refusing R2 upload to unauthorized prefix "${prefixOrUrl}": only "${CANONICAL_R2_UPDATE_PREFIX}" is allowed`,
    );
  }
  return CANONICAL_R2_UPDATE_PREFIX;
}

const UPDATE_MANIFEST_FILENAME_PATTERN = /^update-([a-z0-9]+-[a-z0-9]+)\.json$/;
const UPDATE_IMMUTABLE_FILENAME_PATTERN = /^[a-z0-9][a-z0-9._-]*\.(?:tar\.gz|delta)$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function compareSemverFields(a, b) {
  const af = a.split(".");
  const bf = b.split(".");
  const length = Math.max(af.length, bf.length);
  for (let i = 0; i < length; i += 1) {
    const x = af[i] ?? "";
    const y = bf[i] ?? "";
    if (x === y) continue;
    if (x === "") return -1;
    if (y === "") return 1;
    const xNum = /^\d+$/.test(x) ? Number.parseInt(x, 10) : null;
    const yNum = /^\d+$/.test(y) ? Number.parseInt(y, 10) : null;
    if (xNum !== null && yNum !== null) {
      if (xNum !== yNum) return xNum < yNum ? -1 : 1;
      continue;
    }
    if (xNum !== null) return -1;
    if (yNum !== null) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

export function compareSemver(a, b) {
  const cleanA = String(a ?? "").trim().replace(/^v/, "").split("+")[0];
  const cleanB = String(b ?? "").trim().replace(/^v/, "").split("+")[0];
  const dashA = cleanA.indexOf("-");
  const dashB = cleanB.indexOf("-");
  const coreA = dashA === -1 ? cleanA : cleanA.slice(0, dashA);
  const preA = dashA === -1 ? "" : cleanA.slice(dashA + 1);
  const coreB = dashB === -1 ? cleanB : cleanB.slice(0, dashB);
  const preB = dashB === -1 ? "" : cleanB.slice(dashB + 1);
  const coreCmp = compareSemverFields(coreA, coreB);
  if (coreCmp !== 0) return coreCmp;
  if (preA === preB) return 0;
  if (preA === "") return 1;
  if (preB === "") return -1;
  return compareSemverFields(preA, preB);
}

export function buildSanitizedAwsEnv(ctx, baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.MYGO_UPDATER_PRIVATE_KEY;
  delete env.MYGO_WINDOWS_CERTIFICATE_PASSWORD;
  env.AWS_ACCESS_KEY_ID = ctx.accessKeyId;
  env.AWS_SECRET_ACCESS_KEY = ctx.secretAccessKey;
  env.AWS_REQUEST_CHECKSUM_CALCULATION = "when_required";
  return env;
}

export function assertSafeR2ObjectKey(prefix, filename) {
  const safePrefix = validateR2UpdatePrefix(prefix);
  if (typeof filename !== "string" || filename.trim() === "" || filename !== filename.trim()) {
    throw new Error(`Invalid R2 object filename "${filename}"`);
  }
  if (
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    filename.startsWith(".") ||
    FORBIDDEN_R2_UPLOAD_FILENAMES.some((pattern) => pattern.test(filename)) ||
    (!UPDATE_MANIFEST_FILENAME_PATTERN.test(filename) && !UPDATE_IMMUTABLE_FILENAME_PATTERN.test(filename))
  ) {
    throw new Error(`Refusing forbidden or unsafe R2 object filename "${filename}"`);
  }
  return `${safePrefix}/${filename}`;
}

export function buildSingleTargetR2UploadPlan({
  releaseDir,
  target,
  brand,
  publicKeyBase64,
}) {
  const prefix = validateR2UpdatePrefix(brand.updateUrl);
  const normalizedUpdateUrl = brand.updateUrl.replace(/\/+$/, "");
  const targetDirName = target.mygoReleaseDir;
  const manifestName = `update-${targetDirName}.json`;
  const archiveName = `${brand.slug}-${brand.version}-${targetDirName}.tar.gz`;
  const verification = verifyEd25519UpdateManifest({
    manifestPath: join(releaseDir, manifestName),
    archivePath: join(releaseDir, archiveName),
    publicKeyBase64,
    expectedVersion: brand.version,
    expectedUpdateUrl: normalizedUpdateUrl,
    expectedTarget: targetDirName,
    expectedSlug: brand.slug,
    requireSignatureVerification: true,
  });
  if (!verification.ok) {
    return {
      ok: false,
      errors: verification.errors,
      prefix,
      version: brand.version,
      updateUrl: normalizedUpdateUrl,
      verification,
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  const immutableFiles = [];
  const addImmutable = (filename, expectedSize, expectedSha256) => {
    const localPath = join(releaseDir, filename);
    if (!existsSync(localPath) || !lstatSync(localPath).isFile()) {
      throw new Error(`Missing immutable release file for R2 upload: ${localPath}`);
    }
    const size = expectedSize ?? statSync(localPath).size;
    const sha256 = expectedSha256 ?? sha256File(localPath).toString("hex");
    immutableFiles.push({
      phase: "immutable",
      target: targetDirName,
      filename,
      localPath,
      key: assertSafeR2ObjectKey(prefix, filename),
      cacheControl: R2_IMMUTABLE_CACHE_CONTROL,
      size,
      sha256,
    });
  };

  addImmutable(archiveName, verification.archive.size, verification.archive.sha256);
  for (const delta of verification.deltas) {
    addImmutable(delta.filename, delta.size, delta.sha256);
  }

  const manifestPath = join(releaseDir, manifestName);
  const manifestFiles = [
    {
      phase: "manifest",
      target: targetDirName,
      filename: manifestName,
      localPath: manifestPath,
      key: assertSafeR2ObjectKey(prefix, manifestName),
      cacheControl: R2_MANIFEST_CACHE_CONTROL,
      size: statSync(manifestPath).size,
      sha256: sha256File(manifestPath).toString("hex"),
    },
  ];

  return {
    ok: true,
    errors: [],
    prefix,
    version: brand.version,
    updateUrl: normalizedUpdateUrl,
    verification,
    immutableFiles,
    manifestFiles,
    operations: [...immutableFiles, ...manifestFiles],
  };
}

export function planStagedR2Uploads({
  stageDir,
  brand,
  publicKeyBase64,
  expectedUpdateUrl = brand.updateUrl,
  prefixOverride = null,
  allowCandidateSignedUpdates = false,
}) {
  const errors = [];
  let prefix;
  try {
    prefix = validateR2UpdatePrefix(prefixOverride ?? expectedUpdateUrl);
    validateR2UpdatePrefix(expectedUpdateUrl);
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      prefix: null,
      version: null,
      updateUrl: null,
      mode: null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  const normalizedUpdateUrl = expectedUpdateUrl.replace(/\/+$/, "");
  if (!stageDir || !existsSync(stageDir)) {
    return {
      ok: false,
      errors: [`Stage directory not found: ${stageDir}`],
      prefix,
      version: null,
      updateUrl: normalizedUpdateUrl,
      mode: null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  const releaseManifestPath = join(stageDir, "release-manifest.json");
  if (!existsSync(releaseManifestPath) || !lstatSync(releaseManifestPath).isFile()) {
    return {
      ok: false,
      errors: [`Missing required release-manifest.json in stageDir: ${releaseManifestPath}`],
      prefix,
      version: null,
      updateUrl: normalizedUpdateUrl,
      mode: null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  let releaseManifest;
  try {
    releaseManifest = JSON.parse(readFileSync(releaseManifestPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      errors: [
        `Failed to parse staged release-manifest.json: ${error instanceof Error ? error.message : String(error)}`,
      ],
      prefix,
      version: null,
      updateUrl: normalizedUpdateUrl,
      mode: null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  if (!releaseManifest || typeof releaseManifest !== "object" || Array.isArray(releaseManifest)) {
    return {
      ok: false,
      errors: ["Staged release-manifest.json must be a JSON object"],
      prefix,
      version: null,
      updateUrl: normalizedUpdateUrl,
      mode: null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  if (releaseManifest.verified !== true) {
    errors.push("Refusing R2 upload: staged release-manifest.json is not verified (verified !== true)");
  }
  if (!Array.isArray(releaseManifest.errors) || releaseManifest.errors.length > 0) {
    errors.push("Refusing R2 upload: staged release-manifest.json has non-empty or invalid errors");
  }
  if (releaseManifest.manualUpdateOnly !== false) {
    errors.push("Refusing R2 upload: staged release-manifest.json must have manualUpdateOnly === false");
  }
  const allowedModes = allowCandidateSignedUpdates ? new Set(["release", "candidate"]) : new Set(["release"]);
  if (!allowedModes.has(releaseManifest.mode)) {
    errors.push(
      `Refusing R2 upload: staged release-manifest.json mode "${releaseManifest.mode ?? ""}" is not allowed (expected "release"${allowCandidateSignedUpdates ? ' or "candidate"' : ""})`,
    );
  }
  if (releaseManifest.r2UpdatePrefix !== CANONICAL_R2_UPDATE_PREFIX) {
    errors.push(
      `Staged release-manifest.json declares unauthorized r2UpdatePrefix "${releaseManifest.r2UpdatePrefix ?? ""}"`,
    );
  }
  const manifestVersion =
    typeof releaseManifest.version === "string" ? releaseManifest.version.trim() : "";
  if (!manifestVersion || !SEMVER_PATTERN.test(manifestVersion)) {
    errors.push(`Staged release-manifest.json has invalid version "${releaseManifest.version ?? ""}"`);
  }

  const recordedAssetsByTarget = new Map();
  if (!Array.isArray(releaseManifest.signedUpdateAssets) || releaseManifest.signedUpdateAssets.length === 0) {
    errors.push("Staged release-manifest.json must contain a non-empty signedUpdateAssets list");
  } else {
    for (const asset of releaseManifest.signedUpdateAssets) {
      if (!asset || typeof asset !== "object" || typeof asset.target !== "string" || !asset.target.trim()) {
        errors.push("Staged release-manifest.json contains malformed signedUpdateAssets entry");
        continue;
      }
      if (recordedAssetsByTarget.has(asset.target)) {
        errors.push(`Staged release-manifest.json contains duplicate signedUpdateAssets target "${asset.target}"`);
        continue;
      }
      recordedAssetsByTarget.set(asset.target, asset);
    }
  }

  const r2Root = join(stageDir, "r2-updates");
  if (!existsSync(r2Root) || !lstatSync(r2Root).isDirectory()) {
    return {
      ok: false,
      errors: [...new Set([...errors, `Missing r2-updates directory under stageDir: ${r2Root}`])],
      prefix,
      version: manifestVersion || null,
      updateUrl: normalizedUpdateUrl,
      mode: releaseManifest.mode ?? null,
      targets: [],
      immutableFiles: [],
      manifestFiles: [],
      operations: [],
    };
  }

  const canonicalDir = join(r2Root, ...prefix.split("/"));
  const stack = [r2Root];
  const discoveredFiles = [];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      const relFromR2 = relative(r2Root, fullPath).replaceAll("\\", "/");
      if (entry.isSymbolicLink()) {
        errors.push(`Refusing symlink inside r2-updates: ${relFromR2}`);
        continue;
      }
      if (entry.isDirectory()) {
        if (relFromR2 !== "xtwork-v2" && relFromR2 !== CANONICAL_R2_UPDATE_PREFIX) {
          errors.push(`Refusing unauthorized directory inside r2-updates: ${relFromR2}`);
          continue;
        }
        stack.push(fullPath);
      } else if (entry.isFile()) {
        if (dirname(fullPath) !== canonicalDir) {
          errors.push(`Refusing file outside ${CANONICAL_R2_UPDATE_PREFIX}/: ${relFromR2}`);
          continue;
        }
        discoveredFiles.push(entry.name);
      } else {
        errors.push(`Refusing non-regular entry inside r2-updates: ${relFromR2}`);
      }
    }
  }

  if (!existsSync(canonicalDir) || !lstatSync(canonicalDir).isDirectory()) {
    errors.push(`Missing canonical R2 updates directory: ${canonicalDir}`);
  }

  discoveredFiles.sort();
  const manifestNames = [];
  for (const filename of discoveredFiles) {
    if (FORBIDDEN_R2_UPLOAD_FILENAMES.some((pattern) => pattern.test(filename))) {
      errors.push(`Refusing forbidden file in ${CANONICAL_R2_UPDATE_PREFIX}/: ${filename}`);
      continue;
    }
    if (/^update-.+\.json$/i.test(filename)) {
      manifestNames.push(filename);
    }
  }

  if (manifestNames.length === 0) {
    errors.push(`No update-<target>.json manifests found under ${canonicalDir}`);
  }

  const referencedFiles = new Set();
  const discoveredTargets = new Set();
  const immutableFiles = [];
  const manifestFiles = [];
  const targets = [];

  for (const manifestName of manifestNames) {
    const match = manifestName.match(UPDATE_MANIFEST_FILENAME_PATTERN);
    if (!match) {
      errors.push(`Malformed update manifest filename: ${manifestName}`);
      continue;
    }
    const target = match[1];
    discoveredTargets.add(target);
    const archiveName = `${brand.slug}-${manifestVersion}-${target}.tar.gz`;
    const manifestPath = join(canonicalDir, manifestName);
    const archivePath = join(canonicalDir, archiveName);
    const check = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64,
      expectedVersion: manifestVersion,
      expectedUpdateUrl: normalizedUpdateUrl,
      expectedTarget: target,
      expectedSlug: brand.slug,
      requireSignatureVerification: true,
    });
    if (!check.ok) {
      errors.push(...check.errors);
      continue;
    }

    const recorded = recordedAssetsByTarget.get(target);
    if (!recorded) {
      errors.push(`Update target "${target}" is not listed in release-manifest.json signedUpdateAssets`);
    } else {
      if (recorded.manifest !== manifestName) {
        errors.push(
          `release-manifest.json manifest for "${target}" ("${recorded.manifest}") does not match "${manifestName}"`,
        );
      }
      if (recorded.archive !== archiveName) {
        errors.push(
          `release-manifest.json archive for "${target}" ("${recorded.archive}") does not match "${archiveName}"`,
        );
      }
      if (recorded.size !== check.archive.size) {
        errors.push(
          `release-manifest.json archive size for "${target}" (${recorded.size}) does not match staged archive (${check.archive.size})`,
        );
      }
      if (String(recorded.sha256 ?? "").toLowerCase() !== check.archive.sha256) {
        errors.push(`release-manifest.json archive sha256 for "${target}" does not match staged archive`);
      }
      const recordedDeltas = Array.isArray(recorded.deltas) ? recorded.deltas : null;
      if (!recordedDeltas) {
        errors.push(`release-manifest.json deltas for "${target}" must be an array`);
      } else {
        const recordedDeltaMap = new Map();
        for (const rd of recordedDeltas) {
          if (!rd || typeof rd !== "object" || typeof rd.filename !== "string") {
            errors.push(`release-manifest.json contains malformed delta entry for "${target}"`);
            continue;
          }
          recordedDeltaMap.set(rd.filename, rd);
        }
        if (recordedDeltaMap.size !== check.deltas.length) {
          errors.push(
            `release-manifest.json delta count for "${target}" (${recordedDeltaMap.size}) does not match verified deltas (${check.deltas.length})`,
          );
        }
        for (const delta of check.deltas) {
          const rd = recordedDeltaMap.get(delta.filename);
          if (!rd) {
            errors.push(`Delta "${delta.filename}" for "${target}" is missing from release-manifest.json`);
          } else if (
            rd.from !== delta.from ||
            rd.size !== delta.size ||
            String(rd.sha256 ?? "").toLowerCase() !== delta.sha256
          ) {
            errors.push(`release-manifest.json delta metadata for "${delta.filename}" does not match staged file`);
          }
        }
      }
    }

    referencedFiles.add(manifestName);
    referencedFiles.add(archiveName);
    immutableFiles.push({
      phase: "immutable",
      target,
      filename: archiveName,
      localPath: archivePath,
      key: assertSafeR2ObjectKey(prefix, archiveName),
      cacheControl: R2_IMMUTABLE_CACHE_CONTROL,
      size: check.archive.size,
      sha256: check.archive.sha256,
    });

    for (const delta of check.deltas) {
      referencedFiles.add(delta.filename);
      immutableFiles.push({
        phase: "immutable",
        target,
        filename: delta.filename,
        localPath: join(canonicalDir, delta.filename),
        key: assertSafeR2ObjectKey(prefix, delta.filename),
        cacheControl: R2_IMMUTABLE_CACHE_CONTROL,
        size: delta.size,
        sha256: delta.sha256,
      });
    }

    manifestFiles.push({
      phase: "manifest",
      target,
      filename: manifestName,
      localPath: manifestPath,
      key: assertSafeR2ObjectKey(prefix, manifestName),
      cacheControl: R2_MANIFEST_CACHE_CONTROL,
      size: statSync(manifestPath).size,
      sha256: sha256File(manifestPath).toString("hex"),
    });

    targets.push({
      target,
      manifest: manifestName,
      archive: check.archive,
      deltas: check.deltas,
    });
  }

  for (const recordedTarget of recordedAssetsByTarget.keys()) {
    if (!discoveredTargets.has(recordedTarget)) {
      errors.push(
        `Target "${recordedTarget}" listed in release-manifest.json signedUpdateAssets is missing from ${CANONICAL_R2_UPDATE_PREFIX}/`,
      );
    }
  }

  for (const filename of discoveredFiles) {
    if (!referencedFiles.has(filename) && !FORBIDDEN_R2_UPLOAD_FILENAMES.some((pattern) => pattern.test(filename))) {
      errors.push(`Unreferenced file in ${CANONICAL_R2_UPDATE_PREFIX}/: ${filename}`);
    }
  }

  const ok = errors.length === 0;
  return {
    ok,
    errors: [...new Set(errors)],
    prefix,
    version: manifestVersion,
    updateUrl: normalizedUpdateUrl,
    mode: releaseManifest.mode,
    targets,
    immutableFiles: ok ? immutableFiles : [],
    manifestFiles: ok ? manifestFiles : [],
    operations: ok ? [...immutableFiles, ...manifestFiles] : [],
  };
}

function extractRemoteSha256(metadata) {
  if (!metadata || typeof metadata !== "object") return null;
  for (const [key, value] of Object.entries(metadata)) {
    if (key.toLowerCase() === "sha256" && typeof value === "string" && value.trim() !== "") {
      return value.trim().toLowerCase();
    }
  }
  return null;
}

function defaultAwsHeadObject(op, ctx) {
  const res = spawnSync(
    "aws",
    [
      "s3api",
      "head-object",
      "--bucket",
      ctx.bucket,
      "--key",
      op.key,
      "--region",
      "auto",
      "--endpoint-url",
      ctx.endpoint,
    ],
    {
      encoding: "utf8",
      env: buildSanitizedAwsEnv(ctx),
    },
  );
  if (res.error) throw res.error;
  if (res.status === 0) {
    const parsed = JSON.parse(res.stdout || "{}");
    return {
      exists: true,
      contentLength: Number(parsed.ContentLength),
      metadata: parsed.Metadata ?? {},
    };
  }
  const stderr = String(res.stderr ?? "");
  const isAuthFailure = /\(403\)|Forbidden|AccessDenied|InvalidAccessKeyId|SignatureDoesNotMatch|ExpiredToken/i.test(
    stderr,
  );
  const isNotFound = /\(404\)|Not Found|NotFound|NoSuchKey/i.test(stderr);
  if (isNotFound && !isAuthFailure) {
    return { exists: false };
  }
  throw new Error(`aws s3api head-object failed for ${op.key} (exit ${res.status ?? res.signal}): ${stderr.trim()}`);
}

function defaultAwsUploadFile(op, ctx) {
  const args = [
    "s3",
    "cp",
    op.localPath,
    `s3://${ctx.bucket}/${op.key}`,
    "--region",
    "auto",
    "--endpoint-url",
    ctx.endpoint,
    "--cache-control",
    op.cacheControl,
  ];
  if (op.phase === "immutable") {
    args.push("--metadata", `sha256=${op.sha256}`);
  }
  args.push("--only-show-errors");
  const res = spawnSync("aws", args, {
    stdio: "inherit",
    env: buildSanitizedAwsEnv(ctx),
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`aws s3 cp failed for ${op.key} (exit ${res.status ?? res.signal})`);
  }
}

async function checkPublishedManifestVersionGuard({ manifestFiles, updateUrl, version, allowRepublish, fetchImpl }) {
  if (!updateUrl || !version) {
    throw new Error("Live R2 upload requires plan.updateUrl and plan.version for anti-downgrade check");
  }
  const normalizedBase = updateUrl.replace(/\/+$/, "");
  const fetcher = fetchImpl ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    throw new Error("Global fetch is unavailable for published manifest anti-downgrade check");
  }
  for (const op of manifestFiles) {
    const manifestUrl = `${normalizedBase}/${op.filename}`;
    let response;
    try {
      const init = {
        method: "GET",
        cache: "no-store",
        signal: typeof AbortSignal?.timeout === "function" ? AbortSignal.timeout(15_000) : undefined,
      };
      response = await fetcher(manifestUrl, init);
    } catch (error) {
      throw new Error(
        `Failed to fetch published manifest ${manifestUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (response.status === 404) {
      continue;
    }
    if (response.status !== 200) {
      throw new Error(`Unexpected HTTP ${response.status} while checking published manifest ${manifestUrl}`);
    }
    let published;
    try {
      published = await response.json();
    } catch (error) {
      throw new Error(
        `Invalid JSON in published manifest ${manifestUrl}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const publishedVersion = typeof published?.version === "string" ? published.version.trim() : "";
    if (!publishedVersion || !SEMVER_PATTERN.test(publishedVersion)) {
      throw new Error(`Published manifest ${manifestUrl} has invalid version "${published?.version ?? ""}"`);
    }
    const cmp = compareSemver(publishedVersion, version);
    if (cmp > 0) {
      throw new Error(
        `Refusing downgrade for ${op.target}: published version ${publishedVersion} is newer than staged version ${version}`,
      );
    }
    if (cmp === 0 && !allowRepublish) {
      throw new Error(
        `Refusing to republish existing version ${version} for ${op.target} (pass --allow-republish to allow same-version republish)`,
      );
    }
  }
}

export async function executeR2UploadPlan(plan, options = {}) {
  if (!plan || plan.ok !== true) {
    const detail = Array.isArray(plan?.errors) && plan.errors.length > 0 ? `: ${plan.errors.join("; ")}` : "";
    throw new Error(`Refusing to execute unverified R2 upload plan${detail}`);
  }
  const dryRun = options.dryRun === true;
  const allowRepublish = options.allowRepublish === true;
  const immutableFiles = Array.isArray(plan.immutableFiles) ? plan.immutableFiles : [];
  const manifestFiles = Array.isArray(plan.manifestFiles) ? plan.manifestFiles : [];
  if (immutableFiles.length === 0 || manifestFiles.length === 0) {
    throw new Error("R2 upload plan must contain both immutableFiles and manifestFiles");
  }

  for (const op of immutableFiles) {
    if (op.phase !== "immutable") {
      throw new Error(`Expected immutable phase for ${op.filename}, got "${op.phase}"`);
    }
    if (!UPDATE_IMMUTABLE_FILENAME_PATTERN.test(String(op.filename ?? ""))) {
      throw new Error(`Invalid immutable update filename "${op.filename}"`);
    }
    if (op.cacheControl !== R2_IMMUTABLE_CACHE_CONTROL) {
      throw new Error(`Immutable upload ${op.filename} must use Cache-Control "${R2_IMMUTABLE_CACHE_CONTROL}"`);
    }
    const expectedKey = assertSafeR2ObjectKey(plan.prefix, op.filename);
    if (op.key !== expectedKey) {
      throw new Error(`R2 upload operation key mismatch: "${op.key}" !== "${expectedKey}"`);
    }
    if (!Number.isInteger(op.size) || op.size <= 0 || !SHA256_HEX_PATTERN.test(String(op.sha256 ?? ""))) {
      throw new Error(`Immutable upload ${op.filename} is missing valid size or sha256 metadata`);
    }
    if (!existsSync(op.localPath) || !lstatSync(op.localPath).isFile()) {
      throw new Error(`Missing local file for immutable upload: ${op.localPath}`);
    }
    const actualSize = statSync(op.localPath).size;
    const actualSha256 = sha256File(op.localPath).toString("hex");
    if (actualSize !== op.size || actualSha256 !== op.sha256) {
      throw new Error(`Local immutable file ${op.filename} changed after verification`);
    }
  }

  for (const op of manifestFiles) {
    if (op.phase !== "manifest") {
      throw new Error(`Expected manifest phase for ${op.filename}, got "${op.phase}"`);
    }
    if (!UPDATE_MANIFEST_FILENAME_PATTERN.test(String(op.filename ?? ""))) {
      throw new Error(`Invalid update manifest filename "${op.filename}"`);
    }
    if (op.cacheControl !== R2_MANIFEST_CACHE_CONTROL) {
      throw new Error(`Manifest upload ${op.filename} must use Cache-Control "${R2_MANIFEST_CACHE_CONTROL}"`);
    }
    const expectedKey = assertSafeR2ObjectKey(plan.prefix, op.filename);
    if (op.key !== expectedKey) {
      throw new Error(`R2 upload operation key mismatch: "${op.key}" !== "${expectedKey}"`);
    }
    if (!Number.isInteger(op.size) || op.size <= 0 || !SHA256_HEX_PATTERN.test(String(op.sha256 ?? ""))) {
      throw new Error(`Manifest upload ${op.filename} is missing valid size or sha256 metadata`);
    }
    if (!existsSync(op.localPath) || !lstatSync(op.localPath).isFile()) {
      throw new Error(`Missing local file for manifest upload: ${op.localPath}`);
    }
    const actualSize = statSync(op.localPath).size;
    const actualSha256 = sha256File(op.localPath).toString("hex");
    if (actualSize !== op.size || actualSha256 !== op.sha256) {
      throw new Error(`Local manifest file ${op.filename} changed after verification`);
    }
  }

  const ordered = [...immutableFiles, ...manifestFiles];
  const bucket = String(options.bucket ?? "").trim();
  const accountId = String(options.accountId ?? "").trim();
  const accessKeyId = String(options.accessKeyId ?? "").trim();
  const secretAccessKey = String(options.secretAccessKey ?? "").trim();

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      uploaded: [],
      skippedImmutable: [],
      planned: ordered.map((op) => ({
        ...op,
        destination: `s3://${bucket || "<R2_BUCKET>"}/${op.key}`,
      })),
    };
  }

  const missing = [];
  if (!accountId) missing.push("R2_ACCOUNT_ID");
  if (!bucket) missing.push("R2_BUCKET");
  if (!accessKeyId) missing.push("R2_ACCESS_KEY_ID");
  if (!secretAccessKey) missing.push("R2_SECRET_ACCESS_KEY");
  if (missing.length > 0) {
    throw new Error(`R2 upload needs ${missing.join(", ")}`);
  }

  await checkPublishedManifestVersionGuard({
    manifestFiles,
    updateUrl: plan.updateUrl,
    version: plan.version,
    allowRepublish,
    fetchImpl: options.fetchImpl,
  });

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const headObject = options.headObject ?? defaultAwsHeadObject;
  const uploadFile = options.uploadFile ?? defaultAwsUploadFile;

  const uploaded = [];
  const skippedImmutable = [];
  const ctx = { bucket, accountId, endpoint, accessKeyId, secretAccessKey };

  for (const op of immutableFiles) {
    const head = await headObject(op, ctx);
    if (head && head.exists === true) {
      const remoteSha256 = extractRemoteSha256(head.metadata);
      if (Number(head.contentLength) === op.size && remoteSha256 === op.sha256) {
        skippedImmutable.push({ ...op, destination: `s3://${bucket}/${op.key}` });
        continue;
      }
      throw new Error(
        `Refusing to overwrite existing immutable R2 object ${op.key}: remote size/sha256 (${head.contentLength}/${remoteSha256 ?? "missing"}) does not match local (${op.size}/${op.sha256})`,
      );
    }
    await uploadFile(op, ctx);
    uploaded.push({ ...op, destination: `s3://${bucket}/${op.key}` });
  }

  for (const op of manifestFiles) {
    await uploadFile(op, ctx);
    uploaded.push({ ...op, destination: `s3://${bucket}/${op.key}` });
  }

  return { ok: true, dryRun: false, uploaded, skippedImmutable, planned: ordered };
}

function isSameOrAncestor(ancestor, descendant) {
  const rel = relative(ancestor, descendant);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function resolveExistingPrefixRealpath(targetPath) {
  const missingSegments = [];
  let cursor = resolve(targetPath);
  while (true) {
    try {
      const stat = lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to use symlink path for stageDir: ${cursor}`);
      }
      const real = realpathSync(cursor);
      return join(real, ...missingSegments.reverse());
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const parent = dirname(cursor);
        if (parent === cursor) break;
        missingSegments.push(basename(cursor));
        cursor = parent;
        continue;
      }
      throw error;
    }
  }
  return resolve(targetPath);
}

export function assertSafeEmptyStageDir(stageDir, { distDir, repoRoot } = {}) {
  if (typeof stageDir !== "string" || stageDir.trim() === "") {
    throw new Error("stageDir must be a non-empty directory path");
  }
  const absStage = resolve(stageDir);
  const parsed = parsePath(absStage);
  if (absStage === parsed.root) {
    throw new Error(`Refusing to use filesystem root as stageDir: ${absStage}`);
  }

  if (existsSync(absStage)) {
    const stat = lstatSync(absStage);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlink as stageDir: ${absStage}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`stageDir exists and is not a directory: ${absStage}`);
    }
  }

  const realStage = resolveExistingPrefixRealpath(absStage);
  const realParsed = parsePath(realStage);
  if (realStage === realParsed.root) {
    throw new Error(`Refusing to use filesystem root as stageDir: ${realStage}`);
  }

  const protectedPaths = [process.cwd(), homedir(), repoRoot, distDir]
    .filter((entry) => typeof entry === "string" && entry.trim() !== "")
    .map((entry) => {
      try {
        return realpathSync(resolve(entry));
      } catch {
        return resolve(entry);
      }
    });

  for (const protectedPath of protectedPaths) {
    if (isSameOrAncestor(realStage, protectedPath)) {
      throw new Error(
        `Refusing unsafe stageDir "${stageDir}": target is equal to or an ancestor of protected path "${protectedPath}"`,
      );
    }
  }

  if (distDir) {
    const resolvedDist = existsSync(distDir) ? realpathSync(resolve(distDir)) : resolve(distDir);
    if (isSameOrAncestor(resolvedDist, realStage)) {
      throw new Error(
        `Refusing unsafe stageDir "${stageDir}": target must not be inside source distDir "${resolvedDist}"`,
      );
    }
  }

  if (existsSync(realStage)) {
    const entries = readdirSync(realStage);
    if (entries.length > 0) {
      throw new Error(
        `Refusing to stage into non-empty directory "${stageDir}" (${entries.length} existing entr${entries.length === 1 ? "y" : "ies"}); provide a new or empty directory`,
      );
    }
  }

  return realStage;
}

export function stageReleaseBundle({
  distDir,
  stageDir,
  brand,
  repoRoot,
  targets = ["darwin-arm64", "windows-amd64", "linux-arm64"],
  mode = "candidate",
  publicKeyBase64 = "",
  manualUpdateOnly = false,
  requireAllPublicInstallers = false,
  platformAttestations = {},
}) {
  const safeStageDir = assertSafeEmptyStageDir(stageDir, { distDir, repoRoot });
  const errors = [];
  const warnings = [];
  const catalog = expectedPublicReleaseAssets(brand);
  const selectedTargets = new Set(targets);
  const requiredAssets = catalog.required.filter((item) => selectedTargets.has(item.target));
  const optionalAssets = catalog.optional.filter((item) => selectedTargets.has(item.target));
  const publicDir = join(safeStageDir, "github-release");
  const updatePrefix = new URL(brand.updateUrl).pathname.replace(/^\/+|\/+$/g, "");
  const updatesDir = join(safeStageDir, "r2-updates", ...updatePrefix.split("/"));

  mkdirSync(publicDir, { recursive: true });

  const stagedPublic = [];
  const stagedUpdates = [];
  const verificationEvidence = {};

  for (const item of requiredAssets) {
    if (isForbiddenPublicReleaseFile(item.filename)) {
      errors.push(`Public release asset "${item.filename}" matches a forbidden pattern`);
      continue;
    }
    const sourcePath = join(distDir, item.target, item.filename);
    if (!existsSync(sourcePath)) {
      if (requireAllPublicInstallers) {
        errors.push(`Missing required public release installer: ${item.target}/${item.filename}`);
      } else {
        warnings.push(`Installer not present in local dist: ${item.target}/${item.filename}`);
      }
      continue;
    }
    const stat = lstatSync(sourcePath);
    if (!stat.isFile() || stat.size <= 0) {
      errors.push(`Public release installer is empty or not a regular file: ${item.target}/${item.filename}`);
      continue;
    }
    const formatErrors = verifyInstallerArtifactFormat(sourcePath, item);
    if (formatErrors.length > 0) {
      errors.push(...formatErrors);
      continue;
    }
    const sha256 = sha256File(sourcePath).toString("hex");

    if (item.target === "darwin-arm64" && item.kind === "dmg") {
      const appPath = join(distDir, item.target, `${brand.displayName}.app`);
      const macProof = validateMacosReleaseProof({
        dmgPath: sourcePath,
        dmgSha256: sha256,
        appPath,
        brand,
        attestation: platformAttestations["darwin-arm64"] ?? null,
        mode,
      });
      verificationEvidence["darwin-arm64"] = {
        hostPlatform: process.platform === "darwin" ? "darwin" : (platformAttestations["darwin-arm64"]?.hostPlatform ?? process.platform),
        mode,
        version: brand.version,
        identifier: brand.identifier,
        distribution: macProof.verified,
      };
      errors.push(...macProof.errors);
      warnings.push(...macProof.warnings);
    }

    if (item.target === "windows-amd64" && item.kind === "nsis-exe") {
      const guardPath = repoRoot ? join(repoRoot, "shell", "installer.windows.nsh") : null;
      const guardSource = guardPath && existsSync(guardPath) ? readFileSync(guardPath, "utf8") : null;
      const expectedInstallerGuardSha256 = guardSource
        ? createHash("sha256").update(guardSource, "utf8").digest("hex")
        : null;
      const expectedInstallerEntrySha256 = guardSource
        ? createHash("sha256").update(renderWindowsInstallerEntryNsh(brand, guardSource), "utf8").digest("hex")
        : null;
      const winProof = validateWindowsReleaseProof({
        targetDir: join(distDir, item.target),
        installerPath: sourcePath,
        installerSha256: sha256,
        brand,
        attestation: platformAttestations["windows-amd64"] ?? null,
        mode,
        expectedInstallerGuardSha256,
        expectedInstallerEntrySha256,
      });
      verificationEvidence["windows-amd64"] = {
        hostPlatform: winProof.hostPlatform,
        mode,
        version: brand.version,
        identifier: brand.identifier,
        distribution: winProof.verified,
      };
      errors.push(...winProof.errors);
      warnings.push(...winProof.warnings);
    }

    cpSync(sourcePath, join(publicDir, item.filename), { force: false, errorOnExist: true });
    stagedPublic.push({
      ...item,
      required: true,
      size: stat.size,
      sha256,
    });
  }

  for (const item of optionalAssets) {
    if (isForbiddenPublicReleaseFile(item.filename)) continue;
    const sourcePath = join(distDir, item.target, item.filename);
    if (!existsSync(sourcePath)) continue;
    const stat = lstatSync(sourcePath);
    if (!stat.isFile() || stat.size <= 0) continue;
    const formatErrors = verifyInstallerArtifactFormat(sourcePath, item);
    if (formatErrors.length > 0) {
      errors.push(...formatErrors);
      continue;
    }
    cpSync(sourcePath, join(publicDir, item.filename), { force: false, errorOnExist: true });
    stagedPublic.push({
      ...item,
      required: false,
      size: stat.size,
      sha256: sha256File(sourcePath).toString("hex"),
    });
  }

  for (const target of targets) {
    const manifestName = `update-${target}.json`;
    const archiveName = `${brand.slug}-${brand.version}-${target}.tar.gz`;
    const manifestPath = join(distDir, target, manifestName);
    const archivePath = join(distDir, target, archiveName);
    if (!existsSync(manifestPath)) {
      if (mode === "release" && !manualUpdateOnly) {
        errors.push(
          `Missing signed update manifest ${target}/${manifestName} in formal release mode (pass --manual-update-only if shipping without auto-updates)`,
        );
      }
      continue;
    }
    if (manualUpdateOnly) {
      errors.push(
        `Unexpected update manifest ${target}/${manifestName} present while --manual-update-only is enabled`,
      );
      continue;
    }
    const check = verifyEd25519UpdateManifest({
      manifestPath,
      archivePath,
      publicKeyBase64,
      expectedVersion: brand.version,
      expectedUpdateUrl: brand.updateUrl,
      expectedTarget: target,
      expectedSlug: brand.slug,
      requireSignatureVerification: mode === "release" || Boolean(publicKeyBase64),
    });
    if (!check.ok) {
      errors.push(...check.errors);
      continue;
    }
    mkdirSync(updatesDir, { recursive: true });
    cpSync(archivePath, join(updatesDir, archiveName), { force: false, errorOnExist: true });
    for (const delta of check.deltas) {
      cpSync(join(distDir, target, delta.filename), join(updatesDir, delta.filename), {
        force: false,
        errorOnExist: true,
      });
    }
    cpSync(manifestPath, join(updatesDir, manifestName), { force: false, errorOnExist: true });
    stagedUpdates.push({
      target,
      manifest: manifestName,
      archive: archiveName,
      url: check.manifest.url,
      size: check.manifest.size,
      sha256: check.archive.sha256,
      deltas: check.deltas,
    });
  }

  for (const entry of readdirSync(publicDir)) {
    if (entry !== "SHA256SUMS.txt" && isForbiddenPublicReleaseFile(entry)) {
      errors.push(`Forbidden file staged in github-release/: ${entry}`);
    }
  }

  const checksumLines = stagedPublic
    .slice()
    .sort((a, b) => a.filename.localeCompare(b.filename))
    .map((item) => `${item.sha256}  ${item.filename}`);
  if (checksumLines.length > 0) {
    writeFileSync(join(publicDir, "SHA256SUMS.txt"), `${checksumLines.join("\n")}\n`, { flag: "wx" });
  }

  const manifestSummary = {
    schemaVersion: 1,
    mode,
    manualUpdateOnly,
    verified: errors.length === 0,
    version: brand.version,
    tag: `v${brand.version}`,
    displayName: brand.displayName,
    identifier: brand.identifier,
    slug: brand.slug,
    releaseRepository: brand.releaseRepository ?? brand.repository,
    githubReleaseMakeLatest: false,
    downloadPageUrl: brand.downloadUrl,
    updateUrl: brand.updateUrl,
    r2UpdatePrefix: updatePrefix,
    publicAssets: stagedPublic,
    signedUpdateAssets: stagedUpdates,
    verificationEvidence,
    errors,
    warnings,
  };
  writeFileSync(
    join(safeStageDir, "release-manifest.json"),
    `${JSON.stringify(manifestSummary, null, 2)}\n`,
    { flag: "wx" },
  );

  return { ok: errors.length === 0, errors, warnings, manifest: manifestSummary };
}
