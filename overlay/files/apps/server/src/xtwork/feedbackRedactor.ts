export type RedactTextResult = {
  readonly text: string;
  readonly redactedCount: number;
};

export type RedactJsonOptions = {
  readonly includeConversationText?: boolean;
  readonly redactKeys?: ReadonlySet<string>;
};

export type RedactJsonResult = {
  readonly value: unknown;
  readonly redactedCount: number;
};

type InternalRedactJsonResult = RedactJsonResult & {
  readonly hadSecretKey: boolean;
};

const PEM_PRIVATE_KEY_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;

const JSON_SECRET_FIELD_PATTERN =
  /"(apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|clientSecret|client_secret|secret|password|token|privateKey|private_key|authorization|set-cookie|cookie|x-api-key|x-auth-token)"(\s*:\s*)"((?:[^"\\]|\\.){4,})"/gi;

const QUERY_SECRET_PATTERN =
  /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|password)=)([^&\s"']+)/gi;

const XTWORK_ENV_SECRET_PATTERN =
  /(\bXTWORK_[A-Z0-9_]*(?:TOKEN|KEY|SECRET)\s*=\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"']+))/g;

const HEADER_KEYWORD_PREFIX_PATTERN =
  /(?<![A-Za-z0-9_-])(?:set-cookie|authorization|cookie|x-api-key|x-auth-token)\s*[:=]/i;

const HEADER_SECRET_PATTERN =
  /(?<![A-Za-z0-9_-])(set-cookie|authorization|cookie|x-api-key|x-auth-token)(\s*[:=]\s*)([^\r\n]+)/gi;

const BEARER_TOKEN_PATTERN = /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi;

const API_KEY_PATTERN = /(?<![A-Za-z0-9_-])sk-(?:(?:ant|proj)-)?[A-Za-z0-9_-]{12,}/g;

const GITHUB_TOKEN_PATTERN =
  /(?<![A-Za-z0-9_])(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g;

const MAC_HOME_PATH_PATTERN = /\/Users\/[^/\s"'\\]+/g;
const LINUX_HOME_PATH_PATTERN = /\/home\/[^/\s"'\\]+/g;
const WIN_ESCAPED_HOME_PATH_PATTERN = /C:\\\\Users\\\\[^\\\s"']+/gi;
const WIN_HOME_PATH_PATTERN = /C:\\Users\\[^\\\s"']+/gi;

const DEFAULT_SECRET_KEYS = new Set<string>([
  "apikey",
  "api_key",
  "token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "set-cookie",
  "refreshtoken",
  "refresh_token",
  "accesstoken",
  "access_token",
  "privatekey",
  "private_key",
  "clientsecret",
  "client_secret",
  "x-api-key",
  "x-auth-token",
]);

const MESSAGE_CONTENT_KEYS = new Set<string>(["text", "content", "prompt", "markdown"]);

const MESSAGE_CONTAINER_KEYS = new Set<string>([
  "messages",
  "message",
  "turnitems",
  "turn_items",
  "items",
  "entries",
  "conversation",
]);

const REDACTED_MARKER = "[REDACTED]";
const MAX_JSON_REDACT_DEPTH = 6;
const MAX_EMBEDDED_JSON_SCAN_LENGTH = 524_288;
const MAX_FAILED_JSON_CANDIDATES = 64;

const isAlreadyRedacted = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed === REDACTED_MARKER || trimmed.toLowerCase() === "bearer [redacted]";
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assignOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function tryParseJsonContainer(raw: string): Record<string, unknown> | unknown[] | null {
  if (raw.length < 2 || !raw.includes('"')) return null;
  const first = raw[0];
  const last = raw[raw.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) || isPlainRecord(parsed)) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function hasDuplicateJsonKeys(raw: string): boolean {
  type ContainerFrame =
    | { readonly kind: "array" }
    | { readonly kind: "object"; readonly keys: Set<string>; expectKey: boolean };
  const stack: ContainerFrame[] = [];
  for (let index = 0; index < raw.length; ) {
    const ch = raw[index];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      index += 1;
      continue;
    }
    if (ch === "{") {
      stack.push({ kind: "object", keys: new Set<string>(), expectKey: true });
      index += 1;
      continue;
    }
    if (ch === "[") {
      stack.push({ kind: "array" });
      index += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      stack.pop();
      index += 1;
      continue;
    }
    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top && top.kind === "object") {
        top.expectKey = true;
      }
      index += 1;
      continue;
    }
    if (ch === ":") {
      const top = stack[stack.length - 1];
      if (top && top.kind === "object") {
        top.expectKey = false;
      }
      index += 1;
      continue;
    }
    if (ch === '"') {
      let endIndex = index + 1;
      let escaped = false;
      while (endIndex < raw.length) {
        const strCh = raw[endIndex];
        if (escaped) {
          escaped = false;
        } else if (strCh === "\\") {
          escaped = true;
        } else if (strCh === '"') {
          break;
        }
        endIndex += 1;
      }
      const top = stack[stack.length - 1];
      if (top && top.kind === "object" && top.expectKey) {
        let decodedKey: string;
        try {
          decodedKey = JSON.parse(raw.slice(index, endIndex + 1)) as string;
        } catch {
          return true;
        }
        if (top.keys.has(decodedKey)) {
          return true;
        }
        top.keys.add(decodedKey);
        top.expectKey = false;
      }
      index = endIndex + 1;
      continue;
    }
    index += 1;
  }
  return false;
}

function findBalancedJsonEnd(text: string, startIndex: number): number {
  const opener = text[startIndex];
  if (opener !== "{" && opener !== "[") return -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = startIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
      if (depth < 0) {
        return -1;
      }
    }
  }
  return -1;
}

function redactPlainTextSegment(input: string): RedactTextResult {
  if (input.length === 0) {
    return { text: input, redactedCount: 0 };
  }

  let redactedCount = 0;
  let text = input;

  text = text.replace(PEM_PRIVATE_KEY_PATTERN, () => {
    redactedCount += 1;
    return REDACTED_MARKER;
  });

  text = text.replace(
    JSON_SECRET_FIELD_PATTERN,
    (match, key: string, sep: string, value: string) => {
      if (isAlreadyRedacted(value)) return match;
      redactedCount += 1;
      return `"${key}"${sep}"${REDACTED_MARKER}"`;
    },
  );

  text = text.replace(QUERY_SECRET_PATTERN, (match, prefix: string, value: string) => {
    if (isAlreadyRedacted(value)) return match;
    redactedCount += 1;
    return `${prefix}${REDACTED_MARKER}`;
  });

  text = text.replace(
    XTWORK_ENV_SECRET_PATTERN,
    (
      match,
      prefix: string,
      doubleQuoted: string | undefined,
      singleQuoted: string | undefined,
      bare: string | undefined,
    ) => {
      const captured = doubleQuoted ?? singleQuoted ?? bare ?? "";
      if (captured.length === 0 || isAlreadyRedacted(captured)) return match;
      redactedCount += 1;
      if (doubleQuoted !== undefined) return `${prefix}"${REDACTED_MARKER}"`;
      if (singleQuoted !== undefined) return `${prefix}'${REDACTED_MARKER}'`;
      return `${prefix}${REDACTED_MARKER}`;
    },
  );

  text = text.replace(
    HEADER_SECRET_PATTERN,
    (match, header: string, sep: string, value: string) => {
      if (isAlreadyRedacted(value)) return match;
      redactedCount += 1;
      return `${header}${sep}${REDACTED_MARKER}`;
    },
  );

  text = text.replace(BEARER_TOKEN_PATTERN, (_match, prefix: string) => {
    redactedCount += 1;
    return `${prefix}${REDACTED_MARKER}`;
  });

  text = text.replace(API_KEY_PATTERN, () => {
    redactedCount += 1;
    return REDACTED_MARKER;
  });

  text = text.replace(GITHUB_TOKEN_PATTERN, () => {
    redactedCount += 1;
    return REDACTED_MARKER;
  });

  text = text.replace(MAC_HOME_PATH_PATTERN, () => {
    redactedCount += 1;
    return "~";
  });

  text = text.replace(LINUX_HOME_PATH_PATTERN, () => {
    redactedCount += 1;
    return "~";
  });

  text = text.replace(WIN_ESCAPED_HOME_PATH_PATTERN, () => {
    redactedCount += 1;
    return "~";
  });

  text = text.replace(WIN_HOME_PATH_PATTERN, () => {
    redactedCount += 1;
    return "~";
  });

  return { text, redactedCount };
}

function redactPlainTextByLines(segment: string): RedactTextResult {
  if (segment.length === 0) {
    return { text: segment, redactedCount: 0 };
  }
  const parts = segment.split(/(\r?\n)/);
  let output = "";
  let redactedCount = 0;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (index % 2 === 1) {
      output += part;
      continue;
    }
    const lineResult = redactPlainTextSegment(part);
    output += lineResult.text;
    redactedCount += lineResult.redactedCount;
  }
  return { text: output, redactedCount };
}

function tryRedactWholeJsonString(input: string, depth: number): RedactTextResult | null {
  if (depth >= MAX_JSON_REDACT_DEPTH) return null;
  const trimmed = input.trim();
  const parsed = tryParseJsonContainer(trimmed);
  if (!parsed) return null;
  const redacted = redactJsonValueInternal(parsed, undefined, depth + 1);
  const hasDuplicates = hasDuplicateJsonKeys(trimmed);
  if (redacted.redactedCount === 0 && !redacted.hadSecretKey && !hasDuplicates) {
    return { text: input, redactedCount: 0 };
  }
  const leadingEnd = input.indexOf(trimmed);
  const leading = leadingEnd > 0 ? input.slice(0, leadingEnd) : "";
  const trailing = input.slice(leadingEnd + trimmed.length);
  const effectiveRedactedCount =
    redacted.redactedCount > 0 ? redacted.redactedCount : hasDuplicates ? 1 : 0;
  return {
    text: `${leading}${JSON.stringify(redacted.value)}${trailing}`,
    redactedCount: effectiveRedactedCount,
  };
}

function redactTextWithEmbeddedJson(text: string, depth: number): RedactTextResult {
  if (text.length === 0) {
    return { text, redactedCount: 0 };
  }

  const wholeJsonResult = tryRedactWholeJsonString(text, depth);
  if (wholeJsonResult) {
    return wholeJsonResult;
  }

  if (
    depth < MAX_JSON_REDACT_DEPTH &&
    text.length <= MAX_EMBEDDED_JSON_SCAN_LENGTH &&
    (text.includes("{") || text.includes("["))
  ) {
    let output = "";
    let redactedCount = 0;
    let segmentStart = 0;
    let failedCandidatesChecked = 0;
    let matchedAny = false;

    for (let index = 0; index < text.length; ) {
      const ch = text[index];
      if (ch !== "{" && ch !== "[") {
        index += 1;
        continue;
      }

      const lastNewline = text.lastIndexOf("\n", index - 1);
      const lineStart = Math.max(segmentStart, lastNewline + 1);
      if (HEADER_KEYWORD_PREFIX_PATTERN.test(text.slice(lineStart, index))) {
        const nextNewline = text.indexOf("\n", index);
        index = nextNewline === -1 ? text.length : nextNewline + 1;
        continue;
      }

      if (failedCandidatesChecked >= MAX_FAILED_JSON_CANDIDATES) {
        break;
      }

      const endIndex = findBalancedJsonEnd(text, index);
      if (endIndex !== -1) {
        const candidate = text.slice(index, endIndex + 1);
        const parsed = tryParseJsonContainer(candidate);
        if (parsed !== null) {
          const prefixResult = redactPlainTextByLines(text.slice(segmentStart, index));
          const jsonResult = redactJsonValueInternal(parsed, undefined, depth + 1);
          const hasDuplicates = hasDuplicateJsonKeys(candidate);
          const shouldReserialize =
            jsonResult.redactedCount > 0 || jsonResult.hadSecretKey || hasDuplicates;
          const jsonRedactedCount =
            jsonResult.redactedCount > 0 ? jsonResult.redactedCount : hasDuplicates ? 1 : 0;
          output += prefixResult.text;
          output += shouldReserialize ? JSON.stringify(jsonResult.value) : candidate;
          redactedCount += prefixResult.redactedCount + jsonRedactedCount;
          segmentStart = endIndex + 1;
          index = endIndex + 1;
          matchedAny = true;
          continue;
        }
      }

      failedCandidatesChecked += 1;
      index += 1;
    }

    if (matchedAny) {
      const tailResult = redactPlainTextByLines(text.slice(segmentStart));
      output += tailResult.text;
      redactedCount += tailResult.redactedCount;
      return { text: output, redactedCount };
    }
  }

  return redactPlainTextByLines(text);
}

function redactSensitiveTextInternal(input: string, depth: number): RedactTextResult {
  if (input.length === 0) {
    return { text: input, redactedCount: 0 };
  }

  const wholeJsonResult = tryRedactWholeJsonString(input, depth);
  if (wholeJsonResult) {
    return wholeJsonResult;
  }

  let redactedCount = 0;
  const afterPem = input.replace(PEM_PRIVATE_KEY_PATTERN, () => {
    redactedCount += 1;
    return REDACTED_MARKER;
  });

  if (afterPem.length <= MAX_EMBEDDED_JSON_SCAN_LENGTH) {
    const scanned = redactTextWithEmbeddedJson(afterPem, depth);
    return {
      text: scanned.text,
      redactedCount: redactedCount + scanned.redactedCount,
    };
  }

  const parts = afterPem.split(/(\r?\n)/);
  let output = "";
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index] ?? "";
    if (index % 2 === 1) {
      output += part;
      continue;
    }
    const lineResult = redactTextWithEmbeddedJson(part, depth);
    output += lineResult.text;
    redactedCount += lineResult.redactedCount;
  }

  return { text: output, redactedCount };
}

export function redactSensitiveText(input: string): RedactTextResult {
  return redactSensitiveTextInternal(input, 0);
}

function isMessageEntryObject(record: Record<string, unknown>): boolean {
  if (typeof record.role === "string" && record.role.trim().length > 0) {
    return true;
  }
  if (
    typeof record.messageId === "string" ||
    typeof record.message_id === "string" ||
    typeof record.turnItemId === "string" ||
    typeof record.turn_item_id === "string"
  ) {
    return true;
  }
  if (typeof record.type === "string") {
    const lowerType = record.type.toLowerCase();
    if (
      lowerType === "message" ||
      lowerType.endsWith("_message") ||
      lowerType === "prompt" ||
      lowerType === "user" ||
      lowerType === "assistant"
    ) {
      return true;
    }
  }
  return false;
}

function measureOmittedTextChars(value: unknown, seen: WeakSet<object>): number {
  if (typeof value === "string") {
    return value.length;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return 0;
    seen.add(value);
    let total = 0;
    for (const item of value) {
      total += measureOmittedTextChars(item, seen);
    }
    return total;
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) return 0;
    seen.add(value);
    if (typeof value.text === "string") return value.text.length;
    if (typeof value.content === "string") return value.content.length;
    if (typeof value.markdown === "string") return value.markdown.length;
    let total = 0;
    for (const entry of Object.values(value)) {
      if (typeof entry === "string") {
        total += entry.length;
      } else if (typeof entry === "object" && entry !== null) {
        total += measureOmittedTextChars(entry, seen);
      }
    }
    return total;
  }
  if (value === null || value === undefined) return 0;
  return String(value).length;
}

function buildSecretKeySet(extra?: ReadonlySet<string>): ReadonlySet<string> {
  if (!extra || extra.size === 0) return DEFAULT_SECRET_KEYS;
  const merged = new Set<string>(DEFAULT_SECRET_KEYS);
  for (const key of extra) {
    merged.add(key.trim().toLowerCase());
  }
  return merged;
}

function redactJsonValueInternal(
  value: unknown,
  options: RedactJsonOptions | undefined,
  depth: number,
): InternalRedactJsonResult {
  const includeConversationText = options?.includeConversationText !== false;
  const secretKeys = buildSecretKeySet(options?.redactKeys);
  let redactedCount = 0;
  let hadSecretKey = false;
  const activeStack = new WeakSet<object>();

  const walk = (current: unknown, inMessageContext: boolean): unknown => {
    if (typeof current === "string") {
      const redacted = redactSensitiveTextInternal(current, depth);
      redactedCount += redacted.redactedCount;
      return redacted.text;
    }

    if (Array.isArray(current)) {
      if (activeStack.has(current)) return "[Circular]";
      activeStack.add(current);
      const next = current.map((item) => walk(item, inMessageContext));
      activeStack.delete(current);
      return next;
    }

    if (isPlainRecord(current)) {
      if (activeStack.has(current)) return "[Circular]";
      activeStack.add(current);
      const nextMessageContext = inMessageContext || isMessageEntryObject(current);
      const out: Record<string, unknown> = {};

      for (const [key, entryValue] of Object.entries(current)) {
        const redactedKey = redactSensitiveTextInternal(key, depth);
        const outputKey = redactedKey.text;
        redactedCount += redactedKey.redactedCount;

        const lowerKey = key.toLowerCase();
        const lowerOutputKey = outputKey.toLowerCase();
        if (secretKeys.has(lowerKey) || secretKeys.has(lowerOutputKey)) {
          hadSecretKey = true;
          if (entryValue === null || entryValue === undefined) {
            assignOwnProperty(out, outputKey, entryValue);
          } else if (typeof entryValue === "string" && isAlreadyRedacted(entryValue)) {
            assignOwnProperty(out, outputKey, entryValue);
          } else {
            redactedCount += 1;
            assignOwnProperty(out, outputKey, REDACTED_MARKER);
          }
          continue;
        }

        if (
          !includeConversationText &&
          (nextMessageContext || lowerKey === "prompt") &&
          MESSAGE_CONTENT_KEYS.has(lowerKey) &&
          entryValue !== null &&
          entryValue !== undefined
        ) {
          const omittedLength = measureOmittedTextChars(entryValue, new WeakSet<object>());
          assignOwnProperty(out, outputKey, `[conversation-text-omitted: ${omittedLength} chars]`);
          continue;
        }

        const childMessageContext = nextMessageContext || MESSAGE_CONTAINER_KEYS.has(lowerKey);
        assignOwnProperty(out, outputKey, walk(entryValue, childMessageContext));
      }

      activeStack.delete(current);
      return out;
    }

    return current;
  };

  return {
    value: walk(value, false),
    redactedCount,
    hadSecretKey,
  };
}

export function redactJsonValue(value: unknown, options?: RedactJsonOptions): RedactJsonResult {
  const result = redactJsonValueInternal(value, options, 0);
  return {
    value: result.value,
    redactedCount: result.redactedCount,
  };
}
