import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const DIAGNOSTIC_ID_PATTERN = /^diag_[a-f0-9]{16,32}$/;

const USAGE_TEXT = [
  "Usage: node scripts/fetch-diag.mjs <diagnosticId> [--out <dir>] [--summary]",
  "",
  "Environment variables:",
  "  R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY",
].join("\n");

export function validateDiagnosticId(value) {
  return typeof value === "string" && DIAGNOSTIC_ID_PATTERN.test(value);
}

export function parseFetchDiagArgs(argv, cwd = process.cwd()) {
  let diagnosticId = "";
  let outDir = "";
  let summaryOnly = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--summary") {
      summaryOnly = true;
      continue;
    }
    if (arg === "--out") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        throw new Error("Missing value for --out");
      }
      outDir = resolve(cwd, next);
      index += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length).trim();
      if (!value) {
        throw new Error("Missing value for --out");
      }
      outDir = resolve(cwd, value);
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    }
    if (!diagnosticId) {
      diagnosticId = arg.trim();
      continue;
    }
    throw new Error(`Unexpected positional argument: ${arg}`);
  }

  if (help) {
    return {
      diagnosticId: "",
      outDir: "",
      summaryOnly,
      help: true,
    };
  }

  if (!diagnosticId) {
    throw new Error("Missing required <diagnosticId> argument");
  }
  if (!validateDiagnosticId(diagnosticId)) {
    throw new Error(
      `Invalid diagnosticId "${diagnosticId}". Expected format matching ${DIAGNOSTIC_ID_PATTERN.toString()}`,
    );
  }

  return {
    diagnosticId,
    outDir: outDir || join(cwd, ".build", "diagnostics", diagnosticId),
    summaryOnly,
    help: false,
  };
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ensureTrailingNewline(text) {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function serializeJsonContent(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "";
    try {
      return ensureTrailingNewline(JSON.stringify(JSON.parse(trimmed), null, 2));
    } catch {
      return ensureTrailingNewline(value);
    }
  }
  return ensureTrailingNewline(JSON.stringify(value, null, 2));
}

function serializeJsonlContent(value) {
  if (typeof value === "string") {
    return value.length > 0 ? ensureTrailingNewline(value) : "";
  }
  if (Array.isArray(value)) {
    const lines = value.map((entry) =>
      typeof entry === "string" ? entry : JSON.stringify(entry),
    );
    return lines.length > 0 ? ensureTrailingNewline(lines.join("\n")) : "";
  }
  if (value !== undefined && value !== null) {
    return ensureTrailingNewline(JSON.stringify(value));
  }
  return "";
}

function serializeTextContent(value) {
  if (typeof value === "string") {
    return value.length > 0 ? ensureTrailingNewline(value) : "";
  }
  if (Array.isArray(value)) {
    const lines = value.map((entry) => String(entry));
    return lines.length > 0 ? ensureTrailingNewline(lines.join("\n")) : "";
  }
  if (value !== undefined && value !== null) {
    return ensureTrailingNewline(String(value));
  }
  return "";
}

function normalizeFilesMap(bundle) {
  const map = new Map();
  if (isPlainObject(bundle.files)) {
    for (const [name, content] of Object.entries(bundle.files)) {
      map.set(name, content);
    }
  } else if (Array.isArray(bundle.files)) {
    for (const entry of bundle.files) {
      if (isPlainObject(entry) && typeof entry.name === "string" && "content" in entry) {
        map.set(entry.name, entry.content);
      }
    }
  }
  return map;
}

export function parseDiagnosticBundle(input) {
  let raw = input;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    const bytes = Buffer.from(input);
    if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
      throw new Error("Diagnostic archive is not a valid gzip stream");
    }
    const text = gunzipSync(bytes).toString("utf8");
    raw = JSON.parse(text);
  }
  if (!isPlainObject(raw)) {
    throw new Error("Diagnostic bundle JSON root must be an object");
  }
  return raw;
}

function resolveManifestObject(bundle, filesMap) {
  const rawManifest = filesMap.get("manifest.json") ?? bundle["manifest.json"] ?? bundle.manifest;
  if (isPlainObject(rawManifest)) {
    return rawManifest;
  }
  if (typeof rawManifest === "string") {
    try {
      const parsed = JSON.parse(rawManifest);
      if (isPlainObject(parsed)) return parsed;
    } catch {
    }
  }
  const fallback = {};
  for (const key of [
    "diagnosticId",
    "createdAt",
    "appVersion",
    "platform",
    "threadId",
    "threadTitle",
    "provider",
    "model",
    "errorSummary",
    "messageCount",
    "turnItemCount",
    "piSessionFound",
    "logLineCount",
    "redactedCount",
    "includeConversationText",
  ]) {
    if (bundle[key] !== undefined) {
      fallback[key] = bundle[key];
    }
  }
  return fallback;
}

function resolveBundleFileContents(bundle) {
  const filesMap = normalizeFilesMap(bundle);
  const manifestObject = resolveManifestObject(bundle, filesMap);

  const manifestRaw =
    filesMap.get("manifest.json") ?? bundle["manifest.json"] ?? bundle.manifest ?? manifestObject;
  const threadRaw =
    filesMap.get("t3-thread.json") ??
    bundle["t3-thread.json"] ??
    bundle.t3Thread ??
    bundle.thread;
  const piSessionRaw =
    filesMap.get("pi-session.jsonl") ??
    bundle["pi-session.jsonl"] ??
    bundle.piSession;
  const logsTailRaw =
    filesMap.get("logs-tail.txt") ??
    bundle["logs-tail.txt"] ??
    bundle.logsTail ??
    bundle.logs;

  const entries = [
    ["manifest.json", serializeJsonContent(manifestRaw)],
    ["t3-thread.json", threadRaw !== undefined && threadRaw !== null ? serializeJsonContent(threadRaw) : ""],
    ["pi-session.jsonl", piSessionRaw !== undefined && piSessionRaw !== null ? serializeJsonlContent(piSessionRaw) : ""],
    ["logs-tail.txt", logsTailRaw !== undefined && logsTailRaw !== null ? serializeTextContent(logsTailRaw) : ""],
  ];

  return {
    manifest: manifestObject,
    files: entries.filter(([, content]) => content.length > 0),
  };
}

export function formatDiagnosticSummary(bundleInput, diagnosticId = "") {
  const bundle = parseDiagnosticBundle(bundleInput);
  const { manifest, files } = resolveBundleFileContents(bundle);
  const lines = [];
  const id = diagnosticId || (typeof manifest.diagnosticId === "string" ? manifest.diagnosticId : "unknown");
  lines.push(`Diagnostic ID: ${id}`);

  const fields = [
    ["Created At", manifest.createdAt ?? bundle.createdAt],
    ["App Version", manifest.appVersion ?? bundle.appVersion],
    ["Platform", manifest.platform ?? bundle.platform],
    ["Thread ID", manifest.threadId ?? bundle.threadId],
    ["Thread Title", manifest.threadTitle ?? bundle.threadTitle],
    ["Provider", manifest.provider ?? bundle.provider],
    ["Model", manifest.model ?? bundle.model],
    ["Messages", manifest.messageCount ?? bundle.messageCount],
    ["Turn Items", manifest.turnItemCount ?? bundle.turnItemCount],
    ["Pi Session Found", manifest.piSessionFound ?? bundle.piSessionFound],
    ["Log Lines", manifest.logLineCount ?? bundle.logLineCount],
    ["Redacted Secrets", manifest.redactedCount ?? bundle.redactedCount],
    ["Conversation Included", manifest.includeConversationText ?? bundle.includeConversationText],
  ];

  for (const [label, value] of fields) {
    if (value !== undefined && value !== null && value !== "") {
      lines.push(`${label}: ${String(value)}`);
    }
  }

  const errorSummary =
    manifest.errorSummary ??
    bundle.errorSummary ??
    (isPlainObject(manifest.error) ? manifest.error.message : undefined) ??
    (isPlainObject(bundle.error) ? bundle.error.message : undefined);
  if (typeof errorSummary === "string" && errorSummary.trim()) {
    lines.push(`Error Summary: ${errorSummary.trim()}`);
  }

  lines.push(`Files: ${files.map(([name]) => name).join(", ")}`);
  return lines.join("\n");
}

export function extractDiagnosticBundleToDir(bundleInput, outDir, diagnosticId = "") {
  const bundle = parseDiagnosticBundle(bundleInput);
  const { manifest, files } = resolveBundleFileContents(bundle);
  mkdirSync(outDir, { recursive: true });
  const writtenFiles = [];
  for (const [filename, content] of files) {
    const targetPath = join(outDir, filename);
    writeFileSync(targetPath, content, "utf8");
    writtenFiles.push(filename);
  }
  return {
    outDir,
    writtenFiles,
    manifest,
    summary: formatDiagnosticSummary(bundle, diagnosticId),
  };
}

export function downloadDiagnosticArchiveFromR2(
  diagnosticId,
  env = process.env,
  execImpl = execFileSync,
) {
  if (!validateDiagnosticId(diagnosticId)) {
    throw new Error(`Invalid diagnosticId "${diagnosticId}"`);
  }
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const bucket = env.R2_BUCKET?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!accountId || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "R2 download requires R2_ACCOUNT_ID, R2_BUCKET, R2_ACCESS_KEY_ID, and R2_SECRET_ACCESS_KEY",
    );
  }

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const tempDir = mkdtempSync(join(tmpdir(), "xtwork-fetch-diag-"));
  const archivePath = join(tempDir, `${diagnosticId}.json.gz`);
  try {
    execImpl(
      "aws",
      [
        "s3",
        "cp",
        `s3://${bucket}/private-diagnostics/${diagnosticId}.json.gz`,
        archivePath,
        "--region",
        "auto",
        "--endpoint-url",
        endpoint,
        "--only-show-errors",
      ],
      {
        stdio: "inherit",
        env: {
          ...env,
          AWS_ACCESS_KEY_ID: accessKeyId,
          AWS_SECRET_ACCESS_KEY: secretAccessKey,
          AWS_REQUEST_CHECKSUM_CALCULATION: "when_required",
        },
      },
    );
    return readFileSync(archivePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function main(argv) {
  const parsed = parseFetchDiagArgs(argv);
  if (parsed.help) {
    console.log(USAGE_TEXT);
    return;
  }
  const archiveBuffer = downloadDiagnosticArchiveFromR2(parsed.diagnosticId);
  if (parsed.summaryOnly) {
    console.log(formatDiagnosticSummary(archiveBuffer, parsed.diagnosticId));
    return;
  }
  const result = extractDiagnosticBundleToDir(
    archiveBuffer,
    parsed.outDir,
    parsed.diagnosticId,
  );
  console.log(result.summary);
  console.log(`Extracted to: ${result.outDir}`);
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`fetch-diag error: ${message}`);
    process.exitCode = 1;
  }
}
