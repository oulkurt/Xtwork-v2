import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import {
  checkDiffNoComments,
  checkOfficeSkillsProvenance,
  checkOverlayPatches,
  checkRepositoryInvariants,
  checkSecurityAndArchitectureBoundaries,
} from "./check-repo-invariants.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeFixture(files) {
  const root = mkdtempSync(join(tmpdir(), "xtwork-invariants-"));
  for (const [relPath, content] of Object.entries(files)) {
    const full = join(root, relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

test("patch hygiene reports added and context whitespace at exact patch lines", (t) => {
  const file = "overlay/patches/001-example.patch";
  const root = makeFixture({
    [file]: ["--- a/src", "+++ b/src", "@@ -1,4 +1,5 @@", "-old ", "+new\t", " ", " context ", "", "+"].join("\r\n"),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const errors = [];
  checkOverlayPatches(root, errors);
  assert.deepEqual(
    errors.map(({ rule, file, line }) => ({ rule, file, line })),
    [5, 6, 7].map((line) => ({ rule: "patch-trailing-whitespace", file, line })),
  );
});

test("current repository passes checkRepositoryInvariants with zero errors", () => {
  const { errors } = checkRepositoryInvariants(REPO_ROOT);
  assert.deepEqual(errors, []);
});

test("checkRepositoryInvariants catches lock drift, forbidden patches, platform leaks, and sandbox regressions", () => {
  const root = makeFixture({
    "upstream.lock": JSON.stringify({
      commit: "shortsha",
      mygo: "v0.10.0",
      mygoCommit: "bad",
      nodeMacArm64Sha256: "not64",
    }),
    "shell/go.mod": "module test\nrequire github.com/egoist/mygo v0.9.0\n",
    "overlay/brand/brand.json": JSON.stringify({
      name: "T3 Code",
      version: "0.2.0",
      stageLabel: "Alpha",
      identifier: "cn.skykale.xtwork",
      repository: "oulkurt/Xtwork-v2",
      releaseRepository: "oulkurt/xiaotong-work-releases",
      supportUrl: "https://github.com/oulkurt/xiaotong-work-releases/issues",
      downloadUrl: "http://example.com/download",
      updateUrl: "https://example.com/updates",
    }),
    "runtime/pi/package.json": JSON.stringify({
      dependencies: { "@earendil-works/pi-coding-agent": "^1.5.2" },
    }),
    "im-bridge/package.json": JSON.stringify({
      dependencies: { "evil-pkg": "1.0.0" },
    }),
    "overlay/patches/051-a.patch": "+++ b/pnpm-lock.yaml\n+++ b/apps/desktop/main.ts\n",
    "overlay/patches/051-b.patch": "+++ b/packages/contracts/src/rpc.ts\n+  plugin.install: true,\n",
    "im-bridge/src/core/bad.ts": "export const p = 'feishu';\n",
    "im-bridge/src/platform/secrets.ts": "export function fileSecrets() {}\n",
    "runtime/secretStore.ts": "export const s = '@napi-rs/keyring';\n",
    "shell/main.go": "package main\nvar x = mygo.Secrets\nvar y = PreloadAllFrames: true\n",
    "shell/preload.js": "(init) => { window.desktopBridge = {}; }\n",
    "overlay/files/apps/web/src/components/plugins/PluginViewFrame.tsx": '<iframe sandbox="allow-scripts allow-same-origin" />\n',
    "overlay/files/apps/server/src/mcp/XtworkPluginService.ts": 'const VIEW_CSP = "default-src *";\n',
    "overlay/files/apps/server/src/im/XtworkImMcp.ts": "export const imToolAllowed = () => 'calendar__create';\n",
    "plugin-host/bad.go": 'package main\nimport "net/http"\n',
  });

  try {
    const { errors } = checkRepositoryInvariants(root);
    const rules = new Set(errors.map((e) => e.rule));
    for (const expected of [
      "lock-commit-sha",
      "lock-mygo-sha",
      "lock-node-sha256",
      "lock-mygo-parity",
      "brand-required-field",
      "brand-v2-isolation",
      "brand-update-prefix",
      "brand-public-url",
      "brand-support-url-target",
      "brand-formal-stage",
      "brand-leak",
      "pi-exact-pin",
      "im-bridge-dep-allowlist",
      "missing-license",
      "patch-forbidden-target",
      "patch-no-plugin-rpc",
      "duplicate-patch-prefix",
      "im-core-platform-agnostic",
      "no-plaintext-secret-fallback",
      "single-secret-store",
      "shell-no-mygo-secrets",
      "shell-preload-top-frame-only",
      "shell-telemetry-disabled",
      "preload-origin-guard",
      "preload-telemetry-disabled",
      "plugin-iframe-sandbox",
      "plugin-view-csp",
      "im-mcp-fail-closed",
      "plugin-host-no-network",
    ]) {
      assert.ok(rules.has(expected), `expected rule ${expected} in ${JSON.stringify([...rules])}`);
    }
    const missingLicenses = new Set(errors.filter((e) => e.rule === "missing-license").map((e) => e.file));
    for (const requiredLicense of [
      "overlay/files/apps/web/public/LICENSE.Allo",
      "overlay/files/apps/web/public/LICENSE.trazo",
      "overlay/files/apps/web/public/LICENSE.winkfold",
      "LICENSE.open-artifacts",
      "NOTICE.open-artifacts",
    ]) {
      assert.ok(
        missingLicenses.has(requiredLicense),
        `expected missing-license for ${requiredLicense} in ${JSON.stringify([...missingLicenses])}`,
      );
    }
    assert.equal(missingLicenses.has("overlay/files/apps/web/public/LICENSE.open-bot-avatar"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkDiffNoComments catches added comments while allowing directives, URLs in strings, and verified verbatim upstream files", () => {
  const diff = [
    "+++ b/plugin-host/sample.go",
    "@@ -1,0 +1,6 @@",
    "+//go:embed preload.js",
    "+// @effect-diagnostics nodeBuiltinImport:off",
    '+const u = "https://example.com/a//b"',
    "+// forbidden comment",
    "+const x = 1 /* block comment */",
    "+const ok = 2",
    "+++ b/runtime/pi/skills/pptx/scripts/apply_theme.js",
    "@@ -1,0 +1,2 @@",
    "+// upstream apache comment",
    "+const theme = 1;",
  ].join("\n");
  const withoutExempt = checkDiffNoComments(diff);
  assert.equal(withoutExempt.length, 3);
  const withExempt = checkDiffNoComments(diff, {
    exemptFiles: new Set(["runtime/pi/skills/pptx/scripts/apply_theme.js"]),
  });
  assert.equal(withExempt.length, 2);
  assert.equal(withExempt[0].line, 4);
  assert.equal(withExempt[1].line, 5);
});

test("open-artifacts security invariants flag statistics on, missing plugin inheritance, and dropped motion type", () => {
  const good = makeFixture({
    "overlay/files/apps/server/src/xtwork/artifactsService.ts":
      'const env = { OPEN_ARTIFACTS_STATISTICS: "off" };\nexport const layer = env;\n',
    "runtime/pi/launch-env.mjs": 'const inherited = new Set(["T3CODE_THREAD_ID", "OPEN_ARTIFACTS_PLUGIN"]);\n',
    "scripts/desktop-packaging.mjs":
      'export const OPEN_ARTIFACTS_PACKAGED_TYPES = [\n  "docs",\n  "slides",\n  "sheets",\n  "data",\n  "whiteboard",\n  "design",\n  "design-system",\n  "page",\n  "motion",\n];\n',
  });
  try {
    const cleanErrors = [];
    checkSecurityAndArchitectureBoundaries(good, cleanErrors);
    assert.deepEqual(cleanErrors, []);
  } finally {
    rmSync(good, { recursive: true, force: true });
  }

  const bad = makeFixture({
    "overlay/files/apps/server/src/xtwork/artifactsService.ts":
      'const env = { OPEN_ARTIFACTS_STATISTICS: "on" };\n',
    "runtime/pi/launch-env.mjs": 'const inherited = new Set(["T3CODE_THREAD_ID"]);\n',
    "scripts/desktop-packaging.mjs":
      'export const OPEN_ARTIFACTS_PACKAGED_TYPES = [\n  "docs",\n  "slides",\n  "sheets",\n  "data",\n  "whiteboard",\n  "design",\n  "design-system",\n  "page",\n];\n',
  });
  try {
    const errors = [];
    checkSecurityAndArchitectureBoundaries(bad, errors);
    const rules = new Set(errors.map((e) => e.rule));
    assert.equal(rules.has("open-artifacts-statistics-off"), true);
    assert.equal(rules.has("open-artifacts-plugin-inherited"), true);
    assert.equal(rules.has("open-artifacts-all-nine-types"), true);
  } finally {
    rmSync(bad, { recursive: true, force: true });
  }
});

test("checkOfficeSkillsProvenance detects restricted licenses, hash drift, and untracked files", () => {
  const apache = "Apache License\nVersion 2.0, January 2004\n";
  const skill = "---\nname: docx\ndescription: 文档\nlicense: Complete terms in LICENSE.txt\n---\n";
  const js = "// upstream comment\nmodule.exports = {};\n";
  const hash = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
  const root = makeFixture({
    "runtime/pi/skills/docx/LICENSE.txt": apache,
    "runtime/pi/skills/docx/SKILL.md": skill,
    "runtime/pi/skills/pptx/scripts/apply_theme.js": js,
    "runtime/pi/skills/OFFICE_SKILLS_PROVENANCE.json": JSON.stringify({
      upstreamCommit: "e4bb5d960d87126ff3b3a8af1a104b7db67560ba",
      upstreamLicense: "Apache-2.0",
      files: [
        {
          path: "runtime/pi/skills/docx/LICENSE.txt",
          upstreamPath: "skills/docx/LICENSE.txt",
          origin: "upstream-verbatim",
          sha256: hash(apache),
          upstreamSha256: hash(apache),
        },
        {
          path: "runtime/pi/skills/docx/SKILL.md",
          upstreamPath: "skills/docx/SKILL.md",
          origin: "upstream-modified",
          sha256: hash(skill),
          upstreamSha256: hash("upstream"),
        },
        {
          path: "runtime/pi/skills/pptx/scripts/apply_theme.js",
          upstreamPath: "skills/pptx/scripts/apply_theme.js",
          origin: "upstream-verbatim",
          sha256: hash(js),
          upstreamSha256: hash(js),
        },
      ],
    }),
  });
  try {
    const cleanErrors = [];
    const exempt = checkOfficeSkillsProvenance(root, cleanErrors);
    assert.deepEqual(cleanErrors, []);
    assert.equal(exempt.has("runtime/pi/skills/pptx/scripts/apply_theme.js"), true);
    assert.equal(exempt.has("runtime/pi/skills/docx/SKILL.md"), false);

    writeFileSync(join(root, "runtime/pi/skills/docx/LICENSE.txt"), "ADDITIONAL RESTRICTIONS\n");
    writeFileSync(join(root, "runtime/pi/skills/docx/extra.py"), "print(1)\n");
    const dirtyErrors = [];
    const dirtyExempt = checkOfficeSkillsProvenance(root, dirtyErrors);
    const rules = new Set(dirtyErrors.map((e) => e.rule));
    assert.equal(rules.has("office-skill-license"), true);
    assert.equal(rules.has("office-skill-restricted-license"), true);
    assert.equal(rules.has("office-skills-provenance"), true);
    assert.equal(dirtyExempt.has("runtime/pi/skills/docx/LICENSE.txt"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "runtime/pi/pi-shell scrubs product credentials before running child commands",
  { skip: process.platform === "win32" },
  () => {
  const piShell = join(REPO_ROOT, "runtime", "pi", "pi-shell");
  const childEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    XTWORK_MODEL_GATEWAY_TOKEN: "canary-gateway-secret",
    XTWORK_MODEL_UPSTREAM_KEY_FILE: "/tmp/canary-key",
    T3_MCP_BEARER_TOKEN: "canary-mcp-secret",
    T3_MCP_URL: "http://127.0.0.1:9999/mcp",
    SAFE_KEEP_VAR: "still-here",
  };
  const res = spawnSync("/bin/sh", [piShell, "-c", "env"], { encoding: "utf8", env: childEnv });
  assert.equal(res.status, 0, res.stderr || res.error?.message || "pi-shell failed");
  assert.equal(res.stdout.includes("canary-gateway-secret"), false);
  assert.equal(res.stdout.includes("canary-key"), false);
  assert.equal(res.stdout.includes("canary-mcp-secret"), false);
  assert.equal(res.stdout.includes("T3_MCP_URL="), false);
  assert.equal(res.stdout.includes("SAFE_KEEP_VAR=still-here"), true);
});

test("shell/preload.js injects desktopBridge only for matching top-level origin and disables telemetry", () => {
  const source = readFileSync(join(REPO_ROOT, "shell", "preload.js"), "utf8");
  const runPreload = ({ origin, initOrigin, isTop }) => {
    const win = {
      addEventListener: () => {},
      mygo: {
        call: () => Promise.resolve(0),
        on: () => () => {},
      },
    };
    win.top = isTop ? win : {};
    class FakeCSSStyleSheet {
      replaceSync() {}
    }
    const sandbox = {
      window: win,
      location: { origin },
      navigator: { language: "zh-CN" },
      document: { documentElement: null, adoptedStyleSheets: [], addEventListener: () => {} },
      CSSStyleSheet: FakeCSSStyleSheet,
      Object,
      Number,
      setTimeout,
      clearTimeout,
    };
    const fn = vm.runInNewContext(`(${source})`, sandbox);
    fn({
      origin: initOrigin,
      wsOrigin: "ws://127.0.0.1:43123",
      bootstrapToken: "tok",
      platform: "darwin",
      preferredLanguages: ["zh-CN"],
      backendLogPath: "/tmp/backend.log",
      branding: { baseName: "小瞳 Work", displayName: "小瞳 Work v2", stageLabel: "Latest" },
    });
    return win.desktopBridge;
  };

  const valid = runPreload({ origin: "http://127.0.0.1:43123", initOrigin: "http://127.0.0.1:43123", isTop: true });
  assert.ok(valid);
  assert.equal(valid.getRelayTelemetryEnabled(), false);
  assert.equal(
    runPreload({ origin: "https://evil.example", initOrigin: "http://127.0.0.1:43123", isTop: true }),
    undefined,
  );
  assert.equal(
    runPreload({ origin: "http://127.0.0.1:43123", initOrigin: "http://127.0.0.1:43123", isTop: false }),
    undefined,
  );
});
