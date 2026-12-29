import { describe, expect, it } from "vite-plus/test";
import {
  ARTIFACT_TYPE_META,
  DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  DEFAULT_ARTIFACT_STORAGE_CONFIG,
  OPEN_ARTIFACTS_BUILTIN_TYPES,
  OPEN_ARTIFACTS_INTERNAL_TOOL_NAMES,
  OPEN_ARTIFACTS_TOOL_NAMES,
  STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS,
  isArtifactEnforcementMode,
  isOpenArtifactType,
  isOpenArtifactsToolName,
  normalizeArtifactStorageConfig,
  validateClientArtifactStoragePath,
} from "./xtworkArtifacts.ts";

describe("xtworkArtifacts contract", () => {
  it("declares all 9 builtin types in the locked order", () => {
    expect(OPEN_ARTIFACTS_BUILTIN_TYPES).toEqual([
      "docs",
      "slides",
      "sheets",
      "data",
      "whiteboard",
      "design",
      "design-system",
      "page",
      "motion",
    ]);
    expect(new Set(OPEN_ARTIFACTS_BUILTIN_TYPES).size).toBe(9);
  });

  it("covers every builtin type in ARTIFACT_TYPE_META", () => {
    for (const type of OPEN_ARTIFACTS_BUILTIN_TYPES) {
      const meta = ARTIFACT_TYPE_META[type];
      expect(meta).toBeDefined();
      expect(meta.id).toBe(type);
      expect(meta.labelZh.length).toBeGreaterThan(0);
      expect(meta.labelEn.length).toBeGreaterThan(0);
      expect(meta.exportFormats.length).toBeGreaterThan(0);
      expect(typeof meta.supportsCheck).toBe("boolean");
    }
    expect(ARTIFACT_TYPE_META.slides.supportsCheck).toBe(true);
    expect(ARTIFACT_TYPE_META.design.supportsCheck).toBe(true);
    expect(ARTIFACT_TYPE_META["design-system"].supportsCheck).toBe(true);
    expect(ARTIFACT_TYPE_META.docs.supportsCheck).toBe(false);
  });

  it("exposes stable constants", () => {
    expect(DEFAULT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS).toBe(1200);
    expect(STRICT_ARTIFACT_ENFORCEMENT_THRESHOLD_CHARS).toBe(400);
    expect(OPEN_ARTIFACTS_TOOL_NAMES).toEqual(["Artifact", "ArtifactData", "ArtifactComments"]);
    expect(OPEN_ARTIFACTS_INTERNAL_TOOL_NAMES).toEqual([
      "artifact__native_policy",
      "artifact__report_writes",
    ]);
    expect(DEFAULT_ARTIFACT_STORAGE_CONFIG).toEqual({
      customRootDir: "",
      projectOverrides: {},
      enforcementMode: "balanced",
      hideHtmlRenderTool: true,
    });
  });

  it("type guard isOpenArtifactType accepts only the 9 types", () => {
    for (const type of OPEN_ARTIFACTS_BUILTIN_TYPES) {
      expect(isOpenArtifactType(type)).toBe(true);
    }
    expect(isOpenArtifactType("motion2")).toBe(false);
    expect(isOpenArtifactType("DOCS")).toBe(false);
    expect(isOpenArtifactType("")).toBe(false);
    expect(isOpenArtifactType(null)).toBe(false);
    expect(isOpenArtifactType(undefined)).toBe(false);
    expect(isOpenArtifactType(42)).toBe(false);
    expect(isOpenArtifactType({})).toBe(false);
  });

  it("type guard isArtifactEnforcementMode", () => {
    expect(isArtifactEnforcementMode("balanced")).toBe(true);
    expect(isArtifactEnforcementMode("strict")).toBe(true);
    expect(isArtifactEnforcementMode("always")).toBe(false);
    expect(isArtifactEnforcementMode("")).toBe(false);
    expect(isArtifactEnforcementMode(null)).toBe(false);
    expect(isArtifactEnforcementMode(0)).toBe(false);
  });

  it("isOpenArtifactsToolName matches public and internal tool names", () => {
    expect(isOpenArtifactsToolName("Artifact")).toBe(true);
    expect(isOpenArtifactsToolName("ArtifactData")).toBe(true);
    expect(isOpenArtifactsToolName("ArtifactComments")).toBe(true);
    expect(isOpenArtifactsToolName("artifact__native_policy")).toBe(true);
    expect(isOpenArtifactsToolName("artifact__report_writes")).toBe(true);
    expect(isOpenArtifactsToolName("artifact__anything_else")).toBe(true);
    expect(isOpenArtifactsToolName("artifact")).toBe(false);
    expect(isOpenArtifactsToolName("Artifacts")).toBe(false);
    expect(isOpenArtifactsToolName("html_render")).toBe(false);
    expect(isOpenArtifactsToolName("")).toBe(false);
  });
});

describe("normalizeArtifactStorageConfig", () => {
  it("returns defaults for non-record input", () => {
    expect(normalizeArtifactStorageConfig(undefined)).toEqual(DEFAULT_ARTIFACT_STORAGE_CONFIG);
    expect(normalizeArtifactStorageConfig(null)).toEqual(DEFAULT_ARTIFACT_STORAGE_CONFIG);
    expect(normalizeArtifactStorageConfig("x")).toEqual(DEFAULT_ARTIFACT_STORAGE_CONFIG);
    expect(normalizeArtifactStorageConfig(7)).toEqual(DEFAULT_ARTIFACT_STORAGE_CONFIG);
    expect(normalizeArtifactStorageConfig([])).toEqual(DEFAULT_ARTIFACT_STORAGE_CONFIG);
  });

  it("normalizes valid fields and drops garbage", () => {
    const result = normalizeArtifactStorageConfig({
      customRootDir: "  /data/artifacts  ",
      projectOverrides: {
        "proj-1": "/data/p1",
        "  proj-2  ": "  /data/p2  ",
        "": "/data/blank-key",
        "proj-3": "   ",
        "proj-4": 42,
      },
      enforcementMode: "strict",
      hideHtmlRenderTool: false,
    });
    expect(result).toEqual({
      customRootDir: "/data/artifacts",
      projectOverrides: {
        "proj-1": "/data/p1",
        "proj-2": "/data/p2",
      },
      enforcementMode: "strict",
      hideHtmlRenderTool: false,
    });
  });

  it("falls back to defaults for invalid enum and missing fields", () => {
    const result = normalizeArtifactStorageConfig({
      enforcementMode: "always",
      hideHtmlRenderTool: "yes",
      projectOverrides: "nope",
    });
    expect(result.enforcementMode).toBe("balanced");
    expect(result.hideHtmlRenderTool).toBe(true);
    expect(result.projectOverrides).toEqual({});
    expect(result.customRootDir).toBe("");
  });

  it("does not reuse the mutable default object for overrides", () => {
    const result = normalizeArtifactStorageConfig({ projectOverrides: { a: "/x" } });
    (result.projectOverrides as Record<string, string>)["b"] = "/y";
    expect(DEFAULT_ARTIFACT_STORAGE_CONFIG.projectOverrides).toEqual({});
  });
});

describe("validateClientArtifactStoragePath", () => {
  it("allows empty string for reset", () => {
    expect(validateClientArtifactStoragePath("")).toBe("");
    expect(validateClientArtifactStoragePath("   ")).toBe("");
  });

  it("accepts valid absolute posix paths", () => {
    expect(validateClientArtifactStoragePath("/data/artifacts")).toBe("/data/artifacts");
    expect(validateClientArtifactStoragePath("/Users/test/xtwork artifacts")).toBe(
      "/Users/test/xtwork artifacts",
    );
    expect(validateClientArtifactStoragePath("/srv/x")).toBe("/srv/x");
    expect(validateClientArtifactStoragePath("/home/user/a")).toBe("/home/user/a");
    expect(validateClientArtifactStoragePath("/systematic/dir")).toBe("/systematic/dir");
    expect(validateClientArtifactStoragePath("/usrlocal/x")).toBe("/usrlocal/x");
  });

  it("accepts valid absolute windows paths", () => {
    expect(validateClientArtifactStoragePath("D:\\XtworkArtifacts")).toBe("D:\\XtworkArtifacts");
    expect(validateClientArtifactStoragePath("E:/data/artifacts")).toBe("E:/data/artifacts");
    expect(validateClientArtifactStoragePath("C:\\Users\\me\\artifacts")).toBe(
      "C:\\Users\\me\\artifacts",
    );
  });

  it("rejects all Windows UNC and device namespace paths", () => {
    const uncCandidates = [
      "\\\\server\\share",
      "\\\\server\\share\\artifacts",
      "\\\\SERVER\\SHARE\\Artifacts",
      "\\\\nas\\share\\artifacts",
      "//server/share",
      "//server/share/artifacts",
      "//SERVER/SHARE/Artifacts",
      "\\\\?\\UNC\\server\\share",
      "\\\\?\\unc\\server\\share\\artifacts",
      "\\\\?\\UnC\\Server\\Share\\Dir",
      "//?/UNC/server/share",
      "//?/unc/server/share/artifacts",
      "\\\\?\\C:\\XtworkArtifacts",
      "\\\\.\\pipe\\artifacts",
      "\\\\.\\C:\\XtworkArtifacts",
      "//./pipe/artifacts",
      "\\/server/share",
      "\\/server\\share\\artifacts",
      "/\\server\\share",
      "/\\server/share/artifacts",
      "\\??\\UNC\\server\\share",
      "\\??\\unc\\server\\share\\artifacts",
    ];
    for (const candidate of uncCandidates) {
      expect(validateClientArtifactStoragePath(candidate)).toBeNull();
    }
  });

  it("trims surrounding whitespace", () => {
    expect(validateClientArtifactStoragePath("  /data/artifacts  ")).toBe("/data/artifacts");
  });

  it("rejects relative paths", () => {
    expect(validateClientArtifactStoragePath("artifacts")).toBeNull();
    expect(validateClientArtifactStoragePath("./artifacts")).toBeNull();
    expect(validateClientArtifactStoragePath("data/artifacts")).toBeNull();
    expect(validateClientArtifactStoragePath("~/artifacts")).toBeNull();
    expect(validateClientArtifactStoragePath("C:artifacts")).toBeNull();
  });

  it("rejects path traversal segments", () => {
    expect(validateClientArtifactStoragePath("/data/../etc")).toBeNull();
    expect(validateClientArtifactStoragePath("/../x")).toBeNull();
    expect(validateClientArtifactStoragePath("D:\\data\\..\\windows")).toBeNull();
    expect(validateClientArtifactStoragePath("/data/..")).toBeNull();
    expect(validateClientArtifactStoragePath("/data/../..")).toBeNull();
  });

  it("rejects filesystem roots", () => {
    expect(validateClientArtifactStoragePath("/")).toBeNull();
    expect(validateClientArtifactStoragePath("C:\\")).toBeNull();
    expect(validateClientArtifactStoragePath("c:/")).toBeNull();
    expect(validateClientArtifactStoragePath("D:\\")).toBeNull();
    expect(validateClientArtifactStoragePath("\\\\")).toBeNull();
  });

  it("rejects null bytes", () => {
    expect(validateClientArtifactStoragePath("/data/ab\0c")).toBeNull();
    expect(validateClientArtifactStoragePath("\0/data")).toBeNull();
  });

  it("rejects posix system directories and descendants", () => {
    for (const dir of ["/System", "/usr", "/bin", "/sbin", "/etc", "/var", "/Library"]) {
      expect(validateClientArtifactStoragePath(dir)).toBeNull();
      expect(validateClientArtifactStoragePath(`${dir}/`)).toBeNull();
      expect(validateClientArtifactStoragePath(`${dir}/artifacts`)).toBeNull();
      expect(validateClientArtifactStoragePath(`${dir}/deep/nested`)).toBeNull();
    }
    expect(validateClientArtifactStoragePath("/System/Library/x")).toBeNull();
    expect(validateClientArtifactStoragePath("/private/etc-custom")).not.toBeNull();
    expect(validateClientArtifactStoragePath("/vare/x")).not.toBeNull();
  });

  it("rejects windows system directories case-insensitively", () => {
    for (const dir of [
      "C:\\Windows",
      "C:\\Program Files",
      "C:\\Program Files (x86)",
      "C:\\ProgramData",
    ]) {
      expect(validateClientArtifactStoragePath(dir)).toBeNull();
      expect(validateClientArtifactStoragePath(dir.toLowerCase())).toBeNull();
      expect(validateClientArtifactStoragePath(dir.toUpperCase())).toBeNull();
      expect(validateClientArtifactStoragePath(`${dir}\\artifacts`)).toBeNull();
    }
    expect(validateClientArtifactStoragePath("C:/Windows/system32")).toBeNull();
    expect(validateClientArtifactStoragePath("D:\\Windows")).not.toBeNull();
    expect(validateClientArtifactStoragePath("C:\\WindowsBackup")).not.toBeNull();
    expect(validateClientArtifactStoragePath("C:\\Program FilesExtra")).not.toBeNull();
  });

  it("rejects non-string-ish shapes", () => {
    expect(validateClientArtifactStoragePath(null as unknown as string)).toBeNull();
    expect(validateClientArtifactStoragePath(undefined as unknown as string)).toBeNull();
  });
});
