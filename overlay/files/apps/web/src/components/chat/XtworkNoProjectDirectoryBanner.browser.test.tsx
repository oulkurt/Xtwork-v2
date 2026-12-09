import "~/index.css";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { EnvironmentId } from "@t3tools/contracts";
import { render } from "../../../test/render";

const mockUpdateServerSettings = vi.fn();
const mockUpdateScopedSettings = vi.fn();
let mockEnvironmentsState: Array<Record<string, unknown>> = [];
let mockScopedSettingsState = {
  scratchDirectory: "",
  previousScratchDirectories: [] as string[],
  scratchDirectoryPromptDismissed: false,
};

vi.mock("~/state/environments", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/environments")>();
  return {
    ...original,
    useEnvironments: () => ({ environments: mockEnvironmentsState }),
  };
});

vi.mock("~/state/session", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/session")>();
  return {
    ...original,
    useEnvironmentScope: () => true,
    useEnvironmentsWithScope: () =>
      new Set(mockEnvironmentsState.map((entry) => entry.environmentId as EnvironmentId)),
  };
});

vi.mock("~/state/use-atom-command", async (importOriginal) => {
  const original = await importOriginal<typeof import("~/state/use-atom-command")>();
  return {
    ...original,
    useAtomCommand: () => mockUpdateServerSettings,
  };
});

vi.mock("../settings/SettingsScopeContext", async (importOriginal) => {
  const original = await importOriginal<typeof import("../settings/SettingsScopeContext")>();
  const scopeValue = () => ({
    scope: {
      kind: "all",
      environmentIds: mockEnvironmentsState.map((e) => e.environmentId),
      members: [],
    },
    environments: mockEnvironmentsState,
    connectedEnvironments: mockEnvironmentsState,
    targets: mockEnvironmentsState.map((entry) => ({
      environmentId: entry.environmentId,
      settings: mockScopedSettingsState,
    })),
    target: null,
  });
  return {
    ...original,
    useSettingsScope: scopeValue,
    useOptionalSettingsScope: scopeValue,
  };
});

vi.mock("../settings/useScopedSettings", async (importOriginal) => {
  const original = await importOriginal<typeof import("../settings/useScopedSettings")>();
  return {
    ...original,
    useScopedSettings: () => mockScopedSettingsState,
    useScopedSettingsMixed: () => false,
    useUpdateScopedSettings: () => mockUpdateScopedSettings,
  };
});

vi.mock("../settings/settingsSearch", async (importOriginal) => {
  const original = await importOriginal<typeof import("../settings/settingsSearch")>();
  return {
    ...original,
    useSearchableSetting: () => () => ({
      title: "无项目工作区目录",
    }),
  };
});

import { XtworkNoProjectDirectoryBanner } from "./XtworkNoProjectDirectoryBanner";
import { XtworkScratchDirectoryRow } from "../settings/XtworkScratchDirectoryRow";

afterEach(() => {
  delete (window as unknown as { desktopBridge?: unknown }).desktopBridge;
});

describe("XtworkNoProjectDirectoryBanner and Settings browser", () => {
  it("renders lightweight first-time banner, picks native folder, and dismisses cleanly", async () => {
    await page.viewport(1200, 680);
    const envId = EnvironmentId.make("env-local");
    mockEnvironmentsState = [
      {
        environmentId: envId,
        serverConfig: {
          defaultScratchDirectory: "C:\\Users\\demo\\Documents\\Xtwork",
          scratchWorkspaceRoot: "C:\\Users\\demo\\Documents\\Xtwork",
          environment: {
            platform: { os: "windows", arch: "x64", machine: "pc" },
            capabilities: {
              scratchDirectory: true,
            },
          },
          settings: {
            scratchDirectory: "",
            scratchDirectoryPromptDismissed: false,
          },
        },
      },
    ];
    mockUpdateServerSettings.mockReset();
    mockUpdateServerSettings.mockResolvedValue({ _tag: "Success", value: {} });

    const pickFolder = vi.fn(async () => "D:\\XtworkWorkspace");
    (window as unknown as { desktopBridge?: unknown }).desktopBridge = { pickFolder };

    const screen = await render(
      <div className="flex min-h-[360px] flex-col items-center justify-center bg-background p-10 text-foreground">
        <h1 className="text-3xl font-normal tracking-tight text-foreground">What should we work on?</h1>
        <p className="mt-2 text-sm text-muted-foreground">No project</p>
        <XtworkNoProjectDirectoryBanner environmentId={envId} isScratchDraft={true} />
      </div>,
    );

    await expect.element(screen.getByTestId("xtwork-no-project-dir-banner")).toBeVisible();
    await expect.element(screen.getByText("C:\\Users\\demo\\Documents\\Xtwork")).toBeVisible();

    if (import.meta.env.VITE_CAPTURE_NO_PROJECT_SHOTS === "1") {
      await page.screenshot({
        path: "../../../../../docs/screenshots/no-project-workspace/first-time-banner.png",
      });
    }

    await screen.getByRole("button", { name: "选择文件夹" }).click();
    expect(pickFolder).toHaveBeenCalledTimes(1);
    expect(mockUpdateServerSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: {
        patch: {
          scratchDirectory: "D:\\XtworkWorkspace",
          scratchDirectoryPromptDismissed: true,
        },
      },
    });
    await expect.element(screen.getByTestId("xtwork-no-project-dir-banner")).not.toBeInTheDocument();
    await screen.unmount();
  });

  it("persists dismissal when clicking keep default", async () => {
    await page.viewport(1200, 680);
    const envId = EnvironmentId.make("env-local");
    mockEnvironmentsState = [
      {
        environmentId: envId,
        serverConfig: {
          defaultScratchDirectory: "/Users/demo/Documents/Xtwork",
          scratchWorkspaceRoot: "/Users/demo/Documents/Xtwork",
          environment: {
            platform: { os: "windows", arch: "x64", machine: "pc" },
            capabilities: {
              scratchDirectory: true,
            },
          },
          settings: {
            scratchDirectory: "",
            scratchDirectoryPromptDismissed: false,
          },
        },
      },
    ];
    mockUpdateServerSettings.mockReset();
    mockUpdateServerSettings.mockResolvedValue({ _tag: "Success", value: {} });

    const screen = await render(
      <XtworkNoProjectDirectoryBanner environmentId={envId} isScratchDraft={true} />,
    );

    await expect.element(screen.getByTestId("xtwork-no-project-dir-banner")).toBeVisible();
    await screen.getByRole("button", { name: "保持默认" }).click();
    expect(mockUpdateServerSettings).toHaveBeenCalledWith({
      environmentId: envId,
      input: {
        patch: {
          scratchDirectoryPromptDismissed: true,
        },
      },
    });
    await expect.element(screen.getByTestId("xtwork-no-project-dir-banner")).not.toBeInTheDocument();
    await screen.unmount();
  });

  it("renders settings row with native folder picker and updates scratchDirectory", async () => {
    await page.viewport(1200, 680);
    const envId = EnvironmentId.make("env-local");
    mockEnvironmentsState = [
      {
        environmentId: envId,
        serverConfig: {
          defaultScratchDirectory: "C:\\Users\\demo\\Documents\\Xtwork",
          scratchWorkspaceRoot: "D:\\XtworkWorkspace",
          environment: {
            platform: { os: "windows", arch: "x64", machine: "pc" },
            capabilities: {
              scratchDirectory: true,
            },
          },
          settings: {
            scratchDirectory: "D:\\XtworkWorkspace",
            scratchDirectoryPromptDismissed: true,
          },
        },
      },
    ];
    mockScopedSettingsState = {
      scratchDirectory: "D:\\XtworkWorkspace",
      previousScratchDirectories: [],
      scratchDirectoryPromptDismissed: true,
    };
    mockUpdateScopedSettings.mockReset();
    const pickFolder = vi.fn(async () => "E:\\TeamXtwork");
    (window as unknown as { desktopBridge?: unknown }).desktopBridge = { pickFolder };

    const screen = await render(
      <div className="mx-auto max-w-3xl bg-background p-8 text-foreground">
        <div className="rounded-xl border border-border bg-card p-6">
          <h2 className="mb-4 text-base font-medium">无项目工作区</h2>
          <XtworkScratchDirectoryRow />
        </div>
      </div>,
    );

    await expect.element(screen.getByRole("button", { name: "选择文件夹" })).toBeVisible();

    if (import.meta.env.VITE_CAPTURE_NO_PROJECT_SHOTS === "1") {
      await page.screenshot({
        path: "../../../../../docs/screenshots/no-project-workspace/settings-directory-row.png",
      });
    }

    await screen.getByRole("button", { name: "选择文件夹" }).click();
    expect(pickFolder).toHaveBeenCalledTimes(1);
    expect(mockUpdateScopedSettings).toHaveBeenCalledWith({
      scratchDirectory: "E:\\TeamXtwork",
      scratchDirectoryPromptDismissed: true,
    });
    await screen.unmount();
  });
});
