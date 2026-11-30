const priorities = ["none", "low", "medium", "high"];
const filters = ["all", "today", "week", "done", "overdue"];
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
const scheduleKey = (id) => `todo:${id}`;
const scopeOf = (value) => value?.scope ?? "private";
const matchesScope = (item, context) => item && scopeOf(item) === scopeOf(context);
const dateKey = (date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const length = (s) => Array.from(s).length;
const truncateChars = (s, max) => {
  const chars = Array.from(String(s || ""));
  return chars.length <= max ? chars.join("") : chars.slice(0, max).join("");
};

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

function validateId(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) || typeof input.id !== "string" || !input.id) {
    throw new Error("id is required.");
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
  if (input.priority !== undefined && !priorities.includes(input.priority))
    throw new Error("priority must be none, low, medium, or high.");
  if (input.due) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(input.due))
      throw new Error("due must be a local date in YYYY-MM-DD format.");
    const [y, m, d] = input.due.split("-").map(Number);
    const date = new Date(y, m - 1, d);
    if (
      date.getFullYear() !== y ||
      date.getMonth() !== m - 1 ||
      date.getDate() !== d
    )
      throw new Error("due must be a valid local date.");
  }
  if (input.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time))
    throw new Error("time must be in HH:MM format.");
  if (input.time && !input.due) throw new Error("time requires due.");
  if (input.reminderAt && !isValidIsoTimestampWithOffset(input.reminderAt))
    throw new Error("reminderAt must be an ISO 8601 timestamp with timezone offset.");
}

async function syncSchedule(previous, next) {
  if (!xtwork?.schedule) return;
  const id = scheduleKey((next || previous).id);
  if (!next || next.done || !next.reminderAt) {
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

async function all() {
  const keys = await xtwork.storage.list("item:");
  return (await xtwork.storage.getMany(keys)).filter(Boolean);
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
    due: input.due || "",
    time: input.time || "",
    priority: input.priority || "none",
    reminderAt: input.reminderAt || "",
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
    throw new Error("filter must be all, today, week, done, or overdue.");
  if (input.group !== undefined && typeof input.group !== "string")
    throw new Error("group must be a string.");
  const query = (input.query || "").trim().toLowerCase();
  const now = new Date(),
    today = dateKey(now),
    end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6),
    last = dateKey(end);
  return items
    .filter(
      (item) =>
        (!query ||
          item.title.toLowerCase().includes(query) ||
          (item.notes && item.notes.toLowerCase().includes(query)) ||
          (item.group && item.group.toLowerCase().includes(query))) &&
        (input.group === undefined || item.group === input.group) &&
        (filter === "done"
          ? item.done
          : !item.done &&
            (filter === "all" ||
              (filter === "today" && item.due === today) ||
              (filter === "week" && item.due >= today && item.due <= last) ||
              (filter === "overdue" && item.due && item.due < today))),
    )
    .sort((a, b) =>
      filter === "done"
        ? b.doneAt.localeCompare(a.doneAt)
        : (a.due || "9999").localeCompare(b.due || "9999") ||
          (a.time || "99:99").localeCompare(b.time || "99:99") ||
          priorities.indexOf(b.priority) - priorities.indexOf(a.priority) ||
          a.createdAt.localeCompare(b.createdAt),
    );
}

const actions = {
  create,
  update: async (input, context) => {
    validateId(input);
    const current = await xtwork.storage.get(key(input.id));
    if (!matchesScope(current, context)) throw new Error("Todo not found.");
    const changes = { ...input };
    delete changes.id;
    const next = {
      ...current,
      reminderAt: current.reminderAt || "",
      ...Object.fromEntries(fields.map((name) => [name, changes[name] ?? (current[name] ?? "")])),
    };
    if (!next.due && (changes.time === undefined || changes.time === "")) next.time = "";
    validate(next);
    next.title = next.title.trim();
    next.group = next.group.trim();
    const now = new Date().toISOString();
    const item = {
      ...next,
      updatedAt: now,
    };
    await xtwork.storage.set(key(item.id), item);
    await syncSchedule(current, item);
    return item;
  },
  complete: async (input, context) => {
    validateId(input);
    const current = await xtwork.storage.get(key(input.id));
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
      ? [await xtwork.storage.get(key(input.id))].filter((item) => matchesScope(item, context))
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
};

export const tools = actions;

export function onView(method, input) {
  if (!(method in actions)) throw new Error("Unknown todo action.");
  const normalized =
    input && typeof input === "object" && !Array.isArray(input) && input.id === undefined && typeof input.todoId === "string"
      ? { ...input, id: input.todoId }
      : input;
  return actions[method](normalized);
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
    id: String(id || payload?.todoId || "todo-reminder"),
    title: truncateChars(titleSource, 100),
    body: truncateChars(bodySource, 500),
    group: "todo",
  });
  return { notified: true };
}

function toContextCandidate(item) {
  const parts = [];
  if (item.done) parts.push("已完成");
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
      due: item.due || "",
      time: item.time || "",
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
    const item = await xtwork.storage.get(key(input.id));
    if (!item || scopeOf(item) !== "private") {
      throw new Error("Todo not found.");
    }
    return {
      kind: "todo-item",
      id: item.id,
      label: item.title,
      payload: {
        id: item.id,
        title: item.title,
        done: Boolean(item.done),
        due: item.due || "",
        time: item.time || "",
        reminderAt: item.reminderAt || "",
        priority: item.priority || "none",
        group: item.group || "",
        notes: truncateChars(item.notes || "", 2000),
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
