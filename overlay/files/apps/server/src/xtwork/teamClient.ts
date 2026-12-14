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
  type TeamPingResponse,
  type TeamPolicy,
  type TeamRouteKind,
  type TeamSubmitResult,
  type TeamWireEvent,
} from "../../../../packages/shared/src/xtworkTeam.ts";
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
  private state: TeamConnectionState = "idle";
  private activeUrl: string | null = null;
  private route: TeamRouteKind = "none";
  private lastError: string | null = null;
  private hostProtocolVersion: number | null = null;
  private cachedMembersView: TeamMembersView | null = null;
  private cachedPolicy: TeamPolicy | null = null;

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

  async join(inviteLink: string, name: string, email?: string | null): Promise<TeamJoinOutcome> {
    const parsed = parseTeamInviteLink(inviteLink);
    if (!parsed) {
      throw new TeamClientError(400, "Invalid team invite link", "INVALID_INVITE_LINK");
    }
    const trimmedName = name.trim().slice(0, 64);
    if (trimmedName.length === 0) {
      throw new TeamClientError(400, "Display name is required", "INVALID_NAME");
    }

    const avatar = hashEmailForGravatar(email);
    const orderedUrls = orderTeamCandidateUrls(parsed.urls);
    let lastNetworkError = "Unable to reach team host";

    for (const candidateUrl of orderedUrls) {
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
        lastNetworkError = err instanceof Error ? err.message : String(err);
        continue;
      }

      if (response.status >= 500) {
        lastNetworkError = await readErrorMessage(response, `Host returned ${response.status}`);
        continue;
      }

      if (!response.ok) {
        const message = await readErrorMessage(response, "Failed to join team");
        throw new TeamClientError(response.status, message, "JOIN_REJECTED");
      }

      const payload = (await response.json()) as {
        readonly token: string;
        readonly member: TeamMember;
        readonly teamName: string;
        readonly protocolVersion?: number;
      };

      this.disconnectSocketOnly();
      this.stopped = false;
      this.revoked = false;
      this.reconnectAttempt = 0;

      const joinedAt = payload.member.joinedAt ?? new Date().toISOString();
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
      });

      this.activeUrl = candidateUrl;
      this.route = isLanAddressUrl(candidateUrl) ? "lan" : "relay";
      this.hostProtocolVersion = payload.protocolVersion ?? TEAM_PROTOCOL_VERSION;
      this.lastError = null;

      await this.connect();

      return {
        member: payload.member,
        teamName: payload.teamName,
        activeUrl: candidateUrl,
        route: this.route,
      };
    }

    throw new TeamClientError(503, lastNetworkError, "HOST_UNREACHABLE");
  }

  async connect(): Promise<TeamClientStatus> {
    const membership = this.store.getMembership();
    if (!membership) {
      this.setState("idle", null);
      return this.getStatus();
    }

    this.stopped = false;
    this.revoked = false;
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

    if (!selectedUrl || !pingData) {
      this.activeUrl = null;
      this.route = "none";
      this.setState("offline", "Team host is currently unreachable");
      this.scheduleReconnect();
      return this.getStatus();
    }

    if (
      TEAM_PROTOCOL_VERSION < pingData.minProtocolVersion ||
      TEAM_PROTOCOL_VERSION > pingData.protocolVersion
    ) {
      this.hostProtocolVersion = pingData.protocolVersion;
      this.setState(
        "error",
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
      await this.catchUpFromHost();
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
      this.setState("offline", msg);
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
        try {
          socket.close(1000, "Connect timeout");
        } catch {}
        this.setState("offline", "WebSocket handshake timed out");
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

      socket.addEventListener("error", () => {
        if (!settled) {
          clearTimeout(openTimeout);
        }
      });

      socket.addEventListener("close", (event) => {
        clearTimeout(openTimeout);
        if (this.ws === socket) {
          this.ws = null;
        }
        this.clearHeartbeat();

        if (this.stopped) {
          settle(false);
          return;
        }

        if (event.code === 4001) {
          this.markRevoked(event.reason || "Membership revoked");
          settle(false);
          return;
        }

        if (!settled) {
          void this.verifyRevocationOnHandshakeFailure(baseUrl, token).then((isRevoked) => {
            if (!isRevoked && !this.stopped) {
              this.setState("offline", event.reason || `Disconnected (${event.code})`);
              this.scheduleReconnect();
            }
            settle(false);
          });
          return;
        }

        this.setState("offline", event.reason || `Disconnected (${event.code})`);
        this.scheduleReconnect();
      });
    });
  }

  private async verifyRevocationOnHandshakeFailure(baseUrl: string, token: string): Promise<boolean> {
    try {
      const res = await this.fetchFn(`${baseUrl}/api/team/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(this.lanTimeoutMs),
      });
      if (res.status === 401) {
        this.markRevoked("Membership revoked");
        return true;
      }
    } catch {}
    return false;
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
      this.store.upsertCachedChannels(event.data.channels);
    } else if (event.type === "team_message_added") {
      this.store.upsertCachedMessages([event.data]);
    } else if (event.type === "team_members_changed") {
      this.cachedMembersView = event.data;
    } else if (event.type === "team_policy_changed") {
      this.cachedPolicy = event.data;
    } else if (event.type === "team_hello") {
      this.store.updateMembership({
        teamName: event.data.teamName,
        name: event.data.member.name,
        avatar: event.data.member.avatar,
      });
    }

    this.emitEvent(event);
  }

  private async catchUpFromHost(): Promise<void> {
    try {
      const channelsPayload = await this.authorizedJsonFetch<{ readonly channels: ReadonlyArray<TeamChannel> }>(
        "/api/team/channels",
        { method: "GET" },
      );
      this.store.upsertCachedChannels(channelsPayload.channels);
      this.emitEvent({
        type: "team_channels_changed",
        data: { channels: channelsPayload.channels },
        timestamp: new Date().toISOString(),
      });

      for (const channel of channelsPayload.channels) {
        let afterSeq = this.store.getCachedChannelMaxSeq(channel.id);
        while (!this.stopped && !this.revoked) {
          const page = await this.authorizedJsonFetch<{
            readonly channelId: string;
            readonly messages: ReadonlyArray<TeamMessage>;
          }>(
            `/api/team/channels/${encodeURIComponent(channel.id)}/messages?afterSeq=${afterSeq}&limit=500`,
            { method: "GET" },
          );
          this.store.upsertCachedMessages(page.messages);
          const lastMessage = page.messages.at(-1);
          if (!lastMessage || page.messages.length < 500) break;
          afterSeq = lastMessage.seq;
        }
      }

      const members = await this.authorizedJsonFetch<TeamMembersView>("/api/team/members", {
        method: "GET",
      });
      this.cachedMembersView = members;
      this.emitEvent({
        type: "team_members_changed",
        data: members,
        timestamp: new Date().toISOString(),
      });

      const policyRes = await this.authorizedJsonFetch<{ readonly policy?: TeamPolicy } | TeamPolicy>(
        "/api/team/policy",
        { method: "GET" },
      );
      const policy =
        isRecord(policyRes) && isRecord(policyRes.policy)
          ? (policyRes.policy as unknown as TeamPolicy)
          : (policyRes as TeamPolicy);
      this.cachedPolicy = policy;
      this.emitEvent({
        type: "team_policy_changed",
        data: policy,
        timestamp: new Date().toISOString(),
      });
    } catch {}
  }

  private async authorizedRawFetch(path: string, init: RequestInit): Promise<Response> {
    const membership = this.store.getMembership();
    if (!membership) {
      throw new TeamClientError(400, "Not joined to any team", "NOT_JOINED");
    }
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    const baseUrl = this.activeUrl ?? membership.activeUrl;
    if (!baseUrl || this.state === "offline") {
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    const timeoutMs = isLanAddressUrl(baseUrl) ? this.lanTimeoutMs : this.relayTimeoutMs;
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${membership.token}`);

    let response: Response;
    try {
      response = await this.fetchFn(`${baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch {
      this.handleTransportOffline();
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    if (response.status === 401) {
      this.markRevoked("Membership revoked");
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }

    if (response.status >= 502 && response.status <= 504) {
      this.handleTransportOffline();
      throw new TeamClientError(503, "Host is currently offline", "HOST_OFFLINE");
    }

    return response;
  }

  private async authorizedJsonFetch<T>(path: string, init: RequestInit): Promise<T> {
    const response = await this.authorizedRawFetch(path, init);
    if (!response.ok) {
      const msg = await readErrorMessage(response, `Request failed with status ${response.status}`);
      throw new TeamClientError(response.status, msg);
    }
    return (await response.json()) as T;
  }

  private handleTransportOffline(): void {
    this.disconnectSocketOnly();
    if (!this.stopped && !this.revoked) {
      this.setState("offline", "Host is currently offline");
      this.scheduleReconnect();
    }
  }

  private markRevoked(reason: string): void {
    this.revoked = true;
    this.clearTimers();
    this.disconnectSocketOnly();
    this.setState("error", reason);
  }

  async getChannels(): Promise<{
    readonly channels: ReadonlyArray<TeamChannel>;
    readonly offlineCached: boolean;
  }> {
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    if (this.state === "offline" || !this.activeUrl) {
      return { channels: this.store.listCachedChannels(), offlineCached: true };
    }
    try {
      const data = await this.authorizedJsonFetch<{ readonly channels: ReadonlyArray<TeamChannel> }>(
        "/api/team/channels",
        { method: "GET" },
      );
      this.store.upsertCachedChannels(data.channels);
      return { channels: data.channels, offlineCached: false };
    } catch (err) {
      if (err instanceof TeamClientError && err.status === 503) {
        return { channels: this.store.listCachedChannels(), offlineCached: true };
      }
      throw err;
    }
  }

  async getMessages(
    channelId: string,
    options?: { readonly afterSeq?: number | undefined; readonly limit?: number | undefined },
  ): Promise<{
    readonly channelId: string;
    readonly messages: ReadonlyArray<TeamMessage>;
    readonly offlineCached: boolean;
  }> {
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    if (this.state === "offline" || !this.activeUrl) {
      return {
        channelId,
        messages: this.store.listCachedMessages(channelId, options),
        offlineCached: true,
      };
    }
    const params = new URLSearchParams();
    if (options?.afterSeq !== undefined) params.set("afterSeq", String(options.afterSeq));
    if (options?.limit !== undefined) params.set("limit", String(options.limit));
    const suffix = params.toString() ? `?${params.toString()}` : "";
    try {
      const data = await this.authorizedJsonFetch<{
        readonly channelId: string;
        readonly messages: ReadonlyArray<TeamMessage>;
      }>(`/api/team/channels/${encodeURIComponent(channelId)}/messages${suffix}`, { method: "GET" });
      if (data.messages.length > 0) {
        this.store.upsertCachedMessages(data.messages);
      }
      return { channelId: data.channelId, messages: data.messages, offlineCached: false };
    } catch (err) {
      if (err instanceof TeamClientError && err.status === 503) {
        return {
          channelId,
          messages: this.store.listCachedMessages(channelId, options),
          offlineCached: true,
        };
      }
      throw err;
    }
  }

  async submit(channelId: string, input: TeamSubmitMessageInput): Promise<TeamSubmitResult> {
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    if (this.state === "offline" || !this.activeUrl) {
      throw new TeamClientError(503, "Host is offline; messages cannot be sent while offline", "HOST_OFFLINE");
    }
    const result = await this.authorizedJsonFetch<TeamSubmitResult>(
      `/api/team/channels/${encodeURIComponent(channelId)}/submit`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      },
    );
    this.store.upsertCachedMessages([result.message]);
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
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    if (this.state === "offline" || !this.activeUrl) {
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
      const data = await this.authorizedJsonFetch<{
        readonly query: string;
        readonly messages: ReadonlyArray<TeamMessage>;
      }>(`/api/team/search?${params.toString()}`, { method: "GET" });
      return { query: data.query, messages: data.messages, offlineCached: false };
    } catch (err) {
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
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    try {
      const view = await this.authorizedJsonFetch<TeamMembersView>("/api/team/members", {
        method: "GET",
      });
      this.cachedMembersView = view;
      return view;
    } catch (err) {
      if (err instanceof TeamClientError && err.status === 503 && this.cachedMembersView) {
        return this.cachedMembersView;
      }
      throw err;
    }
  }

  async getPolicy(): Promise<TeamPolicy> {
    if (this.revoked) {
      throw new TeamClientError(401, "Membership revoked", "REVOKED");
    }
    try {
      const res = await this.authorizedJsonFetch<{ readonly policy?: TeamPolicy } | TeamPolicy>(
        "/api/team/policy",
        { method: "GET" },
      );
      const policy =
        isRecord(res) && isRecord(res.policy)
          ? (res.policy as unknown as TeamPolicy)
          : (res as TeamPolicy);
      this.cachedPolicy = policy;
      return policy;
    } catch (err) {
      if (err instanceof TeamClientError && err.status === 503 && this.cachedPolicy) {
        return this.cachedPolicy;
      }
      throw err;
    }
  }

  async updateProfile(patch: {
    readonly name?: string | undefined;
    readonly email?: string | null | undefined;
  }): Promise<TeamMember> {
    const avatar = patch.email !== undefined ? hashEmailForGravatar(patch.email) : undefined;
    const res = await this.authorizedJsonFetch<{ readonly member: TeamMember }>("/api/team/me", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
        ...(avatar !== undefined ? { avatar } : {}),
      }),
    });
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
    const response = await this.authorizedRawFetch(`/api/team/files/${encodeURIComponent(name)}`, {
      method: "GET",
    });
    if (!response.ok) {
      const msg = await readErrorMessage(response, "File not found");
      throw new TeamClientError(response.status, msg);
    }
    const ab = await response.arrayBuffer();
    const mimeType = response.headers.get("content-type") ?? "application/octet-stream";
    return { bytes: Buffer.from(ab), mimeType };
  }

  leave(): void {
    this.stopped = true;
    this.revoked = false;
    this.clearTimers();
    this.disconnectSocketOnly();
    this.store.clearMembership();
    this.activeUrl = null;
    this.route = "none";
    this.hostProtocolVersion = null;
    this.cachedMembersView = null;
    this.cachedPolicy = null;
    this.setState("idle", null);
  }

  close(): void {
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
