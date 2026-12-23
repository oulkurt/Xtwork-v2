import {
  COMPANY_INVITATION,
  isCompanyInvitationText,
} from "../../../../packages/shared/src/xtworkCompanyInvitation.ts";

export { COMPANY_INVITATION, isCompanyInvitationText };

export const COMPANY_ACCESS_REQUIRED_CODE = "COMPANY_ACCESS_REQUIRED";

export interface CompanyAccessIo {
  readonly readFile: (path: string) => Promise<string>;
  readonly writeJson: (path: string, data: unknown) => Promise<void>;
}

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

export class CompanyAccessStore {
  readonly filePath: string;
  private readonly io: CompanyAccessIo;
  private readonly now: () => number;
  private state: CompanyAccessSnapshot = initialCompanyAccess();
  private loaded = false;
  private queue: Promise<void> = Promise.resolve();

  constructor(filePath: string, io: CompanyAccessIo, now: () => number = Date.now) {
    this.filePath = filePath;
    this.io = io;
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
      return await this.writeLocked(false);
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
      const raw = await this.io.readFile(this.filePath);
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
    await this.io.writeJson(this.filePath, { version: 1, ...next, updatedAt: this.now() });
    this.state = next;
    return this.getState();
  }
}
