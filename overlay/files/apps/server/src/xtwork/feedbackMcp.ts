import {
  isFeedbackCategory,
  MAX_FEEDBACK_BODY_LENGTH,
  MAX_FEEDBACK_TITLE_LENGTH,
} from "@t3tools/shared/xtworkFeedback";
import { McpSchema, McpServer, Tool } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { isImThread } from "../im/XtworkImSecurity.ts";
import { isProtectedXtworkThread, XtworkIm } from "../im/XtworkImService.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { redactSensitiveText } from "./feedbackRedactor.ts";
import { XtworkFeedback } from "./feedbackService.ts";

export const FEEDBACK_DRAFT_TOOL_NAME = "app__prepare_feedback";

const IM_BLOCKED_MESSAGE = "IM 远程会话不支持创建桌面反馈草稿";
const EXTERNAL_CLIENT_BLOCKED_MESSAGE = "外部 MCP 客户端不支持创建桌面反馈草稿";

type ImServiceShape = Context.Service.Shape<typeof XtworkIm>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyCompact(value: unknown): string {
  return JSON.stringify(value);
}

const toolError = (message: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: message }],
  });

export function isFeedbackToolBlockedForCaller(
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  im: ImServiceShape | undefined,
): { readonly blocked: false } | { readonly blocked: true; readonly reason: string } {
  if (invocation?.imExecution !== undefined) {
    return { blocked: true, reason: IM_BLOCKED_MESSAGE };
  }
  const threadId = invocation?.thread?.threadId;
  if (threadId !== undefined) {
    if (
      isImThread(threadId) ||
      isProtectedXtworkThread(threadId) ||
      im?.leaders?.isProtectedThreadSync(threadId) === true
    ) {
      return { blocked: true, reason: IM_BLOCKED_MESSAGE };
    }
  }
  if (invocation?.client !== undefined && invocation.thread === undefined) {
    return { blocked: true, reason: EXTERNAL_CLIENT_BLOCKED_MESSAGE };
  }
  return { blocked: false };
}

export const visibilityLayer = McpServer.visibility(
  Effect.gen(function* () {
    const feedback = Option.getOrUndefined(yield* Effect.serviceOption(XtworkFeedback));
    const im = Option.getOrUndefined(yield* Effect.serviceOption(XtworkIm));
    return Effect.fnUntraced(function* ({ target }: McpServer.MiddlewareOptions) {
      if (target !== FEEDBACK_DRAFT_TOOL_NAME) return true;
      if (!feedback) return false;
      const invocation = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      return !isFeedbackToolBlockedForCaller(invocation, im).blocked;
    });
  }),
  { global: true },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const feedback = Option.getOrUndefined(yield* Effect.serviceOption(XtworkFeedback));
    const im = Option.getOrUndefined(yield* Effect.serviceOption(XtworkIm));
    if (!feedback) return;

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: FEEDBACK_DRAFT_TOOL_NAME,
        title: "Prepare Feedback Draft",
        description:
          "Create a local feedback draft card for the desktop user to review and manually submit to the 小瞳 Work 意见箱 (Feedback Board). Call this whenever the user reports a bug in 小瞳 Work, gives feedback on an existing feature, or suggests a new feature for 小瞳 Work. Never submits remotely or uploads session diagnostics automatically.",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: {
            category: {
              type: "string",
              enum: ["bug", "improvement", "feature"],
              description: "Feedback category.",
            },
            title: {
              type: "string",
              maxLength: MAX_FEEDBACK_TITLE_LENGTH,
              description: "Concise feedback title (max 160 chars).",
            },
            body: {
              type: "string",
              maxLength: MAX_FEEDBACK_BODY_LENGTH,
              description: "Detailed problem description or suggestion (max 8000 chars).",
            },
            attachCurrentThread: {
              type: "boolean",
              description:
                "Whether to recommend attaching a redacted diagnostic bundle for the current thread (user still explicitly opts in before upload).",
            },
            errorSummary: {
              type: "string",
              description: "Optional brief error summary from the current session.",
            },
          },
          required: ["category", "title", "body"],
          additionalProperties: false,
        },
      }),
      annotations: Context.add(Context.empty(), Tool.Readonly, true),
      handle: Effect.fnUntraced(function* (input) {
        const invocation = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        const callerCheck = isFeedbackToolBlockedForCaller(invocation, im);
        if (callerCheck.blocked) {
          return toolError(callerCheck.reason);
        }

        const record = isRecord(input) ? input : {};
        const category = record.category;
        if (!isFeedbackCategory(category)) {
          return toolError("不支持的反馈分类，请使用 bug、improvement 或 feature。");
        }
        const title =
          typeof record.title === "string"
            ? redactSensitiveText(record.title).text.trim()
            : "";
        if (title.length === 0 || title.length > MAX_FEEDBACK_TITLE_LENGTH) {
          return toolError(`反馈标题长度需在 1 到 ${MAX_FEEDBACK_TITLE_LENGTH} 个字符之间。`);
        }
        const body =
          typeof record.body === "string"
            ? redactSensitiveText(record.body).text.trim()
            : "";
        if (body.length === 0 || body.length > MAX_FEEDBACK_BODY_LENGTH) {
          return toolError(`反馈内容长度需在 1 到 ${MAX_FEEDBACK_BODY_LENGTH} 个字符之间。`);
        }

        const attachSession =
          typeof record.attachCurrentThread === "boolean"
            ? record.attachCurrentThread
            : category === "bug";
        const redactedErrorSummary =
          typeof record.errorSummary === "string"
            ? redactSensitiveText(record.errorSummary).text.trim()
            : "";
        const errorSummary = redactedErrorSummary.length > 0 ? redactedErrorSummary : undefined;
        const threadId = invocation?.thread?.threadId;

        return yield* feedback
          .createDraft({
            category,
            title,
            body,
            ...(threadId !== undefined ? { threadId } : {}),
            ...(errorSummary !== undefined ? { errorSummary } : {}),
            attachSession,
            source: "agent",
          })
          .pipe(
            Effect.match({
              onFailure: (error) => toolError(error.message),
              onSuccess: (draft) => {
                const payload = {
                  draftId: draft.draftId,
                  category: draft.category,
                  title: draft.title,
                  bodyPreview: draft.body.slice(0, 240),
                  ...(draft.threadId !== undefined ? { threadId: draft.threadId } : {}),
                  attachSession: draft.attachSession,
                  createdAt: draft.createdAt,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  content: [{ type: "text", text: stringifyCompact(payload) }],
                  structuredContent: payload,
                });
              },
            }),
          );
      }),
    });
  }),
);
