export const OPEN_ARTIFACTS_BUILTIN_TYPES = [
  "docs",
  "slides",
  "sheets",
  "data",
  "whiteboard",
  "design",
  "design-system",
  "page",
  "motion",
] as const;

export type OpenArtifactType = (typeof OPEN_ARTIFACTS_BUILTIN_TYPES)[number];

export type ArtifactEnforcementMode = "balanced" | "strict";

export type ArtifactSourceMode = "native_tool" | "auto_wrapped" | "auto_adopted";

export type ArtifactValidationStatus =
  | "pending"
  | "passed"
  | "warning"
  | "failed"
  | "not_applicable";

export interface ArtifactRecord {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly rootPath: string;
  readonly workspaceRoot: string;
  readonly projectId?: string | null;
  readonly threadId: string;
  readonly runId?: string | null;
  readonly messageId?: string | null;
  readonly teamChannelId?: string | null;
  readonly teamMessageId?: string | null;
  readonly leaderTaskId?: string | null;
  readonly discussionGroupId?: string | null;
  readonly sourceMode: ArtifactSourceMode;
  readonly validationStatus: ArtifactValidationStatus;
  readonly validationSummary?: string | null;
  readonly viewUrl?: string | null;
  readonly thumbnailUrl?: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface ArtifactStorageConfig {
  readonly customRootDir: string;
  readonly projectOverrides: Readonly<Record<string, string>>;
  readonly enforcementMode: ArtifactEnforcementMode;
  readonly hideHtmlRenderTool: boolean;
}

export interface ArtifactStorageStatus {
  readonly config: ArtifactStorageConfig;
  readonly resolvedDefaultRoot: string;
  readonly effectiveRoot: string;
  readonly platform: string;
  readonly nonCDriveUsed: boolean;
  readonly detectedNonCDrives: readonly string[];
  readonly privateHomeDir: string;
  readonly daemonConnected: boolean;
  readonly builtinTypes: readonly OpenArtifactType[];
}

export type ArtifactEvent =
  | { readonly type: "artifact_upserted"; readonly artifact: ArtifactRecord }
  | { readonly type: "artifact_removed"; readonly artifactId: string; readonly threadId: string }
  | {
      readonly type: "artifact_open_requested";
      readonly threadId: string | null;
      readonly artifactId: string;
      readonly artifactUrl: string;
      readonly viewUrl: string;
      readonly title: string;
      readonly artifactType: OpenArtifactType;
    }
  | { readonly type: "settings_updated"; readonly status: ArtifactStorageStatus };

export interface ArtifactTypeMeta {
  readonly id: OpenArtifactType;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly exportFormats: readonly string[];
  readonly supportsCheck: boolean;
}

export const ARTIFACT_TYPE_META: Readonly<Record<OpenArtifactType, ArtifactTypeMeta>> = {
  docs: {
    id: "docs",
    labelZh: "文档",
    labelEn: "Docs",
    exportFormats: ["markdown", "txt", "docx", "pdf", "html", "zip"],
    supportsCheck: false,
  },
  slides: {
    id: "slides",
    labelZh: "演示文稿",
    labelEn: "Slides",
    exportFormats: ["pdf", "pptx", "html", "png"],
    supportsCheck: true,
  },
  sheets: {
    id: "sheets",
    labelZh: "表格",
    labelEn: "Sheets",
    exportFormats: ["xlsx", "csv", "zip"],
    supportsCheck: false,
  },
  data: {
    id: "data",
    labelZh: "数据看板",
    labelEn: "Data",
    exportFormats: ["pdf", "html", "json", "zip"],
    supportsCheck: false,
  },
  whiteboard: {
    id: "whiteboard",
    labelZh: "白板",
    labelEn: "Whiteboard",
    exportFormats: ["png", "gif", "mp4", "zip"],
    supportsCheck: false,
  },
  design: {
    id: "design",
    labelZh: "设计稿",
    labelEn: "Design",
    exportFormats: ["png", "jpeg", "pdf", "html", "zip"],
    supportsCheck: true,
  },
  "design-system": {
    id: "design-system",
    labelZh: "设计系统",
    labelEn: "Design System",
    exportFormats: ["zip"],
    supportsCheck: true,
  },
  page: {
    id: "page",
    labelZh: "交互页面",
    labelEn: "Page",
    exportFormats: ["html", "zip"],
    supportsCheck: false,
  },
  motion: {
    id: "motion",
    labelZh: "动效视频",
    labelEn: "Motion",
    exportFormats: ["mp4", "gif", "mov", "html", "zip"],
    supportsCheck: false,
  },
};

export const DEFAULT_ARTIFACT_STORAGE_CONFIG: ArtifactStorageConfig = {
  customRootDir: "",
  projectOverrides: {},
  enforcementMode: "balanced",
  hideHtmlRenderTool: true,
};

export const DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS = 1200;
export const STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS = 400;

export const OPEN_ARTIFACTS_TOOL_NAMES = ["Artifact", "ArtifactData", "ArtifactComments"] as const;

export const OPEN_ARTIFACTS_INTERNAL_TOOL_NAMES = [
  "artifact__native_policy",
  "artifact__report_writes",
] as const;

export const MAX_ARTIFACT_REPAIR_TURNS = 1;
export const OPEN_ARTIFACT_URL_PATTERN = /^open-artifacts:\/\/artifact\/([A-Za-z0-9_-]+)$/u;

export function isValidArtifactUrl(value: unknown): value is string {
  return typeof value === "string" && OPEN_ARTIFACT_URL_PATTERN.test(value.trim());
}

export function extractArtifactIdFromUrl(url: string): string | null {
  const match = OPEN_ARTIFACT_URL_PATTERN.exec(url.trim());
  return match?.[1] ?? null;
}

export interface TeamArtifactSummary {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly previewUrl: string;
  readonly exportFormats: readonly string[];
  readonly validationStatus: ArtifactValidationStatus;
  readonly sourceMode?: ArtifactSourceMode;
}

export interface SynthesizeArtifactItem {
  readonly label: string;
  readonly threadId?: string | null;
  readonly model?: string | null;
  readonly text: string;
}

export interface SynthesizeArtifactsRequest {
  readonly threadId: string;
  readonly workspace: string;
  readonly projectId?: string | null;
  readonly title?: string;
  readonly prompt?: string;
  readonly discussionGroupId?: string | null;
  readonly items: readonly SynthesizeArtifactItem[];
}

export interface ArtifactValidationDiagnostic {
  readonly level: "error" | "warning" | "info";
  readonly message: string;
  readonly target?: string;
}

export interface ArtifactValidationReport {
  readonly status: ArtifactValidationStatus;
  readonly checkedAt: number;
  readonly repairAttempt: number;
  readonly maxRepairTurns: number;
  readonly summary: string;
  readonly diagnostics: readonly ArtifactValidationDiagnostic[];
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

export function parseArtifactValidationReport(
  raw: string | null | undefined,
): ArtifactValidationReport | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (!isValidationStatusValue(record.status)) return null;
  if (typeof record.summary !== "string") return null;
  const diagnostics: ArtifactValidationDiagnostic[] = [];
  if (Array.isArray(record.diagnostics)) {
    for (const entry of record.diagnostics) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const diagnostic = entry as Record<string, unknown>;
      const level =
        diagnostic.level === "error" || diagnostic.level === "warning" || diagnostic.level === "info"
          ? diagnostic.level
          : null;
      if (level === null || typeof diagnostic.message !== "string") continue;
      diagnostics.push({
        level,
        message: diagnostic.message,
        ...(typeof diagnostic.target === "string" && diagnostic.target.trim() !== ""
          ? { target: diagnostic.target }
          : {}),
      });
    }
  }
  return {
    status: record.status,
    checkedAt: typeof record.checkedAt === "number" && Number.isFinite(record.checkedAt) ? record.checkedAt : 0,
    repairAttempt:
      typeof record.repairAttempt === "number" && Number.isFinite(record.repairAttempt)
        ? Math.max(0, Math.floor(record.repairAttempt))
        : 0,
    maxRepairTurns:
      typeof record.maxRepairTurns === "number" && Number.isFinite(record.maxRepairTurns)
        ? Math.max(0, Math.floor(record.maxRepairTurns))
        : MAX_ARTIFACT_REPAIR_TURNS,
    summary: record.summary,
    diagnostics,
  };
}

const OPEN_ARTIFACT_TYPE_SET = new Set<string>(OPEN_ARTIFACTS_BUILTIN_TYPES);
const OPEN_ARTIFACTS_TOOL_NAME_SET = new Set<string>(OPEN_ARTIFACTS_TOOL_NAMES);
const INTERNAL_TOOL_PREFIX = "artifact__";
const WINDOWS_DRIVE_ABSOLUTE_PATTERN = /^[a-zA-Z]:[\\/]/u;
const UNC_OR_DEVICE_PATH_PATTERN = /^[\\/]{2}|^\\\?\?[\\/]/u;
const POSIX_SYSTEM_DIRS = ["/system", "/usr", "/bin", "/sbin", "/etc", "/var", "/library"] as const;
const WINDOWS_SYSTEM_DIR_PREFIXES = [
  "c:\\windows",
  "c:\\program files",
  "c:\\program files (x86)",
  "c:\\programdata",
] as const;

export function isOpenArtifactType(value: unknown): value is OpenArtifactType {
  return typeof value === "string" && OPEN_ARTIFACT_TYPE_SET.has(value);
}

export function isArtifactEnforcementMode(value: unknown): value is ArtifactEnforcementMode {
  return value === "balanced" || value === "strict";
}

export function isOpenArtifactsToolName(name: string): boolean {
  if (OPEN_ARTIFACTS_TOOL_NAME_SET.has(name)) return true;
  return name.startsWith(INTERNAL_TOOL_PREFIX);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeArtifactStorageConfig(raw: unknown): ArtifactStorageConfig {
  if (!isRecord(raw)) {
    return DEFAULT_ARTIFACT_STORAGE_CONFIG;
  }
  const customRootDir = typeof raw.customRootDir === "string" ? raw.customRootDir.trim() : "";
  const projectOverrides: Record<string, string> = {};
  if (isRecord(raw.projectOverrides)) {
    for (const [key, value] of Object.entries(raw.projectOverrides)) {
      const normalizedKey = key.trim();
      if (normalizedKey.length === 0) continue;
      if (typeof value !== "string") continue;
      const normalizedValue = value.trim();
      if (normalizedValue.length === 0) continue;
      projectOverrides[normalizedKey] = normalizedValue;
    }
  }
  const enforcementMode: ArtifactEnforcementMode = isArtifactEnforcementMode(raw.enforcementMode)
    ? raw.enforcementMode
    : DEFAULT_ARTIFACT_STORAGE_CONFIG.enforcementMode;
  const hideHtmlRenderTool =
    typeof raw.hideHtmlRenderTool === "boolean"
      ? raw.hideHtmlRenderTool
      : DEFAULT_ARTIFACT_STORAGE_CONFIG.hideHtmlRenderTool;
  return {
    customRootDir,
    projectOverrides,
    enforcementMode,
    hideHtmlRenderTool,
  };
}

function isUncOrDevicePath(value: string): boolean {
  return UNC_OR_DEVICE_PATH_PATTERN.test(value);
}

function isAbsoluteStoragePath(value: string): boolean {
  if (isUncOrDevicePath(value)) return false;
  if (value.startsWith("/")) return true;
  if (WINDOWS_DRIVE_ABSOLUTE_PATTERN.test(value)) return true;
  return false;
}

function normalizeWindowsComparisonPath(value: string): string {
  return value.replace(/\//gu, "\\").replace(/\\+$/u, "").toLowerCase();
}

function normalizePosixComparisonPath(value: string): string {
  return value.replace(/\/{2,}/gu, "/").replace(/\/+$/u, "").toLowerCase();
}

function matchesSystemDir(candidateLower: string, systemDirLower: string): boolean {
  if (candidateLower === systemDirLower) return true;
  return candidateLower.startsWith(`${systemDirLower}/`) ||
    candidateLower.startsWith(`${systemDirLower}\\`);
}

export const ARTIFACT_COLLAB_MODES = ["readonly", "commenter", "editor"] as const;
export type ArtifactCollabMode = (typeof ARTIFACT_COLLAB_MODES)[number];
export const DEFAULT_ARTIFACT_COLLAB_MODE: ArtifactCollabMode = "commenter";
export const ARTIFACT_COLLAB_MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
export const ARTIFACT_COLLAB_UNSUPPORTED_TYPES = ["page"] as const;

export function isArtifactCollabMode(value: unknown): value is ArtifactCollabMode {
  return value === "readonly" || value === "commenter" || value === "editor";
}

export function isArtifactCollabSupportedType(artifactType: OpenArtifactType): boolean {
  return artifactType !== "page";
}

export interface ArtifactTemplateSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly artifactType: OpenArtifactType;
  readonly installed: boolean;
  readonly builtin: boolean;
  readonly source: "builtin" | "installed" | "marketplace";
  readonly category?: string | null;
  readonly previewUrl?: string | null;
  readonly defaultTitle?: string | null;
  readonly version?: string | null;
}

export type ArtifactDoctorCheckStatus = "pass" | "warn" | "fail";

export interface ArtifactDoctorCheck {
  readonly id: string;
  readonly label: string;
  readonly status: ArtifactDoctorCheckStatus;
  readonly detail: string;
  readonly fixHint?: string | null;
}

export interface ArtifactDoctorReport {
  readonly ok: boolean;
  readonly checkedAt: number;
  readonly harness: string;
  readonly daemonConnected: boolean;
  readonly daemonVersion: string | null;
  readonly runtimeDir: string | null;
  readonly bundledTypes: readonly OpenArtifactType[];
  readonly missingTypes: readonly OpenArtifactType[];
  readonly storageRoot: string;
  readonly platform: string;
  readonly nonCDriveUsed: boolean;
  readonly activeSessionsCount: number;
  readonly checks: readonly ArtifactDoctorCheck[];
}

export interface ArtifactCollabSessionInfo {
  readonly artifactId: string;
  readonly artifactUrl: string;
  readonly artifactType: OpenArtifactType;
  readonly title: string;
  readonly channelId: string;
  readonly mode: ArtifactCollabMode;
  readonly role: "owner" | "editor" | "commenter" | "viewer";
  readonly collaborative: boolean;
  readonly transport: "local" | "lan" | "relay";
  readonly bridgeUrl: string | null;
  readonly snapshotUrl: string;
  readonly maxUploadBytes: number;
  readonly pageReadOnlySandbox: boolean;
  readonly reason?: string | null;
}

export interface ArtifactStartSessionRequest {
  readonly artifactId?: string;
  readonly artifactUrl?: string;
  readonly prompt?: string;
  readonly workspace?: string;
  readonly projectId?: string | null;
  readonly model?: string;
  readonly effort?: string;
}

export interface ArtifactStartSessionResponse {
  readonly started: boolean;
  readonly threadId: string | null;
  readonly workspace: string | null;
  readonly artifactId: string;
  readonly artifactUrl: string;
}

export interface ArtifactTransferResult {
  readonly ok: boolean;
  readonly direction: "export" | "import";
  readonly targetDir: string;
  readonly count: number;
  readonly artifactIds: readonly string[];
  readonly artifacts?: readonly ArtifactRecord[];
  readonly skipped?: readonly string[];
}

export function validateClientArtifactStoragePath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.includes("\u0000")) return null;
  if (isUncOrDevicePath(trimmed)) return null;
  const segments = trimmed.split(/[\\/]+/u);
  for (const segment of segments) {
    if (segment === "..") return null;
  }
  if (!isAbsoluteStoragePath(trimmed)) return null;

  const driveMatch = /^([a-zA-Z]):[\\/]/u.exec(trimmed);
  if (driveMatch) {
    const rest = trimmed.slice(driveMatch[0].length);
    if (rest.length === 0) return null;
    const windowsKey = normalizeWindowsComparisonPath(trimmed);
    for (const systemDir of WINDOWS_SYSTEM_DIR_PREFIXES) {
      if (windowsKey === systemDir) return null;
      if (windowsKey.startsWith(`${systemDir}\\`)) return null;
    }
    return trimmed;
  }

  if (trimmed === "/") return null;
  const posixKey = normalizePosixComparisonPath(trimmed);
  for (const systemDir of POSIX_SYSTEM_DIRS) {
    if (matchesSystemDir(posixKey, systemDir)) return null;
  }
  return trimmed;
}
