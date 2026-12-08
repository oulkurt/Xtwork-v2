import { CheckIcon, FolderIcon, PencilIcon, PlusIcon, TagIcon, Trash2Icon, XIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import type { PlanningGroup, PlanningTag } from "./calendarClient";

export const CALENDAR_GROUP_COLORS = [
  "#2563eb",
  "#7c3aed",
  "#db2777",
  "#dc2626",
  "#d97706",
  "#059669",
  "#0891b2",
];

export function calendarGroupColor(group?: { readonly id: string; readonly color?: string }): string | undefined {
  if (!group) return undefined;
  if (group.color) return group.color;
  let hash = 0;
  for (const ch of group.id) hash = (hash * 31 + ch.charCodeAt(0)) | 0;
  return CALENDAR_GROUP_COLORS[Math.abs(hash) % CALENDAR_GROUP_COLORS.length];
}

export interface PlanningGroupTagManagerProps {
  readonly groups: ReadonlyArray<PlanningGroup>;
  readonly tags: ReadonlyArray<PlanningTag>;
  readonly getGroupUsageCount: (groupId: string) => number;
  readonly onCreateGroup: (name: string, color: string) => Promise<void>;
  readonly onRenameGroup: (group: PlanningGroup, name: string) => Promise<void>;
  readonly onDeleteGroup: (group: PlanningGroup) => Promise<void>;
  readonly onCreateTag: (name: string, color: string) => Promise<void>;
  readonly onDeleteTag: (tag: PlanningTag) => Promise<void>;
}

export function PlanningGroupTagManager({
  groups,
  tags,
  getGroupUsageCount,
  onCreateGroup,
  onRenameGroup,
  onDeleteGroup,
  onCreateTag,
  onDeleteTag,
}: PlanningGroupTagManagerProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"groups" | "tags">("groups");
  const [newName, setNewName] = useState("");
  const [selectedColor, setSelectedColor] = useState(CALENDAR_GROUP_COLORS[0]!);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [busy, setBusy] = useState(false);

  const handleCreate = async () => {
    const trimmed = newName.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      if (tab === "groups") await onCreateGroup(trimmed, selectedColor);
      else await onCreateTag(trimmed, selectedColor);
      setNewName("");
    } finally {
      setBusy(false);
    }
  };

  const handleCommitRename = async (group: PlanningGroup) => {
    const trimmed = renameText.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      await onRenameGroup(group, trimmed);
      setRenamingId(null);
      setRenameText("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={() => setOpen((current) => !current)}
        data-testid="calendar-group-tag-trigger"
      >
        <FolderIcon className="mr-1.5 size-3.5" />
        分组与标签
      </Button>

      {open ? (
        <div
          data-testid="calendar-group-tag-popover"
          className="absolute left-0 top-full z-50 mt-2 w-80 rounded-xl border border-border bg-popover p-3 text-popover-foreground shadow-xl"
        >
          <div className="mb-3 flex items-center justify-between gap-2 border-b border-border/60 pb-2">
            <div className="flex gap-1">
              <Button
                type="button"
                variant={tab === "groups" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setTab("groups")}
              >
                <FolderIcon className="mr-1 size-3" />
                分组 ({groups.length})
              </Button>
              <Button
                type="button"
                variant={tab === "tags" ? "secondary" : "ghost"}
                size="xs"
                onClick={() => setTab("tags")}
              >
                <TagIcon className="mr-1 size-3" />
                标签 ({tags.length})
              </Button>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => setOpen(false)}
              aria-label="关闭分组与标签管理"
            >
              <XIcon className="size-3.5" />
            </Button>
          </div>

          <div className="mb-2.5 space-y-2">
            <div className="flex items-center gap-1.5">
              <Input
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleCreate();
                  }
                }}
                placeholder={tab === "groups" ? "输入新分组名称" : "输入新标签名称"}
                className="h-8 text-xs"
              />
              <Button
                type="button"
                size="sm"
                className="h-8 px-2.5"
                disabled={!newName.trim() || busy}
                onClick={() => void handleCreate()}
                aria-label={tab === "groups" ? "添加分组" : "添加标签"}
              >
                <PlusIcon className="size-3.5" />
              </Button>
            </div>
            <div className="flex items-center gap-1.5">
              {CALENDAR_GROUP_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  onClick={() => setSelectedColor(color)}
                  aria-label={`选择颜色 ${color}`}
                  className={
                    selectedColor === color
                      ? "size-4 rounded-full ring-2 ring-ring ring-offset-1 ring-offset-popover"
                      : "size-4 rounded-full opacity-75 hover:opacity-100"
                  }
                  style={{ backgroundColor: color }}
                />
              ))}
            </div>
          </div>

          {tab === "groups" ? (
            <div className="max-h-56 space-y-1 overflow-y-auto">
              {groups.length === 0 ? (
                <p className="py-4 text-center text-xs text-muted-foreground">暂无日程分组</p>
              ) : (
                groups.map((group) => (
                  <div
                    key={group.id}
                    className="flex items-center gap-1.5 rounded-md px-1.5 py-1 hover:bg-muted/50"
                  >
                    <span
                      className="size-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: calendarGroupColor(group) }}
                    />
                    {renamingId === group.id ? (
                      <>
                        <Input
                          value={renameText}
                          onChange={(event) => setRenameText(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void handleCommitRename(group);
                            if (event.key === "Escape") setRenamingId(null);
                          }}
                          className="h-7 flex-1 text-xs"
                        />
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => void handleCommitRename(group)}
                          aria-label="确认重命名"
                        >
                          <CheckIcon className="size-3" />
                        </Button>
                      </>
                    ) : (
                      <>
                        <span className="min-w-0 flex-1 truncate text-xs">{group.name}</span>
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          {getGroupUsageCount(group.id)}
                        </span>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => {
                            setRenamingId(group.id);
                            setRenameText(group.name);
                          }}
                          aria-label={`重命名 ${group.name}`}
                        >
                          <PencilIcon className="size-3" />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          onClick={() => void onDeleteGroup(group)}
                          aria-label={`删除分组 ${group.name}`}
                        >
                          <Trash2Icon className="size-3 text-destructive" />
                        </Button>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
          ) : (
            <div className="flex max-h-56 flex-wrap gap-1.5 overflow-y-auto pt-1">
              {tags.length === 0 ? (
                <p className="w-full py-4 text-center text-xs text-muted-foreground">暂无标签</p>
              ) : (
                tags.map((tag) => (
                  <span
                    key={tag.id}
                    className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs"
                  >
                    <span
                      className="size-2 rounded-full"
                      style={{ backgroundColor: tag.color ?? "#64748b" }}
                    />
                    #{tag.name}
                    <button
                      type="button"
                      onClick={() => void onDeleteTag(tag)}
                      aria-label={`删除标签 ${tag.name}`}
                      className="ml-0.5 text-muted-foreground hover:text-destructive"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </span>
                ))
              )}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
