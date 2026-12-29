import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_TEAM_POLICY, type TeamChannel, type TeamMember } from "@t3tools/shared/xtworkTeam";
import type {
  TeamMessage,
  TeamStatusResponse,
  TeamSubmitResult,
} from "@t3tools/shared/xtworkTeam";
import {
  addTeamChannelMessage,
  applyTeamChannelList,
  applyTeamChannelPage,
  nextTeamGeneration,
  removeTeamChannel,
  type TeamChannelState,
} from "./teamChannelState.ts";
import { assignTeamEcho, settleTeamDelivery, type PendingMessage } from "./teamDelivery.ts";
import {
  applyMentionSelection,
  teamStatusUpdates,
  detectActiveMention,
  formatTeamMessageTimeTooltip,
  loadTeamNicknames,
  loadTeamNotes,
  loadTeamReadMarks,
  loadTeamScroll,
  mergeTeamPage,
  resolveTeammateDisplayName,
  saveTeamNicknames,
  saveTeamNotes,
  saveTeamReadMarks,
  saveTeamScroll,
  teamMentionCandidates,
  applyTeamMessageDelta,
  buildQuoteSnippet,
  calculateImageCompressionParams,
  clearStreamingDeltasForChannel,
  computeChannelUnreadCount,
  deriveTeamAvatarColor,
  deriveTeamConnectionSummary,
  describeTeamSubmitNotice,
  formatRelayHost,
  formatTeamMessageTime,
  formatTeamRelativeTime,
  formatTopicsText,
  getStreamingDeltasForChannel,
  getTeamInitials,
  isTeamClientRevoked,
  mergeTeamMessages,
  parseSseChunk,
  parseTopicsText,
  pruneStreamingDeltasForMessage,
  resolveTeamAvatarUrl,
  upsertTeamMessage,
} from "./teamViewHelpers.ts";

function makeMessage(overrides: Partial<TeamMessage> & { readonly id: string; readonly seq: number }): TeamMessage {
  return {
    channelId: "ch_general",
    role: "user",
    author: { memberId: "m_1", name: "林青", avatar: null },
    text: `消息 ${overrides.seq}`,
    attachments: [],
    replyToId: null,
    quote: null,
    sentAtTimeZone: null,
    createdAt: `2026-12-08T08:0${overrides.seq % 10}:00.000Z`,
    ...overrides,
  };
}

test("mergeTeamMessages deduplicates by id and seq and orders by seq ascending", () => {
  const m1 = makeMessage({ id: "msg_1", seq: 1, text: "旧版本" });
  const m3 = makeMessage({ id: "msg_3", seq: 3, text: "第三条" });
  const m2 = makeMessage({ id: "msg_2", seq: 2, text: "第二条" });
  const m1Updated = makeMessage({ id: "msg_1", seq: 1, text: "更新版本" });
  const m3Replaced = makeMessage({ id: "msg_3_canonical", seq: 3, text: "规范第三条" });

  const merged = mergeTeamMessages([m3, m1], [m2, m1Updated, m3Replaced]);
  assert.deepEqual(
    merged.map((item) => [item.seq, item.id, item.text]),
    [
      [1, "msg_1", "更新版本"],
      [2, "msg_2", "第二条"],
      [3, "msg_3_canonical", "规范第三条"],
    ],
  );

  const upserted = upsertTeamMessage(merged, makeMessage({ id: "msg_4", seq: 4, text: "第四条" }));
  assert.equal(upserted.length, 4);
  assert.equal(upserted[3]?.id, "msg_4");
});

test("applyTeamMessageDelta supports both incremental and cumulative streaming and prunes cleanly", () => {
  let deltas = applyTeamMessageDelta(
    {},
    { channelId: "ch_1", messageId: "stream_1", text: "你好", done: false },
    "2026-12-08T08:00:01.000Z",
  );
  deltas = applyTeamMessageDelta(
    deltas,
    { channelId: "ch_1", messageId: "stream_1", text: "你好，这是", done: false },
    "2026-12-08T08:00:02.000Z",
  );
  deltas = applyTeamMessageDelta(
    deltas,
    { channelId: "ch_1", messageId: "stream_1", text: "增量片段", done: false },
    "2026-12-08T08:00:03.000Z",
  );
  assert.equal(getStreamingDeltasForChannel(deltas, "ch_1")[0]?.text, "你好，这是增量片段");

  const assistantFinal = makeMessage({
    id: "msg_assistant_99",
    seq: 99,
    channelId: "ch_1",
    role: "assistant",
    text: "你好，这是增量片段",
  });
  const afterAssistant = pruneStreamingDeltasForMessage(deltas, assistantFinal);
  assert.equal(getStreamingDeltasForChannel(afterAssistant, "ch_1").length, 0);

  let deltas2 = applyTeamMessageDelta(
    {},
    { channelId: "ch_2", messageId: "stream_2", text: "正在分析", done: false },
    "2026-12-08T08:00:04.000Z",
  );
  deltas2 = applyTeamMessageDelta(
    deltas2,
    { channelId: "ch_2", messageId: "stream_2", text: "正在分析", done: true },
    "2026-12-08T08:00:05.000Z",
  );
  assert.equal(Object.keys(deltas2).length, 0);

  const deltas3 = applyTeamMessageDelta(
    {},
    { channelId: "ch_3", messageId: "stream_3", text: "进行中", done: false },
    "2026-12-08T08:00:06.000Z",
  );
  assert.equal(Object.keys(clearStreamingDeltasForChannel(deltas3, "ch_3")).length, 0);
});

test("deriveTeamConnectionSummary maps host and member states to expected labels and tones", () => {
  const hostOnline: TeamStatusResponse = {
    protocolVersion: 1,
    mode: "host",
    host: {
      running: true,
      hostError: null,
      port: 23111,
      teamName: "设计组",
      hostName: "林青",
      hostAvatar: null,
      lanUrls: ["http://192.168.1.5:23111"],
      connectedMemberIds: ["m_1"],
      memberCount: 2,
      channelCount: 1,
      relay: {
        enabled: true,
        serverUrl: "https://relay.skykale.cn",
        publicUrl: "https://relay.skykale.cn/c/abc",
        state: "connected",
        lastError: null,
        connectedAt: "2026-12-08T08:00:00.000Z",
        hasToken: false,
      },
    },
    client: null,
    policy: null,
    draft: null,
  };
  const hostOnlineSummary = deriveTeamConnectionSummary(hostOnline);
  assert.equal(hostOnlineSummary.primary.label, "托管中 · 端口 23111");
  assert.equal(hostOnlineSummary.primary.detail, "局域网直连");
  assert.equal(hostOnlineSummary.primary.tone, "success");
  assert.equal(hostOnlineSummary.secondary?.label, "经 relay.skykale.cn 在线");
  assert.equal(hostOnlineSummary.secondary?.tone, "success");
  assert.equal(hostOnlineSummary.readOnly, false);

  const failed = deriveTeamConnectionSummary({
    ...hostOnline,
    host: { ...hostOnline.host!, running: false, hostError: "端口被占用" },
  });
  assert.equal(failed.primary.tone, "danger");
  assert.equal(failed.primary.detail, "端口被占用");
  assert.equal(failed.readOnly, true);
  const legacy = deriveTeamConnectionSummary({
    ...hostOnline,
    host: { ...hostOnline.host!, relay: { ...hostOnline.host!.relay, legacyRelayCode: true } },
  });
  assert.match(legacy.secondary!.label, /升级/u);
  const hostLanOnly: TeamStatusResponse = {
    ...hostOnline,
    host: {
      ...hostOnline.host!,
      relay: { ...hostOnline.host!.relay, enabled: false, state: "idle", publicUrl: null },
    },
  };
  assert.equal(deriveTeamConnectionSummary(hostLanOnly).secondary?.label, "仅局域网");
  assert.equal(deriveTeamConnectionSummary(hostLanOnly).secondary?.tone, "muted");

  const hostRelayReconnecting: TeamStatusResponse = {
    ...hostOnline,
    host: {
      ...hostOnline.host!,
      relay: { ...hostOnline.host!.relay, state: "connecting", lastError: "socket closed" },
    },
  };
  assert.equal(deriveTeamConnectionSummary(hostRelayReconnecting).secondary?.label, "中继重连中");
  assert.equal(deriveTeamConnectionSummary(hostRelayReconnecting).secondary?.tone, "warning");

  const memberLan: TeamStatusResponse = {
    protocolVersion: 1,
    mode: "member",
    host: null,
    client: {
      joined: true,
      teamName: "设计组",
      memberId: "m_1",
      name: "阿澈",
      avatar: null,
      activeUrl: "http://192.168.1.5:23111",
      route: "lan",
      candidateUrls: ["http://192.168.1.5:23111", "https://relay.skykale.cn/c/abc"],
      state: "connected",
      lastError: null,
      offlineCacheReady: true,
      hostProtocolVersion: 1,
    },
    policy: null,
    draft: null,
  };
  assert.equal(deriveTeamConnectionSummary(memberLan).primary.label, "局域网直连");
  assert.equal(deriveTeamConnectionSummary(memberLan).readOnly, false);

  const memberRelay: TeamStatusResponse = {
    ...memberLan,
    client: {
      ...memberLan.client!,
      route: "relay",
      activeUrl: "https://relay.skykale.cn/c/abc",
    },
  };
  assert.equal(deriveTeamConnectionSummary(memberRelay).primary.label, "经中继在线");

  const memberOffline: TeamStatusResponse = {
    ...memberLan,
    client: {
      ...memberLan.client!,
      state: "offline",
      route: "none",
      activeUrl: null,
    },
  };
  const offlineSummary = deriveTeamConnectionSummary(memberOffline);
  assert.equal(offlineSummary.primary.label, "宿主离线 · 本地缓存只读");
  assert.equal(offlineSummary.readOnly, true);
  assert.equal(offlineSummary.revoked, false);

  const reconnecting = deriveTeamConnectionSummary({
    ...memberRelay,
    client: { ...memberRelay.client!, state: "connecting", lastError: "401" },
  });
  assert.equal(reconnecting.revoked, false);
  assert.equal(reconnecting.primary.tone, "warning");
  assert.match(reconnecting.primary.label, /重连/u);
  assert.equal(reconnecting.readOnly, true);
  const memberRevoked: TeamStatusResponse = {
    ...memberLan,
    client: {
      ...memberLan.client!,
      joined: false,
      state: "error",
      lastError: "Member token revoked (401)",
    },
  };
  const revokedSummary = deriveTeamConnectionSummary(memberRevoked);
  assert.equal(isTeamClientRevoked(memberRevoked.client), true);
  assert.equal(revokedSummary.primary.label, "成员资格已撤销");
  assert.equal(revokedSummary.primary.tone, "danger");
  assert.equal(revokedSummary.readOnly, true);
  assert.equal(revokedSummary.revoked, true);
});

test("formatTeamRelativeTime and formatTeamMessageTime handle recent and older timestamps", () => {
  const nowMs = Date.parse("2026-12-08T10:30:00.000Z");
  assert.equal(formatTeamRelativeTime("2026-12-08T10:29:40.000Z", nowMs), "刚刚");
  assert.equal(formatTeamRelativeTime("2026-12-08T10:15:00.000Z", nowMs), "15 分钟前");
  assert.equal(formatTeamRelativeTime("2026-12-08T07:30:00.000Z", nowMs), "3 小时前");
  assert.equal(formatTeamRelativeTime("2026-12-06T10:30:00.000Z", nowMs), "2 天前");
  assert.equal(formatTeamRelativeTime("2025-11-01T10:30:00.000Z", nowMs), "2025-11-01");
  assert.equal(formatTeamRelativeTime("not-a-date", nowMs), "");

  const todayLocal = new Date(2026, 11, 8, 14, 5, 0);
  const sameDay = new Date(2026, 11, 8, 9, 7, 0);
  const yesterday = new Date(2026, 11, 7, 18, 22, 0);
  const earlierSameYear = new Date(2026, 4, 3, 8, 4, 0);
  const previousYear = new Date(2025, 10, 12, 21, 30, 0);
  assert.equal(formatTeamMessageTime(sameDay.toISOString(), todayLocal.getTime()), "09:07");
  assert.equal(formatTeamMessageTime(yesterday.toISOString(), todayLocal.getTime()), "昨天 18:22");
  assert.equal(formatTeamMessageTime(earlierSameYear.toISOString(), todayLocal.getTime()), "05-03 08:04");
  assert.equal(formatTeamMessageTime(previousYear.toISOString(), todayLocal.getTime()), "2025-11-12 21:30");
});

test("calculateImageCompressionParams scales large Retina PNGs and preserves small images", () => {
  const retinaPng = calculateImageCompressionParams({
    width: 3200,
    height: 1800,
    byteSize: 4_200_000,
    mimeType: "image/png",
  });
  assert.equal(retinaPng.shouldReencode, true);
  assert.equal(retinaPng.outputMimeType, "image/jpeg");
  assert.equal(retinaPng.targetWidth, 1600);
  assert.equal(retinaPng.targetHeight, 900);
  assert.equal(retinaPng.quality, 0.78);

  const mediumPhoto = calculateImageCompressionParams({
    width: 1400,
    height: 1000,
    byteSize: 1_500_000,
    mimeType: "image/jpeg",
  });
  assert.equal(mediumPhoto.shouldReencode, true);
  assert.equal(mediumPhoto.targetWidth, 1400);
  assert.equal(mediumPhoto.targetHeight, 1000);
  assert.equal(mediumPhoto.quality, 0.82);

  const smallPng = calculateImageCompressionParams({
    width: 800,
    height: 600,
    byteSize: 180_000,
    mimeType: "image/png",
  });
  assert.equal(smallPng.shouldReencode, false);
  assert.equal(smallPng.outputMimeType, "image/png");

  const animatedGif = calculateImageCompressionParams({
    width: 640,
    height: 480,
    byteSize: 900_000,
    mimeType: "image/gif",
  });
  assert.equal(animatedGif.shouldReencode, false);
  assert.equal(animatedGif.outputMimeType, "image/gif");
});

test("parseSseChunk handles chunked frames, CRLF, multi-line data, and comments", () => {
  const chunk1 = ": heartbeat\r\n\r\nevent: team\r\nid: 42\r\ndata: {\"type\":\"team_draft\"}\r\n\r\nevent: team\ndata: {\"part\":";
  const first = parseSseChunk(chunk1);
  assert.equal(first.events.length, 1);
  assert.equal(first.events[0]?.event, "team");
  assert.equal(first.events[0]?.id, "42");
  assert.equal(first.events[0]?.data, "{\"type\":\"team_draft\"}");

  const second = parseSseChunk(`${first.remainder}1}\ndata: line2\n\n`);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.data, "{\"part\":1}\nline2");
  assert.equal(second.remainder, "");
});

test("formatting, topics, initials, avatar, unread count, and submit notice helpers work cleanly", () => {
  assert.equal(formatRelayHost("https://relay.skykale.cn/c/abc"), "relay.skykale.cn");
  assert.equal(buildQuoteSnippet("  第一行\n\n  第二行  ", 20), "第一行 第二行");
  assert.equal(buildQuoteSnippet("a".repeat(30), 20), `${"a".repeat(19)}…`);
  assert.equal(getTeamInitials("林青"), "林");
  assert.equal(getTeamInitials("Alice Chen"), "AC");
  assert.equal(getTeamInitials(""), "?");
  assert.ok(deriveTeamAvatarColor("林青").startsWith("#"));
  assert.equal(resolveTeamAvatarUrl("invalid"), null);
  assert.ok(resolveTeamAvatarUrl("a".repeat(64), 48)?.includes("gravatar.com"));
  assert.deepEqual(parseTopicsText("部署，告警, 线上故障\n部署；发布"), ["部署", "告警", "线上故障", "发布"]);
  assert.equal(formatTopicsText(["部署", "告警"]), "部署，告警");
  assert.equal(computeChannelUnreadCount({ lastMessageSeq: 120, messageCount: 12 }, { lastReadSeq: 8, messageCount: 8 }), 4);
  assert.equal(computeChannelUnreadCount({ lastMessageSeq: 5, messageCount: 5 }, { lastReadSeq: 9, messageCount: 9 }), 0);

  const silentResult: TeamSubmitResult = {
    message: makeMessage({ id: "m1", seq: 1 }),
    asked: true,
    queued: false,
    reason: "silent",
  };
  assert.ok(describeTeamSubmitNotice(silentResult)?.includes("静默"));
  const queuedResult: TeamSubmitResult = {
    message: makeMessage({ id: "m2", seq: 2 }),
    asked: true,
    queued: true,
    reason: "asked",
  };
  assert.equal(describeTeamSubmitNotice(queuedResult), null);
});

test("older pages prepend without duplicate overlaps and refresh uses the new server cursor", () => {
  const page = (oldestSeq: number, newestSeq: number, hasMore: boolean) => ({
    oldestSeq,
    newestSeq,
    hasMore,
    messages: [oldestSeq, newestSeq].map((seq) => makeMessage({ seq, id: String(seq) })),
  });
  const latest = mergeTeamPage(undefined, page(150, 200, true));
  const older = mergeTeamPage(latest, page(1, 150, false), 150);
  assert.deepEqual(
    older.messages.map((message) => message.seq),
    [1, 150, 200],
  );
  assert.equal(older.oldestSeq, 1);
  assert.equal(older.hasMore, false);
  const refreshed = mergeTeamPage(older, page(200, 300, true));
  assert.deepEqual(
    refreshed.messages.map((message) => message.seq),
    [200, 300],
  );
  assert.equal(refreshed.oldestSeq, 200);
  assert.equal(refreshed.hasMore, true);
  const afterLongDisconnect = mergeTeamPage(refreshed, page(800, 999, true));
  assert.equal(afterLongDisconnect.hasMore, true);
  assert.equal(afterLongDisconnect.oldestSeq, 800);
  assert.deepEqual(
    afterLongDisconnect.messages.map((item) => item.seq),
    [800, 999],
  );
});

test("latest pages reset the backward cursor even when live updates overlap a missed message", () => {
  const message = (seq: number) => makeMessage({ seq, id: String(seq) });
  const latest = {
    messages: Array.from({ length: 100 }, (_, index) => message(index + 3)),
    hasMore: true,
    oldestSeq: 3,
    newestSeq: 102,
  };
  const cached = {
    messages: [message(1), ...latest.messages, message(104)],
    hasMore: false,
    oldestSeq: 1,
    offlineCached: true,
  };
  const refreshed = mergeTeamPage(cached, latest);
  assert.equal(refreshed.hasMore, true);
  assert.equal(refreshed.oldestSeq, 3);
  assert.equal(refreshed.offlineCached, false);
  assert.deepEqual(refreshed.messages, [...latest.messages, message(104)]);
  const older = mergeTeamPage(
    refreshed,
    {
      messages: [message(1), message(2), message(3)],
      oldestSeq: 1,
      newestSeq: 3,
      hasMore: false,
    },
    3,
  );
  assert.equal(older.oldestSeq, 1);
  assert.equal(older.hasMore, false);
  assert.deepEqual(older.messages, [message(1), message(2), ...refreshed.messages]);
});

const generalChannel: TeamChannel = {
  id: "ch_general",
  kind: "channel",
  name: "通用",
  linkedThreadId: null,
  archivedAt: null,
  messageCount: 1,
  lastMessageSeq: 1,
  lastMessageAt: null,
  createdAt: "",
  generating: false,
};

const emptyChannels: TeamChannelState = { channels: [], histories: {}, deltas: {} };

test("message counts advance once for a new channel event regardless of global sequence gaps", () => {
  const channel = { ...generalChannel, messageCount: 2, lastMessageSeq: 10 };
  const message = makeMessage({ seq: 1000, id: "new" });
  const initial = applyTeamChannelList(emptyChannels, [channel]);
  const updated = addTeamChannelMessage(initial, message);
  const counted = updated.channels[0]!;
  assert.equal(counted.messageCount, 3);
  assert.equal(addTeamChannelMessage(updated, message).channels[0], counted);
  assert.equal(
    addTeamChannelMessage(updated, { ...message, id: "duplicate" }).channels[0],
    counted,
  );
  assert.equal(
    addTeamChannelMessage(initial, { ...message, channelId: "different" }).channels[0],
    initial.channels[0],
  );
  assert.equal(addTeamChannelMessage(updated, { ...message, seq: 9 }).channels[0], counted);
  assert.equal(computeChannelUnreadCount(counted, { lastReadSeq: 10, messageCount: 2 }), 1);
});

test("mention completion respects token boundaries, cursor position and surrounding text", () => {
  assert.deepEqual(detectActiveMention("@", 1), { start: 0, end: 1, query: "" });
  assert.equal(detectActiveMention("user@domain", 11), null);
  assert.equal(detectActiveMention(" @a ", 4), null);
  assert.equal(detectActiveMention("hey\n@陈", 6)?.query, "陈");
  const text = "你好，@林！";
  const active = detectActiveMention(text, 5)!;
  assert.deepEqual(applyMentionSelection(text, active, "林青"), {
    text: "你好，@林青 ！",
    cursor: 7,
  });
});

test("mentions filter topics, AI, active teammates and local aliases without inserting the alias", () => {
  const person: TeamMember = {
    id: "m",
    role: "member",
    name: "Chen",
    status: "active",
    online: false,
    avatar: null,
    invitedAt: "",
    joinedAt: null,
    revokedAt: null,
    lastSeenAt: null,
  };
  const roster = {
    teamName: "团队",
    organizer: { memberId: "o", name: "张", avatar: null },
    members: [person, { ...person, id: "r", status: "revoked" as const }],
  };
  const aliases = { m: "小陈" };
  const policy = { ...DEFAULT_TEAM_POLICY, topics: ["发布"], mode: "topics" as const };
  const matches = (query: string) => teamMentionCandidates(query, policy, roster, "o", aliases);
  assert.deepEqual(
    matches("").map((item) => item.name),
    ["小瞳", "发布", "Chen"],
  );
  assert.equal(matches("ch")[0]?.label, "小陈");
  assert.equal(matches("小陈")[0]?.name, "Chen");
  assert.deepEqual(
    teamMentionCandidates("", { ...policy, mode: "silent" }, roster, "m", aliases).map(
      (item) => item.name,
    ),
    ["张"],
  );
});

test("local marks, scroll, aliases and notes are scoped and tolerate inaccessible storage", (t) => {
  const data = new Map<string, string>();
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, "localStorage", storage);
    else Reflect.deleteProperty(globalThis, "localStorage");
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    },
  });
  const marks = { a: { lastReadSeq: 99, messageCount: 3 } };
  saveTeamReadMarks("one", marks);
  assert.deepEqual(loadTeamReadMarks("one"), marks);
  assert.deepEqual(loadTeamReadMarks("two"), {});
  saveTeamScroll("one", "a", { top: 44, pinned: false });
  assert.deepEqual(loadTeamScroll("one", "a"), { top: 44, pinned: false });
  assert.equal(loadTeamScroll("one", "b").pinned, true);
  saveTeamNicknames("one", { x: "陈" });
  assert.equal(resolveTeammateDisplayName("x", "Chen", loadTeamNicknames("one")), "陈");
  assert.equal(resolveTeammateDisplayName("x", "Chen", loadTeamNicknames("two")), "Chen");
  const unsafe = ["__proto__", "constructor", "prototype"];
  saveTeamReadMarks("one", Object.fromEntries(unsafe.map((key) => [key, marks.a])));
  const parsed = loadTeamReadMarks("one");
  assert.deepEqual(parsed, {});
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype);
  saveTeamNicknames("one", Object.fromEntries(unsafe.map((key) => [key, "错误备注"])));
  const names = loadTeamNicknames("one");
  assert.deepEqual(names, {});
  for (const key of unsafe) assert.equal(resolveTeammateDisplayName(key, "原名", names), "原名");
  saveTeamNotes("one", "自用");
  assert.equal(loadTeamNotes("one"), "自用");
  assert.equal(loadTeamNotes("two"), "");
  for (const key of data.keys()) data.set(key, "{");
  assert.deepEqual(loadTeamReadMarks("one"), {});
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new Error("denied");
    },
  });
  assert.deepEqual(loadTeamNicknames("one"), {});
  assert.equal(saveTeamNotes("one", "text"), false);
});

test("time tooltip includes the sender zone only for a different location", () => {
  const time = "2026-08-19T14:00:00Z";
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const there = here === "Asia/Tokyo" ? "America/New_York" : "Asia/Tokyo";
  assert.equal(formatTeamMessageTimeTooltip(time, here), formatTeamMessageTimeTooltip(time, null));
  assert.ok(formatTeamMessageTimeTooltip(time, there).includes(there));
  assert.equal(formatTeamMessageTimeTooltip("bad", null), "");
});

test("channel snapshots keep their count baseline across reordered deliveries and duplicates", () => {
  const second = makeMessage({ id: "second", seq: 2 });
  const third = makeMessage({ id: "third", seq: 3 });
  let state = applyTeamChannelList(emptyChannels, [generalChannel]);
  for (const message of [
    third,
    second,
    third,
    { ...second, id: "canonical" },
    makeMessage({ id: "first", seq: 1 }),
  ]) {
    state = addTeamChannelMessage(state, message);
  }
  assert.deepEqual(state.channels[0], {
    ...generalChannel,
    baselineSeq: 1,
    baselineCount: 1,
    countedSeqsAboveBaseline: new Set([2, 3]),
    messageCount: 3,
    lastMessageSeq: 3,
    lastMessageAt: third.createdAt,
  });
  assert.deepEqual(
    state.histories[generalChannel.id]?.messages.map(({ seq }) => seq),
    [1, 2, 3],
  );
});

test("a list response and a history 404 both evict a missing channel and only its cached data", () => {
  const thread = { ...generalChannel, id: "unshared", kind: "thread" as const };
  const secret = makeMessage({ channelId: thread.id, seq: 1, id: "private" });
  const publicPost = makeMessage({ id: "public", seq: 42 });
  let state = applyTeamChannelList(emptyChannels, [generalChannel, thread]);
  state = addTeamChannelMessage(addTeamChannelMessage(state, secret), publicPost);
  for (const message of [secret, publicPost]) {
    state.deltas = applyTeamMessageDelta(
      state.deltas,
      {
        channelId: message.channelId,
        messageId: message.id,
        text: message.text,
        done: false,
      },
      message.createdAt,
    );
  }
  const listed = applyTeamChannelList(state, [generalChannel], {
    generating: new Map([[generalChannel.id, true]]),
    removed: new Set(),
  });
  for (const next of [listed, removeTeamChannel(state, thread.id)]) {
    assert.deepEqual(
      next.channels.map(({ id }) => id),
      [generalChannel.id],
    );
    assert.deepEqual(Object.keys(next.histories), [generalChannel.id]);
    assert.deepEqual(Object.keys(next.deltas), [publicPost.id]);
    assert.equal(next.channels[0]?.messageCount, 2);
  }
});

test("the first GET merges live activity but an authoritative channels event replaces it", () => {
  const live = makeMessage({ id: "live", seq: 9 });
  const early = addTeamChannelMessage(emptyChannels, live);
  const deltas = applyTeamMessageDelta(
    {},
    {
      channelId: generalChannel.id,
      messageId: "turn",
      text: "实时",
      done: false,
    },
    live.createdAt,
  );
  const state = applyTeamChannelList({ ...early, deltas }, [generalChannel], {
    generating: new Map([[generalChannel.id, true]]),
    removed: new Set(),
  });
  assert.deepEqual(state.channels[0], {
    ...generalChannel,
    baselineSeq: 1,
    baselineCount: 1,
    countedSeqsAboveBaseline: new Set([9]),
    lastMessageSeq: 9,
    lastMessageAt: live.createdAt,
    messageCount: 2,
    generating: true,
  });
  assert.deepEqual(state.deltas, deltas);
  const snapshot = { ...generalChannel, messageCount: 5, lastMessageSeq: 20 };
  const authoritative = applyTeamChannelList(state, [snapshot]);
  assert.deepEqual(authoritative.channels[0], {
    ...snapshot,
    baselineSeq: 20,
    baselineCount: 5,
    countedSeqsAboveBaseline: new Set(),
  });
  assert.deepEqual(authoritative.deltas, {});
  assert.equal(
    addTeamChannelMessage(authoritative, makeMessage({ seq: 15, id: "older" })).channels[0]
      ?.messageCount,
    5,
  );
});

test("delayed status updates apply only the policy and draft that have not changed locally", () => {
  const draft = { channelId: generalChannel.id, text: "旧草稿", replyToId: null, createdAt: "" };
  const status: TeamStatusResponse = {
    protocolVersion: 1,
    mode: "host",
    host: null,
    client: null,
    policy: DEFAULT_TEAM_POLICY,
    draft,
  };
  const captured = { policy: 1, draft: 2 };
  assert.deepEqual(teamStatusUpdates(status, captured, captured), status);
  const newerPolicy = teamStatusUpdates(status, captured, { policy: 2, draft: 2 });
  assert.equal(newerPolicy.policy, undefined);
  assert.equal(newerPolicy.draft, draft);
  const discarded = teamStatusUpdates(status, captured, { policy: 1, draft: 3 });
  assert.equal(discarded.policy, status.policy);
  assert.equal(discarded.draft, undefined);
  const updates = teamStatusUpdates(status, captured, { policy: 2, draft: 3 });
  assert.deepEqual(updates, { protocolVersion: 1, mode: "host", host: null, client: null });
  assert.equal(teamStatusUpdates({ ...status, draft: null }, captured, captured).draft, null);
});

test("stop tokens survive more chunks for one reply and change for a new turn", () => {
  const started = nextTeamGeneration(undefined);
  const first = nextTeamGeneration(started, "first");
  assert.equal(nextTeamGeneration(first, "first"), first);
  assert.ok(nextTeamGeneration(first, "second").epoch > first.epoch);
  const restarted = nextTeamGeneration(first);
  assert.ok(restarted.epoch > first.epoch);
  assert.ok(nextTeamGeneration(restarted, "second").epoch > restarted.epoch);
});

function pendingPost(id: string): PendingMessage {
  return {
    id,
    channelId: generalChannel.id,
    afterSeq: 1,
    input: { text: "同一条消息" },
    draft: { channelId: generalChannel.id, text: id, replyToId: null, createdAt: id },
    error: null,
    echo: null,
  };
}

test("matching echoes are tentative until identical HTTP sends settle in either order", () => {
  const first = pendingPost("one");
  const second = pendingPost("two");
  const post = makeMessage({ id: "two", text: second.input.text, seq: 2 });
  const echoed = assignTeamEcho([first, second], post);
  assert.equal(echoed[0]?.echo, post);
  assert.equal(echoed[1]?.echo, null);
  assert.equal(assignTeamEcho(echoed, post), echoed);
  for (const failedFirst of [false, true]) {
    const initial = failedFirst
      ? settleTeamDelivery(echoed, first, "timeout")
      : settleTeamDelivery(echoed, second, post);
    const last = failedFirst
      ? settleTeamDelivery(initial.entries, second, post)
      : settleTeamDelivery(initial.entries, first, "timeout");
    assert.deepEqual(
      [...initial.delivered, ...last.delivered],
      [{ message: post, draft: second.draft }],
    );
    assert.deepEqual(last.entries, [{ ...first, error: "timeout" }]);
  }
  const single = settleTeamDelivery(assignTeamEcho([first], post), first, "timeout");
  assert.deepEqual(single, { entries: [], delivered: [{ message: post, draft: first.draft }] });
});

test("swapped live echoes reconcile to the right drafts when one HTTP request times out", () => {
  const first = pendingPost("one");
  const second = pendingPost("two");
  const one = makeMessage({ id: "one", text: first.input.text, seq: 2 });
  const two = makeMessage({ id: "two", text: second.input.text, seq: 3 });
  const echoed = assignTeamEcho(assignTeamEcho([first, second], two), one);
  const timedOut = settleTeamDelivery(echoed, first, "timeout");
  assert.deepEqual(timedOut.delivered, []);
  const result = settleTeamDelivery(timedOut.entries, second, two);
  assert.deepEqual(result.entries, []);
  assert.deepEqual(result.delivered, [
    { message: two, draft: second.draft },
    { message: one, draft: first.draft },
  ]);
});

test("a history 404 cannot cancel another eviction or let a stale list restore either cache", () => {
  const a = { ...generalChannel, id: "a", kind: "thread" as const };
  const b = { ...a, id: "b" };
  let state = applyTeamChannelList(emptyChannels, [generalChannel, a, b]);
  for (const { id } of [a, b]) {
    const post = makeMessage({ channelId: id, seq: 1, id });
    state = addTeamChannelMessage(state, post);
    state.deltas = applyTeamMessageDelta(
      state.deltas,
      {
        channelId: id,
        messageId: id,
        text: post.text,
        done: false,
      },
      post.createdAt,
    );
  }
  const removed = removeTeamChannel(state, a.id);
  assert.deepEqual(Object.keys(removed.histories), [b.id]);
  assert.deepEqual(Object.keys(removed.deltas), [b.id]);
  const result = applyTeamChannelList(removed, [generalChannel, a], {
    removed: new Set([a.id]),
    generating: new Map([
      [a.id, true],
      [b.id, true],
    ]),
  });
  assert.deepEqual(
    result.channels.map((channel) => channel.id),
    [generalChannel.id],
  );
  assert.deepEqual(result.histories, {});
  assert.deepEqual(result.deltas, {});
  const restored = applyTeamChannelList(result, [generalChannel, a, b]);
  assert.deepEqual(
    restored.channels.map((channel) => channel.id),
    [generalChannel.id, a.id, b.id],
  );
  assert.deepEqual(restored.histories, {});
  assert.deepEqual(restored.deltas, {});
});

function channelPage(messages: TeamMessage[], hasMore = false) {
  return {
    messages,
    hasMore,
    oldestSeq: messages[0]?.seq ?? null,
    newestSeq: messages.at(-1)?.seq ?? null,
  };
}

test("history fills a missing sequence before its SSE echo without moving the latest timestamp", () => {
  const id = generalChannel.id;
  const one = makeMessage({ seq: 1, id: "one" });
  const two = makeMessage({ seq: 2, id: "two" });
  const three = makeMessage({ seq: 3, id: "three" });
  const initial = applyTeamChannelList(emptyChannels, [generalChannel]);
  const sent = addTeamChannelMessage(applyTeamChannelPage(initial, id, channelPage([one])), three);
  assert.equal(sent.channels[0]?.messageCount, 2);
  const loaded = applyTeamChannelPage(sent, id, channelPage([one, two, three]));
  const echoed = addTeamChannelMessage(loaded, two);
  for (const state of [loaded, echoed]) {
    assert.deepEqual(state.histories[id]?.messages, [one, two, three]);
    assert.equal(state.channels[0]?.messageCount, 3);
    assert.equal(state.channels[0]?.lastMessageSeq, 3);
    assert.equal(state.channels[0]?.lastMessageAt, three.createdAt);
    assert.deepEqual(state.channels[0]?.countedSeqsAboveBaseline, new Set([2, 3]));
  }
  assert.deepEqual(sent.channels[0]?.countedSeqsAboveBaseline, new Set([3]));
});

test("fresh and older pages count only distinct sequences beyond the last server snapshot", () => {
  const id = generalChannel.id;
  const message = (seq: number) => makeMessage({ seq, id: String(seq) });
  const nine = message(9);
  const initial = applyTeamChannelList(emptyChannels, [generalChannel]);
  const live = addTeamChannelMessage(initial, message(3));
  const tail = applyTeamChannelPage(live, id, channelPage([message(6), nine], true));
  assert.equal(tail.channels[0]?.messageCount, 4);
  assert.equal(tail.channels[0]?.lastMessageAt, nine.createdAt);
  const reconciled = applyTeamChannelList(tail, [generalChannel], {
    generating: new Map(),
    removed: new Set(),
  });
  assert.deepEqual(reconciled.channels[0]?.countedSeqsAboveBaseline, new Set([3, 6, 9]));
  const older = channelPage([message(1), message(2), message(3)]);
  const filled = applyTeamChannelPage(reconciled, id, older, 6);
  assert.equal(filled.channels[0]?.messageCount, 5);
  assert.equal(filled.channels[0]?.lastMessageSeq, 9);
  const snapshot = {
    ...generalChannel,
    lastMessageSeq: 9,
    messageCount: 5,
    lastMessageAt: nine.createdAt,
  };
  const rebased = applyTeamChannelList(tail, [snapshot]);
  const replay = applyTeamChannelPage(rebased, id, older, 6);
  assert.equal(replay.channels[0]?.messageCount, 5);
  assert.deepEqual(replay.channels[0]?.countedSeqsAboveBaseline, new Set());
});
