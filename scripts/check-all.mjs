import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeBin = process.execPath;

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
      "scripts/fetch-diag.test.mjs",
      "kubai-icons-kit/kubai-icons-kit.test.mjs",
      "brand-assets-kit/brand-assets-kit.test.mjs",
    ],
    cwd: repoRoot,
  },
  { name: "plugin-host-vet", cmd: "go", args: ["vet", "./..."], cwd: join(repoRoot, "plugin-host") },
  { name: "plugin-host-race", cmd: "go", args: ["test", "-race", "./..."], cwd: join(repoRoot, "plugin-host") },
  { name: "shell-vet", cmd: "go", args: ["vet", "./..."], cwd: join(repoRoot, "shell") },
  { name: "shell-test", cmd: "go", args: ["test", "./..."], cwd: join(repoRoot, "shell") },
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
    ],
    cwd: repoRoot,
  },
];

for (const step of steps) {
  console.log(`\n==> ${step.name}`);
  const result = spawnSync(step.cmd, step.args, { cwd: step.cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(`FAILED: ${step.name} (exit ${result.status ?? result.signal})`);
    process.exit(result.status ?? 1);
  }
}

console.log("\nAll repository checks passed.");
