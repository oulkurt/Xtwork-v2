import type { ServerProviderModel } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ScanLineIcon, ShieldCheckIcon, XIcon } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useLeaderDirectory } from "../leader/leaderDirectoryStore";
import { useNavigatorLang } from "../leader/leaderTypes";
import { NavigatorBotAvatar } from "../leader/NavigatorBotAvatar";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { toastManager } from "../ui/toast";
import {
  cancelCompanyLogin,
  loadModelChannels,
  openExternalUrl,
  resolveCompanySyncOutcome,
  revealDesktopWindow,
  startCompanyLogin,
  syncCompanyModels,
} from "../xtwork/modelChannelsApi";
import { emitModelChannelsChanged } from "../xtwork/modelChannelsStore";
import { ComposerControl } from "./ComposerControl";
import { companyChannel, firstCompanyModel, hasCompanyAccess } from "./companyBadge";
import { attachBadgeMotion } from "./companyBadgeMotion";
import "./composerFloatLayer.css";
import "./companyBadge.css";

function BadgePortrait({
  threadId,
  size,
  avatar,
}: {
  threadId: string | undefined;
  size: number;
  avatar?: string | undefined;
}) {
  const { leaderByPinnedThreadId, leaders, primaryLeaderId } = useLeaderDirectory();
  const leader = leaderByPinnedThreadId.get(threadId ?? "") ??
    leaders.find((item) => item.id === primaryLeaderId);
  return <NavigatorBotAvatar avatar={avatar ?? leader?.avatar} leaderId={leader?.id} size={size} still />;
}

export function CompanyBadgeControl(props: {
  threadId: string | undefined;
  connect: boolean;
  open: boolean;
  onOpen: () => void;
}) {
  const en = useNavigatorLang() === "en";
  const navigate = useNavigate();
  if (props.connect) {
    return (
      <ComposerControl
        type="button"
        data-company-connect=""
        data-company-badge=""
        onClick={() => void navigate({ to: "/settings/channels" })}
      >
        <ScanLineIcon />
        {en ? "Connect a model" : "连接模型"}
      </ComposerControl>
    );
  }
  const label = en ? "View company badge" : "查看小瞳工牌";
  return (
    <button
      type="button"
      className="xt-badge-mini"
      data-company-badge=""
      aria-expanded={props.open}
      aria-label={label}
      title={label}
      onClick={props.onOpen}
    >
      <span aria-hidden="true"><BadgePortrait threadId={props.threadId} size={12} /></span>
    </button>
  );
}

function Strap({ id }: { id: string }) {
  return (
    <g>
      <defs><path id={id} /></defs>
      <use href={"#" + id} strokeWidth="11.5" stroke="#60121c" />
      <use href={"#" + id} strokeWidth="10" stroke="#d77172" />
      <use href={"#" + id} strokeWidth="9" stroke="currentColor" />
      <use href={"#" + id} strokeWidth="8" stroke="#ffd6bd99" strokeDasharray="2 2.8" strokeLinecap="butt" />
      <use href={"#" + id} strokeWidth="6.8" stroke="currentColor" />
      <use href={"#" + id} strokeWidth="10" stroke="#ffebd726" strokeDasharray=".5 1.2" strokeLinecap="butt" />
      <use href={"#" + id} strokeWidth="24" stroke="transparent" data-strap="" />
    </g>
  );
}

function BadgeCard(props: {
  label: string;
  threadId: string | undefined;
  avatar?: string | undefined;
  chiefName?: string | undefined;
  disabled: boolean;
  standalone?: boolean | undefined;
  canDrop?: boolean | undefined;
  onSensingChange?: ((sensing: boolean) => void) | undefined;
  onVerify: () => void;
}) {
  const card = useRef<HTMLButtonElement>(null);
  const id = useId();
  const en = useNavigatorLang() === "en";
  const verify = useStableCallback(props.onVerify);
  const onSensingChange = useStableCallback((sensing: boolean) => {
    props.onSensingChange?.(sensing);
  });
  const draggable = !props.disabled && props.canDrop !== false;
  useLayoutEffect(() => {
    if (card.current) {
      return attachBadgeMotion(card.current, verify, {
        standalone: props.standalone,
        draggable,
        onSensingChange,
      });
    }
  }, [verify, props.standalone, draggable, onSensingChange]);
  return (
    <div className="xt-badge-pocket">
      <button
        type="button"
        ref={card}
        draggable={false}
        aria-label={props.label}
        className="xt-badge-card"
        data-draggable={draggable ? "true" : "false"}
        aria-disabled={props.disabled}
        onClick={props.onVerify}
      >
        <svg className="xt-badge-strap" viewBox="-100 -80 200 200" aria-hidden="true">
          <Strap id={id + "back"} />
          <Strap id={id + "front"} />
        </svg>
        <span className="xt-badge-sleeve" aria-hidden="true">
          <span className="xt-badge-stock">
            <span className="xt-badge-ink">XTWork!</span>
            <BadgePortrait threadId={props.threadId} size={44} avatar={props.avatar} />
            <span className="xt-badge-foil">
              <svg viewBox="0 0 20 20" fill="currentColor">
                <path d="M11 3a7 7 0 1 0 6 9 7 7 0 0 1-6-9ZM15 3l.8 2.3L18 6l-2.2.7L15 9l-.8-2.3L12 6l2.2-.7Z" />
              </svg>
            </span>
            <b>{props.chiefName?.trim() || "小瞳"}</b>
            <span className="xt-badge-caption">{en ? "Team models" : "公司模型"}</span>
            <span className="xt-badge-bars">XTWork</span>
          </span>
          <span className="xt-badge-slot" />
        </span>
        <span className="xt-badge-clip" aria-hidden="true" />
      </button>
    </div>
  );
}

export function XtworkCompanyBadge(props: {
  catalog?: ReadonlyArray<ServerProviderModel> | undefined;
  threadId?: string | undefined;
  modelName?: string | undefined;
  canSelect?: boolean | undefined;
  standalone?: boolean | undefined;
  avatar?: string | undefined;
  chiefName?: string | undefined;
  onSelect?: ((slug: string) => void) | undefined;
  onSynced?: ((state: ModelChannelsStateView) => void) | undefined;
  onCompleted?: (() => void) | undefined;
  onClose: () => void;
}) {
  const en = useNavigatorLang() === "en";
  const navigate = useNavigate();
  const tray = useRef<HTMLDivElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const request = useRef<AbortController | null>(null);
  const ownedLogin = useRef<number | undefined>(undefined);
  const verifyInFlight = useRef(false);
  const completed = useRef(false);
  const [state, setState] = useState<ModelChannelsStateView>();
  const [error, setError] = useState<{ message: string; revision?: number }>();
  const [ownsLogin, setOwnsLogin] = useState(false);
  const [busy, setBusy] = useState(true);
  const [success, setSuccess] = useState(false);
  const [dropSensing, setDropSensing] = useState(false);
  const [compactLevel, setCompactLevel] = useState<"sm" | "xs" | undefined>(undefined);
  const phase = state?.companyAuth.phase;
  const waiting = phase === "waiting" || phase === "connecting";
  const signedIn = phase === "signed-in";
  const team = state && companyChannel(state);
  const titleId = useId();

  const close = useStableCallback((options?: { readonly restoreFocus?: boolean }) => {
    if (
      !props.standalone &&
      options?.restoreFocus !== false &&
      (tray.current?.contains(document.activeElement) || document.activeElement === document.body)
    ) {
      const editor = tray.current
        ?.closest("form")
        ?.querySelector<HTMLElement>('[data-testid="composer-editor"]');
      const opener = openerRef.current;
      const canFocusOpener =
        !completed.current &&
        opener !== null &&
        opener.isConnected &&
        !opener.hasAttribute("disabled") &&
        opener.getAttribute("aria-disabled") !== "true";
      (canFocusOpener ? opener : editor)?.focus({ preventScroll: true });
    }
    if (completed.current) props.onCompleted?.();
    props.onClose();
  });

  const cancelOwnedLogin = () => {
    const revision = ownedLogin.current;
    ownedLogin.current = undefined;
    if (revision !== undefined) return cancelCompanyLogin(revision);
  };

  const complete = useStableCallback((next: ModelChannelsStateView, startedEmpty: boolean) => {
    completed.current = true;
    emitModelChannelsChanged();
    const slug = firstCompanyModel(next, startedEmpty, props.canSelect === true);
    if (slug) props.onSelect?.(slug);
    revealDesktopWindow();
    if (!props.standalone) {
      toastManager.add({
        type: "success",
        title: slug
          ? en ? "Company model connected" : "已连接公司模型"
          : en ? "Company models verified" : "公司模型验证通过",
        description: slug
          ? en ? "You can change models before sending." : "发送前仍可切换模型。"
          : en ? "Your conversation and draft are unchanged." : "已保留当前对话和草稿，可在模型列表中选择。",
      });
    }
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) close();
    else setSuccess(true);
  });

  const update = useStableCallback(async (action: "load" | "verify" | "cancel") => {
    verifyInFlight.current = action === "verify";
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setBusy(true);
    setDropSensing(false);
    if (action !== "load") setError(undefined);
    if (action === "verify") primary.current?.focus({ preventScroll: true });
    const verifying = action === "verify";
    const startedEmpty = verifying && !signedIn && state?.zeroChannelState === true && props.canSelect === true;
    try {
      let next: ModelChannelsStateView;
      let syncOutcome: { readonly ok: boolean; readonly error: string | null } | null = null;
      if (action === "cancel") {
        await cancelOwnedLogin();
        if (signal.aborted) return;
        setOwnsLogin(false);
        next = await loadModelChannels(signal);
      } else if (verifying && signedIn) {
        const syncRes = await syncCompanyModels(signal);
        syncOutcome = resolveCompanySyncOutcome(syncRes);
        next = syncRes.state;
      } else {
        if (verifying) {
          const login = await startCompanyLogin();
          if (login.authUrl) {
            if (signal.aborted) {
              await cancelCompanyLogin(login.state.revision);
              return;
            }
            ownedLogin.current = login.state.revision;
            const opened = await openExternalUrl(login.authUrl);
            if (signal.aborted) return;
            if (opened) {
              setOwnsLogin(true);
            } else {
              const cancelled = await cancelOwnedLogin();
              if (signal.aborted) return;
              if (cancelled?.companyAuth.phase === "signed-out") {
                setError({
                  message: en ? "Couldn’t open your browser. Try again." : "无法打开浏览器，请重试。",
                  revision: cancelled.companyAuth.revision,
                });
                setBusy(false);
                return;
              }
            }
          }
        }
        next = await loadModelChannels(signal);
      }
      while (!signal.aborted) {
        if (!hasCompanyAccess(next)) {
          ownedLogin.current = undefined;
          setOwnsLogin(false);
          setBusy(false);
          emitModelChannelsChanged();
          if (syncOutcome && !syncOutcome.ok && syncOutcome.error) {
            toastManager.add({
              type: "error",
              title: en ? "Company model sync failed" : "公司模型同步失败",
              description: syncOutcome.error,
            });
          }
          close();
          return;
        }
        setState(next);
        setBusy(false);
        const auth = next.companyAuth;
        const failedSyncMessage = syncOutcome && !syncOutcome.ok ? syncOutcome.error : null;
        setError((current) =>
          failedSyncMessage
            ? { message: failedSyncMessage, revision: auth.revision }
            : current?.revision === auth.revision
              ? current
              : undefined,
        );
        if (auth.phase !== "waiting" && auth.phase !== "connecting") {
          if (verifying) {
            emitModelChannelsChanged();
            props.onSynced?.(next);
          }
          if (
            verifying &&
            (!syncOutcome || syncOutcome.ok) &&
            (signedIn || ownedLogin.current !== undefined || auth.phase === "signed-in") &&
            !auth.error &&
            companyChannel(next)
          ) {
            complete(next, startedEmpty);
          }
          ownedLogin.current = undefined;
          setOwnsLogin(false);
          return;
        }
        await new Promise<void>((resolve) => {
          const finish = () => {
            window.clearTimeout(timer);
            signal.removeEventListener("abort", finish);
            resolve();
          };
          const timer = window.setTimeout(finish, 1200);
          signal.addEventListener("abort", finish, { once: true });
        });
        if (signal.aborted) return;
        next = await loadModelChannels(signal);
      }
    } catch (cause) {
      if (signal.aborted) return;
      if (cause instanceof Error && cause.cause === "COMPANY_ACCESS_REQUIRED") {
        ownedLogin.current = undefined;
        setOwnsLogin(false);
        setBusy(false);
        emitModelChannelsChanged();
        close();
        return;
      }
      setBusy(false);
      setError({
        message: cause instanceof Error ? cause.message : en ? "Verification failed." : "验证失败，请重试。",
      });
    } finally {
      if (verifying && request.current === controller) {
        verifyInFlight.current = false;
      }
    }
  });

  const refreshDetails = useStableCallback(() => {
    if (!request.current || (!busy && !waiting && !success)) void update("load");
  });
  useLayoutEffect(refreshDetails, [refreshDetails, props.catalog]);

  useLayoutEffect(() => {
    if (!props.standalone) {
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      openerRef.current =
        active && active !== document.body && !tray.current?.contains(active) ? active : null;
    }
    primary.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (props.standalone) return;
      if (event.key !== "Escape" || event.isComposing || event.keyCode === 229) return;
      if (event.target instanceof Node && event.target !== document.body &&
          !tray.current?.closest("form")?.contains(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (props.standalone || !event.isPrimary || event.button > 0) return;
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (tray.current?.contains(target)) return;
      if (target instanceof Element && target.closest(".xt-badge-mini")) return;
      close({ restoreFocus: false });
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      verifyInFlight.current = false;
      request.current?.abort();
      request.current = null;
      void cancelOwnedLogin()?.catch((cause) => {
        toastManager.add({ type: "error", title: cause.message });
      });
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [close, props.standalone]);
  useLayoutEffect(() => {
    if (props.standalone) return;
    const form = tray.current?.closest("form");
    if (!form) return;
    const measureSpace = () => {
      const container =
        form.closest<HTMLElement>("[data-chat-canvas]") ??
        form.closest<HTMLElement>('[data-workspace-area="conversation"]');
      const topBound = container ? container.getBoundingClientRect().top : 0;
      const available = form.getBoundingClientRect().top - topBound - 16;
      const next = available < 186 ? "xs" : available < 228 ? "sm" : undefined;
      setCompactLevel((prev) => (prev === next ? prev : next));
    };
    measureSpace();
    window.addEventListener("resize", measureSpace);
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measureSpace) : null;
    observer?.observe(form);
    return () => {
      window.removeEventListener("resize", measureSpace);
      observer?.disconnect();
    };
  }, [props.standalone]);
  useLayoutEffect(() => {
    if (success && !tray.current?.getAnimations().length) close();
  }, [success, close]);
  const failure = busy || waiting ? undefined : (error?.message ?? state?.companyAuth.error);
  const syncingSignedIn = busy && signedIn;
  const disabled = busy || success || waiting;
  const canDropVerify = Boolean(
    props.standalone && !disabled && state && hasCompanyAccess(state) && !signedIn,
  );
  const sensingDrop = canDropVerify && dropSensing;
  const verify = () => {
    if (disabled || verifyInFlight.current) return;
    void update(state ? "verify" : "load");
  };
  const retry = signedIn ? (en ? "Sync again" : "重新同步") : (en ? "Try again" : "重试");
  const action = waiting ? ownsLogin ? en ? "Cancel" : "取消验证" : en ? "Close" : "收起"
    : syncingSignedIn ? en ? "Please wait…" : "请稍候…"
    : failure ? retry
    : signedIn ? en ? "Sync again" : "重新同步"
    : en ? "Verify with WeCom" : "用企业微信验证";
  const dropReleaseLabel = en ? "Release to verify" : "松开验证";
  const target = props.modelName || (en ? "Connect a model" : "连接模型");
  const heading = syncingSignedIn ? en ? "Syncing company models" : "正在同步公司模型"
    : failure
      ? signedIn
        ? en ? "Verified, model sync failed" : "已验证，模型同步失败"
        : en ? "Verification incomplete" : "验证未通过"
    : waiting ? en ? "Verify with WeCom" : "企业微信验证"
    : signedIn ? en ? "Xiaotong’s badge" : "小瞳的工牌"
    : props.standalone ? en ? "WeCom company badge" : "刷企业微信工牌领模型"
    : en ? "Drag to “" + target + "”" : "拖到「" + target + "」上刷一下";
  const detail = failure ?? (waiting || syncingSignedIn
    ? phase === "waiting" ? en ? "Scan the QR code in your browser." : "请在浏览器中用企业微信扫码，完成后会自动返回。"
      : syncingSignedIn ? en ? "Your available model list will update automatically." : "完成后会自动更新可用模型列表，草稿不变。"
      : en ? "Checking model access…" : "正在核验公司模型权限…"
    : signedIn
      ? team ? en ? "Connected to company models. Manage your account in Settings." : "已连接公司模型。可以在模型渠道中管理或退出登录。"
        : en ? "Verified with WeCom, but no company models are enabled yet." : "已验证企业微信，但暂无可用公司模型，可点「重新同步」或前往模型渠道查看。"
      : props.standalone ? en ? "Drag the badge to the button, or click to verify." : "把工牌拖到按钮上，或直接点击验证。"
      : props.canSelect ? en ? "Or click the badge. This empty chat will use a company model after verification." : "也可以直接点卡身。验证通过后，这段空白对话将用公司模型。"
        : en ? "Or click the badge. Your model and draft will stay as they are." : "也可以直接点卡身。验证后保留当前模型和草稿，由你选择是否切换。");
  const badgeCardLabel = props.standalone
    ? signedIn
      ? en ? "WeCom company badge, click to sync company models" : "企业微信工牌，点击同步公司模型"
      : canDropVerify
        ? en ? "WeCom company badge, drag to the verify button or click to verify" : "企业微信工牌，拖到验证按钮或点击用企业微信验证"
        : en ? "WeCom company badge, click to verify with WeCom" : "企业微信工牌，点击用企业微信验证"
    : en ? "Drag the badge or strap to the model, or click to verify" : "拎挂绳或卡身拖到模型处，也可点卡身验证";
  return (
    <div
      className={props.standalone ? "xt-badge-dock xt-badge-dock-standalone" : "xt-badge-dock"}
    >
      <div
        ref={tray}
        role={props.standalone ? "region" : "dialog"}
        aria-labelledby={titleId}
        className="xt-badge-tray"
        data-company-badge=""
        data-compact={props.standalone ? undefined : compactLevel}
        data-standalone-droppable={canDropVerify ? "true" : undefined}
        data-success={success || undefined}
        onAnimationEnd={(event) => {
          if (event.animationName === "xt-badge-close") close();
        }}
      >
        <BadgeCard
          label={badgeCardLabel}
          threadId={props.threadId}
          avatar={props.avatar}
          chiefName={props.chiefName}
          disabled={disabled}
          standalone={props.standalone}
          canDrop={props.standalone ? canDropVerify : !disabled}
          onSensingChange={props.standalone ? setDropSensing : undefined}
          onVerify={verify}
        />
        <div className="xt-badge-copy">
          <div className="xt-badge-kicker">
            {signedIn || waiting ? <ShieldCheckIcon /> : <ScanLineIcon />}
            {signedIn || waiting ? (en ? "Company models" : "公司模型") : (en ? "Badge invitation" : "收到一张工牌")}
          </div>
          <h3 id={titleId}>{heading}</h3>
          <p role="status">{detail}</p>
          <div className="xt-badge-actions">
            <button
              ref={primary}
              type="button"
              className={canDropVerify ? "xt-badge-drop-btn" : undefined}
              data-badge-drop-target={canDropVerify ? "" : undefined}
              aria-disabled={busy || success}
              onClick={() => {
                if (busy || success) return;
                if (waiting && !ownsLogin) close();
                else if (waiting) void update("cancel");
                else verify();
              }}
            >
              {canDropVerify ? (
                <>
                  <span className="xt-badge-drop-sizer" aria-hidden="true">{action}</span>
                  <span className="xt-badge-drop-sizer" aria-hidden="true">{dropReleaseLabel}</span>
                  <span className="xt-badge-drop-label">{sensingDrop ? dropReleaseLabel : action}</span>
                </>
              ) : (
                action
              )}
            </button>
            {!props.standalone && (signedIn || failure) ? (
              <button type="button" onClick={() => void navigate({ to: "/settings/channels" })}>
                {en ? "Manage" : "管理"}
              </button>
            ) : waiting && state?.companyAuth.authUrl ? (
              <button type="button" onClick={() => openExternalUrl(state.companyAuth.authUrl!)}>
                {en ? "Reopen" : "重新打开"}
              </button>
            ) : !waiting && !props.standalone ? (
              <button type="button" onClick={() => close()}>{en ? "Later" : "稍后"}</button>
            ) : null}
          </div>
        </div>
        {!props.standalone ? (
          <button className="xt-badge-close" type="button" aria-label={en ? "Close badge" : "收起工牌"} onClick={() => close()}>
            <XIcon />
          </button>
        ) : null}
      </div>
    </div>
  );
}
