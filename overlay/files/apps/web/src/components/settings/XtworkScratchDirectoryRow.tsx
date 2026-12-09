import { resolvePastedPath } from "@t3tools/shared/path";
import { FolderOpenIcon } from "lucide-react";
import { useRef, useState } from "react";
import { useGT } from "gt-react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import "../xtwork/xtworkMotion.css";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function validateClientScratchDirectory(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return trimmed === "~" ? "请选择具体子目录，不能直接设为个人主目录。" : null;
  }
  const isPosixAbsolute = trimmed.startsWith("/");
  const isWindowsAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed);
  const isUnc = /^\\\\[^\\]+\\[^\\]+/.test(trimmed);
  if (!isPosixAbsolute && !isWindowsAbsolute && !isUnc) {
    return "请填写绝对路径（例如 D:\\Xtwork 或 ~/Documents/Xtwork）。";
  }
  const cleaned = trimmed.replace(/[\\/]+$/, "");
  if (cleaned === "" || /^[a-zA-Z]:$/.test(cleaned)) {
    return "不能直接设为磁盘根目录，请选择一个子文件夹（例如 D:\\Xtwork）。";
  }
  return null;
}

export function XtworkScratchDirectoryRow() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const { connectedEnvironments, targets } = useSettingsScope();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const mixed = useScopedSettingsMixed(["scratchDirectory"]);
  const edited = useRef(false);
  const draft = useRef("");
  const [picking, setPicking] = useState(false);

  if (
    connectedEnvironments.some(
      (environment) => environment.serverConfig?.environment.capabilities.scratchDirectory !== true,
    )
  ) {
    return null;
  }

  const primaryConfig = connectedEnvironments[0]?.serverConfig;
  const defaultLocation = primaryConfig?.defaultScratchDirectory ?? "Documents/Xtwork";
  const hasInvalidActiveRoot =
    !mixed &&
    settings.scratchDirectory.trim() !== "" &&
    primaryConfig?.scratchWorkspaceRoot === undefined;
  const scopeKey = targets.map((target) => target.environmentId).join(",");
  const canPickFolder =
    targets.length === 1 && typeof window.desktopBridge?.pickFolder === "function";

  const commitPath = (rawValue: string) => {
    const value = rawValue.trim();
    const error = validateClientScratchDirectory(value);
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: "无项目目录无效",
        description: error,
      });
      return false;
    }
    updateSettings({
      scratchDirectory: value,
      ...(value !== "" ? { scratchDirectoryPromptDismissed: true } : {}),
    });
    return true;
  };

  const handlePickFolder = async () => {
    if (picking || typeof window.desktopBridge?.pickFolder !== "function") return;
    setPicking(true);
    try {
      const picked = await window.desktopBridge.pickFolder({
        initialPath: settings.scratchDirectory || defaultLocation,
      });
      if (typeof picked === "string" && picked.trim() !== "") {
        commitPath(picked);
      }
    } finally {
      setPicking(false);
    }
  };

  const activeDisplayPath = mixed ? null : settings.scratchDirectory.trim() !== "" ? settings.scratchDirectory : defaultLocation;

  return (
    <SettingsRow
      {...setting("storage-scratch-location")}
      description={
        hasInvalidActiveRoot ? (
          "当前配置的路径不可用（可能位于 Git 仓库内或为无效路径），请重新选择一个非 Git 文件夹。"
        ) : (
          <>
            无项目对话的默认存放根目录（
            <span className="font-mono" title={activeDisplayPath ?? undefined}>
              {activeDisplayPath ? formatMiddleTruncatePath(activeDisplayPath) : defaultLocation}
            </span>
            ）。每次无项目对话会自动按日期建立独立目录及 outputs / work / tmp 子目录，历史会话留在原目录继续可用。
          </>
        )
      }
      serverScoped
      settingKeys={["scratchDirectory"]}
      resetAction={
        mixed || settings.scratchDirectory !== "" ? (
          <SettingResetButton
            ariaLabel={gt("Reset no-project workspace location to default")}
            onClick={() => updateSettings({ scratchDirectory: "" })}
          />
        ) : null
      }
      control={
        <div className="flex w-full max-w-md items-center gap-2">
          <Input
            key={`${scopeKey}:${mixed}:${settings.scratchDirectory}`}
            aria-label={gt("No-project workspace location")}
            autoCapitalize="none"
            spellCheck={false}
            placeholder={mixed ? gt("Mixed") : formatMiddleTruncatePath(defaultLocation)}
            title={mixed ? undefined : defaultLocation}
            defaultValue={mixed ? "" : settings.scratchDirectory}
            onFocus={(event) => {
              draft.current = event.target.value;
            }}
            onChange={(event) => {
              edited.current = true;
              draft.current = resolvePastedPath(draft.current, event.target.value);
              event.target.value = draft.current;
            }}
            onBlur={(event) => {
              const value = event.target.value.trim();
              if (edited.current && (mixed || value !== settings.scratchDirectory)) {
                const ok = commitPath(value);
                if (!ok) {
                  event.target.value = mixed ? "" : settings.scratchDirectory;
                }
              }
              edited.current = false;
            }}
          />
          {canPickFolder ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={picking}
              className="xtwork-press"
              onClick={() => void handlePickFolder()}
            >
              <FolderOpenIcon className="size-3.5" />
              {picking ? "选择中..." : "选择文件夹"}
            </Button>
          ) : null}
        </div>
      }
    />
  );
}
