export const SKILL_SOURCE_IDS = [
  "personal",
  "bundled",
  "workbuddy",
  "claude-code",
  "codex",
  "agents",
  "claude-plugins",
] as const;

export type SkillSourceId = (typeof SKILL_SOURCE_IDS)[number];

export const EXTERNAL_SKILL_FOLDER_KEYS = [
  "workbuddy",
  "claudeCode",
  "codex",
  "agents",
  "claudePlugins",
] as const;

export type ExternalSkillFolderKey = (typeof EXTERNAL_SKILL_FOLDER_KEYS)[number];

export const SKILL_SOURCE_PRECEDENCE: readonly SkillSourceId[] = [
  "personal",
  "bundled",
  "workbuddy",
  "claude-code",
  "codex",
  "agents",
  "claude-plugins",
];

export type ExternalSkillFolderSpec = {
  readonly key: ExternalSkillFolderKey;
  readonly source: SkillSourceId;
  readonly label: string;
  readonly displayPath: string;
  readonly relativePaths: readonly string[];
};

export const EXTERNAL_SKILL_FOLDER_SPECS: readonly ExternalSkillFolderSpec[] = [
  {
    key: "workbuddy",
    source: "workbuddy",
    label: "WorkBuddy / CodeBuddy",
    displayPath: "~/.codebuddy/skills",
    relativePaths: [".codebuddy/skills", ".workbuddy/skills"],
  },
  {
    key: "claudeCode",
    source: "claude-code",
    label: "Claude Code 技能",
    displayPath: "~/.claude/skills",
    relativePaths: [".claude/skills"],
  },
  {
    key: "codex",
    source: "codex",
    label: "Codex CLI",
    displayPath: "~/.codex/skills",
    relativePaths: [".codex/skills"],
  },
  {
    key: "agents",
    source: "agents",
    label: "Agent Skills",
    displayPath: "~/.agents/skills",
    relativePaths: [".agents/skills"],
  },
  {
    key: "claudePlugins",
    source: "claude-plugins",
    label: "应用商店技能",
    displayPath: "~/.claude/plugins",
    relativePaths: [".claude/plugins"],
  },
];

export const SKILL_SOURCE_LABELS: Readonly<Record<SkillSourceId, string>> = {
  personal: "个人技能",
  bundled: "内置技能",
  workbuddy: "WorkBuddy",
  "claude-code": "Claude Code 技能",
  codex: "Codex CLI",
  agents: "Agent Skills",
  "claude-plugins": "应用商店技能",
};

export const DEFAULT_SKILL_EXTRACTION_MIN_TOOL_CALLS = 5;
export const MIN_SKILL_EXTRACTION_TOOL_CALLS = 1;
export const MAX_SKILL_EXTRACTION_TOOL_CALLS = 30;
export const HIGH_ENABLED_SKILLS_WARNING_THRESHOLD = 40;

export type XtworkSkillFoldersConfig = Readonly<Record<ExternalSkillFolderKey, boolean>>;

export type XtworkSkillExtractionConfig = {
  readonly enabled: boolean;
  readonly minToolCalls: number;
  readonly autoSave: boolean;
};

export type XtworkSkillsConfig = {
  readonly version: 1;
  readonly folders: XtworkSkillFoldersConfig;
  readonly disabledSkillIds: readonly string[];
  readonly extraction: XtworkSkillExtractionConfig;
};

export const DEFAULT_XTWORK_SKILLS_CONFIG: XtworkSkillsConfig = {
  version: 1,
  folders: {
    workbuddy: true,
    claudeCode: true,
    codex: true,
    agents: true,
    claudePlugins: true,
  },
  disabledSkillIds: ["bundled:guizang-ppt-skill"],
  extraction: {
    enabled: false,
    minToolCalls: DEFAULT_SKILL_EXTRACTION_MIN_TOOL_CALLS,
    autoSave: false,
  },
};

export type SkillSummary = {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly path: string;
  readonly filePath: string;
  readonly source: SkillSourceId;
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly deletable: boolean;
  readonly updatedAt: string;
  readonly license?: string;
  readonly allowedTools?: readonly string[];
  readonly alwaysInject?: boolean;
};

export type SkillDetail = SkillSummary & {
  readonly content: string;
  readonly fullContent: string;
};

export type SkillFolderStatus = {
  readonly key: ExternalSkillFolderKey;
  readonly source: SkillSourceId;
  readonly label: string;
  readonly displayPath: string;
  readonly enabled: boolean;
  readonly exists: boolean;
  readonly count: number;
};

export type SkillCatalogSkippedCode =
  | "invalid_frontmatter"
  | "read_error"
  | "encoding_error"
  | "symlink_broken"
  | "junction_failed"
  | "security_blocked";

export type SkillCatalogSkippedEntry = {
  readonly path: string;
  readonly source: SkillSourceId;
  readonly code: SkillCatalogSkippedCode;
  readonly reason: string;
};

export type SkillCatalogShadowedEntry = {
  readonly name: string;
  readonly winnerSource: SkillSourceId;
  readonly winnerPath: string;
  readonly shadowedSource: SkillSourceId;
  readonly shadowedPath: string;
};

export type SkillCatalogDiagnostics = {
  readonly skipped: readonly SkillCatalogSkippedEntry[];
  readonly shadowed: readonly SkillCatalogShadowedEntry[];
};

export type SkillFrontmatterRepairCode =
  | "missing_frontmatter"
  | "unterminated_frontmatter"
  | "missing_name"
  | "missing_description"
  | "aliased_title_to_name"
  | "aliased_summary_to_description"
  | "aliased_allowed_tools"
  | "bom_stripped"
  | "crlf_normalized";

export type SkillImportSourceKind = "directory" | "directories" | "archive" | "legacy";

export type SkillImportConflictPolicy = "skip" | "overwrite" | "rename";

export type SkillImportCandidateStatus = "ready" | "needs_repair" | "invalid";

export type SkillImportCandidateAction = "import" | "overwrite" | "rename" | "skip" | "invalid";

export type SkillImportOriginKind =
  | "folder"
  | "archive"
  | "legacy-active"
  | "legacy-inactive"
  | "legacy-default";

export type SkillImportEncoding = "utf-8" | "utf-16le" | "utf-16be" | "gb18030";

export type SkillImportSourceMeta = {
  readonly sourceWorkspaceSlug?: string;
  readonly sourceWorkspaceName?: string;
  readonly importedAt?: string;
  readonly sourceVersion?: string;
  readonly group?: string;
  readonly version?: string;
};

export type SkillImportConflictInfo = {
  readonly skillId: string;
  readonly name: string;
  readonly source: SkillSourceId;
  readonly slug: string;
};

export type SkillImportCandidate = {
  readonly candidateId: string;
  readonly name: string;
  readonly description: string;
  readonly targetSlug: string;
  readonly sourcePath: string;
  readonly sourceDisplayPath: string;
  readonly sourceFileName: string;
  readonly originKind: SkillImportOriginKind;
  readonly workspaceName?: string;
  readonly workspaceSlug?: string;
  readonly originalEnabled?: boolean;
  readonly companionFileCount: number;
  readonly encoding: SkillImportEncoding;
  readonly status: SkillImportCandidateStatus;
  readonly defaultSelected: boolean;
  readonly conflictWith?: SkillImportConflictInfo;
  readonly plannedAction: SkillImportCandidateAction;
  readonly plannedSlug: string;
  readonly repairs: readonly SkillFrontmatterRepairCode[];
  readonly warnings: readonly string[];
  readonly error?: string;
  readonly sourceMeta?: SkillImportSourceMeta;
  readonly contentFingerprint: string;
};

export type SkillImportPreviewSummary = {
  readonly total: number;
  readonly ready: number;
  readonly needsRepair: number;
  readonly invalid: number;
  readonly conflicts: number;
  readonly selectedDefault: number;
};

export type SkillImportPreviewResult = {
  readonly sourceKind: SkillImportSourceKind;
  readonly previewFingerprint: string;
  readonly conflictPolicy: SkillImportConflictPolicy;
  readonly preserveLegacyDisabledState: boolean;
  readonly candidates: readonly SkillImportCandidate[];
  readonly warnings: readonly string[];
  readonly summary: SkillImportPreviewSummary;
};

export type SkillImportItemStatus =
  | "imported"
  | "overwritten"
  | "renamed"
  | "skipped"
  | "failed";

export type SkillImportItemReport = {
  readonly candidateId: string;
  readonly name: string;
  readonly slug?: string;
  readonly skillId?: string;
  readonly sourcePath: string;
  readonly status: SkillImportItemStatus;
  readonly preservedDisabled?: boolean;
  readonly reason?: string;
  readonly warnings: readonly string[];
  readonly sourceMeta?: SkillImportSourceMeta;
};

export type SkillImportReport = {
  readonly previewFingerprint: string;
  readonly conflictPolicy: SkillImportConflictPolicy;
  readonly summary: {
    readonly total: number;
    readonly imported: number;
    readonly overwritten: number;
    readonly renamed: number;
    readonly skipped: number;
    readonly failed: number;
  };
  readonly items: readonly SkillImportItemReport[];
  readonly snapshot?: SkillsCatalogSnapshot;
};

export type SkillsCatalogSnapshot = {
  readonly skills: readonly SkillSummary[];
  readonly countsBySource: Readonly<Record<SkillSourceId, number>>;
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly personalDir: string;
  readonly folders: readonly SkillFolderStatus[];
  readonly config: XtworkSkillsConfig;
  readonly warnings: readonly string[];
  readonly diagnostics?: SkillCatalogDiagnostics;
};

export type SkillSuggestionStatus = "pending" | "created" | "updated" | "dismissed";

export type SkillExtractionSuggestion = {
  readonly id: string;
  readonly threadId: string;
  readonly runId: string;
  readonly status: SkillSuggestionStatus;
  readonly action: "create" | "update";
  readonly skillName: string;
  readonly skillDescription: string;
  readonly reasoning: string;
  readonly content: string;
  readonly targetSkillId?: string;
  readonly targetSkillPath?: string;
  readonly savedPath?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type SkillExtractionStage =
  | "analyzing"
  | "extracting"
  | "saving"
  | "suggested"
  | "done"
  | "skipped"
  | "error";

export type SkillsStreamEvent =
  | {
      readonly type: "skills_changed";
      readonly timestamp: string;
      readonly reason?: string;
    }
  | {
      readonly type: "suggestion_updated";
      readonly timestamp: string;
      readonly suggestion: SkillExtractionSuggestion;
    }
  | {
      readonly type: "extraction_progress";
      readonly timestamp: string;
      readonly threadId: string;
      readonly runId: string;
      readonly stage: SkillExtractionStage;
      readonly message?: string;
      readonly suggestionId?: string;
      readonly skillName?: string;
      readonly savedPath?: string;
    };

export type ParsedSkillFrontmatter =
  | {
      readonly ok: true;
      readonly name: string;
      readonly description: string;
      readonly body: string;
      readonly license?: string;
      readonly allowedTools?: readonly string[];
      readonly alwaysInject?: boolean;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export type LenientParsedSkillFrontmatter =
  | {
      readonly ok: true;
      readonly name: string;
      readonly description: string;
      readonly body: string;
      readonly license?: string;
      readonly allowedTools?: readonly string[];
      readonly alwaysInject?: boolean;
      readonly group?: string;
      readonly version?: string;
      readonly normalizedMarkdown: string;
      readonly repairs: readonly SkillFrontmatterRepairCode[];
      readonly repairMessages: readonly string[];
      readonly needsNormalization: boolean;
    }
  | {
      readonly ok: false;
      readonly code: "invalid_input" | "empty_content" | "binary_content";
      readonly error: string;
    };

export type ParseSkillFrontmatterOptions =
  | { readonly mode?: "strict" }
  | { readonly mode: "lenient"; readonly fallbackName?: string };

export type SkillExtractionTriggerInput = {
  readonly enabled: boolean;
  readonly minToolCalls: number;
  readonly totalToolCalls: number;
  readonly lastAnalyzedToolCallCount: number;
};

const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const WINDOWS_RESERVED_DEVICE_NAME_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const FRONTMATTER_KEY_PATTERN =
  /^(?:"([^"\r\n\\]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))[ \t]*:[ \t]*(.*)$/;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256Utf8Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(totalLen - 8, highBits, false);
  view.setUint32(totalLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}
const BLOCK_SCALAR_HEADER_PATTERN = /^([|>])([+-]?\d*|\d*[+-]?)(?:[ \t]+#.*)?$/;
const LIST_ITEM_PATTERN = /^[ \t]*-[ \t]+(.*)$/;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const clampMinToolCalls = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_SKILL_EXTRACTION_MIN_TOOL_CALLS;
  }
  const rounded = Math.round(value);
  if (rounded < MIN_SKILL_EXTRACTION_TOOL_CALLS) {
    return MIN_SKILL_EXTRACTION_TOOL_CALLS;
  }
  if (rounded > MAX_SKILL_EXTRACTION_TOOL_CALLS) {
    return MAX_SKILL_EXTRACTION_TOOL_CALLS;
  }
  return rounded;
};

export function isSkillSourceId(value: unknown): value is SkillSourceId {
  return (
    typeof value === "string" &&
    (SKILL_SOURCE_IDS as readonly string[]).includes(value)
  );
}

export function isExternalSkillFolderKey(value: unknown): value is ExternalSkillFolderKey {
  return (
    typeof value === "string" &&
    (EXTERNAL_SKILL_FOLDER_KEYS as readonly string[]).includes(value)
  );
}

export function normalizeXtworkSkillsConfig(raw: unknown): XtworkSkillsConfig {
  const record = asRecord(raw);
  const rawFolders = asRecord(record?.folders);
  const folders: Record<ExternalSkillFolderKey, boolean> = {
    workbuddy:
      typeof rawFolders?.workbuddy === "boolean"
        ? rawFolders.workbuddy
        : DEFAULT_XTWORK_SKILLS_CONFIG.folders.workbuddy,
    claudeCode:
      typeof rawFolders?.claudeCode === "boolean"
        ? rawFolders.claudeCode
        : DEFAULT_XTWORK_SKILLS_CONFIG.folders.claudeCode,
    codex:
      typeof rawFolders?.codex === "boolean"
        ? rawFolders.codex
        : DEFAULT_XTWORK_SKILLS_CONFIG.folders.codex,
    agents:
      typeof rawFolders?.agents === "boolean"
        ? rawFolders.agents
        : DEFAULT_XTWORK_SKILLS_CONFIG.folders.agents,
    claudePlugins:
      typeof rawFolders?.claudePlugins === "boolean"
        ? rawFolders.claudePlugins
        : DEFAULT_XTWORK_SKILLS_CONFIG.folders.claudePlugins,
  };

  const rawDisabledSkillIds =
    record === null || record.disabledSkillIds === undefined
      ? DEFAULT_XTWORK_SKILLS_CONFIG.disabledSkillIds
      : record.disabledSkillIds;
  const disabledSkillIds: string[] = [];
  if (Array.isArray(rawDisabledSkillIds)) {
    const seen = new Set<string>();
    for (const entry of rawDisabledSkillIds) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed.length === 0 || seen.has(trimmed)) continue;
      seen.add(trimmed);
      disabledSkillIds.push(trimmed);
    }
  }

  const rawExtraction = asRecord(record?.extraction);
  const extraction: XtworkSkillExtractionConfig = {
    enabled:
      typeof rawExtraction?.enabled === "boolean"
        ? rawExtraction.enabled
        : DEFAULT_XTWORK_SKILLS_CONFIG.extraction.enabled,
    minToolCalls: clampMinToolCalls(rawExtraction?.minToolCalls),
    autoSave:
      typeof rawExtraction?.autoSave === "boolean"
        ? rawExtraction.autoSave
        : DEFAULT_XTWORK_SKILLS_CONFIG.extraction.autoSave,
  };

  return {
    version: 1,
    folders,
    disabledSkillIds,
    extraction,
  };
}

export function isWindowsReservedSkillSegment(raw: string): boolean {
  if (typeof raw !== "string") return true;
  if (raw.length === 0) return true;
  if (/[.\s]$/.test(raw)) return true;
  return WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(raw.trim());
}

export function isValidSkillSlug(slug: string): boolean {
  return (
    typeof slug === "string" &&
    SKILL_SLUG_PATTERN.test(slug) &&
    !slug.includes("--") &&
    !slug.endsWith("-") &&
    !WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(slug)
  );
}

export function normalizeSkillSlug(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
  if (normalized.length === 0 || WINDOWS_RESERVED_DEVICE_NAME_PATTERN.test(normalized)) {
    return "";
  }
  return normalized;
}

export function deriveStableSkillSlug(rawName: string, fallbackSeed?: string): string {
  const trimmed = rawName.trim();
  const normalized = normalizeSkillSlug(trimmed);
  if (isValidSkillSlug(normalized)) {
    return normalized;
  }
  const seed = trimmed.length > 0 ? trimmed : (fallbackSeed?.trim() || "skill");
  return `skill-${sha256Utf8Hex(seed).slice(0, 8)}`;
}

function parseDoubleQuotedScalar(
  raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  if (!raw.startsWith('"')) return { ok: false };
  let out = "";
  for (let index = 1; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch === "\\") {
      if (index + 1 >= raw.length) return { ok: false };
      index += 1;
      const escaped = raw[index];
      if (escaped === "n") out += "\n";
      else if (escaped === "r") out += "\r";
      else if (escaped === "t") out += "\t";
      else if (escaped === "0") out += "\0";
      else out += escaped ?? "";
      continue;
    }
    if (ch === '"') {
      const rest = raw.slice(index + 1).trim();
      if (rest.length === 0 || rest.startsWith("#")) {
        return { ok: true, value: out };
      }
      return { ok: false };
    }
    out += ch;
  }
  return { ok: false };
}

function parseSingleQuotedScalar(
  raw: string,
): { readonly ok: true; readonly value: string } | { readonly ok: false } {
  if (!raw.startsWith("'")) return { ok: false };
  let out = "";
  for (let index = 1; index < raw.length; index += 1) {
    const ch = raw[index];
    if (ch === "'") {
      if (raw[index + 1] === "'") {
        out += "'";
        index += 1;
        continue;
      }
      const rest = raw.slice(index + 1).trim();
      if (rest.length === 0 || rest.startsWith("#")) {
        return { ok: true, value: out };
      }
      return { ok: false };
    }
    out += ch;
  }
  return { ok: false };
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  const doubleQuoted = parseDoubleQuotedScalar(trimmed);
  if (doubleQuoted.ok) return doubleQuoted.value;
  const singleQuoted = parseSingleQuotedScalar(trimmed);
  if (singleQuoted.ok) return singleQuoted.value;
  return trimmed;
}

function countIndent(line: string): number {
  let count = 0;
  while (count < line.length && (line[count] === " " || line[count] === "\t")) {
    count += 1;
  }
  return count;
}

function foldBlockLines(lines: readonly string[]): string {
  let result = "";
  let blankRun = 0;
  let prevMoreIndented = false;

  for (const line of lines) {
    if (line.length === 0) {
      blankRun += 1;
      continue;
    }
    const currentMoreIndented = line[0] === " " || line[0] === "\t";
    if (result.length === 0) {
      result = (blankRun > 0 ? "\n".repeat(blankRun) : "") + line;
    } else if (blankRun > 0) {
      const breaks = currentMoreIndented || prevMoreIndented ? blankRun + 1 : blankRun;
      result += "\n".repeat(breaks) + line;
    } else if (currentMoreIndented || prevMoreIndented) {
      result += `\n${line}`;
    } else {
      result += ` ${line}`;
    }
    blankRun = 0;
    prevMoreIndented = currentMoreIndented;
  }

  return result;
}

function consumeBlockScalar(
  lines: readonly string[],
  startIndex: number,
  style: "|" | ">",
  modifier: string,
): { readonly value: string; readonly nextIndex: number } {
  const chomp = modifier.includes("-")
    ? "strip"
    : modifier.includes("+")
      ? "keep"
      : "clip";
  const digitMatch = /\d+/.exec(modifier);
  const explicitIndent = digitMatch ? Number.parseInt(digitMatch[0], 10) : null;

  let baseIndent: number | null = explicitIndent;
  const collected: string[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (/^[ \t]*$/.test(line)) {
      collected.push("");
      index += 1;
      continue;
    }
    const indent = countIndent(line);
    if (indent === 0) break;
    if (baseIndent === null) {
      baseIndent = indent;
    }
    if (indent < baseIndent) break;
    collected.push(line.slice(baseIndent));
    index += 1;
  }

  let trailingBlanks = 0;
  while (collected.length > 0 && collected[collected.length - 1] === "") {
    collected.pop();
    trailingBlanks += 1;
  }

  let value = style === "|" ? collected.join("\n") : foldBlockLines(collected);
  if (chomp === "keep") {
    if (value.length > 0) {
      value += "\n".repeat(trailingBlanks + 1);
    } else if (trailingBlanks > 0) {
      value = "\n".repeat(trailingBlanks);
    }
  } else if (chomp === "clip" && value.length > 0) {
    value += "\n";
  }

  return { value, nextIndex: index };
}

function splitCommaSeparatedItems(raw: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;

  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index] ?? "";
    if (quote !== null) {
      current += ch;
      if (quote === '"' && ch === "\\" && index + 1 < raw.length) {
        index += 1;
        current += raw[index] ?? "";
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "," && parenDepth === 0) {
      items.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    items.push(current);
  }
  return items;
}

type ParsedFrontmatterField =
  | { readonly kind: "decoded"; readonly value: string }
  | { readonly kind: "raw"; readonly value: string }
  | { readonly kind: "list"; readonly value: readonly string[] };

function parseAllowedToolsValue(field: ParsedFrontmatterField): readonly string[] | undefined {
  const tools: string[] = [];
  const seen = new Set<string>();
  const appendTool = (entry: string) => {
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) return;
    seen.add(trimmed);
    tools.push(trimmed);
  };

  if (field.kind === "list") {
    for (const entry of field.value) {
      appendTool(entry);
    }
    return tools.length > 0 ? tools : undefined;
  }

  const trimmed = field.value.trim();
  if (trimmed.length === 0) return undefined;

  if (field.kind === "raw" && trimmed.startsWith("[") && trimmed.endsWith("]")) {
    for (const entry of splitCommaSeparatedItems(trimmed.slice(1, -1))) {
      appendTool(unquoteYamlScalar(entry));
    }
    return tools.length > 0 ? tools : undefined;
  }

  const parts = splitCommaSeparatedItems(trimmed);
  for (const entry of parts) {
    appendTool(field.kind === "raw" ? unquoteYamlScalar(entry) : entry);
  }
  return tools.length > 0 ? tools : undefined;
}

function parseOptionalBoolean(field: ParsedFrontmatterField | undefined): boolean | undefined {
  if (!field || field.kind === "list") return undefined;
  const cleaned = field.value
    .replace(/[ \t]+#.*$/, "")
    .trim()
    .toLowerCase();
  if (cleaned === "true") return true;
  if (cleaned === "false") return false;
  return undefined;
}

function parseFrontmatterFieldLines(
  frontmatterLines: readonly string[],
): Map<string, ParsedFrontmatterField> {
  const fields = new Map<string, ParsedFrontmatterField>();
  let index = 0;
  while (index < frontmatterLines.length) {
    const line = frontmatterLines[index] ?? "";
    if (/^[ \t]*$/.test(line) || /^[ \t]*#/.test(line)) {
      index += 1;
      continue;
    }

    const keyMatch = FRONTMATTER_KEY_PATTERN.exec(line);
    if (!keyMatch) {
      index += 1;
      continue;
    }

    const key = (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3] ?? "").trim().toLowerCase();
    const rawValue = (keyMatch[4] ?? "").trim();

    const blockMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(rawValue);
    if (blockMatch) {
      const style = blockMatch[1] === "|" ? "|" : ">";
      const modifier = blockMatch[2] ?? "";
      const block = consumeBlockScalar(frontmatterLines, index + 1, style, modifier);
      fields.set(key, { kind: "decoded", value: block.value });
      index = block.nextIndex;
      continue;
    }

    if (rawValue.length === 0 || rawValue.startsWith("#")) {
      const listItems: string[] = [];
      const continuationLines: string[] = [];
      let cursor = index + 1;
      let mode: "unknown" | "list" | "scalar" = "unknown";

      while (cursor < frontmatterLines.length) {
        const nextLine = frontmatterLines[cursor] ?? "";
        if (/^[ \t]*$/.test(nextLine) || /^[ \t]*#/.test(nextLine)) {
          cursor += 1;
          continue;
        }
        const listMatch = LIST_ITEM_PATTERN.exec(nextLine);
        if (listMatch && (mode === "unknown" || mode === "list")) {
          mode = "list";
          listItems.push(unquoteYamlScalar(listMatch[1] ?? ""));
          cursor += 1;
          continue;
        }
        if (countIndent(nextLine) > 0 && (mode === "unknown" || mode === "scalar")) {
          mode = "scalar";
          continuationLines.push(nextLine.trim());
          cursor += 1;
          continue;
        }
        break;
      }

      if (mode === "list") {
        fields.set(key, { kind: "list", value: listItems });
      } else if (mode === "scalar") {
        fields.set(key, { kind: "raw", value: continuationLines.join(" ") });
      } else {
        fields.set(key, { kind: "decoded", value: "" });
      }
      index = cursor;
      continue;
    }

    const doubleQuoted = parseDoubleQuotedScalar(rawValue);
    if (doubleQuoted.ok) {
      fields.set(key, { kind: "decoded", value: doubleQuoted.value });
      index += 1;
      continue;
    }

    const singleQuoted = parseSingleQuotedScalar(rawValue);
    if (singleQuoted.ok) {
      fields.set(key, { kind: "decoded", value: singleQuoted.value });
      index += 1;
      continue;
    }

    if (rawValue.startsWith("[") && rawValue.endsWith("]")) {
      fields.set(key, { kind: "raw", value: rawValue });
      index += 1;
      continue;
    }

    const parts = [rawValue];
    let cursor = index + 1;
    while (cursor < frontmatterLines.length) {
      const nextLine = frontmatterLines[cursor] ?? "";
      if (/^[ \t]*$/.test(nextLine)) break;
      if (countIndent(nextLine) === 0) break;
      if (LIST_ITEM_PATTERN.test(nextLine)) break;
      parts.push(nextLine.trim());
      cursor += 1;
    }
    fields.set(key, { kind: "raw", value: parts.join(" ") });
    index = cursor;
  }
  return fields;
}

function readScalarFromFields(
  fields: ReadonlyMap<string, ParsedFrontmatterField>,
  key: string,
): string {
  const field = fields.get(key);
  if (!field || field.kind === "list") return "";
  return (field.kind === "decoded" ? field.value : unquoteYamlScalar(field.value)).trim();
}

function extractFirstHeading(body: string): string {
  let inFence = false;
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (/^(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^#{1,6}[ \t]+(.+?)[ \t]*#*$/.exec(line);
    if (match && match[1] && match[1].trim().length > 0) {
      return match[1].trim();
    }
  }
  return "";
}

function extractFirstParagraphSummary(body: string, maxLength = 160): string {
  let inFence = false;
  const collected: string[] = [];
  for (const rawLine of body.split("\n")) {
    const line = rawLine.trim();
    if (/^(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      if (collected.length > 0) break;
      continue;
    }
    if (inFence) continue;
    if (line.length === 0) {
      if (collected.length > 0) break;
      continue;
    }
    if (/^#{1,6}[ \t]+/.test(line) || /^[-*_]{3,}$/.test(line)) {
      if (collected.length > 0) break;
      continue;
    }
    const cleaned = line
      .replace(/^[-*+][ \t]+/, "")
      .replace(/^\d+\.[ \t]+/, "")
      .replace(/^>[ \t]*/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/[*_~]+/g, "")
      .trim();
    if (cleaned.length > 0) {
      collected.push(cleaned);
    }
  }
  const joined = collected.join(" ").replace(/\s+/g, " ").trim();
  if (joined.length <= maxLength) return joined;
  return `${joined.slice(0, maxLength - 1).trimEnd()}…`;
}

function formatYamlScalarLine(key: string, value: string): string {
  return `${key}: ${JSON.stringify(value)}`;
}

export function buildNormalizedSkillMarkdown(input: {
  readonly name: string;
  readonly description: string;
  readonly body: string;
  readonly license?: string;
  readonly allowedTools?: readonly string[];
  readonly alwaysInject?: boolean;
  readonly group?: string;
  readonly version?: string;
}): string {
  const headerLines = [
    "---",
    formatYamlScalarLine("name", input.name.trim()),
    formatYamlScalarLine("description", input.description.trim()),
  ];
  if (input.license && input.license.trim().length > 0) {
    headerLines.push(formatYamlScalarLine("license", input.license.trim()));
  }
  if (input.allowedTools && input.allowedTools.length > 0) {
    headerLines.push(
      `allowed-tools: [${input.allowedTools.map((tool) => JSON.stringify(tool)).join(", ")}]`,
    );
  }
  if (input.alwaysInject !== undefined) {
    headerLines.push(`always-inject: ${input.alwaysInject ? "true" : "false"}`);
  }
  if (input.group && input.group.trim().length > 0) {
    headerLines.push(formatYamlScalarLine("group", input.group.trim()));
  }
  if (input.version && input.version.trim().length > 0) {
    headerLines.push(formatYamlScalarLine("version", input.version.trim()));
  }
  headerLines.push("---");
  const trimmedBody = input.body.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return trimmedBody.length > 0
    ? `${headerLines.join("\n")}\n\n${trimmedBody}\n`
    : `${headerLines.join("\n")}\n`;
}

const REPAIR_MESSAGES: Readonly<Record<SkillFrontmatterRepairCode, string>> = {
  missing_frontmatter: "缺少 YAML frontmatter，导入时将自动补全",
  unterminated_frontmatter: "YAML frontmatter 缺少闭合分隔符，导入时将自动规范",
  missing_name: "缺少 name 字段，已根据标题或目录名自动补全",
  missing_description: "缺少 description 字段，已根据正文摘要自动补全",
  aliased_title_to_name: "已将 title 字段映射为 name",
  aliased_summary_to_description: "已将 summary 字段映射为 description",
  aliased_allowed_tools: "已将 allowed_tools 字段规范为 allowed-tools",
  bom_stripped: "已移除 UTF-8 BOM 头",
  crlf_normalized: "已统一换行符为 LF",
};

function parseSkillFrontmatterStrict(markdown: string): ParsedSkillFrontmatter {
  if (typeof markdown !== "string") {
    return { ok: false, error: "Markdown input must be a string" };
  }

  const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
    return { ok: false, error: "Missing YAML frontmatter opening delimiter" };
  }

  let closingLineIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[index] ?? "")) {
      closingLineIndex = index;
      break;
    }
  }

  if (closingLineIndex === -1) {
    return { ok: false, error: "Unterminated YAML frontmatter block" };
  }

  const fields = parseFrontmatterFieldLines(lines.slice(1, closingLineIndex));
  const name = readScalarFromFields(fields, "name");
  if (name.length === 0) {
    return { ok: false, error: "Frontmatter missing required field: name" };
  }

  const description = readScalarFromFields(fields, "description");
  if (description.length === 0) {
    return { ok: false, error: "Frontmatter missing required field: description" };
  }

  const license = readScalarFromFields(fields, "license");
  const allowedToolsRaw = fields.get("allowed-tools");
  const allowedTools =
    allowedToolsRaw !== undefined ? parseAllowedToolsValue(allowedToolsRaw) : undefined;
  const alwaysInject = parseOptionalBoolean(fields.get("always-inject"));
  const rawBody = lines.slice(closingLineIndex + 1).join("\n");
  const body = rawBody.replace(/^(?:[ \t]*\n)+/, "").trimEnd();

  return {
    ok: true,
    name,
    description,
    body,
    ...(license.length > 0 ? { license } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(alwaysInject !== undefined ? { alwaysInject } : {}),
  };
}

export function parseSkillFrontmatterLenient(
  markdown: string,
  fallbackName?: string,
): LenientParsedSkillFrontmatter {
  if (typeof markdown !== "string") {
    return { ok: false, code: "invalid_input", error: "SKILL.md 内容必须为文本。" };
  }
  if (markdown.includes("\0")) {
    return { ok: false, code: "binary_content", error: "SKILL.md 包含二进制空字节，无法解析。" };
  }

  const repairs: SkillFrontmatterRepairCode[] = [];
  const hasBom = markdown.startsWith("\uFEFF");
  const withoutBom = hasBom ? markdown.slice(1) : markdown;
  const hasCr = withoutBom.includes("\r");
  const normalized = withoutBom.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) {
    return { ok: false, code: "empty_content", error: "SKILL.md 内容为空。" };
  }

  if (hasBom) repairs.push("bom_stripped");
  if (hasCr) repairs.push("crlf_normalized");

  const lines = normalized.split("\n");
  let fields = new Map<string, ParsedFrontmatterField>();
  let rawBody = normalized;
  let structuralRepair = false;

  if (/^---[ \t]*$/.test(lines[0] ?? "")) {
    let closingLineIndex = -1;
    for (let index = 1; index < lines.length; index += 1) {
      if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[index] ?? "")) {
        closingLineIndex = index;
        break;
      }
    }
    if (closingLineIndex !== -1) {
      fields = parseFrontmatterFieldLines(lines.slice(1, closingLineIndex));
      rawBody = lines.slice(closingLineIndex + 1).join("\n");
    } else {
      repairs.push("unterminated_frontmatter");
      structuralRepair = true;
      let splitAt = 1;
      while (splitAt < lines.length) {
        const line = lines[splitAt] ?? "";
        if (
          /^[ \t]*$/.test(line) ||
          /^[ \t]*#/.test(line) ||
          FRONTMATTER_KEY_PATTERN.test(line) ||
          LIST_ITEM_PATTERN.test(line) ||
          countIndent(line) > 0
        ) {
          splitAt += 1;
          continue;
        }
        break;
      }
      fields = parseFrontmatterFieldLines(lines.slice(1, splitAt));
      rawBody = lines.slice(splitAt).join("\n");
    }
  } else {
    repairs.push("missing_frontmatter");
    structuralRepair = true;
  }

  const body = rawBody.replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  let name = readScalarFromFields(fields, "name");
  if (name.length === 0) {
    const aliasedTitle = readScalarFromFields(fields, "title");
    if (aliasedTitle.length > 0) {
      name = aliasedTitle;
      repairs.push("aliased_title_to_name");
      structuralRepair = true;
    } else {
      const cleanedFallback = fallbackName?.trim();
      const safeFallback =
        cleanedFallback && cleanedFallback !== "." && cleanedFallback !== ".."
          ? cleanedFallback
          : undefined;
      name = extractFirstHeading(body) || safeFallback || "untitled-skill";
      repairs.push("missing_name");
      structuralRepair = true;
    }
  }

  let description = readScalarFromFields(fields, "description");
  if (description.length === 0) {
    const aliasedSummary = readScalarFromFields(fields, "summary");
    if (aliasedSummary.length > 0) {
      description = aliasedSummary;
      repairs.push("aliased_summary_to_description");
      structuralRepair = true;
    } else {
      description = extractFirstParagraphSummary(body) || name;
      repairs.push("missing_description");
      structuralRepair = true;
    }
  }

  const license = readScalarFromFields(fields, "license");
  const group = readScalarFromFields(fields, "group");
  const version = readScalarFromFields(fields, "version");
  let allowedToolsRaw = fields.get("allowed-tools");
  if (allowedToolsRaw === undefined && fields.has("allowed_tools")) {
    allowedToolsRaw = fields.get("allowed_tools");
    repairs.push("aliased_allowed_tools");
    structuralRepair = true;
  }
  const allowedTools =
    allowedToolsRaw !== undefined ? parseAllowedToolsValue(allowedToolsRaw) : undefined;
  const alwaysInject = parseOptionalBoolean(fields.get("always-inject"));

  const strictCheck = parseSkillFrontmatterStrict(normalized);
  const needsNormalization = structuralRepair || hasBom || hasCr || !strictCheck.ok;
  const normalizedMarkdown =
    structuralRepair || !strictCheck.ok
      ? buildNormalizedSkillMarkdown({
          name,
          description,
          body,
          ...(license.length > 0 ? { license } : {}),
          ...(allowedTools !== undefined ? { allowedTools } : {}),
          ...(alwaysInject !== undefined ? { alwaysInject } : {}),
          ...(group.length > 0 ? { group } : {}),
          ...(version.length > 0 ? { version } : {}),
        })
      : `${normalized.trimEnd()}\n`;

  return {
    ok: true,
    name,
    description,
    body,
    ...(license.length > 0 ? { license } : {}),
    ...(allowedTools !== undefined ? { allowedTools } : {}),
    ...(alwaysInject !== undefined ? { alwaysInject } : {}),
    ...(group.length > 0 ? { group } : {}),
    ...(version.length > 0 ? { version } : {}),
    normalizedMarkdown,
    repairs,
    repairMessages: repairs.map((code) => REPAIR_MESSAGES[code]),
    needsNormalization,
  };
}

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter;
export function parseSkillFrontmatter(
  markdown: string,
  options: { readonly mode?: "strict" },
): ParsedSkillFrontmatter;
export function parseSkillFrontmatter(
  markdown: string,
  options: { readonly mode: "lenient"; readonly fallbackName?: string },
): LenientParsedSkillFrontmatter;
export function parseSkillFrontmatter(
  markdown: string,
  options?: ParseSkillFrontmatterOptions,
): ParsedSkillFrontmatter | LenientParsedSkillFrontmatter {
  if (options?.mode === "lenient") {
    return parseSkillFrontmatterLenient(markdown, options.fallbackName);
  }
  return parseSkillFrontmatterStrict(markdown);
}

export function rewriteSkillFrontmatterName(markdown: string, nextName: string): string | null {
  const trimmedName = nextName.trim();
  if (typeof markdown !== "string" || trimmedName.length === 0) {
    return null;
  }

  const hasBom = markdown.startsWith("\uFEFF");
  const withoutBom = hasBom ? markdown.slice(1) : markdown;
  const lineEnding = withoutBom.includes("\r\n") ? "\r\n" : "\n";
  const normalized = withoutBom.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (!/^---[ \t]*$/.test(lines[0] ?? "")) {
    return null;
  }

  let closingLineIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[index] ?? "")) {
      closingLineIndex = index;
      break;
    }
  }
  if (closingLineIndex === -1) {
    return null;
  }

  const frontmatterLines = lines.slice(1, closingLineIndex);
  const nextFrontmatter: string[] = [];
  let replaced = false;
  let index = 0;

  while (index < frontmatterLines.length) {
    const line = frontmatterLines[index] ?? "";
    const keyMatch = FRONTMATTER_KEY_PATTERN.exec(line);
    if (!keyMatch) {
      nextFrontmatter.push(line);
      index += 1;
      continue;
    }

    const key = (keyMatch[1] ?? keyMatch[2] ?? keyMatch[3] ?? "").trim().toLowerCase();
    const rawValue = (keyMatch[4] ?? "").trim();
    if (key !== "name") {
      nextFrontmatter.push(line);
      index += 1;
      continue;
    }

    let cursor = index + 1;
    const blockMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(rawValue);
    if (blockMatch) {
      const style = blockMatch[1] === "|" ? "|" : ">";
      const modifier = blockMatch[2] ?? "";
      cursor = consumeBlockScalar(frontmatterLines, index + 1, style, modifier).nextIndex;
    } else if (rawValue.length === 0 || rawValue.startsWith("#")) {
      while (cursor < frontmatterLines.length) {
        const nextLine = frontmatterLines[cursor] ?? "";
        if (/^[ \t]*$/.test(nextLine) || /^[ \t]*#/.test(nextLine)) {
          cursor += 1;
          continue;
        }
        if (countIndent(nextLine) > 0 || LIST_ITEM_PATTERN.test(nextLine)) {
          cursor += 1;
          continue;
        }
        break;
      }
    } else if (!parseDoubleQuotedScalar(rawValue).ok && !parseSingleQuotedScalar(rawValue).ok) {
      while (cursor < frontmatterLines.length) {
        const nextLine = frontmatterLines[cursor] ?? "";
        if (/^[ \t]*$/.test(nextLine)) break;
        if (countIndent(nextLine) === 0) break;
        if (LIST_ITEM_PATTERN.test(nextLine)) break;
        cursor += 1;
      }
    }

    if (!replaced) {
      nextFrontmatter.push(`name: ${JSON.stringify(trimmedName)}`);
      replaced = true;
    }
    index = cursor;
  }

  if (!replaced) {
    nextFrontmatter.unshift(`name: ${JSON.stringify(trimmedName)}`);
  }

  const rebuiltLines = [lines[0] ?? "---", ...nextFrontmatter, ...lines.slice(closingLineIndex)];
  const rebuilt = `${hasBom ? "\uFEFF" : ""}${rebuiltLines.join(lineEnding)}`;
  const reparsed = parseSkillFrontmatter(rebuilt);
  if (!reparsed.ok || reparsed.name !== trimmedName) {
    return null;
  }
  return rebuilt;
}

export function shouldTriggerSkillExtraction(input: SkillExtractionTriggerInput): boolean {
  if (!input.enabled) return false;
  if (
    !Number.isFinite(input.minToolCalls) ||
    !Number.isFinite(input.totalToolCalls) ||
    !Number.isFinite(input.lastAnalyzedToolCallCount)
  ) {
    return false;
  }
  const minToolCalls = Math.max(MIN_SKILL_EXTRACTION_TOOL_CALLS, input.minToolCalls);
  const lastAnalyzed = Math.max(0, input.lastAnalyzedToolCallCount);
  if (input.totalToolCalls < minToolCalls) return false;
  return input.totalToolCalls - lastAnalyzed >= Math.max(minToolCalls, lastAnalyzed);
}
