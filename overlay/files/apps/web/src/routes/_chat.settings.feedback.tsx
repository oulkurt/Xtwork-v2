import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";
import {
  XtworkFeedbackBoard,
  type FeedbackBoardIntent,
} from "../components/feedback/XtworkFeedbackBoard";

export interface FeedbackRouteSearch {
  readonly compose?: string;
  readonly threadId?: string;
  readonly fromError?: string;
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
  const fromError = readOptionalSearchString(search.fromError);
  const draftId = readOptionalSearchString(search.draftId);
  const item = readOptionalSearchString(search.item);
  return {
    ...(compose !== undefined ? { compose } : {}),
    ...(threadId !== undefined ? { threadId } : {}),
    ...(fromError !== undefined ? { fromError } : {}),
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
    const fromError = search.fromError === "1" || search.fromError === "true";
    const itemNumber = parseItemNumber(search.item);
    if (
      !compose &&
      !search.threadId &&
      !fromError &&
      !search.draftId &&
      itemNumber === undefined
    ) {
      return undefined;
    }
    return {
      ...(compose ? { compose: true } : {}),
      ...(search.threadId !== undefined ? { threadId: search.threadId } : {}),
      ...(fromError ? { fromError: true } : {}),
      ...(search.draftId !== undefined ? { draftId: search.draftId } : {}),
      ...(itemNumber !== undefined ? { itemNumber } : {}),
    };
  }, [search.compose, search.draftId, search.fromError, search.item, search.threadId]);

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
