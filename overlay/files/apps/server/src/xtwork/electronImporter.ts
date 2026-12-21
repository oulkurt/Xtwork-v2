// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PlanningStore } from "./planningStore.ts";
import type { VaultService } from "./vaultService.ts";
import type { VaultSummary } from "./vaultTypes.ts";

export interface ElectronDataSourceInfo {
  readonly sourceDir: string;
  readonly label: string;
  readonly planningDbPath?: string | undefined;
  readonly calendarEventCount: number;
  readonly calendarGroupCount: number;
  readonly tagCount: number;
  readonly calendarReminderCount: number;
  readonly vaultConfigPath?: string | undefined;
  readonly vaultRootPath?: string | undefined;
  readonly vaultDisplayName?: string | undefined;
  readonly vaultInboxPath?: string | undefined;
  readonly vaultAllowAgentWrites?: boolean | undefined;
}

export interface ElectronCalendarImportResult {
  readonly sourceDir: string;
  readonly groupsImported: number;
  readonly tagsImported: number;
  readonly eventsImported: number;
  readonly remindersImported: number;
  readonly skippedExisting: number;
}

export interface ElectronVaultImportResult {
  readonly sourceDir: string;
  readonly summary: VaultSummary;
}

interface RawElectronVaultJson {
  readonly rootPath?: unknown | undefined;
  readonly displayName?: unknown | undefined;
  readonly inboxPath?: unknown | undefined;
  readonly allowAgentWrites?: unknown | undefined;
}

function readElectronVaultMeta(sourceDir: string): {
  readonly vaultConfigPath?: string | undefined;
  readonly vaultRootPath?: string | undefined;
  readonly vaultDisplayName?: string | undefined;
  readonly vaultInboxPath?: string | undefined;
  readonly vaultAllowAgentWrites?: boolean | undefined;
} {
  const vaultJsonPath = join(sourceDir, "vault.json");
  if (existsSync(vaultJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(vaultJsonPath, "utf-8")) as RawElectronVaultJson;
      if (
        typeof parsed.rootPath === "string" &&
        parsed.rootPath.trim().length > 0 &&
        existsSync(parsed.rootPath) &&
        statSync(parsed.rootPath).isDirectory()
      ) {
        return {
          vaultConfigPath: vaultJsonPath,
          vaultRootPath: parsed.rootPath,
          vaultDisplayName:
            typeof parsed.displayName === "string" && parsed.displayName.trim().length > 0
              ? parsed.displayName
              : undefined,
          vaultInboxPath:
            typeof parsed.inboxPath === "string" && parsed.inboxPath.trim().length > 0
              ? parsed.inboxPath
              : undefined,
          vaultAllowAgentWrites:
            typeof parsed.allowAgentWrites === "boolean" ? parsed.allowAgentWrites : false,
        };
      }
    } catch {}
  }

  const managedVaultDir = join(sourceDir, "vault");
  if (existsSync(managedVaultDir)) {
    try {
      if (statSync(managedVaultDir).isDirectory()) {
        return {
          vaultRootPath: managedVaultDir,
          vaultDisplayName: "小瞳 Work Vault",
          vaultInboxPath: "小瞳 Work Inbox",
          vaultAllowAgentWrites: false,
        };
      }
    } catch {}
  }

  return {};
}

function hasTableColumn(db: DatabaseSync, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>;
    return rows.some((row) => row.name === column);
  } catch {
    return false;
  }
}

function inspectPlanningDbCounts(dbPath: string): {
  readonly calendarEventCount: number;
  readonly calendarGroupCount: number;
  readonly tagCount: number;
  readonly calendarReminderCount: number;
} {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const countOf = (sql: string): number => {
      try {
        const row = db!.prepare(sql).get() as { count?: number | bigint } | undefined;
        return Number(row?.count ?? 0);
      } catch {
        return 0;
      }
    };
    const localEventsSql = hasTableColumn(db, "calendar_events", "native_connection_id")
      ? "SELECT COUNT(*) AS count FROM calendar_events WHERE COALESCE(native_connection_id, '') = ''"
      : "SELECT COUNT(*) AS count FROM calendar_events";
    return {
      calendarEventCount: countOf(localEventsSql),
      calendarGroupCount: countOf("SELECT COUNT(*) AS count FROM calendar_groups"),
      tagCount: countOf("SELECT COUNT(*) AS count FROM tags"),
      calendarReminderCount: countOf(
        "SELECT COUNT(*) AS count FROM planning_reminders WHERE target_type = 'calendar_event'",
      ),
    };
  } catch {
    return {
      calendarEventCount: 0,
      calendarGroupCount: 0,
      tagCount: 0,
      calendarReminderCount: 0,
    };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

export function inspectElectronSourceDir(
  sourceDir: string,
  label?: string,
): ElectronDataSourceInfo | null {
  const resolvedDir = resolve(sourceDir);
  if (!existsSync(resolvedDir)) return null;
  try {
    if (!statSync(resolvedDir).isDirectory()) return null;
  } catch {
    return null;
  }

  const planningDbPath = join(resolvedDir, "planning.db");
  const hasPlanningDb = existsSync(planningDbPath);
  const counts = hasPlanningDb
    ? inspectPlanningDbCounts(planningDbPath)
    : {
        calendarEventCount: 0,
        calendarGroupCount: 0,
        tagCount: 0,
        calendarReminderCount: 0,
      };
  const vaultMeta = readElectronVaultMeta(resolvedDir);
  if (!hasPlanningDb && !vaultMeta.vaultRootPath) return null;

  return {
    sourceDir: resolvedDir,
    label: label ?? resolvedDir,
    planningDbPath: hasPlanningDb ? planningDbPath : undefined,
    ...counts,
    ...vaultMeta,
  };
}

export function detectElectronSources(options?: {
  readonly homeDir?: string | undefined;
  readonly customDir?: string | undefined;
}): ElectronDataSourceInfo[] {
  const home = options?.homeDir ?? homedir();
  const candidates: Array<{ readonly dir: string; readonly label: string }> = [
    { dir: join(home, ".xiaotong-work"), label: "小瞳 Work Electron（正式版）" },
    { dir: join(home, ".xiaotong-work-dev"), label: "小瞳 Work Electron（开发版）" },
    { dir: join(home, ".proma"), label: "Proma Electron（正式版）" },
    { dir: join(home, ".proma-dev"), label: "Proma Electron（开发版）" },
  ];
  if (options?.customDir?.trim()) {
    candidates.unshift({ dir: options.customDir.trim(), label: "自定义 Electron 数据目录" });
  }

  const seen = new Set<string>();
  const results: ElectronDataSourceInfo[] = [];
  for (const candidate of candidates) {
    const resolved = resolve(candidate.dir);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const inspected = inspectElectronSourceDir(resolved, candidate.label);
    if (inspected) results.push(inspected);
  }
  return results;
}

export function importElectronCalendar(options: {
  readonly store: PlanningStore;
  readonly sourceDir: string;
}): ElectronCalendarImportResult {
  const resolvedDir = resolve(options.sourceDir);
  const planningDbPath = join(resolvedDir, "planning.db");
  if (!existsSync(planningDbPath)) {
    throw new Error(`未找到 Electron 日程数据库: ${planningDbPath}`);
  }

  const sourceDb = new DatabaseSync(planningDbPath, { readOnly: true });
  try {
    const safeAll = <T>(sql: string): T[] => {
      try {
        return sourceDb.prepare(sql).all() as T[];
      } catch {
        return [];
      }
    };

    const groups = safeAll<{
      id: string;
      name: string;
      color: string | null;
      sort_order: number;
      created_at: number;
      updated_at: number;
    }>("SELECT id, name, color, sort_order, created_at, updated_at FROM calendar_groups");

    const tags = safeAll<{
      id: string;
      name: string;
      color: string | null;
      created_at: number;
      updated_at: number;
    }>("SELECT id, name, color, created_at, updated_at FROM tags");

    const eventsQuery = hasTableColumn(sourceDb, "calendar_events", "native_connection_id")
      ? "SELECT id, title, notes, start_at, end_at, all_day, calendar_group_id, workspace_id, todo_id, created_at, updated_at FROM calendar_events WHERE COALESCE(native_connection_id, '') = ''"
      : "SELECT id, title, notes, start_at, end_at, all_day, calendar_group_id, workspace_id, todo_id, created_at, updated_at FROM calendar_events";
    const events = safeAll<{
      id: string;
      title: string;
      notes: string | null;
      start_at: number;
      end_at: number | null;
      all_day: number;
      calendar_group_id: string | null;
      workspace_id: string | null;
      todo_id: string | null;
      created_at: number;
      updated_at: number;
    }>(eventsQuery);

    const eventTags = safeAll<{
      calendar_event_id: string;
      tag_id: string;
    }>("SELECT calendar_event_id, tag_id FROM calendar_event_tags");

    const reminders = safeAll<{
      id: string;
      target_type: string;
      target_id: string;
      trigger_at: number;
      snoozed_until: number | null;
      status: string;
      origin: string;
      acknowledged_at: number | null;
      last_notified_at: number | null;
      created_at: number;
      updated_at: number;
    }>(
      "SELECT id, target_type, target_id, trigger_at, snoozed_until, status, origin, acknowledged_at, last_notified_at, created_at, updated_at FROM planning_reminders WHERE target_type = 'calendar_event'",
    );

    let groupsImported = 0;
    let tagsImported = 0;
    let eventsImported = 0;
    let remindersImported = 0;
    let skippedExisting = 0;

    options.store.runInTransaction((targetDb) => {
      const groupIdMap = new Map<string, string>();
      for (const group of groups) {
        const existingByName = targetDb
          .prepare("SELECT id FROM calendar_groups WHERE name = :name COLLATE NOCASE")
          .get({ name: group.name }) as { id: string } | undefined;
        if (existingByName) {
          groupIdMap.set(group.id, existingByName.id);
          skippedExisting += 1;
          continue;
        }
        const result = targetDb
          .prepare(
            "INSERT OR IGNORE INTO calendar_groups (id, name, color, sort_order, created_at, updated_at) VALUES (:id, :name, :color, :sortOrder, :createdAt, :updatedAt)",
          )
          .run({
            id: group.id,
            name: group.name,
            color: group.color,
            sortOrder: group.sort_order,
            createdAt: group.created_at,
            updatedAt: group.updated_at,
          }) as { changes?: number | bigint };
        groupIdMap.set(group.id, group.id);
        if (Number(result.changes ?? 0) > 0) groupsImported += 1;
        else skippedExisting += 1;
      }

      const tagIdMap = new Map<string, string>();
      for (const tag of tags) {
        const existingByName = targetDb
          .prepare("SELECT id FROM tags WHERE name = :name COLLATE NOCASE")
          .get({ name: tag.name }) as { id: string } | undefined;
        if (existingByName) {
          tagIdMap.set(tag.id, existingByName.id);
          skippedExisting += 1;
          continue;
        }
        const result = targetDb
          .prepare(
            "INSERT OR IGNORE INTO tags (id, name, color, created_at, updated_at) VALUES (:id, :name, :color, :createdAt, :updatedAt)",
          )
          .run({
            id: tag.id,
            name: tag.name,
            color: tag.color,
            createdAt: tag.created_at,
            updatedAt: tag.updated_at,
          }) as { changes?: number | bigint };
        tagIdMap.set(tag.id, tag.id);
        if (Number(result.changes ?? 0) > 0) tagsImported += 1;
        else skippedExisting += 1;
      }

      const activeProfiles = targetDb
        .prepare("SELECT id, target_id FROM planning_sync_profiles WHERE entity = 'calendar' AND enabled = 1")
        .all() as Array<{ id: string; target_id: string }>;
      const syncNow = Date.now();
      const validEventIds = new Set<string>();
      for (const event of events) {
        const mappedGroupId = event.calendar_group_id
          ? (groupIdMap.get(event.calendar_group_id) ?? null)
          : null;
        const result = targetDb
          .prepare(
            "INSERT OR IGNORE INTO calendar_events (id, title, notes, start_at, end_at, all_day, calendar_group_id, workspace_id, todo_id, created_at, updated_at) VALUES (:id, :title, :notes, :startAt, :endAt, :allDay, :groupId, :workspaceId, :todoId, :createdAt, :updatedAt)",
          )
          .run({
            id: event.id,
            title: event.title,
            notes: event.notes,
            startAt: event.start_at,
            endAt: event.end_at,
            allDay: event.all_day ? 1 : 0,
            groupId: mappedGroupId,
            workspaceId: event.workspace_id,
            todoId: event.todo_id,
            createdAt: event.created_at,
            updatedAt: event.updated_at,
          }) as { changes?: number | bigint };
        validEventIds.add(event.id);
        if (Number(result.changes ?? 0) > 0) {
          eventsImported += 1;
          for (const profile of activeProfiles) {
            targetDb
              .prepare(
                `INSERT INTO planning_sync_outbox (id, profile_id, target_id, operation, proma_entity_id, native_start_at, attempts, next_attempt_at, created_at, updated_at)
                 VALUES (:id, :profileId, :targetId, 'upsert', :promaEntityId, :nativeStartAt, 0, :now, :now, :now)
                 ON CONFLICT(profile_id, proma_entity_id) DO UPDATE SET
                   target_id=excluded.target_id, operation='upsert', native_start_at=excluded.native_start_at,
                   attempts=0, next_attempt_at=excluded.next_attempt_at, last_error=NULL,
                   revision=planning_sync_outbox.revision+1, updated_at=excluded.updated_at`,
              )
              .run({
                id: randomUUID(),
                profileId: profile.id,
                targetId: profile.target_id,
                promaEntityId: event.id,
                nativeStartAt: event.start_at,
                now: syncNow,
              });
          }
        } else {
          skippedExisting += 1;
        }
      }

      for (const link of eventTags) {
        if (!validEventIds.has(link.calendar_event_id)) continue;
        const mappedTagId = tagIdMap.get(link.tag_id);
        if (!mappedTagId) continue;
        targetDb
          .prepare(
            "INSERT OR IGNORE INTO calendar_event_tags (calendar_event_id, tag_id) VALUES (:eventId, :tagId)",
          )
          .run({ eventId: link.calendar_event_id, tagId: mappedTagId });
      }

      for (const reminder of reminders) {
        if (!validEventIds.has(reminder.target_id)) continue;
        const result = targetDb
          .prepare(
            "INSERT OR IGNORE INTO planning_reminders (id, target_type, target_id, trigger_at, snoozed_until, status, origin, acknowledged_at, last_notified_at, created_at, updated_at) VALUES (:id, 'calendar_event', :targetId, :triggerAt, :snoozedUntil, :status, :origin, :acknowledgedAt, :lastNotifiedAt, :createdAt, :updatedAt)",
          )
          .run({
            id: reminder.id,
            targetId: reminder.target_id,
            triggerAt: reminder.trigger_at,
            snoozedUntil: reminder.snoozed_until,
            status: reminder.status,
            origin: reminder.origin || "manual",
            acknowledgedAt: reminder.acknowledged_at,
            lastNotifiedAt: reminder.last_notified_at,
            createdAt: reminder.created_at,
            updatedAt: reminder.updated_at,
          }) as { changes?: number | bigint };
        if (Number(result.changes ?? 0) > 0) remindersImported += 1;
        else skippedExisting += 1;
      }
    });

    return {
      sourceDir: resolvedDir,
      groupsImported,
      tagsImported,
      eventsImported,
      remindersImported,
      skippedExisting,
    };
  } finally {
    sourceDb.close();
  }
}

export function importElectronVault(options: {
  readonly vaultService: VaultService;
  readonly sourceDir: string;
}): ElectronVaultImportResult {
  const resolvedDir = resolve(options.sourceDir);
  const meta = readElectronVaultMeta(resolvedDir);
  if (!meta.vaultRootPath) {
    throw new Error(`未在 ${resolvedDir} 找到可用的 Electron Vault 配置或目录`);
  }
  const summary = options.vaultService.configureVault(meta.vaultRootPath, {
    inboxPath: meta.vaultInboxPath ?? "小瞳 Work Inbox",
    allowAgentWrites: meta.vaultAllowAgentWrites === true,
  });
  return {
    sourceDir: resolvedDir,
    summary,
  };
}
