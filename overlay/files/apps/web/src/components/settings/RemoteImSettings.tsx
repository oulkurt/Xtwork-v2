import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowLeftIcon,
  CheckCircle2Icon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  Loader2Icon,
  QrCodeIcon,
  RotateCcwIcon,
} from "lucide-react";
import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { emitNavigatorsChanged, useNavigatorLang } from "../leader/leaderTypes";
import "../xtwork/xtworkMotion.css";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { QRCodeSvg } from "../ui/qr-code";
import { RemoteImHoloCard } from "./RemoteImHoloCard";
import { RemoteImPlatformIcon } from "./RemoteImPlatformIcon";
import {
  formatOnboardingFailure,
  REMOTE_IM_CHANNEL_ORDER,
  REMOTE_IM_CHANNELS,
  REMOTE_IM_STATE_LABELS,
  type RemoteImChannel,
} from "./remoteImThemes";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";

type Channel = RemoteImChannel;
type CardFaceMode = "qr" | "manual";

type Connection = {
  id?: string;
  connectionId?: string;
  platform: Channel;
  lifecycleState?: string;
  paused?: boolean;
  state?: string;
  stateDetail?: string;
  status?: string;
  botName?: string;
  name?: string;
  message?: string;
  claimCode?: string | null;
  claimExpiresAt?: number | null;
  leaderId?: string;
  desiredLeaderId?: string;
  leaderPaused?: boolean;
  syncPending?: boolean;
};

type NavigatorOption = {
  readonly id: string;
  readonly name: string;
};

type Access = {
  id?: string;
  requestId?: string;
  state?: string;
  status?: string;
  name?: string;
  chatName?: string;
  senderName?: string;
  contactId?: string | null;
  chatId?: string | null;
  platformMsgId?: string | null;
  chat?: { kind?: string | null; name?: string | null; parentId?: string | null };
};

type Approval = {
  id: string;
  turnId: string;
  threadId?: string;
  toolName: string;
  details: string;
  replyAudience: "local_only" | "owner_dm" | "group";
  snapshotHash?: string;
  targetScope?: string;
  targetChatId?: string;
  targetChatName?: string;
  contentSnapshot?: string;
  contentPreview?: string;
};
type Event = { sequence: number; event: string; payload: Record<string, unknown> };

export type Onboarding = {
  platform: Channel;
  id?: string | undefined;
  connectionId?: string | undefined;
  state: string;
  qr?: string | undefined;
  claim?: string | undefined;
  desktopLink?: string | undefined;
  message?: string | undefined;
  errorCode?: string | undefined;
};

const TERMINAL_ONBOARDING_STATES = new Set(["connected", "complete", "success", "succeeded"]);
const NON_CANCELLABLE_STATES = new Set([...TERMINAL_ONBOARDING_STATES, "pairing", "failed"]);
const CODE_STATES = new Set(["awaiting_code", "needs_code", "code", "pin", "verify"]);

function collection<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value;
  if (value && typeof value === "object") {
    const items = (value as Record<string, unknown>)[key];
    if (Array.isArray(items)) return items;
  }
  return [];
}

function tokenValue(source: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function accessTarget(item: Access): { targetKind: "contact" | "chat"; targetId: string } | undefined {
  const isDm = item.chat?.kind !== undefined ? item.chat.kind === "dm" : Boolean(item.contactId);
  const targetKind = isDm ? "contact" : "chat";
  const targetId = targetKind === "contact" ? item.contactId : (item.chat?.parentId ?? item.chatId);
  return targetId ? { targetKind, targetId } : undefined;
}

export function applyOnboardingEvent(
  current: Onboarding,
  payload: Record<string, unknown>,
  options: { readonly allowBind?: boolean } = {},
): Onboarding {
  const onboardingId = tokenValue(payload, "onboardingId", "sessionId", "id");
  const platform = tokenValue(payload, "platform", "channel");
  if (platform && platform !== current.platform) return current;
  if (onboardingId) {
    if (current.id && current.id !== onboardingId) return current;
    if (!current.id && !options.allowBind) return current;
  }
  const event =
    payload.event && typeof payload.event === "object" && !Array.isArray(payload.event)
      ? (payload.event as Record<string, unknown>)
      : payload;
  const kind = tokenValue(event, "kind", "type");
  const lifecycle = tokenValue(event, "lifecycleState");
  const state =
    lifecycle === "pairing"
      ? "pairing"
      : kind === "succeeded"
        ? "succeeded"
        : (tokenValue(event, "lifecycleState", "state", "status", "type", "kind") ?? current.state);
  const qr = tokenValue(event, "qrContent", "qr", "qrUrl", "url", "qrCode", "qrcode");
  const desktopLink = tokenValue(event, "desktopLink", "verificationUri");
  const connectionId = tokenValue(event, "connectionId") ?? tokenValue(payload, "connectionId");
  const claim = tokenValue(event, "claimCode", "pairingCode", ...(state === "pairing" ? ["code"] : []));
  const errorCode = state === "failed" ? tokenValue(event, "code") : undefined;
  const rawMessage = tokenValue(event, "message", "error", "detail");
  const message =
    rawMessage ?? (state === "failed" ? formatOnboardingFailure(errorCode, undefined) : undefined);

  return {
    ...current,
    id: current.id ?? (options.allowBind ? onboardingId : undefined),
    connectionId: connectionId ?? current.connectionId,
    state,
    qr: qr ?? current.qr,
    claim: claim && /^\d{6}$/u.test(claim) ? claim : current.claim,
    desktopLink: desktopLink ?? current.desktopLink,
    message:
      message ?? (state === "qr_ready" || TERMINAL_ONBOARDING_STATES.has(state) ? undefined : current.message),
    errorCode: errorCode ?? (state === "failed" ? current.errorCode : undefined),
  };
}

export function resolveChannelStatus(
  platform: Channel,
  connections: readonly Connection[],
  bridgeAvailable = true,
): { label: string; tone: "connected" | "warning" | "error" | "idle" } {
  const matched = connections.filter((item) => item.platform === platform);
  if (!bridgeAvailable) {
    return matched.length > 0
      ? { label: "无法确认在线", tone: "warning" }
      : { label: "暂不可用", tone: "idle" };
  }
  if (matched.length === 0) return { label: "未连接", tone: "idle" };

  const transportOf = (item: Connection) => item.state ?? item.status;
  const isPausedOf = (item: Connection) => item.paused === true || transportOf(item) === "paused";
  const isConnectedOf = (item: Connection) => {
    if (isPausedOf(item) || item.lifecycleState === "pairing") return false;
    const transport = transportOf(item);
    return transport === "connected" || (transport === undefined && item.lifecycleState === "active");
  };

  const connectedCount = matched.filter(isConnectedOf).length;
  if (connectedCount > 0) {
    return {
      label: connectedCount > 1 ? `已连接 · ${connectedCount}` : "已连接",
      tone: "connected",
    };
  }
  if (matched.some((item) => item.lifecycleState === "pairing")) {
    return { label: "等待认领", tone: "warning" };
  }
  if (matched.some((item) => !isPausedOf(item) && transportOf(item) === "error")) {
    return { label: "连接异常", tone: "error" };
  }
  if (matched.some((item) => !isPausedOf(item) && transportOf(item) === "awaiting_approval")) {
    return { label: REMOTE_IM_STATE_LABELS.awaiting_approval ?? "等待审批", tone: "warning" };
  }
  if (matched.every(isPausedOf)) {
    return { label: "已暂停", tone: "idle" };
  }
  const first = matched.find((item) => !isPausedOf(item)) ?? matched[0];
  const stateKey = (first ? transportOf(first) : undefined) ?? first?.lifecycleState ?? "";
  return { label: REMOTE_IM_STATE_LABELS[stateKey] ?? "连接中", tone: "warning" };
}

async function request(path: string, payload?: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) throw new Error("请先连接本机服务。");
  const res = await fetch(`/api/xtwork/im/${path}`, {
    headers: { Authorization: `Bearer ${token}`, ...(payload ? { "Content-Type": "application/json" } : {}) },
    ...(signal ? { signal } : {}),
    ...(payload ? { method: "POST", body: JSON.stringify(payload) } : {}),
  });
  const value = await res.json();
  if (!res.ok) throw new Error(typeof value?.error === "string" ? value.error : "远程连接暂不可用。");
  return value;
}

function StatusPill({
  label,
  tone,
}: {
  readonly label: string;
  readonly tone: "connected" | "warning" | "error" | "idle";
}) {
  const dotColor =
    tone === "connected"
      ? "bg-emerald-500"
      : tone === "warning"
        ? "bg-amber-500"
        : tone === "error"
          ? "bg-rose-500"
          : "bg-muted-foreground/45";
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-border/75 bg-background/80 px-2.5 py-0.5 text-[11px] font-medium text-foreground">
      <span className={`size-1.5 rounded-full ${dotColor}`} aria-hidden="true" />
      {label}
    </span>
  );
}

export function RemoteImSettings() {
  const navLang = useNavigatorLang();
  const isEnNav = navLang === "en";
  const [connections, setConnections] = useState<Connection[]>([]);
  const [navigators, setNavigators] = useState<readonly NavigatorOption[]>([]);
  const [access, setAccess] = useState<Access[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [available, setAvailable] = useState<boolean>();
  const [error, setError] = useState("");
  const [busyByKey, setBusyByKey] = useState<Record<string, number>>({});
  const [disconnectArmedId, setDisconnectArmedId] = useState<string | null>(null);
  const [copiedClaim, setCopiedClaim] = useState(false);
  const [flippedModes, setFlippedModes] = useState<Partial<Record<Channel, CardFaceMode>>>({});
  const [onboardings, setOnboardings] = useState<Partial<Record<Channel, Onboarding>>>({});
  const [cardErrors, setCardErrors] = useState<Partial<Record<Channel, string>>>({});
  const cursor = useRef(0);
  const statusSeqRef = useRef(0);
  const appliedStatusSeqRef = useRef(0);
  const snapshotSeqRef = useRef(0);
  const appliedSnapshotSeqRef = useRef(0);
  const unboundStartsRef = useRef<Partial<Record<Channel, number>>>({});
  const activeActionsRef = useRef(new Set<{ platform?: Channel; key?: string }>());
  const disconnectArmTimerRef = useRef<number | null>(null);
  const startGenRef = useRef<Record<Channel, number>>({ feishu: 0, wecom: 0, wechat: 0 });
  const onboardingsRef = useRef(onboardings);
  useEffect(() => {
    onboardingsRef.current = onboardings;
  }, [onboardings]);

  useEffect(() => {
    return () => {
      if (disconnectArmTimerRef.current !== null) {
        window.clearTimeout(disconnectArmTimerRef.current);
        disconnectArmTimerRef.current = null;
      }
    };
  }, []);

  function decrementBusyKey(key: string) {
    setBusyByKey((current) => {
      const remaining = (current[key] ?? 0) - 1;
      if (remaining <= 0) {
        if (!(key in current)) return current;
        const next = { ...current };
        delete next[key];
        return next;
      }
      return { ...current, [key]: remaining };
    });
  }

  function isBusyKey(...keys: Array<string | undefined>) {
    return keys.some((key) => key !== undefined && (busyByKey[key] ?? 0) > 0);
  }

  function platformBusy(platform: Channel) {
    return (busyByKey[`platform:${platform}`] ?? 0) > 0;
  }

  function armDisconnect(id: string) {
    if (disconnectArmTimerRef.current !== null) {
      window.clearTimeout(disconnectArmTimerRef.current);
    }
    setDisconnectArmedId(id);
    disconnectArmTimerRef.current = window.setTimeout(() => {
      setDisconnectArmedId((current) => (current === id ? null : current));
      disconnectArmTimerRef.current = null;
    }, 3000);
  }

  const hasActiveOnboarding = Object.values(onboardings).some(
    (entry) => entry !== undefined && !NON_CANCELLABLE_STATES.has(entry.state),
  );
  const pollIntervalMs = hasActiveOnboarding ? 1000 : 2000;
  const pollIntervalRef = useRef(pollIntervalMs);
  useEffect(() => {
    pollIntervalRef.current = pollIntervalMs;
  }, [pollIntervalMs]);

  async function refresh(signal?: AbortSignal) {
    const statusSeq = ++statusSeqRef.current;
    try {
      const status = (await request("status", undefined, signal)) as { state?: string; lifecycle?: string };
      if (signal?.aborted) return;
      const statusState = status.state ?? status.lifecycle;
      const online = statusState !== "starting" && statusState !== "unavailable";
      if (!online) {
        if (statusSeq >= appliedStatusSeqRef.current) {
          appliedStatusSeqRef.current = statusSeq;
          setAvailable(false);
        }
        return;
      }
      const snapshotSeq = ++snapshotSeqRef.current;
      const hasUnboundStart = () => Object.keys(unboundStartsRef.current).length > 0;
      const shouldPollEvents = !hasUnboundStart();
      const [items, requests, permissions, notifications, leadersRes] = await Promise.all([
        request("connections", undefined, signal),
        request("access", undefined, signal),
        request("approvals", undefined, signal),
        shouldPollEvents ? request(`onboarding/events?after=${cursor.current}`, undefined, signal) : Promise.resolve(null),
        request("leaders", undefined, signal).catch(() => null),
      ]);
      if (signal?.aborted) return;
      if (snapshotSeq >= appliedSnapshotSeqRef.current && statusSeq >= appliedStatusSeqRef.current) {
        appliedStatusSeqRef.current = statusSeq;
        appliedSnapshotSeqRef.current = snapshotSeq;
        setAvailable(true);
        setConnections(collection(items, "connections"));
        const rawLeaders = collection<{ leader?: { id?: string; name?: string } }>(leadersRes, "leaders");
        setNavigators(
          rawLeaders
            .map((item) => item.leader)
            .filter((leader): leader is { id: string; name: string } => Boolean(leader?.id && leader?.name)),
        );
        const held = collection<Access>(requests, "held");
        setAccess(
          (held.length > 0 ? held : collection<Access>(requests, "requests")).filter(
            (item) => (item.status ?? item.state ?? "held") === "held",
          ),
        );
        setApprovals(collection(permissions, "approvals"));
      }
      const incomingEvents =
        shouldPollEvents && !hasUnboundStart()
          ? collection<Event>(notifications, "events").filter(({ sequence }) => sequence > cursor.current)
          : [];
      if (incomingEvents.length > 0) {
        const onboardingUpdates: Record<string, unknown>[] = [];
        for (const { sequence, event, payload } of incomingEvents) {
          cursor.current = Math.max(sequence, cursor.current);
          if (event === "onboarding.event") onboardingUpdates.push(payload);
        }
        if (onboardingUpdates.length > 0) {
          setOnboardings((current) => {
            let next = current;
            for (const payload of onboardingUpdates) {
              for (const platform of REMOTE_IM_CHANNEL_ORDER) {
                const existing = next[platform];
                if (!existing?.id) continue;
                const updated = applyOnboardingEvent(existing, payload);
                if (updated !== existing) {
                  next = { ...next, [platform]: updated };
                }
              }
            }
            return next;
          });
        }
      }
    } catch (cause) {
      if (!signal?.aborted && statusSeq >= appliedStatusSeqRef.current) {
        appliedStatusSeqRef.current = statusSeq;
        setAvailable(false);
      }
      throw cause;
    }
  }

  const desktop = typeof window !== "undefined" && Boolean(window.desktopBridge);
  useEffect(() => {
    if (!desktop) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        await refresh(controller.signal);
        if (!controller.signal.aborted) setError("");
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(formatXtworkError(cause, { fallback: "远程连接暂不可用。" }));
        }
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(() => void poll(), pollIntervalRef.current);
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [desktop]);

  async function perform(action: () => Promise<unknown>, scopedPlatform?: Channel, key?: string) {
    const busyKey = key ?? (scopedPlatform ? `platform:${scopedPlatform}` : "global");
    const startGen = scopedPlatform ? startGenRef.current[scopedPlatform] : undefined;
    const actionToken: { platform?: Channel; key?: string } = scopedPlatform
      ? { platform: scopedPlatform, key: busyKey }
      : { key: busyKey };
    activeActionsRef.current.add(actionToken);
    setBusyByKey((current) => ({ ...current, [busyKey]: (current[busyKey] ?? 0) + 1 }));
    if (scopedPlatform) {
      setCardErrors((current) => ({ ...current, [scopedPlatform]: "" }));
    } else {
      setError("");
    }
    const cleanupAction = () => {
      if (activeActionsRef.current.delete(actionToken)) {
        decrementBusyKey(busyKey);
      }
    };
    try {
      await action();
      appliedSnapshotSeqRef.current = ++snapshotSeqRef.current;
      if (scopedPlatform && startGen !== startGenRef.current[scopedPlatform]) {
        cleanupAction();
        return;
      }
      await refresh();
    } catch (cause) {
      if (scopedPlatform && startGen !== startGenRef.current[scopedPlatform]) {
        cleanupAction();
        return;
      }
      const message = formatXtworkError(cause);
      if (scopedPlatform) {
        setCardErrors((current) => ({ ...current, [scopedPlatform]: message }));
      } else {
        setError(message);
      }
    }
    cleanupAction();
  }

  function cancelPendingSession(platform: Channel) {
    startGenRef.current[platform] += 1;
    delete unboundStartsRef.current[platform];
    for (const token of activeActionsRef.current) {
      if (token.platform === platform && activeActionsRef.current.delete(token) && token.key) {
        decrementBusyKey(token.key);
      }
    }
    const active = onboardingsRef.current[platform];
    if (active?.id && !NON_CANCELLABLE_STATES.has(active.state)) {
      void request("onboarding/cancel", { sessionId: active.id }).catch(() => undefined);
    }
    setOnboardings((current) => {
      if (!(platform in current)) return current;
      const next = { ...current };
      delete next[platform];
      return next;
    });
    setCardErrors((current) => ({ ...current, [platform]: "" }));
  }

  function startOnboarding(platform: Channel, credentials?: Record<string, string>) {
    const generation = ++startGenRef.current[platform];
    unboundStartsRef.current[platform] = generation;
    const previous = onboardingsRef.current[platform];
    if (previous?.id && !NON_CANCELLABLE_STATES.has(previous.state)) {
      void request("onboarding/cancel", { sessionId: previous.id }).catch(() => undefined);
    }
    setOnboardings((current) => ({ ...current, [platform]: { platform, state: "connecting" } }));
    return perform(async () => {
      let bound = false;
      const cleanupUnbound = () => {
        if (unboundStartsRef.current[platform] === generation) {
          delete unboundStartsRef.current[platform];
        }
      };
      try {
        const value = await request("onboarding/start", {
          platform,
          mode: credentials ? "credentials" : "qr",
          ...(credentials ? { credentials } : {}),
        });
        const record = value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
        const returnedId = record ? tokenValue(record, "onboardingId", "sessionId", "id") : undefined;
        if (startGenRef.current[platform] !== generation) {
          if (returnedId) void request("onboarding/cancel", { sessionId: returnedId }).catch(() => undefined);
          cleanupUnbound();
          return;
        }
        if (record) {
          bound = true;
          setOnboardings((current) => {
            const entry = current[platform];
            if (!entry) return current;
            return {
              ...current,
              [platform]: applyOnboardingEvent(entry, record, { allowBind: true }),
            };
          });
        }
      } catch (cause) {
        cleanupUnbound();
        if (startGenRef.current[platform] !== generation) return;
        if (!bound) {
          const message = formatXtworkError(cause);
          setOnboardings((current) => {
            const entry = current[platform];
            if (!entry || entry.state !== "connecting") return current;
            return { ...current, [platform]: { ...entry, state: "failed", message } };
          });
        }
        throw cause;
      }
      cleanupUnbound();
    }, platform);
  }

  useEffect(() => {
    if (!desktop || !available) return;
    for (const platform of REMOTE_IM_CHANNEL_ORDER) {
      if (flippedModes[platform] === "qr" && !onboardingsRef.current[platform] && !cardErrors[platform]) {
        void startOnboarding(platform);
      }
    }
  }, [desktop, available, flippedModes, cardErrors]);

  function openQrCard(platform: Channel) {
    cancelPendingSession(platform);
    setFlippedModes((current) => ({ ...current, [platform]: "qr" }));
  }

  function openManualCard(platform: Channel) {
    if (!REMOTE_IM_CHANNELS[platform].supportsManual) return;
    cancelPendingSession(platform);
    setFlippedModes((current) => ({ ...current, [platform]: "manual" }));
  }

  function flipCardToFront(platform: Channel) {
    cancelPendingSession(platform);
    setFlippedModes((current) => {
      if (!(platform in current)) return current;
      const next = { ...current };
      delete next[platform];
      return next;
    });
  }

  function submitCredentials(platform: Channel, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (platform === "wechat") return;
    const form = new FormData(event.currentTarget);
    const identifier = String(form.get("identifier") ?? "").trim();
    const secret = String(form.get("secret") ?? "").trim();
    if (!identifier || !secret) return;
    const credentials =
      platform === "feishu" ? { appId: identifier, appSecret: secret } : { botId: identifier, secret };
    event.currentTarget.reset();
    void startOnboarding(platform, credentials);
  }

  function submitCode(platform: Channel, event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const active = onboardings[platform];
    if (!active?.id) return;
    const code = String(new FormData(event.currentTarget).get("code") ?? "").trim();
    if (!code) return;
    event.currentTarget.reset();
    void perform(() => request("onboarding/submitCode", { sessionId: active.id, code }), platform);
  }

  function copyClaimCode(code: string) {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(code).then(() => {
      setCopiedClaim(true);
      setTimeout(() => setCopiedClaim(false), 1800);
    }).catch(() => undefined);
  }

  const renderBackFace = (platform: Channel) => {
    const meta = REMOTE_IM_CHANNELS[platform];
    const mode = flippedModes[platform] ?? "qr";
    const session = onboardings[platform];
    const localError = cardErrors[platform];
    const busy = platformBusy(platform);
    const matchedConnection = session?.connectionId
      ? connections.find((item) => (item.id ?? item.connectionId) === session.connectionId)
      : undefined;
    const matchedConnectionId = matchedConnection?.id ?? matchedConnection?.connectionId;
    const isClaimedActive =
      session !== undefined &&
      (session.state === "pairing" || Boolean(session.claim)) &&
      matchedConnection?.lifecycleState === "active";
    const isSucceeded =
      isClaimedActive || (session !== undefined && TERMINAL_ONBOARDING_STATES.has(session.state));
    const liveClaim = matchedConnection
      ? matchedConnection.lifecycleState === "pairing"
        ? (matchedConnection.claimCode ?? undefined)
        : undefined
      : session?.claim;
    const isPairing =
      !isClaimedActive &&
      (matchedConnection
        ? matchedConnection.lifecycleState === "pairing"
        : session?.state === "pairing" || Boolean(session?.claim));
    const isNeedsCode = session !== undefined && CODE_STATES.has(session.state);
    const isFailed = session?.state === "failed";

    return (
      <div className="flex min-h-0 flex-1 flex-col justify-between gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/75 bg-background/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => flipCardToFront(platform)}
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
            返回
          </button>

          {meta.supportsManual ? (
            <button
              type="button"
              className="inline-flex h-7 items-center gap-1 rounded-lg border border-border/75 bg-background/80 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-accent outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => (mode === "manual" ? openQrCard(platform) : openManualCard(platform))}
            >
              {mode === "manual" ? (
                <>
                  <QrCodeIcon className="size-3.5" aria-hidden="true" />
                  扫码
                </>
              ) : (
                <>
                  <KeyRoundIcon className="size-3.5" aria-hidden="true" />
                  凭据
                </>
              )}
            </button>
          ) : null}
        </div>

        <div
          data-holo-interactive="true"
          className="flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border border-border/70 bg-background/70 p-3.5 text-center"
        >
          {!desktop ? (
            <p className="text-xs leading-relaxed text-muted-foreground">请在桌面端使用远程连接功能。</p>
          ) : available === undefined ? (
            <div className="flex flex-col items-center gap-2">
              <Loader2Icon className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
              <p className="text-xs text-muted-foreground">正在读取连接状态…</p>
            </div>
          ) : !available ? (
            <p className="text-xs leading-relaxed text-muted-foreground">远程连接服务暂不可用，请稍后重试。</p>
          ) : isPairing ? (
            <div className="flex w-full flex-col items-center gap-2.5">
              {liveClaim ? (
                <>
                  <span className="text-xs font-medium text-foreground">发送认领码完成绑定</span>
                  <div className="flex items-center gap-1.5">
                    <output className="rounded-lg border border-border bg-card px-3.5 py-1.5 font-mono text-xl font-bold tracking-[0.2em] text-foreground">
                      {liveClaim}
                    </output>
                    <button
                      type="button"
                      aria-label="复制认领码"
                      onClick={() => copyClaimCode(liveClaim)}
                      className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground hover:bg-accent hover:text-foreground"
                    >
                      {copiedClaim ? <CheckIcon className="size-3.5 text-emerald-500" /> : <CopyIcon className="size-3.5" />}
                    </button>
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    在{meta.name}里私聊机器人发送上方 6 位认领码
                  </p>
                </>
              ) : (
                <>
                  <span className="text-xs font-medium text-foreground">认领码已失效</span>
                  <p className="text-[11px] leading-relaxed text-muted-foreground">
                    请刷新认领码后，在{meta.name}里私聊机器人重新发送
                  </p>
                  {matchedConnectionId ? (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(
                          () => request("connections/claimRefresh", { connectionId: matchedConnectionId }),
                          platform,
                        )
                      }
                    >
                      <RotateCcwIcon className="mr-1 size-3.5" aria-hidden="true" />
                      刷新认领码
                    </Button>
                  ) : null}
                  {localError ? (
                    <p className="text-[11px] text-destructive" role="alert">
                      {localError}
                    </p>
                  ) : null}
                </>
              )}
            </div>
          ) : isSucceeded ? (
            <div className="flex flex-col items-center gap-2">
              <CheckCircle2Icon className="size-8 text-emerald-500" aria-hidden="true" />
              <p className="text-sm font-semibold text-foreground">{meta.name}已连接</p>
              <Button size="sm" variant="outline" className="xtwork-press" onClick={() => flipCardToFront(platform)}>
                完成
              </Button>
            </div>
          ) : mode === "manual" && meta.supportsManual ? (
            <form
              className="flex w-full flex-col gap-2 text-left"
              onSubmit={(event) => submitCredentials(platform, event)}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">{meta.name} · 手动凭据</span>
                {meta.setupUrl ? (
                  <a
                    href={meta.setupUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-0.5 text-[11px] text-muted-foreground underline hover:text-foreground"
                  >
                    开放平台
                    <ExternalLinkIcon className="size-2.5" aria-hidden="true" />
                  </a>
                ) : null}
              </div>

              <label className="grid gap-1 text-[11px] font-medium text-foreground">
                {meta.identifier}
                <Input
                  name="identifier"
                  placeholder={meta.identifierPlaceholder}
                  autoComplete="off"
                  required
                  className="h-8 bg-background text-xs text-foreground"
                />
              </label>

              <label className="grid gap-1 text-[11px] font-medium text-foreground">
                {meta.secret}
                <Input
                  name="secret"
                  type="password"
                  placeholder={meta.secretPlaceholder}
                  autoComplete="off"
                  required
                  className="h-8 bg-background text-xs text-foreground"
                />
              </label>

              {localError || (isFailed && session?.message) ? (
                <p className="text-[11px] leading-snug text-destructive" role="alert">
                  {localError || session?.message}
                </p>
              ) : null}

              <Button
                size="sm"
                type="submit"
                disabled={busy || session?.state === "connecting"}
                className="xtwork-press mt-0.5 w-full"
              >
                {session?.state === "connecting" ? (
                  <>
                    <Loader2Icon className="mr-1.5 size-3.5 animate-spin" aria-hidden="true" />
                    正在验证…
                  </>
                ) : (
                  "验证并连接"
                )}
              </Button>
            </form>
          ) : isNeedsCode ? (
            <form
              className="flex w-full flex-col gap-2 text-left"
              onSubmit={(event) => submitCode(platform, event)}
            >
              <span className="text-xs font-semibold text-foreground">输入手机验证码</span>
              <p className="text-[11px] leading-relaxed text-muted-foreground">
                请在手机上查看{meta.name}发送的验证码并输入
              </p>
              <Input
                name="code"
                inputMode="numeric"
                placeholder="输入验证码"
                required
                className="h-8 bg-background text-xs text-foreground"
              />
              {localError ? (
                <p className="text-[11px] text-destructive" role="alert">
                  {localError}
                </p>
              ) : null}
              <Button size="sm" type="submit" disabled={busy} className="xtwork-press w-full">
                提交验证码
              </Button>
            </form>
          ) : isFailed || localError ? (
            <div className="flex flex-col items-center gap-2.5">
              <p className="text-xs leading-relaxed text-destructive" role="alert">
                {localError || session?.message || "连接失败，请重试。"}
              </p>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                className="xtwork-press"
                onClick={() => void startOnboarding(platform)}
              >
                <RotateCcwIcon className="mr-1 size-3.5" aria-hidden="true" />
                重新获取二维码
              </Button>
            </div>
          ) : session?.state === "scanned" ? (
            <div className="flex flex-col items-center gap-2">
              <Loader2Icon className="size-6 animate-spin text-muted-foreground" aria-hidden="true" />
              <p className="text-xs font-medium text-foreground">已扫码，请在手机上确认</p>
            </div>
          ) : session?.qr ? (
            <div className="flex flex-col items-center gap-2">
              <div className="rounded-xl border border-border/50 bg-white p-2 shadow-xs">
                <QRCodeSvg size={136} marginSize={2} title={`${meta.name}连接二维码`} value={session.qr} />
              </div>
              <p className="text-[11px] font-medium text-muted-foreground">{meta.scanHint}</p>
              {(session.desktopLink ?? session.qr).startsWith("http") && platform === "feishu" ? (
                <a
                  href={session.desktopLink ?? session.qr}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] text-foreground underline opacity-80 hover:opacity-100"
                >
                  在浏览器中打开授权
                  <ExternalLinkIcon className="size-2.5" aria-hidden="true" />
                </a>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-2">
              <Loader2Icon className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
              <p className="text-xs text-muted-foreground">正在获取{meta.name}二维码…</p>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <RemoteImPlatformIcon channel={platform} size="sm" />
            {meta.name}
          </span>
          {mode === "qr" && session?.qr && !isSucceeded && !isPairing ? (
            <button
              type="button"
              disabled={busy}
              className="inline-flex items-center gap-1 text-foreground hover:underline disabled:opacity-50"
              onClick={() => void startOnboarding(platform)}
            >
              <RotateCcwIcon className="size-3" aria-hidden="true" />
              刷新
            </button>
          ) : (
            <span>{mode === "manual" ? "凭据接入" : "扫码接入"}</span>
          )}
        </div>
      </div>
    );
  };

  return (
    <SettingsPageContainer width="wide">
      <section id="remote-im" className="space-y-4">
        <div className="flex flex-wrap items-baseline justify-between gap-2 px-1">
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold text-foreground">远程连接</h2>
            <span className="rounded-full border border-border/70 bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground">
              {navigators.length > 1
                ? `可自由分配至 ${navigators.length} 位领航员`
                : `绑定至默认领航员（${navigators[0]?.name ?? "小瞳"}）`}
            </span>
          </div>
          <p className="text-xs text-muted-foreground" role="status">
            {!desktop
              ? "请在桌面端使用远程连接"
              : available === undefined
                ? "正在读取连接状态…"
                : available
                  ? connections.length > 0
                    ? `已配置 ${connections.length} 个连接`
                    : "选择下方卡片接入你的聊天软件"
                  : "远程连接服务暂不可用"}
          </p>
        </div>

        {error ? (
          <p className="px-1 text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}

        <div className="grid grid-cols-1 gap-4 pt-1 pb-2 sm:grid-cols-2 lg:grid-cols-3">
          {REMOTE_IM_CHANNEL_ORDER.map((platform) => {
            const status = resolveChannelStatus(platform, connections, available !== false);
            const flipped = flippedModes[platform] !== undefined;
            const meta = REMOTE_IM_CHANNELS[platform];
            const firstMatch = connections.find((item) => item.platform === platform);
            const summaryParts = firstMatch
              ? [firstMatch.botName || firstMatch.name, firstMatch.claimCode ? `认领码 ${firstMatch.claimCode}` : undefined].filter(Boolean)
              : [];
            return (
              <RemoteImHoloCard
                key={platform}
                channel={platform}
                flipped={flipped}
                statusBadge={<StatusPill label={status.label} tone={status.tone} />}
                connectedSummary={summaryParts.length > 0 ? summaryParts.join(" · ") : undefined}
                onFlipQr={() => openQrCard(platform)}
                {...(meta.supportsManual ? { onFlipManual: () => openManualCard(platform) } : {})}
                onFlipFront={() => flipCardToFront(platform)}
                backContent={renderBackFace(platform)}
              />
            );
          })}
        </div>
      </section>

      {connections.length > 0 ? (
        <SettingsSection id="remote-im-connections" title="已配置的连接">
          {connections.map((connection) => {
            const id = connection.id ?? connection.connectionId;
            const lifecycle = connection.lifecycleState ?? "";
            const isPaused =
              connection.paused === true || connection.state === "paused" || connection.status === "paused";
            const state =
              lifecycle === "pairing" ? "pairing" : (connection.state ?? connection.status ?? lifecycle);
            const transportLabel =
              available === false
                ? "桥接不可用 · 无法确认在线"
                : isPaused && state !== "paused"
                  ? `${REMOTE_IM_STATE_LABELS[state] ?? state} · ${REMOTE_IM_STATE_LABELS.paused}`
                  : (REMOTE_IM_STATE_LABELS[state] ?? state);
            const intakeLabel =
              available === false
                ? undefined
                : connection.leaderPaused === true
                  ? "领航员已暂停接单"
                  : connection.syncPending === true
                    ? "换绑同步中"
                    : undefined;
            const action = isPaused ? "resume" : "pause";
            const connKey = `conn:${id}`;
            const connBusy = isBusyKey(connKey);
            const disconnectArmed = disconnectArmedId === id;
            return id ? (
              <SettingsRow
                key={id}
                title={
                  <span className="inline-flex items-center gap-2">
                    <RemoteImPlatformIcon channel={connection.platform} size="sm" />
                    {connection.name ?? REMOTE_IM_CHANNELS[connection.platform]?.name ?? "远程连接"}
                  </span>
                }
                description={[
                  transportLabel,
                  intakeLabel,
                  connection.botName,
                  connection.stateDetail,
                  connection.message,
                  connection.claimCode ? `认领码 ${connection.claimCode}` : undefined,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                control={
                  <div className="flex flex-wrap items-center gap-2">
                    {navigators.length > 0 ? (
                      <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                        <span>{isEnNav ? "Navigator" : "领航员"}</span>
                        <select
                          data-testid={`connection-rebind-${id}`}
                          aria-label={
                            isEnNav
                              ? `Assign Navigator for ${connection.name ?? REMOTE_IM_CHANNELS[connection.platform]?.name ?? connection.platform}`
                              : `选择 ${connection.name ?? REMOTE_IM_CHANNELS[connection.platform]?.name ?? "远程连接"} 所属领航员`
                          }
                          value={connection.desiredLeaderId ?? connection.leaderId ?? "leader-default"}
                          disabled={connBusy}
                          onChange={(event) => {
                            const nextLeaderId = event.target.value;
                            void perform(async () => {
                              await request("connections/rebind", { connectionId: id, leaderId: nextLeaderId });
                              emitNavigatorsChanged();
                            }, undefined, connKey);
                          }}
                          className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                        >
                          {navigators.map((nav) => (
                            <option key={nav.id} value={nav.id}>
                              {nav.name}
                            </option>
                          ))}
                        </select>
                        {connection.syncPending ? (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            {isEnNav ? "Sync pending" : "同步中…"}
                          </span>
                        ) : null}
                      </label>
                    ) : null}
                    {lifecycle === "pairing" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={connBusy}
                        className="xtwork-press"
                        onClick={() =>
                          void perform(() => request("connections/claimRefresh", { connectionId: id }), undefined, connKey)
                        }
                      >
                        刷新认领码
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={connBusy}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(() => request(`connections/${action}`, { connectionId: id }), undefined, connKey)
                      }
                    >
                      {action === "resume" ? "恢复" : "暂停"}
                    </Button>
                    <Button
                      size="sm"
                      variant={disconnectArmed ? "destructive" : "outline"}
                      disabled={connBusy}
                      className="xtwork-press"
                      onClick={() => {
                        if (!disconnectArmed) {
                          armDisconnect(id);
                          return;
                        }
                        if (disconnectArmTimerRef.current !== null) {
                          window.clearTimeout(disconnectArmTimerRef.current);
                          disconnectArmTimerRef.current = null;
                        }
                        setDisconnectArmedId(null);
                        void perform(async () => {
                          await request("connections/disconnect", { connectionId: id });
                          if (onboardingsRef.current[connection.platform]?.connectionId === id) {
                            flipCardToFront(connection.platform);
                          }
                        }, undefined, connKey);
                      }}
                    >
                      {disconnectArmed ? "确认断开？" : "断开"}
                    </Button>
                  </div>
                }
              />
            ) : null;
          })}
        </SettingsSection>
      ) : null}

      {access.length > 0 ? (
        <SettingsSection id="remote-im-access" title="访问请求">
          {access.map((item) => {
            const target = accessTarget(item);
            if (!target) return null;
            const { targetKind, targetId } = target;
            const id = item.requestId ?? item.id ?? `${targetKind}:${targetId}:${item.platformMsgId ?? ""}`;
            const accessKey = `access:${targetKind}:${targetId}`;
            const accessBusy = isBusyKey(accessKey);
            return (
              <SettingsRow
                key={id}
                title={item.name ?? item.chatName ?? item.senderName ?? item.chat?.name ?? "新的访问请求"}
                description="等待批准"
                control={
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={accessBusy}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(
                          () => request("access/decide", { targetKind, targetId, decision: "allowed" }),
                          undefined,
                          accessKey,
                        )
                      }
                    >
                      允许
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={accessBusy}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(
                          () => request("access/decide", { targetKind, targetId, decision: "blocked" }),
                          undefined,
                          accessKey,
                        )
                      }
                    >
                      拒绝
                    </Button>
                  </div>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}

      {approvals.length > 0 ? (
        <SettingsSection id="remote-im-approvals" title="操作授权">
          {approvals.map((item) => {
            const isSnapshotShare = Boolean(item.snapshotHash);
            const fullSnapshot = item.contentSnapshot ?? item.contentPreview;
            const destinationLabel = item.targetChatName || item.targetChatId || item.targetScope;
            const approvalKey = `approval:${item.id}`;
            const approvalBusy = isBusyKey(approvalKey);
            const canApprove =
              !approvalBusy &&
              Boolean(item.turnId) &&
              (!isSnapshotShare || (typeof fullSnapshot === "string" && fullSnapshot.length > 0));
            return (
              <SettingsRow
                key={item.id}
                title={item.toolName}
                description={
                  <>
                    <span>
                      {item.replyAudience === "group" ? "群聊请求单次授权" : "远程任务请求单次授权"}
                      {destinationLabel ? ` · 目标：${destinationLabel}` : ""}
                      {item.snapshotHash ? ` · 快照 ${item.snapshotHash.slice(0, 8)}` : ""}
                    </span>
                    <pre className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
                      {isSnapshotShare ? (fullSnapshot ?? "") : item.details}
                    </pre>
                  </>
                }
                control={
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={!canApprove}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(
                          () =>
                            request("approvals/decide", {
                              id: item.id,
                              approved: true,
                              expectedRunId: item.turnId,
                              expectedAudience: item.replyAudience,
                              ...(item.snapshotHash ? { expectedSnapshotHash: item.snapshotHash } : {}),
                            }),
                          undefined,
                          approvalKey,
                        )
                      }
                    >
                      允许一次
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={approvalBusy || !item.turnId}
                      className="xtwork-press"
                      onClick={() =>
                        void perform(
                          () =>
                            request("approvals/decide", {
                              id: item.id,
                              approved: false,
                              expectedRunId: item.turnId,
                              expectedAudience: item.replyAudience,
                            }),
                          undefined,
                          approvalKey,
                        )
                      }
                    >
                      拒绝
                    </Button>
                  </div>
                }
              />
            );
          })}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}
