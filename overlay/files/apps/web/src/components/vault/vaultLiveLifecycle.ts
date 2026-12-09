export type InlineVaultPreview =
  | { readonly kind: "math" | "autolink"; readonly from: number; readonly to: number; readonly content: string }
  | { readonly kind: "image"; readonly from: number; readonly to: number; readonly src: string; readonly alt: string; readonly title: string };

export interface VaultFindOptions {
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

export interface VaultFindMatch {
  readonly from: number;
  readonly to: number;
}

export function shouldRebuildSyntaxDecorations(input: {
  readonly documentChanged: boolean;
  readonly selectionChanged: boolean;
  readonly focusChanged: boolean;
  readonly syntaxTreeChanged: boolean;
  readonly modeChanged: boolean;
  readonly composingChanged: boolean;
}): boolean {
  return (
    input.documentChanged ||
    input.selectionChanged ||
    input.focusChanged ||
    input.syntaxTreeChanged ||
    input.modeChanged ||
    input.composingChanged
  );
}

export function getDisplayMathClosingDelimiter(line: string): "$$" | "\\]" | null {
  const trimmed = line.trim();
  if (trimmed === "$$") return "$$";
  if (trimmed === "\\[") return "\\]";
  return null;
}

function isEscaped(source: string, offset: number): boolean {
  let slashCount = 0;
  for (let index = offset - 1; index >= 0 && source[index] === "\\"; index -= 1) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

function inlineCodeRanges(source: string): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  let opening: { from: number; length: number } | null = null;
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] !== "`" || isEscaped(source, index)) continue;
    let end = index + 1;
    while (source[end] === "`") end += 1;
    const length = end - index;
    if (!opening) {
      opening = { from: index, length };
    } else if (opening.length === length) {
      ranges.push({ from: opening.from, to: end });
      opening = null;
    }
    index = end - 1;
  }
  return ranges;
}

function overlapsRange(
  ranges: ReadonlyArray<{ readonly from: number; readonly to: number }>,
  from: number,
  to: number,
): boolean {
  return ranges.some((range) => from < range.to && to > range.from);
}

export function findInlineVaultPreviews(line: string): InlineVaultPreview[] {
  const previews: InlineVaultPreview[] = [];
  const codeRanges = inlineCodeRanges(line);

  const mathPatterns: ReadonlyArray<{
    readonly pattern: RegExp;
    readonly contentIndex: number;
    readonly markerOffset: (match: RegExpExecArray) => number;
  }> = [
    {
      pattern: /(^|[^\\$])\$([^$\n]+?)\$/g,
      contentIndex: 2,
      markerOffset: (match) => match[1]!.length,
    },
    {
      pattern: /\\\(([^\n]+?)\\\)/g,
      contentIndex: 1,
      markerOffset: () => 0,
    },
  ];

  for (const { pattern, contentIndex, markerOffset } of mathPatterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(line)) !== null) {
      const from = match.index + markerOffset(match);
      const to = match.index + match[0]!.length;
      const content = match[contentIndex] ?? "";
      if (!content.trim() || /^\s|\s$/.test(content)) continue;
      if (isEscaped(line, from) || overlapsRange(codeRanges, from, to)) continue;
      previews.push({ kind: "math", from, to, content });
    }
  }

  const imagePattern =
    /!\[([^\]]*)\]\((?:<([^>\n]+)>|([^\s)]+))(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\)/g;
  let imageMatch: RegExpExecArray | null;
  while ((imageMatch = imagePattern.exec(line)) !== null) {
    const from = imageMatch.index;
    const to = imageMatch.index + imageMatch[0]!.length;
    if (isEscaped(line, from) || overlapsRange(codeRanges, from, to)) continue;
    previews.push({
      kind: "image",
      from,
      to,
      src: imageMatch[2] ?? imageMatch[3] ?? "",
      alt: imageMatch[1] ?? "",
      title: imageMatch[4] ?? imageMatch[5] ?? imageMatch[6] ?? "",
    });
  }

  const autoLinkPattern = new RegExp("<(https?:\\/\\/[^\\s<>]+)>", "g");
  let autoMatch: RegExpExecArray | null;
  while ((autoMatch = autoLinkPattern.exec(line)) !== null) {
    const from = autoMatch.index;
    const to = autoMatch.index + autoMatch[0]!.length;
    if (isEscaped(line, from) || overlapsRange(codeRanges, from, to)) continue;
    previews.push({
      kind: "autolink",
      from,
      to,
      content: autoMatch[1] ?? "",
    });
  }

  previews.sort((a, b) => a.from - b.from || a.to - b.to);
  const nonOverlapping: InlineVaultPreview[] = [];
  let cursor = 0;
  for (const item of previews) {
    if (item.from < cursor) continue;
    nonOverlapping.push(item);
    cursor = item.to;
  }
  return nonOverlapping;
}

export function findVaultDocumentMatches(
  documentText: string,
  query: string,
  options: VaultFindOptions = { caseSensitive: false, wholeWord: false, regex: false },
): VaultFindMatch[] {
  if (!query) return [];
  try {
    const escaped = options.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const source = options.wholeWord ? `\\b(?:${escaped})\\b` : escaped;
    const matcher = new RegExp(source, `g${options.caseSensitive ? "" : "i"}`);
    const matches: VaultFindMatch[] = [];
    let match = matcher.exec(documentText);
    while (match) {
      if (match[0].length === 0) {
        matcher.lastIndex += 1;
      } else {
        matches.push({ from: match.index, to: match.index + match[0].length });
      }
      match = matcher.exec(documentText);
    }
    return matches;
  } catch {
    return [];
  }
}
