import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism } from "node:os";
import { extname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";
import { assertNoLeakedClientStaticBrand } from "./brandCatalog.mjs";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const GZIP_ASSET_EXTENSIONS = new Set([".js", ".mjs", ".css", ".json", ".svg", ".txt", ".xml"]);
const BROTLI_ASSET_EXTENSIONS = new Set([".wasm", ".otf", ".ttf", ".glb", ".bcmap", ".pfb"]);
const MIN_PRECOMPRESS_BYTES = 1024;
const PRECOMPRESS_SAVINGS_RATIO = 0.95;

const NON_RUNTIME_FILE_PATTERNS = [
  /\.d\.[cm]?ts$/i,
  /\.map$/i,
  /\.tsbuildinfo$/i,
  /^readme(?:\.[^/]+)?$/i,
  /^changelog(?:\.[^/]+)?$/i,
  /^history(?:\.[^/]+)?$/i,
  /^contributing(?:\.[^/]+)?$/i,
  /^security(?:\.[^/]+)?$/i,
];

const PI_RUNTIME_EXTERNAL_SEEDS = [
  "@silvia-odwyer/photon-node",
  "typebox",
  "undici",
  "jiti",
  "quickjs-wasi",
  "bufferutil",
  "utf-8-validate",
];

const PI_CODING_AGENT_PACKAGE = "@earendil-works/pi-coding-agent";

const DESKTOP_TARGETS = {
  "darwin-arm64": {
    platform: "darwin",
    arch: "arm64",
    goos: "darwin",
    goarch: "arm64",
    nodePlatform: "darwin",
    nodeArch: "arm64",
    archiveExt: "tar.xz",
    sha256Key: "nodeMacArm64Sha256",
    mygoReleaseDir: "darwin-arm64",
    nodeExe: "node",
    npmExe: "npm",
    npxExe: "npx",
    piBin: "pi",
    pluginHostBin: "xtwork-plugin-host",
  },
  "win32-x64": {
    platform: "win32",
    arch: "x64",
    goos: "windows",
    goarch: "amd64",
    nodePlatform: "win",
    nodeArch: "x64",
    archiveExt: "zip",
    sha256Key: "nodeWinX64Sha256",
    mygoReleaseDir: "windows-amd64",
    nodeExe: "node.exe",
    npmExe: "npm.cmd",
    npxExe: "npx.cmd",
    piBin: "pi.cmd",
    pluginHostBin: "xtwork-plugin-host.exe",
  },
  "linux-x64": {
    platform: "linux",
    arch: "x64",
    goos: "linux",
    goarch: "amd64",
    nodePlatform: "linux",
    nodeArch: "x64",
    archiveExt: "tar.xz",
    sha256Key: "nodeLinuxX64Sha256",
    mygoReleaseDir: "linux-amd64",
    nodeExe: "node",
    npmExe: "npm",
    npxExe: "npx",
    piBin: "pi",
    pluginHostBin: "xtwork-plugin-host",
  },
  "linux-arm64": {
    platform: "linux",
    arch: "arm64",
    goos: "linux",
    goarch: "arm64",
    nodePlatform: "linux",
    nodeArch: "arm64",
    archiveExt: "tar.xz",
    sha256Key: "nodeLinuxArm64Sha256",
    mygoReleaseDir: "linux-arm64",
    nodeExe: "node",
    npmExe: "npm",
    npxExe: "npx",
    piBin: "pi",
    pluginHostBin: "xtwork-plugin-host",
  },
};

export function resolveDesktopTarget(platform, arch) {
  const key = `${platform}-${arch}`;
  const target = DESKTOP_TARGETS[key];
  if (!target) {
    throw new Error(
      `Unsupported desktop build platform ${key}; supported: ${Object.keys(DESKTOP_TARGETS).join(", ")}`,
    );
  }
  return target;
}

export function parseDesktopTargetArg(argv, hostPlatform, hostArch) {
  let raw = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target") {
      raw = argv[i + 1] ?? "";
      i += 1;
    } else if (arg.startsWith("--target=")) {
      raw = arg.slice("--target=".length);
    }
  }
  if (raw === null) {
    return resolveDesktopTarget(hostPlatform, hostArch);
  }
  const normalized = raw.trim().toLowerCase().replaceAll("/", "-");
  const parts = normalized.split("-");
  if (parts.length !== 2) {
    throw new Error(
      `Invalid --target "${raw}"; expected <platform>-<arch> such as ${Object.keys(DESKTOP_TARGETS).join(", ")}`,
    );
  }
  const platformAlias = { windows: "win32", win: "win32", macos: "darwin" };
  const archAlias = { amd64: "x64", x86_64: "x64", aarch64: "arm64" };
  const platform = platformAlias[parts[0]] ?? parts[0];
  const arch = archAlias[parts[1]] ?? parts[1];
  return resolveDesktopTarget(platform, arch);
}

export function verifyExecutableBinaryHeader(filePath, target) {
  const buf = readFileSync(filePath);
  if (target.goos === "linux") {
    if (buf.byteLength < 20 || buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
      throw new Error(`Expected ELF binary at ${filePath}`);
    }
    if (buf[4] !== 2 || buf[5] !== 1) {
      throw new Error(`Expected 64-bit little-endian ELF at ${filePath}`);
    }
    const machine = buf.readUInt16LE(18);
    const expectedMachine = target.goarch === "arm64" ? 183 : 62;
    if (machine !== expectedMachine) {
      throw new Error(`Expected ELF machine ${expectedMachine} for ${target.mygoReleaseDir} at ${filePath}, got ${machine}`);
    }
    return;
  }
  if (target.goos === "windows") {
    if (buf.byteLength < 64 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
      throw new Error(`Expected PE executable (MZ header) at ${filePath}`);
    }
    const peOffset = buf.readUInt32LE(60);
    if (
      peOffset + 6 > buf.byteLength ||
      buf[peOffset] !== 0x50 ||
      buf[peOffset + 1] !== 0x45 ||
      buf[peOffset + 2] !== 0 ||
      buf[peOffset + 3] !== 0
    ) {
      throw new Error(`Expected valid PE signature at ${filePath}`);
    }
    const machine = buf.readUInt16LE(peOffset + 4);
    const expectedMachine = target.goarch === "arm64" ? 0xaa64 : 0x8664;
    if (machine !== expectedMachine) {
      throw new Error(`Expected PE machine 0x${expectedMachine.toString(16)} for ${target.mygoReleaseDir} at ${filePath}, got 0x${machine.toString(16)}`);
    }
    return;
  }
  if (target.goos === "darwin") {
    if (buf.byteLength < 8) {
      throw new Error(`Expected Mach-O executable at ${filePath}`);
    }
    const magic = buf.readUInt32BE(0);
    const isMachO64LE = magic === 0xcffaedfe;
    const isFatMachO = magic === 0xcafebabe || magic === 0xbebafeca;
    if (!isMachO64LE && !isFatMachO) {
      throw new Error(`Expected Mach-O header at ${filePath}, got 0x${magic.toString(16)}`);
    }
    if (isMachO64LE) {
      const cpuType = buf.readUInt32LE(4);
      const expectedCpu = target.goarch === "arm64" ? 0x0100000c : 0x01000007;
      if (cpuType !== expectedCpu) {
        throw new Error(`Expected Mach-O cpuType 0x${expectedCpu.toString(16)} at ${filePath}, got 0x${cpuType.toString(16)}`);
      }
    }
  }
}

export function stageWindowsNodeDistribution(extractedReleaseDir, nodeDir) {
  const binDir = join(nodeDir, "bin");
  const libNodeModulesDir = join(nodeDir, "lib", "node_modules");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(libNodeModulesDir, { recursive: true });
  cpSync(join(extractedReleaseDir, "node.exe"), join(binDir, "node.exe"));
  cpSync(join(extractedReleaseDir, "node_modules", "npm"), join(libNodeModulesDir, "npm"), {
    recursive: true,
  });
  if (existsSync(join(extractedReleaseDir, "LICENSE"))) {
    cpSync(join(extractedReleaseDir, "LICENSE"), join(nodeDir, "LICENSE"));
  }
  for (const [name, script] of [
    ["npm.cmd", "npm-cli.js"],
    ["npx.cmd", "npx-cli.js"],
  ]) {
    writeFileSync(
      join(binDir, name),
      `@echo off\r\nsetlocal\r\nset "BIN_DIR=%~dp0"\r\nset "PATH=%PATH%;%BIN_DIR%"\r\n"%BIN_DIR%node.exe" "%BIN_DIR%..\\lib\\node_modules\\npm\\bin\\${script}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
    );
  }
  stripNpmPackageDocs(join(libNodeModulesDir, "npm"));
}

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function listTopLevelPackages(nodeModulesDir) {
  if (!existsSync(nodeModulesDir)) return [];
  const packages = [];
  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    if (entry.name.startsWith("@")) {
      const scopeDir = join(nodeModulesDir, entry.name);
      if (!lstatSync(scopeDir).isDirectory()) continue;
      for (const scoped of readdirSync(scopeDir, { withFileTypes: true })) {
        if (scoped.name.startsWith(".")) continue;
        packages.push(`${entry.name}/${scoped.name}`);
      }
    } else {
      packages.push(entry.name);
    }
  }
  return packages;
}

function collectDeclaredDeps(pkgDir) {
  const deps = new Set();
  const stack = [pkgDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const manifest = readJsonIfExists(join(current, "package.json"));
    if (manifest) {
      for (const group of [
        manifest.dependencies,
        manifest.optionalDependencies,
        manifest.peerDependencies,
      ]) {
        if (!group || typeof group !== "object") continue;
        for (const name of Object.keys(group)) deps.add(name);
      }
    }
    const nested = join(current, "node_modules");
    if (existsSync(nested) && lstatSync(nested).isDirectory()) {
      for (const nestedPkg of listTopLevelPackages(nested)) {
        const nestedDir = join(nested, ...nestedPkg.split("/"));
        if (existsSync(nestedDir) && lstatSync(nestedDir).isDirectory()) {
          stack.push(nestedDir);
        }
      }
    }
  }
  return deps;
}

function removeMatchingFiles(rootDir, shouldRemoveFile, shouldRemoveDir) {
  if (!existsSync(rootDir)) return;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = join(current, entry.name);
      if (entry.isDirectory()) {
        if (shouldRemoveDir && shouldRemoveDir(entry.name, fullPath)) {
          rmSync(fullPath, { recursive: true, force: true });
        } else {
          stack.push(fullPath);
        }
      } else if (entry.isFile() && shouldRemoveFile(entry.name, fullPath)) {
        rmSync(fullPath, { force: true });
      }
    }
  }
}

export function stripNpmPackageDocs(npmDir) {
  if (!existsSync(npmDir)) return;
  for (const dirName of ["docs", "man", "changelogs"]) {
    rmSync(join(npmDir, dirName), { recursive: true, force: true });
  }
  removeMatchingFiles(
    npmDir,
    (name) => /\.md$/i.test(name) && !/^(?:license|licence|notice)/i.test(name),
    (name) => name === "docs" || name === "man",
  );
}

export async function pruneServerNodeModules(serverDir, { platform, arch, t3Root }) {
  const nodeModulesDir = join(serverDir, "node_modules");
  if (!existsSync(nodeModulesDir)) return;

  const helperModule = await import(
    pathToFileURL(join(t3Root, "scripts", "lib", "cli-external-packages.ts")).href
  );
  const { isRuntimeExternalCliDependency, selectCliRuntimeExternalDependencies } = helperModule;

  const serverPkg =
    readJsonIfExists(join(serverDir, "package.json")) ??
    readJsonIfExists(join(t3Root, "apps", "server", "package.json")) ??
    {};

  const installed = new Set(listTopLevelPackages(nodeModulesDir));
  const kept = new Set();
  const queue = [
    ...Object.keys(selectCliRuntimeExternalDependencies(serverPkg.dependencies ?? {})),
    ...[...installed].filter((name) => isRuntimeExternalCliDependency(name)),
  ];

  while (queue.length > 0) {
    const name = queue.shift();
    if (kept.has(name) || !installed.has(name)) continue;
    kept.add(name);
    const pkgDir = join(nodeModulesDir, ...name.split("/"));
    for (const dep of collectDeclaredDeps(pkgDir)) {
      if (!kept.has(dep) && installed.has(dep)) queue.push(dep);
    }
  }

  for (const name of installed) {
    if (!kept.has(name)) {
      rmSync(join(nodeModulesDir, ...name.split("/")), { recursive: true, force: true });
    }
  }

  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    const fullPath = join(nodeModulesDir, entry.name);
    if (entry.name.startsWith(".")) {
      rmSync(fullPath, { recursive: true, force: true });
    } else if (entry.name.startsWith("@") && entry.isDirectory()) {
      if (readdirSync(fullPath).length === 0) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    }
  }

  const platformKey = `${platform}-${arch}`;
  for (const prebuildOwner of ["node-pty", "bufferutil", "utf-8-validate"]) {
    const prebuildsDir = join(nodeModulesDir, prebuildOwner, "prebuilds");
    if (existsSync(prebuildsDir)) {
      for (const entry of readdirSync(prebuildsDir, { withFileTypes: true })) {
        if (entry.name !== platformKey) {
          rmSync(join(prebuildsDir, entry.name), { recursive: true, force: true });
        }
      }
    }
  }

  if (arch !== "ia32") {
    for (const name of listTopLevelPackages(nodeModulesDir)) {
      if (/(?:^|-)ia32(?:-|$)/.test(name)) {
        rmSync(join(nodeModulesDir, ...name.split("/")), { recursive: true, force: true });
      }
    }
  }

  for (const relPath of [
    join("@cursor", "sdk", "dist", "bundled"),
    join("@cursor", "sdk", "dist", "esm"),
    join("playwright-core", "lib", "vite"),
    join("playwright-core", "types"),
    join("zod", "src"),
  ]) {
    rmSync(join(nodeModulesDir, relPath), { recursive: true, force: true });
  }

  removeMatchingFiles(
    nodeModulesDir,
    (name) => NON_RUNTIME_FILE_PATTERNS.some((pattern) => pattern.test(name)),
    (name) => name === ".bin",
  );
}

export async function precompressStaticClient(
  clientDir,
  { brotliQuality = 10, concurrency = Math.max(2, Math.min(8, availableParallelism())) } = {},
) {
  if (!existsSync(clientDir)) {
    return { rawBytes: 0, outputBytes: 0, compressedFiles: 0 };
  }

  assertNoLeakedClientStaticBrand(clientDir);

  const files = [];
  for (const entry of readdirSync(clientDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const fullPath = join(entry.parentPath, entry.name);
    const relPath = relative(clientDir, fullPath).replaceAll("\\", "/");
    if (relPath.endsWith(".map")) {
      rmSync(fullPath, { force: true });
      continue;
    }
    if (relPath.endsWith(".gz") || relPath.endsWith(".br")) continue;
    files.push({ fullPath, relPath, ext: extname(relPath).toLowerCase() });
  }

  let rawBytes = 0;
  let outputBytes = 0;
  let compressedFiles = 0;
  let cursor = 0;

  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (cursor < files.length) {
        const item = files[cursor++];
        const raw = readFileSync(item.fullPath);
        rawBytes += raw.byteLength;
        if (
          item.relPath === "index.html" ||
          item.relPath.startsWith(".vite/") ||
          raw.byteLength < MIN_PRECOMPRESS_BYTES
        ) {
          outputBytes += raw.byteLength;
          continue;
        }
        let encoded = null;
        let suffix = null;
        if (GZIP_ASSET_EXTENSIONS.has(item.ext)) {
          encoded = await gzipAsync(raw, { level: 9 });
          suffix = ".gz";
        } else if (BROTLI_ASSET_EXTENSIONS.has(item.ext)) {
          encoded = await brotliAsync(raw, {
            params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brotliQuality },
          });
          suffix = ".br";
        }
        if (encoded && suffix && encoded.byteLength <= raw.byteLength * PRECOMPRESS_SAVINGS_RATIO) {
          writeFileSync(`${item.fullPath}${suffix}`, encoded);
          rmSync(item.fullPath, { force: true });
          outputBytes += encoded.byteLength;
          compressedFiles += 1;
        } else {
          outputBytes += raw.byteLength;
        }
      }
    }),
  );

  return { rawBytes, outputBytes, compressedFiles };
}

export function pruneBundledPiRuntime(piDir) {
  const nodeModulesDir = join(piDir, "node_modules");
  if (!existsSync(nodeModulesDir)) return;

  rmSync(join(piDir, "package-lock.json"), { force: true });

  const installed = new Set(listTopLevelPackages(nodeModulesDir));
  const kept = new Set();
  const queue = [...PI_RUNTIME_EXTERNAL_SEEDS];

  while (queue.length > 0) {
    const name = queue.shift();
    if (kept.has(name) || !installed.has(name)) continue;
    kept.add(name);
    const pkgDir = join(nodeModulesDir, ...name.split("/"));
    for (const dep of collectDeclaredDeps(pkgDir)) {
      if (!kept.has(dep) && installed.has(dep)) queue.push(dep);
    }
  }
  kept.add(PI_CODING_AGENT_PACKAGE);

  for (const name of installed) {
    if (!kept.has(name)) {
      rmSync(join(nodeModulesDir, ...name.split("/")), { recursive: true, force: true });
    }
  }

  for (const entry of readdirSync(nodeModulesDir, { withFileTypes: true })) {
    const fullPath = join(nodeModulesDir, entry.name);
    if (entry.name.startsWith(".")) {
      rmSync(fullPath, { recursive: true, force: true });
    } else if (entry.name.startsWith("@") && entry.isDirectory()) {
      if (readdirSync(fullPath).length === 0) {
        rmSync(fullPath, { recursive: true, force: true });
      }
    }
  }

  const piAgentDir = join(nodeModulesDir, ...PI_CODING_AGENT_PACKAGE.split("/"));
  if (existsSync(piAgentDir)) {
    const allowedTopLevel = new Set(["package.json", "dist"]);
    for (const entry of readdirSync(piAgentDir, { withFileTypes: true })) {
      if (allowedTopLevel.has(entry.name) || /^(?:license|licence|notice)/i.test(entry.name)) {
        continue;
      }
      rmSync(join(piAgentDir, entry.name), { recursive: true, force: true });
    }
    const distDir = join(piAgentDir, "dist");
    if (existsSync(distDir)) {
      for (const entry of readdirSync(distDir, { withFileTypes: true })) {
        if (entry.name === "bundle" || entry.name === "core" || entry.name === "modes") {
          continue;
        }
        rmSync(join(distDir, entry.name), { recursive: true, force: true });
      }
      const coreDir = join(distDir, "core");
      if (existsSync(coreDir)) {
        for (const entry of readdirSync(coreDir, { withFileTypes: true })) {
          if (entry.name !== "export-html") {
            rmSync(join(coreDir, entry.name), { recursive: true, force: true });
          }
        }
      }
      const modesDir = join(distDir, "modes");
      if (existsSync(modesDir)) {
        for (const entry of readdirSync(modesDir, { withFileTypes: true })) {
          if (entry.name !== "interactive") {
            rmSync(join(modesDir, entry.name), { recursive: true, force: true });
          }
        }
      }
      const interactiveDir = join(modesDir, "interactive");
      if (existsSync(interactiveDir)) {
        for (const entry of readdirSync(interactiveDir, { withFileTypes: true })) {
          if (entry.name !== "theme" && entry.name !== "assets") {
            rmSync(join(interactiveDir, entry.name), { recursive: true, force: true });
          }
        }
      }
    }
  }

  removeMatchingFiles(
    nodeModulesDir,
    (name) =>
      NON_RUNTIME_FILE_PATTERNS.some((pattern) => pattern.test(name)) || /\.ts$/i.test(name),
    (name) => name === ".bin",
  );
}

export async function bundleImBridge(imStagingDir, imDestDir, { t3Root }) {
  const packModule = await import(
    pathToFileURL(join(t3Root, "node_modules", "vite-plus", "dist", "pack.js")).href
  );
  rmSync(imDestDir, { recursive: true, force: true });
  mkdirSync(imDestDir, { recursive: true });
  await packModule.build({
    cwd: imStagingDir,
    entry: { main: join(imStagingDir, "src", "main.ts") },
    outDir: join(imDestDir, "dist"),
    format: "esm",
    platform: "node",
    target: "node22",
    clean: true,
    dts: false,
    sourcemap: false,
    minify: true,
    shims: true,
    logLevel: "warn",
    deps: {
      alwaysBundle: [/.*/],
      neverBundle: [/^node:/],
      onlyBundle: false,
    },
    outputOptions: {
      entryFileNames: "[name].js",
      chunkFileNames: "chunks/[name]-[hash].js",
    },
  });
  writeFileSync(
    join(imDestDir, "package.json"),
    `${JSON.stringify({ name: "xtwork-im-bridge", private: true, type: "module" }, null, 2)}\n`,
  );
  cpSync(join(imStagingDir, "THIRD_PARTY_NOTICES"), join(imDestDir, "THIRD_PARTY_NOTICES"));
}

export const OPEN_ARTIFACTS_PACKAGED_TYPES = [
  "docs",
  "slides",
  "sheets",
  "data",
  "whiteboard",
  "design",
  "design-system",
  "page",
  "motion",
];

export function isOpenArtifactsKitInstalled(repoRoot) {
  const kitDir = join(repoRoot, "open-artifacts-kit");
  const manifest = readJsonIfExists(join(kitDir, "package.json"));
  if (!manifest || typeof manifest.dependencies !== "object" || manifest.dependencies === null) {
    return false;
  }
  const deps = manifest.dependencies;
  const esbuildDir = join(kitDir, "node_modules", "esbuild");
  const harnessKitManifest = readJsonIfExists(
    join(kitDir, "node_modules", "@openartifactsai", "harness-kit", "package.json"),
  );
  const cliManifest = readJsonIfExists(
    join(kitDir, "node_modules", "@openartifactsai", "cli", "package.json"),
  );
  if (!existsSync(esbuildDir)) return false;
  if (!harnessKitManifest || harnessKitManifest.version !== deps["@openartifactsai/harness-kit"]) {
    return false;
  }
  if (!cliManifest || cliManifest.version !== deps["@openartifactsai/cli"]) {
    return false;
  }
  return true;
}

export function verifyPackedOpenArtifactsRuntime(runtimeDir) {
  if (!existsSync(runtimeDir)) {
    throw new Error(`Packed Open Artifacts runtime directory is missing: ${runtimeDir}`);
  }
  const daemonEntry = join(runtimeDir, "vendor", "open-artifacts.mjs");
  if (!existsSync(daemonEntry)) {
    throw new Error(`Packed Open Artifacts daemon entry is missing: ${daemonEntry}`);
  }
  const runtimeMetaPath = join(runtimeDir, "vendor", "runtime.json");
  const runtimeMeta = readJsonIfExists(runtimeMetaPath);
  if (!runtimeMeta || runtimeMeta.packed !== true || typeof runtimeMeta.version !== "string" || runtimeMeta.version.length === 0) {
    throw new Error(`Packed Open Artifacts runtime metadata is invalid or missing: ${runtimeMetaPath}`);
  }
  const missingTypes = [];
  for (const type of OPEN_ARTIFACTS_PACKAGED_TYPES) {
    const manifestPath = join(runtimeDir, "vendor", "artifact-types", type, "artifact-type.json");
    if (!existsSync(manifestPath)) {
      missingTypes.push(type);
    }
  }
  if (missingTypes.length > 0) {
    throw new Error(
      `Packed Open Artifacts runtime at ${runtimeDir} is missing artifact types: ${missingTypes.join(", ")}`,
    );
  }
  return {
    runtimeDir,
    version: runtimeMeta.version,
    types: [...OPEN_ARTIFACTS_PACKAGED_TYPES],
  };
}

export function resolveOpenArtifactsRuntimeSourceDir(repoRoot, runtimeSourceDir) {
  const candidates = [
    runtimeSourceDir,
    process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR,
    join(repoRoot, "open-artifacts-kit", "node_modules", "@openartifactsai", "cli"),
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate !== "" && existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function stageOpenArtifactsRuntime({
  repoRoot,
  resourcesDir,
  runtimeSourceDir,
  packRuntimeFn,
}) {
  mkdirSync(resourcesDir, { recursive: true });
  for (const file of ["LICENSE.open-artifacts", "NOTICE.open-artifacts"]) {
    cpSync(join(repoRoot, file), join(resourcesDir, file));
  }
  const runtimeDir = join(resourcesDir, "open-artifacts");
  const sourceDir = resolveOpenArtifactsRuntimeSourceDir(repoRoot, runtimeSourceDir);
  if (sourceDir === null) {
    throw new Error(
      `Open Artifacts runtime source directory not found; run npm ci in open-artifacts-kit so @openartifactsai/cli is installed`,
    );
  }
  if (typeof packRuntimeFn !== "function") {
    throw new Error(
      `Open Artifacts packRuntime function is unavailable; rebuild open-artifacts-kit before packaging`,
    );
  }
  const packed = packRuntimeFn({
    from: sourceDir,
    to: runtimeDir,
    types: OPEN_ARTIFACTS_PACKAGED_TYPES,
  });
  verifyPackedOpenArtifactsRuntime(runtimeDir);
  return { packed: true, runtimeDir, report: packed };
}

export function assertWindowsGitBashRpcSmokeResponse(
  response,
  { expectedNodeVersion, canaries },
) {
  const out = typeof response?.data?.output === "string" ? response.data.output : "";
  const lines = out.split(/\r?\n/).map((line) => line.trim());
  const leakedCanary = Object.values(canaries).find((value) => out.includes(value));
  if (
    response?.success !== true ||
    response?.data?.exitCode !== 0 ||
    !lines.includes("ok") ||
    !lines.includes("utf8-ok") ||
    !lines.includes("msys-ok") ||
    !lines.includes(`v${expectedNodeVersion}`) ||
    !lines.includes("PY=1|GW=|T3T=|T3U=|UKF=|END") ||
    leakedCanary !== undefined
  ) {
    throw new Error(
      `Packaged Windows Git Bash smoke failed (success=${String(response?.success)}, exitCode=${String(response?.data?.exitCode)}, leaked=${leakedCanary ?? "none"}): ${JSON.stringify(response)}`,
    );
  }
}

export function runPiRpcRequest({
  program,
  args,
  request,
  cwd,
  env,
  timeoutMs = 20_000,
  isWindows = process.platform === "win32",
  gracefulExitTimeoutMs = 5_000,
  validateResponse,
}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const useCmdWrapper = isWindows && /\.cmd$/i.test(program);
    const spawnCmd = useCmdWrapper
      ? env?.ComSpec || process.env.ComSpec || "cmd.exe"
      : program;
    const spawnArgs = useCmdWrapper ? ["/d", "/c", program, ...args] : [...args];
    const child = spawn(spawnCmd, spawnArgs, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let matchedResponse = null;
    let stdinClosed = false;
    let settled = false;
    let exitTimer = null;

    const cleanup = () => {
      clearTimeout(overallTimer);
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
    };

    const killChild = () => {
      try {
        if (isWindows && child.pid) {
          const sysRoot = env?.SystemRoot || process.env.SystemRoot || "C:\\Windows";
          spawn(`${sysRoot}\\System32\\taskkill.exe`, ["/F", "/T", "/PID", String(child.pid)], {
            stdio: "ignore",
            windowsHide: true,
          }).once("error", () => {});
        } else {
          child.kill("SIGKILL");
        }
      } catch {}
    };

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      killChild();
      rejectPromise(error);
    };

    const overallTimer = setTimeout(() => {
      finishReject(
        new Error(
          `Pi RPC request "${String(request?.id ?? "")}" timed out after ${timeoutMs}ms (stdout=${stdout.trim()}, stderr=${stderr.trim()})`,
        ),
      );
    }, timeoutMs);

    const closeStdinAfterResponse = () => {
      if (stdinClosed) return;
      stdinClosed = true;
      try {
        child.stdin.end();
      } catch {}
      exitTimer = setTimeout(() => {
        killChild();
      }, gracefulExitTimeoutMs);
    };

    const inspectLine = (rawLine) => {
      if (settled || matchedResponse !== null) return;
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (parsed?.type === "response" && parsed?.id === request?.id) {
        matchedResponse = parsed;
        if (typeof validateResponse === "function") {
          try {
            validateResponse(parsed);
          } catch (error) {
            finishReject(error);
            return;
          }
        }
        closeStdinAfterResponse();
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      lineBuffer += chunk;
      const parts = lineBuffer.split(/\r?\n/);
      lineBuffer = parts.pop() ?? "";
      for (const part of parts) {
        inspectLine(part);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.stdin.on("error", () => {});

    child.once("error", (error) => {
      finishReject(error);
    });

    child.once("close", (status, signal) => {
      if (lineBuffer.trim()) {
        inspectLine(lineBuffer);
        lineBuffer = "";
      }
      if (settled) return;
      finishResolve({
        status,
        signal,
        stdout,
        stderr,
        response: matchedResponse,
      });
    });

    child.stdin.write(`${JSON.stringify(request)}\n`);
  });
}
