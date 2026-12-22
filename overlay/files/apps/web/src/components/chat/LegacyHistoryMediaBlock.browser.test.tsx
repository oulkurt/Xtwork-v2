import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { isLegacyImportedTimelineItem } from "./timelineRowContext";

const assetQuery = vi.hoisted(() => ({ mints: 0 }));

vi.mock(import("~/state/assets"), async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const createUrl = Atom.family((_key: string) =>
    Atom.make(() => {
      assetQuery.mints += 1;
      return AsyncResult.success({
        relativeUrl:
          "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        expiresAt: Number.MAX_SAFE_INTEGER,
      });
    }).pipe(Atom.keepAlive),
  );
  const actual = await original();
  return {
    ...actual,
    assetEnvironment: {
      ...actual.assetEnvironment,
      createUrl: (target: { readonly input: unknown }) => createUrl(JSON.stringify(target.input)),
    },
  };
});

vi.mock(import("~/state/session"), async (original) => {
  const { Option } = await import("effect");
  const { PrimaryConnectionTarget } = await import("@t3tools/client-runtime/connection");
  const { EnvironmentId: EnvId } = await import("@t3tools/contracts");
  const target = new PrimaryConnectionTarget({
    environmentId: EnvId.make("environment-1"),
    label: "Local",
    httpBaseUrl: "http://localhost:1",
    wsBaseUrl: "ws://localhost:1",
  });
  const prepared: PreparedConnection = {
    environmentId: target.environmentId,
    label: target.label,
    httpBaseUrl: target.httpBaseUrl,
    socketUrl: target.wsBaseUrl,
    httpAuthorization: null,
    target,
  };
  return {
    ...(await original()),
    usePreparedConnection: () => Option.some(prepared),
  };
});

vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));

describe("Legacy imported history auto-media protection", () => {
  it("classifies only runless legacy imported timeline items as legacy rows", () => {
    expect(
      isLegacyImportedTimelineItem({
        projectedItem: {
          sourceThreadId: "legacy-chat-abc123",
          item: { id: "xtwork-legacy-import:item:legacy-chat-abc123:001", runId: null },
        },
      }),
    ).toBe(true);
    expect(
      isLegacyImportedTimelineItem({
        projectedItem: {
          sourceThreadId: "legacy-chat-abc123",
          item: { id: "turn-item-new-1", runId: RunId.make("run-1") },
        },
      }),
    ).toBe(false);
    expect(
      isLegacyImportedTimelineItem({
        projectedItem: {
          sourceThreadId: "thread-normal-1",
          item: { id: "turn-item-1", runId: null },
        },
      }),
    ).toBe(false);
  });

  it("blocks local media-file, raw HTML img, picture sources, remote images, audio/video, and favicons when disableAutoMedia is true while keeping copyable markdown", async () => {
    assetQuery.mints = 0;
    const threadRef = {
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("legacy-chat-test0001"),
    };
    const text = [
      '<img alt="示例图" src="/Users/isolated-home/outside/test.png">',
      "![本地图](/Users/isolated-home/outside/pic.png)",
      '<picture><source media="(prefers-color-scheme: dark)" srcset="/Users/isolated-home/outside/dark.png"><img src="/Users/isolated-home/outside/light.png" alt="主题图"></picture>',
      "![远端图](https://example.com/a.png)",
      "![协议相对图](//example.com/b.png)",
      "![音频](/Users/isolated-home/outside/clip.mp3)",
      "![视频](/Users/isolated-home/outside/clip.mp4)",
      "[外链站点](https://example.com/docs)",
    ].join("\n\n");

    await using screen = await render(
      <ChatMarkdown text={text} cwd="/tmp/scratch" threadRef={threadRef} disableAutoMedia />,
    );

    expect(screen.container.querySelectorAll("img").length).toBe(0);
    expect(screen.container.querySelectorAll("video").length).toBe(0);
    expect(screen.container.querySelectorAll("audio").length).toBe(0);
    expect(assetQuery.mints).toBe(0);

    const blockedNodes = Array.from(
      screen.container.querySelectorAll('[data-legacy-media-blocked="true"]'),
    );
    expect(blockedNodes.length).toBe(7);
    expect(screen.container.textContent).toContain("![示例图](/Users/isolated-home/outside/test.png)");
    expect(screen.container.textContent).toContain("![远端图](https://example.com/a.png)");
    expect(screen.container.textContent).toContain("外链站点");
  });

  it("keeps normal media preview behavior when disableAutoMedia is false", async () => {
    assetQuery.mints = 0;
    const threadRef = {
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("legacy-chat-test0001"),
    };

    await using screen = await render(
      <ChatMarkdown
        text='<img alt="新消息图" src="/Users/isolated-home/workspace/new-msg.png">'
        cwd="/Users/isolated-home/workspace"
        threadRef={threadRef}
      />,
    );

    expect(screen.container.querySelectorAll('[data-legacy-media-blocked="true"]').length).toBe(0);
    expect(assetQuery.mints).toBeGreaterThan(0);
  });
});
