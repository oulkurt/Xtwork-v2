import { useGT } from "gt-react";
import { FolderOpenIcon } from "lucide-react";
import type { CSSProperties } from "react";
import {
  DEFAULT_XTWORK_ICON_STYLE,
  useIconStylePreference,
  type XtworkIconStyle,
} from "../../lib/iconStylePreference";
import { cn } from "../../lib/utils";
import { SettingResetButton, SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const ICON_STYLE_OPTIONS: ReadonlyArray<{
  readonly value: XtworkIconStyle;
  readonly label: string;
  readonly previewStyle: CSSProperties;
}> = [
  {
    value: "solid-tint",
    label: "柔和填充",
    previewStyle: {
      "--kl-fill": "color-mix(in oklab, var(--ring, var(--primary)) 22%, transparent)",
    } as CSSProperties,
  },
  {
    value: "outline",
    label: "纯线条",
    previewStyle: {
      "--kl-fill": "transparent",
    } as CSSProperties,
  },
];

export function XtworkIconStyleRow() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const [iconStyle, setIconStyle] = useIconStylePreference();

  return (
    <SettingsRow
      {...searchableSetting("setting-icon-style")}
      description={gt("在带主题色柔和填充与极简纯线条之间切换全局系统图标风格。")}
      resetAction={
        iconStyle !== DEFAULT_XTWORK_ICON_STYLE ? (
          <SettingResetButton
            ariaLabel={gt("恢复默认图标风格")}
            onClick={() => setIconStyle(DEFAULT_XTWORK_ICON_STYLE)}
          />
        ) : null
      }
      control={
        <div
          aria-label={gt("图标风格")}
          className="inline-flex items-center rounded-lg border border-border bg-muted/50 p-0.5"
          role="radiogroup"
        >
          {ICON_STYLE_OPTIONS.map((option) => {
            const active = iconStyle === option.value;
            return (
              <button
                key={option.value}
                aria-checked={active}
                className={cn(
                  "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors",
                  active
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
                data-icon-style-option={option.value}
                onClick={() => setIconStyle(option.value)}
                role="radio"
                type="button"
              >
                <FolderOpenIcon className="size-3.5" style={option.previewStyle} />
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>
      }
    />
  );
}
