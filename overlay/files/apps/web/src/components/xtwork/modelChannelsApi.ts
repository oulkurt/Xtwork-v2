import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import type {
  ChannelModelView,
  CompanyAuthStateView,
  ModelChannelsStateView,
} from "../settings/XtworkModelChannelsSettings";

export async function channelsApi<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const token = await readDesktopPrimaryBearerToken();
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const resp = await fetch(`/api/xtwork/channels/${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const payload = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    throw new Error(
      typeof payload.error === "string" ? payload.error : `请求失败 (HTTP ${resp.status})`,
      { cause: payload.code ?? resp.status },
    );
  }
  return payload as T;
}

export async function openExternalUrl(url: string): Promise<boolean> {
  const bridge = window.desktopBridge;
  if (bridge && typeof bridge.openExternal === "function") {
    return bridge.openExternal(url).catch(() => false);
  }
  window.open(url, "_blank", "noopener,noreferrer");
  return true;
}

export function revealDesktopWindow(): void {
  const bridge = window.desktopBridge;
  if (bridge && typeof bridge.revealWindow === "function") {
    void bridge.revealWindow();
  }
}

export function loadModelChannels(signal: AbortSignal) {
  return channelsApi<ModelChannelsStateView>("state", { signal });
}

export function startCompanyLogin() {
  return channelsApi<{ state: CompanyAuthStateView; authUrl: string }>("company/login", {
    method: "POST",
    body: {},
  });
}

export function cancelCompanyLogin(loginRevision?: number) {
  return channelsApi<{ companyAuth: CompanyAuthStateView }>("company/cancel", {
    method: "POST",
    body: { loginRevision },
  });
}

export function syncCompanyModels(signal?: AbortSignal) {
  return channelsApi<{ state: ModelChannelsStateView; models: ReadonlyArray<ChannelModelView> }>(
    "company/sync",
    { method: "POST", body: { selectDefault: false }, ...(signal ? { signal } : {}) },
  );
}
