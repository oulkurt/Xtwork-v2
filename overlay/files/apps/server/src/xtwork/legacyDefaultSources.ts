export type DefaultLegacySourceKind = "xiaotong-work" | "xiaotong-work-dev";

export interface DefaultLegacySourceEntry {
  readonly dirName: string;
  readonly label: string;
  readonly sourceKind: DefaultLegacySourceKind;
}

export const DEFAULT_LEGACY_XIAOTONG_SOURCES: ReadonlyArray<DefaultLegacySourceEntry> = [
  {
    dirName: ".xiaotong-work",
    label: "小瞳 Work（正式版）",
    sourceKind: "xiaotong-work",
  },
  {
    dirName: ".xiaotong-work-dev",
    label: "小瞳 Work（开发版）",
    sourceKind: "xiaotong-work-dev",
  },
];
