import type { ThreadId, OrchestrationV2Run } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";
import { dispatchIdentity, inboundMessage, sameAudience } from "./XtworkImDispatch.ts";
import type { ProjectionRecordFilter } from "../orchestration-v2/ProjectionStore.ts";
import { hashArgs } from "./XtworkImSecurity.ts";
import { makeDeliverySync } from "./XtworkImService.ts";

describe("XtworkImService routing", () => {
  it("normalizes the end-to-end idempotency key", () => {
    const route = inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "dm",
      senderRole: "owner",
      text: "hello",
    });
    const identity = dispatchIdentity(route, "/tmp/im");
    expect(route.key).toBe("im:connection:message");
    expect(route.replyAudience).toBe("owner_dm");
    expect(identity.threadId).toContain("xtwork-im-dm-");
    expect(identity.context.companionScope).toBe("private");
    expect(identity.context.isolatedWorkspaceRoot).toContain("/workspaces/private/");
  });

  it("isolates non-owner DMs and owner group messages from owner private scope", () => {
    const memberDm = inboundMessage({
      connectionId: "connection",
      platformMsgId: "dm-member",
      chatId: "chat-member",
      chatKind: "dm",
      senderRole: "member",
      replyAudience: "owner_dm",
    });
    const memberIdentity = dispatchIdentity(memberDm, "/tmp/im");
    expect(memberIdentity.context.replyAudience).toBe("group");
    expect(memberIdentity.context.companionScope).toMatch(/^group:/u);
    expect(memberIdentity.context.isolatedWorkspaceRoot).not.toContain("/workspaces/private/");

    const ownerGroup = inboundMessage({
      connectionId: "connection",
      platformMsgId: "grp-owner",
      chatId: "chat-group",
      chatKind: "group",
      senderRole: "owner",
      replyAudience: "owner_dm",
    });
    const ownerGroupIdentity = dispatchIdentity(ownerGroup, "/tmp/im");
    expect(ownerGroupIdentity.context.replyAudience).toBe("group");
    expect(ownerGroupIdentity.context.companionScope).toMatch(/^group:/u);
    expect(ownerGroupIdentity.context.isolatedWorkspaceRoot).not.toContain("/workspaces/private/");
  });

  it("keeps group and private audiences separate", () => {
    const group = inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "group",
      senderRole: "member",
    });
    const identity = dispatchIdentity(group, "/tmp/im");
    expect(identity.context.replyAudience).toBe("group");
    expect(identity.context.companionScope).toMatch(/^group:/u);
    expect(sameAudience(identity.context, { ...identity.context, replyAudience: "owner_dm" })).toBe(false);
  });

  it("rejects a mismatched idempotency key", () => {
    expect(() => inboundMessage({
      connectionId: "connection",
      platformMsgId: "message",
      chatId: "chat",
      chatKind: "dm",
      senderRole: "owner",
      idempotencyKey: "wrong",
    })).toThrow("delivery key");
  });

  it.each<OrchestrationV2Run["status"]>(["starting", "running", "waiting", "completed", "failed", "interrupted", "cancelled", "rolled_back"])("preserves empty-response settlement for %s amid unrelated completed runs", async (status) => {
    const inbound = inboundMessage({ connectionId: "connection", platformMsgId: "message", messageId: "reply-to", chatId: "chat", chatKind: "dm", senderRole: "owner" });
    const userMessageId = `xtwork-im:${hashArgs(inbound.key)}`;
    const allRuns = [
      { id: "target", userMessageId, status },
      ...Array.from({ length: 200 }, (_, i) => ({ id: `other-${i}`, userMessageId: `other-user-${i}`, status: "completed" })),
    ];
    const allMessages = [
      { id: userMessageId, runId: "target", role: "user", text: "request" },
      ...allRuns.slice(1).flatMap((run, i) => Array.from({ length: i % 5 }, (_, j) => ({ id: `${run.id}-${j}`, runId: run.id, role: "assistant", text: "unrelated reply" }))),
    ];
    const reads: Array<{ runs: number; messages: number }> = [];
    const calls: Array<{ method: string; event: unknown }> = [];
    const settled: string[] = [];
    const { sync } = makeDeliverySync({
      available: true,
      request: async (method, params) => {
        calls.push({ method, event: params?.event });
        return method === "inbound.ack" ? { message: { state: "delivered" } } : { moved: true };
      },
    }, {
      orchestrator: {
        getThreadRecords: (_threadId: ThreadId, fields: readonly string[], filter?: ProjectionRecordFilter) => {
          const runs = fields.includes("runs") ? allRuns.filter((run) => filter?.runIds === undefined || filter.runIds.some((id) => id === run.id)) : [];
          const messages = fields.includes("messages") ? allMessages.filter((message) =>
            (filter?.messageIds === undefined || filter.messageIds.some((id) => id === message.id)) &&
            (filter?.messageRunIds === undefined || filter.messageRunIds.some((id) => id === message.runId)) &&
            (filter?.messageRoles === undefined || filter.messageRoles.some((role) => role === message.role)),
          ) : [];
          reads.push({ runs: runs.length, messages: messages.length });
          return Effect.succeed({ runs, messages });
        },
      },
      settle: (key: string) => Effect.sync(() => { settled.push(key); }),
    } as never, () => false);
    await Effect.runPromise(sync({ key: inbound.key, threadId: "thread", payloadJson: JSON.stringify(inbound), contextJson: "{}" }));
    const active = ["starting", "running", "waiting"].includes(status);
    expect(calls.filter((call) => call.method === "inbound.settle")).toEqual(active ? [] : [{ method: "inbound.settle", event: status === "failed" ? "fail" : "give_up" }]);
    expect(settled).toEqual(active ? [] : [inbound.key]);
    expect(calls.some((call) => call.method.startsWith("messages."))).toBe(false);
    expect(reads.every((read) => read.runs <= 1 && read.messages <= 1)).toBe(true);
  });
});
