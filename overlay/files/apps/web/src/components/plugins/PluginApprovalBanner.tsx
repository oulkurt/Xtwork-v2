import type { EnvironmentId } from "@t3tools/contracts";
import { ShieldAlertIcon } from "lucide-react";
import { memo, useCallback, useEffect, useState } from "react";
import { isElectron } from "../../env";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import "../xtwork/xtworkMotion.css";
import {
  acquirePluginEventStream,
  decidePluginApproval,
  listPluginApprovals,
  type PluginApprovalRequest,
} from "./pluginClient";

const TOOL_ACTION_TITLES: Readonly<Record<string, string>> = {
  obsidian__write: "Obsidian 笔记请求写入文件",
  todo__delete: "待办插件请求删除条目",
  calendar__delete: "日程插件请求删除事件",
};

function formatApprovalTitle(approval: PluginApprovalRequest): string {
  return (
    TOOL_ACTION_TITLES[approval.toolName] ??
    `插件 ${approval.pluginId} 请求执行 ${approval.toolName}`
  );
}

function formatApprovalPreview(approval: PluginApprovalRequest): {
  readonly filePath: string | null;
  readonly contentPreview: string | null;
  readonly rawParamsText: string;
} {
  let filePath: string | null = null;
  let contentPreview: string | null = null;
  if (
    typeof approval.input === "object" &&
    approval.input !== null &&
    !Array.isArray(approval.input)
  ) {
    const record = approval.input as Record<string, unknown>;
    if (typeof record.path === "string" && record.path.length > 0) {
      filePath = record.path;
    }
    if (typeof record.content === "string" && record.content.length > 0) {
      contentPreview =
        record.content.length > 900 ? `${record.content.slice(0, 900)}…` : record.content;
    }
    try {
      const formatted = JSON.stringify(approval.input, null, 2);
      if (formatted) {
        return {
          filePath,
          contentPreview,
          rawParamsText: formatted.length > 1500 ? `${formatted.slice(0, 1500)}…` : formatted,
        };
      }
    } catch {}
  }
  return {
    filePath,
    contentPreview,
    rawParamsText: approval.inputSummary,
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
    await decidePluginApproval(approval.id, approved, approval.threadId)
      .then(() => {
        setApprovals((current) => current.filter((item) => item.id !== approval.id));
      })
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : "提交插件确认失败");
      })
      .finally(() => setSubmittingId(null));
  };

  if (!active || approvals.length === 0) return null;

  return (
    <div
      className="xtwork-panel-enter-bottom mb-2 flex max-h-80 flex-col gap-2 overflow-auto"
      data-testid="plugin-approval-banner"
    >
      {approvals.map((approval) => {
        const preview = formatApprovalPreview(approval);
        const title = formatApprovalTitle(approval);
        const busy = submittingId === approval.id;
        return (
          <section
            key={approval.id}
            aria-label={`插件操作确认：${approval.toolName}`}
            className="rounded-xl border border-warning/40 bg-card p-3.5 text-xs shadow-xs"
          >
            <div className="flex flex-wrap items-center gap-2 font-medium text-foreground">
              <ShieldAlertIcon aria-hidden className="size-4 shrink-0 text-warning" />
              <span>{title}</span>
              {preview.filePath ? (
                <Badge variant="outline" size="sm" className="font-mono">
                  {preview.filePath}
                </Badge>
              ) : null}
            </div>
            {preview.contentPreview ? (
              <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-background/70 p-2.5 text-[11px] leading-relaxed text-foreground">
                {preview.contentPreview}
              </pre>
            ) : null}
            {preview.rawParamsText ? (
              preview.contentPreview ? (
                <details className="mt-1.5">
                  <summary className="cursor-pointer text-[11px] text-muted-foreground hover:text-foreground">
                    查看原始参数
                  </summary>
                  <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/40 p-2 font-mono text-[11px]">
                    {preview.rawParamsText}
                  </pre>
                </details>
              ) : (
                <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border/70 bg-muted/40 p-2 font-mono text-[11px]">
                  {preview.rawParamsText}
                </pre>
              )
            ) : null}
            <div className="mt-2.5 flex flex-wrap gap-2">
              <Button
                size="xs"
                variant="default"
                className="xtwork-press"
                disabled={busy}
                onClick={() => void decide(approval, true)}
              >
                批准
              </Button>
              <Button
                size="xs"
                variant="outline"
                className="xtwork-press"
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
