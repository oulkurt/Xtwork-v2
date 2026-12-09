export const FEEDBACK_STATUSES = ["proposed", "accepted", "resolved", "declined"] as const;
export const FEEDBACK_CATEGORIES = ["bug", "improvement", "feature"] as const;
export const FEEDBACK_SORTS = ["latest_activity", "newest", "most_replied"] as const;
export const CONTRIBUTOR_RANGES = ["week", "month", "all"] as const;
export const DEFAULT_FEEDBACK_API_URL = "https://feedback.skykale.cn";
export const DEFAULT_FEEDBACK_REPOSITORY = "oulkurt/Xtwork-v2-feedback";
export const MAX_FEEDBACK_TITLE_LENGTH = 160;
export const MAX_FEEDBACK_BODY_LENGTH = 8000;
export const MAX_FEEDBACK_IMAGES = 4;
export const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 8 * 1024 * 1024;
export const DIAGNOSTIC_RETENTION_DAYS = 30;

export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
export type FeedbackSort = (typeof FEEDBACK_SORTS)[number];
export type ContributorRange = (typeof CONTRIBUTOR_RANGES)[number];

export type FeedbackReporter = {
  readonly displayName: string;
  readonly avatarColor: string;
  readonly isCompanyMember: boolean;
  readonly isCurrentUser?: boolean;
};

export type FeedbackSignoff = {
  readonly signedBy: string;
  readonly signedAt: string;
  readonly version: string;
  readonly ticketNumber: number;
};

export type FeedbackReply = {
  readonly id: string;
  readonly body: string;
  readonly authorName: string;
  readonly isMaintainer: boolean;
  readonly createdAt: string;
};

export type FeedbackItem = {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly category: FeedbackCategory;
  readonly status: FeedbackStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly author: FeedbackReporter;
  readonly maintainerNote?: string;
  readonly maintainerName?: string;
  readonly resolvedVersion?: string;
  readonly resolvedAt?: string;
  readonly signoff?: FeedbackSignoff;
  readonly images: ReadonlyArray<string>;
  readonly replyCount: number;
  readonly replies?: ReadonlyArray<FeedbackReply>;
  readonly diagnosticId?: string;
  readonly htmlUrl?: string;
  readonly isMine: boolean;
};

export type ContributorStat = {
  readonly key: string;
  readonly name: string;
  readonly avatarColor: string;
  readonly resolvedCount: number;
  readonly totalCount: number;
};

export type ContributorBucket = {
  readonly resolvedTotal: number;
  readonly contributorTotal: number;
  readonly leaders: ReadonlyArray<ContributorStat>;
};

export type ChangelogEntry = {
  readonly version: string;
  readonly publishedAt: string;
  readonly title: string;
  readonly highlights: ReadonlyArray<string>;
  readonly resolvedNumbers: ReadonlyArray<number>;
  readonly htmlUrl?: string;
};

export type FeedbackBoardSnapshot = {
  readonly source: "remote" | "local-fallback";
  readonly endpointUrl: string;
  readonly repository: string;
  readonly items: ReadonlyArray<FeedbackItem>;
  readonly counts: Readonly<Record<FeedbackStatus, number>>;
  readonly contributors: Readonly<Record<ContributorRange, ContributorBucket>>;
  readonly changelog: ReadonlyArray<ChangelogEntry>;
  readonly syncedAt: string;
  readonly warning?: string;
};

export type FeedbackRecentThread = {
  readonly threadId: string;
  readonly title: string;
  readonly provider: string;
  readonly updatedAt: string;
  readonly hasError?: boolean;
};

export type SessionDiagnosticFilePreview = {
  readonly name: string;
  readonly bytes: number;
  readonly preview: string;
};

export type SessionDiagnosticPreview = {
  readonly threadId: string;
  readonly threadTitle: string;
  readonly provider: string;
  readonly model?: string;
  readonly messageCount: number;
  readonly turnItemCount: number;
  readonly piSessionFound: boolean;
  readonly logLineCount: number;
  readonly totalBytes: number;
  readonly redactedCount: number;
  readonly includeConversationText: boolean;
  readonly files: ReadonlyArray<SessionDiagnosticFilePreview>;
};

export type FeedbackDraftSource = "agent" | "error-banner" | "thread-menu" | "manual";

export type FeedbackDraft = {
  readonly draftId: string;
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly threadId?: string;
  readonly errorSummary?: string;
  readonly attachSession: boolean;
  readonly includeConversationText: boolean;
  readonly createdAt: string;
  readonly source: FeedbackDraftSource;
};

export type FeedbackIdentityState = {
  readonly installId: string;
  readonly nickname: string;
  readonly companyMemberName?: string;
  readonly effectiveName: string;
  readonly endpointUrl: string;
  readonly repository: string;
};

export type FeedbackBootstrapResponse = {
  readonly identity: FeedbackIdentityState;
  readonly board: FeedbackBoardSnapshot;
  readonly recentThreads: ReadonlyArray<FeedbackRecentThread>;
  readonly drafts: ReadonlyArray<FeedbackDraft>;
};

export type FeedbackImageUploadInput = {
  readonly filename: string;
  readonly mimeType: string;
  readonly dataUrl: string;
};

export type FeedbackSubmitRequest = {
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly nickname?: string;
  readonly images?: ReadonlyArray<FeedbackImageUploadInput>;
  readonly threadId?: string;
  readonly attachSession?: boolean;
  readonly includeConversationText?: boolean;
  readonly draftId?: string;
  readonly appVersion?: string;
  readonly platform?: string;
};

export type FeedbackSubmitResponse = {
  readonly item: FeedbackItem;
  readonly diagnosticId?: string;
  readonly diagnosticBytes?: number;
  readonly storedLocally?: boolean;
  readonly warning?: string;
};

export type FeedbackFilterState = {
  readonly query: string;
  readonly category: FeedbackCategory | "all" | "mine";
  readonly contributorKey: string | null;
  readonly sort: FeedbackSort;
};

export type FeedbackSlashCommandName = "feedback" | "fd";

export type ParsedFeedbackSlashCommand = {
  readonly command: FeedbackSlashCommandName;
  readonly category?: FeedbackCategory;
  readonly explicitCategory: boolean;
  readonly content: string;
  readonly rawContent: string;
};

const AVATAR_PALETTE = [
  "#b45309",
  "#15803d",
  "#1d4ed8",
  "#9a3412",
  "#0f766e",
  "#a16207",
  "#86198f",
  "#334155",
  "#0369a1",
  "#4d7c0f",
] as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CONTRIBUTOR_LEADERS = 24;
const DIAGNOSTIC_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const isPositiveInteger = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

const isValidHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};

const parseOptionalString = (
  value: unknown,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } => {
  if (value === undefined || value === null) return { ok: true };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  return trimmed.length > 0 ? { ok: true, value: trimmed } : { ok: true };
};

const parseOptionalHttpUrl = (
  value: unknown,
): { readonly ok: true; readonly value?: string } | { readonly ok: false } => {
  const parsed = parseOptionalString(value);
  if (!parsed.ok || parsed.value === undefined) return parsed;
  return isValidHttpUrl(parsed.value) ? parsed : { ok: false };
};

const toTimestampMs = (value: string): number => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const readCurrentEpochMs = (): number => {
  const dateGlobal = Reflect.get(globalThis, "Date") as
    | { readonly now?: () => number }
    | undefined;
  return typeof dateGlobal?.now === "function" ? dateGlobal.now() : 0;
};

const isWithinDays = (isoValue: string | undefined, nowMs: number, days: number): boolean => {
  if (!isoValue) return false;
  const parsed = Date.parse(isoValue);
  if (!Number.isFinite(parsed)) return false;
  return parsed >= nowMs - days * DAY_MS;
};

export function isFeedbackStatus(value: unknown): value is FeedbackStatus {
  return typeof value === "string" && (FEEDBACK_STATUSES as ReadonlyArray<string>).includes(value);
}

export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
  return (
    typeof value === "string" && (FEEDBACK_CATEGORIES as ReadonlyArray<string>).includes(value)
  );
}

export function isFeedbackSort(value: unknown): value is FeedbackSort {
  return typeof value === "string" && (FEEDBACK_SORTS as ReadonlyArray<string>).includes(value);
}

export function isContributorRange(value: unknown): value is ContributorRange {
  return (
    typeof value === "string" && (CONTRIBUTOR_RANGES as ReadonlyArray<string>).includes(value)
  );
}

export function isValidDiagnosticId(value: unknown): value is string {
  return typeof value === "string" && DIAGNOSTIC_ID_PATTERN.test(value);
}

export function normalizeContributorKey(name: string): string {
  return name.trim().toLowerCase();
}

export function deriveAvatarColor(seed: string): string {
  const normalized = normalizeContributorKey(seed);
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return AVATAR_PALETTE[(hash >>> 0) % AVATAR_PALETTE.length] ?? AVATAR_PALETTE[0];
}

export function computeBoardCounts(
  items: ReadonlyArray<FeedbackItem>,
): Record<FeedbackStatus, number> {
  const counts: Record<FeedbackStatus, number> = {
    proposed: 0,
    accepted: 0,
    resolved: 0,
    declined: 0,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }
  return counts;
}

function buildContributorBucket(
  items: ReadonlyArray<FeedbackItem>,
  range: ContributorRange,
  nowMs: number,
): ContributorBucket {
  const days = range === "week" ? 7 : range === "month" ? 30 : null;
  let resolvedTotal = 0;
  const statsByKey = new Map<
    string,
    {
      key: string;
      name: string;
      avatarColor: string;
      resolvedCount: number;
      totalCount: number;
    }
  >();

  for (const item of items) {
    if (
      days !== null &&
      !isWithinDays(item.createdAt, nowMs, days) &&
      !isWithinDays(item.resolvedAt, nowMs, days)
    ) {
      continue;
    }
    const isResolved = item.status === "resolved";
    if (isResolved) {
      resolvedTotal += 1;
    }
    const trimmedName = item.author.displayName.trim();
    const key = normalizeContributorKey(trimmedName);
    if (!key) continue;
    const existing = statsByKey.get(key);
    if (existing) {
      existing.totalCount += 1;
      if (isResolved) {
        existing.resolvedCount += 1;
      }
    } else {
      statsByKey.set(key, {
        key,
        name: trimmedName,
        avatarColor: item.author.avatarColor || deriveAvatarColor(trimmedName),
        resolvedCount: isResolved ? 1 : 0,
        totalCount: 1,
      });
    }
  }

  const sortedLeaders = Array.from(statsByKey.values()).sort(
    (left, right) =>
      right.resolvedCount - left.resolvedCount ||
      right.totalCount - left.totalCount ||
      left.name.localeCompare(right.name) ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );

  return {
    resolvedTotal,
    contributorTotal: statsByKey.size,
    leaders: sortedLeaders.slice(0, MAX_CONTRIBUTOR_LEADERS),
  };
}

export function computeContributorBuckets(
  items: ReadonlyArray<FeedbackItem>,
  nowMs?: number,
): Record<ContributorRange, ContributorBucket> {
  const resolvedNowMs = nowMs ?? readCurrentEpochMs();
  return {
    week: buildContributorBucket(items, "week", resolvedNowMs),
    month: buildContributorBucket(items, "month", resolvedNowMs),
    all: buildContributorBucket(items, "all", resolvedNowMs),
  };
}

export function filterAndSortFeedbackItems(
  items: ReadonlyArray<FeedbackItem>,
  filters: FeedbackFilterState,
): ReadonlyArray<FeedbackItem> {
  const trimmedQuery = filters.query.trim();
  const numberMatch = trimmedQuery.length > 0 ? /^#?(\d+)$/.exec(trimmedQuery) : null;
  const queryNumber = numberMatch ? Number.parseInt(numberMatch[1] ?? "", 10) : null;
  const lowerQuery = trimmedQuery.toLowerCase();
  const contributorKey = filters.contributorKey
    ? normalizeContributorKey(filters.contributorKey)
    : "";

  const filtered = items.filter((item) => {
    if (filters.category === "mine") {
      if (!item.isMine) return false;
    } else if (filters.category !== "all" && item.category !== filters.category) {
      return false;
    }

    if (
      contributorKey.length > 0 &&
      normalizeContributorKey(item.author.displayName) !== contributorKey
    ) {
      return false;
    }

    if (lowerQuery.length > 0) {
      const matchesNumber = queryNumber !== null && item.number === queryNumber;
      const matchesText =
        item.title.toLowerCase().includes(lowerQuery) ||
        item.body.toLowerCase().includes(lowerQuery) ||
        item.author.displayName.toLowerCase().includes(lowerQuery) ||
        (item.maintainerNote?.toLowerCase().includes(lowerQuery) ?? false) ||
        (item.maintainerName?.toLowerCase().includes(lowerQuery) ?? false) ||
        (item.resolvedVersion?.toLowerCase().includes(lowerQuery) ?? false);
      if (!matchesNumber && !matchesText) return false;
    }

    return true;
  });

  return filtered.slice().sort((left, right) => {
    switch (filters.sort) {
      case "newest":
        return (
          toTimestampMs(right.createdAt) - toTimestampMs(left.createdAt) ||
          right.number - left.number
        );
      case "most_replied":
        return (
          right.replyCount - left.replyCount ||
          toTimestampMs(right.updatedAt) - toTimestampMs(left.updatedAt) ||
          right.number - left.number
        );
      case "latest_activity":
        return (
          toTimestampMs(right.updatedAt) - toTimestampMs(left.updatedAt) ||
          right.number - left.number
        );
    }
  });
}

export function buildPrefilledGithubIssueUrl(input: {
  readonly repository: string;
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly body: string;
  readonly appVersion?: string;
}): string {
  const normalizedRepository = input.repository.trim().replace(/^\/+|\/+$/g, "");
  const repository = GITHUB_REPOSITORY_PATTERN.test(normalizedRepository)
    ? normalizedRepository
    : DEFAULT_FEEDBACK_REPOSITORY;
  const trimmedTitle = input.title.trim().slice(0, MAX_FEEDBACK_TITLE_LENGTH);
  const trimmedBody = input.body.trim();
  const trimmedVersion = input.appVersion?.trim();
  const bodyParts = [
    ...(trimmedBody ? [trimmedBody] : []),
    ...(trimmedVersion ? [`App Version: ${trimmedVersion}`] : []),
  ];
  const fullBody = bodyParts.join("\n\n").slice(0, MAX_FEEDBACK_BODY_LENGTH);
  const url = new URL(`https://github.com/${repository}/issues/new`);
  url.searchParams.set("title", trimmedTitle);
  url.searchParams.set("body", fullBody);
  url.searchParams.set("labels", `kind:${input.category},status:proposed`);
  return url.toString();
}

function parseFeedbackReporter(raw: unknown): FeedbackReporter | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (!isNonEmptyString(record.displayName) || typeof record.isCompanyMember !== "boolean") {
    return null;
  }
  if (record.isCurrentUser !== undefined && typeof record.isCurrentUser !== "boolean") {
    return null;
  }
  let avatarColor: string;
  if (record.avatarColor === undefined) {
    avatarColor = deriveAvatarColor(record.displayName);
  } else if (isNonEmptyString(record.avatarColor)) {
    avatarColor = record.avatarColor.trim();
  } else {
    return null;
  }
  return {
    displayName: record.displayName.trim(),
    avatarColor,
    isCompanyMember: record.isCompanyMember,
    ...(typeof record.isCurrentUser === "boolean" ? { isCurrentUser: record.isCurrentUser } : {}),
  };
}

function parseFeedbackSignoff(raw: unknown): FeedbackSignoff | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isNonEmptyString(record.signedBy) ||
    !isNonEmptyString(record.signedAt) ||
    !isNonEmptyString(record.version) ||
    !isPositiveInteger(record.ticketNumber)
  ) {
    return null;
  }
  return {
    signedBy: record.signedBy.trim(),
    signedAt: record.signedAt.trim(),
    version: record.version.trim(),
    ticketNumber: record.ticketNumber,
  };
}

function parseFeedbackReply(raw: unknown): FeedbackReply | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isNonEmptyString(record.id) ||
    typeof record.body !== "string" ||
    !isNonEmptyString(record.authorName) ||
    typeof record.isMaintainer !== "boolean" ||
    !isNonEmptyString(record.createdAt)
  ) {
    return null;
  }
  return {
    id: record.id.trim(),
    body: record.body,
    authorName: record.authorName.trim(),
    isMaintainer: record.isMaintainer,
    createdAt: record.createdAt.trim(),
  };
}

export function parseFeedbackItem(raw: unknown): FeedbackItem | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isPositiveInteger(record.number) ||
    !isNonEmptyString(record.title) ||
    typeof record.body !== "string" ||
    !isFeedbackCategory(record.category) ||
    !isFeedbackStatus(record.status) ||
    !isNonEmptyString(record.createdAt) ||
    !isNonEmptyString(record.updatedAt)
  ) {
    return null;
  }

  const author = parseFeedbackReporter(record.author);
  if (!author) return null;

  const maintainerNote = parseOptionalString(record.maintainerNote);
  const maintainerName = parseOptionalString(record.maintainerName);
  const resolvedVersion = parseOptionalString(record.resolvedVersion);
  const resolvedAt = parseOptionalString(record.resolvedAt);
  const htmlUrl = parseOptionalHttpUrl(record.htmlUrl);
  if (
    !maintainerNote.ok ||
    !maintainerName.ok ||
    !resolvedVersion.ok ||
    !resolvedAt.ok ||
    !htmlUrl.ok
  ) {
    return null;
  }

  let signoff: FeedbackSignoff | undefined;
  if (record.signoff !== undefined && record.signoff !== null) {
    const parsedSignoff = parseFeedbackSignoff(record.signoff);
    if (!parsedSignoff) return null;
    signoff = parsedSignoff;
  }

  let images: ReadonlyArray<string>;
  if (record.images === undefined || record.images === null) {
    images = [];
  } else if (Array.isArray(record.images)) {
    const parsedImages: string[] = [];
    for (const entry of record.images) {
      if (!isNonEmptyString(entry)) return null;
      parsedImages.push(entry.trim());
    }
    images = parsedImages;
  } else {
    return null;
  }

  let replies: ReadonlyArray<FeedbackReply> | undefined;
  if (record.replies !== undefined && record.replies !== null) {
    if (!Array.isArray(record.replies)) return null;
    const parsedReplies: FeedbackReply[] = [];
    for (const entry of record.replies) {
      const parsedReply = parseFeedbackReply(entry);
      if (!parsedReply) return null;
      parsedReplies.push(parsedReply);
    }
    replies = parsedReplies;
  }

  let replyCount: number;
  if (record.replyCount === undefined) {
    replyCount = replies?.length ?? 0;
  } else if (isNonNegativeInteger(record.replyCount)) {
    replyCount = record.replyCount;
  } else {
    return null;
  }

  let diagnosticId: string | undefined;
  if (record.diagnosticId !== undefined && record.diagnosticId !== null) {
    if (!isValidDiagnosticId(record.diagnosticId)) return null;
    diagnosticId = record.diagnosticId;
  }

  if (record.isMine !== undefined && typeof record.isMine !== "boolean") {
    return null;
  }
  const isMine =
    typeof record.isMine === "boolean" ? record.isMine : author.isCurrentUser === true;

  return {
    number: record.number,
    title: record.title.trim(),
    body: record.body,
    category: record.category,
    status: record.status,
    createdAt: record.createdAt.trim(),
    updatedAt: record.updatedAt.trim(),
    author,
    ...(maintainerNote.value !== undefined ? { maintainerNote: maintainerNote.value } : {}),
    ...(maintainerName.value !== undefined ? { maintainerName: maintainerName.value } : {}),
    ...(resolvedVersion.value !== undefined ? { resolvedVersion: resolvedVersion.value } : {}),
    ...(resolvedAt.value !== undefined ? { resolvedAt: resolvedAt.value } : {}),
    ...(signoff !== undefined ? { signoff } : {}),
    images,
    replyCount,
    ...(replies !== undefined ? { replies } : {}),
    ...(diagnosticId !== undefined ? { diagnosticId } : {}),
    ...(htmlUrl.value !== undefined ? { htmlUrl: htmlUrl.value } : {}),
    isMine,
  };
}

function parseBoardCounts(raw: unknown): Record<FeedbackStatus, number> | null {
  const record = asRecord(raw);
  if (!record) return null;
  const counts: Record<FeedbackStatus, number> = {
    proposed: 0,
    accepted: 0,
    resolved: 0,
    declined: 0,
  };
  for (const status of FEEDBACK_STATUSES) {
    const value = record[status];
    if (!isNonNegativeInteger(value)) return null;
    counts[status] = value;
  }
  return counts;
}

function parseContributorStat(raw: unknown): ContributorStat | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isNonEmptyString(record.key) ||
    !isNonEmptyString(record.name) ||
    !isNonEmptyString(record.avatarColor) ||
    !isNonNegativeInteger(record.resolvedCount) ||
    !isNonNegativeInteger(record.totalCount)
  ) {
    return null;
  }
  return {
    key: normalizeContributorKey(record.key),
    name: record.name.trim(),
    avatarColor: record.avatarColor.trim(),
    resolvedCount: record.resolvedCount,
    totalCount: record.totalCount,
  };
}

function parseContributorBucket(raw: unknown): ContributorBucket | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isNonNegativeInteger(record.resolvedTotal) ||
    !isNonNegativeInteger(record.contributorTotal) ||
    !Array.isArray(record.leaders)
  ) {
    return null;
  }
  const leaders: ContributorStat[] = [];
  for (const entry of record.leaders) {
    const stat = parseContributorStat(entry);
    if (!stat) return null;
    leaders.push(stat);
  }
  return {
    resolvedTotal: record.resolvedTotal,
    contributorTotal: record.contributorTotal,
    leaders,
  };
}

function parseContributorBuckets(
  raw: unknown,
): Record<ContributorRange, ContributorBucket> | null {
  const record = asRecord(raw);
  if (!record) return null;
  const week = parseContributorBucket(record.week);
  const month = parseContributorBucket(record.month);
  const all = parseContributorBucket(record.all);
  if (!week || !month || !all) return null;
  return { week, month, all };
}

function parseChangelogEntry(raw: unknown): ChangelogEntry | null {
  const record = asRecord(raw);
  if (!record) return null;
  if (
    !isNonEmptyString(record.version) ||
    !isNonEmptyString(record.publishedAt) ||
    !isNonEmptyString(record.title) ||
    !Array.isArray(record.highlights) ||
    !Array.isArray(record.resolvedNumbers)
  ) {
    return null;
  }
  const highlights: string[] = [];
  for (const entry of record.highlights) {
    if (typeof entry !== "string") return null;
    highlights.push(entry);
  }
  const resolvedNumbers: number[] = [];
  for (const entry of record.resolvedNumbers) {
    if (!isPositiveInteger(entry)) return null;
    resolvedNumbers.push(entry);
  }
  const htmlUrl = parseOptionalHttpUrl(record.htmlUrl);
  if (!htmlUrl.ok) return null;
  return {
    version: record.version.trim(),
    publishedAt: record.publishedAt.trim(),
    title: record.title.trim(),
    highlights,
    resolvedNumbers,
    ...(htmlUrl.value !== undefined ? { htmlUrl: htmlUrl.value } : {}),
  };
}

export function parseFeedbackBoardSnapshot(
  raw: unknown,
  fallback: { readonly endpointUrl: string; readonly repository: string },
): FeedbackBoardSnapshot | null {
  const record = asRecord(raw);
  if (!record) return null;

  let source: "remote" | "local-fallback";
  if (record.source === undefined) {
    source = "remote";
  } else if (record.source === "remote" || record.source === "local-fallback") {
    source = record.source;
  } else {
    return null;
  }

  const endpointUrlParsed = parseOptionalString(record.endpointUrl);
  const repositoryParsed = parseOptionalString(record.repository);
  const warningParsed = parseOptionalString(record.warning);
  if (!endpointUrlParsed.ok || !repositoryParsed.ok || !warningParsed.ok) {
    return null;
  }

  if (!Array.isArray(record.items) || !isNonEmptyString(record.syncedAt)) {
    return null;
  }

  const items: FeedbackItem[] = [];
  for (const entry of record.items) {
    const parsed = parseFeedbackItem(entry);
    if (!parsed) return null;
    items.push(parsed);
  }

  const counts =
    record.counts === undefined ? computeBoardCounts(items) : parseBoardCounts(record.counts);
  if (!counts) return null;

  const syncedAt = record.syncedAt.trim();
  const syncedMs = Date.parse(syncedAt);
  const contributors =
    record.contributors === undefined
      ? computeContributorBuckets(items, Number.isFinite(syncedMs) ? syncedMs : undefined)
      : parseContributorBuckets(record.contributors);
  if (!contributors) return null;

  let changelog: ReadonlyArray<ChangelogEntry>;
  if (record.changelog === undefined) {
    changelog = [];
  } else if (Array.isArray(record.changelog)) {
    const parsedChangelog: ChangelogEntry[] = [];
    for (const entry of record.changelog) {
      const parsed = parseChangelogEntry(entry);
      if (!parsed) return null;
      parsedChangelog.push(parsed);
    }
    changelog = parsedChangelog;
  } else {
    return null;
  }

  return {
    source,
    endpointUrl: endpointUrlParsed.value ?? fallback.endpointUrl,
    repository: repositoryParsed.value ?? fallback.repository,
    items,
    counts,
    contributors,
    changelog,
    syncedAt,
    ...(warningParsed.value !== undefined ? { warning: warningParsed.value } : {}),
  };
}

const FEEDBACK_SLASH_COMMAND_PATTERN = /^\/(feedback|fd)(?:(?:\s+|[:：]\s*)([\s\S]*))?$/iu;

const EXPLICIT_CATEGORY_PREFIXES: ReadonlyArray<{
  readonly category: FeedbackCategory;
  readonly pattern: RegExp;
}> = [
  {
    category: "bug",
    pattern: /^(?:bug|缺陷|故障|报错|问题)(?=$|\s|[:：])/iu,
  },
  {
    category: "feature",
    pattern: /^(?:feature|feat|新功能|功能请求|需求)(?=$|\s|[:：])/iu,
  },
  {
    category: "improvement",
    pattern: /^(?:improvement|improve|suggestion|suggest|意见|建议|优化|改进)(?=$|\s|[:：])/iu,
  },
];

const BUG_SIGNAL_PATTERN =
  /\bbug\b|\bcrash(?:es|ed|ing)?\b|\berror\b|\bfreeze\b|\bbroken\b|崩溃|白屏|闪退|卡死|报错|异常|失败|打不开|失灵|没反应|无响应|无法/iu;

const FEATURE_SIGNAL_PATTERN =
  /\bfeature\s+request\b|新功能|希望(?:能)?支持|能否支持|能不能支持|想要一个|建议新增|增加一个|新增.{0,12}功能|支持.{0,12}功能/iu;

export function inferFeedbackCategoryFromText(text: string): FeedbackCategory {
  const trimmed = text.trim();
  if (BUG_SIGNAL_PATTERN.test(trimmed)) return "bug";
  if (FEATURE_SIGNAL_PATTERN.test(trimmed)) return "feature";
  return "improvement";
}

export function parseFeedbackSlashCommand(text: string): ParsedFeedbackSlashCommand | null {
  const trimmed = text.trim();
  const match = FEEDBACK_SLASH_COMMAND_PATTERN.exec(trimmed);
  if (!match) return null;
  const command = match[1]?.toLowerCase() === "fd" ? "fd" : "feedback";
  const rawContent = (match[2] ?? "").trim();

  if (rawContent.length === 0) {
    return {
      command,
      explicitCategory: false,
      content: "",
      rawContent: "",
    };
  }

  for (const entry of EXPLICIT_CATEGORY_PREFIXES) {
    const prefixMatch = entry.pattern.exec(rawContent);
    if (!prefixMatch) continue;
    const remainder = rawContent.slice(prefixMatch[0].length).replace(/^(?:[:：]\s*|\s+)/u, "").trim();
    return {
      command,
      category: entry.category,
      explicitCategory: true,
      content: remainder,
      rawContent,
    };
  }

  return {
    command,
    category: inferFeedbackCategoryFromText(rawContent),
    explicitCategory: false,
    content: rawContent,
    rawContent,
  };
}
