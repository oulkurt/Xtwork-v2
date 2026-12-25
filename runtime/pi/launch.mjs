import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const inherited = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "TZ",
  "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_SKIP_VERSION_CHECK", "PI_TELEMETRY",
  "XTWORK_MODEL_GATEWAY_TOKEN", "XTWORK_BUNDLED_NODE_BIN",
  "XTWORK_WORKSPACE_DIR", "XTWORK_OUTPUTS_DIR", "XTWORK_WORK_DIR", "XTWORK_TMP_DIR",
  "XTWORK_SCRATCH_ROOT", "XTWORK_NO_PROJECT_SESSION", "XTWORK_READONLY_WORK_THREAD",
  "T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "T3_PI_RUNTIME_MODE", "T3_PI_MCP_EXTENSION_PATH",
  "T3CODE_THREAD_ID",
]);
const windowsInherited = new Set([
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
  "COMMONPROGRAMFILES", "OS", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "PSMODULEPATH",
]);

export function filterLaunchEnvironment(env, platform = process.platform) {
  const isWindows = platform === "win32";
  for (const name of Object.keys(env)) {
    const key = isWindows ? name.toUpperCase() : name;
    const allowed =
      inherited.has(key) ||
      key.startsWith("LC_") ||
      (isWindows && windowsInherited.has(key));
    if (!allowed) delete env[name];
  }
  return env;
}

function isLaunchEntrypoint(argv1, metaUrl, platform = process.platform) {
  if (!argv1) return false;
  const normalize = (value) => {
    let resolved = resolve(value);
    try {
      resolved = realpathSync(resolved);
    } catch {}
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return normalize(argv1) === normalize(fileURLToPath(metaUrl));
}

if (isLaunchEntrypoint(process.argv[1], import.meta.url)) {
  filterLaunchEnvironment(process.env, process.platform);
  const cli = new URL("./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url);
  process.argv[1] = fileURLToPath(cli);
  await import(cli.href);
}
