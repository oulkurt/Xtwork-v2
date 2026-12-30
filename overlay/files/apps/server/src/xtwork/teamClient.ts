// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off globalRandom:off
import {
  isLanAddressUrl,
  orderTeamCandidateUrls,
  parseTeamInviteLink,
  TEAM_HEARTBEAT_INTERVAL_MS,
  TEAM_PROTOCOL_VERSION,
  TEAM_RECONNECT_INITIAL_MS,
  TEAM_RECONNECT_MAX_MS,
  type TeamChannel,
  type TeamClientStatus,
  type TeamConnectionState,
  type TeamMember,
  type TeamMembersView,
  type TeamMessage,
  type TeamMessageQuery,
  type TeamMessagesResponse,
  type TeamPingResponse,
  type TeamPolicy,
  type TeamRouteKind,
  type TeamSubmitResult,
  type TeamWireEvent,
  type ArtifactCollabSessionInfo,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import type { CollabUpstreamWs } from "./teamArtifactCollabBridge.ts";
import type { TeamSubmitMessageInput } from "./teamHost.ts";
import type { TeamWebSocketConstructor, TeamWebSocketLike } from "./teamRelayClient.ts";
import { hashEmailForGravatar, type TeamStore } from "./teamStore.ts";

const DEFAULT_LAN_TIMEOUT_MS = 3_000;
const DEFAULT_RELAY_TIMEOUT_MS = 12_000;

export class TeamClientError {
  readonly status: number;
  readonly message: string;
  readonly code?: string | undefined;

  constructor(status: number, message: string, code?: string) {
    this.status = status;
    this.message = message;
    this.code = code;
  }
}

export function emptyTeamMessagePage(channelId: string) {
  return { channelId, messages: [], hasMore: false, oldestSeq: null, newestSeq: null, offlineCached: false };
}

export interface TeamClientOptions {
  readonly store: TeamStore;
  readonly fetchFn?: typeof fetch | undefined;
  readonly WebSocketCtor?: TeamWebSocketConstructor | undefined;
  readonly lanTimeoutMs?: number | undefined;
  readonly relayTimeoutMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly reconnectInitialMs?: number | undefined;
  readonly reconnectMaxMs?: number | undefined;
  readonly onEvent?: ((event: TeamWireEvent) => void) | undefined;
  readonly onStatusChange?: ((status: TeamClientStatus) => void) | undefined;
}

export interface TeamJoinOutcome {
  readonly member: TeamMember;
  readonly teamName: string;
  readonly activeUrl: string;
  readonly route: TeamRouteKind;
}

function toWebSocketUrl(httpBase: string): string {
  if (httpBase.startsWith("https://")) {
    return `wss://${httpBase.slice("https://".length)}`;
  }
  if (httpBase.startsWith("http://")) {
    return `ws://${httpBase.slice("http://".length)}`;
  }
  return httpBase;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const parsed = (await response.json()) as unknown;
    if (isRecord(parsed) && typeof parsed.error === "string" && parsed.error.trim().length > 0) {
      return parsed.error.trim();
    }
  } catch {}
  return fallback;
}

export class TeamClient {
  private readonly store: TeamStore;
  private readonly fetchFn: typeof fetch;
  private readonly WebSocketCtor: TeamWebSocketConstructor;
  private readonly lanTimeoutMs: number;
  private readonly relayTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly onEvent: ((event: TeamWireEvent) => void) | undefined;
  private readonly onStatusChange: ((status: TeamClientStatus) => void) | undefined;

  private ws: TeamWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = false;
  private revoked = false;
  private channelsEpoch = 0;
  private joinEpoch = 0;
  private state: TeamConnectionState = "idle";
  private activeUrl: string | null = null;
  private route: TeamRouteKind = "none";
  private lastError: string | null = null;
  private hostProtocolVersion: number | null = null;

  constructor(options: TeamClientOptions) {
    this.store = options.store;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.WebSocketCtor =
      options.WebSocketCtor ?? (globalThis.WebSocket as unknown as TeamWebSocketConstructor);
    this.lanTimeoutMs = options.lanTimeoutMs ?? DEFAULT_LAN_TIMEOUT_MS;
    this.relayTimeoutMs = options.relayTimeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? TEAM_HEARTBEAT_INTERVAL_MS;
    this.reconnectInitialMs = options.reconnectInitialMs ?? TEAM_RECONNECT_INITIAL_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? TEAM_RECONNECT_MAX_MS;
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;

    const existing = this.store.getMembership();
    if (existing) {
      if (existing.revokedAt !== null) {
        this.revoked = true;
        this.state = "error";
        this.lastError = "Membership revoked";
      }
      this.activeUrl = existing.activeUrl;
      this.route = existing.activeUrl ? (isLanAddressUrl(existing.activeUrl) ? "lan" : "relay") : "none";
    }
  }

  getStatus(): TeamClientStatus {
    const membership = this.store.getMembership();
    if (!membership) {
      return {
        joined: false,
        teamName: null,
        memberId: null,
        name: null,
        avatar: null,
        activeUrl: null,
        route: "none",
        candidateUrls: [],
        state: "idle",
        lastError: this.lastError,
        offlineCacheReady: false,
        hostProtocolVersion: null,
      };
    }
    return {
      joined: true,
      teamName: membership.teamName,
      memberId: membership.memberId,
      name: membership.name,
      avatar: membership.avatar,
      activeUrl: this.activeUrl ?? membership.activeUrl,
      route: this.route,
      candidateUrls: membership.candidateUrls,
      state: this.state,
      lastError: this.lastError,
      offlineCacheReady: this.store.listCachedChannels().length > 0,
      hostProtocolVersion: this.hostProtocolVersion,
    };
  }

  cancelPendingJoin(): void {
    this.joinEpoch++;
  }

  async join(
    inviteLink: string,
    name: string,
    email?: string | null,
    options?: { readonly canCommit?: () => boolean },
  ): Promise<TeamJoinOutcome> {
    const parsed = parseTeamInviteLink(inviteLink);
    if (!parsed) {
      throw new TeamClientError(400, "Invalid team invite link", "INVALID_INVITE_LINK");
    }
    const trimmedName = name.trim().slice(0, 64);
    if (trimmedName.length === 0) {
      throw new TeamClientError(400, "Display name is required", "INVALID_NAME");
    }

    const myJoinEpoch = ++this.joinEpoch;
    const assertJoinCurrent = () => {
      if (this.joinEpoch !== myJoinEpoch || (options?.canCommit !== undefined && !options.canCommit())) {
        throw new TeamClientError(409, "Team join was superseded", "JOIN_SUPERSEDED");
      }
    };

    const avatar = hashEmailForGravatar(email);
    const orderedUrls = orderTeamCandidateUrls(parsed.urls);
    let lastNetworkError = "Unable to reach team host";

    for (const candidateUrl of orderedUrls) {
      assertJoinCurrent();
      const timeoutMs = isLanAddressUrl(candidateUrl) ? this.lanTimeoutMs : this.relayTimeoutMs;
      let response: Response;
      try {
        response = await this.fetchFn(`${candidateUrl}/api/team/join`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: parsed.code,
            name: trimmedName,
            avatar,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        assertJoinCurrent();
        lastNetworkError = err instanceof Error ? err.message : String(err);
        continue;
      }

      assertJoinCurrent();

      if (response.status >= 500) {
        lastNetworkError = await readErrorMessage(response, `Host returned ${response.status}`);
        continue;
      }

      if (!response.ok) {
        const message = await readErrorMessage(response, "Failed to join team");
        assertJoinCurrent();
        throw new TeamClientError(response.status, message, "JOIN_REJECTED");
      }

      const payload = (await response.json()) as {
        readonly token: string;
        readonly member: TeamMember;
        readonly teamName: string;
        readonly protocolVersion?: number;
      };

      assertJoinCurrent();

      this.disconnectSocketOnly();
      this.stopped = false;
      this.revoked = false;
      this.reconnectAttempt = 0;

      const joinedAt = payload.member.joinedAt ?? new Date().toISOString();
      this.store.clearMembership();
      this.channelsEpoch++;
      this.store.saveMembership({
        activeUrl: candidateUrl,
        candidateUrls: orderedUrls,
        token: payload.token,
        memberId: payload.member.id,
        name: payload.member.name,
        emailLocalOnly: email && email.trim().length > 0 ? email.trim() : null,
        avatar: payload.member.avatar ?? avatar,
        teamName: payload.teamName,
        joinedAt,
        revokedAt: null,
      });

      this.activeUrl = candidateUrl;
      this.route = isLanAddressUrl(candidateUrl) ? "lan" : "relay";
      this.hostProtocolVersion = payload.protocolVersion ?? TEAM_PROTOCOL_VERSION;
      this.lastError = null;

      await this.connect();
      if (this.joinEpoch !== myJoinEpoch) {
        throw new TeamClientError(409, "Team join was superseded", "JOIN_SUPERSEDED");
      }

      return {
        member: payload.member,
        teamName: payload.teamName,
        activeUrl: candidateUrl,
        route: this.route,
      };
    }

    assertJoinCurrent();
    throw new TeamClientError(503, lastNetworkError, "HOST_UNREACHABLE");
  }

  async connect(): Promise<TeamClientStatus> {
    const membership = this.store.getMembership();
    if (!membership) {
      this.setState("idle", null);
      return this.getStatus();
    }

    if (membership.revokedAt !== null || this.revoked) {
      this.revoked = true;
      this.setState("error", "Membership revoked");
      return this.getStatus();
    }
    this.stopped = false;
    this.clearTimers();
    this.disconnectSocketOnly();
    this.setState("connecting", null);

    const candidates = orderTeamCandidateUrls([
      ...membership.candidateUrls,
      ...(membership.activeUrl ? [membership.activeUrl] : []),
    ]);

    let selectedUrl: string | null = null;
    let pingData: TeamPingResponse | null = null;

    for (const url of candidates) {
      const timeoutMs = isLanAddressUrl(url) ? this.lanTimeoutMs : this.relayTimeoutMs;
      try {
        const res = await this.fetchFn(`${url}/api/team/ping`, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as Partial<TeamPingResponse>;
        if (json.ok === true && typeof json.protocolVersion === "number") {
          selectedUrl = url;
          pingData = {
            ok: true,
            protocolVersion: json.protocolVersion,
            minProtocolVersion: typeof json.minProtocolVersion === "number" ? json.minProtocolVersion : 1,
            teamName: typeof json.teamName === "string" ? json.teamName : membership.teamName,
          };
          break;
        }
      } catch {
        continue;
      }
    }

    if (this.stopped || this.revoked || this.store.getMembership()?.token !== membership.token) return this.getStatus();
    if (!selectedUrl || !pingData) {
      this.activeUrl = null;
      this.route = "none";
      this.setState("connecting", "Team host is currently unreachable");
      this.scheduleReconnect();
      return this.getStatus();
    }

    if (
      TEAM_PROTOCOL_VERSION < pingData.minProtocolVersion ||
      TEAM_PROTOCOL_VERSION > pingData.protocolVersion
    ) {
      this.hostProtocolVersion = pingData.protocolVersion;
      this.setState(
        "offline",
        `Protocol version mismatch (client v${TEAM_PROTOCOL_VERSION}, host v${pingData.protocolVersion})`,
      );
      return this.getStatus();
    }

    this.activeUrl = selectedUrl;
    this.route = isLanAddressUrl(selectedUrl) ? "lan" : "relay";
    this.hostProtocolVersion = pingData.protocolVersion;
    this.store.updateMembership({
      activeUrl: selectedUrl,
      teamName: pingData.teamName,
    });

    const opened = await this.openLiveWebSocket(selectedUrl, membership.token);
    if (opened && !this.revoked && !this.stopped) {
      await this.sync();
    }
    return this.getStatus();
  }

  private openLiveWebSocket(baseUrl: string, token: string): Promise<boolean> {
    const wsUrl = `${toWebSocketUrl(baseUrl)}/ws/team?token=${encodeURIComponent(token)}&v=${TEAM_PROTOCOL_VERSION}`;
    let socket: TeamWebSocketLike;
    try {
      socket = new this.WebSocketCtor(wsUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState("connecting", msg);
      this.scheduleReconnect();
      return Promise.resolve(false);
    }

    this.ws = socket;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (value: boolean) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };

      const openTimeout = setTimeout(() => {
        if (settled) return;
        if (this.ws !== socket || this.stopped) return settle(false);
        try {
          socket.close(1000, "Connect timeout");
        } catch {}
        this.setState("connecting", "WebSocket handshake timed out");
        this.scheduleReconnect();
        settle(false);
      }, isLanAddressUrl(baseUrl) ? this.lanTimeoutMs : this.relayTimeoutMs);
      openTimeout.unref();

      socket.addEventListener("open", () => {
        clearTimeout(openTimeout);
        if (this.ws !== socket || this.stopped) {
          settle(false);
          return;
        }
        this.reconnectAttempt = 0;
        this.setState("connected", null);
        this.startHeartbeat(socket);
        settle(true);
      });

      socket.addEventListener("message", (event) => {
        if (this.ws !== socket || this.stopped) return;
        this.handleWsMessage(event.data);
      });

      socket.addEventListener("close", (event) => {
        clearTimeout(openTimeout);
        if (this.ws !== socket) return settle(false);
        this.ws = null;
        this.clearHeartbeat();

        if (this.stopped) {
          settle(false);
          return;
        }

        if (event.code === 4001) {
          this.markRevoked(token, event.reason || "Membership revoked");
          settle(false);
          return;
        }

        if (!settled) {
          void this.verifyRevocationOnHandshakeFailure(baseUrl, token).then((isRevoked) => {
            if (
              !isRevoked &&
              !this.stopped &&
              !this.ws &&
              !this.revoked &&
              this.store.getMembership()?.token === token
            ) {
              this.setState("connecting", event.reason || `Disconnected (${event.code})`);
              this.scheduleReconnect();
            }
            settle(false);
          });
          return;
        }

        this.setState("connecting", event.reason || `Disconnected (${event.code})`);
        this.scheduleReconnect();
      });
    });
  }

  private async verifyRevocationOnHandshakeFailure(baseUrl: string, token: string): Promise<boolean> {
    try {
      const res = await this.fetchFn(`${baseUrl}/api/team/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(isLanAddressUrl(baseUrl) ? this.lanTimeoutMs : this.relayTimeoutMs),
      });
      if (res.status === 401) return this.markRevoked(token);
    } catch {}
    return false;
  }

  private replaceCachedChannels(channels: ReadonlyArray<TeamChannel>): void {
    this.store.upsertCachedChannels(channels);
    this.channelsEpoch++;
  }

  private captureChannelIdentity(channelId: string): () => boolean {
    const channelsEpoch = this.channelsEpoch;
    const createdAt = this.store.getCachedChannelCreatedAt(channelId);
    return () =>
      (createdAt !== null || this.channelsEpoch === channelsEpoch) &&
      this.store.getCachedChannelCreatedAt(channelId) === createdAt;
  }

  private handleWsMessage(raw: unknown): void {
    if (typeof raw !== "string") return;
    if (raw === "pong" || raw === "ping") {
      if (raw === "ping" && this.ws?.readyState === 1) {
        this.ws.send("pong");
      }
      return;
    }

    let event: TeamWireEvent;
    try {
      event = JSON.parse(raw) as TeamWireEvent;
    } catch {
      return;
    }

    if (!isRecord(event) || typeof event.type !== "string") return;

    if (event.type === "team_channels_changed") {
      this.replaceCachedChannels(event.data.channels);
    } else if (event.type === "team_message_added") {
      if (!this.store.hasCachedChannel(event.data.channelId)) return;
      this.store.upsertCachedMessages([event.data]);
    } else if (event.type === "team_members_changed") {
      this.store.saveCachedMembers(event.data);
    } else if (event.type === "team_policy_changed") {
      this.store.saveCachedPolicy(event.data);
    } else if (event.type === "team_hello") {
      this.store.updateMembership({
        teamName: event.data.teamName,
        name: event.data.member.name,
        avatar: event.data.member.avatar,
      });
    }

    this.emitEvent(event);
  }

  private async sync(channelId?: string): Promise<void> {
    const socket = this.ws;
    if (!socket || this.state !== "connected") return;
    try {
      let channelIds: ReadonlyArray<string>;
      if (channelId) {
        channelIds = [channelId];
      } else {
        const { channels } = await this.getChannels();
        if (socket !== this.ws) return;
        this.emitEvent({ type: "team_channels_changed", data: { channels }, timestamp: new Date().toISOString() });
        channelIds = channels.map((channel) => channel.id);
      }
      for (const id of channelIds) {
        const createdAt = this.store.getCachedChannelCreatedAt(id);
        if (createdAt === null) continue;
        let afterSeq = this.store.getSyncedSeq(id);
        while (this.ws === socket) {
          const page = await this.authorizedJsonFetch<TeamMessagesResponse>(
            `/api/team/channels/${encodeURIComponent(id)}/messages?afterSeq=${afterSeq}&limit=500`,
            { method: "GET" },
          );
          if (socket !== this.ws) return;
          if (this.store.getCachedChannelCreatedAt(id) !== createdAt) break;
          const last = page.messages.at(-1);
          if (!last || last.seq <= afterSeq) break;
          const added = this.store.upsertCachedMessages(page.messages);
          this.store.markSynced(id, last.seq);
          for (const message of added) {
            this.emitEvent({ type: "team_message_added", data: message, timestamp: new Date().toISOString() });
          }
          afterSeq = last.seq;
          if (!(page.hasMore ?? page.messages.length === 500)) break;
        }
      }
      if (channelId || this.ws !== socket) return;
      const members = await this.getMembers();
      if (this.ws !== socket) return;
      this.emitEvent({ type: "team_members_changed", data: members, timestamp: new Date().toISOString() });
      const policy = await this.getPolicy();
      if (this.ws === socket) {
        this.emitEvent({ type: "team_policy_changed", data: policy, timestamp: new Date().toISOString() });
      }
    } catch (error) {
      if (this.ws === socket && !this.revoked) {
        this.handleTransportOffline(error instanceof TeamClientError ? error.message : "Team sync failed");
      }
    }
  }

  private memberToken(): string | null {
    if (this.revoked) throw new TeamClientError(401, "Membership revoked", "REVOKED");
    return this.stopped ? null : this.store.getMembership()?.token ?? null;
  }

  sessionChanged(token: string | null, error?: unknown): boolean {
    if (!token || this.stopped || this.store.getMembership()?.token !== token) return true;
    if (error instanceof TeamClientError && error.code === "TEAM_SESSION_CHANGED") return true;
    return this.revoked && !(error instanceof TeamClientError && error.status === 401);
  }

  private requireSession(token: string | null, error?: unknown): void {
    if (this.sessionChanged(token, error)) throw new TeamClientError(409, "Team session changed", "TEAM_SESSION_CHANGED");
  }

  private async authorizedRawFetch(path: string, init: RequestInit): Promise<Response> {
    const membership = this.stopped ? null : this.store.getMembership();
    if (!membership) {
      throw new TeamClientError(400, "Not joined to any team", "NOT_JOINED");
    }
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    const baseUrl = this.activeUrl ?? membership.activeUrl;
    if (!baseUrl || this.state !== "connected") {
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    const timeoutMs = isLanAddressUrl(baseUrl) ? this.lanTimeoutMs : this.relayTimeoutMs;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${membership.token}`);

    const socket = this.ws;
    let response: Response;
    try {
      response = await this.fetchFn(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch {
      this.requireSession(membership.token);
      if (socket === this.ws) this.handleTransportOffline();
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    if (response.status === 401 && this.markRevoked(membership.token)) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    this.requireSession(membership.token);
    if (this.ws !== socket) throw new TeamClientError(503, "Team connection changed");

    if (response.status >= 502 && response.status <= 504) {
      this.handleTransportOffline();
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    return response;
  }

  private async authorizedJsonFetch<T>(path: string, init: RequestInit, token = this.memberToken()): Promise<T> {
    const socket = this.ws;
    const response = await this.authorizedRawFetch(path, init);
    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      this.requireSession(token, error);
      if (response.ok) throw error;
      data = null;
    }
    this.requireSession(token);
    if (socket !== this.ws) throw new TeamClientError(503, "Team connection changed");
    if (!response.ok) {
      const message = isRecord(data) && typeof data.error === "string" ? data.error : `Request failed with status ${response.status}`;
      const code = isRecord(data) && typeof data.code === "string" ? data.code : undefined;
      throw new TeamClientError(response.status, message, code);
    }
    return data as T;
  }

  private handleTransportOffline(message = "Host is currently offline"): void {
    this.disconnectSocketOnly();
    if (!this.stopped && !this.revoked) {
      this.setState("connecting", message);
      this.scheduleReconnect();
    }
  }

  private markRevoked(token: string, reason = "Membership revoked"): boolean {
    if (this.stopped || this.store.getMembership()?.token !== token) return false;
    if (this.revoked) return true;
    this.store.revokeMembership();
    this.revoked = true;
    this.channelsEpoch++;
    this.clearTimers();
    this.disconnectSocketOnly();
    this.setState("error", reason);
    return true;
  }

  async getChannels(): Promise<{
    readonly channels: ReadonlyArray<TeamChannel>;
    readonly offlineCached: boolean;
  }> {
    const token = this.memberToken();
    const empty = { channels: [], offlineCached: false };
    if (!token) return empty;
    if (this.state !== "connected" || !this.activeUrl) {
      return { channels: this.store.listCachedChannels(), offlineCached: true };
    }
    try {
      const epoch = this.channelsEpoch;
      const data = await this.authorizedJsonFetch<{ readonly channels: ReadonlyArray<TeamChannel> }>(
        "/api/team/channels",
        { method: "GET" },
        token,
      );
      if (this.sessionChanged(token)) return empty;
      if (epoch !== this.channelsEpoch) {
        return { channels: this.store.listCachedChannels(), offlineCached: false };
      }
      this.replaceCachedChannels(data.channels);
      return { channels: data.channels, offlineCached: false };
    } catch (err) {
      if (this.sessionChanged(token, err)) return empty;
      if (err instanceof TeamClientError && err.status === 503) {
        return { channels: this.store.listCachedChannels(), offlineCached: true };
      }
      throw err;
    }
  }

  async getMessages(
    channelId: string,
    options: TeamMessageQuery = {},
  ): Promise<TeamMessagesResponse & { readonly channelId: string; readonly offlineCached: boolean }> {
    const token = this.memberToken();
    if (!token) return emptyTeamMessagePage(channelId);
    const params = new URLSearchParams();
    if (options.afterSeq !== undefined) params.set("afterSeq", String(options.afterSeq));
    if (options.beforeSeq !== undefined) params.set("beforeSeq", String(options.beforeSeq));
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    try {
      const isCurrent = this.captureChannelIdentity(channelId);
      const data = await this.authorizedJsonFetch<TeamMessagesResponse>(
        `/api/team/channels/${encodeURIComponent(channelId)}/messages?${params}`,
        { method: "GET" },
        token,
      );
      if (this.sessionChanged(token) || !isCurrent()) return emptyTeamMessagePage(channelId);
      this.store.upsertCachedMessages(data.messages);
      return {
        channelId,
        messages: data.messages,
        hasMore: data.hasMore ?? false,
        oldestSeq: data.messages[0]?.seq ?? null,
        newestSeq: data.messages.at(-1)?.seq ?? null,
        offlineCached: false,
      };
    } catch (err) {
      if (this.sessionChanged(token, err)) return emptyTeamMessagePage(channelId);
      if (!(err instanceof TeamClientError && err.status === 503)) throw err;
      return { channelId, ...this.store.listCachedMessagesPage(channelId, options), offlineCached: true };
    }
  }

  async stopGeneration(channelId: string): Promise<boolean> {
    const result = await this.authorizedJsonFetch<{ stopped: boolean }>(
      `/api/team/channels/${encodeURIComponent(channelId)}/stop`, { method: "POST" },
    );
    return result.stopped;
  }

  async submit(channelId: string, input: TeamSubmitMessageInput): Promise<TeamSubmitResult> {
    const token = this.memberToken();
    if (this.state !== "connected" || !this.activeUrl) {
      throw new TeamClientError(503, "Host is offline; messages cannot be sent while offline", "HOST_OFFLINE");
    }
    const isCurrent = this.captureChannelIdentity(channelId);
    const result = await this.authorizedJsonFetch<TeamSubmitResult>(
      `/api/team/channels/${encodeURIComponent(channelId)}/submit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
      token,
    );
    this.requireSession(token);
    if (isCurrent()) {
      this.store.upsertCachedMessages([result.message]);
      void this.sync(channelId);
    }
    return result;
  }

  async searchMessages(
    query: string,
    options?: { readonly channelId?: string | undefined; readonly limit?: number | undefined },
  ): Promise<{
    readonly query: string;
    readonly messages: ReadonlyArray<TeamMessage>;
    readonly offlineCached: boolean;
  }> {
    const token = this.memberToken();
    const empty = { query, messages: [], offlineCached: false };
    if (!token) return empty;
    if (this.state !== "connected" || !this.activeUrl) {
      return {
        query,
        messages: this.store.searchCachedMessages(query, options),
        offlineCached: true,
      };
    }
    const params = new URLSearchParams({ q: query });
    if (options?.channelId) params.set("channelId", options.channelId);
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    try {
      const channelsEpoch = this.channelsEpoch;
      const beforeChannels = new Map(this.store.listCachedChannels().map((ch) => [ch.id, ch.createdAt]));
      const data = await this.authorizedJsonFetch<{
        readonly query: string;
        readonly messages: ReadonlyArray<TeamMessage>;
      }>(`/api/team/search?${params.toString()}`, { method: "GET" }, token);
      if (this.sessionChanged(token)) return empty;
      const messages = channelsEpoch === this.channelsEpoch
        ? data.messages
        : data.messages.filter(({ channelId }) => {
            const before = beforeChannels.get(channelId);
            const after = this.store.getCachedChannelCreatedAt(channelId);
            return after !== null && (before === undefined || before === after);
          });
      return { query: data.query, messages, offlineCached: false };
    } catch (err) {
      if (this.sessionChanged(token, err)) return empty;
      if (err instanceof TeamClientError && err.status === 503) {
        return {
          query,
          messages: this.store.searchCachedMessages(query, options),
          offlineCached: true,
        };
      }
      throw err;
    }
  }

  async getMembers(): Promise<TeamMembersView> {
    const token = this.memberToken();
    try {
      const view = await this.authorizedJsonFetch<TeamMembersView>("/api/team/members", { method: "GET" }, token);
      this.requireSession(token);
      this.store.saveCachedMembers(view);
      return view;
    } catch (err) {
      this.requireSession(token, err);
      if (err instanceof TeamClientError && err.status === 503) {
        const cached = this.store.getCachedMembers();
        if (cached) return cached;
      }
      throw err;
    }
  }

  async getPolicy(): Promise<TeamPolicy> {
    const token = this.memberToken();
    try {
      const res = await this.authorizedJsonFetch<{ readonly policy?: TeamPolicy } | TeamPolicy>(
        "/api/team/policy",
        { method: "GET" },
        token,
      );
      this.requireSession(token);
      const policy =
        isRecord(res) && isRecord(res.policy)
          ? (res.policy as unknown as TeamPolicy)
          : (res as TeamPolicy);
      this.store.saveCachedPolicy(policy);
      return policy;
    } catch (err) {
      this.requireSession(token, err);
      if (err instanceof TeamClientError && err.status === 503) {
        const cached = this.store.getCachedPolicy();
        if (cached) return cached;
      }
      throw err;
    }
  }

  async updateProfile(patch: {
    readonly name?: string | undefined;
    readonly email?: string | null | undefined;
  }): Promise<TeamMember> {
    const token = this.memberToken();
    const avatar = patch.email !== undefined ? hashEmailForGravatar(patch.email) : undefined;
    const res = await this.authorizedJsonFetch<{ readonly member: TeamMember }>("/api/team/me", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
      }),
    }, token);
    this.requireSession(token);
    this.store.updateMembership({
      name: res.member.name,
      avatar: res.member.avatar,
      ...(patch.email !== undefined
        ? { emailLocalOnly: patch.email && patch.email.trim().length > 0 ? patch.email.trim() : null }
        : {}),
    });
    return res.member;
  }

  async fetchFile(name: string): Promise<{ readonly bytes: Buffer; readonly mimeType: string }> {
    const token = this.memberToken();
    const response = await this.authorizedRawFetch(`/api/team/files/${encodeURIComponent(name)}`, {
      method: "GET",
    });
    let ab: ArrayBuffer;
    try {
      if (!response.ok) {
        throw new TeamClientError(response.status, await readErrorMessage(response, "File not found"));
      }
      ab = await response.arrayBuffer();
    } catch (error) {
      this.requireSession(token, error);
      throw error;
    }
    this.requireSession(token);
    const mimeType = response.headers.get("content-type") ?? "application/octet-stream";
    return { bytes: Buffer.from(ab), mimeType };
  }

  private async readArtifactErrorResponse(
    response: Response,
    token: string | null,
    fallback: string,
  ): Promise<TeamClientError> {
    let data: unknown = null;
    try {
      data = await response.json();
    } catch {}
    if (
      response.status === 403 &&
      isRecord(data) &&
      data.code === "MEMBER_REVOKED" &&
      token !== null &&
      this.markRevoked(token)
    ) {
      return new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    const message = isRecord(data) && typeof data.error === "string" ? data.error : fallback;
    const code = isRecord(data) && typeof data.code === "string" ? data.code : undefined;
    return new TeamClientError(response.status, message, code);
  }

  async readArtifactSnapshot(
    artifactId: string,
    options?: { readonly format?: "html" | "json" | undefined; readonly channelId?: string | undefined },
  ): Promise<{ readonly contentType: string; readonly body: string }> {
    const token = this.memberToken();
    const params = new URLSearchParams();
    if (options?.format) params.set("format", options.format);
    if (options?.channelId) params.set("channelId", options.channelId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    const response = await this.authorizedRawFetch(
      `/api/team/artifacts/${encodeURIComponent(artifactId)}/snapshot${query}`,
      { method: "GET" },
    );
    let body: string;
    try {
      if (!response.ok) {
        throw await this.readArtifactErrorResponse(response, token, "Artifact snapshot not found");
      }
      body = await response.text();
    } catch (error) {
      this.requireSession(token, error);
      throw error;
    }
    this.requireSession(token);
    const contentType = response.headers.get("content-type") ?? "text/html; charset=utf-8";
    return { contentType, body };
  }

  async exportArtifact(
    artifactId: string,
    format: string,
    options?: { readonly channelId?: string | undefined },
  ): Promise<{ readonly contentType: string; readonly bytes: Buffer; readonly filename: string | null }> {
    const token = this.memberToken();
    const response = await this.authorizedRawFetch(
      `/api/team/artifacts/${encodeURIComponent(artifactId)}/export`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          format,
          ...(options?.channelId ? { channelId: options.channelId } : {}),
        }),
      },
    );
    let ab: ArrayBuffer;
    try {
      if (!response.ok) {
        throw await this.readArtifactErrorResponse(response, token, "Artifact export failed");
      }
      ab = await response.arrayBuffer();
    } catch (error) {
      this.requireSession(token, error);
      throw error;
    }
    this.requireSession(token);
    const contentType = response.headers.get("content-type") ?? "application/octet-stream";
    const disposition = response.headers.get("content-disposition") ?? "";
    const filenameMatch = /filename="([^"]+)"/u.exec(disposition);
    return { contentType, bytes: Buffer.from(ab), filename: filenameMatch?.[1] ?? null };
  }

  getActiveTransport(): "lan" | "relay" {
    const baseUrl = this.activeUrl ?? this.store.getMembership()?.activeUrl ?? null;
    if (baseUrl && isLanAddressUrl(baseUrl)) return "lan";
    return this.route === "lan" ? "lan" : "relay";
  }

  async getArtifactCollabSession(
    artifactId: string,
    options?: { readonly channelId?: string | undefined },
  ): Promise<ArtifactCollabSessionInfo> {
    const params = new URLSearchParams();
    if (options?.channelId) params.set("channelId", options.channelId);
    const query = params.size > 0 ? `?${params.toString()}` : "";
    const response = await this.authorizedRawFetch(
      `/api/team/artifacts/${encodeURIComponent(artifactId)}/collab-session${query}`,
      { method: "GET" },
    );
    const data: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message = isRecord(data) && typeof data.error === "string" ? data.error : "Artifact collaboration session failed";
      const code = isRecord(data) && typeof data.code === "string" ? data.code : undefined;
      throw new TeamClientError(response.status, message, code);
    }
    return data as ArtifactCollabSessionInfo;
  }

  async forwardArtifactCollabHttp(input: {
    readonly artifactId: string;
    readonly method: string;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body: Buffer | null;
  }): Promise<{
    readonly status: number;
    readonly headers: Record<string, string>;
    readonly body: Buffer;
  }> {
    const token = this.memberToken();
    const normalizedPath = input.path.startsWith("/") ? input.path : `/${input.path}`;
    const upstream = `/api/team/artifacts/${encodeURIComponent(input.artifactId)}/collab${normalizedPath}`;
    const headers: Record<string, string> = { ...input.headers };
    delete headers["content-length"];
    delete headers["host"];
    delete headers["connection"];
    delete headers["transfer-encoding"];
    delete headers["authorization"];
    const response = await this.authorizedRawFetch(upstream, {
      method: input.method,
      headers,
      ...(input.body !== null && input.method !== "GET" && input.method !== "HEAD"
        ? { body: new Uint8Array(input.body) }
        : {}),
    });
    this.requireSession(token);
    let bytes: ArrayBuffer;
    try {
      bytes = await response.arrayBuffer();
    } catch (error) {
      this.requireSession(token, error);
      throw error;
    }
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key.toLowerCase()] = value;
    });
    return { status: response.status, headers: responseHeaders, body: Buffer.from(bytes) };
  }

  openArtifactCollabWebSocket(input: {
    readonly artifactId: string;
    readonly path: string;
  }): CollabUpstreamWs {
    const membership = this.store.getMembership();
    if (!membership) {
      throw new TeamClientError(400, "Not joined to any team", "NOT_JOINED");
    }
    const baseUrl = this.activeUrl ?? membership.activeUrl;
    if (!baseUrl) {
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }
    const normalizedPath = input.path.startsWith("/") ? input.path : `/${input.path}`;
    const wsBase = baseUrl.startsWith("https://")
      ? `wss://${baseUrl.slice("https://".length)}`
      : baseUrl.startsWith("http://")
        ? `ws://${baseUrl.slice("http://".length)}`
        : baseUrl;
    const separator = normalizedPath.includes("?") ? "&" : "?";
    const fullUrl =
      `${wsBase}/api/team/artifacts/${encodeURIComponent(input.artifactId)}/collab${normalizedPath}` +
      `${separator}token=${encodeURIComponent(membership.token)}`;
    const socket = new this.WebSocketCtor(fullUrl);
    const listeners: Array<{ kind: "message" | "close"; handler: (data: never, extra?: string) => void }> = [];
    socket.addEventListener("message", (event) => {
      for (const entry of listeners) {
        if (entry.kind !== "message") continue;
        try {
          (entry.handler as (data: unknown) => void)(event.data);
        } catch {}
      }
    });
    socket.addEventListener("close", (event) => {
      for (const entry of listeners) {
        if (entry.kind !== "close") continue;
        try {
          (entry.handler as (code: number, reason: string) => void)(event.code, event.reason);
        } catch {}
      }
    });
    return {
      send(data: string | Buffer): void {
        if (socket.readyState !== 1) return;
        try {
          socket.send(typeof data === "string" ? data : new Uint8Array(data));
        } catch {}
      },
      close(code?: number, reason?: string): void {
        try {
          socket.close(code, reason);
        } catch {}
      },
      onMessage(handler: (data: string | Buffer, isBinary: boolean) => void): void {
        listeners.push({
          kind: "message",
          handler: ((data: unknown) => {
            if (typeof data === "string") {
              handler(data, false);
            } else if (Buffer.isBuffer(data)) {
              handler(data, true);
            } else if (data instanceof ArrayBuffer) {
              handler(Buffer.from(data), true);
            } else if (ArrayBuffer.isView(data)) {
              handler(Buffer.from(data.buffer, data.byteOffset, data.byteLength), true);
            }
          }) as never,
        });
      },
      onClose(handler: (code: number, reason: string) => void): void {
        listeners.push({ kind: "close", handler: handler as never });
      },
    };
  }

  leave(): void {
    this.joinEpoch++;
    this.stopped = true;
    this.revoked = false;
    this.clearTimers();
    this.disconnectSocketOnly();
    this.store.clearMembership();
    this.channelsEpoch++;
    this.activeUrl = null;
    this.route = "none";
    this.hostProtocolVersion = null;
    this.setState("idle", null);
  }

  close(): void {
    this.joinEpoch++;
    this.stopped = true;
    this.clearTimers();
    this.disconnectSocketOnly();
  }

  private startHeartbeat(socket: TeamWebSocketLike): void {
    this.clearHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws === socket && socket.readyState === 1) {
        try {
          socket.send("ping");
        } catch {}
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private disconnectSocketOnly(): void {
    this.clearHeartbeat();
    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.close(1000, "Client closing");
      } catch {}
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.revoked || this.reconnectTimer !== null) return;
    if (!this.store.getMembership()) return;
    const exp = Math.min(this.reconnectMaxMs, this.reconnectInitialMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt = Math.min(this.reconnectAttempt + 1, 16);
    const delay = Math.max(50, Math.round(exp * (0.75 + Math.random() * 0.5)));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref();
  }

  private setState(nextState: TeamConnectionState, nextError: string | null): void {
    this.state = nextState;
    this.lastError = nextError;
    if (this.onStatusChange) {
      try {
        this.onStatusChange(this.getStatus());
      } catch {}
    }
  }

  private emitEvent(event: TeamWireEvent): void {
    if (this.onEvent) {
      try {
        this.onEvent(event);
      } catch {}
    }
  }
}
