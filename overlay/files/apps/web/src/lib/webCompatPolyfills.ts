const MAX_SAFE_INTEGER = 9007199254740991;
const MAX_TIMEOUT_CHUNK_MS = 2147483647;
const BASE64_STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const HEX_DIGITS = "0123456789abcdef";

const installedPolyfills = new Set<string>();

type AnyRecord = Record<string, unknown>;

type TypedArrayInstance =
  | Int8Array
  | Uint8Array
  | Uint8ClampedArray
  | Int16Array
  | Uint16Array
  | Int32Array
  | Uint32Array
  | Float32Array
  | Float64Array
  | BigInt64Array
  | BigUint64Array;

type TypedArrayConstructor = new (length: number) => TypedArrayInstance;

type SetLike = {
  readonly size: number;
  readonly has: (value: unknown) => boolean;
  readonly keys: () => Iterator<unknown>;
};

type CleanupEntry = {
  readonly signal: AbortSignal;
  readonly listener: () => void;
};

type AbortAnyCleanupRegistry = {
  register: (target: object, heldValue: Array<CleanupEntry>, unregisterToken?: object) => void;
  unregister: (unregisterToken: object) => boolean;
};

type ExternalTargetEntry = {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
};

type DependentAbortEntry = {
  readonly cleanup: () => void;
};

type CleanupBox = {
  cleanup: (() => void) | null;
};

const abortAnyControllers = new WeakMap<AbortSignal, AbortController>();
const abortAnySourceLinks = new WeakMap<AbortSignal, ReadonlyArray<AbortSignal>>();
const abortAnyRetainCounts = new Map<AbortSignal, number>();
const abortAnyCleanupHooks = new WeakMap<AbortSignal, Set<() => void>>();
const abortAnyRequestSignals = new WeakMap<Request, AbortSignal>();
const abortAnyDerivedSignals = new WeakMap<AbortSignal, AbortSignal>();
const abortAnyResponseSignals = new WeakMap<Response, ReadonlyArray<AbortSignal>>();
const abortAnyStreamSignals = new WeakMap<ReadableStream<unknown>, ReadonlyArray<AbortSignal>>();
const abortAnyListenerStates = new WeakMap<
  AbortSignal,
  { readonly abortKeys: Map<EventListenerOrEventListenerObject, Map<boolean, DependentAbortEntry>>; hasOnAbort: boolean }
>();
const abortAnyExternalTargets = new WeakMap<
  EventTarget,
  Map<string, Map<EventListenerOrEventListenerObject, Map<boolean, ExternalTargetEntry>>>
>();

const nativeEventTargetAddEventListener =
  typeof EventTarget !== "undefined" ? EventTarget.prototype.addEventListener : undefined;
const nativeEventTargetRemoveEventListener =
  typeof EventTarget !== "undefined" ? EventTarget.prototype.removeEventListener : undefined;
const nativeAbortSignalOnAbortDescriptor =
  typeof AbortSignal !== "undefined"
    ? Object.getOwnPropertyDescriptor(AbortSignal.prototype, "onabort")
    : undefined;

function resolveTrackedAbortAnySignal(signal: AbortSignal | null | undefined): AbortSignal | undefined {
  if (!signal) return undefined;
  if (abortAnyControllers.has(signal)) return signal;
  return abortAnyDerivedSignals.get(signal);
}

function retainAbortAnySignal(signal: AbortSignal | null | undefined): AbortSignal | null {
  const tracked = resolveTrackedAbortAnySignal(signal);
  if (!tracked || tracked.aborted) {
    return null;
  }
  abortAnyRetainCounts.set(tracked, (abortAnyRetainCounts.get(tracked) ?? 0) + 1);
  return tracked;
}

function retainAbortAnySignals(signals: ReadonlyArray<AbortSignal> | undefined): Array<AbortSignal> {
  const retained: Array<AbortSignal> = [];
  if (!signals) return retained;
  for (const signal of signals) {
    const tracked = retainAbortAnySignal(signal);
    if (tracked) {
      retained.push(tracked);
    }
  }
  return retained;
}

function releaseAbortAnySignal(signal: AbortSignal | null | undefined): void {
  if (!signal) return;
  const count = abortAnyRetainCounts.get(signal);
  if (count === undefined) return;
  if (count <= 1) {
    abortAnyRetainCounts.delete(signal);
  } else {
    abortAnyRetainCounts.set(signal, count - 1);
  }
}

function releaseAbortAnySignals(signals: ReadonlyArray<AbortSignal>): void {
  for (const signal of signals) {
    releaseAbortAnySignal(signal);
  }
}

function registerAbortAnyCleanupHook(signal: AbortSignal, hook: () => void): void {
  let hooks = abortAnyCleanupHooks.get(signal);
  if (!hooks) {
    hooks = new Set<() => void>();
    abortAnyCleanupHooks.set(signal, hooks);
  }
  hooks.add(hook);
}

function unregisterAbortAnyCleanupHook(signal: AbortSignal, hook: () => void): void {
  const hooks = abortAnyCleanupHooks.get(signal);
  if (!hooks) return;
  hooks.delete(hook);
  if (hooks.size === 0) {
    abortAnyCleanupHooks.delete(signal);
  }
}

function clearAbortAnyRetention(signal: AbortSignal): void {
  abortAnyRetainCounts.delete(signal);
  abortAnyListenerStates.delete(signal);
  const hooks = abortAnyCleanupHooks.get(signal);
  if (hooks) {
    abortAnyCleanupHooks.delete(signal);
    for (const hook of Array.from(hooks)) {
      try {
        hook();
      } catch {
      }
    }
  }
}

function forwardObjectWithProps<T extends object>(obj: T, props: Record<string, unknown>): T {
  const hasOverride = (key: PropertyKey): key is string =>
    typeof key === "string" && Object.prototype.hasOwnProperty.call(props, key);
  return new Proxy(obj, {
    get(target, prop) {
      if (hasOverride(prop)) {
        return props[prop];
      }
      return Reflect.get(target, prop, target);
    },
    has(target, prop) {
      return hasOverride(prop) || Reflect.has(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (hasOverride(prop)) {
        const own = Reflect.getOwnPropertyDescriptor(target, prop);
        if (own && !own.configurable) {
          return own;
        }
        return {
          value: props[prop],
          writable: true,
          enumerable: true,
          configurable: true,
        };
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
}

function createCleanupBoxListener(box: CleanupBox): () => void {
  return () => {
    const run = box.cleanup;
    box.cleanup = null;
    run?.();
  };
}

function addSourceAbortListener(sourceSignal: AbortSignal, listener: () => void): void {
  if (abortAnyControllers.has(sourceSignal) && typeof nativeEventTargetAddEventListener === "function") {
    nativeEventTargetAddEventListener.call(sourceSignal, "abort", listener);
    return;
  }
  sourceSignal.addEventListener("abort", listener);
}

function removeSourceAbortListener(sourceSignal: AbortSignal, listener: () => void): void {
  if (abortAnyControllers.has(sourceSignal) && typeof nativeEventTargetRemoveEventListener === "function") {
    nativeEventTargetRemoveEventListener.call(sourceSignal, "abort", listener);
    return;
  }
  sourceSignal.removeEventListener("abort", listener);
}

function getListenerCaptureFlag(options?: boolean | AddEventListenerOptions | EventListenerOptions): boolean {
  return typeof options === "boolean" ? options : Boolean(options?.capture);
}

let abortAnyInternalListenerDepth = 0;

function trackedDependentAddEventListener(
  this: AbortSignal,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
): void {
  let optSignal: AbortSignal | undefined;
  let capture = false;
  let once = false;
  let forwardedOptions: boolean | AddEventListenerOptions | undefined = options;
  if (typeof options === "object" && options !== null) {
    const overrides: Record<string, unknown> = {};
    let hasOverride = false;
    if ("signal" in options) {
      optSignal = options.signal;
      overrides.signal = optSignal;
      hasOverride = true;
    }
    if (abortAnyInternalListenerDepth === 0 && type === "abort" && listener && !this.aborted) {
      if ("capture" in options) {
        const rawCapture = options.capture;
        capture = Boolean(rawCapture);
        overrides.capture = rawCapture;
        hasOverride = true;
      }
      if ("once" in options) {
        const rawOnce = options.once;
        once = Boolean(rawOnce);
        overrides.once = rawOnce;
        hasOverride = true;
      }
    }
    if (hasOverride) {
      forwardedOptions = forwardObjectWithProps(options, overrides);
    }
  } else {
    capture = Boolean(options);
  }

  const shouldTrack =
    abortAnyInternalListenerDepth === 0 &&
    type === "abort" &&
    Boolean(listener) &&
    !this.aborted &&
    !optSignal?.aborted;
  const state = shouldTrack ? abortAnyListenerStates.get(this) : undefined;
  const alreadyTracked = Boolean(state?.abortKeys.get(listener!)?.has(capture));

  let onceHelperListener: (() => void) | null = null;
  const onceHelperBox: CleanupBox = { cleanup: null };
  if (shouldTrack && state && !alreadyTracked && once) {
    onceHelperListener = createCleanupBoxListener(onceHelperBox);
    const onceHelperOpts: AddEventListenerOptions = optSignal
      ? { once: true, capture, signal: optSignal }
      : { once: true, capture };
    abortAnyInternalListenerDepth += 1;
    try {
      nativeEventTargetAddEventListener?.call(this, type, onceHelperListener, onceHelperOpts);
    } finally {
      abortAnyInternalListenerDepth -= 1;
    }
  }

  try {
    nativeEventTargetAddEventListener?.call(this, type, listener, forwardedOptions);
  } catch (err) {
    if (onceHelperListener) {
      nativeEventTargetRemoveEventListener?.call(this, type, onceHelperListener, capture);
    }
    throw err;
  }

  if (!shouldTrack || !state || alreadyTracked) return;
  let captures = state.abortKeys.get(listener!);
  if (!captures) {
    captures = new Map<boolean, DependentAbortEntry>();
    state.abortKeys.set(listener!, captures);
  }

  const targetRef = typeof WeakRef === "function" ? new WeakRef(this) : null;
  const optHelperBox: CleanupBox = { cleanup: null };
  let optHelperListener: (() => void) | null = null;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    optHelperBox.cleanup = null;
    onceHelperBox.cleanup = null;
    if (optHelperListener && optSignal && typeof optSignal.removeEventListener === "function") {
      optSignal.removeEventListener("abort", optHelperListener);
      optHelperListener = null;
    }
    const live = targetRef ? targetRef.deref() : this;
    if (onceHelperListener && live) {
      nativeEventTargetRemoveEventListener?.call(live, type, onceHelperListener, capture);
      onceHelperListener = null;
    }
    if (!live) return;
    unregisterAbortAnyCleanupHook(live, cleanup);
    const liveState = abortAnyListenerStates.get(live);
    const liveCaptures = liveState?.abortKeys.get(listener!);
    if (liveCaptures?.get(capture)?.cleanup === cleanup) {
      liveCaptures.delete(capture);
      if (liveCaptures.size === 0) liveState?.abortKeys.delete(listener!);
      releaseAbortAnySignal(live);
    }
  };
  if (onceHelperListener) {
    onceHelperBox.cleanup = cleanup;
  }

  captures.set(capture, { cleanup });
  retainAbortAnySignal(this);
  registerAbortAnyCleanupHook(this, cleanup);

  if (optSignal && typeof optSignal.addEventListener === "function") {
    optHelperBox.cleanup = cleanup;
    optHelperListener = createCleanupBoxListener(optHelperBox);
    optSignal.addEventListener("abort", optHelperListener, { once: true });
  }
}

function trackedDependentRemoveEventListener(
  this: AbortSignal,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | EventListenerOptions,
): void {
  let capture = false;
  let forwardedOptions: boolean | EventListenerOptions | undefined = options;
  if (typeof options === "object" && options !== null) {
    if (type === "abort" && listener && "capture" in options) {
      const rawCapture = options.capture;
      capture = Boolean(rawCapture);
      forwardedOptions = forwardObjectWithProps(options, { capture: rawCapture });
    }
  } else {
    capture = Boolean(options);
  }
  nativeEventTargetRemoveEventListener?.call(this, type, listener, forwardedOptions);
  if (type !== "abort" || !listener) return;
  const state = abortAnyListenerStates.get(this);
  if (!state) return;
  const entry = state.abortKeys.get(listener)?.get(capture);
  if (entry) {
    entry.cleanup();
  }
}

function trackedDependentGetOnAbort(this: AbortSignal): ((this: AbortSignal, ev: Event) => unknown) | null {
  return (nativeAbortSignalOnAbortDescriptor?.get?.call(this) ?? null) as
    | ((this: AbortSignal, ev: Event) => unknown)
    | null;
}

function trackedDependentSetOnAbort(
  this: AbortSignal,
  value: ((this: AbortSignal, ev: Event) => unknown) | null,
): void {
  nativeAbortSignalOnAbortDescriptor?.set?.call(this, value);
  const state = abortAnyListenerStates.get(this);
  if (!state) return;
  const nowHas = typeof nativeAbortSignalOnAbortDescriptor?.get?.call(this) === "function";
  if (nowHas && !state.hasOnAbort) {
    state.hasOnAbort = true;
    retainAbortAnySignal(this);
  } else if (!nowHas && state.hasOnAbort) {
    state.hasOnAbort = false;
    releaseAbortAnySignal(this);
  }
}

function instrumentDependentAbortSignal(signal: AbortSignal): void {
  abortAnyListenerStates.set(signal, { abortKeys: new Map(), hasOnAbort: false });
  if (typeof nativeEventTargetAddEventListener === "function") {
    Object.defineProperty(signal, "addEventListener", {
      value: trackedDependentAddEventListener,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  if (typeof nativeEventTargetRemoveEventListener === "function") {
    Object.defineProperty(signal, "removeEventListener", {
      value: trackedDependentRemoveEventListener,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  }
  if (nativeAbortSignalOnAbortDescriptor?.get && nativeAbortSignalOnAbortDescriptor?.set) {
    Object.defineProperty(signal, "onabort", {
      get: trackedDependentGetOnAbort,
      set: trackedDependentSetOnAbort,
      enumerable: true,
      configurable: true,
    });
  }
}

function cleanupAbortAnyEntries(entries: Array<CleanupEntry>, unregisterToken: object): void {
  abortAnyRegistry?.unregister(unregisterToken);
  while (entries.length > 0) {
    const entry = entries.pop()!;
    removeSourceAbortListener(entry.signal, entry.listener);
  }
}

function createAbortAnyWeakListener(
  sourceSignal: AbortSignal,
  signalRef: WeakRef<AbortSignal>,
  entries: Array<CleanupEntry>,
  unregisterToken: object,
): () => void {
  return () => {
    if (!sourceSignal.aborted) return;
    const liveSignal = signalRef.deref();
    cleanupAbortAnyEntries(entries, unregisterToken);
    if (!liveSignal || liveSignal.aborted) return;
    clearAbortAnyRetention(liveSignal);
    const liveController = abortAnyControllers.get(liveSignal);
    if (liveController) {
      liveController.abort(sourceSignal.reason);
    }
  };
}

function createAbortAnyStrongListener(
  sourceSignal: AbortSignal,
  controller: AbortController,
  entries: Array<CleanupEntry>,
  unregisterToken: object,
): () => void {
  return () => {
    if (!sourceSignal.aborted) return;
    cleanupAbortAnyEntries(entries, unregisterToken);
    clearAbortAnyRetention(controller.signal);
    if (!controller.signal.aborted) {
      controller.abort(sourceSignal.reason);
    }
  };
}

const abortAnyRegistry: AbortAnyCleanupRegistry | null =
  typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry<Array<CleanupEntry>>((entries) => {
        for (const entry of entries) {
          removeSourceAbortListener(entry.signal, entry.listener);
        }
      })
    : null;

function defineMethod(target: object, key: PropertyKey, value: unknown, name?: string): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  if (name) installedPolyfills.add(name);
}

function requireObjectCoercible(value: unknown, methodName: string): object {
  if (value === null || value === undefined) {
    throw new TypeError(`${methodName} called on null or undefined`);
  }
  return Object(value);
}

function toPrimitive(value: unknown, hint: "string" | "number" | "default"): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) {
    return value;
  }
  const exotic = (value as Record<PropertyKey, unknown>)[Symbol.toPrimitive];
  if (exotic !== undefined && exotic !== null) {
    assertCallable(exotic, "@@toPrimitive");
    const result = exotic.call(value, hint);
    if ((typeof result !== "object" && typeof result !== "function") || result === null) {
      return result;
    }
    throw new TypeError("Cannot convert object to primitive value");
  }
  const order = hint === "string" ? (["toString", "valueOf"] as const) : (["valueOf", "toString"] as const);
  for (const methodName of order) {
    const method = (value as Record<string, unknown>)[methodName];
    if (typeof method === "function") {
      const result = method.call(value);
      if ((typeof result !== "object" && typeof result !== "function") || result === null) {
        return result;
      }
    }
  }
  throw new TypeError("Cannot convert object to primitive value");
}

function toNumber(value: unknown): number {
  return +(value as number);
}

function toBigInt(value: unknown): bigint {
  const prim = toPrimitive(value, "number");
  if (typeof prim === "bigint") return prim;
  if (typeof prim === "boolean") return prim ? 1n : 0n;
  if (typeof prim === "string") return BigInt(prim);
  throw new TypeError(`Cannot convert ${typeof prim} to a BigInt`);
}

function toIntegerOrInfinity(value: unknown): number {
  const num = toNumber(value);
  if (Number.isNaN(num) || num === 0) return 0;
  if (!Number.isFinite(num)) return num;
  return Math.trunc(num);
}

function toLength(value: unknown): number {
  const len = toIntegerOrInfinity(value);
  if (len <= 0) return 0;
  return Math.min(len, MAX_SAFE_INTEGER);
}

function toIndex(value: unknown): number {
  if (value === undefined) return 0;
  const intVal = toIntegerOrInfinity(value);
  if (intVal < 0 || intVal > MAX_SAFE_INTEGER) {
    throw new RangeError(`Invalid index or length: ${String(value)}`);
  }
  return intVal;
}

function toPropertyKey(value: unknown): PropertyKey {
  const prim = toPrimitive(value, "string");
  if (typeof prim === "symbol") return prim;
  return String(prim);
}

function assertCallable(value: unknown, label: string): asserts value is (...args: unknown[]) => unknown {
  if (typeof value !== "function") {
    throw new TypeError(`${label} is not a function`);
  }
}

function canBeHeldWeakly(value: unknown): boolean {
  if ((typeof value === "object" && value !== null) || typeof value === "function") {
    return true;
  }
  if (typeof value === "symbol") {
    return Symbol.keyFor(value) === undefined;
  }
  return false;
}

function getSetRecord(other: unknown): {
  readonly set: SetLike;
  readonly size: number;
  readonly has: (value: unknown) => boolean;
  readonly keys: () => Iterator<unknown>;
} {
  if ((typeof other !== "object" && typeof other !== "function") || other === null) {
    throw new TypeError("Set operation argument must be an object");
  }
  const candidate = other as Record<string, unknown>;
  const rawSize = toNumber(candidate.size);
  if (Number.isNaN(rawSize)) {
    throw new TypeError("Set-like size must be a number");
  }
  const intSize = rawSize === Infinity ? Infinity : toIntegerOrInfinity(rawSize);
  if (intSize < 0) {
    throw new RangeError("Set-like size must be non-negative");
  }
  const hasFn = candidate.has;
  if (typeof hasFn !== "function") {
    throw new TypeError("Set-like object must implement has()");
  }
  const keysFn = candidate.keys;
  if (typeof keysFn !== "function") {
    throw new TypeError("Set-like object must implement keys()");
  }
  return {
    set: candidate as unknown as SetLike,
    size: intSize,
    has: hasFn as (value: unknown) => boolean,
    keys: keysFn as () => Iterator<unknown>,
  };
}

type OpenIterator = {
  readonly iterator: Iterator<unknown>;
  readonly next: () => IteratorResult<unknown>;
};

function openSetKeysIterator(record: {
  readonly set: SetLike;
  readonly keys: () => Iterator<unknown>;
}): OpenIterator {
  const iterator = record.keys.call(record.set);
  if ((typeof iterator !== "object" && typeof iterator !== "function") || iterator === null) {
    throw new TypeError("Set-like keys() did not return an iterator");
  }
  const nextFn = (iterator as { next?: unknown }).next;
  if (typeof nextFn !== "function") {
    throw new TypeError("Set-like keys() did not return an iterator");
  }
  return { iterator, next: nextFn as () => IteratorResult<unknown> };
}

function consumeOpenIterator(
  open: OpenIterator,
  onValue: (value: unknown) => boolean | void,
): void {
  const { iterator, next: nextFn } = open;
  while (true) {
    const step = nextFn.call(iterator);
    if ((typeof step !== "object" && typeof step !== "function") || step === null) {
      throw new TypeError("Iterator result is not an object");
    }
    if (step.done) {
      break;
    }
    const value = step.value;
    let keepGoing: boolean | void;
    try {
      keepGoing = onValue(value);
    } catch (err) {
      try {
        const returnFn = iterator.return;
        if (typeof returnFn === "function") {
          returnFn.call(iterator);
        }
      } catch {
      }
      throw err;
    }
    if (keepGoing === false) {
      const returnFn = iterator.return;
      if (returnFn !== undefined && returnFn !== null) {
        assertCallable(returnFn, "iterator.return");
        const closeResult = returnFn.call(iterator);
        if ((typeof closeResult !== "object" && typeof closeResult !== "function") || closeResult === null) {
          throw new TypeError("Iterator return() result is not an object");
        }
      }
      break;
    }
  }
}

function iterateSetKeys(
  record: { readonly set: SetLike; readonly keys: () => Iterator<unknown> },
  onValue: (value: unknown) => boolean | void,
): void {
  consumeOpenIterator(openSetKeysIterator(record), onValue);
}

function parseToBase64Options(options?: { alphabet?: unknown; omitPadding?: unknown }): {
  readonly alphabet: "base64" | "base64url";
  readonly omitPadding: boolean;
} {
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    throw new TypeError("Options must be an object");
  }
  const rawAlphabet = options === undefined ? undefined : options.alphabet;
  const alphabetOpt = rawAlphabet === undefined ? "base64" : rawAlphabet;
  if (alphabetOpt !== "base64" && alphabetOpt !== "base64url") {
    throw new TypeError(`Invalid base64 alphabet: ${String(alphabetOpt)}`);
  }
  const omitPadding = options === undefined ? false : Boolean(options.omitPadding);
  return { alphabet: alphabetOpt, omitPadding };
}

function encodeBase64(
  bytes: Uint8Array,
  len: number,
  alphabetOpt: "base64" | "base64url",
  omitPadding: boolean,
): string {
  const chars = alphabetOpt === "base64url" ? BASE64_URL_ALPHABET : BASE64_STANDARD_ALPHABET;
  let out = "";
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      chars[(n >> 18) & 63]! +
      chars[(n >> 12) & 63]! +
      chars[(n >> 6) & 63]! +
      chars[n & 63]!;
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]! << 16;
    out += chars[(n >> 18) & 63]! + chars[(n >> 12) & 63]!;
    if (!omitPadding) out += "==";
  } else if (rem === 2) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8);
    out += chars[(n >> 18) & 63]! + chars[(n >> 12) & 63]! + chars[(n >> 6) & 63]!;
    if (!omitPadding) out += "=";
  }
  return out;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d || code === 0x20;
}

function decodeBase64(
  input: unknown,
  options?: { alphabet?: unknown; lastChunkHandling?: unknown },
): Uint8Array {
  if (typeof input !== "string") {
    throw new TypeError("Uint8Array.fromBase64 requires a string");
  }
  if (options !== undefined && (typeof options !== "object" || options === null)) {
    throw new TypeError("Options must be an object");
  }
  const rawAlphabet = options === undefined ? undefined : options.alphabet;
  const alphabetOpt = rawAlphabet === undefined ? "base64" : rawAlphabet;
  if (alphabetOpt !== "base64" && alphabetOpt !== "base64url") {
    throw new TypeError(`Invalid base64 alphabet: ${String(alphabetOpt)}`);
  }
  const rawLastChunk = options === undefined ? undefined : options.lastChunkHandling;
  const lastChunkHandling = rawLastChunk === undefined ? "loose" : rawLastChunk;
  if (
    lastChunkHandling !== "loose" &&
    lastChunkHandling !== "strict" &&
    lastChunkHandling !== "stop-before-partial"
  ) {
    throw new TypeError(`Invalid lastChunkHandling: ${String(lastChunkHandling)}`);
  }
  const alphabet = alphabetOpt === "base64url" ? BASE64_URL_ALPHABET : BASE64_STANDARD_ALPHABET;
  const bytes: number[] = [];
  const chunk: number[] = [];
  const len = input.length;
  let index = 0;

  const skipWhitespace = () => {
    while (index < len && isAsciiWhitespace(input.charCodeAt(index))) {
      index += 1;
    }
  };

  while (true) {
    skipWhitespace();
    if (index >= len) {
      if (chunk.length === 0) break;
      if (lastChunkHandling === "stop-before-partial") break;
      if (lastChunkHandling === "strict") {
        throw new SyntaxError("Missing base64 padding in strict mode");
      }
      if (chunk.length === 1) {
        throw new SyntaxError("Invalid base64 trailing single character");
      }
      if (chunk.length === 2) {
        const n = (chunk[0]! << 18) | (chunk[1]! << 12);
        bytes.push((n >> 16) & 255);
      } else if (chunk.length === 3) {
        const n = (chunk[0]! << 18) | (chunk[1]! << 12) | (chunk[2]! << 6);
        bytes.push((n >> 16) & 255, (n >> 8) & 255);
      }
      break;
    }

    const ch = input[index]!;
    index += 1;

    if (ch === "=") {
      if (chunk.length < 2) {
        throw new SyntaxError("Invalid base64 padding position");
      }
      skipWhitespace();
      if (chunk.length === 2) {
        if (index >= len) {
          if (lastChunkHandling === "stop-before-partial") {
            break;
          }
          throw new SyntaxError("Incomplete base64 padding");
        }
        if (input[index] !== "=") {
          throw new SyntaxError("Invalid character after base64 padding");
        }
        index += 1;
        skipWhitespace();
      }
      if (index < len) {
        throw new SyntaxError("Unexpected trailing characters after base64 padding");
      }
      if (chunk.length === 2) {
        if (lastChunkHandling === "strict" && (chunk[1]! & 0x0f) !== 0) {
          throw new SyntaxError("Non-zero trailing bits in strict base64");
        }
        const n = (chunk[0]! << 18) | (chunk[1]! << 12);
        bytes.push((n >> 16) & 255);
      } else {
        if (lastChunkHandling === "strict" && (chunk[2]! & 0x03) !== 0) {
          throw new SyntaxError("Non-zero trailing bits in strict base64");
        }
        const n = (chunk[0]! << 18) | (chunk[1]! << 12) | (chunk[2]! << 6);
        bytes.push((n >> 16) & 255, (n >> 8) & 255);
      }
      break;
    }

    const val = alphabet.indexOf(ch);
    if (val === -1) {
      throw new SyntaxError(`Invalid base64 character at index ${index - 1}`);
    }
    chunk.push(val);
    if (chunk.length === 4) {
      const n = (chunk[0]! << 18) | (chunk[1]! << 12) | (chunk[2]! << 6) | chunk[3]!;
      bytes.push((n >> 16) & 255, (n >> 8) & 255, n & 255);
      chunk.length = 0;
    }
  }

  return new Uint8Array(bytes);
}

function encodeHex(bytes: Uint8Array, len: number): string {
  let out = "";
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i]!;
    out += HEX_DIGITS[b >> 4]! + HEX_DIGITS[b & 0x0f]!;
  }
  return out;
}

function decodeHex(input: unknown): Uint8Array {
  if (typeof input !== "string") {
    throw new TypeError("Uint8Array.fromHex requires a string");
  }
  if (input.length % 2 !== 0) {
    throw new SyntaxError("Invalid hex string length");
  }
  const out = new Uint8Array(input.length / 2);
  for (let i = 0; i < input.length; i += 2) {
    const hi = Number.parseInt(input[i]!, 16);
    const lo = Number.parseInt(input[i + 1]!, 16);
    if (
      !/^[0-9a-fA-F]$/.test(input[i]!) ||
      !/^[0-9a-fA-F]$/.test(input[i + 1]!) ||
      Number.isNaN(hi) ||
      Number.isNaN(lo)
    ) {
      throw new SyntaxError(`Invalid hex characters at index ${i}`);
    }
    out[i / 2] = (hi << 4) | lo;
  }
  return out;
}

function escapeRegExpString(value: unknown): string {
  if (typeof value !== "string") {
    throw new TypeError("RegExp.escape requires a string");
  }
  const syntaxChars = new Set("^$\\.*+?()[]{}|/");
  const controlEscapes: Record<number, string> = {
    0x09: "\\t",
    0x0a: "\\n",
    0x0b: "\\v",
    0x0c: "\\f",
    0x0d: "\\r",
  };
  const punctuators = new Set(",-=<>#&!%:;@~'`\"");
  let out = "";
  let index = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    if (index === 0 && /^[0-9a-zA-Z]$/.test(ch)) {
      out += `\\x${cp.toString(16).padStart(2, "0")}`;
    } else if (syntaxChars.has(ch)) {
      out += `\\${ch}`;
    } else if (controlEscapes[cp]) {
      out += controlEscapes[cp]!;
    } else if (
      punctuators.has(ch) ||
      cp === 0x20 ||
      cp === 0xa0 ||
      cp === 0x1680 ||
      cp === 0xfeff ||
      (cp >= 0x2000 && cp <= 0x200a) ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      cp === 0x202f ||
      cp === 0x205f ||
      cp === 0x3000 ||
      (cp >= 0xd800 && cp <= 0xdfff)
    ) {
      out +=
        cp <= 0xff
          ? `\\x${cp.toString(16).padStart(2, "0")}`
          : `\\u${cp.toString(16).padStart(4, "0")}`;
    } else {
      out += ch;
    }
    index += 1;
  }
  return out;
}

function createPromiseCapability<T>(Ctor: unknown): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
} {
  if (typeof Ctor !== "function") {
    throw new TypeError("Promise constructor is not a function");
  }
  let resolve: unknown = undefined;
  let reject: unknown = undefined;
  const promise = new (Ctor as PromiseConstructor)<T>((res, rej) => {
    if (resolve !== undefined || reject !== undefined) {
      throw new TypeError("Promise capability executor already called");
    }
    resolve = res;
    reject = rej;
  });
  if (typeof resolve !== "function" || typeof reject !== "function") {
    throw new TypeError("Promise resolve or reject function is not callable");
  }
  return {
    promise,
    resolve: resolve as (value: T | PromiseLike<T>) => void,
    reject: reject as (reason?: unknown) => void,
  };
}

function scheduleLongTimeout(callback: () => void, remainingMs: number): void {
  const step = Math.min(remainingMs, MAX_TIMEOUT_CHUNK_MS);
  const timer = setTimeout(() => {
    const nextRemaining = remainingMs - step;
    if (nextRemaining > 0) {
      scheduleLongTimeout(callback, nextRemaining);
    } else {
      callback();
    }
  }, step);
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof (timer as { unref?: unknown }).unref === "function"
  ) {
    (timer as { unref: () => void }).unref();
  }
}

export function hasInstalledWebCompatPolyfill(name: string): boolean {
  return installedPolyfills.has(name);
}

export function installWebCompatPolyfills(target: object = globalThis): void {
  const g = target as AnyRecord;

  const ArrayBufferCtor = g.ArrayBuffer as ArrayBufferConstructor | undefined;
  const SharedArrayBufferCtor = g.SharedArrayBuffer as (new (length: number) => SharedArrayBuffer) | undefined;
  const DataViewCtor = g.DataView as DataViewConstructor | undefined;
  const arrayBufferProto = ArrayBufferCtor?.prototype as unknown as AnyRecord | undefined;
  const arrayBufferByteLengthGetter = arrayBufferProto
    ? Object.getOwnPropertyDescriptor(arrayBufferProto, "byteLength")?.get
    : undefined;
  const arrayBufferDetachedGetter = arrayBufferProto
    ? Object.getOwnPropertyDescriptor(arrayBufferProto, "detached")?.get
    : undefined;
  const arrayBufferResizableGetter = arrayBufferProto
    ? Object.getOwnPropertyDescriptor(arrayBufferProto, "resizable")?.get
    : undefined;
  const arrayBufferMaxByteLengthGetter = arrayBufferProto
    ? Object.getOwnPropertyDescriptor(arrayBufferProto, "maxByteLength")?.get
    : undefined;

  const isBufferDetached = (buffer: ArrayBufferLike): boolean => {
    if (typeof SharedArrayBufferCtor === "function" && buffer instanceof SharedArrayBufferCtor) {
      return false;
    }
    if (typeof arrayBufferDetachedGetter === "function") {
      return Boolean(arrayBufferDetachedGetter.call(buffer));
    }
    if (typeof DataViewCtor === "function") {
      try {
        new DataViewCtor(buffer);
        return false;
      } catch {
        return true;
      }
    }
    return false;
  };

  const ArrayCtor = g.Array as ArrayConstructor | undefined;
  const arrayProto = ArrayCtor?.prototype as AnyRecord | undefined;
  if (arrayProto) {
    if (typeof arrayProto.toSorted !== "function") {
      defineMethod(
        arrayProto,
        "toSorted",
        function toSorted(this: unknown, compareFn?: (a: unknown, b: unknown) => number) {
          if (compareFn !== undefined) {
            assertCallable(compareFn, "compareFn");
          }
          const obj = requireObjectCoercible(this, "Array.prototype.toSorted") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          const copy = new Array<unknown>(len);
          for (let i = 0; i < len; i += 1) {
            copy[i] = obj[i];
          }
          return Array.prototype.sort.call(copy, compareFn);
        },
        "Array.prototype.toSorted",
      );
    }

    if (typeof arrayProto.toReversed !== "function") {
      defineMethod(
        arrayProto,
        "toReversed",
        function toReversed(this: unknown) {
          const obj = requireObjectCoercible(this, "Array.prototype.toReversed") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          const copy = new Array<unknown>(len);
          for (let i = 0; i < len; i += 1) {
            copy[i] = obj[len - 1 - i];
          }
          return copy;
        },
        "Array.prototype.toReversed",
      );
    }

    if (typeof arrayProto.toSpliced !== "function") {
      defineMethod(
        arrayProto,
        "toSpliced",
        function toSpliced(this: unknown, start?: unknown, deleteCount?: unknown, ...items: unknown[]) {
          const obj = requireObjectCoercible(this, "Array.prototype.toSpliced") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          const relativeStart = toIntegerOrInfinity(start);
          const actualStart =
            relativeStart === -Infinity
              ? 0
              : relativeStart < 0
                ? Math.max(len + relativeStart, 0)
                : Math.min(relativeStart, len);
          const insertCount = items.length;
          let actualDeleteCount: number;
          if (arguments.length === 0) {
            actualDeleteCount = 0;
          } else if (arguments.length === 1) {
            actualDeleteCount = len - actualStart;
          } else {
            const dc = toIntegerOrInfinity(deleteCount);
            actualDeleteCount = Math.min(Math.max(dc, 0), len - actualStart);
          }
          const newLen = len + insertCount - actualDeleteCount;
          if (newLen > MAX_SAFE_INTEGER) {
            throw new TypeError("Array length exceeds maximum safe integer");
          }
          const result = new Array<unknown>(newLen);
          let outIdx = 0;
          for (let i = 0; i < actualStart; i += 1) {
            result[outIdx++] = obj[i];
          }
          for (let i = 0; i < insertCount; i += 1) {
            result[outIdx++] = items[i];
          }
          for (let i = actualStart + actualDeleteCount; i < len; i += 1) {
            result[outIdx++] = obj[i];
          }
          return result;
        },
        "Array.prototype.toSpliced",
      );
    }

    if (typeof arrayProto.with !== "function") {
      defineMethod(
        arrayProto,
        "with",
        function arrayWith(this: unknown, index: unknown, value: unknown) {
          const obj = requireObjectCoercible(this, "Array.prototype.with") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          const relativeIndex = toIntegerOrInfinity(index);
          const actualIndex = relativeIndex >= 0 ? relativeIndex : len + relativeIndex;
          if (actualIndex >= len || actualIndex < 0) {
            throw new RangeError(`Invalid index: ${String(index)}`);
          }
          const copy = new Array<unknown>(len);
          for (let i = 0; i < len; i += 1) {
            copy[i] = i === actualIndex ? value : obj[i];
          }
          return copy;
        },
        "Array.prototype.with",
      );
    }

    if (typeof arrayProto.findLast !== "function") {
      defineMethod(
        arrayProto,
        "findLast",
        function findLast(
          this: unknown,
          predicate: (value: unknown, index: number, obj: unknown) => unknown,
          thisArg?: unknown,
        ) {
          const obj = requireObjectCoercible(this, "Array.prototype.findLast") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          assertCallable(predicate, "predicate");
          for (let i = len - 1; i >= 0; i -= 1) {
            const val = obj[i];
            if (predicate.call(thisArg, val, i, obj)) {
              return val;
            }
          }
          return undefined;
        },
        "Array.prototype.findLast",
      );
    }

    if (typeof arrayProto.findLastIndex !== "function") {
      defineMethod(
        arrayProto,
        "findLastIndex",
        function findLastIndex(
          this: unknown,
          predicate: (value: unknown, index: number, obj: unknown) => unknown,
          thisArg?: unknown,
        ) {
          const obj = requireObjectCoercible(this, "Array.prototype.findLastIndex") as Record<number, unknown> & {
            length: unknown;
          };
          const len = toLength(obj.length);
          assertCallable(predicate, "predicate");
          for (let i = len - 1; i >= 0; i -= 1) {
            const val = obj[i];
            if (predicate.call(thisArg, val, i, obj)) {
              return i;
            }
          }
          return -1;
        },
        "Array.prototype.findLastIndex",
      );
    }
  }

  const Uint8ArrayCtor = g.Uint8Array as Uint8ArrayConstructor | undefined;
  const typedArrayProto = Uint8ArrayCtor
    ? (Object.getPrototypeOf(Uint8ArrayCtor.prototype) as AnyRecord | null)
    : null;
  const typedArrayTagGetter = typedArrayProto
    ? Object.getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag)?.get
    : undefined;
  const typedArrayLengthGetter = typedArrayProto
    ? Object.getOwnPropertyDescriptor(typedArrayProto, "length")?.get
    : undefined;
  const typedArrayBufferGetter = typedArrayProto
    ? Object.getOwnPropertyDescriptor(typedArrayProto, "buffer")?.get
    : undefined;
  const typedArraySort = typedArrayProto?.sort as
    | ((this: TypedArrayInstance, compareFn?: (a: unknown, b: unknown) => number) => TypedArrayInstance)
    | undefined;

  const validateTypedArray = (
    value: unknown,
    methodName: string,
  ): { readonly ta: TypedArrayInstance; readonly tag: string; readonly len: number; readonly Ctor: TypedArrayConstructor } => {
    const tag = typeof typedArrayTagGetter === "function" ? typedArrayTagGetter.call(value) : undefined;
    if (typeof tag !== "string") {
      throw new TypeError(`${methodName} called on non-TypedArray`);
    }
    const buffer = typeof typedArrayBufferGetter === "function" ? (typedArrayBufferGetter.call(value) as ArrayBufferLike) : null;
    if (!buffer || isBufferDetached(buffer)) {
      throw new TypeError(`${methodName} called on detached TypedArray`);
    }
    const len = typeof typedArrayLengthGetter === "function" ? Number(typedArrayLengthGetter.call(value)) : 0;
    const Ctor = g[tag];
    if (typeof Ctor !== "function") {
      throw new TypeError(`Unsupported TypedArray constructor: ${tag}`);
    }
    return { ta: value as TypedArrayInstance, tag, len, Ctor: Ctor as TypedArrayConstructor };
  };

  if (typedArrayProto) {
    if (typeof typedArrayProto.toSorted !== "function") {
      defineMethod(
        typedArrayProto,
        "toSorted",
        function typedToSorted(this: unknown, compareFn?: (a: unknown, b: unknown) => number) {
          if (compareFn !== undefined) {
            assertCallable(compareFn, "compareFn");
          }
          const { ta, len, Ctor } = validateTypedArray(this, "TypedArray.prototype.toSorted");
          const copy = new Ctor(len);
          for (let i = 0; i < len; i += 1) {
            (copy as unknown as Record<number, unknown>)[i] = (ta as unknown as Record<number, unknown>)[i];
          }
          return typedArraySort!.call(copy, compareFn);
        },
        "TypedArray.prototype.toSorted",
      );
    }

    if (typeof typedArrayProto.toReversed !== "function") {
      defineMethod(
        typedArrayProto,
        "toReversed",
        function typedToReversed(this: unknown) {
          const { ta, len, Ctor } = validateTypedArray(this, "TypedArray.prototype.toReversed");
          const copy = new Ctor(len);
          for (let i = 0; i < len; i += 1) {
            (copy as unknown as Record<number, unknown>)[i] = (ta as unknown as Record<number, unknown>)[
              len - 1 - i
            ];
          }
          return copy;
        },
        "TypedArray.prototype.toReversed",
      );
    }

    if (typeof typedArrayProto.with !== "function") {
      defineMethod(
        typedArrayProto,
        "with",
        function typedWith(this: unknown, index: unknown, value: unknown) {
          const { ta, tag, len, Ctor } = validateTypedArray(this, "TypedArray.prototype.with");
          const relativeIndex = toIntegerOrInfinity(index);
          const actualIndex = relativeIndex >= 0 ? relativeIndex : len + relativeIndex;
          const isBigInt = tag === "BigInt64Array" || tag === "BigUint64Array";
          const numericValue = isBigInt ? toBigInt(value) : toNumber(value);
          const buffer = typedArrayBufferGetter?.call(ta) as ArrayBufferLike | undefined;
          const liveLen = buffer && !isBufferDetached(buffer) ? Number(typedArrayLengthGetter!.call(ta)) : 0;
          if (actualIndex < 0 || actualIndex >= liveLen || (buffer && isBufferDetached(buffer))) {
            throw new RangeError(`Invalid index: ${String(index)}`);
          }
          const copy = new Ctor(len);
          for (let i = 0; i < len; i += 1) {
            (copy as unknown as Record<number, unknown>)[i] =
              i === actualIndex ? numericValue : (ta as unknown as Record<number, unknown>)[i];
          }
          return copy;
        },
        "TypedArray.prototype.with",
      );
    }

    if (typeof typedArrayProto.findLast !== "function") {
      defineMethod(
        typedArrayProto,
        "findLast",
        function typedFindLast(
          this: unknown,
          predicate: (value: unknown, index: number, obj: unknown) => unknown,
          thisArg?: unknown,
        ) {
          const { ta, len } = validateTypedArray(this, "TypedArray.prototype.findLast");
          assertCallable(predicate, "predicate");
          for (let i = len - 1; i >= 0; i -= 1) {
            const val = (ta as unknown as Record<number, unknown>)[i];
            if (predicate.call(thisArg, val, i, ta)) {
              return val;
            }
          }
          return undefined;
        },
        "TypedArray.prototype.findLast",
      );
    }

    if (typeof typedArrayProto.findLastIndex !== "function") {
      defineMethod(
        typedArrayProto,
        "findLastIndex",
        function typedFindLastIndex(
          this: unknown,
          predicate: (value: unknown, index: number, obj: unknown) => unknown,
          thisArg?: unknown,
        ) {
          const { ta, len } = validateTypedArray(this, "TypedArray.prototype.findLastIndex");
          assertCallable(predicate, "predicate");
          for (let i = len - 1; i >= 0; i -= 1) {
            const val = (ta as unknown as Record<number, unknown>)[i];
            if (predicate.call(thisArg, val, i, ta)) {
              return i;
            }
          }
          return -1;
        },
        "TypedArray.prototype.findLastIndex",
      );
    }
  }

  const ObjectCtor = g.Object as (ObjectConstructor & AnyRecord) | undefined;
  if (ObjectCtor && typeof ObjectCtor.groupBy !== "function") {
    defineMethod(
      ObjectCtor,
      "groupBy",
      function groupBy(items: Iterable<unknown>, callbackfn: (item: unknown, index: number) => PropertyKey) {
        requireObjectCoercible(items, "Object.groupBy");
        assertCallable(callbackfn, "callbackfn");
        const groups = Object.create(null) as Record<PropertyKey, unknown[]>;
        let index = 0;
        for (const item of items) {
          const key = toPropertyKey(callbackfn(item, index));
          if (groups[key] === undefined) {
            groups[key] = [item];
          } else {
            groups[key]!.push(item);
          }
          index += 1;
        }
        return groups;
      },
      "Object.groupBy",
    );
  }

  const MapCtor = g.Map as (MapConstructor & AnyRecord) | undefined;
  if (MapCtor) {
    const nativeMapHas = MapCtor.prototype.has;
    const nativeMapGet = MapCtor.prototype.get;
    const nativeMapSet = MapCtor.prototype.set;

    if (typeof MapCtor.groupBy !== "function") {
      defineMethod(
        MapCtor,
        "groupBy",
        function groupBy(items: Iterable<unknown>, callbackfn: (item: unknown, index: number) => unknown) {
          requireObjectCoercible(items, "Map.groupBy");
          assertCallable(callbackfn, "callbackfn");
          const groups = new MapCtor<unknown, unknown[]>();
          let index = 0;
          for (const item of items) {
            const rawKey = callbackfn(item, index);
            const key = Object.is(rawKey, -0) ? 0 : rawKey;
            const list = groups.get(key);
            if (list === undefined) {
              groups.set(key, [item]);
            } else {
              list.push(item);
            }
            index += 1;
          }
          return groups;
        },
        "Map.groupBy",
      );
    }

    const mapProto = MapCtor.prototype as unknown as AnyRecord;
    if (typeof mapProto.getOrInsert !== "function") {
      defineMethod(
        mapProto,
        "getOrInsert",
        function getOrInsert(this: Map<unknown, unknown>, key: unknown, defaultValue: unknown) {
          const canonicalKey = Object.is(key, -0) ? 0 : key;
          if (nativeMapHas.call(this, canonicalKey)) {
            return nativeMapGet.call(this, canonicalKey);
          }
          nativeMapSet.call(this, canonicalKey, defaultValue);
          return defaultValue;
        },
        "Map.prototype.getOrInsert",
      );
    }
    if (typeof mapProto.getOrInsertComputed !== "function") {
      defineMethod(
        mapProto,
        "getOrInsertComputed",
        function getOrInsertComputed(
          this: Map<unknown, unknown>,
          key: unknown,
          callbackfn: (key: unknown) => unknown,
        ) {
          const canonicalKey = Object.is(key, -0) ? 0 : key;
          if (nativeMapHas.call(this, canonicalKey)) {
            assertCallable(callbackfn, "callbackfn");
            return nativeMapGet.call(this, canonicalKey);
          }
          assertCallable(callbackfn, "callbackfn");
          const value = callbackfn(canonicalKey);
          nativeMapSet.call(this, canonicalKey, value);
          return value;
        },
        "Map.prototype.getOrInsertComputed",
      );
    }
  }

  const WeakMapCtor = g.WeakMap as (WeakMapConstructor & AnyRecord) | undefined;
  if (WeakMapCtor) {
    const nativeWeakMapHas = WeakMapCtor.prototype.has;
    const nativeWeakMapGet = WeakMapCtor.prototype.get;
    const nativeWeakMapSet = WeakMapCtor.prototype.set;
    const weakMapProto = WeakMapCtor.prototype as unknown as AnyRecord;

    if (typeof weakMapProto.getOrInsert !== "function") {
      defineMethod(
        weakMapProto,
        "getOrInsert",
        function getOrInsert(this: WeakMap<object, unknown>, key: object, defaultValue: unknown) {
          nativeWeakMapHas.call(this, {} as object);
          if (!canBeHeldWeakly(key)) {
            throw new TypeError("Invalid value used as weak map key");
          }
          if (nativeWeakMapHas.call(this, key)) {
            return nativeWeakMapGet.call(this, key);
          }
          nativeWeakMapSet.call(this, key, defaultValue);
          return defaultValue;
        },
        "WeakMap.prototype.getOrInsert",
      );
    }
    if (typeof weakMapProto.getOrInsertComputed !== "function") {
      defineMethod(
        weakMapProto,
        "getOrInsertComputed",
        function getOrInsertComputed(
          this: WeakMap<object, unknown>,
          key: object,
          callbackfn: (key: object) => unknown,
        ) {
          nativeWeakMapHas.call(this, {} as object);
          if (!canBeHeldWeakly(key)) {
            throw new TypeError("Invalid value used as weak map key");
          }
          assertCallable(callbackfn, "callbackfn");
          if (nativeWeakMapHas.call(this, key)) {
            return nativeWeakMapGet.call(this, key);
          }
          const value = callbackfn(key);
          nativeWeakMapSet.call(this, key, value);
          return value;
        },
        "WeakMap.prototype.getOrInsertComputed",
      );
    }
  }

  const PromiseCtor = g.Promise as (PromiseConstructor & AnyRecord) | undefined;
  if (PromiseCtor) {
    if (typeof PromiseCtor.withResolvers !== "function") {
      defineMethod(
        PromiseCtor,
        "withResolvers",
        function withResolvers<T>(this: unknown) {
          return createPromiseCapability<T>(this);
        },
        "Promise.withResolvers",
      );
    }

    if (typeof PromiseCtor.try !== "function") {
      defineMethod(
        PromiseCtor,
        "try",
        function promiseTry<T>(
          this: unknown,
          callbackfn: (...args: unknown[]) => T | PromiseLike<T>,
          ...args: unknown[]
        ) {
          const { promise, resolve, reject } = createPromiseCapability<T>(this);
          let result: T | PromiseLike<T>;
          let threw = false;
          let error: unknown;
          try {
            result = callbackfn(...args);
          } catch (err) {
            threw = true;
            error = err;
          }
          if (threw) {
            reject(error);
          } else {
            resolve(result!);
          }
          return promise;
        },
        "Promise.try",
      );
    }
  }

  const StringCtor = g.String as StringConstructor | undefined;
  const stringProto = StringCtor?.prototype as unknown as AnyRecord | undefined;
  if (stringProto) {
    if (typeof stringProto.isWellFormed !== "function") {
      defineMethod(
        stringProto,
        "isWellFormed",
        function isWellFormed(this: unknown): boolean {
          requireObjectCoercible(this, "String.prototype.isWellFormed");
          const str = String(this);
          for (let i = 0; i < str.length; i += 1) {
            const code = str.charCodeAt(i);
            if (code >= 0xd800 && code <= 0xdbff) {
              const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
              if (next < 0xdc00 || next > 0xdfff) return false;
              i += 1;
            } else if (code >= 0xdc00 && code <= 0xdfff) {
              return false;
            }
          }
          return true;
        },
        "String.prototype.isWellFormed",
      );
    }

    if (typeof stringProto.toWellFormed !== "function") {
      defineMethod(
        stringProto,
        "toWellFormed",
        function toWellFormed(this: unknown): string {
          requireObjectCoercible(this, "String.prototype.toWellFormed");
          const str = String(this);
          let out = "";
          for (let i = 0; i < str.length; i += 1) {
            const code = str.charCodeAt(i);
            if (code >= 0xd800 && code <= 0xdbff) {
              const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
              if (next >= 0xdc00 && next <= 0xdfff) {
                out += str[i]! + str[i + 1]!;
                i += 1;
              } else {
                out += "\ufffd";
              }
            } else if (code >= 0xdc00 && code <= 0xdfff) {
              out += "\ufffd";
            } else {
              out += str[i]!;
            }
          }
          return out;
        },
        "String.prototype.toWellFormed",
      );
    }
  }

  const SetCtor = g.Set as SetConstructor | undefined;
  const setProto = SetCtor?.prototype as (Set<unknown> & AnyRecord) | undefined;
  if (SetCtor && setProto) {
    const nativeSetHas = SetCtor.prototype.has;
    const nativeSetValues = SetCtor.prototype.values;
    const nativeSetSizeGetter = Object.getOwnPropertyDescriptor(SetCtor.prototype, "size")?.get;
    const assertSetReceiver = (value: unknown): Set<unknown> => {
      nativeSetHas.call(value, undefined);
      return value as Set<unknown>;
    };
    const cloneSet = (source: Set<unknown>): Set<unknown> => {
      const copy = new SetCtor<unknown>();
      for (const value of nativeSetValues.call(source)) {
        copy.add(value);
      }
      return copy;
    };
    const getSetSize = (source: Set<unknown>): number =>
      typeof nativeSetSizeGetter === "function" ? Number(nativeSetSizeGetter.call(source)) : source.size;

    if (typeof setProto.union !== "function") {
      defineMethod(
        setProto,
        "union",
        function union(this: unknown, other: unknown) {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          const open = openSetKeysIterator(record);
          const result = cloneSet(selfSet);
          consumeOpenIterator(open, (value) => {
            result.add(value);
          });
          return result;
        },
        "Set.prototype.union",
      );
    }

    if (typeof setProto.intersection !== "function") {
      defineMethod(
        setProto,
        "intersection",
        function intersection(this: unknown, other: unknown) {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          const result = new SetCtor<unknown>();
          if (getSetSize(selfSet) <= record.size) {
            for (const value of nativeSetValues.call(selfSet)) {
              if (record.has.call(record.set, value)) {
                result.add(value);
              }
            }
          } else {
            iterateSetKeys(record, (value) => {
              if (nativeSetHas.call(selfSet, value)) {
                result.add(value);
              }
            });
          }
          return result;
        },
        "Set.prototype.intersection",
      );
    }

    if (typeof setProto.difference !== "function") {
      defineMethod(
        setProto,
        "difference",
        function difference(this: unknown, other: unknown) {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          const result = cloneSet(selfSet);
          if (getSetSize(selfSet) <= record.size) {
            for (const value of Array.from(result)) {
              if (record.has.call(record.set, value)) {
                result.delete(value);
              }
            }
          } else {
            iterateSetKeys(record, (value) => {
              result.delete(value);
            });
          }
          return result;
        },
        "Set.prototype.difference",
      );
    }

    if (typeof setProto.symmetricDifference !== "function") {
      defineMethod(
        setProto,
        "symmetricDifference",
        function symmetricDifference(this: unknown, other: unknown) {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          const open = openSetKeysIterator(record);
          const result = cloneSet(selfSet);
          consumeOpenIterator(open, (value) => {
            const inSelf = nativeSetHas.call(selfSet, value);
            if (result.has(value)) {
              if (inSelf) result.delete(value);
            } else if (!inSelf) {
              result.add(value);
            }
          });
          return result;
        },
        "Set.prototype.symmetricDifference",
      );
    }

    if (typeof setProto.isSubsetOf !== "function") {
      defineMethod(
        setProto,
        "isSubsetOf",
        function isSubsetOf(this: unknown, other: unknown): boolean {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          if (getSetSize(selfSet) > record.size) return false;
          for (const value of nativeSetValues.call(selfSet)) {
            if (!record.has.call(record.set, value)) return false;
          }
          return true;
        },
        "Set.prototype.isSubsetOf",
      );
    }

    if (typeof setProto.isSupersetOf !== "function") {
      defineMethod(
        setProto,
        "isSupersetOf",
        function isSupersetOf(this: unknown, other: unknown): boolean {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          if (getSetSize(selfSet) < record.size) return false;
          let superset = true;
          iterateSetKeys(record, (value) => {
            if (!nativeSetHas.call(selfSet, value)) {
              superset = false;
              return false;
            }
          });
          return superset;
        },
        "Set.prototype.isSupersetOf",
      );
    }

    if (typeof setProto.isDisjointFrom !== "function") {
      defineMethod(
        setProto,
        "isDisjointFrom",
        function isDisjointFrom(this: unknown, other: unknown): boolean {
          const selfSet = assertSetReceiver(this);
          const record = getSetRecord(other);
          if (getSetSize(selfSet) <= record.size) {
            for (const value of nativeSetValues.call(selfSet)) {
              if (record.has.call(record.set, value)) return false;
            }
            return true;
          }
          let disjoint = true;
          iterateSetKeys(record, (value) => {
            if (nativeSetHas.call(selfSet, value)) {
              disjoint = false;
              return false;
            }
          });
          return disjoint;
        },
        "Set.prototype.isDisjointFrom",
      );
    }
  }

  const URLCtor = g.URL as (typeof URL & AnyRecord) | undefined;
  if (URLCtor) {
    if (typeof URLCtor.parse !== "function") {
      defineMethod(
        URLCtor,
        "parse",
        function parse(url: unknown, base?: unknown): URL | null {
          if (arguments.length < 1) {
            throw new TypeError("URL.parse requires at least 1 argument");
          }
          const urlStr = `${url as string}`;
          const baseStr = arguments.length >= 2 && base !== undefined ? `${base as string}` : undefined;
          try {
            return baseStr !== undefined ? new URLCtor(urlStr, baseStr) : new URLCtor(urlStr);
          } catch {
            return null;
          }
        },
        "URL.parse",
      );
    }

    if (typeof URLCtor.canParse !== "function") {
      defineMethod(
        URLCtor,
        "canParse",
        function canParse(url: unknown, base?: unknown): boolean {
          if (arguments.length < 1) {
            throw new TypeError("URL.canParse requires at least 1 argument");
          }
          const urlStr = `${url as string}`;
          const baseStr = arguments.length >= 2 && base !== undefined ? `${base as string}` : undefined;
          try {
            if (baseStr !== undefined) {
              new URLCtor(urlStr, baseStr);
            } else {
              new URLCtor(urlStr);
            }
            return true;
          } catch {
            return false;
          }
        },
        "URL.canParse",
      );
    }
  }

  const URLSearchParamsCtor = g.URLSearchParams as typeof URLSearchParams | undefined;
  if (
    URLSearchParamsCtor?.prototype &&
    !Object.getOwnPropertyDescriptor(URLSearchParamsCtor.prototype, "size")
  ) {
    Object.defineProperty(URLSearchParamsCtor.prototype, "size", {
      get(this: URLSearchParams) {
        let count = 0;
        this.forEach(() => {
          count += 1;
        });
        return count;
      },
      enumerable: false,
      configurable: true,
    });
    installedPolyfills.add("URLSearchParams.prototype.size");
  }

  const AbortSignalCtor = g.AbortSignal as (typeof AbortSignal & AnyRecord) | undefined;
  const AbortControllerCtor = g.AbortController as typeof AbortController | undefined;
  if (AbortSignalCtor && AbortControllerCtor) {
    if (typeof AbortSignalCtor.any !== "function") {
      defineMethod(
        AbortSignalCtor,
        "any",
        function any(signals: Iterable<AbortSignal>): AbortSignal {
          if ((typeof signals !== "object" && typeof signals !== "function") || signals === null) {
            throw new TypeError("AbortSignal.any requires an iterable of AbortSignal instances");
          }
          const iterMethod = (signals as { [Symbol.iterator]?: unknown })[Symbol.iterator];
          if (typeof iterMethod !== "function") {
            throw new TypeError("AbortSignal.any requires an iterable of AbortSignal instances");
          }
          const iterator = iterMethod.call(signals);
          if ((typeof iterator !== "object" && typeof iterator !== "function") || iterator === null) {
            throw new TypeError("AbortSignal.any requires an iterable of AbortSignal instances");
          }
          const nextFn = (iterator as { next?: unknown }).next;
          if (typeof nextFn !== "function") {
            throw new TypeError("AbortSignal.any requires an iterable of AbortSignal instances");
          }
          const list: Array<AbortSignal> = [];
          while (true) {
            const step = nextFn.call(iterator);
            if ((typeof step !== "object" && typeof step !== "function") || step === null) {
              throw new TypeError("Iterator result is not an object");
            }
            if (step.done) break;
            const candidate = step.value;
            if (!(candidate instanceof AbortSignalCtor)) {
              try {
                const returnFn = (iterator as { return?: unknown }).return;
                if (typeof returnFn === "function") {
                  returnFn.call(iterator);
                }
              } catch {
              }
              throw new TypeError("AbortSignal.any expects an iterable of AbortSignal instances");
            }
            list.push(candidate);
          }
          const controller = new AbortControllerCtor();
          for (const signal of list) {
            if (signal.aborted) {
              controller.abort(signal.reason);
              return controller.signal;
            }
          }
          const uniqueSignals = Array.from(new Set(list));
          if (uniqueSignals.length === 0) {
            return controller.signal;
          }
          const dependentSignal = controller.signal;
          const entries: Array<CleanupEntry> = [];
          const unregisterToken = {};
          abortAnyControllers.set(dependentSignal, controller);
          abortAnySourceLinks.set(dependentSignal, uniqueSignals);
          instrumentDependentAbortSignal(dependentSignal);
          if (typeof WeakRef === "function") {
            const signalRef = new WeakRef(dependentSignal);
            for (const sourceSignal of uniqueSignals) {
              const onAbort = createAbortAnyWeakListener(sourceSignal, signalRef, entries, unregisterToken);
              addSourceAbortListener(sourceSignal, onAbort);
              entries.push({ signal: sourceSignal, listener: onAbort });
            }
            abortAnyRegistry?.register(dependentSignal, entries, unregisterToken);
          } else {
            for (const sourceSignal of uniqueSignals) {
              const onAbort = createAbortAnyStrongListener(sourceSignal, controller, entries, unregisterToken);
              addSourceAbortListener(sourceSignal, onAbort);
              entries.push({ signal: sourceSignal, listener: onAbort });
            }
          }
          return dependentSignal;
        },
        "AbortSignal.any",
      );

      const currentFetch = g.fetch as (typeof fetch & { __xtworkAbortAnyWrapped?: boolean }) | undefined;
      if (typeof currentFetch === "function" && !currentFetch.__xtworkAbortAnyWrapped) {
        const wrappedFetch = function fetch(
          this: unknown,
          input: RequestInfo | URL,
          init?: RequestInit,
        ): Promise<Response> {
          let initSignal: AbortSignal | null | undefined;
          let forwardedInit: RequestInit | undefined = init;
          let reqSignal: AbortSignal | undefined;
          let retainedInit: AbortSignal | null = null;
          let retainedReq: AbortSignal | null = null;
          try {
            if (init !== undefined && init !== null && typeof init === "object" && "signal" in init) {
              initSignal = init.signal;
              forwardedInit = forwardObjectWithProps(init, { signal: initSignal });
            }
            const RequestRef = g.Request as typeof Request | undefined;
            if (typeof RequestRef === "function" && input instanceof RequestRef) {
              reqSignal = abortAnyRequestSignals.get(input) ?? resolveTrackedAbortAnySignal(input.signal);
            }
            retainedInit = retainAbortAnySignal(initSignal);
            const resolvedReq = resolveTrackedAbortAnySignal(reqSignal);
            retainedReq = resolvedReq && resolvedReq !== retainedInit ? retainAbortAnySignal(resolvedReq) : null;
            const result =
              arguments.length >= 2
                ? currentFetch.call(this, input, forwardedInit)
                : currentFetch.call(this, input);
            if ((retainedInit || retainedReq) && result && typeof result.then === "function") {
              const linked: Array<AbortSignal> = [];
              if (retainedInit) linked.push(retainedInit);
              if (retainedReq) linked.push(retainedReq);
              const release = () => {
                if (retainedInit) releaseAbortAnySignal(retainedInit);
                if (retainedReq) releaseAbortAnySignal(retainedReq);
              };
              result.then(
                (response) => {
                  if (response && typeof response === "object" && linked.length > 0) {
                    abortAnyResponseSignals.set(response, linked);
                    const body = response.body;
                    if (body) {
                      abortAnyStreamSignals.set(body as ReadableStream<unknown>, linked);
                    }
                  }
                  release();
                },
                release,
              );
            } else if (retainedInit || retainedReq) {
              if (retainedInit) releaseAbortAnySignal(retainedInit);
              if (retainedReq) releaseAbortAnySignal(retainedReq);
            }
            return result;
          } catch (err) {
            if (retainedInit) releaseAbortAnySignal(retainedInit);
            if (retainedReq) releaseAbortAnySignal(retainedReq);
            return Promise.reject(err);
          }
        } as typeof fetch & { __xtworkAbortAnyWrapped?: boolean };
        wrappedFetch.__xtworkAbortAnyWrapped = true;
        defineMethod(g, "fetch", wrappedFetch);
      }

      const currentRequest = g.Request as (typeof Request & { __xtworkAbortAnyWrapped?: boolean }) | undefined;
      if (typeof currentRequest === "function" && !currentRequest.__xtworkAbortAnyWrapped) {
        const WrappedRequest = new Proxy(currentRequest, {
          construct(target, argArray, newTarget) {
            const init = argArray[1] as RequestInit | undefined;
            let initSignal: AbortSignal | null | undefined;
            let hasInitSignal = false;
            let nextArgs = argArray;
            if (init !== undefined && init !== null && typeof init === "object" && "signal" in init) {
              initSignal = init.signal;
              hasInitSignal = initSignal !== undefined;
              nextArgs = [...argArray];
              nextArgs[1] = forwardObjectWithProps(init, { signal: initSignal });
            }
            const instance = Reflect.construct(target, nextArgs, newTarget) as Request;
            let tracked = resolveTrackedAbortAnySignal(initSignal);
            if (!tracked && !hasInitSignal) {
              const input = argArray[0];
              if (input instanceof target) {
                tracked = abortAnyRequestSignals.get(input) ?? resolveTrackedAbortAnySignal(input.signal);
              }
            }
            if (tracked) {
              abortAnyRequestSignals.set(instance, tracked);
              if (instance.signal && instance.signal !== tracked) {
                abortAnyDerivedSignals.set(instance.signal, tracked);
              }
            }
            return instance;
          },
        }) as typeof Request & { __xtworkAbortAnyWrapped?: boolean };
        Object.defineProperty(WrappedRequest, "__xtworkAbortAnyWrapped", {
          value: true,
          enumerable: false,
          configurable: true,
        });
        defineMethod(g, "Request", WrappedRequest);

        const reqProto = currentRequest.prototype as unknown as AnyRecord;
        const baseReqClone = reqProto.clone as
          | ((this: Request) => Request) & { __xtworkAbortAnyWrapped?: boolean }
          | undefined;
        if (typeof baseReqClone === "function" && !baseReqClone.__xtworkAbortAnyWrapped) {
          const wrappedReqClone = function clone(this: Request): Request {
            const cloned = baseReqClone.call(this);
            const tracked = abortAnyRequestSignals.get(this) ?? resolveTrackedAbortAnySignal(this.signal);
            if (tracked) {
              abortAnyRequestSignals.set(cloned, tracked);
              if (cloned.signal && cloned.signal !== tracked) {
                abortAnyDerivedSignals.set(cloned.signal, tracked);
              }
            }
            return cloned;
          } as ((this: Request) => Request) & { __xtworkAbortAnyWrapped?: boolean };
          wrappedReqClone.__xtworkAbortAnyWrapped = true;
          defineMethod(reqProto, "clone", wrappedReqClone);
        }
      }

      const CurrentResponse = g.Response as typeof Response | undefined;
      if (CurrentResponse?.prototype) {
        const resProto = CurrentResponse.prototype as unknown as AnyRecord;
        const baseResClone = resProto.clone as
          | ((this: Response) => Response) & { __xtworkAbortAnyWrapped?: boolean }
          | undefined;
        if (typeof baseResClone === "function" && !baseResClone.__xtworkAbortAnyWrapped) {
          const wrappedResClone = function clone(this: Response): Response {
            const cloned = baseResClone.call(this);
            const linked = abortAnyResponseSignals.get(this);
            if (linked) {
              abortAnyResponseSignals.set(cloned, linked);
              if (cloned.body) {
                abortAnyStreamSignals.set(cloned.body as ReadableStream<unknown>, linked);
              }
            }
            return cloned;
          } as ((this: Response) => Response) & { __xtworkAbortAnyWrapped?: boolean };
          wrappedResClone.__xtworkAbortAnyWrapped = true;
          defineMethod(resProto, "clone", wrappedResClone);
        }

        for (const methodName of ["text", "arrayBuffer", "json", "blob", "formData", "bytes"] as const) {
          const baseMethod = resProto[methodName] as
            | ((this: Response) => Promise<unknown>) & { __xtworkAbortAnyWrapped?: boolean }
            | undefined;
          if (typeof baseMethod === "function" && !baseMethod.__xtworkAbortAnyWrapped) {
            const wrappedBodyMethod = function (this: Response): Promise<unknown> {
              const linked = abortAnyResponseSignals.get(this);
              const retained = retainAbortAnySignals(linked);
              const clearLinks = () => {
                abortAnyResponseSignals.delete(this);
                if (this.body) {
                  abortAnyStreamSignals.delete(this.body as ReadableStream<unknown>);
                }
              };
              let promise: Promise<unknown>;
              try {
                promise = baseMethod.apply(this, arguments as unknown as []);
              } catch (err) {
                clearLinks();
                if (retained.length > 0) releaseAbortAnySignals(retained);
                throw err;
              }
              if (linked && promise && typeof promise.then === "function") {
                const done = () => {
                  clearLinks();
                  if (retained.length > 0) releaseAbortAnySignals(retained);
                };
                promise.then(done, done);
              } else if (linked) {
                clearLinks();
                if (retained.length > 0) releaseAbortAnySignals(retained);
              }
              return promise;
            } as ((this: Response) => Promise<unknown>) & { __xtworkAbortAnyWrapped?: boolean };
            wrappedBodyMethod.__xtworkAbortAnyWrapped = true;
            defineMethod(resProto, methodName, wrappedBodyMethod);
          }
        }
      }

      const CurrentReadableStream = g.ReadableStream as typeof ReadableStream | undefined;
      if (CurrentReadableStream?.prototype) {
        const rsProto = CurrentReadableStream.prototype as unknown as AnyRecord;
        const baseGetReader = rsProto.getReader as
          | ((this: ReadableStream<unknown>, options?: unknown) => ReadableStreamDefaultReader<unknown>) & {
              __xtworkAbortAnyWrapped?: boolean;
            }
          | undefined;
        if (typeof baseGetReader === "function" && !baseGetReader.__xtworkAbortAnyWrapped) {
          const wrappedGetReader = function getReader(
            this: ReadableStream<unknown>,
            options?: unknown,
          ): ReadableStreamDefaultReader<unknown> {
            const stream = this;
            const reader =
              arguments.length > 0 ? baseGetReader.call(stream, options) : baseGetReader.call(stream);
            const linked = abortAnyStreamSignals.get(stream);
            if (linked && reader && typeof reader.read === "function") {
              const baseRead = reader.read.bind(reader) as (
                ...args: unknown[]
              ) => Promise<ReadableStreamReadResult<unknown>>;
              Object.defineProperty(reader, "read", {
                value: (...readArgs: unknown[]) => {
                  const currentLinked = abortAnyStreamSignals.get(stream);
                  const retained = retainAbortAnySignals(currentLinked);
                  let readPromise: Promise<ReadableStreamReadResult<unknown>>;
                  try {
                    readPromise = baseRead(...readArgs);
                  } catch (err) {
                    if (retained.length > 0) releaseAbortAnySignals(retained);
                    throw err;
                  }
                  if (currentLinked && readPromise && typeof readPromise.then === "function") {
                    readPromise.then(
                      (res) => {
                        if (res?.done) {
                          abortAnyStreamSignals.delete(stream);
                        }
                        if (retained.length > 0) releaseAbortAnySignals(retained);
                      },
                      () => {
                        abortAnyStreamSignals.delete(stream);
                        if (retained.length > 0) releaseAbortAnySignals(retained);
                      },
                    );
                  } else if (retained.length > 0) {
                    releaseAbortAnySignals(retained);
                  }
                  return readPromise;
                },
                writable: true,
                enumerable: false,
                configurable: true,
              });
              if (typeof reader.cancel === "function") {
                const baseCancel = reader.cancel.bind(reader) as (...args: unknown[]) => Promise<void>;
                Object.defineProperty(reader, "cancel", {
                  value: (...cancelArgs: unknown[]) => {
                    abortAnyStreamSignals.delete(stream);
                    return baseCancel(...cancelArgs);
                  },
                  writable: true,
                  enumerable: false,
                  configurable: true,
                });
              }
            }
            return reader;
          } as ((this: ReadableStream<unknown>, options?: unknown) => ReadableStreamDefaultReader<unknown>) & {
            __xtworkAbortAnyWrapped?: boolean;
          };
          wrappedGetReader.__xtworkAbortAnyWrapped = true;
          defineMethod(rsProto, "getReader", wrappedGetReader);
        }
      }

      const EventTargetCtor = g.EventTarget as typeof EventTarget | undefined;
      const etProto = EventTargetCtor?.prototype as
        | (EventTarget & {
            addEventListener: typeof EventTarget.prototype.addEventListener & {
              __xtworkAbortAnyWrapped?: boolean;
            };
            removeEventListener: typeof EventTarget.prototype.removeEventListener & {
              __xtworkAbortAnyWrapped?: boolean;
            };
          })
        | undefined;
      if (etProto && typeof etProto.addEventListener === "function" && !etProto.addEventListener.__xtworkAbortAnyWrapped) {
        const baseAdd = etProto.addEventListener;
        const baseRemove = etProto.removeEventListener;
        const wrappedAdd = function addEventListener(
          this: EventTarget | undefined,
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | AddEventListenerOptions,
        ): void {
          let optSignal: AbortSignal | undefined;
          let trackedSignal: AbortSignal | undefined;
          let forwardedOptions: boolean | AddEventListenerOptions | undefined = options;
          let capture = false;
          let once = false;
          if (typeof options === "object" && options !== null) {
            const overrides: Record<string, unknown> = {};
            let hasOverride = false;
            if ("signal" in options) {
              optSignal = options.signal;
              overrides.signal = optSignal;
              hasOverride = true;
              trackedSignal = resolveTrackedAbortAnySignal(optSignal);
              if (listener && trackedSignal && !trackedSignal.aborted && !optSignal?.aborted) {
                if ("capture" in options) {
                  const rawCapture = options.capture;
                  capture = Boolean(rawCapture);
                  overrides.capture = rawCapture;
                }
                if ("once" in options) {
                  const rawOnce = options.once;
                  once = Boolean(rawOnce);
                  overrides.once = rawOnce;
                }
              }
            }
            if (hasOverride) {
              forwardedOptions = forwardObjectWithProps(options, overrides);
            }
          } else {
            capture = Boolean(options);
          }

          const resolvedTarget = (this === undefined || this === null ? g : this) as unknown as EventTarget;
          const canLookup =
            Boolean(listener) &&
            ((typeof resolvedTarget === "object" && resolvedTarget !== null) || typeof resolvedTarget === "function");
          const existing = canLookup
            ? abortAnyExternalTargets.get(resolvedTarget)?.get(type)?.get(listener!)?.get(capture)
            : undefined;
          const shouldTrack =
            canLookup &&
            Boolean(trackedSignal) &&
            !trackedSignal!.aborted &&
            !optSignal?.aborted;

          if (!shouldTrack || existing) {
            baseAdd.call(this as EventTarget, type, listener, forwardedOptions);
            return;
          }

          let onceCleanupListener: (() => void) | null = null;
          const onceCleanupBox: CleanupBox = { cleanup: null };
          if (once) {
            onceCleanupListener = createCleanupBoxListener(onceCleanupBox);
            abortAnyInternalListenerDepth += 1;
            try {
              baseAdd.call(this as EventTarget, type, onceCleanupListener, {
                once: true,
                capture,
                signal: optSignal!,
              });
            } finally {
              abortAnyInternalListenerDepth -= 1;
            }
          }

          abortAnyInternalListenerDepth += 1;
          try {
            baseAdd.call(this as EventTarget, type, listener, forwardedOptions);
          } catch (err) {
            if (onceCleanupListener && typeof baseRemove === "function") {
              baseRemove.call(this as EventTarget, type, onceCleanupListener, capture);
            }
            throw err;
          } finally {
            abortAnyInternalListenerDepth -= 1;
          }

          let cleaned = false;
          let entrySignal: AbortSignal | null = trackedSignal!;
          const targetRef = typeof WeakRef === "function" ? new WeakRef(resolvedTarget) : null;
          const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            const sig = entrySignal;
            entrySignal = null;
            onceCleanupBox.cleanup = null;
            if (sig) {
              unregisterAbortAnyCleanupHook(sig, cleanup);
            }
            const liveTarget = targetRef ? targetRef.deref() : resolvedTarget;
            if (onceCleanupListener && liveTarget && typeof baseRemove === "function") {
              baseRemove.call(liveTarget, type, onceCleanupListener, capture);
              onceCleanupListener = null;
            }
            if (liveTarget) {
              const curByType = abortAnyExternalTargets.get(liveTarget);
              const curByListener = curByType?.get(type);
              const curByCapture = curByListener?.get(listener!);
              if (curByCapture?.get(capture)?.cleanup === cleanup) {
                curByCapture.delete(capture);
                if (curByCapture.size === 0) curByListener?.delete(listener!);
                if (curByListener?.size === 0) curByType?.delete(type);
                if (curByType?.size === 0) abortAnyExternalTargets.delete(liveTarget);
              }
            }
            if (sig) {
              releaseAbortAnySignal(sig);
            }
          };
          if (onceCleanupListener) {
            onceCleanupBox.cleanup = cleanup;
          }

          let byType = abortAnyExternalTargets.get(resolvedTarget);
          if (!byType) {
            byType = new Map();
            abortAnyExternalTargets.set(resolvedTarget, byType);
          }
          let byListener = byType.get(type);
          if (!byListener) {
            byListener = new Map();
            byType.set(type, byListener);
          }
          let byCapture = byListener.get(listener!);
          if (!byCapture) {
            byCapture = new Map();
            byListener.set(listener!, byCapture);
          }
          byCapture.set(capture, { signal: trackedSignal!, cleanup });
          retainAbortAnySignal(trackedSignal!);
          registerAbortAnyCleanupHook(trackedSignal!, cleanup);
        } as typeof EventTarget.prototype.addEventListener & { __xtworkAbortAnyWrapped?: boolean };
        wrappedAdd.__xtworkAbortAnyWrapped = true;
        defineMethod(etProto, "addEventListener", wrappedAdd);
      }
      if (
        etProto &&
        typeof etProto.removeEventListener === "function" &&
        !etProto.removeEventListener.__xtworkAbortAnyWrapped
      ) {
        const baseRemove = etProto.removeEventListener;
        const wrappedRemove = function removeEventListener(
          this: EventTarget | undefined,
          type: string,
          listener: EventListenerOrEventListenerObject | null,
          options?: boolean | EventListenerOptions,
        ): void {
          let capture = false;
          let forwardedOptions: boolean | EventListenerOptions | undefined = options;
          if (typeof options === "object" && options !== null) {
            if ("capture" in options) {
              const rawCapture = options.capture;
              capture = Boolean(rawCapture);
              forwardedOptions = forwardObjectWithProps(options, { capture: rawCapture });
            }
          } else {
            capture = Boolean(options);
          }
          const resolvedTarget = (this === undefined || this === null ? g : this) as unknown as EventTarget;
          const canLookup =
            Boolean(listener) &&
            ((typeof resolvedTarget === "object" && resolvedTarget !== null) || typeof resolvedTarget === "function");
          const entry = canLookup
            ? abortAnyExternalTargets.get(resolvedTarget)?.get(type)?.get(listener!)?.get(capture)
            : undefined;
          baseRemove.call(this as EventTarget, type, listener, forwardedOptions);
          if (entry) {
            entry.cleanup();
          }
        } as typeof EventTarget.prototype.removeEventListener & { __xtworkAbortAnyWrapped?: boolean };
        wrappedRemove.__xtworkAbortAnyWrapped = true;
        defineMethod(etProto, "removeEventListener", wrappedRemove);
      }
    }

    if (typeof AbortSignalCtor.timeout !== "function") {
      defineMethod(
        AbortSignalCtor,
        "timeout",
        function timeout(ms: unknown): AbortSignal {
          if (arguments.length < 1) {
            throw new TypeError("AbortSignal.timeout requires 1 argument");
          }
          const num = toNumber(ms);
          if (!Number.isFinite(num)) {
            throw new TypeError("AbortSignal.timeout expects an integer within [0, MAX_SAFE_INTEGER]");
          }
          const truncated = Math.trunc(num);
          if (truncated < 0 || truncated > MAX_SAFE_INTEGER) {
            throw new TypeError("AbortSignal.timeout expects an integer within [0, MAX_SAFE_INTEGER]");
          }
          const delay = truncated === 0 ? 0 : truncated;
          const controller = new AbortControllerCtor();
          scheduleLongTimeout(() => {
            const DOMExceptionCtor = g.DOMException as typeof DOMException | undefined;
            const reason =
              typeof DOMExceptionCtor === "function"
                ? new DOMExceptionCtor("The operation timed out.", "TimeoutError")
                : Object.assign(new Error("The operation timed out."), { name: "TimeoutError" });
            controller.abort(reason);
          }, delay);
          return controller.signal;
        },
        "AbortSignal.timeout",
      );
    }
  }

  const ElementCtor = g.Element as (typeof Element & { prototype: AnyRecord }) | undefined;
  if (ElementCtor?.prototype && typeof ElementCtor.prototype.checkVisibility !== "function") {
    defineMethod(
      ElementCtor.prototype,
      "checkVisibility",
      function checkVisibility(
        this: Element,
        options?: {
          checkOpacity?: boolean;
          opacityProperty?: boolean;
          checkVisibilityCSS?: boolean;
          visibilityProperty?: boolean;
          contentVisibilityAuto?: boolean;
        },
      ): boolean {
        if (!this.isConnected) return false;
        const win = this.ownerDocument?.defaultView ?? (typeof window !== "undefined" ? window : undefined);
        if (!win || typeof win.getComputedStyle !== "function") return true;
        const selfStyle = win.getComputedStyle(this);
        if (selfStyle.display === "none" || selfStyle.display === "contents") {
          return false;
        }
        const checkOpacity = Boolean(options?.opacityProperty || options?.checkOpacity);
        const checkVisibilityCss = Boolean(options?.visibilityProperty || options?.checkVisibilityCSS);
        const checkContentVisibilityAuto = Boolean(options?.contentVisibilityAuto);
        if (checkVisibilityCss && (selfStyle.visibility === "hidden" || selfStyle.visibility === "collapse")) {
          return false;
        }
        let current: Element | null = this;
        while (current) {
          const style = current === this ? selfStyle : win.getComputedStyle(current);
          if (style.display === "none") return false;
          if (checkOpacity && Number.parseFloat(style.opacity) === 0) return false;
          if (current !== this) {
            const cv = (style as CSSStyleDeclaration & { contentVisibility?: string }).contentVisibility;
            if (cv === "hidden") {
              return false;
            }
            if (checkContentVisibilityAuto && cv === "auto") {
              const rect = current.getBoundingClientRect();
              const offscreen =
                rect.bottom < 0 ||
                rect.top > win.innerHeight ||
                rect.right < 0 ||
                rect.left > win.innerWidth;
              if (offscreen) return false;
            }
          }
          if (current.parentElement) {
            current = current.parentElement;
          } else {
            const root: Node | null =
              typeof current.getRootNode === "function" ? current.getRootNode() : null;
            current =
              root !== null && typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot
                ? root.host
                : null;
          }
        }
        return true;
      },
      "Element.prototype.checkVisibility",
    );
  }

  const ResponseCtor = g.Response as (typeof Response & AnyRecord) | undefined;
  if (ResponseCtor) {
    if (typeof ResponseCtor.json !== "function") {
      defineMethod(
        ResponseCtor,
        "json",
        function json(data: unknown, init?: ResponseInit): Response {
          if (init !== undefined && init !== null && typeof init !== "object") {
            throw new TypeError("Response.json init must be an object");
          }
          const hasInit = init !== undefined && init !== null;
          const headersInit = hasInit ? init.headers : undefined;
          const rawStatus = hasInit ? init.status : undefined;
          const rawStatusText = hasInit ? init.statusText : undefined;
          const HeadersCtor = g.Headers as typeof Headers;
          const headers = new HeadersCtor(headersInit);
          const status = rawStatus !== undefined ? toNumber(rawStatus) : undefined;
          const statusText = rawStatusText !== undefined ? String(rawStatusText) : undefined;
          const body = JSON.stringify(data);
          if (body === undefined) {
            throw new TypeError("Value is not JSON serializable");
          }
          if (!headers.has("content-type")) {
            headers.set("content-type", "application/json");
          }
          const responseInit: ResponseInit = { headers };
          if (status !== undefined) responseInit.status = status;
          if (statusText !== undefined) responseInit.statusText = statusText;
          return new ResponseCtor(body, responseInit);
        },
        "Response.json",
      );
    }

    const responseProto = ResponseCtor.prototype as unknown as AnyRecord;
    if (typeof responseProto.bytes !== "function") {
      defineMethod(
        responseProto,
        "bytes",
        function bytes(this: Response): Promise<Uint8Array> {
          return this.arrayBuffer().then((buffer) => new Uint8Array(buffer));
        },
        "Response.prototype.bytes",
      );
    }
  }

  const RequestCtor = g.Request as (typeof Request & AnyRecord) | undefined;
  if (RequestCtor?.prototype) {
    const requestProto = RequestCtor.prototype as unknown as AnyRecord;
    if (typeof requestProto.bytes !== "function") {
      defineMethod(
        requestProto,
        "bytes",
        function bytes(this: Request): Promise<Uint8Array> {
          return this.arrayBuffer().then((buffer) => new Uint8Array(buffer));
        },
        "Request.prototype.bytes",
      );
    }
  }

  const ReadableStreamCtor = g.ReadableStream as (typeof ReadableStream & { prototype: AnyRecord }) | undefined;
  if (ReadableStreamCtor?.prototype) {
    const rsProto = ReadableStreamCtor.prototype;
    const nativeGetReader = rsProto.getReader as
      | ((this: ReadableStream<unknown>) => ReadableStreamDefaultReader<unknown>)
      | undefined;
    if (typeof nativeGetReader === "function") {
      if (typeof rsProto.values !== "function") {
        defineMethod(
          rsProto,
          "values",
          function values(
            this: ReadableStream<unknown>,
            options?: { preventCancel?: unknown },
          ): AsyncIterableIterator<unknown> {
            if (options !== undefined && options !== null && typeof options !== "object") {
              throw new TypeError("ReadableStream.prototype.values options must be an object");
            }
            const preventCancel = options !== undefined && options !== null ? Boolean(options.preventCancel) : false;
            const reader = nativeGetReader.call(this);
            let finished = false;
            let released = false;
            let pendingChain: Promise<unknown> = Promise.resolve();
            const tryReleaseLock = (): boolean => {
              if (released) return true;
              try {
                reader.releaseLock();
                released = true;
                return true;
              } catch {
                return false;
              }
            };
            const iterator: AsyncIterableIterator<unknown> = {
              next(): Promise<IteratorResult<unknown>> {
                if (finished) {
                  return Promise.resolve({ value: undefined, done: true });
                }
                const readPromise = reader.read();
                const settledRead = readPromise.then(
                  () => undefined,
                  () => undefined,
                );
                pendingChain = pendingChain.then(() => settledRead);
                return readPromise.then(
                  (result) => {
                    if (result.done || finished) {
                      finished = true;
                      tryReleaseLock();
                      return { value: undefined, done: true };
                    }
                    return { value: result.value, done: false };
                  },
                  (err) => {
                    finished = true;
                    tryReleaseLock();
                    throw err;
                  },
                );
              },
              return(value?: unknown): Promise<IteratorResult<unknown>> {
                if (finished) {
                  return Promise.resolve({ value, done: true });
                }
                finished = true;
                if (!preventCancel) {
                  let cancelPromise: Promise<void>;
                  try {
                    cancelPromise = reader.cancel(value);
                  } catch (err) {
                    tryReleaseLock();
                    return Promise.reject(err);
                  }
                  return cancelPromise.then(
                    () => {
                      tryReleaseLock();
                      return { value, done: true };
                    },
                    (err) => {
                      tryReleaseLock();
                      throw err;
                    },
                  );
                }
                if (tryReleaseLock()) {
                  return Promise.resolve({ value, done: true });
                }
                return pendingChain.then(
                  () => {
                    tryReleaseLock();
                    return { value, done: true };
                  },
                  () => {
                    tryReleaseLock();
                    return { value, done: true };
                  },
                );
              },
              [Symbol.asyncIterator]() {
                return this;
              },
            };
            return iterator;
          },
          "ReadableStream.prototype.values",
        );
      }
      if (typeof rsProto[Symbol.asyncIterator] !== "function") {
        defineMethod(rsProto, Symbol.asyncIterator, rsProto.values, "ReadableStream.prototype[Symbol.asyncIterator]");
      }
    }
  }

  const BlobCtor = g.Blob as (typeof Blob & AnyRecord) | undefined;
  if (BlobCtor?.prototype) {
    const blobProto = BlobCtor.prototype as unknown as AnyRecord;
    if (typeof blobProto.bytes !== "function") {
      defineMethod(
        blobProto,
        "bytes",
        function bytes(this: Blob): Promise<Uint8Array> {
          return this.arrayBuffer().then((buffer) => new Uint8Array(buffer));
        },
        "Blob.prototype.bytes",
      );
    }
  }

  if (Uint8ArrayCtor) {
    const u8Ctor = Uint8ArrayCtor as unknown as AnyRecord;
    const u8Proto = Uint8ArrayCtor.prototype as unknown as AnyRecord;
    if (typeof u8Proto.toBase64 !== "function") {
      defineMethod(
        u8Proto,
        "toBase64",
        function toBase64(this: unknown, options?: { alphabet?: unknown; omitPadding?: unknown }): string {
          const initial = validateTypedArray(this, "Uint8Array.prototype.toBase64");
          if (initial.tag !== "Uint8Array") {
            throw new TypeError("Uint8Array.prototype.toBase64 called on non-Uint8Array");
          }
          const parsed = parseToBase64Options(options);
          const { ta, len } = validateTypedArray(this, "Uint8Array.prototype.toBase64");
          return encodeBase64(ta as Uint8Array, len, parsed.alphabet, parsed.omitPadding);
        },
        "Uint8Array.prototype.toBase64",
      );
    }
    if (typeof u8Ctor.fromBase64 !== "function") {
      defineMethod(
        u8Ctor,
        "fromBase64",
        function fromBase64(
          input: unknown,
          options?: { alphabet?: unknown; lastChunkHandling?: unknown },
        ): Uint8Array {
          return decodeBase64(input, options);
        },
        "Uint8Array.fromBase64",
      );
    }
    if (typeof u8Proto.toHex !== "function") {
      defineMethod(
        u8Proto,
        "toHex",
        function toHex(this: unknown): string {
          const { ta, len, tag } = validateTypedArray(this, "Uint8Array.prototype.toHex");
          if (tag !== "Uint8Array") {
            throw new TypeError("Uint8Array.prototype.toHex called on non-Uint8Array");
          }
          return encodeHex(ta as Uint8Array, len);
        },
        "Uint8Array.prototype.toHex",
      );
    }
    if (typeof u8Ctor.fromHex !== "function") {
      defineMethod(
        u8Ctor,
        "fromHex",
        function fromHex(input: unknown): Uint8Array {
          return decodeHex(input);
        },
        "Uint8Array.fromHex",
      );
    }
  }

  if (ArrayBufferCtor && arrayBufferProto) {
    const copyAndDetach = (
      receiver: unknown,
      newByteLength: unknown,
      preserveResizability: boolean,
    ): ArrayBuffer => {
      if (typeof arrayBufferByteLengthGetter !== "function") {
        throw new TypeError("ArrayBuffer.prototype.byteLength is unavailable");
      }
      const initialLen = Number(arrayBufferByteLengthGetter.call(receiver));
      const isResizable =
        typeof arrayBufferResizableGetter === "function"
          ? Boolean(arrayBufferResizableGetter.call(receiver))
          : false;
      const maxByteLength =
        isResizable && typeof arrayBufferMaxByteLengthGetter === "function"
          ? Number(arrayBufferMaxByteLengthGetter.call(receiver))
          : undefined;
      const nextLen = newByteLength === undefined ? initialLen : toIndex(newByteLength);
      if (isBufferDetached(receiver as ArrayBuffer)) {
        throw new TypeError("Cannot transfer a detached ArrayBuffer");
      }
      const currentLen = Number(arrayBufferByteLengthGetter.call(receiver));
      if (preserveResizability && isResizable && maxByteLength !== undefined && nextLen > maxByteLength) {
        throw new RangeError("New byte length exceeds maxByteLength");
      }
      const structuredCloneFn = g.structuredClone as
        | (<T>(value: T, options?: { transfer?: Transferable[] }) => T)
        | undefined;
      if (typeof structuredCloneFn !== "function") {
        throw new TypeError("ArrayBuffer transfer is unsupported in this runtime");
      }
      if (nextLen === currentLen && !isResizable) {
        try {
          return structuredCloneFn(receiver as ArrayBuffer, {
            transfer: [receiver as ArrayBuffer],
          });
        } catch (err) {
          throw new TypeError(
            err instanceof Error ? `ArrayBuffer cannot be detached: ${err.message}` : "ArrayBuffer cannot be detached",
          );
        }
      }
      const next =
        preserveResizability && isResizable && maxByteLength !== undefined
          ? new (ArrayBufferCtor as unknown as new (len: number, opts?: { maxByteLength: number }) => ArrayBuffer)(
              nextLen,
              { maxByteLength },
            )
          : new ArrayBufferCtor(nextLen);
      let transferred: ArrayBuffer;
      try {
        transferred = structuredCloneFn(receiver as ArrayBuffer, {
          transfer: [receiver as ArrayBuffer],
        });
      } catch (err) {
        throw new TypeError(
          err instanceof Error ? `ArrayBuffer cannot be detached: ${err.message}` : "ArrayBuffer cannot be detached",
        );
      }
      const copyLen = Math.min(currentLen, nextLen);
      if (copyLen > 0) {
        new Uint8Array(next, 0, copyLen).set(new Uint8Array(transferred, 0, copyLen));
      }
      return next;
    };

    if (typeof arrayBufferProto.transfer !== "function") {
      defineMethod(
        arrayBufferProto,
        "transfer",
        function transfer(this: unknown, newByteLength?: unknown): ArrayBuffer {
          return copyAndDetach(this, newByteLength, true);
        },
        "ArrayBuffer.prototype.transfer",
      );
    }
    if (typeof arrayBufferProto.transferToFixedLength !== "function") {
      defineMethod(
        arrayBufferProto,
        "transferToFixedLength",
        function transferToFixedLength(this: unknown, newByteLength?: unknown): ArrayBuffer {
          return copyAndDetach(this, newByteLength, false);
        },
        "ArrayBuffer.prototype.transferToFixedLength",
      );
    }
  }

  const RegExpCtor = g.RegExp as (RegExpConstructor & AnyRecord) | undefined;
  if (RegExpCtor && typeof RegExpCtor.escape !== "function") {
    defineMethod(RegExpCtor, "escape", escapeRegExpString, "RegExp.escape");
  }

  const ErrorCtor = g.Error as (ErrorConstructor & AnyRecord) | undefined;
  if (ErrorCtor && typeof ErrorCtor.isError !== "function") {
    defineMethod(
      ErrorCtor,
      "isError",
      function isError(value: unknown): value is Error {
        if (value instanceof ErrorCtor) return true;
        if (typeof value !== "object" || value === null) return false;
        const tag = Object.prototype.toString.call(value);
        return tag === "[object Error]" || tag === "[object DOMException]";
      },
      "Error.isError",
    );
  }

  const SymbolCtor = g.Symbol as (SymbolConstructor & AnyRecord) | undefined;
  if (SymbolCtor) {
    if (SymbolCtor.dispose === undefined) {
      Object.defineProperty(SymbolCtor, "dispose", {
        value: Symbol.for("Symbol.dispose"),
        writable: false,
        enumerable: false,
        configurable: false,
      });
      installedPolyfills.add("Symbol.dispose");
    }
    if (SymbolCtor.asyncDispose === undefined) {
      Object.defineProperty(SymbolCtor, "asyncDispose", {
        value: Symbol.for("Symbol.asyncDispose"),
        writable: false,
        enumerable: false,
        configurable: false,
      });
      installedPolyfills.add("Symbol.asyncDispose");
    }
  }
}

installWebCompatPolyfills(globalThis);
