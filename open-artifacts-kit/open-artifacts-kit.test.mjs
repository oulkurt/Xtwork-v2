import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const kitDir = dirname(fileURLToPath(import.meta.url));

test("built open-artifacts-kit bundles expose harness-kit, testing, and embed APIs", async () => {
  const harnessPath = join(kitDir, "dist", "harness-kit.mjs");
  const testingPath = join(kitDir, "dist", "testing.mjs");
  const embedPath = join(kitDir, "dist", "embed.mjs");
  if (!existsSync(harnessPath)) return;

  assert.ok(existsSync(testingPath));
  assert.ok(existsSync(embedPath));

  const harnessKit = await import(pathToFileURL(harnessPath).href);
  const testingKit = await import(pathToFileURL(testingPath).href);
  const embedKit = await import(pathToFileURL(embedPath).href);

  assert.equal(typeof harnessKit.createHarness, "function");
  assert.equal(typeof harnessKit.packRuntime, "function");
  assert.equal(typeof harnessKit.declareHost, "function");
  assert.equal(harnessKit.PLUGIN_SWITCH, "OPEN_ARTIFACTS_PLUGIN");
  assert.equal(typeof testingKit.startFakeDaemon, "function");
  assert.equal(typeof embedKit.embedArtifact, "function");
  assert.equal(typeof embedKit.withLanguage, "function");
});
