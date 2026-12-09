import { useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, Loader2Icon, RotateCcwIcon, SparklesIcon } from "lucide-react";
import { Button } from "../ui/button";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  emitNavigatorsChanged,
  leaderRequest,
  type LeaderInstructionUpdateInfo,
  type LeaderProfile,
  type NavigatorLang,
} from "./leaderTypes";

export interface LeaderInstructionUpdateCardProps {
  readonly leaderId: string;
  readonly update: LeaderInstructionUpdateInfo;
  readonly lang: NavigatorLang;
  readonly onRoleUpdated?: (nextRole: string) => void;
  readonly onChanged?: () => void;
}

export function LeaderInstructionUpdateCard({
  leaderId,
  update,
  lang,
  onRoleUpdated,
  onChanged,
}: LeaderInstructionUpdateCardProps) {
  const isEn = lang === "en";
  const [busy, setBusy] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [error, setError] = useState("");

  const showUpdateCard = update.status === "update_available";
  const showRevertBar = update.canRevert;

  if (!showUpdateCard && !showRevertBar) return null;

  const recommended = isEn ? update.recommendedRoleEn : update.recommendedRole;
  const snippet = isEn ? update.appendSnippetEn : update.appendSnippet;
  const changelog = isEn ? update.changelogEn : update.changelog;

  const apply = async (mode: "replace" | "append") => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await leaderRequest<{ leader: LeaderProfile; instructionUpdate: LeaderInstructionUpdateInfo }>(
        `leaders/${encodeURIComponent(leaderId)}/instructions/apply`,
        { mode, lang },
      );
      if (res.leader?.role !== undefined) {
        onRoleUpdated?.(res.leader.role);
      }
      emitNavigatorsChanged();
      onChanged?.();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to apply instruction update." : "应用指令更新失败。",
        }),
      );
    }
    setBusy(false);
  };

  const dismiss = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await leaderRequest(`leaders/${encodeURIComponent(leaderId)}/instructions/dismiss`, {});
      emitNavigatorsChanged();
      onChanged?.();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to dismiss instruction update." : "忽略指令更新失败。",
        }),
      );
    }
    setBusy(false);
  };

  const revert = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await leaderRequest<{ leader: LeaderProfile; instructionUpdate: LeaderInstructionUpdateInfo }>(
        `leaders/${encodeURIComponent(leaderId)}/instructions/revert`,
        {},
      );
      if (res.leader?.role !== undefined) {
        onRoleUpdated?.(res.leader.role);
      }
      emitNavigatorsChanged();
      onChanged?.();
    } catch (cause) {
      setError(
        formatXtworkError(cause, {
          lang,
          fallback: isEn ? "Failed to revert instructions." : "撤回指令失败。",
        }),
      );
    }
    setBusy(false);
  };

  return (
    <div className="space-y-2">
      {showUpdateCard ? (
        <div
          data-testid="leader-instruction-update-card"
          className="space-y-2 rounded-xl border border-primary/35 bg-primary/5 p-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <SparklesIcon className="size-3.5 text-primary" aria-hidden="true" />
              <span className="xtwork-tabular font-semibold text-foreground">
                {isEn
                  ? `Navigator instruction update (v${update.currentVersion} -> v${update.latestVersion})`
                  : `领航员指令有新版建议（v${update.currentVersion} → v${update.latestVersion}）`}
              </span>
              <span
                data-testid="leader-instruction-mode-badge"
                className={
                  update.customized
                    ? "rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
                    : "rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300"
                }
              >
                {update.customized
                  ? isEn
                    ? "Customized · Never auto-overwritten"
                    : "已自定义 · 不会静默覆盖"
                  : isEn
                    ? "Clean upgrade"
                    : "无冲突升级"}
              </span>
            </div>
            <button
              type="button"
              data-testid="leader-instruction-diff-toggle"
              aria-expanded={previewOpen}
              onClick={() => setPreviewOpen((prev) => !prev)}
              className="xtwork-press inline-flex items-center gap-0.5 text-[11px] font-medium text-primary hover:underline"
            >
              {previewOpen ? (isEn ? "Hide preview" : "收起对比") : isEn ? "Preview diff" : "预览对比"}
              {previewOpen ? (
                <ChevronUpIcon className="size-3" aria-hidden="true" />
              ) : (
                <ChevronDownIcon className="size-3" aria-hidden="true" />
              )}
            </button>
          </div>

          <p className="xtwork-cjk-prose text-[11px] leading-relaxed text-muted-foreground">{changelog}</p>

          <div
            className={`xtwork-collapse ${previewOpen ? "" : "pointer-events-none"}`}
            data-open={previewOpen ? "true" : "false"}
            aria-hidden={!previewOpen}
          >
            <div className="xtwork-collapse-inner">
              <div
                data-testid="leader-instruction-diff-preview"
                className="grid gap-2 rounded-lg border border-border/70 bg-background/85 p-2.5 text-[11px]"
              >
                <div>
                  <div className="mb-1 font-medium text-muted-foreground">
                    {isEn ? "Current instructions" : "当前指令"}
                  </div>
                  <pre className="max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-sans text-foreground">
                    {update.currentRole.trim() || (isEn ? "(Default empty role)" : "（使用默认内置设定）")}
                  </pre>
                </div>
                <div>
                  <div className="mb-1 font-medium text-primary">
                    {update.customized
                      ? isEn
                        ? `Recommended v${update.latestVersion} additive snippet`
                        : `推荐追加的 v${update.latestVersion} 协作规范`
                      : isEn
                        ? `Recommended v${update.latestVersion} instructions`
                        : `新版 v${update.latestVersion} 推荐指令`}
                  </div>
                  <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded bg-primary/5 p-2 font-sans text-foreground">
                    {update.customized ? snippet : recommended}
                  </pre>
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {update.customized ? (
              <>
                <Button
                  type="button"
                  size="xs"
                  className="xtwork-press"
                  data-testid="leader-instruction-append-btn"
                  disabled={busy}
                  onClick={() => void apply("append")}
                >
                  {busy ? <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden="true" /> : null}
                  {isEn ? "Append new guidelines (keep custom)" : "追加新版规范（保留原设定）"}
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  className="xtwork-press"
                  data-testid="leader-instruction-replace-btn"
                  disabled={busy}
                  onClick={() => void apply("replace")}
                >
                  {isEn ? "Replace (reversible)" : "替换为新版（可撤回）"}
                </Button>
              </>
            ) : (
              <Button
                type="button"
                size="xs"
                className="xtwork-press"
                data-testid="leader-instruction-replace-btn"
                disabled={busy}
                onClick={() => void apply("replace")}
              >
                {busy ? <Loader2Icon className="mr-1 size-3 animate-spin" aria-hidden="true" /> : null}
                {isEn ? `Upgrade to v${update.latestVersion}` : `一键升级到 v${update.latestVersion}`}
              </Button>
            )}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="xtwork-press"
              data-testid="leader-instruction-dismiss-btn"
              disabled={busy}
              onClick={() => void dismiss()}
            >
              {isEn ? "Dismiss" : "忽略此版本"}
            </Button>
          </div>
        </div>
      ) : null}

      {showRevertBar ? (
        <div
          data-testid="leader-instruction-revert-bar"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/75 bg-muted/30 px-2.5 py-1.5 text-[11px]"
        >
          <span className="xtwork-tabular text-muted-foreground">
            {isEn
              ? `Instructions upgraded to v${update.currentVersion}. A backup of your prior role is kept.`
              : `已升级至 v${update.currentVersion}，已自动备份升级前的角色设定。`}
          </span>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="xtwork-press"
            data-testid="leader-instruction-revert-btn"
            disabled={busy}
            onClick={() => void revert()}
          >
            <RotateCcwIcon className="mr-1 size-3" aria-hidden="true" />
            {isEn ? "Revert to previous" : "撤回上一版"}
          </Button>
        </div>
      ) : null}

      {error ? (
        <p data-testid="leader-instruction-error" role="alert" className="text-[11px] text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}
