import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const generated = /(?:^|\/)(?:node_modules|dist|\.turbo|\.cache|\.vite|coverage)(?:\/|$)|(?:^|\/)routeTree\.gen\.ts$|\.tsbuildinfo$/;

function fingerprint(t3, base) {
  function gitPaths(...args) {
    return execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
      cwd: t3, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    }).split("\0").filter(Boolean);
  }

  const files = new Map();
  const staged = gitPaths("diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "-z", base, "--");
  for (let i = 0; i < staged.length; i += 2) {
    const file = staged[i + 1];
    if (!generated.test(file)) files.set(file, staged[i]);
  }
  for (const file of gitPaths("ls-files", "--modified", "--others", "--exclude-standard", "-z")) {
    if (generated.test(file)) continue;
    const path = join(t3, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    let value = "deleted";
    if (stat?.isSymbolicLink()) value = `link:${readlinkSync(path)}`;
    else if (stat?.isFile()) value = createHash("sha256").update(readFileSync(path)).digest("hex");
    else if (stat) value = "directory";
    files.set(file, `${files.get(file) ?? ""}:${value}`);
  }
  return Object.fromEntries(files);
}

function fingerprintPath(t3) {
  return join(dirname(t3), ".prepare-fingerprint.json");
}

export function savePreparedTree(t3, base) {
  const path = fingerprintPath(t3);
  const files = fingerprint(t3, base);
  writeFileSync(`${path}.tmp`, JSON.stringify({ base, files }));
  renameSync(`${path}.tmp`, path);
}

export function verifyPreparedTree(t3) {
  const advice = "Save your changes in overlay/ first, or run node scripts/prepare.mjs --force to discard them.";
  let saved;
  try {
    saved = JSON.parse(readFileSync(fingerprintPath(t3), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    if (Object.keys(fingerprint(t3, "HEAD")).length === 0) return;
    throw new Error(`Cannot verify existing .build/t3code changes without a prepare fingerprint. ${advice}`);
  }
  const current = fingerprint(t3, saved.base);
  const paths = new Set([...Object.keys(saved.files), ...Object.keys(current)]);
  const changed = [...paths].filter((file) => current[file] !== saved.files[file]).sort();
  if (changed.length > 0) {
    throw new Error(`Uncaptured edits in .build/t3code:\n${changed.join("\n")}\n${advice}`);
  }
}
