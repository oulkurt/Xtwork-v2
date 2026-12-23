import * as desktopAuth from "../../environments/primary/desktopAuth";
import type {
  ChannelModelView,
  CompanyAccessSnapshotView,
  CompanyAuthStateView,
  ModelChannelsStateView,
} from "../settings/XtworkModelChannelsSettings";

async function fetchChannelsWithAuth(
  path: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  },
  token: string | null,
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`/api/xtwork/channels/${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  });
}

export async function channelsApi<T>(
  path: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<T> {
  const token = await desktopAuth.readDesktopPrimaryBearerToken();
  let resp = await fetchChannelsWithAuth(path, options, token);
  if (resp.status === 401 && typeof desktopAuth.refreshDesktopPrimaryBearerToken === "function") {
    const refreshedToken = await desktopAuth.refreshDesktopPrimaryBearerToken(token);
    if (refreshedToken) {
      resp = await fetchChannelsWithAuth(path, options, refreshedToken);
    }
  }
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

export function claimCompanyAccess(invitation: string, signal?: AbortSignal) {
  return channelsApi<{
    readonly accepted: boolean;
    readonly companyAccess: CompanyAccessSnapshotView;
    readonly state: ModelChannelsStateView;
  }>("company/claim", {
    method: "POST",
    body: { invitation },
    ...(signal ? { signal } : {}),
  });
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

export interface SyncCompanyModelsResponse {
  readonly ok?: boolean;
  readonly syncError?: string;
  readonly state: ModelChannelsStateView;
  readonly models: ReadonlyArray<ChannelModelView>;
}

export function resolveCompanySyncOutcome(result: SyncCompanyModelsResponse): {
  readonly ok: boolean;
  readonly error: string | null;
} {
  const eligible = result.state.companyAccess?.eligible === true;
  const signedIn = result.state.companyAuth.phase === "signed-in";
  const explicitError =
    result.syncError?.trim() || result.state.companyAuth.error?.trim() || null;
  if (explicitError) {
    return { ok: false, error: explicitError };
  }
  if (result.ok === false || !eligible || !signedIn) {
    return { ok: false, error: "授权状态已失效，未能同步模型。" };
  }
  return { ok: true, error: null };
}

export function syncCompanyModels(signal?: AbortSignal) {
  return channelsApi<SyncCompanyModelsResponse>(
    "company/sync",
    { method: "POST", body: { selectDefault: false }, ...(signal ? { signal } : {}) },
  );
}
