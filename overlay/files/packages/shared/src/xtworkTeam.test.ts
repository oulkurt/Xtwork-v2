import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTeamInviteLink,
  decodeBase64DataUrlBytes,
  gravatarUrlFromHash,
  isLanAddressUrl,
  isSafeLanHintUrl,
  isTeamThreadId,
  matchesTeamMention,
  matchesTeammateMention,
  parseInlineImageDataUrl,
  parseTeamInviteInput,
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
  assert.equal(new URL(link).search, "");
  assert.ok(link.startsWith("https://relay.skykale.cn/c/hostcode99#"));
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
  assert.equal(lanLink, "http://192.168.31.10:23111#lanCode42");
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

test("extracts chat invites with full-width punctuation, line wraps and legacy queries", () => {
  const expected = { code: "join_42", urls: ["http://10.0.0.2:23111", "https://relay.test/c/abc"] };
  for (const message of [
    "加入：https：／／relay．test／c／abc＃join_42，\n 10．0．0．2：23111。谢谢！",
    "请点 https://relay.test/c/abc/invite?code=join_42&lan=http%3A%2F%2F10.0.0.2%3A23111。",
    "xtwork-team://join?code=join_42&urls=https://relay.test/c/abc,http://10.0.0.2:23111",
  ]) {
    assert.deepEqual(parseTeamInviteInput(message), expected);
  }
  assert.equal(parseTeamInviteInput("只发了 #join_42"), null);
});

test("pasted invites prefer team URLs over document anchors and stop at chat punctuation", () => {
  const relay = "https://relay.skykale.cn/c/r2_abc";
  for (const document of ["https://docs.example.com/guide#faq", "https://docs.example.com/#welcome"]) {
    assert.deepEqual(parseTeamInviteInput(`请看文档 ${document} 再点 ${relay}#inviteCode123`), {
      code: "inviteCode123", urls: [relay],
    });
  }
  for (const suffix of ["，欢迎加入", "。", "！", "；", "：再见", "）", "】", "」", '"', "'", ">"]) {
    for (const input of ["https://relay.skykale.cn/c/abc/invite?code=join_42", "http://localhost:1234 join_42", relay + "#join_42"]) {
      assert.equal(parseTeamInviteInput(input + suffix)?.code, "join_42");
    }
  }
  assert.equal(parseTeamInviteInput("https://docs.example.com/guide#faq"), null);
  assert.equal(parseTeamInviteInput("https://docs.example.com/guide#inviteCode123"), null);
  for (const code of ["faq", "with!symbol", "a".repeat(65)]) {
    assert.equal(parseTeamInviteInput(relay + "#" + code), null);
  }
});

test("prefers a LAN invitation over a public root anchor and strips CJK brackets", () => {
  const base = "http://192.168.1.5:23111";
  assert.deepEqual(parseTeamInviteInput("看下 https://docs.example.com/#welcome 然后加入 " + base + "/#abc123456789"), {
    code: "abc123456789", urls: [base],
  });
  for (const end of "《》〈〉『』「」【】（）〔〕“”‘’、，。！？；：") {
    for (const invite of [base + " join_42", base + "/#join_42", "https://relay.skykale.cn/c/abc/invite?code=join_42"]) {
      assert.equal(parseTeamInviteInput(invite + end + "欢迎")?.code, "join_42");
    }
  }
});

test("explicit team invites outrank earlier LAN and public anchors and manual codes", () => {
  const relay = "https://relay.skykale.cn/c/r2_abc";
  for (const earlier of ["http://wiki.local/#welcome", "http://wiki.local manualCode"]) {
    for (const invite of [
      relay + "#inviteCode123",
      relay + " inviteCode123",
      relay + "/invite#inviteCode123",
      relay + "?code=inviteCode123",
      "xtwork-team：／／join?code=inviteCode123&urls=" + relay,
    ]) {
      assert.deepEqual(parseTeamInviteInput(earlier + " 然后加入 " + invite), {
        code: "inviteCode123", urls: [relay],
      });
    }
  }
  assert.deepEqual(parseTeamInviteInput("https://docs.example.com/#welcome http://192.168.1.5 join_42"), {
    code: "join_42", urls: ["http://192.168.1.5"],
  });
});

test("checks query invite codes and gives team paths and LAN invitations priority over generic URLs", () => {
  const lan = "http://192.168.1.5:23111";
  const relay = "https://relay.skykale.cn/c/abc";
  for (const code of ["faq", "longcode123"]) {
    const doc = "https://docs.example.com/guide?code=" + code;
    assert.equal(parseTeamInviteInput(doc), null);
    assert.deepEqual(parseTeamInviteInput(lan + "#join_42 " + doc), { code: "join_42", urls: [lan] });
  }
  for (const code of ["faq", "with!symbol", "a".repeat(65)]) {
    assert.equal(parseTeamInviteInput(relay + "/invite?code=" + code), null);
    assert.equal(parseTeamInviteInput("xtwork-team://join?code=" + code + "&urls=" + relay), null);
  }
  const root = "https://docs.example.com/?code=longcode123";
  assert.deepEqual(parseTeamInviteInput(root), { code: "longcode123", urls: ["https://docs.example.com"] });
  assert.deepEqual(parseTeamInviteInput(root + " " + lan + "/?code=join_42"), { code: "join_42", urls: [lan] });
  assert.deepEqual(parseTeamInviteInput(lan + "/?code=welcome " + relay + "#join_42"), {
    code: "join_42", urls: [relay],
  });
  assert.deepEqual(parseTeamInviteInput(lan + "#welcome https://relay.test/team?code=join_42&lan=" + lan), {
    code: "join_42", urls: [lan, "https://relay.test/team"],
  });
});

test("recognizes Unicode hosts and full-width IPv6 literals in primary addresses and LAN hints", () => {
  const relay = "https://relay.test/c/abc";
  for (const [host, normalized] of [
    ["小瞳.local", new URL("http://小瞳.local:23111").origin],
    ["［：：1］", "http://[::1]:23111"],
    ["[：:1]", "http://[::1]:23111"],
    ["［fd00：：1］", "http://[fd00::1]:23111"],
  ] as const) {
    for (const suffix of ["／invite？code＝join_42", "＃join_42", "＃join_42：12月30日失效"]) {
      assert.deepEqual(parseTeamInviteInput("http：／／" + host + "：23111" + suffix), {
        code: "join_42", urls: [normalized],
      });
    }
  }
  for (const [host, normalized] of [
    ["小瞳.local", new URL("http://小瞳.local:23111").origin],
    ["［fd00：：1］", "http://[fd00::1]:23111"],
    ["[fd00：:1]", "http://[fd00::1]:23111"],
  ] as const) {
    assert.deepEqual(parseTeamInviteInput("https：／／relay．test／c／abc＃join_42，" + host + "：23111。"), {
      code: "join_42", urls: [normalized, relay],
    });
  }
  for (const unsafeHint of [
    "127.0.0.1:9222",
    "［：：1］：23111",
    "169.254.169.254:80",
    "evil.attacker.com:8080",
    "192.168.1.1.evil.com:23111",
    "10.0.0.1.attacker.test:23111",
    "172.16.0.1.example.com:23111",
    "100.64.0.1.example.com:23111",
    "host.local.evil.com:23111",
  ]) {
    assert.deepEqual(parseTeamInviteInput("https：／／relay．test／c／abc＃join_42，" + unsafeHint + "。"), {
      code: "join_42", urls: [relay],
    });
    const normalizedHint = unsafeHint.replace(/［/gu, "[").replace(/］/gu, "]").replace(/：/gu, ":");
    assert.deepEqual(
      parseTeamInviteInput(`${relay}/invite?code=join_42&lan=${encodeURIComponent(`http://${normalizedHint}`)}`),
      { code: "join_42", urls: [relay] },
    );
  }
  for (const publicLookalike of [
    "http://192.168.1.1.evil.com:23111",
    "http://10.0.0.1.attacker.test:23111",
    "http://172.16.0.1.example.com:23111",
    "http://100.64.0.1.example.com:23111",
    "http://foo.local.evil.com:23111",
    "http://169.254.169.254:80",
    "http://[fe80::1]:23111",
    "http://[::ffff:192.168.1.1]:23111",
  ]) {
    assert.equal(isLanAddressUrl(publicLookalike), false);
    assert.equal(isSafeLanHintUrl(publicLookalike), false);
  }
  assert.equal(isSafeLanHintUrl("http://127.0.0.1:23111"), false);
  assert.equal(isSafeLanHintUrl("http://localhost:23111"), false);
  assert.equal(isSafeLanHintUrl("http://[::1]:23111"), false);
  assert.equal(parseTeamInviteInput("Check https://docs.example.com/guide tomorrow"), null);
  assert.deepEqual(
    parseTeamInviteInput("See https://example.com/oauth?code=abcd1234&lan=zh then join https://relay.skykale.cn/c/r2_abc#realCode123"),
    { code: "realCode123", urls: ["https://relay.skykale.cn/c/r2_abc"] },
  );
});

test("keeps full-width scheme and port colons separate from invite expiry text", () => {
  const relay = "https://relay.test/c/abc";
  for (const suffix of ["：12月30日失效", "：2026-12-30", "：2026"]) {
    for (const invite of [relay + "#join_42", relay + "/invite?code=join_42", relay + " join_42"]) {
      assert.deepEqual(parseTeamInviteInput(invite + suffix), { code: "join_42", urls: [relay] });
    }
  }
  assert.deepEqual(parseTeamInviteInput("http://192.168.1.5：23111/#join_42"), {
    code: "join_42", urls: ["http://192.168.1.5:23111"],
  });
  assert.deepEqual(parseTeamInviteInput("http：／／[::1]：23111＃join_42：12月30日失效"), {
    code: "join_42", urls: ["http://[::1]:23111"],
  });
  for (const tail of [",10.0.0.2：23111：12月30日失效", "，\n10．0．0．2：23111。谢谢！"]) {
    assert.deepEqual(parseTeamInviteInput(relay + "#join_42" + tail), {
      code: "join_42", urls: ["http://10.0.0.2:23111", relay],
    });
  }
  for (const invalid of ["12月", "12abc", "123456"]) {
    assert.deepEqual(parseTeamInviteInput(relay + "#join_42,10.0.0.2：" + invalid), {
      code: "join_42", urls: [relay],
    });
  }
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
  assert.equal(matchesTeamMention("请@小瞳帮忙"), true);
  assert.equal(matchesTeamMention("【@assistant】"), true);
  assert.equal(matchesTeamMention("@alma hi"), false);
  assert.equal(matchesTeamMention("@xiaotong123"), false);
  assert.equal(matchesTeammateMention("【@张三明天见】", "张三"), true);
  assert.equal(matchesTeammateMention("@Ben Jr.!", "Ben Jr."), true);
  assert.equal(matchesTeammateMention("@BEN+", "Ben+"), true);
  assert.equal(matchesTeammateMention("@Bennett", "Ben"), false);
  assert.equal(matchesTeammateMention("me@Ben", "Ben"), false);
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

test("image parser distinguishes malformed base64 from size overflow without decoding", () => {
  for (const payload of ["", "=", "A===", "AA=A", "x".repeat(4 * 1024 * 1024 - 1) + "!"]) {
    const parsed = parseInlineImageDataUrl("data:image/png;base64," + payload, 8 * 1024 * 1024);
    assert.ok(!parsed.ok && parsed.status === 400);
  }
  const valid = "data:image/jpeg;base64,AQIDBA==";
  assert.ok(parseInlineImageDataUrl(valid, 4).ok);
  const oversized = parseInlineImageDataUrl(valid, 3);
  assert.ok(!oversized.ok && oversized.status === 413);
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
