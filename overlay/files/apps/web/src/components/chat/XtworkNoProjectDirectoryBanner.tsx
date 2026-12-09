import type { EnvironmentId } from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { FolderOpenIcon } from "lucide-react";
import { memo, useState, type FormEvent, type KeyboardEvent } from "react";

import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { validateClientScratchDirectory } from "../settings/XtworkScratchDirectoryRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";

export function shouldShowNoProjectDirectoryBanner(input: {
  readonly isScratchDraft: boolean;
  readonly supportsScratchDirectory: boolean;
  readonly scratchDirectory: string;
  readonly scratchDirectoryPromptDismissed: boolean;
}): boolean {
  return (
    input.isScratchDraft &&
    input.supportsScratchDirectory &&
    input.scratchDirectory.trim() === "" &&
    !input.scratchDirectoryPromptDismissed
  );
}

export const XtworkNoProjectDirectoryBanner = memo(function XtworkNoProjectDirectoryBanner({
  environmentId,
  isScratchDraft,
}: {
  readonly environmentId: EnvironmentId;
  readonly isScratchDraft: boolean;
}) {
  const { environments } = useEnvironments();
  const updateServerSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "Update no-project workspace location",
    reportFailure: false,
  });
  const [saving, setSaving] = useState(false);
  const [editingManual, setEditingManual] = useState(false);
  const [manualPath, setManualPath] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const [localDismissed, setLocalDismissed] = useState(false);

  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const serverConfig = environment?.serverConfig;
  const settings = serverConfig?.settings;

  const visible =
    !localDismissed &&
    shouldShowNoProjectDirectoryBanner({
      isScratchDraft,
      supportsScratchDirectory: serverConfig?.environment.capabilities.scratchDirectory === true,
      scratchDirectory: settings?.scratchDirectory ?? "",
      scratchDirectoryPromptDismissed: settings?.scratchDirectoryPromptDismissed ?? false,
    });

  if (!visible) return null;

  const defaultLocation =
    serverConfig?.defaultScratchDirectory ??
    serverConfig?.scratchWorkspaceRoot ??
    "Documents/Xtwork";
  const displayLocation = formatMiddleTruncatePath(defaultLocation);

  const persistPatch = async (
    patch: {
      readonly scratchDirectory?: string;
      readonly scratchDirectoryPromptDismissed?: boolean;
    },
    options?: { readonly successTitle?: string; readonly undoableDismiss?: boolean },
  ): Promise<boolean> => {
    if (saving) return false;
    setSaving(true);
    try {
      const result = await updateServerSettings({
        environmentId,
        input: { patch },
      });
      if (result._tag === "Success") {
        setLocalDismissed(true);
        setEditingManual(false);
        setManualError(null);
        if (options?.undoableDismiss) {
          const toastId = toastManager.add({
            type: "info",
            title: "已保持默认无项目目录",
            description: displayLocation,
            timeout: 5000,
            actionProps: {
              children: "撤销",
              onClick: () => {
                toastManager.close(toastId);
                void (async () => {
                  setLocalDismissed(false);
                  try {
                    const undoResult = await updateServerSettings({
                      environmentId,
                      input: { patch: { scratchDirectoryPromptDismissed: false } },
                    });
                    if (undoResult._tag !== "Success") {
                      setLocalDismissed(true);
                      toastManager.add({
                        type: "error",
                        title: "未能撤销默认目录设置",
                        description: "请稍后在「设置 → 通用」中调整。",
                      });
                    }
                  } catch (cause) {
                    setLocalDismissed(true);
                    toastManager.add({
                      type: "error",
                      title: "未能撤销默认目录设置",
                      description: formatXtworkError(cause),
                    });
                  }
                })();
              },
            },
          });
        } else if (options?.successTitle) {
          toastManager.add({
            type: "success",
            title: options.successTitle,
            description: patch.scratchDirectory ?? defaultLocation,
          });
        }
        return true;
      }
      const message = "未能保存无项目目录设置，请稍后在「设置 → 通用」中重试。";
      if (editingManual) {
        setManualError(message);
      } else {
        toastManager.add({
          type: "error",
          title: "未能保存无项目目录设置",
          description: "请稍后在「设置 → 通用」中重试。",
        });
      }
      return false;
    } catch (cause) {
      const formatted = formatXtworkError(cause, { draftPreserved: editingManual });
      if (editingManual) {
        setManualError(formatted);
      } else {
        toastManager.add({
          type: "error",
          title: "未能保存无项目目录设置",
          description: formatted,
        });
      }
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleChooseFolder = async () => {
    if (saving) return;
    if (typeof window.desktopBridge?.pickFolder === "function") {
      const picked = await window.desktopBridge
        .pickFolder({ initialPath: defaultLocation })
        .catch(() => null);
      if (typeof picked !== "string" || picked.trim() === "") return;
      const error = validateClientScratchDirectory(picked);
      if (error !== null) {
        toastManager.add({
          type: "error",
          title: "所选文件夹不可用",
          description: error,
        });
        return;
      }
      await persistPatch(
        { scratchDirectory: picked.trim(), scratchDirectoryPromptDismissed: true },
        { successTitle: "已更新无项目默认工作目录" },
      );
      return;
    }
    setManualError(null);
    setEditingManual(true);
  };

  const handleSaveManual = async (event?: FormEvent) => {
    event?.preventDefault();
    const trimmed = manualPath.trim();
    const error = validateClientScratchDirectory(trimmed);
    if (trimmed === "" || error !== null) {
      setManualError(error ?? "请填写绝对文件夹路径，例如 D:\\Xtwork 或 ~/Documents/Xtwork。");
      return;
    }
    setManualError(null);
    await persistPatch(
      { scratchDirectory: trimmed, scratchDirectoryPromptDismissed: true },
      { successTitle: "已更新无项目默认工作目录" },
    );
  };

  const handleManualKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setEditingManual(false);
      setManualError(null);
    }
  };

  return (
    <div
      data-testid="xtwork-no-project-dir-banner"
      className="xtwork-panel-enter-top pointer-events-auto mx-auto mt-3 flex w-full max-w-xl flex-col gap-2 rounded-xl border border-border/70 bg-card/85 px-3.5 py-2.5 text-xs text-muted-foreground shadow-xs backdrop-blur-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="xtwork-cjk-prose min-w-0 truncate">
            无项目产物与脚本默认存入{" "}
            <Tooltip>
              <TooltipTrigger
                render={
                  <code
                    title={defaultLocation}
                    data-testid="xtwork-no-project-dir-path"
                    className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground"
                  />
                }
              >
                {displayLocation}
              </TooltipTrigger>
              <TooltipPopup side="top" variant="code">
                {defaultLocation}
              </TooltipPopup>
            </Tooltip>
          </span>
        </div>
        {!editingManual ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="xtwork-press"
              disabled={saving}
              onClick={() => void handleChooseFolder()}
            >
              选择文件夹
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="xtwork-press"
              disabled={saving}
              onClick={() =>
                void persistPatch(
                  { scratchDirectoryPromptDismissed: true },
                  { undoableDismiss: true },
                )
              }
            >
              保持默认
            </Button>
          </div>
        ) : null}
      </div>
      {editingManual ? (
        <form
          className="flex flex-col gap-1.5"
          onSubmit={(event) => void handleSaveManual(event)}
          onKeyDown={handleManualKeyDown}
        >
          <div className="flex items-center gap-2">
            <Input
              aria-label="无项目默认文件夹路径"
              aria-invalid={manualError !== null ? true : undefined}
              autoFocus
              className="h-7 text-xs"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={defaultLocation}
              value={manualPath}
              onChange={(event) => {
                setManualPath(resolvePastedPath(manualPath, event.target.value));
                if (manualError !== null) setManualError(null);
              }}
            />
            <Button
              type="submit"
              size="xs"
              variant="default"
              className="xtwork-press"
              disabled={saving}
            >
              保存
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="xtwork-press"
              disabled={saving}
              onClick={() => {
                setEditingManual(false);
                setManualError(null);
              }}
            >
              取消
            </Button>
          </div>
          {manualError ? (
            <p
              data-testid="xtwork-no-project-dir-error"
              role="alert"
              className="text-[11px] text-destructive"
            >
              {manualError}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
});
