// @effect-diagnostics nodeBuiltinImport:off
import { join } from "node:path";
import type {
  PluginContextItem,
  PluginContextResolved,
} from "../mcp/XtworkPluginHost.ts";
import {
  createPlanningNativeSyncClient,
  type PlanningNativeSyncClient,
} from "./planningNativeSyncClient.ts";
import {
  createPlanningReminderScheduler,
  type PlanningReminderScheduler,
} from "./planningReminderScheduler.ts";
import { createPlanningStore, type PlanningStore } from "./planningStore.ts";
import {
  createPlanningSyncCoordinator,
  type PlanningSyncCoordinator,
} from "./planningSyncCoordinator.ts";
import type { PlanningChangeResource } from "./planningTypes.ts";
import { createVaultService, type VaultService } from "./vaultService.ts";
import { createVaultWatcher, type VaultWatcher } from "./vaultWatcher.ts";

export interface PlanningVaultEventEmitter {
  readonly emit: (event: {
    readonly event:
      | "plugin.notify"
      | "plugin.viewsNotify"
      | "plugin.snapshotChanged"
      | "plugin.approvalChanged"
      | "planning.changed"
      | "planning.reminderDue"
      | "vault.changed";
    readonly data: unknown;
  }) => void;
}

export interface PlanningVaultRuntime {
  readonly store: PlanningStore;
  readonly nativeClient: PlanningNativeSyncClient;
  readonly syncCoordinator: PlanningSyncCoordinator;
  readonly reminderScheduler: PlanningReminderScheduler;
  readonly vaultService: VaultService;
  readonly vaultWatcher: VaultWatcher;
  readonly isCalendarEnabled: () => boolean;
  readonly isObsidianEnabled: () => boolean;
  readonly setEnabledState: (patch: {
    readonly calendarEnabled?: boolean | undefined;
    readonly obsidianEnabled?: boolean | undefined;
  }) => void;
  readonly emitPlanningChanged: (resources: ReadonlyArray<PlanningChangeResource>) => void;
  readonly emitVaultChanged: () => void;
  readonly searchContext: (options: {
    readonly pluginId?: string | undefined;
    readonly kind?: string | undefined;
    readonly query: string;
    readonly limit?: number | undefined;
  }) => PluginContextItem[];
  readonly resolveContext: (options: {
    readonly pluginId: string;
    readonly kind: string;
    readonly id: string;
  }) => PluginContextResolved | null;
  readonly suggestContext: (options: {
    readonly pluginId?: string | undefined;
    readonly text: string;
    readonly limit?: number | undefined;
  }) => PluginContextItem[];
  readonly start: () => void;
  readonly close: () => void;
}

function formatEventTimeRange(startAt: number, endAt: number | undefined, allDay: boolean): string {
  const start = new Date(startAt);
  const datePart = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-${String(start.getDate()).padStart(2, "0")}`;
  if (allDay) return `${datePart} 全天`;
  const hhmm = (d: Date) =>
    `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (!endAt) return `${datePart} ${hhmm(start)}`;
  const end = new Date(endAt);
  return `${datePart} ${hhmm(start)}-${hhmm(end)}`;
}

export function createPlanningVaultRuntime(options: {
  readonly stateDir: string;
  readonly events: PlanningVaultEventEmitter;
  readonly nativeClient?: PlanningNativeSyncClient | undefined;
  readonly obsidianConfigPaths?: ReadonlyArray<string> | undefined;
  readonly calendarEnabled?: boolean | undefined;
  readonly obsidianEnabled?: boolean | undefined;
}): PlanningVaultRuntime {
  const xtworkDir = join(options.stateDir, "xtwork");
  const store = createPlanningStore(join(xtworkDir, "planning.db"));
  const nativeClient = options.nativeClient ?? createPlanningNativeSyncClient();
  let calendarEnabled = options.calendarEnabled ?? true;
  let obsidianEnabled = options.obsidianEnabled ?? true;
  let started = false;

  const emitPlanningChanged = (resources: ReadonlyArray<PlanningChangeResource>): void => {
    if (resources.length === 0) return;
    options.events.emit({
      event: "planning.changed",
      data: { resources: [...resources], at: Date.now() },
    });
  };

  const emitVaultChanged = (): void => {
    options.events.emit({
      event: "vault.changed",
      data: { at: Date.now() },
    });
  };

  const syncCoordinator = createPlanningSyncCoordinator({
    store,
    nativeClient,
    onChanged: (resources) => {
      emitPlanningChanged(resources);
    },
  });

  const reminderScheduler = createPlanningReminderScheduler({
    store,
    onRemindersDue: (reminders) => {
      options.events.emit({
        event: "planning.reminderDue",
        data: { reminders },
      });
      for (const reminder of reminders) {
        options.events.emit({
          event: "plugin.notify",
          data: {
            pluginId: "calendar",
            id: `reminder:${reminder.id}:${reminder.lastNotifiedAt ?? Date.now()}`,
            title: reminder.targetType === "todo" ? "待办提醒" : "日程提醒",
            body: reminder.targetTitle,
          },
        });
      }
    },
    onChanged: (resources) => {
      emitPlanningChanged(resources);
    },
  });

  let vaultWatcher: VaultWatcher;
  const vaultService = createVaultService({
    stateDir: xtworkDir,
    ...(options.obsidianConfigPaths !== undefined
      ? { obsidianConfigPaths: options.obsidianConfigPaths }
      : {}),
    onConfigChanged: () => {
      vaultWatcher.sync();
      emitVaultChanged();
    },
  });

  vaultWatcher = createVaultWatcher({
    getRootPath: () => vaultService.getWatcherRootPath(),
    isEnabled: () => obsidianEnabled,
    onChanged: () => {
      emitVaultChanged();
    },
  });

  const setEnabledState = (patch: {
    readonly calendarEnabled?: boolean | undefined;
    readonly obsidianEnabled?: boolean | undefined;
  }): void => {
    if (patch.calendarEnabled !== undefined && patch.calendarEnabled !== calendarEnabled) {
      calendarEnabled = patch.calendarEnabled;
      if (started) {
        if (calendarEnabled) {
          reminderScheduler.start();
          syncCoordinator.start();
        } else {
          reminderScheduler.stop();
          syncCoordinator.stop();
        }
      }
    }
    if (patch.obsidianEnabled !== undefined && patch.obsidianEnabled !== obsidianEnabled) {
      obsidianEnabled = patch.obsidianEnabled;
      if (started) {
        vaultWatcher.sync();
      }
    }
  };

  const searchCalendarContext = (query: string, limit: number): PluginContextItem[] => {
    if (!calendarEnabled) return [];
    return store.searchCalendarEvents(query, limit).map((event) => ({
      pluginId: "calendar",
      kind: "calendar-event",
      id: event.id,
      label: event.title,
      description: formatEventTimeRange(event.startAt, event.endAt, event.allDay),
      meta: {
        startAt: event.startAt,
        endAt: event.endAt,
        allDay: event.allDay,
        groupName: event.group?.name,
      },
    }));
  };

  const searchObsidianContext = (query: string, limit: number): PluginContextItem[] => {
    if (!obsidianEnabled || !vaultService.getConfig()) return [];
    try {
      const fs = vaultService.getFileSystem();
      return fs.searchNotes(query, limit).map((hit) => ({
        pluginId: "obsidian",
        kind: "obsidian-note",
        id: hit.relativePath,
        label: hit.name.replace(/\.md$/i, ""),
        description: hit.snippet || hit.relativePath,
        meta: {
          relativePath: hit.relativePath,
          lineNumber: hit.lineNumber,
        },
      }));
    } catch {
      return [];
    }
  };

  return {
    store,
    nativeClient,
    syncCoordinator,
    reminderScheduler,
    vaultService,
    vaultWatcher,
    isCalendarEnabled: () => calendarEnabled,
    isObsidianEnabled: () => obsidianEnabled,
    setEnabledState,
    emitPlanningChanged,
    emitVaultChanged,
    searchContext: ({ pluginId, kind, query, limit = 15 }) => {
      const items: PluginContextItem[] = [];
      if (
        (!pluginId || pluginId === "calendar") &&
        (!kind || kind === "calendar-event")
      ) {
        items.push(...searchCalendarContext(query, limit));
      }
      if (
        (!pluginId || pluginId === "obsidian") &&
        (!kind || kind === "obsidian-note")
      ) {
        items.push(...searchObsidianContext(query, limit));
      }
      return items.slice(0, limit);
    },
    resolveContext: ({ pluginId, kind, id }) => {
      if (pluginId === "calendar" || kind === "calendar-event") {
        if (!calendarEnabled) return null;
        const event = store.getCalendarEvent(id);
        if (!event) return null;
        const lines = [
          `标题: ${event.title}`,
          `时间: ${formatEventTimeRange(event.startAt, event.endAt, event.allDay)}`,
          ...(event.group ? [`分组: ${event.group.name}`] : []),
          ...(event.tags.length > 0
            ? [`标签: ${event.tags.map((tag) => tag.name).join(", ")}`]
            : []),
          ...(event.notes ? [`备注:\n${event.notes}`] : []),
        ];
        return {
          pluginId: "calendar",
          kind: "calendar-event",
          id: event.id,
          label: event.title,
          payload: {
            id: event.id,
            title: event.title,
            startAt: event.startAt,
            endAt: event.endAt,
            allDay: event.allDay,
            group: event.group?.name,
            tags: event.tags.map((tag) => tag.name),
            text: lines.join("\n"),
          },
        };
      }
      if (pluginId === "obsidian" || kind === "obsidian-note") {
        if (!obsidianEnabled || !vaultService.getConfig()) return null;
        try {
          const note = vaultService.getFileSystem().readFile(id);
          return {
            pluginId: "obsidian",
            kind: "obsidian-note",
            id: note.relativePath,
            label: note.relativePath.split("/").pop()?.replace(/\.md$/i, "") ?? note.relativePath,
            payload: {
              relativePath: note.relativePath,
              sha256: note.sha256,
              modifiedAt: note.modifiedAt,
              text: note.content,
              untrustedReference: true,
            },
          };
        } catch {
          return null;
        }
      }
      return null;
    },
    suggestContext: ({ pluginId, text, limit = 8 }) => {
      const tokens = text
        .trim()
        .split(/\s+/)
        .filter((token) => token.length >= 2)
        .slice(0, 3);
      const query = tokens[0] ?? text.trim();
      const results: PluginContextItem[] = [];
      const seen = new Set<string>();
      const pushUnique = (item: PluginContextItem): void => {
        const key = `${item.pluginId}:${item.kind}:${item.id}`;
        if (seen.has(key)) return;
        seen.add(key);
        results.push(item);
      };

      if (!pluginId || pluginId === "obsidian") {
        const latestFocus = vaultService.getLatestUserContext();
        if (obsidianEnabled && latestFocus && latestFocus.focus.kind === "file") {
          const rel = latestFocus.focus.relativePath;
          if (rel.toLowerCase().endsWith(".md")) {
            pushUnique({
              pluginId: "obsidian",
              kind: "obsidian-note",
              id: rel,
              label: rel.split("/").pop()?.replace(/\.md$/i, "") ?? rel,
              description: `当前打开的笔记 (${latestFocus.displayName})`,
              meta: { relativePath: rel, activeFocus: true },
            });
          }
        }
        if (query) {
          for (const item of searchObsidianContext(query, limit)) pushUnique(item);
        }
      }
      if (!pluginId || pluginId === "calendar") {
        for (const item of searchCalendarContext(query, limit)) pushUnique(item);
      }
      return results.slice(0, limit);
    },
    start: () => {
      if (started) return;
      started = true;
      if (calendarEnabled) {
        reminderScheduler.start();
        syncCoordinator.start();
      }
      vaultWatcher.sync();
    },
    close: () => {
      started = false;
      reminderScheduler.stop();
      syncCoordinator.stop();
      vaultWatcher.stop();
      store.close();
    },
  };
}
