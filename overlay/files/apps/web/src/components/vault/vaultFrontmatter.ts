export interface VaultPropertyEntry {
  readonly key: string;
  readonly value: string;
}

export interface VaultFrontmatterRange {
  readonly endLine: number;
}

const SAFE_KEY_RE = /^[\p{L}_][\p{L}\p{N}_-]*$/u;
const BLOCK_SCALAR_RE = /^[>|][+-]?\d*$/;

export function isSafeFlatFrontmatterEntry(key: string, value: string): boolean {
  if (!SAFE_KEY_RE.test(key)) return false;
  if (BLOCK_SCALAR_RE.test(value)) return false;
  if (/^[&*!?]/.test(value)) return false;
  if (/^[\[\]{}'"`]/.test(value)) return false;
  if (value.includes(":")) return false;
  if (/(?:^|\s)#/.test(value)) return false;
  return true;
}

export function getLeadingFrontmatterRange(
  lines: ReadonlyArray<string>,
): VaultFrontmatterRange | null {
  if (lines[0]?.replace(/^\uFEFF/, "") !== "---") return null;
  const closingLine = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  return closingLine > 1 ? { endLine: closingLine + 1 } : null;
}

export function parseLeadingFrontmatter(
  lines: ReadonlyArray<string>,
): VaultPropertyEntry[] | null {
  const range = getLeadingFrontmatterRange(lines);
  if (!range) return null;
  const source = lines.slice(1, range.endLine - 1);
  const entries = source.map((line) => {
    if (/^\s+/.test(line)) return null;
    const match = line.match(/^([^:]+):[ \t]*(.*)$/);
    if (!match) return null;
    const key = match[1] ?? "";
    const value = match[2] ?? "";
    return isSafeFlatFrontmatterEntry(key, value) ? { key, value } : null;
  });
  return entries.length > 0 && entries.every((entry) => entry !== null)
    ? (entries as VaultPropertyEntry[])
    : null;
}

export function getLeadingFrontmatter(lines: ReadonlyArray<string>): {
  readonly endLine: number;
  readonly entries: VaultPropertyEntry[];
} | null {
  const entries = parseLeadingFrontmatter(lines);
  const range = getLeadingFrontmatterRange(lines);
  return entries && range ? { endLine: range.endLine, entries } : null;
}

export function serializeFlatLeadingFrontmatter(
  documentValue: string,
  entries: ReadonlyArray<VaultPropertyEntry>,
): string {
  const newline = documentValue.includes("\r\n") ? "\r\n" : "\n";
  const lines = documentValue.replace(/\r\n?/g, "\n").split("\n");
  const frontmatter = getLeadingFrontmatter(lines);
  if (
    !frontmatter ||
    !entries.every((entry) => isSafeFlatFrontmatterEntry(entry.key, entry.value))
  ) {
    return documentValue;
  }
  return [
    ...lines.slice(0, 1),
    ...entries.map(({ key, value }) => `${key}: ${value}`),
    ...lines.slice(frontmatter.endLine - 1),
  ].join(newline);
}

export function splitFrontmatterAndBody(documentValue: string): {
  readonly frontmatterBlock: string;
  readonly properties: VaultPropertyEntry[] | null;
  readonly body: string;
  readonly newline: string;
} {
  const newline = documentValue.includes("\r\n") ? "\r\n" : "\n";
  const lines = documentValue.replace(/\r\n?/g, "\n").split("\n");
  const range = getLeadingFrontmatterRange(lines);
  if (!range) {
    return {
      frontmatterBlock: "",
      properties: null,
      body: documentValue,
      newline,
    };
  }
  const properties = parseLeadingFrontmatter(lines);
  const frontmatterBlock = lines.slice(0, range.endLine).join(newline);
  const bodyLines = lines.slice(range.endLine);
  const trimmedLeading = bodyLines.length > 0 && bodyLines[0] === "" ? bodyLines.slice(1) : bodyLines;
  return {
    frontmatterBlock,
    properties,
    body: trimmedLeading.join(newline),
    newline,
  };
}

export function joinFrontmatterAndBody(
  frontmatterBlock: string,
  body: string,
  newline = "\n",
): string {
  if (!frontmatterBlock) return body;
  if (!body) return `${frontmatterBlock}${newline}`;
  return `${frontmatterBlock}${newline}${newline}${body}`;
}
