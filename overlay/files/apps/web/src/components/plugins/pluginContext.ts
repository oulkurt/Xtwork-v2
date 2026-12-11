import type { ComposerContextId, UnknownContextRecord } from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
  toKindScopedComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { resolvePluginContext } from "./pluginClient";

export const MAX_PLUGIN_CONTEXT_ITEM_CHARS = 8000;
export const MAX_PLUGIN_CONTEXT_TOTAL_CHARS = 24000;

const BUILTIN_CONTEXT_KINDS = new Set([
  "image",
  "file",
  "terminal",
  "element",
  "preview-annotation",
  "review-comment",
  "mention",
  "skill",
  "thread",
  "environment",
  "response",
]);

const DEFAULT_PLUGIN_ID_BY_KIND: Readonly<Record<string, string>> = {
  "todo-item": "todo",
  "calendar-event": "calendar",
  "obsidian-note": "obsidian",
};

interface CachedPluginContextMeta {
  readonly pluginId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
}

const MAX_CONTEXT_META_ENTRIES = 512;
const MAX_RESOLVED_PAYLOAD_ENTRIES = 256;

const knownPluginContextKinds = new Set<string>(Object.keys(DEFAULT_PLUGIN_ID_BY_KIND));
const contextMetaById = new Map<string, CachedPluginContextMeta>();
const resolvedPayloadById = new Map<string, Readonly<Record<string, unknown>>>();
const pendingResolves = new Map<string, Promise<Readonly<Record<string, unknown>> | null>>();

function setBoundedLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getBoundedLru<K, V>(map: Map<K, V>, key: K): V | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function registerPluginContextKinds(kinds: ReadonlyArray<string>): void {
  for (const kind of kinds) {
    if (kind && !BUILTIN_CONTEXT_KINDS.has(kind)) {
      knownPluginContextKinds.add(kind);
    }
  }
}

export function isPluginContextKind(kind: string): boolean {
  if (BUILTIN_CONTEXT_KINDS.has(kind)) return false;
  return knownPluginContextKinds.has(kind);
}

export function pluginContextReference(kind: string, id: string, label: string): string {
  if (!BUILTIN_CONTEXT_KINDS.has(kind)) {
    knownPluginContextKinds.add(kind);
  }
  return formatComposerContextReference({
    kind,
    contextId: toKindScopedComposerContextId(kind, id),
    label,
  });
}

export function registerPluginContextItem(item: {
  readonly pluginId: string;
  readonly kind: string;
  readonly id: string;
  readonly label: string;
}): ComposerContextId {
  if (!BUILTIN_CONTEXT_KINDS.has(item.kind)) {
    knownPluginContextKinds.add(item.kind);
  }
  const contextId = toKindScopedComposerContextId(item.kind, item.id);
  setBoundedLru(
    contextMetaById,
    contextId,
    {
      pluginId: item.pluginId,
      kind: item.kind,
      id: item.id,
      label: item.label,
    },
    MAX_CONTEXT_META_ENTRIES,
  );
  return contextId;
}

function sliceCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length <= maxChars ? text : chars.slice(0, maxChars).join("");
}

export function capPluginContextPayload(
  payload: Readonly<Record<string, unknown>>,
  maxChars: number = MAX_PLUGIN_CONTEXT_ITEM_CHARS,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...payload };
  if (maxChars <= 0) {
    return { truncated: true };
  }
  let truncated = next.truncated === true;
  if (typeof next.text === "string") {
    const chars = Array.from(next.text);
    if (chars.length > maxChars) {
      next.text = chars.slice(0, maxChars).join("");
      truncated = true;
    }
  }
  if (truncated) {
    next.truncated = true;
  }
  let serialized = JSON.stringify(next);
  if (serialized.length <= maxChars) {
    return next;
  }
  next.truncated = true;
  serialized = JSON.stringify(next);
  const shrinkStringField = (field: string) => {
    while (serialized.length > maxChars && typeof next[field] === "string" && next[field].length > 0) {
      const value = next[field];
      const excess = serialized.length - maxChars;
      const chars = Array.from(value);
      const step = Math.max(1, Math.min(chars.length, Math.max(excess, Math.ceil(chars.length / 4))));
      next[field] = chars.slice(0, chars.length - step).join("");
      serialized = JSON.stringify(next);
    }
  };
  for (const field of ["text", "notes", "content", "snippet", "description"]) {
    shrinkStringField(field);
  }
  if (serialized.length > maxChars) {
    const protectedKeys = new Set(["id", "title", "path", "truncated"]);
    for (const key of Object.keys(next)) {
      if (protectedKeys.has(key)) continue;
      if (typeof next[key] === "string") {
        shrinkStringField(key);
      }
      if (serialized.length > maxChars) {
        delete next[key];
        serialized = JSON.stringify(next);
      }
      if (serialized.length <= maxChars) break;
    }
  }
  if (serialized.length > maxChars) {
    for (const key of ["title", "path", "id"]) {
      if (typeof next[key] === "string") {
        shrinkStringField(key);
      }
      if (serialized.length <= maxChars) break;
    }
  }
  if (serialized.length > maxChars) {
    return { truncated: true };
  }
  return next;
}

function inferMetaFromReference(
  kind: string,
  contextId: string,
  label: string,
): CachedPluginContextMeta | null {
  const existing = getBoundedLru(contextMetaById, contextId);
  if (existing) return existing;
  const pluginId = DEFAULT_PLUGIN_ID_BY_KIND[kind];
  if (!pluginId) return null;
  const prefix = `${kind}_`;
  const id = contextId.startsWith(prefix) ? contextId.slice(prefix.length) : contextId;
  if (!id) return null;
  return { pluginId, kind, id, label };
}

export async function resolveAndCachePluginContext(
  kind: string,
  contextId: string,
  label: string,
  signal?: AbortSignal,
): Promise<Readonly<Record<string, unknown>> | null> {
  const cached = getBoundedLru(resolvedPayloadById, contextId);
  if (cached !== undefined) return cached;
  const pending = pendingResolves.get(contextId);
  if (pending !== undefined) return pending;
  const meta = inferMetaFromReference(kind, contextId, label);
  if (!meta) return null;

  const task = resolvePluginContext(
    { pluginId: meta.pluginId, kind: meta.kind, id: meta.id },
    signal,
  )
    .then((resolved) => {
      const raw = isRecord(resolved.payload) ? resolved.payload : {};
      const capped = capPluginContextPayload(
        meta.kind === "obsidian-note" ? { ...raw, untrustedReference: true } : raw,
        MAX_PLUGIN_CONTEXT_ITEM_CHARS,
      );
      setBoundedLru(resolvedPayloadById, contextId, capped, MAX_RESOLVED_PAYLOAD_ENTRIES);
      return capped;
    })
    .catch(() => null)
    .finally(() => {
      if (pendingResolves.get(contextId) === task) {
        pendingResolves.delete(contextId);
      }
    });

  pendingResolves.set(contextId, task);
  return task;
}

export async function ensurePluginContextPayloadsResolved(
  prompt: string,
  signal?: AbortSignal,
): Promise<void> {
  const references = collectComposerContextReferences(prompt).filter((reference) =>
    isPluginContextKind(reference.kind),
  );
  if (references.length === 0) return;
  const unique = new Map<string, (typeof references)[number]>();
  for (const reference of references) {
    if (!unique.has(reference.contextId)) {
      unique.set(reference.contextId, reference);
    }
  }
  await Promise.allSettled(
    [...unique.values()].map((reference) =>
      resolveAndCachePluginContext(reference.kind, reference.contextId, reference.label, signal),
    ),
  );
}

export function hasPluginContextReferences(prompt: string): boolean {
  return collectComposerContextReferences(prompt).some((reference) =>
    isPluginContextKind(reference.kind),
  );
}

export function pluginContextRecords(
  prompt: string,
  resolvedOverrides?: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
): UnknownContextRecord[] {
  const records = new Map<string, UnknownContextRecord>();
  let remainingBudget = MAX_PLUGIN_CONTEXT_TOTAL_CHARS;

  for (const reference of collectComposerContextReferences(prompt)) {
    if (!isPluginContextKind(reference.kind) || records.has(reference.contextId)) continue;
    const cachedMeta = getBoundedLru(contextMetaById, reference.contextId);
    const prefix = `${reference.kind}_`;
    const fallbackId =
      cachedMeta?.id ??
      (reference.contextId.startsWith(prefix)
        ? reference.contextId.slice(prefix.length)
        : reference.contextId);
    const rawPayload =
      resolvedOverrides?.get(reference.contextId) ??
      getBoundedLru(resolvedPayloadById, reference.contextId) ??
      ({ id: fallbackId, title: sliceCodePoints(reference.label, 512) } as Record<string, unknown>);

    if (remainingBudget < 20) continue;
    const itemBudget = Math.min(MAX_PLUGIN_CONTEXT_ITEM_CHARS, remainingBudget);
    const boundedPayload = capPluginContextPayload(rawPayload, itemBudget);
    const serializedLength = JSON.stringify(boundedPayload).length;
    if (serializedLength > remainingBudget) continue;
    remainingBudget -= serializedLength;

    records.set(reference.contextId, {
      version: 1,
      kind: reference.kind,
      contextId: reference.contextId,
      label: reference.label,
      payload: boundedPayload,
    });
  }

  return [...records.values()];
}

export function setResolvedPluginContextForTests(
  contextId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  setBoundedLru(resolvedPayloadById, contextId, payload, MAX_RESOLVED_PAYLOAD_ENTRIES);
}

export function __resetPluginContextCacheForTests(): void {
  knownPluginContextKinds.clear();
  for (const kind of Object.keys(DEFAULT_PLUGIN_ID_BY_KIND)) {
    knownPluginContextKinds.add(kind);
  }
  contextMetaById.clear();
  resolvedPayloadById.clear();
  pendingResolves.clear();
}
