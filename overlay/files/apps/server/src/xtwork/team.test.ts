// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off globalFetch:off globalJsonInEffect:off cryptoRandomUUID:off
import assert from "node:assert/strict";
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import {
  buildTeamInviteLink,
  DEFAULT_TEAM_POLICY,
  TEAM_MAX_IMAGE_BYTES,
  TEAM_ORGANIZER_ID,
  TEAM_PROTOCOL_VERSION,
  type RelayControlFrame,
  type TeamWireEvent,
} from "../../../../packages/shared/src/xtworkTeam.ts";
import { TeamClient, TeamClientError } from "./teamClient.ts";
import { TeamHost, TeamHostHttpError } from "./teamHost.ts";
import { TeamRelayClient } from "./teamRelayClient.ts";
import {
  evaluateTeamAiPolicy,
  hashEmailForGravatar,
  sha256Hex,
  TeamStore,
} from "./teamStore.ts";
import { acceptTeamWsUpgrade, type TeamWsConnection } from "./teamWs.ts";

const sourceRoot = new URL("../../../../", import.meta.url);
if (sourceRoot.pathname.endsWith("/overlay/files/")) {
  const preparedRoot = new URL("../../.build/t3code/", sourceRoot);
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      if (!parent?.startsWith(sourceRoot.href) || (specifier.startsWith(".") && existsSync(new URL(specifier, parent)))) {
        return next(specifier, context);
      }
      return next(specifier, { ...context, parentURL: parent.replace(sourceRoot.href, preparedRoot.href) });
    },
  });
  after(() => hooks.deregister());
}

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

function makeSearchHost(dir: string, name: string) {
  const store = new TeamStore(join(dir, name));
  const host = new TeamHost({ store, filesDir: join(dir, name, "team-files"), bindHost: "127.0.0.1", port: 0 });
  return {
    host,
    async start() {
      const { lanUrls } = await host.start();
      store.renameChannel("general", name);
      host.submitAsOrganizer("general", { text: "sample from " + name });
      return buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null });
    },
    async close() {
      await host.stop();
      store.close();
    },
  };
}

function interruptedResponse(pause: () => Promise<void>, status = 200): Response {
  return new Response(new ReadableStream({
    async pull(controller) {
      await pause();
      controller.error(new TypeError("terminated"));
    },
  }, { highWaterMark: 0 }), { status });
}

describe("teamStore", () => {
  it("migrates old databases, persists per-channel drafts and paginates host and cached messages", () => {
    const dir = makeTempDir("xtwork-team-migrate-");
    let store = new TeamStore(dir);
    try {
      store.ensureDefaultChannel();
      const author = { memberId: TEAM_ORGANIZER_ID, name: "Owner", avatar: null };
      const message = store.appendMessage({ channelId: "general", author, role: "user", text: "legacy" });
      store.upsertCachedChannels(store.listChannels());
      store.upsertCachedMessages([message]);
      store.close();
      const db = new DatabaseSync(join(dir, "team.sqlite"));
      db.exec(`ALTER TABLE team_host_config DROP COLUMN host_secret;
        ALTER TABLE team_membership DROP COLUMN revoked_at;
        ALTER TABLE team_messages DROP COLUMN sent_at_time_zone;
        ALTER TABLE team_cached_messages DROP COLUMN sent_at_time_zone;
        ALTER TABLE team_cached_channels DROP COLUMN synced_seq;`);
      db.close();
      store = new TeamStore(dir);
      const secret = store.getHostConfig().hostSecret;
      assert.match(secret, /^[0-9a-f]{64}$/u);
      for (const port of [-1, 0, 1.5, 65536, NaN]) assert.throws(() => store.updateHostConfig({ port }), RangeError);
      const messages = Array.from({ length: 104 }, (_, i) => store.appendMessage({
        channelId: "general", author, role: "user", text: "new " + i, sentAtTimeZone: "Asia/Singapore",
      }));
      store.upsertCachedMessages(messages);
      store.saveDraft({ channelId: "general", text: "one", replyToId: message.id, createdAt: message.createdAt });
      store.saveDraft({ channelId: "other", text: "two", replyToId: null, createdAt: message.createdAt });
      store.close();
      store = new TeamStore(dir);
      assert.equal(store.getHostConfig().hostSecret, secret);
      assert.equal(store.getDraft()?.text, "two");
      assert.equal(store.getDraft("general")?.replyToId, message.id);
      store.clearDraft();
      assert.equal(store.getDraft()?.text, "one");
      for (const list of [store.listMessagesPage.bind(store), store.listCachedMessagesPage.bind(store)]) {
        const latest = list("general");
        assert.equal(latest.hasMore, true);
        assert.equal(latest.messages.length, 100);
        assert.equal(latest.oldestSeq, 6);
        assert.equal(latest.newestSeq, 105);
        assert.equal(latest.messages.at(-1)?.sentAtTimeZone, "Asia/Singapore");
        const older = list("general", { beforeSeq: latest.oldestSeq! });
        assert.deepEqual(older.messages.map((item) => item.seq), [1, 2, 3, 4, 5]);
        assert.equal(older.messages[0]?.sentAtTimeZone, null);
        assert.equal(older.hasMore, false);
        const forward = list("general", { afterSeq: 0, limit: 2 });
        assert.deepEqual(forward.messages.map((item) => item.seq), [1, 2]);
        assert.equal(forward.hasMore, true);
        assert.deepEqual(list("general", { afterSeq: 105 }), { messages: [], oldestSeq: null, newestSeq: null, hasMore: false });
      }
      store.recordAiTrigger("a", "general");
      store.recordAiTrigger("b", "other");
      assert.equal(store.countAiTriggersInWindow("", "a", "other"), 0);
      assert.equal(store.countAiTriggersInWindow("", undefined, "general"), 1);
      assert.equal(store.listAuditEntries(1)[0]?.detail.channelId, "other");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("derives fresh relay URLs from the durable secret when enabling and rotating a room", () => {
    const dir = makeTempDir("xtwork-team-room-");
    const store = new TeamStore(dir);
    try {
      const secret = store.getHostConfig().hostSecret;
      const code = "r2_" + sha256Hex("xtwork-relay-v2:" + secret).slice(0, 32);
      assert.equal(store.getHostConfig().relayCode, code);
      assert.equal(store.ensureRelayCode(), code);
      assert.equal(store.updateHostConfig({ relayEnabled: true }).relayCode, code);
      store.updateHostConfig({ relayCode: "legacy-123456789" });
      assert.equal(store.updateHostConfig({ relayEnabled: true }).relayCode, "legacy-123456789");
      assert.equal(store.ensureRelayCode(), "legacy-123456789");
      const next = store.regenerateRelayCode();
      const nextSecret = store.getHostConfig().hostSecret;
      assert.notEqual(nextSecret, secret);
      assert.notEqual(next, code);
      assert.equal(next, "r2_" + sha256Hex("xtwork-relay-v2:" + nextSecret).slice(0, 32));
      assert.equal(store.ensureRelayCode(), next);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
  it("reserves AI quota, validates channel replies and lets only the sender or organizer interrupt", async () => {
    const dir = makeTempDir("xtwork-team-stop-");
    const store = new TeamStore(join(dir, "host"));
    const memberStore = new TeamStore(join(dir, "member"));
    const client = new TeamClient({ store: memberStore });
    let cancelled = 0;
    const host = new TeamHost({
      store, bindHost: "127.0.0.1", port: 0, filesDir: join(dir, "files"),
      onAskAi: ({ signal }) => new Promise<string>((resolve) => {
        signal.addEventListener("abort", () => { cancelled += 1; resolve("partial"); });
      }),
    });
    try {
      const { lanUrls } = await host.start();
      store.updatePolicy({ ratePerMemberPerHour: 1 });
      const code = store.createInvite().code;
      const joined = await client.join(buildTeamInviteLink({ code, lanUrls, relayUrl: null }), "Alice");
      const other = store.redeemInvite({ code: store.createInvite().code, name: "Bob" });
      assert.ok(other.ok);
      const input = { text: "@小瞳 hello", sentAtTimeZone: " Asia/Singapore " };
      const [a, b] = await Promise.all([client.submit("general", input), client.submit("general", input)]);
      const trigger = a.asked ? a : b;
      assert.equal(trigger.message.sentAtTimeZone, "Asia/Singapore");
      assert.equal(Number(a.asked) + Number(b.asked), 1);
      assert.equal(store.countAiTriggersInWindow("", joined.member.id), 1);
      const denied = await fetch(lanUrls[0] + "/api/team/channels/general/stop", {
        method: "POST", headers: { Authorization: "Bearer " + other.token },
      });
      assert.equal(denied.status, 403);
      assert.equal(host.isChannelGenerating("general"), true);
      assert.equal(await client.stopGeneration("general"), true);
      await host.waitForChannelIdle("general");
      assert.equal(cancelled, 1);
      assert.equal(host.isChannelGenerating("general"), false);
      assert.equal(store.searchMessages("partial").length, 0);

      const channel = store.createChannel({ name: "private" });
      await assert.rejects(client.submit(channel.id, { text: "reply", replyToId: a.message.id }),
        (error) => error instanceof TeamClientError && error.status === 400 && error.code === "INVALID_REPLY");
      store.setChannelArchived(channel.id, true);
      await assert.rejects(client.submit(channel.id, { text: "blocked" }),
        (error) => error instanceof TeamClientError && error.status === 409 && error.code === "CHANNEL_ARCHIVED");
      const file = { mimeType: "image/jpeg", dataUrl: "data:image/png;base64,AQID" };
      await assert.rejects(client.submit("general", { files: [file] }),
        (error) => error instanceof TeamClientError && error.status === 400);
      const large = "data:image/jpeg;base64," + Buffer.alloc(TEAM_MAX_IMAGE_BYTES + 1).toString("base64");
      assert.throws(() => host.submitAsOrganizer("general", { files: [{ ...file, dataUrl: large }] }),
        (error) => error instanceof TeamHostHttpError && error.status === 413);
      const page = await client.getMessages("general", { limit: 1 });
      assert.equal(page.newestSeq, 2);
      assert.equal(page.hasMore, true);
      assert.equal((await client.getMessages("general", { beforeSeq: page.oldestSeq! })).oldestSeq, 1);
      assert.equal((await client.getMessages("general", { afterSeq: 0, limit: 1 })).newestSeq, 1);
    } finally {
      client.close();
      await host.stop();
      store.close();
      memberStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      assert.equal(rawAuthFile.headers.get("cache-control"), "private, no-store");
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
      assert.ok(memberStore.getMembership()?.revokedAt);
      const reopened = new TeamStore(memberDir);
      const restarted = new TeamClient({ store: reopened, fetchFn: async () => assert.fail("Revoked client contacted host") });
      try {
        assert.equal(restarted.getStatus().state, "error");
        assert.equal((await restarted.connect()).state, "error");
        assert.equal(restarted.getStatus().offlineCacheReady, false);
        assert.deepEqual(reopened.listCachedChannels(), []);
        assert.deepEqual(reopened.listCachedMessages("general"), []);
        assert.equal(reopened.getCachedMembers(), null);
        assert.equal(reopened.getCachedPolicy(), null);
        for (const read of [
          () => restarted.getChannels(), () => restarted.getMessages("general"),
          () => restarted.getMembers(), () => restarted.getPolicy(), () => restarted.searchMessages("Reply"),
        ]) {
          await assert.rejects(async () => read(), (err) => err instanceof TeamClientError && err.status === 401);
        }
      } finally {
        restarted.close();
        reopened.close();
      }
      await client.join(buildTeamInviteLink({ code: hostStore.createInvite().code, lanUrls, relayUrl: null }), "Rejoined");
      assert.equal(memberStore.getMembership()?.revokedAt, null);
      assert.equal(client.getStatus().state, "connected");
      hostStore.revokeMember(memberStore.getMembership()!.memberId);
      await assert.rejects(client.getPolicy(), (err) => err instanceof TeamClientError && err.status === 401);
      assert.ok(memberStore.getMembership()?.revokedAt);
      assert.equal(memberStore.getCachedPolicy(), null);
    } finally {
      client.close();
      await host.stop();
      hostStore.close();
      memberStore.close();
      rmSync(hostDir, { recursive: true, force: true });
      rmSync(memberDir, { recursive: true, force: true });
    }
  });

  it("persists a delayed 401 for the current token even after losing the WebSocket", { timeout: 5000 }, async () => {
    const dir = makeTempDir("xtwork-team-delayed-revoke-");
    const store = new TeamStore(join(dir, "host"));
    const cache = new TeamStore(join(dir, "member"));
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    const release = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const client = new TeamClient({
      store: cache, reconnectInitialMs: 10_000,
      fetchFn: async (input, init) => {
        const response = await fetch(input, init);
        if (response.status === 401) {
          received.resolve();
          await release.promise;
        }
        return response;
      },
    });
    try {
      const { lanUrls } = await host.start();
      host.submitAsOrganizer("general", { text: "old team history" });
      const joined = await client.join(buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null }), "Alice");
      assert.equal(cache.listCachedMessages("general").length, 1);
      assert.ok(cache.getCachedPolicy());
      store.revokeMember(joined.member.id);
      const denied = assert.rejects(client.getPolicy(), { status: 401, code: "REVOKED" });
      await received.promise;
      host.disconnectMember(joined.member.id, 1012, "Reconnect");
      await waitFor(() => client.getStatus().state === "connecting");
      assert.equal(cache.getMembership()?.revokedAt, null);
      await new Promise((resolve) => setTimeout(resolve, 60));
      release.resolve();
      await denied;
      assert.equal(client.getStatus().state, "error");
      assert.ok(cache.getMembership()?.revokedAt);
      assert.deepEqual(cache.listCachedChannels(), []);
      assert.deepEqual(cache.searchCachedMessages("old"), []);
      assert.equal(cache.getCachedMembers(), null);
      assert.equal(cache.getCachedPolicy(), null);
      const reopened = new TeamStore(join(dir, "member"));
      const offline = new TeamClient({ store: reopened });
      try {
        assert.equal(offline.getStatus().state, "error");
        await assert.rejects(offline.getMessages("general"), { status: 401 });
      } finally {
        offline.close();
        reopened.close();
      }
    } finally {
      release.resolve();
      client.close();
      await host.stop();
      cache.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("isolates delayed reads and transport failures from a replacement membership's cache", { timeout: 5000 }, async (context) => {
    const dir = makeTempDir("xtwork-team-switch-");
    const first = makeSearchHost(dir, "First");
    const second = makeSearchHost(dir, "Second");
    const cache = new TeamStore(join(dir, "member"));
    const release = Promise.withResolvers<void>();
    let delaying = false;
    let waiting = 0;
    const pause = async () => {
      waiting++;
      await release.promise;
    };
    const client = new TeamClient({
      store: cache,
      fetchFn: async (input, init) => {
        if (!delaying) return fetch(input, init);
        const url = new URL(String(input));
        if (url.searchParams.has("limit")) {
          await pause();
          throw new TypeError("Network request failed");
        }
        if (url.pathname === "/api/team/files/interrupted" || url.pathname === "/api/team/me") {
          return interruptedResponse(pause);
        }
        if (url.pathname === "/api/team/files/missing") return interruptedResponse(pause, 404);
        const response = await fetch(input, init);
        if (url.pathname === "/api/team/channels") {
          await pause();
          return response;
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        return new Response(new ReadableStream({
          async start(controller) {
            await pause();
            controller.enqueue(bytes);
            controller.close();
          },
        }), { status: response.status, headers: response.headers });
      },
    });
    try {
      const invite = await first.start();
      const { message } = first.host.submitAsOrganizer("general", {
        files: [{ mimeType: "image/png", dataUrl: "data:image/png;base64,AQID" }],
      });
      await client.join(invite, "Alice");
      delaying = true;
      const pending = [
        client.searchMessages("sample"), client.searchMessages("sample", { limit: 1 }),
        client.getMessages("general"), client.getChannels(), client.getMembers(), client.getPolicy(),
        client.fetchFile(message.attachments[0]!.url.split("/").at(-1)!),
        client.fetchFile("interrupted"), client.fetchFile("missing"), client.updateProfile({ name: "Alice Updated" }),
      ];
      const results = Promise.allSettled(pending);
      await waitFor(() => waiting === pending.length);
      delaying = false;
      client.leave();
      await client.join(await second.start(), "Bob");
      assert.equal(cache.searchCachedMessages("sample")[0]?.text, "sample from Second");
      assert.equal(cache.getCachedMembers()?.members[0]?.name, "Bob");
      assert.ok(cache.getCachedPolicy());
      const cacheReads = [
        context.mock.method(cache, "searchCachedMessages"), context.mock.method(cache, "listCachedChannels"),
        context.mock.method(cache, "listCachedMessagesPage"), context.mock.method(cache, "getCachedMembers"),
        context.mock.method(cache, "getCachedPolicy"),
      ];
      release.resolve();
      const [search, failed, history, channels, ...other] = await results;
      const empty = { status: "fulfilled", value: { query: "sample", messages: [], offlineCached: false } };
      assert.deepEqual(search, empty);
      assert.deepEqual(failed, empty);
      assert.deepEqual(history, { status: "fulfilled", value: {
        channelId: "general", messages: [], hasMore: false, oldestSeq: null, newestSeq: null, offlineCached: false,
      } });
      assert.deepEqual(channels, { status: "fulfilled", value: { channels: [], offlineCached: false } });
      for (const result of other) {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.status, 409);
        assert.equal(result.reason.code, "TEAM_SESSION_CHANGED");
      }
      for (const read of cacheReads) assert.equal(read.mock.callCount(), 0);
      assert.equal(client.getStatus().state, "connected");
      assert.equal((await client.searchMessages("sample")).messages[0]?.text, "sample from Second");
    } finally {
      release.resolve();
      client.close();
      await first.close();
      await second.close();
      cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards history and submit writes when unsharing precedes the initial channel sync", { timeout: 5000 }, async (context) => {
    const dir = makeTempDir("xtwork-team-before-sync-");
    const store = new TeamStore(join(dir, "host"));
    const cache = new TeamStore(join(dir, "member"));
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    const channel = store.shareThreadAsChannel({ threadId: "source", name: "Shared", initialMessages: [] });
    const initial = Promise.withResolvers<void>();
    const history = Promise.withResolvers<void>();
    const submission = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const client = new TeamClient({
      store: cache,
      onEvent: (event) => {
        if (event.type === "team_channels_changed") changed.resolve();
      },
      fetchFn: async (input, init) => {
        const response = await fetch(input, init);
        const path = new URL(String(input)).pathname;
        const pending = path === "/api/team/channels" ? initial
          : path.endsWith("/" + channel.id + "/messages") ? history
          : path.endsWith("/" + channel.id + "/submit") ? submission : null;
        if (pending) {
          pending.resolve();
          await release.promise;
        }
        return response;
      },
    });
    try {
      const { lanUrls } = await host.start();
      host.submitAsOrganizer(channel.id, { text: "confidential" });
      const joining = client.join(buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null }), "Alice");
      await initial.promise;
      const found = await client.searchMessages("confidential");
      assert.equal(found.messages[0]?.channelId, channel.id);
      assert.equal(cache.hasCachedChannel(channel.id), false);
      const page = client.getMessages(channel.id);
      const sent = client.submit(channel.id, { text: "also confidential" });
      await Promise.all([history.promise, submission.promise]);
      assert.equal(store.unshareThreadChannel(channel.id), true);
      host.notifyChannelsChanged();
      await changed.promise;
      assert.equal(cache.hasCachedChannel(channel.id), false);
      const writes = context.mock.method(cache, "upsertCachedMessages");
      release.resolve();
      const [result] = await Promise.all([page, sent, joining]);
      assert.deepEqual(result, {
        channelId: channel.id, messages: [], hasMore: false, oldestSeq: null, newestSeq: null, offlineCached: false,
      });
      assert.equal(writes.mock.callCount(), 0);
      assert.deepEqual(cache.searchCachedMessages("confidential"), []);
    } finally {
      release.resolve();
      client.close();
      await host.stop();
      cache.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards history, catch-up and search results delayed until after unsharing", { timeout: 5000 }, async () => {
    const dir = makeTempDir("xtwork-team-stale-");
    const store = new TeamStore(join(dir, "host"));
    const cache = new TeamStore(join(dir, "member"));
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    const pause = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    let blocked = 0;
    let target = "";
    const client = new TeamClient({
      store: cache,
      fetchFn: async (input, init) => {
        const response = await fetch(input, init);
        if (target && (String(input).includes(target) || String(input).includes("/api/team/search?"))) {
          const data = await response.json();
          if (++blocked === 3) ready.resolve();
          await pause.promise;
          return Response.json(data);
        }
        return response;
      },
    });
    try {
      const { lanUrls } = await host.start();
      const channel = store.shareThreadAsChannel({ threadId: "original", name: "Shared", initialMessages: [] });
      await client.join(buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null }), "Alice");
      target = "/" + channel.id + "/messages?";
      const visible = host.submitAsOrganizer("general", { text: "visible sample" }).message;
      const message = host.submitAsOrganizer(channel.id, { text: "confidential sample" }).message;
      const pending = client.getMessages(channel.id);
      const searching = client.searchMessages("sample");
      await client.submit(channel.id, { text: "also confidential" });
      await ready.promise;
      assert.ok(cache.searchCachedMessages("confidential").length > 0);
      assert.equal(store.unshareThreadChannel(channel.id), true);
      host.notifyChannelsChanged();
      await waitFor(() => !cache.hasCachedChannel(channel.id));
      pause.resolve();
      assert.deepEqual((await pending).messages, []);
      assert.deepEqual((await searching).messages, [visible]);
      assert.deepEqual(cache.upsertCachedMessages([message]), []);
      assert.deepEqual(cache.listCachedMessages(channel.id), []);
      await host.stop();
      await waitFor(() => client.getStatus().state === "connecting");
      const search = await client.searchMessages("confidential");
      assert.equal(search.offlineCached, true);
      assert.deepEqual(search.messages, []);
    } finally {
      pause.resolve();
      client.close();
      await host.stop();
      cache.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps history and search results out of a new channel reusing the removed channel's ID", { timeout: 5000 }, async () => {
    const dir = makeTempDir("xtwork-team-reused-id-");
    const store = new TeamStore(join(dir, "host"));
    const cache = new TeamStore(join(dir, "member"));
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let blocked = 0;
    let target = "";
    const client = new TeamClient({
      store: cache,
      fetchFn: async (input, init) => {
        const response = await fetch(input, init);
        if (target && (String(input).includes(target) || String(input).includes("/api/team/search?"))) {
          const data = await response.json();
          if (++blocked === 2) ready.resolve();
          await release.promise;
          return Response.json(data);
        }
        return response;
      },
    });
    try {
      const { lanUrls } = await host.start();
      const share = () => store.shareThreadAsChannel({ threadId: "private", name: "Discussion", initialMessages: [] });
      const channel = share();
      host.submitAsOrganizer(channel.id, { text: "old channel content" });
      await client.join(buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null }), "Alice");
      assert.ok(cache.getSyncedSeq(channel.id) > 0);
      target = "/" + channel.id + "/messages?";
      const pending = client.getMessages(channel.id);
      const searching = client.searchMessages("old channel", { channelId: channel.id });
      await ready.promise;
      assert.equal(store.unshareThreadChannel(channel.id), true);
      host.notifyChannelsChanged();
      await waitFor(() => !cache.hasCachedChannel(channel.id));
      assert.notEqual(store.createChannel({ name: channel.id }).id, channel.id);
      const next = share();
      assert.notEqual(next.id, channel.id);
      const createdAt = new Date(Date.parse(channel.createdAt) + 1000).toISOString();
      host.broadcast({
        type: "team_channels_changed", timestamp: createdAt,
        data: { channels: [store.ensureDefaultChannel(), { ...next, id: channel.id, createdAt }] },
      });
      await waitFor(() => cache.getCachedChannelCreatedAt(channel.id) === createdAt);
      release.resolve();
      assert.deepEqual((await pending).messages, []);
      assert.deepEqual((await searching).messages, []);
      assert.deepEqual(cache.listCachedMessages(channel.id), []);
      assert.deepEqual(cache.searchCachedMessages("old channel"), []);
      assert.equal(cache.getSyncedSeq(channel.id), 0);
    } finally {
      release.resolve();
      client.close();
      await host.stop();
      cache.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops accepting WS reconnects before waiting for AI cancellation", { timeout: 4000 }, async () => {
    const dir = makeTempDir("xtwork-team-shutdown-");
    const store = new TeamStore(dir);
    const aborting = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const host = new TeamHost({
      store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0,
      onAskAi: ({ signal }) => {
        signal.addEventListener("abort", () => aborting.resolve());
        return release.promise;
      },
    });
    let retry: WebSocket | undefined;
    try {
      const { port } = await host.start();
      const member = store.redeemInvite({ code: store.createInvite().code, name: "Alice" });
      assert.ok(member.ok);
      const url = `ws://127.0.0.1:${port}/ws/team?token=${member.token}`;
      const first = new WebSocket(url);
      await new Promise<void>((resolve, reject) => { first.onopen = () => resolve(); first.onerror = reject; });
      const closed = new Promise<number>((resolve) => { first.onclose = (event) => resolve(event.code); });
      host.submitAsOrganizer("general", { text: "@小瞳 slow" });
      await waitFor(() => host.isChannelGenerating("general"));
      const stopping = host.stop();
      await aborting.promise;
      retry = new WebSocket(url);
      const attempted = retry;
      const accepted = await new Promise<boolean>((resolve) => {
        attempted.onopen = () => resolve(true);
        attempted.onerror = () => resolve(false);
      });
      assert.equal(accepted, false);
      release.resolve();
      await stopping;
      assert.equal(await closed, 1001);
      assert.deepEqual(host.getConnectedMemberIds(), []);
      assert.equal(host.isRunning(), false);
    } finally {
      retry?.close();
      release.resolve();
      await host.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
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

      const missedBeforeSend = hostStore.appendMessage({
        channelId: "general", role: "user", text: "Missed before submit",
        author: { memberId: TEAM_ORGANIZER_ID, name: "Organizer", avatar: null },
      });
      const recent = { afterSeq: missedMessages.at(-1)!.seq };
      await client.submit("general", { text: "Cached before host shutdown" });
      await waitFor(() => memberStore.listCachedMessages("general", recent).some((msg) => msg.id === missedBeforeSend.id));
      const onlinePage = await client.getMessages("general", recent);
      assert.equal(onlinePage.offlineCached, false);
      assert.ok(onlinePage.messages.some((m) => m.text === "Cached before host shutdown"));

      await host.stop();
      await waitFor(() => client.getStatus().state === "connecting");

      const cachedChannels = await client.getChannels();
      assert.equal(cachedChannels.offlineCached, true);
      assert.ok(cachedChannels.channels.some((c) => c.id === "general"));

      const cachedMessages = await client.getMessages("general", recent);
      assert.equal(cachedMessages.offlineCached, true);
      assert.ok(cachedMessages.messages.some((m) => m.text === "Cached before host shutdown"));

      const restartedStore = new TeamStore(memberDir);
      const restarted = new TeamClient({ store: restartedStore });
      try {
        const members = await restarted.getMembers();
        assert.equal(members.members[0]?.name, joined.member.name);
        assert.equal(members.members[0]?.online, false);
        assert.equal((await restarted.getPolicy()).mode, hostStore.getPolicy().mode);
        const page = await restarted.getMessages("general", { limit: 2 });
        assert.ok(page.offlineCached && page.hasMore);
        assert.equal(page.messages.at(-1)?.text, "Cached before host shutdown");
      } finally {
        restarted.close();
        restartedStore.close();
      }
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
  it("rejects malformed, excessive and stalled relay uploads and releases their reservations", (context) => {
    context.mock.timers.enable({ apis: ["setTimeout"] });
    const errors: Array<{ id: string; status: number }> = [];
    let wire: RelaySocket;
    class RelaySocket extends EventTarget {
      readonly readyState = 1;
      constructor() { super(); wire = this; }
      close() {}
      send(payload: string) {
        const frame = JSON.parse(payload);
        if (frame.t === "herr") errors.push(frame);
      }
    }
    const relay = new TeamRelayClient({
      relayServerUrl: "https://relay.test", relayCode: "test", teamName: "Team", localPort: 1,
      WebSocketCtor: RelaySocket as unknown as typeof WebSocket,
    });
    const send = (frame: unknown) => wire.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
    const start = (id: string) => send({ t: "hreq", id, method: "POST", path: "/upload", headers: {}, streamed: true });
    const check = (id: string, status: number) => {
      const error = errors.shift();
      assert.equal(error?.id, id);
      assert.equal(error?.status, status);
    };
    relay.start();
    try {
      for (const b of ["?!!=", "Zg", "Zg==\n", "Zh==", null, 12, {}]) {
        start("bad");
        send({ t: "hreq_chunk", id: "bad", b });
        check("bad", 400);
      }
      for (const extra of [{ headers: { a: 5 } }, { method: 10 }, { path: false }, { b: "abc!" }, { streamed: 1 }]) {
        send({ t: "hreq", id: "invalid", method: "POST", path: "/", headers: {}, ...extra });
        check("invalid", 400);
      }
      send({ t: "hreq_end", id: 12 });
      check("", 400);
      for (const id of ["a", "b", "c", "d", "excess"]) start(id);
      check("excess", 429);
      const b = Buffer.alloc(48 * 1024, 1).toString("base64");
      for (let i = 0; i < 342; i++) {
        send({ t: "hreq_chunk", id: "a", b });
        send({ t: "hreq_chunk", id: "b", b });
      }
      check("a", 429);
      for (const id of ["b", "c", "d"]) send({ t: "hcancel", id });
      start("stalled");
      context.mock.timers.tick(30_000);
      check("stalled", 408);
      for (const id of ["stalled", "b", "c", "d"]) start(id);
      relay.stop();
      context.mock.timers.tick(30_000);
      assert.deepEqual(errors, []);
    } finally {
      relay.stop();
    }
  });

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
      assert.equal(relayClient.getStatus().legacyRelayCode, true);
      assert.ok(relayFrames.some((frame) => frame.t === "register" && frame.capabilities?.includes("hreq_stream")));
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

describe("team desktop routes", () => {
  it("rejects pending offline member and policy reads when leaving as soon as channels load", { timeout: 6000 }, async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-leave-offline-");
    const first = makeSearchHost(dir, "First");
    const member = makeTeamService({ stateDir: join(dir, "member") });
    try {
      await member.joinTeam({ inviteLink: await first.start(), name: "Offline Reader" });
      await first.host.stop();
      await waitFor(() => member.getStatus().client?.state === "connecting");
      assert.equal((await member.getMembers()).members[0]?.name, "Offline Reader");
      assert.equal((await member.getPolicy()).mode, DEFAULT_TEAM_POLICY.mode);
      const reads = Promise.allSettled([member.getMembers(), member.getPolicy()]);
      const channels = await member.listChannels();
      assert.equal(channels.offlineCached, true);
      await member.leaveTeam();
      for (const result of await reads) {
        assert.equal(result.status, "rejected");
        assert.equal(result.reason.status, 409);
        assert.equal(result.reason.code, "TEAM_SESSION_CHANGED");
      }
    } finally {
      await member.close();
      await first.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects completed and interrupted file reads after switching teams and preserves revocation errors", { timeout: 6000 }, async (context) => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-file-switch-");
    const first = makeSearchHost(dir, "First");
    const second = makeSearchHost(dir, "Second");
    const reading = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const member = makeTeamService({
      stateDir: join(dir, "member"),
      clientFetchFn: async (input, init) => {
        if (new URL(String(input)).pathname !== "/api/team/files/interrupted") return fetch(input, init);
        return interruptedResponse(() => {
          reading.resolve();
          return release.promise;
        });
      },
    });
    try {
      await member.joinTeam({ inviteLink: await first.start(), name: "Alice" });
      context.mock.method(TeamClient.prototype, "fetchFile", async () => {
        await release.promise;
        return { bytes: Buffer.from("first"), mimeType: "image/png" };
      }, { times: 1 });
      const changed = { status: 409, code: "TEAM_SESSION_CHANGED" };
      const denied = Promise.all([
        assert.rejects(member.readFile("completed"), changed),
        assert.rejects(member.readFile("interrupted"), changed),
      ]);
      await reading.promise;
      await member.joinTeam({ inviteLink: await second.start(), name: "Bob" });
      release.resolve();
      await denied;
      const current = member.getStatus().client;
      assert.ok(current?.memberId);
      assert.equal(current.state, "connected");
      await assert.rejects(member.readFile("missing"), { status: 404 });
      second.host.disconnectMember(current.memberId, 4001, "Membership revoked");
      await waitFor(() => member.getStatus().client?.state === "error");
      const revoked = { status: 401, code: "REVOKED" };
      await assert.rejects(member.getMembers(), revoked);
      await assert.rejects(member.getPolicy(), revoked);
      await assert.rejects(member.readFile("missing"), revoked);
    } finally {
      release.resolve();
      await member.close();
      await first.close();
      await second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards member reads when teams switch during channel lookup or its fallback", { timeout: 6000 }, async (context) => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-service-switch-");
    const first = makeSearchHost(dir, "First");
    const second = makeSearchHost(dir, "Second");
    const member = makeTeamService({ stateDir: join(dir, "member") });
    const release = Promise.withResolvers<void>();
    try {
      await member.joinTeam({ inviteLink: await first.start(), name: "Alice" });
      const getChannels = TeamClient.prototype.getChannels;
      const getMessages = TeamClient.prototype.getMessages;
      const searchMessages = TeamClient.prototype.searchMessages;
      let lookups = 0;
      let waiting = 0;
      context.mock.method(TeamClient.prototype, "getChannels", async function (this: TeamClient) {
        const fail = ++lookups === 3;
        const data = await getChannels.call(this);
        waiting++;
        await release.promise;
        if (fail) throw new Error("Channel lookup failed");
        return data;
      }, { times: 3 });
      context.mock.method(TeamClient.prototype, "getMessages", async function (this: TeamClient, id: string) {
        const data = await getMessages.call(this, id);
        waiting++;
        await release.promise;
        return data;
      }, { times: 1 });
      context.mock.method(TeamClient.prototype, "searchMessages", async function (this: TeamClient, query: string) {
        const data = await searchMessages.call(this, query);
        waiting++;
        await release.promise;
        return data;
      }, { times: 1 });
      const pending = Promise.all([
        member.listChannels(), member.getMessages("general"),
        member.searchMessages("sample"), member.searchMessages("sample"), member.searchMessages("sample"),
      ]);
      await waitFor(() => waiting === 5);
      await member.joinTeam({ inviteLink: await second.start(), name: "Bob" });
      const channelReads = context.mock.method(TeamClient.prototype, "getChannels");
      const cacheReads = context.mock.method(TeamStore.prototype, "listCachedChannels");
      release.resolve();
      const [channels, page, ...searches] = await pending;
      const empty = { query: "sample", results: [], messages: [], offlineCached: false };
      for (const result of searches) assert.deepEqual(result, empty);
      assert.equal(channelReads.mock.callCount(), 0);
      assert.equal(cacheReads.mock.callCount(), 0);
      assert.deepEqual(channels, { channels: [], offlineCached: false });
      assert.deepEqual(page, {
        channelId: "general", messages: [], hasMore: false, oldestSeq: null, newestSeq: null, offlineCached: false,
      });
      const current = await member.searchMessages("sample");
      assert.equal(current.results.length, 1);
      assert.equal(current.results[0]?.channelName, "Second");
      assert.equal(current.results[0]?.text, "sample from Second");
    } finally {
      release.resolve();
      await member.close();
      await first.close();
      await second.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops search results unshared while the member service is loading channel names", { timeout: 5000 }, async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-search-");
    const store = new TeamStore(join(dir, "host"));
    const host = new TeamHost({ store, filesDir: join(dir, "team-files"), bindHost: "127.0.0.1", port: 0 });
    const ready = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const changed = Promise.withResolvers<void>();
    let searching = false;
    const member = makeTeamService({
      stateDir: join(dir, "member"),
      clientFetchFn: async (input, init) => {
        const response = await fetch(input, init);
        if (searching && new URL(String(input)).pathname === "/api/team/channels") {
          ready.resolve();
          await release.promise;
        }
        return response;
      },
    });
    try {
      const { lanUrls } = await host.start();
      const channel = store.shareThreadAsChannel({ threadId: "private", name: "Discussion", initialMessages: [] });
      host.submitAsOrganizer(channel.id, { text: "secret sample" });
      const visible = host.submitAsOrganizer("general", { text: "visible sample" }).message;
      await member.joinTeam({
        inviteLink: buildTeamInviteLink({ code: store.createInvite().code, lanUrls, relayUrl: null }),
        name: "Alice",
      });
      member.subscribe((event) => {
        if (event.type === "team_channels_changed" && !event.data.channels.some((ch) => ch.id === channel.id)) {
          changed.resolve();
        }
      });
      searching = true;
      const pending = member.searchMessages("sample");
      await ready.promise;
      assert.equal(store.unshareThreadChannel(channel.id), true);
      host.notifyChannelsChanged();
      await changed.promise;
      release.resolve();
      const response = await pending;
      assert.deepEqual(response.results, [{ ...visible, channelName: store.ensureDefaultChannel().name }]);
      assert.deepEqual(response.messages, response.results);
    } finally {
      release.resolve();
      await member.close();
      await host.stop();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates host settings, shares a snapshot once and never alters the source thread", async () => {
    const { makeTeamService, serveTeam } = await import("./teamRoutes.ts");
    const { EnvironmentAuth } = await import("../auth/EnvironmentAuth.ts");
    const { setActiveXtworkPolicyHook } = await import("../im/XtworkImService.ts");
    const { AuthOrchestrationReadScope, AuthOrchestrationOperateScope } = await import("@t3tools/contracts");
    const { HttpServerRequest } = await import("effect/http");
    const Effect = await import("effect/Effect");
    const DateTime = await import("effect/DateTime");
    const now = DateTime.makeUnsafe(Date.now());
    const dir = makeTempDir("xtwork-team-routes-");
    const thread = { id: "source", title: "Desktop", projectId: "p", archivedAt: null, deletedAt: null, updatedAt: now };
    const source = [
      { role: "user", text: "one", createdAt: now },
      { role: "system", text: "private", createdAt: now },
      { role: "assistant", text: "two", createdAt: now },
    ];
    const blocked = ["scheduled-message", "scheduled-run", "protected", "scheduled-thread", "scheduled-task", "private"];
    const service = makeTeamService({
      stateDir: dir, bindHost: "127.0.0.1", defaultPort: 0,
      projectService: { listShells: () => Effect.succeed([{ id: "p", title: "Project" }]) } as never,
      orchestrator: {
        getShellSnapshot: () => Effect.succeed({ threads: [
          thread,
          ...["xtwork-team-general", "xtwork-im-dm-a", "xtwork-work-1"].map((id) => ({ ...thread, id })),
          { ...thread, id: "archived", archivedAt: now },
          { ...thread, id: "deleted", deletedAt: now },
          ...blocked.map((id) => ({
            ...thread, id,
            ...(id === "private" ? { protected: true } : {}),
            ...(id === "scheduled-thread" ? { creationSource: "scheduled_task" } : {}),
            ...(id === "scheduled-task" ? { scheduledTaskId: "job" } : {}),
          })),
        ] }),
        getThreadRecords: (id: string) => {
          assert.ok(["source", "scheduled-message", "scheduled-run"].includes(id));
          return Effect.succeed({
            thread: { ...thread, id },
            messages: id === "scheduled-message" ? [...source, { ...source[1], scheduledTaskId: "job" }] : source,
            runs: id === "scheduled-run" ? [{ scheduledTaskId: "job" }] : [],
          });
        },
      } as never,
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const request = HttpServerRequest.fromWeb(new Request("http://localhost/api/xtwork/team/" + path, {
        method,
        headers: { Authorization: "Bearer session", "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      const result = await Effect.runPromise(serveTeam(service).pipe(
        Effect.provideService(HttpServerRequest.HttpServerRequest, request),
        Effect.provideService(EnvironmentAuth, { authenticateHttpRequest: () => Effect.succeed({
          subject: "desktop-bootstrap", scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        }) } as never),
      ));
      assert.equal(result.body._tag, "Uint8Array");
      return { status: result.status, data: JSON.parse(new TextDecoder().decode(result.body.body)) };
    };
    try {
      setActiveXtworkPolicyHook({ isProtectedThread: (id: string) => id === "protected" } as never);
      assert.equal((await call("GET", "audit")).status, 403);
      for (const port of [1.5, -1, 65536, "bad"]) {
        assert.equal((await call("POST", "host/enable", { port })).status, 400);
      }
      assert.equal((await call("POST", "host/enable", {})).status, 200);
      const before = await call("GET", "shareable-threads");
      assert.deepEqual(before.data.threads.map((item: { id: string }) => item.id), ["source"]);
      for (const threadId of blocked) {
        assert.equal((await call("POST", "channels/share", { threadId })).status, 403);
      }
      assert.equal(before.data.threads[0].projectTitle, "Project");
      assert.equal((await call("POST", "channels/share", { threadId: "xtwork-team-general" })).status, 404);
      const share = () => call("POST", "channels/share", { threadId: "source" });
      const { channel } = (await share()).data;
      assert.equal(channel.kind, "thread");
      assert.equal(channel.linkedThreadId, "source");
      assert.equal((await share()).data.channel.id, channel.id);
      assert.equal((await call("GET", "channels/" + channel.id + "/messages")).data.messages.length, 2);
      assert.equal((await call("GET", "shareable-threads")).data.threads[0].sharedChannelId, channel.id);
      const endpoint = "channels/" + channel.id;
      const newest = (await call("GET", endpoint + "/messages?limit=1")).data;
      assert.ok(newest.hasMore);
      assert.equal(newest.messages[0].text, "two");
      const older = (await call("GET", endpoint + "/messages?beforeSeq=" + newest.oldestSeq)).data;
      assert.deepEqual(older.messages.map((m: { text: string }) => m.text), ["one"]);
      const forward = (await call("GET", endpoint + "/messages?afterSeq=0&limit=1")).data;
      assert.equal(forward.newestSeq, older.oldestSeq);
      assert.equal((await call("PATCH", endpoint, { name: "Renamed" })).data.channel.name, "Renamed");
      assert.ok((await call("POST", endpoint + "/archive")).data.channel.archivedAt);
      assert.equal((await service.searchMessages("two")).results[0]?.channelName, "Renamed");
      assert.equal((await call("POST", endpoint + "/submit", { text: "blocked" })).status, 409);
      assert.equal((await call("POST", endpoint + "/unarchive")).data.channel.archivedAt, null);
      assert.equal((await call("POST", endpoint + "/unshare")).data.unshared, true);
      assert.equal((await call("GET", endpoint + "/messages")).status, 404);
      assert.equal((await call("GET", "shareable-threads")).data.threads[0].alreadyShared, false);
      assert.equal((await call("GET", "audit?limit=1")).data.entries[0].action, "thread_unshared");
      for (const invalid of [
        [], { mode: "sometimes" }, { topics: [42] }, { topics: ["x".repeat(201)] },
        { topics: Array(51).fill("one") }, { ratePerMemberPerHour: 0 }, { ratePerChannelPerHour: 1.5 },
        { ratePerChannelPerHour: -1 }, { ratePerMemberPerHour: "2" },
      ]) assert.equal((await call("POST", "policy", invalid)).status, 400);
      const topics = Array.from({ length: 50 }, (_, i) => String(i).padEnd(200, "x"));
      const policy = await call("POST", "policy", { mode: "topics", topics, ratePerMemberPerHour: null });
      assert.deepEqual(policy.data.policy.topics, topics);
      assert.equal(policy.data.policy.ratePerMemberPerHour, null);
    } finally {
      setActiveXtworkPolicyHook(undefined);
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes unshared images from disk and denies stale URLs on both download paths", async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-files-");
    const service = makeTeamService({ stateDir: dir, defaultPort: 0, bindHost: "127.0.0.1" });
    const store = new TeamStore(dir);
    try {
      const { host } = await service.enableHost();
      const member = store.redeemInvite({ code: store.createInvite().code, name: "Alice" });
      assert.ok(member.ok);
      const download = async (name: string) => {
        const response = await fetch(host!.lanUrls[0] + "/api/team/files/" + name, {
          headers: { Authorization: "Bearer " + member.token },
        });
        await response.arrayBuffer();
        return response.status;
      };
      const channel = store.shareThreadAsChannel({ threadId: "desktop", name: "Shared", initialMessages: [] });
      const image = { mimeType: "image/png", dataUrl: "data:image/png;base64,AQID" };
      await service.submitMessage(channel.id, { files: [image, image] });
      const [first, second] = store.listMessages(channel.id)[0]!.attachments;
      const removed = first!.url.split("/").at(-1)!;
      const kept = second!.url.split("/").at(-1)!;
      const path = join(dir, "team-files", removed);
      assert.equal(await download(removed), 200);
      assert.equal(await download(kept), 200);
      assert.deepEqual((await service.readFile(removed)).bytes, Buffer.from([1, 2, 3]));
      store.appendMessage({
        channelId: "general", role: "user", text: "shared copy", attachments: [{ ...second!, name: removed }],
        author: { memberId: TEAM_ORGANIZER_ID, name: "Owner", avatar: null },
      });
      assert.equal(service.unshareThreadChannel(channel.id), true);
      assert.equal(existsSync(path), false);
      assert.equal(existsSync(join(dir, "team-files", kept)), true);
      assert.equal(await download(removed), 404);
      writeFileSync(path, Buffer.from([1, 2, 3]));
      assert.equal(await download(removed), 404);
      await assert.rejects(service.readFile(removed), { status: 404, code: "FILE_NOT_FOUND" });
      assert.equal(await download(kept), 200);
    } finally {
      store.close();
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops AI and notifies members even when unlinking an unshared image fails with EACCES", async (context) => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-denied-unlink-");
    const store = new TeamStore(dir);
    const cache = new TeamStore(join(dir, "member"));
    const client = new TeamClient({ store: cache });
    const started = Promise.withResolvers<AbortSignal>();
    const service = makeTeamService({
      stateDir: dir, defaultPort: 0, bindHost: "127.0.0.1",
      onAskAi: ({ signal }) => new Promise<void>((resolve) => {
        started.resolve(signal);
        signal.addEventListener("abort", () => resolve());
      }),
    });
    try {
      const { host } = await service.enableHost();
      assert.equal(host?.relay.legacyRelayCode, false);
      const channel = store.shareThreadAsChannel({ threadId: "desktop", name: "Shared", initialMessages: [] });
      await client.join(buildTeamInviteLink({
        code: store.createInvite().code, lanUrls: host!.lanUrls, relayUrl: null,
      }), "Alice");
      assert.ok(cache.hasCachedChannel(channel.id));
      const image = { mimeType: "image/png", dataUrl: "data:image/png;base64,AQID" };
      const { message, asked } = await service.submitMessage(channel.id, { text: "@小瞳 help", files: [image, image] });
      assert.ok(asked);
      const signal = await started.promise;
      const [first, second] = message.attachments.map((attachment) => attachment.url.split("/").at(-1)!);
      assert.equal(signal.aborted, false);
      assert.equal((await client.fetchFile(first!)).bytes.length, 3);
      const denied = context.mock.method(fs, "unlinkSync", () => {
        throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
      }, { times: 1 });
      assert.equal(service.unshareThreadChannel(channel.id), true);
      assert.equal(denied.mock.callCount(), 1);
      assert.equal(signal.aborted, true);
      assert.equal(store.getChannel(channel.id), null);
      assert.deepEqual(store.listMessages(channel.id), []);
      await waitFor(() => !cache.hasCachedChannel(channel.id));
      assert.equal(existsSync(join(dir, "team-files", first!)), true);
      assert.equal(existsSync(join(dir, "team-files", second!)), false);
      await assert.rejects(client.fetchFile(first!), { status: 404 });
      await assert.rejects(service.readFile(first!), { status: 404 });
    } finally {
      client.close();
      await service.close();
      store.close();
      cache.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("surfaces a persisted host startup error without leaking credentials", async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const dir = makeTempDir("xtwork-team-busy-");
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const store = new TeamStore(dir);
    const config = store.updateHostConfig({ enabled: true, port: (server.address() as AddressInfo).port });
    store.close();
    const service = makeTeamService({ stateDir: dir, bindHost: "127.0.0.1" });
    try {
      await service.startFromPersistedState();
      assert.match(service.getStatus().host?.hostError ?? "", /EADDRINUSE/u);
      assert.ok(!JSON.stringify(service.getStatus()).includes(config.hostSecret));
    } finally {
      await service.close();
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("teamService AI streaming", () => {
  it("wakes on deltas, persists images for both dispatch paths, interrupts and never saves partial output", async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const { resolveAttachmentPath } = await import("../attachmentStore.ts");
    const Effect = await import("effect/Effect");
    const Stream = await import("effect/Stream");
    const Queue = await import("effect/Queue");
    const queue = await Effect.runPromise(Queue.unbounded<unknown>());
    const dir = makeTempDir("xtwork-team-stream-");
    const threadId = "xtwork-team-general";
    const commands: Array<{ type: string; runId?: string }> = [];
    const events: TeamWireEvent[] = [];
    let runId = "";
    let status = "running";
    let text = "";
    const image = Buffer.from("test bytes");
    type Message = {
      messageId: string;
      text: string;
      attachments: import("@t3tools/contracts").ChatAttachment[];
    };
    const service = makeTeamService({
      stateDir: dir, bindHost: "127.0.0.1", defaultPort: 0,
      projects: { ensureScratchProject: Effect.succeed({ projectId: "proj" }) } as never,
      orchestrator: {
        streamDomainEvents: Stream.fromQueue(queue),
        getThreadShell: () => Effect.succeed(runId ? { id: threadId } : null),
        dispatch: (command: Message & { type: string; runId?: string; initialMessage?: Message }) => {
          commands.push(command);
          if (command.type === "run.interrupt") return Effect.succeed({ storedEvents: [] });
          const msg = command.initialMessage ?? command;
          assert.match(msg.text, /Asia\/Singapore/u);
          assert.equal(msg.attachments.length, 1);
          const file = resolveAttachmentPath({ attachmentsDir: join(dir, "attachments"), attachment: msg.attachments[0]! });
          assert.deepEqual(readFileSync(file!), image);
          runId = "run-" + commands.length;
          return Effect.succeed({ storedEvents: [{ event: {
            type: "run.created", payload: { id: runId, userMessageId: msg.messageId },
          } }] });
        },
        getThreadRecords: () => Effect.succeed({
          runs: [{ id: runId, status }],
          messages: [{ role: "assistant", runId, text }],
        }),
      } as never,
    });
    service.subscribe((event) => events.push(event));
    const submit = () => service.submitMessage("general", {
      text: "@小瞳 photo", sentAtTimeZone: "Asia/Singapore",
      files: [{ mimeType: "image/png", dataUrl: "data:image/png;base64," + image.toString("base64") }],
    });
    try {
      await service.enableHost({ hostName: "Owner" });
      await submit();
      await waitFor(() => !!runId);
      text = "partial";
      Queue.offerUnsafe(queue, { type: "message.updated", threadId, payload: { runId, role: "assistant" } });
      await waitFor(() => events.some((e) => e.type === "team_message_delta" && e.data.text === text));
      assert.equal(await service.stopChannelGeneration("general"), true);
      await waitFor(() => commands.some((cmd) => cmd.type === "run.interrupt" && cmd.runId === "run-1"));
      assert.ok(events.some((e) => e.type === "team_channel_generating" && !e.data.generating));
      assert.equal((await service.getMessages("general")).messages.length, 1);
      await submit();
      await waitFor(() => commands.some((cmd) => cmd.type === "message.dispatch"));
      status = "failed";
      Queue.offerUnsafe(queue, { type: "run.updated", threadId, payload: { id: runId, status } });
      await waitFor(() => events.some((e) => e.type === "team_message_added" && e.data.role === "assistant"));
      const replies = (await service.getMessages("general")).messages.filter((m) => m.role === "assistant");
      assert.equal(replies.length, 1);
      assert.match(replies[0]!.text, /Owner/u);
      assert.doesNotMatch(replies[0]!.text, /partial/u);
      assert.deepEqual(commands.map((cmd) => cmd.type), ["thread.create", "run.interrupt", "message.dispatch", "run.interrupt"]);
    } finally {
      await service.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads only the dispatched run and retains every assistant response piece", async () => {
    const { makeTeamService } = await import("./teamService.ts");
    const Effect = await import("effect/Effect");
    const Stream = await import("effect/Stream");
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
        streamDomainEvents: Stream.never,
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
