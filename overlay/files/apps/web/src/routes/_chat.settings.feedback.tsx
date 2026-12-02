import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";
import {
  XtworkFeedbackBoard,
  type FeedbackBoardIntent,
} from "../components/feedback/XtworkFeedbackBoard";

interface FeedbackRouteSearch {
  readonly compose?: string;
  readonly threadId?: string;
  readonly error?: string;
  readonly draftId?: string;
  readonly item?: string;
}

function readOptionalSearchString(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateFeedbackRouteSearch(search: Record<string, unknown>): FeedbackRouteSearch {
  const compose = readOptionalSearchString(search.compose);
  const threadId = readOptionalSearchString(search.threadId);
  const error = readOptionalSearchString(search.error);
  const draftId = readOptionalSearchString(search.draftId);
  const item = readOptionalSearchString(search.item);
  return {
    ...(compose !== undefined ? { compose } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(draftId !== undefined ? { draftId } : {}),
    ...(item !== undefined ? { item } : {}),
  };
}

function parseItemNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/^#/, "").trim();
  if (!/^\d+$/.test(cleaned)) return undefined;
  const parsed = Number.parseInt(cleaned, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function SettingsFeedbackRoute() {
  const search = Route.useSearch();
  const initialIntent = useMemo<FeedbackBoardIntent | undefined>(() => {
    const compose = search.compose === "1" || search.compose === "true";
    const itemNumber = parseItemNumber(search.item);
    if (
      !compose &&
      !search.threadId &&
      !search.error &&
      !search.draftId &&
      itemNumber === undefined
    ) {
      return undefined;
    }
    return {
      ...(compose ? { compose: true } : {}),
      ...(search.threadId !== undefined ? { threadId: search.threadId } : {}),
      ...(search.error !== undefined ? { error: search.error } : {}),
      ...(search.draftId !== undefined ? { draftId: search.draftId } : {}),
      ...(itemNumber !== undefined ? { itemNumber } : {}),
    };
  }, [search.compose, search.draftId, search.error, search.item, search.threadId]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      <XtworkFeedbackBoard {...(initialIntent ? { initialIntent } : {})} />
    </div>
  );
}

export const Route = createFileRoute("/_chat/settings/feedback")({
  validateSearch: validateFeedbackRouteSearch,
  component: SettingsFeedbackRoute,
});
