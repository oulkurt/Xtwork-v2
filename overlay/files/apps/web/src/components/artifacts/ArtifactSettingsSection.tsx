import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  ARTIFACT_TYPE_META,
  DEFAULT_ARTIFACT_STORAGE_CONFIG,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  type ArtifactDoctorCheckStatus,
  type ArtifactDoctorReport,
  type ArtifactStorageStatus,
  validateClientArtifactStoragePath,
} from "@t3tools/shared/xtworkArtifacts";
import { useNavigate } from "@tanstack/react-router";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderOpenIcon,
  HardDrive,
  LayoutGrid,
  Loader2,
  RefreshCw,
  Trash2,
  TriangleAlert,
  XCircle,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { useThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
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
  getArtifactDoctor,
  getArtifactErrorMessage,
  getArtifactSettings,
  updateArtifactSettings,
} from "./artifactsClient";
import { useArtifactsStore } from "./artifactsStore";
import { ARTIFACT_TYPE_ICONS } from "./XtworkArtifactCard";

function resolveDoctorOverallStatus(
  report: ArtifactDoctorReport,
): { readonly label: string; readonly variant: "success" | "warning" | "error"; readonly status: ArtifactDoctorCheckStatus } {
  if (!report.ok || report.checks.some((check) => check.status === "fail")) {
    return { label: "存在异常", variant: "error", status: "fail" };
  }
  if (report.missingTypes.length > 0 || report.checks.some((check) => check.status === "warn")) {
    return { label: "存在警告", variant: "warning", status: "warn" };
  }
  return { label: "健康", variant: "success", status: "pass" };
}

export function ArtifactSettingsSection() {
  const setting = useSearchableSetting();
  const navigate = useNavigate();
  const threadShells = useThreadShells();
  const [status, setStatus] = useState<ArtifactStorageStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [doctorReport, setDoctorReport] = useState<ArtifactDoctorReport | null>(
    () => useArtifactsStore.getState().doctorReport,
  );
  const [doctorLoading, setDoctorLoading] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [doctorChecksExpanded, setDoctorChecksExpanded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [overrideProjectId, setOverrideProjectId] = useState("");
  const [overridePath, setOverridePath] = useState("");
  const rootDraft = useRef("");
  const rootEdited = useRef(false);

  const runDoctorCheck = useCallback(async () => {
    setDoctorLoading(true);
    try {
      const report = await getArtifactDoctor();
      setDoctorReport(report);
      setDoctorError(null);
      useArtifactsStore.getState().setDoctorReport(report);
      if (!report.ok || report.checks.some((check) => check.status !== "pass")) {
        setDoctorChecksExpanded(true);
      }
    } catch (error) {
      setDoctorError(getArtifactErrorMessage(error, "无法获取产物诊断信息，请确认本机服务已启动。"));
    } finally {
      setDoctorLoading(false);
    }
  }, []);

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
    void runDoctorCheck();
    return () => {
      cancelled = true;
    };
  }, [runDoctorCheck]);

  const handleOpenArtifactLibrary = () => {
    const activeThread = threadShells.find((thread) => thread.archivedAt === null) ?? threadShells[0] ?? null;
    if (activeThread === null) {
      toastManager.add({
        type: "info",
        title: "请先打开或新建一个对话",
        description: "进入任意对话后即可在右侧面板打开作品库。",
      });
      void navigate({ to: "/" });
      return;
    }
    const ref = scopeThreadRef(activeThread.environmentId, activeThread.id);
    useRightPanelStore.getState().open(ref, "artifact-library");
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(ref),
    });
  };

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
  const doctorOverall = doctorReport !== null ? resolveDoctorOverallStatus(doctorReport) : null;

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
            <div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={handleOpenArtifactLibrary}
              >
                <LayoutGrid className="size-3" />
                打开作品库
              </Button>
            </div>
          </div>
        }
      />
      <SettingsRow
        {...setting("artifact-doctor")}
        description="检查本机产物守护进程、内置类型完整性、存储路径与活跃会话健康状态。"
        control={
          <div className="flex w-full max-w-md flex-col gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                {doctorReport === null ? (
                  doctorError ? (
                    <Badge size="sm" variant="error" className="gap-1">
                      <XCircle className="size-3" />
                      诊断不可用
                    </Badge>
                  ) : (
                    <Badge size="sm" variant="outline" className="gap-1">
                      <Loader2 className="size-3 motion-safe:animate-spin" />
                      诊断中…
                    </Badge>
                  )
                ) : doctorOverall ? (
                  <Badge size="sm" variant={doctorOverall.variant} className="gap-1">
                    {doctorOverall.status === "pass" ? (
                      <CheckCircle2 className="size-3" />
                    ) : doctorOverall.status === "warn" ? (
                      <TriangleAlert className="size-3" />
                    ) : (
                      <XCircle className="size-3" />
                    )}
                    {doctorOverall.label}
                  </Badge>
                ) : null}
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-busy={doctorLoading}
                disabled={doctorLoading}
                onClick={() => void runDoctorCheck()}
              >
                <RefreshCw className={cn("size-3", doctorLoading && "motion-safe:animate-spin")} />
                重新诊断
              </Button>
            </div>
            {doctorError ? (
              <div role="alert" className="text-xs text-destructive">
                {doctorError}
              </div>
            ) : null}
            {doctorReport !== null ? (
              <div className="flex flex-col gap-2 rounded-lg border border-border/60 bg-muted/15 p-2.5 text-xs">
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-2xs">
                  <div className="text-muted-foreground">
                    守护进程版本：
                    <span className="font-mono text-foreground">
                      {doctorReport.daemonVersion ?? "未知"}
                    </span>
                  </div>
                  <div className="text-muted-foreground">
                    活跃会话：
                    <span className="xtwork-tabular font-medium text-foreground">
                      {doctorReport.activeSessionsCount}
                    </span>
                  </div>
                  <div className="text-muted-foreground">
                    内置类型：
                    <span className="xtwork-tabular font-medium text-foreground">
                      {doctorReport.bundledTypes.length}/{OPEN_ARTIFACTS_BUILTIN_TYPES.length}
                    </span>
                  </div>
                  <div className="truncate text-muted-foreground" title={doctorReport.storageRoot}>
                    存储目录：
                    <span className="font-mono text-foreground">
                      {formatMiddleTruncatePath(doctorReport.storageRoot, 20)}
                    </span>
                  </div>
                </div>
                {doctorReport.checks.length > 0 ? (
                  <div className="flex flex-col gap-1.5 border-t border-border/50 pt-1.5">
                    <button
                      type="button"
                      aria-expanded={doctorChecksExpanded}
                      onClick={() => setDoctorChecksExpanded((prev) => !prev)}
                      className="inline-flex items-center gap-1 self-start rounded text-2xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {doctorChecksExpanded ? (
                        <ChevronDown className="size-3" />
                      ) : (
                        <ChevronRight className="size-3" />
                      )}
                      <span>检查明细（{doctorReport.checks.length} 项）</span>
                    </button>
                    {doctorChecksExpanded ? (
                      <ul className="flex flex-col gap-1.5">
                        {doctorReport.checks.map((check) => (
                          <li
                            key={check.id}
                            className="flex items-start gap-1.5 text-2xs leading-relaxed"
                          >
                            {check.status === "pass" ? (
                              <CheckCircle2 className="mt-0.5 size-3 shrink-0 text-success" />
                            ) : check.status === "warn" ? (
                              <TriangleAlert className="mt-0.5 size-3 shrink-0 text-warning" />
                            ) : (
                              <XCircle className="mt-0.5 size-3 shrink-0 text-destructive" />
                            )}
                            <div className="min-w-0 flex-1">
                              <span className="font-medium text-foreground">{check.label}：</span>
                              <span className="text-muted-foreground">{check.detail}</span>
                              {check.fixHint ? (
                                <div className="mt-0.5 text-muted-foreground">
                                  建议：{check.fixHint}
                                </div>
                              ) : null}
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        }
      />
    </SettingsSection>
  );
}
