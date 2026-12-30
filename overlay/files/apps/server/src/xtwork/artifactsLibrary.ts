// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalDateInEffect:off runEffectInsideEffect:off tryCatchInEffectGen:off globalJsonInEffect:off
import * as fs from "node:fs";
import * as nodePath from "node:path";

import {
  isOpenArtifactType,
  isValidArtifactUrl,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  type ArtifactRecord,
  type ArtifactTemplateSummary,
  type ArtifactTransferResult,
  type ArtifactValidationStatus,
  type OpenArtifactType,
} from "@t3tools/shared/xtworkArtifacts";
import * as Effect from "effect/Effect";

import { isValidWorkspaceRootPath } from "./artifactsEnforcer.ts";
import {
  ArtifactsServiceError,
  type ArtifactsService,
} from "./artifactsService.ts";
import {
  resolveArtifactStorageRoot,
  validateArtifactStorageRootPath,
  type RealpathSyncFn,
} from "./artifactsStorage.ts";
import { buildScratchThreadSlug } from "./scratchDirectory.ts";

export const ARTIFACTS_MANIFEST_FILE_NAME = "xtwork-artifacts-manifest.json";
export const ARTIFACT_ENTRY_METADATA_FILE_NAME = ".artifact.json";
export const ARTIFACTS_LIBRARY_IMPORT_THREAD_ID = "library-import";

const MAX_COPY_DEPTH = 48;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const LIBRARY_TEMPLATE_LANGUAGE = "zh-CN";

export type ArtifactsLibraryServiceLike = Omit<
  ArtifactsService,
  "listInstalledTemplates" | "createFromTemplate"
> & {
  readonly listInstalledTemplates?: () => Effect.Effect<ReadonlyArray<Record<string, unknown>>>;
  readonly createFromTemplate?: (input: {
    readonly template: string;
    readonly title?: string;
    readonly folder?: string;
    readonly language?: string;
    readonly state?: Record<string, unknown>;
  }) => Effect.Effect<
    {
      readonly id: string;
      readonly url: string;
      readonly title: string;
      readonly viewUrl: string;
      readonly prompt: string;
      readonly request: string;
    },
    ArtifactsServiceError
  >;
};

export interface ArtifactTemplateFilter {
  readonly artifactType?: OpenArtifactType | undefined;
  readonly q?: string | undefined;
}

export interface CreateArtifactFromTemplateInput {
  readonly templateId: string;
  readonly artifactType?: OpenArtifactType | undefined;
  readonly title?: string | undefined;
  readonly threadId?: string | undefined;
  readonly workspace?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly prompt?: string | undefined;
}

export interface CreateArtifactFromTemplateResult {
  readonly artifact: ArtifactRecord;
  readonly viewUrl: string | null;
  readonly prompt: string;
}

export interface ExportArtifactsToDirectoryInput {
  readonly targetDir: string;
  readonly artifactIds?: readonly string[] | undefined;
  readonly platform?: string | undefined;
  readonly realpathSync?: RealpathSyncFn | undefined;
}

export interface ImportArtifactsFromDirectoryInput {
  readonly sourceDir: string;
  readonly threadId?: string | undefined;
  readonly workspace?: string | undefined;
  readonly projectId?: string | null | undefined;
  readonly platform?: string | undefined;
  readonly realpathSync?: RealpathSyncFn | undefined;
}

interface ArtifactManifestEntry {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly validationStatus: ArtifactValidationStatus;
  readonly exportedAt: number;
  readonly directory: string;
}

interface ArtifactManifest {
  readonly version: 1;
  readonly kind: "xtwork-artifacts-manifest";
  readonly exportedAt: number;
  readonly artifacts: readonly ArtifactManifestEntry[];
}

const BUILTIN_ARTIFACT_TEMPLATES: ReadonlyArray<ArtifactTemplateSummary> = [
  {
    id: "builtin-docs-report",
    name: "工作报告",
    description: "结构化中文工作报告文档，含背景、进展、风险与下一步计划。Work report document with structured sections.",
    artifactType: "docs",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "汇报",
    defaultTitle: "工作报告",
  },
  {
    id: "builtin-docs-comparison",
    name: "方案对比",
    description: "多方案对比分析文档，含对比表格、取舍分析与推荐结论。Multi-option comparison document.",
    artifactType: "docs",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "分析",
    defaultTitle: "方案对比",
  },
  {
    id: "builtin-slides-deck",
    name: "汇报演示",
    description: "结构化汇报演示文稿，含封面、目录、章节页与总结页。Presentation deck for reviews.",
    artifactType: "slides",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "汇报",
    defaultTitle: "汇报演示",
  },
  {
    id: "builtin-sheets-tracker",
    name: "任务排期表",
    description: "任务拆解与排期表格，含负责人、里程碑与状态列。Task schedule and tracking sheet.",
    artifactType: "sheets",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "协作",
    defaultTitle: "任务排期表",
  },
  {
    id: "builtin-data-dashboard",
    name: "数据看板",
    description: "指标概览数据看板，含关键指标卡、趋势图与明细表。Metrics overview dashboard.",
    artifactType: "data",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "分析",
    defaultTitle: "数据看板",
  },
  {
    id: "builtin-whiteboard-brainstorm",
    name: "头脑风暴白板",
    description: "自由布局头脑风暴白板，含分区、便签与连接线。Brainstorming whiteboard layout.",
    artifactType: "whiteboard",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "协作",
    defaultTitle: "头脑风暴白板",
  },
  {
    id: "builtin-design-canvas",
    name: "界面设计稿",
    description: "界面设计稿画布，含页面结构、组件排布与标注。UI design canvas template.",
    artifactType: "design",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "设计",
    defaultTitle: "界面设计稿",
  },
  {
    id: "builtin-design-system-starter",
    name: "设计系统起步",
    description: "设计系统骨架，含色板、字阶、间距与基础组件规范。Design system starter kit.",
    artifactType: "design-system",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "设计",
    defaultTitle: "设计系统",
  },
  {
    id: "builtin-page-interactive",
    name: "交互页面",
    description: "可交互单页原型，含导航、内容区与交互控件。Interactive single-page prototype.",
    artifactType: "page",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "原型",
    defaultTitle: "交互页面",
  },
  {
    id: "builtin-motion-intro",
    name: "动效视频",
    description: "短动效视频模板，含片头、转场与结尾节奏结构。Motion video starter template.",
    artifactType: "motion",
    installed: false,
    builtin: true,
    source: "builtin",
    category: "原型",
    defaultTitle: "动效视频",
  },
];

export function listBuiltinArtifactTemplates(): ReadonlyArray<ArtifactTemplateSummary> {
  return BUILTIN_ARTIFACT_TEMPLATES;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeNonEmpty(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeInstalledTemplate(raw: Record<string, unknown>): ArtifactTemplateSummary | null {
  const id = normalizeNonEmpty(raw.id) ?? normalizeNonEmpty(raw.templateId);
  if (id === undefined) return null;
  const typeCandidate = raw.artifactType ?? raw.type;
  if (!isOpenArtifactType(typeCandidate)) return null;
  const name = normalizeNonEmpty(raw.name) ?? normalizeNonEmpty(raw.title) ?? id;
  const description = normalizeNonEmpty(raw.description) ?? "";
  return {
    id,
    name,
    description,
    artifactType: typeCandidate,
    installed: true,
    builtin: false,
    source: "installed",
    ...(normalizeNonEmpty(raw.category) !== undefined ? { category: normalizeNonEmpty(raw.category) ?? null } : {}),
    ...(normalizeNonEmpty(raw.previewUrl) !== undefined ? { previewUrl: normalizeNonEmpty(raw.previewUrl) ?? null } : {}),
    ...(normalizeNonEmpty(raw.defaultTitle) !== undefined ? { defaultTitle: normalizeNonEmpty(raw.defaultTitle) ?? null } : {}),
    ...(normalizeNonEmpty(raw.version) !== undefined ? { version: normalizeNonEmpty(raw.version) ?? null } : {}),
  };
}

function templateMatchesFilter(
  template: ArtifactTemplateSummary,
  filter?: ArtifactTemplateFilter,
): boolean {
  if (filter?.artifactType !== undefined && template.artifactType !== filter.artifactType) {
    return false;
  }
  const query = normalizeNonEmpty(filter?.q)?.toLowerCase();
  if (query === undefined) return true;
  const haystack = [template.id, template.name, template.description, template.category ?? ""]
    .join("\n")
    .toLowerCase();
  return haystack.includes(query);
}

function mergeTemplates(
  builtin: ReadonlyArray<ArtifactTemplateSummary>,
  installed: ReadonlyArray<ArtifactTemplateSummary>,
): ReadonlyArray<ArtifactTemplateSummary> {
  const seen = new Set<string>();
  const merged: ArtifactTemplateSummary[] = [];
  for (const template of [...builtin, ...installed]) {
    if (seen.has(template.id)) continue;
    seen.add(template.id);
    merged.push(template);
  }
  return merged;
}

export const listArtifactTemplates = Effect.fnUntraced(function* (
  service: ArtifactsLibraryServiceLike,
  filter?: ArtifactTemplateFilter,
) {
  const installed: ArtifactTemplateSummary[] = [];
  if (typeof service.listInstalledTemplates === "function") {
    const rawInstalled = yield* service.listInstalledTemplates().pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<Record<string, unknown>>),
    );
    for (const entry of rawInstalled) {
      if (!isRecord(entry)) continue;
      const normalized = normalizeInstalledTemplate(entry);
      if (normalized !== null) installed.push(normalized);
    }
  }
  const merged = mergeTemplates(BUILTIN_ARTIFACT_TEMPLATES, installed);
  return merged.filter((template) => templateMatchesFilter(template, filter));
});

function extractArtifactIdentityFromToolResult(
  result: {
    readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string | undefined }>;
    readonly structuredContent?: Record<string, unknown> | undefined;
  },
): { readonly artifactId: string; readonly artifactUrl: string } | undefined {
  const candidates: unknown[] = [];
  if (isRecord(result.structuredContent)) {
    candidates.push(result.structuredContent);
    if (isRecord(result.structuredContent.artifact)) {
      candidates.push(result.structuredContent.artifact);
    }
  }
  for (const part of result.content) {
    if (typeof part.text !== "string") continue;
    const urlMatch = /open-artifacts:\/\/artifact\/[A-Za-z0-9_-]+/u.exec(part.text);
    if (urlMatch && isValidArtifactUrl(urlMatch[0])) {
      const id = urlMatch[0].slice("open-artifacts://artifact/".length);
      return { artifactId: id, artifactUrl: urlMatch[0] };
    }
    try {
      const parsed: unknown = JSON.parse(part.text);
      if (isRecord(parsed)) {
        candidates.push(parsed);
        if (isRecord(parsed.artifact)) candidates.push(parsed.artifact);
      }
    } catch {
      continue;
    }
  }
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    const url = normalizeNonEmpty(candidate.url) ?? normalizeNonEmpty(candidate.artifactUrl);
    if (url !== undefined && isValidArtifactUrl(url)) {
      return { artifactId: url.slice("open-artifacts://artifact/".length), artifactUrl: url };
    }
  }
  return undefined;
}

function resolveArtifactFolderHint(
  service: ArtifactsLibraryServiceLike,
  input: {
    readonly workspace?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly platform?: string | undefined;
    readonly realpathSync?: RealpathSyncFn | undefined;
  },
): string | undefined {
  try {
    const resolution = resolveArtifactStorageRoot({
      platform: input.platform ?? process.platform,
      config: service.getConfigSync(),
      projectId: input.projectId ?? null,
      workspaceRoot: input.workspace ?? null,
      scratchCwd: null,
      documentsDir: null,
      dataDir: nodePath.dirname(service.getPrivateHomeDir()),
      realpathSync: input.realpathSync,
    });
    return normalizeNonEmpty(resolution.effectiveRoot);
  } catch {
    return undefined;
  }
}

export const createArtifactFromTemplate = Effect.fnUntraced(function* (
  service: ArtifactsLibraryServiceLike,
  input: CreateArtifactFromTemplateInput,
) {
  const templateId = normalizeNonEmpty(input.templateId);
  if (templateId === undefined) {
    return yield* new ArtifactsServiceError({
      status: 400,
      message: "缺少模板 ID。",
      code: "ARTIFACTS_TEMPLATE_INVALID",
    });
  }
  if (input.workspace !== undefined && !isValidWorkspaceRootPath(input.workspace)) {
    return yield* new ArtifactsServiceError({
      status: 400,
      message: "无效的 workspace 路径。",
      code: "ARTIFACTS_INVALID_WORKSPACE",
    });
  }
  const templates = yield* listArtifactTemplates(service);
  const template = templates.find((entry) => entry.id === templateId);
  if (template === undefined) {
    return yield* new ArtifactsServiceError({
      status: 404,
      message: "找不到指定的产物模板。",
      code: "ARTIFACTS_TEMPLATE_NOT_FOUND",
    });
  }
  const artifactType = input.artifactType ?? template.artifactType;
  if (!isOpenArtifactType(artifactType)) {
    return yield* new ArtifactsServiceError({
      status: 400,
      message: "未知的产物类型。",
      code: "ARTIFACTS_INVALID_TYPE",
    });
  }
  const title = normalizeNonEmpty(input.title) ?? template.defaultTitle ?? template.name;
  const threadId = normalizeNonEmpty(input.threadId) ?? ARTIFACTS_LIBRARY_IMPORT_THREAD_ID;
  const folder = resolveArtifactFolderHint(service, {
    workspace: input.workspace,
    projectId: input.projectId ?? null,
  });
  const nowMs = Date.now();

  if (typeof service.createFromTemplate === "function") {
    const created = yield* service.createFromTemplate({
      template: templateId,
      title,
      ...(folder !== undefined ? { folder } : {}),
      language: LIBRARY_TEMPLATE_LANGUAGE,
    }).pipe(Effect.option);
    if (created._tag === "Some" && !isValidArtifactUrl(created.value.url)) {
      return yield* new ArtifactsServiceError({
        status: 502,
        message: "从模板创建产物失败：产物链接无效。",
        code: "ARTIFACTS_TEMPLATE_CREATE_FAILED",
      });
    }
    if (created._tag === "Some" && isValidArtifactUrl(created.value.url)) {
      const record: ArtifactRecord = {
        artifactId: created.value.id,
        artifactUrl: created.value.url,
        artifactType,
        title: normalizeNonEmpty(created.value.title) ?? title,
        rootPath: folder ?? "",
        workspaceRoot: input.workspace ?? "",
        projectId: input.projectId ?? null,
        threadId,
        sourceMode: "native_tool",
        validationStatus: "pending",
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      yield* service.recordArtifact(record).pipe(Effect.ignore);
      return {
        artifact: record,
        viewUrl: normalizeNonEmpty(created.value.viewUrl) ?? null,
        prompt:
          normalizeNonEmpty(input.prompt) ??
          normalizeNonEmpty(created.value.prompt) ??
          `请基于模板「${template.name}」继续完善产物 ${created.value.url}`,
      } satisfies CreateArtifactFromTemplateResult;
    }
  }

  const publishArgs: Record<string, unknown> = {
    action: "publish",
    type_url: `open-artifacts://type/${artifactType}`,
    title,
  };
  if (folder !== undefined) publishArgs.folder = folder;
  const result = yield* service.callTool("Artifact", publishArgs, {
    threadId,
    workspace: input.workspace ?? "",
    ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
  });
  if (result.isError === true) {
    return yield* new ArtifactsServiceError({
      status: 502,
      message: "从模板创建产物失败。",
      code: "ARTIFACTS_TEMPLATE_CREATE_FAILED",
    });
  }
  const identity = extractArtifactIdentityFromToolResult(result);
  if (identity === undefined) {
    return yield* new ArtifactsServiceError({
      status: 502,
      message: "从模板创建产物失败：缺少产物标识。",
      code: "ARTIFACTS_TEMPLATE_CREATE_FAILED",
    });
  }
  const existing = yield* service.getArtifact(identity.artifactId);
  if (existing !== undefined) {
    const viewUrl = yield* service.getViewUrl(identity.artifactId).pipe(
      Effect.orElseSucceed(() => null),
    );
    return {
      artifact: existing,
      viewUrl,
      prompt:
        normalizeNonEmpty(input.prompt) ??
        `请基于模板「${template.name}」继续完善产物 ${identity.artifactUrl}`,
    } satisfies CreateArtifactFromTemplateResult;
  }
  const record: ArtifactRecord = {
    artifactId: identity.artifactId,
    artifactUrl: identity.artifactUrl,
    artifactType,
    title,
    rootPath: folder ?? "",
    workspaceRoot: input.workspace ?? "",
    projectId: input.projectId ?? null,
    threadId,
    sourceMode: "native_tool",
    validationStatus: "pending",
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  yield* service.recordArtifact(record).pipe(Effect.ignore);
  const viewUrl = yield* service.getViewUrl(identity.artifactId).pipe(
    Effect.orElseSucceed(() => null),
  );
  return {
    artifact: record,
    viewUrl,
    prompt:
      normalizeNonEmpty(input.prompt) ??
      `请基于模板「${template.name}」继续完善产物 ${identity.artifactUrl}`,
  } satisfies CreateArtifactFromTemplateResult;
});

function defaultRealpathSync(target: string): string {
  return fs.realpathSync(target);
}

function resolveRealpathBestEffort(target: string, realpathSync: RealpathSyncFn): string {
  let current = target;
  const missing: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const resolved = realpathSync(current);
      return missing.length === 0 ? resolved : nodePath.join(resolved, ...missing.reverse());
    } catch {
      const parent = nodePath.dirname(current);
      if (parent === current) return target;
      missing.push(nodePath.basename(current));
      current = parent;
    }
  }
  return target;
}

function isPathInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const relative = nodePath.relative(rootRealPath, candidateRealPath);
  if (relative === "") return true;
  if (relative === ".." || relative.startsWith(`..${nodePath.sep}`)) return false;
  if (nodePath.isAbsolute(relative)) return false;
  return true;
}

function sanitizeArtifactDirName(title: string, artifactId: string): string {
  const slug = buildScratchThreadSlug(title) || "artifact";
  const idPart = artifactId.replace(/[^A-Za-z0-9_-]+/gu, "").slice(0, 48) || "artifact";
  const combined = `${slug}-${idPart}`;
  return combined.slice(0, 120);
}

interface TreeScanResult {
  readonly hasEscapingSymlink: boolean;
}

function scanTreeForEscapingSymlinks(
  rootRealPath: string,
  realpathSync: RealpathSyncFn,
): TreeScanResult {
  const walk = (dir: string, depth: number): boolean => {
    if (depth > MAX_COPY_DEPTH) return false;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const entry of entries) {
      const entryPath = nodePath.join(dir, entry.name);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(entryPath);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) {
        let linkTarget: string;
        try {
          linkTarget = fs.readlinkSync(entryPath);
        } catch {
          return true;
        }
        const absoluteTarget = nodePath.isAbsolute(linkTarget)
          ? linkTarget
          : nodePath.resolve(dir, linkTarget);
        const targetReal = resolveRealpathBestEffort(absoluteTarget, realpathSync);
        if (!isPathInsideRoot(rootRealPath, targetReal)) {
          return true;
        }
        continue;
      }
      if (stat.isDirectory()) {
        if (walk(entryPath, depth + 1)) return true;
      }
    }
    return false;
  };
  return { hasEscapingSymlink: walk(rootRealPath, 0) };
}

function copyTreeSkippingSymlinks(
  sourceDir: string,
  destinationDir: string,
  rootRealPath: string,
  realpathSync: RealpathSyncFn,
  depth: number,
): { readonly copiedFiles: number; readonly symlinkEscape: boolean } {
  if (depth > MAX_COPY_DEPTH) return { copiedFiles: 0, symlinkEscape: false };
  let copiedFiles = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return { copiedFiles: 0, symlinkEscape: false };
  }
  for (const entry of entries) {
    const entryPath = nodePath.join(sourceDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(entryPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      let linkTarget: string;
      try {
        linkTarget = fs.readlinkSync(entryPath);
      } catch {
        return { copiedFiles, symlinkEscape: true };
      }
      const absoluteTarget = nodePath.isAbsolute(linkTarget)
        ? linkTarget
        : nodePath.resolve(sourceDir, linkTarget);
      const targetReal = resolveRealpathBestEffort(absoluteTarget, realpathSync);
      if (!isPathInsideRoot(rootRealPath, targetReal)) {
        return { copiedFiles, symlinkEscape: true };
      }
      continue;
    }
    const destinationPath = nodePath.join(destinationDir, entry.name);
    if (stat.isDirectory()) {
      fs.mkdirSync(destinationPath, { recursive: true });
      const nested = copyTreeSkippingSymlinks(
        entryPath,
        destinationPath,
        rootRealPath,
        realpathSync,
        depth + 1,
      );
      copiedFiles += nested.copiedFiles;
      if (nested.symlinkEscape) {
        return { copiedFiles, symlinkEscape: true };
      }
      continue;
    }
    if (stat.isFile()) {
      fs.copyFileSync(entryPath, destinationPath);
      copiedFiles += 1;
    }
  }
  return { copiedFiles, symlinkEscape: false };
}

function removeDirectoryBestEffort(target: string): void {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    void 0;
  }
}

function isValidationStatusValue(value: unknown): value is ArtifactValidationStatus {
  return (
    value === "pending" ||
    value === "passed" ||
    value === "warning" ||
    value === "failed" ||
    value === "not_applicable"
  );
}

function writeArtifactEntryMetadata(
  destinationDir: string,
  artifact: ArtifactRecord,
  exportedAt: number,
): void {
  const metadata = {
    artifactId: artifact.artifactId,
    artifactUrl: artifact.artifactUrl,
    artifactType: artifact.artifactType,
    title: artifact.title,
    validationStatus: artifact.validationStatus,
    exportedAt,
  };
  fs.writeFileSync(
    nodePath.join(destinationDir, ARTIFACT_ENTRY_METADATA_FILE_NAME),
    JSON.stringify(metadata, null, 2),
  );
}

export const exportArtifactsToDirectory = Effect.fnUntraced(function* (
  service: ArtifactsLibraryServiceLike,
  input: ExportArtifactsToDirectoryInput,
) {
  const realpathSync = input.realpathSync ?? defaultRealpathSync;
  const validatedTarget = validateArtifactStorageRootPath(input.targetDir, {
    platform: input.platform ?? process.platform,
    realpathSync,
  });
  if (validatedTarget === null) {
    return yield* new ArtifactsServiceError({
      status: 400,
      message: "导出目录无效：必须是绝对路径，不能包含 .. 穿越、空字节、UNC 路径，且不能指向系统目录或磁盘根目录。",
      code: "ARTIFACTS_INVALID_PATH",
    });
  }
  const targetReal = yield* Effect.try({
    try: () => {
      fs.mkdirSync(validatedTarget, { recursive: true });
      return realpathSync(validatedTarget);
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 500,
        message: "无法创建或解析导出目录。",
        code: "ARTIFACTS_EXPORT_FAILED",
      }),
  });
  const all = yield* service.listArtifacts({});
  const requestedIds = input.artifactIds !== undefined ? new Set(input.artifactIds) : null;
  const selected = requestedIds === null ? all : all.filter((entry) => requestedIds.has(entry.artifactId));
  const missingIds =
    requestedIds === null
      ? []
      : [...requestedIds].filter((id) => !all.some((entry) => entry.artifactId === id));

  const exportedIds: string[] = [];
  const skipped: string[] = [...missingIds];
  const manifestEntries: ArtifactManifestEntry[] = [];
  const exportedAt = Date.now();

  for (const artifact of selected) {
    const dirName = sanitizeArtifactDirName(artifact.title, artifact.artifactId);
    const destinationDir = nodePath.join(targetReal, dirName);
    const rootPath = normalizeNonEmpty(artifact.rootPath);
    let copyFailed = false;
    let skipArtifact = false;

    if (rootPath !== undefined) {
      let rootStat: fs.Stats | null = null;
      try {
        rootStat = fs.lstatSync(rootPath);
      } catch {
        rootStat = null;
      }
      if (rootStat !== null && rootStat.isSymbolicLink()) {
        skipArtifact = true;
      } else if (rootStat !== null && rootStat.isDirectory()) {
        const rootReal = resolveRealpathBestEffort(rootPath, realpathSync);
        try {
          fs.mkdirSync(destinationDir, { recursive: true });
          const copied = copyTreeSkippingSymlinks(rootReal, destinationDir, rootReal, realpathSync, 0);
          if (copied.symlinkEscape) {
            skipArtifact = true;
            removeDirectoryBestEffort(destinationDir);
          } else {
            writeArtifactEntryMetadata(destinationDir, artifact, exportedAt);
          }
        } catch {
          copyFailed = true;
          removeDirectoryBestEffort(destinationDir);
        }
      } else if (rootStat !== null && rootStat.isFile()) {
        try {
          fs.mkdirSync(destinationDir, { recursive: true });
          fs.copyFileSync(rootPath, nodePath.join(destinationDir, nodePath.basename(rootPath)));
          writeArtifactEntryMetadata(destinationDir, artifact, exportedAt);
        } catch {
          copyFailed = true;
          removeDirectoryBestEffort(destinationDir);
        }
      } else {
        try {
          fs.mkdirSync(destinationDir, { recursive: true });
          writeArtifactEntryMetadata(destinationDir, artifact, exportedAt);
          fs.writeFileSync(
            nodePath.join(destinationDir, "artifact-snapshot.json"),
            JSON.stringify(
              {
                artifactId: artifact.artifactId,
                artifactUrl: artifact.artifactUrl,
                artifactType: artifact.artifactType,
                title: artifact.title,
                validationStatus: artifact.validationStatus,
                validationSummary: artifact.validationSummary ?? null,
                updatedAt: artifact.updatedAt,
                note: "artifact root path is virtual or unavailable; metadata snapshot only",
              },
              null,
              2,
            ),
          );
        } catch {
          copyFailed = true;
          removeDirectoryBestEffort(destinationDir);
        }
      }
    } else {
      try {
        fs.mkdirSync(destinationDir, { recursive: true });
        writeArtifactEntryMetadata(destinationDir, artifact, exportedAt);
      } catch {
        copyFailed = true;
        removeDirectoryBestEffort(destinationDir);
      }
    }

    if (skipArtifact) {
      skipped.push(artifact.artifactId);
      continue;
    }
    if (copyFailed) {
      skipped.push(artifact.artifactId);
      continue;
    }
    exportedIds.push(artifact.artifactId);
    manifestEntries.push({
      artifactId: artifact.artifactId,
      artifactUrl: artifact.artifactUrl,
      artifactType: artifact.artifactType,
      title: artifact.title,
      validationStatus: artifact.validationStatus,
      exportedAt,
      directory: dirName,
    });
  }

  const manifest: ArtifactManifest = {
    version: 1,
    kind: "xtwork-artifacts-manifest",
    exportedAt,
    artifacts: manifestEntries,
  };
  yield* Effect.try({
    try: () => {
      fs.writeFileSync(
        nodePath.join(targetReal, ARTIFACTS_MANIFEST_FILE_NAME),
        JSON.stringify(manifest, null, 2),
      );
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 500,
        message: "写入导出清单失败。",
        code: "ARTIFACTS_EXPORT_FAILED",
      }),
  });

  return {
    ok: true,
    direction: "export",
    targetDir: targetReal,
    count: exportedIds.length,
    artifactIds: exportedIds,
    ...(skipped.length > 0 ? { skipped } : {}),
  } satisfies ArtifactTransferResult;
});

const TYPE_MARKERS: ReadonlyArray<{
  readonly artifactType: OpenArtifactType;
  readonly markers: readonly string[];
}> = [
  { artifactType: "docs", markers: ["doc/doc.json"] },
  { artifactType: "slides", markers: ["project/deck.json"] },
  { artifactType: "sheets", markers: ["sheet/sheet.json"] },
  { artifactType: "data", markers: ["db/dash/meta.json"] },
  { artifactType: "whiteboard", markers: ["db/board/meta.json"] },
  { artifactType: "design", markers: ["project/canvas.json"] },
  { artifactType: "design-system", markers: ["project/design-system.json"] },
  { artifactType: "motion", markers: ["db/film/meta.json"] },
  { artifactType: "page", markers: ["index.html"] },
];

interface ScannedArtifactDir {
  readonly dirName: string;
  readonly absolutePath: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly artifactId: string | null;
  readonly artifactUrl: string | null;
  readonly validationStatus: ArtifactValidationStatus;
}

function readArtifactEntryMetadata(entryDir: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(nodePath.join(entryDir, ARTIFACT_ENTRY_METADATA_FILE_NAME), "utf8");
    if (raw.length > MAX_MANIFEST_BYTES) return null;
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function detectArtifactTypeForDir(entryDir: string, hasPageIndex: boolean): OpenArtifactType | null {
  for (const typeMarker of TYPE_MARKERS) {
    if (typeMarker.artifactType === "page") {
      if (!hasPageIndex) continue;
    }
    for (const marker of typeMarker.markers) {
      try {
        const stat = fs.lstatSync(nodePath.join(entryDir, ...marker.split("/")));
        if (stat.isFile()) return typeMarker.artifactType;
      } catch {
        continue;
      }
    }
  }
  return null;
}

function scanSourceDirectoryForArtifacts(
  sourceReal: string,
  realpathSync: RealpathSyncFn,
): Effect.Effect<ReadonlyArray<ScannedArtifactDir>, ArtifactsServiceError> {
  return Effect.try({
    try: () => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(sourceReal, { withFileTypes: true });
      } catch {
        return [] as ReadonlyArray<ScannedArtifactDir>;
      }
      const scanned: ScannedArtifactDir[] = [];
      for (const entry of entries) {
        const entryPath = nodePath.join(sourceReal, entry.name);
        let stat: fs.Stats;
        try {
          stat = fs.lstatSync(entryPath);
        } catch {
          continue;
        }
        if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
        const metadata = readArtifactEntryMetadata(entryPath);
        const metadataType =
          metadata !== null && isOpenArtifactType(metadata.artifactType)
            ? metadata.artifactType
            : null;
        let hasPageIndex = false;
        try {
          hasPageIndex = fs.lstatSync(nodePath.join(entryPath, "index.html")).isFile();
        } catch {
          hasPageIndex = false;
        }
        const detectedType =
          metadataType ?? detectArtifactTypeForDir(entryPath, hasPageIndex && metadata !== null);
        if (detectedType === null) continue;
        const titleFromMetadata =
          metadata !== null ? normalizeNonEmpty(metadata.title) : undefined;
        const idFromMetadata =
          metadata !== null &&
          typeof metadata.artifactId === "string" &&
          /^[A-Za-z0-9_-]+$/u.test(metadata.artifactId)
            ? metadata.artifactId
            : null;
        const urlFromMetadata =
          metadata !== null &&
          typeof metadata.artifactUrl === "string" &&
          isValidArtifactUrl(metadata.artifactUrl)
            ? metadata.artifactUrl
            : null;
        const statusFromMetadata =
          metadata !== null && isValidationStatusValue(metadata.validationStatus)
            ? metadata.validationStatus
            : null;
        const entryReal = resolveRealpathBestEffort(entryPath, realpathSync);
        if (!isPathInsideRoot(sourceReal, entryReal)) continue;
        scanned.push({
          dirName: entry.name,
          absolutePath: entryPath,
          artifactType: detectedType,
          title: titleFromMetadata ?? entry.name,
          artifactId: idFromMetadata,
          artifactUrl: urlFromMetadata,
          validationStatus: statusFromMetadata ?? "not_applicable",
        });
      }
      return scanned;
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 500,
        message: "读取导入目录失败。",
        code: "ARTIFACTS_IMPORT_FAILED",
      }),
  });
}

function parseManifestEntries(
  sourceReal: string,
): Effect.Effect<ReadonlyArray<ArtifactManifestEntry> | null, ArtifactsServiceError> {
  return Effect.try({
    try: () => {
      const manifestPath = nodePath.join(sourceReal, ARTIFACTS_MANIFEST_FILE_NAME);
      let raw: string;
      try {
        raw = fs.readFileSync(manifestPath, "utf8");
      } catch {
        return null;
      }
      if (raw.length > MAX_MANIFEST_BYTES) return null;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed) || !Array.isArray(parsed.artifacts)) return null;
      const entries: ArtifactManifestEntry[] = [];
      for (const item of parsed.artifacts) {
        if (!isRecord(item)) continue;
        if (typeof item.artifactId !== "string" || !/^[A-Za-z0-9_-]+$/u.test(item.artifactId)) continue;
        if (typeof item.artifactUrl !== "string" || !isValidArtifactUrl(item.artifactUrl)) continue;
        if (!isOpenArtifactType(item.artifactType)) continue;
        if (typeof item.title !== "string" || item.title.trim() === "") continue;
        if (typeof item.directory !== "string") continue;
        if (item.directory.includes("..") || item.directory.includes("/") || item.directory.includes("\\")) {
          continue;
        }
        entries.push({
          artifactId: item.artifactId,
          artifactUrl: item.artifactUrl,
          artifactType: item.artifactType,
          title: item.title,
          validationStatus: isValidationStatusValue(item.validationStatus)
            ? item.validationStatus
            : "not_applicable",
          exportedAt: typeof item.exportedAt === "number" ? item.exportedAt : 0,
          directory: item.directory,
        });
      }
      return entries;
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 400,
        message: "导入清单格式无效。",
        code: "ARTIFACTS_INVALID_MANIFEST",
      }),
  });
}

export const importArtifactsFromDirectory = Effect.fnUntraced(function* (
  service: ArtifactsLibraryServiceLike,
  input: ImportArtifactsFromDirectoryInput,
) {
  const realpathSync = input.realpathSync ?? defaultRealpathSync;
  if (input.workspace !== undefined && normalizeNonEmpty(input.workspace) !== undefined) {
    if (!isValidWorkspaceRootPath(input.workspace)) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "无效的 workspace 路径。",
        code: "ARTIFACTS_INVALID_WORKSPACE",
      });
    }
  }
  const validatedSource = validateArtifactStorageRootPath(input.sourceDir, {
    platform: input.platform ?? process.platform,
    realpathSync,
  });
  if (validatedSource === null) {
    return yield* new ArtifactsServiceError({
      status: 400,
      message: "导入目录无效：必须是绝对路径，不能包含 .. 穿越、空字节、UNC 路径，且不能指向系统目录或磁盘根目录。",
      code: "ARTIFACTS_INVALID_PATH",
    });
  }
  const sourceReal = yield* Effect.try({
    try: () => {
      const stat = fs.lstatSync(validatedSource);
      if (!stat.isDirectory()) throw new Error("not a directory");
      return realpathSync(validatedSource);
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 400,
        message: "导入目录不存在或不是目录。",
        code: "ARTIFACTS_INVALID_PATH",
      }),
  });

  const manifestEntries = yield* parseManifestEntries(sourceReal);
  const scanned = yield* scanSourceDirectoryForArtifacts(sourceReal, realpathSync);

  const candidates: ScannedArtifactDir[] = [];
  const seenDirs = new Set<string>();
  if (manifestEntries !== null) {
    for (const entry of manifestEntries) {
      const absolutePath = nodePath.join(sourceReal, entry.directory);
      const scanMatch = scanned.find((item) => item.dirName === entry.directory);
      seenDirs.add(entry.directory);
      candidates.push({
        dirName: entry.directory,
        absolutePath,
        artifactType: entry.artifactType,
        title: entry.title,
        artifactId: entry.artifactId,
        artifactUrl: entry.artifactUrl,
        validationStatus: scanMatch?.validationStatus ?? entry.validationStatus,
      });
    }
  }
  for (const item of scanned) {
    if (seenDirs.has(item.dirName)) continue;
    candidates.push(item);
  }

  if (candidates.length === 0) {
    return {
      ok: true,
      direction: "import",
      targetDir: sourceReal,
      count: 0,
      artifactIds: [],
      artifacts: [],
    } satisfies ArtifactTransferResult;
  }

  for (const candidate of candidates) {
    let candidateStat: fs.Stats | null = null;
    try {
      candidateStat = fs.lstatSync(candidate.absolutePath);
    } catch {
      candidateStat = null;
    }
    if (candidateStat === null || !candidateStat.isDirectory() || candidateStat.isSymbolicLink()) {
      continue;
    }
    const scan = scanTreeForEscapingSymlinks(candidate.absolutePath, realpathSync);
    if (scan.hasEscapingSymlink) {
      return yield* new ArtifactsServiceError({
        status: 400,
        message: "导入目录包含指向目录外部的符号链接，已拒绝导入。",
        code: "ARTIFACTS_SYMLINK_ESCAPE",
      });
    }
  }

  const resolution = resolveArtifactStorageRoot({
    platform: input.platform ?? process.platform,
    config: service.getConfigSync(),
    projectId: input.projectId ?? null,
    workspaceRoot: normalizeNonEmpty(input.workspace) ?? null,
    scratchCwd: null,
    documentsDir: null,
    dataDir: nodePath.dirname(service.getPrivateHomeDir()),
    realpathSync,
  });
  const importRoot = resolution.effectiveRoot;

  const threadId = normalizeNonEmpty(input.threadId) ?? ARTIFACTS_LIBRARY_IMPORT_THREAD_ID;
  const nowMs = Date.now();
  const importedIds: string[] = [];
  const importedArtifacts: ArtifactRecord[] = [];
  const skipped: string[] = [];

  yield* Effect.try({
    try: () => {
      fs.mkdirSync(importRoot, { recursive: true });
    },
    catch: () =>
      new ArtifactsServiceError({
        status: 500,
        message: "无法创建产物库根目录。",
        code: "ARTIFACTS_IMPORT_FAILED",
      }),
  });

  for (const candidate of candidates) {
    let candidateStat: fs.Stats | null = null;
    try {
      candidateStat = fs.lstatSync(candidate.absolutePath);
    } catch {
      candidateStat = null;
    }
    if (candidateStat === null || !candidateStat.isDirectory() || candidateStat.isSymbolicLink()) {
      skipped.push(candidate.dirName);
      continue;
    }

    const baseId = candidate.artifactId ?? `imp-${candidate.dirName.replace(/[^A-Za-z0-9_-]+/gu, "").slice(0, 32) || "artifact"}`;
    const existing = yield* service.getArtifact(baseId);
    const artifactId =
      existing === undefined ? baseId : `${baseId}-imp${nowMs.toString(36)}${importedIds.length}`;
    const artifactUrl =
      existing === undefined && candidate.artifactUrl !== null
        ? candidate.artifactUrl
        : `open-artifacts://artifact/${artifactId}`;

    const destDirName = sanitizeArtifactDirName(candidate.title, artifactId);
    let destinationDir = nodePath.join(importRoot, destDirName);
    let suffix = 2;
    while (fs.existsSync(destinationDir) && suffix < 32) {
      destinationDir = nodePath.join(importRoot, `${destDirName}-${suffix}`);
      suffix += 1;
    }

    let copyFailed = false;
    try {
      fs.mkdirSync(destinationDir, { recursive: true });
      const copied = copyTreeSkippingSymlinks(
        candidate.absolutePath,
        destinationDir,
        sourceReal,
        realpathSync,
        0,
      );
      if (copied.symlinkEscape) {
        copyFailed = true;
        removeDirectoryBestEffort(destinationDir);
      }
    } catch {
      copyFailed = true;
      removeDirectoryBestEffort(destinationDir);
    }
    if (copyFailed) {
      skipped.push(candidate.dirName);
      continue;
    }

    const record: ArtifactRecord = {
      artifactId,
      artifactUrl,
      artifactType: candidate.artifactType,
      title: candidate.title,
      rootPath: destinationDir,
      workspaceRoot: normalizeNonEmpty(input.workspace) ?? "",
      projectId: input.projectId ?? null,
      threadId,
      sourceMode: "auto_adopted",
      validationStatus: candidate.validationStatus,
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const recorded = yield* service.recordArtifact(record).pipe(
      Effect.orElseSucceed(() => "failed" as const),
    );
    if (recorded === "failed") {
      skipped.push(candidate.dirName);
      removeDirectoryBestEffort(destinationDir);
      continue;
    }
    importedIds.push(artifactId);
    importedArtifacts.push(record);
  }

  return {
    ok: true,
    direction: "import",
    targetDir: sourceReal,
    count: importedIds.length,
    artifactIds: importedIds,
    artifacts: importedArtifacts,
    ...(skipped.length > 0 ? { skipped } : {}),
  } satisfies ArtifactTransferResult;
});

export function artifactTypesCoveredByTemplates(
  templates: ReadonlyArray<ArtifactTemplateSummary>,
): ReadonlyArray<OpenArtifactType> {
  const covered = new Set<OpenArtifactType>();
  for (const template of templates) {
    if (isOpenArtifactType(template.artifactType)) covered.add(template.artifactType);
  }
  return OPEN_ARTIFACTS_BUILTIN_TYPES.filter((type) => covered.has(type));
}
