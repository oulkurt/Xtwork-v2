import {
  displayVaultFileLabel,
  getVaultRelativeMediaPath,
  isVaultImagePath,
} from "./vaultTreeModel";

export const VAULT_IMAGE_DRAG_MIME = "application/x-xtwork-vault-image";

export function isVaultImageDragPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) return false;
  if (
    value.startsWith("/") ||
    new RegExp("^[A-Za-z]:[\\\\/]").test(value) ||
    new RegExp("^[a-z][a-z0-9+.-]*:", "i").test(value)
  ) {
    return false;
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) => !segment || segment === "." || segment === ".." || segment.startsWith("."),
    )
  ) {
    return false;
  }
  return isVaultImagePath(value);
}

export function encodeVaultImageDragPayload(relativePath: string): string {
  return JSON.stringify({ relativePath });
}

export function readVaultImageDragPayload(dataTransfer: DataTransfer | null): string | null {
  const raw = dataTransfer?.getData(VAULT_IMAGE_DRAG_MIME);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const relativePath = (parsed as { relativePath?: unknown }).relativePath;
    return isVaultImageDragPath(relativePath) ? relativePath : null;
  } catch {
    return null;
  }
}

export function hasVaultImageDragPayload(dataTransfer: DataTransfer | null): boolean {
  const types = dataTransfer?.types;
  return types ? Array.from(types).includes(VAULT_IMAGE_DRAG_MIME) : false;
}

export function createVaultImageMarkup(
  noteRelativePath: string,
  imageRelativePath: string,
): string | null {
  if (!isVaultImageDragPath(imageRelativePath)) return null;
  const relativePath = getVaultRelativeMediaPath(noteRelativePath, imageRelativePath);
  if (!relativePath) return null;
  const fileName = imageRelativePath.split("/").pop() ?? imageRelativePath;
  const label = displayVaultFileLabel(fileName, "image").replace(
    new RegExp("[\\\\[\\]]", "g"),
    "\\$&",
  );
  return `![${label}](<${relativePath}>)`;
}
