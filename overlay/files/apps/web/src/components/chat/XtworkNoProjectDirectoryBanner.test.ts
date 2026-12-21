import { describe, expect, it } from "@effect/vitest";

import { validateClientScratchDirectory } from "../settings/XtworkScratchDirectoryRow";
import { shouldShowNoProjectDirectoryBanner } from "./XtworkNoProjectDirectoryBanner";

describe("XtworkNoProjectDirectoryBanner logic", () => {
  it("shows banner only on unconfigured undismissed scratch draft with server support", () => {
    expect(
      shouldShowNoProjectDirectoryBanner({
        isScratchDraft: true,
        supportsScratchDirectory: true,
        scratchDirectory: "",
        scratchDirectoryPromptDismissed: false,
      }),
    ).toBe(true);

    expect(
      shouldShowNoProjectDirectoryBanner({
        isScratchDraft: false,
        supportsScratchDirectory: true,
        scratchDirectory: "",
        scratchDirectoryPromptDismissed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowNoProjectDirectoryBanner({
        isScratchDraft: true,
        supportsScratchDirectory: true,
        scratchDirectory: "D:\\Xtwork",
        scratchDirectoryPromptDismissed: false,
      }),
    ).toBe(false);

    expect(
      shouldShowNoProjectDirectoryBanner({
        isScratchDraft: true,
        supportsScratchDirectory: true,
        scratchDirectory: "",
        scratchDirectoryPromptDismissed: true,
      }),
    ).toBe(false);

    expect(
      shouldShowNoProjectDirectoryBanner({
        isScratchDraft: true,
        supportsScratchDirectory: false,
        scratchDirectory: "",
        scratchDirectoryPromptDismissed: false,
      }),
    ).toBe(false);
  });

  it("validates Windows drive roots, POSIX root, home expansion, and relative paths", () => {
    expect(validateClientScratchDirectory("")).toBeNull();
    expect(validateClientScratchDirectory("D:\\Xtwork")).toBeNull();
    expect(validateClientScratchDirectory("~/Documents/Xtwork")).toBeNull();
    expect(validateClientScratchDirectory("/Volumes/Data/Xtwork")).toBeNull();
    expect(validateClientScratchDirectory("relative/dir")).not.toBeNull();
    expect(validateClientScratchDirectory("/")).not.toBeNull();
    expect(validateClientScratchDirectory("C:\\")).not.toBeNull();
    expect(validateClientScratchDirectory("~")).not.toBeNull();
  });
});
