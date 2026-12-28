import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import {
  buildTeamInviteLink,
  type TeamWireEvent,
} from "../overlay/files/packages/shared/src/xtworkTeam.ts";
import { TeamClient, TeamClientError } from "../overlay/files/apps/server/src/xtwork/teamClient.ts";
import { TeamHost } from "../overlay/files/apps/server/src/xtwork/teamHost.ts";
import { TeamRelayClient } from "../overlay/files/apps/server/src/xtwork/teamRelayClient.ts";
import { sha256Hex, TeamStore } from "../overlay/files/apps/server/src/xtwork/teamStore.ts";
import { acceptTeamWsUpgrade, type TeamWsConnection } from "../overlay/files/apps/server/src/xtwork/teamWs.ts";
import { TeamRelayRoom, type RelayEnv } from "../relay-worker/src/room.ts";
import worker from "../relay-worker/src/worker.ts";

class BridgedSocket {
  readyState = 1;
  private serializedAttachment: string | null = null;
  onSend?: (payload: string | ArrayBuffer | ArrayBufferView) => void;
  onClose?: (code: number, reason: string) => void;

  send(payload: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState >= 2) {
      throw new Error("Socket is closed");
    }
    this.onSend?.(payload);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 3) return;
    this.readyState = 3;
    this.onClose?.(code, reason);
  }

  serializeAttachment(value: unknown): void {
    this.serializedAttachment = JSON.stringify(value);
  }

  deserializeAttachment(): unknown {
    return this.serializedAttachment === null ? undefined : JSON.parse(this.serializedAttachment);
  }
}

class InMemoryDurableObjectState {
  readonly sockets = new Map<BridgedSocket, string[]>();
  autoResponse: { readonly request: string; readonly response: string } | null = null;
  storageCalls = 0;

  readonly storage = {
    get: async () => {
      this.storageCalls += 1;
      throw new Error("Unexpected storage.get");
    },
    put: async () => {
      this.storageCalls += 1;
      throw new Error("Unexpected storage.put");
    },
    delete: async () => {
      this.storageCalls += 1;
      throw new Error("Unexpected storage.delete");
    },
  };

  acceptWebSocket(ws: BridgedSocket, tags: string[] = []): void {
    this.sockets.set(ws, [...tags]);
  }

  getWebSockets(tag?: string): BridgedSocket[] {
    const out: BridgedSocket[] = [];
    for (const [ws, tags] of this.sockets.entries()) {
      if (ws.readyState >= 3) continue;
      if (tag === undefined || tags.includes(tag)) {
        out.push(ws);
      }
    }
    return out;
  }

  getTags(ws: BridgedSocket): string[] {
    return this.sockets.get(ws) ?? [];
  }

  setWebSocketAutoResponse(pair: { readonly request: string; readonly response: string }): void {
    this.autoResponse = pair;
  }
}

interface ActivePair {
  readonly client: BridgedSocket;
  readonly server: BridgedSocket;
}

async function startRealRelayWorkerServer(registrationKey?: string) {
  const rooms = new Map<string, { readonly room: TeamRelayRoom; readonly state: InMemoryDurableObjectState }>();
  const upgradeToRoom = new WeakMap<BridgedSocket, { readonly room: TeamRelayRoom; readonly state: InMemoryDurableObjectState; readonly server: BridgedSocket }>();
  const upgradeResponses = new Map<string, BridgedSocket>();
  let upgradeSeq = 0;

  const env: RelayEnv = {
    ...(registrationKey ? { RELAY_REGISTRATION_KEY: registrationKey } : {}),
    TEAM_RELAY_ROOM: {
      idFromName(name: string) {
        return { toString: () => name } as unknown as DurableObjectId;
      },
      get(id: DurableObjectId) {
        const key = id.toString();
        let entry = rooms.get(key);
        if (!entry) {
          const state = new InMemoryDurableObjectState();
          let roomRef: TeamRelayRoom | null = null;
          const room = new TeamRelayRoom(
            state as unknown as DurableObjectState,
            env,
            {
              createWebSocketPair: () => {
                const client = new BridgedSocket();
                const server = new BridgedSocket();
                const pair: ActivePair = { client, server };
                upgradeToRoom.set(client, { room: roomRef!, state, server });
                return { 0: pair.client as unknown as WebSocket, 1: pair.server as unknown as WebSocket };
              },
              createAutoResponsePair: (request, response) =>
                ({ request, response }) as unknown as WebSocketRequestResponsePair,
              createUpgradeResponse: (webSocket) => {
                const upgradeId = `upg_${++upgradeSeq}`;
                upgradeResponses.set(upgradeId, webSocket as unknown as BridgedSocket);
                return new Response(null, { status: 200, headers: { "x-ws-upgrade-id": upgradeId } });
              },
              now: () => Date.now(),
              generateId: () => `c_${Math.random().toString(36).slice(2, 12)}`,
            },
          );
          roomRef = room;
          entry = { room, state };
          rooms.set(key, entry);
        }
        return {
          fetch: (req: Request) => entry!.room.fetch(req),
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace,
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = new URL(req.url ?? "/", origin);
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const method = req.method ?? "GET";
      const body = method === "GET" || method === "HEAD" || chunks.length === 0 ? undefined : Buffer.concat(chunks);
      const webReq = new Request(url.toString(), { method, headers, body });
      const webRes = await worker.fetch!(webReq as unknown as Request<unknown, IncomingRequestCfProperties>, env, {} as ExecutionContext);
      const outHeaders: Record<string, string> = {};
      webRes.headers.forEach((value, key) => {
        outHeaders[key] = value;
      });
      res.writeHead(webRes.status, outHeaders);
      if (webRes.body) {
        const reader = webRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) res.write(Buffer.from(value));
        }
      }
      res.end();
    } catch (error) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  });

  server.on("upgrade", async (req, socket, head) => {
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const url = new URL(req.url ?? "/", origin);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const webReq = new Request(url.toString(), { method: "GET", headers });
      const webRes = await worker.fetch!(webReq as unknown as Request<unknown, IncomingRequestCfProperties>, env, {} as ExecutionContext);
      const upgradeId = webRes.headers.get("x-ws-upgrade-id");
      const clientProxy = upgradeId ? upgradeResponses.get(upgradeId) : undefined;
      if (upgradeId) upgradeResponses.delete(upgradeId);
      if (!clientProxy) {
        socket.write(`HTTP/1.1 ${webRes.status} Error\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      const binding = upgradeToRoom.get(clientProxy);
      if (!binding) {
        socket.destroy();
        return;
      }
      const realWs: TeamWsConnection | null = acceptTeamWsUpgrade(req, socket, head);
      if (!realWs) {
        socket.destroy();
        return;
      }
      binding.server.onSend = (payload) => {
        if (typeof payload === "string") {
          if (Buffer.byteLength(payload) >= 1024 * 1024) throw new Error("Oversized WS frame");
          realWs.sendText(payload);
        } else if (payload instanceof ArrayBuffer) {
          realWs.sendBinary(Buffer.from(payload));
        } else {
          realWs.sendBinary(Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength));
        }
      };
      binding.server.onClose = (code, reason) => {
        binding.state.sockets.delete(binding.server);
        realWs.close(code, reason);
      };
      realWs.onMessage((data, isBinary) => {
        if (!isBinary && typeof data === "string" && binding.state.autoResponse?.request === data) {
          realWs.sendText(binding.state.autoResponse.response);
          return;
        }
        const msg = isBinary
          ? (data as Buffer).buffer.slice((data as Buffer).byteOffset, (data as Buffer).byteOffset + (data as Buffer).byteLength)
          : String(data);
        void binding.room.webSocketMessage(binding.server as unknown as WebSocket, msg);
      });
      realWs.onClose((code, reason) => {
        binding.server.readyState = 3;
        binding.state.sockets.delete(binding.server);
        void binding.room.webSocketClose(binding.server as unknown as WebSocket, code, reason, true);
      });
    } catch {
      socket.destroy();
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    getTotalStorageCalls: () => [...rooms.values()].reduce((acc, item) => acc + item.state.storageCalls, 0),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for E2E condition");
}

describe("Real cross-boundary E2E: TeamHost <-> TeamRelayClient <-> relay-worker <-> TeamClient", () => {
  it("protects an active host without a worker key and accepts its persisted secret on reconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-host-key-"));
    const relay = await startRealRelayWorkerServer();
    const store = new TeamStore(dir);
    const hostKey = store.getHostConfig().hostSecret;
    store.close();
    const reopened = new TeamStore(dir);
    const relayCode = reopened.ensureRelayCode();
    const options = { relayServerUrl: relay.origin, relayCode, localPort: 1, teamName: "Host" };
    const first = new TeamRelayClient({ ...options, hostKey });
    const next = new TeamRelayClient({ ...options, hostKey: reopened.getHostConfig().hostSecret });
    try {
      assert.match(hostKey, /^[a-f0-9]{64}$/u);
      first.start();
      await waitFor(() => first.getStatus().state === "connected");
      assert.equal(JSON.stringify(first.getStatus()).includes(hostKey), false);
      const tokenHash = sha256Hex(relayCode);
      assert.equal(relayCode, "r2_" + sha256Hex("xtwork-relay-v2:" + hostKey).slice(0, 32));
      const other = new WebSocket(relay.origin.replace("http:", "ws:") + "/agent?th=" + relayCode);
      other.onopen = () => other.send(JSON.stringify({ t: "register", tokenHash, name: "Other", proto: 1 }));
      const code = await new Promise<number>((resolve) => { other.onclose = (event) => resolve(event.code); });
      assert.equal(code, 4003);
      assert.equal(first.getStatus().state, "connected");
      next.start();
      await waitFor(() => next.getStatus().state === "connected" && first.getStatus().state === "error");
      assert.equal(relay.getTotalStorageCalls(), 0);
    } finally {
      first.stop();
      next.stop();
      reopened.close();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an existing member's original relay URL working through the host secret migration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "xtwork-legacy-room-"));
    const relay = await startRealRelayWorkerServer();
    const original = new TeamStore(dir);
    const legacy = "priorRoomCode123";
    original.updateHostConfig({ enabled: true, relayEnabled: true, relayUrl: relay.origin, relayCode: legacy });
    const member = original.redeemInvite({ code: original.createInvite().code, name: "Alice" });
    assert.ok(member.ok);
    original.close();
    const db = new DatabaseSync(join(dir, "team.sqlite"));
    db.exec("ALTER TABLE team_host_config DROP COLUMN host_secret");
    db.close();
    const store = new TeamStore(dir);
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    let agent: TeamRelayClient | undefined;
    try {
      const config = store.getHostConfig();
      assert.equal(config.relayCode, legacy);
      assert.match(config.hostSecret, /^[a-f0-9]{64}$/u);
      const { port } = await host.start();
      agent = new TeamRelayClient({
        relayServerUrl: config.relayUrl, relayCode: store.ensureRelayCode(), localPort: port,
        teamName: config.teamName, hostKey: config.hostSecret,
      });
      agent.start();
      await waitFor(() => agent?.getStatus().state === "connected");
      assert.equal(agent.getStatus().legacyRelayCode, true);
      const response = await fetch(`${relay.origin}/c/${legacy}/api/team/channels`, {
        headers: { Authorization: "Bearer " + member.token },
      });
      assert.equal(response.status, 200);
      const { channels } = await response.json() as { channels: Array<{ id: string }> };
      assert.equal(channels[0]?.id, "general");
      agent.stop();
      const rotated = store.regenerateRelayCode();
      const current = store.getHostConfig();
      assert.notEqual(current.hostSecret, config.hostSecret);
      assert.equal(rotated, "r2_" + sha256Hex("xtwork-relay-v2:" + current.hostSecret).slice(0, 32));
      assert.equal(store.ensureRelayCode(), rotated);
    } finally {
      agent?.stop();
      await host.stop();
      store.close();
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs full lifecycle over real relay-worker DO with zero cloud storage", async () => {
    const hostDir = mkdtempSync(join(tmpdir(), "xtwork-e2e-host-"));
    const aliceDir = mkdtempSync(join(tmpdir(), "xtwork-e2e-alice-"));
    const bobDir = mkdtempSync(join(tmpdir(), "xtwork-e2e-bob-"));
    const relayKey = "e2e-secret-relay-key";
    const relay = await startRealRelayWorkerServer(relayKey);

    const hostStore = new TeamStore(hostDir);
    const relayCode = hostStore.ensureRelayCode();
    const hostKey = hostStore.getHostConfig().hostSecret;
    const aliceStore = new TeamStore(aliceDir);
    const bobStore = new TeamStore(bobDir);

    const host = new TeamHost({
      store: hostStore,
      filesDir: join(hostDir, "team-files"),
      bindHost: "127.0.0.1",
      port: 0,
      onAskAi: async ({ channel, triggerMessage, emitDelta }) => {
        emitDelta("正在整理 ", "ai-msg-1", false);
        await new Promise((resolve) => setTimeout(resolve, 30));
        emitDelta("团队方案", "ai-msg-1", true);
        return `回复(${channel.id}): ${triggerMessage.text}`;
      },
    });
    const aliceEvents: Array<TeamWireEvent> = [];
    const aliceClient = new TeamClient({
      store: aliceStore,
      lanTimeoutMs: 250,
      relayTimeoutMs: 5000,
      onEvent: (event) => {
        aliceEvents.push(event);
      },
    });
    const bobClient = new TeamClient({ store: bobStore, lanTimeoutMs: 250, relayTimeoutMs: 5000 });
    let relayClient: TeamRelayClient | null = null;

    try {
      const healthRes = await fetch(`${relay.origin}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; protocolVersion: number };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.protocolVersion, 1);

      const startedHost = await host.start();
      const hostPort = startedHost.port;
      hostStore.updateHostConfig({
        enabled: true,
        port: hostPort,
        hostName: "Leader",
        teamName: "Office Core",
        relayEnabled: true,
        relayUrl: relay.origin,
        relayCode,
        relayToken: relayKey,
      });

      const badRelayClient = new TeamRelayClient({
        relayServerUrl: relay.origin,
        relayCode,
        hostKey,
        localPort: hostPort,
        teamName: "Office Core",
        relayToken: "wrong-key",
        reconnectInitialMs: 5000,
      });
      badRelayClient.start();
      await waitFor(() => badRelayClient.getStatus().state === "error");
      badRelayClient.stop();

      relayClient = new TeamRelayClient({
        relayServerUrl: relay.origin,
        relayCode,
        hostKey,
        localPort: hostPort,
        teamName: "Office Core",
        relayToken: relayKey,
      });
      relayClient.start();
      await waitFor(() => relayClient!.getStatus().state === "connected");
      const publicUrl = relayClient.getPublicUrl();
      assert.equal(publicUrl, `${relay.origin}/c/${relayCode}`);
      assert.equal(relayClient.getStatus().legacyRelayCode, false);

      const invite1 = hostStore.createInvite("Alice");
      const inviteLink1 = buildTeamInviteLink({
        code: invite1.code,
        lanUrls: ["http://127.0.0.1:1"],
        relayUrl: publicUrl,
      });

      const joinOutcome = await aliceClient.join(inviteLink1, "Alice", "Alice@Company.com");
      assert.equal(joinOutcome.route, "relay");
      assert.equal(joinOutcome.activeUrl, publicUrl);
      const aliceStatus = aliceClient.getStatus();
      assert.equal(aliceStatus.joined, true);
      assert.equal(aliceStatus.route, "relay");
      assert.equal(aliceStatus.activeUrl, publicUrl);
      await waitFor(() => aliceClient.getStatus().state === "connected");

      const membersOnHost = hostStore.listMembers();
      assert.equal(membersOnHost.length, 1);
      assert.equal(JSON.stringify(membersOnHost).includes("Company.com"), false);
      assert.equal(membersOnHost[0]?.avatar?.length, 64);

      const pngBytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2 * 1024 * 1024, 73)]);
      const submitRes = await aliceClient.submit("general", {
        text: "@小瞳 汇总下今天的发布清单",
        files: [
          {
            filename: "release.png",
            mimeType: "image/png",
            dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
          },
          {
            filename: "second.png",
            mimeType: "image/png",
            dataUrl: `data:image/png;base64,${pngBytes.toString("base64")}`,
          },
        ],
      });
      assert.equal(submitRes.asked, true);
      assert.equal(submitRes.message.attachments.length, 2);

      await waitFor(() =>
        aliceEvents.some(
          (event) =>
            event.type === "team_message_added" &&
            event.data.role === "assistant" &&
            event.data.text.includes("汇总下今天的发布清单"),
        ),
      );
      assert.equal(
        aliceEvents.some((event) => event.type === "team_message_delta"),
        true,
      );

      const fileName = submitRes.message.attachments[0]!.url.split("/").pop()!;
      const downloaded = await aliceClient.fetchFile(fileName);
      assert.equal(downloaded.mimeType, "image/png");
      assert.deepEqual(downloaded.bytes, pngBytes);

      const aliceId = membersOnHost[0]!.id;
      hostStore.revokeMember(aliceId);
      host.disconnectMember(aliceId);
      await waitFor(() => aliceClient.getStatus().state === "error");
      await assert.rejects(
        () => aliceClient.submit("general", { text: "after revoke" }),
        (err: unknown) => err instanceof TeamClientError && err.status === 401,
      );

      const invite2 = hostStore.createInvite("Bob");
      const inviteLink2 = buildTeamInviteLink({
        code: invite2.code,
        lanUrls: [],
        relayUrl: publicUrl,
      });
      await bobClient.join(inviteLink2, "Bob", "");
      await waitFor(() => bobClient.getStatus().state === "connected");
      const onlineHistory = await bobClient.getMessages("general");
      assert.equal(onlineHistory.offlineCached, false);
      assert.ok(onlineHistory.messages.length >= 2);

      relayClient.stop();
      await waitFor(() => bobClient.getStatus().state === "connecting");
      const cachedHistory = await bobClient.getMessages("general");
      assert.equal(cachedHistory.offlineCached, true);
      assert.ok(cachedHistory.messages.length >= 2);
      await assert.rejects(
        () => bobClient.submit("general", { text: "host sleeping" }),
        (err: unknown) => err instanceof TeamClientError && err.status === 503,
      );

      assert.equal(relay.getTotalStorageCalls(), 0);
    } finally {
      aliceClient.close();
      bobClient.close();
      relayClient?.stop();
      await host.stop();
      await relay.close();
      hostStore.close();
      aliceStore.close();
      bobStore.close();
      rmSync(hostDir, { recursive: true, force: true });
      rmSync(aliceDir, { recursive: true, force: true });
      rmSync(bobDir, { recursive: true, force: true });
    }
  });

  it("enforces fail-closed Confused Deputy Pi guard for xtwork-team-* threads in prepared tree", () => {
    const adapterSrc = readFileSync(".build/t3code/packages/provider-pi/src/server/adapter.ts", "utf8");
    const mcpExtSrc = readFileSync(".build/t3code/packages/provider-pi/src/server/mcpExtensionSource.ts", "utf8");
    assert.ok(adapterSrc.includes('const teamSession = input.threadId.startsWith("xtwork-team-");'));
    assert.ok(adapterSrc.includes('? { ...rawLaunchArgs, args: [...rawLaunchArgs.args, "--no-context-files"] }'));
    assert.ok(adapterSrc.includes("!imSession && !teamSession && method === \"confirm\""));
    assert.ok(mcpExtSrc.includes('const teamSession = process.env.T3CODE_THREAD_ID?.startsWith("xtwork-team-") === true;'));
    assert.ok(mcpExtSrc.includes('Team channel sessions cannot run host tools.'));
  });
});
