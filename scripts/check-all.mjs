import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeBin = process.execPath;
const windowsShellTest = join(mkdtempSync(join(tmpdir(), "xtwork-windows-tests-")), "shell.test.exe");
process.on("exit", () => rmSync(dirname(windowsShellTest), { recursive: true, force: true }));

function wineCommand() {
  for (const candidate of ["wine64", "wine", "/usr/lib/wine/wine64"]) {
    if (spawnSync(candidate, ["--version"], { stdio: "ignore" }).status === 0) return candidate;
  }
  throw new Error(
    "Windows shell tests need Wine on Linux and macOS. Install it with `sudo apt-get install -y --no-install-recommends wine64` or `brew install --cask wine-stable`.",
  );
}

const windowsShellSteps =
  process.platform === "win32" || process.env.XTWORK_SKIP_WINE_TESTS === "1"
    ? []
    : [
        {
          name: "shell-test-windows-build",
          cmd: "go",
          args: ["test", "-c", "-o", windowsShellTest, "."],
          cwd: join(repoRoot, "shell"),
          env: { ...process.env, GOOS: "windows", GOARCH: "amd64", CGO_ENABLED: "0" },
        },
        {
          name: "shell-test-windows",
          cmd: wineCommand,
          args: [windowsShellTest],
          cwd: join(repoRoot, "shell"),
          env: { ...process.env, WINEDEBUG: "-all" },
        },
      ];

const diffIdx = process.argv.indexOf("--diff");
const diffArgs = diffIdx !== -1 && process.argv[diffIdx + 1] ? ["--diff", process.argv[diffIdx + 1]] : [];

const steps = [
  { name: "check-docs", cmd: nodeBin, args: ["scripts/check-docs.mjs"], cwd: repoRoot },
  { name: "check-repo-invariants", cmd: nodeBin, args: ["scripts/check-repo-invariants.mjs", ...diffArgs], cwd: repoRoot },
  {
    name: "scripts-tests",
    cmd: nodeBin,
    args: [
      "--test",
      "scripts/check-docs.test.mjs",
      "scripts/brandCatalog.test.mjs",
      "scripts/prepareFingerprint.test.mjs",
      "scripts/desktop-packaging.test.mjs",
      "scripts/release-verification.test.mjs",
      "scripts/upload-r2-updates.test.mjs",
      "scripts/homebrew-cask.test.mjs",
      "scripts/check-repo-invariants.test.mjs",
      "scripts/invariants.prop.test.mjs",
      "scripts/fetch-diag.test.mjs",
      "kubai-icons-kit/kubai-icons-kit.test.mjs",
      "brand-assets-kit/brand-assets-kit.test.mjs",
      "open-artifacts-kit/open-artifacts-kit.test.mjs",
    ],
    cwd: repoRoot,
  },
  { name: "plugin-host-vet", cmd: "go", args: ["vet", "./..."], cwd: join(repoRoot, "plugin-host") },
  { name: "plugin-host-race", cmd: "go", args: ["test", "-race", "./..."], cwd: join(repoRoot, "plugin-host") },
  { name: "shell-vet", cmd: "go", args: ["vet", "./..."], cwd: join(repoRoot, "shell") },
  { name: "shell-test", cmd: "go", args: ["test", "./..."], cwd: join(repoRoot, "shell") },
  ...windowsShellSteps,
  {
    name: "runtime-standalone-tests",
    cmd: nodeBin,
    args: [
      "--test",
      "runtime/providerCatalog.test.ts",
      "runtime/secretStore.test.ts",
      "runtime/companyAuth.test.ts",
      "runtime/gateway.test.ts",
      "runtime/channelManager.test.ts",
      "runtime/pluginBroker.test.ts",
      "runtime/oauthLoginFlows.test.ts",
      "runtime/invariants.prop.test.ts",
    ],
    cwd: repoRoot,
  },
];

for (const step of steps) {
  console.log(`\n==> ${step.name}`);
  const cmd = typeof step.cmd === "function" ? step.cmd() : step.cmd;
  const result = spawnSync(cmd, step.args, { cwd: step.cwd, env: step.env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`FAILED: ${step.name} (exit ${result.status ?? result.signal})`);
    process.exit(result.status ?? 1);
  }
}

console.log("\nAll repository checks passed.");
