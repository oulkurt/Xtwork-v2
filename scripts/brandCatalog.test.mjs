import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliCompressSync, gzipSync } from "node:zlib";
import {
  assertNoLeakedClientStaticBrand,
  assertNoLeakedRuntimeBrand,
  assertNoLeakedUserVisibleBrand,
  brandTranslationCatalog,
  buildBrandedMessageKeys,
  buildMcpToolRenamer,
  gtHashSource,
} from "./brandCatalog.mjs";
import { readJson, root, t3 } from "./project.mjs";

test("renames only declared built-in MCP tools, including provider-qualified calls", () => {
  const declarations = 'Tool.make("t3_thread_read", {})\nTool.make("delegate_task", {})';
  const rename = buildMcpToolRenamer(declarations);
  assert.equal(rename(declarations), 'Tool.make("thread_read", {})\nTool.make("delegate_task", {})');
  assert.equal(rename("tools.t3_thread_read.name"), "tools.thread_read.name");
  assert.equal(rename("mcp__t3-code__t3_thread_read"), "mcp__t3-code__thread_read");
  assert.equal(rename("mcp__t3_code_direct__t3_thread_read"), "mcp__t3_code_direct__thread_read");
  const untouched = "mcp__other__t3_thread_read extmcp__demo__t3_thread_read t3_thread_id t3_thread_read_total";
  assert.equal(rename(untouched), untouched);
  assert.throws(() => buildMcpToolRenamer(declarations + '\nTool.make("thread_read", {})'), /Duplicate.*thread_read/);
});

test("gtHashSource matches ICU strings, JSX strings, and JSX array/object entries", () => {
  const enCatalog = JSON.parse(
    execFileSync("git", ["-C", t3, "show", "HEAD:apps/web/src/i18n/translations/en.json"], {
      encoding: "utf8",
    }),
  );

  // ICU string entry from upstream catalog
  assert.equal(enCatalog["a11d4c010567faac"], "Restart T3 Code on this device.");
  assert.equal(
    gtHashSource({ source: enCatalog["a11d4c010567faac"], dataFormat: "ICU" }),
    "a11d4c010567faac",
  );
  // JSX entries (including arrays/objects with Branch/Var metadata)
  for (const key of ["33194f3e1b80f838", "3683040758069062", "d783af11f0615e84"]) {
    assert.ok(key in enCatalog, `Expected upstream JSX key ${key}`);
    assert.equal(gtHashSource({ source: enCatalog[key], dataFormat: "JSX" }), key);
  }
});

test("buildBrandedMessageKeys remaps all upstream T3 Code, T3 thread, and bare T3 entries and updates zh.json", () => {
  const enCatalog = JSON.parse(
    execFileSync("git", ["-C", t3, "show", "HEAD:apps/web/src/i18n/translations/en.json"], {
      encoding: "utf8",
    }),
  );
  const zhCatalog = JSON.parse(
    execFileSync("git", ["-C", t3, "show", "HEAD:apps/web/src/i18n/translations/zh.json"], {
      encoding: "utf8",
    }),
  );
  const overlayZh = readJson(join(root, ".build/t3code/apps/web/src/i18n/translations/zh.json"));
  const overlayEn = readJson(join(root, ".build/t3code/apps/web/src/i18n/translations/en.json"));
  assert.ok(overlayZh);
  assert.ok(overlayEn);

  const multipleAccountsKey = gtHashSource({
    source: [
      "We do not recommend managing multiple ",
      { i: 1, k: "_gt_value_1", v: "v" },
      " accounts in 小瞳 Work.",
    ],
    dataFormat: "JSX",
  });
  assert.deepEqual(overlayZh[multipleAccountsKey], [
    "我们不建议在 小瞳 Work 中管理多个 ",
    { i: 1, k: "_gt_value_1", v: "v" },
    " 账户。",
  ]);
  assert.equal(Object.hasOwn(overlayZh, "73da41e93823fd71"), false);
  assert.equal(Object.hasOwn(overlayEn, "73da41e93823fd71"), false);
  for (const removedStarKey of [
    "88b4d905ceab8dd2",
    "a3b65ac8567c151f",
    "eaaab38a83bf32cf",
    "a76da92cec318964",
    "7ffe3705e7b0ed0b",
    "4c58cf06d9a4496c",
    "c9adc3a2074f12ce",
    "48df7d91212b39a2",
  ]) {
    assert.equal(Object.hasOwn(overlayZh, removedStarKey), false, `Unexpected star key ${removedStarKey} in zh.json`);
    assert.equal(Object.hasOwn(overlayEn, removedStarKey), false, `Unexpected star key ${removedStarKey} in en.json`);
  }
  assert.equal(overlayZh["627b9319f42ac2d5"], "打开 GitHub");

  const pairs = buildBrandedMessageKeys(enCatalog, "小瞳 Work");
  assert.equal(pairs.length, 284);

  const brandedEn = brandTranslationCatalog(enCatalog, "小瞳 Work", pairs);
  const brandedZh = brandTranslationCatalog(zhCatalog, "小瞳 Work", pairs);

  assert.equal(brandedEn["1b8c5c84222ed138"], "List threads");
  assert.equal(overlayZh["1b8c5c84222ed138"], "列出对话");
  assert.equal(overlayZh["55cb2eb842d7b91b"], "列出对话");
  assert.equal(overlayZh[gtHashSource({ source: "Skills", dataFormat: "ICU" })], "技能");
  assert.equal(overlayZh["1f9cf5bf4b81c465"].includes("已知的小瞳 Work 操作"), true);
  assert.equal(overlayZh["207267a58d3542ba"].includes("小瞳 Work 会请求不保留数据"), true);
  assert.equal(overlayZh["207267a58d3542ba"].includes("OpenRouter"), true);
  assert.equal(brandedEn[pairs.find(([old]) => old === "41bf44b0cfbc4394")?.[1] ?? ""], "Path to the 小瞳 Agent binary.");
  assert.equal(brandedZh[pairs.find(([old]) => old === "41bf44b0cfbc4394")?.[1] ?? ""], "小瞳 Agent可执行文件的路径。");

  for (const [oldKey, newKey] of pairs) {
    assert.notEqual(newKey, oldKey);
    assert.ok(Object.hasOwn(brandedEn, newKey), `Missing ${newKey} in branded en.json`);
    assert.equal(
      JSON.stringify(brandedEn[newKey]).includes("T3 Code"),
      false,
      `Found leftover T3 Code in ${newKey}`,
    );
    assert.equal(
      JSON.stringify(brandedEn[newKey]).includes("T3 thread"),
      false,
      `Found leftover T3 thread in ${newKey}`,
    );
    assert.equal(
      JSON.stringify(brandedEn[newKey]).includes("T3 Connect"),
      false,
      `Found leftover T3 Connect in ${newKey}`,
    );
    if (Object.hasOwn(zhCatalog, oldKey)) {
      assert.ok(Object.hasOwn(brandedZh, newKey), `Missing ${newKey} in branded zh.json`);
      assert.equal(
        JSON.stringify(brandedZh[newKey]).includes("T3 Code"),
        false,
        `Found leftover T3 Code in zh ${newKey}`,
      );
      assert.equal(
        JSON.stringify(brandedZh[newKey]).includes("T3 对话"),
        false,
        `Found leftover T3 对话 in zh ${newKey}`,
      );
      assert.equal(
        JSON.stringify(brandedZh[newKey]).includes("T3 Connect"),
        false,
        `Found leftover T3 Connect in zh ${newKey}`,
      );
    }
  }
});

test("assertNoLeakedUserVisibleBrand rejects leaked server, prompt, SVG, and UI strings and ignores clean bundles", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-brand-leak-"));
  try {
    const cleanFile = join(dir, "bundle.mjs");
    writeFileSync(cleanFile, 'export const msg = "小瞳 Work could not confirm";\n');
    assert.doesNotThrow(() => assertNoLeakedUserVisibleBrand(dir));

    for (const leaked of [
      'export const msg = "T3 Code could not confirm that your answer reached the agent.";\n',
      'export const msg = "## T3 Code orchestration";\n',
      'export const msg = "<t3_code_instructions>";\n',
      'export const msg = "List T3 threads";\n',
      'export const msg = "Used t3 code integration";\n',
      'export const msg = "A T3 Code user is having a problem";\n',
      'export const msg = "This shell cannot reach T3 Code\'s device connection at 127.0.0.1:1";\n',
      'export const msg = "Example Corp manages T3 Code updates.";\n',
      'export const msg = "Explicit T3 Code data directory";\n',
      'export const msg = "Run T3 Code in this terminal, with no browser.";\n',
      'export const msg = "This host is ready for T3\'s browser.";\n',
      'export const msg = "Authentication required. Open T3 Code using the pairing URL.";\n',
      'export const msg = "T3 could not install its headless browser: failed";\n',
      'export const msg = "<displayName>T3 Code</displayName>";\n',
      'export const msg = "Choose another T3 home with --base-dir.";\n',
      'export const html = "<div class=\\"brand\\"><strong>T3</strong> Code</div>";\n',
      'export const msg = "do not run T3 with sudo.";\n',
      'export const msg = "Process 1 is not a signalable T3 backend descendant.";\n',
      'export const msg = "Start T3 to publish agent activity";\n',
      'export const msg = "Restart T3 and retry.";\n',
      'export const msg = "The T3 runtime path cannot be used";\n',
      'export const msg = "T3 environment";\n',
      'export const msg = "The T3 relay client is required";\n',
      'export const msg = "T3 Code ssh-askpass invoked without T3_SSH_AUTH_SECRET.";\n',
      'export const o = { agent_name_hint: "T3 Code" };\n',
      'const CODEX_AGENT_NAME_HINT = "T3 Code";\n',
      'const CODEX_CLIENT_TITLE = "T3 Code";\n',
      'const PEER_LINK_CLIENT_BRAND = "T3 Code";\n',
      'export const msg = "Needs T3 Connect";\n',
      'export const msg = "需要 T3 Connect";\n',
      'export const msg = "Approve and revoke devices that reach this host through T3 Connect.";\n',
      'export const msg = "Allow access through T3 Connect with your T3 account.";\n',
      'export const svg = "M33.4509 93V47.56H15.5309V37H64.3309";\n',
      'export const pi = "Path to the Pi coding agent binary.";\n',
      'export const piDefault = "Pi default";\n',
      'export const piLabel = { label: "Pi" };\n',
      'export const piSvg = "M165.29 165.29H517.36V400H400V517.36";\n',
    ]) {
      writeFileSync(cleanFile, leaked);
      assert.throws(() => assertNoLeakedUserVisibleBrand(dir));
    }
    writeFileSync(cleanFile, 'export const serverRepo = "pingdotgg/t3code";\n');
    assert.doesNotThrow(() => assertNoLeakedUserVisibleBrand(dir));
    mkdirSync(join(dir, "client", "assets"), { recursive: true });
    for (const clientLeak of [
      'export const starEn = "Enjoying 小瞳 Work?";\n',
      'export const starDesc = "Give us a star on GitHub to let us know!";\n',
      'export const starZh = "喜欢 小瞳 Work 吗？";\n',
      'export const starKey = "t3code:github-star-prompt:sent";\n',
      'export const repo = "https://github.com/pingdotgg/t3code";\n',
    ]) {
      writeFileSync(join(dir, "client", "assets", "app.js"), clientLeak);
      assert.throws(() => assertNoLeakedUserVisibleBrand(dir));
    }
    rmSync(join(dir, "client"), { recursive: true, force: true });
    writeFileSync(cleanFile, 'export const clean = "小瞳 Work";\n');
    const cleanGz = join(dir, "clean.js.gz");
    writeFileSync(cleanGz, gzipSync(Buffer.from('export const ok = "小瞳 Work";\n', "utf8")));
    assert.doesNotThrow(() => assertNoLeakedUserVisibleBrand(dir));
    rmSync(cleanGz);
    const compressedLeak = 'export const msg = "The T3 Code server failed";\n';
    writeFileSync(join(dir, "leaked.js.gz"), gzipSync(Buffer.from(compressedLeak, "utf8")));
    assert.throws(() => assertNoLeakedUserVisibleBrand(dir));
    rmSync(join(dir, "leaked.js.gz"));
    writeFileSync(join(dir, "leaked.js.br"), brotliCompressSync(Buffer.from(compressedLeak, "utf8")));
    assert.throws(() => assertNoLeakedUserVisibleBrand(dir));
    rmSync(join(dir, "leaked.js.br"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertNoLeakedClientStaticBrand rejects star prompt copy and pingdotgg/t3code in client bundles while skipping license files", () => {
  const dir = mkdtempSync(join(tmpdir(), "xtwork-client-brand-leak-"));
  try {
    mkdirSync(join(dir, "assets"), { recursive: true });
    writeFileSync(join(dir, "third-party-licenses.json"), '{"repo":"https://github.com/pingdotgg/t3code"}\n');
    writeFileSync(join(dir, "LICENSE.T3-Code"), "pingdotgg/t3code\n");
    writeFileSync(join(dir, "assets", "main.js"), 'export const repo = "oulkurt/xiaotong-work-releases";\n');
    assert.doesNotThrow(() => assertNoLeakedClientStaticBrand(dir));

    for (const leaked of [
      'export const msg = "Enjoying 小瞳 Work?";\n',
      'export const msg = "Give us a star on GitHub to let us know!";\n',
      'export const msg = "喜欢 小瞳 Work 吗？";\n',
      'export const repo = "https://github.com/pingdotgg/t3code";\n',
    ]) {
      writeFileSync(join(dir, "assets", "main.js"), leaked);
      assert.throws(() => assertNoLeakedClientStaticBrand(dir));
    }

    writeFileSync(join(dir, "assets", "main.js"), 'export const ok = true;\n');
    writeFileSync(
      join(dir, "assets", "chunk.js.gz"),
      gzipSync(Buffer.from('export const url = "https://github.com/pingdotgg/t3code/releases";\n', "utf8")),
    );
    assert.throws(() => assertNoLeakedClientStaticBrand(dir));
    rmSync(join(dir, "assets", "chunk.js.gz"));
    assert.doesNotThrow(() => assertNoLeakedClientStaticBrand(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertNoLeakedRuntimeBrand validates bundled XiaoTong runtime prompt and skills", () => {
  assert.doesNotThrow(() => assertNoLeakedRuntimeBrand(join(root, "runtime", "pi")));

  const dir = mkdtempSync(join(tmpdir(), "xtwork-runtime-brand-"));
  try {
    mkdirSync(join(dir, "skills", "demo"), { recursive: true });
    writeFileSync(join(dir, "system-prompt.md"), "# 小瞳 Agent\n");
    writeFileSync(join(dir, "skills", "demo", "SKILL.md"), "---\nname: demo\n---\nOK\n");
    assert.doesNotThrow(() => assertNoLeakedRuntimeBrand(dir));

    writeFileSync(join(dir, "skills", "demo", "SKILL.md"), "Use $PROMA_CLI here\n");
    assert.throws(() => assertNoLeakedRuntimeBrand(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all bundled runtime skills provide Chinese-readable frontmatter descriptions", () => {
  const skillsDir = join(root, "runtime", "pi", "skills");
  const skillDirs = readdirSync(skillsDir, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  assert.ok(skillDirs.length > 0, "Expected at least one bundled runtime skill");

  for (const entry of skillDirs) {
    const skillPath = join(skillsDir, entry.name, "SKILL.md");
    const raw = readFileSync(skillPath, "utf8");
    const frontmatterMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    assert.ok(frontmatterMatch, `${entry.name}/SKILL.md must start with YAML frontmatter`);
    const descMatch = frontmatterMatch[1].match(/^description\s*:\s*(.+)$/m);
    assert.ok(descMatch, `${entry.name}/SKILL.md must declare a frontmatter description`);
    const desc = descMatch[1].trim();
    assert.match(
      desc,
      /[\u4e00-\u9fff]/,
      `${entry.name}/SKILL.md description must include Chinese for desktop readability`,
    );
  }
});
