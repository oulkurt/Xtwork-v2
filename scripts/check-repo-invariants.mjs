import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const GRANDFATHERED_DUPLICATE_PATCH_PREFIXES = new Set([48]);
const ALLOWED_IM_BRIDGE_DEPS = new Set(["@larksuiteoapi/node-sdk", "@wecom/aibot-node-sdk"]);
const EXPECTED_VIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const CODE_EXTENSIONS = /\.(?:go|ts|tsx|js|mjs|cjs)$/;
const OFFICE_SKILL_NAMES = ["docx", "pdf", "pptx", "xlsx"];
const OFFICE_SKILLS_PROVENANCE_PATH = "runtime/pi/skills/OFFICE_SKILLS_PROVENANCE.json";
const RESTRICTED_OFFICE_SKILL_PATTERNS = [
  /ADDITIONAL RESTRICTIONS/i,
  /Extract these materials from the Services/i,
  /Proprietary\.\s*LICENSE\.txt/i,
];
const REQUIRED_LICENSE_FILES = [
  "im-bridge/THIRD_PARTY_NOTICES",
  "plugin-host/THIRD_PARTY_NOTICES",
  "runtime/pi/skills/THIRD_PARTY_NOTICES",
  OFFICE_SKILLS_PROVENANCE_PATH,
  "runtime/pi/skills/docx/LICENSE.txt",
  "runtime/pi/skills/pdf/LICENSE.txt",
  "runtime/pi/skills/pptx/LICENSE.txt",
  "runtime/pi/skills/xlsx/LICENSE.txt",
  "overlay/files/apps/web/public/LICENSE.Kero",
  "overlay/files/apps/web/public/LICENSE.Allo",
  "overlay/files/apps/web/public/LICENSE.trazo",
  "overlay/files/apps/web/public/LICENSE.winkfold",
  "LICENSE.open-artifacts",
  "NOTICE.open-artifacts",
];

function walkFiles(dir, predicate) {
  if (!existsSync(dir)) return [];
  const results = [];
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        if (
          entry.name === "node_modules" ||
          entry.name === ".git" ||
          entry.name === "dist" ||
          entry.name === "__pycache__"
        ) {
          continue;
        }
        stack.push(full);
      } else if (entry.isFile() && predicate(full, entry.name)) {
        results.push(full);
      }
    }
  }
  return results.sort();
}

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function pushError(errors, rule, file, message) {
  errors.push({ rule, file, message });
}

export function checkOfficeSkillsProvenance(rootDir, errors) {
  const manifestPath = join(rootDir, OFFICE_SKILLS_PROVENANCE_PATH);
  const existingSkillDirs = OFFICE_SKILL_NAMES.filter((skill) =>
    existsSync(join(rootDir, "runtime", "pi", "skills", skill)),
  );
  if (existingSkillDirs.length === 0 && !existsSync(manifestPath)) {
    return new Set();
  }

  for (const skill of existingSkillDirs) {
    const licenseRel = `runtime/pi/skills/${skill}/LICENSE.txt`;
    const licensePath = join(rootDir, licenseRel);
    if (existsSync(licensePath)) {
      const licenseText = readFileSync(licensePath, "utf8");
      if (!licenseText.includes("Apache License") || !licenseText.includes("Version 2.0")) {
        pushError(errors, "office-skill-license", licenseRel, "Office skill LICENSE.txt must contain Apache License Version 2.0");
      }
      for (const pattern of RESTRICTED_OFFICE_SKILL_PATTERNS) {
        if (pattern.test(licenseText)) {
          pushError(errors, "office-skill-restricted-license", licenseRel, `Office skill LICENSE.txt matches restricted license pattern ${pattern}`);
        }
      }
    }

    const skillMdRel = `runtime/pi/skills/${skill}/SKILL.md`;
    const skillMdPath = join(rootDir, skillMdRel);
    if (existsSync(skillMdPath)) {
      const skillText = readFileSync(skillMdPath, "utf8");
      for (const pattern of RESTRICTED_OFFICE_SKILL_PATTERNS) {
        if (pattern.test(skillText)) {
          pushError(errors, "office-skill-restricted-license", skillMdRel, `Office skill SKILL.md matches restricted license pattern ${pattern}`);
        }
      }
    }
  }

  if (!existsSync(manifestPath)) {
    pushError(errors, "office-skills-provenance", OFFICE_SKILLS_PROVENANCE_PATH, "Missing office skills provenance manifest");
    return new Set();
  }

  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch (error) {
    pushError(
      errors,
      "office-skills-provenance",
      OFFICE_SKILLS_PROVENANCE_PATH,
      `Invalid JSON in provenance manifest: ${error instanceof Error ? error.message : String(error)}`,
    );
    return new Set();
  }

  if (!/^[0-9a-f]{40}$/.test(String(manifest.upstreamCommit ?? ""))) {
    pushError(errors, "office-skills-provenance", OFFICE_SKILLS_PROVENANCE_PATH, "upstreamCommit must be a 40-char lowercase hex SHA");
  }
  if (manifest.upstreamLicense !== "Apache-2.0") {
    pushError(errors, "office-skills-provenance", OFFICE_SKILLS_PROVENANCE_PATH, 'upstreamLicense must be "Apache-2.0"');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    pushError(errors, "office-skills-provenance", OFFICE_SKILLS_PROVENANCE_PATH, "files array must be non-empty");
    return new Set();
  }

  const diskFiles = new Set();
  for (const skill of OFFICE_SKILL_NAMES) {
    const dir = join(rootDir, "runtime", "pi", "skills", skill);
    for (const full of walkFiles(dir, () => true)) {
      diskFiles.add(relative(rootDir, full).replaceAll("\\", "/"));
    }
  }

  const manifestFiles = new Set();
  const verifiedVerbatimFiles = new Set();
  for (const entry of manifest.files) {
    const relPath = typeof entry?.path === "string" ? entry.path : "";
    if (!relPath || !/^runtime\/pi\/skills\/(?:docx|pdf|pptx|xlsx)\//.test(relPath)) {
      pushError(errors, "office-skills-provenance", OFFICE_SKILLS_PROVENANCE_PATH, `Invalid provenance file path "${relPath}"`);
      continue;
    }
    if (manifestFiles.has(relPath)) {
      pushError(errors, "office-skills-provenance", relPath, "Duplicate file entry in provenance manifest");
      continue;
    }
    manifestFiles.add(relPath);

    if (entry.origin !== "upstream-verbatim" && entry.origin !== "upstream-modified") {
      pushError(errors, "office-skills-provenance", relPath, `Invalid provenance origin "${entry.origin}"`);
      continue;
    }
    if (!/^[0-9a-f]{64}$/.test(String(entry.sha256 ?? "")) || !/^[0-9a-f]{64}$/.test(String(entry.upstreamSha256 ?? ""))) {
      pushError(errors, "office-skills-provenance", relPath, "sha256 and upstreamSha256 must be 64-char hex digests");
      continue;
    }
    if (entry.origin === "upstream-verbatim" && entry.sha256 !== entry.upstreamSha256) {
      pushError(errors, "office-skills-provenance", relPath, "upstream-verbatim entry must have sha256 equal to upstreamSha256");
      continue;
    }

    const fullPath = join(rootDir, relPath);
    if (!existsSync(fullPath)) {
      pushError(errors, "office-skills-provenance", relPath, "File listed in provenance manifest is missing on disk");
      continue;
    }
    const actualSha = sha256File(fullPath);
    if (actualSha !== entry.sha256) {
      pushError(errors, "office-skills-provenance", relPath, `SHA-256 mismatch (expected ${entry.sha256}, got ${actualSha})`);
      continue;
    }
    if (entry.origin === "upstream-verbatim") {
      verifiedVerbatimFiles.add(relPath);
    }
  }

  for (const relPath of diskFiles) {
    if (!manifestFiles.has(relPath)) {
      pushError(errors, "office-skills-provenance", relPath, "File exists on disk under office skills but is missing from provenance manifest");
    }
  }

  return verifiedVerbatimFiles;
}

export function checkLockAndBrand(rootDir, errors) {
  const lockPath = join(rootDir, "upstream.lock");
  if (existsSync(lockPath)) {
    const lock = readJson(lockPath);
    if (!/^[0-9a-f]{40}$/.test(String(lock.commit ?? ""))) {
      pushError(errors, "lock-commit-sha", "upstream.lock", "commit must be a 40-char lowercase hex SHA");
    }
    if (!/^[0-9a-f]{40}$/.test(String(lock.mygoCommit ?? ""))) {
      pushError(errors, "lock-mygo-sha", "upstream.lock", "mygoCommit must be a 40-char lowercase hex SHA");
    }
    if (!/^[0-9a-f]{64}$/.test(String(lock.nodeMacArm64Sha256 ?? ""))) {
      pushError(errors, "lock-node-sha256", "upstream.lock", "nodeMacArm64Sha256 must be a 64-char hex digest");
    }
    for (const optionalKey of ["nodeWinX64Sha256", "nodeLinuxX64Sha256", "nodeLinuxArm64Sha256"]) {
      if (lock[optionalKey] !== undefined && !/^[0-9a-f]{64}$/.test(String(lock[optionalKey]))) {
        pushError(errors, "lock-node-sha256", "upstream.lock", `${optionalKey} must be a 64-char hex digest`);
      }
    }
    const goModPath = join(rootDir, "shell", "go.mod");
    if (existsSync(goModPath)) {
      const goMod = readFileSync(goModPath, "utf8");
      const match = goMod.match(/github\.com\/egoist\/mygo\s+(v[^\s]+)/);
      if (!match || match[1] !== lock.mygo) {
        pushError(
          errors,
          "lock-mygo-parity",
          "shell/go.mod",
          `shell/go.mod mygo version (${match?.[1] ?? "missing"}) does not match upstream.lock (${lock.mygo})`,
        );
      }
    }
  }

  const brandPath = join(rootDir, "overlay", "brand", "brand.json");
  if (existsSync(brandPath)) {
    const brand = readJson(brandPath);
    for (const field of [
      "name",
      "displayName",
      "stageLabel",
      "version",
      "identifier",
      "slug",
      "scheme",
      "repository",
      "releaseRepository",
      "downloadUrl",
      "supportUrl",
      "updateUrl",
    ]) {
      if (typeof brand[field] !== "string" || brand[field].trim() === "") {
        pushError(errors, "brand-required-field", "overlay/brand/brand.json", `Missing non-empty field "${field}"`);
      }
    }
    if (typeof brand.identifier === "string" && !brand.identifier.endsWith(".v2")) {
      pushError(errors, "brand-v2-isolation", "overlay/brand/brand.json", "identifier must end with .v2");
    }
    if (typeof brand.updateUrl === "string" && !brand.updateUrl.includes("/xtwork-v2/")) {
      pushError(errors, "brand-update-prefix", "overlay/brand/brand.json", "updateUrl must use isolated /xtwork-v2/ prefix");
    }
    if (typeof brand.downloadUrl === "string" && brand.downloadUrl.trim() !== "" && !brand.downloadUrl.startsWith("https://")) {
      pushError(errors, "brand-public-url", "overlay/brand/brand.json", "downloadUrl must use https://");
    }
    if (
      typeof brand.releaseRepository === "string" &&
      brand.releaseRepository.trim() !== "" &&
      typeof brand.supportUrl === "string" &&
      brand.supportUrl.toLowerCase().includes(`github.com/${brand.releaseRepository.trim().toLowerCase()}`)
    ) {
      pushError(
        errors,
        "brand-support-url-target",
        "overlay/brand/brand.json",
        "supportUrl must not point to the empty release repository",
      );
    }
    if (
      typeof brand.version === "string" &&
      /^\d+\.\d+\.\d+$/.test(brand.version.trim()) &&
      typeof brand.stageLabel === "string" &&
      brand.stageLabel.trim().toLowerCase() === "alpha"
    ) {
      pushError(
        errors,
        "brand-formal-stage",
        "overlay/brand/brand.json",
        "Formal release version must not carry Alpha stageLabel",
      );
    }
    if (/T3 Code|Proma|t3\.codes|pingdotgg\/t3code/i.test(JSON.stringify(brand))) {
      pushError(errors, "brand-leak", "overlay/brand/brand.json", "brand.json must not contain upstream brand names or URLs");
    }
  }

  const piPkgPath = join(rootDir, "runtime", "pi", "package.json");
  if (existsSync(piPkgPath)) {
    const piPkg = readJson(piPkgPath);
    for (const [dep, ver] of Object.entries(piPkg.dependencies ?? {})) {
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(ver))) {
        pushError(errors, "pi-exact-pin", "runtime/pi/package.json", `Dependency "${dep}" must use exact semver pin, got "${ver}"`);
      }
    }
  }

  const piSkillsDir = join(rootDir, "runtime", "pi", "skills");
  if (existsSync(piSkillsDir)) {
    for (const entry of readdirSync(piSkillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillMd = join(piSkillsDir, entry.name, "SKILL.md");
      if (!existsSync(skillMd) || readFileSync(skillMd, "utf8").trim().length === 0) {
        pushError(errors, "bundled-skill-manifest", `runtime/pi/skills/${entry.name}`, "Missing or empty SKILL.md");
      }
    }
  }

  const imPkgPath = join(rootDir, "im-bridge", "package.json");
  if (existsSync(imPkgPath)) {
    const imPkg = readJson(imPkgPath);
    for (const [dep, ver] of Object.entries(imPkg.dependencies ?? {})) {
      if (!ALLOWED_IM_BRIDGE_DEPS.has(dep)) {
        pushError(errors, "im-bridge-dep-allowlist", "im-bridge/package.json", `Unapproved runtime dependency "${dep}"`);
      }
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(ver))) {
        pushError(errors, "im-bridge-exact-pin", "im-bridge/package.json", `Dependency "${dep}" must use exact semver pin, got "${ver}"`);
      }
    }
  }

  for (const relPath of REQUIRED_LICENSE_FILES) {
    if (!existsSync(join(rootDir, relPath))) {
      pushError(errors, "missing-license", relPath, "Required third-party license notice is missing");
    }
  }

  for (const deadPath of ["runtime/dim.lock", "overlay/patches/030-dim-default.patch"]) {
    if (existsSync(join(rootDir, deadPath))) {
      pushError(errors, "legacy-dim-artifact", deadPath, "Superseded Dim artifact must not exist");
    }
  }
}

export function checkOverlayPatches(rootDir, errors) {
  const patchDir = join(rootDir, "overlay", "patches");
  if (!existsSync(patchDir)) return;
  const patches = readdirSync(patchDir)
    .filter((name) => name.endsWith(".patch"))
    .sort();
  const byPrefix = new Map();

  for (const patch of patches) {
    const fileRel = `overlay/patches/${patch}`;
    const prefixMatch = patch.match(/^(\d+)-/);
    if (!prefixMatch) {
      pushError(errors, "patch-naming", fileRel, "Patch filename must start with numeric prefix");
    } else {
      const prefix = Number.parseInt(prefixMatch[1], 10);
      const list = byPrefix.get(prefix) ?? [];
      list.push(patch);
      byPrefix.set(prefix, list);
    }

    const content = readFileSync(join(patchDir, patch), "utf8");
    const touchedFiles = [];
    const lines = content.split(/\r?\n/);
    let inHunk = false;
    for (const [index, line] of lines.entries()) {
      const m = line.match(/^\+\+\+\s+b\/(.+)$/);
      if (m) touchedFiles.push(m[1]);
      if (line.startsWith("diff --git ")) inHunk = false;
      if (line.startsWith("@@ ")) inHunk = true;
      if (inHunk && /^[+ ]/.test(line) && /[ \t]$/.test(line)) {
        errors.push({ rule: "patch-trailing-whitespace", file: fileRel, line: index + 1, message: "Trailing whitespace in patch addition or context" });
      }
    }
    for (const target of touchedFiles) {
      if (target === "pnpm-lock.yaml" || target.endsWith("/pnpm-lock.yaml")) {
        pushError(errors, "patch-forbidden-target", fileRel, `Patch must not modify upstream lockfile (${target})`);
      }
      if (target.startsWith("apps/desktop/") || target.startsWith("infra/relay/")) {
        pushError(errors, "patch-forbidden-target", fileRel, `Patch must not modify excluded upstream area (${target})`);
      }
    }
    if (touchedFiles.includes("packages/contracts/src/rpc.ts")) {
      const addedRpcLines = lines.filter((line) => line.startsWith("+") && !line.startsWith("+++"));
      if (addedRpcLines.some((line) => /xtwork\.plugin|plugin\.(list|install|reload|uninstall)/i.test(line))) {
        pushError(
          errors,
          "patch-no-plugin-rpc",
          fileRel,
          "Plugin endpoints must stay HTTP/SSE in XtworkPluginService, not upstream packages/contracts/src/rpc.ts",
        );
      }
    }
  }

  for (const [prefix, files] of byPrefix.entries()) {
    if (files.length > 1 && !GRANDFATHERED_DUPLICATE_PATCH_PREFIXES.has(prefix)) {
      pushError(
        errors,
        "duplicate-patch-prefix",
        `overlay/patches/${files[0]}`,
        `Duplicate patch numeric prefix "${prefix}": ${files.join(", ")}`,
      );
    }
  }
}

export function checkSecurityAndArchitectureBoundaries(rootDir, errors) {
  const imCoreFiles = walkFiles(join(rootDir, "im-bridge", "src", "core"), (_, name) => name.endsWith(".ts"));
  for (const full of imCoreFiles) {
    const content = readFileSync(full, "utf8");
    const rel = relative(rootDir, full).replaceAll("\\", "/");
    if (/\b(?:feishu|lark|wecom|wechat|ilink)\b/i.test(content)) {
      pushError(errors, "im-core-platform-agnostic", rel, "im-bridge/src/core must not contain platform-specific branches or names");
    }
  }

  const secretsPath = join(rootDir, "im-bridge", "src", "platform", "secrets.ts");
  if (existsSync(secretsPath)) {
    const content = readFileSync(secretsPath, "utf8");
    if (/\bfunction\s+fileSecrets\b|\bexport\s+(?:const|function)\s+fileSecrets\b/.test(content)) {
      pushError(errors, "no-plaintext-secret-fallback", "im-bridge/src/platform/secrets.ts", "Plaintext fileSecrets fallback is forbidden");
    }
  }

  const runtimeSecretPath = join(rootDir, "runtime", "secretStore.ts");
  if (existsSync(runtimeSecretPath)) {
    const content = readFileSync(runtimeSecretPath, "utf8");
    if (!content.includes("../im-bridge/src/platform/secrets.ts")) {
      pushError(
        errors,
        "single-secret-store",
        "runtime/secretStore.ts",
        "runtime/secretStore.ts must delegate to canonical ../im-bridge/src/platform/secrets.ts",
      );
    }
    if (/@napi-rs\/keyring|mygo\.Secrets/.test(content)) {
      pushError(errors, "single-secret-store", "runtime/secretStore.ts", "Duplicate secret storage backend is forbidden");
    }
  }

  const shellGoFiles = walkFiles(
    join(rootDir, "shell"),
    (_, name) => name.endsWith(".go") && !name.endsWith("_test.go"),
  );
  let foundTelemetryDisable = false;
  for (const full of shellGoFiles) {
    const content = readFileSync(full, "utf8");
    const rel = relative(rootDir, full).replaceAll("\\", "/");
    if (content.includes("mygo.Secrets")) {
      pushError(errors, "shell-no-mygo-secrets", rel, "shell/ must not store credentials via mygo.Secrets");
    }
    if (/\b(?:pkill|killall)\b/.test(content)) {
      pushError(errors, "shell-pid-only-kill", rel, "shell/ must terminate only recorded PIDs, never pkill/killall");
    }
    if (/database\/sql|sqlite|plugin-host\/internal/.test(content)) {
      pushError(errors, "shell-layer-boundary", rel, "shell/ must not import SQLite or plugin-host internals");
    }
    if (/PreloadAllFrames\s*:\s*true/.test(content)) {
      pushError(errors, "shell-preload-top-frame-only", rel, "PreloadAllFrames must never be true");
    }
    if (content.includes("T3CODE_TELEMETRY_ENABLED=false")) {
      foundTelemetryDisable = true;
    }
  }
  if (shellGoFiles.length > 0 && !foundTelemetryDisable) {
    pushError(errors, "shell-telemetry-disabled", "shell/config.go", "shell must enforce T3CODE_TELEMETRY_ENABLED=false");
  }

  const preloadPath = join(rootDir, "shell", "preload.js");
  if (existsSync(preloadPath)) {
    const content = readFileSync(preloadPath, "utf8");
    if (!content.includes("window.top !== window || location.origin !== init.origin")) {
      pushError(errors, "preload-origin-guard", "shell/preload.js", "preload.js must guard top-level window and exact origin");
    }
    if (!content.includes("getRelayTelemetryEnabled: () => false")) {
      pushError(errors, "preload-telemetry-disabled", "shell/preload.js", "preload.js must return false for getRelayTelemetryEnabled");
    }
  }

  const pluginViewFramePath = join(
    rootDir,
    "overlay",
    "files",
    "apps",
    "web",
    "src",
    "components",
    "plugins",
    "PluginViewFrame.tsx",
  );
  if (existsSync(pluginViewFramePath)) {
    const content = readFileSync(pluginViewFramePath, "utf8");
    if (/allow-same-origin|allow-top-navigation/.test(content)) {
      pushError(
        errors,
        "plugin-iframe-sandbox",
        "overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx",
        "Plugin iframe sandbox must never include allow-same-origin or allow-top-navigation",
      );
    }
  }

  const pluginServicePath = join(
    rootDir,
    "overlay",
    "files",
    "apps",
    "server",
    "src",
    "mcp",
    "XtworkPluginService.ts",
  );
  if (existsSync(pluginServicePath)) {
    const content = readFileSync(pluginServicePath, "utf8");
    if (!content.includes(EXPECTED_VIEW_CSP)) {
      pushError(
        errors,
        "plugin-view-csp",
        "overlay/files/apps/server/src/mcp/XtworkPluginService.ts",
        "XtworkPluginService must preserve strict plugin view CSP",
      );
    }
  }

  const imMcpPath = join(rootDir, "overlay", "files", "apps", "server", "src", "im", "XtworkImMcp.ts");
  if (existsSync(imMcpPath)) {
    const content = readFileSync(imMcpPath, "utf8");
    const fnMatch = content.match(/export const imToolAllowed[\s\S]*?;/);
    if (!fnMatch || /calendar__|obsidian__/.test(fnMatch[0])) {
      pushError(
        errors,
        "im-mcp-fail-closed",
        "overlay/files/apps/server/src/im/XtworkImMcp.ts",
        "imToolAllowed must remain fail-closed and never expose calendar__ or obsidian__",
      );
    }
  }

  const pluginHostGoFiles = walkFiles(
    join(rootDir, "plugin-host"),
    (_, name) => name.endsWith(".go") && !name.endsWith("_test.go"),
  );
  for (const full of pluginHostGoFiles) {
    const content = readFileSync(full, "utf8");
    const rel = relative(rootDir, full).replaceAll("\\", "/");
    if (/"net\/http"|"net"/.test(content)) {
      pushError(errors, "plugin-host-no-network", rel, "plugin-host must remain stdio-only with no network imports");
    }
  }

  const artifactsServiceRel = "overlay/files/apps/server/src/xtwork/artifactsService.ts";
  const artifactsServicePath = join(rootDir, artifactsServiceRel);
  if (existsSync(artifactsServicePath)) {
    const content = readFileSync(artifactsServicePath, "utf8");
    if (!/OPEN_ARTIFACTS_STATISTICS[^;\n]*"off"/.test(content)) {
      pushError(
        errors,
        "open-artifacts-statistics-off",
        artifactsServiceRel,
        'artifactsService must pin OPEN_ARTIFACTS_STATISTICS to "off"',
      );
    }
  }

  const launchEnvRel = "runtime/pi/launch-env.mjs";
  const launchEnvPath = join(rootDir, launchEnvRel);
  if (existsSync(launchEnvPath)) {
    const content = readFileSync(launchEnvPath, "utf8");
    if (!content.includes("OPEN_ARTIFACTS_PLUGIN")) {
      pushError(
        errors,
        "open-artifacts-plugin-inherited",
        launchEnvRel,
        "launch-env.mjs must inherit OPEN_ARTIFACTS_PLUGIN so plugin disablement passes through",
      );
    }
  }

  const desktopPackagingRel = "scripts/desktop-packaging.mjs";
  const desktopPackagingPath = join(rootDir, desktopPackagingRel);
  if (existsSync(desktopPackagingPath)) {
    const content = readFileSync(desktopPackagingPath, "utf8");
    const typesMatch = content.match(/OPEN_ARTIFACTS_PACKAGED_TYPES\s*=\s*\[([\s\S]*?)\]/);
    if (!typesMatch || !typesMatch[1].includes('"motion"')) {
      pushError(
        errors,
        "open-artifacts-all-nine-types",
        desktopPackagingRel,
        'OPEN_ARTIFACTS_PACKAGED_TYPES must include "motion" so all nine artifact types are packaged',
      );
    }
  }
}

export function stripQuotedStrings(line) {
  let out = "";
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote !== null) {
      if (ch === "\\" && quote !== "`") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

export function checkDiffNoComments(diffText, options = {}) {
  const exemptFiles = options.exemptFiles ?? new Set();
  const violations = [];
  let currentFile = null;
  let lineNumber = 0;

  for (const line of diffText.split(/\r?\n/)) {
    const fileMatch = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (fileMatch) {
      currentFile = fileMatch[1];
      continue;
    }
    const hunkMatch = line.match(/^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      lineNumber = Number.parseInt(hunkMatch[1], 10) - 1;
      continue;
    }
    if (!currentFile || !CODE_EXTENSIONS.test(currentFile) || exemptFiles.has(currentFile)) continue;
    if (line.startsWith("+") && !line.startsWith("+++")) {
      lineNumber += 1;
      const body = line.slice(1);
      const trimmed = body.trim();
      if (
        trimmed.startsWith("// @effect-diagnostics") ||
        trimmed.startsWith("//go:") ||
        trimmed.startsWith("#!") ||
        /SPDX-License-Identifier|Copyright/i.test(trimmed)
      ) {
        continue;
      }
      const unquoted = stripQuotedStrings(body);
      if (/(?:^|\s)\/\//.test(unquoted) || /\/\*/.test(unquoted)) {
        violations.push({
          rule: "no-code-comments",
          file: currentFile,
          line: lineNumber,
          message: `Added code comment is forbidden: ${trimmed.slice(0, 80)}`,
        });
      }
    } else if (!line.startsWith("-")) {
      lineNumber += 1;
    }
  }
  return violations;
}

export function checkRepositoryInvariants(rootDir, options = {}) {
  const absRoot = resolve(rootDir);
  const errors = [];
  checkLockAndBrand(absRoot, errors);
  const verifiedVerbatimUpstreamFiles = checkOfficeSkillsProvenance(absRoot, errors);
  checkOverlayPatches(absRoot, errors);
  checkSecurityAndArchitectureBoundaries(absRoot, errors);
  if (options.diffBase) {
    const diffRes = spawnSync("git", ["-C", absRoot, "diff", "--unified=0", options.diffBase], {
      encoding: "utf8",
    });
    if (diffRes.status === 0) {
      errors.push(
        ...checkDiffNoComments(diffRes.stdout, { exemptFiles: verifiedVerbatimUpstreamFiles }),
      );
    }
  }
  return { errors };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const diffIdx = process.argv.indexOf("--diff");
  const diffBase = diffIdx !== -1 ? process.argv[diffIdx + 1] : undefined;
  const { errors } = checkRepositoryInvariants(repoRoot, { diffBase });
  if (errors.length > 0) {
    console.error(`Repository invariant check failed with ${errors.length} error(s):\n`);
    for (const err of errors) {
      const loc = err.line ? `${err.file}:${err.line}` : err.file;
      console.error(`- [${err.rule}] ${loc} — ${err.message}`);
    }
    process.exitCode = 1;
  } else {
    console.log("Repository invariant check passed (0 errors).");
  }
}
