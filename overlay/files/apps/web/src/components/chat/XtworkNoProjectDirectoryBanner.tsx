import type { EnvironmentId } from "@t3tools/contracts";
import { resolvePastedPath } from "@t3tools/shared/path";
import { FolderOpenIcon } from "lucide-react";
import { memo, useState } from "react";

import { useEnvironments } from "~/state/environments";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { validateClientScratchDirectory } from "../settings/XtworkScratchDirectoryRow";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";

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

  const persistPatch = async (
    patch: {
      readonly scratchDirectory?: string;
      readonly scratchDirectoryPromptDismissed?: boolean;
    },
    successTitle?: string,
  ) => {
    if (saving) return;
    setSaving(true);
    try {
      const result = await updateServerSettings({
        environmentId,
        input: { patch },
      });
      if (result._tag === "Success") {
        setLocalDismissed(true);
        setEditingManual(false);
        if (successTitle) {
          toastManager.add({
            type: "success",
            title: successTitle,
            description: patch.scratchDirectory ?? defaultLocation,
          });
        }
      } else {
        toastManager.add({
          type: "error",
          title: "未能保存无项目目录设置",
          description: "请稍后在「设置 → 通用」中重试。",
        });
      }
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
        "已更新无项目默认工作目录",
      );
      return;
    }
    setEditingManual(true);
  };

  const handleSaveManual = async () => {
    const trimmed = manualPath.trim();
    const error = validateClientScratchDirectory(trimmed);
    if (trimmed === "" || error !== null) {
      toastManager.add({
        type: "error",
        title: "路径无效",
        description: error ?? "请填写绝对文件夹路径，例如 D:\\Xtwork 或 ~/Documents/Xtwork。",
      });
      return;
    }
    await persistPatch(
      { scratchDirectory: trimmed, scratchDirectoryPromptDismissed: true },
      "已更新无项目默认工作目录",
    );
  };

  return (
    <div
      data-testid="xtwork-no-project-dir-banner"
      className="pointer-events-auto mx-auto mt-3 flex w-full max-w-xl flex-col gap-2 rounded-xl border border-border/70 bg-card/85 px-3.5 py-2.5 text-xs text-muted-foreground shadow-xs backdrop-blur-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate">
            无项目产物与脚本默认存入{" "}
            <code className="rounded bg-muted px-1 py-0.5 font-mono text-[11px] text-foreground">
              {defaultLocation}
            </code>
          </span>
        </div>
        {!editingManual ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={saving}
              onClick={() => void handleChooseFolder()}
            >
              选择文件夹
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              disabled={saving}
              onClick={() => void persistPatch({ scratchDirectoryPromptDismissed: true })}
            >
              保持默认
            </Button>
          </div>
        ) : null}
      </div>
      {editingManual ? (
        <div className="flex items-center gap-2">
          <Input
            aria-label="无项目默认文件夹路径"
            className="h-7 text-xs"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={defaultLocation}
            value={manualPath}
            onChange={(event) => {
              setManualPath(resolvePastedPath(manualPath, event.target.value));
            }}
          />
          <Button
            type="button"
            size="xs"
            variant="default"
            disabled={saving}
            onClick={() => void handleSaveManual()}
          >
            保存
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            disabled={saving}
            onClick={() => setEditingManual(false)}
          >
            取消
          </Button>
        </div>
      ) : null}
    </div>
  );
});
