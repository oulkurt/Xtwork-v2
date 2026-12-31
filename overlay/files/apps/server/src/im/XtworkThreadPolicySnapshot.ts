import * as Effect from "effect/Effect";
import { isImThread } from "./XtworkImSecurity.ts";
import { PROACTIVE_INTERPRET_POLICY_DIGEST } from "./XtworkProactiveNavigator.ts";

export { PROACTIVE_INTERPRET_POLICY_DIGEST };
export const READ_ONLY_WORK_THREAD_POLICY_DIGEST = "xtwork:work-thread:read";

export function isXtworkWorkThreadPrefix(threadId: string | undefined): boolean {
  if (!threadId) return false;
  return threadId.startsWith("xtwork-work-") || threadId.startsWith("xtwork-task-");
}

export interface XtworkThreadWritePolicySnapshot {
  readonly protected: boolean;
  readonly readOnly: boolean;
  readonly failClosed: boolean;
  readonly policyDigest: string | null;
  readonly noTools?: boolean;
  readonly noOutbound?: boolean;
}

export interface XtworkLiveWritePolicyQuery {
  readonly threadId: string;
  readonly runId?: string | null;
  readonly attemptId?: string | null;
  readonly workspace?: string | null;
  readonly projectId?: string | null;
  readonly taskId?: string | null;
}

export interface XtworkLiveWritePolicyVerdict {
  readonly allowed: boolean;
  readonly protected: boolean;
  readonly readOnly: boolean;
  readonly failClosed: boolean;
  readonly reason?: string;
  readonly projectId?: string | null;
  readonly noTools?: boolean;
  readonly noOutbound?: boolean;
  readonly policyDigest?: string | null;
}

type ThreadPolicyProbe = (
  threadId: string,
  runId?: string | null,
) => XtworkThreadWritePolicySnapshot;

type LiveWritePolicyVerifier = (
  query: XtworkLiveWritePolicyQuery,
) => Effect.Effect<XtworkLiveWritePolicyVerdict>;

let activeThreadPolicyProbe: ThreadPolicyProbe | undefined;
let activeLiveWritePolicyVerifier: LiveWritePolicyVerifier | undefined;

export function setXtworkThreadPolicyProbe(probe: ThreadPolicyProbe | undefined): void {
  activeThreadPolicyProbe = probe;
}

export function setXtworkLiveWritePolicyVerifier(
  verifier: LiveWritePolicyVerifier | undefined,
): void {
  activeLiveWritePolicyVerifier = verifier;
}

function tightenWritePolicySnapshot(
  snap: XtworkThreadWritePolicySnapshot,
): XtworkThreadWritePolicySnapshot {
  if (snap.failClosed === true || snap.policyDigest === PROACTIVE_INTERPRET_POLICY_DIGEST) {
    return {
      ...snap,
      readOnly: true,
      noTools: true,
      noOutbound: true,
    };
  }
  return snap;
}

function computeXtworkThreadWritePolicySnapshot(
  threadId: string | undefined,
  runId?: string | null,
): XtworkThreadWritePolicySnapshot {
  if (!threadId) {
    return {
      protected: false,
      readOnly: true,
      failClosed: true,
      policyDigest: null,
    };
  }
  if (activeThreadPolicyProbe !== undefined) {
    try {
      return activeThreadPolicyProbe(threadId, runId);
    } catch {
      return {
        protected: true,
        readOnly: true,
        failClosed: true,
        policyDigest: null,
      };
    }
  }
  if (isImThread(threadId)) {
    return {
      protected: true,
      readOnly: true,
      failClosed: true,
      policyDigest: null,
    };
  }
  if (isXtworkWorkThreadPrefix(threadId)) {
    return {
      protected: false,
      readOnly: true,
      failClosed: true,
      policyDigest: READ_ONLY_WORK_THREAD_POLICY_DIGEST,
    };
  }
  return {
    protected: false,
    readOnly: false,
    failClosed: false,
    policyDigest: null,
  };
}

export function inspectXtworkThreadWritePolicy(
  threadId: string | undefined,
  runId?: string | null,
): XtworkThreadWritePolicySnapshot {
  return tightenWritePolicySnapshot(computeXtworkThreadWritePolicySnapshot(threadId, runId));
}

function mergeLiveWritePolicyVerdict(
  verdict: XtworkLiveWritePolicyVerdict,
  snap: XtworkThreadWritePolicySnapshot,
): XtworkLiveWritePolicyVerdict {
  const mergedFailClosed = verdict.failClosed || snap.failClosed;
  const mergedReadOnly = verdict.readOnly || snap.readOnly;
  const mergedProtected = verdict.protected || snap.protected;
  const mergedDigest = verdict.policyDigest ?? snap.policyDigest ?? null;
  const tightened =
    mergedFailClosed === true || mergedDigest === PROACTIVE_INTERPRET_POLICY_DIGEST;
  const mergedNoTools = verdict.noTools === true || snap.noTools === true || tightened;
  const mergedNoOutbound = verdict.noOutbound === true || snap.noOutbound === true || tightened;
  const effectiveReadOnly = mergedReadOnly || tightened;
  const allowed =
    verdict.allowed === true &&
    !mergedProtected &&
    !effectiveReadOnly &&
    !mergedFailClosed &&
    !mergedNoTools &&
    !mergedNoOutbound;
  const reason = allowed
    ? verdict.reason
    : (verdict.reason ??
      (mergedFailClosed
        ? "policy_fail_closed"
        : mergedNoTools
          ? "policy_no_tools"
          : mergedNoOutbound
            ? "policy_no_outbound"
            : "policy_read_only"));
  return {
    ...verdict,
    allowed,
    protected: mergedProtected,
    readOnly: effectiveReadOnly,
    failClosed: mergedFailClosed,
    noTools: mergedNoTools,
    noOutbound: mergedNoOutbound,
    policyDigest: mergedDigest,
    ...(reason === undefined ? {} : { reason }),
  };
}

export function verifyXtworkLiveWritePolicy(
  query: XtworkLiveWritePolicyQuery,
): Effect.Effect<XtworkLiveWritePolicyVerdict> {
  const threadId = query.threadId.trim();
  if (threadId === "") {
    return Effect.succeed({
      allowed: false,
      protected: false,
      readOnly: true,
      failClosed: true,
      noTools: true,
      noOutbound: true,
      policyDigest: null,
      reason: "missing_thread_id",
    });
  }
  if (activeLiveWritePolicyVerifier !== undefined) {
    return Effect.suspend(() => activeLiveWritePolicyVerifier!({ ...query, threadId })).pipe(
      Effect.map((verdict) =>
        mergeLiveWritePolicyVerdict(verdict, inspectXtworkThreadWritePolicy(threadId, query.runId)),
      ),
      Effect.catchCause(() =>
        Effect.succeed({
          allowed: false,
          protected: true,
          readOnly: true,
          failClosed: true,
          noTools: true,
          noOutbound: true,
          policyDigest: null,
          reason: "live_policy_verifier_failed",
        }),
      ),
    );
  }
  const snap = inspectXtworkThreadWritePolicy(threadId, query.runId);
  const allowed =
    !snap.protected &&
    !snap.readOnly &&
    !snap.failClosed &&
    snap.noTools !== true &&
    snap.noOutbound !== true;
  return Effect.succeed({
    allowed,
    protected: snap.protected,
    readOnly: snap.readOnly,
    failClosed: snap.failClosed,
    noTools: snap.noTools === true,
    noOutbound: snap.noOutbound === true,
    policyDigest: snap.policyDigest,
    ...(allowed
      ? {}
      : {
          reason: snap.failClosed
            ? "policy_fail_closed"
            : snap.noTools === true
              ? "policy_no_tools"
              : snap.noOutbound === true
                ? "policy_no_outbound"
                : "policy_read_only",
        }),
  });
}
