// @effect-diagnostics nodeBuiltinImport:off
import { closeSync, readFileSync } from "node:fs";
import * as NodeOs from "node:os";
import type {
  PlanningNativeExternalItem,
  PlanningNativeSyncEntity,
  PlanningNativeSyncIdentifiers,
  PlanningNativeSyncItem,
  PlanningNativeSyncPermissionResult,
  PlanningNativeSyncStatus,
  PlanningNativeSyncTarget,
} from "./planningTypes.ts";

export interface PlanningNativeEventKitTransport {
  readonly isSupported: () => boolean;
  readonly command: <T>(
    action: string,
    entity: PlanningNativeSyncEntity,
    payload?: Record<string, unknown>,
  ) => Promise<T>;
  readonly openPrivacySettings: (entity: PlanningNativeSyncEntity) => Promise<boolean>;
}

export interface PlanningNativeSyncClient {
  readonly getStatus: () => Promise<PlanningNativeSyncStatus>;
  readonly requestAccess: (
    entity: PlanningNativeSyncEntity,
  ) => Promise<PlanningNativeSyncPermissionResult>;
  readonly openPrivacySettings: (entity: PlanningNativeSyncEntity) => Promise<boolean>;
  readonly listWritableTargets: (
    entity: PlanningNativeSyncEntity,
  ) => Promise<ReadonlyArray<PlanningNativeSyncTarget>>;
  readonly listTargets: (
    entity: PlanningNativeSyncEntity,
  ) => Promise<ReadonlyArray<PlanningNativeSyncTarget>>;
  readonly listItems: (
    entity: PlanningNativeSyncEntity,
    targetId: string,
    range?: { readonly from: number; readonly to: number },
  ) => Promise<ReadonlyArray<PlanningNativeExternalItem>>;
  readonly listItemsByIdentifier: (
    entity: PlanningNativeSyncEntity,
    targetId: string,
    calendarItemIdentifiers: ReadonlyArray<string>,
  ) => Promise<ReadonlyArray<PlanningNativeExternalItem>>;
  readonly upsert: (
    entity: PlanningNativeSyncEntity,
    item: PlanningNativeSyncItem,
  ) => Promise<PlanningNativeSyncIdentifiers>;
  readonly remove: (
    entity: PlanningNativeSyncEntity,
    item: Pick<PlanningNativeSyncItem, "targetId" | "identity" | "calendarItemIdentifier"> & {
      readonly startAt?: number | undefined;
    },
  ) => Promise<void>;
}

const REQUEST_ACCESS_TIMEOUT_MS = 12_000;

function isDarwin13_5OrNewer(): boolean {
  if (process.platform !== "darwin") return false;
  const parts = NodeOs.release().split(".");
  const darwinMajor = Number.parseInt(parts[0] ?? "", 10);
  const darwinMinor = Number.parseInt(parts[1] ?? "0", 10);
  if (!Number.isFinite(darwinMajor)) return false;
  return darwinMajor > 22 || (darwinMajor === 22 && Number.isFinite(darwinMinor) && darwinMinor >= 6);
}

function unsupportedPermission(
  entity: PlanningNativeSyncEntity,
): PlanningNativeSyncPermissionResult {
  return { entity, status: "unsupported" };
}

async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), milliseconds);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

let cachedShellEventKitBootstrap: { url: string; token: string } | null | undefined;

function consumeShellEventKitBootstrap(): { url: string; token: string } | null {
  if (cachedShellEventKitBootstrap !== undefined) {
    return cachedShellEventKitBootstrap;
  }
  let url = "";
  let token = "";
  const rawFd = process.env.XTWORK_SHELL_EVENTKIT_FD;
  delete process.env.XTWORK_SHELL_EVENTKIT_FD;
  if (rawFd) {
    const fd = Number.parseInt(rawFd.trim(), 10);
    if (Number.isInteger(fd) && fd >= 3) {
      try {
        const text = readFileSync(fd, "utf-8");
        const parsed = JSON.parse(text) as { url?: unknown; token?: unknown };
        if (typeof parsed.url === "string") url = parsed.url.trim();
        if (typeof parsed.token === "string") token = parsed.token.trim();
      } catch {}
      try {
        closeSync(fd);
      } catch {}
    }
  }
  const envUrl = process.env.XTWORK_SHELL_EVENTKIT_URL;
  const envToken = process.env.XTWORK_SHELL_EVENTKIT_TOKEN;
  delete process.env.XTWORK_SHELL_EVENTKIT_URL;
  delete process.env.XTWORK_SHELL_EVENTKIT_TOKEN;
  if (!url && typeof envUrl === "string") url = envUrl.trim();
  if (!token && typeof envToken === "string") token = envToken.trim();
  cachedShellEventKitBootstrap = url && token ? { url, token } : null;
  return cachedShellEventKitBootstrap;
}

consumeShellEventKitBootstrap();

export function createHttpEventKitTransport(options?: {
  readonly url?: string;
  readonly token?: string;
  readonly fetchImpl?: typeof fetch;
}): PlanningNativeEventKitTransport {
  const resolveBootstrap = () => {
    const envUrl = process.env.XTWORK_SHELL_EVENTKIT_URL;
    const envToken = process.env.XTWORK_SHELL_EVENTKIT_TOKEN;
    if (envUrl || envToken) {
      delete process.env.XTWORK_SHELL_EVENTKIT_URL;
      delete process.env.XTWORK_SHELL_EVENTKIT_TOKEN;
      if (envUrl?.trim() && envToken?.trim()) {
        cachedShellEventKitBootstrap = { url: envUrl.trim(), token: envToken.trim() };
      }
    }
    return consumeShellEventKitBootstrap();
  };
  const resolveUrl = () => (options?.url ?? resolveBootstrap()?.url ?? "").trim();
  const resolveToken = () => (options?.token ?? resolveBootstrap()?.token ?? "").trim();
  const fetchFn = options?.fetchImpl ?? fetch;

  const isSupported = () => {
    if (!isDarwin13_5OrNewer()) return false;
    return resolveUrl().length > 0 && resolveToken().length > 0;
  };

  const postJson = async <T>(path: string, body: Record<string, unknown>): Promise<T> => {
    const baseUrl = resolveUrl().replace(/\/+$/, "");
    const token = resolveToken();
    if (!baseUrl || !token) {
      throw new Error("macOS EventKit 桥接未连接");
    }
    const response = await fetchFn(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: Record<string, unknown> = {};
    if (text.trim().length > 0) {
      parsed = JSON.parse(text) as Record<string, unknown>;
    }
    if (!response.ok || parsed.ok === false) {
      const errorMessage =
        typeof parsed.error === "string" && parsed.error.trim().length > 0
          ? parsed.error
          : `EventKit 桥接请求失败 (${response.status})`;
      throw new Error(errorMessage);
    }
    return (parsed.result ?? parsed) as T;
  };

  return {
    isSupported,
    command: async <T>(
      action: string,
      entity: PlanningNativeSyncEntity,
      payload?: Record<string, unknown>,
    ): Promise<T> => {
      return await postJson<T>("/eventkit/command", {
        action,
        entity,
        payload: payload ?? {},
      });
    },
    openPrivacySettings: async (entity: PlanningNativeSyncEntity): Promise<boolean> => {
      if (!isSupported()) return false;
      const result = await postJson<{ opened?: boolean }>("/eventkit/open-privacy-settings", {
        entity,
      });
      return result.opened === true;
    },
  };
}

export function createPlanningNativeSyncClient(
  transport: PlanningNativeEventKitTransport = createHttpEventKitTransport(),
): PlanningNativeSyncClient {
  const getPermission = async (
    entity: PlanningNativeSyncEntity,
  ): Promise<PlanningNativeSyncPermissionResult> => {
    if (!transport.isSupported()) return unsupportedPermission(entity);
    try {
      return await transport.command<PlanningNativeSyncPermissionResult>(
        "authorizationStatus",
        entity,
      );
    } catch (error) {
      return {
        entity,
        status: "unavailable",
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  return {
    getStatus: async () => {
      if (!transport.isSupported()) {
        return {
          supported: false,
          calendar: unsupportedPermission("calendar"),
          reminder: unsupportedPermission("reminder"),
        };
      }
      const [calendar, reminder] = await Promise.all([
        getPermission("calendar"),
        getPermission("reminder"),
      ]);
      return { supported: true, calendar, reminder };
    },
    requestAccess: async (entity) => {
      if (!transport.isSupported()) return unsupportedPermission(entity);
      try {
        return await withTimeout(
          transport.command<PlanningNativeSyncPermissionResult>("requestAccess", entity),
          REQUEST_ACCESS_TIMEOUT_MS,
          "系统授权请求未响应。请在系统设置中手动授予完整访问权限。",
        );
      } catch (error) {
        return {
          entity,
          status: "unavailable",
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
    openPrivacySettings: async (entity) => {
      if (!transport.isSupported()) return false;
      try {
        return await transport.openPrivacySettings(entity);
      } catch {
        return false;
      }
    },
    listWritableTargets: async (entity) => {
      if (!transport.isSupported()) return [];
      const permission = await getPermission(entity);
      if (permission.status !== "full-access") return [];
      try {
        return await transport.command<ReadonlyArray<PlanningNativeSyncTarget>>(
          "listWritableTargets",
          entity,
        );
      } catch {
        return [];
      }
    },
    listTargets: async (entity) => {
      if (!transport.isSupported()) return [];
      const permission = await getPermission(entity);
      if (permission.status !== "full-access") return [];
      try {
        return await transport.command<ReadonlyArray<PlanningNativeSyncTarget>>(
          "listTargets",
          entity,
        );
      } catch {
        return [];
      }
    },
    listItems: async (entity, targetId, range) => {
      if (!transport.isSupported()) {
        throw new Error("macOS 13.5 或更高版本才支持系统日历与提醒事项同步");
      }
      const permission = await getPermission(entity);
      if (permission.status !== "full-access") {
        throw new Error(`系统${entity === "calendar" ? "日历" : "提醒事项"}权限不可用: ${permission.status}`);
      }
      return await transport.command<ReadonlyArray<PlanningNativeExternalItem>>(
        "listItems",
        entity,
        {
          targetId,
          ...(range ? { from: range.from, to: range.to } : {}),
        },
      );
    },
    listItemsByIdentifier: async (entity, targetId, calendarItemIdentifiers) => {
      if (calendarItemIdentifiers.length === 0) return [];
      if (!transport.isSupported()) {
        throw new Error("macOS 13.5 或更高版本才支持系统日历与提醒事项同步");
      }
      const permission = await getPermission(entity);
      if (permission.status !== "full-access") {
        throw new Error(`系统${entity === "calendar" ? "日历" : "提醒事项"}权限不可用: ${permission.status}`);
      }
      return await transport.command<ReadonlyArray<PlanningNativeExternalItem>>(
        "listItems",
        entity,
        {
          targetId,
          calendarItemIdentifiers,
        },
      );
    },
    upsert: async (entity, item) => {
      if (!transport.isSupported()) {
        throw new Error("macOS 13.5 或更高版本才支持系统日历与提醒事项同步");
      }
      return await transport.command<PlanningNativeSyncIdentifiers>(
        "upsert",
        entity,
        item as unknown as Record<string, unknown>,
      );
    },
    remove: async (entity, item) => {
      if (!transport.isSupported()) return;
      await transport.command<Record<string, never>>(
        "remove",
        entity,
        item as unknown as Record<string, unknown>,
      );
    },
  };
}
