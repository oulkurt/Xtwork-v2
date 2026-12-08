import { isVaultMarkdownPath } from "./vaultTreeModel";

export function resolveVaultWikiLink(
  target: string,
  source: string,
  files: ReadonlyArray<string>,
): string | null {
  const note = target.trim().replace(/\.md$/i, "");
  if (!note || /[#^:]/.test(note)) return null;
  const notes = files.filter(isVaultMarkdownPath);
  const normalize = (path: string): string | null => {
    const parts: string[] = [];
    for (const part of path.split("/")) {
      if (part === "..") {
        if (parts.length === 0) return null;
        parts.pop();
      } else if (part && part !== ".") {
        parts.push(part);
      }
    }
    return parts.join("/");
  };
  const stem = (file: string): string => file.replace(/\.md$/i, "");
  const folder = source.slice(0, source.lastIndexOf("/") + 1);
  const relativePath = normalize(folder + note);
  const rootPath = normalize(note);
  if (note.startsWith("./") || note.startsWith("../")) {
    return relativePath === null
      ? null
      : (notes.find((file) => stem(file) === relativePath) ?? null);
  }
  const exact = notes.find((file) => stem(file) === rootPath);
  if (exact) return exact;
  const local = notes.find((file) => stem(file) === relativePath);
  if (local) return local;
  const matches = notes.filter((file) => stem(file).endsWith(`/${note}`));
  return matches.length === 1 ? matches[0]! : null;
}

export interface ParsedWikiLink {
  readonly raw: string;
  readonly target: string;
  readonly label: string;
}

export function extractWikiLinks(markdown: string): ParsedWikiLink[] {
  const pattern = new RegExp("\\[\\[([^\\[\\]\\n|]+)(?:\\|([^\\[\\]\\n]+))?\\]\\]", "g");
  const results: ParsedWikiLink[] = [];
  for (const match of markdown.matchAll(pattern)) {
    const target = (match[1] ?? "").trim();
    if (!target) continue;
    const label = (match[2] ?? "").trim() || target;
    results.push({ raw: match[0], target, label });
  }
  return results;
}
