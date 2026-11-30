import type { EnvironmentId } from "@t3tools/contracts";
import { ShieldAlertIcon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Button } from "../ui/button";
import {
  acquirePluginEventStream,
  decidePluginApproval,
  listPluginApprovals,
  type PluginApprovalRequest,
} from "./pluginClient";

function formatApprovalPreview(approval: PluginApprovalRequest): {
  readonly filePath: string | null;
  readonly paramsText: string;
} {
  let filePath: string | null = null;
  if (
    typeof approval.input === "object" &&
    approval.input !== null &&
    !Array.isArray(approval.input)
  ) {
    const record = approval.input as Record<string, unknown>;
    if (typeof record.path === "string" && record.path.length > 0) {
      filePath = record.path;
    }
    try {
      const formatted = JSON.stringify(approval.input, null, 2);
      if (formatted) {
        return {
          filePath,
          paramsText: formatted.length > 1500 ? `${formatted.slice(0, 1500)}…` : formatted,
        };
      }
    } catch {}
  }
  return {
    filePath,
    paramsText: approval.inputSummary,
  };
}

function isApprovalArray(value: unknown): value is ReadonlyArray<PluginApprovalRequest> {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        typeof (item as PluginApprovalRequest).id === "string" &&
        typeof (item as PluginApprovalRequest).threadId === "string" &&
        typeof (item as PluginApprovalRequest).toolName === "string",
    )
  );
}

export const PluginApprovalBanner = memo(function PluginApprovalBanner({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const active =
    isElectron &&
    environmentId === primaryEnvironmentId &&
    typeof window !== "undefined" &&
    Boolean(window.desktopBridge);

  const [approvals, setApprovals] = useState<ReadonlyArray<PluginApprovalRequest>>([]);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      if (!active) return;
      try {
        const items = await listPluginApprovals(threadId, signal);
        if (!signal?.aborted) {
          setApprovals(items.filter((item) => item.threadId === threadId));
        }
      } catch {}
    },
    [active, threadId],
  );

  useEffect(() => {
    if (!active) {
      setApprovals([]);
      return;
    }
    const controller = new AbortController();
    void refresh(controller.signal);

    const unsubscribe = acquirePluginEventStream((event) => {
      if (event.event !== "plugin.approvalChanged") return;
      const data = event.data;
      if (
        typeof data === "object" &&
        data !== null &&
        "approvals" in data &&
        isApprovalArray((data as { approvals: unknown }).approvals)
      ) {
        setApprovals(
          (data as { approvals: ReadonlyArray<PluginApprovalRequest> }).approvals.filter(
            (item) => item.threadId === threadId,
          ),
        );
        return;
      }
      void refresh();
    });

    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [active, threadId, refresh]);

  const decide = async (approval: PluginApprovalRequest, approved: boolean) => {
    if (submittingId !== null) return;
    setSubmittingId(approval.id);
    setError(null);
    try {
      await decidePluginApproval(approval.id, approved, approval.threadId);
      setApprovals((current) => current.filter((item) => item.id !== approval.id));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "提交插件确认失败");
    } finally {
      setSubmittingId(null);
    }
  };

  if (!active || approvals.length === 0) return null;

  return (
    <div className="mb-2 flex max-h-80 flex-col gap-2 overflow-auto" data-testid="plugin-approval-banner">
      {approvals.map((approval) => {
        const preview = formatApprovalPreview(approval);
        const busy = submittingId === approval.id;
        return (
          <section
            key={approval.id}
            aria-label={`插件操作确认：${approval.toolName}`}
            className="rounded-lg border border-warning/40 bg-background p-3 text-xs shadow-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <ShieldAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <span>
                插件 {approval.pluginId} 请求执行 {approval.toolName}
              </span>
            </div>
            {preview.filePath ? (
              <p className="mt-1.5 font-mono text-muted-foreground">文件：{preview.filePath}</p>
            ) : null}
            {preview.paramsText ? (
              <pre className="mt-1.5 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/40 p-2 font-mono text-[11px]">
                {preview.paramsText}
              </pre>
            ) : null}
            <div className="mt-2 flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="default"
                disabled={busy}
                onClick={() => void decide(approval, true)}
              >
                批准
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => void decide(approval, false)}
              >
                拒绝
              </Button>
            </div>
            {error !== null ? (
              <p role="alert" className="mt-2 text-destructive">
                {error}
              </p>
            ) : null}
          </section>
        );
      })}
    </div>
  );
});
