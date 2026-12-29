// @effect-diagnostics globalDate:off
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_ARTIFACT_STORAGE_CONFIG } from "@t3tools/shared/xtworkArtifacts";

import {
  DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME,
  buildArtifactFolderPath,
  joinPathForPlatform,
  probeWindowsNonCDrives,
  resolveArtifactStorageRoot,
  validateArtifactStorageRootPath,
  type WindowsDriveCandidate,
} from "./artifactsStorage.ts";

function drive(
  letter: string,
  overrides?: Partial<WindowsDriveCandidate>,
): WindowsDriveCandidate {
  return {
    drive: `${letter}:`,
    rootPath: `${letter}:\\`,
    freeBytes: 100,
    writable: true,
    fixed: true,
    ...overrides,
  };
}

function neverCalledProber(): ReadonlyArray<WindowsDriveCandidate> {
  throw new Error("prober must not be called");
}

function posixConfig(overrides?: Partial<typeof DEFAULT_ARTIFACT_STORAGE_CONFIG>) {
  return { ...DEFAULT_ARTIFACT_STORAGE_CONFIG, ...overrides };
}

describe("probeWindowsNonCDrives", () => {
  it("sorts writable fixed non-C drives by free bytes descending", () => {
    const result = probeWindowsNonCDrives({
      prober: () => [drive("D", { freeBytes: 50 }), drive("E", { freeBytes: 900 }), drive("F", { freeBytes: 200 })],
    });
    expect(result.map((candidate) => candidate.drive)).toEqual(["E:", "F:", "D:"]);
  });

  it("breaks free-byte ties alphabetically", () => {
    const result = probeWindowsNonCDrives({
      prober: () => [drive("Z", { freeBytes: 100 }), drive("D", { freeBytes: 100 }), drive("M", { freeBytes: 100 })],
    });
    expect(result.map((candidate) => candidate.drive)).toEqual(["D:", "M:", "Z:"]);
  });

  it("excludes C:, non-writable and non-fixed drives", () => {
    const result = probeWindowsNonCDrives({
      prober: () => [
        drive("C", { freeBytes: 10000 }),
        drive("D", { writable: false }),
        drive("E", { fixed: false }),
        drive("F", { freeBytes: 10 }),
      ],
    });
    expect(result.map((candidate) => candidate.drive)).toEqual(["F:"]);
  });

  it("excludes malformed drive entries", () => {
    const result = probeWindowsNonCDrives({
      prober: () => [
        { drive: "DD:", rootPath: "DD:\\", freeBytes: 5, writable: true, fixed: true },
        { drive: "d:", rootPath: "d:\\", freeBytes: 5, writable: true, fixed: true },
      ],
    });
    expect(result.map((candidate) => candidate.drive)).toEqual(["d:"]);
  });

  it("returns an empty list when nothing is writable", () => {
    const result = probeWindowsNonCDrives({
      prober: () => [drive("D", { writable: false }), drive("E", { fixed: false })],
    });
    expect(result).toEqual([]);
  });
});

describe("validateArtifactStorageRootPath", () => {
  const throwingRealpath = (target: string): string => {
    void target;
    throw new Error("not exists");
  };

  it("accepts valid posix and windows roots per platform", () => {
    expect(
      validateArtifactStorageRootPath("/data/artifacts", {
        platform: "darwin",
        realpathSync: throwingRealpath,
      }),
    ).toBe("/data/artifacts");
    expect(
      validateArtifactStorageRootPath("D:\\XtworkArtifacts", {
        platform: "win32",
        realpathSync: throwingRealpath,
      }),
    ).toBe("D:\\XtworkArtifacts");
  });

  it("rejects all Windows UNC and device namespace paths across platforms", () => {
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
      "\\\\?\\D:\\XtworkArtifacts",
      "\\\\.\\pipe\\artifacts",
      "\\\\.\\D:\\XtworkArtifacts",
      "//./pipe/artifacts",
      "\\/server/share",
      "\\/server\\share\\artifacts",
      "/\\server\\share",
      "/\\server/share/artifacts",
      "\\??\\UNC\\server\\share",
      "\\??\\unc\\server\\share\\artifacts",
    ];
    for (const platform of ["win32", "darwin", "linux"]) {
      for (const candidate of uncCandidates) {
        expect(
          validateArtifactStorageRootPath(candidate, {
            platform,
            realpathSync: throwingRealpath,
          }),
        ).toBeNull();
      }
    }

    const uncSymlinkRealpath = (target: string): string => {
      if (target === "D:\\link") return "\\\\server\\share\\artifacts";
      throw new Error("not exists");
    };
    expect(
      validateArtifactStorageRootPath("D:\\link", {
        platform: "win32",
        realpathSync: uncSymlinkRealpath,
      }),
    ).toBeNull();
  });

  it("rejects empty, relative, traversal and root paths", () => {
    for (const candidate of ["", "   ", "artifacts", "./x", "/data/../etc", "/", "..\\x"]) {
      expect(
        validateArtifactStorageRootPath(candidate, {
          platform: "darwin",
          realpathSync: throwingRealpath,
        }),
      ).toBeNull();
    }
    expect(
      validateArtifactStorageRootPath("C:\\", { platform: "win32", realpathSync: throwingRealpath }),
    ).toBeNull();
    expect(
      validateArtifactStorageRootPath("D:\\", { platform: "win32", realpathSync: throwingRealpath }),
    ).toBeNull();
    expect(
      validateArtifactStorageRootPath("C:relative", {
        platform: "win32",
        realpathSync: throwingRealpath,
      }),
    ).toBeNull();
    expect(
      validateArtifactStorageRootPath("/data/ab\0c", {
        platform: "darwin",
        realpathSync: throwingRealpath,
      }),
    ).toBeNull();
  });

  it("rejects posix and windows system directories on any platform", () => {
    for (const candidate of ["/etc", "/usr/local/x", "/System/Library/x", "/var/lib/x", "/Library/x"]) {
      expect(
        validateArtifactStorageRootPath(candidate, {
          platform: "darwin",
          realpathSync: throwingRealpath,
        }),
      ).toBeNull();
    }
    for (const candidate of ["C:\\Windows", "c:\\windows\\system32", "C:\\Program Files\\x", "C:\\ProgramData\\x"]) {
      expect(
        validateArtifactStorageRootPath(candidate, {
          platform: "darwin",
          realpathSync: throwingRealpath,
        }),
      ).toBeNull();
      expect(
        validateArtifactStorageRootPath(candidate, {
          platform: "win32",
          realpathSync: throwingRealpath,
        }),
      ).toBeNull();
    }
    expect(
      validateArtifactStorageRootPath("D:\\Windows\\x", {
        platform: "win32",
        realpathSync: throwingRealpath,
      }),
    ).toBe("D:\\Windows\\x");
  });

  it("rejects symlink escapes into system directories via realpath resolution", () => {
    const realpathSync = (target: string): string => {
      if (target === "/data/link") return "/etc/real-target";
      if (target === "/data") return "/data";
      throw new Error("not exists");
    };
    expect(
      validateArtifactStorageRootPath("/data/link/sub", { platform: "darwin", realpathSync }),
    ).toBeNull();
  });

  it("accepts symlinked paths that resolve outside system directories", () => {
    const realpathSync = (target: string): string => {
      if (target === "/data/link") return "/mnt/storage/real";
      if (target === "/data") return "/data";
      throw new Error("not exists");
    };
    expect(
      validateArtifactStorageRootPath("/data/link/sub", { platform: "darwin", realpathSync }),
    ).toBe("/data/link/sub");
  });

  it("rejects paths whose symlink resolution lands exactly on a filesystem root", () => {
    const realpathSync = (target: string): string => {
      if (target === "/data/link") return "/";
      if (target === "/data") return "/data";
      throw new Error("not exists");
    };
    expect(
      validateArtifactStorageRootPath("/data/link", { platform: "darwin", realpathSync }),
    ).toBeNull();
  });

  it("rejects windows symlink resolution landing on a drive root", () => {
    const realpathSync = (target: string): string => {
      if (target === "D:\\link") return "C:\\";
      throw new Error("not exists");
    };
    expect(
      validateArtifactStorageRootPath("D:\\link", { platform: "win32", realpathSync }),
    ).toBeNull();
  });
});

describe("resolveArtifactStorageRoot", () => {
  it("darwin: prefers workspace .xtwork/artifacts over scratch and data fallbacks", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig(),
      workspaceRoot: "/repo/app",
      scratchCwd: "/scratch/thread",
      dataDir: "/xt/data",
      probeDrives: neverCalledProber,
    });
    expect(resolution.effectiveRoot).toBe("/repo/app/.xtwork/artifacts");
    expect(resolution.source).toBe("workspace_default");
    expect(resolution.nonCDriveUsed).toBe(false);
    expect(resolution.detectedNonCDrives).toEqual([]);
  });

  it("darwin/linux: falls back to scratch outputs/artifacts then dataDir/artifacts", () => {
    const scratchResolution = resolveArtifactStorageRoot({
      platform: "linux",
      config: posixConfig(),
      scratchCwd: "/scratch/thread",
      dataDir: "/xt/data",
    });
    expect(scratchResolution.effectiveRoot).toBe("/scratch/thread/outputs/artifacts");
    expect(scratchResolution.source).toBe("scratch_default");

    const fallbackResolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig(),
      dataDir: "/xt/data",
    });
    expect(fallbackResolution.effectiveRoot).toBe("/xt/data/artifacts");
    expect(fallbackResolution.source).toBe("fallback");
    expect(fallbackResolution.resolvedDefaultRoot).toBe("/xt/data/artifacts");
  });

  it("win32: picks the largest writable non-C drive and never defaults to C:", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "win32",
      config: posixConfig(),
      dataDir: "C:\\Users\\me\\AppData\\xtwork",
      probeDrives: () => [drive("D", { freeBytes: 50 }), drive("E", { freeBytes: 900 })],
    });
    expect(resolution.effectiveRoot).toBe(`E:\\${DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME}`);
    expect(resolution.effectiveRoot.startsWith("C:")).toBe(false);
    expect(resolution.nonCDriveUsed).toBe(true);
    expect(resolution.detectedNonCDrives).toEqual(["E:", "D:"]);
    expect(resolution.source).toBe("windows_non_c_default");
  });

  it("win32: read-only D: falls through to writable E:", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "win32",
      config: posixConfig(),
      dataDir: "C:\\data",
      probeDrives: () => [
        drive("D", { freeBytes: 5000, writable: false }),
        drive("E", { freeBytes: 10 }),
      ],
    });
    expect(resolution.effectiveRoot).toBe(`E:\\${DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME}`);
    expect(resolution.detectedNonCDrives).toEqual(["E:"]);
  });

  it("win32: zero writable non-C drives falls back to Documents folder", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "win32",
      config: posixConfig(),
      documentsDir: "C:\\Users\\me\\Documents",
      dataDir: "C:\\data",
      probeDrives: () => [drive("D", { writable: false })],
    });
    expect(resolution.effectiveRoot).toBe(
      `C:\\Users\\me\\Documents\\${DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME}`,
    );
    expect(resolution.nonCDriveUsed).toBe(false);
    expect(resolution.detectedNonCDrives).toEqual([]);
    expect(resolution.source).toBe("fallback");
  });

  it("win32: falls back to dataDir/artifacts when no documents dir either", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "win32",
      config: posixConfig(),
      dataDir: "C:\\data",
      probeDrives: () => [],
    });
    expect(resolution.effectiveRoot).toBe("C:\\data\\artifacts");
    expect(resolution.nonCDriveUsed).toBe(false);
    expect(resolution.source).toBe("fallback");
  });

  it("custom root overrides platform defaults on win32", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "win32",
      config: posixConfig({ customRootDir: "D:\\custom\\root" }),
      dataDir: "C:\\data",
      probeDrives: () => [drive("E", { freeBytes: 900 })],
    });
    expect(resolution.effectiveRoot).toBe("D:\\custom\\root");
    expect(resolution.source).toBe("custom");
    expect(resolution.nonCDriveUsed).toBe(false);
    expect(resolution.resolvedDefaultRoot).toBe(`E:\\${DEFAULT_WINDOWS_ARTIFACTS_FOLDER_NAME}`);
  });

  it("custom root overrides platform defaults on darwin", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig({ customRootDir: "/custom/root" }),
      workspaceRoot: "/repo/app",
      dataDir: "/xt/data",
    });
    expect(resolution.effectiveRoot).toBe("/custom/root");
    expect(resolution.source).toBe("custom");
    expect(resolution.resolvedDefaultRoot).toBe("/repo/app/.xtwork/artifacts");
  });

  it("invalid custom root falls through to the platform default", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig({ customRootDir: "/etc/evil" }),
      workspaceRoot: "/repo/app",
      dataDir: "/xt/data",
    });
    expect(resolution.effectiveRoot).toBe("/repo/app/.xtwork/artifacts");
    expect(resolution.source).toBe("workspace_default");
  });

  it("project override beats custom root and platform default", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig({
        customRootDir: "/custom/root",
        projectOverrides: { "proj-1": "/proj/root" },
      }),
      projectId: "proj-1",
      workspaceRoot: "/repo/app",
      dataDir: "/xt/data",
    });
    expect(resolution.effectiveRoot).toBe("/proj/root");
    expect(resolution.source).toBe("project_override");
  });

  it("invalid project override falls through to custom root", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig({
        customRootDir: "/custom/root",
        projectOverrides: { "proj-1": "../relative" },
      }),
      projectId: "proj-1",
      workspaceRoot: "/repo/app",
      dataDir: "/xt/data",
    });
    expect(resolution.effectiveRoot).toBe("/custom/root");
    expect(resolution.source).toBe("custom");
  });

  it("project override for another project is ignored", () => {
    const resolution = resolveArtifactStorageRoot({
      platform: "darwin",
      config: posixConfig({ projectOverrides: { "proj-1": "/proj/root" } }),
      projectId: "proj-2",
      workspaceRoot: "/repo/app",
      dataDir: "/xt/data",
    });
    expect(resolution.effectiveRoot).toBe("/repo/app/.xtwork/artifacts");
    expect(resolution.source).toBe("workspace_default");
  });
});

describe("buildArtifactFolderPath", () => {
  it("builds yyyy-mm-dd-slug-shortid folders", () => {
    const result = buildArtifactFolderPath("/data/artifacts", {
      title: "Weekly Report 2026",
      artifactId: "art_abc123xyz",
      now: new Date(2026, 11, 29),
      platform: "darwin",
    });
    expect(result).toBe("/data/artifacts/2026-12-29-weekly-report-2026-abc123");
  });

  it("falls back to artifact slug for empty or reserved titles", () => {
    const empty = buildArtifactFolderPath("/data", {
      title: "!!!",
      artifactId: "art_abcdef99",
      now: new Date(2026, 0, 5),
      platform: "darwin",
    });
    expect(empty).toBe("/data/2026-01-05-artifact-abcdef");

    const reserved = buildArtifactFolderPath("D:\\root", {
      title: "con",
      artifactId: "art_abcdef99",
      now: new Date(2026, 0, 5),
      platform: "win32",
    });
    expect(reserved).toBe("D:\\root\\2026-01-05-artifact-abcdef");
  });

  it("uses windows separators on win32 and pads short ids", () => {
    const result = buildArtifactFolderPath("E:\\XtworkArtifacts", {
      title: "汇报 PPT",
      artifactId: "ab",
      now: new Date(2026, 5, 1),
      platform: "win32",
    });
    expect(result.startsWith("E:\\XtworkArtifacts\\2026-06-01-")).toBe(true);
    expect(result.endsWith("-ab")).toBe(true);
    expect(result).not.toContain("/");
  });

  it("keeps non-latin characters in the slug", () => {
    const result = buildArtifactFolderPath("/data", {
      title: "复盘报告",
      artifactId: "art_zzzzzz11",
      now: new Date(2026, 2, 3),
      platform: "darwin",
    });
    expect(result).toBe("/data/2026-03-03-复盘报告-zzzzzz");
  });
});

describe("joinPathForPlatform", () => {
  it("joins posix segments collapsing duplicate separators", () => {
    expect(joinPathForPlatform("darwin", "/data/", "/artifacts")).toBe("/data/artifacts");
    expect(joinPathForPlatform("linux", "/a", "b", "c")).toBe("/a/b/c");
  });

  it("joins windows segments with backslashes", () => {
    expect(joinPathForPlatform("win32", "D:\\", "XtworkArtifacts")).toBe("D:\\XtworkArtifacts");
    expect(joinPathForPlatform("win32", "E:/data", "x")).toBe("E:\\data\\x");
  });
});
