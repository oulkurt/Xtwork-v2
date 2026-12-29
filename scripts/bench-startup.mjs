import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import readline from "node:readline";
import { parseDesktopTargetArg } from "./desktop-packaging.mjs";
import { brand, build, root } from "./project.mjs";

function parseArgs(argv) {
  const options = {
    coldRuns: 1,
    warmRuns: 3,
    json: false,
    outPath: undefined,
    pluginHostOnly: false,
    serverOnly: false,
    requireServer: false,
    keepTemp: false,
    pluginHostBin: undefined,
    serverEntry: undefined,
    nodeBin: undefined,
    pluginsDir: join(root, "plugins"),
    targetArgs: [],
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      options.json = true;
    } else if (arg === "--plugin-host-only") {
      options.pluginHostOnly = true;
    } else if (arg === "--server-only") {
      options.serverOnly = true;
    } else if (arg === "--require-server") {
      options.requireServer = true;
    } else if (arg === "--keep-temp") {
      options.keepTemp = true;
    } else if (arg === "--runs" && argv[i + 1]) {
      options.warmRuns = parsePositiveInt(argv[++i], "--runs");
    } else if (arg === "--cold-runs" && argv[i + 1]) {
      options.coldRuns = parsePositiveInt(argv[++i], "--cold-runs");
    } else if (arg === "--warm-runs" && argv[i + 1]) {
      options.warmRuns = parsePositiveInt(argv[++i], "--warm-runs");
    } else if (arg === "--out" && argv[i + 1]) {
      options.outPath = resolve(argv[++i]);
    } else if (arg === "--plugin-host-bin" && argv[i + 1]) {
      options.pluginHostBin = resolve(argv[++i]);
    } else if (arg === "--server-entry" && argv[i + 1]) {
      options.serverEntry = resolve(argv[++i]);
    } else if (arg === "--node-bin" && argv[i + 1]) {
      options.nodeBin = resolve(argv[++i]);
    } else if (arg === "--plugins-dir" && argv[i + 1]) {
      options.pluginsDir = resolve(argv[++i]);
    } else if (arg === "--target" && argv[i + 1]) {
      options.targetArgs.push(arg, argv[++i]);
    } else if (arg.startsWith("--target=")) {
      options.targetArgs.push(arg);
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function parsePositiveInt(raw, flag) {
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/bench-startup.mjs [options]",
      "",
      "Options:",
      "  --cold-runs <n>          Cold iterations per target (default: 1)",
      "  --warm-runs <n>          Warm iterations per target (default: 3)",
      "  --runs <n>               Alias for --warm-runs",
      "  --plugin-host-only       Benchmark plugin-host only",
      "  --server-only            Benchmark server only",
      "  --require-server         Fail if built server entry is unavailable",
      "  --plugin-host-bin <path> Explicit xtwork-plugin-host executable",
      "  --server-entry <path>    Explicit server dist/bin.mjs path",
      "  --node-bin <path>        Explicit Node.js executable for server",
      "  --plugins-dir <path>     Built-in plugins directory",
      "  --target <os-arch>       Packaged target directory hint",
      "  --json                   Output JSON only",
      "  --out <path>             Write JSON report to path",
      "  --keep-temp              Preserve temporary benchmark directories",
    ].join("\n"),
  );
}

function roundMs(value) {
  return Math.round(value * 100) / 100;
}

function summarizeMetric(samples, key) {
  const values = samples
    .map((sample) => sample[key])
    .filter((value) => typeof value === "number" && Number.isFinite(value))
    .sort((a, b) => a - b);
  if (values.length === 0) return null;
  const sum = values.reduce((acc, item) => acc + item, 0);
  const mid = Math.floor(values.length / 2);
  const median =
    values.length % 2 === 1 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
  const p95Index = Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1);
  return {
    count: values.length,
    minMs: roundMs(values[0]),
    medianMs: roundMs(median),
    meanMs: roundMs(sum / values.length),
    p95Ms: roundMs(values[p95Index]),
    maxMs: roundMs(values[values.length - 1]),
  };
}

function summarizeRuns(samples, metricKeys) {
  const summary = {};
  for (const key of metricKeys) {
    const stats = summarizeMetric(samples, key);
    if (stats !== null) summary[key] = stats;
  }
  return summary;
}

function delay(ms) {
  return new Promise((resolveTimer) => setTimeout(resolveTimer, ms));
}

function reservePort() {
  return new Promise((resolvePort, rejectPort) => {
    const server = net.createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("Failed to reserve TCP port")));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? rejectPort(err) : resolvePort(port)));
    });
  });
}

function probeTcpConnect(port, timeoutMs = 150) {
  return new Promise((resolveConnect) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveConnect(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function httpRequest(url, options = {}) {
  return new Promise((resolveRes, rejectRes) => {
    const parsed = new URL(url);
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method: options.method ?? "GET",
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolveRes({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.setTimeout(options.timeoutMs ?? 15_000, () => {
      req.destroy(new Error(`Timeout requesting ${url}`));
    });
    req.once("error", rejectRes);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function terminateProcess(child) {
  if (child.exitCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    child.kill("SIGTERM");
  }
  await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
      resolveExit();
    }, 5_000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });
}

function resolveArtifacts(options, tempRoot) {
  const target = parseDesktopTargetArg(options.targetArgs, process.platform, process.arch);
  const releaseDir = join(build, "desktop-dist", target.mygoReleaseDir);
  const appResources =
    target.goos === "darwin"
      ? join(releaseDir, `${brand.displayName}.app`, "Contents", "Resources")
      : releaseDir;

  const packagedNode = join(appResources, "node", "bin", target.nodeExe);
  const packagedServer = join(appResources, "server", "dist", "bin.mjs");
  const packagedPluginHost = join(appResources, "plugin-host", target.pluginHostBin);
  const packagedPluginsDir = join(appResources, "plugins");
  const buildServer = join(build, "t3code", "apps", "server", "dist", "bin.mjs");
  const buildPluginHost = join(build, "plugin-host", target.pluginHostBin);

  let pluginHostBin = options.pluginHostBin;
  let pluginHostSource = "explicit";
  if (!pluginHostBin) {
    if (existsSync(packagedPluginHost)) {
      pluginHostBin = packagedPluginHost;
      pluginHostSource = "packaged";
    } else if (existsSync(buildPluginHost)) {
      pluginHostBin = buildPluginHost;
      pluginHostSource = "build";
    } else if (existsSync(join(root, "plugin-host", "go.mod"))) {
      const builtPath = join(
        tempRoot,
        process.platform === "win32" ? "xtwork-plugin-host.exe" : "xtwork-plugin-host",
      );
      const res = spawnSync("go", ["build", "-o", builtPath, "."], {
        cwd: join(root, "plugin-host"),
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`Failed to build plugin-host binary:\n${res.stderr || res.stdout}`);
      }
      pluginHostBin = builtPath;
      pluginHostSource = "temp-go-build";
    }
  }

  let serverEntry = options.serverEntry;
  let nodeBin = options.nodeBin;
  let serverSource = "explicit";
  let brandConfigPath = join(root, "overlay", "brand", "brand.json");
  let piBinaryPath = undefined;
  let bundledNodeDir = undefined;
  let pluginsDir = options.pluginsDir;

  if (!serverEntry) {
    if (existsSync(packagedServer)) {
      serverEntry = packagedServer;
      serverSource = "packaged";
      if (!nodeBin && existsSync(packagedNode)) nodeBin = packagedNode;
      if (existsSync(join(appResources, "brand.json"))) {
        brandConfigPath = join(appResources, "brand.json");
      }
      if (existsSync(packagedPluginsDir)) pluginsDir = packagedPluginsDir;
      const packagedPi = join(appResources, "runtime", "pi", target.piBin);
      if (existsSync(packagedPi)) piBinaryPath = packagedPi;
      const packagedNodeDir = join(appResources, "node", "bin");
      if (existsSync(packagedNodeDir)) bundledNodeDir = packagedNodeDir;
    } else if (existsSync(buildServer)) {
      serverEntry = buildServer;
      serverSource = "build";
    }
  }
  if (!nodeBin) nodeBin = process.execPath;

  return {
    target,
    pluginHostBin,
    pluginHostSource,
    serverEntry,
    serverSource,
    nodeBin,
    pluginsDir,
    brandConfigPath,
    piBinaryPath,
    bundledNodeDir,
  };
}

async function runPluginHostOnce({ pluginHostBin, pluginsDir, dataDir, timeoutMs = 30_000 }) {
  mkdirSync(dataDir, { recursive: true });
  const stderrChunks = [];
  const t0 = performance.now();
  const child = spawn(
    pluginHostBin,
    ["serve", "--plugins-dir", pluginsDir, "--data-dir", dataDir, "--time-zone", "UTC"],
    {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  child.stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed.id === "number" && pending.has(parsed.id)) {
      const entry = pending.get(parsed.id);
      pending.delete(parsed.id);
      entry.resolve({ elapsedMs: performance.now() - t0, message: parsed });
    }
  });

  const rejectAll = (err) => {
    for (const [, entry] of pending) {
      entry.reject(err);
    }
    pending.clear();
  };

  child.once("error", rejectAll);
  child.once("exit", (code, signal) => {
    if (pending.size > 0) {
      rejectAll(
        new Error(
          `plugin-host exited early (code=${code}, signal=${signal}): ${stderrChunks.join("")}`,
        ),
      );
    }
  });

  const sendRpc = (id, method, params) =>
    new Promise((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectRpc(
          new Error(
            `Timed out waiting for plugin-host ${method} after ${timeoutMs}ms: ${stderrChunks.join("")}`,
          ),
        );
      }, timeoutMs);
      pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolveRpc(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          rejectRpc(err);
        },
      });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });

  try {
    const pluginsRes = await sendRpc(1, "plugins.list", {});
    if (pluginsRes.message.error || !Array.isArray(pluginsRes.message.result)) {
      throw new Error(`plugins.list failed: ${JSON.stringify(pluginsRes.message)}`);
    }

    const toolsRes = await sendRpc(2, "tools.list", {});
    if (toolsRes.message.error || !Array.isArray(toolsRes.message.result)) {
      throw new Error(`tools.list failed: ${JSON.stringify(toolsRes.message)}`);
    }

    const callRes = await sendRpc(3, "tools.invoke", {
      name: "todo__list",
      input: { filter: "all" },
      context: { threadId: "bench-startup" },
    });
    if (callRes.message.error) {
      throw new Error(`tools.invoke(todo__list) failed: ${JSON.stringify(callRes.message)}`);
    }

    return {
      pluginsListMs: roundMs(pluginsRes.elapsedMs),
      toolsListMs: roundMs(toolsRes.elapsedMs),
      firstPluginCallMs: roundMs(callRes.elapsedMs),
      pluginCount: pluginsRes.message.result.length,
      toolCount: toolsRes.message.result.length,
    };
  } finally {
    rl.close();
    try {
      child.stdin.end();
    } catch {}
    await terminateProcess(child);
  }
}

async function runServerOnce({
  nodeBin,
  serverEntry,
  dataDir,
  workspaceDir,
  compileCacheDir,
  pluginHostBin,
  pluginsDir,
  brandConfigPath,
  piBinaryPath,
  bundledNodeDir,
  timeoutMs = 45_000,
}) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(compileCacheDir, { recursive: true });

  const port = await reservePort();
  const origin = `http://127.0.0.1:${port}`;
  const secret = randomBytes(32).toString("hex");
  const bootstrapToken = createHmac("sha256", secret)
    .update(`t3-desktop-bootstrap:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}`)
    .digest("hex");

  const bootstrapPayload = JSON.stringify({
    mode: "desktop",
    noBrowser: true,
    port,
    t3Home: dataDir,
    host: "127.0.0.1",
    desktopBootstrapToken: bootstrapToken,
    desktopBootstrapSecret: secret,
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
  });

  const env = {
    ...process.env,
    T3CODE_TELEMETRY_ENABLED: "false",
    NODE_COMPILE_CACHE: compileCacheDir,
    XTWORK_DATA_DIR: dataDir,
    XTWORK_BRAND_CONFIG: brandConfigPath,
    XTWORK_PLUGINS_DIR: pluginsDir,
    ...(pluginHostBin ? { XTWORK_PLUGIN_HOST_BIN: pluginHostBin } : {}),
    ...(piBinaryPath ? { XTWORK_PI_BINARY: piBinaryPath } : {}),
    ...(bundledNodeDir ? { XTWORK_BUNDLED_NODE_BIN: bundledNodeDir } : {}),
  };

  const logs = [];
  const t0 = performance.now();
  const child = spawn(nodeBin, [serverEntry, "--bootstrap-fd", "0"], {
    cwd: workspaceDir,
    stdio: ["pipe", "pipe", "pipe"],
    env,
    windowsHide: true,
  });
  child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));
  child.stdin.end(`${bootstrapPayload}\n`);

  const assertAlive = () => {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early with code ${child.exitCode}:\n${logs.join("")}`);
    }
  };

  try {
    const deadline = performance.now() + timeoutMs;
    let httpListenMs = null;
    while (performance.now() < deadline) {
      assertAlive();
      if (await probeTcpConnect(port, 100)) {
        httpListenMs = performance.now() - t0;
        break;
      }
      await delay(5);
    }
    if (httpListenMs === null) {
      throw new Error(`Timed out waiting for HTTP listen on ${origin}:\n${logs.join("")}`);
    }

    let splashHttp200Ms = null;
    while (performance.now() < deadline) {
      assertAlive();
      try {
        const splashRes = await httpRequest(`${origin}/`, { timeoutMs: 2_000 });
        if (splashRes.status === 200) {
          splashHttp200Ms = performance.now() - t0;
          break;
        }
      } catch {}
      await delay(10);
    }

    let environment200Ms = null;
    while (performance.now() < deadline) {
      assertAlive();
      try {
        const envRes = await httpRequest(`${origin}/.well-known/t3/environment`, {
          timeoutMs: 2_000,
        });
        if (envRes.status === 200) {
          const parsed = JSON.parse(envRes.body.toString("utf8"));
          if (typeof parsed?.environmentId === "string" && parsed.environmentId.length > 0) {
            environment200Ms = performance.now() - t0;
            break;
          }
        }
      } catch {}
      await delay(15);
    }
    if (environment200Ms === null) {
      throw new Error(`Timed out waiting for /.well-known/t3/environment 200:\n${logs.join("")}`);
    }

    let firstPluginCallMs = null;
    if (pluginHostBin) {
      const formBody = new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
        subject_token: bootstrapToken,
        subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
        requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
        client_label: brand.displayName,
        client_device_type: "desktop",
      }).toString();
      const tokenRes = await httpRequest(`${origin}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: formBody,
        timeoutMs: 5_000,
      });
      if (tokenRes.status !== 200) {
        throw new Error(
          `Token exchange failed with HTTP ${tokenRes.status}: ${tokenRes.body.toString("utf8")}`,
        );
      }
      const { access_token: bearer } = JSON.parse(tokenRes.body.toString("utf8"));
      while (performance.now() < deadline) {
        assertAlive();
        try {
          const todoRes = await httpRequest(`${origin}/api/xtwork/todo?filter=all`, {
            headers: { authorization: `Bearer ${bearer}` },
            timeoutMs: 5_000,
          });
          if (todoRes.status === 200) {
            firstPluginCallMs = performance.now() - t0;
            break;
          }
        } catch {}
        await delay(25);
      }
      if (firstPluginCallMs === null) {
        throw new Error(`Timed out waiting for first plugin call success:\n${logs.join("")}`);
      }
    }

    return {
      httpListenMs: roundMs(httpListenMs),
      splashHttp200Ms: splashHttp200Ms === null ? null : roundMs(splashHttp200Ms),
      environment200Ms: roundMs(environment200Ms),
      firstPluginCallMs: firstPluginCallMs === null ? null : roundMs(firstPluginCallMs),
    };
  } finally {
    await terminateProcess(child);
  }
}

function formatTable(report) {
  const rows = [];
  const addSection = (label, summary) => {
    if (!summary) return;
    for (const [metric, stats] of Object.entries(summary)) {
      rows.push({
        target: label,
        metric,
        runs: String(stats.count),
        min: `${stats.minMs.toFixed(2)} ms`,
        median: `${stats.medianMs.toFixed(2)} ms`,
        p95: `${stats.p95Ms.toFixed(2)} ms`,
        max: `${stats.maxMs.toFixed(2)} ms`,
      });
    }
  };

  if (report.pluginHost) {
    addSection("plugin-host (cold)", report.pluginHost.cold.summary);
    addSection("plugin-host (warm)", report.pluginHost.warm.summary);
  }
  if (report.server && !report.server.skipped) {
    addSection("server (cold)", report.server.cold.summary);
    addSection("server (warm)", report.server.warm.summary);
  }

  const headers = [
    ["target", "Target"],
    ["metric", "Metric"],
    ["runs", "Runs"],
    ["min", "Min"],
    ["median", "Median"],
    ["p95", "P95"],
    ["max", "Max"],
  ];
  const widths = headers.map(([key, title]) =>
    Math.max(title.length, ...rows.map((row) => row[key].length)),
  );
  const renderRow = (values) =>
    `| ${values.map((val, idx) => val.padEnd(widths[idx])).join(" | ")} |`;
  const lines = [
    renderRow(headers.map(([, title]) => title)),
    `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`,
    ...rows.map((row) => renderRow(headers.map(([key]) => row[key]))),
  ];
  if (report.server?.skipped) {
    lines.push("", `Server benchmark skipped: ${report.server.reason}`);
  }
  return lines.join("\n");
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const tempRoot = mkdtempSync(join(tmpdir(), "xtwork-bench-startup-"));

  try {
    const artifacts = resolveArtifacts(options, tempRoot);
    const report = {
      timestamp: new Date().toISOString(),
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      config: {
        coldRuns: options.coldRuns,
        warmRuns: options.warmRuns,
        pluginHostBin: artifacts.pluginHostBin ?? null,
        pluginHostSource: artifacts.pluginHostBin ? artifacts.pluginHostSource : null,
        serverEntry: artifacts.serverEntry ?? null,
        serverSource: artifacts.serverEntry ? artifacts.serverSource : null,
        nodeBin: artifacts.nodeBin,
        pluginsDir: artifacts.pluginsDir,
      },
      pluginHost: null,
      server: null,
    };

    if (!options.serverOnly) {
      if (!artifacts.pluginHostBin) {
        throw new Error("Could not locate or build xtwork-plugin-host binary.");
      }
      const pluginMetrics = ["pluginsListMs", "toolsListMs", "firstPluginCallMs"];
      const coldSamples = [];
      let lastColdDir = null;
      for (let i = 0; i < options.coldRuns; i += 1) {
        const coldDataDir = join(tempRoot, `plugin-host-cold-${i}`);
        coldSamples.push(
          await runPluginHostOnce({
            pluginHostBin: artifacts.pluginHostBin,
            pluginsDir: artifacts.pluginsDir,
            dataDir: coldDataDir,
          }),
        );
        lastColdDir = coldDataDir;
      }

      const warmDataDir = lastColdDir ?? join(tempRoot, "plugin-host-warm");
      const warmSamples = [];
      for (let i = 0; i < options.warmRuns; i += 1) {
        warmSamples.push(
          await runPluginHostOnce({
            pluginHostBin: artifacts.pluginHostBin,
            pluginsDir: artifacts.pluginsDir,
            dataDir: warmDataDir,
          }),
        );
      }

      report.pluginHost = {
        cold: { samples: coldSamples, summary: summarizeRuns(coldSamples, pluginMetrics) },
        warm: { samples: warmSamples, summary: summarizeRuns(warmSamples, pluginMetrics) },
      };
    }

    if (!options.pluginHostOnly) {
      if (!artifacts.serverEntry) {
        if (options.requireServer || options.serverOnly) {
          throw new Error(
            "Server entry not found. Build the server or pass --server-entry <path>.",
          );
        }
        report.server = {
          skipped: true,
          reason: "Built server entry not found (run build or pass --server-entry).",
        };
      } else {
        const serverMetrics = [
          "httpListenMs",
          "splashHttp200Ms",
          "environment200Ms",
          "firstPluginCallMs",
        ];
        const coldSamples = [];
        let warmDataDir = null;
        let warmCacheDir = null;
        let warmWorkspaceDir = null;
        for (let i = 0; i < options.coldRuns; i += 1) {
          const runBase = join(tempRoot, `server-cold-${i}`);
          const dataDir = join(runBase, "data");
          const workspaceDir = join(runBase, "workspace");
          const compileCacheDir = join(runBase, "compile-cache");
          coldSamples.push(
            await runServerOnce({
              nodeBin: artifacts.nodeBin,
              serverEntry: artifacts.serverEntry,
              dataDir,
              workspaceDir,
              compileCacheDir,
              pluginHostBin: artifacts.pluginHostBin,
              pluginsDir: artifacts.pluginsDir,
              brandConfigPath: artifacts.brandConfigPath,
              piBinaryPath: artifacts.piBinaryPath,
              bundledNodeDir: artifacts.bundledNodeDir,
            }),
          );
          warmDataDir = dataDir;
          warmCacheDir = compileCacheDir;
          warmWorkspaceDir = workspaceDir;
        }

        const warmSamples = [];
        for (let i = 0; i < options.warmRuns; i += 1) {
          warmSamples.push(
            await runServerOnce({
              nodeBin: artifacts.nodeBin,
              serverEntry: artifacts.serverEntry,
              dataDir: warmDataDir ?? join(tempRoot, "server-warm-data"),
              workspaceDir: warmWorkspaceDir ?? join(tempRoot, "server-warm-workspace"),
              compileCacheDir: warmCacheDir ?? join(tempRoot, "server-warm-cache"),
              pluginHostBin: artifacts.pluginHostBin,
              pluginsDir: artifacts.pluginsDir,
              brandConfigPath: artifacts.brandConfigPath,
              piBinaryPath: artifacts.piBinaryPath,
              bundledNodeDir: artifacts.bundledNodeDir,
            }),
          );
        }

        report.server = {
          skipped: false,
          cold: { samples: coldSamples, summary: summarizeRuns(coldSamples, serverMetrics) },
          warm: { samples: warmSamples, summary: summarizeRuns(warmSamples, serverMetrics) },
        };
      }
    }

    if (options.outPath) {
      writeFileSync(options.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    }

    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatTable(report));
    }
  } finally {
    if (!options.keepTemp) {
      rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

await main();
