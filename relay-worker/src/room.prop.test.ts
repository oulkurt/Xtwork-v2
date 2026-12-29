import { describe, expect, it } from "vitest";
import {
  MAX_HTTP_REQUEST_BODY_BYTES,
  RELAY_PROTOCOL_VERSION,
  WS_CLOSE_FORBIDDEN,
  parseRelayControlFrame,
  sha256Hex,
  type RelayControlFrame,
} from "./protocol.ts";
import { TeamRelayRoom, type RelayEnv } from "./room.ts";
import worker from "./worker.ts";

function resolveSeed(fallback: number): number {
  const raw = process.env.XTWORK_PROP_SEED;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed)) return parsed >>> 0;
  }
  return fallback >>> 0;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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

  send(payload: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState >= 2) throw new Error("Socket is not open");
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
  }

  serializeAttachment(value: unknown): void {
    this.serializedAttachment = JSON.stringify(value);
  }

  deserializeAttachment(): unknown {
    return this.serializedAttachment === null ? undefined : JSON.parse(this.serializedAttachment);
  }

  parseFrames(): RelayControlFrame[] {
    const out: RelayControlFrame[] = [];
    for (const item of this.received) {
      if (typeof item !== "string") continue;
      const parsed = parseRelayControlFrame(item);
      if (parsed) out.push(parsed);
    }
    return out;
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
  storageCalls = 0;

  readonly storage = {
    get: async () => {
      this.storageCalls += 1;
      throw new Error("storage forbidden");
    },
    put: async () => {
      this.storageCalls += 1;
      throw new Error("storage forbidden");
    },
    delete: async () => {
      this.storageCalls += 1;
      throw new Error("storage forbidden");
    },
    list: async () => {
      this.storageCalls += 1;
      throw new Error("storage forbidden");
    },
  };

  setWebSocketAutoResponse(): void {}
  getWebSocketAutoResponse(): null {
    return null;
  }

  acceptWebSocket(ws: WebSocket, tags: string[] = []): void {
    this.sockets.set(ws as unknown as FakeWebSocket, [...tags]);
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

class PropRelayHarness {
  readonly rooms = new Map<string, { readonly state: FakeDurableObjectState; room: TeamRelayRoom }>();
  readonly env: RelayEnv;
  private nowMs = 1_700_000_000_000;
  private idCounter = 0;

  constructor(envOverrides: Partial<Omit<RelayEnv, "TEAM_RELAY_ROOM">> = {}) {
    const namespace = {
      idFromName: (name: string) => ({ toString: () => name }) as unknown as DurableObjectId,
      get: (id: DurableObjectId) => {
        const entry = this.getOrCreateRoom(id.toString());
        return {
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            return entry.room.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;
    this.env = { TEAM_RELAY_ROOM: namespace, ...envOverrides };
  }

  getOrCreateRoom(name: string): { readonly state: FakeDurableObjectState; room: TeamRelayRoom } {
    const existing = this.rooms.get(name);
    if (existing) return existing;
    const state = new FakeDurableObjectState();
    const entry = { state, room: this.makeRoom(state) };
    this.rooms.set(name, entry);
    return entry;
  }

  hibernate(name: string): void {
    const entry = this.rooms.get(name);
    if (!entry) throw new Error(`missing room ${name}`);
    entry.room = this.makeRoom(entry.state);
  }

  private makeRoom(state: FakeDurableObjectState): TeamRelayRoom {
    return new TeamRelayRoom(state as unknown as DurableObjectState, this.env, {
      createWebSocketPair: () =>
        createLinkedPair() as unknown as { readonly 0: WebSocket; readonly 1: WebSocket },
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
        return `req-${this.idCounter}`;
      },
    });
  }

  async fetch(req: Request): Promise<Response> {
    return worker.fetch!(
      req as unknown as Parameters<NonNullable<ExportedHandler<RelayEnv>["fetch"]>>[0],
      this.env,
      {} as ExecutionContext,
    );
  }

  async connectHostSocket(code: string): Promise<{
    readonly roomName: string;
    readonly tokenHash: string;
    readonly client: FakeWebSocket;
  }> {
    const tokenHash = await sha256Hex(code);
    const v2 = /^r2_[0-9a-f]{32}$/.test(code);
    const roomName = v2 ? `v2:${code.slice(3)}` : tokenHash;
    const thParam = v2 ? code : tokenHash;
    const res = await this.fetch(
      new Request(`https://relay.test/agent?th=${encodeURIComponent(thParam)}`, {
        headers: { Upgrade: "websocket" },
      }),
    );
    expect(res.status).toBe(101);
    const client = (res as unknown as { webSocket: FakeWebSocket }).webSocket;
    return { roomName, tokenHash, client };
  }

  send(roomName: string, client: FakeWebSocket, frame: RelayControlFrame): Promise<void> {
    const entry = this.rooms.get(roomName)!;
    return entry.room.webSocketMessage(
      client.peer as unknown as WebSocket,
      JSON.stringify(frame),
    );
  }

  close(roomName: string, client: FakeWebSocket, code = 1000, reason = ""): Promise<void> {
    const entry = this.rooms.get(roomName)!;
    client.readyState = 3;
    client.peer!.readyState = 3;
    return entry.room.webSocketClose(client.peer as unknown as WebSocket, code, reason, true);
  }
}

describe("relay-worker room property tests", () => {
  it("property: v2 room proof binding holds across disconnect and hibernation with zero DO storage calls", async () => {
    const seed = resolveSeed(0x63001);
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 80; iter += 1) {
      const harness = new PropRelayHarness();
      const hostKey = `hk-${seed}-${iter}-${Math.floor(rng() * 1e9)}`;
      const attackerKey = `${hostKey}-evil`;
      const proof = (await sha256Hex(`xtwork-relay-v2:${hostKey}`)).slice(0, 32);
      const code = `r2_${proof}`;

      const first = await harness.connectHostSocket(code);
      await harness.send(first.roomName, first.client, {
        t: "register",
        tokenHash: first.tokenHash,
        name: "Team",
        hostKey,
        proto: RELAY_PROTOCOL_VERSION,
      });
      expect(
        first.client.parseFrames().some((f) => f.t === "registered"),
        `seed=${seed} iter=${iter} valid hostKey failed register`,
      ).toBe(true);

      await harness.close(first.roomName, first.client);
      if (rng() < 0.5) harness.hibernate(first.roomName);

      const attacker = await harness.connectHostSocket(code);
      await harness.send(attacker.roomName, attacker.client, {
        t: "register",
        tokenHash: attacker.tokenHash,
        name: "Evil",
        ...(rng() < 0.5 ? { hostKey: attackerKey } : {}),
        proto: RELAY_PROTOCOL_VERSION,
      });
      expect(
        attacker.client.closed?.code,
        `seed=${seed} iter=${iter} attacker was not rejected with 4003`,
      ).toBe(WS_CLOSE_FORBIDDEN);

      const reconnect = await harness.connectHostSocket(code);
      await harness.send(reconnect.roomName, reconnect.client, {
        t: "register",
        tokenHash: reconnect.tokenHash,
        name: "Team",
        hostKey,
        proto: RELAY_PROTOCOL_VERSION,
      });
      expect(
        reconnect.client.parseFrames().some((f) => f.t === "registered"),
        `seed=${seed} iter=${iter} legitimate reconnect failed`,
      ).toBe(true);
      expect(harness.rooms.get(first.roomName)!.state.storageCalls).toBe(0);
    }
  });

  it("property: upload byte reservation stays within [0, 24 MiB] and drains to 0 across random outcomes", async () => {
    const seed = resolveSeed(0x63002);
    const rng = mulberry32(seed);
    const harness = new PropRelayHarness();
    const hostKey = `hk-budget-${seed}`;
    const proof = (await sha256Hex(`xtwork-relay-v2:${hostKey}`)).slice(0, 32);
    const code = `r2_${proof}`;

    const conn = await harness.connectHostSocket(code);
    await harness.send(conn.roomName, conn.client, {
      t: "register",
      tokenHash: conn.tokenHash,
      name: "BudgetTeam",
      hostKey,
      capabilities: ["hreq_stream"],
      proto: RELAY_PROTOCOL_VERSION,
    });
    conn.client.received.length = 0;

    const room = harness.rooms.get(conn.roomName)!.room as unknown as {
      inflightRequestBytes: number;
      pendingHttp: Map<string, { bytesReserved: number }>;
    };

    for (let iter = 0; iter < 60; iter += 1) {
      const size = 64 + Math.floor(rng() * 4096);
      const body = new Uint8Array(size);
      body.fill(iter & 0xff);
      const ac = new AbortController();
      const responsePromise = harness.fetch(
        new Request(`https://relay.test/c/${code}/api/team/channels/general/submit`, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream", "Content-Length": String(size) },
          body,
          signal: ac.signal,
        }),
      );

      let hreq: Extract<RelayControlFrame, { readonly t: "hreq" }> | undefined;
      for (let wait = 0; wait < 50; wait += 1) {
        const frames = conn.client.parseFrames();
        hreq = frames.find(
          (f): f is Extract<RelayControlFrame, { readonly t: "hreq" }> => f.t === "hreq",
        );
        if (hreq) break;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      expect(hreq, `seed=${seed} iter=${iter} missing hreq`).toBeDefined();
      conn.client.received.length = 0;

      const sumReserved = [...room.pendingHttp.values()].reduce((acc, e) => acc + e.bytesReserved, 0);
      expect(room.inflightRequestBytes, `seed=${seed} iter=${iter} inflight mismatch`).toBe(sumReserved);
      expect(room.inflightRequestBytes).toBeGreaterThanOrEqual(0);
      expect(room.inflightRequestBytes).toBeLessThanOrEqual(MAX_HTTP_REQUEST_BODY_BYTES);

      const outcome = Math.floor(rng() * 4);
      if (outcome === 0) {
        await harness.send(conn.roomName, conn.client, {
          t: "hres",
          id: hreq!.id,
          status: 204,
          headers: {},
        });
      } else if (outcome === 1) {
        await harness.send(conn.roomName, conn.client, {
          t: "hres",
          id: hreq!.id,
          status: 200,
          headers: { "content-type": "application/json" },
        });
        await harness.send(conn.roomName, conn.client, { t: "hend", id: hreq!.id });
      } else if (outcome === 2) {
        await harness.send(conn.roomName, conn.client, {
          t: "herr",
          id: hreq!.id,
          status: 502,
          message: "upstream failed",
        });
      } else {
        ac.abort();
      }

      const resp = await responsePromise;
      await resp.arrayBuffer();
      expect(room.inflightRequestBytes, `seed=${seed} iter=${iter} leaked bytes after outcome=${outcome}`).toBe(0);
      expect(room.pendingHttp.size, `seed=${seed} iter=${iter} leaked pendingHttp entry`).toBe(0);
    }
  });

  it("property: concurrent host register never deadlocks when active host disconnects mid-handshake", async () => {
    const seed = resolveSeed(0x63003);
    const rng = mulberry32(seed);

    for (let iter = 0; iter < 50; iter += 1) {
      const harness = new PropRelayHarness();
      const hostKey = `hk-race-${seed}-${iter}`;
      const code = `legacy_race_${seed}_${iter}`;

      const hostA = await harness.connectHostSocket(code);
      await harness.send(hostA.roomName, hostA.client, {
        t: "register",
        tokenHash: hostA.tokenHash,
        name: "HostA",
        hostKey,
        proto: RELAY_PROTOCOL_VERSION,
      });
      expect(hostA.client.parseFrames().some((f) => f.t === "registered")).toBe(true);

      const hostB = await harness.connectHostSocket(code);
      const useValidKey = rng() < 0.7;
      const regPromise = harness.send(hostB.roomName, hostB.client, {
        t: "register",
        tokenHash: hostB.tokenHash,
        name: "HostB",
        hostKey: useValidKey ? hostKey : `${hostKey}-wrong`,
        proto: RELAY_PROTOCOL_VERSION,
      });

      const ticks = Math.floor(rng() * 4);
      for (let t = 0; t < ticks; t += 1) {
        await Promise.resolve();
      }
      await harness.close(hostA.roomName, hostA.client, 1001, "disconnect mid-register");
      await regPromise;

      const gotRegistered = hostB.client.parseFrames().some((f) => f.t === "registered");
      const gotClosed = hostB.client.closed !== null;
      expect(
        gotRegistered || gotClosed,
        `seed=${seed} iter=${iter} hostB deadlocked with neither registered nor closed`,
      ).toBe(true);
      if (useValidKey) {
        expect(gotRegistered, `seed=${seed} iter=${iter} valid hostB should register after hostA disconnect`).toBe(true);
      }
    }
  });
});
