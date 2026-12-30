// @effect-diagnostics globalDateInEffect:off nodeBuiltinImport:off runEffectInsideEffect:off
import { randomUUID } from "node:crypto";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  CommandId,
  MessageId,
  ThreadId,
} from "@t3tools/contracts";
import {
  isOpenArtifactType,
  isValidArtifactUrl,
  parseArtifactValidationReport,
  type ArtifactDoctorReport,
  type ArtifactRecord,
  type ArtifactStartSessionRequest,
  type ArtifactStartSessionResponse,
  type ArtifactStorageConfig,
  type SynthesizeArtifactItem,
} from "@t3tools/shared/xtworkArtifacts";
import * as ByteSize from "effect/ByteSize";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  ArtifactsServiceError,
  XtworkArtifacts,
  layer,
  makeService,
  type ArtifactsService,
  type MakeArtifactsServiceOptions,
} from "./artifactsService.ts";
import {
  finalizeTurnWithEnforcer,
  isValidWorkspaceRootPath,
  resolveContainedWorkspaceFile,
  synthesizeComparisonArtifact,
  triggerBoundedArtifactRepair,
} from "./artifactsEnforcer.ts";
import {
  createArtifactFromTemplate,
  exportArtifactsToDirectory,
  importArtifactsFromDirectory,
  listArtifactTemplates,
  type ArtifactsLibraryServiceLike,
} from "./artifactsLibrary.ts";

type ArtifactsPhase3Service = ArtifactsLibraryServiceLike & {
  readonly runDoctor?: () => Effect.Effect<ArtifactDoctorReport>;
  readonly startSessionForArtifact?: (
    input: ArtifactStartSessionRequest,
  ) => Effect.Effect<ArtifactStartSessionResponse, ArtifactsServiceError>;
};

function filterArtifactRecords(
  artifacts: ReadonlyArray<ArtifactRecord>,
  filter: {
    readonly artifactType?: string | undefined;
    readonly q?: string | undefined;
  },
): ReadonlyArray<ArtifactRecord> {
  const typeFilter = filter.artifactType !== undefined && isOpenArtifactType(filter.artifactType)
    ? filter.artifactType
    : undefined;
  const query = filter.q !== undefined ? filter.q.trim().toLowerCase() : "";
  return artifacts.filter((artifact) => {
    if (typeFilter !== undefined && artifact.artifactType !== typeFilter) return false;
    if (query === "") return true;
    const haystack = `${artifact.title}\n${artifact.artifactType}\n${artifact.artifactId}`.toLowerCase();
    return haystack.includes(query);
  });
}

export {
  ArtifactsServiceError,
  XtworkArtifacts,
  layer,
  makeService,
  type ArtifactsService,
  type MakeArtifactsServiceOptions,
};

const ROUTE_PREFIX = "/api/xtwork/artifacts/";
const HEARTBEAT_INTERVAL = Duration.seconds(25);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

const jsonResponse = (value: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(value ?? {}, {
    status,
    headers: { "cache-control": "no-store" },
  });

const errorResponse = (error: string, status: number, extra?: Record<string, unknown>) =>
  jsonResponse({ error, ...(extra ?? {}) }, status);

const serviceErrorResponse = (error: ArtifactsServiceError) =>
  errorResponse(error.message, error.status, {
    ...(error.code !== undefined ? { code: error.code } : {}),
  });

function makeArtifactsEventsResponse(service: ArtifactsService) {
  const buffered: string[] = [": connected\n\n"];
  let pushChunk: ((chunk: string) => void) | null = null;
  const unsubscribe = service.subscribeEvents((event) => {
    const chunk = `data: ${JSON.stringify(event)}\n\n`;
    if (pushChunk !== null) {
      pushChunk(chunk);
    } else if (buffered.length < 256) {
      buffered.push(chunk);
    }
  });
  const eventStream = Stream.callback<string>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          pushChunk = (chunk) => {
            Queue.offerUnsafe(queue, chunk);
          };
          while (buffered.length > 0) {
            const next = buffered.shift();
            if (next !== undefined) pushChunk(next);
          }
          return () => {
            pushChunk = null;
            unsubscribe();
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    { bufferSize: 256, strategy: "sliding" },
  );
  const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(
    Stream.drop(1),
    Stream.map(() => ": ping\n\n"),
  );
  return HttpServerResponse.stream(
    eventStream.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
    {
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-cache",
        "x-accel-buffering": "no",
      },
    },
  );
}

export const serveArtifacts = Effect.fnUntraced(function* (service: ArtifactsService) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) {
    return errorResponse("请先连接本机服务。", 401);
  }
  const auth = yield* EnvironmentAuth;
  const bearerOnly = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerOnly).pipe(Effect.option);
  if (Option.isNone(session)) {
    return errorResponse("请先连接本机服务。", 401);
  }

  const method = request.method;
  const writing = method !== "GET";
  const isLocalDesktopOperator =
    session.value.subject === "desktop-bootstrap" &&
    session.value.scopes.includes(AuthOrchestrationOperateScope);

  if (writing) {
    if (!isLocalDesktopOperator) {
      return errorResponse("当前会话没有产物管理权限。", 403);
    }
  } else if (!session.value.scopes.includes(AuthOrchestrationReadScope)) {
    return errorResponse("当前会话没有产物读取权限。", 403);
  }

  const url = new URL(request.url, "http://localhost");
  const action = url.pathname.startsWith(ROUTE_PREFIX)
    ? url.pathname.slice(ROUTE_PREFIX.length)
    : "";

  const phase3Service = service as ArtifactsPhase3Service;

  if (method === "GET") {
    if (action === "list") {
      const threadId = asNonEmptyString(url.searchParams.get("threadId") ?? undefined);
      const runId = asNonEmptyString(url.searchParams.get("runId") ?? undefined);
      const projectId = asNonEmptyString(url.searchParams.get("projectId") ?? undefined);
      const artifactType = asNonEmptyString(url.searchParams.get("artifactType") ?? undefined);
      const q = asNonEmptyString(url.searchParams.get("q") ?? undefined);
      if (artifactType !== undefined && !isOpenArtifactType(artifactType)) {
        return errorResponse("未知的产物类型。", 400, { code: "ARTIFACTS_INVALID_TYPE" });
      }
      const listed = yield* service.listArtifacts({
        ...(threadId !== undefined ? { threadId } : {}),
        ...(runId !== undefined ? { runId } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      });
      const artifacts = filterArtifactRecords(listed, { artifactType, q });
      return jsonResponse({ artifacts });
    }

    if (action === "doctor") {
      if (typeof phase3Service.runDoctor === "function") {
        const report = yield* phase3Service.runDoctor();
        return jsonResponse(report);
      }
      const status = yield* service.getSettingsStatus();
      const fallbackReport: ArtifactDoctorReport = {
        ok: status.daemonConnected,
        checkedAt: Date.now(),
        harness: "xtwork",
        daemonConnected: status.daemonConnected,
        daemonVersion: null,
        runtimeDir: null,
        bundledTypes: status.builtinTypes,
        missingTypes: [],
        storageRoot: status.effectiveRoot,
        platform: status.platform,
        nonCDriveUsed: status.nonCDriveUsed,
        activeSessionsCount: 0,
        checks: [
          {
            id: "daemon",
            label: "产物服务连接",
            status: status.daemonConnected ? "pass" : "fail",
            detail: status.daemonConnected ? "守护进程已连接" : "守护进程未连接",
          },
        ],
      };
      return jsonResponse(fallbackReport);
    }

    if (action === "templates") {
      const artifactType = asNonEmptyString(url.searchParams.get("artifactType") ?? undefined);
      const q = asNonEmptyString(url.searchParams.get("q") ?? undefined);
      if (artifactType !== undefined && !isOpenArtifactType(artifactType)) {
        return errorResponse("未知的产物类型。", 400, { code: "ARTIFACTS_INVALID_TYPE" });
      }
      const templates = yield* listArtifactTemplates(phase3Service, {
        ...(artifactType !== undefined ? { artifactType } : {}),
        ...(q !== undefined ? { q } : {}),
      });
      return jsonResponse({ templates });
    }

    if (action === "settings") {
      const projectId = asNonEmptyString(url.searchParams.get("projectId") ?? undefined);
      const workspaceRoot = asNonEmptyString(url.searchParams.get("workspaceRoot") ?? undefined);
      const scratchCwd = asNonEmptyString(url.searchParams.get("scratchCwd") ?? undefined);
      const status = yield* service.getSettingsStatus({
        ...(projectId !== undefined ? { projectId } : {}),
        ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
        ...(scratchCwd !== undefined ? { scratchCwd } : {}),
      });
      return jsonResponse(status);
    }

    if (action === "events") {
      return makeArtifactsEventsResponse(service);
    }

    if (action.startsWith("item/")) {
      const artifactId = asNonEmptyString(decodeURIComponent(action.slice("item/".length)));
      if (!artifactId) {
        return errorResponse("缺少产物 ID。", 400);
      }
      const artifact = yield* service.getArtifact(artifactId);
      if (artifact === undefined) {
        return errorResponse("找不到指定的产物。", 404);
      }
      const viewUrl = yield* service.getViewUrl(artifactId);
      return jsonResponse({ artifact, viewUrl });
    }

    return errorResponse("找不到产物接口。", 404);
  }

  if (method === "POST") {
    const rawBody = yield* request.json.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.mebibytes(24)),
      Effect.option,
    );
    const body = Option.isSome(rawBody) && isRecord(rawBody.value) ? rawBody.value : {};

    if (action === "settings") {
      const patch: {
        customRootDir?: string;
        projectOverrides?: Record<string, string>;
        enforcementMode?: ArtifactStorageConfig["enforcementMode"];
        hideHtmlRenderTool?: boolean;
      } = {};
      if (body.customRootDir !== undefined) {
        if (typeof body.customRootDir !== "string") {
          return errorResponse("customRootDir 必须是字符串。", 400);
        }
        patch.customRootDir = body.customRootDir;
      }
      if (body.projectOverrides !== undefined) {
        if (!isRecord(body.projectOverrides)) {
          return errorResponse("projectOverrides 必须是对象。", 400);
        }
        patch.projectOverrides = Object.fromEntries(
          Object.entries(body.projectOverrides).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        );
      }
      if (body.enforcementMode !== undefined) {
        if (body.enforcementMode !== "balanced" && body.enforcementMode !== "strict") {
          return errorResponse("enforcementMode 必须是 balanced 或 strict。", 400);
        }
        patch.enforcementMode = body.enforcementMode;
      }
      if (body.hideHtmlRenderTool !== undefined) {
        if (typeof body.hideHtmlRenderTool !== "boolean") {
          return errorResponse("hideHtmlRenderTool 必须是布尔值。", 400);
        }
        patch.hideHtmlRenderTool = body.hideHtmlRenderTool;
      }
      return yield* service.updateSettings(patch).pipe(
        Effect.match({
          onSuccess: (status) => jsonResponse(status),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "open") {
      const artifactId = asNonEmptyString(body.artifactId);
      const artifactUrl = asNonEmptyString(body.artifactUrl);
      const threadId = asNonEmptyString(body.threadId);
      if (artifactId === undefined && artifactUrl === undefined) {
        return errorResponse("缺少产物标识。", 400);
      }
      if (body.artifactUrl !== undefined && !isValidArtifactUrl(body.artifactUrl)) {
        return errorResponse("无效的产物链接：仅支持 open-artifacts://artifact/<id>。", 400, {
          code: "ARTIFACTS_INVALID_URL",
        });
      }
      return yield* service
        .openArtifact({
          ...(artifactId !== undefined ? { artifactId } : {}),
          ...(artifactUrl !== undefined ? { artifactUrl } : {}),
          ...(threadId !== undefined ? { threadId } : {}),
        })
        .pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse({ opened: result.opened, viewUrl: result.viewUrl }),
            onFailure: serviceErrorResponse,
          }),
        );
    }

    if (action === "wrap") {
      const threadId = asNonEmptyString(body.threadId);
      const workspace = asNonEmptyString(body.workspace);
      const text = typeof body.text === "string" ? body.text : "";
      if (threadId === undefined || workspace === undefined) {
        return errorResponse("缺少 threadId 或 workspace。", 400);
      }
      if (!isValidWorkspaceRootPath(workspace)) {
        return errorResponse("无效的 workspace 路径。", 400, {
          code: "ARTIFACTS_INVALID_WORKSPACE",
        });
      }
      if (text.trim() === "" && !Array.isArray(body.writtenFiles)) {
        return errorResponse("缺少待封装的文本内容。", 400);
      }
      const runId = asNonEmptyString(body.runId) ?? `wrap-${Date.now()}`;
      const rawWrittenFiles = Array.isArray(body.writtenFiles)
        ? body.writtenFiles.filter((entry): entry is string => typeof entry === "string")
        : [];
      const writtenFiles: string[] = [];
      for (const candidate of rawWrittenFiles) {
        const contained = resolveContainedWorkspaceFile(workspace, candidate);
        if (contained === null) {
          return errorResponse("writtenFiles 包含超出工作区范围或无效的符号链接路径。", 400, {
            code: "ARTIFACTS_INVALID_PATH",
          });
        }
        writtenFiles.push(contained);
      }
      const typeHint = asNonEmptyString(body.artifactType);
      const projectId = asNonEmptyString(body.projectId);
      const result = yield* finalizeTurnWithEnforcer(service, {
        threadId,
        workspace,
        runId,
        text,
        ...(projectId !== undefined ? { projectId } : {}),
        writtenFiles,
        isDiscussionSummary: body.isDiscussionSummary === true,
        explicitArtifactRequest:
          body.explicitArtifactRequest === true ||
          (typeHint !== undefined && isOpenArtifactType(typeHint)),
        isGitSourceOnly: body.isGitSourceOnly === true,
      }).pipe(
        Effect.match({
          onSuccess: (value) => value,
          onFailure: () => null,
        }),
      );
      if (result === null) {
        return errorResponse("产物封装失败。", 500);
      }
      const artifact = result.artifactsCreated[0];
      if (artifact === undefined) {
        return jsonResponse({ artifact: null, classification: result.classification });
      }
      return jsonResponse({ artifact, classification: result.classification });
    }

    if (action === "synthesize") {
      const threadId = asNonEmptyString(body.threadId);
      const workspace = asNonEmptyString(body.workspace);
      if (threadId === undefined || workspace === undefined) {
        return errorResponse("缺少 threadId 或 workspace。", 400);
      }
      if (!Array.isArray(body.items) || body.items.length === 0) {
        return errorResponse("缺少待综合的方案条目。", 400);
      }
      const projections = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
      const items: SynthesizeArtifactItem[] = [];
      for (const entry of body.items) {
        if (!isRecord(entry)) {
          return errorResponse("方案条目格式无效。", 400);
        }
        const label = asNonEmptyString(entry.label) ?? "";
        const text = typeof entry.text === "string" ? entry.text : "";
        const itemThreadId = asNonEmptyString(entry.threadId);
        let resolvedText = text;
        if (resolvedText.trim() === "" && itemThreadId !== undefined && projections !== undefined) {
          resolvedText = yield* Effect.try({
            try: () => ThreadId.make(itemThreadId),
            catch: () => undefined,
          }).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.flatMap((parsedThreadId) =>
              parsedThreadId === undefined
                ? Effect.succeed("")
                : projections
                    .getThreadRecords(parsedThreadId, ["messages"], { messageRoles: ["assistant"] })
                    .pipe(
                      Effect.map((records) => {
                        const sorted = [...records.messages].sort(
                          (a, b) => a.createdAt.epochMilliseconds - b.createdAt.epochMilliseconds,
                        );
                        const latest =
                          [...sorted].reverse().find((message) => !message.streaming) ?? sorted.pop();
                        return typeof latest?.text === "string" ? latest.text : "";
                      }),
                      Effect.orElseSucceed(() => ""),
                    ),
            ),
          );
        }
        items.push({
          label,
          text: resolvedText,
          ...(itemThreadId !== undefined ? { threadId: itemThreadId } : {}),
          ...(asNonEmptyString(entry.model) !== undefined
            ? { model: asNonEmptyString(entry.model) ?? null }
            : {}),
        });
      }
      const title = asNonEmptyString(body.title);
      const projectId = asNonEmptyString(body.projectId);
      const discussionGroupId = asNonEmptyString(body.discussionGroupId);
      return yield* synthesizeComparisonArtifact(service, {
        threadId,
        workspace,
        items,
        ...(projectId !== undefined ? { projectId } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(typeof body.prompt === "string" ? { prompt: body.prompt } : {}),
        ...(discussionGroupId !== undefined ? { discussionGroupId } : {}),
      }).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse({ artifact: result.artifact, viewUrl: result.viewUrl }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action.startsWith("item/") && action.endsWith("/repair")) {
      const artifactId = asNonEmptyString(
        decodeURIComponent(action.slice("item/".length, action.length - "/repair".length)),
      );
      if (!artifactId) {
        return errorResponse("缺少产物 ID。", 400);
      }
      const orchestrator = Option.getOrUndefined(yield* Effect.serviceOption(OrchestratorV2));
      const target = yield* service.getArtifact(artifactId);
      const requestRepair =
        orchestrator !== undefined && target !== undefined
          ? (validation: {
              readonly artifactId: string;
              readonly artifactUrl: string;
              readonly checkErrors: string;
            }) => {
              const suffix = randomUUID();
              const prompt = [
                `Open Artifacts 作品 ${validation.artifactUrl} 自动校验未通过。`,
                validation.checkErrors.trim() !== "" ? `校验输出：${validation.checkErrors.trim()}` : "",
                "请通过 Artifact 工具修复该作品中的问题，并在完成后重新运行 check 校验。",
              ]
                .filter((line) => line !== "")
                .join("\n");
              void Effect.runPromise(
                orchestrator
                  .dispatch({
                    type: "message.dispatch",
                    commandId: CommandId.make(`artifact-repair:${validation.artifactId}:${suffix}`),
                    threadId: ThreadId.make(target.threadId),
                    messageId: MessageId.make(`artifact-repair-${suffix}`),
                    text: prompt,
                    attachments: [],
                    dispatchMode: { type: "queue_after_active" },
                    createdBy: "agent",
                    creationSource: "server",
                  })
                  .pipe(Effect.asVoid),
              ).catch(() => undefined);
            }
          : undefined;
      const repairResult = yield* triggerBoundedArtifactRepair(service, {
        artifactId,
        ...(requestRepair !== undefined ? { requestRepair } : {}),
      }).pipe(
        Effect.match({
          onSuccess: (value) => value,
          onFailure: () => null,
        }),
      );
      if (repairResult === null) {
        return errorResponse("产物修复请求失败。", 500);
      }
      if (repairResult.reason === "repair_limit_reached") {
        const report = parseArtifactValidationReport(repairResult.artifact?.validationSummary);
        return jsonResponse(
          {
            error: `已达到最大自动修复次数上限（${report?.maxRepairTurns ?? 1} 次）。`,
            code: "REPAIR_LIMIT_REACHED",
            artifact: repairResult.artifact,
            repairTriggered: false,
            reason: "repair_limit_reached",
          },
          409,
        );
      }
      if (repairResult.reason === "artifact_not_found") {
        return errorResponse("找不到指定的产物。", 404, { code: "ARTIFACTS_NOT_FOUND" });
      }
      return jsonResponse({
        ok: repairResult.ok,
        artifact: repairResult.artifact,
        repairTriggered: repairResult.repairTriggered,
        reason: repairResult.reason,
      });
    }

    if (action === "create-from-template") {
      const templateId = asNonEmptyString(body.templateId);
      if (templateId === undefined) {
        return errorResponse("缺少模板 ID。", 400, { code: "ARTIFACTS_TEMPLATE_INVALID" });
      }
      const rawType = asNonEmptyString(body.artifactType);
      if (rawType !== undefined && !isOpenArtifactType(rawType)) {
        return errorResponse("未知的产物类型。", 400, { code: "ARTIFACTS_INVALID_TYPE" });
      }
      const title = asNonEmptyString(body.title);
      const threadId = asNonEmptyString(body.threadId);
      const workspace = asNonEmptyString(body.workspace);
      const projectId = asNonEmptyString(body.projectId);
      const prompt = asNonEmptyString(body.prompt);
      return yield* createArtifactFromTemplate(phase3Service, {
        templateId,
        ...(rawType !== undefined ? { artifactType: rawType } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
      }).pipe(
        Effect.match({
          onSuccess: (result) =>
            jsonResponse({
              artifact: result.artifact,
              viewUrl: result.viewUrl,
              prompt: result.prompt,
            }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "export-dir") {
      const targetDir = asNonEmptyString(body.targetDir);
      if (targetDir === undefined) {
        return errorResponse("缺少导出目录。", 400, { code: "ARTIFACTS_INVALID_PATH" });
      }
      const artifactIds = Array.isArray(body.artifactIds)
        ? body.artifactIds.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
        : undefined;
      return yield* exportArtifactsToDirectory(phase3Service, {
        targetDir,
        ...(artifactIds !== undefined ? { artifactIds } : {}),
      }).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "import-dir") {
      const sourceDir = asNonEmptyString(body.sourceDir);
      if (sourceDir === undefined) {
        return errorResponse("缺少导入目录。", 400, { code: "ARTIFACTS_INVALID_PATH" });
      }
      const threadId = asNonEmptyString(body.threadId);
      const workspace = asNonEmptyString(body.workspace);
      const projectId = asNonEmptyString(body.projectId);
      return yield* importArtifactsFromDirectory(phase3Service, {
        sourceDir,
        ...(threadId !== undefined ? { threadId } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
      }).pipe(
        Effect.match({
          onSuccess: (result) => jsonResponse(result),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    if (action === "start-session") {
      const artifactId = asNonEmptyString(body.artifactId);
      const artifactUrl = asNonEmptyString(body.artifactUrl);
      const prompt = asNonEmptyString(body.prompt);
      const workspace = asNonEmptyString(body.workspace);
      const projectId = asNonEmptyString(body.projectId);
      const model = asNonEmptyString(body.model);
      const effort = asNonEmptyString(body.effort);
      if (artifactId === undefined && artifactUrl === undefined) {
        return errorResponse("缺少产物标识。", 400, { code: "ARTIFACTS_INVALID_URL" });
      }
      if (body.artifactUrl !== undefined && !isValidArtifactUrl(body.artifactUrl)) {
        return errorResponse("无效的产物链接：仅支持 open-artifacts://artifact/<id>。", 400, {
          code: "ARTIFACTS_INVALID_URL",
        });
      }
      if (workspace !== undefined && !isValidWorkspaceRootPath(workspace)) {
        return errorResponse("无效的 workspace 路径。", 400, {
          code: "ARTIFACTS_INVALID_WORKSPACE",
        });
      }
      const startReq: ArtifactStartSessionRequest = {
        ...(artifactId !== undefined ? { artifactId } : {}),
        ...(artifactUrl !== undefined ? { artifactUrl } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(workspace !== undefined ? { workspace } : {}),
        ...(projectId !== undefined ? { projectId } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
      };
      if (typeof phase3Service.startSessionForArtifact === "function") {
        return yield* phase3Service.startSessionForArtifact(startReq).pipe(
          Effect.match({
            onSuccess: (result) => jsonResponse(result),
            onFailure: serviceErrorResponse,
          }),
        );
      }
      const resolvedId =
        artifactId ??
        (artifactUrl !== undefined ? artifactUrl.slice("open-artifacts://artifact/".length) : "");
      const existing = yield* service.getArtifact(resolvedId);
      if (existing === undefined) {
        return errorResponse("找不到指定的产物。", 404, { code: "ARTIFACTS_NOT_FOUND" });
      }
      return jsonResponse({
        started: true,
        threadId: existing.threadId || null,
        workspace: workspace ?? (existing.workspaceRoot || null),
        artifactId: existing.artifactId,
        artifactUrl: existing.artifactUrl,
      } satisfies ArtifactStartSessionResponse);
    }

    if (action.startsWith("item/") && action.endsWith("/export")) {
      const artifactId = asNonEmptyString(
        decodeURIComponent(action.slice("item/".length, action.length - "/export".length)),
      );
      if (!artifactId) {
        return errorResponse("缺少产物 ID。", 400);
      }
      const format = asNonEmptyString(body.format);
      if (format === undefined) {
        return errorResponse("缺少导出格式。", 400);
      }
      return yield* service.exportArtifact(artifactId, format).pipe(
        Effect.match({
          onSuccess: (result) =>
            jsonResponse({
              ok: result.isError !== true,
              content: result.content,
              ...(result.structuredContent !== undefined
                ? { structuredContent: result.structuredContent }
                : {}),
            }),
          onFailure: serviceErrorResponse,
        }),
      );
    }

    return errorResponse("找不到产物操作。", 404);
  }

  return errorResponse("找不到产物操作。", 404);
});

export const route = Layer.unwrap(
  Effect.map(XtworkArtifacts, (service) =>
    Layer.mergeAll(
      HttpRouter.add("GET", "/api/xtwork/artifacts/*", serveArtifacts(service)),
      HttpRouter.add("POST", "/api/xtwork/artifacts/*", serveArtifacts(service)),
    ),
  ),
);
