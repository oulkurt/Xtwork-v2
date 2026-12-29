import module from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { filterLaunchEnvironment } from "./launch-env.mjs";

filterLaunchEnvironment(process.env, process.platform);

try {
  const cacheDir =
    process.env.NODE_COMPILE_CACHE ||
    (process.env.PI_CODING_AGENT_DIR ? join(process.env.PI_CODING_AGENT_DIR, "compile-cache") : "");
  if (cacheDir && typeof module.enableCompileCache === "function") {
    module.enableCompileCache(cacheDir);
  }
} catch {}

const cli = new URL("./node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js", import.meta.url);
process.argv[1] = fileURLToPath(cli);
if (process.argv.some((arg, i) => arg === "--mode" && process.argv[i + 1] === "rpc")) {
  const { SettingsManager } = await import(new URL("index.js", cli));
  const nativeSettings = SettingsManager.prototype.getCompactionSettings;
  SettingsManager.prototype.getCompactionSettings = function (model) {
    const settings = nativeSettings.call(this, model);
    const window = model?.contextWindow;
    if (!settings.enabled || !Number.isSafeInteger(window) || window <= 0) return settings;
    const { compaction } = this.getSettings();
    const override = compaction?.modelOverrides?.[`${model.provider}/${model.id}`];
    if (override?.reserveTokens !== undefined || compaction?.reserveTokens !== undefined) return settings;

    const firstCompactToken = Math.ceil((window * 3) / 5);
    settings.reserveTokens = window - firstCompactToken + 1;
    if (override?.keepRecentTokens === undefined && compaction?.keepRecentTokens === undefined) {
      settings.keepRecentTokens = Math.min(settings.keepRecentTokens, Math.floor(window / 5));
    }
    return settings;
  };
}
await import(cli.href);
