import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";

export const vaultChangedEvent = "xtwork:vault-changed";
export const vaultQuoteToChatEvent = "xtwork:vault-quote-to-chat";

export interface VaultSummary {
  readonly vaultId: string;
  readonly displayName: string;
  readonly inboxPath: string;
  readonly allowAgentWrites: boolean;
  readonly configuredAt: number;
}

export interface VaultCandidate {
  readonly path: string;
  readonly displayName: string;
  readonly isObsidianVault: boolean;
  readonly isPromaManaged?: boolean;
}

export type VaultFileKind = "markdown" | "image";

export interface VaultFileEntry {
  readonly kind: "file";
  readonly relativePath: string;
  readonly name: string;
  readonly fileKind: VaultFileKind;
  readonly size: number;
  readonly modifiedAt: number;
}

export interface VaultFolderEntry {
  readonly kind: "folder";
  readonly relativePath: string;
  readonly name: string;
}

export type VaultTreeEntry = VaultFileEntry | VaultFolderEntry;

export interface VaultFocus {
  readonly kind: "file" | "folder";
  readonly relativePath: string;
  readonly sequence: number;
}

export interface VaultReadResult {
  readonly relativePath: string;
  readonly content: string;
  readonly sha256: string;
  readonly modifiedAt: number;
}

export type VaultWriteResult =
  | {
      readonly ok: true;
      readonly relativePath: string;
      readonly sha256: string;
      readonly modifiedAt: number;
    }
  | {
      readonly ok: false;
      readonly reason: "conflict";
      readonly currentSha256: string;
      readonly currentModifiedAt: number;
    };

export interface VaultSearchHit {
  readonly relativePath: string;
  readonly name: string;
  readonly lineNumber: number;
  readonly snippet: string;
  readonly modifiedAt: number;
}

export interface VaultImportImageResult {
  readonly relativePath: string;
  readonly name: string;
}

export interface ElectronVaultImportResult {
  readonly sourceDir: string;
  readonly summary: VaultSummary;
  readonly alreadyConfigured?: boolean;
}

export function dispatchVaultChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(vaultChangedEvent));
}

export function dispatchVaultQuoteToChat(payload: {
  readonly noteRelativePath: string;
  readonly text: string;
}): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(vaultQuoteToChatEvent, { detail: payload }));
}

async function requireToken(): Promise<string> {
  const token = await readDesktopPrimaryBearerToken();
  if (!token) {
    throw Object.assign(new Error("请先连接本机服务"), { status: 401 });
  }
  return token;
}

async function requestVaultJson<T>(
  url: string,
  options?: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal },
): Promise<T> {
  const token = await requireToken();
  const headers = new Headers({ Authorization: `Bearer ${token}` });
  if (options?.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }
  let response: Response;
  try {
    response = await fetch(url, {
      headers,
      ...(options?.method ? { method: options.method } : {}),
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw new Error(
      formatXtworkError(error, {
        fallback: "连接本机服务失败，请稍后重试。",
        draftPreserved: true,
      }),
    );
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {}
  if (
    response.status === 409 &&
    typeof payload === "object" &&
    payload !== null &&
    (payload as { reason?: unknown }).reason === "conflict"
  ) {
    return payload as T;
  }
  if (!response.ok) {
    const rec =
      typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : {};
    const rawMessage =
      typeof rec.error === "string" && rec.error.trim().length > 0
        ? rec.error.trim()
        : `HTTP ${response.status}`;
    const message = formatXtworkError(rawMessage, {
      fallback: formatXtworkError(`HTTP ${response.status}`, { draftPreserved: true }),
      draftPreserved: true,
    });
    throw Object.assign(new Error(message), { status: response.status });
  }
  return payload as T;
}

export async function getVaultConfig(): Promise<{
  readonly summary: VaultSummary | null;
  readonly configured: boolean;
}> {
  return await requestVaultJson("/api/xtwork/vault/config");
}

export async function updateVaultConfig(input: {
  readonly inboxPath?: string;
  readonly allowAgentWrites?: boolean;
}): Promise<VaultSummary> {
  const data = await requestVaultJson<{ readonly summary: VaultSummary }>(
    "/api/xtwork/vault/config",
    { method: "PATCH", body: input },
  );
  return data.summary;
}

export async function selectDefaultVault(): Promise<VaultSummary> {
  const data = await requestVaultJson<{ readonly summary: VaultSummary }>(
    "/api/xtwork/vault/select-default",
    { method: "POST", body: {} },
  );
  return data.summary;
}

export async function listVaultCandidates(): Promise<VaultCandidate[]> {
  const data = await requestVaultJson<{ readonly candidates: VaultCandidate[] }>(
    "/api/xtwork/vault/candidates",
  );
  return data.candidates ?? [];
}

export async function selectVaultFolder(input: {
  readonly rootPath: string;
  readonly inboxPath?: string;
  readonly allowAgentWrites?: boolean;
}): Promise<VaultSummary> {
  const data = await requestVaultJson<{ readonly summary: VaultSummary }>(
    "/api/xtwork/vault/select",
    { method: "POST", body: input },
  );
  return data.summary;
}

export async function authorizeVaultCandidate(input: {
  readonly rootPath: string;
  readonly inboxPath?: string;
  readonly allowAgentWrites?: boolean;
}): Promise<VaultSummary> {
  const data = await requestVaultJson<{ readonly summary: VaultSummary }>(
    "/api/xtwork/vault/authorize-candidate",
    { method: "POST", body: input },
  );
  return data.summary;
}

export async function listVaultFiles(): Promise<VaultTreeEntry[]> {
  const data = await requestVaultJson<{ readonly entries: VaultTreeEntry[] }>(
    "/api/xtwork/vault/files",
  );
  return data.entries ?? [];
}

export async function searchVaultNotes(query: string, limit = 30): Promise<VaultSearchHit[]> {
  const data = await requestVaultJson<{ readonly hits: VaultSearchHit[] }>(
    `/api/xtwork/vault/search?query=${encodeURIComponent(query)}&limit=${limit}`,
  );
  return data.hits ?? [];
}

export async function readVaultFile(relativePath: string): Promise<VaultReadResult> {
  return await requestVaultJson<VaultReadResult>(
    `/api/xtwork/vault/file?path=${encodeURIComponent(relativePath)}`,
  );
}

export async function writeVaultFile(input: {
  readonly relativePath: string;
  readonly content: string;
  readonly expectedSha256?: string;
  readonly createOnly?: boolean;
}): Promise<VaultWriteResult> {
  return await requestVaultJson<VaultWriteResult>("/api/xtwork/vault/file", {
    method: "PUT",
    body: input,
  });
}

export async function createUntitledVaultFile(
  folderPath?: string,
  content = "",
): Promise<VaultWriteResult> {
  return await requestVaultJson<VaultWriteResult>("/api/xtwork/vault/untitled", {
    method: "POST",
    body: folderPath !== undefined ? { folderPath, content } : { content },
  });
}

export async function createVaultFolder(relativePath: string): Promise<void> {
  await requestVaultJson("/api/xtwork/vault/folder", {
    method: "POST",
    body: { relativePath },
  });
}

export async function renameVaultFile(input: {
  readonly relativePath: string;
  readonly name: string;
  readonly expectedSha256?: string;
}): Promise<VaultReadResult> {
  return await requestVaultJson<VaultReadResult>("/api/xtwork/vault/rename", {
    method: "POST",
    body: input,
  });
}

export async function deleteVaultFile(input: {
  readonly relativePath: string;
  readonly expectedSha256?: string;
}): Promise<void> {
  await requestVaultJson("/api/xtwork/vault/file", {
    method: "DELETE",
    body: input,
  });
}

export async function savePastedVaultImageBlob(
  noteRelativePath: string,
  file: Blob,
  mimeType: string,
): Promise<{ readonly src: string }> {
  const token = await requireToken();
  const buffer = await file.arrayBuffer();
  let response: Response;
  try {
    response = await fetch("/api/xtwork/vault/images/paste", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": mimeType || "image/png",
        "x-xtwork-note-path": encodeURIComponent(noteRelativePath),
      },
      body: buffer,
    });
  } catch (error) {
    throw new Error(
      formatXtworkError(error, { fallback: "保存粘贴图片失败", draftPreserved: true }),
    );
  }
  let payload: { src?: string; error?: string } = {};
  try {
    payload = (await response.json()) as { src?: string; error?: string };
  } catch {}
  if (!response.ok || !payload.src) {
    const raw = payload.error?.trim() || `HTTP ${response.status}`;
    throw new Error(
      formatXtworkError(raw, { fallback: "保存粘贴图片失败", draftPreserved: true }),
    );
  }
  return { src: payload.src };
}

export async function importVaultImageFile(
  folderPath: string,
  file: File,
): Promise<VaultImportImageResult> {
  const token = await requireToken();
  const buffer = await file.arrayBuffer();
  let response: Response;
  try {
    response = await fetch("/api/xtwork/vault/images/import", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/octet-stream",
        "x-xtwork-folder-path": encodeURIComponent(folderPath),
        "x-xtwork-file-name": encodeURIComponent(file.name),
      },
      body: buffer,
    });
  } catch (error) {
    throw new Error(
      formatXtworkError(error, { fallback: "导入图片失败", draftPreserved: true }),
    );
  }
  let payload: {
    relativePath?: string;
    name?: string;
    error?: string;
  } = {};
  try {
    payload = (await response.json()) as {
      relativePath?: string;
      name?: string;
      error?: string;
    };
  } catch {}
  if (!response.ok || !payload.relativePath || !payload.name) {
    const raw = payload.error?.trim() || `HTTP ${response.status}`;
    throw new Error(formatXtworkError(raw, { fallback: "导入图片失败", draftPreserved: true }));
  }
  return { relativePath: payload.relativePath, name: payload.name };
}

export async function fetchVaultImageBlobUrl(
  relativePath: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const token = await requireToken();
    const response = await fetch(
      `/api/xtwork/vault/image?path=${encodeURIComponent(relativePath)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) return null;
    const blob = await response.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export async function fetchVaultMediaBlobUrl(
  noteRelativePath: string,
  src: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const token = await requireToken();
    const response = await fetch(
      `/api/xtwork/vault/media?notePath=${encodeURIComponent(noteRelativePath)}&src=${encodeURIComponent(src)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        ...(signal ? { signal } : {}),
      },
    );
    if (!response.ok) return null;
    const blob = await response.blob();
    return URL.createObjectURL(blob);
  } catch {
    return null;
  }
}

export async function setVaultFocus(sessionId: string, focus: VaultFocus | null): Promise<void> {
  try {
    await requestVaultJson("/api/xtwork/vault/focus", {
      method: "POST",
      body: { sessionId, focus },
    });
  } catch {}
}

export async function importElectronVaultData(
  sourceDir: string,
  expectedRootPath: string,
): Promise<ElectronVaultImportResult> {
  return await requestVaultJson<ElectronVaultImportResult>(
    "/api/xtwork/vault/import-electron",
    {
      method: "POST",
      body: { sourceDir, expectedRootPath },
    },
  );
}
