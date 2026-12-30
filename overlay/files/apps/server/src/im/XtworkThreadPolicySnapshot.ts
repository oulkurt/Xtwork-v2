import { isImThread } from "./XtworkImSecurity.ts";

export const READ_ONLY_WORK_THREAD_POLICY_DIGEST = "xtwork:work-thread:read";

export interface XtworkThreadWritePolicySnapshot {
  readonly protected: boolean;
  readonly readOnly: boolean;
  readonly failClosed: boolean;
  readonly policyDigest: string | null;
}

type ThreadPolicyProbe = (
  threadId: string,
  runId?: string | null,
) => XtworkThreadWritePolicySnapshot;

let activeThreadPolicyProbe: ThreadPolicyProbe | undefined;

export function setXtworkThreadPolicyProbe(probe: ThreadPolicyProbe | undefined): void {
  activeThreadPolicyProbe = probe;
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
  if (threadId.startsWith("xtwork-task-")) {
    return {
      protected: false,
      readOnly: true,
      failClosed: true,
      policyDigest: null,
    };
  }
  return {
    protected: false,
    readOnly: false,
    failClosed: false,
    policyDigest: null,
  };
}
