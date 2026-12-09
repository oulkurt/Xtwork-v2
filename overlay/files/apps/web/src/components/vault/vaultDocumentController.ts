import type { VaultReadResult, VaultWriteResult } from "./vaultClient";

export interface VaultDocumentSnapshot {
  readonly base: VaultReadResult;
  readonly draft: string;
  readonly saving: boolean;
  readonly conflict: boolean;
  readonly error: boolean;
  readonly remoteConflict: VaultReadResult | null;
}

export type VaultDocumentRemoteDisposition = "ignored" | "adopted" | "conflict";

export type VaultDocumentWriteFn = (request: {
  readonly relativePath: string;
  readonly content: string;
  readonly expectedSha256: string;
}) => Promise<VaultWriteResult>;

export class VaultDocumentController {
  private snapshot: VaultDocumentSnapshot;
  private readonly listeners = new Set<() => void>();
  private savePromise: Promise<VaultWriteResult> | null = null;

  constructor(initial: VaultReadResult) {
    this.snapshot = {
      base: initial,
      draft: initial.content,
      saving: false,
      conflict: false,
      error: false,
      remoteConflict: null,
    };
  }

  getSnapshot = (): VaultDocumentSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  isDirty(): boolean {
    return this.snapshot.draft !== this.snapshot.base.content;
  }

  setDraft(draft: string): void {
    if (draft === this.snapshot.draft) return;
    this.snapshot = { ...this.snapshot, draft, error: false };
    this.emit();
  }

  replaceWithRemote(next: VaultReadResult): void {
    this.snapshot = {
      base: next,
      draft: next.content,
      saving: false,
      conflict: false,
      error: false,
      remoteConflict: null,
    };
    this.emit();
  }

  observeRemote(next: VaultReadResult): VaultDocumentRemoteDisposition {
    const { base, draft } = this.snapshot;
    if (next.sha256 === base.sha256 || next.modifiedAt < base.modifiedAt) {
      return "ignored";
    }
    if (draft === base.content || draft === next.content) {
      this.snapshot = {
        base: next,
        draft: next.content,
        saving: this.snapshot.saving,
        conflict: false,
        error: false,
        remoteConflict: null,
      };
      this.emit();
      return "adopted";
    }
    const alreadyConflicted =
      this.snapshot.conflict && this.snapshot.remoteConflict?.sha256 === next.sha256;
    this.snapshot = {
      ...this.snapshot,
      conflict: true,
      remoteConflict: next,
    };
    this.emit();
    return alreadyConflicted ? "ignored" : "conflict";
  }

  async flush(write: VaultDocumentWriteFn): Promise<VaultWriteResult> {
    if (this.snapshot.conflict) {
      return {
        ok: false,
        reason: "conflict",
        currentSha256: this.snapshot.remoteConflict?.sha256 ?? this.snapshot.base.sha256,
        currentModifiedAt:
          this.snapshot.remoteConflict?.modifiedAt ?? this.snapshot.base.modifiedAt,
      };
    }
    if (this.savePromise) return this.savePromise;

    const pending = (async (): Promise<VaultWriteResult> => {
      let lastResult: VaultWriteResult = {
        ok: true,
        relativePath: this.snapshot.base.relativePath,
        sha256: this.snapshot.base.sha256,
        modifiedAt: this.snapshot.base.modifiedAt,
      };
      while (!this.snapshot.conflict && this.snapshot.draft !== this.snapshot.base.content) {
        const content = this.snapshot.draft;
        const base = this.snapshot.base;
        this.snapshot = { ...this.snapshot, saving: true, error: false };
        this.emit();
        try {
          const result = await write({
            relativePath: base.relativePath,
            content,
            expectedSha256: base.sha256,
          });
          lastResult = result;
          if (!result.ok) {
            this.snapshot = {
              ...this.snapshot,
              saving: false,
              conflict: true,
              error: false,
            };
            this.emit();
            return result;
          }
          const supersededByRemote =
            this.snapshot.conflict &&
            this.snapshot.remoteConflict !== null &&
            this.snapshot.remoteConflict.sha256 !== result.sha256 &&
            this.snapshot.remoteConflict.modifiedAt > result.modifiedAt;
          this.snapshot = {
            ...this.snapshot,
            base: {
              relativePath: result.relativePath,
              content,
              sha256: result.sha256,
              modifiedAt: result.modifiedAt,
            },
            saving: false,
            conflict: supersededByRemote,
            error: false,
            remoteConflict: supersededByRemote ? this.snapshot.remoteConflict : null,
          };
          this.emit();
        } catch {
          this.snapshot = { ...this.snapshot, saving: false, error: true };
          this.emit();
          throw new Error("保存笔记失败");
        }
      }
      return lastResult;
    })().finally(() => {
      if (this.savePromise === pending) {
        this.savePromise = null;
      }
    });

    this.savePromise = pending;
    return pending;
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}
