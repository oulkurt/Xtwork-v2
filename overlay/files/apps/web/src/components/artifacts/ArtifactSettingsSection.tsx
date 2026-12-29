import {
  ARTIFACT_TYPE_META,
  DEFAULT_ARTIFACT_STORAGE_CONFIG,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  type ArtifactStorageStatus,
  validateClientArtifactStoragePath,
} from "@t3tools/shared/xtworkArtifacts";
import {
  CheckCircle2,
  FolderOpenIcon,
  HardDrive,
  Loader2,
  Trash2,
  XCircle,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import "../xtwork/xtworkMotion.css";
import { formatMiddleTruncatePath } from "../xtwork/formatMiddleTruncatePath";
import { SettingResetButton, SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import {
  getArtifactErrorMessage,
  getArtifactSettings,
  updateArtifactSettings,
} from "./artifactsClient";
import { ARTIFACT_TYPE_ICONS } from "./XtworkArtifactCard";

export function ArtifactSettingsSection() {
  const setting = useSearchableSetting();
  const [status, setStatus] = useState<ArtifactStorageStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [overrideProjectId, setOverrideProjectId] = useState("");
  const [overridePath, setOverridePath] = useState("");
  const rootDraft = useRef("");
  const rootEdited = useRef(false);

  useEffect(() => {
    let cancelled = false;
    getArtifactSettings()
      .then((next) => {
        if (cancelled) return;
        setStatus(next);
        setLoadError(null);
      })
      .catch((error) => {
        if (cancelled) return;
        setLoadError(getArtifactErrorMessage(error, "无法读取产物存储设置，请确认本机服务已启动。"));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const canPickFolder = typeof window.desktopBridge?.pickFolder === "function";
  const config = status?.config ?? DEFAULT_ARTIFACT_STORAGE_CONFIG;
  const customRoot = config.customRootDir;
  const overrides = Object.entries(config.projectOverrides ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );

  const saveSettings = async (patch: Parameters<typeof updateArtifactSettings>[0], errorTitle: string) => {
    if (saving) return false;
    setSaving(true);
    try {
      const next = await updateArtifactSettings(patch);
      setStatus(next);
      setLoadError(null);
      return true;
    } catch (error) {
      toastManager.add({
        type: "error",
        title: errorTitle,
        description: getArtifactErrorMessage(error, "保存失败，请稍后重试。"),
      });
      return false;
    } finally {
      setSaving(false);
    }
  };

  const commitRootPath = (rawValue: string) => {
    const trimmed = rawValue.trim();
    if (trimmed !== "") {
      const validated = validateClientArtifactStoragePath(trimmed);
      if (validated === null) {
        toastManager.add({
          type: "error",
          title: "产物存储目录无效",
          description: "请填写绝对路径，且不要选择系统目录或磁盘根目录（例如 D:\\XtworkArtifacts）。",
        });
        return false;
      }
    }
    void saveSettings({ customRootDir: trimmed }, "产物存储目录保存失败");
    return true;
  };

  const handlePickFolder = async () => {
    if (picking || typeof window.desktopBridge?.pickFolder !== "function") return;
    setPicking(true);
    try {
      const picked = await window.desktopBridge.pickFolder({
        initialPath: customRoot || status?.effectiveRoot || status?.resolvedDefaultRoot || "",
      });
      if (typeof picked === "string" && picked.trim() !== "") {
        commitRootPath(picked);
      }
    } finally {
      setPicking(false);
    }
  };

  const handleAddOverride = () => {
    const projectId = overrideProjectId.trim();
    const path = overridePath.trim();
    if (projectId === "" || path === "") {
      toastManager.add({
        type: "error",
        title: "项目覆盖不完整",
        description: "请同时填写项目 ID 和覆盖目录。",
      });
      return;
    }
    const validated = validateClientArtifactStoragePath(path);
    if (validated === null) {
      toastManager.add({
        type: "error",
        title: "覆盖目录无效",
        description: "请填写绝对路径，且不要选择系统目录或磁盘根目录。",
      });
      return;
    }
    void saveSettings(
      { projectOverrides: { ...config.projectOverrides, [projectId]: validated } },
      "项目覆盖保存失败",
    ).then((ok) => {
      if (ok) {
        setOverrideProjectId("");
        setOverridePath("");
      }
    });
  };

  const handleRemoveOverride = (projectId: string) => {
    const next = { ...config.projectOverrides };
    delete next[projectId];
    void saveSettings({ projectOverrides: next }, "项目覆盖移除失败");
  };

  const rootDisplayPath =
    customRoot.trim() !== "" ? customRoot : (status?.effectiveRoot ?? status?.resolvedDefaultRoot ?? "");
  const windowsNonCActive = status?.platform === "win32" && status.nonCDriveUsed;
  const busy = saving;

  return (
    <SettingsSection id="artifact-storage" title="Artifact 产物存储">
      <SettingsRow
        {...setting("artifact-storage-root")}
        description={
          <>
            9 类内置产物（文档、演示、表格、看板、白板、设计稿、设计系统、交互页面、动效视频）的统一存放根目录（
            <span className="font-mono" title={rootDisplayPath || undefined}>
              {rootDisplayPath ? formatMiddleTruncatePath(rootDisplayPath) : "加载中…"}
            </span>
            ）。
            {windowsNonCActive && status ? (
              <>
                已自动选择非 C 盘：
                <span className="font-mono" title={status.effectiveRoot}>
                  {formatMiddleTruncatePath(status.effectiveRoot)}
                </span>
                {status.detectedNonCDrives.length > 0
                  ? `（检测到 ${status.detectedNonCDrives.join("、")}）`
                  : ""}
                。
              </>
            ) : null}
            {loadError ? <span className="text-destructive">{loadError}</span> : null}
          </>
        }
        resetAction={
          customRoot.trim() !== "" ? (
            <SettingResetButton
              ariaLabel="重置产物存储目录为默认"
              onClick={() => void saveSettings({ customRootDir: "" }, "产物存储目录重置失败")}
            />
          ) : null
        }
        control={
          <div className="flex w-full max-w-md items-center gap-2">
            <Input
              key={`artifact-root:${customRoot}`}
              aria-label="Artifact 存储根目录"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={
                status?.resolvedDefaultRoot
                  ? formatMiddleTruncatePath(status.resolvedDefaultRoot)
                  : "默认目录"
              }
              title={status?.resolvedDefaultRoot}
              defaultValue={customRoot}
              onFocus={(event) => {
                rootDraft.current = event.target.value;
              }}
              onChange={(event) => {
                rootEdited.current = true;
                rootDraft.current = event.target.value;
              }}
              onBlur={(event) => {
                const value = event.target.value.trim();
                if (rootEdited.current && value !== customRoot) {
                  const ok = commitRootPath(value);
                  if (!ok) {
                    event.target.value = customRoot;
                  }
                }
                rootEdited.current = false;
              }}
            />
            {canPickFolder ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={picking || busy}
                onClick={() => void handlePickFolder()}
              >
                <FolderOpenIcon className="size-3.5" />
                {picking ? "选择中..." : "选择文件夹"}
              </Button>
            ) : null}
          </div>
        }
      />
      <SettingsRow
        {...setting("artifact-project-overrides")}
        description="为单个项目指定独立的产物目录（优先级高于全局根目录）。项目 ID 可在项目设置中查看。"
        control={
          <div className="flex w-full max-w-md flex-col gap-2">
            {overrides.length > 0 ? (
              <div className="flex flex-col gap-1">
                {overrides.map(([projectId, path]) => (
                  <div
                    key={projectId}
                    className="flex min-w-0 items-center gap-2 rounded-md border border-border/60 bg-muted/20 px-2 py-1"
                  >
                    <span className="shrink-0 font-mono text-2xs text-muted-foreground" title={projectId}>
                      {formatMiddleTruncatePath(projectId, 14)}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-2xs text-foreground"
                      title={path}
                    >
                      {formatMiddleTruncatePath(path)}
                    </span>
                    <Button
                      type="button"
                      size="icon-micro"
                      variant="ghost-muted"
                      aria-label={`移除项目 ${projectId} 的产物目录覆盖`}
                      disabled={busy}
                      onClick={() => handleRemoveOverride(projectId)}
                    >
                      <Trash2 className="size-3" />
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-1.5">
              <div className="w-32 shrink-0">
                <Input
                  aria-label="项目 ID"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="项目 ID"
                  value={overrideProjectId}
                  onChange={(event) => setOverrideProjectId(event.target.value)}
                />
              </div>
              <div className="min-w-40 flex-1">
                <Input
                  aria-label="覆盖目录"
                  autoCapitalize="none"
                  spellCheck={false}
                  placeholder="覆盖目录（绝对路径）"
                  value={overridePath}
                  onChange={(event) => setOverridePath(event.target.value)}
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={handleAddOverride}
              >
                添加覆盖
              </Button>
            </div>
          </div>
        }
      />
      <SettingsRow
        {...setting("artifact-enforcement-mode")}
        description={
          config.enforcementMode === "strict"
            ? "严格模式：更低阈值并拦截散装非源码文件直写，几乎所有交付内容都收敛为产物。"
            : "平衡模式（默认）：讨论总结、显式产物、非源码交付文件与长方案自动收敛；短问答与源码编辑保持原生体验。"
        }
        resetAction={
          config.enforcementMode !== DEFAULT_ARTIFACT_STORAGE_CONFIG.enforcementMode ? (
            <SettingResetButton
              ariaLabel="重置产物强制策略为默认"
              onClick={() =>
                void saveSettings(
                  { enforcementMode: DEFAULT_ARTIFACT_STORAGE_CONFIG.enforcementMode },
                  "产物强制策略重置失败",
                )
              }
            />
          ) : null
        }
        control={
          <div className="flex items-center gap-2">
            <Switch
              checked={config.enforcementMode === "strict"}
              disabled={busy || status === null}
              onCheckedChange={(checked) =>
                void saveSettings(
                  { enforcementMode: checked ? "strict" : "balanced" },
                  "产物强制策略保存失败",
                )
              }
              aria-label="产物强制策略（严格模式）"
            />
            <span className="text-xs text-muted-foreground">
              {config.enforcementMode === "strict" ? "严格模式" : "平衡模式"}
            </span>
          </div>
        }
      />
      <SettingsRow
        {...setting("artifact-runtime-status")}
        description="内置 9 类产物类型与本机产物服务连接状态。"
        control={
          <div className="flex w-full max-w-md flex-col gap-2">
            <div className="flex items-center gap-1.5 text-xs">
              {status === null ? (
                loadError ? (
                  <>
                    <XCircle className="size-3.5 text-destructive" />
                    <span className="text-destructive">服务不可用</span>
                  </>
                ) : (
                  <>
                    <Loader2 className="size-3.5 motion-safe:animate-spin text-muted-foreground" />
                    <span className="text-muted-foreground">连接中…</span>
                  </>
                )
              ) : status.daemonConnected ? (
                <>
                  <CheckCircle2 className="size-3.5 text-success" />
                  <span className="text-foreground">产物服务已连接</span>
                </>
              ) : (
                <>
                  <XCircle className="size-3.5 text-warning" />
                  <span className="text-foreground">产物服务未连接</span>
                </>
              )}
              {status?.platform ? (
                <span className="ml-1 inline-flex items-center gap-1 text-muted-foreground">
                  <HardDrive className="size-3" />
                  {status.platform}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {OPEN_ARTIFACTS_BUILTIN_TYPES.map((type) => {
                const meta = ARTIFACT_TYPE_META[type];
                const enabled = status === null || status.builtinTypes.includes(type);
                const TypeIcon = ARTIFACT_TYPE_ICONS[type] ?? ARTIFACT_TYPE_ICONS.docs;
                return (
                  <Badge
                    key={type}
                    size="sm"
                    variant="outline"
                    className={cn("gap-1", !enabled && "opacity-50")}
                    title={`${meta.labelZh} · ${meta.labelEn}`}
                  >
                    <TypeIcon className="size-3" />
                    {meta.labelZh}
                  </Badge>
                );
              })}
            </div>
          </div>
        }
      />
    </SettingsSection>
  );
}
