import { createMemoryHistory, RouterContextProvider } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  ORCHESTRATION_V2_WS_METHODS,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  type ModelSelection,
  type OrchestrationV2Command,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import { I18nProvider } from "~/i18n/I18nProvider";
import "~/components/ChatView";
import { draftFanoutSelectionsAtom, draftSendState } from "~/components/chat/chatViewSend";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { useMultipleModelSend } from "~/components/chat/useMultipleModelSend";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  DraftId,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";

class TestSendRpcError extends Schema.TaggedError<
  TestSendRpcError,
  { readonly brand: unique symbol }
>()("TestSendRpcError", {
  message: Schema.String,
}) {}

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

function holdRpc<Input, Output>(
  method: string,
  finish: (input: Input, index: number) => Effect.Effect<Output, TestSendRpcError>,
) {
  const waiters: Array<() => void> = [];
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    const index = calls.length;
    calls.push(input);
    const held = new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
    return Effect.promise(() => held).pipe(Effect.andThen(finish(input, index)));
  });
  return {
    calls,
    releaseAll: () => {
      for (const resolve of waiters.splice(0)) resolve();
    },
    [Symbol.dispose]: () => answer[Symbol.dispose](),
  };
}

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

afterEach(() => {
  localStorage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
});

it("blocks sending unbound t3-context image markers while allowing normal markdown, local commands, and preparing images", async () => {
  const thread = threadWithHistory("guard-unbound-img", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const targetKey = scopedThreadKey(threadRef);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const dispatched: OrchestrationV2Command[] = [];
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: dispatched.length + 10 });
    },
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const sentCommands = () =>
    dispatched.filter((cmd) => cmd.type === "message.dispatch" || cmd.type === "thread.fork");

  const editor = page.getByTestId("composer-editor");
  useComposerDraftStore
    .getState()
    .setPrompt(threadRef, "检查 ![preview.png](t3-context://v1/image/image_missing-1)");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("preview.png"));
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(document.body.textContent ?? "").toMatch(
      /存在失效的图片引用，未发送|Unavailable image reference — not sent/,
    ),
  );
  expect(sentCommands()).toHaveLength(0);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toContain(
    "t3-context://v1/image/image_missing-1",
  );

  useComposerDraftStore
    .getState()
    .setPrompt(threadRef, "/side 看图 ![preview.png](t3-context://v1/image/image_missing-2)");
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  expect(sentCommands()).toHaveLength(0);

  addPreparingComposerImages(targetKey, [
    {
      id: "img-prep-1",
      name: "prep.png",
      file: new File([PNG], "prep.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  useComposerDraftStore
    .getState()
    .setPrompt(threadRef, "压缩中 ![prep.png](t3-context://v1/image/image_img-prep-1)");
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  cancelPreparingComposerImages(targetKey);
  expect(sentCommands()).toHaveLength(0);

  useComposerDraftStore.getState().setPrompt(threadRef, "/clear");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("/clear"));
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt ?? "").toBe(""),
  );

  useComposerDraftStore
    .getState()
    .setPrompt(threadRef, "Normal markdown ![ok](https://example.com/ok.png)");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("Normal markdown"));
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sentCommands().length).toBeGreaterThanOrEqual(1));
  expect(
    dispatched.some(
      (cmd) =>
        cmd.type === "message.dispatch" &&
        cmd.text.includes("Normal markdown ![ok](https://example.com/ok.png)"),
    ),
  ).toBe(true);
});

it("keeps pending-send draft persisted until ack, preserves M2 on failure with persistent Restore action, and clears M1 after ack", async () => {
  const thread = threadWithHistory("send-hold-main", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _uploads = acceptAttachmentUploads();
  let nextOutcome: "fail" | "succeed" = "fail";
  using dispatchHold = holdRpc<OrchestrationV2Command, { sequence: number }>(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (_cmd, index) =>
      nextOutcome === "fail"
        ? Effect.fail(new TestSendRpcError({ message: "simulated transport failure" }))
        : Effect.succeed({ sequence: index + 20 }),
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await userEvent.keyboard("M1 待发正文");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchHold.calls.some((cmd) => cmd.type === "message.dispatch")).toBe(true),
  );
  window.dispatchEvent(new Event("pagehide"));
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").toContain("M1 待发正文");

  await userEvent.keyboard("M2 新草稿");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("M2 新草稿"));
  dispatchHold.releaseAll();

  await expect.element(page.getByText("Message not sent")).toBeVisible();
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("M2 新草稿"));
  const restoreButton = page.getByRole("button", { name: /恢复原文与附件|Restore message/ });
  await expect.element(restoreButton).toBeVisible();
  await userEvent.click(restoreButton);

  await vi.waitFor(() => {
    const text = editor.element().textContent ?? "";
    expect(text).toContain("M2 新草稿");
    expect(text).toContain("M1 待发正文");
  });
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

  nextOutcome = "succeed";
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(
    () =>
      expect(dispatchHold.calls.filter((cmd) => cmd.type === "message.dispatch").length).toBe(2),
  );
  await userEvent.keyboard("M3 确认后新稿");
  dispatchHold.releaseAll();

  await vi.waitFor(() => {
    window.dispatchEvent(new Event("pagehide"));
    const stored = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
    expect(stored).not.toContain("M1 待发正文");
    expect(stored).toContain("M3 确认后新稿");
  });
});

it("keeps /side draft persisted while fork is stalled and restores it after M2 when fork fails", async () => {
  const thread = threadWithHistory("send-hold-side", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using forkHold = holdRpc<OrchestrationV2Command, { sequence: number }>(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    () => Effect.fail(new TestSendRpcError({ message: "side fork rejected" })),
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("/side 侧聊原话 M1");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(forkHold.calls.some((cmd) => cmd.type === "thread.fork")).toBe(true),
  );
  window.dispatchEvent(new Event("pagehide"));
  expect(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "").toContain("侧聊原话 M1");

  await userEvent.keyboard("留在主窗的 M2");
  forkHold.releaseAll();

  await vi.waitFor(() => {
    const text = editor.element().textContent ?? "";
    expect(text).toContain("留在主窗的 M2");
    expect(text).toContain("/side 侧聊原话 M1");
  });
});

it("commits multi-model pending hold on first target success and retains hold until dismiss when all targets fail", async () => {
  using _environment = installFakeEnvironment([], {
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
  });
  const draftId = DraftId.make("draft-multi-hold");
  const reservedThreadId = ThreadId.make("thread-multi-hold");
  const routeKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, reservedThreadId));
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: reservedThreadId,
    });
  const selections: ReadonlyArray<ModelSelection> = [
    { instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId), model: "gpt-5.4" },
    { instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId), model: "claude-opus-4-6" },
  ];
  appAtomRegistry.set(draftFanoutSelectionsAtom(routeKey), selections);

  let mode: "all-fail" | "partial" = "all-fail";
  using launchHold = holdRpc<
    { readonly threadId: ThreadId },
    { threadId: ThreadId; sequence: number }
  >(ORCHESTRATION_V2_WS_METHODS.launchThread, (input, index) => {
    if (mode === "partial" && index % 2 === 0) {
      return Effect.succeed({ threadId: input.threadId, sequence: index + 10 });
    }
    return Effect.fail(new TestSendRpcError({ message: "multi target failed" }));
  });

  function MultipleModelHarness() {
    const currentRouteThreadKeyRef = useRef<string | null>(routeKey);
    const composerRef = useRef({ resetCursorState: () => {} });
    const promptRef = useRef("");
    const sendToMultipleModels = useMultipleModelSend({
      environmentId: ENVIRONMENT_ID,
      routeThreadKey: routeKey,
      currentRouteThreadKeyRef,
      draftId,
      composerDraftTarget: draftId,
      composerRef: composerRef as never,
      promptRef,
      runtimeMode: "full-access",
      startFromOrigin: false,
      resetLocalDispatch: () => {},
      setThreadError: () => {},
    });
    const runSend = (text: string) => {
      useComposerDraftStore.getState().setPrompt(draftId, text);
      promptRef.current = text;
      void sendToMultipleModels({
        threadId: reservedThreadId,
        project: {
          environmentId: ENVIRONMENT_ID,
          id: PROJECT_ID,
          title: "render",
          workspaceRoot: "/workspace/render",
          repositoryIdentity: null,
          defaultModelSelection: null,
          scripts: [],
          createdAt: "2026-03-17T19:12:28.000Z",
          updatedAt: "2026-03-17T19:12:28.000Z",
        },
        branch: "main",
        selections,
        targets: selections.map((selection) => ({ selection, text })),
        sendSnapshot: {
          draftText: text,
          messageText: text,
          images: [],
          files: [],
          attachments: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          replyTo: null,
        },
        createdAt: "2026-03-17T19:12:28.000Z",
        attachmentsPromise: Promise.resolve([]),
        usesAttachmentUploads: false,
        readFileBlockReason: () => null,
        buildOutgoingMessageContext: () => undefined,
        isCurrentSend: () => true,
        draftChangedDuringPreparation: () => false,
      });
    };
    return (
      <div style={{ position: "fixed", top: 0, left: 0, zIndex: 9999 }}>
        <button
          type="button"
          data-testid="send-all-fail"
          onClick={() => runSend("多模型全失败 M1")}
        >
          send-all-fail
        </button>
        <button
          type="button"
          data-testid="send-partial"
          onClick={() => runSend("多模型部分成功 M1")}
        >
          send-partial
        </button>
      </div>
    );
  }

  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(
    <>
      <AppRoot router={router} />
      <I18nProvider>
        <AppAtomRegistryProvider>
          <RouterContextProvider router={router}>
            <MultipleModelHarness />
          </RouterContextProvider>
        </AppAtomRegistryProvider>
      </I18nProvider>
    </>,
    { router: false },
  );
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(page.getByTestId("send-all-fail"));
  await vi.waitFor(() => expect(launchHold.calls.length).toBe(2));
  useComposerDraftStore.getState().setPrompt(draftId, "多模型新稿 M2");
  launchHold.releaseAll();

  await expect.element(page.getByText("A background prompt could not be sent")).toBeVisible();
  window.dispatchEvent(new Event("pagehide"));
  const whileToastOpen = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
  expect(whileToastOpen).toContain("多模型全失败 M1");
  expect(whileToastOpen).toContain("多模型新稿 M2");

  const dismissButton = page.getByRole("button", { name: /Dismiss|Close|关闭/i }).first();
  await userEvent.click(dismissButton);
  await vi.waitFor(() => {
    window.dispatchEvent(new Event("pagehide"));
    const afterDismiss = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
    expect(afterDismiss).not.toContain("多模型全失败 M1");
    expect(afterDismiss).toContain("多模型新稿 M2");
  });

  mode = "partial";
  draftSendState(routeKey).uncertainSubmissions.current.clear();
  appAtomRegistry.set(draftFanoutSelectionsAtom(routeKey), selections);
  await userEvent.click(page.getByTestId("send-partial"));
  await vi.waitFor(() => expect(launchHold.calls.length).toBe(4));
  useComposerDraftStore.getState().setPrompt(draftId, "部分成功后新稿 M3");
  launchHold.releaseAll();

  await vi.waitFor(() => {
    window.dispatchEvent(new Event("pagehide"));
    const afterPartial = localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "";
    expect(afterPartial).not.toContain("多模型部分成功 M1");
    expect(afterPartial).toContain("部分成功后新稿 M3");
  });
});
