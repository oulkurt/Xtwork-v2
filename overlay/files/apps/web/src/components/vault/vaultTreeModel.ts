import type { VaultFileEntry, VaultFileKind, VaultTreeEntry } from "./vaultClient";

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

export function getFileExtension(fileName: string): string {
  const lastDot = fileName.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === fileName.length - 1) return "";
  return fileName.slice(lastDot + 1).toLowerCase();
}

export function getVaultFileKind(fileName: string): VaultFileKind | null {
  const ext = getFileExtension(fileName);
  if (ext === "md") return "markdown";
  if ((VAULT_IMAGE_EXTENSIONS as readonly string[]).includes(ext)) return "image";
  return null;
}

export function isVaultImagePath(filePath: string): boolean {
  return getVaultFileKind(filePath) === "image";
}

export function isVaultMarkdownPath(filePath: string): boolean {
  return getVaultFileKind(filePath) === "markdown";
}

export function displayVaultFileLabel(
  name: string,
  fileKind: VaultFileEntry["fileKind"],
): string {
  if (fileKind === "markdown") return name.replace(/\.md$/i, "");
  const ext = getFileExtension(name);
  return ext ? name.slice(0, name.length - ext.length - 1) : name;
}

export interface VaultFolderNode {
  readonly name: string;
  readonly relativePath: string;
  readonly folders: Map<string, VaultFolderNode>;
  readonly files: VaultFileEntry[];
}

export function buildVaultTree(entries: ReadonlyArray<VaultTreeEntry>): VaultFolderNode {
  const root: VaultFolderNode = { name: "", relativePath: "", folders: new Map(), files: [] };

  const getOrCreateFolder = (relativePath: string): VaultFolderNode => {
    let parent = root;
    let currentPath = "";
    for (const folderName of relativePath.split("/").filter(Boolean)) {
      currentPath = currentPath ? `${currentPath}/${folderName}` : folderName;
      let folder = parent.folders.get(folderName);
      if (!folder) {
        folder = { name: folderName, relativePath: currentPath, folders: new Map(), files: [] };
        parent.folders.set(folderName, folder);
      }
      parent = folder;
    }
    return parent;
  };

  for (const entry of entries) {
    if (entry.kind === "folder") {
      getOrCreateFolder(entry.relativePath);
      continue;
    }
    const separatorIndex = entry.relativePath.lastIndexOf("/");
    const parent =
      separatorIndex < 0 ? root : getOrCreateFolder(entry.relativePath.slice(0, separatorIndex));
    parent.files.push(entry);
  }

  return root;
}

export function hasSameVaultTreeEntries(
  current: ReadonlyArray<VaultTreeEntry>,
  next: ReadonlyArray<VaultTreeEntry>,
): boolean {
  return (
    current.length === next.length &&
    current.every(
      (entry, index) =>
        entry.kind === next[index]?.kind &&
        entry.relativePath === next[index]?.relativePath &&
        entry.name === next[index]?.name,
    )
  );
}

export function getVaultFolderAncestors(relativePath: string): string[] {
  const folders = relativePath.split("/").filter(Boolean).slice(0, -1);
  const ancestors: string[] = [];
  let currentPath = "";
  for (const folderName of folders) {
    currentPath = currentPath ? `${currentPath}/${folderName}` : folderName;
    ancestors.push(currentPath);
  }
  return ancestors;
}

export function getVaultRelativeMediaPath(
  noteRelativePath: string,
  targetRelativePath: string,
): string | null {
  const fromDirectory = noteRelativePath.split("/").slice(0, -1).filter(Boolean);
  const target = targetRelativePath.split("/").filter(Boolean);
  if (target.length === 0) return null;
  let common = 0;
  while (
    common < fromDirectory.length &&
    common < target.length - 1 &&
    fromDirectory[common] === target[common]
  ) {
    common += 1;
  }
  const upward = fromDirectory.length - common;
  return [...Array<string>(upward).fill(".."), ...target.slice(common)].join("/");
}
