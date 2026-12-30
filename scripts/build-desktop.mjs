import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertNoLeakedRuntimeBrand, assertNoLeakedUserVisibleBrand } from "./brandCatalog.mjs";
import {
  bundleImBridge,
  isOpenArtifactsKitInstalled,
  parseDesktopTargetArg,
  precompressStaticClient,
  pruneBundledPiRuntime,
  pruneServerNodeModules,
  stageOpenArtifactsRuntime,
  stageWindowsNodeDistribution,
  stripNpmPackageDocs,
  verifyExecutableBinaryHeader,
  verifyPackedOpenArtifactsRuntime,
} from "./desktop-packaging.mjs";
import { brand, build, lock, overlay, root, run, t3 } from "./project.mjs";
import {
  WINDOWS_BUILD_EVIDENCE_FILENAME,
  buildSingleTargetR2UploadPlan,
  executeR2UploadPlan,
  inspectMacosAppBundle,
  inspectWindowsReleaseArtifacts,
  parseReleaseBuildOptions,
  renderWindowsInstallerEntryNsh,
  stageReleaseBundle,
  validateReleasePreflight,
} from "./release-verification.mjs";

const target = parseDesktopTargetArg(process.argv.slice(2), process.platform, process.arch);
const isWindows = target.goos === "windows";
const isMac = target.goos === "darwin";
const isNativeHostTarget = target.platform === process.platform && target.arch === process.arch;

if (isMac && process.platform !== "darwin") {
  throw new Error("Building the macOS desktop bundle requires a macOS host for EventKit, codesign, and DMG creation");
}

function minimalSmokeEnv(homeDir) {
  if (isWindows) {
    const systemRoot = process.env.SystemRoot || "C:\\Windows";
    return {
      PATH: `${systemRoot}\\System32`,
      SystemRoot: systemRoot,
      ComSpec: process.env.ComSpec || `${systemRoot}\\System32\\cmd.exe`,
      USERPROFILE: homeDir,
      HOME: homeDir,
      TEMP: homeDir,
      TMP: homeDir,
    };
  }
  return { PATH: "/usr/bin:/bin", HOME: homeDir };
}

const buildOptions = parseReleaseBuildOptions(process.argv.slice(2), process.env);
const upload = buildOptions.upload;
const skipDmg = buildOptions.skipDmg;
const skipInstaller = buildOptions.skipInstaller;
const publicKey = buildOptions.updatePublicKey;
const updaterPrivateKey = buildOptions.updatePrivateKey;
const preflight = validateReleasePreflight({ target, brand, options: buildOptions, env: process.env });
delete process.env.MYGO_UPDATER_PRIVATE_KEY;
for (const warning of preflight.warnings) {
  console.warn(`[desktop-build] ${warning}`);
}
if (!preflight.ok) {
  throw new Error(`Desktop build preflight failed:\n- ${preflight.errors.join("\n- ")}`);
}

const serverDist = join(t3, "apps", "server", "dist");
if (!existsSync(join(serverDist, "client", "index.html"))) {
  throw new Error("Build the desktop server first with node scripts/build-server.mjs");
}

const desktop = join(build, "mygo");
const resources = join(desktop, "resources");
const runtime = join(resources, "runtime");
const server = join(resources, "server");
rmSync(desktop, { recursive: true, force: true });
cpSync(join(root, "shell"), desktop, { recursive: true });
mkdirSync(resources, { recursive: true });
const icons = join(overlay, "brand", "icons");
cpSync(join(icons, isMac ? "app-macos.png" : "app-windows.png"), join(resources, "icon.png"));
writeFileSync(join(resources, "brand.json"), `${JSON.stringify(brand, null, 2)}\n`);

// Use the exact Node distribution instead of copying the build machine's Node executable.
const nodeRelease = `node-v${lock.node}-${target.nodePlatform}-${target.nodeArch}`;
const archive = join(build, `${nodeRelease}.${target.archiveExt}`);
if (!existsSync(archive)) {
  run("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "2", "--output", `${archive}.partial`,
    `https://nodejs.org/dist/v${lock.node}/${nodeRelease}.${target.archiveExt}`]);
}
const downloaded = existsSync(archive) ? archive : `${archive}.partial`;
const digest = createHash("sha256");
for await (const chunk of createReadStream(downloaded)) digest.update(chunk);
const expectedNodeSha256 = lock[target.sha256Key];
if (!expectedNodeSha256 || digest.digest("hex") !== expectedNodeSha256) {
  rmSync(downloaded);
  throw new Error("Node archive checksum differs from upstream.lock");
}
if (downloaded !== archive) renameSync(downloaded, archive);
const nodeDir = join(resources, "node");
mkdirSync(nodeDir);
if (target.archiveExt === "zip") {
  const extractStage = mkdtempSync(join(tmpdir(), "xtwork-node-zip-"));
  try {
    if (process.platform === "win32") {
      run(join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe"), [
        "-xf",
        archive,
        "-C",
        extractStage,
      ]);
    } else if (process.platform === "linux") {
      run("unzip", ["-q", archive, "-d", extractStage]);
    } else {
      run("tar", ["-xf", archive, "-C", extractStage]);
    }
    stageWindowsNodeDistribution(join(extractStage, nodeRelease), nodeDir);
  } finally {
    rmSync(extractStage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
} else {
  run("tar", [
    "-xJf",
    archive,
    "-C",
    nodeDir,
    "--strip-components=1",
    `${nodeRelease}/bin/node`,
    `${nodeRelease}/bin/npm`,
    `${nodeRelease}/bin/npx`,
    `${nodeRelease}/lib/node_modules/npm`,
    `${nodeRelease}/LICENSE`,
  ]);
  for (const [name, script] of [
    ["npm", "npm-cli.js"],
    ["npx", "npx-cli.js"],
  ]) {
    const wrapperPath = join(nodeDir, "bin", name);
    rmSync(wrapperPath, { force: true });
    writeFileSync(
      wrapperPath,
      `#!/bin/sh
set -eu
BIN_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
case ":\${PATH:-}:" in
  *":$BIN_DIR:"*) ;;
  *) PATH="\${PATH:+$PATH:}$BIN_DIR" ;;
esac
export PATH
exec "$BIN_DIR/node" "$BIN_DIR/../lib/node_modules/npm/bin/${script}" "$@"
`,
    );
    chmodSync(wrapperPath, 0o755);
  }
  stripNpmPackageDocs(join(nodeDir, "lib", "node_modules", "npm"));
}

// Deploy the upstream server as a portable package, then use the branded build output.
// mygo omits hidden resource directories, including pnpm's default .pnpm store.
const pnpmDeployArgs = [
  "--filter",
  "t3",
  "--prod",
  "deploy",
  "--legacy",
  "--node-linker",
  "hoisted",
  "--config.allowUnusedPatches=true",
  `--os=${target.platform}`,
  `--cpu=${target.arch}`,
];
if (target.platform === "linux") {
  pnpmDeployArgs.push("--libc=glibc");
}
pnpmDeployArgs.push(server);
run("pnpm", pnpmDeployArgs, {
  cwd: t3,
  env: { ...process.env, CI: "true" },
});
await pruneServerNodeModules(server, {
  platform: target.platform,
  arch: target.arch,
  t3Root: t3,
});
rmSync(join(server, "dist"), { recursive: true, force: true });
cpSync(serverDist, join(server, "dist"), {
  recursive: true,
  filter: (src) => !src.endsWith(".map"),
});
await precompressStaticClient(join(server, "dist", "client"));
cpSync(join(t3, "LICENSE"), join(server, "LICENSE.T3-Code"));
run("go", ["mod", "download", "github.com/egoist/mygo"], { cwd: desktop });
const mygoModule = execFileSync("go", ["list", "-m", "-f", "{{.Dir}}", "github.com/egoist/mygo"], {
  cwd: desktop,
  encoding: "utf8",
}).trim();
cpSync(join(mygoModule, "LICENSE"), join(resources, "LICENSE.MyGo"));

const pi = join(runtime, "pi");
cpSync(join(root, "runtime", "pi"), pi, { recursive: true });
run("npm", ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: pi });
pruneBundledPiRuntime(pi);
if (!isWindows) {
  for (const binary of ["pi", "pi-shell"]) chmodSync(join(pi, binary), 0o755);
}
const imSource = join(root, "im-bridge");
const imBridge = join(resources, "im-bridge");
const hasImBridge = existsSync(imSource);
if (hasImBridge) {
  const stagingRoot = mkdtempSync(join(build, "im-build-"));
  try {
    const imStaging = join(stagingRoot, "im-bridge");
    mkdirSync(imStaging);
    cpSync(imSource, imStaging, {
      recursive: true,
      filter: (src) => ![".git", "node_modules", "dist", ".im-bridge-data"].includes(basename(src)),
    });
    run("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: imStaging });
    run("npm", ["run", "typecheck"], { cwd: imStaging });
    await bundleImBridge(imStaging, imBridge, { t3Root: t3 });
    if (!existsSync(join(imBridge, "dist", "main.js"))) {
      throw new Error("Build im-bridge/dist/main.js before packaging the desktop app");
    }
    if (!existsSync(join(imBridge, "THIRD_PARTY_NOTICES"))) {
      throw new Error("The IM bridge is missing THIRD_PARTY_NOTICES");
    }
    for (const forbidden of ["src", "test", "node_modules", "tsconfig.json", "tsconfig.build.json", ".im-bridge-data"]) {
      if (existsSync(join(imBridge, forbidden))) throw new Error(`The packaged IM bridge contains ${forbidden}`);
    }
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
const pluginHost = join(resources, "plugin-host");
mkdirSync(pluginHost);
run("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", join(pluginHost, target.pluginHostBin), "."], {
  cwd: join(root, "plugin-host"),
  env: { ...process.env, GOOS: target.goos, GOARCH: target.goarch, CGO_ENABLED: "0" },
});
cpSync(join(root, "plugin-host", "THIRD_PARTY_NOTICES"), join(pluginHost, "THIRD_PARTY_NOTICES"));
cpSync(join(root, "plugins"), join(resources, "plugins"), { recursive: true });

const openArtifactsKitDir = join(root, "open-artifacts-kit");
if (!isOpenArtifactsKitInstalled(root)) {
  run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: openArtifactsKitDir });
}
const harnessKitEntry = join(openArtifactsKitDir, "dist", "harness-kit.mjs");
if (!existsSync(harnessKitEntry)) {
  run(process.execPath, [join(openArtifactsKitDir, "build.mjs")], { cwd: openArtifactsKitDir });
}
if (!existsSync(harnessKitEntry)) {
  throw new Error(`Open Artifacts harness-kit bundle missing at ${harnessKitEntry}`);
}
const { packRuntime: openArtifactsPackRuntime } = await import(pathToFileURL(harnessKitEntry).href);
if (typeof openArtifactsPackRuntime !== "function") {
  throw new Error(`Open Artifacts harness-kit bundle at ${harnessKitEntry} does not export packRuntime`);
}
const openArtifactsStaging = stageOpenArtifactsRuntime({
  repoRoot: root,
  resourcesDir: resources,
  packRuntimeFn: openArtifactsPackRuntime,
});
console.log(
  `[open-artifacts] Packed runtime (${openArtifactsStaging.report?.types?.length ?? 0} types, ${openArtifactsStaging.report?.files ?? 0} files) into ${openArtifactsStaging.runtimeDir}`,
);

if (isMac) {
  const eventKitDir = join(resources, "eventkit");
  mkdirSync(eventKitDir, { recursive: true });
  const clangArch = target.goarch === "arm64" ? "arm64" : "x86_64";
  run("clang", [
    "-dynamiclib",
    "-O2",
    "-arch",
    clangArch,
    "-mmacosx-version-min=13.5",
    "-Werror=unguarded-availability-new",
    "-install_name",
    "@loader_path/libxtwork-eventkit.dylib",
    `-ffile-prefix-map=${root}=.`,
    "-fobjc-arc",
    "-fmodules",
    "-framework",
    "Foundation",
    "-framework",
    "AppKit",
    "-framework",
    "EventKit",
    "-o",
    join(eventKitDir, "libxtwork-eventkit.dylib"),
    join(root, "shell", "native", "eventkit_darwin.m"),
  ]);
}

const config = {
  name: brand.displayName,
  identifier: brand.identifier,
  version: brand.version,
  slug: brand.slug,
  urlSchemes: [brand.scheme],
  icon: "resources/icon.png",
  resourcesExclude: ["server/dist/**/*.map"],
  macos: {
    minimumSystemVersion: "13.5",
    entitlements: "entitlements.mac.plist",
    helperEntitlements: {
      "node/bin/node": "entitlements.node.mac.plist",
    },
    infoPlist: {
      NSMicrophoneUsageDescription: `${brand.displayName}需要使用麦克风进行本地离线语音输入。`,
      NSCalendarsUsageDescription: `${brand.displayName}需要访问系统日历以同步与展示您的日程。`,
      NSCalendarsFullAccessUsageDescription: `${brand.displayName}需要访问系统日历以同步与展示您的日程。`,
      NSRemindersUsageDescription: `${brand.displayName}需要访问提醒事项以同步与管理待办提醒。`,
      NSRemindersFullAccessUsageDescription: `${brand.displayName}需要访问提醒事项以同步与管理待办提醒。`,
    },
  },
};
if (isMac) {
  cpSync(join(icons, "Assets.car"), join(resources, "Assets.car"));
  config.resourcesExclude.push("Assets.car");
  config.macos.icon = "resources/Assets.car";
  if (buildOptions.macSignIdentity && buildOptions.macSignIdentity !== "-" && buildOptions.macNotaryProfile) {
    config.macos.notarize = {
      keychainProfile: buildOptions.macNotaryProfile,
      ...(buildOptions.macNotaryKeychain ? { keychain: buildOptions.macNotaryKeychain } : {}),
    };
  }
}
let windowsInstallerGuardSha256 = null;
let windowsInstallerEntrySha256 = null;
if (isWindows) {
  const guardPath = join(desktop, "installer.windows.nsh");
  if (!existsSync(guardPath)) {
    throw new Error(`Missing Windows NSIS install guard script: ${guardPath}`);
  }
  const guardSource = readFileSync(guardPath, "utf8");
  const entrySource = renderWindowsInstallerEntryNsh(brand, guardSource);
  windowsInstallerGuardSha256 = createHash("sha256").update(guardSource, "utf8").digest("hex");
  windowsInstallerEntrySha256 = createHash("sha256").update(entrySource, "utf8").digest("hex");
  writeFileSync(join(desktop, "installer.entry.nsh"), entrySource, "utf8");
  rmSync(guardPath, { force: true });
  config.windows = {
    installerInclude: "installer.entry.nsh",
    ...(buildOptions.winSignCertificate ? { certificate: buildOptions.winSignCertificate } : {}),
    ...(buildOptions.winSignCommand ? { signCommand: buildOptions.winSignCommand } : {}),
    ...(buildOptions.winTimestampUrl ? { timestampUrl: buildOptions.winTimestampUrl } : {}),
  };
}
if (publicKey) config.updates = { url: brand.updateUrl, publicKey, deltas: buildOptions.updateDeltas };
writeFileSync(join(desktop, "mygo.json"), `${JSON.stringify(config, null, 2)}\n`);

const dist = join(build, "desktop-dist");
const release = join(dist, target.mygoReleaseDir);
const flags = ["build", "-platform", `${target.goos}/${target.goarch}`, "-o", dist];
if (isMac && skipDmg) flags.push("-skip-dmg");
if (isWindows && (skipInstaller || skipDmg)) flags.push("-skip-installer");
if (isMac && buildOptions.macSignIdentity) flags.push("-sign", buildOptions.macSignIdentity);
const mygoBuildEnv = { ...process.env };
if (publicKey && updaterPrivateKey) {
  mygoBuildEnv.MYGO_UPDATER_PRIVATE_KEY = updaterPrivateKey;
}
run("go", ["run", `github.com/egoist/mygo/cmd/mygo@${lock.mygo}`, ...flags], { cwd: desktop, env: mygoBuildEnv });
let appResources = release;
let desktopExe = join(release, isWindows ? `${brand.displayName}.exe` : brand.slug);
if (isMac) {
  const app = join(release, `${brand.displayName}.app`);
  const dmgPath = join(release, `${brand.slug}-${brand.version}-${target.arch}.dmg`);
  const macAudit = inspectMacosAppBundle({
    appPath: app,
    dmgPath: !skipDmg && existsSync(dmgPath) ? dmgPath : null,
    expectedBrand: brand,
    mode: buildOptions.mode,
    maxMinOs: "13.5",
  });
  for (const warning of macAudit.warnings) {
    console.warn(`[macos-audit] ${warning}`);
  }
  if (!macAudit.ok) {
    throw new Error(`macOS bundle verification failed:\n- ${macAudit.errors.join("\n- ")}`);
  }
  console.log(
    `Verified macOS bundle (${buildOptions.mode}): ${macAudit.binaries.length} Mach-O binaries, highest minos=${macAudit.distribution.highestMinOs ?? "unknown"}, stapled=${macAudit.distribution.appStapled}, spctl=${macAudit.distribution.appSpctlAccepted}`,
  );
  appResources = join(app, "Contents", "Resources");
  desktopExe = join(app, "Contents", "MacOS", brand.displayName);
}
if (isWindows) {
  const winEvidence = {
    schemaVersion: 1,
    mode: buildOptions.mode,
    hostPlatform: process.platform,
    targetArch: target.arch,
    version: brand.version,
    identifier: brand.identifier,
    installerInclude: "installer.entry.nsh",
    installerGuardIncluded: Boolean(windowsInstallerGuardSha256 && windowsInstallerEntrySha256),
    installerGuardSha256: windowsInstallerGuardSha256,
    installerEntrySha256: windowsInstallerEntrySha256,
  };
  writeFileSync(join(release, WINDOWS_BUILD_EVIDENCE_FILENAME), `${JSON.stringify(winEvidence, null, 2)}\n`);
  const installerPath = join(release, `${brand.slug}-setup-${brand.version}-${target.goarch}.exe`);
  if (!skipInstaller && !skipDmg && process.platform === "win32") {
    const winAudit = inspectWindowsReleaseArtifacts({
      targetDir: release,
      installerPath,
      expectedBrand: brand,
      mode: buildOptions.mode,
    });
    for (const warning of winAudit.warnings) {
      console.warn(`[windows-audit] ${warning}`);
    }
    if (!winAudit.ok) {
      throw new Error(`Windows release artifact verification failed:\n- ${winAudit.errors.join("\n- ")}`);
    }
    console.log(
      `Verified Windows artifacts (${buildOptions.mode}): installer=${winAudit.distribution?.installer?.authenticode?.status ?? "unknown"}, guard=${winAudit.distribution?.installerGuardVerified === true}`,
    );
  }
}
assertNoLeakedUserVisibleBrand(join(appResources, "server", "dist"));
const packagedPiRuntime = join(appResources, "runtime", "pi");
if (!existsSync(join(packagedPiRuntime, "system-prompt.md")) || !existsSync(join(packagedPiRuntime, "skills"))) {
  throw new Error(`Bundled XiaoTong Agent runtime prompt or skills missing under ${packagedPiRuntime}`);
}
assertNoLeakedRuntimeBrand(packagedPiRuntime);
const packagedNode = join(appResources, "node", "bin", target.nodeExe);
const packagedPiBin = join(appResources, "runtime", "pi", target.piBin);
const packagedHostBin = join(appResources, "plugin-host", target.pluginHostBin);
verifyExecutableBinaryHeader(desktopExe, target);
verifyExecutableBinaryHeader(packagedNode, target);
verifyExecutableBinaryHeader(packagedHostBin, target);
if (!existsSync(packagedPiBin) || !existsSync(join(appResources, "server", "dist", "bin.mjs"))) {
  throw new Error(`Packaged desktop entry points missing under ${appResources}`);
}
verifyPackedOpenArtifactsRuntime(join(appResources, "open-artifacts"));
if (hasImBridge) {
  const packagedBridge = join(appResources, "im-bridge");
  if (!existsSync(join(packagedBridge, "dist", "main.js")) || !existsSync(join(packagedBridge, "THIRD_PARTY_NOTICES"))) {
    throw new Error("The packaged IM bridge is missing its entry point or notices");
  }
}
function spawnPackaged(program, args, options) {
  if (isWindows && /\.cmd$/i.test(program)) {
    const comspec = options.env?.ComSpec || process.env.ComSpec || "cmd.exe";
    return spawnSync(comspec, ["/d", "/c", program, ...args], options);
  }
  return spawnSync(program, args, options);
}

if (isNativeHostTarget) {
  const serverVersionProbe = spawnSync(packagedNode, [join(appResources, "server", "dist", "bin.mjs"), "--version"], {
    encoding: "utf8",
  });
  if (serverVersionProbe.error) throw serverVersionProbe.error;
  if (serverVersionProbe.status !== 0) {
    throw new Error(`Packaged server --version failed: ${serverVersionProbe.stderr || serverVersionProbe.stdout}`);
  }
  const reportedServerVersion = serverVersionProbe.stdout.trim();
  if (!reportedServerVersion.includes(brand.version)) {
    throw new Error(`Packaged server --version returned "${reportedServerVersion}", expected "${brand.version}"`);
  }
  console.log(`Packaged server version verified: ${reportedServerVersion}`);
  run(packagedPiBin, ["--version"]);
  {
    const piSmoke = mkdtempSync(join(tmpdir(), "xtwork-pi-ext-smoke-"));
    try {
      const extPath = join(piSmoke, "smoke-extension.ts");
      writeFileSync(
        extPath,
        'import { Type } from "typebox";\nimport type { ExtensionAPI } from "@earendil-works/pi-coding-agent";\nexport default function (pi: ExtensionAPI) {\n  pi.registerTool({ name: "smoke_ping", label: "Smoke", description: "Smoke test", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) });\n}\n',
      );
      const probe = spawnPackaged(
        packagedPiBin,
        ["--mode", "rpc", "--no-session", "--extension", extPath],
        {
          cwd: piSmoke,
          env: {
            ...minimalSmokeEnv(piSmoke),
            PI_CODING_AGENT_DIR: join(piSmoke, "agent"),
            PI_SKIP_VERSION_CHECK: "1",
            PI_TELEMETRY: "0",
          },
          input: '{"id":"1","type":"get_state"}\n',
          encoding: "utf8",
          timeout: 15_000,
          killSignal: "SIGKILL",
        },
      );
      if (probe.error) throw probe.error;
      const line = probe.stdout.split("\n").find((entry) => entry.includes('"type":"response"'));
      if (probe.status !== 0 || !line) {
        throw new Error(
          `Packaged Pi RPC extension smoke failed (status=${probe.status}): ${probe.stderr || probe.stdout}`,
        );
      }
      console.log("Packaged Pi RPC extension loading verified");
    } finally {
      rmSync(piSmoke, { recursive: true, force: true });
    }
  }
  if (isWindows) {
    const { resolveBundledPiShellConfig, resolveWindowsGitBashPath } = await import("../runtime/gateway.ts");
    const gitBashPath = resolveWindowsGitBashPath({ platform: "win32", env: process.env });
    if (!gitBashPath) {
      console.log("Packaged Windows Git Bash smoke skipped (native Git Bash not installed)");
    } else {
      const { PI_T3_MCP_EXTENSION_SOURCE } = await import(
        pathToFileURL(join(t3, "packages", "provider-pi", "src", "server", "mcpExtensionSource.ts")).href
      );
      const gitBashSmoke = mkdtempSync(join(tmpdir(), "xtwork-git-bash-小瞳 空格-"));
      try {
        const agentDir = join(gitBashSmoke, "agent");
        mkdirSync(agentDir, { recursive: true });
        const shellConfig = resolveBundledPiShellConfig(join(appResources, "runtime", "pi"), "win32", {
          env: process.env,
        });
        writeFileSync(join(agentDir, "settings.json"), `${JSON.stringify(shellConfig, null, 2)}\n`);
        const extPath = join(gitBashSmoke, "pi-t3-mcp-extension.ts");
        writeFileSync(extPath, PI_T3_MCP_EXTENSION_SOURCE);
        const bundledNodeBin = join(appResources, "node", "bin");
        const baseSmokeEnv = minimalSmokeEnv(gitBashSmoke);
        const canaries = {
          XTWORK_MODEL_GATEWAY_TOKEN: "canary-gw-secret",
          XTWORK_MODEL_UPSTREAM_KEY_FILE: "canary-ukf-secret",
          T3_MCP_BEARER_TOKEN: "canary-t3t-secret",
          T3_MCP_URL: "http://127.0.0.1:0/canary-t3u-secret",
        };
        const smokeCommand =
          'echo ok && pwd && printf "utf8-ok" > "中文 文件.txt" && cat "中文 文件.txt" && printf "\n" && MSYS_NO_PATHCONV=1 cmd /c echo msys-ok && node -v && printf "PY=%s|GW=%s|T3T=%s|T3U=%s|UKF=%s|END\n" "${PYTHONUTF8:-}" "${XTWORK_MODEL_GATEWAY_TOKEN:-}" "${T3_MCP_BEARER_TOKEN:-}" "${T3_MCP_URL:-}" "${XTWORK_MODEL_UPSTREAM_KEY_FILE:-}"';
        const bashProbe = spawnPackaged(
          packagedPiBin,
          ["--mode", "rpc", "--no-session", "--extension", extPath],
          {
            cwd: gitBashSmoke,
            env: {
              ...baseSmokeEnv,
              ...(process.env.ProgramFiles ? { ProgramFiles: process.env.ProgramFiles } : {}),
              ...(process.env["ProgramFiles(x86)"]
                ? { "ProgramFiles(x86)": process.env["ProgramFiles(x86)"] }
                : {}),
              ...(process.env.LocalAppData ? { LocalAppData: process.env.LocalAppData } : {}),
              PI_CODING_AGENT_DIR: agentDir,
              PI_SKIP_VERSION_CHECK: "1",
              PI_TELEMETRY: "0",
              XTWORK_BUNDLED_NODE_BIN: bundledNodeBin,
              XTWORK_WINDOWS_BASH_PATH: gitBashPath,
              ...canaries,
            },
            input: `${JSON.stringify({ id: "win-bash-smoke", type: "bash", command: smokeCommand })}\n`,
            encoding: "utf8",
            timeout: 20_000,
            killSignal: "SIGKILL",
            windowsHide: true,
          },
        );
        if (bashProbe.error) throw bashProbe.error;
        const responses = (bashProbe.stdout ?? "")
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          });
        const bashResponse = responses.find(
          (entry) => entry?.type === "response" && entry?.id === "win-bash-smoke",
        );
        const out = typeof bashResponse?.data?.output === "string" ? bashResponse.data.output : "";
        const lines = out.split(/\r?\n/).map((line) => line.trim());
        const leakedCanary = Object.values(canaries).find((value) => out.includes(value));
        if (
          bashProbe.status !== 0 ||
          bashResponse?.success !== true ||
          bashResponse?.data?.exitCode !== 0 ||
          !lines.includes("ok") ||
          !lines.includes("utf8-ok") ||
          !lines.includes("msys-ok") ||
          !lines.includes(`v${lock.node}`) ||
          !lines.includes("PY=1|GW=|T3T=|T3U=|UKF=|END") ||
          leakedCanary !== undefined
        ) {
          throw new Error(
            `Packaged Windows Git Bash smoke failed (status=${bashProbe.status}, leaked=${leakedCanary ?? "none"}): ${bashProbe.stderr || bashProbe.stdout}`,
          );
        }
        console.log(`Packaged Windows native Git Bash smoke verified via Pi RPC extension (${gitBashPath})`);
      } finally {
        rmSync(gitBashSmoke, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }
  {
    const nodeSmoke = mkdtempSync(join(tmpdir(), "xtwork-node-smoke-"));
    try {
      for (const tool of [target.npmExe, target.npxExe]) {
        const toolPath = join(appResources, "node", "bin", tool);
        const probe = spawnPackaged(toolPath, ["--version"], {
          cwd: nodeSmoke,
          env: minimalSmokeEnv(nodeSmoke),
          encoding: "utf8",
          timeout: 15_000,
          killSignal: "SIGKILL",
        });
        if (probe.error) throw probe.error;
        const version = probe.stdout.trim();
        if (probe.status !== 0 || !/^\d+\.\d+\.\d+/.test(version)) {
          throw new Error(
            `Bundled ${tool} failed under minimal PATH (status=${probe.status}): ${probe.stderr || probe.stdout}`,
          );
        }
        console.log(`Packaged bundled ${tool} ${version} verified under minimal PATH`);
      }
    } finally {
      rmSync(nodeSmoke, { recursive: true, force: true });
    }
  }

  {
    const pluginSmoke = mkdtempSync(join(tmpdir(), "xtwork-plugin-smoke-"));
    try {
      const hostProbe = spawnSync(
        packagedHostBin,
        ["serve", "--plugins-dir", join(appResources, "plugins"), "--data-dir", pluginSmoke],
        {
          input: '{"jsonrpc":"2.0","id":1,"method":"plugins.list","params":{}}\n',
          encoding: "utf8",
          timeout: 15_000,
          killSignal: "SIGKILL",
        },
      );
      if (hostProbe.error) throw hostProbe.error;
      const responseLine = hostProbe.stdout.trim().split("\n").find((line) => line.startsWith("{"));
      if (hostProbe.status !== 0 || !responseLine) {
        throw new Error(
          `Packaged xtwork-plugin-host failed (status=${hostProbe.status}): ${hostProbe.stderr || hostProbe.stdout}`,
        );
      }
      const parsed = JSON.parse(responseLine);
      const pluginIds = Array.isArray(parsed.result)
        ? parsed.result.map((entry) => entry?.pluginId)
        : [];
      for (const requiredId of ["todo", "calendar", "obsidian"]) {
        if (!pluginIds.includes(requiredId)) {
          throw new Error(`Packaged xtwork-plugin-host did not load built-in plugin '${requiredId}': ${responseLine}`);
        }
      }
      console.log(`Packaged xtwork-plugin-host verified built-in plugins: ${pluginIds.join(", ")}`);
    } finally {
      rmSync(pluginSmoke, { recursive: true, force: true });
    }
  }

  if (hasImBridge) {
    const packagedBridge = join(appResources, "im-bridge");
    const entry = join(packagedBridge, "dist", "main.js");
    const scratch = mkdtempSync(join(tmpdir(), "xtwork-im-smoke-"));
    try {
      const probe = spawnSync(packagedNode, [entry], {
        cwd: scratch,
        env: {
          ...minimalSmokeEnv(scratch),
          XTWORK_IM_DATA_DIR: join(scratch, "im"),
          XTWORK_COMPANION_DIR: join(scratch, "companion"),
          XTWORK_IM_PROTOCOL_VERSION: "1",
        },
        input: [
          { id: 1, method: "bridge.hello", params: { protocolVersion: 1 } },
          { id: 2, method: "bridge.shutdown", params: {} },
        ].map((frame) => JSON.stringify(frame)).join("\n") + "\n",
        encoding: "utf8",
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
      if (probe.error) throw probe.error;
      const replies = probe.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map(JSON.parse);
      const hello = replies.find((reply) => reply.id === 1);
      const shutdown = replies.find((reply) => reply.id === 2);
      const platforms = Array.isArray(hello?.result?.platforms) ? hello.result.platforms : [];
      if (
        probe.status !== 0 ||
        Number(hello?.result?.protocolVersion) !== 1 ||
        !["feishu", "wecom", "wechat"].every((platform) => platforms.includes(platform)) ||
        !shutdown ||
        shutdown.error
      ) {
        throw new Error("The packaged IM bridge failed its bundled Node handshake or shutdown");
      }
      console.log(`Packaged IM bridge hello/shutdown passed (${platforms.join(", ")})`);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
} else {
  console.log(
    `Cross-target ${target.mygoReleaseDir} binary headers, brand checks, and layout verified; native execution smoke tests run on ${target.platform}-${target.arch}`,
  );
}


if (buildOptions.stageDir) {
  const staged = stageReleaseBundle({
    distDir: dist,
    stageDir: buildOptions.stageDir,
    brand,
    repoRoot: root,
    targets: [target.mygoReleaseDir],
    mode: buildOptions.mode,
    publicKeyBase64: publicKey,
    manualUpdateOnly: buildOptions.manualUpdateOnly,
    requireAllPublicInstallers: buildOptions.release,
  });
  if (!staged.ok) {
    throw new Error(`Staging release bundle failed:\n- ${staged.errors.join("\n- ")}`);
  }
  console.log(`Staged ${buildOptions.mode} artifacts to ${buildOptions.stageDir}`);
}

if (upload) {
  if (isWindows && process.platform !== "win32") {
    if (!buildOptions.allowUnsignedWindowsCrossUpload) {
      throw new Error(
        "Refusing to upload Windows update artifacts from a non-Windows host without live Authenticode verification (pass --allow-unsigned-windows-cross-upload to override)",
      );
    }
    console.warn(
      "[desktop-build] WARNING: Uploading Windows update artifacts from a non-Windows host without live Authenticode verification (--allow-unsigned-windows-cross-upload)",
    );
  }
  const uploadPlan = buildSingleTargetR2UploadPlan({
    releaseDir: release,
    target,
    brand,
    publicKeyBase64: publicKey,
  });
  if (!uploadPlan.ok) {
    throw new Error(`Signed update verification failed:\n- ${uploadPlan.errors.join("\n- ")}`);
  }
  await executeR2UploadPlan(uploadPlan, {
    bucket: process.env.R2_BUCKET,
    accountId: process.env.R2_ACCOUNT_ID,
    accessKeyId: process.env.R2_ACCESS_KEY_ID,
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    allowRepublish: buildOptions.allowRepublish,
  });
}
