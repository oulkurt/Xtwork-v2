import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { LUCIDE_TO_KUBAI_ALIASES } from "./src/aliasMap.mjs";
import { TODO_PLUGIN_ICON_MAP } from "./src/pluginIcons.mjs";

const kitDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(kitDir, "..");

function toPascal(name) {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

test("LUCIDE_TO_KUBAI_ALIASES targets valid kebab-case Kubai names without self-loops", () => {
  const entries = Object.entries(LUCIDE_TO_KUBAI_ALIASES);
  assert.ok(entries.length >= 60);
  for (const [alias, target] of entries) {
    assert.match(alias, /^[A-Z][A-Za-z0-9]*$/);
    assert.match(target, /^[a-z0-9-]+$/);
    assert.notEqual(toPascal(target), alias);
  }
});

test("TODO_PLUGIN_ICON_MAP covers all 24 todo.html icon keys", () => {
  const todoHtml = readFileSync(join(repoRoot, "plugins", "todo", "ui", "todo.html"), "utf8");
  const expectedKeys = Object.keys(TODO_PLUGIN_ICON_MAP);
  assert.equal(expectedKeys.length, 24);
  for (const key of expectedKeys) {
    assert.ok(todoHtml.includes(`${key}:`), `todo.html must define icon key ${key}`);
  }
  const svgTags = todoHtml.match(/<svg\b[^>]*>/g) ?? [];
  assert.equal(svgTags.length, expectedKeys.length);
  for (const tag of svgTags) {
    assert.ok(tag.includes("kubai-line"), `raw non-Kubai svg found in todo.html: ${tag}`);
  }
});

test("built dist exports all aliases, icons dictionary, and todo plugin SVGs when built", () => {
  const distIndex = join(kitDir, "dist", "index.mjs");
  const distIconsMap = join(kitDir, "dist", "icons-map.mjs");
  const distHero = join(kitDir, "dist", "hero.mjs");
  const distPluginJson = join(kitDir, "dist", "todo-plugin-icons.json");
  if (!existsSync(distIndex)) return;

  assert.ok(existsSync(distHero), "dist/hero.mjs must be emitted");
  const heroSource = readFileSync(distHero, "utf8");
  for (const name of ["file-text", "lightbulb", "message-circle", "search"]) {
    assert.ok(heroSource.includes(name), `missing layered hero icon ${name}`);
  }

  const indexSource = readFileSync(distIndex, "utf8");
  assert.ok(indexSource.includes("createLucideIcon"));
  assert.ok(indexSource.includes("KubaiIcon"));
  for (const alias of Object.keys(LUCIDE_TO_KUBAI_ALIASES)) {
    assert.ok(indexSource.includes(`as ${alias},`), `missing export ${alias}`);
    assert.ok(indexSource.includes(`as ${alias}Icon`), `missing export ${alias}Icon`);
  }

  const mapSource = readFileSync(distIconsMap, "utf8");
  assert.ok(!mapSource.includes("createLucideIcon"));

  const pluginSvgs = JSON.parse(readFileSync(distPluginJson, "utf8"));
  const todoHtml = readFileSync(join(repoRoot, "plugins", "todo", "ui", "todo.html"), "utf8");
  for (const key of Object.keys(TODO_PLUGIN_ICON_MAP)) {
    assert.ok(pluginSvgs[key].includes('class="ico'), `missing ico class on ${key}`);
    assert.ok(pluginSvgs[key].includes("kubai-line"), `missing kubai-line class on ${key}`);
    assert.ok(todoHtml.includes(pluginSvgs[key]), `todo.html drifted from generated Kubai SVG for ${key}`);
  }
});
