import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ALL_AVATARS } from "@winkfold/avatars/core";
import { build } from "esbuild";
import { findSticker } from "trazo-stickers/svg";
import { CURATED_TRAZO_STICKERS } from "./src/curatedStickers.mjs";

const rootDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(rootDir, "dist");
const fontsOutDir = join(distDir, "fonts");
const winkfoldPacks = [...new Set(ALL_AVATARS.map((entry) => entry.pack))];

const seenIds = new Set();
const curatedDefs = [];
for (const entry of CURATED_TRAZO_STICKERS) {
  if (seenIds.has(entry.id)) {
    throw new Error(`Duplicate curated Trazo sticker ID: ${entry.id}`);
  }
  seenIds.add(entry.id);
  const def = findSticker(entry.id);
  if (!def) {
    throw new Error(`Missing Trazo sticker definition for ID "${entry.id}"`);
  }
  if (def.category === "characters") {
    throw new Error(`Forbidden third-party character sticker included: ${entry.id}`);
  }
  curatedDefs.push({
    id: entry.id,
    labelZh: entry.labelZh,
    labelEn: entry.labelEn,
    group: entry.group,
    category: def.category,
    def,
  });
}

const alloFontSrc = join(rootDir, "node_modules", "allo-font", "fonts", "webfonts", "AlloVariable.woff2");
if (!existsSync(alloFontSrc)) {
  throw new Error(`Missing AlloVariable.woff2 at ${alloFontSrc}`);
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(fontsOutDir, { recursive: true });

await build({
  entryPoints: [join(rootDir, "src", "winkfoldEntry.mjs")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  external: ["react", "react-dom", "react/jsx-runtime"],
  outfile: join(distDir, "winkfold.mjs"),
});

const generatedTrazoSource = [
  'import { Sticker } from "trazo-stickers/scribble";',
  "export const TrazoSticker = Sticker;",
  `export const TRAZO_CURATED_STICKERS = ${JSON.stringify(curatedDefs)};`,
  "const BY_ID = new Map(TRAZO_CURATED_STICKERS.map((entry) => [entry.id, entry]));",
  "export function findCuratedTrazoSticker(id) {",
  "  return BY_ID.get(id);",
  "}",
  "",
].join("\n");

await build({
  stdin: {
    contents: generatedTrazoSource,
    resolveDir: rootDir,
    sourcefile: "trazo-generated.mjs",
    loader: "js",
  },
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  external: ["react", "react-dom", "react/jsx-runtime"],
  outfile: join(distDir, "trazo.mjs"),
});

cpSync(alloFontSrc, join(fontsOutDir, "AlloVariable.woff2"));

writeFileSync(
  join(distDir, "winkfold.d.mts"),
  [
    'import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from "react";',
    `export type WinkfoldAvatarPack = ${winkfoldPacks.map((pack) => JSON.stringify(pack)).join(" | ")};`,
    'export type WinkfoldAvatarMotion = "auto" | "hover" | "always" | "off";',
    'export type WinkfoldAvatarShape = "auto" | "circle" | "squircle" | "square";',
    'export type WinkfoldProfileReaction = "delight" | "curious" | "sleepy";',
    "export interface WinkfoldCompiledAvatar {",
    "  readonly id: string;",
    "  readonly slug: string;",
    "  readonly pack: WinkfoldAvatarPack;",
    "  readonly name: string;",
    "  readonly viewBox: string;",
    "  readonly defaultBg: string;",
    "  readonly defaultInk?: string;",
    "}",
    "export interface WinkfoldAvatarProps extends Omit<SVGProps<SVGSVGElement>, \"name\" | \"color\" | \"children\" | \"title\" | \"width\" | \"height\"> {",
    "  readonly name?: string;",
    "  readonly variant?: WinkfoldAvatarPack | \"all\";",
    "  readonly avatar?: string;",
    "  readonly size?: number | string;",
    "  readonly colors?: readonly string[] | string;",
    "  readonly shape?: WinkfoldAvatarShape;",
    "  readonly square?: boolean;",
    "  readonly motion?: WinkfoldAvatarMotion;",
    "  readonly interactive?: boolean;",
    "  readonly reaction?: WinkfoldProfileReaction | null;",
    "  readonly background?: string;",
    "  readonly title?: boolean | string;",
    "  readonly embedStyles?: boolean | \"inline\";",
    "  readonly \"data-wf-active\"?: \"true\";",
    "}",
    "export declare const WinkfoldAvatar: ForwardRefExoticComponent<Omit<WinkfoldAvatarProps, \"ref\"> & RefAttributes<SVGSVGElement>>;",
    "export declare const WINKFOLD_ALL_AVATARS: readonly WinkfoldCompiledAvatar[];",
    "export declare const WINKFOLD_PALETTES: Readonly<Record<string, readonly string[]>>;",
    "export declare function winkfoldHashSeed(input: string): number;",
    "",
  ].join("\n"),
);

writeFileSync(
  join(distDir, "trazo.d.mts"),
  [
    'import type { ComponentType, SVGProps } from "react";',
    'export type TrazoStickerGroup = "sparks" | "nature" | "critters" | "treats";',
    "export interface TrazoStickerLayer {",
    "  readonly d: string;",
    "  readonly fill: string;",
    "}",
    "export interface TrazoStickerDef {",
    "  readonly id: string;",
    "  readonly componentName: string;",
    "  readonly name: string;",
    "  readonly category: string;",
    "  readonly mixColor: string;",
    "  readonly tags: readonly string[];",
    "  readonly viewBox: string;",
    "  readonly d: string;",
    "  readonly layers?: readonly TrazoStickerLayer[];",
    "}",
    "export interface CuratedTrazoStickerEntry {",
    "  readonly id: string;",
    "  readonly labelZh: string;",
    "  readonly labelEn: string;",
    "  readonly group: TrazoStickerGroup;",
    "  readonly category: string;",
    "  readonly def: TrazoStickerDef;",
    "}",
    "export interface TrazoStickerProps extends Omit<SVGProps<SVGSVGElement>, \"color\" | \"children\"> {",
    "  readonly def: TrazoStickerDef;",
    "  readonly size?: number;",
    "  readonly color?: string;",
    "  readonly rotate?: number;",
    "  readonly title?: string;",
    "}",
    "export declare const TrazoSticker: ComponentType<TrazoStickerProps>;",
    "export declare const TRAZO_CURATED_STICKERS: readonly CuratedTrazoStickerEntry[];",
    "export declare function findCuratedTrazoSticker(id: string): CuratedTrazoStickerEntry | undefined;",
    "",
  ].join("\n"),
);

writeFileSync(
  join(distDir, "package.json"),
  `${JSON.stringify({ name: "xtwork-brand-assets-vendor", type: "module", sideEffects: false }, null, 2)}\n`,
);

console.log(`Built ${ALL_AVATARS.length} Winkfold avatars in ${winkfoldPacks.length} packs + ${curatedDefs.length} curated Trazo stickers + AlloVariable.woff2.`);
