const priorities = ["none", "low", "medium", "high"];
const filters = ["all", "today", "week", "done", "overdue", "archived"];
const kinds = ["task", "routine"];
const entryStatuses = ["open", "done", "skipped"];
const fields = [
  "title",
  "notes",
  "group",
  "due",
  "time",
  "priority",
  "reminderAt",
];
const key = (id) => `item:${id}`;
const undoKey = (id) => `undo:${id}`;
const entryKey = (id) => `entry:${id}`;
const prefsKey = "prefs:planner";
const scheduleKey = (id) => `todo:${id}`;
const entryScheduleKey = (id) => `entry:${id}`;
const scopeOf = (value) => value?.scope ?? "private";
const matchesScope = (item, context) => item && scopeOf(item) === scopeOf(context);
const dateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const length = (s) => Array.from(s).length;
const truncateChars = (s, max) => {
  const chars = Array.from(String(s || ""));
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
};

const defaultPreferences = {
  weekViewMode: "queue",
  dayCount: 2,
  cardStyle: "modern",
  showProgress: true,
  defaultTaskDuration: 30,
  defaultRoutineDuration: 30,
  remindersEnabled: true,
  reminderLeadMinutes: 10,
  listWidth: 390,
  weekHidden: false,
  layoutMode: "auto",
};

function isValidLocalDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d;
}

function isValidLocalTime(value) {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function shiftDateKey(value, deltaDays) {
  const [y, m, d] = value.split("-").map(Number);
  const next = new Date(y, m - 1, d + deltaDays);
  return dateKey(next);
}

function toLocalIsoWithOffset(date) {
  const pad = (n) => String(n).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function isValidIsoTimestampWithOffset(value) {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) return false;
  if (match[7] !== "Z") {
    const offHour = Number(match[9]);
    const offMin = Number(match[10]);
    if (offHour > 23 || offMin > 59) return false;
  }
  return !Number.isNaN(Date.parse(value));
}

function byteLength(value) {
  return Array.from(JSON.stringify(value)).reduce((sum, char) => {
    const n = char.codePointAt(0);
    return sum + (n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4);
  }, 0);
}

function validateId(input, fieldName = "id") {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    typeof input[fieldName] !== "string" ||
    !input[fieldName]
  ) {
    throw new Error(`${fieldName} is required.`);
  }
}

function validate(input, creating = false) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Expected an object.");
  for (const name of fields) {
    if (input[name] !== undefined && typeof input[name] !== "string")
      throw new Error(`${name} must be a string.`);
  }
  if (
    (creating || input.title !== undefined) &&
    (!input.title || !input.title.trim() || length(input.title) > 200)
  )
    throw new Error("title must contain 1–200 characters.");
  if (input.notes !== undefined && length(input.notes) > 2000)
    throw new Error("notes must contain at most 2000 characters.");
  if (input.group !== undefined && length(input.group) > 40)
    throw new Error("group must contain at most 40 characters.");
  if (input.kind !== undefined && !kinds.includes(input.kind))
    throw new Error("kind must be task or routine.");
  if (input.duration !== undefined) {
    if (
      typeof input.duration !== "number" ||
      !Number.isInteger(input.duration) ||
      input.duration < 0 ||
      input.duration > 720
    ) {
      throw new Error("duration must be an integer from 0 to 720.");
    }
  }
  if (input.archived !== undefined && typeof input.archived !== "boolean")
    throw new Error("archived must be a boolean.");
  if (input.priority !== undefined && !priorities.includes(input.priority))
    throw new Error("priority must be none, low, medium, or high.");
  if (input.due) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.due))
      throw new Error("due must be a local date in YYYY-MM-DD format.");
    if (!isValidLocalDate(input.due))
      throw new Error("due must be a valid local date.");
  }
  if (input.time && !isValidLocalTime(input.time))
    throw new Error("time must be in HH:MM format.");
  if (input.time && !input.due) throw new Error("time requires due.");
  if (input.reminderAt && !isValidIsoTimestampWithOffset(input.reminderAt))
    throw new Error("reminderAt must be an ISO 8601 timestamp with timezone offset.");
}

async function readPreferences() {
  const stored = await xtwork.storage.get(prefsKey);
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    return { ...defaultPreferences };
  }
  return {
    ...defaultPreferences,
    ...stored,
  };
}

function normalizeItem(item) {
  if (!item || typeof item !== "object") return item;
  return {
    ...item,
    kind: item.kind === "routine" ? "routine" : "task",
    archived: Boolean(item.archived),
    archivedAt: item.archivedAt || "",
    duration: typeof item.duration === "number" ? item.duration : 0,
  };
}

async function syncSchedule(previous, next) {
  if (!xtwork?.schedule) return;
  const id = scheduleKey((next || previous).id);
  if (!next || next.done || next.archived || !next.reminderAt) {
    if (previous?.reminderAt) {
      await xtwork.schedule.cancel(id);
    }
    return;
  }
  await xtwork.schedule.set(id, {
    at: next.reminderAt,
    payload: {
      todoId: next.id,
      title: next.title,
      due: next.due || "",
      time: next.time || "",
      reminderAt: next.reminderAt,
    },
  });
}

async function syncEntrySchedule(previous, next, task, prefs) {
  if (!xtwork?.schedule) return;
  const id = entryScheduleKey((next || previous).id);
  const resolvedPrefs = prefs || (await readPreferences());
  if (
    !next ||
    !task ||
    task.done ||
    task.archived ||
    next.status !== "open" ||
    !next.startTime ||
    !resolvedPrefs.remindersEnabled
  ) {
    if (previous?.startTime) {
      await xtwork.schedule.cancel(id);
    }
    return;
  }
  const [y, m, d] = next.date.split("-").map(Number);
  const [hh, mm] = next.startTime.split(":").map(Number);
  const startDate = new Date(y, m - 1, d, hh, mm, 0, 0);
  const lead = Number.isInteger(resolvedPrefs.reminderLeadMinutes)
    ? Math.max(0, Math.min(180, resolvedPrefs.reminderLeadMinutes))
    : 10;
  const fireDate = new Date(startDate.getTime() - lead * 60 * 1000);
  if (fireDate.getTime() <= Date.now()) {
    if (previous?.startTime) {
      await xtwork.schedule.cancel(id);
    }
    return;
  }
  await xtwork.schedule.set(id, {
    at: toLocalIsoWithOffset(fireDate),
    payload: {
      todoId: task.id,
      entryId: next.id,
      title: task.title,
      due: next.date,
      time: next.startTime,
      body: lead > 0 ? `${lead} 分钟后开始（${next.startTime}）` : `计划开始时间：${next.startTime}`,
    },
  });
}

async function all() {
  const keys = await xtwork.storage.list("item:");
  return (await xtwork.storage.getMany(keys)).filter(Boolean).map(normalizeItem);
}

async function allEntries() {
  const keys = await xtwork.storage.list("entry:");
  if (!keys.length) return [];
  return (await xtwork.storage.getMany(keys)).filter(Boolean);
}

function compareItems(a, b, filter) {
  if (filter === "done") return (b.doneAt || "").localeCompare(a.doneAt || "");
  if (filter === "archived") return (b.archivedAt || b.updatedAt || "").localeCompare(a.archivedAt || a.updatedAt || "");
  const aOrder = typeof a.order === "number" ? a.order : Number.MAX_SAFE_INTEGER;
  const bOrder = typeof b.order === "number" ? b.order : Number.MAX_SAFE_INTEGER;
  if (aOrder !== bOrder) return aOrder - bOrder;
  return (
    (a.due || "9999").localeCompare(b.due || "9999") ||
    (a.time || "99:99").localeCompare(b.time || "99:99") ||
    priorities.indexOf(b.priority || "none") - priorities.indexOf(a.priority || "none") ||
    (a.createdAt || "").localeCompare(b.createdAt || "")
  );
}

function compareEntries(a, b) {
  const dateDiff = a.date.localeCompare(b.date);
  if (dateDiff !== 0) return dateDiff;
  const aTimed = a.startTime ? 0 : 1;
  const bTimed = b.startTime ? 0 : 1;
  if (aTimed !== bTimed) return aTimed - bTimed;
  if (a.startTime && b.startTime && a.startTime !== b.startTime) {
    return a.startTime.localeCompare(b.startTime);
  }
  const orderDiff = (a.order ?? 0) - (b.order ?? 0);
  if (orderDiff !== 0) return orderDiff;
  return (a.createdAt || "").localeCompare(b.createdAt || "");
}

async function create(input, context) {
  validate(input, true);
  let id;
  if (context?.operationKey) {
    id = `req-${context.operationKey}`;
    const previous = await xtwork.storage.get(key(id));
    if (matchesScope(previous, context)) return previous;
    if (previous) throw new Error("Todo not found.");
    if (await xtwork.storage.get(undoKey(id))) return { id, undone: true };
  }
  if ((await xtwork.storage.list("item:")).length >= 1000)
    throw new Error("The 1000 item limit has been reached.");
  if (!id) {
    do {
      id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    } while (await xtwork.storage.get(key(id)));
  }
  const now = new Date().toISOString();
  const item = {
    id,
    title: input.title.trim(),
    notes: input.notes || "",
    group: (input.group || "").trim(),
    kind: input.kind === "routine" ? "routine" : "task",
    due: input.due || "",
    time: input.time || "",
    duration: typeof input.duration === "number" ? input.duration : 0,
    priority: input.priority || "none",
    reminderAt: input.reminderAt || "",
    archived: false,
    archivedAt: "",
    scope: scopeOf(context),
    done: false,
    doneAt: "",
    createdAt: now,
    updatedAt: now,
    ...(context?.threadId ? { sourceThreadId: context.threadId } : {}),
  };
  await xtwork.storage.set(key(item.id), item);
  await syncSchedule(null, item);
  return item;
}

function select(items, input = {}) {
  const filter = input.filter || "all";
  if (!filters.includes(filter))
    throw new Error("filter must be all, today, week, done, overdue, or archived.");
  if (input.group !== undefined && typeof input.group !== "string")
    throw new Error("group must be a string.");
  if (input.kind !== undefined && input.kind !== "all" && !kinds.includes(input.kind))
    throw new Error("kind must be all, task, or routine.");
  const query = (input.query || "").trim().toLowerCase();
  const now = new Date(),
    today = dateKey(now),
    end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6),
    last = dateKey(end);
  return items
    .filter((item) => {
      const matchesQuery =
        !query ||
        item.title.toLowerCase().includes(query) ||
        (item.notes && item.notes.toLowerCase().includes(query)) ||
        (item.group && item.group.toLowerCase().includes(query));
      const matchesGroup = input.group === undefined || item.group === input.group;
      const matchesKind =
        !input.kind || input.kind === "all" || (item.kind || "task") === input.kind;
      if (!matchesQuery || !matchesGroup || !matchesKind) return false;
      if (filter === "archived") return Boolean(item.archived);
      if (item.archived) return false;
      if (filter === "done") return Boolean(item.done);
      if (item.done) return false;
      if (filter === "all") return true;
      if (filter === "today") return item.due === today;
      if (filter === "week") return Boolean(item.due && item.due >= today && item.due <= last);
      if (filter === "overdue") return Boolean(item.due && item.due < today);
      return false;
    })
    .sort((a, b) => compareItems(a, b, filter));
}

async function createScheduleEntry(input, context) {
  validateId(input, "taskId");
  const task = await xtwork.storage.get(key(input.taskId));
  if (!matchesScope(task, context)) throw new Error("Todo not found.");
  if (!isValidLocalDate(input.date)) throw new Error("date must be a valid YYYY-MM-DD local date.");
  const startTime = input.startTime || "";
  if (startTime && !isValidLocalTime(startTime)) {
    throw new Error("startTime must be in HH:MM format.");
  }
  const prefs = await readPreferences();
  const fallbackDuration =
    task.duration > 0
      ? task.duration
      : task.kind === "routine"
        ? prefs.defaultRoutineDuration
        : prefs.defaultTaskDuration;
  const duration =
    input.duration !== undefined
      ? input.duration
      : fallbackDuration;
  if (
    typeof duration !== "number" ||
    !Number.isInteger(duration) ||
    duration < 5 ||
    duration > 720
  ) {
    throw new Error("duration must be an integer from 5 to 720.");
  }
  const status = input.status || "open";
  if (!entryStatuses.includes(status)) throw new Error("status must be open, done, or skipped.");
  const existingKeys = await xtwork.storage.list("entry:");
  if (existingKeys.length >= 2000) throw new Error("The 2000 schedule entry limit has been reached.");
  const existingEntries = await allEntries();
  const sameDay = existingEntries.filter((e) => matchesScope(e, context) && e.date === input.date);
  const maxOrder = sameDay.reduce((max, e) => Math.max(max, typeof e.order === "number" ? e.order : 0), 0);
  let id;
  do {
    id = `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  } while (await xtwork.storage.get(entryKey(id)));
  const now = new Date().toISOString();
  const entry = {
    id,
    taskId: task.id,
    date: input.date,
    startTime,
    duration,
    status,
    order: typeof input.order === "number" ? input.order : maxOrder + 1,
    scope: scopeOf(context),
    createdAt: now,
    updatedAt: now,
  };
  await xtwork.storage.set(entryKey(entry.id), entry);
  await syncEntrySchedule(null, entry, normalizeItem(task), prefs);
  return entry;
}

async function updateScheduleEntry(input, context) {
  validateId(input);
  const current = await xtwork.storage.get(entryKey(input.id));
  if (!matchesScope(current, context)) throw new Error("Schedule entry not found.");
  const nextDate = input.date !== undefined ? input.date : current.date;
  if (!isValidLocalDate(nextDate)) throw new Error("date must be a valid YYYY-MM-DD local date.");
  const nextStartTime = input.startTime !== undefined ? input.startTime : current.startTime || "";
  if (nextStartTime && !isValidLocalTime(nextStartTime)) {
    throw new Error("startTime must be in HH:MM format.");
  }
  const nextDuration = input.duration !== undefined ? input.duration : current.duration || 30;
  if (
    typeof nextDuration !== "number" ||
    !Number.isInteger(nextDuration) ||
    nextDuration < 5 ||
    nextDuration > 720
  ) {
    throw new Error("duration must be an integer from 5 to 720.");
  }
  const nextStatus = input.status !== undefined ? input.status : current.status || "open";
  if (!entryStatuses.includes(nextStatus)) throw new Error("status must be open, done, or skipped.");
  const nextOrder = typeof input.order === "number" ? input.order : current.order ?? 0;
  const entry = {
    ...current,
    date: nextDate,
    startTime: nextStartTime,
    duration: nextDuration,
    status: nextStatus,
    order: nextOrder,
    updatedAt: new Date().toISOString(),
  };
  await xtwork.storage.set(entryKey(entry.id), entry);
  const task = await xtwork.storage.get(key(entry.taskId));
  await syncEntrySchedule(current, entry, normalizeItem(task));
  return entry;
}

async function deleteScheduleEntry(input, context) {
  validateId(input);
  const current = await xtwork.storage.get(entryKey(input.id));
  if (!matchesScope(current, context)) throw new Error("Schedule entry not found.");
  await syncEntrySchedule(current, null, null);
  await xtwork.storage.delete(entryKey(input.id));
  return { id: input.id, deleted: true };
}

async function syncTaskEntrySchedules(task, context) {
  const entries = (await allEntries()).filter(
    (entry) => matchesScope(entry, context) && entry.taskId === task.id,
  );
  if (!entries.length) return;
  const prefs = await readPreferences();
  for (const entry of entries) {
    await syncEntrySchedule(entry, entry, task, prefs);
  }
}

async function deleteEntriesForTask(taskId, context) {
  const entries = (await allEntries()).filter(
    (entry) => matchesScope(entry, context) && entry.taskId === taskId,
  );
  for (const entry of entries) {
    await syncEntrySchedule(entry, null, null);
    await xtwork.storage.delete(entryKey(entry.id));
  }
}

const actions = {
  create,
  update: async (input, context) => {
    validateId(input);
    const current = normalizeItem(await xtwork.storage.get(key(input.id)));
    if (!matchesScope(current, context)) throw new Error("Todo not found.");
    const changes = { ...input };
    delete changes.id;
    const next = {
      ...current,
      reminderAt: current.reminderAt || "",
      ...Object.fromEntries(fields.map((name) => [name, changes[name] ?? (current[name] ?? "")])),
      kind: changes.kind !== undefined ? changes.kind : current.kind,
      duration: changes.duration !== undefined ? changes.duration : current.duration,
      archived: changes.archived !== undefined ? changes.archived : current.archived,
    };
    if (!next.due && (changes.time === undefined || changes.time === "")) next.time = "";
    validate(next);
    next.title = next.title.trim();
    next.group = next.group.trim();
    const now = new Date().toISOString();
    const item = {
      ...next,
      archivedAt: next.archived ? current.archivedAt || now : "",
      updatedAt: now,
    };
    await xtwork.storage.set(key(item.id), item);
    await syncSchedule(current, item);
    await syncTaskEntrySchedules(item, context);
    return item;
  },
  complete: async (input, context) => {
    validateId(input);
    const current = normalizeItem(await xtwork.storage.get(key(input.id)));
    if (!matchesScope(current, context)) throw new Error("Todo not found.");
    const done = input.done === undefined ? true : input.done;
    if (typeof done !== "boolean") throw new Error("done must be a boolean.");
    const now = new Date().toISOString();
    const item = {
      ...current,
      done,
      doneAt: done ? now : "",
      updatedAt: now,
    };
    await xtwork.storage.set(key(item.id), item);
    await syncSchedule(current, item);
    await syncTaskEntrySchedules(item, context);
    return item;
  },
  delete: async (input, context) => {
    validateId(input);
    const current = await xtwork.storage.get(key(input.id));
    if (input.undoCreatedAt !== undefined) {
      if (!matchesScope(current, context)) return { id: input.id, deleted: true };
      if (
        !current.sourceThreadId ||
        current.createdAt !== input.undoCreatedAt ||
        current.updatedAt !== input.undoCreatedAt ||
        current.done
      ) {
        return { id: input.id, deleted: false };
      }
      if (input.id.startsWith("req-")) {
        await xtwork.storage.set(undoKey(input.id), true);
      }
    }
    if (!matchesScope(current, context)) throw new Error("Todo not found.");
    await syncSchedule(current, null);
    await deleteEntriesForTask(input.id, context);
    await xtwork.storage.delete(key(input.id));
    return { id: input.id, deleted: true };
  },
  list: async (input = {}, context) => {
    const { limit = 50, offset = 0, fullNotes = false } = input;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200)
      throw new Error("limit must be an integer from 1 to 200.");
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000)
      throw new Error("offset must be an integer from 0 to 1000.");
    if (typeof fullNotes !== "boolean") throw new Error("fullNotes must be a boolean.");
    const items = input.id
      ? [normalizeItem(await xtwork.storage.get(key(input.id)))].filter((item) => matchesScope(item, context))
      : select((await all()).filter((item) => matchesScope(item, context)), input);
    const result = [];
    let size = 0;
    for (const item of items.slice(offset, offset + limit)) {
      const chars = Array.from(item.notes || "");
      const compact =
        !fullNotes && chars.length > 200
          ? {
              ...item,
              notes: chars.slice(0, 200).join(""),
              notesTruncated: true,
            }
          : item;
      const bytes = byteLength(compact);
      if (size + bytes > 100000) break;
      size += bytes;
      result.push(compact);
    }
    const next = offset + result.length;
    return { total: items.length, items: result, nextOffset: next < items.length ? next : null };
  },
  plan: createScheduleEntry,
};

const viewActions = {
  ...actions,
  plannerSnapshot: async (input = {}, context) => {
    const scopedItems = (await all())
      .filter((item) => matchesScope(item, context))
      .sort((a, b) => compareItems(a, b, "all"));
    const itemIdSet = new Set(scopedItems.map((item) => item.id));
    const scopedEntries = (await allEntries())
      .filter((entry) => matchesScope(entry, context) && itemIdSet.has(entry.taskId))
      .sort(compareEntries);
    const groups = Array.from(
      new Set(scopedItems.map((item) => item.group).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b));
    const preferences = await readPreferences();
    const scheduled = new Set(scopedEntries.map((entry) => entry.taskId + ":" + entry.date));
    const dueEntries = scopedItems
      .filter((item) => item.due && !item.archived && !scheduled.has(item.id + ":" + item.due))
      .map((item) => ({
        id: "due:" + item.id,
        taskId: item.id,
        date: item.due,
        startTime: item.time || "",
        duration: item.duration || (item.kind === "routine" ? preferences.defaultRoutineDuration : preferences.defaultTaskDuration),
        status: item.done ? "done" : "open",
        derived: true,
        updatedAt: item.updatedAt,
      }));
    return {
      today: dateKey(new Date()),
      dueEntries,
      items: scopedItems,
      entries: scopedEntries,
      groups,
      preferences,
    };
  },
  archive: async (input, context) => {
    validateId(input);
    const archived = input.archived === undefined ? true : Boolean(input.archived);
    return actions.update({ id: input.id, archived }, context);
  },
  reorder: async (input, context) => {
    if (!input || !Array.isArray(input.ids)) throw new Error("ids array is required.");
    const now = new Date().toISOString();
    let updated = 0;
    for (let index = 0; index < input.ids.length; index += 1) {
      const id = input.ids[index];
      if (typeof id !== "string" || !id) continue;
      const current = normalizeItem(await xtwork.storage.get(key(id)));
      if (!matchesScope(current, context)) continue;
      await xtwork.storage.set(key(id), {
        ...current,
        order: index + 1,
        updatedAt: now,
      });
      updated += 1;
    }
    return { updated };
  },
  entryCreate: createScheduleEntry,
  entryUpdate: updateScheduleEntry,
  entryDelete: deleteScheduleEntry,
  entryMoveNextDay: async (input, context) => {
    validateId(input);
    const current = await xtwork.storage.get(entryKey(input.id));
    if (!matchesScope(current, context)) throw new Error("Schedule entry not found.");
    const nextDate = shiftDateKey(current.date, 1);
    if (input.copy) {
      return createScheduleEntry(
        {
          taskId: current.taskId,
          date: nextDate,
          startTime: current.startTime || "",
          duration: current.duration || 30,
          status: "open",
        },
        context,
      );
    }
    return updateScheduleEntry({ id: current.id, date: nextDate }, context);
  },
  entryBatchDelete: async (input, context) => {
    if (!input || !Array.isArray(input.ids)) throw new Error("ids array is required.");
    let deleted = 0;
    for (const id of input.ids) {
      if (typeof id !== "string" || !id) continue;
      const current = await xtwork.storage.get(entryKey(id));
      if (!matchesScope(current, context)) continue;
      await syncEntrySchedule(current, null, null);
      await xtwork.storage.delete(entryKey(id));
      deleted += 1;
    }
    return { deleted };
  },
  taskBatchUpdate: async (input, context) => {
    if (!input || !Array.isArray(input.ids) || !input.patch || typeof input.patch !== "object") {
      throw new Error("ids and patch are required.");
    }
    let updated = 0;
    for (const id of input.ids) {
      if (typeof id !== "string" || !id) continue;
      if (typeof input.patch.done === "boolean") {
        await actions.complete({ id, done: input.patch.done }, context);
      }
      const rest = { ...input.patch };
      delete rest.done;
      if (Object.keys(rest).length > 0) {
        await actions.update({ id, ...rest }, context);
      }
      updated += 1;
    }
    return { updated };
  },
  taskBatchDelete: async (input, context) => {
    if (!input || !Array.isArray(input.ids)) throw new Error("ids array is required.");
    let deleted = 0;
    for (const id of input.ids) {
      if (typeof id !== "string" || !id) continue;
      await actions.delete({ id }, context);
      deleted += 1;
    }
    return { deleted };
  },
  savePreferences: async (input = {}, context) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Expected preferences object.");
    }
    const current = await readPreferences();
    const next = { ...current };
    if (input.weekViewMode === "queue" || input.weekViewMode === "calendar") {
      next.weekViewMode = input.weekViewMode;
    }
    if ([1, 2, 3, 7].includes(input.dayCount)) {
      next.dayCount = input.dayCount;
    }
    if (input.cardStyle === "modern" || input.cardStyle === "classic") {
      next.cardStyle = input.cardStyle;
    }
    if (typeof input.showProgress === "boolean") {
      next.showProgress = input.showProgress;
    }
    if (
      typeof input.defaultTaskDuration === "number" &&
      Number.isInteger(input.defaultTaskDuration) &&
      input.defaultTaskDuration >= 5 &&
      input.defaultTaskDuration <= 720
    ) {
      next.defaultTaskDuration = input.defaultTaskDuration;
    }
    if (
      typeof input.defaultRoutineDuration === "number" &&
      Number.isInteger(input.defaultRoutineDuration) &&
      input.defaultRoutineDuration >= 5 &&
      input.defaultRoutineDuration <= 720
    ) {
      next.defaultRoutineDuration = input.defaultRoutineDuration;
    }
    if (typeof input.remindersEnabled === "boolean") {
      next.remindersEnabled = input.remindersEnabled;
    }
    if (
      typeof input.reminderLeadMinutes === "number" &&
      Number.isInteger(input.reminderLeadMinutes) &&
      input.reminderLeadMinutes >= 0 &&
      input.reminderLeadMinutes <= 180
    ) {
      next.reminderLeadMinutes = input.reminderLeadMinutes;
    }
    if (
      typeof input.listWidth === "number" &&
      Number.isFinite(input.listWidth) &&
      input.listWidth >= 260 &&
      input.listWidth <= 720
    ) {
      next.listWidth = Math.round(input.listWidth);
    }
    if (typeof input.weekHidden === "boolean") {
      next.weekHidden = input.weekHidden;
    }
    if (input.layoutMode === "auto" || input.layoutMode === "split" || input.layoutMode === "stacked") {
      next.layoutMode = input.layoutMode;
    }
    await xtwork.storage.set(prefsKey, next);
    if (
      input.remindersEnabled !== undefined ||
      input.reminderLeadMinutes !== undefined
    ) {
      const scopedItems = (await all()).filter((item) => matchesScope(item, context));
      const itemMap = new Map(scopedItems.map((item) => [item.id, item]));
      const scopedEntries = (await allEntries()).filter((entry) => matchesScope(entry, context));
      for (const entry of scopedEntries) {
        await syncEntrySchedule(entry, entry, itemMap.get(entry.taskId), next);
      }
    }
    return next;
  },
};

function withViewNotifications(handlers) {
  return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => {
    if (name === "list" || name === "plannerSnapshot") return [name, handler];
    return [name, async (input, context) => {
      const result = await handler(input, context);
      await xtwork.views.notify();
      return result;
    }];
  }));
}

export const tools = withViewNotifications(actions);
const views = withViewNotifications(viewActions);

export function onView(method, input) {
  if (!Object.hasOwn(views, method)) throw new Error("Unknown todo action.");
  const normalized =
    input && typeof input === "object" && !Array.isArray(input) && input.id === undefined && typeof input.todoId === "string"
      ? { ...input, id: input.todoId }
      : input;
  return views[method](normalized);
}

export async function onSchedule(id, payload) {
  const titleSource = payload && typeof payload.title === "string" && payload.title.trim()
    ? payload.title.trim()
    : "待办提醒";
  const dueText = payload && payload.due ? [payload.due, payload.time].filter(Boolean).join(" ") : "";
  const bodySource =
    payload && typeof payload.body === "string" && payload.body.trim()
      ? payload.body.trim()
      : dueText
        ? `截止时间：${dueText}`
        : "待办提醒时间已到";
  await xtwork.notify({
    id: String(id || payload?.entryId || payload?.todoId || "todo-reminder"),
    title: truncateChars(titleSource, 100),
    body: truncateChars(bodySource, 500),
    group: "todo",
  });
  return { notified: true };
}

function toContextCandidate(item) {
  const parts = [];
  if (item.kind === "routine") parts.push("习惯");
  if (item.done) parts.push("已完成");
  if (item.archived) parts.push("已归档");
  if (item.due) parts.push([item.due, item.time].filter(Boolean).join(" "));
  if (item.group) parts.push(item.group);
  if (item.priority && item.priority !== "none") parts.push(`优先级:${item.priority}`);
  return {
    kind: "todo-item",
    id: item.id,
    label: item.title,
    description: parts.join(" · ") || "待办事项",
    meta: {
      done: Boolean(item.done),
      archived: Boolean(item.archived),
      kind: item.kind || "task",
      due: item.due || "",
      time: item.time || "",
      duration: item.duration || 0,
      reminderAt: item.reminderAt || "",
      priority: item.priority || "none",
      group: item.group || "",
    },
  };
}

export async function onContext(method, input = {}) {
  const privateItems = (await all()).filter((item) => scopeOf(item) === "private");
  if (method === "search") {
    const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const rawLimit = Number.isInteger(input.limit) ? input.limit : 20;
    const limit = Math.max(1, Math.min(50, rawLimit));
    const sorted = [
      ...select(privateItems, { filter: "all", query }),
      ...select(privateItems, { filter: "done", query }),
    ];
    return sorted.slice(0, limit).map(toContextCandidate);
  }
  if (method === "resolve") {
    if (input.kind && input.kind !== "todo-item") {
      throw new Error("Unsupported context kind.");
    }
    validateId(input);
    const item = normalizeItem(await xtwork.storage.get(key(input.id)));
    if (!item || scopeOf(item) !== "private") {
      throw new Error("Todo not found.");
    }
    const entries = (await allEntries())
      .filter((entry) => scopeOf(entry) === "private" && entry.taskId === item.id)
      .sort(compareEntries)
      .slice(0, 10)
      .map((entry) => ({
        date: entry.date,
        startTime: entry.startTime || "",
        duration: entry.duration || 30,
        status: entry.status || "open",
      }));
    return {
      kind: "todo-item",
      id: item.id,
      label: item.title,
      payload: {
        id: item.id,
        title: item.title,
        kind: item.kind || "task",
        done: Boolean(item.done),
        archived: Boolean(item.archived),
        due: item.due || "",
        time: item.time || "",
        duration: item.duration || 0,
        reminderAt: item.reminderAt || "",
        priority: item.priority || "none",
        group: item.group || "",
        notes: truncateChars(item.notes || "", 2000),
        scheduleEntries: entries,
        updatedAt: item.updatedAt,
        followUpTool: "todo__list",
      },
    };
  }
  if (method === "suggest") {
    const text = typeof input.text === "string" ? input.text.trim().toLowerCase() : "";
    if (!text) return [];
    const limit = Math.max(1, Math.min(10, Number.isInteger(input.limit) ? input.limit : 5));
    const tokens = text
      .split(/[\s,，。；;、:：!?！？"'《》()（）]+/)
      .filter((t) => Array.from(t).length >= 2);
    const active = select(privateItems, { filter: "all" });
    const scored = [];
    for (const item of active) {
      const hay = `${item.title} ${item.group || ""}`.toLowerCase();
      let score = 0;
      if (text.includes(item.title.toLowerCase())) score += 3;
      for (const token of tokens) {
        if (hay.includes(token)) score += 1;
      }
      if (score > 0) scored.push({ item, score });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((entry) => toContextCandidate(entry.item));
  }
  throw new Error("Unknown context method.");
}
