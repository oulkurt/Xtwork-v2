// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalDateInEffect:off globalJsonInEffect:off effectTryWithoutCatch:off globalErrorInEffectCatch:off globalErrorInEffectFailure:off effectFnOpportunity:off deterministicKeys:off matchBooleanToIsSuccess:off
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import { randomUUID } from "node:crypto";
import { imError } from "./XtworkImSecurity.ts";

export type ItemStatus = "open" | "in_progress" | "waiting_user" | "snoozed" | "done" | "cancelled";
export type ItemPriority = "low" | "normal" | "high" | "urgent";
export type ItemActorKind = "owner" | "navigator" | "auto" | "patrol" | "system";
export type ItemMailState = "none" | "owed" | "sent";

export interface NavigatorItemLinkRecord {
  readonly id: string;
  readonly itemId: string;
  readonly linkKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly createdAt: number;
}

export interface NavigatorItemRecord {
  readonly id: string;
  readonly leaderId: string;
  readonly title: string;
  readonly description: string;
  readonly doneMeans: string;
  readonly status: ItemStatus;
  readonly priority: ItemPriority;
  readonly version: number;
  readonly othersLastEventId: number;
  readonly snoozedUntil: number | null;
  readonly cancelledBy: string | null;
  readonly sourceOrigin: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly links: readonly NavigatorItemLinkRecord[];
  readonly latestEventSeq: number;
  readonly owedMailCount: number;
}

export interface NavigatorItemEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly itemId: string;
  readonly leaderId: string;
  readonly action: string;
  readonly actorKind: ItemActorKind;
  readonly actorRunId: string | null;
  readonly payloadJson: string;
  readonly mail: ItemMailState;
  readonly createdAt: number;
}

export interface NavigatorItemsSummary {
  readonly openCount: number;
  readonly inProgressCount: number;
  readonly waitingUserCount: number;
  readonly snoozedCount: number;
  readonly doneCount: number;
  readonly cancelledCount: number;
  readonly owedMailCount: number;
}

export type ItemTransitionValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type ItemUpdateOutcome =
  | { readonly ok: true; readonly item: NavigatorItemRecord; readonly event: NavigatorItemEventRecord }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly currentVersion?: number };

export function sanitizeItemStatus(raw: unknown, fallback: ItemStatus = "open"): ItemStatus {
  if (
    raw === "open" ||
    raw === "in_progress" ||
    raw === "waiting_user" ||
    raw === "snoozed" ||
    raw === "done" ||
    raw === "cancelled"
  ) {
    return raw;
  }
  return fallback;
}

export function sanitizeItemPriority(raw: unknown, fallback: ItemPriority = "normal"): ItemPriority {
  if (raw === "low" || raw === "normal" || raw === "high" || raw === "urgent") {
    return raw;
  }
  return fallback;
}

export function validateItemTransition(input: {
  readonly currentStatus: ItemStatus;
  readonly nextStatus: ItemStatus;
  readonly cancelledBy: string | null;
  readonly actorKind: ItemActorKind;
  readonly snoozedUntil: number | null;
  readonly nowMs: number;
}): ItemTransitionValidation {
  if (input.currentStatus === "cancelled" && input.cancelledBy === "owner" && input.actorKind !== "owner") {
    return {
      ok: false,
      code: "owner_cancelled_locked",
      message: "Owner 已取消该事项，模型或后台任务不可重开。",
    };
  }
  if (input.nextStatus === "snoozed") {
    if (input.snoozedUntil === null || !Number.isFinite(input.snoozedUntil) || input.snoozedUntil <= input.nowMs) {
      return {
        ok: false,
        code: "invalid_snooze_until",
        message: "延后唤醒时间必须晚于当前时间。",
      };
    }
  }
  return { ok: true };
}

type ItemRow = {
  readonly id: string;
  readonly leaderId: string;
  readonly title: string;
  readonly description: string;
  readonly doneMeans: string;
  readonly status: string;
  readonly priority: string;
  readonly version: number;
  readonly othersLastEventId: number;
  readonly snoozedUntil: number | null;
  readonly cancelledBy: string | null;
  readonly sourceOrigin: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly closedAt: number | null;
  readonly latestEventSeq?: number | null;
  readonly owedMailCount?: number | null;
};

type LinkRow = {
  readonly id: string;
  readonly itemId: string;
  readonly linkKind: string;
  readonly targetId: string;
  readonly label: string;
  readonly createdAt: number;
};

type EventRow = {
  readonly seq: number;
  readonly eventId: string;
  readonly itemId: string;
  readonly leaderId: string;
  readonly action: string;
  readonly actorKind: string;
  readonly actorRunId: string | null;
  readonly payloadJson: string;
  readonly mail: string;
  readonly createdAt: number;
};

function rowToLink(row: LinkRow): NavigatorItemLinkRecord {
  return {
    id: row.id,
    itemId: row.itemId,
    linkKind: row.linkKind,
    targetId: row.targetId,
    label: row.label,
    createdAt: Number(row.createdAt),
  };
}

function rowToEvent(row: EventRow): NavigatorItemEventRecord {
  const actorKind: ItemActorKind =
    row.actorKind === "owner" ||
    row.actorKind === "navigator" ||
    row.actorKind === "auto" ||
    row.actorKind === "patrol" ||
    row.actorKind === "system"
      ? row.actorKind
      : "system";
  const mail: ItemMailState = row.mail === "owed" || row.mail === "sent" ? row.mail : "none";
  return {
    seq: Number(row.seq),
    eventId: row.eventId,
    itemId: row.itemId,
    leaderId: row.leaderId,
    action: row.action,
    actorKind,
    actorRunId: row.actorRunId,
    payloadJson: row.payloadJson,
    mail,
    createdAt: Number(row.createdAt),
  };
}

function rowToItem(row: ItemRow, links: readonly NavigatorItemLinkRecord[] = []): NavigatorItemRecord {
  return {
    id: row.id,
    leaderId: row.leaderId,
    title: row.title,
    description: row.description,
    doneMeans: row.doneMeans,
    status: sanitizeItemStatus(row.status),
    priority: sanitizeItemPriority(row.priority),
    version: Number(row.version),
    othersLastEventId: Number(row.othersLastEventId ?? 0),
    snoozedUntil: row.snoozedUntil === null || row.snoozedUntil === undefined ? null : Number(row.snoozedUntil),
    cancelledBy: row.cancelledBy ?? null,
    sourceOrigin: row.sourceOrigin,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    closedAt: row.closedAt === null || row.closedAt === undefined ? null : Number(row.closedAt),
    links,
    latestEventSeq: Number(row.latestEventSeq ?? 0),
    owedMailCount: Number(row.owedMailCount ?? 0),
  };
}

export const makeNavigatorItemsStore = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_items (
    id TEXT PRIMARY KEY,
    leader_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    done_means TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    priority TEXT NOT NULL DEFAULT 'normal',
    version INTEGER NOT NULL DEFAULT 1,
    others_last_event_id INTEGER NOT NULL DEFAULT 0,
    snoozed_until INTEGER,
    cancelled_by TEXT,
    source_origin TEXT NOT NULL DEFAULT 'desktop_user',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    closed_at INTEGER
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_items_leader_status
    ON xtwork_items(leader_id, status, updated_at DESC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_items_snoozed
    ON xtwork_items(status, snoozed_until)`;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_item_links (
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    link_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE(item_id, link_kind, target_id)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_item_links_item
    ON xtwork_item_links(item_id)`;

  yield* sql`CREATE TABLE IF NOT EXISTS xtwork_item_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    item_id TEXT NOT NULL,
    leader_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_run_id TEXT,
    payload_json TEXT NOT NULL,
    mail TEXT NOT NULL DEFAULT 'none',
    created_at INTEGER NOT NULL
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_item_events_item
    ON xtwork_item_events(item_id, seq ASC)`;
  yield* sql`CREATE INDEX IF NOT EXISTS idx_xtwork_item_events_mail
    ON xtwork_item_events(leader_id, mail, seq ASC)`;

  const loadLinksForItems = (itemIds: readonly string[]) =>
    itemIds.length === 0
      ? Effect.succeed(new Map<string, NavigatorItemLinkRecord[]>())
      : sql<LinkRow>`
          SELECT id, item_id AS "itemId", link_kind AS "linkKind", target_id AS "targetId", label, created_at AS "createdAt"
          FROM xtwork_item_links
          WHERE ${sql.in("item_id", itemIds)}
          ORDER BY created_at ASC
        `.pipe(
          Effect.map((rows) => {
            const grouped = new Map<string, NavigatorItemLinkRecord[]>();
            for (const row of rows) {
              const bucket = grouped.get(row.itemId) ?? [];
              bucket.push(rowToLink(row));
              grouped.set(row.itemId, bucket);
            }
            return grouped;
          }),
        );

  const fetchItemRow = (itemId: string) =>
    sql<ItemRow>`
      SELECT i.id, i.leader_id AS "leaderId", i.title, i.description, i.done_means AS "doneMeans",
        i.status, i.priority, i.version, i.others_last_event_id AS "othersLastEventId",
        i.snoozed_until AS "snoozedUntil", i.cancelled_by AS "cancelledBy",
        i.source_origin AS "sourceOrigin", i.created_at AS "createdAt",
        i.updated_at AS "updatedAt", i.closed_at AS "closedAt",
        COALESCE((SELECT MAX(seq) FROM xtwork_item_events e WHERE e.item_id = i.id), 0) AS "latestEventSeq",
        COALESCE((SELECT COUNT(*) FROM xtwork_item_events e WHERE e.item_id = i.id AND e.mail = 'owed'), 0) AS "owedMailCount"
      FROM xtwork_items i
      WHERE i.id = ${itemId}
      LIMIT 1
    `.pipe(Effect.map(([row]) => row));

  const getItem = Effect.fnUntraced(function* (itemId: string) {
    const row = yield* fetchItemRow(itemId);
    if (!row) return undefined;
    const linksByItem = yield* loadLinksForItems([itemId]);
    return rowToItem(row, linksByItem.get(itemId) ?? []);
  });

  const listItems = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly statuses?: readonly ItemStatus[];
    readonly includeClosed?: boolean;
    readonly excludeSourceOrigin?: string;
    readonly updatedAfter?: number;
    readonly updatedAfterCursor?: { readonly updatedAt: number; readonly id: string };
    readonly orderByUpdatedAsc?: boolean;
    readonly limit?: number;
  }) {
    const limit = Math.max(1, Math.min(input.limit ?? 100, 200));
    const statuses =
      input.statuses && input.statuses.length > 0
        ? input.statuses
        : input.includeClosed
          ? undefined
          : (["open", "in_progress", "waiting_user", "snoozed"] as const);
    const whereClause = sql.and([
      sql`i.leader_id = ${input.leaderId}`,
      ...(statuses !== undefined && statuses.length > 0 ? [sql.in("i.status", statuses)] : []),
      ...(input.excludeSourceOrigin !== undefined
        ? [sql`i.source_origin != ${input.excludeSourceOrigin}`]
        : []),
      ...(input.updatedAfterCursor !== undefined
        ? [
            sql`(i.updated_at > ${input.updatedAfterCursor.updatedAt} OR (i.updated_at = ${input.updatedAfterCursor.updatedAt} AND i.id > ${input.updatedAfterCursor.id}))`,
          ]
        : input.updatedAfter !== undefined
          ? [sql`i.updated_at > ${input.updatedAfter}`]
          : []),
    ]);
    const rows = input.orderByUpdatedAsc
      ? yield* sql<ItemRow>`
          SELECT i.id, i.leader_id AS "leaderId", i.title, i.description, i.done_means AS "doneMeans",
            i.status, i.priority, i.version, i.others_last_event_id AS "othersLastEventId",
            i.snoozed_until AS "snoozedUntil", i.cancelled_by AS "cancelledBy",
            i.source_origin AS "sourceOrigin", i.created_at AS "createdAt",
            i.updated_at AS "updatedAt", i.closed_at AS "closedAt",
            COALESCE((SELECT MAX(seq) FROM xtwork_item_events e WHERE e.item_id = i.id), 0) AS "latestEventSeq",
            COALESCE((SELECT COUNT(*) FROM xtwork_item_events e WHERE e.item_id = i.id AND e.mail = 'owed'), 0) AS "owedMailCount"
          FROM xtwork_items i
          WHERE ${whereClause}
          ORDER BY i.updated_at ASC, i.id ASC
          LIMIT ${limit}
        `
      : yield* sql<ItemRow>`
          SELECT i.id, i.leader_id AS "leaderId", i.title, i.description, i.done_means AS "doneMeans",
            i.status, i.priority, i.version, i.others_last_event_id AS "othersLastEventId",
            i.snoozed_until AS "snoozedUntil", i.cancelled_by AS "cancelledBy",
            i.source_origin AS "sourceOrigin", i.created_at AS "createdAt",
            i.updated_at AS "updatedAt", i.closed_at AS "closedAt",
            COALESCE((SELECT MAX(seq) FROM xtwork_item_events e WHERE e.item_id = i.id), 0) AS "latestEventSeq",
            COALESCE((SELECT COUNT(*) FROM xtwork_item_events e WHERE e.item_id = i.id AND e.mail = 'owed'), 0) AS "owedMailCount"
          FROM xtwork_items i
          WHERE ${whereClause}
          ORDER BY
            CASE i.status
              WHEN 'waiting_user' THEN 0
              WHEN 'in_progress' THEN 1
              WHEN 'open' THEN 2
              WHEN 'snoozed' THEN 3
              ELSE 4
            END,
            i.updated_at DESC
          LIMIT ${limit}
        `;
    const linksByItem = yield* loadLinksForItems(rows.map((r) => r.id));
    return rows.map((row) => rowToItem(row, linksByItem.get(row.id) ?? []));
  });

  const getItemEvents = Effect.fnUntraced(function* (
    itemId: string,
    options?: { readonly afterSeq?: number; readonly limit?: number },
  ) {
    const afterSeq = options?.afterSeq ?? 0;
    const limit = Math.max(1, Math.min(options?.limit ?? 100, 500));
    const rows = yield* sql<EventRow>`
      SELECT seq, event_id AS "eventId", item_id AS "itemId", leader_id AS "leaderId",
        action, actor_kind AS "actorKind", actor_run_id AS "actorRunId",
        payload_json AS "payloadJson", mail, created_at AS "createdAt"
      FROM xtwork_item_events
      WHERE item_id = ${itemId} AND seq > ${afterSeq}
      ORDER BY seq ASC
      LIMIT ${limit}
    `;
    return rows.map(rowToEvent);
  });

  const insertEventRow = (input: {
    readonly itemId: string;
    readonly leaderId: string;
    readonly action: string;
    readonly actorKind: ItemActorKind;
    readonly actorRunId: string | null;
    readonly payload: unknown;
    readonly mail: ItemMailState;
    readonly now: number;
  }) =>
    Effect.gen(function* () {
      const eventId = `ievt-${randomUUID().slice(0, 12)}`;
      const payloadJson = JSON.stringify(input.payload ?? {});
      const [row] = yield* sql<EventRow>`
        INSERT INTO xtwork_item_events (
          event_id, item_id, leader_id, action, actor_kind, actor_run_id, payload_json, mail, created_at
        ) VALUES (
          ${eventId}, ${input.itemId}, ${input.leaderId}, ${input.action}, ${input.actorKind},
          ${input.actorRunId}, ${payloadJson}, ${input.mail}, ${input.now}
        )
        RETURNING seq, event_id AS "eventId", item_id AS "itemId", leader_id AS "leaderId",
          action, actor_kind AS "actorKind", actor_run_id AS "actorRunId",
          payload_json AS "payloadJson", mail, created_at AS "createdAt"
      `;
      const event = rowToEvent(row!);
      if (input.actorKind !== "navigator") {
        yield* sql`
          UPDATE xtwork_items
          SET others_last_event_id = ${event.seq}
          WHERE id = ${input.itemId}
        `;
      }
      return event;
    });

  const createItem = Effect.fnUntraced(function* (input: {
    readonly id?: string;
    readonly leaderId: string;
    readonly title: string;
    readonly description?: string;
    readonly doneMeans: string;
    readonly priority?: ItemPriority;
    readonly status?: ItemStatus;
    readonly snoozedUntil?: number | null;
    readonly actorKind?: ItemActorKind;
    readonly actorRunId?: string | null;
    readonly sourceOrigin?: string;
    readonly sourcePatrolId?: string;
    readonly mail?: ItemMailState;
    readonly links?: readonly { readonly linkKind: string; readonly targetId: string; readonly label?: string }[];
  }) {
    const title = input.title.trim();
    const doneMeans = input.doneMeans.trim();
    if (!title) return yield* imError("事项标题不能为空。");
    if (!doneMeans) return yield* imError("事项必须填写完成标准（done_means）。");
    const status = sanitizeItemStatus(input.status, "open");
    const priority = sanitizeItemPriority(input.priority, "normal");
    const actorKind = input.actorKind ?? "navigator";
    const now = Date.now();
    const snoozedUntil = status === "snoozed" ? (input.snoozedUntil ?? null) : null;
    const validation = validateItemTransition({
      currentStatus: "open",
      nextStatus: status,
      cancelledBy: null,
      actorKind,
      snoozedUntil,
      nowMs: now,
    });
    if (!validation.ok) return yield* imError(validation.message);

    const itemId = input.id?.trim() || `item-${randomUUID().slice(0, 10)}`;
    const closedAt = status === "done" || status === "cancelled" ? now : null;
    const cancelledBy = status === "cancelled" ? (actorKind === "owner" ? "owner" : "system") : null;
    const description = (input.description ?? "").trim();
    const mail: ItemMailState =
      input.mail ?? (status === "waiting_user" ? "owed" : "none");

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO xtwork_items (
            id, leader_id, title, description, done_means, status, priority, version,
            others_last_event_id, snoozed_until, cancelled_by, source_origin, created_at, updated_at, closed_at
          ) VALUES (
            ${itemId}, ${input.leaderId}, ${title}, ${description}, ${doneMeans}, ${status}, ${priority}, 1,
            0, ${snoozedUntil}, ${cancelledBy}, ${input.sourceOrigin ?? "desktop_user"}, ${now}, ${now}, ${closedAt}
          )
        `;
        if (input.links && input.links.length > 0) {
          for (const link of input.links) {
            if (!link.linkKind.trim() || !link.targetId.trim()) continue;
            yield* sql`
              INSERT OR IGNORE INTO xtwork_item_links (
                id, item_id, link_kind, target_id, label, created_at
              ) VALUES (
                ${`ilink-${randomUUID().slice(0, 10)}`}, ${itemId}, ${link.linkKind.trim()},
                ${link.targetId.trim()}, ${(link.label ?? "").trim()}, ${now}
              )
            `;
          }
        }
        const event = yield* insertEventRow({
          itemId,
          leaderId: input.leaderId,
          action: "created",
          actorKind,
          actorRunId: input.actorRunId ?? null,
          payload: {
            title,
            doneMeans,
            status,
            priority,
            ...(input.sourcePatrolId ? { sourcePatrolId: input.sourcePatrolId } : {}),
          },
          mail,
          now,
        });
        const item = (yield* getItem(itemId))!;
        return { item, event };
      }),
    );
  });

  const updateItem = Effect.fnUntraced(function* (input: {
    readonly itemId: string;
    readonly leaderId: string;
    readonly expectedVersion: number;
    readonly patch: Partial<{
      readonly title: string;
      readonly description: string;
      readonly doneMeans: string;
      readonly status: ItemStatus;
      readonly priority: ItemPriority;
      readonly snoozedUntil: number | null;
    }>;
    readonly note?: string;
    readonly action?: string;
    readonly actorKind?: ItemActorKind;
    readonly actorRunId?: string | null;
    readonly mail?: ItemMailState;
  }) {
    const now = Date.now();
    const actorKind = input.actorKind ?? "navigator";
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const current = yield* fetchItemRow(input.itemId);
        if (!current || current.leaderId !== input.leaderId) {
          return {
            ok: false as const,
            code: "not_found",
            message: "找不到对应的事项。",
          };
        }
        if (Number(current.version) !== input.expectedVersion) {
          return {
            ok: false as const,
            code: "version_conflict",
            message: `事项版本冲突（期望 v${input.expectedVersion}，实际 v${current.version}），请刷新后重试。`,
            currentVersion: Number(current.version),
          };
        }

        const currentStatus = sanitizeItemStatus(current.status);
        const nextStatus =
          input.patch.status !== undefined ? sanitizeItemStatus(input.patch.status) : currentStatus;
        const nextSnoozedUntil =
          nextStatus === "snoozed"
            ? input.patch.snoozedUntil !== undefined
              ? input.patch.snoozedUntil
              : current.snoozedUntil !== null
                ? Number(current.snoozedUntil)
                : null
            : null;
        const transition = validateItemTransition({
          currentStatus,
          nextStatus,
          cancelledBy: current.cancelledBy ?? null,
          actorKind,
          snoozedUntil: nextSnoozedUntil,
          nowMs: now,
        });
        if (!transition.ok) {
          return {
            ok: false as const,
            code: transition.code,
            message: transition.message,
            currentVersion: Number(current.version),
          };
        }

        const nextTitle =
          input.patch.title !== undefined ? input.patch.title.trim() : current.title;
        const nextDescription =
          input.patch.description !== undefined ? input.patch.description.trim() : current.description;
        const nextDoneMeans =
          input.patch.doneMeans !== undefined ? input.patch.doneMeans.trim() : current.doneMeans;
        if (!nextTitle || !nextDoneMeans) {
          return {
            ok: false as const,
            code: "invalid_item",
            message: "事项标题与完成标准（done_means）不能为空。",
          };
        }
        const nextPriority =
          input.patch.priority !== undefined
            ? sanitizeItemPriority(input.patch.priority)
            : sanitizeItemPriority(current.priority);
        const nextCancelledBy =
          nextStatus === "cancelled"
            ? actorKind === "owner"
              ? "owner"
              : (current.cancelledBy ?? "system")
            : null;
        const nextClosedAt =
          nextStatus === "done" || nextStatus === "cancelled"
            ? (current.closedAt !== null ? Number(current.closedAt) : now)
            : null;
        const nextVersion = Number(current.version) + 1;

        const [updatedRow] = yield* sql<ItemRow>`
          UPDATE xtwork_items SET
            title = ${nextTitle},
            description = ${nextDescription},
            done_means = ${nextDoneMeans},
            status = ${nextStatus},
            priority = ${nextPriority},
            version = ${nextVersion},
            snoozed_until = ${nextSnoozedUntil},
            cancelled_by = ${nextCancelledBy},
            updated_at = ${now},
            closed_at = ${nextClosedAt}
          WHERE id = ${input.itemId} AND leader_id = ${input.leaderId} AND version = ${input.expectedVersion}
          RETURNING id
        `;
        if (!updatedRow) {
          return {
            ok: false as const,
            code: "version_conflict",
            message: "事项已被并发修改，请刷新后重试。",
          };
        }

        const action =
          input.action ??
          (nextStatus !== currentStatus
            ? nextStatus === "snoozed"
              ? "snoozed"
              : nextStatus === "cancelled"
                ? "cancelled"
                : nextStatus === "done"
                  ? "completed"
                  : "status_changed"
            : "updated");
        const mail: ItemMailState =
          input.mail ??
          (nextStatus === "waiting_user" && currentStatus !== "waiting_user"
            ? "owed"
            : actorKind === "owner" && nextStatus !== currentStatus
              ? "owed"
              : "none");

        const changes: Record<string, { readonly from: unknown; readonly to: unknown }> = {};
        if (nextTitle !== current.title) {
          changes.title = { from: current.title, to: nextTitle };
        }
        if (nextDescription !== current.description) {
          changes.description = { from: current.description, to: nextDescription };
        }
        if (nextDoneMeans !== current.doneMeans) {
          changes.doneMeans = { from: current.doneMeans, to: nextDoneMeans };
        }
        if (nextStatus !== currentStatus) {
          changes.status = { from: currentStatus, to: nextStatus };
        }
        if (nextPriority !== sanitizeItemPriority(current.priority)) {
          changes.priority = { from: sanitizeItemPriority(current.priority), to: nextPriority };
        }
        const prevSnoozed = current.snoozedUntil !== null ? Number(current.snoozedUntil) : null;
        if (nextSnoozedUntil !== prevSnoozed) {
          changes.snoozedUntil = { from: prevSnoozed, to: nextSnoozedUntil };
        }
        if (nextCancelledBy !== (current.cancelledBy ?? null)) {
          changes.cancelledBy = { from: current.cancelledBy ?? null, to: nextCancelledBy };
        }

        const event = yield* insertEventRow({
          itemId: input.itemId,
          leaderId: input.leaderId,
          action,
          actorKind,
          actorRunId: input.actorRunId ?? null,
          payload: {
            fromStatus: currentStatus,
            toStatus: nextStatus,
            ...(nextSnoozedUntil !== null ? { snoozedUntil: nextSnoozedUntil } : {}),
            ...(Object.keys(changes).length > 0 ? { changes } : {}),
            ...(input.note ? { note: input.note } : {}),
          },
          mail,
          now,
        });
        const item = (yield* getItem(input.itemId))!;
        return { ok: true as const, item, event };
      }),
    );
  });

  const snoozeItem = (input: {
    readonly itemId: string;
    readonly leaderId: string;
    readonly expectedVersion: number;
    readonly snoozedUntil: number;
    readonly reason?: string;
    readonly actorKind?: ItemActorKind;
    readonly actorRunId?: string | null;
  }) =>
    updateItem({
      itemId: input.itemId,
      leaderId: input.leaderId,
      expectedVersion: input.expectedVersion,
      patch: { status: "snoozed", snoozedUntil: input.snoozedUntil },
      ...(input.reason ? { note: input.reason } : {}),
      action: "snoozed",
      ...(input.actorKind ? { actorKind: input.actorKind } : {}),
      ...(input.actorRunId !== undefined ? { actorRunId: input.actorRunId } : {}),
      mail: "none",
    });

  const addItemLink = Effect.fnUntraced(function* (input: {
    readonly itemId: string;
    readonly leaderId: string;
    readonly expectedVersion: number;
    readonly linkKind: string;
    readonly targetId: string;
    readonly label?: string;
    readonly actorKind?: ItemActorKind;
    readonly actorRunId?: string | null;
  }) {
    const now = Date.now();
    const linkKind = input.linkKind.trim();
    const targetId = input.targetId.trim();
    if (!linkKind || !targetId) {
      return yield* imError("关联类型与目标标识不能为空。");
    }
    if (
      typeof input.expectedVersion !== "number" ||
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 1
    ) {
      return yield* imError("关联事项必须提供有效的整数 expectedVersion。");
    }
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const existing = yield* fetchItemRow(input.itemId);
        if (!existing || existing.leaderId !== input.leaderId) {
          return yield* imError("找不到对应的事项。");
        }
        const [casRow] = yield* sql<{ readonly id: string }>`
          UPDATE xtwork_items
          SET version = version + 1, updated_at = ${now}
          WHERE id = ${input.itemId} AND leader_id = ${input.leaderId} AND version = ${input.expectedVersion}
          RETURNING id
        `;
        if (!casRow) {
          return yield* imError(
            `事项版本冲突（期望 v${input.expectedVersion}，实际 v${existing.version}），请刷新后重试。`,
          );
        }
        yield* sql`
          INSERT INTO xtwork_item_links (
            id, item_id, link_kind, target_id, label, created_at
          ) VALUES (
            ${`ilink-${randomUUID().slice(0, 10)}`}, ${input.itemId}, ${linkKind}, ${targetId}, ${(input.label ?? "").trim()}, ${now}
          )
          ON CONFLICT(item_id, link_kind, target_id) DO UPDATE SET
            label = CASE WHEN excluded.label != '' THEN excluded.label ELSE xtwork_item_links.label END
        `;
        yield* insertEventRow({
          itemId: input.itemId,
          leaderId: input.leaderId,
          action: "linked",
          actorKind: input.actorKind ?? "navigator",
          actorRunId: input.actorRunId ?? null,
          payload: { linkKind, targetId, label: input.label ?? "" },
          mail: "none",
          now,
        });
        return (yield* getItem(input.itemId))!;
      }),
    );
  });

  const appendFlagEvent = Effect.fnUntraced(function* (input: {
    readonly leaderId: string;
    readonly itemId?: string;
    readonly title?: string;
    readonly doneMeans?: string;
    readonly summary: string;
    readonly action?: string;
    readonly actorKind?: ItemActorKind;
    readonly actorRunId?: string | null;
    readonly sourcePatrolId?: string;
    readonly mail?: ItemMailState;
    readonly preserveStatus?: boolean;
  }) {
    const now = Date.now();
    const actorKind = input.actorKind ?? "auto";
    const mail: ItemMailState = input.mail ?? "owed";
    if (input.itemId) {
      return yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* fetchItemRow(input.itemId!);
          if (!existing || existing.leaderId !== input.leaderId) {
            return undefined;
          }
          const currentStatus = sanitizeItemStatus(existing.status);
          const nextStatus: ItemStatus = input.preserveStatus
            ? currentStatus
            : currentStatus === "cancelled" && existing.cancelledBy === "owner" && actorKind !== "owner"
              ? "cancelled"
              : currentStatus === "open" || currentStatus === "in_progress"
                ? "waiting_user"
                : currentStatus;
          if (nextStatus !== currentStatus) {
            yield* sql`
              UPDATE xtwork_items
              SET status = ${nextStatus}, version = version + 1, updated_at = ${now}
              WHERE id = ${existing.id}
            `;
          }
          const event = yield* insertEventRow({
            itemId: existing.id,
            leaderId: input.leaderId,
            action: input.action ?? "flagged",
            actorKind,
            actorRunId: input.actorRunId ?? null,
            payload: {
              summary: input.summary,
              ...(input.sourcePatrolId ? { sourcePatrolId: input.sourcePatrolId } : {}),
            },
            mail,
            now,
          });
          const item = (yield* getItem(existing.id))!;
          return { item, event };
        }),
      );
    }
    const title = (input.title ?? input.summary).trim().slice(0, 120) || "待确认事项";
    const doneMeans = (input.doneMeans ?? "确认处理方案并完成闭环").trim();
    return yield* createItem({
      leaderId: input.leaderId,
      title,
      description: input.summary,
      doneMeans,
      status: "waiting_user",
      priority: "high",
      actorKind,
      actorRunId: input.actorRunId ?? null,
      sourceOrigin: actorKind,
      ...(input.sourcePatrolId ? { sourcePatrolId: input.sourcePatrolId } : {}),
      mail,
    });
  });

  const wakeDueSnoozedItems = Effect.fnUntraced(function* (
    nowMs = Date.now(),
    leaderId?: string,
    guardInTxn?: () => Effect.Effect<boolean, SqlError.SqlError>,
  ) {
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        if (guardInTxn) {
          const allowed = yield* guardInTxn();
          if (!allowed) return [] as NavigatorItemRecord[];
        }
        const dueRows = yield* (leaderId
          ? sql<{ readonly id: string; readonly leaderId: string; readonly version: number }>`
              SELECT id, leader_id AS "leaderId", version
              FROM xtwork_items
              WHERE leader_id = ${leaderId} AND status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ${nowMs}
              ORDER BY snoozed_until ASC
              LIMIT 50
            `
          : sql<{ readonly id: string; readonly leaderId: string; readonly version: number }>`
              SELECT id, leader_id AS "leaderId", version
              FROM xtwork_items
              WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ${nowMs}
              ORDER BY snoozed_until ASC
              LIMIT 50
            `);
        const woken: NavigatorItemRecord[] = [];
        for (const row of dueRows) {
          const outcome = yield* updateItem({
            itemId: row.id,
            leaderId: row.leaderId,
            expectedVersion: Number(row.version),
            patch: { status: "open", snoozedUntil: null },
            note: "到达延后时间，已自动重新激活。",
            action: "unsnoozed",
            actorKind: "system",
            mail: "owed",
          });
          if (outcome.ok) {
            woken.push(outcome.item);
          }
        }
        return woken;
      }),
    );
  });

  const listOwedMailEvents = (leaderId?: string) =>
    (leaderId
      ? sql<EventRow>`
          SELECT seq, event_id AS "eventId", item_id AS "itemId", leader_id AS "leaderId",
            action, actor_kind AS "actorKind", actor_run_id AS "actorRunId",
            payload_json AS "payloadJson", mail, created_at AS "createdAt"
          FROM xtwork_item_events
          WHERE leader_id = ${leaderId} AND mail = 'owed'
          ORDER BY seq ASC
        `
      : sql<EventRow>`
          SELECT seq, event_id AS "eventId", item_id AS "itemId", leader_id AS "leaderId",
            action, actor_kind AS "actorKind", actor_run_id AS "actorRunId",
            payload_json AS "payloadJson", mail, created_at AS "createdAt"
          FROM xtwork_item_events
          WHERE mail = 'owed'
          ORDER BY seq ASC
        `
    ).pipe(Effect.map((rows) => rows.map(rowToEvent)));

  const markMailSent = Effect.fnUntraced(function* (eventIds: readonly string[]) {
    if (eventIds.length === 0) return 0;
    const updated = yield* sql<{ readonly eventId: string }>`
      UPDATE xtwork_item_events
      SET mail = 'sent'
      WHERE mail = 'owed' AND ${sql.in("event_id", eventIds)}
      RETURNING event_id AS "eventId"
    `;
    return updated.length;
  });

  const summarizeAllLeaders = () =>
    sql<{
      readonly leaderId: string;
      readonly openCount: number;
      readonly inProgressCount: number;
      readonly waitingUserCount: number;
      readonly snoozedCount: number;
      readonly doneCount: number;
      readonly cancelledCount: number;
    }>`
      SELECT leader_id AS "leaderId",
        SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS "openCount",
        SUM(CASE WHEN status = 'in_progress' THEN 1 ELSE 0 END) AS "inProgressCount",
        SUM(CASE WHEN status = 'waiting_user' THEN 1 ELSE 0 END) AS "waitingUserCount",
        SUM(CASE WHEN status = 'snoozed' THEN 1 ELSE 0 END) AS "snoozedCount",
        SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS "doneCount",
        SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS "cancelledCount"
      FROM xtwork_items
      GROUP BY leader_id
    `.pipe(
      Effect.flatMap((rows) =>
        sql<{ readonly leaderId: string; readonly owedMailCount: number }>`
          SELECT leader_id AS "leaderId", COUNT(*) AS "owedMailCount"
          FROM xtwork_item_events
          WHERE mail = 'owed'
          GROUP BY leader_id
        `.pipe(
          Effect.map((mailRows) => {
            const mailByLeader = new Map(mailRows.map((m) => [m.leaderId, Number(m.owedMailCount ?? 0)]));
            const map = new Map<string, NavigatorItemsSummary>();
            for (const row of rows) {
              map.set(row.leaderId, {
                openCount: Number(row.openCount ?? 0),
                inProgressCount: Number(row.inProgressCount ?? 0),
                waitingUserCount: Number(row.waitingUserCount ?? 0),
                snoozedCount: Number(row.snoozedCount ?? 0),
                doneCount: Number(row.doneCount ?? 0),
                cancelledCount: Number(row.cancelledCount ?? 0),
                owedMailCount: mailByLeader.get(row.leaderId) ?? 0,
              });
            }
            for (const [leaderId, owedMailCount] of mailByLeader.entries()) {
              if (!map.has(leaderId)) {
                map.set(leaderId, {
                  openCount: 0,
                  inProgressCount: 0,
                  waitingUserCount: 0,
                  snoozedCount: 0,
                  doneCount: 0,
                  cancelledCount: 0,
                  owedMailCount,
                });
              }
            }
            return map;
          }),
        ),
      ),
    );

  const summarizeLeader = (leaderId: string) =>
    summarizeAllLeaders().pipe(
      Effect.map(
        (map): NavigatorItemsSummary =>
          map.get(leaderId) ?? {
            openCount: 0,
            inProgressCount: 0,
            waitingUserCount: 0,
            snoozedCount: 0,
            doneCount: 0,
            cancelledCount: 0,
            owedMailCount: 0,
          },
      ),
    );

  const acknowledgeExternalEvents = (leaderId: string, upToSeq: number) =>
    sql`
      UPDATE xtwork_items
      SET others_last_event_id = CASE WHEN others_last_event_id < ${upToSeq} THEN ${upToSeq} ELSE others_last_event_id END
      WHERE leader_id = ${leaderId}
    `.pipe(Effect.asVoid);

  const acknowledgeExternalEventsForItems = Effect.fnUntraced(function* (
    leaderId: string,
    maxSeqByItemId: ReadonlyMap<string, number>,
  ) {
    if (maxSeqByItemId.size === 0) return;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const [itemId, upToSeq] of maxSeqByItemId.entries()) {
          if (!Number.isFinite(upToSeq) || upToSeq <= 0) continue;
          yield* sql`
            UPDATE xtwork_items
            SET others_last_event_id = CASE WHEN others_last_event_id < ${upToSeq} THEN ${upToSeq} ELSE others_last_event_id END
            WHERE id = ${itemId} AND leader_id = ${leaderId}
          `;
        }
      }),
    );
  });

  return {
    createItem,
    listItems,
    getItem,
    getItemEvents,
    updateItem,
    snoozeItem,
    addItemLink,
    appendFlagEvent,
    wakeDueSnoozedItems,
    listOwedMailEvents,
    markMailSent,
    summarizeAllLeaders,
    summarizeLeader,
    acknowledgeExternalEvents,
    acknowledgeExternalEventsForItems,
  };
});

export type NavigatorItemsStore = Effect.Success<ReturnType<typeof makeNavigatorItemsStore>>;
