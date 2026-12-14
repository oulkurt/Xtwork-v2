// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off globalJsonInEffect:off cryptoRandomUUID:off
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildTeamInviteLink,
  DEFAULT_TEAM_POLICY,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
  type RelayControlFrame,
  type TeamWireEvent,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { TeamClient, TeamClientError } from "./teamClient.ts";
import { TeamHost } from "./teamHost.ts";
import { TeamRelayClient } from "./teamRelayClient.ts";
import {
  evaluateTeamAiPolicy,
  hashEmailForGravatar,
  sha256Hex,
  TeamStore,
} from "./teamStore.ts";
import { acceptTeamWsUpgrade, type TeamWsConnection } from "./teamWs.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  assert.fail(`Condition not met within ${timeoutMs}ms`);
}

async function allocateClosedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("teamStore", () => {
  it("handles invite single-use, expiry, gravatar privacy, token auth, and policy evaluation", () => {
    const dir = makeTempDir("xtwork-team-store-");
    const store = new TeamStore(dir);
    try {
      const hash = hashEmailForGravatar("  Alice@Example.COM  ");
      assert.equal(hash, sha256Hex("alice@example.com"));
      assert.equal(hashEmailForGravatar("   "), null);

      const cfg = store.updateHostConfig({
        enabled: true,
        hostName: "Owner",
        teamName: "Alpha",
        emailLocalOnly: "Owner@Example.com",
      });
      assert.equal(cfg.emailLocalOnly, "Owner@Example.com");
      assert.equal(cfg.avatarHash, sha256Hex("owner@example.com"));

      const now = new Date("2026-06-01T00:00:00.000Z");
      const { record, code } = store.createInvite({ name: "Alice", ttlMs: 60_000, now });
      assert.equal(record.usedBy, null);

      const bad = store.redeemInvite({ code: "wrong-code", name: "Eve", now });
      assert.equal(bad.ok, false);
      if (!bad.ok) assert.equal(bad.error, "invalid");

      const first = store.redeemInvite({ code, name: "Alice", avatar: hash, now });
      assert.equal(first.ok, true);
      if (!first.ok) return;
      assert.ok(first.token.startsWith("xtm_"));
      assert.equal(first.member.avatar, hash);

      const second = store.redeemInvite({ code, name: "Bob", now });
      assert.equal(second.ok, false);
      if (!second.ok) assert.equal(second.error, "used");

      const expiredInvite = store.createInvite({ name: "Late", ttlMs: 1_000, now });
      const expired = store.redeemInvite({
        code: expiredInvite.code,
        name: "Late",
        now: new Date(now.getTime() + 5_000),
      });
      assert.equal(expired.ok, false);
      if (!expired.ok) assert.equal(expired.error, "expired");

      const authed = store.authenticateMemberToken(first.token);
      assert.equal(authed?.id, first.member.id);

      store.revokeMember(first.member.id);
      assert.equal(store.authenticateMemberToken(first.token), null);

      const silentMember = evaluateTeamAiPolicy({
        policy: { ...DEFAULT_TEAM_POLICY, mode: "silent" },
        authorMemberId: first.member.id,
        channelId: "general",
        text: "@小瞳 help",
        askTeamAi: true,
        memberHourlyCount: 0,
        channelHourlyCount: 0,
      });
      assert.deepEqual(silentMember, { answer: false, reason: "silent" });

      const silentOrganizer = evaluateTeamAiPolicy({
        policy: { ...DEFAULT_TEAM_POLICY, mode: "silent" },
        authorMemberId: TEAM_ORGANIZER_ID,
        channelId: "general",
        text: "@小瞳 help",
        askTeamAi: false,
        memberHourlyCount: 99,
        channelHourlyCount: 99,
      });
      assert.deepEqual(silentOrganizer, { answer: true, reason: "mention" });

      const topicMatch = evaluateTeamAiPolicy({
        policy: { ...DEFAULT_TEAM_POLICY, mode: "topics", topics: ["deployment", "ci"] },
        authorMemberId: first.member.id,
        channelId: "general",
        text: "Can someone check the DEPLOYMENT status?",
        memberHourlyCount: 0,
        channelHourlyCount: 0,
      });
      assert.deepEqual(topicMatch, { answer: true, reason: "topic" });

      const memberRateBlocked = evaluateTeamAiPolicy({
        policy: { ...DEFAULT_TEAM_POLICY, mode: "on_mention", ratePerMemberPerHour: 2 },
        authorMemberId: first.member.id,
        channelId: "general",
        text: "@小瞳 ping",
        memberHourlyCount: 2,
        channelHourlyCount: 2,
      });
      assert.deepEqual(memberRateBlocked, { answer: false, reason: "rate_member" });

      const channelRateBlocked = evaluateTeamAiPolicy({
        policy: {
          ...DEFAULT_TEAM_POLICY,
          mode: "on_mention",
          ratePerMemberPerHour: 10,
          ratePerChannelPerHour: 3,
        },
        authorMemberId: first.member.id,
        channelId: "general",
        text: "@小瞳 ping",
        memberHourlyCount: 1,
        channelHourlyCount: 3,
      });
      assert.deepEqual(channelRateBlocked, { answer: false, reason: "rate_channel" });

      store.recordAiTrigger(first.member.id, "general");
      store.recordAiTrigger(first.member.id, "general");
      const counts = store.getHourlyAiCounts(first.member.id, "general");
      assert.equal(counts.memberHourlyCount, 2);
      assert.equal(counts.channelHourlyCount, 2);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("teamHost + teamWs + teamClient live loopback", () => {
  it("runs join, email privacy, live WS messaging, attachments, AI policy/queue, and 4001 revocation", async () => {
    const hostDir = makeTempDir("xtwork-team-host-");
    const memberDir = makeTempDir("xtwork-team-member-");
    const hostStore = new TeamStore(hostDir);
    const memberStore = new TeamStore(memberDir);

    let activeAiCalls = 0;
    let maxConcurrentAiCalls = 0;
    const aiOrder: Array<string> = [];

    const host = new TeamHost({
      store: hostStore,
      filesDir: join(hostDir, "team-files"),
      bindHost: "127.0.0.1",
      port: 0,
      onAskAi: async ({ triggerMessage, emitDelta }) => {
        activeAiCalls += 1;
        maxConcurrentAiCalls = Math.max(maxConcurrentAiCalls, activeAiCalls);
        aiOrder.push(`start:${triggerMessage.text}`);
        emitDelta(`Thinking: ${triggerMessage.text}`, "", false);
        await new Promise((resolve) => setTimeout(resolve, 60));
        aiOrder.push(`end:${triggerMessage.text}`);
        activeAiCalls -= 1;
        return { text: `Reply to ${triggerMessage.text}` };
      },
    });

    const receivedEvents: Array<TeamWireEvent> = [];
    const seenJoinBodies: Array<string> = [];

    const instrumentedFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.endsWith("/api/team/join") && typeof init?.body === "string") {
        seenJoinBodies.push(init.body);
      }
      return fetch(input, init);
    };

    const client = new TeamClient({
      store: memberStore,
      fetchFn: instrumentedFetch,
      lanTimeoutMs: 2000,
      onEvent: (event) => receivedEvents.push(event),
    });

    try {
      hostStore.updateHostConfig({
        enabled: true,
        hostName: "Organizer",
        teamName: "Team <Script>",
      });
      const { port, lanUrls } = await host.start(0);
      assert.ok(port > 0);
      const baseUrl = lanUrls[0]!;

      const invitePage = await fetch(`${baseUrl}/invite?code=TEST123`);
      assert.equal(invitePage.status, 200);
      const html = await invitePage.text();
      assert.ok(html.includes("Team &lt;Script&gt;"));
      assert.ok(!html.includes("<Script>"));

      const invite = hostStore.createInvite({ name: "Bob" });
      const inviteLink = buildTeamInviteLink({
        code: invite.code,
        lanUrls: [baseUrl],
        relayUrl: null,
      });

      const joined = await client.join(inviteLink, "Bob", "bob@secret.local");
      assert.equal(joined.route, "lan");
      assert.equal(joined.teamName, "Team <Script>");
      assert.equal(seenJoinBodies.length, 1);
      assert.ok(!seenJoinBodies[0]!.includes("bob@secret.local"));
      assert.ok(seenJoinBodies[0]!.includes(sha256Hex("bob@secret.local")));
      assert.equal(memberStore.getMembership()?.emailLocalOnly, "bob@secret.local");
      assert.equal(client.getStatus().state, "connected");

      await waitFor(() => host.getConnectedMemberIds().includes(joined.member.id));

      const orgResult = host.submitAsOrganizer("general", { text: "Welcome Bob!" });
      assert.equal(orgResult.asked, false);
      await waitFor(() =>
        receivedEvents.some(
          (ev) => ev.type === "team_message_added" && ev.data.text === "Welcome Bob!",
        ),
      );

      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const dataUrl = `data:image/png;base64,${pngBytes.toString("base64")}`;
      const uploadRes = await client.submit("general", {
        text: "See attached screenshot",
        files: [{ filename: "shot.png", mimeType: "image/png", dataUrl }],
      });
      assert.equal(uploadRes.message.attachments.length, 1);
      const att = uploadRes.message.attachments[0]!;
      assert.equal(att.mimeType, "image/png");
      assert.equal(att.size, pngBytes.length);

      const updatedProfile = await client.updateProfile({
        name: "Bob Updated",
        email: "newbob@secret.local",
      });
      assert.equal(updatedProfile.name, "Bob Updated");
      assert.equal(updatedProfile.avatar, sha256Hex("newbob@secret.local"));
      assert.equal(memberStore.getMembership()?.emailLocalOnly, "newbob@secret.local");

      const fileName = att.url.split("/").at(-1)!;
      const unauthFile = await fetch(`${baseUrl}/api/team/files/${fileName}`);
      assert.equal(unauthFile.status, 401);

      const rawAuthFile = await fetch(`${baseUrl}/api/team/files/${fileName}`, {
        headers: { Authorization: `Bearer ${memberStore.getMembership()!.token}` },
      });
      assert.equal(rawAuthFile.status, 200);
      assert.equal(rawAuthFile.headers.get("cache-control"), "private, max-age=86400");
      assert.equal(rawAuthFile.headers.get("x-content-type-options"), "nosniff");
      assert.equal(
        rawAuthFile.headers.get("content-security-policy"),
        "default-src 'none'; sandbox",
      );

      const downloaded = await client.fetchFile(fileName);
      assert.deepEqual(downloaded.bytes, pngBytes);

      hostStore.updatePolicy({ mode: "silent" });
      const silentRes = await client.submit("general", { text: "@小瞳 should stay silent" });
      assert.equal(silentRes.asked, false);
      assert.equal(silentRes.reason, "silent");

      hostStore.updatePolicy({
        mode: "topics",
        topics: ["release"],
        ratePerMemberPerHour: 3,
        ratePerChannelPerHour: 10,
      });
      const topicRes = await client.submit("general", { text: "When is the release?" });
      assert.equal(topicRes.asked, true);
      assert.equal(topicRes.reason, "topic");
      await host.waitForChannelIdle("general");

      hostStore.updatePolicy({
        mode: "on_mention",
        ratePerMemberPerHour: 3,
        ratePerChannelPerHour: 10,
      });

      const [r1, r2] = await Promise.all([
        client.submit("general", { text: "@小瞳 first" }),
        client.submit("general", { text: "@小瞳 second" }),
      ]);
      assert.equal(r1.asked, true);
      assert.equal(r2.asked, true);
      assert.equal(r1.queued, false);
      assert.equal(r2.queued, true);

      const r3 = await client.submit("general", { text: "@小瞳 over limit" });
      assert.equal(r3.asked, false);
      assert.equal(r3.reason, "rate_member");

      await host.waitForChannelIdle("general");
      assert.equal(maxConcurrentAiCalls, 1);
      const firstEndIdx = aiOrder.indexOf("end:@小瞳 first");
      const secondStartIdx = aiOrder.indexOf("start:@小瞳 second");
      assert.ok(firstEndIdx !== -1 && secondStartIdx > firstEndIdx);

      await waitFor(() =>
        receivedEvents.some(
          (ev) => ev.type === "team_message_added" && ev.data.text === "Reply to @小瞳 second",
        ),
      );
      assert.ok(receivedEvents.some((ev) => ev.type === "team_channel_generating" && ev.data.generating));
      assert.ok(receivedEvents.some((ev) => ev.type === "team_message_delta"));

      hostStore.revokeMember(joined.member.id);
      host.disconnectMember(joined.member.id, 4001, "Membership revoked");

      await waitFor(() => client.getStatus().state === "error");
      assert.match(client.getStatus().lastError ?? "", /revoked/i);

      await assert.rejects(
        () => client.getChannels(),
        (err: unknown) => err instanceof TeamClientError && err.status === 401,
      );

      const directHttpAfterRevoke = await fetch(`${baseUrl}/api/team/channels`, {
        headers: { Authorization: `Bearer ${memberStore.getMembership()!.token}` },
      });
      assert.equal(directHttpAfterRevoke.status, 401);
    } finally {
      client.close();
      await host.stop();
      hostStore.close();
      memberStore.close();
      rmSync(hostDir, { recursive: true, force: true });
      rmSync(memberDir, { recursive: true, force: true });
    }
  });

  it("falls back from dead first URL to reachable second URL and serves offline cache when host stops", async () => {
    const hostDir = makeTempDir("xtwork-team-fallback-host-");
    const memberDir = makeTempDir("xtwork-team-fallback-member-");
    const hostStore = new TeamStore(hostDir);
    const memberStore = new TeamStore(memberDir);

    const host = new TeamHost({
      store: hostStore,
      filesDir: join(hostDir, "team-files"),
      bindHost: "127.0.0.1",
      port: 0,
    });
    const client = new TeamClient({
      store: memberStore,
      lanTimeoutMs: 500,
      relayTimeoutMs: 1500,
      reconnectInitialMs: 5000,
    });

    try {
      const deadPort = await allocateClosedPort();
      const { lanUrls } = await host.start(0);
      const liveUrl = lanUrls[0]!;
      const deadUrl = `http://127.0.0.1:${deadPort}`;

      const invite = hostStore.createInvite({ name: "Charlie" });
      const fallbackLink = `xtwork-team://join?code=${encodeURIComponent(invite.code)}&urls=${encodeURIComponent(`${deadUrl},${liveUrl}`)}`;

      const joined = await client.join(fallbackLink, "Charlie", null);
      assert.equal(joined.activeUrl, liveUrl);
      assert.equal(client.getStatus().state, "connected");

      client.close();
      const missedMessages = Array.from({ length: 1001 }, (_, index) => hostStore.appendMessage({
        channelId: "general",
        role: "user",
        author: { memberId: TEAM_ORGANIZER_ID, name: "Organizer", avatar: null },
        text: `Missed while disconnected ${index}`,
      }));
      await client.connect();
      const recovered = [];
      let afterSeq = 0;
      for (;;) {
        const page = memberStore.listCachedMessages("general", { afterSeq, limit: 500 });
        recovered.push(...page);
        if (page.length < 500) break;
        afterSeq = page.at(-1)!.seq;
      }
      assert.deepEqual(recovered.map((message) => message.id), missedMessages.map((message) => message.id));

      const recent = { afterSeq: missedMessages.at(-1)!.seq };
      await client.submit("general", { text: "Cached before host shutdown" });
      const onlinePage = await client.getMessages("general", recent);
      assert.equal(onlinePage.offlineCached, false);
      assert.ok(onlinePage.messages.some((m) => m.text === "Cached before host shutdown"));

      await host.stop();
      await waitFor(() => client.getStatus().state === "offline");

      const cachedChannels = await client.getChannels();
      assert.equal(cachedChannels.offlineCached, true);
      assert.ok(cachedChannels.channels.some((c) => c.id === "general"));

      const cachedMessages = await client.getMessages("general", recent);
      assert.equal(cachedMessages.offlineCached, true);
      assert.ok(cachedMessages.messages.some((m) => m.text === "Cached before host shutdown"));

      const cachedSearch = await client.searchMessages("shutdown");
      assert.equal(cachedSearch.offlineCached, true);
      assert.equal(cachedSearch.messages.length, 1);

      await assert.rejects(
        () => client.submit("general", { text: "Should fail offline" }),
        (err: unknown) => err instanceof TeamClientError && err.status === 503,
      );
    } finally {
      client.close();
      await host.stop();
      hostStore.close();
      memberStore.close();
      rmSync(hostDir, { recursive: true, force: true });
      rmSync(memberDir, { recursive: true, force: true });
    }
  });
});

describe("teamRelayClient live loopback against mock relay server", () => {
  it("registers on /agent, proxies HTTP hreq/hres/hchunk/hend, bridges WS wopen/wmsg/wclose, and halts on 4009", async () => {
    const hostDir = makeTempDir("xtwork-team-relay-host-");
    const hostStore = new TeamStore(hostDir);
    const host = new TeamHost({
      store: hostStore,
      filesDir: join(hostDir, "team-files"),
      bindHost: "127.0.0.1",
      port: 0,
    });

    const relayFrames: Array<RelayControlFrame> = [];
    let agentConn: TeamWsConnection | null = null;
    let agentReqPath = "";

    const relayServer: Server = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });

    relayServer.on("upgrade", (req: IncomingMessage, socket, head) => {
      agentReqPath = req.url ?? "";
      const conn = acceptTeamWsUpgrade(req, socket, head);
      if (!conn) return;
      agentConn = conn;
      conn.onMessage((data, isBinary) => {
        if (isBinary || typeof data !== "string") return;
        if (data === "ping") {
          conn.sendText("pong");
          return;
        }
        const frame = JSON.parse(data) as RelayControlFrame;
        relayFrames.push(frame);
        if (frame.t === "register") {
          conn.sendText(JSON.stringify({ t: "registered", proto: TEAM_PROTOCOL_VERSION }));
        }
      });
    });

    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relayServer.address() as AddressInfo).port;
    const relayBaseUrl = `http://127.0.0.1:${relayPort}`;
    const relayCode = "relayRoomCode1234";

    let relayClient: TeamRelayClient | null = null;
    try {
      hostStore.updateHostConfig({ enabled: true, teamName: "Relayed Team" });
      const { port: localPort } = await host.start(0);
      const invite = hostStore.createInvite({ name: "RelayUser" });
      const redeemed = hostStore.redeemInvite({ code: invite.code, name: "RelayUser" });
      assert.equal(redeemed.ok, true);
      if (!redeemed.ok) return;

      const bigPayload = "X".repeat(120 * 1024);
      hostStore.appendMessage({
        channelId: "general",
        role: "user",
        author: { memberId: TEAM_ORGANIZER_ID, name: "Organizer", avatar: null },
        text: bigPayload,
      });

      relayClient = new TeamRelayClient({
        relayServerUrl: relayBaseUrl,
        relayCode,
        relayToken: "secret-key",
        teamName: "Relayed Team",
        localPort,
        localHost: "127.0.0.1",
      });
      assert.equal(relayClient.getPublicUrl(), `${relayBaseUrl}/c/${relayCode}`);

      relayClient.start();
      await waitFor(() => relayClient!.getStatus().state === "connected");
      assert.equal(agentReqPath, `/agent?th=${sha256Hex(relayCode)}`);
      assert.ok(
        relayFrames.some(
          (f) => f.t === "register" && f.tokenHash === sha256Hex(relayCode) && f.key === "secret-key",
        ),
      );

      agentConn!.sendText(
        JSON.stringify({
          t: "hreq",
          id: "req-ping",
          method: "GET",
          path: "/api/team/ping",
          headers: {},
        } satisfies RelayControlFrame),
      );

      await waitFor(() => relayFrames.some((f) => f.t === "hend" && f.id === "req-ping"));
      const pingRes = relayFrames.find((f) => f.t === "hres" && f.id === "req-ping");
      assert.ok(pingRes && pingRes.t === "hres" && pingRes.status === 200);
      const pingBody = Buffer.concat(
        relayFrames
          .filter((f): f is Extract<RelayControlFrame, { readonly t: "hchunk" }> => f.t === "hchunk" && f.id === "req-ping")
          .map((f) => Buffer.from(f.b, "base64")),
      ).toString("utf8");
      assert.equal(JSON.parse(pingBody).teamName, "Relayed Team");

      agentConn!.sendText(
        JSON.stringify({
          t: "hreq",
          id: "req-big",
          method: "GET",
          path: "/api/team/channels/general/messages",
          headers: { authorization: `Bearer ${redeemed.token}` },
        } satisfies RelayControlFrame),
      );

      await waitFor(() => relayFrames.some((f) => f.t === "hend" && f.id === "req-big"));
      const bigChunks = relayFrames.filter(
        (f): f is Extract<RelayControlFrame, { readonly t: "hchunk" }> => f.t === "hchunk" && f.id === "req-big",
      );
      assert.ok(bigChunks.length >= 2);
      const reconstructedBig = Buffer.concat(
        bigChunks.map((f) => Buffer.from(f.b, "base64")),
      ).toString("utf8");
      const parsedBig = JSON.parse(reconstructedBig) as { messages: Array<{ text: string }> };
      assert.equal(parsedBig.messages[0]?.text, bigPayload);

      agentConn!.sendText(
        JSON.stringify({
          t: "wopen",
          id: "ws-1",
          path: `/ws/team?token=${encodeURIComponent(redeemed.token)}&v=${TEAM_PROTOCOL_VERSION}`,
        } satisfies RelayControlFrame),
      );

      await waitFor(() => relayFrames.some((f) => f.t === "wopened" && f.id === "ws-1"));
      await waitFor(() =>
        relayFrames.some(
          (f) => f.t === "wmsg" && f.id === "ws-1" && typeof f.s === "string" && f.s.includes("team_hello"),
        ),
      );

      agentConn!.sendText(
        JSON.stringify({
          t: "wmsg",
          id: "ws-1",
          s: "ping",
        } satisfies RelayControlFrame),
      );
      await waitFor(() =>
        relayFrames.some((f) => f.t === "wmsg" && f.id === "ws-1" && f.s === "pong"),
      );

      agentConn!.sendText(
        JSON.stringify({
          t: "wclose",
          id: "ws-1",
          code: 1000,
          reason: "done",
        } satisfies RelayControlFrame),
      );
      await waitFor(() => !host.getConnectedMemberIds().includes(redeemed.member.id));

      agentConn!.close(4009, "Superseded by another session");
      await waitFor(() => relayClient!.getStatus().state === "error");
      assert.match(relayClient!.getStatus().lastError ?? "", /4009|Superseded/i);
    } finally {
      relayClient?.stop();
      (agentConn as TeamWsConnection | null)?.terminate();
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      await host.stop();
      hostStore.close();
      rmSync(hostDir, { recursive: true, force: true });
    }
  });
});

describe("teamWs RFC 6455 framing", () => {
  it("preserves large messages across tiny transport chunks and following frames", async () => {
    const { PassThrough } = await import("node:stream");
    const { TeamWsConnection, encodeServerFrame } = await import("./teamWs.ts");
    const socket = new PassThrough();
    const conn = new TeamWsConnection(socket);
    const messages: Array<string | Buffer> = [];
    conn.onMessage((data) => messages.push(data));
    const payload = Buffer.alloc(256 * 1024, 0x61);
    payload[payload.length - 1] = 0x7a;
    const wire = Buffer.concat([
      encodeServerFrame(0x2, payload),
      encodeServerFrame(0x1, Buffer.from("following")),
    ]);
    for (let offset = 0; offset < wire.length; offset += 7) {
      socket.emit("data", wire.subarray(offset, offset + 7));
    }
    assert.deepEqual(messages, [payload, "following"]);
    conn.terminate();
  });

  it("disconnects a stalled writer instead of retaining unlimited outbound frames", async () => {
    const { Duplex } = await import("node:stream");
    const { TeamWsConnection } = await import("./teamWs.ts");
    const socket = new Duplex({ read() {}, write() {} });
    const conn = new TeamWsConnection(socket);
    const payload = Buffer.alloc(1024 * 1024);
    let accepted = 0;
    for (let index = 0; index < 40; index += 1) {
      if (conn.sendBinary(payload)) accepted += 1;
    }
    assert.ok(accepted > 0);
    assert.ok(accepted < 40);
    assert.equal(conn.readyState, "closed");
    assert.equal(socket.destroyed, true);
    conn.terminate();
  });

  it("handles masked fragmented text frames, binary frames, and Ping -> Pong", async () => {
    const { PassThrough } = await import("node:stream");
    const { TeamWsConnection } = await import("./teamWs.ts");

    const buildMaskedClientFrame = (fin: boolean, opcode: number, payload: Buffer): Buffer => {
      const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
      const masked = Buffer.allocUnsafe(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        masked[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
      }
      const header = Buffer.from([(fin ? 0x80 : 0x00) | opcode, 0x80 | payload.length]);
      return Buffer.concat([header, mask, masked]);
    };

    const socket = new PassThrough();
    const written: Array<Buffer> = [];
    const origWrite = socket.write.bind(socket);
    socket.write = ((chunk: unknown) => {
      written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    }) as typeof socket.write;

    const conn = new TeamWsConnection(socket);
    const messages: Array<{ readonly data: string | Buffer; readonly isBinary: boolean }> = [];
    conn.onMessage((data, isBinary) => messages.push({ data, isBinary }));

    const frag1 = buildMaskedClientFrame(false, 0x1, Buffer.from("hello ", "utf8"));
    const pingFrame = buildMaskedClientFrame(true, 0x9, Buffer.from("hb", "utf8"));
    const frag2 = buildMaskedClientFrame(true, 0x0, Buffer.from("world", "utf8"));
    const binFrame = buildMaskedClientFrame(true, 0x2, Buffer.from([1, 2, 3, 4]));

    socket.emit("data", Buffer.concat([frag1, pingFrame, frag2, binFrame]));

    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], { data: "hello world", isBinary: false });
    assert.equal(messages[1]?.isBinary, true);
    assert.deepEqual(messages[1]?.data, Buffer.from([1, 2, 3, 4]));

    assert.equal(written.length, 1);
    assert.equal(written[0]?.[0], 0x8a);
    assert.equal(written[0]?.[1], 2);
    assert.equal(written[0]?.subarray(2).toString("utf8"), "hb");

    void origWrite;
    conn.terminate();
  });
});

describe("teamService AI polling", () => {
  it("reads only the dispatched run and retains every assistant response piece", async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const Effect = await import("effect/Effect");
    const dir = makeTempDir("xtwork-team-polling-");
    const reads: Array<{ runs: number; messages: number }> = [];
    let userMessageId = "";
    const history = Array.from({ length: 200 }, (_, i) => ({ id: `old-${i}`, userMessageId: `old-user-${i}`, status: "completed" }));
    const service = makeTeamService({
      stateDir: dir,
      bindHost: "127.0.0.1",
      defaultPort: 0,
      projects: {} as never,
      orchestrator: {
        getThreadShell: () => Effect.succeed({ id: "existing" }),
        dispatch: (command: { messageId: string }) => {
          userMessageId = command.messageId;
          return Effect.succeed({ storedEvents: [] });
        },
        getThreadRecords: (_threadId: string, fields: readonly string[], filter?: import("../orchestration-v2/ProjectionStore.ts").ProjectionRecordFilter) => {
          const allRuns = [...history.slice(0, 100), { id: "target", userMessageId, status: "completed" }, ...history.slice(100)];
          const allMessages = [
            ...history.flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({ id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated history" }))),
            { id: userMessageId, runId: "target", role: "user", text: "request" },
            { id: "part-1", runId: "target", role: "assistant", text: "First part" },
            { id: "part-2", runId: "target", role: "assistant", text: "Second part" },
          ];
          const runs = fields.includes("runs") ? allRuns.filter((run) => filter?.runIds === undefined || filter.runIds.some((id) => id === run.id)) : [];
          const messages = fields.includes("messages") ? allMessages.filter((message) =>
            (filter?.messageIds === undefined || filter.messageIds.some((id) => id === message.id)) &&
            (filter?.messageRunIds === undefined || filter.messageRunIds.some((id) => id === message.runId)) &&
            (filter?.messageRoles === undefined || filter.messageRoles.some((role) => role === message.role)),
          ) : [];
          reads.push({ runs: runs.length, messages: messages.length });
          return Effect.succeed({ runs, messages });
        },
      } as never,
    });
    try {
      await service.enableHost();
      service.updatePolicy({ mode: "on_mention" });
      const finished = new Promise<void>((resolve) => {
        service.subscribe((event) => {
          if (event.type === "team_channel_generating" && !event.data.generating) resolve();
        });
      });
      const result = await service.submitMessage("general", { text: "@小瞳 request" });
      assert.equal(result.asked, true);
      await finished;
      const { messages } = await service.getMessages("general");
      assert.ok(messages.some((message) => message.text === "First part\n\nSecond part"));
      assert.ok(reads.length > 0);
      assert.ok(reads.every((read) => read.runs <= 1 && read.messages <= 2), JSON.stringify(reads));
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
