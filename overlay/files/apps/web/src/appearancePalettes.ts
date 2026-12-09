import type { ThemeAppearance, ThemeColors, ThemeDefinition } from "@t3tools/shared/themePalettes";

type ThemeSeed = Readonly<{
  canvas: string;
  sidebar?: string;
  surface: string;
  text: string;
  accent: string;
  selection: string;
}>;

const THEME_SEEDS = {
  default: {
    light: {
      canvas: "#f6f6f7",
      sidebar: "#f6f6f7",
      surface: "#ffffff",
      text: "#292929",
      accent: "#466fbd",
      selection: "#cedffd",
    },
    dark: {
      canvas: "#141416",
      sidebar: "#141416",
      surface: "#232323",
      text: "#e4e4e4",
      accent: "#7daafd",
      selection: "#314262",
    },
  },
  "t3-chat": {
    light: {
      canvas: "#ebe0f3",
      sidebar: "#ebe0f3",
      surface: "#fff5f9",
      text: "#34232b",
      accent: "#a84e7c",
      selection: "#f7d2e2",
    },
    dark: {
      canvas: "#240f1d",
      sidebar: "#240f1d",
      surface: "#2b1f24",
      text: "#ede1e6",
      accent: "#e887b6",
      selection: "#5a3547",
    },
  },
  grove: {
    light: {
      canvas: "#e2eee5",
      sidebar: "#e2eee5",
      surface: "#f4faf2",
      text: "#212d1e",
      accent: "#448335",
      selection: "#cfe6ca",
    },
    dark: {
      canvas: "#081c0d",
      sidebar: "#081c0d",
      surface: "#1e251c",
      text: "#dfe7de",
      accent: "#7dbf6e",
      selection: "#314a2b",
    },
  },
  ocean: {
    light: {
      canvas: "#dbebef",
      sidebar: "#dbebef",
      surface: "#effafc",
      text: "#162d30",
      accent: "#008492",
      selection: "#bce7ec",
    },
    dark: {
      canvas: "#001b22",
      sidebar: "#001b22",
      surface: "#172627",
      text: "#dae8e9",
      accent: "#00c2d2",
      selection: "#0d4b51",
    },
  },
  ember: {
    light: {
      canvas: "#f5e1d6",
      sidebar: "#f5e1d6",
      surface: "#fff6f1",
      text: "#35251b",
      accent: "#ac571d",
      selection: "#f8d6c4",
    },
    dark: {
      canvas: "#2a1207",
      sidebar: "#2a1207",
      surface: "#2b201a",
      text: "#ede2dc",
      accent: "#ec915c",
      selection: "#5c3824",
    },
  },
  iris: {
    light: {
      canvas: "#e4dbf3",
      sidebar: "#e4dbf3",
      surface: "#fbf5fe",
      text: "#2f2433",
      accent: "#8e57a5",
      selection: "#ead6f3",
    },
    dark: {
      canvas: "#190f2e",
      sidebar: "#190f2e",
      surface: "#27202a",
      text: "#e8e2ec",
      accent: "#ca91e3",
      selection: "#4e3858",
    },
  },
} satisfies Record<string, Record<ThemeAppearance, ThemeSeed>>;

type BuiltInThemeId = keyof typeof THEME_SEEDS;

export type BuiltInThemeSurfaceSpec = Readonly<{
  canvas: string;
  sidebar: string;
  surface: string;
  text: string;
}>;

export function getBuiltInThemeSurfaceSpec(
  id: string,
  appearance: ThemeAppearance,
): BuiltInThemeSurfaceSpec | undefined {
  if (!Object.hasOwn(THEME_SEEDS, id)) return undefined;
  const seed: ThemeSeed = THEME_SEEDS[id as BuiltInThemeId][appearance];
  return {
    canvas: seed.canvas,
    sidebar: seed.sidebar ?? seed.canvas,
    surface: seed.surface,
    text: seed.text,
  };
}

type Rgb = { r: number; g: number; b: number };

function parseHex(value: string): Rgb {
  const hex = value.slice(1);
  return {
    r: Number.parseInt(hex.slice(0, 2), 16),
    g: Number.parseInt(hex.slice(2, 4), 16),
    b: Number.parseInt(hex.slice(4, 6), 16),
  };
}

function toHex(value: number): string {
  return Math.round(value).toString(16).padStart(2, "0");
}

function mixHex(base: string, overlay: string, amount: number): string {
  const first = parseHex(base);
  const second = parseHex(overlay);
  const red = toHex(first.r + (second.r - first.r) * amount);
  const green = toHex(first.g + (second.g - first.g) * amount);
  const blue = toHex(first.b + (second.b - first.b) * amount);
  return `#${red}${green}${blue}`;
}

function makeThemeColors(seed: ThemeSeed, appearance: ThemeAppearance): ThemeColors {
  const dark = appearance === "dark";
  const canvas = seed.canvas;
  const sidebar = seed.sidebar ?? canvas;
  const { accent, selection, surface, text: foreground } = seed;
  const surfaceRaised = mixHex(surface, "#ffffff", dark ? 0.025 : 0.6);
  const surfaceOverlay = mixHex(surface, "#ffffff", dark ? 0.04 : 0.6);
  const textMuted = mixHex(foreground, surface, dark ? 0.38 : 0.32);
  const border = mixHex(surface, dark ? "#ffffff" : "#000000", dark ? 0.07 : 0.06);
  const input = mixHex(surface, foreground, dark ? 0.28 : 0.19);
  const secondary = mixHex(surface, foreground, dark ? 0.07 : 0.045);
  const muted = mixHex(surface, foreground, dark ? 0.07 : 0.045);
  const control = dark ? "#404047" : "#ffffff";
  const action = dark ? accent : mixHex(accent, "#000000", 0.06);
  const accentForeground = dark ? canvas : "#ffffff";
  const error = dark ? "#ff6961" : "#d93a35";
  const errorForeground = dark ? "#ffb8b0" : "#8f241f";
  const warning = dark ? "#f0b94e" : "#c27b0f";
  const warningForeground = dark ? "#ffdf8f" : "#714500";
  const searchMatchBackground = dark ? "#705525" : "#f8e38a";
  const searchMatchActiveBackground = dark ? "#a87a29" : "#d39a2d";

  return {
    canvas,
    chrome: canvas,
    toolbar: surfaceRaised,
    toolbarForeground: foreground,
    toolbarBorder: border,
    toolbarControl: control,
    toolbarControlForeground: foreground,
    toolbarControlHover: dark ? "#4a4a52" : "#f7f7f9",
    surface,
    surfaceRaised,
    surfaceOverlay,
    text: foreground,
    textMuted,
    border,
    input,
    focus: accent,
    accent,
    accentForeground,
    secondary,
    secondaryForeground: foreground,
    muted,
    mutedForeground: textMuted,
    placeholder: textMuted,
    secondaryLabel: textMuted,
    iconMuted: textMuted,
    error,
    errorForeground,
    errorSurface: mixHex(canvas, error, dark ? 0.22 : 0.1),
    warning,
    warningForeground,
    warningSurface: mixHex(canvas, warning, dark ? 0.22 : 0.1),
    update: accent,
    updateForeground: mixHex(accent, foreground, 0.22),
    updateSurface: mixHex(canvas, accent, dark ? 0.2 : 0.12),
    accentSurface: selection,
    accentSurfaceForeground: foreground,
    messageSurface: selection,
    messageForeground: foreground,
    messageAction: action,
    messageActionForeground: accentForeground,
    messageActionHover: mixHex(action, "#000000", 0.08),
    codeBackground: secondary,
    codeForeground: foreground,
    searchMatchBackground,
    searchMatchForeground: dark ? "#ffffff" : "#21180a",
    searchMatchActiveBackground,
    searchMatchActiveForeground: "#21180a",
    sidebar,
    sidebarForeground: foreground,
    sidebarMutedForeground: textMuted,
    sidebarControlSurface: control,
    sidebarRowHover: dark ? "#ffffff0d" : "#0000000a",
    sidebarRowActive: dark ? "#ffffff1a" : mixHex(surface, "#ffffff", 0.5),
    sidebarRowSelected: dark ? "#ffffff1a" : mixHex(surface, "#ffffff", 0.5),
    sidebarBorder: border,
    terminalBackground: surface,
    terminalForeground: foreground,
    terminalCursor: accent,
    terminalSelection: selection,
    terminalScrollbar: mixHex(canvas, foreground, dark ? 0.3 : 0.18),
    terminalScrollbarHover: mixHex(canvas, foreground, dark ? 0.42 : 0.28),
  };
}

function makeTheme(id: BuiltInThemeId, label: string): ThemeDefinition {
  return {
    id,
    label,
    appearance: "light",
    colors: makeThemeColors(THEME_SEEDS[id].light, "light"),
    variants: { dark: makeThemeColors(THEME_SEEDS[id].dark, "dark") },
    sidebarArtwork: true,
  };
}

export const PAPER_THEME_LABEL = "纸白";
export const PAPER_THEME_COLORS = {
  light: makeThemeColors(THEME_SEEDS.default.light, "light"),
  dark: makeThemeColors(THEME_SEEDS.default.dark, "dark"),
};

export const BUILT_IN_PALETTES = {
  petal: makeTheme("t3-chat", "花瓣"),
  meadow: makeTheme("grove", "草甸"),
  tide: makeTheme("ocean", "潮汐"),
  apricot: makeTheme("ember", "暖杏"),
  dusk: makeTheme("iris", "暮色"),
};
