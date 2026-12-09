import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { readPluginActionReceipt } from "@t3tools/shared/xtworkPluginReceipt";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { normalizeExecutionContext } from "../im/XtworkImSecurity.ts";
import { XtworkIm } from "../im/XtworkImService.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as FeedbackMcp from "./feedbackMcp.ts";
import { makeService, XtworkFeedback } from "./feedbackService.ts";

const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-feedback-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-feedback-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});

const makeInvocation = (threadId: string, withImExecution = false) =>
  ({
    environmentId: EnvironmentId.make("env-1"),
    capabilities: new Set(),
    issuedAt: 0,
    requestNamespace: "ns",
    thread: {
      threadId: ThreadId.make(threadId),
      providerSessionId: "sess-1",
      providerInstanceId: ProviderInstanceId.make("pi"),
    },
    ...(withImExecution
      ? {
          imExecution: {
            turnId: "turn-im-1",
            threadId,
            context: normalizeExecutionContext({
              source: "im",
              connectionId: "conn-1",
              chatId: "chat-1",
              chatKind: "group",
              senderRole: "member",
              replyAudience: "group",
              isolatedWorkspaceRoot: null,
              companionScope: "group:chat-1",
            }),
          },
        }
      : {}),
    client: undefined,
  }) as unknown as McpInvocationContext.McpInvocationScope;

it.layer(NodeServices.layer)("feedbackMcp", (it) => {
  it.effect("creates a local draft with receipt-compatible structuredContent without any remote network call", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-mcp-" });
      let networkCalls = 0;
      const spyClient = HttpClient.make((request) => {
        networkCalls += 1;
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 200 })));
      });

      const feedbackService = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
        httpClient: spyClient,
      });

      const mcpLayer = Layer.mergeAll(FeedbackMcp.layer, FeedbackMcp.visibilityLayer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkFeedback, feedbackService)),
      );
      const env = yield* Layer.build(mcpLayer);
      const server = Context.get(env, McpServer.McpServer);

      const feedbackTool = server.tools.find(
        (entry) => entry.tool.name === FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
      );
      expect(feedbackTool?.tool.annotations?.readOnlyHint).toBe(true);
      expect(feedbackTool?.tool.description).toContain("意见箱");

      const longBody = "复现步骤：".repeat(80);
      const callResult = yield* server
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: {
            category: "bug",
            title: "打包后启动白屏",
            body: longBody,
            errorSummary: "Renderer crash on boot",
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("thread-desktop-1"),
          ),
        );

      expect(callResult.isError).toBe(false);
      expect(networkCalls).toBe(0);

      const structured = callResult.structuredContent as Record<string, unknown>;
      expect(structured.category).toBe("bug");
      expect(structured.title).toBe("打包后启动白屏");
      expect(structured.threadId).toBe("thread-desktop-1");
      expect(structured.attachSession).toBe(true);
      expect(String(structured.bodyPreview).length).toBeLessThanOrEqual(240);

      const stored = yield* feedbackService.getDraft(String(structured.draftId));
      expect(stored).toBeDefined();
      expect(stored?.source).toBe("agent");
      expect(stored?.errorSummary).toBe("Renderer crash on boot");

      const turnItem = {
        type: "dynamic_tool",
        status: "completed",
        toolName: "mcp__t3-code__app__prepare_feedback",
        output: {
          structuredContent: callResult.structuredContent,
        },
      } as unknown as OrchestrationV2TurnItem;

      const receipt = readPluginActionReceipt(turnItem);
      expect(receipt).toEqual({
        kind: "app__prepare_feedback",
        draftId: structured.draftId,
        category: "bug",
        title: "打包后启动白屏",
        bodyPreview: longBody.slice(0, 240),
        threadId: "thread-desktop-1",
        attachSession: true,
        createdAt: structured.createdAt,
      });

      const featureResult = yield* server
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: {
            category: "feature",
            title: "支持暗色模式快捷键",
            body: "希望增加 Cmd+Shift+D 切换",
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("thread-desktop-1"),
          ),
        );
      expect(featureResult.isError).toBe(false);
      expect((featureResult.structuredContent as { attachSession: boolean }).attachSession).toBe(
        false,
      );
      expect(networkCalls).toBe(0);

      const redactedResult = yield* server
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: {
            category: "bug",
            title: "Crash in /Users/alice/app with sk-ant-secret1234567890",
            body: "Saw Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 in /Users/alice/logs",
            errorSummary: "Cookie: sid=topsecret999; theme=dark",
          },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("thread-desktop-1"),
          ),
        );
      expect(redactedResult.isError).toBe(false);
      const redactedStructured = redactedResult.structuredContent as {
        draftId: string;
        title: string;
        bodyPreview: string;
      };
      expect(redactedStructured.title).not.toContain("sk-ant-secret1234567890");
      expect(redactedStructured.title).not.toContain("/Users/alice");
      expect(redactedStructured.bodyPreview).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
      expect(redactedStructured.bodyPreview).not.toContain("/Users/alice");
      const redactedDraft = yield* feedbackService.getDraft(redactedStructured.draftId);
      expect(redactedDraft?.errorSummary).toBe("Cookie: [REDACTED]");
      expect(redactedDraft?.includeConversationText).toBe(false);
    }).pipe(Effect.scoped),
  );

  it.effect("fails closed for IM/group/protected threads in both handler and visibilityLayer", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "xtwork-fb-mcp-im-" });
      const feedbackService = yield* makeService({
        stateDir: dir,
        baseDir: dir,
        logsDir: dir,
        endpointUrl: "https://feedback.example.test",
      });

      const fakeIm = {
        leaders: {
          isProtectedThreadSync: (threadId: string | undefined) => threadId === "thread-protected-1",
        },
      } as unknown as Context.Service.Shape<typeof XtworkIm>;

      const handlerOnlyLayer = FeedbackMcp.layer.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkFeedback, feedbackService)),
        Layer.provide(Layer.succeed(XtworkIm, fakeIm)),
      );
      const handlerEnv = yield* Layer.build(handlerOnlyLayer);
      const handlerServer = Context.get(handlerEnv, McpServer.McpServer);

      const imPrefixCall = yield* handlerServer
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: { category: "bug", title: "IM test", body: "Should block" },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("xtwork-im-group-1"),
          ),
        );
      expect(imPrefixCall.isError).toBe(true);
      expect(JSON.stringify(imPrefixCall.content)).toContain("IM 远程会话不支持创建桌面反馈草稿");

      const imExecCall = yield* handlerServer
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: { category: "bug", title: "IM exec", body: "Should block" },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("normal-id", true),
          ),
        );
      expect(imExecCall.isError).toBe(true);
      expect(JSON.stringify(imExecCall.content)).toContain("IM 远程会话不支持创建桌面反馈草稿");

      const protectedLeaderCall = yield* handlerServer
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: { category: "bug", title: "Protected", body: "Should block" },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("thread-protected-1"),
          ),
        );
      expect(protectedLeaderCall.isError).toBe(true);
      expect(JSON.stringify(protectedLeaderCall.content)).toContain("IM 远程会话不支持创建桌面反馈草稿");

      const draftsAfterBlocked = yield* feedbackService.listDrafts();
      expect(draftsAfterBlocked).toHaveLength(0);

      const visibleLayer = Layer.mergeAll(FeedbackMcp.layer, FeedbackMcp.visibilityLayer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.succeed(XtworkFeedback, feedbackService)),
        Layer.provide(Layer.succeed(XtworkIm, fakeIm)),
      );
      const visibleEnv = yield* Layer.build(visibleLayer);
      const visibleServer = Context.get(visibleEnv, McpServer.McpServer);

      const hiddenImCall = yield* visibleServer
        .callTool({
          name: FeedbackMcp.FEEDBACK_DRAFT_TOOL_NAME,
          arguments: { category: "bug", title: "Hidden", body: "Hidden" },
        })
        .pipe(
          Effect.provideService(McpSchema.McpServerClient, client),
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            makeInvocation("xtwork-im-dm-1"),
          ),
          Effect.result,
        );
      expect(hiddenImCall._tag).toBe("Failure");
    }).pipe(Effect.scoped),
  );
});
