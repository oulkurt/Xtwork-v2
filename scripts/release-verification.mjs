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
];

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
  const stageDir = parseFlagValue(argv, "--stage-dir");
  const macSignIdentity = (env.XTWORK_MACOS_SIGN_IDENTITY ?? "").trim();
  const macNotaryProfile = (env.XTWORK_MACOS_NOTARY_KEYCHAIN_PROFILE ?? "").trim();
  const macNotaryKeychain = (env.XTWORK_MACOS_NOTARY_KEYCHAIN ?? "").trim();
  const winSignCertificate = (env.XTWORK_WINDOWS_SIGN_CERTIFICATE ?? "").trim();
  const winSignCommand = (env.XTWORK_WINDOWS_SIGN_COMMAND ?? "").trim();
  const winTimestampUrl = (env.XTWORK_WINDOWS_TIMESTAMP_URL ?? "").trim();
  const updatePublicKey = (env.XTWORK_UPDATE_PUBLIC_KEY ?? "").trim();
  const updatePrivateKey = (env.MYGO_UPDATER_PRIVATE_KEY ?? "").trim();
  return {
    mode: release ? "release" : "candidate",
    release,
    upload,
    skipDmg,
    skipInstaller,
    manualUpdateOnly,
    requireWindowsSign,
    allowPrerelease,
    stageDir,
    macSignIdentity,
    macNotaryProfile,
    macNotaryKeychain,
    winSignCertificate,
    winSignCommand,
    winTimestampUrl,
    updatePublicKey,
    updatePrivateKey,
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
      if (options.requireWindowsSign && !options.winSignCertificate && !options.winSignCommand) {
        errors.push(
          "Formal Windows release with --require-windows-sign needs XTWORK_WINDOWS_SIGN_CERTIFICATE or XTWORK_WINDOWS_SIGN_COMMAND",
        );
      }
      if (!options.winSignCertificate && !options.winSignCommand) {
        warnings.push(
          "Windows Authenticode signing credentials are not configured; SmartScreen may warn users until signed",
        );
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
    return { ok: errors.length === 0, errors, warnings, verified: attestation };
  }

  warnings.push("Non-macOS host skipped live codesign/spctl inspection in candidate mode");
  return { ok: true, errors, warnings, verified: attestation ?? null };
}

function validateMacosAttestationPayload(attestation, brand, expectedDmgSha256) {
  const errors = [];
  if (!attestation || typeof attestation !== "object") {
    return ["Missing macOS release verification attestation"];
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
    return { ok: false, errors: [`Missing update manifest at ${manifestPath}`], manifest: null };
  }
  if (!existsSync(archivePath)) {
    return { ok: false, errors: [`Missing update archive at ${archivePath}`], manifest: null };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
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
  if (manifest.size !== actualSize) {
    errors.push(`Update manifest size ${manifest.size} does not match archive size ${actualSize}`);
  }
  if (typeof manifest.signature !== "string" || manifest.signature.trim() === "") {
    errors.push("Update manifest is missing Ed25519 signature");
  } else if (!publicKeyBase64 || !publicKeyBase64.trim()) {
    if (requireSignatureVerification) {
      errors.push("Ed25519 signature verification requires XTWORK_UPDATE_PUBLIC_KEY");
    }
  } else {
    const rawPub = Buffer.from(publicKeyBase64.trim(), "base64");
    const sig = Buffer.from(manifest.signature.trim(), "base64");
    if (rawPub.byteLength !== 32) {
      errors.push(`Invalid Ed25519 public key length ${rawPub.byteLength}, expected 32 bytes`);
    } else {
      const pubKey = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
        format: "der",
        type: "spki",
      });
      const digest = sha256File(archivePath);
      const valid = cryptoVerify(null, digest, pubKey, sig);
      if (!valid) {
        errors.push(`Ed25519 signature verification failed for ${archiveName}`);
      }
    }
  }

  return { ok: errors.length === 0, errors, manifest };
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
        mode,
        version: brand.version,
        identifier: brand.identifier,
        distribution: macProof.verified,
      };
      errors.push(...macProof.errors);
      warnings.push(...macProof.warnings);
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
    cpSync(manifestPath, join(updatesDir, manifestName), { force: false, errorOnExist: true });
    stagedUpdates.push({
      target,
      manifest: manifestName,
      archive: archiveName,
      url: check.manifest.url,
      size: check.manifest.size,
      sha256: sha256File(archivePath).toString("hex"),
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
