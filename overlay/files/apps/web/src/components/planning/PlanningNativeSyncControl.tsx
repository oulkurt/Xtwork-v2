import {
  CalendarDaysIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  ExternalLinkIcon,
  Loader2Icon,
  RefreshCwIcon,
  Settings2Icon,
  ShieldCheckIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { runWithMinDuration, useDelayedBusy } from "../xtwork/useDelayedBusy";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  connectPlanningNativeConnection,
  disconnectPlanningNativeConnection,
  getPlanningNativeSyncStatus,
  listPlanningNativeConnections,
  listPlanningNativeSyncConflicts,
  listPlanningNativeSyncTargets,
  listPlanningSyncProfiles,
  openPlanningNativeSyncPrivacySettings,
  requestPlanningNativeSyncAccess,
  resolvePlanningNativeSyncConflict,
  savePlanningSyncProfile,
  triggerPlanningNativeSync,
  type PlanningNativeConnection,
  type PlanningNativeSyncConflict,
  type PlanningNativeSyncEntity,
  type PlanningNativeSyncPermissionResult,
  type PlanningNativeSyncStatus,
  type PlanningNativeSyncTarget,
  type PlanningSyncProfile,
} from "./calendarClient";

function detectIsMac(): boolean {
  if (typeof window === "undefined") return false;
  const bridgePlatform = (window as unknown as { desktopBridge?: { platform?: string } })
    .desktopBridge?.platform;
  if (bridgePlatform) return bridgePlatform === "darwin";
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

function permissionMessage(permission: PlanningNativeSyncPermissionResult): string {
  switch (permission.status) {
    case "not-determined":
      return "授权后选择一个受管日历；小瞳 Work 不会隐式读取或导入未连接的系统日历。";
    case "write-only":
      return "当前仅有写入权限，无法列出可选日历。请升级为完整访问权限。";
    case "denied":
      return "系统已拒绝访问。请在 macOS 系统设置中允许小瞳 Work 访问系统日历。";
    case "restricted":
      return "此 Mac 的系统策略限制了日历访问权限。";
    case "unsupported":
      return "仅支持 macOS 14 或更高版本。";
    case "unavailable":
      return permission.error ? `系统桥暂不可用：${permission.error}` : "系统桥暂不可用。";
    case "full-access":
      return "请选择一个受管同步目标。";
  }
}

export interface PlanningNativeSyncControlProps {
  readonly entity?: PlanningNativeSyncEntity;
  readonly onSynced?: () => void;
}

export function PlanningNativeSyncControl({
  entity = "calendar",
  onSynced,
}: PlanningNativeSyncControlProps) {
  const isMac = useMemo(() => detectIsMac(), []);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<PlanningNativeSyncStatus | null>(null);
  const [profiles, setProfiles] = useState<PlanningSyncProfile[]>([]);
  const [writableTargets, setWritableTargets] = useState<PlanningNativeSyncTarget[]>([]);
  const [allTargets, setAllTargets] = useState<PlanningNativeSyncTarget[]>([]);
  const [connections, setConnections] = useState<PlanningNativeConnection[]>([]);
  const [conflicts, setConflicts] = useState<PlanningNativeSyncConflict[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const showDelayedLoading = useDelayedBusy(loading && !status?.[entity], {
    delayMs: 250,
    minVisibleMs: 400,
  });

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [nextStatus, nextProfiles] = await Promise.all([
        getPlanningNativeSyncStatus(),
        listPlanningSyncProfiles(),
      ]);
      setStatus(nextStatus);
      setProfiles(nextProfiles);
      if (nextStatus.supported && nextStatus[entity].status === "full-access") {
        const [writable, connectable, nextConns, nextConflicts] = await Promise.all([
          listPlanningNativeSyncTargets(entity, true),
          listPlanningNativeSyncTargets(entity, false),
          listPlanningNativeConnections(entity),
          listPlanningNativeSyncConflicts(),
        ]);
        setWritableTargets(writable);
        setAllTargets(connectable);
        setConnections(nextConns);
        setConflicts(nextConflicts.filter((item) => item.entity === entity));
      } else {
        setWritableTargets([]);
        setAllTargets([]);
        setConnections([]);
        setConflicts([]);
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "读取系统日历同步设置失败" }),
      });
    } finally {
      setLoading(false);
    }
  }, [entity]);

  useEffect(() => {
    if (isMac) {
      void getPlanningNativeSyncStatus()
        .then(setStatus)
        .catch(() => {});
    }
  }, [isMac]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const profile = profiles.find((item) => item.entity === entity);
  const permission = status?.[entity];

  if (!isMac || (status && !status.supported)) return null;

  const handleRequestAccess = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const result = await requestPlanningNativeSyncAccess(entity);
      await refresh();
      if (result.status === "full-access") {
        toastManager.add({ type: "success", title: "系统日历已授权，请选择同步目标" });
      } else if (result.status === "unavailable") {
        toastManager.add({
          type: "error",
          title: "系统授权未响应，已尝试打开隐私设置",
        });
        await openPlanningNativeSyncPrivacySettings(entity);
      } else if (result.status !== "not-determined") {
        toastManager.add({ type: "error", title: permissionMessage(result) });
      }
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "请求系统日历权限失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenPrivacySettings = async () => {
    try {
      await openPlanningNativeSyncPrivacySettings(entity);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "打开系统隐私设置失败" }),
      });
    }
  };

  const handleSelectProfile = async (targetId: string) => {
    const target = writableTargets.find((item) => item.id === targetId);
    if (!target || busy) return;
    setBusy(true);
    try {
      await savePlanningSyncProfile({ entity, target, enabled: true });
      await refresh();
      onSynced?.();
      toastManager.add({ type: "success", title: "系统日历同步目标已保存" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "保存同步目标失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (targetId: string) => {
    const target = allTargets.find((item) => item.id === targetId);
    if (!target || busy) return;
    setBusy(true);
    try {
      await connectPlanningNativeConnection({ entity, target });
      await refresh();
      onSynced?.();
      toastManager.add({ type: "success", title: `已连接系统日历「${target.title}」` });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "连接系统日历失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (id: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await disconnectPlanningNativeConnection(id);
      await refresh();
      onSynced?.();
      toastManager.add({ type: "info", title: "已断开系统日历连接（系统原数据保留）" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "断开系统日历连接失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleResolveConflict = async (
    id: string,
    resolution: "keep_proma" | "keep_system",
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      await resolvePlanningNativeSyncConflict({ id, resolution });
      await refresh();
      onSynced?.();
      toastManager.add({
        type: "success",
        title: resolution === "keep_proma" ? "已保留小瞳 Work 版本" : "已保留系统日历版本",
      });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "处理同步冲突失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await runWithMinDuration(async () => {
        await triggerPlanningNativeSync();
        await refresh();
      }, 600);
      onSynced?.();
      toastManager.add({ type: "success", title: "已完成系统日历同步" });
    } catch (error) {
      toastManager.add({
        type: "error",
        title: formatXtworkError(error, { fallback: "系统日历同步失败" }),
      });
    } finally {
      setBusy(false);
    }
  };

  const availableToConnect = allTargets.filter(
    (target) =>
      profile?.targetId !== target.id &&
      !connections.some((conn) => conn.targetId === target.id),
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="calendar-native-sync-trigger"
          />
        }
      >
        {profile ? <Settings2Icon className="mr-1.5 size-3.5" /> : <CalendarDaysIcon className="mr-1.5 size-3.5" />}
        {profile ? "系统同步设置" : "同步到系统日历"}
        {conflicts.length > 0 ? (
          <span className="xtwork-tabular ml-1.5 rounded-full bg-amber-500/20 px-1.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
            {conflicts.length}
          </span>
        ) : null}
      </PopoverTrigger>

      <PopoverPopup
        align="start"
        side="bottom"
        sideOffset={8}
        padding="none"
        data-testid="calendar-native-sync-popover"
        className="w-84 max-w-[calc(100vw-2rem)] text-popover-foreground"
      >
        <div className="space-y-3 p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-sm font-medium">macOS 系统日历同步</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                选择受管日历进行双向同步，也可显式接入已有系统日历。
              </p>
            </div>
            {permission?.status === "full-access" ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                disabled={busy}
                onClick={() => void handleSyncNow()}
                title="立即同步"
                aria-label="立即同步"
              >
                <RefreshCwIcon className={busy ? "size-3.5 animate-spin" : "size-3.5"} />
              </Button>
            ) : null}
          </div>

          {!permission ? (
            showDelayedLoading ? (
              <div className="xtwork-panel-enter-fade space-y-2 py-1">
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2Icon className="size-3.5 animate-spin" />
                  正在检查 macOS 授权状态…
                </div>
                <Skeleton className="h-8 w-full" />
              </div>
            ) : (
              <div className="h-14" aria-busy={loading} />
            )
          ) : permission.status === "full-access" ? (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-medium text-foreground">
                  受管同步日历
                </label>
                <select
                  aria-label="选择受管同步日历"
                  value={profile?.targetId ?? ""}
                  disabled={busy || writableTargets.length === 0}
                  onChange={(event) => {
                    if (event.target.value) void handleSelectProfile(event.target.value);
                  }}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                >
                  <option value="">
                    {writableTargets.length > 0 ? "选择一个可写日历" : "未找到可写系统日历"}
                  </option>
                  {writableTargets.map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.sourceTitle ? `${target.sourceTitle} · ` : ""}
                      {target.title}
                    </option>
                  ))}
                </select>
                {profile ? (
                  <p className="text-[11px] text-muted-foreground">
                    当前受管目标：{profile.sourceTitle ? `${profile.sourceTitle} · ` : ""}
                    {profile.targetTitle}
                  </p>
                ) : null}
              </div>

              <div className="space-y-1.5 border-t border-border/60 pt-2.5">
                <label className="block text-xs font-medium text-foreground">
                  连接已有系统日历
                </label>
                <select
                  aria-label="连接已有系统日历"
                  value=""
                  disabled={busy || availableToConnect.length === 0}
                  onChange={(event) => {
                    if (event.target.value) void handleConnect(event.target.value);
                  }}
                  className="h-8 w-full rounded-md border border-input bg-background px-2 text-xs text-foreground"
                >
                  <option value="">选择要连接的系统日历</option>
                  {availableToConnect.map((target) => (
                    <option key={target.id} value={target.id}>
                      {target.sourceTitle ? `${target.sourceTitle} · ` : ""}
                      {target.title}
                      {target.canWrite ? "" : "（只读）"}
                    </option>
                  ))}
                </select>
                {connections.map((conn) => (
                  <div
                    key={conn.id}
                    className="flex items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1 text-xs"
                  >
                    <span className="truncate text-foreground">
                      {conn.sourceTitle ? `${conn.sourceTitle} · ` : ""}
                      {conn.targetTitle}
                      {conn.canWrite ? "" : " · 只读"}
                    </span>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={busy}
                      onClick={() => void handleDisconnect(conn.id)}
                    >
                      断开
                    </Button>
                  </div>
                ))}
              </div>

              {conflicts.length > 0 ? (
                <div className="space-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs">
                  <p className="font-medium text-amber-800 dark:text-amber-200">
                    <span className="xtwork-tabular">{conflicts.length}</span> 个同步冲突需要确认
                  </p>
                  {conflicts.map((conflict) => (
                    <div key={conflict.id} className="space-y-1.5 border-t border-amber-500/20 pt-1.5">
                      <p className="truncate text-foreground">
                        {conflict.title}（系统端{conflict.kind === "deleted" ? "已删除" : "已修改"}）
                      </p>
                      <div className="flex gap-1.5">
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleResolveConflict(conflict.id, "keep_proma")}
                        >
                          保留小瞳 Work
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={busy}
                          onClick={() => void handleResolveConflict(conflict.id, "keep_system")}
                        >
                          保留系统
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : null}

              <div className="flex items-center gap-1.5 text-[11px] text-emerald-600 dark:text-emerald-400">
                <CheckCircle2Icon className="size-3.5" />
                已获得系统日历完整访问权限
              </div>
            </div>
          ) : (
            <div className="space-y-2.5 rounded-lg bg-muted/50 p-2.5">
              <div className="flex gap-2 text-xs leading-relaxed text-muted-foreground">
                <CircleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-amber-500" />
                <span>{permissionMessage(permission)}</span>
              </div>
              {permission.status === "not-determined" ? (
                <Button
                  type="button"
                  size="sm"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void handleRequestAccess()}
                >
                  <ShieldCheckIcon className="mr-1.5 size-3.5" />
                  授权并选择目标
                </Button>
              ) : null}
              {permission.status === "write-only" || permission.status === "denied" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="w-full"
                  disabled={busy}
                  onClick={() => void handleOpenPrivacySettings()}
                >
                  <ExternalLinkIcon className="mr-1.5 size-3.5" />
                  前往系统设置授予完整访问权限
                </Button>
              ) : null}
            </div>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
