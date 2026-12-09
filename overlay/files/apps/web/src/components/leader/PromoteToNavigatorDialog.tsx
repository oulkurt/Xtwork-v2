import { useEffect, useMemo, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "@tanstack/react-router";
import { Loader2Icon, ShieldAlertIcon, SparklesIcon, XIcon } from "lucide-react";
import { useProjects } from "../../state/entities";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import {
  closePromoteNavigatorDialog,
  useLeaderDirectory,
  usePromoteNavigatorDialogState,
} from "./leaderDirectoryStore";
import {
  LEADER_ROLE_TEMPLATES,
  emitNavigatorsChanged,
  leaderRequest,
  useNavigatorLang,
  type LeaderProfile,
} from "./leaderTypes";
import { NavigatorAvatarEditor } from "./NavigatorAvatarEditor";
import { parseNavigatorAvatar, pickRandomNavigatorAvatar } from "./navigatorAvatarModel";

export function PromoteToNavigatorDialog() {
  const target = usePromoteNavigatorDialogState();
  const { leaders } = useLeaderDirectory();
  const projects = useProjects();
  const navigate = useNavigate();
  const lang = useNavigatorLang();
  const isEn = lang === "en";

  const usedShapeIds = useMemo(
    () => leaders.map((item) => parseNavigatorAvatar(item.avatar, item.id).shapeId),
    [leaders],
  );

  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState(() => pickRandomNavigatorAvatar().encoded);
  const [role, setRole] = useState("");
  const [awarenessKind, setAwarenessKind] = useState<"all_local" | "projects" | "none">("all_local");
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!target) return;
    setName(target.title.trim() || (isEn ? "New Navigator" : "新领航员"));
    setAvatar(pickRandomNavigatorAvatar({ usedShapeIds }).encoded);
    setRole("");
    setAwarenessKind("all_local");
    setProjectIds(target.projectId ? [target.projectId] : []);
    setError("");
    setSubmitting(false);
  }, [target?.threadId]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) {
        event.preventDefault();
        closePromoteNavigatorDialog();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [target, submitting]);

  if (!target) return null;

  const selectableProjects = projects.filter((p) => !p.isScratch && !p.archived);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName || submitting) return;
    setSubmitting(true);
    setError("");
    try {
      const res = await leaderRequest<{ leader: LeaderProfile; threadId: string }>(
        "leaders/promote-thread",
        {
          threadId: target.threadId,
          name: trimmedName,
          avatar,
          role,
          awarenessScope: {
            kind: awarenessKind,
            projectIds: awarenessKind === "projects" ? projectIds : [],
          },
        },
      );
      emitNavigatorsChanged();
      closePromoteNavigatorDialog();
      toastManager.add({
        type: "success",
        title: isEn ? `Promoted to Navigator "${res.leader.name}"` : `已转为领航员「${res.leader.name}」`,
        description: isEn
          ? "Pinned to the Navigators section with persistent memory and @mentions."
          : "已置顶到侧栏「领航员」分区，保留完整历史对话并开启记忆与跨对话 @ 调用。",
      });
      void navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: target.environmentId, threadId: res.threadId },
      });
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : isEn
            ? "Failed to promote thread to Navigator."
            : "转为领航员失败。",
      );
      setSubmitting(false);
    }
  };

  const modal = (
    <div
      data-testid="promote-navigator-dialog-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isEn ? "Promote thread to Navigator" : "将对话转为领航员"}
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs [-webkit-app-region:no-drag]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting) {
          closePromoteNavigatorDialog();
        }
      }}
    >
      <div
        data-testid="promote-navigator-dialog"
        className="max-h-[85vh] w-full max-w-lg overflow-x-hidden overflow-y-auto rounded-2xl border border-border bg-popover p-5 shadow-xl"
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <SparklesIcon className="size-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold text-foreground">
              {isEn ? "Promote thread to Navigator" : "将当前对话转为领航员"}
            </h2>
          </div>
          <button
            type="button"
            aria-label={isEn ? "Close dialog" : "关闭弹窗"}
            disabled={submitting}
            onClick={closePromoteNavigatorDialog}
            className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <XIcon className="size-4" aria-hidden="true" />
          </button>
        </div>

        <form className="space-y-4" onSubmit={(event) => void handleSubmit(event)}>
          <label className="grid gap-1 text-xs font-medium text-foreground">
            {isEn ? "Navigator name" : "领航员名字"}
            <Input
              data-testid="promote-navigator-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={isEn ? "Name this Navigator" : "给领航员起个名字"}
              required
            />
          </label>

          <NavigatorAvatarEditor
            value={avatar}
            leaderId="promote-preview"
            usedShapeIds={usedShapeIds}
            lang={lang}
            onChange={setAvatar}
          />

          <div className="space-y-1.5">
            <label className="text-xs font-medium text-foreground" htmlFor="promote-navigator-role">
              {isEn ? "Role & instructions (optional)" : "角色定位与职责（可选）"}
            </label>
            <textarea
              id="promote-navigator-role"
              data-testid="promote-navigator-role"
              rows={3}
              value={role}
              onChange={(event) => setRole(event.target.value)}
              placeholder={isEn ? "Describe what this Navigator owns..." : "描述它负责的方向、风格和边界..."}
              className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex flex-wrap gap-1.5">
              {LEADER_ROLE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  onClick={() => setRole(isEn ? tpl.promptEn : tpl.prompt)}
                  className="rounded-full border border-border bg-muted/50 px-2.5 py-0.5 text-[11px] text-foreground hover:bg-accent"
                >
                  {isEn ? tpl.labelEn : tpl.label}
                </button>
              ))}
            </div>
          </div>

          <div
            data-testid="promote-navigator-scope-notice"
            className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/8 p-3 text-xs"
          >
            <div className="flex items-start gap-2">
              <ShieldAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-medium text-foreground">
                  {isEn ? "Cross-thread visibility scope (default: All local chats)" : "跨对话感知范围提示（默认：全部本地对话）"}
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground">
                  {isEn
                    ? "By default, this Navigator can view progress and receive @mention excerpts across all your local desktop threads. Remote IM group chats remain strictly isolated. You can narrow the scope below."
                    : "默认开启「全部本地对话」感知：此领航员可在桌面端查看你的本地对话进展，并在其他对话被 @ 时附带最近 8 条摘录；远程 IM 群聊仍保持严格隔离。如需收窄权限，可在下方调整。"}
                </p>
              </div>
            </div>
            <select
              data-testid="promote-navigator-scope-select"
              aria-label={isEn ? "Awareness scope" : "跨对话感知范围"}
              value={awarenessKind}
              onChange={(event) => {
                const value = event.target.value;
                setAwarenessKind(
                  value === "none" ? "none" : value === "projects" ? "projects" : "all_local",
                );
              }}
              className="w-full rounded-lg border border-input bg-background px-2.5 py-1.5 text-xs text-foreground"
            >
              <option value="all_local">{isEn ? "All local chats (Default)" : "全部本地对话（默认）"}</option>
              <option value="projects">{isEn ? "Selected folders only" : "仅指定文件夹"}</option>
              <option value="none">{isEn ? "Current Navigator chat only" : "仅限当前领航员对话"}</option>
            </select>
            {awarenessKind === "projects" ? (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {selectableProjects.length === 0 ? (
                  <span className="text-[11px] text-muted-foreground">
                    {isEn ? "No local folders available." : "暂无可选本地文件夹。"}
                  </span>
                ) : (
                  selectableProjects.map((project) => {
                    const checked = projectIds.includes(project.id);
                    return (
                      <label
                        key={project.id}
                        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1 text-[11px] text-foreground"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setProjectIds((prev) =>
                              prev.includes(project.id)
                                ? prev.filter((id) => id !== project.id)
                                : [...prev, project.id],
                            )
                          }
                        />
                        <span>{project.title}</span>
                      </label>
                    );
                  })
                )}
              </div>
            ) : null}
          </div>

          {error ? (
            <div
              data-testid="promote-navigator-error"
              className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2 pt-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={submitting}
              onClick={closePromoteNavigatorDialog}
            >
              {isEn ? "Cancel" : "取消"}
            </Button>
            <Button
              type="submit"
              size="sm"
              data-testid="promote-navigator-confirm"
              disabled={submitting || !name.trim()}
            >
              {submitting ? <Loader2Icon className="mr-1 size-3.5 animate-spin" aria-hidden="true" /> : null}
              {isEn ? "Promote to Navigator" : "确认转为领航员"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
}
