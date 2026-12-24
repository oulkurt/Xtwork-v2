import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generateHomebrewCaskStage, inspectFormalMacosDmg, renderXtworkCask } from "./homebrew-cask.mjs";

const SAMPLE_BRAND = {
  name: "小瞳 Work",
  displayName: "小瞳 Work v2",
  stageLabel: "Latest",
  version: "0.2.0",
  identifier: "cn.skykale.xtwork.v2",
  slug: "xtwork-v2",
  scheme: "xtwork-v2",
  repository: "oulkurt/Xtwork-v2",
  releaseRepository: "oulkurt/xiaotong-work-releases",
  downloadUrl: "https://xiaotongwork.skykale.cn/index.html",
  supportUrl: "https://github.com/oulkurt/Xtwork-v2-feedback/issues",
  updateUrl: "https://xiaotongwork.skykale.cn/xtwork-v2/updates",
};

function fakeDmgBytes(seed = "v0.2.0") {
  const buf = Buffer.alloc(1024, 0);
  buf.write(seed, 0, "utf8");
  buf.write("koly", 512, "ascii");
  return buf;
}

test("renderXtworkCask outputs minimal Ruby Cask without zap, no_check, or security bypasses", () => {
  const sha = "a".repeat(64);
  const releaseRb = renderXtworkCask({ brand: SAMPLE_BRAND, sha256: sha, mode: "release" });
  const manualRb = renderXtworkCask({ brand: SAMPLE_BRAND, sha256: sha, mode: "manual-unsigned" });

  for (const rb of [releaseRb, manualRb]) {
    assert.equal(rb.includes('cask "xtwork" do'), true);
    assert.equal(rb.includes('version "0.2.0"'), true);
    assert.equal(rb.includes(`sha256 "${sha}"`), true);
    assert.equal(
      rb.includes('url "https://github.com/oulkurt/xiaotong-work-releases/releases/download/v#{version}/xtwork-v2-#{version}-arm64.dmg"'),
      true,
    );
    assert.equal(rb.includes('app "小瞳 Work v2.app"'), true);
    assert.equal(rb.includes("depends_on arch: :arm64"), true);
    assert.equal(rb.includes("depends_on macos: :ventura"), true);
    assert.equal(rb.includes("13.5"), true);
    assert.equal(/\b(?:no_check|zap|quarantine|xattr|spctl|uninstall)\b/i.test(rb), false);
  }
  assert.equal(releaseRb.includes("未经 Apple 公证"), false);
  assert.equal(manualRb.includes("本机签名、未经 Apple 公证"), true);
  assert.throws(() => renderXtworkCask({ brand: SAMPLE_BRAND, sha256: ":no_check" }), /Invalid DMG SHA-256/);
});

test("generateHomebrewCaskStage separates formal release and manual-unsigned paths and rejects wrong assets", () => {
  const workDir = mkdtempSync(join(tmpdir(), "xtwork-cask-test-"));
  try {
    const validDmg = join(workDir, "xtwork-v2-0.2.0-arm64.dmg");
    const bytes = fakeDmgBytes("manual-v0.2.0");
    writeFileSync(validDmg, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");

    const noAck = generateHomebrewCaskStage({
      dmgPath: validDmg,
      outDir: join(workDir, "out-no-ack"),
      brand: SAMPLE_BRAND,
      mode: "manual-unsigned",
      allowUnnotarizedRelease: false,
      platformOverride: "linux",
      checkRuby: false,
    });
    assert.equal(noAck.ok, false);
    assert.equal(noAck.errors.some((e) => e.includes("--allow-unnotarized-release")), true);

    const wrongFile = join(workDir, "xtwork-v2-0.1.0-alpha.1-arm64.dmg");
    writeFileSync(wrongFile, bytes);
    const wrongRes = generateHomebrewCaskStage({
      dmgPath: wrongFile,
      outDir: join(workDir, "out-wrong"),
      brand: SAMPLE_BRAND,
      mode: "manual-unsigned",
      allowUnnotarizedRelease: true,
      platformOverride: "linux",
      checkRuby: false,
    });
    assert.equal(wrongRes.ok, false);
    assert.equal(existsSync(join(workDir, "out-wrong", "Casks", "xtwork.rb")), false);

    const releaseWithoutManifest = generateHomebrewCaskStage({
      dmgPath: validDmg,
      outDir: join(workDir, "out-release-no-manifest"),
      brand: SAMPLE_BRAND,
      mode: "release",
      platformOverride: "linux",
      checkRuby: false,
    });
    assert.equal(releaseWithoutManifest.ok, false);

    const manualOut = join(workDir, "out-manual");
    const manualRes = generateHomebrewCaskStage({
      dmgPath: validDmg,
      outDir: manualOut,
      brand: SAMPLE_BRAND,
      mode: "manual-unsigned",
      allowUnnotarizedRelease: true,
      platformOverride: "linux",
      checkRuby: true,
    });
    assert.equal(manualRes.ok, true, manualRes.errors.join("; "));
    const caskText = readFileSync(join(manualOut, "Casks", "xtwork.rb"), "utf8");
    assert.equal(caskText.includes(sha), true);
    assert.equal(caskText.includes("未经 Apple 公证"), true);
    const manifest = JSON.parse(readFileSync(join(manualOut, "homebrew-manifest.json"), "utf8"));
    assert.equal(manifest.mode, "manual-unsigned");
    assert.equal(manifest.notarized, false);
    assert.equal(manifest.developerIdSigned, false);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("inspectFormalMacosDmg rejects wrong app name and trial LSEnvironment inside a real DMG", { skip: process.platform !== "darwin" }, () => {
  const workDir = mkdtempSync(join(tmpdir(), "xtwork-dmg-guard-"));
  try {
    const src = join(workDir, "src");
    mkdirSync(join(src, "Wrong.app", "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(src, "Wrong.app", "Contents", "Info.plist"), '<plist version="1.0"><dict/></plist>');
    const dmgPath = join(workDir, "xtwork-v2-0.2.0-arm64.dmg");
    const created = spawnSync("hdiutil", ["create", "-volname", "Test", "-srcfolder", src, "-ov", "-format", "UDZO", dmgPath]);
    assert.equal(created.status, 0);

    const res = inspectFormalMacosDmg({ dmgPath, brand: SAMPLE_BRAND, mode: "manual-unsigned" });
    assert.equal(res.ok, false);
    assert.equal(res.errors.some((e) => e.includes('Expected single app "小瞳 Work v2.app"')), true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
