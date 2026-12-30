// @effect-diagnostics nodeBuiltinImport:off
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  deriveStableSkillSlug,
  isValidSkillSlug,
  isWindowsReservedSkillSegment,
  normalizeSkillSlug,
  normalizeXtworkSkillsConfig,
  parseSkillFrontmatter,
  rewriteSkillFrontmatterName,
  type ExternalSkillFolderKey,
  type SkillCatalogDiagnostics,
  type SkillCatalogSkippedEntry,
  type SkillDetail,
  type SkillExtractionSuggestion,
  type SkillImportPreviewResult,
  type SkillImportReport,
  type SkillsCatalogSnapshot,
  type SkillsStreamEvent,
  type XtworkSkillExtractionConfig,
  type XtworkSkillsConfig,
} from "@t3tools/shared/xtworkSkills";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { forkParked, ServerActivation } from "../serverActivation.ts";
import { ExternalLauncher } from "../process/externalLauncher.ts";
import {
  SKILLS_CONFIG_FILENAME,
  SKILLS_SUGGESTIONS_FILENAME,
  SkillsCatalogError,
  allocateFreshPersonalSlug,
  buildStableSkillId,
  deletePersonalSkill,
  readSkillDetail,
  readSkillFrontmatterNameOnDisk,
  readSkillsConfig,
  readSuggestionsStore,
  reconcileActiveSkillsDir,
  scanSkillsCatalog,
  verifySkillSourceDirOnDisk,
  writePersonalSkill,
  writeSkillsConfig,
  writeSuggestionsStore,
  type ReconcileActiveSkillFailure,
  type SkillCatalogEntry,
  type SkillCatalogScanResult,
  type SkillsSuggestionsStoreData,
  type ThreadExtractionCursor,
} from "./skillsCatalog.ts";
import {
  SkillImportError,
  executeSkillImport,
  previewSkillImport,
  type SkillImportExecuteInput,
  type SkillImportSourceRequest,
} from "./skillImportCore.ts";

export class SkillsServiceError extends Schema.TaggedError<
  SkillsServiceError,
  { readonly brand: unique symbol }
>()(
  "SkillsServiceError",
  {
    status: Schema.Number,
    message: Schema.String,
    code: Schema.optionalKey(Schema.String),
  },
) {}

export interface UpdateSkillsConfigPatch {
  readonly folders?: Partial<Record<ExternalSkillFolderKey, boolean>>;
  readonly extraction?: Partial<XtworkSkillExtractionConfig>;
}

export interface CreatePersonalSkillInput {
  readonly name: string;
  readonly content: string;
}

export interface AutoSaveExtractedSkillInput {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly action: "create" | "update";
  readonly skillName: string;
  readonly skillDescription: string;
  readonly reasoning: string;
  readonly content: string;
  readonly targetSkillId?: string;
  readonly targetSkillPath?: string;
}

export type CommitExtractionOutcomeResult =
  | { readonly status: "skipped"; readonly reason: "disabled" }
  | { readonly status: "suggested"; readonly suggestion: SkillExtractionSuggestion }
  | {
      readonly status: "saved";
      readonly suggestion: SkillExtractionSuggestion;
      readonly snapshot: SkillsCatalogSnapshot;
    };

export interface SkillsService {
  readonly baseDir: string;
  readonly personalDir: string;
  readonly activeSkillsDir: string;
  readonly bundledSkillsDir: string | undefined;
  readonly getSnapshot: () => Effect.Effect<SkillsCatalogSnapshot>;
  readonly getDiagnostics: () => Effect.Effect<SkillCatalogDiagnostics>;
  readonly getConfig: () => Effect.Effect<XtworkSkillsConfig>;
  readonly previewImport: (
    input: SkillImportSourceRequest,
  ) => Effect.Effect<SkillImportPreviewResult, SkillsServiceError>;
  readonly executeImport: (
    input: SkillImportExecuteInput,
  ) => Effect.Effect<SkillImportReport, SkillsServiceError>;
  readonly getSkillDetail: (id: string) => Effect.Effect<SkillDetail, SkillsServiceError>;
  readonly refresh: (reason?: string) => Effect.Effect<SkillsCatalogSnapshot, SkillsServiceError>;
  readonly updateConfig: (
    patch: UpdateSkillsConfigPatch,
  ) => Effect.Effect<SkillsCatalogSnapshot, SkillsServiceError>;
  readonly setSkillEnabled: (
    id: string,
    enabled: boolean,
  ) => Effect.Effect<SkillsCatalogSnapshot, SkillsServiceError>;
  readonly createPersonalSkill: (
    input: CreatePersonalSkillInput,
  ) => Effect.Effect<
    { readonly skill: SkillDetail; readonly snapshot: SkillsCatalogSnapshot },
    SkillsServiceError
  >;
  readonly deleteSkill: (
    id: string,
  ) => Effect.Effect<
    { readonly deletedId: string; readonly snapshot: SkillsCatalogSnapshot },
    SkillsServiceError
  >;
  readonly openPersonalFolder: () => Effect.Effect<
    { readonly opened: true; readonly path: string },
    SkillsServiceError
  >;
  readonly getLatestSuggestionForThread: (
    threadId: string,
  ) => Effect.Effect<SkillExtractionSuggestion | null>;
  readonly listSuggestions: (
    threadId?: string,
  ) => Effect.Effect<readonly SkillExtractionSuggestion[]>;
  readonly upsertSuggestion: (
    suggestion: SkillExtractionSuggestion,
  ) => Effect.Effect<SkillExtractionSuggestion, SkillsServiceError>;
  readonly acceptSuggestion: (
    id: string,
    overrideContent?: string,
  ) => Effect.Effect<
    { readonly suggestion: SkillExtractionSuggestion; readonly snapshot: SkillsCatalogSnapshot },
    SkillsServiceError
  >;
  readonly dismissSuggestion: (
    id: string,
  ) => Effect.Effect<{ readonly suggestion: SkillExtractionSuggestion }, SkillsServiceError>;
  readonly autoSaveExtractedSkill: (
    input: AutoSaveExtractedSkillInput,
  ) => Effect.Effect<
    { readonly suggestion: SkillExtractionSuggestion; readonly snapshot: SkillsCatalogSnapshot },
    SkillsServiceError
  >;
  readonly commitExtractionOutcome: (
    input: AutoSaveExtractedSkillInput,
  ) => Effect.Effect<CommitExtractionOutcomeResult, SkillsServiceError>;
  readonly getExtractionCursor: (
    threadId: string,
  ) => Effect.Effect<ThreadExtractionCursor | null>;
  readonly recordExtractionCursor: (
    cursor: ThreadExtractionCursor,
  ) => Effect.Effect<void, SkillsServiceError>;
  readonly emitEvent: (event: SkillsStreamEvent) => Effect.Effect<void>;
  readonly subscribeEvents: () => Stream.Stream<SkillsStreamEvent>;
  readonly openEventSubscription: () => Effect.Effect<
    PubSub.Subscription<SkillsStreamEvent>,
    never,
    Scope.Scope
  >;
}

export class XtworkSkills extends Context.Service<XtworkSkills, SkillsService>()(
  "t3/xtwork/skillsService/XtworkSkills",
) {}

export interface MakeSkillsServiceOptions {
  readonly baseDir?: string;
  readonly personalDir?: string;
  readonly bundledSkillsDir?: string;
  readonly activeSkillsDir?: string;
  readonly homeDir?: string;
  readonly externalLauncher?: ExternalLauncher["Service"];
  readonly reconcileActiveSkills?: typeof reconcileActiveSkillsDir;
  readonly writeSkillsConfig?: typeof writeSkillsConfig;
  readonly importRenameDir?: (oldPath: string, newPath: string) => Promise<void>;
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const isSkillsServiceError = Schema.is(SkillsServiceError);

function mapCatalogError(error: unknown, fallbackMessage: string): SkillsServiceError {
  if (isSkillsServiceError(error)) return error;
  if (error instanceof SkillImportError) {
    return new SkillsServiceError({
      status: error.status,
      message: error.message,
      code: error.code,
    });
  }
  if (error instanceof SkillsCatalogError) {
    const status =
      error.code === "FORBIDDEN_DELETE"
        ? 403
        : error.code === "SKILL_ALREADY_EXISTS"
          ? 409
          : error.code === "INVALID_SLUG" ||
              error.code === "INVALID_FRONTMATTER" ||
              error.code === "PATH_TRAVERSAL"
            ? 400
            : 500;
    return new SkillsServiceError({
      status,
      message: error.message,
      code: error.code,
    });
  }
  return new SkillsServiceError({
    status: 500,
    message: error instanceof Error && error.message.length > 0 ? error.message : fallbackMessage,
  });
}

function resolveRequestedPersonalSlug(rawName: string): string | null {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return null;
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\0") ||
    isWindowsReservedSkillSegment(trimmed)
  ) {
    return null;
  }
  if (isValidSkillSlug(trimmed)) return trimmed;
  const normalized = normalizeSkillSlug(trimmed);
  if (isValidSkillSlug(normalized)) return normalized;
  if (/[\p{L}\p{N}]/u.test(trimmed)) {
    const derived = deriveStableSkillSlug(trimmed);
    return isValidSkillSlug(derived) ? derived : null;
  }
  return null;
}

function resolveCopyOnWriteCandidateSlug(
  parsedName: string,
  skillName: string,
  targetEntry: SkillCatalogEntry | undefined,
  targetSkillPath?: string,
): string | null {
  const normalizedFromParsed = normalizeSkillSlug(parsedName);
  if (isValidSkillSlug(normalizedFromParsed)) return normalizedFromParsed;
  const normalizedFromName = normalizeSkillSlug(skillName);
  if (isValidSkillSlug(normalizedFromName)) return normalizedFromName;
  if (targetEntry !== undefined) {
    const normalizedFromTarget = normalizeSkillSlug(targetEntry.summary.name);
    if (isValidSkillSlug(normalizedFromTarget)) return normalizedFromTarget;
  }
  if (targetSkillPath !== undefined && targetSkillPath.trim().length > 0) {
    const normalizedFromPath = normalizeSkillSlug(basename(targetSkillPath));
    if (isValidSkillSlug(normalizedFromPath)) return normalizedFromPath;
  }
  return null;
}

function upsertSuggestionRecord(
  existing: readonly SkillExtractionSuggestion[],
  next: SkillExtractionSuggestion,
): readonly SkillExtractionSuggestion[] {
  const filtered = existing.filter((item) => item.id !== next.id);
  return [next, ...filtered];
}

export const makeSkillsService = Effect.fnUntraced(function* (
  options?: MakeSkillsServiceOptions,
) {
  const env = yield* HostProcess.Environment;
  const cwd = yield* HostProcess.WorkingDirectory;
  const hostHome = yield* HostProcess.HomeDirectory;
  const serverConfigOpt = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const launcherOpt = yield* Effect.serviceOption(ExternalLauncher);

  const serverConfig = Option.getOrUndefined(serverConfigOpt);
  const baseDir = resolve(options?.baseDir ?? serverConfig?.baseDir ?? cwd);
  const personalDir = resolve(options?.personalDir ?? join(baseDir, "skills"));
  const activeSkillsDir = resolve(
    options?.activeSkillsDir ?? join(baseDir, "runtime", "pi", "active-skills"),
  );
  const homeDir = resolve(options?.homeDir ?? (hostHome || homedir()));

  const envPiBinary = normalizeNonEmpty(env.XTWORK_PI_BINARY);
  const envBundledDir = normalizeNonEmpty(env.XTWORK_BUNDLED_SKILLS_DIR);
  const bundledSkillsDir =
    options?.bundledSkillsDir !== undefined
      ? resolve(options.bundledSkillsDir)
      : envPiBinary !== undefined
        ? resolve(join(dirname(envPiBinary), "skills"))
        : envBundledDir !== undefined
          ? resolve(envBundledDir)
          : undefined;

  const externalLauncher = options?.externalLauncher ?? Option.getOrUndefined(launcherOpt);
  const reconcileActiveSkillsFn = options?.reconcileActiveSkills ?? reconcileActiveSkillsDir;
  const writeSkillsConfigFn = options?.writeSkillsConfig ?? writeSkillsConfig;
  const importRenameDirFn = options?.importRenameDir;
  const configPath = join(personalDir, SKILLS_CONFIG_FILENAME);
  const suggestionsPath = join(personalDir, SKILLS_SUGGESTIONS_FILENAME);

  const catalogLock = yield* Semaphore.make(1);
  const suggestionsLock = yield* Semaphore.make(1);
  const eventsPubSub = yield* PubSub.sliding<SkillsStreamEvent>(256);

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  const emitEvent = (event: SkillsStreamEvent): Effect.Effect<void> =>
    PubSub.publish(eventsPubSub, event).pipe(Effect.asVoid);

  const emitSkillsChanged = (reason?: string) =>
    nowIso.pipe(
      Effect.flatMap((timestamp) =>
        emitEvent({
          type: "skills_changed",
          timestamp,
          ...(reason !== undefined ? { reason } : {}),
        }),
      ),
    );

  const [initialConfig, initialSuggestions] = yield* Effect.promise(() =>
    Promise.all([readSkillsConfig(configPath), readSuggestionsStore(suggestionsPath)]),
  );

  let currentConfig: XtworkSkillsConfig = initialConfig;
  let suggestionsStore: SkillsSuggestionsStoreData = initialSuggestions;
  let catalogLoaded = false;
  let catalogState: SkillCatalogScanResult = {
    snapshot: {
      skills: [],
      countsBySource: {
        personal: 0,
        bundled: 0,
        "claude-code": 0,
        "claude-plugins": 0,
        codex: 0,
        agents: 0,
        workbuddy: 0,
      },
      enabledCount: 0,
      totalCount: 0,
      personalDir,
      folders: [],
      config: currentConfig,
      warnings: [],
    },
    entriesById: new Map(),
  };

  const collectEnabledEntries = (state: SkillCatalogScanResult): SkillCatalogEntry[] => {
    const enabled: SkillCatalogEntry[] = [];
    for (const summary of state.snapshot.skills) {
      if (!summary.enabled) continue;
      const entry = state.entriesById.get(summary.id);
      if (entry !== undefined) enabled.push(entry);
    }
    return enabled;
  };

  const attachReconcileFailures = (
    state: SkillCatalogScanResult,
    failures: readonly ReconcileActiveSkillFailure[] | undefined,
  ): SkillCatalogScanResult => {
    if (!failures || failures.length === 0) return state;
    const existingDiagnostics = state.snapshot.diagnostics ?? { skipped: [], shadowed: [] };
    const extraSkipped: SkillCatalogSkippedEntry[] = failures.map((item) => ({
      path: item.dirPath,
      source: item.source,
      code: "junction_failed",
      reason: item.reason,
    }));
    return {
      ...state,
      snapshot: {
        ...state.snapshot,
        diagnostics: {
          skipped: [...existingDiagnostics.skipped, ...extraSkipped],
          shadowed: existingDiagnostics.shadowed,
        },
      },
    };
  };

  const loadInitialCatalogUnsafe = Effect.fnUntraced(function* () {
    if (catalogLoaded) return;
    const scanned = yield* Effect.promise(() =>
      scanSkillsCatalog({
        personalDir,
        bundledSkillsDir,
        homeDir,
        config: currentConfig,
      }),
    );
    const reconcileOutcome = yield* Effect.tryPromise({
      try: () => reconcileActiveSkillsFn(activeSkillsDir, collectEnabledEntries(scanned)),
      catch: (error) => mapCatalogError(error, "初始化技能目录映射失败。"),
    }).pipe(Effect.option);
    catalogState = Option.isSome(reconcileOutcome)
      ? attachReconcileFailures(scanned, reconcileOutcome.value.failed)
      : scanned;
    catalogLoaded = true;
  });

  const ensureCatalogLoaded = Effect.fnUntraced(function* () {
    if (catalogLoaded) return;
    yield* catalogLock.withPermits(1)(loadInitialCatalogUnsafe());
  });

  const activation = yield* ServerActivation;
  if (activation !== undefined) {
    yield* forkParked(ensureCatalogLoaded());
  } else {
    yield* loadInitialCatalogUnsafe();
  }

  const scanAndReconcileUnsafe = Effect.fnUntraced(function* (config: XtworkSkillsConfig) {
    const nextState = yield* Effect.tryPromise({
      try: () =>
        scanSkillsCatalog({
          personalDir,
          bundledSkillsDir,
          homeDir,
          config,
        }),
      catch: (error) => mapCatalogError(error, "扫描技能目录失败。"),
    });
    const reconcileOutcome = yield* Effect.tryPromise({
      try: () => reconcileActiveSkillsFn(activeSkillsDir, collectEnabledEntries(nextState)),
      catch: (error) => mapCatalogError(error, "同步生效技能目录失败。"),
    });
    const mergedState = attachReconcileFailures(nextState, reconcileOutcome.failed);
    currentConfig = config;
    catalogState = mergedState;
    catalogLoaded = true;
    return mergedState;
  });

  const getSnapshot = Effect.fnUntraced(function* () {
    yield* ensureCatalogLoaded();
    return catalogState.snapshot;
  });

  const getDiagnostics = Effect.fnUntraced(function* () {
    yield* ensureCatalogLoaded();
    return catalogState.snapshot.diagnostics ?? { skipped: [], shadowed: [] };
  });

  const previewImport = Effect.fnUntraced(function* (input: SkillImportSourceRequest) {
    yield* ensureCatalogLoaded();
    return yield* Effect.tryPromise({
      try: () => previewSkillImport(input, catalogState.snapshot.skills, { personalDir }),
      catch: (error) => mapCatalogError(error, "预览技能导入失败。"),
    });
  });

  const executeImport = Effect.fnUntraced(function* (input: SkillImportExecuteInput) {
    const outcome = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        yield* loadInitialCatalogUnsafe();
        let pendingNewDisabledSkillId: string | null = null;
        const beforeWriteDisabledSkill = async (skillId: string): Promise<boolean> => {
          const wasAlreadyDisabled = currentConfig.disabledSkillIds.includes(skillId);
          if (wasAlreadyDisabled) {
            pendingNewDisabledSkillId = null;
            return false;
          }
          try {
            const nextConfig = await writeSkillsConfigFn(configPath, {
              ...currentConfig,
              disabledSkillIds: [...currentConfig.disabledSkillIds, skillId],
            });
            currentConfig = nextConfig;
            pendingNewDisabledSkillId = skillId;
            return true;
          } catch (error) {
            const detail = error instanceof Error && error.message.length > 0 ? `：${error.message}` : "";
            throw new SkillImportError(
              "IO_ERROR",
              `保存旧版技能禁用状态失败，已取消写入目标目录${detail}`,
              500,
            );
          }
        };
        const rollbackDisabledSkill = async (skillId: string): Promise<void> => {
          if (
            pendingNewDisabledSkillId !== skillId ||
            !currentConfig.disabledSkillIds.includes(skillId)
          ) {
            return;
          }
          const nextConfig = await writeSkillsConfigFn(configPath, {
            ...currentConfig,
            disabledSkillIds: currentConfig.disabledSkillIds.filter((id) => id !== skillId),
          });
          currentConfig = nextConfig;
          pendingNewDisabledSkillId = null;
        };

        const execution = yield* Effect.tryPromise({
          try: () =>
            executeSkillImport(input, {
              personalDir,
              existingSkills: catalogState.snapshot.skills,
              beforeWriteDisabledSkill,
              rollbackDisabledSkill,
              ...(importRenameDirFn !== undefined ? { renameDir: importRenameDirFn } : {}),
            }),
          catch: (error) => mapCatalogError(error, "执行技能导入失败。"),
        });

        const nextState = execution.importedAny
          ? yield* scanAndReconcileUnsafe(currentConfig)
          : catalogState;

        return {
          importedAny: execution.importedAny,
          report: {
            ...execution.report,
            snapshot: nextState.snapshot,
          } satisfies SkillImportReport,
        };
      }),
    );

    if (outcome.importedAny) {
      yield* emitSkillsChanged("skills_imported");
    }
    return outcome.report;
  });

  const getConfig = Effect.fnUntraced(function* () {
    return currentConfig;
  });

  const getSkillDetail = Effect.fnUntraced(function* (id: string) {
    yield* ensureCatalogLoaded();
    const entry = catalogState.entriesById.get(id);
    if (entry === undefined) {
      return yield* new SkillsServiceError({
        status: 404,
        message: "找不到指定的技能。",
        code: "SKILL_NOT_FOUND",
      });
    }
    const detail = yield* Effect.tryPromise({
      try: () => readSkillDetail(entry),
      catch: (error) => mapCatalogError(error, "读取技能详情失败。"),
    });
    if (detail === null) {
      return yield* new SkillsServiceError({
        status: 404,
        message: "技能文件不存在或格式无效。",
        code: "SKILL_NOT_FOUND",
      });
    }
    return detail;
  });

  const refresh = Effect.fnUntraced(function* (reason?: string) {
    const snapshot = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        const diskConfig = yield* Effect.promise(() => readSkillsConfig(configPath));
        const nextState = yield* scanAndReconcileUnsafe(diskConfig);
        return nextState.snapshot;
      }),
    );
    yield* emitSkillsChanged(reason ?? "refresh");
    return snapshot;
  });

  const updateConfig = Effect.fnUntraced(function* (patch: UpdateSkillsConfigPatch) {
    const snapshot = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        const merged = normalizeXtworkSkillsConfig({
          ...currentConfig,
          folders: {
            ...currentConfig.folders,
            ...(patch.folders ?? {}),
          },
          extraction: {
            ...currentConfig.extraction,
            ...(patch.extraction ?? {}),
          },
        });
        const saved = yield* Effect.tryPromise({
          try: () => writeSkillsConfig(configPath, merged),
          catch: (error) => mapCatalogError(error, "保存技能配置失败。"),
        });
        currentConfig = saved;
        const nextState = yield* scanAndReconcileUnsafe(saved);
        return nextState.snapshot;
      }),
    );
    yield* emitSkillsChanged("config_updated");
    return snapshot;
  });

  const setSkillEnabled = Effect.fnUntraced(function* (id: string, enabled: boolean) {
    const snapshot = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        yield* loadInitialCatalogUnsafe();
        if (!catalogState.entriesById.has(id)) {
          return yield* new SkillsServiceError({
            status: 404,
            message: "找不到指定的技能。",
            code: "SKILL_NOT_FOUND",
          });
        }
        const disabled = new Set(currentConfig.disabledSkillIds);
        if (enabled) {
          disabled.delete(id);
        } else {
          disabled.add(id);
        }
        const nextConfig = normalizeXtworkSkillsConfig({
          ...currentConfig,
          disabledSkillIds: [...disabled],
        });
        const saved = yield* Effect.tryPromise({
          try: () => writeSkillsConfig(configPath, nextConfig),
          catch: (error) => mapCatalogError(error, "保存技能启用状态失败。"),
        });
        currentConfig = saved;
        const nextState = yield* scanAndReconcileUnsafe(saved);
        return nextState.snapshot;
      }),
    );
    yield* emitSkillsChanged(enabled ? "skill_enabled" : "skill_disabled");
    return snapshot;
  });

  const createPersonalSkill = Effect.fnUntraced(function* (input: CreatePersonalSkillInput) {
    const slug = resolveRequestedPersonalSlug(input.name);
    if (slug === null) {
      return yield* new SkillsServiceError({
        status: 400,
        message: "技能名称无效，请使用字母、数字和连字符命名。",
        code: "INVALID_SLUG",
      });
    }

    const result = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        const written = yield* Effect.tryPromise({
          try: () =>
            writePersonalSkill({
              personalDir,
              slug,
              content: input.content,
              failIfExists: true,
            }),
          catch: (error) => mapCatalogError(error, "保存个人技能失败。"),
        });
        const nextState = yield* scanAndReconcileUnsafe(currentConfig);
        const entry = nextState.entriesById.get(written.id);
        if (entry === undefined) {
          return yield* new SkillsServiceError({
            status: 500,
            message: "技能已写入，但未能加载到技能目录。",
          });
        }
        const detail = yield* Effect.tryPromise({
          try: () => readSkillDetail(entry),
          catch: (error) => mapCatalogError(error, "读取新创建的技能详情失败。"),
        });
        if (detail === null) {
          return yield* new SkillsServiceError({
            status: 500,
            message: "读取新创建的技能详情失败。",
          });
        }
        return { skill: detail, snapshot: nextState.snapshot };
      }),
    );
    yield* emitSkillsChanged("skill_created");
    return result;
  });

  const deleteSkill = Effect.fnUntraced(function* (id: string) {
    const snapshot = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        yield* loadInitialCatalogUnsafe();
        const entry = catalogState.entriesById.get(id);
        if (entry === undefined) {
          return yield* new SkillsServiceError({
            status: 404,
            message: "找不到指定的技能。",
            code: "SKILL_NOT_FOUND",
          });
        }
        if (entry.summary.source !== "personal") {
          return yield* new SkillsServiceError({
            status: 403,
            message: "仅支持删除个人技能，内置技能与外部目录技能为只读。",
            code: "SKILL_NOT_DELETABLE",
          });
        }
        yield* Effect.tryPromise({
          try: () => deletePersonalSkill({ personalDir, dirPath: entry.dirPath }),
          catch: (error) => mapCatalogError(error, "删除个人技能失败。"),
        });
        let nextConfig = currentConfig;
        if (currentConfig.disabledSkillIds.includes(id)) {
          nextConfig = yield* Effect.tryPromise({
            try: () =>
              writeSkillsConfig(configPath, {
                ...currentConfig,
                disabledSkillIds: currentConfig.disabledSkillIds.filter((item) => item !== id),
              }),
            catch: (error) => mapCatalogError(error, "清理技能配置失败。"),
          });
          currentConfig = nextConfig;
        }
        const nextState = yield* scanAndReconcileUnsafe(nextConfig);
        return nextState.snapshot;
      }),
    );
    yield* emitSkillsChanged("skill_deleted");
    return { deletedId: id, snapshot };
  });

  const openPersonalFolder = Effect.fnUntraced(function* () {
    yield* Effect.tryPromise({
      try: () => mkdir(personalDir, { recursive: true }),
      catch: (error) => mapCatalogError(error, "创建个人技能目录失败。"),
    });
    if (externalLauncher === undefined) {
      return yield* new SkillsServiceError({
        status: 503,
        message: "本机文件管理器启动服务不可用。",
        code: "LAUNCHER_UNAVAILABLE",
      });
    }
    yield* externalLauncher
      .launchEditor({
        editor: "file-manager",
        cwd: personalDir,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new SkillsServiceError({
              status: 500,
              message: `打开个人技能目录失败：${error.message}`,
              code: "OPEN_FOLDER_FAILED",
            }),
        ),
      );
    return { opened: true as const, path: personalDir };
  });

  const findPersonalEntryByLowerName = (
    lowerName: string,
    excludeId?: string,
  ): SkillCatalogEntry | undefined => {
    for (const entry of catalogState.entriesById.values()) {
      if (entry.summary.source !== "personal") continue;
      if (excludeId !== undefined && entry.summary.id === excludeId) continue;
      if (entry.summary.name.toLowerCase() === lowerName) {
        return entry;
      }
    }
    return undefined;
  };

  const allocateUniquePersonalName = (preferredBase: string): string => {
    const trimmed = preferredBase.trim();
    if (trimmed.length > 0 && findPersonalEntryByLowerName(trimmed.toLowerCase()) === undefined) {
      return trimmed;
    }
    const base = normalizeSkillSlug(trimmed) || "skill";
    for (let suffix = 2; suffix < 10_000; suffix += 1) {
      const candidate = `${base}-${suffix}`;
      if (findPersonalEntryByLowerName(candidate.toLowerCase()) === undefined) {
        return candidate;
      }
    }
    return `${base}-copy`;
  };

  const saveSkillCopyOnWriteUnsafe = Effect.fnUntraced(function* (input: {
    readonly action: "create" | "update";
    readonly skillName: string;
    readonly content: string;
    readonly targetSkillId?: string;
    readonly targetSkillPath?: string;
  }) {
    yield* loadInitialCatalogUnsafe();
    const parsed = parseSkillFrontmatter(input.content);
    if (!parsed.ok) {
      return yield* new SkillsServiceError({
        status: 400,
        message: `SKILL.md 格式无效：${parsed.error}`,
        code: "INVALID_FRONTMATTER",
      });
    }

    const targetEntry =
      input.targetSkillId !== undefined
        ? catalogState.entriesById.get(input.targetSkillId)
        : undefined;
    let written;
    let contentToWrite = input.content;
    let configForReconcile = currentConfig;

    const rewriteContentNameOrFail = (markdown: string, nextName: string) => {
      const rewritten = rewriteSkillFrontmatterName(markdown, nextName);
      if (rewritten === null) {
        return Effect.fail(
          new SkillsServiceError({
            status: 400,
            message: "无法更新技能名称以消除重名冲突。",
            code: "INVALID_FRONTMATTER",
          }),
        );
      }
      return Effect.succeed(rewritten);
    };

    if (
      input.action === "update" &&
      targetEntry !== undefined &&
      targetEntry.summary.source === "personal"
    ) {
      if (
        parsed.name.trim().toLowerCase() !== targetEntry.summary.name.trim().toLowerCase()
      ) {
        contentToWrite = yield* rewriteContentNameOrFail(contentToWrite, targetEntry.summary.name);
      }
      written = yield* Effect.tryPromise({
        try: () =>
          writePersonalSkill({
            personalDir,
            slug: basename(targetEntry.dirPath),
            targetDirPath: targetEntry.dirPath,
            content: contentToWrite,
          }),
        catch: (error) => mapCatalogError(error, "写入个人技能失败。"),
      });
    } else {
      const isNonPersonalUpdate =
        input.action === "update" &&
        input.targetSkillId !== undefined &&
        !input.targetSkillId.startsWith("personal:");

      let verifiedCompanionDir: string | undefined;
      let sourceSkillName: string | undefined;
      if (isNonPersonalUpdate) {
        const companionCandidateDir =
          targetEntry !== undefined && targetEntry.summary.source !== "personal"
            ? targetEntry.dirPath
            : input.targetSkillPath;
        const verified =
          companionCandidateDir !== undefined
            ? yield* Effect.promise(() => verifySkillSourceDirOnDisk(companionCandidateDir))
            : null;
        if (verified === null) {
          return yield* new SkillsServiceError({
            status: 409,
            message: "目标技能目录已不可用，无法保留附属文件，请刷新后重试。",
            code: "TARGET_SKILL_UNAVAILABLE",
          });
        }
        verifiedCompanionDir = verified;
        if (targetEntry !== undefined && targetEntry.summary.source !== "personal") {
          sourceSkillName = targetEntry.summary.name;
        } else {
          sourceSkillName =
            (yield* Effect.promise(() => readSkillFrontmatterNameOnDisk(verified))) ??
            input.skillName;
        }
      }

      const establishedPersonalShadow =
        isNonPersonalUpdate && targetEntry === undefined && sourceSkillName !== undefined
          ? findPersonalEntryByLowerName(sourceSkillName.toLowerCase())
          : undefined;

      if (establishedPersonalShadow !== undefined) {
        if (
          parsed.name.trim().toLowerCase() !==
          establishedPersonalShadow.summary.name.trim().toLowerCase()
        ) {
          contentToWrite = yield* rewriteContentNameOrFail(
            contentToWrite,
            establishedPersonalShadow.summary.name,
          );
        }
        written = yield* Effect.tryPromise({
          try: () =>
            writePersonalSkill({
              personalDir,
              slug: basename(establishedPersonalShadow.dirPath),
              targetDirPath: establishedPersonalShadow.dirPath,
              content: contentToWrite,
              ...(verifiedCompanionDir !== undefined
                ? { companionSourceDir: verifiedCompanionDir }
                : {}),
            }),
          catch: (error) => mapCatalogError(error, "写入个人技能失败。"),
        });
      } else {
        const candidateSlug = resolveCopyOnWriteCandidateSlug(
          parsed.name,
          input.skillName,
          targetEntry,
          input.targetSkillPath,
        );
        if (candidateSlug === null) {
          return yield* new SkillsServiceError({
            status: 400,
            message: "无法为提取的技能生成合法目录名。",
            code: "INVALID_SLUG",
          });
        }

        const resolvedSlug = yield* Effect.tryPromise({
          try: () => allocateFreshPersonalSlug(personalDir, candidateSlug),
          catch: (error) => mapCatalogError(error, "分配个人技能目录失败。"),
        });

        if (isNonPersonalUpdate && sourceSkillName !== undefined) {
          if (findPersonalEntryByLowerName(sourceSkillName.toLowerCase()) !== undefined) {
            return yield* new SkillsServiceError({
              status: 409,
              message: `个人技能「${sourceSkillName}」已存在同名冲突，无法覆盖。`,
              code: "SKILL_NAME_CONFLICT",
            });
          }
          if (parsed.name.trim().toLowerCase() !== sourceSkillName.trim().toLowerCase()) {
            contentToWrite = yield* rewriteContentNameOrFail(contentToWrite, sourceSkillName);
          }
        } else {
          const collidingPersonal = findPersonalEntryByLowerName(parsed.name.toLowerCase());
          if (collidingPersonal !== undefined) {
            const uniqueName = allocateUniquePersonalName(resolvedSlug);
            contentToWrite = yield* rewriteContentNameOrFail(contentToWrite, uniqueName);
          }
        }

        const targetWasDisabled =
          input.targetSkillId !== undefined &&
          !input.targetSkillId.startsWith("personal:") &&
          currentConfig.disabledSkillIds.includes(input.targetSkillId);

        const previousConfig = currentConfig;
        let disabledShadowPersisted = false;
        if (targetWasDisabled) {
          const shadowSkillId = buildStableSkillId(
            "personal",
            resolve(personalDir, resolvedSlug),
            personalDir,
          );
          if (!currentConfig.disabledSkillIds.includes(shadowSkillId)) {
            const nextDisabledConfig = normalizeXtworkSkillsConfig({
              ...currentConfig,
              disabledSkillIds: [...currentConfig.disabledSkillIds, shadowSkillId],
            });
            configForReconcile = yield* Effect.tryPromise({
              try: () => writeSkillsConfig(configPath, nextDisabledConfig),
              catch: (error) => mapCatalogError(error, "保存技能停用状态失败。"),
            });
            currentConfig = configForReconcile;
            disabledShadowPersisted = true;
          }
        }

        const writeResult = yield* Effect.tryPromise({
          try: () =>
            writePersonalSkill({
              personalDir,
              slug: resolvedSlug,
              content: contentToWrite,
              failIfExists: true,
              ...(verifiedCompanionDir !== undefined
                ? { companionSourceDir: verifiedCompanionDir }
                : {}),
            }),
          catch: (error) => mapCatalogError(error, "写入个人技能失败。"),
        }).pipe(Effect.result);

        if (writeResult._tag === "Failure") {
          if (disabledShadowPersisted) {
            yield* Effect.tryPromise({
              try: () => writeSkillsConfig(configPath, previousConfig),
              catch: () => undefined,
            }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  currentConfig = previousConfig;
                }),
              ),
              Effect.ignore,
            );
          }
          return yield* writeResult.failure;
        }
        written = writeResult.success;
      }
    }

    const nextState = yield* scanAndReconcileUnsafe(configForReconcile);
    return {
      savedPath: written.filePath,
      savedSkillId: written.id,
      savedSkillName: written.parsed.name,
      savedContent: contentToWrite,
      snapshot: nextState.snapshot,
    };
  });

  const saveSkillCopyOnWrite = Effect.fnUntraced(function* (input: {
    readonly action: "create" | "update";
    readonly skillName: string;
    readonly content: string;
    readonly targetSkillId?: string;
    readonly targetSkillPath?: string;
  }) {
    return yield* catalogLock.withPermits(1)(saveSkillCopyOnWriteUnsafe(input));
  });

  const getLatestSuggestionForThread = Effect.fnUntraced(function* (threadId: string) {
    const trimmed = threadId.trim();
    if (trimmed.length === 0) return null;
    const matching = suggestionsStore.suggestions.filter((item) => item.threadId === trimmed);
    if (matching.length === 0) return null;
    return matching.find((item) => item.status === "pending") ?? matching[0] ?? null;
  });

  const listSuggestions = Effect.fnUntraced(function* (threadId?: string) {
    if (threadId === undefined || threadId.trim().length === 0) {
      return suggestionsStore.suggestions;
    }
    const trimmed = threadId.trim();
    return suggestionsStore.suggestions.filter((item) => item.threadId === trimmed);
  });

  const upsertSuggestion = Effect.fnUntraced(function* (suggestion: SkillExtractionSuggestion) {
    const saved = yield* suggestionsLock.withPermits(1)(
      Effect.gen(function* () {
        const nextStore: SkillsSuggestionsStoreData = {
          version: 1,
          cursors: suggestionsStore.cursors,
          suggestions: upsertSuggestionRecord(suggestionsStore.suggestions, suggestion),
        };
        const persisted = yield* Effect.tryPromise({
          try: () => writeSuggestionsStore(suggestionsPath, nextStore),
          catch: (error) => mapCatalogError(error, "保存技能建议失败。"),
        });
        suggestionsStore = persisted;
        return persisted.suggestions.find((item) => item.id === suggestion.id) ?? suggestion;
      }),
    );
    const timestamp = yield* nowIso;
    yield* emitEvent({
      type: "suggestion_updated",
      timestamp,
      suggestion: saved,
    });
    return saved;
  });

  const acceptSuggestion = Effect.fnUntraced(function* (id: string, overrideContent?: string) {
    const result = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        yield* loadInitialCatalogUnsafe();
        const existing = suggestionsStore.suggestions.find((item) => item.id === id);
        if (existing === undefined) {
          return yield* new SkillsServiceError({
            status: 404,
            message: "找不到指定的技能提取建议。",
            code: "SUGGESTION_NOT_FOUND",
          });
        }
        if (existing.status === "created" || existing.status === "updated") {
          return {
            alreadyAccepted: true as const,
            suggestion: existing,
            snapshot: catalogState.snapshot,
          };
        }
        if (existing.status === "dismissed") {
          return yield* new SkillsServiceError({
            status: 409,
            message: "该技能提取建议已被忽略。",
            code: "SUGGESTION_ALREADY_DISMISSED",
          });
        }

        const contentToSave = overrideContent !== undefined ? overrideContent : existing.content;
        const savedSkill = yield* saveSkillCopyOnWriteUnsafe({
          action: existing.action,
          skillName: existing.skillName,
          content: contentToSave,
          ...(existing.targetSkillId !== undefined
            ? { targetSkillId: existing.targetSkillId }
            : {}),
          ...(existing.targetSkillPath !== undefined
            ? { targetSkillPath: existing.targetSkillPath }
            : {}),
        });

        const timestamp = yield* nowIso;
        const updatedSuggestion = yield* suggestionsLock.withPermits(1)(
          Effect.gen(function* () {
            const current = suggestionsStore.suggestions.find((item) => item.id === id) ?? existing;
            const nextRecord: SkillExtractionSuggestion = {
              ...current,
              status: current.action === "update" ? "updated" : "created",
              skillName: savedSkill.savedSkillName,
              content: savedSkill.savedContent,
              savedPath: savedSkill.savedPath,
              updatedAt: timestamp,
            };
            const persisted = yield* Effect.tryPromise({
              try: () =>
                writeSuggestionsStore(suggestionsPath, {
                  version: 1,
                  cursors: suggestionsStore.cursors,
                  suggestions: upsertSuggestionRecord(suggestionsStore.suggestions, nextRecord),
                }),
              catch: (error) => mapCatalogError(error, "更新技能建议状态失败。"),
            });
            suggestionsStore = persisted;
            return nextRecord;
          }),
        );

        return {
          alreadyAccepted: false as const,
          timestamp,
          suggestion: updatedSuggestion,
          snapshot: savedSkill.snapshot,
        };
      }),
    );

    if (!result.alreadyAccepted) {
      yield* emitSkillsChanged("suggestion_accepted");
      yield* emitEvent({
        type: "suggestion_updated",
        timestamp: result.timestamp,
        suggestion: result.suggestion,
      });
    }
    return {
      suggestion: result.suggestion,
      snapshot: result.snapshot,
    };
  });

  const dismissSuggestion = Effect.fnUntraced(function* (id: string) {
    const timestamp = yield* nowIso;
    const outcome = yield* suggestionsLock.withPermits(1)(
      Effect.gen(function* () {
        const existing = suggestionsStore.suggestions.find((item) => item.id === id);
        if (existing === undefined) {
          return yield* new SkillsServiceError({
            status: 404,
            message: "找不到指定的技能提取建议。",
            code: "SUGGESTION_NOT_FOUND",
          });
        }
        if (existing.status === "dismissed") {
          return { changed: false as const, suggestion: existing };
        }
        const nextRecord: SkillExtractionSuggestion = {
          ...existing,
          status: "dismissed",
          updatedAt: timestamp,
        };
        const persisted = yield* Effect.tryPromise({
          try: () =>
            writeSuggestionsStore(suggestionsPath, {
              version: 1,
              cursors: suggestionsStore.cursors,
              suggestions: upsertSuggestionRecord(suggestionsStore.suggestions, nextRecord),
            }),
          catch: (error) => mapCatalogError(error, "忽略技能建议失败。"),
        });
        suggestionsStore = persisted;
        return { changed: true as const, suggestion: nextRecord };
      }),
    );

    if (outcome.changed) {
      yield* emitEvent({
        type: "suggestion_updated",
        timestamp,
        suggestion: outcome.suggestion,
      });
    }
    return { suggestion: outcome.suggestion };
  });

  const autoSaveExtractedSkill = Effect.fnUntraced(function* (
    input: AutoSaveExtractedSkillInput,
  ) {
    const savedSkill = yield* saveSkillCopyOnWrite({
      action: input.action,
      skillName: input.skillName,
      content: input.content,
      ...(input.targetSkillId !== undefined ? { targetSkillId: input.targetSkillId } : {}),
      ...(input.targetSkillPath !== undefined ? { targetSkillPath: input.targetSkillPath } : {}),
    });

    const timestamp = yield* nowIso;
    const savedSuggestion: SkillExtractionSuggestion = {
      id: input.id,
      threadId: input.threadId,
      runId: input.runId,
      status: input.action === "update" ? "updated" : "created",
      action: input.action,
      skillName: savedSkill.savedSkillName,
      skillDescription: input.skillDescription,
      reasoning: input.reasoning,
      content: savedSkill.savedContent,
      ...(input.targetSkillId !== undefined ? { targetSkillId: input.targetSkillId } : {}),
      ...(input.targetSkillPath !== undefined ? { targetSkillPath: input.targetSkillPath } : {}),
      savedPath: savedSkill.savedPath,
      createdAt: timestamp,
      updatedAt: timestamp,
    };

    const persistedSuggestion = yield* suggestionsLock.withPermits(1)(
      Effect.gen(function* () {
        const persisted = yield* Effect.tryPromise({
          try: () =>
            writeSuggestionsStore(suggestionsPath, {
              version: 1,
              cursors: suggestionsStore.cursors,
              suggestions: upsertSuggestionRecord(suggestionsStore.suggestions, savedSuggestion),
            }),
          catch: (error) => mapCatalogError(error, "保存自动提取技能记录失败。"),
        });
        suggestionsStore = persisted;
        return savedSuggestion;
      }),
    );

    yield* emitSkillsChanged("skill_auto_saved");
    yield* emitEvent({
      type: "suggestion_updated",
      timestamp,
      suggestion: persistedSuggestion,
    });
    return {
      suggestion: persistedSuggestion,
      snapshot: savedSkill.snapshot,
    };
  });

  const commitExtractionOutcome = Effect.fnUntraced(function* (
    input: AutoSaveExtractedSkillInput,
  ) {
    const lockedOutcome = yield* catalogLock.withPermits(1)(
      Effect.gen(function* () {
        if (!currentConfig.extraction.enabled) {
          return {
            kind: "skipped" as const,
            reason: "disabled" as const,
          };
        }

        if (currentConfig.extraction.autoSave) {
          const savedSkill = yield* saveSkillCopyOnWriteUnsafe({
            action: input.action,
            skillName: input.skillName,
            content: input.content,
            ...(input.targetSkillId !== undefined ? { targetSkillId: input.targetSkillId } : {}),
            ...(input.targetSkillPath !== undefined
              ? { targetSkillPath: input.targetSkillPath }
              : {}),
          });
          const timestamp = yield* nowIso;
          const savedSuggestion: SkillExtractionSuggestion = {
            id: input.id,
            threadId: input.threadId,
            runId: input.runId,
            status: input.action === "update" ? "updated" : "created",
            action: input.action,
            skillName: savedSkill.savedSkillName,
            skillDescription: input.skillDescription,
            reasoning: input.reasoning,
            content: savedSkill.savedContent,
            ...(input.targetSkillId !== undefined ? { targetSkillId: input.targetSkillId } : {}),
            ...(input.targetSkillPath !== undefined
              ? { targetSkillPath: input.targetSkillPath }
              : {}),
            savedPath: savedSkill.savedPath,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          const persistedSuggestion = yield* suggestionsLock.withPermits(1)(
            Effect.gen(function* () {
              const persisted = yield* Effect.tryPromise({
                try: () =>
                  writeSuggestionsStore(suggestionsPath, {
                    version: 1,
                    cursors: suggestionsStore.cursors,
                    suggestions: upsertSuggestionRecord(
                      suggestionsStore.suggestions,
                      savedSuggestion,
                    ),
                  }),
                catch: (error) => mapCatalogError(error, "保存自动提取技能记录失败。"),
              });
              suggestionsStore = persisted;
              return savedSuggestion;
            }),
          );
          return {
            kind: "saved" as const,
            timestamp,
            suggestion: persistedSuggestion,
            snapshot: savedSkill.snapshot,
          };
        }

        const timestamp = yield* nowIso;
        const pendingSuggestion: SkillExtractionSuggestion = {
          id: input.id,
          threadId: input.threadId,
          runId: input.runId,
          status: "pending",
          action: input.action,
          skillName: input.skillName,
          skillDescription: input.skillDescription,
          reasoning: input.reasoning,
          content: input.content,
          ...(input.targetSkillId !== undefined ? { targetSkillId: input.targetSkillId } : {}),
          ...(input.targetSkillPath !== undefined
            ? { targetSkillPath: input.targetSkillPath }
            : {}),
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        const persistedSuggestion = yield* suggestionsLock.withPermits(1)(
          Effect.gen(function* () {
            const persisted = yield* Effect.tryPromise({
              try: () =>
                writeSuggestionsStore(suggestionsPath, {
                  version: 1,
                  cursors: suggestionsStore.cursors,
                  suggestions: upsertSuggestionRecord(
                    suggestionsStore.suggestions,
                    pendingSuggestion,
                  ),
                }),
              catch: (error) => mapCatalogError(error, "保存技能建议失败。"),
            });
            suggestionsStore = persisted;
            return (
              persisted.suggestions.find((item) => item.id === pendingSuggestion.id) ??
              pendingSuggestion
            );
          }),
        );
        return {
          kind: "suggested" as const,
          timestamp,
          suggestion: persistedSuggestion,
        };
      }),
    );

    if (lockedOutcome.kind === "skipped") {
      return { status: "skipped", reason: lockedOutcome.reason } satisfies CommitExtractionOutcomeResult;
    }
    if (lockedOutcome.kind === "saved") {
      yield* emitSkillsChanged("skill_auto_saved");
      yield* emitEvent({
        type: "suggestion_updated",
        timestamp: lockedOutcome.timestamp,
        suggestion: lockedOutcome.suggestion,
      });
      return {
        status: "saved",
        suggestion: lockedOutcome.suggestion,
        snapshot: lockedOutcome.snapshot,
      } satisfies CommitExtractionOutcomeResult;
    }
    yield* emitEvent({
      type: "suggestion_updated",
      timestamp: lockedOutcome.timestamp,
      suggestion: lockedOutcome.suggestion,
    });
    return {
      status: "suggested",
      suggestion: lockedOutcome.suggestion,
    } satisfies CommitExtractionOutcomeResult;
  });

  const getExtractionCursor = Effect.fnUntraced(function* (threadId: string) {
    return suggestionsStore.cursors[threadId] ?? null;
  });

  const recordExtractionCursor = Effect.fnUntraced(function* (cursor: ThreadExtractionCursor) {
    yield* suggestionsLock.withPermits(1)(
      Effect.gen(function* () {
        const persisted = yield* Effect.tryPromise({
          try: () =>
            writeSuggestionsStore(suggestionsPath, {
              version: 1,
              cursors: {
                ...suggestionsStore.cursors,
                [cursor.threadId]: cursor,
              },
              suggestions: suggestionsStore.suggestions,
            }),
          catch: (error) => mapCatalogError(error, "保存提取游标失败。"),
        });
        suggestionsStore = persisted;
      }),
    );
  });

  const subscribeEvents = (): Stream.Stream<SkillsStreamEvent> => Stream.fromPubSub(eventsPubSub);
  const openEventSubscription = () => PubSub.subscribe(eventsPubSub);

  return {
    baseDir,
    personalDir,
    activeSkillsDir,
    bundledSkillsDir,
    getSnapshot,
    getDiagnostics,
    getConfig,
    previewImport,
    executeImport,
    getSkillDetail,
    refresh,
    updateConfig,
    setSkillEnabled,
    createPersonalSkill,
    deleteSkill,
    openPersonalFolder,
    getLatestSuggestionForThread,
    listSuggestions,
    upsertSuggestion,
    acceptSuggestion,
    dismissSuggestion,
    autoSaveExtractedSkill,
    commitExtractionOutcome,
    getExtractionCursor,
    recordExtractionCursor,
    emitEvent,
    subscribeEvents,
    openEventSubscription,
  } satisfies SkillsService;
});

export const layer = Layer.effect(XtworkSkills, makeSkillsService());
