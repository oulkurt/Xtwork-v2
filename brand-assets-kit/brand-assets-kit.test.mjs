import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CURATED_TRAZO_STICKERS } from "./src/curatedStickers.mjs";

const kitDir = dirname(fileURLToPath(import.meta.url));

test("CURATED_TRAZO_STICKERS has 41 unique entries with valid groups and labels", () => {
  assert.equal(CURATED_TRAZO_STICKERS.length, 41);
  const ids = new Set();
  const allowedGroups = new Set(["sparks", "nature", "critters", "treats"]);
  for (const entry of CURATED_TRAZO_STICKERS) {
    assert.match(entry.id, /^[a-z0-9-]+$/);
    assert.ok(!ids.has(entry.id), `duplicate curated sticker ID: ${entry.id}`);
    ids.add(entry.id);
    assert.ok(entry.labelZh.trim().length > 0);
    assert.ok(entry.labelEn.trim().length > 0);
    assert.ok(allowedGroups.has(entry.group), `unexpected group ${entry.group}`);
  }
  assert.ok(ids.has("exclamation-mark"), "exclamation-mark must be included in curated stickers");
  assert.equal(
    CURATED_TRAZO_STICKERS.at(-1)?.id,
    "exclamation-mark",
    "exclamation-mark must be appended at the end to preserve existing sticker indices",
  );
});

test("built brand-assets-kit dist bundles the complete Winkfold catalog, 41 non-IP Trazo stickers, and Allo font", async () => {
  const winkfoldBundle = join(kitDir, "dist", "winkfold.mjs");
  const trazoBundle = join(kitDir, "dist", "trazo.mjs");
  const alloFont = join(kitDir, "dist", "fonts", "AlloVariable.woff2");
  if (!existsSync(winkfoldBundle)) return;

  assert.ok(existsSync(trazoBundle), "dist/trazo.mjs must be emitted");
  assert.ok(existsSync(alloFont), "dist/fonts/AlloVariable.woff2 must be emitted");

  const winkfoldSource = readFileSync(winkfoldBundle, "utf8");
  const { ALL_AVATARS } = await import("@winkfold/avatars/core");
  assert.equal(new Set(ALL_AVATARS.map((entry) => entry.id)).size, 163);
  for (const { id } of ALL_AVATARS) {
    assert.ok(winkfoldSource.includes(`"${id}"`), `missing Winkfold avatar ${id}`);
  }

  const trazoSource = readFileSync(trazoBundle, "utf8");
  assert.ok(!trazoSource.includes('"category":"characters"'), "third-party characters category must never be bundled");
  for (const forbidden of ["spider-man", "totoro", "snoopy", "moomin", "woody-wink", "stitch"]) {
    assert.ok(!trazoSource.includes(`"${forbidden}"`), `forbidden IP sticker ${forbidden} leaked into bundle`);
  }
  for (const entry of CURATED_TRAZO_STICKERS) {
    assert.ok(trazoSource.includes(`"${entry.id}"`), `missing curated sticker ${entry.id}`);
  }
});
