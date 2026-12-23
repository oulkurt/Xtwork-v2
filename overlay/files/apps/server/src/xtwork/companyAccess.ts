// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  COMPANY_INVITATION,
  isCompanyInvitationText,
} from "../../../../packages/shared/src/xtworkCompanyInvitation.ts";

export { COMPANY_INVITATION, isCompanyInvitationText };

export const COMPANY_ACCESS_REQUIRED_CODE = "COMPANY_ACCESS_REQUIRED";

export interface CompanyAccessSnapshot {
  readonly eligible: boolean;
  readonly revision: number;
}

export interface CompanyAccessClaimResult {
  readonly accepted: boolean;
  readonly state: CompanyAccessSnapshot;
}

export function createCompanyAccessRequiredError(): Error & { readonly code: string } {
  const error = new Error("当前未开启公司渠道入口。") as Error & { code: string };
  error.code = COMPANY_ACCESS_REQUIRED_CODE;
  return error;
}

export function isCompanyInvitation(value: string): boolean {
  return isCompanyInvitationText(value);
}

function initialCompanyAccess(): CompanyAccessSnapshot {
  return { eligible: false, revision: 0 };
}

function parseCompanyAccess(raw: string): CompanyAccessSnapshot {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return initialCompanyAccess();
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.version !== 1 ||
    typeof record.eligible !== "boolean" ||
    typeof record.revision !== "number" ||
    !Number.isSafeInteger(record.revision) ||
    record.revision < 0
  ) {
    return initialCompanyAccess();
  }
  return {
    eligible: record.eligible,
    revision: record.revision,
  };
}

async function writeCompanyAccessFile(
  filePath: string,
  state: CompanyAccessSnapshot,
  updatedAt: number,
): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(
      tmpPath,
      `${JSON.stringify({ version: 1, ...state, updatedAt }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(tmpPath, filePath);
  } finally {
    await rm(tmpPath, { force: true }).catch(() => undefined);
  }
}

export class CompanyAccessStore {
  readonly filePath: string;
  private readonly now: () => number;
  private state: CompanyAccessSnapshot = initialCompanyAccess();
  private loaded = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, now: () => number = Date.now) {
    this.filePath = filePath;
    this.now = now;
  }

  getState(): CompanyAccessSnapshot {
    return { ...this.state };
  }

  isEligible(): boolean {
    return this.state.eligible;
  }

  initialize(options?: { readonly legacySignedIn?: boolean }): Promise<CompanyAccessSnapshot> {
    return this.enqueue(() => this.initializeLocked(options?.legacySignedIn === true));
  }

  claim(invitation: string): Promise<CompanyAccessClaimResult> {
    return this.enqueue(async () => {
      if (!this.loaded) {
        await this.initializeLocked(false);
      }
      if (!isCompanyInvitationText(invitation)) {
        return { accepted: false, state: this.getState() };
      }
      if (this.state.eligible) {
        return { accepted: true, state: this.getState() };
      }
      const next = await this.writeLocked(true);
      return { accepted: true, state: next };
    });
  }

  revoke(): Promise<CompanyAccessSnapshot> {
    return this.enqueue(async () => {
      if (!this.loaded) {
        await this.initializeLocked(false);
      }
      const next: CompanyAccessSnapshot = {
        eligible: false,
        revision: this.state.revision + 1,
      };
      this.state = next;
      await writeCompanyAccessFile(this.filePath, next, this.now());
      return this.getState();
    });
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async initializeLocked(legacySignedIn: boolean): Promise<CompanyAccessSnapshot> {
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, "utf8");
      this.state = parseCompanyAccess(raw);
      return this.getState();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      this.state = initialCompanyAccess();
      if (code === "ENOENT" && legacySignedIn) {
        try {
          return await this.writeLocked(true);
        } catch {
          return this.getState();
        }
      }
      return this.getState();
    }
  }

  private async writeLocked(eligible: boolean): Promise<CompanyAccessSnapshot> {
    const next: CompanyAccessSnapshot = {
      eligible,
      revision: this.state.revision + 1,
    };
    await writeCompanyAccessFile(this.filePath, next, this.now());
    this.state = next;
    return this.getState();
  }
}
