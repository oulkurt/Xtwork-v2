import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const kitDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(kitDir, "..");

function walkTs(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const distIndexPath = join(kitDir, "dist", "index.mjs");
if (!existsSync(distIndexPath)) {
  throw new Error("kubai-icons-kit/dist/index.mjs not found; run node kubai-icons-kit/build.mjs first");
}

const indexSource = readFileSync(distIndexPath, "utf8");
const exportedSymbols = new Set();
for (const match of indexSource.matchAll(/\bas\s+([A-Za-z0-9_]+)\b/g)) {
  exportedSymbols.add(match[1]);
}
for (const match of indexSource.matchAll(/export\s+\{\s*([^}]+)\s*\}/g)) {
  for (const part of match[1].split(",")) {
    const tokens = part.trim().split(/\s+as\s+/);
    const name = (tokens[1] ?? tokens[0]).trim();
    if (name) exportedSymbols.add(name);
  }
}

const t3WebSrc = join(repoRoot, ".build", "t3code", "apps", "web", "src");
const overlayWebSrc = join(repoRoot, "overlay", "files", "apps", "web", "src");
const scanDir = existsSync(t3WebSrc) ? t3WebSrc : overlayWebSrc;

const usedSymbols = new Set();
let fileCount = 0;
for (const file of walkTs(scanDir)) {
  const source = readFileSync(file, "utf8");
  let matched = false;
  for (const match of source.matchAll(/import\s+(type\s+)?\{([^}]+)\}\s+from\s+["']lucide-react["']/g)) {
    if (match[1]) continue;
    matched = true;
    for (const part of match[2].split(",")) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith("type ")) continue;
      const sym = trimmed.split(/\s+as\s+/)[0].trim();
      if (sym) usedSymbols.add(sym);
    }
  }
  if (matched) fileCount += 1;
}

const missing = [...usedSymbols].filter((sym) => !exportedSymbols.has(sym)).sort();
if (missing.length > 0) {
  console.error(`Missing ${missing.length} lucide-react exports in kubai-icons-kit:`, missing.join(", "));
  process.exit(1);
}

console.log(`Audit passed: ${usedSymbols.size}/${usedSymbols.size} lucide-react value imports across ${fileCount} files resolved in kubai-icons-kit.`);
