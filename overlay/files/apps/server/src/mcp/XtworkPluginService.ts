import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { EnvironmentAuth, parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { ServerConfig } from "../config.ts";
import { requestUrl } from "../requestUrl.ts";
import { XtworkModelChannels } from "../xtwork/modelChannelsRoutes.ts";
import { createPluginBroker } from "../xtwork/pluginBroker.ts";
import { getFirstPartyToolDetails } from "../xtwork/planningVaultMcp.ts";
import { makePlanningVaultRoutes } from "../xtwork/planningVaultRoutes.ts";
import {
  createPlanningVaultRuntime,
  type PlanningVaultRuntime,
} from "../xtwork/planningVaultRuntime.ts";
import { XtworkPluginApprovals } from "./XtworkPluginApprovals.ts";
import {
  isRecord,
  PluginHostRpcError,
  pluginHostOptions,
  XtworkPluginHost,
} from "./XtworkPluginHost.ts";

class PluginHostRequestError extends Schema.TaggedError<
  PluginHostRequestError,
  { readonly brand: unique symbol }
>()("PluginHostRequestError", { cause: Schema.Defect(), message: Schema.String }) {}

export const pluginHostError = (cause: unknown) =>
  new PluginHostRequestError({
    cause,
    message: cause instanceof Error ? cause.message : "The plugin host request failed.",
  });

export interface XtworkPluginEvent {
  readonly event:
    | "plugin.notify"
    | "plugin.viewsNotify"
    | "plugin.snapshotChanged"
    | "plugin.approvalChanged"
    | "planning.changed"
    | "planning.reminderDue"
    | "vault.changed";
  readonly data: unknown;
}

export class XtworkPluginEvents {
  private readonly listeners = new Set<(event: XtworkPluginEvent) => void>();

  emit(event: XtworkPluginEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {}
    }
  }

  subscribe(listener: (event: XtworkPluginEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export interface XtworkPluginsValue {
  readonly host: XtworkPluginHost | undefined;
  readonly approvals: XtworkPluginApprovals;
  readonly events: XtworkPluginEvents;
  readonly planningVault?: PlanningVaultRuntime | undefined;
  readonly syncTools: () => Effect.Effect<void>;
}

const syncHandlers = new WeakMap<XtworkPluginsValue, () => Effect.Effect<void>>();

export const registerPluginToolSync = (
  service: XtworkPluginsValue,
  handler: () => Effect.Effect<void>,
): void => {
  syncHandlers.set(service, handler);
};

export const makeXtworkPlugins = (options?: {
  readonly host?: XtworkPluginHost | undefined;
  readonly approvals?: XtworkPluginApprovals | undefined;
  readonly events?: XtworkPluginEvents | undefined;
  readonly planningVault?: PlanningVaultRuntime | undefined;
  readonly syncTools?: (() => Effect.Effect<void>) | undefined;
}): XtworkPluginsValue => {
  const approvals = options?.approvals ?? new XtworkPluginApprovals();
  const events = options?.events ?? new XtworkPluginEvents();
  const service: XtworkPluginsValue = {
    host: options?.host,
    approvals,
    events,
    planningVault: options?.planningVault,
    syncTools: () => {
      if (options?.syncTools !== undefined) return options.syncTools();
      const handler = syncHandlers.get(service);
      return handler !== undefined ? handler() : Effect.void;
    },
  };
  return service;
};

export class XtworkPlugins extends Context.Service<XtworkPlugins, XtworkPluginsValue>()(
  "t3/mcp/XtworkPluginService/XtworkPlugins",
) {}

const syncPlanningVaultEnabledFromSnapshots = (
  planningVault: PlanningVaultRuntime | undefined,
  payload: unknown,
) => {
  if (planningVault === undefined || !isRecord(payload) || !Array.isArray(payload.plugins)) return;
  let calendarEnabled: boolean | undefined;
  let obsidianEnabled: boolean | undefined;
  for (const snapshot of payload.plugins) {
    if (!isRecord(snapshot) || typeof snapshot.pluginId !== "string") continue;
    if (snapshot.pluginId === "calendar" && typeof snapshot.enabled === "boolean") {
      calendarEnabled = snapshot.enabled;
    } else if (snapshot.pluginId === "obsidian" && typeof snapshot.enabled === "boolean") {
      obsidianEnabled = snapshot.enabled;
    }
  }
  if (calendarEnabled !== undefined || obsidianEnabled !== undefined) {
    planningVault.setEnabledState({ calendarEnabled, obsidianEnabled });
  }
};

const wirePluginHostEvents = (
  host: XtworkPluginHost | undefined,
  approvals: XtworkPluginApprovals,
  events: XtworkPluginEvents,
  syncTools: () => Effect.Effect<void>,
  planningVault?: PlanningVaultRuntime,
) => {
  const unsubApprovals = approvals.onChange(() => {
    events.emit({
      event: "plugin.approvalChanged",
      data: { approvals: approvals.list() },
    });
  });
  const unsubHost =
    host === undefined
      ? () => undefined
      : host.onEvent((event, payload) => {
          if (event === "server.notify") {
            events.emit({ event: "plugin.notify", data: payload });
          } else if (event === "server.viewsNotify") {
            events.emit({ event: "plugin.viewsNotify", data: payload });
          } else if (event === "server.snapshotChanged") {
            syncPlanningVaultEnabledFromSnapshots(planningVault, payload);
            events.emit({ event: "plugin.snapshotChanged", data: payload });
            void Effect.runPromise(syncTools().pipe(Effect.ignore));
          }
        });
  return () => {
    unsubHost();
    unsubApprovals();
  };
};

export const layer = Layer.effect(
  XtworkPlugins,
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    const approvals = new XtworkPluginApprovals();
    const events = new XtworkPluginEvents();
    const planningVault = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createPlanningVaultRuntime({
          stateDir: config.stateDir,
          events,
          calendarEnabled: false,
          obsidianEnabled: false,
        }),
      ),
      (instance) => Effect.sync(() => instance.close()),
    );
    const options = yield* Effect.try({
      try: () => pluginHostOptions(config.stateDir),
      catch: pluginHostError,
    }).pipe(
      Effect.catch((error) => Effect.logWarning("Invalid Xtwork plugin host configuration", error)),
    );
    if (options === undefined) {
      planningVault.setEnabledState({ calendarEnabled: true, obsidianEnabled: true });
      planningVault.start();
      const service = makeXtworkPlugins({ approvals, events, planningVault });
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          wirePluginHostEvents(undefined, approvals, events, service.syncTools, planningVault),
        ),
        (dispose) => Effect.sync(dispose),
      );
      return service;
    }
    const { manager } = yield* XtworkModelChannels;
    const host = yield* Effect.acquireRelease(
      Effect.sync(() => new XtworkPluginHost({ ...options, broker: createPluginBroker(manager) })),
      (instance) => Effect.promise(() => instance.close()),
    );
    const service = makeXtworkPlugins({ host, approvals, events, planningVault });
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        wirePluginHostEvents(host, approvals, events, service.syncTools, planningVault),
      ),
      (dispose) => Effect.sync(dispose),
    );
    yield* Effect.tryPromise({
      try: (signal) => host.listPlugins(signal),
      catch: pluginHostError,
    }).pipe(
      Effect.tap((snapshots) =>
        Effect.sync(() => {
          syncPlanningVaultEnabledFromSnapshots(planningVault, { plugins: snapshots });
          const obs = snapshots.find((item) => item.pluginId === "obsidian");
          if (obs?.folderPath && !planningVault.vaultService.getConfig()) {
            try {
              planningVault.vaultService.configureVault(obs.folderPath);
            } catch {}
          }
          planningVault.start();
        }),
      ),
      Effect.catch(() =>
        Effect.sync(() => {
          planningVault.start();
        }),
      ),
    );
    return service;
  }),
);

const routePath = "/api/xtwork/todo";
const response = (payload: unknown, status = 200) =>
  HttpServerResponse.jsonUnsafe(payload, { status, headers: { "cache-control": "no-store" } });
const errorResponse = (
  message: string,
  status: number,
  extra?: { readonly code?: string | undefined; readonly details?: unknown },
) =>
  response(
    {
      error: message,
      ...(extra?.code !== undefined ? { code: extra.code } : {}),
      ...(extra?.details !== undefined ? { details: extra.details } : {}),
    },
    status,
  );
const filters = ["all", "today", "week", "done", "overdue"];
const decodeJson = Schema.decodeUnknownEffect(Schema.Json);
const decodeJsonString = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json));
const writeMethods = ["POST", "PATCH", "PUT", "DELETE"];
const MAX_CONTEXT_ITEM_CHARS = 8000;
const VIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const HEARTBEAT_INTERVAL = Duration.seconds(25);

const findRpcError = (error: unknown): PluginHostRpcError | undefined => {
  if (error instanceof PluginHostRpcError) return error;
  if (isRecord(error) && error.cause instanceof PluginHostRpcError) return error.cause;
  return undefined;
};

const statusForRpcCode = (code: string | undefined): number => {
  switch (code) {
    case "plugin_not_found":
      return 404;
    case "plugin_not_enabled":
    case "capabilities_changed":
    case "folder_not_selected":
      return 409;
    case "capability_denied":
      return 403;
    case "quota_exceeded":
      return 429;
    case "plugin_timeout":
      return 504;
    default:
      return 400;
  }
};

const pluginFailureResponse = (error: unknown) => {
  const rpcError = findRpcError(error);
  if (rpcError !== undefined) {
    return errorResponse(rpcError.message, statusForRpcCode(rpcError.code), {
      code: rpcError.code,
      details: rpcError.details,
    });
  }
  const message = error instanceof Error ? error.message : "The plugin host request failed.";
  return errorResponse(message, 400);
};

const authorizeRequest = Effect.fn("XtworkPlugins.authorize")(function* (writing: boolean) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) {
    return { ok: false as const, response: errorResponse("Sign in to access plugins.", 401) };
  }
  const auth = yield* EnvironmentAuth;
  const bearerRequest = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerRequest).pipe(Effect.option);
  if (Option.isNone(session)) {
    return { ok: false as const, response: errorResponse("Sign in to access plugins.", 401) };
  }
  if (
    !session.value.scopes.includes(
      writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
    ) ||
    (writing && session.value.subject !== "desktop-bootstrap")
  ) {
    return {
      ok: false as const,
      response: errorResponse("This session does not have permission to access plugins.", 403),
    };
  }
  return { ok: true as const, request, session: session.value };
});

const readJsonObject = Effect.fn("XtworkPlugins.readJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 64,
) {
  const decoded = yield* request.json.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.flatMap(decodeJson),
    Effect.option,
  );
  if (Option.isNone(decoded) || !isRecord(decoded.value)) {
    return Option.none<Record<string, unknown>>();
  }
  return Option.some(decoded.value);
});

const readOptionalJsonObject = Effect.fn("XtworkPlugins.readOptionalJsonObject")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maxKiB = 64,
) {
  const raw = yield* request.text.pipe(
    Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(maxKiB)),
    Effect.option,
  );
  if (Option.isNone(raw)) return Option.none<Record<string, unknown>>();
  const trimmed = raw.value.trim();
  if (trimmed.length === 0) return Option.some<Record<string, unknown>>({});
  const parsed = yield* decodeJsonString(trimmed).pipe(Effect.option);
  if (Option.isNone(parsed) || !isRecord(parsed.value)) {
    return Option.none<Record<string, unknown>>();
  }
  return Option.some<Record<string, unknown>>(parsed.value);
});

const capContextPayload = (
  kind: string,
  payload: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const next: Record<string, unknown> = { ...payload };
  if (kind === "obsidian-note") {
    next.untrustedReference = true;
  }
  let truncated = next.truncated === true;
  let currentText = typeof next.text === "string" ? next.text : undefined;
  if (currentText !== undefined) {
    const chars = Array.from(currentText);
    if (chars.length > MAX_CONTEXT_ITEM_CHARS) {
      currentText = chars.slice(0, MAX_CONTEXT_ITEM_CHARS).join("");
      next.text = currentText;
      truncated = true;
    }
  }
  if (truncated) {
    next.truncated = true;
  }
  let serialized = JSON.stringify(next);
  if (serialized.length > MAX_CONTEXT_ITEM_CHARS && currentText !== undefined) {
    next.truncated = true;
    serialized = JSON.stringify(next);
    const excess = serialized.length - MAX_CONTEXT_ITEM_CHARS;
    const textChars: ReadonlyArray<string> = Array.from(currentText);
    const keep = Math.max(0, textChars.length - excess - 32);
    let boundedText: string = textChars.slice(0, keep).join("");
    next.text = boundedText;
    serialized = JSON.stringify(next);
    while (serialized.length > MAX_CONTEXT_ITEM_CHARS && boundedText.length > 0) {
      const chars: ReadonlyArray<string> = Array.from(boundedText);
      boundedText = chars.slice(0, Math.max(0, chars.length - 64)).join("");
      next.text = boundedText;
      serialized = JSON.stringify(next);
    }
  }
  return next;
};

const serveTodo = Effect.fn("XtworkPlugins.serveTodo")(function* (
  host: XtworkPluginHost | undefined,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (parseBearerToken(request) === null) return errorResponse("Sign in to view your todos.", 401);
  const auth = yield* EnvironmentAuth;
  const bearerRequest = request.modify({ headers: Headers.remove(request.headers, "cookie") });
  const session = yield* auth.authenticateHttpRequest(bearerRequest).pipe(Effect.option);
  if (Option.isNone(session)) return errorResponse("Sign in to view your todos.", 401);
  const creating = request.method === "POST";
  const writing = writeMethods.includes(request.method);
  const listing = request.method === "GET";
  if (
    !session.value.scopes.includes(
      writing ? AuthOrchestrationOperateScope : AuthOrchestrationReadScope,
    ) ||
    (writing && session.value.subject !== "desktop-bootstrap")
  ) {
    return errorResponse("This session does not have permission to access todos.", 403);
  }
  if (host === undefined) return errorResponse("The todo plugin is unavailable.", 503);
  const url = requestUrl(request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const filter = url.value.searchParams.get("filter") ?? "all";
  const query = url.value.searchParams.get("query");
  const fullNotes = url.value.searchParams.get("fullNotes") === "true";
  if (listing && !filters.includes(filter)) return errorResponse("Invalid todo filter.", 400);
  const offset = Number(url.value.searchParams.get("offset") ?? 0);
  if (listing && (!Number.isInteger(offset) || offset < 0 || offset > 1000)) {
    return errorResponse("Invalid todo offset.", 400);
  }
  const input = listing
    ? Option.some({
        filter,
        offset,
        ...(fullNotes ? { fullNotes: true } : {}),
        ...(query === null ? {} : { query, limit: 8 }),
      })
    : yield* request.json.pipe(
        Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.kibibytes(16)),
        Effect.flatMap(decodeJson),
        Effect.option,
      );
  if (Option.isNone(input)) return errorResponse("Expected a JSON todo.", 400);
  const operation = input.value;
  const operationObject =
    typeof operation === "object" && operation !== null && !Array.isArray(operation)
      ? (operation as Readonly<Record<string, Schema.Json>>)
      : undefined;
  if (
    request.method === "PATCH" &&
    operationObject?.action !== undefined &&
    operationObject.action !== "update" &&
    operationObject.action !== "complete"
  ) {
    return errorResponse("Invalid todo action.", 400);
  }
  const name = creating
    ? "todo__create"
    : listing
      ? "todo__list"
      : request.method === "PATCH"
        ? operationObject?.action === "complete"
          ? "todo__complete"
          : "todo__update"
        : "todo__delete";
  const callInput =
    request.method === "PATCH" && operationObject?.action !== undefined
      ? Object.fromEntries(Object.entries(operationObject).filter(([key]) => key !== "action"))
      : operation;
  return yield* Effect.tryPromise({
    try: (signal) => host.callView(name, callInput, signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: (error) => errorResponse(error.message, 400),
      onSuccess: (value) => response(value, creating ? 201 : 200),
    }),
  );
});

const listPluginsHandler = Effect.fn("XtworkPlugins.listPlugins")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) => host.listPlugins(signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (items) => {
        if (plugins.planningVault === undefined) {
          return response({ plugins: items }, 200);
        }
        const vaultRoot = plugins.planningVault.vaultService.getConfig()?.rootPath;
        const enriched = items.map((item) => {
          if (item.pluginId === "calendar") {
            const toolDetails = getFirstPartyToolDetails("calendar");
            return {
              ...item,
              tools: toolDetails.map((detail) => detail.name),
              toolDetails,
            };
          }
          if (item.pluginId === "obsidian") {
            const toolDetails = getFirstPartyToolDetails("obsidian");
            return {
              ...item,
              folderPath: vaultRoot ?? item.folderPath,
              tools: toolDetails.map((detail) => detail.name),
              toolDetails,
            };
          }
          return item;
        });
        return response({ plugins: enriched }, 200);
      },
    }),
  );
});

const enablePluginHandler = Effect.fn("XtworkPlugins.enablePlugin")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  if (!pluginId) return errorResponse("Plugin id is required.", 400);
  const body = yield* readJsonObject(authResult.request);
  if (Option.isNone(body) || typeof body.value.enabled !== "boolean") {
    return errorResponse("Expected a JSON body with boolean enabled.", 400);
  }
  const approveCapabilities = body.value.approveCapabilities === true;
  const enabled = body.value.enabled;
  const permissionKey = typeof body.value.permissionKey === "string" ? body.value.permissionKey : undefined;
  const host = plugins.host;
  const result = yield* Effect.tryPromise({
    try: (signal) => host.setPluginEnabled(pluginId, enabled, approveCapabilities, signal, permissionKey),
    catch: pluginHostError,
  }).pipe(Effect.result);
  if (result._tag === "Failure") return pluginFailureResponse(result.failure);
  if (plugins.planningVault !== undefined) {
    if (pluginId === "calendar") {
      plugins.planningVault.setEnabledState({ calendarEnabled: enabled });
    } else if (pluginId === "obsidian") {
      plugins.planningVault.setEnabledState({ obsidianEnabled: enabled });
    }
  }
  yield* plugins.syncTools().pipe(Effect.ignore);
  return response({ plugin: result.success }, 200);
});

const setFolderHandler = Effect.fn("XtworkPlugins.setFolder")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  if (!pluginId) return errorResponse("Plugin id is required.", 400);
  const body = yield* readJsonObject(authResult.request);
  if (Option.isNone(body) || typeof body.value.folderPath !== "string") {
    return errorResponse("Expected a JSON body with string folderPath.", 400);
  }
  const folderPath = body.value.folderPath;
  if (plugins.planningVault !== undefined && pluginId === "obsidian") {
    if (folderPath.trim()) {
      const { vaultService } = plugins.planningVault;
      const configured = yield* Effect.try({
        try: () => vaultService.configureVault(folderPath),
        catch: (error) => error instanceof Error ? error.message : "无法配置 Vault 目录",
      }).pipe(Effect.result);
      if (configured._tag === "Failure") return errorResponse(configured.failure, 400);
    } else {
      plugins.planningVault.vaultService.disconnectVault();
    }
  }
  const host = plugins.host;
  const result = yield* Effect.tryPromise({
    try: (signal) => host.setPluginFolder(pluginId, folderPath, signal),
    catch: pluginHostError,
  }).pipe(Effect.result);
  if (result._tag === "Failure") return pluginFailureResponse(result.failure);
  yield* plugins.syncTools().pipe(Effect.ignore);
  return response({ plugin: result.success }, 200);
});

const reloadPluginHandler = Effect.fn("XtworkPlugins.reloadPlugin")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  if (!pluginId) return errorResponse("Plugin id is required.", 400);
  const host = plugins.host;
  const result = yield* Effect.tryPromise({
    try: (signal) => host.reloadPlugin(pluginId, signal),
    catch: pluginHostError,
  }).pipe(Effect.result);
  if (result._tag === "Failure") return pluginFailureResponse(result.failure);
  yield* plugins.syncTools().pipe(Effect.ignore);
  return response({ plugin: result.success }, 200);
});

const installPluginHandler = Effect.fn("XtworkPlugins.installPlugin")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const body = yield* readJsonObject(authResult.request);
  if (
    Option.isNone(body) ||
    typeof body.value.sourceDir !== "string" ||
    body.value.sourceDir.trim().length === 0
  ) {
    return errorResponse("Expected a JSON body with non-empty sourceDir.", 400);
  }
  const sourceDir = body.value.sourceDir;
  const approveCapabilities = body.value.approveCapabilities === true;
  const host = plugins.host;
  const result = yield* Effect.tryPromise({
    try: (signal) => host.installPlugin(sourceDir, approveCapabilities, signal),
    catch: pluginHostError,
  }).pipe(Effect.result);
  if (result._tag === "Failure") return pluginFailureResponse(result.failure);
  yield* plugins.syncTools().pipe(Effect.ignore);
  return response({ plugin: result.success }, 201);
});

const uninstallPluginHandler = Effect.fn("XtworkPlugins.uninstallPlugin")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  if (!pluginId) return errorResponse("Plugin id is required.", 400);
  const url = requestUrl(authResult.request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const body = yield* readOptionalJsonObject(authResult.request, 16);
  if (Option.isNone(body)) return errorResponse("Expected a JSON object body.", 400);
  const deleteData =
    body.value.deleteData === true || url.value.searchParams.get("deleteData") === "true";
  const host = plugins.host;
  const result = yield* Effect.tryPromise({
    try: (signal) => host.uninstallPlugin(pluginId, deleteData, signal),
    catch: pluginHostError,
  }).pipe(Effect.result);
  if (result._tag === "Failure") return pluginFailureResponse(result.failure);
  yield* plugins.syncTools().pipe(Effect.ignore);
  return response(result.success, 200);
});

const viewCallHandler = Effect.fn("XtworkPlugins.viewCall")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  if (!pluginId) return errorResponse("Plugin id is required.", 400);
  const body = yield* readJsonObject(authResult.request, 256);
  if (
    Option.isNone(body) ||
    typeof body.value.method !== "string" ||
    body.value.method.trim().length === 0
  ) {
    return errorResponse("Expected a JSON body with method.", 400);
  }
  const method = body.value.method;
  const input = (body.value.input ?? {}) as Schema.Json;
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) => host.callView({ pluginId, method }, input, signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (value) => response(value, 200),
    }),
  );
});

const viewAssetHandler = Effect.fn("XtworkPlugins.viewAsset")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const params = yield* HttpRouter.params;
  const pluginId = params.id;
  const viewId = params.viewId;
  if (!pluginId || !viewId) return errorResponse("Plugin id and viewId are required.", 400);
  const url = requestUrl(authResult.request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const assetPath = url.value.searchParams.get("asset") ?? undefined;
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) => host.getViewAsset(pluginId, viewId, assetPath, signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (asset) => {
        const content = Buffer.from(asset.bodyBase64, "base64");
        const bytes = assetPath === undefined
          ? Buffer.concat([Buffer.from(`<!doctype html><meta http-equiv="Content-Security-Policy" content="${VIEW_CSP}">`), content])
          : content;
        return HttpServerResponse.uint8Array(bytes, {
          status: 200,
          contentType: asset.contentType || "text/html; charset=utf-8",
          headers: {
            "cache-control": "no-store",
            "content-security-policy": VIEW_CSP,
            "x-content-type-options": "nosniff",
          },
        });
      },
    }),
  );
});

const contextSearchHandler = Effect.fn("XtworkPlugins.contextSearch")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined && plugins.planningVault === undefined) {
    return errorResponse("The plugin host is unavailable.", 503);
  }
  const url = requestUrl(authResult.request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const query = url.value.searchParams.get("query") ?? "";
  const pluginId = url.value.searchParams.get("pluginId") ?? undefined;
  const kind = url.value.searchParams.get("kind") ?? undefined;
  const rawLimit = url.value.searchParams.get("limit");
  let limit: number | undefined;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      return errorResponse("Invalid context search limit.", 400);
    }
  }
  const firstPartyItems =
    plugins.planningVault !== undefined
      ? plugins.planningVault.searchContext({ pluginId, kind, query, limit })
      : [];
  if (
    plugins.planningVault !== undefined &&
    (pluginId === "calendar" || pluginId === "obsidian")
  ) {
    return response({ items: firstPartyItems }, 200);
  }
  if (plugins.host === undefined) {
    return response({ items: firstPartyItems }, 200);
  }
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) =>
      host.searchContext(
        {
          ...(pluginId !== undefined ? { pluginId } : {}),
          ...(kind !== undefined ? { kind } : {}),
          query,
          ...(limit !== undefined ? { limit } : {}),
        },
        signal,
      ),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (items) => {
        if (plugins.planningVault === undefined) {
          return response({ items }, 200);
        }
        const hostOnly = items.filter(
          (item) => item.pluginId !== "calendar" && item.pluginId !== "obsidian",
        );
        const merged = [...firstPartyItems, ...hostOnly];
        return response({ items: limit !== undefined ? merged.slice(0, limit) : merged }, 200);
      },
    }),
  );
});

const contextResolveHandler = Effect.fn("XtworkPlugins.contextResolve")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined && plugins.planningVault === undefined) {
    return errorResponse("The plugin host is unavailable.", 503);
  }
  const body = yield* readJsonObject(authResult.request, 32);
  if (
    Option.isNone(body) ||
    typeof body.value.pluginId !== "string" ||
    !body.value.pluginId ||
    typeof body.value.kind !== "string" ||
    !body.value.kind ||
    typeof body.value.id !== "string" ||
    !body.value.id
  ) {
    return errorResponse("Expected pluginId, kind, and id.", 400);
  }
  const pluginId = body.value.pluginId;
  const kind = body.value.kind;
  const id = body.value.id;
  if (
    plugins.planningVault !== undefined &&
    (pluginId === "calendar" || pluginId === "obsidian")
  ) {
    const resolved = plugins.planningVault.resolveContext({ pluginId, kind, id });
    if (!resolved) return errorResponse("未找到指定的日程或笔记上下文。", 404);
    return response(
      {
        ...resolved,
        payload: capContextPayload(resolved.kind || kind, resolved.payload),
      },
      200,
    );
  }
  if (plugins.host === undefined) {
    return errorResponse("The plugin host is unavailable.", 503);
  }
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) => host.resolveContext({ pluginId, kind, id }, signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (resolved) =>
        response(
          {
            ...resolved,
            payload: capContextPayload(
              resolved.kind || kind,
              isRecord(resolved.payload) ? resolved.payload : {},
            ),
          },
          200,
        ),
    }),
  );
});

const contextSuggestHandler = Effect.fn("XtworkPlugins.contextSuggest")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined && plugins.planningVault === undefined) {
    return errorResponse("The plugin host is unavailable.", 503);
  }
  const body = yield* readJsonObject(authResult.request, 32);
  if (Option.isNone(body) || typeof body.value.text !== "string") {
    return errorResponse("Expected a JSON body with string text.", 400);
  }
  const text = body.value.text;
  const pluginId =
    typeof body.value.pluginId === "string" && body.value.pluginId.length > 0
      ? body.value.pluginId
      : undefined;
  let limit: number | undefined;
  if (body.value.limit !== undefined) {
    if (
      typeof body.value.limit !== "number" ||
      !Number.isInteger(body.value.limit) ||
      body.value.limit < 1 ||
      body.value.limit > 50
    ) {
      return errorResponse("Invalid context suggest limit.", 400);
    }
    limit = body.value.limit;
  }
  const firstPartyItems =
    plugins.planningVault !== undefined
      ? plugins.planningVault.suggestContext({ pluginId, text, limit })
      : [];
  if (
    plugins.planningVault !== undefined &&
    (pluginId === "calendar" || pluginId === "obsidian")
  ) {
    return response(
      { items: limit !== undefined ? firstPartyItems.slice(0, limit) : firstPartyItems },
      200,
    );
  }
  if (plugins.host === undefined) {
    return response(
      { items: limit !== undefined ? firstPartyItems.slice(0, limit) : firstPartyItems },
      200,
    );
  }
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) =>
      host.suggestContext(
        {
          ...(pluginId !== undefined ? { pluginId } : {}),
          text,
        },
        signal,
      ),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (items) => {
        if (plugins.planningVault === undefined) {
          return response({ items: limit !== undefined ? items.slice(0, limit) : items }, 200);
        }
        const hostOnly = items.filter(
          (item) => item.pluginId !== "calendar" && item.pluginId !== "obsidian",
        );
        const merged = [...firstPartyItems, ...hostOnly];
        return response({ items: limit !== undefined ? merged.slice(0, limit) : merged }, 200);
      },
    }),
  );
});

const listApprovalsHandler = Effect.fn("XtworkPlugins.listApprovals")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  const url = requestUrl(authResult.request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const threadId = url.value.searchParams.get("threadId") ?? undefined;
  return response({ approvals: plugins.approvals.list(threadId) }, 200);
});

const decideApprovalHandler = Effect.fn("XtworkPlugins.decideApproval")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(true);
  if (!authResult.ok) return authResult.response;
  const params = yield* HttpRouter.params;
  const id = params.id;
  if (!id) return errorResponse("Approval id is required.", 400);
  const body = yield* readJsonObject(authResult.request, 16);
  if (Option.isNone(body) || typeof body.value.approved !== "boolean") {
    return errorResponse("Expected a JSON body with boolean approved.", 400);
  }
  const decided = plugins.approvals.decide(id, body.value.approved);
  if (!decided) return errorResponse("Approval request not found.", 404);
  return response({ decided: true }, 200);
});

const auditPluginsHandler = Effect.fn("XtworkPlugins.auditPlugins")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  if (plugins.host === undefined) return errorResponse("The plugin host is unavailable.", 503);
  const url = requestUrl(authResult.request);
  if (Option.isNone(url)) return errorResponse("Invalid request URL.", 400);
  const pluginId = url.value.searchParams.get("pluginId") ?? undefined;
  const rawLimit = url.value.searchParams.get("limit");
  let limit: number | undefined;
  if (rawLimit !== null) {
    limit = Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      return errorResponse("Invalid audit limit.", 400);
    }
  }
  const host = plugins.host;
  return yield* Effect.tryPromise({
    try: (signal) => host.auditPlugins(pluginId, limit, signal),
    catch: pluginHostError,
  }).pipe(
    Effect.match({
      onFailure: pluginFailureResponse,
      onSuccess: (records) => response({ records }, 200),
    }),
  );
});

const eventsStreamHandler = Effect.fn("XtworkPlugins.eventsStream")(function* (
  plugins: XtworkPluginsValue,
) {
  const authResult = yield* authorizeRequest(false);
  if (!authResult.ok) return authResult.response;
  const eventStream = Stream.callback<string>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const unsubscribe = plugins.events.subscribe((event) => {
            Queue.offerUnsafe(
              queue,
              `event: ${event.event}\ndata: ${JSON.stringify(event.data ?? {})}\n\n`,
            );
          });
          Queue.offerUnsafe(queue, ": connected\n\n");
          return unsubscribe;
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 256, strategy: "sliding" },
  );
  const heartbeat = Stream.tick(HEARTBEAT_INTERVAL).pipe(Stream.map(() => ": ping\n\n"));
  return HttpServerResponse.stream(
    eventStream.pipe(Stream.merge(heartbeat, { haltStrategy: "left" }), Stream.encodeText),
    {
      contentType: "text/event-stream",
      headers: {
        "cache-control": "no-store, no-transform",
        "x-accel-buffering": "no",
      },
    },
  );
});

export const route = Layer.unwrap(
  Effect.map(XtworkPlugins, (plugins) => {
    const baseRoutes = Layer.mergeAll(
      HttpRouter.add("GET", routePath, serveTodo(plugins.host)),
      HttpRouter.add("POST", routePath, serveTodo(plugins.host)),
      HttpRouter.add("PATCH", routePath, serveTodo(plugins.host)),
      HttpRouter.add("DELETE", routePath, serveTodo(plugins.host)),
      HttpRouter.add("GET", "/api/xtwork/plugins", listPluginsHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/install", installPluginHandler(plugins)),
      HttpRouter.add("GET", "/api/xtwork/plugins/context/search", contextSearchHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/context/resolve", contextResolveHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/context/suggest", contextSuggestHandler(plugins)),
      HttpRouter.add("GET", "/api/xtwork/plugins/approvals", listApprovalsHandler(plugins)),
      HttpRouter.add(
        "POST",
        "/api/xtwork/plugins/approvals/:id/decide",
        decideApprovalHandler(plugins),
      ),
      HttpRouter.add("GET", "/api/xtwork/plugins/audit", auditPluginsHandler(plugins)),
      HttpRouter.add("GET", "/api/xtwork/plugins/events", eventsStreamHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/:id/enable", enablePluginHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/:id/folder", setFolderHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/:id/reload", reloadPluginHandler(plugins)),
      HttpRouter.add("POST", "/api/xtwork/plugins/:id/view-call", viewCallHandler(plugins)),
      HttpRouter.add("GET", "/api/xtwork/plugins/:id/view/:viewId", viewAssetHandler(plugins)),
      HttpRouter.add("DELETE", "/api/xtwork/plugins/:id", uninstallPluginHandler(plugins)),
    );
    return plugins.planningVault !== undefined
      ? Layer.mergeAll(baseRoutes, makePlanningVaultRoutes(plugins.planningVault))
      : baseRoutes;
  }),
);
