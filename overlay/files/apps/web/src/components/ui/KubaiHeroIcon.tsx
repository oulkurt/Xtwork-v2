import type { ComponentType, CSSProperties } from "react";
import { HERO_ICONS, type HeroIconName } from "../../vendor/kubai/hero";

export type KubaiHeroIconName = HeroIconName;

export function KubaiHeroIcon({
  name,
  size = 36,
  className,
  style,
}: {
  readonly name: KubaiHeroIconName;
  readonly size?: number;
  readonly className?: string | undefined;
  readonly style?: CSSProperties | undefined;
}) {
  const Component = HERO_ICONS[name] as unknown as ComponentType<{
    readonly size?: number;
    readonly color?: string;
    readonly variant?: string;
    readonly trigger?: string;
    readonly className?: string | undefined;
    readonly style?: CSSProperties | undefined;
  }>;
  return (
    <Component
      size={size}
      color="var(--ring, var(--primary))"
      variant="color"
      trigger="hover"
      className={className}
      style={style}
    />
  );
}
