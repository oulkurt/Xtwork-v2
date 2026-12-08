import type { VaultFileKind } from "./vaultTypes.ts";

export const VAULT_IMAGE_EXTENSIONS = [
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "avif",
] as const;

export const MAX_VAULT_IMPORT_IMAGE_BYTES = 20 * 1024 * 1024;

const VAULT_HIDDEN_ENTRY_PREFIX = ".";
const VAULT_MARKDOWN_EXTENSION = "md";

export function isHiddenVaultEntryName(segment: string): boolean {
  return segment.startsWith(VAULT_HIDDEN_ENTRY_PREFIX);
}

export function hasHiddenVaultEntry(relativePath: string): boolean {
  return relativePath
    .split(new RegExp("[\\\\/]+"))
    .filter(Boolean)
    .some(isHiddenVaultEntryName);
}

export function getFileExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) return "";
  return fileName.slice(lastDot + 1).toLowerCase();
}

export function getVaultFileKind(fileName: string): VaultFileKind | null {
  const extension = getFileExtension(fileName);
  if (extension === VAULT_MARKDOWN_EXTENSION) return "markdown";
  if ((VAULT_IMAGE_EXTENSIONS as readonly string[]).includes(extension)) return "image";
  return null;
}

export function isVaultImagePath(filePath: string): boolean {
  return getVaultFileKind(filePath) === "image";
}

export function isVaultMarkdownPath(filePath: string): boolean {
  return getVaultFileKind(filePath) === "markdown";
}

export function normalizeWatchFilename(filename: string | Buffer | null | undefined): string | null {
  if (filename === null || filename === undefined) return null;
  const raw = typeof filename === "string" ? filename : filename.toString("utf-8");
  const normalized = raw.replace(new RegExp("\\\\", "g"), "/").trim();
  return normalized.length > 0 ? normalized : null;
}

export function shouldNotifyForVaultChange(filename: string | Buffer | null | undefined): boolean {
  const normalized = normalizeWatchFilename(filename);
  if (normalized === null || normalized.length === 0) return false;
  return !hasHiddenVaultEntry(normalized);
}

function startsWithBytes(bytes: Buffer, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function isSvgImage(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 1024).toString("utf-8").replace(/^\uFEFF/, "").trimStart();
  return /^<svg[\s>]/i.test(head);
}

function isAvifImage(bytes: Buffer): boolean {
  if (bytes.length < 16 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") return false;
  const brand = bytes.subarray(8, 12).toString("ascii");
  return brand === "avif" || brand === "avis";
}

const IMPORT_IMAGE_SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  png: (bytes) => startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: (bytes) => startsWithBytes(bytes, [0xff, 0xd8, 0xff]),
  jpeg: (bytes) => startsWithBytes(bytes, [0xff, 0xd8, 0xff]),
  gif: (bytes) =>
    bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
    bytes.subarray(0, 6).toString("ascii") === "GIF89a",
  webp: (bytes) =>
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP",
  bmp: (bytes) => startsWithBytes(bytes, [0x42, 0x4d]),
  svg: isSvgImage,
  avif: isAvifImage,
};

export function matchesVaultImageSignature(fileName: string, bytes: Buffer): boolean {
  if (getVaultFileKind(fileName) !== "image" || bytes.length === 0) return false;
  const extension = getFileExtension(fileName);
  return IMPORT_IMAGE_SIGNATURES[extension]?.(bytes) ?? false;
}

function isStrictPng(bytes: Buffer): boolean {
  if (
    bytes.length < 45 ||
    !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return false;
  }
  let offset = 8;
  let hasIhdr = false;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.subarray(offset + 4, offset + 8).toString("ascii");
    const end = offset + 12 + length;
    if (end > bytes.length) return false;
    if (!hasIhdr) {
      if (type !== "IHDR" || length !== 13) return false;
      hasIhdr = true;
    }
    if (type === "IEND") return length === 0 && end === bytes.length;
    offset = end;
  }
  return false;
}

const STRICT_MIME_SIGNATURES: Record<string, (bytes: Buffer) => boolean> = {
  "image/png": isStrictPng,
  "image/jpeg": (bytes) =>
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9,
  "image/gif": (bytes) =>
    bytes.length >= 14 &&
    (bytes.subarray(0, 6).toString("ascii") === "GIF87a" ||
      bytes.subarray(0, 6).toString("ascii") === "GIF89a") &&
    bytes[bytes.length - 1] === 0x3b,
  "image/webp": (bytes) =>
    bytes.length >= 16 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.readUInt32LE(4) + 8 === bytes.length &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP",
};

export function isValidImageBytes(mimeType: string, bytes: Buffer): boolean {
  const matcher = STRICT_MIME_SIGNATURES[mimeType.trim().toLowerCase()];
  return bytes.length > 0 && Boolean(matcher?.(bytes));
}

export function imageMimeTypeForPath(filePath: string): string {
  switch (getFileExtension(filePath)) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "svg":
      return "image/svg+xml";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    default:
      return "application/octet-stream";
  }
}
