import * as Effect from "effect/Effect";
import { isImThread } from "./XtworkImSecurity.ts";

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

export function inspectXtworkThreadWritePolicy(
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
      reason: "missing_thread_id",
    });
  }
  if (activeLiveWritePolicyVerifier !== undefined) {
    return Effect.suspend(() => activeLiveWritePolicyVerifier!({ ...query, threadId })).pipe(
      Effect.catchCause(() =>
        Effect.succeed({
          allowed: false,
          protected: true,
          readOnly: true,
          failClosed: true,
          reason: "live_policy_verifier_failed",
        }),
      ),
    );
  }
  const snap = inspectXtworkThreadWritePolicy(threadId, query.runId);
  const allowed = !snap.protected && !snap.readOnly && !snap.failClosed;
  return Effect.succeed({
    allowed,
    protected: snap.protected,
    readOnly: snap.readOnly,
    failClosed: snap.failClosed,
    ...(allowed ? {} : { reason: snap.failClosed ? "policy_fail_closed" : "policy_read_only" }),
  });
}
