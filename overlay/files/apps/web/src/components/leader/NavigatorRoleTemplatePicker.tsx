import { useId, useRef, type KeyboardEvent } from "react";
import {
  NAVIGATOR_ROLE_TEMPLATES,
  normalizeNavigatorRoleText,
  type NavigatorRoleTemplate,
  type NavigatorRoleTemplateId,
} from "@t3tools/shared/xtworkTeam";
import type { NavigatorLang } from "./leaderTypes";

export interface ApplyNavigatorRoleTemplateInput {
  readonly template: NavigatorRoleTemplate;
  readonly lang: NavigatorLang;
  readonly currentName: string;
  readonly currentRole: string;
  readonly autoFilledName: string | null;
  readonly selectedTemplateId: NavigatorRoleTemplateId | null;
  readonly allowToggleClear?: boolean;
}

export interface ApplyNavigatorRoleTemplateResult {
  readonly name: string;
  readonly role: string;
  readonly autoFilledName: string | null;
  readonly selectedTemplateId: NavigatorRoleTemplateId | null;
}

export function applyNavigatorRoleTemplateSelection(
  input: ApplyNavigatorRoleTemplateInput,
): ApplyNavigatorRoleTemplateResult {
  const templateName = input.lang === "en" ? input.template.labelEn : input.template.label;
  const canAutoUpdateName =
    input.currentName.trim() === "" ||
    (input.autoFilledName !== null && input.currentName === input.autoFilledName);
  const isSameExactTemplate =
    input.selectedTemplateId === input.template.id &&
    normalizeNavigatorRoleText(input.currentRole) ===
      normalizeNavigatorRoleText(input.template.prompt);

  if (input.allowToggleClear && isSameExactTemplate) {
    return {
      name: canAutoUpdateName ? "" : input.currentName,
      role: "",
      autoFilledName: null,
      selectedTemplateId: null,
    };
  }

  return {
    name: canAutoUpdateName ? templateName : input.currentName,
    role: input.template.prompt,
    autoFilledName: canAutoUpdateName ? templateName : null,
    selectedTemplateId: input.template.id as NavigatorRoleTemplateId,
  };
}

export interface NavigatorRoleTemplatePickerProps {
  readonly lang: NavigatorLang;
  readonly selectedTemplateId: NavigatorRoleTemplateId | null;
  readonly onSelect: (template: NavigatorRoleTemplate) => void;
  readonly testIdPrefix: string;
  readonly heading?: string;
  readonly disabled?: boolean;
  readonly compact?: boolean;
}

export function NavigatorRoleTemplatePicker({
  lang,
  selectedTemplateId,
  onSelect,
  testIdPrefix,
  heading,
  disabled = false,
  compact = false,
}: NavigatorRoleTemplatePickerProps) {
  const isEn = lang === "en";
  const headingId = useId();
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const resolvedHeading =
    heading ?? (isEn ? "Quick start from template" : "从模板快速创建");

  const handleGroupKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const count = NAVIGATOR_ROLE_TEMPLATES.length;
    const activeEl = document.activeElement;
    const currentIndex = buttonRefs.current.findIndex((el) => el === activeEl);
    if (currentIndex === -1) return;

    let nextIndex = -1;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % count;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + count) % count;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = count - 1;
    }
    if (nextIndex !== -1) {
      event.preventDefault();
      buttonRefs.current[nextIndex]?.focus();
    }
  };

  return (
    <div className={compact ? "space-y-1" : "space-y-1.5"}>
      <div
        id={headingId}
        data-testid={`${testIdPrefix}-heading`}
        className="text-[11px] font-medium text-muted-foreground"
      >
        {resolvedHeading}
      </div>
      <div
        role="group"
        aria-labelledby={headingId}
        data-testid={`${testIdPrefix}-group`}
        onKeyDown={handleGroupKeyDown}
        className={compact ? "flex flex-wrap gap-1" : "flex flex-wrap gap-1.5"}
      >
        {NAVIGATOR_ROLE_TEMPLATES.map((tpl, index) => {
          const selected = selectedTemplateId === tpl.id;
          return (
            <button
              key={tpl.id}
              ref={(el) => {
                buttonRefs.current[index] = el;
              }}
              type="button"
              disabled={disabled}
              data-testid={`${testIdPrefix}-${tpl.id}`}
              aria-pressed={selected}
              onClick={() => onSelect(tpl)}
              className={`xtwork-press inline-flex max-w-full items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 ${
                compact ? "px-2 py-0.5 text-[11px] leading-tight" : "px-2.5 py-1 text-[11px] leading-tight"
              } ${
                selected
                  ? "border-primary/70 bg-primary/12 font-semibold text-foreground ring-1 ring-primary/25"
                  : "border-border/80 bg-muted/40 text-muted-foreground hover:bg-accent hover:text-foreground"
              }`}
            >
              {isEn ? tpl.labelEn : tpl.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
