import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const kitDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(kitDir, "..");
const todoHtmlPath = join(repoRoot, "plugins", "todo", "ui", "todo.html");
const iconsJsonPath = join(kitDir, "dist", "todo-plugin-icons.json");

const icons = JSON.parse(readFileSync(iconsJsonPath, "utf8"));
const entries = Object.entries(icons)
  .map(([key, svg]) => `    ${key}: '${svg.replaceAll("'", "\\'")}',`)
  .join("\n");
const replacement = `  const ICONS = {\n${entries}\n  };`;

const html = readFileSync(todoHtmlPath, "utf8");
const blockRegex = /  const ICONS = \{[\s\S]*?\n  \};/;
if (!blockRegex.test(html)) {
  throw new Error("Could not locate const ICONS block in plugins/todo/ui/todo.html");
}

const nextHtml = html.replace(blockRegex, replacement);
if (nextHtml !== html) {
  writeFileSync(todoHtmlPath, nextHtml);
  console.log(`Updated ${Object.keys(icons).length} Kubai Line SVGs in plugins/todo/ui/todo.html.`);
} else {
  console.log("plugins/todo/ui/todo.html icons already up to date.");
}
