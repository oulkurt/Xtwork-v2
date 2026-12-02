#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const BUILD_INPUT_PATHS = [
  "im-bridge",
  "overlay",
  "plugin-host",
  "plugins",
  "runtime",
  "scripts",
  "shell",
  "upstream.lock",
];

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] ?? "", positionals: positionals.slice(1), flags };
}

function parsePositiveIntFlag(value, defaultValue, flagName) {
  if (value === undefined) return defaultValue;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(`Invalid --${flagName} value '${String(value)}'. Expected a positive integer in milliseconds.`);
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid --${flagName} value '${value}'. Expected a positive integer in milliseconds.`);
  }
  return parsed;
}

function defaultRepoRoot() {
  const candidate = resolve(import.meta.dirname, "..", "..", "..", "..");
  if (existsSync(join(candidate, "scripts", "project.mjs"))) {
    return candidate;
  }
  return process.cwd();
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopPid(pid) {
  if (!isPidAlive(pid)) return false;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return false;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
  return true;
}

async function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(tmpPath, 0o600);
  await rename(tmpPath, filePath);
}

async function writePrivateText(filePath, text) {
  await writeFile(filePath, text, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600);
}

async function startMockModelServer() {
  const replyText = "Assistant reply from verification model.";
  const server = createServer((request, response) => {
    if (request.url !== "/v1/chat/completions") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    request.resume();
    request.on("end", () => {
      const chunk = (delta, finishReason = null) => ({
        id: "chatcmpl-verify-model",
        object: "chat.completion.chunk",
        created: 1,
        model: "test-model",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const item of [chunk({ role: "assistant", content: replyText }), chunk({}, "stop")]) {
        response.write(`data: ${JSON.stringify(item)}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  return { server, port: server.address().port };
}

async function reserveLoopbackPort() {
  const server = createServer();
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

async function resolveArtifacts(repoRoot) {
  const brand = JSON.parse(await readFile(join(repoRoot, "overlay", "brand", "brand.json"), "utf8"));
  const appResources = join(
    repoRoot,
    ".build",
    "desktop-dist",
    "darwin-arm64",
    `${brand.displayName}.app`,
    "Contents",
    "Resources",
  );
  const nodeBin = join(appResources, "node", "bin", "node");
  const serverBin = join(appResources, "server", "dist", "bin.mjs");
  const pluginHostBin = join(appResources, "plugin-host", "xtwork-plugin-host");
  const pluginsDir = join(appResources, "plugins");
  const brandConfig = join(appResources, "brand.json");
  const piBin = join(appResources, "runtime", "pi", "pi");

  const requiredFiles = [nodeBin, serverBin, pluginHostBin, pluginsDir, brandConfig, piBin];
  const missing = requiredFiles.filter((p) => !existsSync(p));
  if (missing.length > 0) {
    throw new Error(
      `Packaged desktop app incomplete (missing ${missing.join(", ")}). Run node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg`,
    );
  }

  const mtimes = [serverBin, pluginHostBin, brandConfig].map((p) => Math.floor(statSync(p).mtimeMs));
  return {
    mode: "app",
    brand,
    nodeBin,
    bundledNodeDir: join(appResources, "node", "bin"),
    serverBin,
    artifactMtimeMs: Math.min(...mtimes),
    pluginHostBin,
    pluginsDir,
    brandConfig,
    piBin,
  };
}

function parsePorcelainStatusZ(buffer) {
  const tokens = buffer.toString("utf8").split("\0");
  const dirty = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const pathPart = entry.slice(3);
    if (pathPart) dirty.add(pathPart);
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      const origPart = tokens[i + 1];
      if (origPart) dirty.add(origPart);
      i += 1;
    }
  }
  return [...dirty].sort();
}

function inspectBuildInputs(repoRoot) {
  const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const commitEpochSec = Number.parseInt(
    execFileSync("git", ["-C", repoRoot, "show", "-s", "--format=%ct", "HEAD"], { encoding: "utf8" }).trim(),
    10,
  );
  const commitEpochMs = Number.isFinite(commitEpochSec) ? commitEpochSec * 1000 : 0;

  const statusBuf = execFileSync(
    "git",
    ["-C", repoRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ...BUILD_INPUT_PATHS],
    { maxBuffer: 32 << 20 },
  );
  const dirtySources = parsePorcelainStatusZ(statusBuf);

  const filesBuf = execFileSync(
    "git",
    ["-C", repoRoot, "ls-files", "-co", "--exclude-standard", "-z", "--", ...BUILD_INPUT_PATHS],
    { maxBuffer: 32 << 20 },
  );
  const lsFiles = filesBuf.toString("utf8").split("\0").filter(Boolean);
  const allPaths = [...new Set([...lsFiles, ...dirtySources])].sort();

  const hasher = createHash("sha256");
  hasher.update(`head\0${head}\0`);
  let maxSourceMtimeMs = commitEpochMs;
  for (const relPath of allPaths) {
    const absPath = join(repoRoot, relPath);
    let info = null;
    try {
      info = lstatSync(absPath);
    } catch {
      hasher.update(`D\0${relPath}\0`);
      continue;
    }
    if (info.isSymbolicLink()) {
      const target = readlinkSync(absPath);
      hasher.update(`L\0${relPath}\0${target}\0`);
      maxSourceMtimeMs = Math.max(maxSourceMtimeMs, Math.floor(info.mtimeMs));
    } else if (info.isFile()) {
      const content = readFileSync(absPath);
      hasher.update(`F\0${relPath}\0${content.length}\0`);
      hasher.update(content);
      hasher.update("\0");
      maxSourceMtimeMs = Math.max(maxSourceMtimeMs, Math.floor(info.mtimeMs));
    }
  }

  return {
    head,
    commitEpochMs,
    dirtySources,
    maxSourceMtimeMs,
    sourceFingerprint: hasher.digest("hex"),
  };
}

function buildIsolatedServerEnv(spec, modelHandle) {
  const childEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith("XTWORK_") ||
      key.startsWith("T3CODE_") ||
      key.startsWith("XDG_") ||
      key === "HOME" ||
      key === "TMPDIR" ||
      key === "TEMP" ||
      key === "TMP"
    ) {
      continue;
    }
    childEnv[key] = value;
  }

  Object.assign(childEnv, {
    HOME: spec.stateDir,
    TMPDIR: spec.tmpDir,
    XDG_DATA_HOME: join(spec.stateDir, "xdg", "data"),
    XDG_CONFIG_HOME: join(spec.stateDir, "xdg", "config"),
    XDG_CACHE_HOME: join(spec.stateDir, "xdg", "cache"),
    XDG_STATE_HOME: join(spec.stateDir, "xdg", "state"),
    PATH: "/usr/bin:/bin",
    SHELL: "/bin/sh",
    T3CODE_TELEMETRY_ENABLED: "false",
    XTWORK_BUNDLED_NODE_BIN: spec.artifacts.bundledNodeDir,
    XTWORK_DATA_DIR: spec.dataDir,
    XTWORK_PLUGIN_DATA_DIR: join(spec.dataDir, "plugins"),
    XTWORK_IM_DATA_DIR: join(spec.dataDir, "im"),
    XTWORK_COMPANION_DIR: join(spec.dataDir, "companion"),
    XTWORK_BRAND_CONFIG: spec.artifacts.brandConfig,
    XTWORK_PI_BINARY: spec.artifacts.piBin,
    XTWORK_PLUGIN_HOST_BIN: spec.artifacts.pluginHostBin,
    XTWORK_PLUGINS_DIR: spec.artifacts.pluginsDir,
    XTWORK_PLUGINS_DISABLED: "",
  });

  if (!spec.zeroChannel && modelHandle) {
    childEnv.XTWORK_MODEL_UPSTREAM_URL = `http://127.0.0.1:${modelHandle.port}/v1`;
    childEnv.XTWORK_MODEL_UPSTREAM_MODEL = "test-model";
    childEnv.XTWORK_MODEL_UPSTREAM_KEY_FILE = "";
  }
  return childEnv;
}

async function isBrowserEndpointHealthy(browserPid, browserPort, browserToken) {
  if (!browserPid || !isPidAlive(browserPid) || !browserPort || !browserToken) {
    return false;
  }
  const res = await fetch(`http://127.0.0.1:${browserPort}/health`, {
    headers: { Authorization: `Bearer ${browserToken}` },
    signal: AbortSignal.timeout(1500),
  }).catch(() => null);
  return Boolean(res?.ok);
}

async function runInternalSupervisor(specPath) {
  const spec = JSON.parse(await readFile(resolve(specPath), "utf8"));
  const launchErrorPath = join(spec.stateDir, "launch-error.txt");
  const supervisorToken = randomBytes(24).toString("hex");
  let modelHandle = null;
  let serverPid = null;
  let supervisorServer = null;
  let browserState = { browserPid: null, browserPort: null, browserToken: null };
  let currentSession = null;
  let shuttingDown = false;

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (supervisorServer) {
      await new Promise((resolveClose) => {
        supervisorServer.close(resolveClose);
        setTimeout(resolveClose, 1000).unref();
      });
    }
    await stopPid(browserState.browserPid);
    await stopPid(serverPid);
    if (modelHandle?.server) {
      await new Promise((resolveClose) => {
        modelHandle.server.close(resolveClose);
        setTimeout(resolveClose, 1000).unref();
      });
    }
    process.exit(exitCode);
  };
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGINT", () => void shutdown(0));

  try {
    if (!spec.zeroChannel) {
      modelHandle = await startMockModelServer();
    }

    const childEnv = buildIsolatedServerEnv(spec, modelHandle);
    const logFd = openSync(spec.serverLog, "a", 0o600);
    await chmod(spec.serverLog, 0o600).catch(() => {});
    const server = spawn(spec.artifacts.nodeBin, [spec.artifacts.serverBin, "--bootstrap-fd", "0"], {
      cwd: spec.workspaceDir,
      env: childEnv,
      stdio: ["pipe", logFd, logFd],
    });
    serverPid = server.pid ?? null;
    server.stdin.end(
      JSON.stringify({
        mode: "desktop",
        noBrowser: true,
        port: spec.port,
        t3Home: spec.dataDir,
        host: "127.0.0.1",
        desktopBootstrapToken: spec.bootstrapToken,
        desktopBootstrapSecret: spec.secret,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
      }),
    );
    closeSync(logFd);

    let serverExited = false;
    server.on("exit", (code, signal) => {
      serverExited = true;
      if (!shuttingDown && existsSync(spec.sessionPath)) {
        void shutdown(code ?? (signal ? 1 : 0));
      }
    });

    let bearer = null;
    let pluginIds = [];
    let channelsOk = false;
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (serverExited || !isPidAlive(serverPid)) {
        break;
      }
      const envRes = await fetch(`${spec.origin}/.well-known/t3/environment`, {
        signal: AbortSignal.timeout(500),
      }).catch(() => null);
      if (envRes?.ok) {
        const authRes = await fetch(`${spec.origin}/oauth/token`, {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
            subject_token: spec.bootstrapToken,
            subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
            requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
            client_label: spec.brand.displayName,
            client_device_type: "desktop",
          }),
          signal: AbortSignal.timeout(1000),
        }).catch(() => null);
        if (authRes?.ok) {
          const authJson = await authRes.json().catch(() => null);
          if (authJson?.access_token) {
            bearer = authJson.access_token;
            const [pluginsRes, channelsRes] = await Promise.all([
              fetch(`${spec.origin}/api/xtwork/plugins`, {
                headers: { Authorization: `Bearer ${bearer}` },
                signal: AbortSignal.timeout(1000),
              }).catch(() => null),
              fetch(`${spec.origin}/api/xtwork/channels/state`, {
                headers: { Authorization: `Bearer ${bearer}` },
                signal: AbortSignal.timeout(1000),
              }).catch(() => null),
            ]);
            if (pluginsRes?.ok && channelsRes?.ok) {
              const pluginsJson = await pluginsRes.json().catch(() => null);
              const ids = Array.isArray(pluginsJson?.plugins)
                ? pluginsJson.plugins.map((entry) => entry?.pluginId)
                : [];
              if (["todo", "calendar", "obsidian"].every((id) => ids.includes(id))) {
                pluginIds = ids;
                channelsOk = true;
                break;
              }
            }
          }
        }
      }
      await delay(200);
    }

    if (!bearer || pluginIds.length === 0 || !channelsOk) {
      await writePrivateText(
        launchErrorPath,
        `Server did not reach usable state. Check log at ${spec.serverLog}\n`,
      );
      await shutdown(0);
      return;
    }

    let browserQueue = Promise.resolve();
    const runBrowserExclusive = (fn) => {
      const next = browserQueue.then(fn, fn);
      browserQueue = next.catch(() => {});
      return next;
    };

    const persistBrowserState = async () => {
      if (!currentSession) return;
      currentSession.browserPid = browserState.browserPid;
      currentSession.browserPort = browserState.browserPort;
      currentSession.browserToken = browserState.browserToken;
      await writeJsonAtomic(spec.sessionPath, currentSession);
    };

    const ensureBrowserLocked = async () => {
      if (
        await isBrowserEndpointHealthy(
          browserState.browserPid,
          browserState.browserPort,
          browserState.browserToken,
        )
      ) {
        return { ok: true, ...browserState };
      }
      if (browserState.browserPid && isPidAlive(browserState.browserPid)) {
        await stopPid(browserState.browserPid);
      }
      browserState = { browserPid: null, browserPort: null, browserToken: null };
      await persistBrowserState();

      const nonce = randomBytes(8).toString("hex");
      const readyPath = join(spec.stateDir, `browser-ready-${nonce}.json`);
      const errorPath = join(spec.stateDir, `browser-error-${nonce}.txt`);
      const proc = spawn(
        process.execPath,
        [
          import.meta.filename,
          "--internal-browser",
          "--session",
          spec.sessionPath,
          "--ready-file",
          readyPath,
          "--error-file",
          errorPath,
        ],
        { detached: true, stdio: "ignore" },
      );
      const pid = proc.pid ?? null;
      proc.unref();

      try {
        for (let i = 0; i < 150; i += 1) {
          if (existsSync(errorPath)) {
            throw new Error((await readFile(errorPath, "utf8")).trim());
          }
          if (existsSync(readyPath)) {
            const info = JSON.parse(await readFile(readyPath, "utf8"));
            if (
              info.browserPid === pid &&
              info.browserPort &&
              info.browserToken &&
              (await isBrowserEndpointHealthy(pid, info.browserPort, info.browserToken))
            ) {
              browserState = {
                browserPid: pid,
                browserPort: info.browserPort,
                browserToken: info.browserToken,
              };
              await persistBrowserState();
              return { ok: true, ...browserState };
            }
          }
          if (!isPidAlive(pid)) {
            throw new Error("Browser daemon exited before becoming ready");
          }
          await delay(200);
        }
        await stopPid(pid);
        throw new Error("Timed out waiting for browser daemon readiness");
      } finally {
        await rm(readyPath, { force: true }).catch(() => {});
        await rm(errorPath, { force: true }).catch(() => {});
      }
    };

    const closeBrowserLocked = async () => {
      if (browserState.browserPort && browserState.browserToken && isPidAlive(browserState.browserPid)) {
        await fetch(`http://127.0.0.1:${browserState.browserPort}/close`, {
          method: "POST",
          headers: { Authorization: `Bearer ${browserState.browserToken}` },
          signal: AbortSignal.timeout(2000),
        }).catch(() => {});
      }
      const stopped = await stopPid(browserState.browserPid);
      browserState = { browserPid: null, browserPort: null, browserToken: null };
      await persistBrowserState();
      return { ok: true, closed: true, stopped };
    };

    supervisorServer = createServer((request, response) => {
      if (request.headers.authorization !== `Bearer ${supervisorToken}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (request.method === "POST" && request.url === "/browser/ensure") {
        runBrowserExclusive(ensureBrowserLocked)
          .then((result) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify(result));
            }
          })
          .catch((error) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(500, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
            }
          });
        return;
      }
      if (request.method === "POST" && request.url === "/browser/close") {
        runBrowserExclusive(closeBrowserLocked)
          .then((result) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify(result));
            }
          })
          .catch((error) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(500, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
            }
          });
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "not_found" }));
    });
    await new Promise((resolveListen, rejectListen) => {
      supervisorServer.once("error", rejectListen);
      supervisorServer.listen(0, "127.0.0.1", resolveListen);
    });
    const supervisorPort = supervisorServer.address().port;

    currentSession = {
      runId: spec.runId,
      launchNonce: spec.launchNonce,
      repoRoot: spec.repoRoot,
      gitHead: spec.gitHead,
      headCommitEpochMs: spec.headCommitEpochMs,
      sourceFingerprint: spec.sourceFingerprint,
      artifactMtimeMs: spec.artifacts.artifactMtimeMs,
      mode: spec.mode,
      zeroChannel: spec.zeroChannel,
      language: spec.language,
      origin: spec.origin,
      wsOrigin: spec.wsOrigin,
      bootstrapToken: spec.bootstrapToken,
      bearer,
      supervisorPid: process.pid,
      supervisorPort,
      supervisorToken,
      serverPid,
      browserPid: null,
      browserPort: null,
      browserToken: null,
      modelPort: modelHandle?.port ?? null,
      stateDir: spec.stateDir,
      dataDir: spec.dataDir,
      folderDir: spec.folderDir,
      vaultDir: spec.vaultDir,
      evidenceDir: spec.evidenceDir,
      serverLog: spec.serverLog,
      brand: spec.brand,
      pluginIds,
    };
    await writeJsonAtomic(spec.sessionPath, currentSession);
    setInterval(() => {}, 60_000);
  } catch (error) {
    await writePrivateText(launchErrorPath, `${String(error)}\n`).catch(() => {});
    await shutdown(0);
  }
}

function resolveEvidencePath(session, outPath) {
  if (typeof outPath !== "string" || !outPath) {
    throw new Error("Missing --out <path>");
  }
  return isAbsolute(outPath) ? outPath : resolve(session.evidenceDir, outPath);
}

function buildLocator(page, flags) {
  const scope =
    typeof flags.frame === "string" && flags.frame
      ? page.frameLocator(`iframe[title=${JSON.stringify(flags.frame)}]`)
      : page;
  let locator;
  if (typeof flags.role === "string" && flags.role) {
    const opts = {};
    if (typeof flags["name-regex"] === "string" && flags["name-regex"]) {
      opts.name = new RegExp(flags["name-regex"]);
    } else if (typeof flags.name === "string") {
      opts.name = flags.name;
      if (flags.exact === true || flags.exact === "true") {
        opts.exact = true;
      }
    }
    locator = scope.getByRole(flags.role, opts);
  } else if (typeof flags.text === "string" && flags.text) {
    const opts = flags.exact === true || flags.exact === "true" ? { exact: true } : {};
    locator = scope.getByText(flags.text, opts);
  } else if (typeof flags.selector === "string" && flags.selector) {
    locator = scope.locator(flags.selector);
  } else {
    throw new Error("Specify one target via --role, --text, or --selector");
  }

  if (flags.nth === "first") {
    locator = locator.first();
  } else if (flags.nth === "last") {
    locator = locator.last();
  } else if (typeof flags.nth === "string" && /^\d+$/.test(flags.nth)) {
    locator = locator.nth(Number.parseInt(flags.nth, 10));
  }
  return { scope, locator };
}

async function readRequestJson(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function assertActionActive(signal, deadlineAt) {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("Action canceled by client disconnect");
  }
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    throw new Error("Action deadline exceeded before execution");
  }
  return remaining;
}

async function waitForCancelable(locator, state, signal, deadlineAt) {
  while (true) {
    const remaining = assertActionActive(signal, deadlineAt);
    const slice = Math.min(remaining, 250);
    try {
      await locator.waitFor({ state, timeout: slice });
      return;
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Action canceled by client disconnect");
      }
      if (error?.name !== "TimeoutError" || remaining <= slice) {
        throw error;
      }
    }
  }
}

async function runCancelableClick(locator, signal, deadlineAt) {
  while (true) {
    const remaining = assertActionActive(signal, deadlineAt);
    const slice = Math.min(remaining, 250);
    try {
      await locator.click({ trial: true, timeout: slice });
      const finalRemaining = assertActionActive(signal, deadlineAt);
      await locator.click({ timeout: Math.min(finalRemaining, 250) });
      return;
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Action canceled by client disconnect");
      }
      if (error?.name !== "TimeoutError" || remaining <= slice) {
        throw error;
      }
    }
  }
}

async function runCancelableFill(locator, value, signal, deadlineAt) {
  while (true) {
    const remaining = assertActionActive(signal, deadlineAt);
    const slice = Math.min(remaining, 250);
    try {
      await locator.waitFor({ state: "visible", timeout: slice });
      const editable = await locator.isEditable({ timeout: Math.min(assertActionActive(signal, deadlineAt), 250) });
      if (!editable) {
        if (remaining <= slice) {
          throw new Error("Timed out waiting for target element to become editable");
        }
        await delay(100, undefined, { signal }).catch(() => {});
        continue;
      }
      const finalRemaining = assertActionActive(signal, deadlineAt);
      await locator.fill(value, { timeout: Math.min(finalRemaining, 250) });
      return;
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Action canceled by client disconnect");
      }
      if (error?.name !== "TimeoutError" || remaining <= slice) {
        throw error;
      }
    }
  }
}

async function runCancelablePress(locator, key, signal, deadlineAt) {
  while (true) {
    const remaining = assertActionActive(signal, deadlineAt);
    const slice = Math.min(remaining, 250);
    try {
      await locator.waitFor({ state: "visible", timeout: slice });
      const enabled = await locator.isEnabled({ timeout: Math.min(assertActionActive(signal, deadlineAt), 250) });
      if (!enabled) {
        if (remaining <= slice) {
          throw new Error("Timed out waiting for target element to become enabled");
        }
        await delay(100, undefined, { signal }).catch(() => {});
        continue;
      }
      const finalRemaining = assertActionActive(signal, deadlineAt);
      await locator.press(key, { timeout: Math.min(finalRemaining, 250) });
      return;
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Action canceled by client disconnect");
      }
      if (error?.name !== "TimeoutError" || remaining <= slice) {
        throw error;
      }
    }
  }
}

async function runInternalBrowser(sessionPathArg, readyFileArg, errorFileArg) {
  const sessionPath = resolve(sessionPathArg);
  const session = JSON.parse(await readFile(sessionPath, "utf8"));
  const readyPath = resolve(readyFileArg);
  const browserErrorPath = resolve(errorFileArg);
  const browserToken = randomBytes(24).toString("hex");
  let browser = null;
  let controlServer = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (controlServer) {
      await new Promise((resolveClose) => {
        controlServer.close(resolveClose);
        setTimeout(resolveClose, 1000).unref();
      });
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  try {
    const playwrightPath = join(
      session.repoRoot,
      ".build",
      "t3code",
      "apps",
      "web",
      "node_modules",
      "playwright",
      "index.mjs",
    );
    if (!existsSync(playwrightPath)) {
      throw new Error(`Playwright not found at ${playwrightPath}. Run node scripts/build-server.mjs first`);
    }
    const { chromium } = await import(playwrightPath);
    const preload = await readFile(join(session.repoRoot, "shell", "preload.js"), "utf8");

    let pickedFolder = session.folderDir;
    const runtimeErrors = [];

    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.setDefaultTimeout(45_000);
    page.on("pageerror", (error) => runtimeErrors.push({ kind: "pageerror", message: String(error) }));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        runtimeErrors.push({ kind: "console.error", message: msg.text() });
      }
    });
    await page.exposeBinding("__xtworkPickFolder", (source) => {
      let frameOrigin = "";
      try {
        frameOrigin = new URL(source.frame.url()).origin;
      } catch {}
      if (source.frame !== page.mainFrame() || frameOrigin !== session.origin) {
        throw new Error("forbidden");
      }
      return pickedFolder;
    });

    const init = {
      origin: session.origin,
      wsOrigin: session.wsOrigin,
      bootstrapToken: session.bootstrapToken,
      platform: "darwin",
      preferredLanguages: [session.language || "zh-CN"],
      branding: {
        baseName: session.brand.name,
        displayName: session.brand.displayName,
        stageLabel: session.brand.stageLabel,
      },
    };
    await page.addInitScript({
      content: `if (window.top === window && window.location.origin === ${JSON.stringify(session.origin)}) {
        window.mygo = {
          on: () => () => {},
          call: async (method, ...args) => {
            switch (method) {
              case "Desktop.GetLocalEnvironmentBearerToken": return ${JSON.stringify(session.bearer)};
              case "Desktop.ReadClientState": return localStorage.getItem("verify-xtwork:" + args[0]);
              case "Desktop.WriteClientState": localStorage.setItem("verify-xtwork:" + args[0], args[1]); return;
              case "Desktop.PickFolder": return await window.__xtworkPickFolder();
              case "Desktop.GetWindowCornerRadius": return 8;
              case "Desktop.GetUpdateState": return null;
              default: return null;
            }
          },
        };
        (${preload})(${JSON.stringify(init)});
      } else {
        try {
          delete window.__xtworkPickFolder;
        } catch {}
      }`,
    });

    const handleAction = async (body, signal, deadlineAt) => {
      const action = body.action ?? "";
      const positionals = Array.isArray(body.positionals) ? body.positionals : [];
      const flags = body.flags ?? {};

      if (action === "goto") {
        const timeout = assertActionActive(signal, deadlineAt);
        const route = positionals[0] ?? flags.route ?? "/";
        const normalized = route.startsWith("/") ? route : `/${route}`;
        await page.goto(`${session.origin}/#${normalized}`, { timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "reload") {
        const timeout = assertActionActive(signal, deadlineAt);
        await page.reload({ timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "set-picker") {
        assertActionActive(signal, deadlineAt);
        if (flags.target === "vault") {
          pickedFolder = session.vaultDir;
        } else if (flags.target === "folder") {
          pickedFolder = session.folderDir;
        } else if (typeof flags.path === "string" && flags.path) {
          pickedFolder = resolve(flags.path);
        } else {
          throw new Error("set-picker requires --target <folder|vault> or --path <absPath>");
        }
        return { ok: true, pickedFolder };
      }

      if (action === "click") {
        const { locator } = buildLocator(page, flags);
        await runCancelableClick(locator, signal, deadlineAt);
        return { ok: true, url: page.url() };
      }

      if (action === "fill") {
        const { locator } = buildLocator(page, flags);
        await runCancelableFill(locator, String(flags.value ?? ""), signal, deadlineAt);
        return { ok: true, url: page.url() };
      }

      if (action === "press") {
        const key = typeof flags.key === "string" ? flags.key : positionals[0];
        if (!key) throw new Error("press requires --key <key>");
        if (flags.role || flags.text || flags.selector) {
          const { locator } = buildLocator(page, flags);
          await runCancelablePress(locator, key, signal, deadlineAt);
        } else {
          assertActionActive(signal, deadlineAt);
          await page.keyboard.press(key);
        }
        return { ok: true, url: page.url() };
      }

      if (action === "wait") {
        if (typeof flags.url === "string" && flags.url) {
          const timeout = assertActionActive(signal, deadlineAt);
          await page.waitForURL(new RegExp(flags.url), { timeout });
          return { ok: true, url: page.url() };
        }
        const { locator } = buildLocator(page, flags);
        const state = typeof flags.state === "string" ? flags.state : "visible";
        await waitForCancelable(locator, state, signal, deadlineAt);
        if (typeof flags.attr === "string" && flags.attr) {
          const expected = String(flags["attr-value"] ?? "");
          while (true) {
            const remaining = assertActionActive(signal, deadlineAt);
            const actual = await locator.getAttribute(flags.attr, { timeout: Math.min(remaining, 250) });
            if (actual === expected) break;
            if (Date.now() + 100 >= deadlineAt) {
              throw new Error(`Timed out waiting for ${flags.attr}=${expected} (got ${actual})`);
            }
            await delay(100, undefined, { signal }).catch(() => {});
          }
        }
        if (flags.enabled === true || flags.enabled === "true") {
          while (true) {
            const remaining = assertActionActive(signal, deadlineAt);
            if (!(await locator.isDisabled({ timeout: Math.min(remaining, 250) }))) break;
            if (Date.now() + 100 >= deadlineAt) {
              throw new Error("Timed out waiting for control to become enabled");
            }
            await delay(100, undefined, { signal }).catch(() => {});
          }
        }
        return { ok: true, url: page.url() };
      }

      if (action === "text") {
        const timeout = assertActionActive(signal, deadlineAt);
        const target =
          flags.role || flags.text || flags.selector
            ? buildLocator(page, flags).locator
            : typeof flags.frame === "string" && flags.frame
              ? page.frameLocator(`iframe[title=${JSON.stringify(flags.frame)}]`).locator("body")
              : page.locator("body");
        const text = await target.innerText({ timeout });
        return { ok: true, url: page.url(), text };
      }

      if (action === "count") {
        assertActionActive(signal, deadlineAt);
        const { locator } = buildLocator(page, flags);
        return { ok: true, count: await locator.count() };
      }

      if (action === "attr") {
        const timeout = assertActionActive(signal, deadlineAt);
        const { locator } = buildLocator(page, flags);
        const attrName = typeof flags.attr === "string" ? flags.attr : "";
        if (!attrName) throw new Error("attr requires --attr <name>");
        return { ok: true, attr: attrName, value: await locator.getAttribute(attrName, { timeout }) };
      }

      if (action === "snapshot") {
        const timeout = assertActionActive(signal, deadlineAt);
        const scope =
          typeof flags.frame === "string" && flags.frame
            ? page.frameLocator(`iframe[title=${JSON.stringify(flags.frame)}]`)
            : page;
        const aria = await scope.locator("body").ariaSnapshot({ timeout });
        if (typeof flags.out === "string" && flags.out) {
          const targetPath = resolveEvidencePath(session, flags.out);
          await mkdir(dirname(targetPath), { recursive: true });
          await writeFile(targetPath, `${aria}\n`, "utf8");
          const info = await stat(targetPath);
          return { ok: true, path: targetPath, bytes: info.size, url: page.url() };
        }
        return { ok: true, url: page.url(), aria };
      }

      if (action === "screenshot") {
        const timeout = assertActionActive(signal, deadlineAt);
        const targetPath = resolveEvidencePath(session, flags.out);
        await mkdir(dirname(targetPath), { recursive: true });
        await page.screenshot({
          path: targetPath,
          fullPage: flags["full-page"] === true || flags["full-page"] === "true",
          timeout,
        });
        const info = await stat(targetPath);
        return { ok: true, path: targetPath, bytes: info.size, url: page.url() };
      }

      if (action === "errors") {
        assertActionActive(signal, deadlineAt);
        const snapshotErrors = [...runtimeErrors];
        if (flags.clear === true || flags.clear === "true") {
          runtimeErrors.length = 0;
        }
        if (typeof flags.out === "string" && flags.out) {
          const targetPath = resolveEvidencePath(session, flags.out);
          await mkdir(dirname(targetPath), { recursive: true });
          await writeFile(targetPath, `${JSON.stringify(snapshotErrors, null, 2)}\n`, "utf8");
          return { ok: true, path: targetPath, count: snapshotErrors.length, errors: snapshotErrors };
        }
        return { ok: true, count: snapshotErrors.length, errors: snapshotErrors };
      }

      if (action === "state") {
        assertActionActive(signal, deadlineAt);
        return {
          ok: true,
          url: page.url(),
          pickedFolder,
          runtimeErrorCount: runtimeErrors.length,
        };
      }

      throw new Error(`Unsupported browser action '${action}'`);
    };

    let queue = Promise.resolve();
    const runExclusive = (fn) => {
      const next = queue.then(fn, fn);
      queue = next.catch(() => {});
      return next;
    };

    controlServer = createServer((request, response) => {
      if (request.headers.authorization !== `Bearer ${browserToken}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      if (request.method === "GET" && request.url === "/health") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, pid: process.pid, url: page.url() }));
        return;
      }
      if (request.method === "POST" && request.url === "/close") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ok: true, closing: true }));
        setTimeout(() => void shutdown(), 50);
        return;
      }
      if (request.method === "POST" && request.url === "/action") {
        const controller = new AbortController();
        response.on("close", () => {
          if (!response.writableEnded) {
            controller.abort(new Error("Client disconnected before action completed"));
          }
        });
        readRequestJson(request)
          .then((body) => {
            const requestedTimeout =
              Number.isInteger(body?.timeoutMs) && body.timeoutMs > 0
                ? body.timeoutMs
                : parsePositiveIntFlag(body?.flags?.timeout, 45_000, "timeout");
            const deadlineAt = Date.now() + requestedTimeout;
            return runExclusive(() => {
              assertActionActive(controller.signal, deadlineAt);
              return handleAction(body, controller.signal, deadlineAt);
            });
          })
          .then((result) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify(result));
            }
          })
          .catch((error) => {
            if (!response.writableEnded && !response.destroyed) {
              response.writeHead(400, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
            }
          });
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: "not_found" }));
    });

    await new Promise((resolveListen, rejectListen) => {
      controlServer.once("error", rejectListen);
      controlServer.listen(0, "127.0.0.1", resolveListen);
    });
    const browserPort = controlServer.address().port;

    await writeJsonAtomic(readyPath, {
      browserPid: process.pid,
      browserPort,
      browserToken,
    });
  } catch (error) {
    await writePrivateText(browserErrorPath, `${String(error)}\n`).catch(() => {});
    await shutdown();
  }
}

async function callSupervisorBrowser(session, endpoint) {
  if (!session.supervisorPort || !session.supervisorToken || !isPidAlive(session.supervisorPid)) {
    throw new Error("Session supervisor is not running. Relaunch with a new --run-id.");
  }
  const response = await fetch(`http://127.0.0.1:${session.supervisorPort}${endpoint}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${session.supervisorToken}` },
    signal: AbortSignal.timeout(45_000),
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) {
    throw new Error(payload?.error || `Supervisor ${endpoint} failed with status ${response.status}`);
  }
  return payload;
}

async function launchCommand(flags) {
  if (flags.mode !== undefined && flags.mode !== "app") {
    throw new Error(
      `Unsupported --mode '${String(flags.mode)}'. Verification runs only against the packaged .app bundle. Run node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg`,
    );
  }

  const repoRoot = resolve(typeof flags["repo-root"] === "string" ? flags["repo-root"] : defaultRepoRoot());
  const zeroChannel = Boolean(flags["zero-channel"]);
  const language = typeof flags.language === "string" ? flags.language : "zh-CN";
  const runId =
    typeof flags["run-id"] === "string"
      ? flags["run-id"]
      : `${Date.now()}-${randomBytes(3).toString("hex")}`;
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error(`Invalid --run-id '${runId}'. Use only letters, numbers, '.', '_', and '-'.`);
  }

  const evidenceDir = resolve(
    typeof flags["evidence-dir"] === "string"
      ? flags["evidence-dir"]
      : join(repoRoot, ".build", "verify-evidence", runId),
  );
  const stateDir = `/tmp/xtwork-verify-${runId}`;
  const tmpDir = join(stateDir, "tmp");
  const dataDir = join(stateDir, "data");
  const workspaceDir = join(dataDir, "workspace");
  const folderDir = join(stateDir, "test-folder");
  const vaultDir = join(stateDir, "obsidian-vault");
  const serverLog = join(stateDir, "server.log");
  const sessionPath = join(stateDir, "session.json");
  const specPath = join(stateDir, "spec.json");
  const launchErrorPath = join(stateDir, "launch-error.txt");

  const artifacts = await resolveArtifacts(repoRoot);
  const buildInputs = inspectBuildInputs(repoRoot);

  try {
    await mkdir(stateDir, { recursive: false, mode: 0o700 });
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(
        `Run directory ${stateDir} already exists. Clean it up with 'cleanup --session ${sessionPath}' or pass a new --run-id.`,
      );
    }
    throw error;
  }
  await chmod(stateDir, 0o700);
  await mkdir(tmpDir, { recursive: true, mode: 0o700 });
  await chmod(tmpDir, 0o700);
  await mkdir(workspaceDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  await mkdir(join(stateDir, "xdg", "data"), { recursive: true, mode: 0o700 });
  await mkdir(join(stateDir, "xdg", "config"), { recursive: true, mode: 0o700 });
  await mkdir(join(stateDir, "xdg", "cache"), { recursive: true, mode: 0o700 });
  await mkdir(join(stateDir, "xdg", "state"), { recursive: true, mode: 0o700 });
  await mkdir(folderDir, { recursive: true, mode: 0o700 });
  await mkdir(vaultDir, { recursive: true, mode: 0o700 });
  await mkdir(evidenceDir, { recursive: true });

  execFileSync("git", ["init", "-q", folderDir]);
  await writeFile(join(folderDir, "evidence.txt"), "Verification folder evidence\n", "utf8");
  await writeFile(join(vaultDir, "Welcome.md"), "# Verification Vault\n\nSeed note for plugin verification.\n", "utf8");

  for (const candidate of [
    join(homedir(), "Library", "Application Support", "Xtwork-v2", "tools", "chrome-headless-shell"),
    join(homedir(), ".t3", "tools", "chrome-headless-shell"),
  ]) {
    if (existsSync(candidate)) {
      await mkdir(join(dataDir, "tools"), { recursive: true, mode: 0o700 });
      await cp(candidate, join(dataDir, "tools", "chrome-headless-shell"), { recursive: true });
      break;
    }
  }

  const port = await reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const launchNonce = randomBytes(16).toString("hex");
  const secret = randomBytes(32).toString("hex");
  const bootstrapToken = createHmac("sha256", secret)
    .update(`t3-desktop-bootstrap:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}`)
    .digest("hex");

  const spec = {
    runId,
    launchNonce,
    repoRoot,
    gitHead: buildInputs.head,
    headCommitEpochMs: buildInputs.commitEpochMs,
    sourceFingerprint: buildInputs.sourceFingerprint,
    mode: artifacts.mode,
    zeroChannel,
    language,
    port,
    origin,
    wsOrigin: origin.replace(/^http/, "ws"),
    bootstrapToken,
    secret,
    stateDir,
    tmpDir,
    dataDir,
    workspaceDir,
    folderDir,
    vaultDir,
    evidenceDir,
    serverLog,
    sessionPath,
    brand: artifacts.brand,
    artifacts,
  };
  await writeJsonAtomic(specPath, spec);

  const supervisorProc = spawn(
    process.execPath,
    [import.meta.filename, "--internal-supervisor", "--spec-file", specPath],
    { detached: true, stdio: "ignore" },
  );
  const supervisorPid = supervisorProc.pid ?? null;
  supervisorProc.unref();

  let session = null;
  for (let i = 0; i < 620; i += 1) {
    if (existsSync(sessionPath)) {
      const candidate = JSON.parse(await readFile(sessionPath, "utf8"));
      if (candidate.launchNonce === launchNonce && candidate.supervisorPid === supervisorPid) {
        session = candidate;
        break;
      }
    }
    if (existsSync(launchErrorPath)) {
      await stopPid(supervisorPid);
      throw new Error((await readFile(launchErrorPath, "utf8")).trim());
    }
    if (!isPidAlive(supervisorPid)) {
      throw new Error(`Supervisor exited before ready. Check log at ${serverLog}`);
    }
    await delay(200);
  }

  if (!session) {
    await stopPid(supervisorPid);
    throw new Error(`Timed out waiting for session readiness. Check log at ${serverLog}`);
  }

  await delay(2500);
  let stayAliveOk = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!isPidAlive(session.serverPid)) {
      break;
    }
    const stayAliveRes = await fetch(`${session.origin}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(5000),
    }).catch(() => null);
    if (stayAliveRes?.ok) {
      stayAliveOk = true;
      break;
    }
    await delay(500);
  }
  if (!isPidAlive(session.serverPid) || !stayAliveOk) {
    await stopPid(session.serverPid);
    await stopPid(session.supervisorPid);
    throw new Error(`Server exited shortly after startup. Check log at ${serverLog}`);
  }

  const buildFresh =
    buildInputs.dirtySources.length === 0 &&
    session.artifactMtimeMs >= Math.max(buildInputs.commitEpochMs, buildInputs.maxSourceMtimeMs);
  console.log(
    JSON.stringify(
      {
        ok: true,
        sessionPath,
        evidenceDir,
        origin: session.origin,
        supervisorPid: session.supervisorPid,
        serverPid: session.serverPid,
        modelPort: session.modelPort,
        gitHead: session.gitHead,
        sourceFingerprint: session.sourceFingerprint,
        dirtySources: buildInputs.dirtySources,
        buildFresh,
        mode: session.mode,
        zeroChannel: session.zeroChannel,
        language: session.language,
        pluginIds: session.pluginIds,
      },
      null,
      2,
    ),
  );
}

async function readSession(flags) {
  const sessionPath = flags.session;
  if (typeof sessionPath !== "string" || !sessionPath) {
    throw new Error("Missing --session <path>");
  }
  return {
    sessionPath: resolve(sessionPath),
    session: JSON.parse(await readFile(resolve(sessionPath), "utf8")),
  };
}

async function doctorCommand(flags) {
  const { session } = await readSession(flags);
  const processAlive =
    isPidAlive(session.serverPid) &&
    (session.supervisorPid ? isPidAlive(session.supervisorPid) : true);
  const browserAlive = session.browserPid ? isPidAlive(session.browserPid) : false;
  const buildInputs = inspectBuildInputs(session.repoRoot);
  const headMatches = buildInputs.head === session.gitHead;
  const sourceMatches =
    typeof session.sourceFingerprint === "string" && buildInputs.sourceFingerprint === session.sourceFingerprint;
  const buildFresh =
    sourceMatches &&
    buildInputs.dirtySources.length === 0 &&
    (session.artifactMtimeMs ?? 0) >= Math.max(buildInputs.commitEpochMs, buildInputs.maxSourceMtimeMs);

  const [envRes, pluginsRes, channelsRes] = await Promise.all([
    fetch(`${session.origin}/.well-known/t3/environment`, {
      signal: AbortSignal.timeout(2000),
    }).catch(() => null),
    fetch(`${session.origin}/api/xtwork/plugins`, {
      headers: { Authorization: `Bearer ${session.bearer}` },
      signal: AbortSignal.timeout(2000),
    }).catch(() => null),
    fetch(`${session.origin}/api/xtwork/channels/state`, {
      headers: { Authorization: `Bearer ${session.bearer}` },
      signal: AbortSignal.timeout(2000),
    }).catch(() => null),
  ]);

  let pluginIds = [];
  let failedPlugins = [];
  if (pluginsRes?.ok) {
    const data = await pluginsRes.json().catch(() => null);
    if (Array.isArray(data?.plugins)) {
      pluginIds = data.plugins.map((entry) => entry?.pluginId);
      failedPlugins = data.plugins.filter((entry) => entry?.state === "failed").map((entry) => entry?.pluginId);
    }
  }

  const healthy =
    processAlive &&
    headMatches &&
    sourceMatches &&
    Boolean(envRes?.ok) &&
    Boolean(pluginsRes?.ok) &&
    Boolean(channelsRes?.ok) &&
    failedPlugins.length === 0 &&
    ["todo", "calendar", "obsidian"].every((id) => pluginIds.includes(id));

  console.log(
    JSON.stringify(
      {
        healthy,
        origin: session.origin,
        dataDir: session.dataDir,
        evidenceDir: session.evidenceDir,
        gitHead: session.gitHead,
        currentHead: buildInputs.head,
        headMatches,
        sourceFingerprint: session.sourceFingerprint ?? null,
        currentSourceFingerprint: buildInputs.sourceFingerprint,
        sourceMatches,
        dirtySources: buildInputs.dirtySources,
        buildFresh,
        processAlive,
        browserAlive,
        envOk: Boolean(envRes?.ok),
        pluginsOk: Boolean(pluginsRes?.ok) && failedPlugins.length === 0,
        channelsOk: Boolean(channelsRes?.ok),
        pluginIds,
        failedPlugins,
      },
      null,
      2,
    ),
  );
  if (!healthy) process.exit(1);
}

async function apiCommand(positionals, flags) {
  const { session } = await readSession(flags);
  const method = (positionals[0] ?? "GET").toUpperCase();
  const path = positionals[1];
  if (!path) {
    throw new Error("Usage: api --session <path> <METHOD> <path> [--body <json>] [--timeout <ms>] [--out <path>]");
  }
  const timeoutMs = parsePositiveIntFlag(flags.timeout, 45_000, "timeout");
  const headers = { Authorization: `Bearer ${session.bearer}` };
  const init = { method, headers, signal: AbortSignal.timeout(timeoutMs) };
  if (typeof flags.body === "string") {
    headers["Content-Type"] = "application/json";
    init.body = flags.body;
  }
  const response = await fetch(`${session.origin}${path}`, init);
  const text = await response.text();
  let parsedBody = text;
  try {
    parsedBody = JSON.parse(text);
  } catch {}

  let outPath = null;
  if (typeof flags.out === "string" && flags.out) {
    outPath = resolveEvidencePath(session, flags.out);
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(
      outPath,
      typeof parsedBody === "string" ? parsedBody : `${JSON.stringify(parsedBody, null, 2)}\n`,
      "utf8",
    );
  }

  console.log(
    JSON.stringify(
      {
        status: response.status,
        ok: response.ok,
        ...(outPath ? { out: outPath } : {}),
        body: parsedBody,
      },
      null,
      2,
    ),
  );
  if (!response.ok) process.exit(1);
}

async function browserCommand(positionals, flags) {
  const { session } = await readSession(flags);
  const action = positionals[0] ?? "";
  if (!action) {
    throw new Error(
      "Usage: browser --session <path> <goto|reload|click|fill|press|wait|set-picker|text|count|attr|snapshot|screenshot|errors|state|close> [options]",
    );
  }

  if (action === "close") {
    const payload = await callSupervisorBrowser(session, "/browser/close");
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  const actionTimeoutMs = parsePositiveIntFlag(flags.timeout, 45_000, "timeout");
  const transportTimeoutMs = Math.max(60_000, actionTimeoutMs + 15_000);
  const browserEndpoint = await callSupervisorBrowser(session, "/browser/ensure");
  const response = await fetch(`http://127.0.0.1:${browserEndpoint.browserPort}/action`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${browserEndpoint.browserToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action,
      positionals: positionals.slice(1),
      flags,
      timeoutMs: actionTimeoutMs,
    }),
    signal: AbortSignal.timeout(transportTimeoutMs),
  });
  const payload = await response.json();
  console.log(JSON.stringify(payload, null, 2));
  if (!response.ok || !payload.ok) {
    process.exit(1);
  }
}

async function listFilesRecursive(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full)));
    } else {
      const info = await stat(full);
      results.push({ path: full, size: info.size });
    }
  }
  return results;
}

async function cleanupCommand(flags) {
  const { sessionPath, session } = await readSession(flags);
  const stoppedPids = [];
  if (await stopPid(session.supervisorPid)) stoppedPids.push(session.supervisorPid);
  let latestSession = session;
  try {
    latestSession = JSON.parse(await readFile(sessionPath, "utf8"));
  } catch {}
  for (const pid of new Set([session.browserPid, latestSession.browserPid, session.serverPid, latestSession.serverPid])) {
    if (await stopPid(pid)) stoppedPids.push(pid);
  }
  await rm(session.stateDir, { recursive: true, force: true });
  const evidenceFiles = existsSync(session.evidenceDir)
    ? await listFilesRecursive(session.evidenceDir)
    : [];
  console.log(
    JSON.stringify(
      {
        ok: true,
        stoppedPids,
        stateDirRemoved: !existsSync(session.stateDir),
        evidenceDir: session.evidenceDir,
        evidenceFileCount: evidenceFiles.length,
        evidenceFiles,
      },
      null,
      2,
    ),
  );
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.flags["internal-supervisor"]) {
  await runInternalSupervisor(parsed.flags["spec-file"]);
} else if (parsed.flags["internal-browser"]) {
  await runInternalBrowser(parsed.flags.session, parsed.flags["ready-file"], parsed.flags["error-file"]);
} else if (parsed.command === "launch") {
  await launchCommand(parsed.flags);
} else if (parsed.command === "doctor") {
  await doctorCommand(parsed.flags);
} else if (parsed.command === "api") {
  await apiCommand(parsed.positionals, parsed.flags);
} else if (parsed.command === "browser") {
  await browserCommand(parsed.positionals, parsed.flags);
} else if (parsed.command === "cleanup") {
  await cleanupCommand(parsed.flags);
} else {
  console.error("Usage: control-xtwork.mjs <launch|doctor|browser|api|cleanup> [options]");
  process.exit(1);
}
