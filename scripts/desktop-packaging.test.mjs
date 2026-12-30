import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  OPEN_ARTIFACTS_PACKAGED_TYPES,
  assertWindowsGitBashRpcSmokeResponse,
  isOpenArtifactsKitInstalled,
  parseDesktopTargetArg,
  precompressStaticClient,
  pruneBundledPiRuntime,
  pruneServerNodeModules,
  resolveDesktopTarget,
  resolveOpenArtifactsRuntimeSourceDir,
  runPiRpcRequest,
  stageOpenArtifactsRuntime,
  stageWindowsNodeDistribution,
  stripNpmPackageDocs,
  verifyExecutableBinaryHeader,
  verifyPackedOpenArtifactsRuntime,
} from "./desktop-packaging.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function writeFakePackedRuntime(targetDir, types = OPEN_ARTIFACTS_PACKAGED_TYPES) {
  mkdirSync(join(targetDir, "vendor"), { recursive: true });
  writeFileSync(join(targetDir, "vendor", "open-artifacts.mjs"), "export {};\n");
  writeFileSync(
    join(targetDir, "vendor", "runtime.json"),
    JSON.stringify({ version: "0.40.4", packed: true, types }),
  );
  for (const type of types) {
    const typeDir = join(targetDir, "vendor", "artifact-types", type);
    mkdirSync(typeDir, { recursive: true });
    writeFileSync(join(typeDir, "artifact-type.json"), JSON.stringify({ id: type }));
  }
}

test("OPEN_ARTIFACTS_PACKAGED_TYPES includes all nine artifact types including motion", () => {
  assert.deepEqual(OPEN_ARTIFACTS_PACKAGED_TYPES, [
    "docs",
    "slides",
    "sheets",
    "data",
    "whiteboard",
    "design",
    "design-system",
    "page",
    "motion",
  ]);
  assert.equal(OPEN_ARTIFACTS_PACKAGED_TYPES.length, 9);
  assert.equal(OPEN_ARTIFACTS_PACKAGED_TYPES.includes("motion"), true);
});

test("stageOpenArtifactsRuntime throws when runtime source or packRuntimeFn is missing", () => {
  const savedEnv = process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
  delete process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
  const dir = mkdtempSync(join(tmpdir(), "xtwork-oa-stage-"));
  try {
    const repoRoot = join(dir, "repo");
    const resourcesDir = join(dir, "resources");
    mkdirSync(repoRoot, { recursive: true });
    writeFileSync(join(repoRoot, "LICENSE.open-artifacts"), "Apache-2.0");
    writeFileSync(join(repoRoot, "NOTICE.open-artifacts"), "notices");

    let packCalls = 0;
    assert.throws(
      () =>
        stageOpenArtifactsRuntime({
          repoRoot,
          resourcesDir,
          runtimeSourceDir: join(dir, "missing-cli"),
          packRuntimeFn: () => {
            packCalls += 1;
            return { types: [], files: 0 };
          },
        }),
      /Open Artifacts runtime source directory not found/,
    );
    assert.equal(packCalls, 0);

    const existingCli = join(dir, "present-cli");
    mkdirSync(existingCli, { recursive: true });
    assert.throws(
      () =>
        stageOpenArtifactsRuntime({
          repoRoot,
          resourcesDir,
          runtimeSourceDir: existingCli,
          packRuntimeFn: null,
        }),
      /packRuntime function is unavailable/,
    );
  } finally {
    if (savedEnv === undefined) {
      delete process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
    } else {
      process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR = savedEnv;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageOpenArtifactsRuntime fails hard when packed output is incomplete", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-oa-incomplete-"));
  try {
    const repoRoot = join(dir, "repo");
    const resourcesDir = join(dir, "resources");
    const runtimeSourceDir = join(dir, "cli");
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(runtimeSourceDir, { recursive: true });
    writeFileSync(join(repoRoot, "LICENSE.open-artifacts"), "Apache-2.0");
    writeFileSync(join(repoRoot, "NOTICE.open-artifacts"), "notices");

    assert.throws(
      () =>
        stageOpenArtifactsRuntime({
          repoRoot,
          resourcesDir,
          runtimeSourceDir,
          packRuntimeFn: ({ to }) => {
            writeFakePackedRuntime(
              to,
              OPEN_ARTIFACTS_PACKAGED_TYPES.filter((type) => type !== "motion"),
            );
            return { types: [], files: 1 };
          },
        }),
      /missing artifact types: motion/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageOpenArtifactsRuntime invokes packRuntimeFn with all nine types and verifies packed layout", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-oa-pack-"));
  try {
    const repoRoot = join(dir, "repo");
    const resourcesDir = join(dir, "resources");
    const runtimeSourceDir = join(dir, "cli");
    mkdirSync(repoRoot, { recursive: true });
    mkdirSync(runtimeSourceDir, { recursive: true });
    writeFileSync(join(repoRoot, "LICENSE.open-artifacts"), "Apache-2.0");
    writeFileSync(join(repoRoot, "NOTICE.open-artifacts"), "notices");
    writeFileSync(join(runtimeSourceDir, "package.json"), '{"name":"@openartifactsai/cli"}');

    const calls = [];
    const packRuntimeFn = (options) => {
      calls.push(options);
      writeFakePackedRuntime(options.to, options.types);
      return { types: options.types, files: 42, bytes: 1024 };
    };
    const result = stageOpenArtifactsRuntime({
      repoRoot,
      resourcesDir,
      runtimeSourceDir,
      packRuntimeFn,
    });

    assert.equal(result.packed, true);
    assert.equal(result.runtimeDir, join(resourcesDir, "open-artifacts"));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].from, runtimeSourceDir);
    assert.equal(calls[0].to, join(resourcesDir, "open-artifacts"));
    assert.deepEqual(calls[0].types, OPEN_ARTIFACTS_PACKAGED_TYPES);
    assert.equal(calls[0].types.length, 9);
    for (const type of ["docs", "slides", "sheets", "data", "whiteboard", "design", "design-system", "page", "motion"]) {
      assert.equal(calls[0].types.includes(type), true);
    }
    assert.equal(existsSync(join(resourcesDir, "LICENSE.open-artifacts")), true);
    assert.equal(existsSync(join(resourcesDir, "NOTICE.open-artifacts")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageOpenArtifactsRuntime packs the real @openartifactsai/cli runtime with all nine types", async (t) => {
  const harnessKitEntry = join(REPO_ROOT, "open-artifacts-kit", "dist", "harness-kit.mjs");
  const cliDir = join(REPO_ROOT, "open-artifacts-kit", "node_modules", "@openartifactsai", "cli");
  if (!existsSync(harnessKitEntry) || !existsSync(cliDir)) {
    t.skip("open-artifacts-kit not prepared");
    return;
  }
  assert.equal(isOpenArtifactsKitInstalled(REPO_ROOT), true);
  const { packRuntime } = await import(pathToFileURL(harnessKitEntry).href);
  const dir = mkdtempSync(join(tmpdir(), "xtwork-oa-real-pack-"));
  try {
    const resourcesDir = join(dir, "resources");
    const result = stageOpenArtifactsRuntime({
      repoRoot: REPO_ROOT,
      resourcesDir,
      packRuntimeFn: packRuntime,
    });
    assert.equal(result.packed, true);
    assert.ok(result.report.files > 0);
    assert.deepEqual([...result.report.types].sort(), [...OPEN_ARTIFACTS_PACKAGED_TYPES].sort());
    const verified = verifyPackedOpenArtifactsRuntime(result.runtimeDir);
    assert.equal(verified.version, "0.40.4");
    assert.deepEqual(verified.types, OPEN_ARTIFACTS_PACKAGED_TYPES);
    assert.equal(existsSync(join(result.runtimeDir, "vendor", "open-artifacts.mjs")), true);
    assert.equal(existsSync(join(resourcesDir, "LICENSE.open-artifacts")), true);
    assert.equal(existsSync(join(resourcesDir, "NOTICE.open-artifacts")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveOpenArtifactsRuntimeSourceDir prefers an explicit dir and returns null when nothing exists", () => {
  const savedEnv = process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
  delete process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
  const dir = mkdtempSync(join(tmpdir(), "xtwork-oa-resolve-"));
  try {
    const repoRoot = join(dir, "repo");
    const explicit = join(dir, "explicit-cli");
    mkdirSync(explicit, { recursive: true });
    assert.equal(resolveOpenArtifactsRuntimeSourceDir(repoRoot, explicit), explicit);
    assert.equal(resolveOpenArtifactsRuntimeSourceDir(repoRoot, join(dir, "nope")), null);
    assert.equal(resolveOpenArtifactsRuntimeSourceDir(repoRoot, undefined), null);
  } finally {
    if (savedEnv === undefined) {
      delete process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR;
    } else {
      process.env.XTWORK_OPEN_ARTIFACTS_CLI_DIR = savedEnv;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stripNpmPackageDocs removes docs, man, changelogs, and markdown while keeping licenses and runtime JS", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-npm-strip-"));
  try {
    mkdirSync(join(dir, "docs"), { recursive: true });
    mkdirSync(join(dir, "man"), { recursive: true });
    mkdirSync(join(dir, "changelogs"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg", "docs"), { recursive: true });
    mkdirSync(join(dir, "bin"), { recursive: true });
    writeFileSync(join(dir, "docs", "guide.html"), "<p>doc</p>");
    writeFileSync(join(dir, "man", "npm.1"), "manpage");
    writeFileSync(join(dir, "changelogs", "v10.md"), "changes");
    writeFileSync(join(dir, "README.md"), "# npm");
    writeFileSync(join(dir, "LICENSE"), "Artistic-2.0");
    writeFileSync(join(dir, "bin", "npm-cli.js"), "console.log('ok');");
    writeFileSync(join(dir, "node_modules", "pkg", "README.md"), "readme");
    writeFileSync(join(dir, "node_modules", "pkg", "LICENSE.md"), "MIT");
    writeFileSync(join(dir, "node_modules", "pkg", "docs", "x.md"), "x");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "module.exports = 1;");

    stripNpmPackageDocs(dir);

    assert.equal(existsSync(join(dir, "docs")), false);
    assert.equal(existsSync(join(dir, "man")), false);
    assert.equal(existsSync(join(dir, "changelogs")), false);
    assert.equal(existsSync(join(dir, "README.md")), false);
    assert.equal(existsSync(join(dir, "node_modules", "pkg", "README.md")), false);
    assert.equal(existsSync(join(dir, "node_modules", "pkg", "docs")), false);
    assert.equal(existsSync(join(dir, "LICENSE")), true);
    assert.equal(existsSync(join(dir, "node_modules", "pkg", "LICENSE.md")), true);
    assert.equal(existsSync(join(dir, "bin", "npm-cli.js")), true);
    assert.equal(existsSync(join(dir, "node_modules", "pkg", "index.js")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("precompressStaticClient gzips text assets, brotli-compresses heavy binaries, strips maps, and keeps entrypoints raw", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-precompress-"));
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    mkdirSync(join(dir, ".vite"), { recursive: true });
    const html = "<!doctype html><html><body>" + "x".repeat(2048) + "</body></html>";
    const manifest = JSON.stringify({ "index.html": { file: "assets/main.js" }, pad: "a".repeat(2048) });
    const js = 'export const msg = "hello world";\n'.repeat(200);
    const wasm = Buffer.alloc(4096, 7);
    const tinyJs = "export const x = 1;\n";

    writeFileSync(join(dir, "index.html"), html);
    writeFileSync(join(dir, ".vite", "manifest.json"), manifest);
    writeFileSync(join(dir, "assets", "main.js"), js);
    writeFileSync(join(dir, "assets", "main.js.map"), '{"version":3}');
    writeFileSync(join(dir, "assets", "tiny.js"), tinyJs);
    writeFileSync(join(dir, "assets", "engine.wasm"), wasm);

    const stats = await precompressStaticClient(dir, { brotliQuality: 6, concurrency: 2 });

    assert.equal(existsSync(join(dir, "index.html")), true);
    assert.equal(existsSync(join(dir, "index.html.gz")), false);
    assert.equal(existsSync(join(dir, ".vite", "manifest.json")), true);
    assert.equal(existsSync(join(dir, "assets", "main.js.map")), false);
    assert.equal(existsSync(join(dir, "assets", "tiny.js")), true);
    assert.equal(existsSync(join(dir, "assets", "main.js")), false);
    assert.equal(existsSync(join(dir, "assets", "main.js.gz")), true);
    assert.equal(gunzipSync(readFileSync(join(dir, "assets", "main.js.gz"))).toString("utf8"), js);
    assert.equal(existsSync(join(dir, "assets", "engine.wasm")), false);
    assert.equal(existsSync(join(dir, "assets", "engine.wasm.br")), true);
    assert.deepEqual(brotliDecompressSync(readFileSync(join(dir, "assets", "engine.wasm.br"))), wasm);
    assert.equal(stats.compressedFiles, 2);
    assert.ok(stats.outputBytes < stats.rawBytes);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("precompressStaticClient blocks upstream star prompt strings and pingdotgg/t3code while ignoring third-party license manifests and sourcemaps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-precompress-brand-"));
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "third-party-licenses.json"), '{"homepage":"https://github.com/pingdotgg/t3code"}\n');
    writeFileSync(join(dir, "assets", "main.js"), 'export const ok = "小瞳 Work";\n');
    writeFileSync(join(dir, "assets", "main.js.map"), '{"sourcesContent":["pingdotgg/t3code"]}');

    await assert.doesNotReject(() => precompressStaticClient(dir, { brotliQuality: 6, concurrency: 2 }));

    for (const leaked of [
      'export const title = "Enjoying 小瞳 Work?";\n',
      'export const desc = "Give us a star on GitHub to let us know!";\n',
      'export const url = "https://github.com/pingdotgg/t3code";\n',
    ]) {
      writeFileSync(join(dir, "assets", "main.js"), leaked);
      await assert.rejects(
        () => precompressStaticClient(dir, { brotliQuality: 6, concurrency: 2 }),
        /leaked upstream brand strings/i,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneBundledPiRuntime preserves pi bundle, themes, export-html, and runtime externals while removing unbundled bloat", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-pi-prune-"));
  try {
    const nm = join(dir, "node_modules");
    const piPkg = join(nm, "@earendil-works", "pi-coding-agent");
    mkdirSync(join(piPkg, "dist", "bundle"), { recursive: true });
    mkdirSync(join(piPkg, "dist", "core", "export-html"), { recursive: true });
    mkdirSync(join(piPkg, "dist", "core", "unused"), { recursive: true });
    mkdirSync(join(piPkg, "dist", "modes", "interactive", "theme"), { recursive: true });
    mkdirSync(join(piPkg, "dist", "modes", "interactive", "assets"), { recursive: true });
    mkdirSync(join(piPkg, "dist", "modes", "interactive", "components"), { recursive: true });
    mkdirSync(join(piPkg, "docs"), { recursive: true });
    mkdirSync(join(nm, "typebox"), { recursive: true });
    mkdirSync(join(nm, "undici"), { recursive: true });
    mkdirSync(join(nm, "aws-sdk-bloat"), { recursive: true });
    mkdirSync(join(nm, ".bin"), { recursive: true });

    writeFileSync(join(dir, "package-lock.json"), "{}");
    writeFileSync(join(piPkg, "package.json"), '{"name":"@earendil-works/pi-coding-agent"}');
    writeFileSync(join(piPkg, "LICENSE"), "MIT");
    writeFileSync(join(piPkg, "dist", "bundle", "cli.js"), "console.log('ok');");
    writeFileSync(join(piPkg, "dist", "bundle", "cli.js.map"), "{}");
    writeFileSync(join(piPkg, "dist", "core", "export-html", "template.html"), "<html></html>");
    writeFileSync(join(piPkg, "dist", "core", "unused", "x.js"), "unused");
    writeFileSync(join(piPkg, "dist", "modes", "interactive", "theme", "dark.json"), "{}");
    writeFileSync(join(piPkg, "dist", "modes", "interactive", "assets", "logo.txt"), "logo");
    writeFileSync(join(piPkg, "dist", "modes", "interactive", "components", "x.js"), "unused");
    writeFileSync(join(piPkg, "docs", "manual.md"), "doc");
    writeFileSync(join(nm, "typebox", "package.json"), '{"name":"typebox"}');
    writeFileSync(join(nm, "typebox", "index.mjs"), "export const Type = {};");
    writeFileSync(join(nm, "typebox", "index.d.ts"), "export const Type: unknown;");
    writeFileSync(join(nm, "undici", "package.json"), '{"name":"undici"}');
    writeFileSync(join(nm, "undici", "index.js"), "module.exports = {};");
    writeFileSync(join(nm, "aws-sdk-bloat", "package.json"), '{"name":"aws-sdk-bloat"}');
    writeFileSync(join(nm, "aws-sdk-bloat", "index.js"), "module.exports = {};");

    pruneBundledPiRuntime(dir);

    assert.equal(existsSync(join(dir, "package-lock.json")), false);
    assert.equal(existsSync(join(nm, ".bin")), false);
    assert.equal(existsSync(join(nm, "aws-sdk-bloat")), false);
    assert.equal(existsSync(join(piPkg, "docs")), false);
    assert.equal(existsSync(join(piPkg, "dist", "bundle", "cli.js")), true);
    assert.equal(existsSync(join(piPkg, "dist", "bundle", "cli.js.map")), false);
    assert.equal(existsSync(join(piPkg, "dist", "core", "export-html", "template.html")), true);
    assert.equal(existsSync(join(piPkg, "dist", "core", "unused")), false);
    assert.equal(existsSync(join(piPkg, "dist", "modes", "interactive", "theme", "dark.json")), true);
    assert.equal(existsSync(join(piPkg, "dist", "modes", "interactive", "assets", "logo.txt")), true);
    assert.equal(existsSync(join(piPkg, "dist", "modes", "interactive", "components")), false);
    assert.equal(existsSync(join(nm, "typebox", "index.mjs")), true);
    assert.equal(existsSync(join(nm, "typebox", "index.d.ts")), false);
    assert.equal(existsSync(join(nm, "undici", "index.js")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruneServerNodeModules keeps runtime externals closure and target platform prebuilds only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-server-prune-"));
  try {
    const fakeT3 = join(dir, "t3");
    const serverDir = join(dir, "server");
    const nm = join(serverDir, "node_modules");
    mkdirSync(join(fakeT3, "scripts", "lib"), { recursive: true });
    writeFileSync(
      join(fakeT3, "scripts", "lib", "cli-external-packages.ts"),
      [
        'const EXTERNALS = new Set(["node-pty", "@cursor/sdk", "playwright-core", "zod"]);',
        "export function isRuntimeExternalCliDependency(name) { return EXTERNALS.has(name); }",
        "export function selectCliRuntimeExternalDependencies(deps) {",
        "  return Object.fromEntries(Object.entries(deps).filter(([k]) => EXTERNALS.has(k)));",
        "}",
      ].join("\n"),
    );
    mkdirSync(join(nm, "node-pty", "prebuilds", "darwin-arm64"), { recursive: true });
    mkdirSync(join(nm, "node-pty", "prebuilds", "win32-x64"), { recursive: true });
    mkdirSync(join(nm, "bufferutil", "prebuilds", "darwin-arm64"), { recursive: true });
    mkdirSync(join(nm, "bufferutil", "prebuilds", "win32-x64"), { recursive: true });
    mkdirSync(join(nm, "@yuuang", "ffi-rs-win32-ia32-msvc"), { recursive: true });
    mkdirSync(join(nm, "@cursor", "sdk", "dist", "cjs"), { recursive: true });
    mkdirSync(join(nm, "@cursor", "sdk", "dist", "esm"), { recursive: true });
    mkdirSync(join(nm, "@cursor", "sdk", "dist", "bundled"), { recursive: true });
    mkdirSync(join(nm, "playwright-core", "lib", "vite"), { recursive: true });
    mkdirSync(join(nm, "playwright-core", "types"), { recursive: true });
    mkdirSync(join(nm, "zod", "src"), { recursive: true });
    mkdirSync(join(nm, "transitive-helper"), { recursive: true });
    mkdirSync(join(nm, "bundled-only-effect"), { recursive: true });
    mkdirSync(join(nm, ".pnpm"), { recursive: true });

    writeFileSync(
      join(serverDir, "package.json"),
      JSON.stringify({
        dependencies: {
          "node-pty": "1.0.0",
          "@cursor/sdk": "1.0.0",
          "playwright-core": "1.0.0",
          zod: "4.0.0",
          "bundled-only-effect": "1.0.0",
        },
      }),
    );
    writeFileSync(join(nm, "node-pty", "package.json"), JSON.stringify({ dependencies: { "transitive-helper": "1.0.0", bufferutil: "4.0.0", "@yuuang/ffi-rs-win32-ia32-msvc": "1.0.0" } }));
    writeFileSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "pty.node"), "arm64");
    writeFileSync(join(nm, "node-pty", "prebuilds", "win32-x64", "pty.node"), "win");
    writeFileSync(join(nm, "bufferutil", "package.json"), "{}");
    writeFileSync(join(nm, "bufferutil", "prebuilds", "darwin-arm64", "bufferutil.node"), "arm64");
    writeFileSync(join(nm, "bufferutil", "prebuilds", "win32-x64", "bufferutil.node"), "win");
    writeFileSync(join(nm, "@yuuang", "ffi-rs-win32-ia32-msvc", "package.json"), "{}");
    writeFileSync(join(nm, "@cursor", "sdk", "package.json"), "{}");
    writeFileSync(join(nm, "@cursor", "sdk", "dist", "cjs", "index.js"), "module.exports = {};");
    writeFileSync(join(nm, "@cursor", "sdk", "dist", "esm", "index.mjs"), "export {};");
    writeFileSync(join(nm, "@cursor", "sdk", "dist", "bundled", "index.js"), "bundle");
    writeFileSync(join(nm, "playwright-core", "package.json"), "{}");
    writeFileSync(join(nm, "playwright-core", "index.js"), "module.exports = {};");
    writeFileSync(join(nm, "playwright-core", "lib", "vite", "trace.js"), "trace");
    writeFileSync(join(nm, "playwright-core", "types", "types.d.ts"), "declare const x: 1;");
    writeFileSync(join(nm, "zod", "package.json"), "{}");
    writeFileSync(join(nm, "zod", "index.js"), "module.exports = {};");
    writeFileSync(join(nm, "zod", "src", "index.ts"), "export const z = 1;");
    writeFileSync(join(nm, "transitive-helper", "package.json"), "{}");
    writeFileSync(join(nm, "transitive-helper", "index.js"), "module.exports = {};");
    writeFileSync(join(nm, "transitive-helper", "README.md"), "# helper");
    writeFileSync(join(nm, "bundled-only-effect", "package.json"), "{}");
    writeFileSync(join(nm, "bundled-only-effect", "index.js"), "module.exports = {};");

    await pruneServerNodeModules(serverDir, { platform: "darwin", arch: "arm64", t3Root: fakeT3 });

    assert.equal(existsSync(join(nm, ".pnpm")), false);
    assert.equal(existsSync(join(nm, "bundled-only-effect")), false);
    assert.equal(existsSync(join(nm, "transitive-helper", "index.js")), true);
    assert.equal(existsSync(join(nm, "transitive-helper", "README.md")), false);
    assert.equal(existsSync(join(nm, "node-pty", "prebuilds", "darwin-arm64", "pty.node")), true);
    assert.equal(existsSync(join(nm, "node-pty", "prebuilds", "win32-x64")), false);
    assert.equal(existsSync(join(nm, "bufferutil", "prebuilds", "darwin-arm64", "bufferutil.node")), true);
    assert.equal(existsSync(join(nm, "bufferutil", "prebuilds", "win32-x64")), false);
    assert.equal(existsSync(join(nm, "@yuuang", "ffi-rs-win32-ia32-msvc")), false);
    assert.equal(existsSync(join(nm, "@cursor", "sdk", "dist", "cjs", "index.js")), true);
    assert.equal(existsSync(join(nm, "@cursor", "sdk", "dist", "esm")), false);
    assert.equal(existsSync(join(nm, "@cursor", "sdk", "dist", "bundled")), false);
    assert.equal(existsSync(join(nm, "playwright-core", "index.js")), true);
    assert.equal(existsSync(join(nm, "playwright-core", "lib", "vite")), false);
    assert.equal(existsSync(join(nm, "playwright-core", "types")), false);
    assert.equal(existsSync(join(nm, "zod", "index.js")), true);
    assert.equal(existsSync(join(nm, "zod", "src")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveDesktopTarget returns expected metadata for macOS, Windows, and Linux and rejects unsupported targets", () => {
  const mac = resolveDesktopTarget("darwin", "arm64");
  assert.equal(mac.mygoReleaseDir, "darwin-arm64");
  assert.equal(mac.sha256Key, "nodeMacArm64Sha256");
  assert.equal(mac.pluginHostBin, "xtwork-plugin-host");

  const win = resolveDesktopTarget("win32", "x64");
  assert.equal(win.mygoReleaseDir, "windows-amd64");
  assert.equal(win.archiveExt, "zip");
  assert.equal(win.sha256Key, "nodeWinX64Sha256");
  assert.equal(win.nodeExe, "node.exe");
  assert.equal(win.piBin, "pi.cmd");
  assert.equal(win.pluginHostBin, "xtwork-plugin-host.exe");

  const linux = resolveDesktopTarget("linux", "x64");
  assert.equal(linux.mygoReleaseDir, "linux-amd64");
  assert.equal(linux.sha256Key, "nodeLinuxX64Sha256");

  const linuxArm = resolveDesktopTarget("linux", "arm64");
  assert.equal(linuxArm.mygoReleaseDir, "linux-arm64");
  assert.equal(linuxArm.sha256Key, "nodeLinuxArm64Sha256");
  assert.equal(linuxArm.goarch, "arm64");
  assert.equal(linuxArm.nodeArch, "arm64");

  assert.throws(() => resolveDesktopTarget("freebsd", "x64"), /Unsupported desktop build platform/);
});

test("parseDesktopTargetArg resolves explicit Node and Go target flags or falls back to host", () => {
  assert.equal(parseDesktopTargetArg([], "linux", "x64").mygoReleaseDir, "linux-amd64");
  assert.equal(parseDesktopTargetArg(["--target", "linux-arm64"], "linux", "x64").mygoReleaseDir, "linux-arm64");
  assert.equal(parseDesktopTargetArg(["--target=linux/aarch64"], "darwin", "arm64").mygoReleaseDir, "linux-arm64");
  assert.equal(parseDesktopTargetArg(["--target", "windows/amd64"], "linux", "x64").mygoReleaseDir, "windows-amd64");
  assert.equal(parseDesktopTargetArg(["--target=win-x64"], "linux", "x64").mygoReleaseDir, "windows-amd64");
  assert.throws(() => parseDesktopTargetArg(["--target", "invalid"], "linux", "x64"), /Invalid --target/);
});

test("verifyExecutableBinaryHeader validates ELF arm64/x64 and PE32+ x64 binary headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-bin-hdr-"));
  try {
    const elfArm64 = Buffer.alloc(64);
    elfArm64.set([0x7f, 0x45, 0x4c, 0x46, 2, 1], 0);
    elfArm64.writeUInt16LE(183, 18);
    const elfArmPath = join(dir, "app-arm64");
    writeFileSync(elfArmPath, elfArm64);

    const peX64 = Buffer.alloc(128);
    peX64.set([0x4d, 0x5a], 0);
    peX64.writeUInt32LE(64, 60);
    peX64.set([0x50, 0x45, 0x00, 0x00], 64);
    peX64.writeUInt16LE(0x8664, 68);
    const pePath = join(dir, "app.exe");
    writeFileSync(pePath, peX64);

    verifyExecutableBinaryHeader(elfArmPath, resolveDesktopTarget("linux", "arm64"));
    assert.throws(
      () => verifyExecutableBinaryHeader(elfArmPath, resolveDesktopTarget("linux", "x64")),
      /Expected ELF machine 62/,
    );
    verifyExecutableBinaryHeader(pePath, resolveDesktopTarget("win32", "x64"));
    assert.throws(
      () => verifyExecutableBinaryHeader(pePath, resolveDesktopTarget("linux", "arm64")),
      /Expected ELF binary/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("stageWindowsNodeDistribution arranges node.exe, cmd wrappers, license, and stripped npm", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-win-node-"));
  try {
    const src = join(dir, "node-v26.13.1-win-x64");
    const dst = join(dir, "out-node");
    mkdirSync(join(src, "node_modules", "npm", "bin"), { recursive: true });
    mkdirSync(join(src, "node_modules", "npm", "docs"), { recursive: true });
    writeFileSync(join(src, "node.exe"), "PE-NODE");
    writeFileSync(join(src, "LICENSE"), "MIT");
    writeFileSync(join(src, "node_modules", "npm", "bin", "npm-cli.js"), "console.log('npm');");
    writeFileSync(join(src, "node_modules", "npm", "bin", "npx-cli.js"), "console.log('npx');");
    writeFileSync(join(src, "node_modules", "npm", "docs", "readme.html"), "<p>doc</p>");
    writeFileSync(join(src, "node_modules", "npm", "README.md"), "# npm");

    stageWindowsNodeDistribution(src, dst);

    assert.equal(readFileSync(join(dst, "bin", "node.exe"), "utf8"), "PE-NODE");
    assert.equal(readFileSync(join(dst, "LICENSE"), "utf8"), "MIT");
    assert.match(readFileSync(join(dst, "bin", "npm.cmd"), "utf8"), /npm-cli\.js/);
    assert.match(readFileSync(join(dst, "bin", "npx.cmd"), "utf8"), /npx-cli\.js/);
    assert.equal(existsSync(join(dst, "lib", "node_modules", "npm", "bin", "npm-cli.js")), true);
    assert.equal(existsSync(join(dst, "lib", "node_modules", "npm", "docs")), false);
    assert.equal(existsSync(join(dst, "lib", "node_modules", "npm", "README.md")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runPiRpcRequest keeps stdin open until validated response arrives and then closes stdin for graceful exit", async () => {
  const canaries = {
    XTWORK_MODEL_GATEWAY_TOKEN: "canary-gw-secret",
    XTWORK_MODEL_UPSTREAM_KEY_FILE: "canary-ukf-secret",
    T3_MCP_BEARER_TOKEN: "canary-t3t-secret",
    T3_MCP_URL: "http://127.0.0.1:0/canary-t3u-secret",
  };
  const mockServerScript = [
    "let buf = \"\";",
    "let replied = false;",
    "process.stdin.setEncoding(\"utf8\");",
    "process.stdin.on(\"end\", () => { process.exit(0); });",
    "process.stdin.on(\"data\", (chunk) => {",
    "  buf += chunk;",
    "  const idx = buf.indexOf(\"\\n\");",
    "  if (idx === -1 || replied) return;",
    "  const req = JSON.parse(buf.slice(0, idx));",
    "  replied = true;",
    "  setTimeout(() => {",
    "    process.stdout.write(JSON.stringify({ type: \"event\", name: \"running\" }) + \"\\n\");",
    "    process.stdout.write(JSON.stringify({",
    "      id: req.id,",
    "      type: \"response\",",
    "      success: true,",
    "      data: { exitCode: 0, output: \"ok\\n/c/work\\nutf8-ok\\nmsys-ok\\nv26.13.1\\nPY=1|GW=|T3T=|T3U=|UKF=|END\\n\" },",
    "    }) + \"\\n\");",
    "  }, 80);",
    "});",
  ].join("\n");

  let validated = false;
  const result = await runPiRpcRequest({
    program: process.execPath,
    args: ["-e", mockServerScript],
    request: { id: "win-bash-smoke", type: "bash", command: "echo ok" },
    cwd: process.cwd(),
    env: process.env,
    timeoutMs: 5_000,
    isWindows: false,
    validateResponse: (response) => {
      assertWindowsGitBashRpcSmokeResponse(response, {
        expectedNodeVersion: "26.13.1",
        canaries,
      });
      validated = true;
    },
  });
  assert.equal(validated, true);
  assert.equal(result.status, 0);
  assert.equal(result.response?.success, true);

  await assert.rejects(
    runPiRpcRequest({
      program: process.execPath,
      args: ["-e", mockServerScript],
      request: { id: "win-bash-smoke", type: "bash", command: "echo ok" },
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 5_000,
      isWindows: false,
      validateResponse: (response) => {
        assertWindowsGitBashRpcSmokeResponse(
          {
            ...response,
            data: {
              exitCode: 0,
              output: "ok\nutf8-ok\nmsys-ok\nv26.13.1\nPY=1|GW=canary-gw-secret|T3T=|T3U=|UKF=|END\n",
            },
          },
          { expectedNodeVersion: "26.13.1", canaries },
        );
      },
    }),
    /leaked=canary-gw-secret/,
  );

  assert.throws(
    () =>
      assertWindowsGitBashRpcSmokeResponse(
        {
          success: true,
          data: {
            exitCode: 0,
            output: "not-ok\nutf8-ok\nmsys-ok\nv26.13.1\nPY=1|GW=|T3T=|T3U=|UKF=|END\n",
          },
        },
        { expectedNodeVersion: "26.13.1", canaries },
      ),
    /Packaged Windows Git Bash smoke failed/,
  );

  await assert.rejects(
    runPiRpcRequest({
      program: process.execPath,
      args: ["-e", "process.stdin.resume();"],
      request: { id: "timeout-req", type: "bash", command: "sleep 10" },
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: 150,
      isWindows: false,
    }),
    /timed out after 150ms/,
  );
});
