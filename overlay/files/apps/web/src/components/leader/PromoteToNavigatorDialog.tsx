import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { DicesIcon, Loader2Icon, ShieldAlertIcon, SparklesIcon, XIcon } from "lucide-react";
import { useProjects } from "../../state/entities";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { formatXtworkError } from "../xtwork/xtworkErrorMessages";
import "../xtwork/xtworkMotion.css";
import {
  closePromoteNavigatorDialog,
  upsertDirectoryLeader,
  useLeaderDirectory,
  usePromoteNavigatorDialogState,
} from "./leaderDirectoryStore";
import {
  emitNavigatorsChanged,
  leaderRequest,
  matchNavigatorRoleTemplate,
  useNavigatorLang,
  type LeaderProfile,
  type NavigatorRoleTemplate,
} from "./leaderTypes";
import { NavigatorAvatarEditor } from "./NavigatorAvatarEditor";
import {
  NavigatorRoleTemplatePicker,
  applyNavigatorRoleTemplateSelection,
} from "./NavigatorRoleTemplatePicker";
import {
  parseNavigatorAvatar,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
} from "./navigatorAvatarModel";

interface PromoteSnapshot {
  readonly name: string;
  readonly avatar: string;
  readonly role: string;
  readonly awarenessKind: "all_local" | "projects" | "none";
  readonly projectIds: readonly string[];
}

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
  const [autoFilledName, setAutoFilledName] = useState<string | null>(null);
  const [avatar, setAvatar] = useState(() => pickRandomNavigatorAvatar().encoded);
  const [role, setRole] = useState("");
  const [awarenessKind, setAwarenessKind] = useState<"all_local" | "projects" | "none">("all_local");
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const initialSnapshotRef = useRef<PromoteSnapshot | null>(null);

  useEffect(() => {
    if (!target) {
      initialSnapshotRef.current = null;
      setConfirmDiscard(false);
      return;
    }
    const nextName = target.title.trim() || (isEn ? "New Navigator" : "新领航员");
    const nextAvatar = pickRandomNavigatorAvatar({ usedShapeIds }).encoded;
    const nextProjectIds = target.projectId ? [target.projectId] : [];
    setName(nextName);
    setAutoFilledName(null);
    setAvatar(nextAvatar);
    setRole("");
    setAwarenessKind("all_local");
    setProjectIds(nextProjectIds);
    setError("");
    setSubmitting(false);
    setConfirmDiscard(false);
    initialSnapshotRef.current = {
      name: nextName,
      avatar: nextAvatar,
      role: "",
      awarenessKind: "all_local",
      projectIds: nextProjectIds,
    };
  }, [target?.threadId]);

  const snap = initialSnapshotRef.current;
  const isDirty = useMemo(() => {
    if (!target || !snap) return false;
    if (name !== snap.name || avatar !== snap.avatar || role !== snap.role) return true;
    if (awarenessKind !== snap.awarenessKind) return true;
    const nextProjects = [...projectIds].sort();
    const baseProjects = [...snap.projectIds].sort();
    return (
      nextProjects.length !== baseProjects.length ||
      nextProjects.some((id, idx) => baseProjects[idx] !== id)
    );
  }, [target, snap, name, avatar, role, awarenessKind, projectIds]);

  useEffect(() => {
    if (!isDirty && confirmDiscard) {
      setConfirmDiscard(false);
    }
  }, [isDirty, confirmDiscard]);

  const requestClose = () => {
    if (submitting) return;
    if (isDirty) {
      setConfirmDiscard(true);
      return;
    }
    setConfirmDiscard(false);
    closePromoteNavigatorDialog();
  };

  const selectedTemplateId = useMemo(
    () => matchNavigatorRoleTemplate(role)?.id ?? null,
    [role],
  );

  const handleSelectTemplate = (tpl: NavigatorRoleTemplate) => {
    const next = applyNavigatorRoleTemplateSelection({
      template: tpl,
      lang,
      currentName: name,
      currentRole: role,
      autoFilledName,
      selectedTemplateId,
      allowToggleClear: false,
    });
    setName(next.name);
    setAutoFilledName(next.autoFilledName);
    setRole(next.role);
    setConfirmDiscard(false);
  };

  const selectableProjects = projects.filter((p) => !p.isScratch && p.archivedAt === null);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!target || !trimmedName || submitting) return;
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
      upsertDirectoryLeader(res.leader);
      emitNavigatorsChanged();
      setConfirmDiscard(false);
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
        formatXtworkError(cause, {
          lang,
          draftPreserved: true,
          fallback: isEn ? "Failed to promote thread to Navigator." : "转为领航员失败。",
        }),
      );
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={Boolean(target)}
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <DialogPopup
        data-testid="promote-navigator-dialog"
        aria-label={isEn ? "Promote thread to Navigator" : "将对话转为领航员"}
        className="max-h-[85vh] max-w-lg"
        showCloseButton={false}
      >
        <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => void handleSubmit(event)}>
          <DialogHeader className="flex-row items-center justify-between gap-2 border-b border-border/60 px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2">
              <SparklesIcon className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <DialogTitle className="xtwork-cjk-heading text-sm font-semibold text-foreground">
                {isEn ? "Promote thread to Navigator" : "将当前对话转为领航员"}
              </DialogTitle>
            </div>
            <DialogClose
              aria-label={isEn ? "Close dialog" : "关闭弹窗"}
              disabled={submitting}
              className="xtwork-press shrink-0"
              render={<Button size="icon-xs" variant="ghost" />}
            >
              <XIcon className="size-4" aria-hidden="true" />
            </DialogClose>
          </DialogHeader>

          <DialogPanel className="space-y-4 px-5 py-4">
            {confirmDiscard ? (
              <div
                data-testid="promote-navigator-discard-guard"
                role="alertdialog"
                aria-label={isEn ? "Unsaved Navigator settings" : "有未保存的领航员设置"}
                className="xtwork-panel-enter-top flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs"
              >
                <span className="xtwork-cjk-prose font-medium text-foreground">
                  {isEn ? "Discard unsaved Navigator setup?" : "当前有未保存的编辑内容，确定放弃并关闭吗？"}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    className="xtwork-press"
                    data-testid="promote-navigator-keep-editing"
                    onClick={() => setConfirmDiscard(false)}
                  >
                    {isEn ? "Keep editing" : "继续编辑"}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="destructive"
                    className="xtwork-press"
                    data-testid="promote-navigator-confirm-discard"
                    onClick={() => {
                      setConfirmDiscard(false);
                      closePromoteNavigatorDialog();
                    }}
                  >
                    {isEn ? "Discard" : "放弃关闭"}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="grid gap-1 text-xs font-medium text-foreground">
              <label htmlFor="promote-navigator-name-input">
                {isEn ? "Navigator name" : "领航员名字"}
              </label>
              <div className="flex items-center gap-1.5">
                <Input
                  id="promote-navigator-name-input"
                  data-testid="promote-navigator-name"
                  value={name}
                  onChange={(event) => {
                    setName(event.target.value);
                    setAutoFilledName(null);
                    setConfirmDiscard(false);
                  }}
                  placeholder={isEn ? "Name this Navigator" : "给领航员起个名字"}
                  required
                  className="min-w-0 flex-1"
                />
                <button
                  type="button"
                  data-testid="promote-navigator-name-randomize"
                  aria-label={isEn ? "Randomize name" : "随机生成名字"}
                  title={isEn ? "Randomize name" : "随机生成名字"}
                  onClick={() => {
                    setName(
                      pickRandomNavigatorName({
                        lang,
                        existingNames: leaders.map((item) => item.name),
                        currentName: name,
                      }),
                    );
                    setAutoFilledName(null);
                    setConfirmDiscard(false);
                  }}
                  className="xtwork-press inline-flex size-8 shrink-0 items-center justify-center rounded-lg border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <DicesIcon className="size-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <NavigatorAvatarEditor
              value={avatar}
              leaderId="promote-preview"
              usedShapeIds={usedShapeIds}
              lang={lang}
              onChange={(next) => {
                setAvatar(next);
                setConfirmDiscard(false);
              }}
            />

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-foreground" htmlFor="promote-navigator-role">
                {isEn ? "Role & instructions (optional)" : "角色定位与职责（可选）"}
              </label>
              <textarea
                id="promote-navigator-role"
                data-testid="promote-navigator-role"
                rows={4}
                value={role}
                onChange={(event) => {
                  setRole(event.target.value);
                  setConfirmDiscard(false);
                }}
                placeholder={isEn ? "Describe what this Navigator owns..." : "描述它负责的方向、风格和边界..."}
                className="w-full rounded-xl border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <NavigatorRoleTemplatePicker
                lang={lang}
                selectedTemplateId={selectedTemplateId}
                onSelect={handleSelectTemplate}
                testIdPrefix="promote-navigator-template"
                disabled={submitting}
              />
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
                  <p className="xtwork-cjk-prose text-[11px] leading-relaxed text-muted-foreground">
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
                  setConfirmDiscard(false);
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
                            onChange={() => {
                              setProjectIds((prev) =>
                                prev.includes(project.id)
                                  ? prev.filter((id) => id !== project.id)
                                  : [...prev, project.id],
                              );
                              setConfirmDiscard(false);
                            }}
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
                role="alert"
                className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
              >
                {error}
              </div>
            ) : null}
          </DialogPanel>

          <DialogFooter className="px-5 py-3">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="xtwork-press"
              disabled={submitting}
              onClick={requestClose}
            >
              {isEn ? "Cancel" : "取消"}
            </Button>
            <Button
              type="submit"
              size="sm"
              className="xtwork-press"
              data-testid="promote-navigator-confirm"
              disabled={submitting || !name.trim()}
            >
              {submitting ? <Loader2Icon className="mr-1 size-3.5 motion-safe:animate-spin" aria-hidden="true" /> : null}
              {isEn ? "Promote to Navigator" : "确认转为领航员"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
