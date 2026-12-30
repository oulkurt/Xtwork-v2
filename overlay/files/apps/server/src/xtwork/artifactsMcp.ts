// @effect-diagnostics globalJsonInEffect:off
import {
  OPEN_ARTIFACTS_INTERNAL_TOOL_NAMES,
  OPEN_ARTIFACTS_TOOL_NAMES,
} from "@t3tools/shared/xtworkArtifacts";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import {
  isProtectedXtworkThread,
  resolveXtworkNavigatorCallerRole,
} from "../im/XtworkImService.ts";
import { evaluateWritePolicy, isInsideRegisteredArtifactRoot } from "./artifactsEnforcer.ts";
import {
  XtworkArtifacts,
  type ArtifactToolCaller,
  type ArtifactsService,
} from "./artifactsService.ts";

export function isHtmlRenderToolName(name: string): boolean {
  return name === "html_render" || name === "t3_html_render" || name === "xtwork_html_render";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const toolError = (message: string) =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: message }],
  });

const FALLBACK_SCHEMAS: Readonly<Record<string, { readonly title: string; readonly description: string }>> = {
  Artifact: {
    title: "Artifact",
    description:
      "Make and change Open Artifacts: typed folders of files that open as live pages the person can view, edit, comment on and export. Use action publish to create, call to run type actions such as check/import, list to find existing artifacts, read/history/open/move/adopt/delete/share/sync for the rest of the lifecycle.",
  },
  ArtifactData: {
    title: "Artifact Data",
    description:
      "Read and write the document store of an artifact whose type keeps one (data dashboards, whiteboards, motion). get/list/query read; set/update/delete/str_replace/batch write.",
  },
  ArtifactComments: {
    title: "Artifact Comments",
    description:
      "Read and answer comments and Ask-pane requests the person leaves on an artifact page. read lists threads; reply answers one; resolve/reopen change thread state; wait blocks for the next message.",
  },
};

const INTERNAL_POLICY_INPUT_SCHEMA = {
  type: "object",
  properties: {
    tool_name: { type: "string", description: "The native file tool being invoked (write/edit/...)." },
    toolName: { type: "string" },
    file_path: { type: "string", description: "Absolute target path of the write." },
    filePath: { type: "string" },
    path: { type: "string" },
  },
  additionalProperties: true,
} as const;

const INTERNAL_REPORT_INPUT_SCHEMA = {
  type: "object",
  properties: {
    paths: {
      type: "array",
      items: { type: "string" },
      description: "Absolute paths written inside artifact folders.",
    },
  },
  required: ["paths"],
  additionalProperties: false,
} as const;

function resolveCaller(
  invocation: McpInvocationContext.McpInvocationScope | undefined,
  artifacts?: ArtifactsService,
): ArtifactToolCaller | undefined {
  const thread = invocation?.thread;
  if (thread === undefined) return undefined;
  const threadId = String(thread.threadId);
  const runId = thread.runId !== undefined ? String(thread.runId) : undefined;
  const rawAttemptId = (thread as { readonly attemptId?: unknown }).attemptId;
  const attemptId =
    typeof rawAttemptId === "string" && rawAttemptId.trim() !== ""
      ? rawAttemptId.trim()
      : undefined;
  const role = resolveXtworkNavigatorCallerRole(invocation);
  const constraint =
    runId !== undefined && typeof artifacts?.getRunConstraint === "function"
      ? artifacts.getRunConstraint(threadId, runId)
      : undefined;
  const activeRunId =
    typeof artifacts?.getActiveRunId === "function" ? artifacts.getActiveRunId(threadId) : undefined;
  const attachedWorkspace =
    typeof artifacts?.getAttachedWorkspace === "function"
      ? artifacts.getAttachedWorkspace(threadId)
      : undefined;
  const attachedProjectId =
    typeof artifacts?.getAttachedProjectId === "function"
      ? artifacts.getAttachedProjectId(threadId)
      : undefined;
  const resolvedProjectId =
    constraint !== undefined ? constraint.projectId : attachedProjectId;
  const runSuperseded =
    runId !== undefined && activeRunId !== undefined && activeRunId !== runId;
  const readOnly =
    role === "read_only_work_thread" ||
    role === "protected" ||
    role === "external" ||
    isProtectedXtworkThread(threadId) ||
    runSuperseded ||
    constraint?.readOnly === true ||
    constraint?.protected === true ||
    constraint?.verified === false;
  return {
    threadId,
    workspace: constraint?.workspace ?? attachedWorkspace ?? "",
    ...(runId !== undefined ? { runId } : {}),
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
    ...(readOnly ? { readOnly: true } : {}),
  };
}

function isAbsoluteHostPath(value: string): boolean {
  return value.startsWith("/") || /^[a-zA-Z]:[\\/]/u.test(value) || value.startsWith("\\\\");
}

function resolveAgainstWorkspace(filePath: string, workspace: string | undefined): string {
  const trimmed = filePath.trim();
  if (trimmed === "" || workspace === undefined || workspace.trim() === "") return trimmed;
  if (isAbsoluteHostPath(trimmed)) return trimmed;
  const base = workspace.replace(/[\\/]+$/u, "");
  const separator = base.includes("\\") && !base.includes("/") ? "\\" : "/";
  return `${base}${separator}${trimmed}`;
}

export const visibilityLayer = McpServer.visibility(
  Effect.gen(function* () {
    const artifacts = Option.getOrUndefined(yield* Effect.serviceOption(XtworkArtifacts));
    return Effect.fnUntraced(function* ({ method, target }: McpServer.MiddlewareOptions) {
      if (isHtmlRenderToolName(target)) {
        if (method !== "tools/list") return true;
        if (!artifacts) return true;
        return !artifacts.getConfigSync().hideHtmlRenderTool;
      }
      if ((OPEN_ARTIFACTS_INTERNAL_TOOL_NAMES as readonly string[]).includes(target)) {
        if (!artifacts) return false;
        return method !== "tools/list";
      }
      if ((OPEN_ARTIFACTS_TOOL_NAMES as readonly string[]).includes(target)) {
        return artifacts !== undefined;
      }
      return true;
    });
  }),
  { global: true },
);

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const artifacts = Option.getOrUndefined(yield* Effect.serviceOption(XtworkArtifacts));
    if (!artifacts) return;

    const daemonTools = yield* artifacts
      .listToolDefinitions()
      .pipe(Effect.orElseSucceed(() => [] as const));
    const daemonToolByName = new Map(daemonTools.map((tool) => [tool.name, tool]));

    for (const toolName of OPEN_ARTIFACTS_TOOL_NAMES) {
      const daemonTool = daemonToolByName.get(toolName);
      const fallback = FALLBACK_SCHEMAS[toolName];
      yield* server.addTool({
        tool: new McpSchema.Tool({
          name: toolName,
          title: daemonTool?.name ?? fallback?.title ?? toolName,
          description: daemonTool?.description ?? fallback?.description ?? "",
          inputSchema: daemonTool?.inputSchema ?? {
            type: "object",
            properties: {
              action: { type: "string", description: "The action to perform." },
              url: { type: "string", description: "open-artifacts://artifact/<id> of the target artifact." },
              type_url: { type: "string", description: "open-artifacts://type/<id> for publish." },
              title: { type: "string" },
              folder: { type: "string" },
              open: { type: "string" },
              args: { type: "object" },
            },
            additionalProperties: true,
          },
        }),
        annotations: Context.empty(),
        handle: Effect.fnUntraced(function* (input) {
          const invocation = Option.getOrUndefined(
            yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
          );
          const caller = resolveCaller(invocation, artifacts);
          if (caller === undefined) {
            return toolError("Open Artifacts 工具只能在小瞳会话内调用。");
          }
          const args = isRecord(input) ? { ...input } : {};
          return yield* artifacts.callTool(toolName, args, caller).pipe(
            Effect.match({
              onFailure: (error) => toolError(error.message),
              onSuccess: (result) =>
                new McpSchema.CallToolResult({
                  isError: result.isError === true,
                  content: result.content.map((part) => ({
                    type: "text" as const,
                    text: typeof part.text === "string" ? part.text : JSON.stringify(part),
                  })),
                  ...(result.structuredContent !== undefined
                    ? { structuredContent: result.structuredContent }
                    : {}),
                }),
            }),
          );
        }),
      });
    }

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "artifact__native_policy",
        title: "Artifact Native Write Policy",
        description:
          "Internal hook: evaluates whether a native write/edit to a raw deliverable file is allowed under the active artifact enforcement policy.",
        inputSchema: INTERNAL_POLICY_INPUT_SCHEMA,
      }),
      annotations: Context.empty(),
      handle: Effect.fnUntraced(function* (input) {
        const invocation = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        const caller = resolveCaller(invocation, artifacts);
        const writeAllowed =
          caller === undefined
            ? true
            : caller.readOnly === true
              ? false
              : yield* artifacts.verifyRunWriteAllowed(caller);
        if (!writeAllowed) {
          const deniedPayload = {
            allowed: false,
            reason: "当前会话为只读或受保护模式，禁止直接写入文件。",
          };
          return new McpSchema.CallToolResult({
            isError: false,
            content: [{ type: "text", text: JSON.stringify(deniedPayload) }],
            structuredContent: deniedPayload,
          });
        }
        const record = isRecord(input) ? input : {};
        const toolName =
          (typeof record.tool_name === "string" && record.tool_name) ||
          (typeof record.toolName === "string" && record.toolName) ||
          (typeof record.tool === "string" && record.tool) ||
          "";
        const rawFilePath =
          (typeof record.file_path === "string" && record.file_path) ||
          (typeof record.filePath === "string" && record.filePath) ||
          (typeof record.path === "string" && record.path) ||
          (typeof record.notebook_path === "string" && record.notebook_path) ||
          (typeof record.notebookPath === "string" && record.notebookPath) ||
          (typeof record.target_file === "string" && record.target_file) ||
          (typeof record.targetFile === "string" && record.targetFile) ||
          undefined;
        const workspace =
          caller !== undefined ? artifacts.getAttachedWorkspace(caller.threadId) : undefined;
        const filePath =
          rawFilePath !== undefined ? resolveAgainstWorkspace(rawFilePath, workspace) : undefined;
        const mode = artifacts.getConfigSync().enforcementMode;
        const allArtifacts = yield* artifacts
          .listArtifacts()
          .pipe(Effect.orElseSucceed(() => [] as const));
        const roots = allArtifacts
          .map((artifact) => artifact.rootPath)
          .filter((root) => typeof root === "string" && root.trim() !== "");
        const verdict = evaluateWritePolicy({
          toolName,
          ...(filePath !== undefined ? { filePath } : {}),
          mode,
          registeredArtifactRoots: roots,
        });
        const payload: Record<string, unknown> = { allowed: verdict.allowed };
        if (verdict.reason !== undefined) payload.reason = verdict.reason;
        return new McpSchema.CallToolResult({
          isError: false,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          structuredContent: payload,
        });
      }),
    });

    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "artifact__report_writes",
        title: "Artifact Report Writes",
        description:
          "Internal hook: reports file paths written inside artifact folders so the editor hot-reloads and the writes are attributed to the agent.",
        inputSchema: INTERNAL_REPORT_INPUT_SCHEMA,
      }),
      annotations: Context.empty(),
      handle: Effect.fnUntraced(function* (input) {
        const invocation = Option.getOrUndefined(
          yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
        );
        const caller = resolveCaller(invocation, artifacts);
        if (caller === undefined) {
          return toolError("artifact__report_writes 只能在小瞳会话内调用。");
        }
        const writeAllowed =
          caller.readOnly === true ? false : yield* artifacts.verifyRunWriteAllowed(caller);
        if (!writeAllowed) {
          return toolError("当前会话为只读或受保护模式，无法上报文件写入。");
        }
        const record = isRecord(input) ? input : {};
        const rawPaths = Array.isArray(record.paths)
          ? record.paths.filter((entry): entry is string => typeof entry === "string")
          : [];
        if (rawPaths.length === 0) {
          return toolError("缺少待上报的写入路径。");
        }
        const workspace = artifacts.getAttachedWorkspace(caller.threadId);
        const paths = rawPaths.map((entry) => resolveAgainstWorkspace(entry, workspace));
        const allArtifacts = yield* artifacts
          .listArtifacts()
          .pipe(Effect.orElseSucceed(() => [] as const));
        const roots = allArtifacts
          .map((artifact) => artifact.rootPath)
          .filter((root) => typeof root === "string" && root.trim() !== "");
        const matchingPaths = paths.filter((entry) => isInsideRegisteredArtifactRoot(entry, roots));
        if (matchingPaths.length === 0) {
          return new McpSchema.CallToolResult({
            isError: false,
            content: [
              {
                type: "text",
                text: JSON.stringify({ ok: true, paths: [], skipped: paths.length }),
              },
            ],
            structuredContent: { ok: true, paths: [], skipped: paths.length },
          });
        }
        return yield* artifacts.reportWrites(matchingPaths, caller).pipe(
          Effect.match({
            onFailure: (error) => toolError(error.message),
            onSuccess: () =>
              new McpSchema.CallToolResult({
                isError: false,
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      ok: true,
                      paths: matchingPaths,
                      skipped: paths.length - matchingPaths.length,
                    }),
                  },
                ],
                structuredContent: {
                  ok: true,
                  paths: matchingPaths,
                  skipped: paths.length - matchingPaths.length,
                },
              }),
          }),
        );
      }),
    });
  }),
);
