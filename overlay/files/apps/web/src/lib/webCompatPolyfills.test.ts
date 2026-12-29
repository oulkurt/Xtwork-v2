import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import bootstrapSource from "../bootstrap.ts?raw";
import viteConfigSource from "../../vite.config.ts?raw";
import { installWebCompatPolyfills } from "./webCompatPolyfills";

type SavedDescriptor = {
  readonly target: object;
  readonly key: PropertyKey;
  readonly descriptor: PropertyDescriptor | undefined;
};

function stripAndReinstall(entries: ReadonlyArray<readonly [object, PropertyKey]>): () => void {
  const saved: SavedDescriptor[] = entries.map(([target, key]) => ({
    target,
    key,
    descriptor: Object.getOwnPropertyDescriptor(target, key),
  }));
  for (const { target, key, descriptor } of saved) {
    if (descriptor !== undefined) {
      expect(Reflect.deleteProperty(target, key)).toBe(true);
    }
    expect(Object.getOwnPropertyDescriptor(target, key)).toBeUndefined();
  }
  installWebCompatPolyfills(globalThis);
  return () => {
    for (const { target, key, descriptor } of saved) {
      if (descriptor === undefined) {
        Reflect.deleteProperty(target, key);
      } else {
        Object.defineProperty(target, key, descriptor);
      }
    }
  };
}

describe("webCompatPolyfills (Chromium 103 simulation)", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it("polyfills ES2023 Array copy methods and findLast/findLastIndex with strict index conversion", () => {
    cleanups.push(
      stripAndReinstall([
        [Array.prototype, "toSorted"],
        [Array.prototype, "toReversed"],
        [Array.prototype, "toSpliced"],
        [Array.prototype, "with"],
        [Array.prototype, "findLast"],
        [Array.prototype, "findLastIndex"],
      ]),
    );

    expect(Object.getOwnPropertyDescriptor(Array.prototype, "toSorted")?.enumerable).toBe(false);

    const nums = [10, 2, 1];
    expect(nums.toSorted()).toEqual([1, 10, 2]);
    expect(nums.toSorted((a, b) => a - b)).toEqual([1, 2, 10]);
    expect(nums).toEqual([10, 2, 1]);
    expect(() => (nums as unknown as { toSorted: (fn: unknown) => unknown }).toSorted(123)).toThrow(TypeError);

    const sparse = [3, , 1];
    const sortedSparse = sparse.toSorted();
    expect(sortedSparse).toEqual([1, 3, undefined]);
    expect(2 in sortedSparse).toBe(true);

    const reversed = [1, , 3].toReversed();
    expect(reversed).toEqual([3, undefined, 1]);
    expect(1 in reversed).toBe(true);

    const base = ["a", "b", "c", "d"];
    expect(base.toSpliced(1, 2, "x", "y")).toEqual(["a", "x", "y", "d"]);
    expect(base.toSpliced(-1, 1)).toEqual(["a", "b", "c"]);
    expect(base.toSpliced(2)).toEqual(["a", "b"]);
    expect((base as unknown as { toSpliced: () => string[] }).toSpliced()).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(base).toEqual(["a", "b", "c", "d"]);

    expect(base.with(1, "B")).toEqual(["a", "B", "c", "d"]);
    expect(base.with(-1, "D")).toEqual(["a", "b", "c", "D"]);
    expect(() => base.with(4, "X")).toThrow(RangeError);
    expect(() => base.with(-5, "X")).toThrow(RangeError);
    expect(() => (base as unknown as { with: (idx: unknown, v: string) => unknown }).with(0n, "X")).toThrow(
      TypeError,
    );

    const visited: number[] = [];
    expect(
      [1, 2, 3, 2].findLast((v, idx) => {
        visited.push(idx);
        return v === 2;
      }),
    ).toBe(2);
    expect(visited).toEqual([3]);
    expect([1, 2, 3, 2].findLastIndex((v) => v === 2)).toBe(3);
    expect([1, 2, 3].findLastIndex((v) => v === 9)).toBe(-1);
  });

  it("polyfills TypedArray ES2023 methods with BigInt/Number type checks, detached checks, and subclass hardening", () => {
    const typedProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
    cleanups.push(
      stripAndReinstall([
        [typedProto, "toSorted"],
        [typedProto, "toReversed"],
        [typedProto, "with"],
        [typedProto, "findLast"],
        [typedProto, "findLastIndex"],
        [Uint8Array.prototype, "toHex"],
        [Uint8Array.prototype, "toBase64"],
      ]),
    );

    const int32 = new Int32Array([10, -2, 3]);
    const sorted = int32.toSorted();
    expect(sorted).toBeInstanceOf(Int32Array);
    expect(Array.from(sorted)).toEqual([-2, 3, 10]);
    expect(Array.from(int32)).toEqual([10, -2, 3]);
    expect(Array.from(int32.toReversed())).toEqual([3, -2, 10]);
    expect(Array.from(int32.with(-1, 99))).toEqual([10, -2, 99]);
    expect(() => int32.with(3, 1)).toThrow(RangeError);
    expect(() => (new Uint8Array([1]) as unknown as { with: (i: number, v: unknown) => unknown }).with(0, 3n)).toThrow(
      TypeError,
    );
    expect(int32.findLast((v) => v > 0)).toBe(3);
    expect(int32.findLastIndex((v) => v > 0)).toBe(2);

    const big = new BigInt64Array([3n, 1n, 2n]);
    expect(Array.from(big.toSorted())).toEqual([1n, 2n, 3n]);
    expect(Array.from(big.with(1, 9n))).toEqual([3n, 9n, 2n]);
    expect(() => (big as unknown as { with: (i: number, v: unknown) => unknown }).with(0, 3)).toThrow(TypeError);

    const spoofed = new Uint8Array([3, 1, 2]);
    Object.defineProperty(spoofed, Symbol.toStringTag, { value: "Int32Array", configurable: true });
    Object.defineProperty(spoofed, "length", { value: 999, configurable: true });
    const spoofedSorted = spoofed.toSorted();
    expect(spoofedSorted).toBeInstanceOf(Uint8Array);
    expect(spoofedSorted.length).toBe(3);
    expect(Array.from(spoofedSorted)).toEqual([1, 2, 3]);

    const detachedBuf = new ArrayBuffer(4);
    const detachedView = new Uint8Array(detachedBuf);
    structuredClone(detachedBuf, { transfer: [detachedBuf] });
    expect(() => detachedView.toSorted()).toThrow(TypeError);
    expect(() => (detachedView as unknown as { toHex: () => string }).toHex()).toThrow(TypeError);
    expect(() => (detachedView as unknown as { toBase64: () => string }).toBase64()).toThrow(TypeError);
  });

  it("polyfills Object.groupBy, Map.groupBy, Map/WeakMap.getOrInsert*, Promise.withResolvers, Promise.try", async () => {
    cleanups.push(
      stripAndReinstall([
        [Object, "groupBy"],
        [Map, "groupBy"],
        [Map.prototype, "getOrInsert"],
        [Map.prototype, "getOrInsertComputed"],
        [WeakMap.prototype, "getOrInsert"],
        [WeakMap.prototype, "getOrInsertComputed"],
        [Promise, "withResolvers"],
        [Promise, "try"],
      ]),
    );

    const boxedSym = Object(Symbol("boxed"));
    const objGrouped = (
      Object as unknown as { groupBy: (items: Iterable<number>, fn: (x: number) => unknown) => Record<PropertyKey, number[]> }
    ).groupBy([1, 2], (n) => (n === 1 ? boxedSym : "two"));
    expect(Object.getPrototypeOf(objGrouped)).toBeNull();
    expect(objGrouped[boxedSym.valueOf()]).toEqual([1]);
    expect(objGrouped.two).toEqual([2]);

    const mapGrouped = (
      Map as unknown as { groupBy: (items: Iterable<number>, fn: (x: number) => number) => Map<number, number[]> }
    ).groupBy([1, 2], (n) => (n === 1 ? -0 : 0));
    expect(mapGrouped.get(0)).toEqual([1, 2]);

    const m = new Map<unknown, number>();
    const mapAny = m as unknown as {
      getOrInsert: (k: unknown, v: number) => number;
      getOrInsertComputed: (k: unknown, fn: (k: unknown) => number) => number;
    };
    expect(mapAny.getOrInsert("a", 1)).toBe(1);
    expect(mapAny.getOrInsert("a", 2)).toBe(1);
    let observedZeroKey: unknown;
    mapAny.getOrInsertComputed(-0, (k) => {
      observedZeroKey = k;
      return 42;
    });
    expect(Object.is(observedZeroKey, 0)).toBe(true);
    expect(() =>
      (Map.prototype as unknown as { getOrInsertComputed: (k: unknown, fn: () => number) => number }).getOrInsertComputed.call(
        {},
        "k",
        () => 1,
      ),
    ).toThrow(TypeError);

    const wm = new WeakMap<object, string>();
    const wmKey = {};
    const wmAny = wm as unknown as {
      getOrInsert: (k: unknown, v: string) => string;
      getOrInsertComputed: (k: unknown, fn: (k: unknown) => string) => string;
    };
    expect(wmAny.getOrInsert(wmKey, "first")).toBe("first");
    expect(wmAny.getOrInsert(wmKey, "second")).toBe("first");
    const badWeakKeyCallback = vi.fn(() => "never");
    expect(() => wmAny.getOrInsertComputed(123, badWeakKeyCallback)).toThrow(TypeError);
    expect(badWeakKeyCallback).not.toHaveBeenCalled();

    const deferred = Promise.withResolvers<string>();
    deferred.resolve("ok");
    await expect(deferred.promise).resolves.toBe("ok");

    class BrokenPromise {
      constructor(executor: (res: unknown, rej: unknown) => void) {
        executor("not-a-fn", () => {});
      }
    }
    expect(() => Promise.withResolvers.call(BrokenPromise as unknown as PromiseConstructor)).toThrow(TypeError);

    const promiseAny = Promise as unknown as {
      try: <T>(fn: (...args: unknown[]) => T, ...args: unknown[]) => Promise<T>;
    };
    await expect(promiseAny.try((a, b) => Number(a) + Number(b), 2, 3)).resolves.toBe(5);
    await expect(
      promiseAny.try(() => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    let customRejectCalled = false;
    let resolveThis: unknown = "unset";
    let rejectThis: unknown = "unset";
    class InspectThisPromise {
      constructor(executor: (res: (v: unknown) => void, rej: (e: unknown) => void) => void) {
        executor(
          function (this: unknown) {
            resolveThis = this;
          },
          function (this: unknown) {
            rejectThis = this;
          },
        );
      }
    }
    promiseAny.try.call(InspectThisPromise as unknown as PromiseConstructor, () => "ok");
    expect(resolveThis).toBeUndefined();
    promiseAny.try.call(InspectThisPromise as unknown as PromiseConstructor, () => {
      throw new Error("err");
    });
    expect(rejectThis).toBeUndefined();

    class ThrowingResolvePromise {
      constructor(executor: (res: (v: unknown) => void, rej: (e: unknown) => void) => void) {
        executor(
          () => {
            throw new Error("resolve-boom");
          },
          () => {
            customRejectCalled = true;
          },
        );
      }
    }
    expect(() =>
      promiseAny.try.call(ThrowingResolvePromise as unknown as PromiseConstructor, () => "ok"),
    ).toThrow("resolve-boom");
    expect(customRejectCalled).toBe(false);
  });

  it("polyfills String well-formedness, Set operations, URL helpers, URLSearchParams.size, Base64/Hex, and RegExp.escape", () => {
    cleanups.push(
      stripAndReinstall([
        [String.prototype, "isWellFormed"],
        [String.prototype, "toWellFormed"],
        [Set.prototype, "union"],
        [Set.prototype, "intersection"],
        [Set.prototype, "difference"],
        [Set.prototype, "symmetricDifference"],
        [Set.prototype, "isSubsetOf"],
        [Set.prototype, "isSupersetOf"],
        [Set.prototype, "isDisjointFrom"],
        [URL, "parse"],
        [URL, "canParse"],
        [URLSearchParams.prototype, "size"],
        [Uint8Array.prototype, "toBase64"],
        [Uint8Array, "fromBase64"],
        [Uint8Array.prototype, "toHex"],
        [Uint8Array, "fromHex"],
        [RegExp, "escape"],
        [Error, "isError"],
      ]),
    );

    const strAny = (s: string) =>
      s as unknown as { isWellFormed: () => boolean; toWellFormed: () => string };
    expect(strAny("hello😀").isWellFormed()).toBe(true);
    expect(strAny("a\ud800b").isWellFormed()).toBe(false);
    expect(strAny("a\ud800b").toWellFormed()).toBe("a\ufffdb");

    const a = new Set([1, 2, 3]) as unknown as {
      union: (o: unknown) => Set<number>;
      intersection: (o: unknown) => Set<number>;
      difference: (o: unknown) => Set<number>;
      symmetricDifference: (o: unknown) => Set<number>;
      isSubsetOf: (o: unknown) => boolean;
      isSupersetOf: (o: unknown) => boolean;
      isDisjointFrom: (o: unknown) => boolean;
    };
    const b = new Set([2, 3, 4]);
    expect([...a.union(b)]).toEqual([1, 2, 3, 4]);
    expect([...a.intersection(b)]).toEqual([2, 3]);
    expect([...a.difference(b)]).toEqual([1]);
    expect([...a.symmetricDifference(b)]).toEqual([1, 4]);
    expect(a.isSubsetOf(new Set([1, 2, 3, 4]))).toBe(true);
    expect(a.isSupersetOf(new Set([1, 2]))).toBe(true);
    expect(a.isDisjointFrom(new Set([5, 6]))).toBe(true);
    expect(a.isDisjointFrom(b)).toBe(false);

    let hasReads = 0;
    let keysReads = 0;
    const setLike = {
      size: 1,
      get has() {
        hasReads += 1;
        return (v: unknown) => v === 2;
      },
      get keys() {
        keysReads += 1;
        return () => [2].values();
      },
    };
    expect([...a.intersection(setLike)]).toEqual([2]);
    expect(hasReads).toBe(1);
    expect(keysReads).toBe(1);

    let returnCalls = 0;
    const throwingReturnSetLike = {
      size: 1,
      has: () => true,
      keys: () => ({
        next: () => ({ value: 99, done: false }),
        return: () => {
          returnCalls += 1;
          throw new Error("close-boom");
        },
      }),
    };
    expect(() => a.isSupersetOf(throwingReturnSetLike)).toThrow("close-boom");
    expect(returnCalls).toBe(1);

    let nextGetterReads = 0;
    const singleReadIteratorSetLike = {
      size: 1,
      has: () => true,
      keys: () => {
        let done = false;
        return {
          get next() {
            nextGetterReads += 1;
            return () => {
              if (done) return { value: undefined, done: true };
              done = true;
              return { value: 2, done: false };
            };
          },
        };
      },
    };
    expect([...a.union(singleReadIteratorSetLike)]).toEqual([1, 2, 3]);
    expect(nextGetterReads).toBe(1);

    const mutatingUnionBase = new Set([1]);
    const mutatingUnionOther = {
      size: 1,
      has: () => false,
      keys: () => {
        mutatingUnionBase.add(2);
        return [3].values();
      },
    };
    expect([
      ...(mutatingUnionBase as unknown as { union: (o: unknown) => Set<number> }).union(mutatingUnionOther),
    ]).toEqual([1, 2, 3]);

    const mutatingSymDiffBase = new Set([1]);
    const mutatingSymDiffOther = {
      size: 1,
      has: () => false,
      keys: () => {
        mutatingSymDiffBase.add(2);
        return [2, 3].values();
      },
    };
    expect([
      ...(
        mutatingSymDiffBase as unknown as { symmetricDifference: (o: unknown) => Set<number> }
      ).symmetricDifference(mutatingSymDiffOther),
    ]).toEqual([1, 3]);

    let returnGetterRead = false;
    const throwingNextSetLike = {
      size: 1,
      has: () => false,
      keys: () => ({
        next: () => {
          throw new Error("next-boom");
        },
        get return() {
          returnGetterRead = true;
          throw new Error("return-getter-boom");
        },
      }),
    };
    expect(() => a.union(throwingNextSetLike)).toThrow("next-boom");
    expect(returnGetterRead).toBe(false);

    let valueThrowReturnRead = false;
    const throwingValueSetLike = {
      size: 1,
      has: () => false,
      keys: () => ({
        next: () => ({
          done: false,
          get value() {
            throw new Error("value-boom");
          },
        }),
        get return() {
          valueThrowReturnRead = true;
          return () => ({ value: undefined, done: true });
        },
      }),
    };
    expect(() => a.union(throwingValueSetLike)).toThrow("value-boom");
    expect(valueThrowReturnRead).toBe(false);

    const urlAny = URL as unknown as {
      parse: (...args: unknown[]) => URL | null;
      canParse: (...args: unknown[]) => boolean;
    };
    expect(urlAny.parse("/foo", "https://example.com")?.href).toBe("https://example.com/foo");
    expect(urlAny.parse("not a url")).toBeNull();
    expect(() => urlAny.parse()).toThrow(TypeError);
    expect(() => urlAny.parse(Symbol("u"))).toThrow(TypeError);
    expect(() => urlAny.canParse()).toThrow(TypeError);
    expect(() => urlAny.canParse(Symbol("u"))).toThrow(TypeError);
    expect(urlAny.canParse("https://example.com")).toBe(true);
    expect(urlAny.canParse(":::")).toBe(false);

    const params = new URLSearchParams("a=1&a=2&b=3");
    expect(params.size).toBe(3);

    const bytes = new Uint8Array([0x48, 0x69, 0x21, 0xff]);
    const u8Proto = bytes as unknown as {
      toBase64: (opts?: { alphabet?: string; omitPadding?: boolean }) => string;
      toHex: () => string;
    };
    const u8Static = Uint8Array as unknown as {
      fromBase64: (s: string, opts?: { alphabet?: string; lastChunkHandling?: string }) => Uint8Array;
      fromHex: (s: string) => Uint8Array;
    };
    expect(u8Proto.toBase64()).toBe("SGkh/w==");
    expect(u8Proto.toBase64({ alphabet: "base64url", omitPadding: true })).toBe("SGkh_w");
    expect(Array.from(u8Static.fromBase64("SGkh/w=="))).toEqual([0x48, 0x69, 0x21, 0xff]);
    expect(Array.from(u8Static.fromBase64("TWFuYQ=", { lastChunkHandling: "stop-before-partial" }))).toEqual([
      77, 97, 110,
    ]);
    expect(() => u8Static.fromBase64("TWFu!", { lastChunkHandling: "stop-before-partial" })).toThrow(SyntaxError);
    expect(() => u8Static.fromBase64("TWFuY=", { lastChunkHandling: "stop-before-partial" })).toThrow(SyntaxError);
    expect(u8Proto.toHex()).toBe("486921ff");
    expect(Array.from(u8Static.fromHex("486921FF"))).toEqual([0x48, 0x69, 0x21, 0xff]);
    expect(() => u8Proto.toBase64({ alphabet: null as unknown as string })).toThrow(TypeError);
    expect(() => u8Static.fromBase64("AQ==", { alphabet: null as unknown as string })).toThrow(TypeError);
    expect(() => u8Static.fromBase64("AQ==", { lastChunkHandling: null as unknown as string })).toThrow(TypeError);

    const spoofedLenBytes = new Uint8Array([1, 2, 3]);
    Object.defineProperty(spoofedLenBytes, "length", { get: () => 1, configurable: true });
    expect((spoofedLenBytes as unknown as { toHex: () => string }).toHex()).toBe("010203");
    expect((spoofedLenBytes as unknown as { toBase64: () => string }).toBase64()).toBe("AQID");

    const detachDuringOpt = new Uint8Array([1, 2, 3]);
    expect(() =>
      (detachDuringOpt as unknown as { toBase64: (opts: unknown) => string }).toBase64({
        get alphabet() {
          structuredClone(detachDuringOpt.buffer, { transfer: [detachDuringOpt.buffer] });
          return "base64";
        },
      }),
    ).toThrow(TypeError);

    const rxEscape = (RegExp as unknown as { escape: (s: string) => string }).escape;
    expect(new RegExp(rxEscape("a+b*(c)?")).test("a+b*(c)?")).toBe(true);
    expect(rxEscape("\u1680")).toBe("\\u1680");
    const errIsError = (Error as unknown as { isError: (v: unknown) => boolean }).isError;
    expect(errIsError(new TypeError("x"))).toBe(true);
    expect(errIsError({ message: "not an error" })).toBe(false);
  });

  it("polyfills AbortSignal.any/timeout, Response.json with inherited init, Response/Blob.bytes, and ArrayBuffer.transfer*", async () => {
    const origFetch = globalThis.fetch;
    const origRequest = globalThis.Request;
    const origResponseClone = Response.prototype.clone;
    const origResponseText = Response.prototype.text;
    const origGetReader = ReadableStream.prototype.getReader;
    const origAddEventListener = EventTarget.prototype.addEventListener;
    const origRemoveEventListener = EventTarget.prototype.removeEventListener;

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const sig = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("part1"));
              sig?.addEventListener("abort", () => {
                controller.error(sig.reason);
              });
            },
          }),
        ),
      );
    }) as typeof fetch;

    cleanups.push(() => {
      globalThis.fetch = origFetch;
      globalThis.Request = origRequest;
      Response.prototype.clone = origResponseClone;
      Response.prototype.text = origResponseText;
      ReadableStream.prototype.getReader = origGetReader;
      EventTarget.prototype.addEventListener = origAddEventListener;
      EventTarget.prototype.removeEventListener = origRemoveEventListener;
    });
    cleanups.push(
      stripAndReinstall([
        [AbortSignal, "any"],
        [AbortSignal, "timeout"],
        [Response, "json"],
        [Response.prototype, "bytes"],
        [Blob.prototype, "bytes"],
        [ReadableStream.prototype, "values"],
        [ReadableStream.prototype, Symbol.asyncIterator],
        [ArrayBuffer.prototype, "transfer"],
        [ArrayBuffer.prototype, "transferToFixedLength"],
      ]),
    );

    expect(() => AbortSignal.any({} as unknown as AbortSignal[])).toThrow(TypeError);
    expect(() => AbortSignal.any("" as unknown as AbortSignal[])).toThrow(TypeError);

    let iterReads = 0;
    const oneShotSource = new AbortController();
    const oneShotIterable = {
      get [Symbol.iterator]() {
        iterReads += 1;
        if (iterReads === 1) {
          return () => [oneShotSource.signal].values();
        }
        return null;
      },
    };
    const oneShotCombined = AbortSignal.any(oneShotIterable as unknown as AbortSignal[]);
    expect(iterReads).toBe(1);
    oneShotSource.abort("once-only");
    expect(oneShotCombined.aborted).toBe(true);
    expect(oneShotCombined.reason).toBe("once-only");

    const listenerOnlySource = new AbortController();
    let listenerOnlyFired = 0;
    let onAbortOnlyFired = 0;
    AbortSignal.any([listenerOnlySource.signal]).addEventListener("abort", () => {
      listenerOnlyFired += 1;
    });
    AbortSignal.any([listenerOnlySource.signal]).onabort = () => {
      onAbortOnlyFired += 1;
    };
    listenerOnlySource.abort("listener-reason");
    expect(listenerOnlyFired).toBe(1);
    expect(onAbortOnlyFired).toBe(1);

    const fetchSource = new AbortController();
    let fetchSignalReads = 0;
    const bodyTextPromise = fetch("https://example.com/stream", {
      get signal() {
        fetchSignalReads += 1;
        return AbortSignal.any([fetchSource.signal, AbortSignal.timeout(30)]);
      },
    }).then((res) => res.text());
    expect(fetchSignalReads).toBe(1);
    await expect(bodyTextPromise).rejects.toMatchObject({ name: "TimeoutError" });

    let reqSignalReads = 0;
    const cloneSource = new AbortController();
    const req = new Request("https://example.com/clone", {
      get signal() {
        reqSignalReads += 1;
        return AbortSignal.any([cloneSource.signal, AbortSignal.timeout(30)]);
      },
    });
    expect(reqSignalReads).toBe(1);
    const clonedBodyPromise = fetch(req.clone()).then((res) => res.text());
    await expect(clonedBodyPromise).rejects.toMatchObject({ name: "TimeoutError" });

    let fetchGetterSyncThrew = false;
    let fetchGetterRejected = false;
    try {
      await fetch("https://example.com/bad", {
        get signal(): AbortSignal {
          throw new Error("getter-boom");
        },
      }).catch((err: Error) => {
        fetchGetterRejected = err.message === "getter-boom";
      });
    } catch {
      fetchGetterSyncThrew = true;
    }
    expect(fetchGetterSyncThrew).toBe(false);
    expect(fetchGetterRejected).toBe(true);

    let addSignalReads = 0;
    const et = new EventTarget();
    const etSource = new AbortController();
    et.addEventListener(
      "ping",
      () => {},
      {
        get signal() {
          addSignalReads += 1;
          return AbortSignal.any([etSource.signal]);
        },
      },
    );
    expect(addSignalReads).toBe(1);
    etSource.abort();

    class PrivateRequestInit {
      #method = "POST";
      #signal: AbortSignal;
      constructor(signal: AbortSignal) {
        this.#signal = signal;
      }
      get method() {
        return this.#method;
      }
      get signal() {
        return this.#signal;
      }
    }
    const privSource = new AbortController();
    const privReq = new Request(
      "https://example.com/private",
      new PrivateRequestInit(AbortSignal.any([privSource.signal])),
    );
    expect(privReq.method).toBe("POST");
    const clonedFromExisting = new Request("https://example.com/from-req", privReq);
    expect(clonedFromExisting.method).toBe("POST");
    await expect(
      fetch("https://example.com/from-req", privReq).then((r) => {
        privSource.abort();
        return r.text();
      }),
    ).rejects.toMatchObject({ name: "AbortError" });

    let depOptReads = 0;
    const depSrc = new AbortController();
    const depSig = AbortSignal.any([depSrc.signal]);
    depSig.addEventListener(
      "abort",
      () => {},
      {
        get signal() {
          depOptReads += 1;
          return new AbortController().signal;
        },
      },
    );
    expect(depOptReads).toBe(1);
    depSrc.abort();

    const dedupTarget = new EventTarget();
    const dedupSource = new AbortController();
    let dedupHits = 0;
    const dedupFn = () => {
      dedupHits += 1;
    };
    dedupTarget.addEventListener("dedup", dedupFn, {
      once: true,
      signal: AbortSignal.any([dedupSource.signal]),
    });
    dedupTarget.addEventListener("dedup", dedupFn);
    dedupTarget.dispatchEvent(new Event("dedup"));
    expect(dedupHits).toBe(1);
    dedupTarget.dispatchEvent(new Event("dedup"));
    expect(dedupHits).toBe(1);

    let reverseDedupHits = 0;
    const reverseDedupFn = () => {
      reverseDedupHits += 1;
    };
    dedupTarget.addEventListener("dedup-rev", reverseDedupFn, { once: true });
    dedupTarget.addEventListener("dedup-rev", reverseDedupFn, {
      once: true,
      signal: AbortSignal.any([dedupSource.signal]),
    });
    dedupTarget.dispatchEvent(new Event("dedup-rev"));
    expect(reverseDedupHits).toBe(1);
    dedupTarget.dispatchEvent(new Event("dedup-rev"));
    expect(reverseDedupHits).toBe(1);

    const optOnceCtrl = new AbortController();
    let optOnceRemoveCalls = 0;
    const origOptOnceRemove = optOnceCtrl.signal.removeEventListener.bind(optOnceCtrl.signal);
    optOnceCtrl.signal.removeEventListener = (...args: Parameters<AbortSignal["removeEventListener"]>) => {
      optOnceRemoveCalls += 1;
      return origOptOnceRemove(...args);
    };
    const depOnceSig = AbortSignal.any([dedupSource.signal]);
    let depOnceHits = 0;
    depOnceSig.addEventListener(
      "abort",
      () => {
        depOnceHits += 1;
      },
      { signal: optOnceCtrl.signal, once: true },
    );
    depOnceSig.dispatchEvent(new Event("abort"));
    expect(depOnceHits).toBe(1);
    expect(optOnceRemoveCalls).toBe(1);

    const nonConfigOpts = { signal: AbortSignal.any([dedupSource.signal]) } as AddEventListenerOptions;
    Object.defineProperty(nonConfigOpts, "once", { value: 1, writable: false, configurable: false });
    Object.defineProperty(nonConfigOpts, "capture", { value: 0, writable: false, configurable: false });
    let nonConfigHits = 0;
    dedupTarget.addEventListener(
      "non-config",
      () => {
        nonConfigHits += 1;
      },
      nonConfigOpts,
    );
    dedupTarget.dispatchEvent(new Event("non-config"));
    dedupTarget.dispatchEvent(new Event("non-config"));
    expect(nonConfigHits).toBe(1);
    dedupSource.abort();

    const tempReqSource = new AbortController();
    const tempReqSignal = new Request("https://example.com/temp-sig", {
      signal: AbortSignal.any([tempReqSource.signal]),
    }).signal;
    const tempReqBody = fetch("https://example.com/temp-sig", { signal: tempReqSignal }).then((r) =>
      r.text(),
    );
    tempReqSource.abort();
    expect(tempReqSignal.aborted).toBe(true);
    await expect(tempReqBody).rejects.toMatchObject({ name: "AbortError" });

    const oldReqSource = new AbortController();
    const ordinarySource = new AbortController();
    const oldReq = new Request("https://example.com/override-sig", {
      signal: AbortSignal.any([oldReqSource.signal]),
    });
    const replacedReq = new Request(oldReq, { signal: ordinarySource.signal });
    oldReqSource.abort();
    expect(replacedReq.signal.aborted).toBe(false);
    ordinarySource.abort();
    expect(replacedReq.signal.aborted).toBe(true);

    const byobStream = new ReadableStream({
      type: "bytes",
      pull(controller) {
        controller.enqueue(new Uint8Array([9, 8, 7, 6]));
        controller.close();
      },
    });
    const byobReader = byobStream.getReader({ mode: "byob" });
    const byobChunk = await byobReader.read(new Uint8Array(8));
    expect(Array.from(byobChunk.value ?? [])).toEqual([9, 8, 7, 6]);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const combined = AbortSignal.any([c1.signal, c2.signal]);
    c1.signal.dispatchEvent(new Event("abort"));
    expect(combined.aborted).toBe(false);
    c2.abort("cancelled-2");
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe("cancelled-2");

    const preAborted = AbortSignal.any([c2.signal, c1.signal]);
    expect(preAborted.aborted).toBe(true);
    expect(preAborted.reason).toBe("cancelled-2");

    expect(() => AbortSignal.timeout(-1)).toThrow(TypeError);
    expect(() => (AbortSignal.timeout as unknown as (v: unknown) => AbortSignal)(1n)).toThrow(TypeError);
    const negFracTimeout = AbortSignal.timeout(-0.5);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(negFracTimeout.aborted).toBe(true);
    expect((negFracTimeout.reason as { name?: string })?.name).toBe("TimeoutError");
    const timed = AbortSignal.timeout(15);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(timed.aborted).toBe(true);
    expect((timed.reason as { name?: string })?.name).toBe("TimeoutError");

    let statusReads = 0;
    const inheritedProto = {};
    Object.defineProperty(inheritedProto, "status", {
      get() {
        statusReads += 1;
        return 400 + statusReads;
      },
      enumerable: true,
    });
    const inheritedInit = Object.create(inheritedProto) as ResponseInit;
    const inheritedRes = Response.json({ ok: false }, inheritedInit);
    expect(inheritedRes.status).toBe(401);
    expect(statusReads).toBe(1);

    const mutatingHeaders: Record<string, string> = { "x-test": "one" };
    const orderLog: string[] = [];
    const orderedRes = Response.json(
      {
        toJSON() {
          orderLog.push("data.toJSON");
          mutatingHeaders["x-test"] = "two";
          return { ok: true };
        },
      },
      {
        headers: mutatingHeaders,
        status: {
          valueOf() {
            orderLog.push("status.valueOf");
            return 201;
          },
        } as unknown as number,
        statusText: {
          toString() {
            orderLog.push("statusText.toString");
            return "Created";
          },
        } as unknown as string,
      },
    );
    expect(orderLog).toEqual(["status.valueOf", "statusText.toString", "data.toJSON"]);
    expect(orderedRes.headers.get("x-test")).toBe("one");
    expect(orderedRes.status).toBe(201);
    expect(orderedRes.statusText).toBe("Created");

    const chunks: string[] = [];
    const textStream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue("alpha");
        controller.enqueue("beta");
        controller.close();
      },
    });
    for await (const chunk of textStream as unknown as AsyncIterable<string>) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual(["alpha", "beta"]);
    expect(textStream.locked).toBe(false);

    let defaultCanceled = false;
    const cancelStream = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(1);
        controller.enqueue(2);
      },
      cancel() {
        defaultCanceled = true;
      },
    });
    for await (const chunk of cancelStream as unknown as AsyncIterable<number>) {
      expect(chunk).toBe(1);
      break;
    }
    expect(defaultCanceled).toBe(true);
    expect(cancelStream.locked).toBe(false);

    let preventCanceled = false;
    const preventCancelStream = new ReadableStream<number>({
      start(controller) {
        controller.enqueue(10);
        controller.enqueue(20);
      },
      cancel() {
        preventCanceled = true;
      },
    });
    const preventIter = (
      preventCancelStream as unknown as {
        values: (opts?: { preventCancel?: boolean }) => AsyncIterableIterator<number>;
      }
    ).values({ preventCancel: true });
    for await (const chunk of preventIter) {
      expect(chunk).toBe(10);
      break;
    }
    expect(preventCanceled).toBe(false);
    expect(preventCancelStream.locked).toBe(false);

    let concurrentController!: ReadableStreamDefaultController<string>;
    const concurrentStream = new ReadableStream<string>({
      start(controller) {
        concurrentController = controller;
      },
    });
    const concurrentIter = (
      concurrentStream as unknown as {
        values: (opts?: { preventCancel?: boolean }) => AsyncIterableIterator<string>;
      }
    ).values({ preventCancel: true });
    const pendingNext = concurrentIter.next();
    const pendingReturn = concurrentIter.return!("early");
    await expect(pendingReturn).resolves.toEqual({ value: "early", done: true });
    await pendingNext.catch(() => {});
    expect(concurrentStream.locked).toBe(false);
    concurrentController.close();

    let legacyController!: ReadableStreamDefaultController<string>;
    const legacyStream = new ReadableStream<string>({
      start(controller) {
        legacyController = controller;
      },
    });
    const probeReader = new ReadableStream().getReader();
    const readerProto = Object.getPrototypeOf(probeReader) as { releaseLock: () => void };
    probeReader.releaseLock();
    const origProtoReleaseLock = readerProto.releaseLock;
    let blockFirstRelease = true;
    readerProto.releaseLock = function (this: ReadableStreamDefaultReader<unknown>) {
      if (blockFirstRelease) {
        blockFirstRelease = false;
        throw new TypeError("Cannot release a lock on a stream with pending read requests");
      }
      return origProtoReleaseLock.call(this);
    };
    try {
      const legacyIter = (
        legacyStream as unknown as {
          values: (opts?: { preventCancel?: boolean }) => AsyncIterableIterator<string>;
        }
      ).values({ preventCancel: true });
      const legacyNext = legacyIter.next();
      const legacyReturn = legacyIter.return!("early-103");
      legacyController.enqueue("chunk-1");
      await expect(legacyReturn).resolves.toEqual({ value: "early-103", done: true });
      await legacyNext;
      expect(legacyStream.locked).toBe(false);
    } finally {
      readerProto.releaseLock = origProtoReleaseLock;
    }
    expect(inheritedRes.headers.get("content-type")).toContain("application/json");
    const resBytes = await (inheritedRes as unknown as { bytes: () => Promise<Uint8Array> }).bytes();
    expect(new TextDecoder().decode(resBytes)).toBe('{"ok":false}');

    const blobBytes = await (new Blob(["abc"]) as unknown as { bytes: () => Promise<Uint8Array> }).bytes();
    expect(Array.from(blobBytes)).toEqual([97, 98, 99]);

    const buf = new ArrayBuffer(4);
    new Uint8Array(buf).set([1, 2, 3, 4]);
    const grown = (buf as unknown as { transfer: (len?: number) => ArrayBuffer }).transfer(6);
    expect(grown.byteLength).toBe(6);
    expect(Array.from(new Uint8Array(grown))).toEqual([1, 2, 3, 4, 0, 0]);
    expect(() => (buf as unknown as { transfer: () => ArrayBuffer }).transfer()).toThrow(TypeError);

    const resizable = new (ArrayBuffer as unknown as new (len: number, opts: { maxByteLength: number }) => ArrayBuffer)(
      4,
      { maxByteLength: 8 },
    );
    expect(() => (resizable as unknown as { transfer: (len: number) => ArrayBuffer }).transfer(16)).toThrow(RangeError);
    const fixed = (
      resizable as unknown as { transferToFixedLength: () => ArrayBuffer & { resizable?: boolean } }
    ).transferToFixedLength();
    expect(fixed.resizable).toBe(false);

    const oomBuf = new ArrayBuffer(4);
    new Uint8Array(oomBuf).set([1, 2, 3, 4]);
    expect(() =>
      (oomBuf as unknown as { transfer: (len?: number) => ArrayBuffer }).transfer(Number.MAX_SAFE_INTEGER),
    ).toThrow(RangeError);
    expect(oomBuf.byteLength).toBe(4);
    expect(Array.from(new Uint8Array(oomBuf))).toEqual([1, 2, 3, 4]);
    expect(() =>
      (oomBuf as unknown as { transferToFixedLength: (len?: number) => ArrayBuffer }).transferToFixedLength(
        Number.MAX_SAFE_INTEGER,
      ),
    ).toThrow(RangeError);
    expect(oomBuf.byteLength).toBe(4);
    expect(Array.from(new Uint8Array(oomBuf))).toEqual([1, 2, 3, 4]);

    const resizedInValueOf = new (
      ArrayBuffer as unknown as new (len: number, opts: { maxByteLength: number }) => ArrayBuffer & {
        resize: (len: number) => void;
      }
    )(4, { maxByteLength: 8 });
    new Uint8Array(resizedInValueOf).set([10, 20, 30, 40]);
    const resizedTransferred = (
      resizedInValueOf as unknown as { transfer: (len: unknown) => ArrayBuffer }
    ).transfer({
      valueOf() {
        resizedInValueOf.resize(2);
        return 4;
      },
    });
    expect(resizedTransferred.byteLength).toBe(4);
    expect(Array.from(new Uint8Array(resizedTransferred))).toEqual([10, 20, 0, 0]);

    const wasmBuf = new WebAssembly.Memory({ initial: 1 }).buffer;
    expect(() => (wasmBuf as unknown as { transfer: () => ArrayBuffer }).transfer()).toThrow(TypeError);
  });

  it("allows settingsSearch module evaluation to succeed when native Array.prototype.toSorted is absent", async () => {
    cleanups.push(stripAndReinstall([[Array.prototype, "toSorted"]]));
    vi.resetModules();
    const mod = await import("../components/settings/settingsSearch");
    expect(Array.isArray(mod.SETTINGS_SEARCH_ITEMS)).toBe(true);
    expect(mod.SETTINGS_SEARCH_ITEMS.length).toBeGreaterThan(20);
    expect(mod.SETTINGS_SEARCH_ITEMS.some((item) => item.id.startsWith("keybinding-"))).toBe(true);
  });

  it("keeps bootstrap polyfill ordering and chrome103 build target locked in config", () => {
    const polyfillIdx = bootstrapSource.indexOf('import "./lib/webCompatPolyfills"');
    const bootErrorIdx = bootstrapSource.indexOf('import { showBootError } from "./lib/bootError"');
    expect(polyfillIdx).toBeGreaterThanOrEqual(0);
    expect(bootErrorIdx).toBeGreaterThan(polyfillIdx);
    expect(viteConfigSource).toContain('"chrome103"');
    expect(viteConfigSource).toContain('"edge103"');
  });
});
