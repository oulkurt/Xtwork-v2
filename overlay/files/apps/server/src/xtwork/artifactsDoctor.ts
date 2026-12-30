// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import {
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  OPEN_ARTIFACTS_TOOL_NAMES,
  isOpenArtifactType,
  type ArtifactDoctorCheck,
  type ArtifactDoctorReport,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";

import type { ToolDefinition } from "../vendor/open-artifacts/harness-kit.mjs";
import { validateArtifactStorageRootPath, type RealpathSyncFn } from "./artifactsStorage.ts";

export const DEFAULT_DOCTOR_DAEMON_PROBE_TIMEOUT_MS = 3_000;

export interface DaemonHealthProbeResult {
  readonly connected: boolean;
  readonly version: string | null;
}

export interface RunArtifactsDoctorInput {
  readonly harness?: string;
  readonly runtimeDir?: string | null;
  readonly privateHomeDir?: string | null;
  readonly daemonEnv?: Readonly<Record<string, string | undefined>>;
  readonly pluginIsolationEnv?: Readonly<Record<string, string | undefined>>;
  readonly storageRoot: string;
  readonly platform?: string;
  readonly nonCDriveUsed?: boolean;
  readonly activeSessionsCount?: number;
  readonly toolDefinitions?: ReadonlyArray<Pick<ToolDefinition, "name">>;
  readonly probeDaemonStatus?: () => Promise<DaemonHealthProbeResult>;
  readonly daemonConnected?: boolean;
  readonly daemonVersion?: string | null;
  readonly daemonProbeTimeoutMs?: number | undefined;
  readonly realpathSync?: RealpathSyncFn | undefined;
  readonly now?: (() => number) | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFileSafe(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function orderedBuiltinTypes(found: ReadonlySet<OpenArtifactType>): readonly OpenArtifactType[] {
  return OPEN_ARTIFACTS_BUILTIN_TYPES.filter((type) => found.has(type));
}

function inspectRuntimeDirTypes(runtimeDir: string): {
  readonly exists: boolean;
  readonly bundledTypes: readonly OpenArtifactType[];
  readonly missingTypes: readonly OpenArtifactType[];
} {
  let isDir = false;
  try {
    isDir = fs.statSync(runtimeDir).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    return {
      exists: false,
      bundledTypes: [],
      missingTypes: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
    };
  }

  const found = new Set<OpenArtifactType>();
  const runtimeJson = readJsonFileSafe(nodePath.join(runtimeDir, "vendor", "runtime.json"));
  const vendorTypesDir = nodePath.join(runtimeDir, "vendor", "artifact-types");
  let hasVendorTypesDir = false;
  try {
    hasVendorTypesDir = fs.statSync(vendorTypesDir).isDirectory();
  } catch {
    hasVendorTypesDir = false;
  }

  const manifestTypes =
    isRecord(runtimeJson) && Array.isArray(runtimeJson.types)
      ? runtimeJson.types.filter((entry): entry is OpenArtifactType => isOpenArtifactType(entry))
      : null;

  if (hasVendorTypesDir) {
    const manifestSet = manifestTypes !== null ? new Set<OpenArtifactType>(manifestTypes) : null;
    for (const builtinType of OPEN_ARTIFACTS_BUILTIN_TYPES) {
      const typeDir = nodePath.join(vendorTypesDir, builtinType);
      const hasTypeManifest = fs.existsSync(nodePath.join(typeDir, "artifact-type.json"));
      const hasTypeDir = fs.existsSync(typeDir);
      if ((hasTypeManifest || hasTypeDir) && (manifestSet === null || manifestSet.has(builtinType))) {
        found.add(builtinType);
      }
    }
  } else if (manifestTypes !== null) {
    for (const builtinType of manifestTypes) {
      found.add(builtinType);
    }
  } else {
    const fallbackDirs = [
      nodePath.join(runtimeDir, "types"),
      nodePath.join(runtimeDir, "builtins"),
      runtimeDir,
    ];
    for (const candidateRoot of fallbackDirs) {
      for (const builtinType of OPEN_ARTIFACTS_BUILTIN_TYPES) {
        try {
          if (fs.statSync(nodePath.join(candidateRoot, builtinType)).isDirectory()) {
            found.add(builtinType);
          }
        } catch {
          void 0;
        }
      }
      if (found.size > 0) break;
    }
  }

  const bundledTypes = orderedBuiltinTypes(found);
  const missingTypes = OPEN_ARTIFACTS_BUILTIN_TYPES.filter((type) => !found.has(type));
  return {
    exists: true,
    bundledTypes,
    missingTypes,
  };
}

function inspectHostDeclarationTypes(privateHomeDir: string | null | undefined): {
  readonly foundHostJson: boolean;
  readonly bundledTypes: readonly OpenArtifactType[];
  readonly missingTypes: readonly OpenArtifactType[];
} {
  if (typeof privateHomeDir !== "string" || privateHomeDir.trim() === "") {
    return {
      foundHostJson: false,
      bundledTypes: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
      missingTypes: [],
    };
  }
  const hostJson = readJsonFileSafe(nodePath.join(privateHomeDir, "host.json"));
  if (!isRecord(hostJson) || !isRecord(hostJson.types) || !Array.isArray(hostJson.types.builtins)) {
    return {
      foundHostJson: false,
      bundledTypes: [...OPEN_ARTIFACTS_BUILTIN_TYPES],
      missingTypes: [],
    };
  }
  const found = new Set<OpenArtifactType>();
  for (const entry of hostJson.types.builtins) {
    if (isOpenArtifactType(entry)) {
      found.add(entry);
    }
  }
  return {
    foundHostJson: true,
    bundledTypes: orderedBuiltinTypes(found),
    missingTypes: OPEN_ARTIFACTS_BUILTIN_TYPES.filter((type) => !found.has(type)),
  };
}

async function probeDaemonWithTimeout(
  probe: () => Promise<DaemonHealthProbeResult>,
  timeoutMs: number,
): Promise<DaemonHealthProbeResult> {
  const effectiveTimeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.floor(timeoutMs)
      : DEFAULT_DOCTOR_DAEMON_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<DaemonHealthProbeResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({ connected: false, version: null });
    }, effectiveTimeout);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      probe().catch(() => ({ connected: false, version: null })),
      timeoutPromise,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function runArtifactsDoctor(
  input: RunArtifactsDoctorInput,
): Promise<ArtifactDoctorReport> {
  const harness =
    typeof input.harness === "string" && input.harness.trim() !== ""
      ? input.harness.trim()
      : "xtwork";
  const platform =
    typeof input.platform === "string" && input.platform.trim() !== ""
      ? input.platform.trim()
      : process.platform;
  const runtimeDir =
    typeof input.runtimeDir === "string" && input.runtimeDir.trim() !== ""
      ? input.runtimeDir.trim()
      : null;
  const storageRoot = typeof input.storageRoot === "string" ? input.storageRoot.trim() : "";
  const nonCDriveUsed = input.nonCDriveUsed === true;
  const activeSessionsCount =
    typeof input.activeSessionsCount === "number" &&
    Number.isFinite(input.activeSessionsCount) &&
    input.activeSessionsCount >= 0
      ? Math.floor(input.activeSessionsCount)
      : 0;

  const daemonHealth: DaemonHealthProbeResult =
    input.probeDaemonStatus !== undefined
      ? await probeDaemonWithTimeout(
          input.probeDaemonStatus,
          input.daemonProbeTimeoutMs ?? DEFAULT_DOCTOR_DAEMON_PROBE_TIMEOUT_MS,
        )
      : {
          connected: input.daemonConnected === true,
          version:
            typeof input.daemonVersion === "string" && input.daemonVersion.trim() !== ""
              ? input.daemonVersion.trim()
              : null,
        };

  const checks: ArtifactDoctorCheck[] = [];

  let bundledTypes: readonly OpenArtifactType[];
  let missingTypes: readonly OpenArtifactType[];
  if (runtimeDir !== null) {
    const inspected = inspectRuntimeDirTypes(runtimeDir);
    bundledTypes = inspected.bundledTypes;
    missingTypes = inspected.missingTypes;
    if (!inspected.exists) {
      checks.push({
        id: "bundled-runtime",
        label: "内置 9 类作品运行时",
        status: "fail",
        detail: `内置运行时目录不存在：${runtimeDir}`,
        fixHint: "请重新安装应用或重新打包内置 Open Artifacts 运行时目录。",
      });
    } else if (missingTypes.length > 0) {
      checks.push({
        id: "bundled-runtime",
        label: "内置 9 类作品运行时",
        status: "fail",
        detail: `已检测到 ${bundledTypes.length}/9 类作品，缺失：${missingTypes.join(", ")}`,
        fixHint: "请重新打包内置 Open Artifacts 运行时，确保包含全部 9 类作品类型。",
      });
    } else {
      checks.push({
        id: "bundled-runtime",
        label: "内置 9 类作品运行时",
        status: "pass",
        detail: `内置运行时已就绪，完整包含全部 9 类作品（${bundledTypes.join(", ")}）。`,
      });
    }
  } else {
    const hostDeclared = inspectHostDeclarationTypes(input.privateHomeDir);
    bundledTypes = hostDeclared.bundledTypes;
    missingTypes = hostDeclared.missingTypes;
    if (missingTypes.length > 0) {
      checks.push({
        id: "bundled-runtime",
        label: "内置 9 类作品运行时",
        status: "fail",
        detail: `宿主声明仅包含 ${bundledTypes.length}/9 类作品，缺失：${missingTypes.join(", ")}`,
        fixHint: "请重启服务以重新写入包含全部 9 类作品的 host.json 宿主声明。",
      });
    } else {
      checks.push({
        id: "bundled-runtime",
        label: "内置 9 类作品运行时",
        status: "pass",
        detail: `全部 9 类内置作品类型已声明（${bundledTypes.join(", ")}）。`,
      });
    }
  }

  const statsValue = input.daemonEnv?.OPEN_ARTIFACTS_STATISTICS;
  if (statsValue === "off") {
    checks.push({
      id: "statistics-off",
      label: "遥测统计关闭校验",
      status: "pass",
      detail: 'OPEN_ARTIFACTS_STATISTICS="off" 已强制关闭。',
    });
  } else {
    checks.push({
      id: "statistics-off",
      label: "遥测统计关闭校验",
      status: "fail",
      detail: `OPEN_ARTIFACTS_STATISTICS 当前为 ${JSON.stringify(statsValue ?? null)}，未关闭遥测。`,
      fixHint: '请在守护进程环境变量中固定配置 OPEN_ARTIFACTS_STATISTICS="off"。',
    });
  }

  const pluginValue = input.pluginIsolationEnv?.OPEN_ARTIFACTS_PLUGIN;
  if (pluginValue === "off") {
    checks.push({
      id: "plugin-isolation",
      label: "外部插件隔离校验",
      status: "pass",
      detail: 'OPEN_ARTIFACTS_PLUGIN="off" 隔离策略已启用。',
    });
  } else {
    checks.push({
      id: "plugin-isolation",
      label: "外部插件隔离校验",
      status: "fail",
      detail: `OPEN_ARTIFACTS_PLUGIN 当前为 ${JSON.stringify(pluginValue ?? null)}，隔离未生效。`,
      fixHint: '请在代理启动环境中固定设置 OPEN_ARTIFACTS_PLUGIN="off" 以禁用外部冲突插件。',
    });
  }

  if (daemonHealth.connected) {
    checks.push({
      id: "daemon-health",
      label: "守护进程连接健康",
      status: "pass",
      detail:
        daemonHealth.version !== null
          ? `守护进程已连接（版本 ${daemonHealth.version}）。`
          : "守护进程已连接。",
    });
  } else {
    checks.push({
      id: "daemon-health",
      label: "守护进程连接健康",
      status: "fail",
      detail: "Open Artifacts 守护进程未连接或探测超时。",
      fixHint: "请重启小瞳 Work 或检查本地 Open Artifacts 守护进程运行状态。",
    });
  }

  const validatedStorageRoot = validateArtifactStorageRootPath(storageRoot, {
    platform,
    realpathSync: input.realpathSync,
  });
  if (validatedStorageRoot === null) {
    checks.push({
      id: "storage-root",
      label: "产物存储根目录安全校验",
      status: "fail",
      detail: `产物根目录无效或未通过路径边界校验：${storageRoot || "(空)"}`,
      fixHint: "请在产物设置中选择合法的绝对路径，禁止使用系统目录、磁盘根目录或包含 .. 的路径。",
    });
  } else if (platform === "win32" && !nonCDriveUsed) {
    checks.push({
      id: "storage-root",
      label: "产物存储根目录安全校验",
      status: "warn",
      detail: `路径边界校验已通过，但当前 Windows 存储目录位于系统盘（${validatedStorageRoot}）。`,
      fixHint: "建议在产物设置中将目录迁移至非 C 盘（如 D:\\XtworkArtifacts）以减少系统盘空间占用。",
    });
  } else {
    checks.push({
      id: "storage-root",
      label: "产物存储根目录安全校验",
      status: "pass",
      detail: `产物根目录已通过边界校验：${validatedStorageRoot}`,
    });
  }

  const registeredTools = new Set<string>(
    (input.toolDefinitions ?? [])
      .map((tool) => (typeof tool?.name === "string" ? tool.name.trim() : ""))
      .filter((name) => name.length > 0),
  );
  const missingTools = OPEN_ARTIFACTS_TOOL_NAMES.filter((name) => !registeredTools.has(name));
  if (missingTools.length === 0) {
    checks.push({
      id: "mcp-tools",
      label: "核心 MCP 工具注册校验",
      status: "pass",
      detail: `全部 3 个核心工具已就绪（${OPEN_ARTIFACTS_TOOL_NAMES.join(", ")}）。`,
    });
  } else {
    checks.push({
      id: "mcp-tools",
      label: "核心 MCP 工具注册校验",
      status: "fail",
      detail: `缺少核心 MCP 工具：${missingTools.join(", ")}`,
      fixHint: "请检查守护进程连接并确认 Artifact / ArtifactData / ArtifactComments 工具已注册。",
    });
  }

  checks.push({
    id: "active-sessions",
    label: "活跃会话统计",
    status: "pass",
    detail: `当前已挂载 ${activeSessionsCount} 个活跃会话。`,
  });

  const ok = checks.every((check) => check.status !== "fail");

  return {
    ok,
    checkedAt: (input.now ?? Date.now)(),
    harness,
    daemonConnected: daemonHealth.connected,
    daemonVersion: daemonHealth.version,
    runtimeDir,
    bundledTypes,
    missingTypes,
    storageRoot,
    platform,
    nonCDriveUsed,
    activeSessionsCount,
    checks,
  };
}
