// @effect-diagnostics nodeBuiltinImport:off
import { existsSync, statSync, watch, type FSWatcher } from "node:fs";
import { shouldNotifyForVaultChange } from "./vaultFileKind.ts";

const DEFAULT_DEBOUNCE_MS = 300;
const DEFAULT_RESTART_DELAY_MS = 5_000;
const MAX_RESTART_DELAY_MS = 5 * 60_000;
const DEFAULT_RECURSIVE_RETRY_DELAY_MS = 60_000;
const MAX_RECURSIVE_RETRY_DELAY_MS = 60 * 60_000;

export type VaultWatchFn = (
  path: string,
  options: { readonly recursive: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => FSWatcher;

export interface VaultWatcher {
  readonly sync: () => void;
  readonly stop: () => void;
  readonly getState: () => {
    readonly watchedRoot: string | null;
    readonly watchMode: "recursive" | "shallow" | null;
  };
}

function isExistingDirectory(dirPath: string): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

export function createVaultWatcher(options: {
  readonly getRootPath: () => string | null;
  readonly isEnabled: () => boolean;
  readonly onChanged: () => void;
  readonly watchImpl?: VaultWatchFn;
  readonly isDirectoryImpl?: (path: string) => boolean;
  readonly debounceMs?: number;
  readonly restartDelayMs?: number;
  readonly recursiveRetryDelayMs?: number;
}): VaultWatcher {
  const watchImpl = options.watchImpl ?? (watch as unknown as VaultWatchFn);
  const isDir = options.isDirectoryImpl ?? isExistingDirectory;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const restartDelayMs = options.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS;
  const recursiveRetryDelayMs = options.recursiveRetryDelayMs ?? DEFAULT_RECURSIVE_RETRY_DELAY_MS;

  let active = true;
  let watchFailures = 0;
  let failingRoot: string | null = null;
  let watcher: FSWatcher | null = null;
  let watchedRoot: string | null = null;
  let watchMode: "recursive" | "shallow" | null = null;
  let recursiveFailures = 0;
  let degradedRoot: string | null = null;
  let recursiveRetryDue = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const notifyVaultChanged = (): void => {
    if (!active) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (active) options.onChanged();
    }, debounceMs);
  };

  const closeWatcher = (): void => {
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = null;
    }
    watchedRoot = null;
    watchMode = null;
  };

  const resetWatchFailures = (): void => {
    watchFailures = 0;
    failingRoot = null;
  };

  const scheduleRestart = (delay = restartDelayMs, recoverRecursive = false): void => {
    if (!active || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      recursiveRetryDue = recoverRecursive;
      sync();
    }, delay);
  };

  const scheduleRecursiveRecovery = (): void => {
    const delay = Math.min(
      recursiveRetryDelayMs * 2 ** Math.max(0, recursiveFailures - 1),
      MAX_RECURSIVE_RETRY_DELAY_MS,
    );
    scheduleRestart(delay, true);
  };

  const noteRecursiveFailure = (rootPath: string): void => {
    degradedRoot = rootPath;
    recursiveFailures += 1;
  };

  const registerWatcher = (rootPath: string, recursive: boolean): FSWatcher => {
    const next = watchImpl(rootPath, { recursive }, (_eventType, filename) => {
      if (watcher !== next) return;
      if (!isDir(rootPath)) {
        sync();
        notifyVaultChanged();
        return;
      }
      if (shouldNotifyForVaultChange(filename)) {
        notifyVaultChanged();
      }
    });

    next.on("error", () => {
      if (watcher !== next) return;
      closeWatcher();
      watchedRoot = rootPath;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      recursiveRetryDue = false;
      if (recursive) {
        noteRecursiveFailure(rootPath);
        if (!isDir(rootPath)) {
          scheduleRestart();
          return;
        }
        try {
          openShallowWatcher(rootPath);
          resetWatchFailures();
          scheduleRecursiveRecovery();
          notifyVaultChanged();
        } catch {
          scheduleRestart();
        }
      } else {
        scheduleRestart();
      }
    });

    return next;
  };

  const openShallowWatcher = (rootPath: string): void => {
    const next = registerWatcher(rootPath, false);
    watcher = next;
    watchedRoot = rootPath;
    watchMode = "shallow";
  };

  const tryRecursiveWatcher = (rootPath: string): boolean => {
    try {
      const next = registerWatcher(rootPath, true);
      closeWatcher();
      watcher = next;
      watchedRoot = rootPath;
      watchMode = "recursive";
      return true;
    } catch {
      noteRecursiveFailure(rootPath);
      return false;
    }
  };

  const openWatcher = (rootPath: string): void => {
    if (tryRecursiveWatcher(rootPath)) return;
    try {
      openShallowWatcher(rootPath);
    } catch {
      watchedRoot = null;
    }
  };

  const sync = (): void => {
    if (!active) return;
    const rootPath = options.isEnabled() ? options.getRootPath() : null;

    if (!rootPath) {
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      resetWatchFailures();
      recursiveFailures = 0;
      degradedRoot = null;
      recursiveRetryDue = false;
      if (watcher) {
        closeWatcher();
      } else {
        watchedRoot = null;
      }
      return;
    }

    if (failingRoot !== rootPath) resetWatchFailures();
    if (watchedRoot !== rootPath) {
      recursiveFailures = 0;
      degradedRoot = null;
      recursiveRetryDue = false;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
    }

    if (!isDir(rootPath)) {
      if (watcher) closeWatcher();
      watchedRoot = rootPath;
      scheduleRestart();
      return;
    }

    if (watchedRoot === rootPath && watcher) {
      if (watchMode === "shallow" && recursiveRetryDue) {
        recursiveRetryDue = false;
        if (tryRecursiveWatcher(rootPath)) {
          notifyVaultChanged();
        } else {
          scheduleRecursiveRecovery();
        }
      }
      return;
    }

    closeWatcher();
    openWatcher(rootPath);
    if (watcher) {
      resetWatchFailures();
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = null;
      if (watchMode === "shallow") scheduleRecursiveRecovery();
      notifyVaultChanged();
    } else {
      watchedRoot = rootPath;
      failingRoot = rootPath;
      watchFailures += 1;
      scheduleRestart(
        Math.min(restartDelayMs * 2 ** (watchFailures - 1), MAX_RESTART_DELAY_MS),
      );
    }
  };

  const stop = (): void => {
    active = false;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (restartTimer) clearTimeout(restartTimer);
    debounceTimer = null;
    restartTimer = null;
    resetWatchFailures();
    recursiveFailures = 0;
    degradedRoot = null;
    recursiveRetryDue = false;
    closeWatcher();
  };

  return {
    sync,
    stop,
    getState: () => ({
      watchedRoot,
      watchMode,
    }),
  };
}
