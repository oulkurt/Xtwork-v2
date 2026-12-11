import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  downloadDiagnosticArchiveFromR2,
  extractDiagnosticBundleToDir,
  formatDiagnosticSummary,
  parseFetchDiagArgs,
  validateDiagnosticId,
} from "./fetch-diag.mjs";

test("validateDiagnosticId accepts valid diagnostic IDs and rejects traversal or malformed IDs", () => {
  assert.equal(validateDiagnosticId("diag_0123456789abcdef"), true);
  assert.equal(validateDiagnosticId("diag_0123456789abcdef01234567"), true);
  assert.equal(validateDiagnosticId("diag_0123456789abcdef0123456789abcdef"), true);

  assert.equal(validateDiagnosticId("diag_short"), false);
  assert.equal(validateDiagnosticId("diag_0123456789abcdef0123456789abcdef0"), false);
  assert.equal(validateDiagnosticId("diag_ABCDEF0123456789"), false);
  assert.equal(validateDiagnosticId("../private-diagnostics/diag_0123456789abcdef"), false);
  assert.equal(validateDiagnosticId("media/diag_0123456789abcdef"), false);
  assert.equal(validateDiagnosticId(""), false);
  assert.equal(validateDiagnosticId(null), false);
});

test("parseFetchDiagArgs parses positional ID, --out, --summary, and rejects invalid arguments", () => {
  const cwd = "/tmp/xtwork-repo";
  const id = "diag_0123456789abcdef01234567";

  const basic = parseFetchDiagArgs([id], cwd);
  assert.deepEqual(basic, {
    diagnosticId: id,
    outDir: join(cwd, ".build", "diagnostics", id),
    summaryOnly: false,
    help: false,
  });

  const withFlags = parseFetchDiagArgs([id, "--out", "custom-out", "--summary"], cwd);
  assert.deepEqual(withFlags, {
    diagnosticId: id,
    outDir: resolve(cwd, "custom-out"),
    summaryOnly: true,
    help: false,
  });

  const withEquals = parseFetchDiagArgs([id, "--out=/tmp/explicit-dir"], cwd);
  assert.equal(withEquals.outDir, resolve(cwd, "/tmp/explicit-dir"));

  const helpOnly = parseFetchDiagArgs(["--help"], cwd);
  assert.equal(helpOnly.help, true);

  assert.throws(() => parseFetchDiagArgs([], cwd), /Missing required/);
  assert.throws(() => parseFetchDiagArgs(["../bad"], cwd), /Invalid diagnosticId/);
  assert.throws(() => parseFetchDiagArgs([id, "--out"], cwd), /Missing value for --out/);
  assert.throws(() => parseFetchDiagArgs([id, "--unknown"], cwd), /Unknown option/);
});

test("extractDiagnosticBundleToDir gunzips bundle and writes all extracted diagnostic files", () => {
  const outRoot = mkdtempSync(join(tmpdir(), "xtwork-diag-test-"));
  const outDir = join(outRoot, "extracted");
  const id = "diag_abcdef0123456789abcdef01";

  const bundle = {
    manifest: {
      diagnosticId: id,
      createdAt: "2026-12-02T10:00:00.000Z",
      appVersion: "1.0.21",
      platform: "darwin-arm64",
      threadId: "thread-99",
      threadTitle: "Export crashes on empty table",
      provider: "pi",
      model: "claude-sonnet",
      messageCount: 6,
      turnItemCount: 14,
      piSessionFound: true,
      logLineCount: 42,
      redactedCount: 3,
      includeConversationText: false,
      errorSummary: "TypeError: Cannot read properties of undefined",
    },
    t3Thread: {
      id: "thread-99",
      messages: [{ role: "user", redacted: true }],
    },
    piSession: [
      { type: "session", id: "sess-1" },
      { type: "error", message: "boom" },
    ],
    logsTail: ["2026-12-02T09:59:58Z INFO start", "2026-12-02T09:59:59Z ERROR boom"],
  };

  try {
    const gzipped = gzipSync(Buffer.from(JSON.stringify(bundle), "utf8"));
    const result = extractDiagnosticBundleToDir(gzipped, outDir, id);

    assert.deepEqual(result.writtenFiles, [
      "manifest.json",
      "t3-thread.json",
      "pi-session.jsonl",
      "logs-tail.txt",
    ]);

    for (const filename of result.writtenFiles) {
      assert.equal(existsSync(join(outDir, filename)), true);
    }

    const writtenManifest = JSON.parse(readFileSync(join(outDir, "manifest.json"), "utf8"));
    assert.equal(writtenManifest.threadId, "thread-99");
    assert.equal(writtenManifest.redactedCount, 3);

    const writtenThread = JSON.parse(readFileSync(join(outDir, "t3-thread.json"), "utf8"));
    assert.equal(writtenThread.id, "thread-99");

    const writtenPiLines = readFileSync(join(outDir, "pi-session.jsonl"), "utf8")
      .trim()
      .split("\n");
    assert.equal(writtenPiLines.length, 2);
    assert.equal(JSON.parse(writtenPiLines[1]).message, "boom");

    const writtenLogs = readFileSync(join(outDir, "logs-tail.txt"), "utf8");
    assert.match(writtenLogs, /ERROR boom/);

    assert.match(result.summary, /Diagnostic ID: diag_abcdef0123456789abcdef01/);
    assert.match(result.summary, /Error Summary: TypeError: Cannot read properties of undefined/);
    assert.match(result.summary, /Redacted Secrets: 3/);
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("extractDiagnosticBundleToDir supports files map format and rejects non-gzip input", () => {
  const outRoot = mkdtempSync(join(tmpdir(), "xtwork-diag-map-test-"));
  const outDir = join(outRoot, "extracted");
  const id = "diag_0123456789abcdef01234567";

  try {
    const gzipped = gzipSync(
      Buffer.from(
        JSON.stringify({
          files: {
            "manifest.json": JSON.stringify({
              diagnosticId: id,
              appVersion: "1.0.22",
              errorSummary: "IPC timeout",
            }),
            "t3-thread.json": JSON.stringify({ id: "thread-2" }),
            "logs-tail.txt": "line-1\nline-2",
          },
        }),
        "utf8",
      ),
    );
    const result = extractDiagnosticBundleToDir(gzipped, outDir, id);
    assert.deepEqual(result.writtenFiles, ["manifest.json", "t3-thread.json", "logs-tail.txt"]);
    const summary = formatDiagnosticSummary(gzipped, id);
    assert.match(summary, /App Version: 1\.0\.22/);
    assert.match(summary, /Error Summary: IPC timeout/);

    assert.throws(
      () => extractDiagnosticBundleToDir(Buffer.from("not-gzip"), outDir, id),
      /not a valid gzip stream/,
    );
  } finally {
    rmSync(outRoot, { recursive: true, force: true });
  }
});

test("downloadDiagnosticArchiveFromR2 validates env vars and invokes aws s3 cp against R2 endpoint", () => {
  const id = "diag_0123456789abcdef01234567";
  assert.throws(
    () => downloadDiagnosticArchiveFromR2(id, {}),
    /R2_ACCOUNT_ID/,
  );

  let capturedCmd = "";
  let capturedArgs = [];
  let capturedEnv = {};
  const payload = gzipSync(Buffer.from(JSON.stringify({ manifest: { diagnosticId: id } }), "utf8"));

  const downloaded = downloadDiagnosticArchiveFromR2(
    id,
    {
      R2_ACCOUNT_ID: "acct123",
      R2_BUCKET: "xtwork-feedback",
      R2_ACCESS_KEY_ID: "key-id",
      R2_SECRET_ACCESS_KEY: "secret-key",
    },
    (cmd, args, options) => {
      capturedCmd = cmd;
      capturedArgs = args;
      capturedEnv = options.env;
      const destination = args[3];
      writeFileSync(destination, payload);
    },
  );

  assert.equal(capturedCmd, "aws");
  assert.equal(capturedArgs[0], "s3");
  assert.equal(capturedArgs[1], "cp");
  assert.equal(capturedArgs[2], `s3://xtwork-feedback/private-diagnostics/${id}.json.gz`);
  assert.equal(capturedArgs[5], "auto");
  assert.equal(capturedArgs[7], "https://acct123.r2.cloudflarestorage.com");
  assert.equal(capturedEnv.AWS_ACCESS_KEY_ID, "key-id");
  assert.equal(capturedEnv.AWS_SECRET_ACCESS_KEY, "secret-key");
  assert.equal(capturedEnv.AWS_REQUEST_CHECKSUM_CALCULATION, "when_required");
  assert.deepEqual(downloaded, payload);
});
