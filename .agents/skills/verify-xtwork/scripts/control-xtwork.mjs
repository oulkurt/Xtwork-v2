#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { closeSync, existsSync, openSync, statSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith("--")) {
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
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, filePath);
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

async function resolveArtifacts(repoRoot, modeFlag) {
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
  const appServer = join(appResources, "server", "dist", "bin.mjs");
  const devServer = join(repoRoot, ".build", "t3code", "apps", "server", "dist", "bin.mjs");
  const devPluginHost = join(repoRoot, ".build", "verify-bin", "xtwork-plugin-host");

  if (modeFlag === "app" || (modeFlag === "auto" && existsSync(appServer))) {
    if (!existsSync(appServer)) {
      throw new Error(`Packaged app missing at ${appServer}. Run node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg`);
    }
    return {
      mode: "app",
      brand,
      nodeBin: join(appResources, "node", "bin", "node"),
      bundledNodeDir: join(appResources, "node", "bin"),
      serverBin: appServer,
      artifactMtimeMs: Math.floor(statSync(appServer).mtimeMs),
      pluginHostBin: join(appResources, "plugin-host", "xtwork-plugin-host"),
      pluginsDir: join(appResources, "plugins"),
      brandConfig: join(appResources, "brand.json"),
      piBin: join(appResources, "runtime", "pi", "pi"),
    };
  }

  if (modeFlag === "server" || (modeFlag === "auto" && existsSync(devServer) && existsSync(devPluginHost))) {
    if (!existsSync(devServer) || !existsSync(devPluginHost)) {
      throw new Error("Server build or .build/verify-bin/xtwork-plugin-host missing. Run node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg");
    }
    return {
      mode: "server",
      brand,
      nodeBin: process.execPath,
      bundledNodeDir: dirname(process.execPath),
      serverBin: devServer,
      artifactMtimeMs: Math.floor(statSync(devServer).mtimeMs),
      pluginHostBin: devPluginHost,
      pluginsDir: join(repoRoot, "plugins"),
      brandConfig: join(repoRoot, "overlay", "brand", "brand.json"),
      piBin: join(repoRoot, "runtime", "pi", "pi"),
    };
  }

  throw new Error("No built desktop app or server artifact found. Run node scripts/build-server.mjs && node scripts/build-desktop.mjs --skip-dmg");
}

function readGitMetadata(repoRoot) {
  const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const commitEpochSec = Number.parseInt(
    execFileSync("git", ["-C", repoRoot, "show", "-s", "--format=%ct", "HEAD"], { encoding: "utf8" }).trim(),
    10,
  );
  return {
    head,
    commitEpochMs: Number.isFinite(commitEpochSec) ? commitEpochSec * 1000 : 0,
  };
}

async function runInternalSupervisor(specPath) {
  const spec = JSON.parse(await readFile(resolve(specPath), "utf8"));
  const launchErrorPath = join(spec.stateDir, "launch-error.txt");
  let modelHandle = null;
  let serverPid = null;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopPid(serverPid);
    if (modelHandle?.server) {
      await new Promise((resolveClose) => {
        modelHandle.server.close(resolveClose);
        setTimeout(resolveClose, 1000).unref();
      });
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  try {
    if (!spec.zeroChannel) {
      modelHandle = await startMockModelServer();
    }

    const childEnv = { ...process.env };
    delete childEnv.XTWORK_MODEL_UPSTREAM_URL;
    delete childEnv.XTWORK_MODEL_UPSTREAM_MODEL;
    delete childEnv.XTWORK_MODEL_UPSTREAM_KEY_FILE;
    delete childEnv.XTWORK_DEV_FALLBACK;
    Object.assign(childEnv, {
      HOME: spec.stateDir,
      PATH: "/usr/bin:/bin",
      SHELL: "/bin/sh",
      T3CODE_TELEMETRY_ENABLED: "false",
      XTWORK_BUNDLED_NODE_BIN: spec.artifacts.bundledNodeDir,
      XTWORK_DATA_DIR: spec.dataDir,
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

    const logFd = openSync(spec.serverLog, "a");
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
        if (modelHandle?.server) {
          modelHandle.server.close(() => process.exit(code ?? 0));
          setTimeout(() => process.exit(code ?? 0), 1000).unref();
        } else {
          process.exit(code ?? (signal ? 1 : 0));
        }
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
      await writeFile(
        launchErrorPath,
        `Server did not reach usable state. Check log at ${spec.serverLog}\n`,
        "utf8",
      );
      await shutdown();
      return;
    }

    const session = {
      runId: spec.runId,
      repoRoot: spec.repoRoot,
      gitHead: spec.gitHead,
      headCommitEpochMs: spec.headCommitEpochMs,
      artifactMtimeMs: spec.artifacts.artifactMtimeMs,
      mode: spec.mode,
      zeroChannel: spec.zeroChannel,
      language: spec.language,
      origin: spec.origin,
      wsOrigin: spec.wsOrigin,
      bootstrapToken: spec.bootstrapToken,
      bearer,
      supervisorPid: process.pid,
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
    await writeJsonAtomic(spec.sessionPath, session);
    setInterval(() => {}, 60_000);
  } catch (error) {
    await writeFile(launchErrorPath, `${String(error)}\n`, "utf8").catch(() => {});
    await shutdown();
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

async function runInternalBrowser(sessionPathArg) {
  const sessionPath = resolve(sessionPathArg);
  const session = JSON.parse(await readFile(sessionPath, "utf8"));
  const browserErrorPath = join(session.stateDir, "browser-error.txt");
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
    await page.exposeFunction("__xtworkPickFolder", () => pickedFolder);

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
      content: `window.mygo = {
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
      }; (${preload})(${JSON.stringify(init)});`,
    });

    const handleAction = async (body) => {
      const action = body.action ?? "";
      const positionals = Array.isArray(body.positionals) ? body.positionals : [];
      const flags = body.flags ?? {};
      const timeout =
        typeof flags.timeout === "string" && /^\d+$/.test(flags.timeout)
          ? Number.parseInt(flags.timeout, 10)
          : 45_000;

      if (action === "goto") {
        const route = positionals[0] ?? flags.route ?? "/";
        const normalized = route.startsWith("/") ? route : `/${route}`;
        await page.goto(`${session.origin}/#${normalized}`, { timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "reload") {
        await page.reload({ timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "set-picker") {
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
        await locator.click({ timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "fill") {
        const { locator } = buildLocator(page, flags);
        await locator.fill(String(flags.value ?? ""), { timeout });
        return { ok: true, url: page.url() };
      }

      if (action === "press") {
        const key = typeof flags.key === "string" ? flags.key : positionals[0];
        if (!key) throw new Error("press requires --key <key>");
        if (flags.role || flags.text || flags.selector) {
          const { locator } = buildLocator(page, flags);
          await locator.press(key, { timeout });
        } else {
          await page.keyboard.press(key);
        }
        return { ok: true, url: page.url() };
      }

      if (action === "wait") {
        if (typeof flags.url === "string" && flags.url) {
          await page.waitForURL(new RegExp(flags.url), { timeout });
          return { ok: true, url: page.url() };
        }
        const { locator } = buildLocator(page, flags);
        const state = typeof flags.state === "string" ? flags.state : "visible";
        await locator.waitFor({ state, timeout });
        if (typeof flags.attr === "string" && flags.attr) {
          const expected = String(flags["attr-value"] ?? "");
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            const actual = await locator.getAttribute(flags.attr);
            if (actual === expected) break;
            await delay(100);
          }
          const finalVal = await locator.getAttribute(flags.attr);
          if (finalVal !== expected) {
            throw new Error(`Timed out waiting for ${flags.attr}=${expected} (got ${finalVal})`);
          }
        }
        if (flags.enabled === true || flags.enabled === "true") {
          const deadline = Date.now() + timeout;
          while (Date.now() < deadline) {
            if (!(await locator.isDisabled())) break;
            await delay(100);
          }
          if (await locator.isDisabled()) {
            throw new Error("Timed out waiting for control to become enabled");
          }
        }
        return { ok: true, url: page.url() };
      }

      if (action === "text") {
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
        const { locator } = buildLocator(page, flags);
        return { ok: true, count: await locator.count() };
      }

      if (action === "attr") {
        const { locator } = buildLocator(page, flags);
        const attrName = typeof flags.attr === "string" ? flags.attr : "";
        if (!attrName) throw new Error("attr requires --attr <name>");
        return { ok: true, attr: attrName, value: await locator.getAttribute(attrName, { timeout }) };
      }

      if (action === "snapshot") {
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
        const targetPath = resolveEvidencePath(session, flags.out);
        await mkdir(dirname(targetPath), { recursive: true });
        await page.screenshot({
          path: targetPath,
          fullPage: flags["full-page"] === true || flags["full-page"] === "true",
        });
        const info = await stat(targetPath);
        return { ok: true, path: targetPath, bytes: info.size, url: page.url() };
      }

      if (action === "errors") {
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
        readRequestJson(request)
          .then((body) => runExclusive(() => handleAction(body)))
          .then((result) => {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(result));
          })
          .catch((error) => {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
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

    const latest = JSON.parse(await readFile(sessionPath, "utf8"));
    latest.browserPid = process.pid;
    latest.browserPort = browserPort;
    latest.browserToken = browserToken;
    await writeJsonAtomic(sessionPath, latest);
  } catch (error) {
    await writeFile(browserErrorPath, `${String(error)}\n`, "utf8").catch(() => {});
    await shutdown();
  }
}

async function ensureBrowserDaemon(sessionPath, session) {
  if (
    session.browserPid &&
    isPidAlive(session.browserPid) &&
    session.browserPort &&
    session.browserToken
  ) {
    const res = await fetch(`http://127.0.0.1:${session.browserPort}/health`, {
      headers: { Authorization: `Bearer ${session.browserToken}` },
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (res?.ok) {
      return session;
    }
  }

  const browserErrorPath = join(session.stateDir, "browser-error.txt");
  await rm(browserErrorPath, { force: true }).catch(() => {});
  const proc = spawn(
    process.execPath,
    [import.meta.filename, "--internal-browser", "--session", sessionPath],
    { detached: true, stdio: "ignore" },
  );
  const pid = proc.pid ?? null;
  proc.unref();

  for (let i = 0; i < 150; i += 1) {
    if (existsSync(browserErrorPath)) {
      throw new Error((await readFile(browserErrorPath, "utf8")).trim());
    }
    const updated = JSON.parse(await readFile(sessionPath, "utf8"));
    if (
      updated.browserPid === pid &&
      updated.browserPort &&
      updated.browserToken &&
      isPidAlive(pid)
    ) {
      const res = await fetch(`http://127.0.0.1:${updated.browserPort}/health`, {
        headers: { Authorization: `Bearer ${updated.browserToken}` },
        signal: AbortSignal.timeout(1000),
      }).catch(() => null);
      if (res?.ok) {
        return updated;
      }
    }
    if (!isPidAlive(pid)) {
      throw new Error("Browser daemon exited before becoming ready");
    }
    await delay(200);
  }
  await stopPid(pid);
  throw new Error("Timed out waiting for browser daemon readiness");
}

async function launchCommand(flags) {
  const repoRoot = resolve(typeof flags["repo-root"] === "string" ? flags["repo-root"] : defaultRepoRoot());
  const modeFlag = typeof flags.mode === "string" ? flags.mode : "auto";
  const zeroChannel = Boolean(flags["zero-channel"]);
  const language = typeof flags.language === "string" ? flags.language : "zh-CN";
  const runId =
    typeof flags["run-id"] === "string"
      ? flags["run-id"]
      : `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const evidenceDir = resolve(
    typeof flags["evidence-dir"] === "string"
      ? flags["evidence-dir"]
      : join(repoRoot, ".build", "verify-evidence", runId),
  );
  const stateDir = `/tmp/xtwork-verify-${runId}`;
  const dataDir = join(stateDir, "data");
  const workspaceDir = join(dataDir, "workspace");
  const folderDir = join(stateDir, "test-folder");
  const vaultDir = join(stateDir, "obsidian-vault");
  const serverLog = join(stateDir, "server.log");
  const sessionPath = join(stateDir, "session.json");
  const specPath = join(stateDir, "spec.json");
  const launchErrorPath = join(stateDir, "launch-error.txt");

  const artifacts = await resolveArtifacts(repoRoot, modeFlag);
  const gitMeta = readGitMetadata(repoRoot);

  await mkdir(workspaceDir, { recursive: true });
  await mkdir(folderDir, { recursive: true });
  await mkdir(vaultDir, { recursive: true });
  await mkdir(evidenceDir, { recursive: true });

  execFileSync("git", ["init", "-q", folderDir]);
  await writeFile(join(folderDir, "evidence.txt"), "Verification folder evidence\n", "utf8");
  await writeFile(join(vaultDir, "Welcome.md"), "# Verification Vault\n\nSeed note for plugin verification.\n", "utf8");

  for (const candidate of [
    join(homedir(), "Library", "Application Support", "Xtwork-v2", "tools", "chrome-headless-shell"),
    join(homedir(), ".t3", "tools", "chrome-headless-shell"),
  ]) {
    if (existsSync(candidate)) {
      await mkdir(join(dataDir, "tools"), { recursive: true });
      await cp(candidate, join(dataDir, "tools", "chrome-headless-shell"), { recursive: true });
      break;
    }
  }

  const port = await reserveLoopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString("hex");
  const bootstrapToken = createHmac("sha256", secret)
    .update(`t3-desktop-bootstrap:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}`)
    .digest("hex");

  const spec = {
    runId,
    repoRoot,
    gitHead: gitMeta.head,
    headCommitEpochMs: gitMeta.commitEpochMs,
    mode: artifacts.mode,
    zeroChannel,
    language,
    port,
    origin,
    wsOrigin: origin.replace(/^http/, "ws"),
    bootstrapToken,
    secret,
    stateDir,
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
      session = JSON.parse(await readFile(sessionPath, "utf8"));
      break;
    }
    if (existsSync(launchErrorPath)) {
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

  const buildFresh = session.artifactMtimeMs >= session.headCommitEpochMs;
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
  const gitMeta = readGitMetadata(session.repoRoot);
  const headMatches = gitMeta.head === session.gitHead;
  const buildFresh = (session.artifactMtimeMs ?? 0) >= gitMeta.commitEpochMs;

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
        currentHead: gitMeta.head,
        headMatches,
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
    throw new Error("Usage: api --session <path> <METHOD> <path> [--body <json>] [--out <path>]");
  }
  const headers = { Authorization: `Bearer ${session.bearer}` };
  const init = { method, headers, signal: AbortSignal.timeout(10_000) };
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
  const { sessionPath, session } = await readSession(flags);
  const action = positionals[0] ?? "";
  if (!action) {
    throw new Error(
      "Usage: browser --session <path> <goto|reload|click|fill|press|wait|set-picker|text|count|attr|snapshot|screenshot|errors|state|close> [options]",
    );
  }

  if (action === "close") {
    if (session.browserPort && session.browserToken && isPidAlive(session.browserPid)) {
      await fetch(`http://127.0.0.1:${session.browserPort}/close`, {
        method: "POST",
        headers: { Authorization: `Bearer ${session.browserToken}` },
        signal: AbortSignal.timeout(2000),
      }).catch(() => {});
    }
    const stopped = await stopPid(session.browserPid);
    session.browserPid = null;
    session.browserPort = null;
    session.browserToken = null;
    await writeJsonAtomic(sessionPath, session);
    console.log(JSON.stringify({ ok: true, closed: true, stopped }, null, 2));
    return;
  }

  const readySession = await ensureBrowserDaemon(sessionPath, session);
  const response = await fetch(`http://127.0.0.1:${readySession.browserPort}/action`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${readySession.browserToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      action,
      positionals: positionals.slice(1),
      flags,
    }),
    signal: AbortSignal.timeout(60_000),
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
  const { session } = await readSession(flags);
  const stoppedPids = [];
  if (await stopPid(session.browserPid)) stoppedPids.push(session.browserPid);
  if (await stopPid(session.serverPid)) stoppedPids.push(session.serverPid);
  if (await stopPid(session.supervisorPid)) stoppedPids.push(session.supervisorPid);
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
  await runInternalBrowser(parsed.flags.session);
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
