import "./xtworkBrand.css";
import { cn } from "../../lib/utils";
import {
  useBrandStickerPreference,
  useResolvedBrandSticker,
} from "../../lib/brandStickerPreference";
import {
  TrazoSticker,
  type CuratedTrazoStickerEntry,
} from "../../vendor/brand-assets/trazo.mjs";

export type XtworkBrandWordmarkSize = "sidebar" | "standalone" | "preview";

export interface XtworkBrandWordmarkProps {
  readonly size?: XtworkBrandWordmarkSize;
  readonly onBackdrop?: boolean;
  readonly className?: string | undefined;
  readonly stickerOverride?: CuratedTrazoStickerEntry | null | undefined;
  readonly classicOverride?: boolean | undefined;
}

const SIZE_CONFIG: Readonly<
  Record<
    XtworkBrandWordmarkSize,
    {
      readonly stickerSize: number;
      readonly classicSize: number;
      readonly textClass: string;
      readonly gapClass: string;
    }
  >
> = {
  sidebar: {
    stickerSize: 21,
    classicSize: 18,
    textClass: "text-[15.5px]",
    gapClass: "gap-1.5",
  },
  standalone: {
    stickerSize: 26,
    classicSize: 22,
    textClass: "text-[20px]",
    gapClass: "gap-2",
  },
  preview: {
    stickerSize: 24,
    classicSize: 20,
    textClass: "text-[18px]",
    gapClass: "gap-2",
  },
};

export function XtworkBrandWordmark({
  size = "sidebar",
  onBackdrop = false,
  className,
  stickerOverride,
  classicOverride,
}: XtworkBrandWordmarkProps) {
  const [preference] = useBrandStickerPreference();
  const resolvedSticker = useResolvedBrandSticker();

  const isClassic =
    classicOverride === true ||
    (classicOverride !== false &&
      (stickerOverride === null || (stickerOverride === undefined && resolvedSticker === null)));

  const sticker = isClassic
    ? null
    : stickerOverride !== undefined
      ? stickerOverride
      : resolvedSticker;

  const brandMode =
    classicOverride === true || stickerOverride === null
      ? "classic"
      : stickerOverride !== undefined
        ? "pinned"
        : preference.mode;

  const config = SIZE_CONFIG[size];

  return (
    <span
      data-testid="xtwork-brand-wordmark"
      data-brand-mode={brandMode}
      data-brand-sticker={sticker?.id ?? "classic"}
      className={cn(
        "xtwork-brand-link inline-flex min-w-0 items-center select-none",
        config.gapClass,
        className,
      )}
    >
      {sticker ? (
        <TrazoSticker
          def={sticker.def}
          size={config.stickerSize}
          className="xtwork-brand-sticker shrink-0"
        />
      ) : (
        <img
          src="/favicon-32x32.png"
          alt=""
          aria-hidden="true"
          width={config.classicSize}
          height={config.classicSize}
          className="xtwork-brand-sticker shrink-0 rounded-[4px] object-contain"
        />
      )}
      <span
        className={cn(
          "xtwork-brand-wordmark truncate",
          config.textClass,
          onBackdrop && "text-white",
        )}
      >
        {"XTWork!"}
      </span>
    </span>
  );
}
