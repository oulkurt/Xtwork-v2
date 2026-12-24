import { AlertCircleIcon, CopyIcon, ExternalLinkIcon, Loader2Icon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { channelsApi, openExternalUrl, revealDesktopWindow } from "../xtwork/modelChannelsApi";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import type {
  OAuthLoginSessionView,
  OAuthProviderId,
  RedactedChannelView,
} from "./XtworkModelChannelsSettings";
import { ModelProviderIcon } from "./XtworkModelProviderIcon";

export interface OAuthLoginController {
  readonly provider: OAuthProviderId;
  readonly targetChannelId: string | undefined;
  readonly codexMethod: "browser" | "device_code";
  readonly enterpriseUrl: string;
  readonly session: OAuthLoginSessionView | null;
  readonly manualInput: string;
  readonly starting: boolean;
  readonly error: string | null;
  readonly copiedCode: boolean;
  readonly setCodexMethod: (method: "browser" | "device_code") => void;
  readonly setEnterpriseUrl: (value: string) => void;
  readonly setManualInput: (value: string) => void;
  readonly prepare: (provider: OAuthProviderId, channel?: RedactedChannelView) => void;
  readonly startSession: () => Promise<void>;
  readonly submitManualCallback: () => Promise<void>;
  readonly cancelSession: () => Promise<void>;
  readonly clearLocal: () => void;
  readonly copyUserCode: (code: string) => void;
}

function isPendingOAuthPhase(phase: OAuthLoginSessionView["phase"]): boolean {
  return phase === "starting" || phase === "awaiting_user" || phase === "exchanging";
}

function cancelPendingOAuthSession(target: OAuthLoginSessionView | null): Promise<void> {
  if (!target || !target.sessionId || !isPendingOAuthPhase(target.phase)) {
    return Promise.resolve();
  }
  return channelsApi("oauth/cancel", {
    method: "POST",
    body: { sessionId: target.sessionId },
  })
    .then(() => undefined)
    .catch(() => undefined);
}

export function oauthProviderTitle(provider: OAuthProviderId): string {
  if (provider === "openai-codex") return "ChatGPT Subscription (Codex) OAuth 登录";
  if (provider === "github-copilot") return "GitHub Copilot 订阅登录";
  return "xAI Subscription (Grok) 订阅登录";
}

export function oauthProviderShortLabel(provider: OAuthProviderId): string {
  if (provider === "openai-codex") return "ChatGPT Codex";
  if (provider === "github-copilot") return "GitHub Copilot";
  return "xAI Grok";
}

export function useOAuthLoginController(options: {
  readonly onSucceeded: (session: OAuthLoginSessionView) => Promise<void> | void;
}): OAuthLoginController {
  const { onSucceeded } = options;

  const [provider, setProvider] = useState<OAuthProviderId>("openai-codex");
  const [targetChannelId, setTargetChannelId] = useState<string | undefined>(undefined);
  const [codexMethod, setCodexMethod] = useState<"browser" | "device_code">("browser");
  const [enterpriseUrl, setEnterpriseUrl] = useState("");
  const [session, setSession] = useState<OAuthLoginSessionView | null>(null);
  const [manualInput, setManualInput] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);

  const epochRef = useRef(0);
  const mountedRef = useRef(true);
  const startingRef = useRef(false);
  const activeSessionRef = useRef<OAuthLoginSessionView | null>(null);
  const stopPollRef = useRef<(() => void) | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const onSucceededRef = useRef(onSucceeded);
  onSucceededRef.current = onSucceeded;

  const notifySucceeded = useCallback((succeededSession: OAuthLoginSessionView) => {
    revealDesktopWindow();
    void Promise.resolve(onSucceededRef.current(succeededSession)).catch(() => undefined);
  }, []);

  const resetSession = useCallback(() => {
    const previous = activeSessionRef.current;
    epochRef.current += 1;
    startingRef.current = false;
    activeSessionRef.current = null;
    stopPollRef.current?.();
    stopPollRef.current = null;
    setSession(null);
    setManualInput("");
    setError(null);
    setCopiedCode(false);
    setStarting(false);
    return previous;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      startingRef.current = false;
      stopPollRef.current?.();
      stopPollRef.current = null;
      const pending = activeSessionRef.current;
      activeSessionRef.current = null;
      void cancelPendingOAuthSession(pending);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const pollSessionId =
    session && isPendingOAuthPhase(session.phase) ? session.sessionId : null;

  useEffect(() => {
    if (!pollSessionId) {
      stopPollRef.current?.();
      stopPollRef.current = null;
      return;
    }
    const epoch = epochRef.current;
    let disposed = false;
    let timerId: number | null = null;
    let controller: AbortController | null = null;

    const stop = () => {
      disposed = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
      if (controller) {
        controller.abort();
        controller = null;
      }
    };
    stopPollRef.current = stop;

    const isStillCurrent = () => {
      if (disposed || !mountedRef.current || epochRef.current !== epoch) return false;
      const current = activeSessionRef.current;
      return Boolean(
        current && current.sessionId === pollSessionId && isPendingOAuthPhase(current.phase),
      );
    };

    const scheduleNext = () => {
      if (!isStillCurrent()) return;
      timerId = window.setTimeout(() => {
        timerId = null;
        void runPollOnce();
      }, 1000);
    };

    const runPollOnce = async () => {
      if (!isStillCurrent()) return;
      const nextController = new AbortController();
      controller = nextController;
      try {
        const res = await channelsApi<{ readonly session: OAuthLoginSessionView }>(
          `oauth/status?sessionId=${encodeURIComponent(pollSessionId)}`,
          { signal: nextController.signal },
        );
        if (controller === nextController) controller = null;
        if (
          nextController.signal.aborted ||
          !isStillCurrent() ||
          res.session.sessionId !== pollSessionId
        ) {
          return;
        }
        activeSessionRef.current = res.session;
        setSession(res.session);
        if (res.session.phase === "succeeded") {
          notifySucceeded(res.session);
          return;
        }
        if (res.session.phase === "failed") {
          setError(res.session.error ?? "OAuth 订阅登录失败，请重试。");
          return;
        }
        if (res.session.phase === "cancelled") {
          return;
        }
        scheduleNext();
      } catch {
        if (controller === nextController) controller = null;
        if (!nextController.signal.aborted && isStillCurrent()) {
          scheduleNext();
        }
      }
    };

    scheduleNext();

    return () => {
      stop();
      if (stopPollRef.current === stop) {
        stopPollRef.current = null;
      }
    };
  }, [notifySucceeded, pollSessionId]);

  const prepare = useCallback(
    (nextProvider: OAuthProviderId, channel?: RedactedChannelView) => {
      const previous = resetSession();
      void cancelPendingOAuthSession(previous);
      setProvider(nextProvider);
      setTargetChannelId(channel?.id);
      setEnterpriseUrl(channel?.enterpriseUrl ?? "");
      setCodexMethod("browser");
    },
    [resetSession],
  );

  const clearLocal = useCallback(() => {
    const previous = resetSession();
    void cancelPendingOAuthSession(previous);
  }, [resetSession]);

  const startSession = useCallback(async () => {
    if (startingRef.current) return;
    if (activeSessionRef.current && !isPendingOAuthPhase(activeSessionRef.current.phase)) {
      epochRef.current += 1;
      activeSessionRef.current = null;
      setSession(null);
      setManualInput("");
      setCopiedCode(false);
    }
    const epoch = epochRef.current;
    startingRef.current = true;
    setStarting(true);
    setError(null);
    try {
      const res = await channelsApi<{ readonly session: OAuthLoginSessionView }>("oauth/start", {
        method: "POST",
        body: {
          provider,
          ...(targetChannelId ? { channelId: targetChannelId } : {}),
          ...(provider === "openai-codex" ? { method: codexMethod } : {}),
          ...(provider === "github-copilot" && enterpriseUrl.trim()
            ? { enterpriseUrl: enterpriseUrl.trim() }
            : {}),
        },
      });
      if (!mountedRef.current || epochRef.current !== epoch) {
        void cancelPendingOAuthSession(res.session);
        return;
      }
      activeSessionRef.current = res.session;
      setSession(res.session);
      if (res.session.phase === "succeeded") {
        notifySucceeded(res.session);
      } else if (res.session.phase === "failed") {
        setError(res.session.error ?? "OAuth 订阅登录失败，请重试。");
      } else if (res.session.authUrl && isPendingOAuthPhase(res.session.phase)) {
        void openExternalUrl(res.session.authUrl);
      }
    } catch (cause) {
      if (mountedRef.current && epochRef.current === epoch) {
        setError(cause instanceof Error ? cause.message : "启动 OAuth 订阅登录失败");
      }
    } finally {
      if (epochRef.current === epoch) {
        startingRef.current = false;
        if (mountedRef.current) {
          setStarting(false);
        }
      }
    }
  }, [codexMethod, enterpriseUrl, notifySucceeded, provider, targetChannelId]);

  const submitManualCallback = useCallback(async () => {
    const current = activeSessionRef.current;
    if (!current || !isPendingOAuthPhase(current.phase) || !manualInput.trim()) return;
    const epoch = epochRef.current;
    const targetSessionId = current.sessionId;
    setError(null);
    try {
      await channelsApi("oauth/submit-callback", {
        method: "POST",
        body: { sessionId: targetSessionId, input: manualInput.trim() },
      });
      if (
        mountedRef.current &&
        epochRef.current === epoch &&
        activeSessionRef.current?.sessionId === targetSessionId
      ) {
        setManualInput("");
      }
    } catch (cause) {
      if (
        mountedRef.current &&
        epochRef.current === epoch &&
        activeSessionRef.current?.sessionId === targetSessionId
      ) {
        setError(cause instanceof Error ? cause.message : "提交手动回调失败");
      }
    }
  }, [manualInput]);

  const cancelSession = useCallback(async () => {
    const previous = resetSession();
    await cancelPendingOAuthSession(previous);
  }, [resetSession]);

  const copyUserCode = useCallback((code: string) => {
    void navigator.clipboard?.writeText(code).catch(() => undefined);
    setCopiedCode(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopiedCode(false);
    }, 1800);
  }, []);

  return {
    provider,
    targetChannelId,
    codexMethod,
    enterpriseUrl,
    session,
    manualInput,
    starting,
    error,
    copiedCode,
    setCodexMethod,
    setEnterpriseUrl,
    setManualInput,
    prepare,
    startSession,
    submitManualCallback,
    cancelSession,
    clearLocal,
    copyUserCode,
  };
}

export interface XtworkOAuthLoginPanelProps {
  readonly controller: OAuthLoginController;
  readonly succeededStatus?:
    | {
        readonly phase: "syncing" | "error";
        readonly message: string;
      }
    | undefined;
}

export function XtworkOAuthLoginPanel({
  controller,
  succeededStatus,
}: XtworkOAuthLoginPanelProps) {
  const {
    provider,
    codexMethod,
    enterpriseUrl,
    session,
    manualInput,
    starting,
    error,
    copiedCode,
    setCodexMethod,
    setEnterpriseUrl,
    setManualInput,
    startSession,
    submitManualCallback,
    copyUserCode,
  } = controller;

  return (
    <div className="space-y-4">
      {!session ? (
        <>
          {provider === "openai-codex" ? (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={codexMethod === "browser" ? "default" : "outline"}
                onClick={() => setCodexMethod("browser")}
              >
                浏览器登录（推荐）
              </Button>
              <Button
                type="button"
                size="sm"
                variant={codexMethod === "device_code" ? "default" : "outline"}
                onClick={() => setCodexMethod("device_code")}
              >
                设备码登录
              </Button>
            </div>
          ) : null}

          {provider === "github-copilot" ? (
            <label className="block space-y-1.5 text-xs">
              <span className="font-medium text-foreground">
                GitHub Enterprise 域名（个人账号请留空）
              </span>
              <Input
                aria-label="GitHub Enterprise 域名"
                value={enterpriseUrl}
                onChange={(e) => setEnterpriseUrl(e.target.value)}
                placeholder="例如：github.mycompany.com"
              />
            </label>
          ) : null}

          <Button
            type="button"
            aria-busy={starting}
            disabled={starting}
            onClick={() => void startSession()}
          >
            {starting ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <ModelProviderIcon provider={provider} className="size-4" />
            )}
            开始授权登录
          </Button>
        </>
      ) : session.phase === "succeeded" ? (
        succeededStatus?.phase === "syncing" ? (
          <div
            role="status"
            data-testid="onboarding-oauth-syncing"
            className="flex items-center gap-2 rounded-xl border border-border/70 bg-muted/40 p-4 text-xs text-muted-foreground"
          >
            <Loader2Icon className="size-4 shrink-0 motion-safe:animate-spin" aria-hidden="true" />
            <span className="min-w-0 flex-1 wrap-anywhere">{succeededStatus.message}</span>
          </div>
        ) : succeededStatus?.phase === "error" ? (
          <div
            role="alert"
            data-testid="onboarding-oauth-sync-error"
            className="flex items-start gap-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-xs text-destructive-foreground"
          >
            <AlertCircleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 flex-1 wrap-anywhere">{succeededStatus.message}</span>
          </div>
        ) : (
          <div
            role="status"
            data-testid="oauth-login-succeeded"
            className="rounded-xl border border-success/40 bg-success/10 p-4 text-xs text-success-foreground"
          >
            <p className="font-semibold">订阅登录成功！</p>
            <p className="mt-1 wrap-anywhere">
              账号：{session.accountLabel ?? "已认证"}
              {session.availableModelCount !== undefined
                ? ` · 已同步 ${session.availableModelCount} 个可用模型`
                : ""}
            </p>
          </div>
        )
      ) : session.phase === "failed" || session.phase === "cancelled" ? (
        <div className="space-y-3">
          {session.phase === "cancelled" ? (
            <p className="text-xs text-muted-foreground">本次授权已取消，可重新发起订阅登录。</p>
          ) : null}
          <Button
            type="button"
            aria-busy={starting}
            disabled={starting}
            onClick={() => void startSession()}
          >
            {starting ? (
              <Loader2Icon className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            ) : (
              <ModelProviderIcon provider={provider} className="size-4" />
            )}
            重新授权登录
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          {session.userCode && session.verificationUri ? (
            <div
              data-testid="oauth-device-code-panel"
              className="rounded-xl border border-border/70 bg-muted/40 p-4 text-center"
            >
              <p className="text-xs text-muted-foreground">
                请打开下方验证页面，并输入一次性设备验证码：
              </p>
              <div className="my-3 flex flex-wrap items-center justify-center gap-2">
                <code
                  data-testid="oauth-user-code"
                  className="rounded-lg bg-background px-4 py-2 font-mono text-xl font-bold tracking-widest"
                >
                  {session.userCode}
                </code>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => copyUserCode(session.userCode!)}
                >
                  <CopyIcon className="size-3.5" aria-hidden="true" />
                  {copiedCode ? "已复制" : "复制"}
                </Button>
              </div>
              <div className="my-3 flex justify-center">
                <QRCodeSvg
                  value={session.verificationUri}
                  size={140}
                  className="rounded-lg bg-white p-2"
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => void openExternalUrl(session.verificationUri!)}
              >
                <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
                打开验证页面
              </Button>
            </div>
          ) : null}

          {session.authUrl && session.manualCallbackSupported ? (
            <div className="space-y-2 rounded-xl border border-border/70 bg-muted/40 p-4 text-xs">
              <p className="font-medium text-foreground">
                已打开浏览器授权页，完成后会自动回跳。
              </p>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void openExternalUrl(session.authUrl!)}
              >
                <ExternalLinkIcon className="size-3" aria-hidden="true" />
                重新打开授权页
              </Button>
              <div className="pt-2">
                <p className="mb-1.5 text-muted-foreground">
                  若本地 1455 回调端口被占用，请粘贴浏览器重定向后的完整回调 URL 或授权码：
                </p>
                <div className="flex gap-2">
                  <Input
                    aria-label="手动回调 URL 或授权码"
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                    placeholder="http://localhost:1455/auth/callback?code=..."
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void submitManualCallback()}
                  >
                    提交
                  </Button>
                </div>
              </div>
            </div>
          ) : null}

          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
            <span>
              {session.phase === "exchanging"
                ? "正在交换并加密保存订阅凭据..."
                : "等待授权确认中..."}
            </span>
          </div>
        </div>
      )}

      {error ? (
        <div
          role="alert"
          className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground wrap-anywhere"
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}
