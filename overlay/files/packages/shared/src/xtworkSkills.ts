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

export type SkillsCatalogSnapshot = {
  readonly skills: readonly SkillSummary[];
  readonly countsBySource: Readonly<Record<SkillSourceId, number>>;
  readonly enabledCount: number;
  readonly totalCount: number;
  readonly personalDir: string;
  readonly folders: readonly SkillFolderStatus[];
  readonly config: XtworkSkillsConfig;
  readonly warnings: readonly string[];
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

export type SkillExtractionTriggerInput = {
  readonly enabled: boolean;
  readonly minToolCalls: number;
  readonly totalToolCalls: number;
  readonly lastAnalyzedToolCallCount: number;
};

const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const FRONTMATTER_KEY_PATTERN =
  /^(?:"([^"\r\n\\]+)"|'([^'\r\n]+)'|([A-Za-z0-9_-]+))[ \t]*:[ \t]*(.*)$/;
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

export function isValidSkillSlug(slug: string): boolean {
  return (
    typeof slug === "string" &&
    SKILL_SLUG_PATTERN.test(slug) &&
    !slug.includes("--") &&
    !slug.endsWith("-")
  );
}

export function normalizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/[^a-z0-9-]/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/, "");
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

export function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter {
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

  const frontmatterLines = lines.slice(1, closingLineIndex);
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

  const readScalarField = (key: string): string => {
    const field = fields.get(key);
    if (!field || field.kind === "list") return "";
    return (field.kind === "decoded" ? field.value : unquoteYamlScalar(field.value)).trim();
  };

  const name = readScalarField("name");
  if (name.length === 0) {
    return { ok: false, error: "Frontmatter missing required field: name" };
  }

  const description = readScalarField("description");
  if (description.length === 0) {
    return { ok: false, error: "Frontmatter missing required field: description" };
  }

  const license = readScalarField("license");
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
