import { AlertCircleIcon, DicesIcon, Loader2Icon, RefreshCwIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useNavigatorLang } from "../leader/leaderTypes";
import {
  isLightAvatarBodyColor,
  parseNavigatorAvatar,
  pickRandomNavigatorAvatar,
  pickRandomNavigatorName,
} from "../leader/navigatorAvatarModel";
import { NavigatorBotAvatar } from "../leader/NavigatorBotAvatar";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import "../xtwork/xtworkMotion.css";

export interface ChiefRolePreset {
  readonly id: string;
  readonly labelZh: string;
  readonly labelEn: string;
  readonly roleZh: string;
  readonly roleEn: string;
}

export const CHIEF_ROLE_PRESETS: readonly ChiefRolePreset[] = [
  {
    id: "chief",
    labelZh: "总协调",
    labelEn: "Chief Coordinator",
    roleZh: "帮我安排工作、跟进进度、汇总结果",
    roleEn: "Help me plan work, track progress, and summarize results",
  },
  {
    id: "engineering",
    labelZh: "研发主管",
    labelEn: "Engineering Lead",
    roleZh: "帮我拆解研发任务、跟进代码与测试进展、汇总结论",
    roleEn: "Break down engineering tasks, track code and test progress, and summarize outcomes",
  },
  {
    id: "assistant",
    labelZh: "日常助理",
    labelEn: "Daily Assistant",
    roleZh: "帮我安排日常工作、整理待办与资料、及时提醒关键决策",
    roleEn: "Organize daily work, maintain todos and notes, and surface key decisions promptly",
  },
];

export interface ChiefProfileDraft {
  readonly name: string;
  readonly avatar: string;
  readonly role: string;
  readonly defaultProjectId: string;
}

export interface XtworkChiefPersonalizeDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly initialDraft: ChiefProfileDraft;
  readonly selectableProjects: readonly { readonly id: string; readonly title: string }[];
  readonly saving?: boolean;
  readonly error?: string;
  readonly onSave: (draft: ChiefProfileDraft) => void | Promise<void>;
}

export function XtworkChiefPersonalizeDialog({
  open,
  onOpenChange,
  initialDraft,
  selectableProjects,
  saving = false,
  error = "",
  onSave,
}: XtworkChiefPersonalizeDialogProps) {
  const lang = useNavigatorLang();
  const isEn = lang === "en";
  const [name, setName] = useState(initialDraft.name);
  const [avatar, setAvatar] = useState(initialDraft.avatar);
  const [role, setRole] = useState(initialDraft.role);
  const [defaultProjectId, setDefaultProjectId] = useState(initialDraft.defaultProjectId);
  const [avatarPopKey, setAvatarPopKey] = useState(0);

  useEffect(() => {
    if (!open) return;
    setName(initialDraft.name);
    setAvatar(initialDraft.avatar);
    setRole(initialDraft.role);
    setDefaultProjectId(initialDraft.defaultProjectId);
  }, [
    open,
    initialDraft.name,
    initialDraft.avatar,
    initialDraft.role,
    initialDraft.defaultProjectId,
  ]);

  const trimmedName = name.trim();
  const isNameEmpty = trimmedName.length === 0;
  const avatarLight = isLightAvatarBodyColor(parseNavigatorAvatar(avatar).color);

  const handleRandomizeAvatar = () => {
    const current = parseNavigatorAvatar(avatar);
    const picked = pickRandomNavigatorAvatar({
      currentAvatarId: current.avatarId,
      currentPack: current.pack,
    });
    setAvatar(picked.encoded);
    setAvatarPopKey((prev) => prev + 1);
  };

  const handleRandomizeName = () => {
    setName(
      pickRandomNavigatorName({
        lang,
        currentName: name,
      }),
    );
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (isNameEmpty || saving) return;
    void onSave({
      name: trimmedName,
      avatar: avatar.trim(),
      role: role.trim() || (isEn ? CHIEF_ROLE_PRESETS[0]!.roleEn : CHIEF_ROLE_PRESETS[0]!.roleZh),
      defaultProjectId,
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && saving) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogPopup
        data-testid="chief-personalize-dialog"
        className="flex max-h-[calc(100dvh-1rem)] max-w-lg flex-col overflow-hidden"
        showCloseButton={!saving}
      >
        <DialogHeader className="shrink-0 pr-8">
          <DialogTitle>{isEn ? "Personalize Chief Navigator" : "个性化总主管设定"}</DialogTitle>
          <DialogDescription>
            {isEn
              ? "Changes apply only when you save. Cancel or press Esc to keep your current setup."
              : "修改后点击「保存」生效；取消或按 Esc 不会改动原有设定。"}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <DialogPanel className="min-h-0 flex-1 space-y-4 overflow-y-auto">
            <div className="flex flex-wrap items-center gap-4">
              <button
                type="button"
                data-testid="chief-onboarding-avatar-randomize"
                aria-label={isEn ? "Randomize avatar" : "随机更换头像"}
                title={isEn ? "Randomize avatar" : "随机更换头像"}
                disabled={saving}
                onClick={handleRandomizeAvatar}
                className={`xtwork-press relative flex size-14 shrink-0 items-center justify-center rounded-2xl border border-border/80 shadow-2xs transition-colors hover:border-border focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  avatarLight ? "bg-foreground/[0.06] dark:bg-white/10" : "bg-background"
                }`}
              >
                <span
                  key={avatarPopKey}
                  className={avatarPopKey > 0 ? "xtwork-avatar-done-pop inline-flex" : "inline-flex"}
                >
                  <NavigatorBotAvatar
                    avatar={avatar}
                    size={44}
                    still
                    testId="chief-onboarding-avatar-preview"
                  />
                </span>
                <span role="status" aria-live="polite" className="sr-only">
                  {avatarPopKey > 0
                    ? isEn
                      ? `Avatar updated (${avatarPopKey})`
                      : `已更换新头像（第 ${avatarPopKey} 次）`
                    : ""}
                </span>
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -right-1.5 -bottom-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-2xs"
                >
                  <RefreshCwIcon className="size-3" />
                </span>
              </button>

              <div className="min-w-0 flex-1 space-y-1.5">
                <label
                  htmlFor="chief-onboarding-name"
                  className="block text-xs font-medium text-foreground"
                >
                  {isEn ? "Name" : "名称"}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="chief-onboarding-name"
                    type="text"
                    data-testid="chief-onboarding-name"
                    value={name}
                    disabled={saving}
                    aria-invalid={isNameEmpty || undefined}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={isEn ? "Xiaotong" : "请输入名称"}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-input bg-background px-3 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <button
                    type="button"
                    data-testid="chief-onboarding-name-randomize"
                    aria-label={isEn ? "Randomize name" : "随机名字"}
                    title={isEn ? "Randomize name" : "随机名字"}
                    disabled={saving}
                    onClick={handleRandomizeName}
                    className="xtwork-press inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-input bg-background text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <DicesIcon className="size-4" aria-hidden="true" />
                  </button>
                </div>
                {isNameEmpty ? (
                  <div
                    role="alert"
                    data-testid="chief-personalize-name-error"
                    className="flex items-center gap-1.5 text-xs text-destructive"
                  >
                    <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      {isEn ? "Enter a name before saving." : "请输入总主管名称后再保存。"}
                    </span>
                  </div>
                ) : null}
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="chief-onboarding-role"
                className="block text-xs font-medium text-foreground"
              >
                {isEn ? "Responsibilities" : "职责说明"}
              </label>
              <textarea
                id="chief-onboarding-role"
                data-testid="chief-onboarding-role"
                rows={2}
                value={role}
                disabled={saving}
                onChange={(event) => setRole(event.target.value)}
                placeholder={
                  isEn
                    ? "Help me plan work, track progress, and summarize results"
                    : "帮我安排工作、跟进进度、汇总结果"
                }
                className="w-full resize-none rounded-lg border border-input bg-background px-3 py-2 text-xs leading-relaxed text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {CHIEF_ROLE_PRESETS.map((preset) => {
                  const presetText = isEn ? preset.roleEn : preset.roleZh;
                  const activePreset = role.trim() === presetText;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-testid={`chief-onboarding-preset-${preset.id}`}
                      aria-pressed={activePreset}
                      disabled={saving}
                      onClick={() => setRole(presetText)}
                      className={`rounded-full border px-2.5 py-0.5 text-[11px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        activePreset
                          ? "border-primary/50 bg-primary/10 font-medium text-primary"
                          : "border-border/80 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
                      }`}
                    >
                      {isEn ? preset.labelEn : preset.labelZh}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="chief-onboarding-project"
                className="block text-xs font-medium text-foreground"
              >
                {isEn ? "Default project" : "默认项目"}
              </label>
              <select
                id="chief-onboarding-project"
                data-testid="chief-onboarding-project"
                value={defaultProjectId}
                disabled={saving}
                onChange={(event) => setDefaultProjectId(event.target.value)}
                className="h-9 w-full rounded-lg border border-input bg-background px-3 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <option value="">{isEn ? "No project" : "无项目"}</option>
                {selectableProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.title}
                  </option>
                ))}
              </select>
            </div>

            {error ? (
              <div
                role="alert"
                data-testid="chief-personalize-error"
                className="flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-xs text-destructive"
              >
                <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{error}</span>
              </div>
            ) : null}
          </DialogPanel>

          <DialogFooter className="shrink-0">
            <DialogClose
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="chief-personalize-cancel"
                  disabled={saving}
                >
                  {isEn ? "Cancel" : "取消"}
                </Button>
              }
            />
            <Button
              type="submit"
              size="sm"
              variant="default"
              data-testid="chief-personalize-save"
              disabled={isNameEmpty || saving}
            >
              {saving ? (
                <Loader2Icon className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              ) : null}
              <span>{isEn ? "Save" : "保存"}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
