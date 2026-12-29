import {
  AlertTriangleIcon,
  FolderOpenIcon,
  PuzzleIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useDesktopDeveloperFeatures } from "../../hooks/useDeveloperFeatures";
import { isThemeColor } from "../../themePalette";
import { syncAppearancePluginTheme } from "../plugins/appearanceSync";
import {
  dispatchVaultChanged,
  getVaultConfig,
  updateVaultConfig,
  type VaultSummary,
} from "../vault/vaultClient";
import {
  extractPendingCapabilities,
  extractPermissionScope,
  extractPluginDiagnostics,
  installPlugin,
  listPluginAudit,
  listPlugins,
  openPluginPanel,
  pluginsChangedEvent,
  reloadPlugin,
  setPluginEnabled,
  setPluginFolder,
  uninstallPlugin,
  type PluginAuditRecord,
  type PluginDiagnostic,
  type PluginSnapshot,
  type PluginPermissions,
} from "../plugins/pluginClient";
import {
  defaultSurfaceLabel,
  primaryInteractiveViewForPlugin,
} from "../plugins/pluginSidebarModel";
import { usePluginDockStore } from "../plugins/pluginDockStore";
import "../xtwork/xtworkMotion.css";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { XtworkLegacyImportSection } from "./XtworkLegacyImportSection";

type PendingConsentState =
  | {
      readonly kind: "enable";
      readonly pluginId: string;
      readonly pluginName: string;
      readonly scope?: ReturnType<typeof extractPermissionScope>;
      readonly capabilities: ReadonlyArray<string>;
    }
  | {
      readonly kind: "install";
      readonly sourceDir: string;
      readonly capabilities: ReadonlyArray<string>;
    };

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
  storage: "本地数据存储",
  "agent.tools": "向智能体提供工具",
  notify: "系统通知",
  schedule: "定时提醒",
  "usage.read": "读取用量统计",
  "fs.folder": "访问已授权本地文件夹",
  context: "在对话中检索与引用上下文 (@)",
  "network.http": "向指定网站收发数据",
  openExternal: "经你确认后打开浏览器",
  "channels.write": "创建模型渠道并更新密钥",
  "services.provide": "向指定插件提供服务",
  "services.call": "调用其他插件的服务",
};

const AUDIT_KIND_LABELS: Readonly<Record<string, string>> = {
  tool: "工具",
  context: "上下文",
  view: "视图",
  schedule: "定时",
  notify: "通知",
  capability: "插件权限",
  service: "插件服务",
};

function PermissionScope({ permissions }: { readonly permissions: PluginPermissions }) {
  const { httpOrigins, externalOrigins, channel, provides, uses } = permissions;
  return (
    <div className="space-y-1 text-xs leading-5 [overflow-wrap:anywhere]">
      {httpOrigins && <p>允许收发数据的网站　{httpOrigins.join("、")}</p>}
      {externalOrigins && <p>可打开的网站　{externalOrigins.join("、")}</p>}
      {channel && (
        <p>
          模型请求将发往 {channel.baseUrl}，首次创建时启用 {channel.models.join("、")}。
          插件只能更新自己渠道的密钥。
        </p>
      )}
      {provides?.map(({ pluginId, method }) => (
        <p key={`provide-${pluginId}-${method}`}>允许 {pluginId} 调用 {method}</p>
      ))}
      {uses?.map(({ pluginId, method }) => (
        <p key={`use-${pluginId}-${method}`}>调用 {pluginId} 的 {method}</p>
      ))}
    </div>
  );
}

function formatAuditTime(ts: string): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return ts;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function hasPanelView(plugin: PluginSnapshot): boolean {
  return primaryInteractiveViewForPlugin(plugin) !== null;
}

function panelViewId(plugin: PluginSnapshot): string {
  return primaryInteractiveViewForPlugin(plugin)?.id ?? plugin.pluginId;
}

function pluginDefaultSurfaceBadgeLabel(plugin: PluginSnapshot): string | null {
  const view = primaryInteractiveViewForPlugin(plugin);
  return view ? defaultSurfaceLabel(view.defaultSurface) : null;
}

function themeSwatchColors(plugin: PluginSnapshot): ReadonlyArray<string> {
  const tokens = plugin.theme?.tokens;
  if (!tokens) return [];
  const preferredKeys = ["canvas", "background", "surface", "accent", "text", "foreground", "sidebar"];
  const picked: string[] = [];
  for (const key of preferredKeys) {
    const val = tokens[key];
    if (typeof val === "string" && isThemeColor(val) && !picked.includes(val)) {
      picked.push(val);
    }
  }
  for (const val of Object.values(tokens)) {
    if (picked.length >= 6) break;
    if (typeof val === "string" && isThemeColor(val) && !picked.includes(val)) {
      picked.push(val);
    }
  }
  return picked;
}

function DiagnosticsList({ diagnostics }: { readonly diagnostics: ReadonlyArray<PluginDiagnostic> }) {
  if (diagnostics.length === 0) return null;
  return (
    <span
      role="list"
      className="mt-2 block space-y-1 rounded-md border border-destructive/30 bg-destructive/5 p-2 font-mono text-xs text-destructive"
    >
      {diagnostics.map((diag, index) => (
        <span key={`${diag.file}:${diag.pointer}:${index}`} role="listitem" className="block">
          {diag.file ? `[${diag.file}] ` : ""}
          {diag.pointer ? `${diag.pointer}: ` : ""}
          {diag.message}
        </span>
      ))}
    </span>
  );
}

export function XtworkPluginsSettings() {
  const developerFeatures = useDesktopDeveloperFeatures();
  const desktopSupported = typeof window !== "undefined" && Boolean(window.desktopBridge);

  const [plugins, setPlugins] = useState<ReadonlyArray<PluginSnapshot>>([]);
  const [auditRecords, setAuditRecords] = useState<ReadonlyArray<PluginAuditRecord>>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busyPluginId, setBusyPluginId] = useState<string | null>(null);
  const [pluginErrors, setPluginErrors] = useState<
    Readonly<Record<string, { readonly message: string; readonly diagnostics: ReadonlyArray<PluginDiagnostic> }>>
  >({});
  const [installError, setInstallError] = useState<{
    readonly message: string;
    readonly diagnostics: ReadonlyArray<PluginDiagnostic>;
  } | null>(null);
  const [installing, setInstalling] = useState(false);
  const [pendingConsent, setPendingConsent] = useState<PendingConsentState | null>(null);
  const [uninstallTarget, setUninstallTarget] = useState<PluginSnapshot | null>(null);
  const [deleteDataByPlugin, setDeleteDataByPlugin] = useState<Readonly<Record<string, boolean>>>({});
  const [vaultSummary, setVaultSummary] = useState<VaultSummary | null>(null);
  const [vaultWriteBusy, setVaultWriteBusy] = useState(false);
  const [vaultWriteError, setVaultWriteError] = useState<string | null>(null);

  const refreshAll = useCallback(
    async (signal?: AbortSignal) => {
      if (!desktopSupported) {
        setLoading(false);
        return;
      }
      setLoadError(null);
      await Promise.all([
        listPlugins(signal),
        listPluginAudit({ limit: 30 }, signal).catch((): ReadonlyArray<PluginAuditRecord> => []),
        getVaultConfig().catch(() => ({ summary: null, configured: false })),
      ])
        .then(([nextPlugins, nextAudit, nextVaultConfig]) => {
          if (!signal?.aborted) {
            setPlugins(nextPlugins);
            setAuditRecords(nextAudit);
            setVaultSummary(
              nextVaultConfig &&
                typeof nextVaultConfig === "object" &&
                "summary" in nextVaultConfig &&
                nextVaultConfig.summary
                ? nextVaultConfig.summary
                : null,
            );
            syncAppearancePluginTheme(nextPlugins);
          }
        })
        .catch((cause: unknown) => {
          if (!signal?.aborted) {
            setLoadError(cause instanceof Error ? cause.message : "无法读取插件列表");
          }
        })
        .finally(() => {
          if (!signal?.aborted) {
            setLoading(false);
          }
        });
    },
    [desktopSupported],
  );

  useEffect(() => {
    const controller = new AbortController();
    void refreshAll(controller.signal);
    const onChanged = () => {
      void refreshAll();
    };
    window.addEventListener(pluginsChangedEvent, onChanged);
    return () => {
      controller.abort();
      window.removeEventListener(pluginsChangedEvent, onChanged);
    };
  }, [refreshAll]);

  const setPluginError = (pluginId: string, error: unknown) => {
    setPluginErrors((current) => ({
      ...current,
      [pluginId]: {
        message: error instanceof Error ? error.message : "操作失败",
        diagnostics: extractPluginDiagnostics(error),
      },
    }));
  };

  const clearPluginError = (pluginId: string) => {
    setPluginErrors((current) => {
      if (!(pluginId in current)) return current;
      const next = { ...current };
      delete next[pluginId];
      return next;
    });
  };

  const runPluginAction = (
    pluginId: string,
    action: () => Promise<void>,
    onError?: (error: unknown) => void | Promise<void>,
  ) => {
    setBusyPluginId(pluginId);
    clearPluginError(pluginId);
    return action()
      .catch(onError ?? ((error: unknown) => setPluginError(pluginId, error)))
      .finally(() => setBusyPluginId(null));
  };

  const handleToggleFunctional = async (
    plugin: PluginSnapshot,
    enabled: boolean,
    approveCapabilities = false,
    permissionKey?: string,
  ) => {
    await runPluginAction(
      plugin.pluginId,
      async () => {
        await setPluginEnabled(plugin.pluginId, enabled, approveCapabilities, permissionKey);
        await refreshAll();
      },
      async (error) => {
        const pendingCapabilities = extractPendingCapabilities(error);
        if (pendingCapabilities.length > 0) {
          setPendingConsent({
            kind: "enable",
            pluginId: plugin.pluginId,
            pluginName: plugin.name,
            scope: extractPermissionScope(error),
            capabilities: pendingCapabilities,
          });
        } else if (
          enabled &&
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "folder_not_selected"
        ) {
          await handlePickFolder(plugin, true);
        } else {
          setPluginError(plugin.pluginId, error);
        }
      },
    );
  };

  const handlePickFolder = async (plugin: PluginSnapshot, enableAfterBind = false) => {
    const folderPath = await window.desktopBridge?.pickFolder?.();
    if (!folderPath) return;
    await runPluginAction(plugin.pluginId, async () => {
      const updated = await setPluginFolder(plugin.pluginId, folderPath);
      if (enableAfterBind && !updated.enabled) {
        await setPluginEnabled(plugin.pluginId, true, false);
      }
      await refreshAll();
    });
  };

  const handleDisconnectFolder = async (plugin: PluginSnapshot) => {
    await runPluginAction(plugin.pluginId, async () => {
      await setPluginFolder(plugin.pluginId, "");
      await refreshAll();
    });
  };

  const handleToggleVaultAgentWrites = async (allowAgentWrites: boolean) => {
    setVaultWriteBusy(true);
    setVaultWriteError(null);
    try {
      const updated = await updateVaultConfig({ allowAgentWrites });
      setVaultSummary(updated);
      dispatchVaultChanged();
    } catch (error) {
      setVaultWriteError(error instanceof Error ? error.message : "更新笔记库写入权限失败");
    } finally {
      setVaultWriteBusy(false);
    }
  };

  const handleToggleAppearance = async (plugin: PluginSnapshot, enabled: boolean) => {
    await runPluginAction(
      plugin.pluginId,
      async () => {
        if (enabled) {
          const others = plugins.filter(
            (candidate) =>
              candidate.kind === "appearance" &&
              candidate.enabled &&
              candidate.pluginId !== plugin.pluginId,
          );
          for (const other of others) {
            await setPluginEnabled(other.pluginId, false, false);
          }
        }
        await setPluginEnabled(plugin.pluginId, enabled, false);
        const nextPlugins = plugins.map((candidate) => {
          if (candidate.pluginId === plugin.pluginId) {
            return { ...candidate, enabled };
          }
          if (enabled && candidate.kind === "appearance") {
            return { ...candidate, enabled: false };
          }
          return candidate;
        });
        syncAppearancePluginTheme(nextPlugins);
        await refreshAll();
      },
      (error) => {
        const pendingCapabilities = extractPendingCapabilities(error);
        if (pendingCapabilities.length > 0) {
          setPendingConsent({
            kind: "enable",
            pluginId: plugin.pluginId,
            pluginName: plugin.name,
            capabilities: pendingCapabilities,
          });
        } else {
          setPluginError(plugin.pluginId, error);
        }
      },
    );
  };

  const handleInstallLocal = async (sourceDir?: string, approveCapabilities = false) => {
    const targetDir = sourceDir ?? (await window.desktopBridge?.pickFolder?.());
    if (!targetDir) return;
    setInstalling(true);
    setInstallError(null);
    await installPlugin(targetDir, approveCapabilities)
      .then(() => refreshAll())
      .catch((error: unknown) => {
        const pendingCapabilities = extractPendingCapabilities(error);
        if (pendingCapabilities.length > 0) {
          setPendingConsent({
            kind: "install",
            sourceDir: targetDir,
            capabilities: pendingCapabilities,
          });
        } else {
          setInstallError({
            message: error instanceof Error ? error.message : "安装插件失败",
            diagnostics: extractPluginDiagnostics(error),
          });
        }
      })
      .finally(() => setInstalling(false));
  };

  const handleReloadLocal = async (plugin: PluginSnapshot) => {
    await runPluginAction(plugin.pluginId, async () => {
      await reloadPlugin(plugin.pluginId);
      await refreshAll();
    });
  };

  const handleUninstallLocal = async (plugin: PluginSnapshot) => {
    await runPluginAction(plugin.pluginId, async () => {
      await uninstallPlugin(plugin.pluginId, deleteDataByPlugin[plugin.pluginId] === true);
      await refreshAll();
    });
  };

  const handleConfirmUninstall = async () => {
    const plugin = uninstallTarget;
    if (!plugin) return;
    setUninstallTarget(null);
    await handleUninstallLocal(plugin);
  };

  const handleConfirmConsent = async () => {
    const consent = pendingConsent;
    setPendingConsent(null);
    if (!consent) return;
    if (consent.kind === "install") {
      await handleInstallLocal(consent.sourceDir, true);
      return;
    }
    const plugin = plugins.find((entry) => entry.pluginId === consent.pluginId);
    if (!plugin) return;
    if (plugin.kind === "appearance") {
      const others = plugins.filter(
        (candidate) =>
          candidate.kind === "appearance" &&
          candidate.enabled &&
          candidate.pluginId !== plugin.pluginId,
      );
      for (const other of others) {
        await setPluginEnabled(other.pluginId, false, false);
      }
      await setPluginEnabled(plugin.pluginId, true, true);
      await refreshAll();
      return;
    }
    await handleToggleFunctional(plugin, true, true, consent.scope?.key);
  };

  const hiddenPlugins = usePluginDockStore((state) => state.hiddenPlugins);
  const setPluginHidden = usePluginDockStore((state) => state.setPluginHidden);
  const functionalPlugins = plugins.filter((plugin) => plugin.kind === "functional");
  const appearancePlugins = plugins.filter((plugin) => plugin.kind === "appearance");
  const localPlugins = plugins.filter((plugin) => plugin.source === "local");
  const pluginNamesById = new Map(plugins.map((plugin) => [plugin.pluginId, plugin.name]));

  if (!desktopSupported) {
    return (
      <SettingsPageContainer>
        <SettingsSection id="plugins-functional" title="插件" icon={<PuzzleIcon className="size-4" />}>
          <div className="px-4 py-6 text-sm text-muted-foreground">
            插件管理仅在桌面端本机环境中可用。
          </div>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  return (
    <SettingsPageContainer>
      {loadError !== null ? (
        <Alert variant="error" className="mx-3 sm:mx-4">
          <AlertTriangleIcon />
          <AlertTitle>插件服务暂不可用</AlertTitle>
          <AlertDescription>{loadError}</AlertDescription>
        </Alert>
      ) : null}

      <SettingsSection
        id="plugins-functional"
        title="功能插件"
        icon={<PuzzleIcon className="size-4" />}
        headerAction={
          <Button size="xs" variant="ghost" className="xtwork-press" onClick={() => void refreshAll()}>
            <RefreshCwIcon className="size-3.5" />
            刷新
          </Button>
        }
      >
        {loading && functionalPlugins.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">正在读取插件…</div>
        ) : functionalPlugins.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">暂无功能插件。</div>
        ) : (
          functionalPlugins.map((plugin) => {
            const pluginError = pluginErrors[plugin.pluginId];
            const errorMessage = pluginError?.message ?? plugin.error ?? null;
            const usesFolder = plugin.capabilities.includes("fs.folder");
            const surfaceLabel = pluginDefaultSurfaceBadgeLabel(plugin);
            const busy = busyPluginId === plugin.pluginId;
            return (
              <SettingsRow
                key={plugin.pluginId}
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span>{plugin.name}</span>
                    <span className="text-xs font-normal text-muted-foreground">v{plugin.version}</span>
                    {surfaceLabel ? (
                      <Badge variant="outline" size="sm">
                        {surfaceLabel}
                      </Badge>
                    ) : null}
                    {plugin.source === "local" ? (
                      <Badge variant="secondary" size="sm">
                        本地
                      </Badge>
                    ) : null}
                    <Badge
                      variant={
                        plugin.enabled
                          ? plugin.state === "failed"
                            ? "error"
                            : "success"
                          : "outline"
                      }
                      size="sm"
                    >
                      {plugin.enabled ? (plugin.state === "failed" ? "异常" : "已启用") : "已停用"}
                    </Badge>
                  </span>
                }
                description={plugin.description}
                status={
                  plugin.capabilities.length > 0 ||
                  usesFolder ||
                  errorMessage ||
                  pluginError?.diagnostics.length ? (
                    <div className="space-y-2 pt-1">
                      {plugin.capabilities.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {plugin.capabilities.map((capability) => (
                            <Badge key={capability} variant="outline" size="sm" title={capability}>
                              {CAPABILITY_LABELS[capability] ?? capability}
                            </Badge>
                          ))}
                        </div>
                      ) : null}
                      {plugin.permissions && <PermissionScope permissions={plugin.permissions} />}
                      {usesFolder ? (
                        <div className="space-y-2 pt-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <FolderOpenIcon className="size-3.5 shrink-0 text-muted-foreground" />
                            <span className="break-all text-foreground">
                              {plugin.folderPath ? plugin.folderPath : "尚未连接本地文件夹"}
                            </span>
                            <Button
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              className="xtwork-press"
                              onClick={() => void handlePickFolder(plugin)}
                            >
                              {plugin.folderPath ? "更换文件夹" : "选择文件夹"}
                            </Button>
                            {plugin.folderPath ? (
                              <Button
                                size="xs"
                                variant="ghost"
                                disabled={busy}
                                className="xtwork-press"
                                onClick={() => void handleDisconnectFolder(plugin)}
                              >
                                断开连接
                              </Button>
                            ) : null}
                          </div>
                          <Alert variant="warning">
                            <AlertTriangleIcon />
                            <AlertTitle>云端模型出站隐私说明</AlertTitle>
                            <AlertDescription>
                              使用云端模型时，附给对话或模型检索读取的本地文件夹片段会发送至所选模型服务商；未连接或未引用前不会读取本地目录。
                            </AlertDescription>
                          </Alert>
                          {plugin.pluginId === "obsidian" && vaultSummary !== null ? (
                            <div
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-3 py-2"
                              data-testid="obsidian-agent-writes-row"
                            >
                              <div className="min-w-0 space-y-0.5">
                                <div className="text-xs font-medium text-foreground">
                                  允许智能体写入笔记库
                                </div>
                                <div className="text-xs text-muted-foreground">
                                  默认关闭，开启后智能体可创建、修改、重命名或删除当前笔记库内容，删除前仍需确认。
                                </div>
                                {vaultWriteError ? (
                                  <div role="alert" className="text-xs text-destructive">
                                    {vaultWriteError}
                                  </div>
                                ) : null}
                              </div>
                              <Switch
                                aria-label="允许智能体写入笔记库"
                                checked={vaultSummary.allowAgentWrites}
                                disabled={vaultWriteBusy}
                                onCheckedChange={(checked) => void handleToggleVaultAgentWrites(checked)}
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                      {errorMessage ? (
                        <div role="alert" className="text-xs text-destructive">
                          {errorMessage}
                        </div>
                      ) : null}
                      {pluginError?.diagnostics.length ? (
                        <DiagnosticsList diagnostics={pluginError.diagnostics} />
                      ) : null}
                    </div>
                  ) : null
                }
                control={
                  <div className="flex items-center gap-2">
                    {plugin.enabled && hasPanelView(plugin) ? (
                      <label className="inline-flex items-center gap-1.5 text-xs">
                        <Checkbox
                          aria-label={`在工具栏显示 ${plugin.name}`}
                          checked={!hiddenPlugins.includes(plugin.pluginId)}
                          onCheckedChange={(checked) => setPluginHidden(plugin.pluginId, !checked)}
                        />
                        在工具栏显示
                      </label>
                    ) : null}
                    {plugin.enabled && hasPanelView(plugin) ? (
                      <Button
                        size="xs"
                        variant="outline"
                        className="xtwork-press"
                        onClick={() => openPluginPanel(plugin.pluginId, panelViewId(plugin))}
                      >
                        打开面板
                      </Button>
                    ) : null}
                    <Switch
                      aria-label={`启用 ${plugin.name}`}
                      checked={plugin.enabled}
                      disabled={busy}
                      onCheckedChange={(checked) => void handleToggleFunctional(plugin, checked)}
                    />
                  </div>
                }
              />
            );
          })
        )}
      </SettingsSection>

      {appearancePlugins.length > 0 || developerFeatures ? (
        <SettingsSection id="plugins-appearance" title="外观插件">
          {appearancePlugins.length === 0 ? (
            <div className="px-4 py-4 text-sm text-muted-foreground">暂无外观插件。</div>
          ) : (
            appearancePlugins.map((plugin) => {
              const swatches = themeSwatchColors(plugin);
              const pluginError = pluginErrors[plugin.pluginId];
              const busy = busyPluginId === plugin.pluginId;
              return (
                <SettingsRow
                  key={plugin.pluginId}
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      <span>{plugin.name}</span>
                      <span className="text-xs font-normal text-muted-foreground">v{plugin.version}</span>
                      {plugin.source === "local" ? (
                        <Badge variant="secondary" size="sm">
                          本地
                        </Badge>
                      ) : null}
                    </span>
                  }
                  description={plugin.description}
                  status={
                    swatches.length > 0 || pluginError ? (
                      <div className="space-y-2 pt-1">
                        {swatches.length > 0 ? (
                          <div className="flex items-center gap-1.5" aria-label="主题色板预览">
                            {swatches.map((color) => (
                              <span
                                key={color}
                                className="inline-block size-4 rounded-full border border-border/80"
                                style={{ backgroundColor: color }}
                                title={color}
                              />
                            ))}
                          </div>
                        ) : null}
                        {pluginError ? (
                          <div role="alert" className="text-xs text-destructive">
                            {pluginError.message}
                          </div>
                        ) : null}
                      </div>
                    ) : null
                  }
                  control={
                    <Switch
                      aria-label={`启用主题 ${plugin.name}`}
                      checked={plugin.enabled}
                      disabled={busy}
                      onCheckedChange={(checked) => void handleToggleAppearance(plugin, checked)}
                    />
                  }
                />
              );
            })
          )}
        </SettingsSection>
      ) : null}

      {developerFeatures ? (
        <SettingsSection
          id="plugins-developer"
          title="本地开发插件"
          headerAction={
            <Button
              size="xs"
              variant="outline"
              disabled={installing}
              className="xtwork-press"
              onClick={() => void handleInstallLocal()}
            >
              安装本地插件
            </Button>
          }
        >
          {installError ? (
            <div className="px-4 py-3">
              <Alert variant="error">
                <AlertTriangleIcon />
                <AlertTitle>{installError.message}</AlertTitle>
                {installError.diagnostics.length > 0 ? (
                  <AlertDescription>
                    <DiagnosticsList diagnostics={installError.diagnostics} />
                  </AlertDescription>
                ) : null}
              </Alert>
            </div>
          ) : null}
          {localPlugins.length === 0 ? (
            <div className="px-4 py-4 text-sm text-muted-foreground">
              尚未安装本地插件。点击右上角“安装本地插件”选择包含 plugin.json 的目录。
            </div>
          ) : (
            localPlugins.map((plugin) => {
              const pluginError = pluginErrors[plugin.pluginId];
              const busy = busyPluginId === plugin.pluginId;
              const deleteData = deleteDataByPlugin[plugin.pluginId] === true;
              return (
                <SettingsRow
                  key={`local:${plugin.pluginId}`}
                  title={
                    <span className="flex flex-wrap items-center gap-2">
                      <span>{plugin.name}</span>
                      <Badge variant="outline" size="sm">
                        {plugin.pluginId}
                      </Badge>
                    </span>
                  }
                  status={
                    <div className="space-y-2">
                      <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                        <Checkbox
                          aria-label={`卸载 ${plugin.name} 时同时删除数据`}
                          checked={deleteData}
                          onCheckedChange={(checked) =>
                            setDeleteDataByPlugin((current) => ({
                              ...current,
                              [plugin.pluginId]: checked === true,
                            }))
                          }
                        />
                        <span>同时删除插件数据</span>
                      </label>
                      {pluginError ? (
                        <div role="alert" className="text-xs text-destructive">
                          {pluginError.message}
                        </div>
                      ) : null}
                      {pluginError?.diagnostics.length ? (
                        <DiagnosticsList diagnostics={pluginError.diagnostics} />
                      ) : null}
                    </div>
                  }
                  control={
                    <div className="flex items-center gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        className="xtwork-press"
                        onClick={() => void handleReloadLocal(plugin)}
                      >
                        <RefreshCwIcon className="size-3.5" />
                        重载
                      </Button>
                      <Button
                        size="xs"
                        variant="destructive"
                        disabled={busy}
                        className="xtwork-press"
                        onClick={() => setUninstallTarget(plugin)}
                      >
                        <Trash2Icon className="size-3.5" />
                        卸载
                      </Button>
                    </div>
                  }
                />
              );
            })
          )}
        </SettingsSection>
      ) : null}

      <XtworkLegacyImportSection
        sectionId="plugins-electron-import"
        title="从旧版小瞳 Work 手动导入"
        showCalendarAndVaultActions
        onVaultImported={refreshAll}
      />

      <SettingsSection id="plugins-audit" title="近期调用记录">
        {auditRecords.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">暂无插件调用记录。</div>
        ) : (
          <div className="divide-y divide-border">
            {auditRecords.map((record, index) => (
              <div
                key={`${record.ts}:${record.pluginId}:${record.name}:${index}`}
                className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">
                      {pluginNamesById.get(record.pluginId) ?? record.pluginId}
                    </span>
                    <Badge variant="outline" size="sm">
                      {AUDIT_KIND_LABELS[record.kind] ?? record.kind}
                    </Badge>
                    <span className="font-mono text-foreground">{record.name}</span>
                    <Badge variant={record.ok ? "success" : "error"} size="sm">
                      {record.ok ? "成功" : "失败"}
                    </Badge>
                  </div>
                  {record.summary ? (
                    <p className="truncate text-muted-foreground">{record.summary}</p>
                  ) : null}
                  {record.error ? <p className="text-destructive">{record.error}</p> : null}
                </div>
                <span className="shrink-0 font-mono tabular-nums text-muted-foreground" title={record.ts}>
                  {formatAuditTime(record.ts)}
                </span>
              </div>
            ))}
          </div>
        )}
      </SettingsSection>

      <AlertDialog
        open={uninstallTarget !== null}
        onOpenChange={(open) => {
          if (!open) setUninstallTarget(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>确认卸载插件「{uninstallTarget?.name}」？</AlertDialogTitle>
            <AlertDialogDescription>
              {uninstallTarget && deleteDataByPlugin[uninstallTarget.pluginId] === true
                ? `卸载后将无法恢复。你已勾选「同时删除插件数据」，插件「${uninstallTarget.name}」的全部本地数据将被一并永久删除，不可撤销。`
                : `卸载后插件「${uninstallTarget?.name ?? ""}」将不再可用；其本地数据仍会保留，重新安装后可继续使用。`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline">取消</Button>} />
            <Button
              variant="destructive"
              data-testid="confirm-uninstall-plugin"
              onClick={() => void handleConfirmUninstall()}
            >
              {uninstallTarget && deleteDataByPlugin[uninstallTarget.pluginId] === true
                ? "卸载并删除数据"
                : "确认卸载"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>

      <AlertDialog
        open={pendingConsent !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConsent(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>确认授予插件权限</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingConsent?.kind === "enable"
                ? `插件「${pendingConsent.pluginName}」申请以下新权限，确认后才会启用：`
                : "该本地插件申请以下权限，确认后才会完成安装："}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {pendingConsent ? (
            <div className="max-h-[50vh] space-y-3 overflow-auto px-6 pb-4">
              <ul className="space-y-1.5 text-sm">
                {pendingConsent.capabilities.map((capability) => (
                  <li key={capability} className="flex flex-wrap items-center gap-2">
                    <Badge variant="outline" size="sm">
                      {capability}
                    </Badge>
                    <span className="text-muted-foreground">
                      {CAPABILITY_LABELS[capability] ?? capability}
                    </span>
                  </li>
                ))}
              </ul>
              {pendingConsent.kind === "enable" && pendingConsent.scope && (
                <PermissionScope permissions={pendingConsent.scope.permissions} />
              )}
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline">取消</Button>} />
            <Button onClick={() => void handleConfirmConsent()}>确认并授予</Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsPageContainer>
  );
}
