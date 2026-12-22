import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { parseDesktopTargetArg } from "./desktop-packaging.mjs";
import { brand, build } from "./project.mjs";

const target = parseDesktopTargetArg(process.argv.slice(2), process.platform, process.arch);
const releaseDir = join(build, "desktop-dist", target.mygoReleaseDir);
const appResources =
  target.goos === "darwin"
    ? join(releaseDir, `${brand.displayName}.app`, "Contents", "Resources")
    : releaseDir;

const packagedNode = join(appResources, "node", "bin", target.nodeExe);
const serverEntry = join(appResources, "server", "dist", "bin.mjs");
const assetsDir = join(appResources, "server", "dist", "client", "assets");

for (const required of [packagedNode, serverEntry, assetsDir]) {
  if (!existsSync(required)) {
    throw new Error(`Missing packaged artifact: ${required}`);
  }
}

const assetEntries = readdirSync(assetsDir);
const gzipJsFile = assetEntries.find((name) => name.startsWith("main-") && name.endsWith(".js.gz"))
  ?? assetEntries.find((name) => name.endsWith(".js.gz"));
const brotliWasmFile = assetEntries.find((name) => name.endsWith(".wasm.br"));

if (!gzipJsFile || !brotliWasmFile) {
  throw new Error(`Expected precompressed .js.gz and .wasm.br assets under ${assetsDir}`);
}

const jsUrlPath = `/assets/${gzipJsFile.slice(0, -3)}`;
const wasmUrlPath = `/assets/${brotliWasmFile.slice(0, -3)}`;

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

function httpGetRaw(url, headers = {}) {
  return new Promise((resolveRes, rejectRes) => {
    const req = http.get(url, { headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        resolveRes({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.setTimeout(15_000, () => req.destroy(new Error(`Timeout requesting ${url}`)));
    req.once("error", rejectRes);
  });
}

async function waitForReadiness(origin, child, logs, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Packaged server exited early with code ${child.exitCode}:\n${logs.join("")}`);
    }
    try {
      const res = await httpGetRaw(`${origin}/.well-known/t3/environment`);
      if (res.status === 200) {
        const parsed = JSON.parse(res.body.toString("utf8"));
        if (parsed?.environmentId) return parsed;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for packaged server readiness at ${origin}:\n${logs.join("")}`);
}

const port = await reservePort();
const origin = `http://127.0.0.1:${port}`;
const dataDir = mkdtempSync(join(tmpdir(), "xtwork-packaged-http-"));
const workspaceDir = join(dataDir, "workspace");
mkdirSync(workspaceDir, { recursive: true });

const secret = randomBytes(32).toString("hex");
const token = createHmac("sha256", secret)
  .update(`t3-desktop-bootstrap:${Math.floor(Date.now() / (12 * 60 * 60 * 1000))}`)
  .digest("hex");

const bootstrapPayload = JSON.stringify({
  mode: "desktop",
  noBrowser: true,
  port,
  t3Home: dataDir,
  host: "127.0.0.1",
  desktopBootstrapToken: token,
  desktopBootstrapSecret: secret,
  tailscaleServeEnabled: false,
  tailscaleServePort: 443,
});

const logs = [];
const child = spawn(packagedNode, [serverEntry, "--bootstrap-fd", "0"], {
  cwd: workspaceDir,
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    ...process.env,
    T3CODE_TELEMETRY_ENABLED: "false",
    XTWORK_DATA_DIR: dataDir,
    XTWORK_BRAND_CONFIG: join(appResources, "brand.json"),
    XTWORK_BUNDLED_NODE_BIN: join(appResources, "node", "bin"),
    XTWORK_PI_BINARY: join(appResources, "runtime", "pi", target.piBin),
    XTWORK_PLUGIN_HOST_BIN: join(appResources, "plugin-host", target.pluginHostBin),
    XTWORK_PLUGINS_DIR: join(appResources, "plugins"),
  },
  windowsHide: true,
});

child.stdout.on("data", (chunk) => logs.push(chunk.toString("utf8")));
child.stderr.on("data", (chunk) => logs.push(chunk.toString("utf8")));
child.stdin.end(`${bootstrapPayload}\n`);

try {
  const envInfo = await waitForReadiness(origin, child, logs);
  assert.ok(typeof envInfo.environmentId === "string" && envInfo.environmentId.length > 0);
  if (typeof envInfo.serverVersion === "string") {
    assert.equal(envInfo.serverVersion, brand.version);
  }

  const indexRes = await httpGetRaw(`${origin}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.body.toString("utf8"), /<div id="root"/);

  const jsGzipRes = await httpGetRaw(`${origin}${jsUrlPath}`, { "Accept-Encoding": "gzip, br" });
  assert.equal(jsGzipRes.status, 200);
  assert.equal(jsGzipRes.headers["content-encoding"], "gzip");
  const jsFromGzip = gunzipSync(jsGzipRes.body).toString("utf8");
  assert.ok(jsFromGzip.length > 100);

  const jsPlainRes = await httpGetRaw(`${origin}${jsUrlPath}`, { "Accept-Encoding": "identity" });
  assert.equal(jsPlainRes.status, 200);
  assert.equal(jsPlainRes.headers["content-encoding"], undefined);
  assert.equal(jsPlainRes.body.toString("utf8"), jsFromGzip);

  const wasmBrRes = await httpGetRaw(`${origin}${wasmUrlPath}`, { "Accept-Encoding": "br, gzip" });
  assert.equal(wasmBrRes.status, 200);
  assert.equal(wasmBrRes.headers["content-encoding"], "br");
  const wasmFromBr = brotliDecompressSync(wasmBrRes.body);
  assert.deepEqual(wasmFromBr.subarray(0, 4), Buffer.from([0x00, 0x61, 0x73, 0x6d]));

  const wasmGzipRes = await httpGetRaw(`${origin}${wasmUrlPath}`, { "Accept-Encoding": "gzip, deflate" });
  assert.equal(wasmGzipRes.status, 200);
  assert.notEqual(wasmGzipRes.headers["content-encoding"], "br");
  const wasmFromGzip =
    wasmGzipRes.headers["content-encoding"] === "gzip" ? gunzipSync(wasmGzipRes.body) : wasmGzipRes.body;
  assert.deepEqual(wasmFromGzip.subarray(0, 4), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  assert.equal(wasmFromGzip.byteLength, wasmFromBr.byteLength);

  const wasmPlainRes = await httpGetRaw(`${origin}${wasmUrlPath}`, { "Accept-Encoding": "identity" });
  assert.equal(wasmPlainRes.status, 200);
  assert.equal(wasmPlainRes.headers["content-encoding"], undefined);
  assert.deepEqual(wasmPlainRes.body.subarray(0, 4), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  assert.equal(wasmPlainRes.body.byteLength, wasmFromBr.byteLength);

  console.log(
    `Packaged HTTP verification passed on ${target.mygoReleaseDir}: / (200), ${jsUrlPath} (gzip + identity), ${wasmUrlPath} (br + gzip + identity)`,
  );
} finally {
  if (child.exitCode === null) {
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
    await new Promise((resolveExit) => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        resolveExit();
      }, 5000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolveExit();
      });
    });
  }
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
