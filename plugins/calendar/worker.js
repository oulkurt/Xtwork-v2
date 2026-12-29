const filters = ["all", "today", "week", "upcoming"];
const stringFields = [
  "title",
  "startDate",
  "startAt",
  "endAt",
  "timeZone",
  "location",
  "notes",
  "reminderAt",
];
const key = (id) => `event:${id}`;
const undoKey = (id) => `undo:${id}`;
const scheduleKey = (id) => `calendar:${id}`;
const length = (s) => Array.from(s).length;
const dateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const truncateChars = (s, max) => {
  const chars = Array.from(String(s || ""));
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
};

function byteLength(value) {
  return Array.from(JSON.stringify(value)).reduce((sum, char) => {
    const n = char.codePointAt(0);
    return sum + (n < 128 ? 1 : n < 2048 ? 2 : n < 65536 ? 3 : 4);
  }, 0);
}

function defaultTimeZone() {
  try {
    if (typeof Intl !== "undefined" && Intl.DateTimeFormat) {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    }
  } catch {}
  return "UTC";
}

function validateDateString(value, fieldName) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new Error(`${fieldName} must be in YYYY-MM-DD format.`);
  }
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(y, m - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) {
    throw new Error(`${fieldName} must be a valid calendar date.`);
  }
}

function parseIsoWithOffset(value) {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value,
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return null;
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) return null;
  let offsetMinutes = 0;
  if (match[7] !== "Z") {
    const offHour = Number(match[9]);
    const offMin = Number(match[10]);
    if (offHour > 23 || offMin > 59) return null;
    offsetMinutes = (match[8] === "-" ? -1 : 1) * (offHour * 60 + offMin);
  }
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return { ms, offsetSuffix: match[7], offsetMinutes };
}

function addMinutesPreservingOffset(iso, minutes) {
  const parsed = parseIsoWithOffset(iso);
  if (!parsed) throw new Error("startAt must be a valid ISO 8601 timestamp with offset.");
  const shifted = new Date(parsed.ms + (minutes + parsed.offsetMinutes) * 60000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}T${pad(shifted.getUTCHours())}:${pad(shifted.getUTCMinutes())}:${pad(shifted.getUTCSeconds())}${parsed.offsetSuffix}`;
}

function validateTimeZone(value) {
  if (!value) return;
  if (length(value) > 64 || !/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(value)) {
    throw new Error("timeZone must be a valid IANA time zone.");
  }
  try {
    if (typeof Intl !== "undefined" && Intl.DateTimeFormat) {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    }
  } catch {
    throw new Error("timeZone must be a valid IANA time zone.");
  }
}

function validateId(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.id !== "string" || !input.id) {
    throw new Error("id is required.");
  }
}

function validateFields(input, creating = false) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected an object.");
  }
  for (const name of stringFields) {
    if (input[name] !== undefined && typeof input[name] !== "string") {
      throw new Error(`${name} must be a string.`);
    }
  }
  if (input.allDay !== undefined && typeof input.allDay !== "boolean") {
    throw new Error("allDay must be a boolean.");
  }
  if (
    (creating || input.title !== undefined) &&
    (!input.title || !input.title.trim() || length(input.title) > 200)
  ) {
    throw new Error("title must contain 1–200 characters.");
  }
  if (input.location !== undefined && length(input.location) > 200) {
    throw new Error("location must contain at most 200 characters.");
  }
  if (input.notes !== undefined && length(input.notes) > 2000) {
    throw new Error("notes must contain at most 2000 characters.");
  }
  if (input.startDate) validateDateString(input.startDate, "startDate");
  if (input.startAt && !parseIsoWithOffset(input.startAt)) {
    throw new Error("startAt must be an ISO 8601 timestamp with timezone offset.");
  }
  if (input.endAt && !parseIsoWithOffset(input.endAt)) {
    throw new Error("endAt must be an ISO 8601 timestamp with timezone offset.");
  }
  if (input.reminderAt && !parseIsoWithOffset(input.reminderAt)) {
    throw new Error("reminderAt must be an ISO 8601 timestamp with timezone offset.");
  }
  if (input.timeZone) validateTimeZone(input.timeZone);
}

function normalizeEventTimes(candidate, endWasOmitted = false) {
  const allDay =
    candidate.allDay !== undefined
      ? candidate.allDay
      : !candidate.startAt && Boolean(candidate.startDate);
  let startDate = candidate.startDate || "";
  let startAt = candidate.startAt || "";
  let endAt = candidate.endAt || "";
  let defaultDurationApplied = false;

  if (allDay) {
    if (!startDate && startAt) {
      startDate = startAt.slice(0, 10);
      validateDateString(startDate, "startDate");
    }
    if (!startDate) {
      throw new Error("startDate is required for all-day events.");
    }
    if (startAt && endAt && Date.parse(endAt) <= Date.parse(startAt)) {
      throw new Error("endAt must be after startAt.");
    }
  } else {
    if (!startAt) {
      throw new Error("startAt is required for timed events.");
    }
    if (!startDate) {
      startDate = startAt.slice(0, 10);
      validateDateString(startDate, "startDate");
    }
    if (!endAt && endWasOmitted) {
      endAt = addMinutesPreservingOffset(startAt, 30);
      defaultDurationApplied = true;
    }
    if (!endAt) {
      throw new Error("endAt is required for timed events.");
    }
    if (Date.parse(endAt) <= Date.parse(startAt)) {
      throw new Error("endAt must be after startAt.");
    }
  }

  return { allDay, startDate, startAt, endAt, defaultDurationApplied };
}

async function syncSchedule(previous, next) {
  if (!xtwork?.schedule) return;
  const id = scheduleKey((next || previous).id);
  if (!next || !next.reminderAt) {
    if (previous?.reminderAt) {
      await xtwork.schedule.cancel(id);
    }
    return;
  }
  await xtwork.schedule.set(id, {
    at: next.reminderAt,
    payload: {
      eventId: next.id,
      title: next.title,
      allDay: next.allDay,
      startDate: next.startDate,
      startAt: next.startAt,
      endAt: next.endAt,
      location: next.location,
      reminderAt: next.reminderAt,
    },
  });
}

async function all() {
  const keys = await xtwork.storage.list("event:");
  return (await xtwork.storage.getMany(keys)).filter(Boolean);
}

function eventDateKey(item) {
  if (!item.allDay && item.startAt) {
    const ms = Date.parse(item.startAt);
    if (!Number.isNaN(ms)) return dateKey(new Date(ms));
  }
  return item.startDate || "";
}

function eventSortMs(item) {
  if (!item.allDay && item.startAt) {
    const ms = Date.parse(item.startAt);
    if (!Number.isNaN(ms)) return ms;
  }
  if (item.startDate) {
    const [y, m, d] = item.startDate.split("-").map(Number);
    return new Date(y, m - 1, d).getTime();
  }
  return 0;
}

function select(items, input = {}) {
  const filter = input.filter || "all";
  if (!filters.includes(filter)) {
    throw new Error("filter must be all, today, week, or upcoming.");
  }
  const query = (input.query || "").trim().toLowerCase();
  const now = new Date();
  const nowMs = now.getTime();
  const today = dateKey(now);
  const last = dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6));
  const todayStartMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const todayEndMs = todayStartMs + 86400000 - 1;
  const weekEndMs = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7).getTime() - 1;

  return items
    .filter((item) => {
      if (query) {
        const hay = `${item.title} ${item.location || ""} ${item.notes || ""}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      if (filter === "all") return true;
      const itemDate = eventDateKey(item);
      if (filter === "today") {
        if (!item.allDay && item.startAt && item.endAt) {
          const s = Date.parse(item.startAt);
          const e = Date.parse(item.endAt);
          return s <= todayEndMs && e >= todayStartMs;
        }
        return itemDate === today;
      }
      if (filter === "week") {
        if (!item.allDay && item.startAt && item.endAt) {
          const s = Date.parse(item.startAt);
          const e = Date.parse(item.endAt);
          return s <= weekEndMs && e >= todayStartMs;
        }
        return itemDate >= today && itemDate <= last;
      }
      if (!item.allDay && item.startAt) {
        const endMs = Date.parse(item.endAt || item.startAt);
        return endMs >= nowMs;
      }
      return itemDate >= today;
    })
    .sort((a, b) => eventSortMs(a) - eventSortMs(b) || a.createdAt.localeCompare(b.createdAt));
}

async function create(input, context) {
  validateFields(input, true);
  if (!input.startDate && !input.startAt) {
    throw new Error("startDate or startAt is required.");
  }
  let id;
  if (context?.operationKey) {
    id = `req-${context.operationKey}`;
    const previous = await xtwork.storage.get(key(id));
    if (previous) return previous;
    if (await xtwork.storage.get(undoKey(id))) return { id, undone: true };
  }
  if ((await xtwork.storage.list("event:")).length >= 1000) {
    throw new Error("The 1000 event limit has been reached.");
  }
  if (!id) {
    do {
      id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    } while (await xtwork.storage.get(key(id)));
  }
  const normalized = normalizeEventTimes(
    {
      allDay: input.allDay,
      startDate: input.startDate || "",
      startAt: input.startAt || "",
      endAt: input.endAt || "",
    },
    input.endAt === undefined || input.endAt === "",
  );
  const now = new Date().toISOString();
  const item = {
    id,
    title: input.title.trim(),
    allDay: normalized.allDay,
    startDate: normalized.startDate,
    startAt: normalized.startAt,
    endAt: normalized.endAt,
    timeZone: input.timeZone || defaultTimeZone(),
    location: (input.location || "").trim(),
    notes: input.notes || "",
    reminderAt: input.reminderAt || "",
    createdAt: now,
    updatedAt: now,
    ...(context?.threadId ? { sourceThreadId: context.threadId } : {}),
  };
  await xtwork.storage.set(key(item.id), item);
  await syncSchedule(null, item);
  return normalized.defaultDurationApplied ? { ...item, defaultDurationApplied: true } : item;
}

const actions = {
  create,
  update: async (input) => {
    validateId(input);
    const current = await xtwork.storage.get(key(input.id));
    if (!current) throw new Error("Calendar event not found.");
    const changes = { ...input };
    delete changes.id;
    validateFields(changes, false);
    const nextAllDay = changes.allDay !== undefined ? changes.allDay : current.allDay;
    const candidate = {
      allDay: nextAllDay,
      startDate: changes.startDate !== undefined ? changes.startDate : (changes.startAt ? changes.startAt.slice(0, 10) : current.startDate),
      startAt: changes.startAt !== undefined ? changes.startAt : (nextAllDay && changes.allDay === true ? "" : current.startAt),
      endAt: changes.endAt !== undefined ? changes.endAt : (nextAllDay && changes.allDay === true ? "" : current.endAt),
    };
    const endWasOmitted =
      !nextAllDay &&
      (changes.endAt === undefined || changes.endAt === "") &&
      !candidate.endAt;
    const normalized = normalizeEventTimes(candidate, endWasOmitted);
    const item = {
      ...current,
      title: changes.title !== undefined ? changes.title.trim() : current.title,
      allDay: normalized.allDay,
      startDate: normalized.startDate,
      startAt: normalized.startAt,
      endAt: normalized.endAt,
      timeZone: changes.timeZone !== undefined ? (changes.timeZone || defaultTimeZone()) : current.timeZone,
      location: changes.location !== undefined ? changes.location.trim() : current.location,
      notes: changes.notes !== undefined ? changes.notes : current.notes,
      reminderAt: changes.reminderAt !== undefined ? changes.reminderAt : (current.reminderAt || ""),
      updatedAt: new Date().toISOString(),
    };
    await xtwork.storage.set(key(item.id), item);
    await syncSchedule(current, item);
    return item;
  },
  delete: async (input) => {
    validateId(input);
    const current = await xtwork.storage.get(key(input.id));
    if (input.undoCreatedAt !== undefined) {
      if (!current) return { id: input.id, deleted: true };
      if (
        !current.sourceThreadId ||
        current.createdAt !== input.undoCreatedAt ||
        current.updatedAt !== input.undoCreatedAt
      ) {
        return { id: input.id, deleted: false };
      }
      if (input.id.startsWith("req-")) {
        await xtwork.storage.set(undoKey(input.id), true);
      }
    }
    if (!current) throw new Error("Calendar event not found.");
    await syncSchedule(current, null);
    await xtwork.storage.delete(key(input.id));
    return { id: input.id, deleted: true };
  },
  list: async (input = {}) => {
    const { limit = 50, offset = 0 } = input;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new Error("limit must be an integer from 1 to 200.");
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 1000) {
      throw new Error("offset must be an integer from 0 to 1000.");
    }
    const items = input.id
      ? [await xtwork.storage.get(key(input.id))].filter(Boolean)
      : select(await all(), input);
    const result = [];
    let size = 0;
    for (const item of items.slice(offset, offset + limit)) {
      const bytes = byteLength(item);
      if (size + bytes > 100000) break;
      size += bytes;
      result.push(item);
    }
    const next = offset + result.length;
    return { total: items.length, items: result, nextOffset: next < items.length ? next : null };
  },
};

export const tools = actions;

export function onView(method, input) {
  if (!(method in actions)) throw new Error("Unknown calendar action.");
  return actions[method](input);
}

export async function onSchedule(id, payload) {
  const titleSource =
    payload && typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : "日程提醒";
  const timeText = payload?.allDay
    ? `${payload.startDate || ""} 全天`.trim()
    : payload?.startAt
      ? `${payload.startAt.slice(0, 16).replace("T", " ")}${payload.endAt ? " - " + payload.endAt.slice(11, 16) : ""}`
      : payload?.startDate || "";
  const parts = [timeText, payload?.location].filter(Boolean);
  const bodySource = parts.length ? parts.join(" · ") : "日程提醒时间已到";
  await xtwork.notify({
    id: String(id || payload?.eventId || "calendar-reminder"),
    title: truncateChars(titleSource, 100),
    body: truncateChars(bodySource, 500),
    group: "calendar",
  });
  return { notified: true };
}

function formatRangeDescription(item) {
  const timeText = item.allDay
    ? `${item.startDate} 全天`
    : item.startAt
      ? `${item.startAt.slice(0, 16).replace("T", " ")}${item.endAt ? " - " + item.endAt.slice(11, 16) : ""}`
      : item.startDate;
  return [timeText, item.location].filter(Boolean).join(" · ") || "日程";
}

function toContextCandidate(item) {
  return {
    kind: "calendar-event",
    id: item.id,
    label: item.title,
    description: formatRangeDescription(item),
    meta: {
      allDay: Boolean(item.allDay),
      startDate: item.startDate || "",
      startAt: item.startAt || "",
      endAt: item.endAt || "",
      timeZone: item.timeZone || "",
      location: item.location || "",
      reminderAt: item.reminderAt || "",
    },
  };
}

export async function onContext(method, input = {}) {
  const items = await all();
  if (method === "search") {
    const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
    const rawLimit = Number.isInteger(input.limit) ? input.limit : 20;
    const limit = Math.max(1, Math.min(50, rawLimit));
    const filtered = select(items, { filter: query ? "all" : "upcoming", query });
    const list = filtered.length || query ? filtered : select(items, { filter: "all" });
    return list.slice(0, limit).map(toContextCandidate);
  }
  if (method === "resolve") {
    if (input.kind && input.kind !== "calendar-event") {
      throw new Error("Unsupported context kind.");
    }
    validateId(input);
    const item = await xtwork.storage.get(key(input.id));
    if (!item) throw new Error("Calendar event not found.");
    return {
      kind: "calendar-event",
      id: item.id,
      label: item.title,
      payload: {
        id: item.id,
        title: item.title,
        allDay: Boolean(item.allDay),
        startDate: item.startDate || "",
        startAt: item.startAt || "",
        endAt: item.endAt || "",
        timeZone: item.timeZone || "",
        location: item.location || "",
        notes: truncateChars(item.notes || "", 2000),
        reminderAt: item.reminderAt || "",
        updatedAt: item.updatedAt,
        followUpTool: "calendar__list",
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
    const upcoming = select(items, { filter: "upcoming" });
    const pool = upcoming.length ? upcoming : items;
    const scored = [];
    for (const item of pool) {
      const hay = `${item.title} ${item.location || ""} ${item.startDate || ""}`.toLowerCase();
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
