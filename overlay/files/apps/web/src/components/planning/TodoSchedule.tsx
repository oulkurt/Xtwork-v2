import { useEffect, useState } from "react";
import {
  callPluginView,
  pluginViewsNotifyEvent,
} from "../plugins/pluginClient";
import { usePluginDockStore } from "../plugins/pluginDockStore";
import { Button } from "../ui/button";
import { Dialog, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import type { CalendarEvent } from "./calendarClient";

interface TodoEntry {
  readonly id: string;
  readonly taskId: string;
  readonly date: string;
  readonly startTime: string;
  readonly duration: number;
  readonly status: "open" | "done" | "skipped";
  readonly derived?: boolean;
  readonly updatedAt: string;
}

interface PlannerSnapshot {
  readonly items: ReadonlyArray<{ id: string; title: string; archived: boolean; createdAt: string }>;
  readonly entries: ReadonlyArray<TodoEntry>;
  readonly dueEntries: ReadonlyArray<TodoEntry>;
}

interface ScheduledTodo extends CalendarEvent {
  readonly entry: TodoEntry;
  readonly taskTitle: string;
}

async function loadScheduledTodos(): Promise<ScheduledTodo[]> {
  const snapshot = await callPluginView("todo", "plannerSnapshot") as PlannerSnapshot;
  const tasks = new Map(snapshot.items.map((item) => [item.id, item]));
  const todos: ScheduledTodo[] = [];
  for (const entry of [...snapshot.entries, ...snapshot.dueEntries]) {
    const task = tasks.get(entry.taskId);
    if (!task || task.archived) continue;
    const startAt = Date.parse(`${entry.date}T${entry.startTime || "00:00"}:00`);
    const label = entry.derived ? "截止" : "待办";
    const prefix = entry.status === "done" ? "已完成" : entry.status === "skipped" ? "已跳过" : label;
    todos.push({
      id: `todo:${entry.id}`,
      title: `${prefix} · ${task.title}`,
      taskTitle: task.title,
      startAt,
      ...(entry.startTime ? { endAt: startAt + entry.duration * 60_000 } : {}),
      allDay: !entry.startTime,
      tags: [],
      reminders: [],
      todoId: entry.taskId,
      createdAt: Date.parse(task.createdAt),
      updatedAt: Date.parse(entry.updatedAt),
      entry,
    });
  }
  return todos;
}

export function useScheduledTodos(active: boolean) {
  const enabled = usePluginDockStore((state) =>
    state.catalog.some((plugin) => plugin.pluginId === "todo"),
  );
  const [todos, setTodos] = useState<ScheduledTodo[]>([]);
  useEffect(() => {
    if (!enabled) {
      setTodos([]);
      return;
    }
    if (!active) return;
    let revision = 0;
    const refresh = async (event?: Event) => {
      const source = (event as CustomEvent<{ pluginId?: string }> | undefined)?.detail?.pluginId;
      if (source && source !== "todo") return;
      const current = ++revision;
      try {
        const next = await loadScheduledTodos();
        if (current === revision) setTodos(next);
      } catch (error) {
        if (current === revision) {
          toastManager.add({ type: "error", title: formatXtworkError(error, { fallback: "加载待办排期失败" }) });
        }
      }
    };
    void refresh();
    window.addEventListener(pluginViewsNotifyEvent, refresh);
    return () => {
      revision++;
      window.removeEventListener(pluginViewsNotifyEvent, refresh);
    };
  }, [active, enabled]);
  return todos;
}

export async function rescheduleTodo(
  entry: TodoEntry,
  date: string,
  startTime: string,
  duration: number,
) {
  if (entry.derived) {
    await callPluginView("todo", "update", { id: entry.taskId, due: date, time: startTime, duration });
  } else {
    await callPluginView("todo", "entryUpdate", { id: entry.id, date, startTime, duration });
  }
}

export function TodoScheduleDialog({ todo, onClose }: { todo: ScheduledTodo; onClose: () => void }) {
  const { entry } = todo;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const done = entry.status === "done";

  async function save(action: () => Promise<unknown>) {
    if (saving) return;
    setSaving(true);
    try {
      await action();
      onClose();
    } catch (cause) {
      setError(formatXtworkError(cause, { fallback: "更新待办排期失败" }));
      setSaving(false);
    }
  }

  async function toggleDone() {
    if (entry.derived) {
      await callPluginView("todo", "complete", { id: entry.taskId, done: !done });
    } else {
      await callPluginView("todo", "entryUpdate", { id: entry.id, status: done ? "open" : "done" });
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogPopup className="max-w-sm">
        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void save(() => rescheduleTodo(entry, String(form.get("date")), String(form.get("time")), Number(form.get("duration"))));
          }}
        >
          <DialogHeader>
            <DialogTitle className="line-clamp-2 break-words pr-6 text-base">{todo.title}</DialogTitle>
          </DialogHeader>
          <DialogPanel className="space-y-3 text-xs">
            <label className="grid gap-1">
              {entry.derived ? "截止日期" : "排期日期"}
              <Input name="date" type="date" required defaultValue={entry.date} />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1">
                {entry.derived ? "截止时间" : "开始时间"}
                <Input name="time" type="time" defaultValue={entry.startTime} />
              </label>
              <label className="grid gap-1">
                时长（分钟）
                <Input name="duration" type="number" required min={entry.derived ? 1 : 5} max={720} defaultValue={entry.duration} />
              </label>
            </div>
            {error && <p role="alert" className="text-destructive">{error}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void save(toggleDone)}>
              {done ? "重新打开" : entry.derived ? "标记完成" : "完成本次排期"}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onClose}>取消</Button>
            <Button type="submit" size="sm" disabled={saving}>保存</Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
