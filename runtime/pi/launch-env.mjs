const inherited = new Set([
  "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "TZ",
  "NODE_COMPILE_CACHE",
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
  "PROCESSOR_ARCHITECTURE", "PSMODULEPATH", "PYTHONUTF8",
  "MSYS_NO_PATHCONV", "MSYS2_ARG_CONV_EXCL",
  "XTWORK_WINDOWS_SHELL", "XTWORK_WINDOWS_BASH_PATH",
]);

export function filterLaunchEnvironment(env, platform = process.platform) {
  const isWindows = platform === "win32";
  for (const name of Object.keys(env)) {
    const key = isWindows ? name.toUpperCase() : name;
    if (key === "OPEN_ARTIFACTS_PLUGIN") {
      delete env[name];
      continue;
    }
    const allowed =
      inherited.has(key) ||
      key.startsWith("LC_") ||
      (isWindows && windowsInherited.has(key));
    if (!allowed) delete env[name];
  }
  env.OPEN_ARTIFACTS_PLUGIN = "off";
  return env;
}
