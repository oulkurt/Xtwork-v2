// @effect-diagnostics nodeBuiltinImport:off
import { EventEmitter } from "node:events";
import type { FSWatcher } from "node:fs";
import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { createVaultWatcher } from "./vaultWatcher.ts";

class FakeWatcher extends EventEmitter {
  closed = false;
  close(): void {
    this.closed = true;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("vaultWatcher", () => {
  it("debounces visible changes, ignores hidden entries, and falls back to shallow watch on recursive error", () => {
    vi.useFakeTimers();
    const created: Array<{
      readonly recursive: boolean;
      readonly watcher: FakeWatcher;
      readonly listener: (eventType: string, filename: string | Buffer | null) => void;
    }> = [];
    const onChanged = vi.fn();
    let enabled = true;
    const rootPath = "/tmp/fake-vault";

    const vaultWatcher = createVaultWatcher({
      getRootPath: () => rootPath,
      isEnabled: () => enabled,
      onChanged,
      isDirectoryImpl: () => true,
      debounceMs: 100,
      restartDelayMs: 500,
      recursiveRetryDelayMs: 1_000,
      watchImpl: (_path, options, listener) => {
        const fake = new FakeWatcher();
        created.push({ recursive: options.recursive, watcher: fake, listener });
        return fake as unknown as FSWatcher;
      },
    });

    vaultWatcher.sync();
    expect(vaultWatcher.getState()).toEqual({ watchedRoot: rootPath, watchMode: "recursive" });
    vi.advanceTimersByTime(100);
    expect(onChanged).toHaveBeenCalledTimes(1);

    created[0]!.listener("change", ".obsidian/workspace.json");
    vi.advanceTimersByTime(200);
    expect(onChanged).toHaveBeenCalledTimes(1);

    created[0]!.listener("change", "notes/a.md");
    created[0]!.listener("change", "notes/b.md");
    vi.advanceTimersByTime(100);
    expect(onChanged).toHaveBeenCalledTimes(2);

    created[0]!.watcher.emit("error", new Error("ENOSPC"));
    expect(vaultWatcher.getState()).toEqual({ watchedRoot: rootPath, watchMode: "shallow" });
    expect(created).toHaveLength(2);
    expect(created[1]?.recursive).toBe(false);

    vi.advanceTimersByTime(1_000);
    expect(vaultWatcher.getState()).toEqual({ watchedRoot: rootPath, watchMode: "recursive" });

    enabled = false;
    vaultWatcher.sync();
    expect(vaultWatcher.getState()).toEqual({ watchedRoot: null, watchMode: null });
    vaultWatcher.stop();
  });
});
