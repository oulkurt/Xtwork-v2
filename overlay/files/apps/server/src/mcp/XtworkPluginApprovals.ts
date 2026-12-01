// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";

export interface PluginApprovalInput {
  readonly threadId: string;
  readonly runId?: string | undefined;
  readonly pluginId: string;
  readonly toolName: string;
  readonly input: unknown;
}

export interface PluginApprovalRequest {
  readonly id: string;
  readonly threadId: string;
  readonly runId?: string;
  readonly pluginId: string;
  readonly toolName: string;
  readonly inputSummary: string;
  readonly input: unknown;
  readonly createdAt: string;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 180_000;

const summarizeInput = (input: unknown): string => {
  try {
    const serialized = JSON.stringify(input);
    if (serialized === undefined) return "";
    return serialized.length > 4000 ? serialized.slice(0, 4000) : serialized;
  } catch {
    return "";
  }
};

export class XtworkPluginApprovals {
  private readonly pending = new Map<
    string,
    {
      readonly request: PluginApprovalRequest;
      readonly finish: (approved: boolean) => void;
    }
  >();
  private readonly listeners = new Set<() => void>();
  private readonly timeoutMs: number;

  constructor(timeoutMs = DEFAULT_APPROVAL_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  list(threadId?: string): ReadonlyArray<PluginApprovalRequest> {
    const all = [...this.pending.values()].map(({ request }) => request);
    return threadId === undefined ? all : all.filter((item) => item.threadId === threadId);
  }

  get(id: string): PluginApprovalRequest | undefined {
    return this.pending.get(id)?.request;
  }

  decide(id: string, approved: boolean, expectedThreadId?: string): boolean {
    const entry = this.pending.get(id);
    if (entry === undefined) return false;
    if (expectedThreadId !== undefined && entry.request.threadId !== expectedThreadId) {
      return false;
    }
    entry.finish(approved);
    return true;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  require(params: PluginApprovalInput, signal?: AbortSignal): Promise<void> {
    const id = NodeCrypto.randomUUID();
    const request: PluginApprovalRequest = Object.freeze({
      id,
      threadId: params.threadId,
      ...(params.runId !== undefined ? { runId: params.runId } : {}),
      pluginId: params.pluginId,
      toolName: params.toolName,
      inputSummary: summarizeInput(params.input),
      input: params.input,
      createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
    });
    return new Promise<void>((resolve, reject) => {
      const deadline = AbortSignal.any([
        AbortSignal.timeout(this.timeoutMs),
        ...(signal !== undefined ? [signal] : []),
      ]);
      if (deadline.aborted) {
        reject(new Error("The plugin tool call was canceled or timed out."));
        return;
      }
      let settled = false;
      const finish = (approved: boolean, reason?: string) => {
        if (settled) return;
        settled = true;
        this.pending.delete(id);
        deadline.removeEventListener("abort", onAbort);
        this.emitChange();
        if (approved) {
          resolve();
        } else {
          reject(
            new Error(reason ?? "The local user declined or did not approve this plugin tool call."),
          );
        }
      };
      const onAbort = () => {
        finish(false, "The plugin tool approval was canceled or timed out.");
      };
      this.pending.set(id, {
        request,
        finish: (approved) => finish(approved),
      });
      deadline.addEventListener("abort", onAbort, { once: true });
      this.emitChange();
    });
  }

  private emitChange(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {}
    }
  }
}
