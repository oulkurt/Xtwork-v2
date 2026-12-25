import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brand } from "./project.mjs";
import {
  assertKnownFlags,
  executeR2UploadPlan,
  parseFlagValue,
  planStagedR2Uploads,
} from "./release-verification.mjs";

const VALUE_FLAGS = new Set(["--stage-dir", "--prefix", "--version"]);
const BOOL_FLAGS = new Set(["--dry-run", "--json"]);

export function parseUploadR2Args(argv, env = process.env) {
  assertKnownFlags(argv, VALUE_FLAGS, BOOL_FLAGS);
  const stageDir = parseFlagValue(argv, "--stage-dir");
  if (!stageDir || !stageDir.trim()) {
    throw new Error("Missing required flag --stage-dir <path>");
  }
  const prefixOverride = parseFlagValue(argv, "--prefix");
  const versionOverride = parseFlagValue(argv, "--version");
  const dryRun = argv.includes("--dry-run");
  const json = argv.includes("--json");
  const publicKeyBase64 = (env.XTWORK_UPDATE_PUBLIC_KEY ?? "").trim();
  return {
    stageDir: stageDir.trim(),
    prefixOverride: prefixOverride === null ? null : prefixOverride.trim(),
    expectedVersion: versionOverride && versionOverride.trim() ? versionOverride.trim() : brand.version,
    dryRun,
    json,
    publicKeyBase64,
  };
}

export function runUploadR2Cli(argv = process.argv.slice(2), env = process.env, options = {}) {
  const parsed = parseUploadR2Args(argv, env);
  const activeBrand = options.brand ?? brand;
  const plan = planStagedR2Uploads({
    stageDir: parsed.stageDir,
    brand: activeBrand,
    publicKeyBase64: parsed.publicKeyBase64,
    expectedVersion: parsed.expectedVersion,
    expectedUpdateUrl: activeBrand.updateUrl,
    prefixOverride: parsed.prefixOverride,
  });
  if (!plan.ok) {
    const message = `R2 update verification failed:\n- ${plan.errors.join("\n- ")}`;
    throw new Error(message);
  }
  const execution = executeR2UploadPlan(plan, {
    bucket: env.R2_BUCKET,
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    dryRun: parsed.dryRun,
    uploadFile: options.uploadFile,
  });
  return {
    ok: true,
    dryRun: execution.dryRun,
    prefix: plan.prefix,
    version: parsed.expectedVersion,
    targets: plan.targets,
    planned: execution.planned,
    uploaded: execution.uploaded,
    json: parsed.json,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = runUploadR2Cli(process.argv.slice(2), process.env);
    if (result.json) {
      console.log(
        JSON.stringify(
          {
            ok: result.ok,
            dryRun: result.dryRun,
            prefix: result.prefix,
            version: result.version,
            targets: result.targets,
            operations: (result.dryRun ? result.planned : result.uploaded).map((op) => ({
              phase: op.phase,
              target: op.target,
              filename: op.filename,
              key: op.key,
              destination: op.destination,
              cacheControl: op.cacheControl,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      const modeLabel = result.dryRun ? "dry-run" : "uploaded";
      const items = result.dryRun ? result.planned : result.uploaded;
      console.log(
        `R2 signed updates (${modeLabel}) for ${brand.displayName} ${result.version} -> ${result.prefix} (${result.targets.length} target(s), ${items.length} file(s)):`,
      );
      for (const op of items) {
        console.log(`  [${op.phase}] ${op.filename} -> ${op.destination} (Cache-Control: ${op.cacheControl})`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
