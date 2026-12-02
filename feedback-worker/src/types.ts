export const FEEDBACK_STATUSES = ["proposed", "accepted", "resolved", "declined"] as const;
export const FEEDBACK_CATEGORIES = ["bug", "improvement", "feature"] as const;
export const CONTRIBUTOR_RANGES = ["week", "month", "all"] as const;

export const DEFAULT_GITHUB_OWNER = "oulkurt";
export const DEFAULT_GITHUB_REPO = "Xtwork-v2-feedback";
export const DEFAULT_PUBLIC_BASE_URL = "https://feedback.skykale.cn";
export const DEFAULT_BOARD_CACHE_TTL_SECONDS = 60;

export const MAX_FEEDBACK_TITLE_LENGTH = 160;
export const MAX_FEEDBACK_BODY_LENGTH = 8000;
export const MAX_FEEDBACK_IMAGES = 4;
export const MAX_FEEDBACK_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 8 * 1024 * 1024;
export const DIAGNOSTIC_RETENTION_DAYS = 30;
export const MAX_CONTRIBUTOR_LEADERS = 24;

export const ALLOWED_IMAGE_MIME_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
} as const;

export type AllowedImageMimeType = keyof typeof ALLOWED_IMAGE_MIME_TYPES;

export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number];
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

export type FeedbackImageUploadInput = {
  readonly filename?: string;
  readonly mimeType: string;
  readonly dataUrl: string;
};

export type FeedbackIssueMetadata = {
  readonly v: 1;
  readonly authorName: string;
  readonly installIdHash?: string;
  readonly isCompanyMember: boolean;
  readonly diagnosticId?: string;
  readonly images: ReadonlyArray<string>;
  readonly appVersion?: string;
  readonly platform?: string;
};

export type FeedbackReplyMetadata = {
  readonly v: 1;
  readonly authorName: string;
  readonly installIdHash?: string;
  readonly isCompanyMember: boolean;
};

export type InternalFeedbackRecord = {
  readonly item: FeedbackItem;
  readonly ownerInstallIdHash?: string;
};

export type CachedBoardPayload = {
  readonly endpointUrl: string;
  readonly repository: string;
  readonly records: ReadonlyArray<InternalFeedbackRecord>;
  readonly counts: Readonly<Record<FeedbackStatus, number>>;
  readonly contributors: Readonly<Record<ContributorRange, ContributorBucket>>;
  readonly changelog: ReadonlyArray<ChangelogEntry>;
  readonly syncedAt: string;
};

export interface Env {
  FEEDBACK_KV: KVNamespace;
  FEEDBACK_R2: R2Bucket;
  FEEDBACK_COORDINATOR?: DurableObjectNamespace;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  PUBLIC_BASE_URL?: string;
  GITHUB_TOKEN?: string;
  GITHUB_APP_ID?: string;
  GITHUB_APP_INSTALLATION_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  GITHUB_WEBHOOK_SECRET?: string;
  INSTALL_ID_SALT?: string;
  MAINTAINER_LOGINS?: string;
  ALLOWED_ORIGINS?: string;
  BOARD_CACHE_TTL_SECONDS?: string;
  REQUIRE_PUBLIC_LABEL?: string;
  SIGNOFF_LOCK_TTL_MS?: string;
  SIGNOFF_DEADLINE_MS?: string;
}

export type RateLimitAction = "feedback" | "replies" | "signoff" | "diagnostics" | "refresh";

export type RateLimitBucketRequest = {
  readonly key: string;
  readonly limit: number;
  readonly windowSeconds: number;
};

export type RateLimitDecision = {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  readonly resetAtSeconds: number;
  readonly retryAfterSeconds: number;
};
