import { describe, expect, it } from "vite-plus/test";
import {
  isStartOfComposerMentionTrigger,
  parseLeadingNavigatorMention,
  parseRememberCommand,
} from "./leaderMentionParser";
import type { LeaderProfile } from "./leaderTypes";

const LEADERS: readonly LeaderProfile[] = [
  {
    id: "leader-default",
    name: "小瞳",
    avatar: "bot:v1:s1:#111111",
    role: "日常工作领航员",
    status: "active",
    pinnedThreadId: "xtwork-leader-leader-default-01",
    awarenessScope: { kind: "all_local", projectIds: [] },
    ownerDmDesktopGrants: [],
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: "leader-pm",
    name: "小瞳 PM",
    avatar: "bot:v1:s2:#222222",
    role: "排期与需求整理",
    status: "active",
    pinnedThreadId: "thread-promoted-pm",
    awarenessScope: { kind: "all_local", projectIds: [] },
    ownerDmDesktopGrants: [],
    createdAt: 2,
    updatedAt: 2,
  },
  {
    id: "leader-paused",
    name: "Reviewer",
    avatar: "bot:v1:s3:#333333",
    role: "代码评审",
    status: "paused",
    pinnedThreadId: "xtwork-leader-leader-paused-01",
    awarenessScope: { kind: "none", projectIds: [] },
    ownerDmDesktopGrants: [],
    createdAt: 3,
    updatedAt: 3,
  },
];

describe("leaderMentionParser", () => {
  it("matches leading Navigator mentions with longest-name precedence and CJK punctuation", () => {
    const simple = parseLeadingNavigatorMention("@小瞳 帮我总结今天进展", LEADERS, "thread-1");
    expect(simple.kind).toBe("matched");
    if (simple.kind === "matched") {
      expect(simple.leader.id).toBe("leader-default");
      expect(simple.body).toBe("帮我总结今天进展");
    }

    const withColon = parseLeadingNavigatorMention("@小瞳：看一下风险点", LEADERS, "thread-1");
    expect(withColon.kind).toBe("matched");
    if (withColon.kind === "matched") {
      expect(withColon.leader.id).toBe("leader-default");
      expect(withColon.body).toBe("看一下风险点");
    }

    const longest = parseLeadingNavigatorMention("@小瞳 PM 排一下下周计划", LEADERS, "thread-1");
    expect(longest.kind).toBe("matched");
    if (longest.kind === "matched") {
      expect(longest.leader.id).toBe("leader-pm");
      expect(longest.body).toBe("排一下下周计划");
    }
  });

  it("leaves mid-sentence mentions, file paths, and plugin references untouched", () => {
    expect(parseLeadingNavigatorMention("参考 @小瞳 上次的结论", LEADERS, "thread-1").kind).toBe("none");
    expect(parseLeadingNavigatorMention("@todo-item:task-1 拆分一下", LEADERS, "thread-1").kind).toBe("none");
    expect(parseLeadingNavigatorMention("@apps/web/src/index.ts 检查一下", LEADERS, "thread-1").kind).toBe("none");
  });

  it("detects multiple Navigators, paused target, and self-thread mentions", () => {
    const multi = parseLeadingNavigatorMention("@小瞳 和 @小瞳 PM 一起评审", LEADERS, "thread-1");
    expect(multi.kind).toBe("multiple");

    const paused = parseLeadingNavigatorMention("@Reviewer 看下这个 PR", LEADERS, "thread-1");
    expect(paused.kind).toBe("paused");

    const self = parseLeadingNavigatorMention(
      "@小瞳 PM 帮我记录",
      LEADERS,
      "thread-promoted-pm",
    );
    expect(self.kind).toBe("self");
  });

  it("parses Remember / 记住 prefixes strictly at start of message", () => {
    expect(parseRememberCommand("记住：每周五下午不排会")).toBe("每周五下午不排会");
    expect(parseRememberCommand("记住: 输出保持简洁")).toBe("输出保持简洁");
    expect(parseRememberCommand("Remember: Always run go test -race")).toBe("Always run go test -race");
    expect(parseRememberCommand("记住：   ")).toBeNull();
    expect(parseRememberCommand("我会记住这件事")).toBeNull();
  });

  it("detects start-of-prompt trigger positions", () => {
    expect(isStartOfComposerMentionTrigger("@小瞳", 0)).toBe(true);
    expect(isStartOfComposerMentionTrigger("   @小瞳", 3)).toBe(true);
    expect(isStartOfComposerMentionTrigger("参考 @小瞳", 3)).toBe(false);
  });
});
