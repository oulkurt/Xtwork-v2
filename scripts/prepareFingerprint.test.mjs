import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { savePreparedTree, verifyPreparedTree } from "./prepareFingerprint.mjs";

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "xtwork-prepare-"));
  assert.equal(root, realpathSync.native(root));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, ".build/upstream");
  const t3 = join(root, ".build/t3code");
  const git = (...args) => execFileSync("git", ["-C", upstream, ...args], { encoding: "utf8" }).trim();
  mkdirSync(upstream, { recursive: true });
  git("init", "-q");
  for (const file of ["tracked.ts", "patched.ts", "deleted.ts", "routeTree.gen.ts"]) {
    writeFileSync(join(upstream, file), "original\n");
  }
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--no-gpg-sign", "-qm", "base");
  const commit = git("rev-parse", "HEAD");
  git("worktree", "add", "-q", "--detach", t3, commit);
  return { root, t3, commit };
}

test("prepare stops before reset or clean and names each changed source", (t) => {
  const { root, t3, commit } = fixture(t);
  mkdirSync(join(root, "overlay/brand"), { recursive: true });
  writeFileSync(join(root, "overlay/brand/brand.json"), "{}");
  writeFileSync(join(root, "upstream.lock"), JSON.stringify({ commit }));
  mkdirSync(join(root, "scripts"));
  for (const file of ["prepare.mjs", "project.mjs", "brandCatalog.mjs", "prepareFingerprint.mjs"]) {
    copyFileSync(join(import.meta.dirname, file), join(root, "scripts", file));
  }
  writeFileSync(join(t3, "patched.ts"), "overlay patch\n");
  execFileSync("git", ["-C", t3, "add", "patched.ts"]);
  writeFileSync(join(t3, "copied.ts"), "overlay file\n");
  savePreparedTree(t3, commit);
  verifyPreparedTree(t3);
  const edits = ["tracked.ts", "patched.ts", "copied.ts", "new file.ts"];
  for (const file of edits) writeFileSync(join(t3, file), "hand edit\n");
  execFileSync("git", ["-C", t3, "add", "patched.ts"]);
  rmSync(join(t3, "deleted.ts"));
  const result = spawnSync(process.execPath, ["scripts/prepare.mjs"], {
    cwd: root, encoding: "utf8", env: { ...process.env, XTWORK_FORCE_PREPARE: "0" },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /overlay\/.*--force/);
  for (const file of [...edits, "deleted.ts"]) assert.ok(result.stderr.includes(file), result.stderr);
  for (const file of edits) assert.equal(readFileSync(join(t3, file), "utf8"), "hand edit\n");
  assert.throws(() => verifyPreparedTree(t3), /deleted\.ts/);
});

test("fresh trees and generated outputs pass, unverifiable source edits stay protected", (t) => {
  const { t3, commit } = fixture(t);
  verifyPreparedTree(t3);
  writeFileSync(join(t3, "source.ts"), "local\n");
  assert.throws(() => verifyPreparedTree(t3), /without a prepare fingerprint/);
  savePreparedTree(t3, commit);
  writeFileSync(join(t3, "routeTree.gen.ts"), "generated\n");
  for (const dir of ["node_modules", "dist", ".turbo"]) {
    mkdirSync(join(t3, dir));
    writeFileSync(join(t3, dir, "output.js"), "generated\n");
  }
  verifyPreparedTree(t3);
  rmSync(join(t3, "source.ts"));
  assert.throws(() => verifyPreparedTree(t3), /source\.ts/);
});
