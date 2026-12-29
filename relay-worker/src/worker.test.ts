import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_HTTP_REQUEST_BODY_BYTES,
  MAX_LEGACY_REQUEST_BODY_BYTES,
  HTTP_CHUNK_BYTES,
  RELAY_PROTOCOL_VERSION,
  RELAY_SERVICE_NAME,
  WS_CLOSE_FORBIDDEN,
  WS_CLOSE_HOST_REPLACED,
  WS_CLOSE_SERVICE_RESTART,
  WS_CLOSE_UNAUTHORIZED,
  WS_CLOSE_UNSUPPORTED_PROTOCOL,
  base64ToBytes,
  bytesToBase64,
  parseRelayChannelPath,
  parseRelayControlFrame,
  sha256Hex,
  type RelayControlFrame,
} from "./protocol.ts";
import { SlidingWindowRateLimiter, TeamRelayRoom, type RelayEnv } from "./room.ts";
import worker from "./worker.ts";

class FakeAutoResponsePair {
  readonly request: string;
  readonly response: string;

  constructor(request: string, response: string) {
    this.request = request;
    this.response = response;
  }
}

class FakeWebSocket {
  readyState = 1;
  readonly received: Array<string | Uint8Array> = [];
  closed: { readonly code: number; readonly reason: string } | null = null;
  peer: FakeWebSocket | null = null;
  private serializedAttachment: string | null = null;
  onPeerClose?: (code: number, reason: string) => void;
  onSend?: (payload: string | ArrayBuffer | ArrayBufferView) => void;
  failOnSend = false;

  send(payload: string | ArrayBuffer | ArrayBufferView): void {
    if (this.failOnSend || this.readyState >= 2) {
      throw new Error("Socket is not open");
    }
    this.onSend?.(payload);
    if (!this.peer) return;
    if (typeof payload === "string") {
      this.peer.received.push(payload);
      return;
    }
    if (payload instanceof ArrayBuffer) {
      this.peer.received.push(new Uint8Array(payload.slice(0)));
      return;
    }
    this.peer.received.push(
      new Uint8Array(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength)),
    );
  }

  close(code: number = 1000, reason: string = ""): void {
    if (this.readyState >= 3) return;
    this.readyState = 3;
    this.closed = { code, reason };
    if (this.peer && this.peer.readyState < 3) {
      this.peer.readyState = 3;
      this.peer.closed = { code, reason };
    }
    this.onPeerClose?.(code, reason);
  }

  serializeAttachment(value: unknown): void {
    this.serializedAttachment = JSON.stringify(value);
  }

  deserializeAttachment(): unknown {
    if (this.serializedAttachment === null) return undefined;
    return JSON.parse(this.serializedAttachment);
  }

  parseFrames(): RelayControlFrame[] {
    const frames: RelayControlFrame[] = [];
    for (const item of this.received) {
      if (typeof item !== "string") continue;
      const parsed = parseRelayControlFrame(item);
      if (parsed) frames.push(parsed);
    }
    return frames;
  }

  clearReceived(): void {
    this.received.length = 0;
  }
}

function createLinkedPair(): { readonly 0: FakeWebSocket; readonly 1: FakeWebSocket } {
  const client = new FakeWebSocket();
  const server = new FakeWebSocket();
  client.peer = server;
  server.peer = client;
  return { 0: client, 1: server };
}

class FakeDurableObjectState {
  readonly sockets = new Map<FakeWebSocket, string[]>();
  autoResponsePair: FakeAutoResponsePair | null = null;
  storageCalls = 0;

  readonly storage = {
    get: async () => {
      this.storageCalls += 1;
      throw new Error("DurableObject storage.get is forbidden in stateless relay");
    },
    put: async () => {
      this.storageCalls += 1;
      throw new Error("DurableObject storage.put is forbidden in stateless relay");
    },
    delete: async () => {
      this.storageCalls += 1;
      throw new Error("DurableObject storage.delete is forbidden in stateless relay");
    },
    list: async () => {
      this.storageCalls += 1;
      throw new Error("DurableObject storage.list is forbidden in stateless relay");
    },
    sql: {
      exec: () => {
        this.storageCalls += 1;
        throw new Error("DurableObject storage.sql is forbidden in stateless relay");
      },
    },
  };

  setWebSocketAutoResponse(pair?: FakeAutoResponsePair): void {
    this.autoResponsePair = pair ?? null;
  }

  getWebSocketAutoResponse(): FakeAutoResponsePair | null {
    return this.autoResponsePair;
  }

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    const fake = ws as unknown as FakeWebSocket;
    this.sockets.set(fake, [...tags]);
  }

  getWebSockets(tag?: string): WebSocket[] {
    const result: WebSocket[] = [];
    for (const [socket, tags] of this.sockets) {
      if (socket.readyState >= 3) continue;
      if (tag === undefined || tags.includes(tag)) {
        result.push(socket as unknown as WebSocket);
      }
    }
    return result;
  }

  getTags(ws: WebSocket): string[] {
    return [...(this.sockets.get(ws as unknown as FakeWebSocket) ?? [])];
  }
}

interface RoomHarnessEntry {
  readonly name: string;
  readonly state: FakeDurableObjectState;
  room: TeamRelayRoom;
}

class RelayTestHarness {
  readonly rooms = new Map<string, RoomHarnessEntry>();
  readonly env: RelayEnv;
  private nowMs = 1_700_000_000_000;
  private idCounter = 0;

  constructor(envOverrides: Partial<Omit<RelayEnv, "TEAM_RELAY_ROOM">> = {}) {
    const namespace = {
      idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const name = id.toString();
        const entry = this.getOrCreateRoom(name);
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            return entry.room.fetch(request);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    this.env = {
      TEAM_RELAY_ROOM: namespace,
      ...envOverrides,
    };
  }

  advanceTime(ms: number): void {
    this.nowMs += ms;
  }

  getOrCreateRoom(name: string): RoomHarnessEntry {
    const existing = this.rooms.get(name);
    if (existing) return existing;
    const state = new FakeDurableObjectState();
    const room = this.instantiateRoom(state);
    const created: RoomHarnessEntry = { name, state, room };
    this.rooms.set(name, created);
    return created;
  }

  simulateHibernation(name: string): RoomHarnessEntry {
    const entry = this.rooms.get(name);
    if (!entry) {
      throw new Error(`Room not found: ${name}`);
    }
    entry.room = this.instantiateRoom(entry.state);
    return entry;
  }

  private instantiateRoom(state: FakeDurableObjectState): TeamRelayRoom {
    return new TeamRelayRoom(state as unknown as DurableObjectState, this.env, {
      createWebSocketPair: () => {
        const pair = createLinkedPair();
        return pair as unknown as { readonly 0: WebSocket; readonly 1: WebSocket };
      },
      createAutoResponsePair: (req, res) =>
        new FakeAutoResponsePair(req, res) as unknown as WebSocketRequestResponsePair,
      createUpgradeResponse: (webSocket) =>
        ({
          status: 101,
          statusText: "Switching Protocols",
          headers: new Headers(),
          webSocket,
        }) as unknown as Response,
      now: () => this.nowMs,
      generateId: () => {
        this.idCounter += 1;
        return `id-${this.idCounter}`;
      },
    });
  }

  async fetch(request: Request): Promise<Response> {
    return worker.fetch!(
      request as unknown as Parameters<NonNullable<ExportedHandler<RelayEnv>["fetch"]>>[0],
      this.env,
      {} as ExecutionContext,
    );
  }

  async sendFromClient(
    roomName: string,
    clientSocket: FakeWebSocket,
    payload: string | Uint8Array | ArrayBuffer,
  ): Promise<void> {
    const entry = this.rooms.get(roomName);
    if (!entry) throw new Error(`Room not found: ${roomName}`);
    const serverSocket = clientSocket.peer;
    if (!serverSocket) throw new Error("Socket pair missing server peer");
    if (
      typeof payload === "string" &&
      entry.state.autoResponsePair &&
      payload === entry.state.autoResponsePair.request
    ) {
      clientSocket.received.push(entry.state.autoResponsePair.response);
      return;
    }
    const normalized: string | ArrayBuffer =
      typeof payload === "string"
        ? payload
        : payload instanceof ArrayBuffer
          ? payload
          : new Uint8Array(payload).buffer;
    await entry.room.webSocketMessage(serverSocket as unknown as WebSocket, normalized);
  }

  async closeFromClient(
    roomName: string,
    clientSocket: FakeWebSocket,
    code: number = 1000,
    reason: string = "",
  ): Promise<void> {
    const entry = this.rooms.get(roomName);
    if (!entry) throw new Error(`Room not found: ${roomName}`);
    const serverSocket = clientSocket.peer;
    if (!serverSocket) throw new Error("Socket pair missing server peer");
    clientSocket.readyState = 3;
    serverSocket.readyState = 3;
    await entry.room.webSocketClose(serverSocket as unknown as WebSocket, code, reason, true);
  }

  async errorFromClient(roomName: string, clientSocket: FakeWebSocket): Promise<void> {
    const entry = this.rooms.get(roomName);
    if (!entry) throw new Error(`Room not found: ${roomName}`);
    const serverSocket = clientSocket.peer;
    if (!serverSocket) throw new Error("Socket pair missing server peer");
    clientSocket.readyState = 3;
    serverSocket.readyState = 3;
    await entry.room.webSocketError(serverSocket as unknown as WebSocket, new Error("socket crashed"));
  }

  async connectHost(code: string, options: { readonly capabilities?: ReadonlyArray<string>; readonly hostKey?: string; readonly key?: string; readonly name?: string; readonly proto?: number; readonly register?: boolean } = {}): Promise<{
    readonly tokenHash: string;
    readonly hostClient: FakeWebSocket;
    readonly response: Response;
  }> {
    const tokenHash = await sha256Hex(code);
    const v2 = /^r2_[0-9a-f]{32}$/.test(code);
    const room = v2 ? "v2:" + code.slice(3) : tokenHash;
    const response = await this.fetch(
      new Request(`https://relay.skykale.cn/agent?th=${v2 ? code : tokenHash}`, {
        method: "GET",
        headers: { Upgrade: "websocket" },
      }),
    );
    const hostClient = (response as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    if (options.register !== false && response.status === 101) {
      const registerFrame: RelayControlFrame = {
        t: "register",
        tokenHash,
        name: options.name ?? "Test Team",
        ...(options.capabilities !== undefined ? { capabilities: options.capabilities } : {}),
        ...(options.hostKey !== undefined ? { hostKey: options.hostKey } : {}),
        ...(options.key !== undefined ? { key: options.key } : {}),
        proto: options.proto ?? RELAY_PROTOCOL_VERSION,
      };
      await this.sendFromClient(room, hostClient, JSON.stringify(registerFrame));
    }
    return { tokenHash, hostClient, response };
  }

  assertZeroStorageWrites(): void {
    for (const entry of this.rooms.values()) {
      expect(entry.state.storageCalls).toBe(0);
    }
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("protocol helpers", () => {
  it("parses all valid RelayControlFrame variants and rejects malformed frames", () => {
    const hash = "a".repeat(64);
    const validFrames: RelayControlFrame[] = [
      { t: "register", tokenHash: hash, name: "Alpha", proto: 1 },
      { t: "register", tokenHash: hash, name: "Alpha", key: "secret", proto: 1 },
      { t: "register", tokenHash: hash, name: "Keyed", hostKey: "host", proto: 1 },
      { t: "register", tokenHash: hash, name: "Stream", capabilities: ["hreq_stream"], proto: 1 },
      { t: "hreq", id: "2", method: "POST", path: "/api/team/messages", headers: {}, streamed: true },
      { t: "hreq_chunk", id: "2", b: "e30=" },
      { t: "hreq_end", id: "2" },
      { t: "registered", proto: 1 },
      { t: "error", code: "bad", message: "oops" },
      { t: "hreq", id: "1", method: "POST", path: "/api/team/messages", headers: { "content-type": "application/json" }, b: "e30=" },
      { t: "hres", id: "1", status: 200, headers: { "content-type": "application/json" } },
      { t: "hchunk", id: "1", b: "aGVsbG8=" },
      { t: "hend", id: "1" },
      { t: "herr", id: "1", status: 500, message: "boom" },
      { t: "hcancel", id: "1" },
      { t: "wopen", id: "w1", path: "/ws/team?token=xtm_1", headers: { origin: "https://app.local" } },
      { t: "wopened", id: "w1" },
      { t: "wmsg", id: "w1", s: "hello" },
      { t: "wmsg", id: "w1", b: "AQID" },
      { t: "wclose", id: "w1", code: 4001, reason: "revoked" },
      { t: "werr", id: "w1", status: 403, message: "forbidden" },
    ];

    for (const frame of validFrames) {
      expect(parseRelayControlFrame(JSON.stringify(frame))).toEqual(frame);
    }

    expect(parseRelayControlFrame("not json")).toBeNull();
    expect(parseRelayControlFrame({ t: "unknown" })).toBeNull();
    for (const capabilities of ["hreq_stream", ["hreq_stream", 1], null]) {
      expect(parseRelayControlFrame({ t: "register", tokenHash: hash, name: "bad", capabilities, proto: 1 })).toBeNull();
    }
    expect(parseRelayControlFrame({ t: "register", tokenHash: "short", name: "x", proto: 1 })).toBeNull();
    expect(parseRelayControlFrame({ t: "wmsg", id: "w1" })).toBeNull();
    expect(parseRelayControlFrame({ t: "wmsg", id: "w1", s: "a", b: "Yg==" })).toBeNull();
    expect(parseRelayControlFrame({ t: "hres", id: "1", status: 999, headers: {} })).toBeNull();
    expect(parseRelayControlFrame({ t: "wclose", id: "w1", code: 99 })).toBeNull();
  });

  it("parses channel paths and round-trips base64 payloads", () => {
    expect(parseRelayChannelPath("/c/hostcode99")).toEqual({ code: "hostcode99", innerPath: "/" });
    expect(parseRelayChannelPath("/c/hostcode99/")).toEqual({ code: "hostcode99", innerPath: "/" });
    expect(parseRelayChannelPath("/c/hostcode99/invite")).toEqual({ code: "hostcode99", innerPath: "/invite" });
    expect(parseRelayChannelPath("/c/hostcode99/api/team/ping")).toEqual({
      code: "hostcode99",
      innerPath: "/api/team/ping",
    });
    expect(parseRelayChannelPath("/c/")).toBeNull();
    expect(parseRelayChannelPath("/health")).toBeNull();

    const sample = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    const encoded = bytesToBase64(sample);
    expect(base64ToBytes(encoded)).toEqual(sample);
    expect(base64ToBytes("!!!invalid!!!")).toBeNull();
  });

  it("enforces sliding-window rate limits cleanly", () => {
    const limiter = new SlidingWindowRateLimiter(3, 60_000);
    expect(limiter.consume(1_000).allowed).toBe(true);
    expect(limiter.consume(10_000).allowed).toBe(true);
    expect(limiter.consume(20_000).allowed).toBe(true);
    const blocked = limiter.consume(25_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBe(36);
    expect(limiter.consume(61_001).allowed).toBe(true);
  });
});

describe("worker routes & CORS", () => {
  it("serves /health, handles CORS preflight, and returns 404 on unknown routes", async () => {
    const harness = new RelayTestHarness();

    const health = await harness.fetch(new Request("https://relay.skykale.cn/health"));
    expect(health.status).toBe(200);
    expect(health.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await health.json()).toEqual({
      ok: true,
      service: RELAY_SERVICE_NAME,
      protocolVersion: RELAY_PROTOCOL_VERSION,
    });

    const preflight = await harness.fetch(
      new Request("https://relay.skykale.cn/c/abc/api/team/messages", {
        method: "OPTIONS",
        headers: {
          Origin: "https://desktop.xtwork.local",
          "Access-Control-Request-Headers": "Content-Type, Authorization",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toBe("Content-Type, Authorization");

    const notFound = await harness.fetch(new Request("https://relay.skykale.cn/unknown"));
    expect(notFound.status).toBe(404);
    harness.assertZeroStorageWrites();
  });

  it("validates /agent query parameter and upgrade header", async () => {
    const harness = new RelayTestHarness();

    const missingTh = await harness.fetch(
      new Request("https://relay.skykale.cn/agent", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(missingTh.status).toBe(400);

    const badTh = await harness.fetch(
      new Request("https://relay.skykale.cn/agent?th=not-hex", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(badTh.status).toBe(400);

    const validHash = await sha256Hex("team-alpha");
    const noUpgrade = await harness.fetch(
      new Request(`https://relay.skykale.cn/agent?th=${validHash}`),
    );
    expect(noUpgrade.status).toBe(426);

    const wrongMethod = await harness.fetch(
      new Request(`https://relay.skykale.cn/agent?th=${validHash}`, {
        method: "POST",
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(wrongMethod.status).toBe(405);
    harness.assertZeroStorageWrites();
  });
});

describe("host registration and replacement", () => {
  it("registers host in open mode and configures ping/pong hibernation auto-response", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient, response } = await harness.connectHost("open-team");

    expect(response.status).toBe(101);
    expect(hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);

    const roomEntry = harness.rooms.get(tokenHash)!;
    expect(roomEntry.state.autoResponsePair).toEqual(new FakeAutoResponsePair("ping", "pong"));

    hostClient.clearReceived();
    await harness.sendFromClient(tokenHash, hostClient, "ping");
    expect(hostClient.received).toEqual(["pong"]);
    harness.assertZeroStorageWrites();
  });

  it("enforces RELAY_REGISTRATION_KEY when configured and protects active host from bad keys", async () => {
    const harness = new RelayTestHarness({ RELAY_REGISTRATION_KEY: "top-secret-key" });
    const { tokenHash, hostClient } = await harness.connectHost("keyed-team", {
      key: "top-secret-key",
    });
    expect(hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);

    const intruder = await harness.connectHost("keyed-team", {
      key: "wrong-key",
    });
    expect(intruder.hostClient.parseFrames()).toEqual([
      { t: "error", code: "unauthorized", message: "Invalid relay registration key" },
    ]);
    expect(intruder.hostClient.closed?.code).toBe(WS_CLOSE_FORBIDDEN);

    const missingKey = await harness.connectHost("keyed-team");
    expect(missingKey.hostClient.closed?.code).toBe(WS_CLOSE_FORBIDDEN);

    expect(hostClient.closed).toBeNull();
    expect(hostClient.readyState).toBe(1);
    harness.assertZeroStorageWrites();
  });

  it("refuses a public code takeover and permits the host to reconnect with the same secret", async () => {
    const harness = new RelayTestHarness();
    const secret = "host-private";
    const { hostClient, tokenHash } = await harness.connectHost("public", { hostKey: secret });
    expect(hostClient.peer!.deserializeAttachment()).toMatchObject({ hostKeyHash: await sha256Hex(secret) });
    expect(JSON.stringify(hostClient.peer!.deserializeAttachment())).not.toContain(secret);
    for (const options of [{}, { hostKey: "different" }]) {
      const intruder = await harness.connectHost("public", options);
      expect(intruder.hostClient.closed?.code).toBe(WS_CLOSE_FORBIDDEN);
      expect(hostClient.closed).toBeNull();
    }
    const replacement = await harness.connectHost("public", { hostKey: secret });
    expect(replacement.tokenHash).toBe(tokenHash);
    expect(replacement.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    expect(hostClient.closed?.code).toBe(WS_CLOSE_HOST_REPLACED);
    harness.assertZeroStorageWrites();
  });

  it("binds v2 rooms to a secret across disconnection, eviction and socket hibernation", async () => {
    const harness = new RelayTestHarness();
    const hostKey = "a1".repeat(32);
    const proof = (await sha256Hex("xtwork-relay-v2:" + hostKey)).slice(0, 32);
    const code = "r2_" + proof;
    const room = "v2:" + proof;
    const first = await harness.connectHost(code, { hostKey });
    expect(first.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    await harness.closeFromClient(room, first.hostClient);
    harness.rooms.delete(room);
    for (const options of [{}, { hostKey: "" }, { hostKey: "other" }]) {
      const attacker = await harness.connectHost(code, options);
      expect(attacker.hostClient.closed?.code).toBe(4003);
    }
    const pending = await harness.connectHost(code, { register: false });
    harness.simulateHibernation(room);
    await harness.sendFromClient(room, pending.hostClient, JSON.stringify({
      t: "register", name: "Other", tokenHash: pending.tokenHash, hostKey: "other", proto: 1,
    }));
    expect(pending.hostClient.closed?.code).toBe(4003);
    const next = await harness.connectHost(code, { hostKey });
    expect(next.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    const legacy = await harness.fetch(new Request("https://relay.skykale.cn/agent?th=" + next.tokenHash, {
      headers: { Upgrade: "websocket" },
    }));
    const legacySocket = (legacy as unknown as { webSocket: FakeWebSocket }).webSocket;
    await harness.sendFromClient(next.tokenHash, legacySocket, JSON.stringify({
      t: "register", name: "Other", tokenHash: next.tokenHash, hostKey: "legacy", proto: 1,
    }));
    const member = await harness.fetch(new Request(`https://relay.skykale.cn/c/${code}/ws/team`, {
      headers: { Upgrade: "websocket" },
    }));
    expect(member.status).toBe(101);
    expect(next.hostClient.parseFrames().at(-1)?.t).toBe("wopen");
    expect(legacySocket.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    harness.assertZeroStorageWrites();
  });

  it("checks the operator key independently of host identity on every register", async () => {
    const harness = new RelayTestHarness({ RELAY_REGISTRATION_KEY: " operator " });
    const hostKey = "b2".repeat(32);
    const proof = (await sha256Hex("xtwork-relay-v2:" + hostKey)).slice(0, 32);
    for (const code of ["legacy", "r2_" + proof]) {
      const initial = await harness.connectHost(code, { hostKey });
      expect(initial.hostClient.closed?.code).toBe(4003);
      const owner = await harness.connectHost(code, { hostKey, key: "operator" });
      expect(owner.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
      for (const options of [{ hostKey }, { hostKey, key: "other" }]) {
        const missing = await harness.connectHost(code, options);
        expect(missing.hostClient.closed?.code).toBe(4003);
        expect(owner.hostClient.closed).toBeNull();
      }
    }
    const invalid = await harness.connectHost("r2_" + proof, { hostKey: "wrong", key: "operator" });
    expect(invalid.hostClient.closed?.code).toBe(4003);
  });

  it("allows a valid worker registration key to replace a host with a different secret", async () => {
    const harness = new RelayTestHarness({ RELAY_REGISTRATION_KEY: "operator" });
    const first = await harness.connectHost("team", { key: "operator", hostKey: "first" });
    const second = await harness.connectHost("team", { key: "operator", hostKey: "next" });
    expect(second.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    expect(first.hostClient.closed?.code).toBe(WS_CLOSE_HOST_REPLACED);
  });

  it("rejects mismatched tokenHash, unsupported protocol, and unregistered host frames", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("strict-team", {
      register: false,
    });

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hres", id: "req-1", status: 200, headers: {} }),
    );
    expect(hostClient.parseFrames()[0]).toMatchObject({ t: "error", code: "not_registered" });
    expect(hostClient.closed?.code).toBe(WS_CLOSE_UNAUTHORIZED);

    const mismatch = await harness.connectHost("strict-team", { register: false });
    await harness.sendFromClient(
      tokenHash,
      mismatch.hostClient,
      JSON.stringify({ t: "register", tokenHash: "0".repeat(64), name: "X", proto: 1 }),
    );
    expect(mismatch.hostClient.parseFrames()[0]).toMatchObject({
      t: "error",
      code: "token_hash_mismatch",
    });
    expect(mismatch.hostClient.closed?.code).toBe(WS_CLOSE_FORBIDDEN);

    const badProto = await harness.connectHost("strict-team", { proto: 99 });
    expect(badProto.hostClient.parseFrames()[0]).toMatchObject({
      t: "error",
      code: "unsupported_protocol",
    });
    expect(badProto.hostClient.closed?.code).toBe(WS_CLOSE_UNSUPPORTED_PROTOCOL);
    harness.assertZeroStorageWrites();
  });

  it("replaces previous host with close code 4009 without disturbing the new host", async () => {
    const harness = new RelayTestHarness();
    const first = await harness.connectHost("replace-team");
    expect(first.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);

    const memberRes = await harness.fetch(
      new Request("https://relay.skykale.cn/c/replace-team/ws/team?token=xtm_1", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const oldMember = (memberRes as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    expect(memberRes.status).toBe(101);

    const pendingHttpPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/replace-team/api/team/ping"),
    );
    await Promise.resolve();

    const second = await harness.connectHost("replace-team");
    expect(second.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    expect(first.hostClient.closed).toEqual({
      code: WS_CLOSE_HOST_REPLACED,
      reason: "Replaced by newer host",
    });
    expect(oldMember.closed).toEqual({
      code: WS_CLOSE_SERVICE_RESTART,
      reason: "Team host replaced",
    });

    const staleHttpResponse = await pendingHttpPromise;
    expect(staleHttpResponse.status).toBe(503);

    const newMemberRes = await harness.fetch(
      new Request("https://relay.skykale.cn/c/replace-team/ws/team?token=xtm_2", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const newMember = (newMemberRes as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    expect(newMemberRes.status).toBe(101);

    await harness.closeFromClient(
      first.tokenHash,
      first.hostClient,
      WS_CLOSE_HOST_REPLACED,
      "Replaced by newer host",
    );
    expect(newMember.closed).toBeNull();
    expect(second.hostClient.closed).toBeNull();

    second.hostClient.clearReceived();
    await harness.sendFromClient(
      second.tokenHash,
      second.hostClient,
      JSON.stringify({
        t: "register",
        tokenHash: second.tokenHash,
        name: "Renamed Team",
        proto: RELAY_PROTOCOL_VERSION,
      }),
    );
    expect(second.hostClient.parseFrames()).toEqual([{ t: "registered", proto: 1 }]);
    expect(second.hostClient.closed).toBeNull();
    expect(newMember.closed).toBeNull();
    harness.assertZeroStorageWrites();
  });

  it("supports constructing TeamRelayRoom with global WebSocketRequestResponsePair", () => {
    const original = (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
    (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = FakeAutoResponsePair;
    try {
      const state = new FakeDurableObjectState();
      const env = { TEAM_RELAY_ROOM: {} as DurableObjectNamespace };
      new TeamRelayRoom(state as unknown as DurableObjectState, env);
      expect(state.autoResponsePair).toEqual(new FakeAutoResponsePair("ping", "pong"));
      expect(state.storageCalls).toBe(0);
    } finally {
      if (original === undefined) {
        delete (globalThis as Record<string, unknown>).WebSocketRequestResponsePair;
      } else {
        (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = original;
      }
    }
  });
});

describe("HTTP forwarding and streaming", () => {
  it("returns 503 when host is offline", async () => {
    const harness = new RelayTestHarness();
    const response = await harness.fetch(
      new Request("https://relay.skykale.cn/c/offline-code/api/team/ping"),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await response.json()).toEqual({ error: "Team host is offline" });
    harness.assertZeroStorageWrites();
  });

  it("forwards GET and POST requests with stripped inner paths and streams chunked responses", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("hostcode99");
    hostClient.clearReceived();

    const getPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/hostcode99/invite?code=inv1&lan=http://192.168.1.2:23111", {
        headers: {
          "X-Xtwork-Team-Token": "xtm_member",
          Connection: "keep-alive, x-custom-hop",
          "X-Custom-Hop": "drop-me",
        },
      }),
    );

    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });

    const getReq = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    expect(getReq.t).toBe("hreq");
    if (getReq.t !== "hreq") throw new Error("Expected hreq");
    expect(getReq.method).toBe("GET");
    expect(getReq.path).toBe("/invite?code=inv1&lan=http://192.168.1.2:23111");
    expect(getReq.headers["x-xtwork-team-token"]).toBe("xtm_member");
    expect(getReq.headers.connection).toBeUndefined();
    expect(getReq.headers["x-custom-hop"]).toBeUndefined();
    expect(getReq.b).toBeUndefined();

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hres",
        id: getReq.id,
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Transfer-Encoding": "chunked",
        },
      }),
    );

    const getResponse = await getPromise;
    expect(getResponse.status).toBe(200);
    expect(getResponse.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(getResponse.headers.get("Transfer-Encoding")).toBeNull();
    expect(getResponse.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const reader = getResponse.body!.getReader();
    const decoder = new TextDecoder();

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hchunk",
        id: getReq.id,
        b: bytesToBase64(new TextEncoder().encode("chunk-one:")),
      }),
    );
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    expect(decoder.decode(firstChunk.value)).toBe("chunk-one:");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hchunk",
        id: getReq.id,
        b: bytesToBase64(new TextEncoder().encode("chunk-two")),
      }),
    );
    const secondChunk = await reader.read();
    expect(secondChunk.done).toBe(false);
    expect(decoder.decode(secondChunk.value)).toBe("chunk-two");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hend", id: getReq.id }),
    );
    const endChunk = await reader.read();
    expect(endChunk.done).toBe(true);

    hostClient.clearReceived();
    const postPayload = JSON.stringify({ channelId: "general", text: "Hello @xiaotong" });
    const postPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/hostcode99/api/team/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(postPayload.length),
          Authorization: "Bearer xtm_secret",
        },
        body: postPayload,
      }),
    );

    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const postReq = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (postReq.t !== "hreq") throw new Error("Expected hreq");
    expect(postReq.method).toBe("POST");
    expect(postReq.path).toBe("/api/team/messages");
    expect(postReq.headers.authorization).toBe("Bearer xtm_secret");
    expect(new TextDecoder().decode(base64ToBytes(postReq.b!)!)).toBe(postPayload);

    const replyBody = JSON.stringify({ ok: true, seq: 42 });
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hres",
        id: postReq.id,
        status: 201,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hchunk",
        id: postReq.id,
        b: bytesToBase64(new TextEncoder().encode(replyBody)),
      }),
    );
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hend", id: postReq.id }),
    );

    const postResponse = await postPromise;
    expect(postResponse.status).toBe(201);
    expect(await postResponse.json()).toEqual({ ok: true, seq: 42 });
    harness.assertZeroStorageWrites();
  });

  it("handles bare /c/<code> root path and 204 responses", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("root-code");
    hostClient.clearReceived();

    const promise = harness.fetch(new Request("https://relay.skykale.cn/c/root-code"));
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const req = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (req.t !== "hreq") throw new Error("Expected hreq");
    expect(req.path).toBe("/");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hres", id: req.id, status: 204, headers: {} }),
    );
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hend", id: req.id }),
    );

    const res = await promise;
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    harness.assertZeroStorageWrites();
  });

  it("propagates herr before and after hres", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("err-team");
    hostClient.clearReceived();

    const preErrPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/err-team/api/team/channels"),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const req1 = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (req1.t !== "hreq") throw new Error("Expected hreq");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "herr", id: req1.id, status: 401, message: "Member revoked" }),
    );
    const preErrRes = await preErrPromise;
    expect(preErrRes.status).toBe(401);
    expect(await preErrRes.json()).toEqual({ error: "Member revoked" });

    hostClient.clearReceived();
    const midErrPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/err-team/api/team/stream"),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const req2 = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (req2.t !== "hreq") throw new Error("Expected hreq");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hres", id: req2.id, status: 200, headers: { "Content-Type": "text/plain" } }),
    );
    const streamRes = await midErrPromise;
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "herr", id: req2.id, message: "Upstream reset" }),
    );
    await expect(streamRes.text()).rejects.toThrow("Upstream reset");
    harness.assertZeroStorageWrites();
  });

  it("sends hcancel and returns 504 on HTTP timeout, and sends hcancel on client abort", async () => {
    const harness = new RelayTestHarness({ RELAY_HTTP_TIMEOUT_MS: "80" });
    const { tokenHash, hostClient } = await harness.connectHost("timeout-team");
    hostClient.clearReceived();

    const timeoutRes = await harness.fetch(
      new Request("https://relay.skykale.cn/c/timeout-team/api/team/slow"),
    );
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toEqual({ error: "Team host timed out" });
    const frames = hostClient.parseFrames();
    const hreq = frames.find((frame) => frame.t === "hreq");
    const hcancel = frames.find((frame) => frame.t === "hcancel");
    expect(hreq?.t).toBe("hreq");
    expect(hcancel).toEqual({ t: "hcancel", id: hreq?.t === "hreq" ? hreq.id : "" });

    hostClient.clearReceived();
    const controller = new AbortController();
    const abortPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/timeout-team/api/team/abort-me", {
        signal: controller.signal,
      }),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const abortReq = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    controller.abort();
    const abortRes = await abortPromise;
    expect(abortRes.status).toBe(499);
    expect(hostClient.parseFrames()).toContainEqual({
      t: "hcancel",
      id: abortReq.t === "hreq" ? abortReq.id : "",
    });

    hostClient.clearReceived();
    const cancelStreamPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/timeout-team/api/team/stream-cancel"),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const streamReq = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (streamReq.t !== "hreq") throw new Error("Expected hreq");
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hres", id: streamReq.id, status: 200, headers: { "Content-Type": "text/event-stream" } }),
    );
    const streamResponse = await cancelStreamPromise;
    const reader = streamResponse.body!.getReader();
    await reader.cancel();
    expect(hostClient.parseFrames()).toContainEqual({ t: "hcancel", id: streamReq.id });
    harness.assertZeroStorageWrites();
  });

  it("buffers unknown lengths for v1 hosts without streaming and refuses oversized classic frames", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("classic");
    harness.simulateHibernation(tokenHash);
    hostClient.clearReceived();
    const url = "https://relay.test/c/classic/upload";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const length of [4, 30, 7]) controller.enqueue(new Uint8Array(length).fill(65));
        controller.close();
      },
    });
    const first = harness.fetch(new Request(url, { method: "POST", body, duplex: "half" } as RequestInit));
    await vi.waitFor(() => expect(hostClient.received).toHaveLength(1));
    const [frame] = hostClient.parseFrames();
    if (frame?.t !== "hreq") throw new Error("Missing legacy request");
    expect(frame.streamed).toBeUndefined();
    expect(frame.b).toBe(btoa("A".repeat(41)));
    await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hres", id: frame.id, status: 204, headers: {} }));
    expect((await first).status).toBe(204);
    hostClient.clearReceived();
    const large = new Uint8Array(MAX_LEGACY_REQUEST_BODY_BYTES + 1);
    for (const headers of [new Headers(), new Headers({ "Content-Length": String(large.length) })]) {
      expect((await harness.fetch(new Request(url, { method: "POST", headers, body: large }))).status).toBe(413);
    }
    expect(hostClient.parseFrames().some((part) => part.t === "hreq")).toBe(false);
  });

  it("sends multi-megabyte uploads in ordered bounded frames and leaves small requests intact", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("uploads", { capabilities: ["hreq_stream"] });
    harness.simulateHibernation(tokenHash);
    for (const size of [48 * 1024, 2 * 1024 * 1024 + 1]) {
      hostClient.clearReceived();
      const bytes = new Uint8Array(size).map((_, i) => i % 253);
      const response = harness.fetch(new Request("https://relay.skykale.cn/c/uploads/api/team/submit", {
        method: "POST", body: bytes, headers: { "Content-Length": String(size) },
      }));
      await vi.waitFor(() => expect(hostClient.received.length).toBeGreaterThan(0));
      const [req, ...parts] = hostClient.parseFrames();
      if (req?.t !== "hreq") throw new Error("Missing request");
      if (size === 48 * 1024) {
        expect(req.b).toBe(bytesToBase64(bytes));
        expect(parts).toHaveLength(0);
      } else {
        expect(req.streamed).toBe(true);
        expect(req.b).toBeUndefined();
        expect(parts.pop()).toEqual({ t: "hreq_end", id: req.id });
        const chunks = parts.map((part) => {
          if (part.t !== "hreq_chunk" || part.id !== req.id) throw new Error("Wrong chunk");
          expect(part.b.length).toBeLessThanOrEqual(64 * 1024);
          return part.b;
        });
        expect(chunks.join("")).toBe(bytesToBase64(bytes));
      }
      await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hres", id: req.id, status: 204, headers: {} }));
      expect((await response).status).toBe(204);
    }
  });

  it("forwards bounded chunks before an unknown-length body ends and cancels stalled readers", async () => {
    const harness = new RelayTestHarness({ RELAY_HTTP_TIMEOUT_MS: "350" });
    const { hostClient } = await harness.connectHost("stream", { capabilities: ["hreq_stream"] });
    hostClient.clearReceived();
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(HTTP_CHUNK_BYTES + 1)); },
      cancel,
    });
    const response = harness.fetch(new Request("https://relay.test/c/stream/upload", {
      method: "POST", body, duplex: "half",
    } as RequestInit));
    await vi.waitFor(() => expect(hostClient.received).toHaveLength(3));
    const [start, ...chunks] = hostClient.parseFrames();
    expect(start).toMatchObject({ t: "hreq", streamed: true });
    expect(chunks.map((chunk) => chunk.t === "hreq_chunk" && base64ToBytes(chunk.b)?.length))
      .toEqual([HTTP_CHUNK_BYTES, 1]);
    expect((await response).status).toBe(504);
    expect(cancel).toHaveBeenCalledOnce();
    expect(hostClient.parseFrames().at(-1)).toMatchObject({ t: "hcancel" });
  });

  it("reserves room upload bytes until completion or cancellation", async () => {
    const harness = new RelayTestHarness();
    const { hostClient, tokenHash } = await harness.connectHost("busy", { capabilities: ["hreq_stream"] });
    hostClient.clearReceived();
    const abort = new AbortController();
    const url = "https://relay.test/c/busy/upload";
    const first = harness.fetch(new Request(url, {
      method: "POST", signal: abort.signal, headers: { "Content-Length": String(MAX_HTTP_REQUEST_BODY_BYTES) },
      body: new ReadableStream<Uint8Array>(), duplex: "half",
    } as RequestInit));
    await vi.waitFor(() => expect(hostClient.parseFrames()[0]).toMatchObject({ t: "hreq", streamed: true }));
    const small = () => harness.fetch(new Request(url, {
      method: "POST", body: "a", headers: { "Content-Length": "1" },
    }));
    expect((await small()).status).toBe(429);
    expect((await harness.fetch(new Request(url, { method: "POST", body: "b" }))).status).toBe(429);
    abort.abort();
    expect((await first).status).toBe(499);
    hostClient.clearReceived();
    const next = small();
    await vi.waitFor(() => expect(hostClient.parseFrames()[0]).toMatchObject({ t: "hreq", b: "YQ==" }));
    const req = hostClient.parseFrames()[0];
    if (req?.t !== "hreq") throw new Error("Missing request");
    await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hres", id: req.id, status: 204, headers: {} }));
    expect((await next).status).toBe(204);
  });

  it("retains upload reservations after hreq_end until the host response finishes", async () => {
    const harness = new RelayTestHarness();
    const { hostClient, tokenHash } = await harness.connectHost("slow", { capabilities: ["hreq_stream"] });
    hostClient.clearReceived();
    const url = "https://relay.test/c/slow/upload";
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(HTTP_CHUNK_BYTES);
        for (let size = 0; size < MAX_HTTP_REQUEST_BODY_BYTES; size += chunk.length) controller.enqueue(chunk);
        controller.close();
      },
    });
    const first = harness.fetch(new Request(url, { method: "POST", body, duplex: "half" } as RequestInit));
    await vi.waitFor(() => expect(hostClient.received.at(-1)).toContain("hreq_end"), { timeout: 5000 });
    const frame = parseRelayControlFrame(hostClient.received[0]);
    if (frame?.t !== "hreq") throw new Error("Missing upload");
    hostClient.clearReceived();
    const small = () => harness.fetch(new Request(url, {
      method: "POST", body: "x", headers: { "Content-Length": "1" },
    }));
    expect((await small()).status).toBe(429);
    await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hres", id: frame.id, status: 200, headers: {} }));
    const response = await first;
    expect((await small()).status).toBe(429);
    await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hend", id: frame.id }));
    expect(await response.text()).toBe("");
    hostClient.clearReceived();
    const next = small();
    await vi.waitFor(() => expect(hostClient.parseFrames()[0]).toMatchObject({ t: "hreq", b: "eA==" }));
    const req = hostClient.parseFrames()[0];
    if (req?.t !== "hreq") throw new Error("Missing follow-up");
    await harness.sendFromClient(tokenHash, hostClient, JSON.stringify({ t: "hres", id: req.id, status: 204, headers: {} }));
    expect((await next).status).toBe(204);
  });

  it("rejects HTTP bodies over 24MiB with 413 and enforces per-room sliding-window rate limits", async () => {
    const harness = new RelayTestHarness({ RELAY_RATE_LIMIT_PER_MINUTE: "3" });
    const { tokenHash, hostClient } = await harness.connectHost("limits-team", { capabilities: ["hreq_stream"] });
    hostClient.clearReceived();

    const oversized = await harness.fetch(
      new Request("https://relay.skykale.cn/c/limits-team/api/team/upload", {
        method: "POST",
        headers: { "Content-Length": String(MAX_HTTP_REQUEST_BODY_BYTES + 1) },
        body: "tiny",
      }),
    );
    expect(oversized.status).toBe(413);
    expect(hostClient.parseFrames().filter((frame) => frame.t === "hreq")).toHaveLength(0);

    const chunk = new Uint8Array(1024 * 1024);
    let emitted = 0;
    const streamedBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted < 25) {
          emitted += 1;
          controller.enqueue(chunk);
        } else {
          controller.close();
        }
      },
    });
    const oversizedStreamInit = {
      method: "POST",
      body: streamedBody,
      duplex: "half",
    } as RequestInit;
    const oversizedStream = await harness.fetch(
      new Request("https://relay.skykale.cn/c/limits-team/api/team/upload-stream", oversizedStreamInit),
    );
    expect(oversizedStream.status).toBe(413);
    const oversizedFrames = hostClient.parseFrames();
    expect(oversizedFrames[0]).toMatchObject({ t: "hreq", streamed: true });
    expect(oversizedFrames.at(-1)).toMatchObject({ t: "hcancel" });
    expect(oversizedFrames.some((frame) => frame.t === "hreq_end")).toBe(false);

    const okRequest = async () => {
      hostClient.clearReceived();
      const promise = harness.fetch(
        new Request("https://relay.skykale.cn/c/limits-team/api/team/ping"),
      );
      await vi.waitFor(() => {
        expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
      });
      const req = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
      if (req.t !== "hreq") throw new Error("Expected hreq");
      await harness.sendFromClient(
        tokenHash,
        hostClient,
        JSON.stringify({ t: "hres", id: req.id, status: 200, headers: {} }),
      );
      await harness.sendFromClient(
        tokenHash,
        hostClient,
        JSON.stringify({ t: "hend", id: req.id }),
      );
      return promise;
    };

    const res2 = await okRequest();
    expect(res2.status).toBe(200);

    const limited = await harness.fetch(
      new Request("https://relay.skykale.cn/c/limits-team/api/team/ping"),
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBeTruthy();

    harness.advanceTime(61_000);
    const recovered = await okRequest();
    expect(recovered.status).toBe(200);
    harness.assertZeroStorageWrites();
  });
});

describe("member WebSocket tunneling and host disconnect", () => {
  it("returns 503 for member WS upgrade when host is offline", async () => {
    const harness = new RelayTestHarness();
    const response = await harness.fetch(
      new Request("https://relay.skykale.cn/c/no-host/ws/team?token=xtm_1", {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Team host is offline" });
    harness.assertZeroStorageWrites();
  });

  it("relays text and binary wmsg bidirectionally and preserves host-initiated wclose 4001", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("ws-team");
    hostClient.clearReceived();

    const upgradeRes = await harness.fetch(
      new Request("https://relay.skykale.cn/c/ws-team/ws/team?token=xtm_alice", {
        headers: {
          Upgrade: "websocket",
          Origin: "https://desktop.xtwork.local",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "X-Xtwork-Client": "desktop",
        },
      }),
    );
    expect(upgradeRes.status).toBe(101);
    const memberClient = (upgradeRes as unknown as { readonly webSocket: FakeWebSocket }).webSocket;

    const wopen = hostClient.parseFrames().find((frame) => frame.t === "wopen");
    expect(wopen).toBeDefined();
    if (!wopen || wopen.t !== "wopen") throw new Error("Expected wopen");
    expect(wopen.path).toBe("/ws/team?token=xtm_alice");
    expect(wopen.headers?.["x-xtwork-client"]).toBe("desktop");
    expect(wopen.headers?.["sec-websocket-key"]).toBeUndefined();

    const roomEntry = harness.rooms.get(tokenHash)!;
    const memberServer = memberClient.peer!;
    expect(roomEntry.state.getTags(memberServer as unknown as WebSocket)).toContain(`member:${wopen.id}`);

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "wopened", id: wopen.id }),
    );

    hostClient.clearReceived();
    await harness.sendFromClient(tokenHash, memberClient, JSON.stringify({ type: "ping_team" }));
    expect(hostClient.parseFrames()).toEqual([
      { t: "wmsg", id: wopen.id, s: JSON.stringify({ type: "ping_team" }) },
    ]);

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "wmsg", id: wopen.id, s: JSON.stringify({ type: "team_hello" }) }),
    );
    expect(memberClient.received).toEqual([JSON.stringify({ type: "team_hello" })]);

    hostClient.clearReceived();
    const binaryFromMember = new Uint8Array([10, 20, 30, 40]);
    await harness.sendFromClient(tokenHash, memberClient, binaryFromMember);
    expect(hostClient.parseFrames()).toEqual([
      { t: "wmsg", id: wopen.id, b: bytesToBase64(binaryFromMember) },
    ]);

    memberClient.clearReceived();
    const binaryFromHost = new Uint8Array([99, 100, 101]);
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "wmsg", id: wopen.id, b: bytesToBase64(binaryFromHost) }),
    );
    expect(memberClient.received).toEqual([binaryFromHost]);

    hostClient.clearReceived();
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "wclose", id: wopen.id, code: 4001, reason: "Member revoked" }),
    );
    expect(memberClient.closed).toEqual({ code: 4001, reason: "Member revoked" });

    await harness.closeFromClient(tokenHash, memberClient, 4001, "Member revoked");
    expect(hostClient.parseFrames().filter((frame) => frame.t === "wclose")).toHaveLength(0);
    harness.assertZeroStorageWrites();
  });

  it("maps werr status to member WS close code and notifies host on member disconnect", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("ws-close-team");
    hostClient.clearReceived();

    const m1Res = await harness.fetch(
      new Request("https://relay.skykale.cn/c/ws-close-team/ws/team?token=xtm_1", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const m1 = (m1Res as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    const wopen1 = hostClient.parseFrames().find((frame) => frame.t === "wopen")!;
    if (wopen1.t !== "wopen") throw new Error("Expected wopen");

    hostClient.clearReceived();
    await harness.closeFromClient(tokenHash, m1, 1000, "User left");
    expect(hostClient.parseFrames()).toEqual([
      { t: "wclose", id: wopen1.id, code: 1000, reason: "User left" },
    ]);

    hostClient.clearReceived();
    const m2Res = await harness.fetch(
      new Request("https://relay.skykale.cn/c/ws-close-team/ws/team?token=xtm_bad", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const m2 = (m2Res as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    const wopen2 = hostClient.parseFrames().find((frame) => frame.t === "wopen")!;
    if (wopen2.t !== "wopen") throw new Error("Expected wopen");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "werr", id: wopen2.id, status: 403, message: "Invalid member token" }),
    );
    expect(m2.closed).toEqual({ code: WS_CLOSE_UNAUTHORIZED, reason: "Invalid member token" });
    harness.assertZeroStorageWrites();
  });

  it("closes all member WS with 1012 and fails all pending HTTP promises with 503 on host crash", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("crash-team");

    const m1Res = await harness.fetch(
      new Request("https://relay.skykale.cn/c/crash-team/ws/team?token=xtm_1", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const m2Res = await harness.fetch(
      new Request("https://relay.skykale.cn/c/crash-team/ws/team?token=xtm_2", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const m1 = (m1Res as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    const m2 = (m2Res as unknown as { readonly webSocket: FakeWebSocket }).webSocket;

    const http1 = harness.fetch(
      new Request("https://relay.skykale.cn/c/crash-team/api/team/status"),
    );
    const http2 = harness.fetch(
      new Request("https://relay.skykale.cn/c/crash-team/api/team/messages", {
        method: "POST",
        body: JSON.stringify({ text: "hello" }),
      }),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().filter((frame) => frame.t === "hreq")).toHaveLength(2);
    });

    await harness.errorFromClient(tokenHash, hostClient);

    expect(m1.closed).toEqual({
      code: WS_CLOSE_SERVICE_RESTART,
      reason: "Team host disconnected",
    });
    expect(m2.closed).toEqual({
      code: WS_CLOSE_SERVICE_RESTART,
      reason: "Team host disconnected",
    });

    const [r1, r2] = await Promise.all([http1, http2]);
    expect(r1.status).toBe(503);
    expect(await r1.json()).toEqual({ error: "Team host disconnected" });
    expect(r2.status).toBe(503);
    expect(await r2.json()).toEqual({ error: "Team host disconnected" });
    harness.assertZeroStorageWrites();
  });

  it("recovers seamlessly after Durable Object hibernation with zero storage writes", async () => {
    const harness = new RelayTestHarness();
    const { tokenHash, hostClient } = await harness.connectHost("hibernate-team");
    hostClient.clearReceived();

    const memberRes = await harness.fetch(
      new Request("https://relay.skykale.cn/c/hibernate-team/ws/team?token=xtm_hib", {
        headers: { Upgrade: "websocket" },
      }),
    );
    const memberClient = (memberRes as unknown as { readonly webSocket: FakeWebSocket }).webSocket;
    const wopen = hostClient.parseFrames().find((frame) => frame.t === "wopen")!;
    if (wopen.t !== "wopen") throw new Error("Expected wopen");

    harness.simulateHibernation(tokenHash);
    hostClient.clearReceived();
    memberClient.clearReceived();

    await harness.sendFromClient(tokenHash, memberClient, "after-hibernation-from-member");
    expect(hostClient.parseFrames()).toEqual([
      { t: "wmsg", id: wopen.id, s: "after-hibernation-from-member" },
    ]);

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "wmsg", id: wopen.id, s: "after-hibernation-from-host" }),
    );
    expect(memberClient.received).toEqual(["after-hibernation-from-host"]);

    hostClient.clearReceived();
    const httpPromise = harness.fetch(
      new Request("https://relay.skykale.cn/c/hibernate-team/api/team/ping"),
    );
    await vi.waitFor(() => {
      expect(hostClient.parseFrames().some((frame) => frame.t === "hreq")).toBe(true);
    });
    const req = hostClient.parseFrames().find((frame) => frame.t === "hreq")!;
    if (req.t !== "hreq") throw new Error("Expected hreq");

    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hres", id: req.id, status: 200, headers: { "Content-Type": "application/json" } }),
    );
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({
        t: "hchunk",
        id: req.id,
        b: bytesToBase64(new TextEncoder().encode(JSON.stringify({ ok: true }))),
      }),
    );
    await harness.sendFromClient(
      tokenHash,
      hostClient,
      JSON.stringify({ t: "hend", id: req.id }),
    );
    const httpRes = await httpPromise;
    expect(httpRes.status).toBe(200);
    expect(await httpRes.json()).toEqual({ ok: true });
    harness.assertZeroStorageWrites();
  });
});
