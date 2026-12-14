import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { lineIconMarkup } from "kubai-icons/runtime";
import { LUCIDE_TO_KUBAI_ALIASES } from "./src/aliasMap.mjs";
import { TODO_PLUGIN_ICON_MAP } from "./src/pluginIcons.mjs";

const rootDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(rootDir, "dist");
const iconsOutDir = join(distDir, "icons");
const kubaiCoreDir = join(rootDir, "node_modules", "kubai-icons", "dist");
const kubaiLineIconsDir = join(kubaiCoreDir, "line", "icons");
const lineCatalog = JSON.parse(readFileSync(join(kubaiCoreDir, "line", "icons.json"), "utf8"));

function toPascal(name) {
  return name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

const availableNames = new Set(lineCatalog.map((entry) => entry.name));

for (const [alias, target] of Object.entries(LUCIDE_TO_KUBAI_ALIASES)) {
  if (!availableNames.has(target)) {
    throw new Error(`Missing Kubai Line icon target "${target}" for alias "${alias}"`);
  }
}

for (const [key, spec] of Object.entries(TODO_PLUGIN_ICON_MAP)) {
  if (!availableNames.has(spec.name)) {
    throw new Error(`Missing Kubai Line icon target "${spec.name}" for todo plugin key "${key}"`);
  }
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(iconsOutDir, { recursive: true });

await build({
  entryPoints: [join(rootDir, "src", "compatRuntime.mjs")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  external: ["react", "react-dom", "react/jsx-runtime"],
  outfile: join(distDir, "runtime.mjs"),
});

await build({
  entryPoints: [join(rootDir, "src", "heroIcons.mjs")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  external: ["react", "react-dom", "react/jsx-runtime", "./runtime.mjs"],
  outfile: join(distDir, "hero.mjs"),
});

writeFileSync(
  join(distDir, "hero.d.ts"),
  [
    'import type { ComponentType, CSSProperties, SVGProps } from "react";',
    'export type HeroIconName = "file-text" | "lightbulb" | "message-circle" | "search";',
    "export type HeroIconProps = SVGProps<SVGSVGElement> & {",
    "  size?: number | string;",
    "  color?: string;",
    '  variant?: "color" | "soft";',
    '  trigger?: "hover" | "parent" | "auto" | "none";',
    "  style?: CSSProperties;",
    "};",
    "export declare const HERO_ICONS: Readonly<Record<HeroIconName, ComponentType<HeroIconProps>>>;",
    "",
  ].join("\n"),
);

writeFileSync(
  join(distDir, "package.json"),
  `${JSON.stringify({ name: "xtwork-kubai-icons-vendor", type: "module", sideEffects: false }, null, 2)}\n`,
);

const indexLines = [
  'export { KubaiIcon, createCompatIcon, createLucideIcon } from "./runtime.mjs";',
  'export { icons } from "./icons-map.mjs";',
];
const mapImports = [];
const mapEntries = [];
const pureTag = `${String.fromCharCode(47, 42)} @__PURE__ ${String.fromCharCode(42, 47)}`;

const sortedNames = [...availableNames].sort();
for (const name of sortedNames) {
  const iconMod = await import(pathToFileURL(join(kubaiLineIconsDir, `${name}.js`)).href);
  const iconData = iconMod.default;
  const pascal = toPascal(name);
  writeFileSync(
    join(iconsOutDir, `${name}.mjs`),
    `import { createCompatIcon } from "../runtime.mjs";\nexport default ${pureTag} createCompatIcon(${JSON.stringify(iconData)});\n`,
  );
  indexLines.push(`export { default as ${pascal}, default as ${pascal}Icon } from "./icons/${name}.mjs";`);
  mapImports.push(`import ${pascal} from "./icons/${name}.mjs";`);
  mapEntries.push(`  ${pascal},`);
}

for (const [alias, target] of Object.entries(LUCIDE_TO_KUBAI_ALIASES)) {
  if (toPascal(target) === alias) continue;
  indexLines.push(`export { default as ${alias}, default as ${alias}Icon } from "./icons/${target}.mjs";`);
}

writeFileSync(join(distDir, "index.mjs"), `${indexLines.join("\n")}\n`);
writeFileSync(
  join(distDir, "icons-map.mjs"),
  `${mapImports.join("\n")}\nexport const icons = {\n${mapEntries.join("\n")}\n};\n`,
);

const todoPluginSvgs = {};
for (const [key, spec] of Object.entries(TODO_PLUGIN_ICON_MAP)) {
  const iconMod = await import(pathToFileURL(join(kubaiLineIconsDir, `${spec.name}.js`)).href);
  const iconData = iconMod.default;
  const inner = lineIconMarkup(iconData, { strokeWidth: 1.75, variant: "solid-tint" }).replace(/__K__/g, `kt_${key}`);
  todoPluginSvgs[key] = `<svg class="${spec.className} kubai-icon kubai-line" viewBox="${iconData.viewBox}" fill="none" overflow="visible" aria-hidden="true">${inner}</svg>`;
}

writeFileSync(join(distDir, "todo-plugin-icons.json"), `${JSON.stringify(todoPluginSvgs, null, 2)}\n`);
console.log(`Built ${sortedNames.length} Kubai Line icons + ${Object.keys(LUCIDE_TO_KUBAI_ALIASES).length} Lucide aliases + ${Object.keys(todoPluginSvgs).length} plugin SVGs.`);
