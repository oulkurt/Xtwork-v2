import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const rootDir = dirname(fileURLToPath(import.meta.url));
const outFile = join(rootDir, "dist", "cm6.mjs");
mkdirSync(dirname(outFile), { recursive: true });

await build({
  entryPoints: [join(rootDir, "src", "index.mjs")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  legalComments: "none",
  outfile: outFile,
});
