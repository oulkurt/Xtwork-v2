import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { isFeedbackCategory, type FeedbackCategory } from "./xtworkFeedback.ts";

export interface TodoCreateActionReceipt {
  readonly kind: "todo__create";
  readonly id: string;
  readonly title: string;
  readonly createdAt: string;
  readonly due?: string;
  readonly time?: string;
  readonly reminderAt?: string;
}

export interface CalendarCreateActionReceipt {
  readonly kind: "calendar__create";
  readonly id: string;
  readonly title: string;
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startAt: string;
  readonly endAt: string;
  readonly timeZone: string;
  readonly location?: string;
  readonly reminderAt?: string;
  readonly defaultDurationApplied?: boolean;
  readonly createdAt: string;
}

export interface ObsidianWriteActionReceipt {
  readonly kind: "obsidian__write";
  readonly written: boolean;
  readonly conflict: boolean;
  readonly path: string;
  readonly sha256?: string;
  readonly currentSha256?: string;
}

export interface FeedbackDraftActionReceipt {
  readonly kind: "app__prepare_feedback";
  readonly draftId: string;
  readonly category: FeedbackCategory;
  readonly title: string;
  readonly bodyPreview: string;
  readonly threadId?: string;
  readonly attachSession: boolean;
  readonly createdAt: string;
}

export type PluginActionReceipt =
  | TodoCreateActionReceipt
  | CalendarCreateActionReceipt
  | ObsidianWriteActionReceipt
  | FeedbackDraftActionReceipt;

export const isTodoId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9-]{1,100}$/u.test(value);

const isPluginRecordId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z0-9_-]{1,128}$/u.test(value);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

export function readPluginActionReceipt(
  item: OrchestrationV2TurnItem | undefined,
): PluginActionReceipt | null {
  if (
    item?.type !== "dynamic_tool" ||
    item.status !== "completed" ||
    typeof item.output !== "object" ||
    item.output === null ||
    !("structuredContent" in item.output)
  ) {
    return null;
  }
  const result = asRecord(item.output.structuredContent);
  if (!result) return null;

  if (item.toolName === "mcp__t3-code__todo__create") {
    if (
      !isTodoId(result.id) ||
      typeof result.title !== "string" ||
      typeof result.createdAt !== "string" ||
      result.undone === true
    ) {
      return null;
    }
    return {
      kind: "todo__create",
      id: result.id,
      title: result.title,
      createdAt: result.createdAt,
      ...(typeof result.due === "string" && result.due ? { due: result.due } : {}),
      ...(typeof result.time === "string" && result.time ? { time: result.time } : {}),
      ...(typeof result.reminderAt === "string" && result.reminderAt
        ? { reminderAt: result.reminderAt }
        : {}),
    };
  }

  if (item.toolName === "mcp__t3-code__calendar__create") {
    if (
      !isPluginRecordId(result.id) ||
      typeof result.title !== "string" ||
      typeof result.createdAt !== "string" ||
      result.undone === true ||
      typeof result.allDay !== "boolean" ||
      typeof result.startDate !== "string" ||
      typeof result.startAt !== "string" ||
      typeof result.endAt !== "string" ||
      typeof result.timeZone !== "string"
    ) {
      return null;
    }
    return {
      kind: "calendar__create",
      id: result.id,
      title: result.title,
      allDay: result.allDay,
      startDate: result.startDate,
      startAt: result.startAt,
      endAt: result.endAt,
      timeZone: result.timeZone,
      ...(typeof result.location === "string" && result.location
        ? { location: result.location }
        : {}),
      ...(typeof result.reminderAt === "string" && result.reminderAt
        ? { reminderAt: result.reminderAt }
        : {}),
      ...(result.defaultDurationApplied === true ? { defaultDurationApplied: true } : {}),
      createdAt: result.createdAt,
    };
  }

  if (item.toolName === "mcp__t3-code__obsidian__write") {
    if (
      typeof result.written !== "boolean" ||
      typeof result.path !== "string" ||
      result.path.length === 0
    ) {
      return null;
    }
    if (result.written && typeof result.sha256 !== "string") {
      return null;
    }
    if (!result.written && typeof result.currentSha256 !== "string") {
      return null;
    }
    return {
      kind: "obsidian__write",
      written: result.written,
      conflict: result.conflict === true || !result.written,
      path: result.path,
      ...(typeof result.sha256 === "string" ? { sha256: result.sha256 } : {}),
      ...(typeof result.currentSha256 === "string"
        ? { currentSha256: result.currentSha256 }
        : {}),
    };
  }

  if (item.toolName === "mcp__t3-code__app__prepare_feedback") {
    if (
      !isPluginRecordId(result.draftId) ||
      !isFeedbackCategory(result.category) ||
      typeof result.title !== "string" ||
      result.title.trim().length === 0 ||
      typeof result.bodyPreview !== "string" ||
      typeof result.attachSession !== "boolean" ||
      typeof result.createdAt !== "string" ||
      result.createdAt.trim().length === 0
    ) {
      return null;
    }
    if (
      result.threadId !== undefined &&
      result.threadId !== null &&
      typeof result.threadId !== "string"
    ) {
      return null;
    }
    const threadId = typeof result.threadId === "string" ? result.threadId.trim() : "";
    return {
      kind: "app__prepare_feedback",
      draftId: result.draftId,
      category: result.category,
      title: result.title,
      bodyPreview: result.bodyPreview,
      ...(threadId.length > 0 ? { threadId } : {}),
      attachSession: result.attachSession,
      createdAt: result.createdAt,
    };
  }

  return null;
}
