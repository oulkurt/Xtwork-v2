import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brand } from "./project.mjs";
import {
  assertKnownFlags,
  executeR2UploadPlan,
  parseFlagValue,
  planStagedR2Uploads,
} from "./release-verification.mjs";

const VALUE_FLAGS = new Set(["--stage-dir", "--prefix"]);
const BOOL_FLAGS = new Set([
  "--dry-run",
  "--json",
  "--allow-candidate-signed-updates",
  "--allow-republish",
]);

export function parseUploadR2Args(argv, env = process.env) {
  assertKnownFlags(argv, VALUE_FLAGS, BOOL_FLAGS);
  const stageDir = parseFlagValue(argv, "--stage-dir");
  if (!stageDir || !stageDir.trim()) {
    throw new Error("Missing required flag --stage-dir <path>");
  }
  const prefixOverride = parseFlagValue(argv, "--prefix");
  const dryRun = argv.includes("--dry-run");
  const json = argv.includes("--json");
  const allowCandidateSignedUpdates = argv.includes("--allow-candidate-signed-updates");
  const allowRepublish = argv.includes("--allow-republish");
  const publicKeyBase64 = (env.XTWORK_UPDATE_PUBLIC_KEY ?? "").trim();
  return {
    stageDir: stageDir.trim(),
    prefixOverride: prefixOverride === null ? null : prefixOverride.trim(),
    dryRun,
    json,
    allowCandidateSignedUpdates,
    allowRepublish,
    publicKeyBase64,
  };
}

export async function runUploadR2Cli(argv = process.argv.slice(2), env = process.env, options = {}) {
  const parsed = parseUploadR2Args(argv, env);
  const activeBrand = options.brand ?? brand;
  const plan = planStagedR2Uploads({
    stageDir: parsed.stageDir,
    brand: activeBrand,
    publicKeyBase64: parsed.publicKeyBase64,
    expectedUpdateUrl: activeBrand.updateUrl,
    prefixOverride: parsed.prefixOverride,
    allowCandidateSignedUpdates: parsed.allowCandidateSignedUpdates,
  });
  if (!plan.ok) {
    const message = `R2 update verification failed:\n- ${plan.errors.join("\n- ")}`;
    throw new Error(message);
  }
  const execution = await executeR2UploadPlan(plan, {
    bucket: env.R2_BUCKET,
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    dryRun: parsed.dryRun,
    allowRepublish: parsed.allowRepublish,
    headObject: options.headObject,
    fetchImpl: options.fetchImpl,
    uploadFile: options.uploadFile,
  });
  return {
    ok: true,
    dryRun: execution.dryRun,
    prefix: plan.prefix,
    version: plan.version,
    mode: plan.mode,
    targets: plan.targets,
    planned: execution.planned,
    uploaded: execution.uploaded,
    skippedImmutable: execution.skippedImmutable,
    json: parsed.json,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const result = await runUploadR2Cli(process.argv.slice(2), process.env);
    if (result.json) {
      console.log(
        JSON.stringify(
          {
            ok: result.ok,
            dryRun: result.dryRun,
            prefix: result.prefix,
            version: result.version,
            mode: result.mode,
            targets: result.targets,
            skippedImmutable: result.skippedImmutable.map((op) => ({
              phase: op.phase,
              target: op.target,
              filename: op.filename,
              key: op.key,
              destination: op.destination,
            })),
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
        `R2 signed updates (${modeLabel}) for ${brand.displayName} ${result.version} -> ${result.prefix} (${result.targets.length} target(s), ${items.length} file(s), ${result.skippedImmutable.length} skipped immutable):`,
      );
      for (const op of result.skippedImmutable) {
        console.log(`  [skip-immutable] ${op.filename} -> ${op.destination} (verified sha256 match)`);
      }
      for (const op of items) {
        console.log(`  [${op.phase}] ${op.filename} -> ${op.destination} (Cache-Control: ${op.cacheControl})`);
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
