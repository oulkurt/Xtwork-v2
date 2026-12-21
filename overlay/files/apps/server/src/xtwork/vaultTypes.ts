export interface VaultConfig {
  readonly rootPath: string;
  readonly displayName: string;
  readonly inboxPath: string;
  readonly allowAgentWrites: boolean;
  readonly configuredAt: number;
}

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
  readonly isPromaManaged?: boolean | undefined;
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

export interface VaultUserContextSnapshot {
  readonly rootPath: string;
  readonly displayName: string;
  readonly focus: VaultFocus;
  readonly openedAt: number;
}

export interface VaultRenameInput {
  readonly relativePath: string;
  readonly name: string;
  readonly expectedSha256?: string | undefined;
}

export interface VaultDeleteInput {
  readonly relativePath: string;
  readonly expectedSha256?: string | undefined;
}

export interface VaultSavePastedImageInput {
  readonly noteRelativePath: string;
  readonly mimeType: string;
  readonly base64: string;
}

export interface VaultSavePastedImageBytesInput {
  readonly noteRelativePath: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

export interface VaultImportImageInput {
  readonly folderPath: string;
  readonly sourcePath: string;
}

export interface VaultImportImageBytesInput {
  readonly folderPath: string;
  readonly fileName: string;
  readonly bytes: Buffer;
}

export interface VaultImportImageResult {
  readonly relativePath: string;
  readonly name: string;
}

export interface VaultReadResult {
  readonly relativePath: string;
  readonly content: string;
  readonly sha256: string;
  readonly modifiedAt: number;
}

export interface VaultWriteInput {
  readonly relativePath: string;
  readonly content: string;
  readonly expectedSha256?: string | undefined;
  readonly createOnly?: boolean | undefined;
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

export interface VaultConfigureOptions {
  readonly inboxPath?: string | undefined;
  readonly allowAgentWrites?: boolean | undefined;
}
