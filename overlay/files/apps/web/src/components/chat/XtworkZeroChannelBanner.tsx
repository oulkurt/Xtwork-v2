import { type EnvironmentId, type ServerProvider } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircleIcon, CpuIcon, XIcon } from "lucide-react";
import { memo, useRef, useState } from "react";
import { BUILT_IN_ASSISTANT_ID } from "../../desktopFeatureVisibility";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { toastManager } from "../ui/toast";
import {
  syncCompanyModelsFromClient,
  useModelChannelsState,
} from "../xtwork/modelChannelsStore";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";

export function isXtworkZeroChannelStatus(status: ServerProvider | null): boolean {
  if (!status || status.instanceId !== BUILT_IN_ASSISTANT_ID || status.status === "disabled") {
    return false;
  }
  if (status.status === "ready") {
    return false;
  }
  const hasRealModel = status.models.some((model) => model.slug !== "default");
  return status.auth.status === "unauthenticated" || !hasRealModel;
}

export const XtworkZeroChannelBanner = memo(function XtworkZeroChannelBanner({
  environmentId,
  onDismiss,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly onDismiss: () => void;
  readonly status: ServerProvider;
}) {
  const navigate = useNavigate();
  const canRefresh = useAtomValue(serverEnvironment.refreshProviders.permissionAtom(environmentId));
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh provider status",
  });
  const refreshingRef = useRef(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const channelsStore = useModelChannelsState(true, status.checkedAt);
  const companyAuth = channelsStore.state?.companyAuth;
  const isSignedInNoModel =
    companyAuth?.phase === "signed-in" && !companyAuth.error && !channelsStore.lastSyncError;
  const syncError = companyAuth?.error?.trim() || channelsStore.lastSyncError?.trim() || null;
  const isSyncFailed = Boolean(syncError);

  const handleRefresh = async () => {
    if (!canRefresh || refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshing(true);
    try {
      if (companyAuth?.phase === "signed-in") {
        await syncCompanyModelsFromClient();
      }
      await refreshProviders({
        environmentId,
        input: { instanceId: status.instanceId, refreshModels: true },
      });
    } catch (cause) {
      toastManager.add({
        type: "error",
        title: "刷新模型状态失败",
        description: formatXtworkError(cause),
      });
    } finally {
      refreshingRef.current = false;
      setIsRefreshing(false);
    }
  };

  const titleText = isSyncFailed
    ? "公司模型列表同步失败"
    : isSignedInNoModel
      ? "已登录企业微信，但暂无可用公司模型"
      : "欢迎使用小瞳，请先配置模型渠道";

  const bodyText = isSyncFailed
    ? `${syncError} 你可以重试同步，或前往「模型渠道」查看并配置个人渠道；草稿与附件已保留，不会自动发送。`
    : isSignedInNoModel
      ? "当前账号下还没有已启用的公司模型，暂时不能发送消息。你可以重试同步，或前往「模型渠道」查看与配置个人渠道。"
      : "小瞳当前尚未配置可用模型渠道。你可以前往「模型渠道」使用企业微信扫码登录公司团队账号，或添加你的个人 API 密钥与订阅账号。";

  return (
    <div
      className="xtwork-panel-enter-top pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3"
      data-testid="xtwork-zero-channel-banner"
    >
      <Alert variant="warning" role="status" surface="glass" controlAlignment="first-line">
        {isSyncFailed || isSignedInNoModel ? <AlertCircleIcon /> : <CpuIcon />}
        <AlertTitle className="xtwork-cjk-heading">{titleText}</AlertTitle>
        <AlertDescription>
          <div className="flex flex-col gap-2">
            <p className="xtwork-cjk-prose text-xs leading-relaxed">{bodyText}</p>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                size="xs"
                variant="default"
                onClick={() => void navigate({ to: "/settings/channels" })}
              >
                前往配置模型渠道
              </Button>
              <Button
                aria-busy={isRefreshing || channelsStore.syncingCompany || undefined}
                aria-label="刷新模型状态"
                className="min-w-[4.25rem]"
                disabled={!canRefresh || isRefreshing || channelsStore.syncingCompany}
                onClick={() => void handleRefresh()}
                size="xs"
                variant="outline"
              >
                <RefreshIcon refreshing={isRefreshing || channelsStore.syncingCompany} />
                <span>{isSyncFailed || isSignedInNoModel ? "重试同步" : "刷新"}</span>
              </Button>
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label="暂时收起模型渠道提示"
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
