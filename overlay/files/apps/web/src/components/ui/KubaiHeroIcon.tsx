import type { CSSProperties } from "react";
import { HERO_ICONS, type HeroIconName } from "../../vendor/kubai/hero.mjs";

export type KubaiHeroIconName = HeroIconName;

export function KubaiHeroIcon({
  name,
  size = 36,
  className,
  style,
}: {
  readonly name: KubaiHeroIconName;
  readonly size?: number;
  readonly className?: string;
  readonly style?: CSSProperties;
}) {
  const Component = HERO_ICONS[name];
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
