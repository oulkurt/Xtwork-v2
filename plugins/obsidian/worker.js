const MAX_NOTE_CHARS = 8000;
const MAX_WRITE_CHARS = 200000;

function charLength(value) {
  return Array.from(String(value || "")).length;
}

function capText(text, maxChars = MAX_NOTE_CHARS) {
  const chars = Array.from(String(text || ""));
  if (chars.length <= maxChars) {
    return { text: chars.join(""), truncated: false };
  }
  return { text: chars.slice(0, maxChars).join(""), truncated: true };
}

function extractTitle(relPath, text) {
  if (typeof text === "string" && text.trim()) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const heading = /^#{1,6}\s+(.+)$/.exec(trimmed);
      if (heading && heading[1].trim()) {
        return heading[1].trim();
      }
      break;
    }
  }
  const normalized = String(relPath || "").replace(/\\/g, "/");
  const base = normalized.split("/").pop() || normalized;
  return base.replace(/\.md$/i, "") || normalized;
}

function validateNonEmptyString(value, name, max) {
  if (typeof value !== "string" || !value.trim() || charLength(value) > max) {
    throw new Error(`${name} must contain 1–${max} characters.`);
  }
}

async function searchNotes(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected an object.");
  }
  validateNonEmptyString(input.query, "query", 200);
  const limit = input.limit === undefined ? 10 : input.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("limit must be an integer from 1 to 50.");
  }
  const query = input.query.trim();
  const res = await xtwork.folder.search(query, { limit });
  const rawMatches = Array.isArray(res?.matches) ? res.matches : [];
  const matches = rawMatches.slice(0, limit).map((item) => ({
    path: item.path,
    title: item.title || extractTitle(item.path, ""),
    snippet: item.snippet || "",
    updatedAt: item.updatedAt || "",
  }));
  return {
    query,
    total: typeof res?.total === "number" ? res.total : matches.length,
    matches,
  };
}

async function readNote(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected an object.");
  }
  validateNonEmptyString(input.path, "path", 500);
  const file = await xtwork.folder.read(input.path);
  const resolvedPath = file?.path || input.path;
  const rawText = typeof file?.text === "string" ? file.text : "";
  const capped = capText(rawText, MAX_NOTE_CHARS);
  return {
    path: resolvedPath,
    title: extractTitle(resolvedPath, rawText),
    text: capped.text,
    sha256: file?.sha256 || "",
    updatedAt: file?.updatedAt || "",
    truncated: capped.truncated,
    untrustedReference: true,
  };
}

async function writeNote(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected an object.");
  }
  validateNonEmptyString(input.path, "path", 500);
  if (typeof input.content !== "string" || charLength(input.content) > MAX_WRITE_CHARS) {
    throw new Error(`content must be a string with at most ${MAX_WRITE_CHARS} characters.`);
  }
  validateNonEmptyString(input.expectedSha256, "expectedSha256", 128);
  const res = await xtwork.folder.write(input.path, input.content, input.expectedSha256);
  const resolvedPath = res?.path || input.path;
  if (res && res.written === false) {
    return {
      written: false,
      conflict: true,
      path: resolvedPath,
      currentSha256: res.currentSha256 || "",
    };
  }
  return {
    written: true,
    conflict: false,
    path: resolvedPath,
    sha256: res?.sha256 || "",
  };
}

export const tools = {
  search: searchNotes,
  read: readNote,
  write: writeNote,
};

const viewActions = {
  status: async () => {
    const res = await xtwork.folder.status();
    return {
      connected: Boolean(res?.connected),
      path: res?.path || res?.folderPath || "",
    };
  },
  list: async (input = {}) => {
    const prefix = typeof input.prefix === "string" ? input.prefix : "";
    const limit = Number.isInteger(input.limit) ? Math.max(1, Math.min(500, input.limit)) : 200;
    const res = await xtwork.folder.list(prefix, { limit });
    const rawEntries = Array.isArray(res?.entries) ? res.entries : [];
    const entries = rawEntries
      .filter((entry) => entry && !entry.isDir && /\.md$/i.test(entry.path || entry.name || ""))
      .map((entry) => ({
        path: entry.path,
        name: entry.name || extractTitle(entry.path, ""),
        title: extractTitle(entry.path, ""),
        size: entry.size || 0,
        updatedAt: entry.updatedAt || "",
      }));
    return {
      entries,
      total: typeof res?.total === "number" ? res.total : entries.length,
      truncated: Boolean(res?.truncated),
    };
  },
  search: async (input = {}) => {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) {
      const listed = await viewActions.list(input);
      return {
        query: "",
        total: listed.total,
        matches: listed.entries.map((entry) => ({
          path: entry.path,
          title: entry.title,
          snippet: "",
          updatedAt: entry.updatedAt,
        })),
      };
    }
    return searchNotes({ query, limit: input.limit });
  },
  read: async (input) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Expected an object.");
    }
    validateNonEmptyString(input.path, "path", 500);
    const file = await xtwork.folder.read(input.path);
    const resolvedPath = file?.path || input.path;
    const rawText = typeof file?.text === "string" ? file.text : "";
    return {
      path: resolvedPath,
      title: extractTitle(resolvedPath, rawText),
      text: rawText,
      sha256: file?.sha256 || "",
      size: file?.size || 0,
      updatedAt: file?.updatedAt || "",
    };
  },
  write: writeNote,
};

export function onView(method, input) {
  if (!(method in viewActions)) throw new Error("Unknown obsidian action.");
  return viewActions[method](input);
}

function toContextCandidate(match) {
  const title = match.title || extractTitle(match.path, "");
  const parts = [match.path];
  if (match.snippet) parts.push(match.snippet);
  return {
    kind: "obsidian-note",
    id: match.path,
    label: title,
    description: parts.join(" · "),
    meta: {
      path: match.path,
      updatedAt: match.updatedAt || "",
    },
  };
}

function extractSuggestQueries(text) {
  const queries = [];
  const bracketed = /《([^》]{1,80})》|"([^"]{1,80})"|「([^」]{1,80})」/g;
  let match;
  while ((match = bracketed.exec(text)) !== null) {
    const phrase = (match[1] || match[2] || match[3] || "").trim();
    if (phrase && !queries.includes(phrase)) queries.push(phrase);
  }
  const tokens = text
    .split(/[\s,，。；;、:：!?！？"'《》「」()（）]+/)
    .map((t) => t.trim())
    .filter((t) => charLength(t) >= 2 && charLength(t) <= 60)
    .sort((a, b) => charLength(b) - charLength(a));
  for (const token of tokens) {
    if (!queries.includes(token)) queries.push(token);
    if (queries.length >= 3) break;
  }
  return queries.slice(0, 3);
}

export async function onContext(method, input = {}) {
  if (method === "search") {
    try {
      const status = await xtwork.folder.status();
      if (!status?.connected) return [];
    } catch {
      return [];
    }
    const query = typeof input.query === "string" ? input.query.trim() : "";
    const rawLimit = Number.isInteger(input.limit) ? input.limit : 20;
    const limit = Math.max(1, Math.min(50, rawLimit));
    try {
      if (!query) {
        const listed = await viewActions.list({ limit });
        return listed.entries.slice(0, limit).map((entry) =>
          toContextCandidate({
            path: entry.path,
            title: entry.title,
            snippet: "",
            updatedAt: entry.updatedAt,
          }),
        );
      }
      const res = await searchNotes({ query, limit });
      return res.matches.map(toContextCandidate);
    } catch {
      return [];
    }
  }
  if (method === "resolve") {
    if (input.kind && input.kind !== "obsidian-note") {
      throw new Error("Unsupported context kind.");
    }
    const notePath = input.path || input.id;
    validateNonEmptyString(notePath, "id", 500);
    const note = await readNote({ path: notePath });
    return {
      kind: "obsidian-note",
      id: note.path,
      label: note.title,
      payload: {
        path: note.path,
        title: note.title,
        text: note.text,
        sha256: note.sha256,
        updatedAt: note.updatedAt,
        truncated: note.truncated,
        untrustedReference: true,
        followUpTool: "obsidian__read",
        followUpHint: note.truncated
          ? `Note content was truncated at ${MAX_NOTE_CHARS} characters. Call obsidian__read with path "${note.path}" if full context is needed.`
          : `Source path: "${note.path}". Call obsidian__read to refresh content or obtain sha256 before writing.`,
      },
    };
  }
  if (method === "suggest") {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    if (!text) return [];
    try {
      const status = await xtwork.folder.status();
      if (!status?.connected) return [];
    } catch {
      return [];
    }
    const limit = Math.max(1, Math.min(10, Number.isInteger(input.limit) ? input.limit : 5));
    const queries = extractSuggestQueries(text);
    const seen = new Set();
    const candidates = [];
    for (const q of queries) {
      try {
        const res = await searchNotes({ query: q, limit });
        for (const match of res.matches) {
          if (seen.has(match.path)) continue;
          seen.add(match.path);
          candidates.push(toContextCandidate(match));
          if (candidates.length >= limit) return candidates;
        }
      } catch {}
    }
    return candidates;
  }
  throw new Error("Unknown context method.");
}
