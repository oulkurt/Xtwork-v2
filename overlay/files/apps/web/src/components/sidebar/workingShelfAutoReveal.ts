import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import type {
  EnvironmentShellStatus,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { environmentShell } from "../../state/shell";

export interface WorkingShelfShellSyncToken {
  readonly status: EnvironmentShellStatus;
  readonly generation: number;
}

export type WorkingShelfRevealThread = Pick<
  EnvironmentThreadShell,
  "id" | "environmentId" | "runtime" | "latestRun" | "archivedAt" | "settledOverride" | "snoozedAt"
>;

export interface WorkingShelfRevealState {
  readonly knownThreadKeys: ReadonlySet<string>;
  readonly pendingNewThreadKeys: ReadonlySet<string>;
  readonly autoExpanded: boolean;
  readonly lastStoredExpanded: boolean;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly shellSyncTokens: ReadonlyMap<string, WorkingShelfShellSyncToken>;
}

export interface AdvanceWorkingShelfRevealInput {
  readonly threads: readonly WorkingShelfRevealThread[];
  readonly allThreads?: readonly WorkingShelfRevealThread[] | undefined;
  readonly workingThreads: readonly WorkingShelfRevealThread[];
  readonly workingShelfEnabled: boolean;
  readonly storedExpanded: boolean;
  readonly isSearching: boolean;
  readonly routeRowThreadKey: string | null;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly shellSyncTokens: ReadonlyMap<string, WorkingShelfShellSyncToken>;
}

const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function threadKeyOf(thread: Pick<WorkingShelfRevealThread, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function isUnstartedThread(thread: WorkingShelfRevealThread): boolean {
  return (
    thread.runtime === null &&
    thread.latestRun === null &&
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.snoozedAt == null
  );
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const key of right) {
    if (!left.has(key)) return false;
  }
  return true;
}

function sameShellSyncTokens(
  left: ReadonlyMap<string, WorkingShelfShellSyncToken>,
  right: ReadonlyMap<string, WorkingShelfShellSyncToken>,
): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const [envId, token] of right) {
    const prev = left.get(envId);
    if (prev === undefined || prev.status !== token.status || prev.generation !== token.generation) {
      return false;
    }
  }
  return true;
}

function isEnvironmentSyncing(
  environmentId: EnvironmentId,
  previous: WorkingShelfRevealState,
  input: AdvanceWorkingShelfRevealInput,
): boolean {
  const currentToken = input.shellSyncTokens.get(environmentId);
  if (currentToken !== undefined) {
    const previousToken = previous.shellSyncTokens.get(environmentId);
    if (
      currentToken.status !== "live" ||
      previousToken === undefined ||
      previousToken.status !== "live" ||
      previousToken.generation !== currentToken.generation
    ) {
      return true;
    }
  }
  return (
    input.connectedEnvironmentIds.includes(environmentId) &&
    !previous.connectedEnvironmentIds.includes(environmentId)
  );
}

export function createInitialWorkingShelfRevealState(input: {
  readonly threads: readonly WorkingShelfRevealThread[];
  readonly allThreads?: readonly WorkingShelfRevealThread[] | undefined;
  readonly storedExpanded: boolean;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly shellSyncTokens: ReadonlyMap<string, WorkingShelfShellSyncToken>;
}): WorkingShelfRevealState {
  const knownSource = input.allThreads ?? input.threads;
  return {
    knownThreadKeys: input.storedExpanded ? EMPTY_STRING_SET : new Set(knownSource.map(threadKeyOf)),
    pendingNewThreadKeys: EMPTY_STRING_SET,
    autoExpanded: false,
    lastStoredExpanded: input.storedExpanded,
    connectedEnvironmentIds: input.connectedEnvironmentIds,
    shellSyncTokens: input.shellSyncTokens,
  };
}

export function applyManualWorkingShelfToggle(
  state: WorkingShelfRevealState,
  nextExpanded: boolean,
  threads: readonly WorkingShelfRevealThread[],
  allThreads?: readonly WorkingShelfRevealThread[] | undefined,
): WorkingShelfRevealState {
  const knownSource = allThreads ?? threads;
  return {
    ...state,
    knownThreadKeys: nextExpanded ? EMPTY_STRING_SET : new Set(knownSource.map(threadKeyOf)),
    pendingNewThreadKeys: EMPTY_STRING_SET,
    autoExpanded: false,
    lastStoredExpanded: nextExpanded,
  };
}

export function advanceWorkingShelfRevealState(
  previous: WorkingShelfRevealState,
  input: AdvanceWorkingShelfRevealInput,
): WorkingShelfRevealState {
  const connectedChanged = !arrayElementsEqual(
    previous.connectedEnvironmentIds,
    input.connectedEnvironmentIds,
  );
  const shellSyncChanged = !sameShellSyncTokens(previous.shellSyncTokens, input.shellSyncTokens);

  if (input.storedExpanded) {
    if (
      previous.lastStoredExpanded &&
      !previous.autoExpanded &&
      previous.knownThreadKeys.size === 0 &&
      previous.pendingNewThreadKeys.size === 0 &&
      !connectedChanged &&
      !shellSyncChanged
    ) {
      return previous;
    }
    return {
      knownThreadKeys: EMPTY_STRING_SET,
      pendingNewThreadKeys: EMPTY_STRING_SET,
      autoExpanded: false,
      lastStoredExpanded: true,
      connectedEnvironmentIds: connectedChanged
        ? input.connectedEnvironmentIds
        : previous.connectedEnvironmentIds,
      shellSyncTokens: shellSyncChanged ? input.shellSyncTokens : previous.shellSyncTokens,
    };
  }

  const knownSource = input.allThreads ?? input.threads;

  if (previous.lastStoredExpanded) {
    return {
      knownThreadKeys: new Set(knownSource.map(threadKeyOf)),
      pendingNewThreadKeys: EMPTY_STRING_SET,
      autoExpanded: false,
      lastStoredExpanded: false,
      connectedEnvironmentIds: connectedChanged
        ? input.connectedEnvironmentIds
        : previous.connectedEnvironmentIds,
      shellSyncTokens: shellSyncChanged ? input.shellSyncTokens : previous.shellSyncTokens,
    };
  }

  const workingKeys =
    input.workingThreads.length === 0
      ? EMPTY_STRING_SET
      : new Set(input.workingThreads.map(threadKeyOf));
  const nextKnownKeys = new Set<string>(knownSource.map(threadKeyOf));
  const nextPendingKeys = new Set<string>();
  let shouldAutoExpand = false;
  const canRevealNow =
    input.workingShelfEnabled && !input.isSearching && !previous.autoExpanded;

  for (const thread of input.threads) {
    const key = threadKeyOf(thread);
    nextKnownKeys.add(key);

    const isKnown = previous.knownThreadKeys.has(key);
    const wasPending = previous.pendingNewThreadKeys.has(key);
    if (isKnown && !wasPending) continue;

    if (isEnvironmentSyncing(thread.environmentId, previous, input)) continue;

    if (workingKeys.has(key)) {
      if (canRevealNow && key !== input.routeRowThreadKey) {
        shouldAutoExpand = true;
      }
      continue;
    }

    if (isUnstartedThread(thread) && key !== input.routeRowThreadKey) {
      nextPendingKeys.add(key);
    }
  }

  const nextAutoExpanded = shouldAutoExpand
    ? true
    : input.workingShelfEnabled && input.workingThreads.length > 0
      ? previous.autoExpanded
      : false;
  const resolvedPending = nextPendingKeys.size === 0 ? EMPTY_STRING_SET : nextPendingKeys;
  const knownChanged = !sameStringSet(previous.knownThreadKeys, nextKnownKeys);
  const pendingChanged = !sameStringSet(previous.pendingNewThreadKeys, resolvedPending);

  if (
    !knownChanged &&
    !pendingChanged &&
    nextAutoExpanded === previous.autoExpanded &&
    !connectedChanged &&
    !shellSyncChanged
  ) {
    return previous;
  }

  return {
    knownThreadKeys: knownChanged ? nextKnownKeys : previous.knownThreadKeys,
    pendingNewThreadKeys: pendingChanged ? resolvedPending : previous.pendingNewThreadKeys,
    autoExpanded: nextAutoExpanded,
    lastStoredExpanded: false,
    connectedEnvironmentIds: connectedChanged
      ? input.connectedEnvironmentIds
      : previous.connectedEnvironmentIds,
    shellSyncTokens: shellSyncChanged ? input.shellSyncTokens : previous.shellSyncTokens,
  };
}

const workingShelfShellSyncTokensAtom = Atom.make((get) => {
  const next = new Map<string, WorkingShelfShellSyncToken>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    next.set(environmentId, { status: shell.status, generation: shell.generation });
  }
  const previous = Option.getOrNull(
    get.self<ReadonlyMap<string, WorkingShelfShellSyncToken>>(),
  );
  return previous !== null && sameShellSyncTokens(previous, next) ? previous : next;
}).pipe(Atom.withLabel("sidebar-working-shelf-shell-sync-tokens"));

export function useWorkingShelfShellSyncTokens(): ReadonlyMap<string, WorkingShelfShellSyncToken> {
  return useAtomValue(workingShelfShellSyncTokensAtom);
}
