import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTeamInviteLink,
  decodeBase64DataUrlBytes,
  gravatarUrlFromHash,
  isLanAddressUrl,
  isTeamThreadId,
  matchesTeamMention,
  matchPolicyTopic,
  normalizeRelayServerUrl,
  orderTeamCandidateUrls,
  parseTeamInviteLink,
  sanitizeTeamPolicyInput,
  teamThreadIdForChannel,
} from "./xtworkTeam.ts";

test("buildTeamInviteLink and parseTeamInviteLink preserve LAN-first ordering with relay fallback", () => {
  const link = buildTeamInviteLink({
    code: "abc123XYZ",
    lanUrls: ["http://192.168.1.42:23111", "http://10.0.0.5:23111"],
    relayUrl: "https://relay.skykale.cn/c/hostcode99",
  });
  assert.ok(link.startsWith("https://relay.skykale.cn/c/hostcode99/invite?"));
  const parsed = parseTeamInviteLink(link);
  assert.ok(parsed);
  assert.equal(parsed.code, "abc123XYZ");
  assert.deepEqual(parsed.urls, [
    "http://192.168.1.42:23111",
    "http://10.0.0.5:23111",
    "https://relay.skykale.cn/c/hostcode99",
  ]);
});

test("parseTeamInviteLink supports LAN-only scheme and space-separated host + code", () => {
  const lanLink = buildTeamInviteLink({
    code: "lanCode42",
    lanUrls: ["http://192.168.31.10:23111"],
    relayUrl: null,
  });
  assert.ok(lanLink.startsWith("xtwork-team://join?"));
  const parsedLan = parseTeamInviteLink(lanLink);
  assert.deepEqual(parsedLan, {
    code: "lanCode42",
    urls: ["http://192.168.31.10:23111"],
  });

  const parsedSpace = parseTeamInviteLink("http://192.168.31.10:23111/ manualCode99");
  assert.deepEqual(parsedSpace, {
    code: "manualCode99",
    urls: ["http://192.168.31.10:23111"],
  });
});

test("orderTeamCandidateUrls deduplicates and prioritizes LAN over relay", () => {
  assert.deepEqual(
    orderTeamCandidateUrls([
      "https://relay.skykale.cn/c/abc/",
      "http://192.168.1.2:23111/",
      "https://relay.skykale.cn/c/abc",
      "http://100.64.1.8:23111",
    ]),
    [
      "http://192.168.1.2:23111",
      "http://100.64.1.8:23111",
      "https://relay.skykale.cn/c/abc",
    ],
  );
  assert.equal(isLanAddressUrl("http://172.20.1.5:23111"), true);
  assert.equal(isLanAddressUrl("https://relay.skykale.cn"), false);
  assert.equal(normalizeRelayServerUrl("ftp://relay.skykale.cn"), null);
});

test("matchesTeamMention and matchPolicyTopic detect triggers cleanly", () => {
  assert.equal(matchesTeamMention("@小瞳 帮我看一下这个报错"), true);
  assert.equal(matchesTeamMention("同事说 (@xiaotong) 确认一下"), true);
  assert.equal(matchesTeamMention("email me at user@xiaotong.cn"), false);
  assert.equal(matchPolicyTopic("今天部署一下 release 分支", ["部署", "告警"]), "部署");
  assert.equal(matchPolicyTopic("午饭吃什么", ["部署", "告警"]), null);
  assert.equal(isTeamThreadId(teamThreadIdForChannel("ch_1")), true);
  assert.equal(isTeamThreadId("normal-thread"), false);
});

test("decodeBase64DataUrlBytes and gravatarUrlFromHash reject invalid inputs", () => {
  const valid = decodeBase64DataUrlBytes("data:image/png;base64,iVBORw0KGgo=");
  assert.ok(valid);
  assert.equal(valid.mimeType, "image/png");
  assert.equal(valid.byteLength, 8);
  assert.equal(decodeBase64DataUrlBytes("data:text/html;base64,PGgxPmg8L2gxPg=="), null);
  assert.equal(gravatarUrlFromHash("not-a-hash"), null);
  const sha = "a".repeat(64);
  assert.equal(gravatarUrlFromHash(sha, 48), `https://www.gravatar.com/avatar/${sha}?s=48&d=identicon`);
});

test("sanitizeTeamPolicyInput normalizes topics and rate caps", () => {
  const policy = sanitizeTeamPolicyInput({
    mode: "topics",
    topics: [" 部署 ", "部署", "", "故障"],
    ratePerMemberPerHour: 15,
    ratePerChannelPerHour: 0,
  });
  assert.equal(policy.mode, "topics");
  assert.deepEqual(policy.topics, ["部署", "故障"]);
  assert.equal(policy.ratePerMemberPerHour, 15);
  assert.equal(policy.ratePerChannelPerHour, null);
});
