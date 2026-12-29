import { createMemoryHistory, RouterContextProvider } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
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
import { readFreshSessionArm } from "~/components/chat/freshSessionArms";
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
import { environmentShell } from "~/state/shell";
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

function answerAbsentDeliveryStatus(): Disposable {
  return answerRpc(ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus, () =>
    Effect.succeed({ status: "absent" }),
  );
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
  const [actual, { fakeDriver }, Eff, Str, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Effect"),
    import("effect/Stream"),
    import("effect/Layer"),
  ]);
  const withFreshContext = <T extends { readonly environment: { readonly capabilities: Record<string, unknown> } }>(
    config: T,
  ): T => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: {
        ...config.environment.capabilities,
        freshContext: true,
      },
    },
  });
  const driver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      Eff.map(fakeDriver.connect(entry), (lease) => ({
        ...lease,
        session: {
          ...lease.session,
          initialConfig: Eff.map(lease.session.initialConfig, withFreshContext),
          subscribeServerConfig: () =>
            Str.map(lease.session.subscribeServerConfig(), (event) =>
              event.type === "snapshot"
                ? { ...event, config: withFreshContext(event.config) }
                : event,
            ),
        },
      })),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driver) };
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
    pendingSendsByThreadKey: {},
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
  using _deliveryStatus = answerAbsentDeliveryStatus();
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

it("keeps unconfirmed M1 separate from M2 without merging, restores M1 once composer clears, and auto-prunes server-confirmed M1 by messageId", async () => {
  const thread = threadWithHistory("send-hold-main", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _uploads = acceptAttachmentUploads();
  using _deliveryStatus = answerAbsentDeliveryStatus();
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
  await userEvent.keyboard("M2 新草稿");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("M2 新草稿"));

  window.dispatchEvent(new Event("pagehide"));
  const preFailDisk = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  expect(preFailDisk.state?.draftsByThreadKey?.[threadKey]?.prompt).toBe("M2 新草稿");
  expect(preFailDisk.state?.pendingSendsByThreadKey?.[threadKey]?.[0]?.draft?.prompt).toContain(
    "M1 待发正文",
  );

  dispatchHold.releaseAll();

  await expect.element(page.getByText("Message may not have been sent")).toBeVisible();
  expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
  const restoreButton = page.getByRole("button", { name: /恢复到输入框|Restore/ }).first();
  await expect.element(restoreButton).toBeVisible();
  await userEvent.click(restoreButton);

  await vi.waitFor(() =>
    expect(document.body.textContent ?? "").toMatch(/请先处理当前草稿|Clear current draft first/),
  );
  expect(editor.element().textContent ?? "").toContain("M2 新草稿");
  expect(editor.element().textContent ?? "").not.toContain("M1 待发正文");

  useComposerDraftStore.getState().clearComposerContent(threadRef);
  await vi.waitFor(() => expect((editor.element().textContent ?? "").trim()).toBe(""));
  await userEvent.click(restoreButton);

  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("M1 待发正文"));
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
    const stored = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
    expect(stored.state?.pendingSendsByThreadKey).toBeUndefined();
    expect(stored.state?.draftsByThreadKey?.[threadKey]?.prompt).toBe("M3 确认后新稿");
  });

  const existingMessage = thread.items.find((item) => item.type === "user_message");
  expect(existingMessage?.type).toBe("user_message");
  const confirmedMessageId =
    existingMessage?.type === "user_message"
      ? existingMessage.messageId
      : MessageId.make("fallback-msg");
  useComposerDraftStore.setState((state) => ({
    draftsByThreadKey: {
      ...state.draftsByThreadKey,
      [threadKey]: {
        ...(state.draftsByThreadKey[threadKey] ?? {
          prompt: "",
          images: [],
          files: [],
          nonPersistedImageIds: [],
          persistedAttachments: [],
          terminalContexts: [],
          previewAnnotations: [],
          reviewComments: [],
          threadContexts: [],
          environmentContexts: [],
          replyTo: null,
          modelSelectionByProvider: {},
          activeProvider: null,
          runtimeMode: null,
          interactionMode: null,
          freshSessionArmedAt: null,
        }),
        prompt: "NEXT_PRIVATE_02",
      },
    },
    pendingSendsByThreadKey: {
      ...state.pendingSendsByThreadKey,
      [threadKey]: [
        {
          id: "recovered-proof-ack",
          kind: "turn",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          targetThreadId: thread.id,
          messageId: confirmedMessageId,
          draft: { prompt: "PROOF_ACK_01", attachments: [] },
          recovered: true,
        },
      ],
    },
  }));

  await vi.waitFor(() =>
    expect(useComposerDraftStore.getState().pendingSendsByThreadKey[threadKey]).toBeUndefined(),
  );
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "NEXT_PRIVATE_02",
  );
});

it("preserves fresh-topic boundary on recovered unconfirmed send and dispatches freshContext: true after restore", async () => {
  const thread = threadWithHistory("spring-exhibition-fresh", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const threadKey = scopedThreadKey(threadRef);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const dispatched: OrchestrationV2Command[] = [];
  using _deliveryStatus = answerAbsentDeliveryStatus();
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: dispatched.length + 10 });
    },
  );
  useComposerDraftStore.setState({
    draftsByThreadKey: {
      [threadKey]: {
        prompt: "",
        images: [],
        files: [],
        nonPersistedImageIds: [],
        persistedAttachments: [],
        terminalContexts: [],
        previewAnnotations: [],
        reviewComments: [],
        threadContexts: [],
        environmentContexts: [],
        replyTo: null,
        modelSelectionByProvider: {},
        activeProvider: null,
        runtimeMode: null,
        interactionMode: null,
        freshSessionArmedAt: 9001,
      },
    },
    pendingSendsByThreadKey: {
      [threadKey]: [
        {
          id: "recovered-fresh-topic",
          kind: "turn",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          targetThreadId: thread.id,
          messageId: MessageId.make("msg-fresh-not-received"),
          freshContext: true,
          freshSessionArm: 9001,
          draft: { prompt: "只验证新话题", attachments: [] },
          recovered: true,
        },
      ],
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(readFreshSessionArm(threadKey)).toBe(9001);
  await expect
    .element(page.getByText(/Your next message starts a fresh session|你的下一条消息将以全新上下文开始/))
    .toBeVisible();
  const restoreButton = page.getByTestId("pending-send-restore-recovered-fresh-topic");
  await expect.element(restoreButton).toBeVisible();

  useComposerDraftStore.getState().disarmFreshSessionByKey(threadKey);
  expect(readFreshSessionArm(threadKey)).toBeUndefined();
  await userEvent.click(restoreButton);

  const editor = page.getByTestId("composer-editor");
  await vi.waitFor(() => expect(editor.element().textContent ?? "").toContain("只验证新话题"));
  expect(readFreshSessionArm(threadKey)).not.toBeUndefined();
  await expect
    .element(page.getByText(/Your next message starts a fresh session|你的下一条消息将以全新上下文开始/))
    .toBeVisible();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(
      dispatched.some(
        (cmd) =>
          cmd.type === "message.dispatch" &&
          cmd.text === "只验证新话题" &&
          cmd.freshContext === true,
      ),
    ).toBe(true),
  );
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
    expect(text).not.toContain("/side 侧聊原话 M1");
  });
  const restoreSideButton = page.getByRole("button", { name: /Restore|恢复到输入框/ }).first();
  await expect.element(restoreSideButton).toBeVisible();

  useComposerDraftStore
    .getState()
    .clearComposerContent(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  await userEvent.click(restoreSideButton);
  await vi.waitFor(() => {
    const text = editor.element().textContent ?? "";
    expect(text).toContain("/side 侧聊原话 M1");
    expect(text).not.toContain("留在主窗的 M2");
  });
});

it("tracks multi-model targets individually on partial ack and retains remaining unconfirmed target separately from M2", async () => {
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
  using _deliveryStatus = answerAbsentDeliveryStatus();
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
  const app1 = await render(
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
  try {
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(page.getByTestId("send-all-fail"));
    await vi.waitFor(() => expect(launchHold.calls.length).toBe(2));
    useComposerDraftStore.getState().setPrompt(draftId, "多模型新稿 M2");
    launchHold.releaseAll();

    await expect.element(page.getByText("Message may not have been sent")).toBeVisible();
    expect(page.getByRole("button", { name: "Restore prompt" }).query()).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    const allFailSaved = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
    expect(allFailSaved.state?.draftsByThreadKey?.[draftId]?.prompt).toBe("多模型新稿 M2");
    expect(allFailSaved.state?.pendingSendsByThreadKey?.[draftId]?.[0]?.pendingTargets).toHaveLength(2);

    const dismissBanner = page
      .getByRole("button", { name: /丢弃这条未确认消息|Discard unconfirmed message/ })
      .first();
    await userEvent.click(dismissBanner);
    await vi.waitFor(() => {
      window.dispatchEvent(new Event("pagehide"));
      const afterDismiss = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
      expect(afterDismiss.state?.pendingSendsByThreadKey).toBeUndefined();
      expect(afterDismiss.state?.draftsByThreadKey?.[draftId]?.prompt).toBe("多模型新稿 M2");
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
      const afterPartial = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
      expect(afterPartial.state?.draftsByThreadKey?.[draftId]?.prompt).toBe("部分成功后新稿 M3");
      const remainingTargets =
        afterPartial.state?.pendingSendsByThreadKey?.[draftId]?.[0]?.pendingTargets ?? [];
      expect(
        remainingTargets.map((item: { modelSelection: ModelSelection }) => item.modelSelection.model),
      ).toEqual(["claude-opus-4-6"]);
    });

    useComposerDraftStore.getState().clearComposerContent(draftId);
    const partialRecordId =
      useComposerDraftStore.getState().pendingSendsByThreadKey[draftId]?.[0]?.id ?? "";
    expect(partialRecordId).toBeTruthy();
    await userEvent.click(page.getByTestId(`pending-send-restore-${partialRecordId}`));

    await vi.waitFor(() => {
      window.dispatchEvent(new Event("pagehide"));
      const afterRestore = JSON.parse(localStorage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
      expect(afterRestore.state?.draftsByThreadKey?.[draftId]?.prompt).toBe("多模型部分成功 M1");
      expect(afterRestore.state?.draftsByThreadKey?.[draftId]?.fanoutModelSelections).toEqual([
        { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" },
      ]);
    });
  } finally {
    await app1[Symbol.asyncDispose]();
  }

  appAtomRegistry.set(draftFanoutSelectionsAtom(routeKey), null);
  const router2 = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router2.load();
  await using _app2 = await render(<AppRoot router={router2} />, { router: false });
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(draftFanoutSelectionsAtom(routeKey))).toEqual([
      { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" },
    ]),
  );
});

it("verifies multi-model targets strictly by messageId without cancelling sibling projection probes", async () => {
  const threadConfirmedFirst = threadWithHistory("multi-proj-1", 1);
  const threadConfirmedSecond = threadWithHistory("multi-proj-2", 1);
  const threadWrongMessage = threadWithHistory("multi-proj-3", 1);
  using _environment = installFakeEnvironment(
    [threadConfirmedFirst, threadConfirmedSecond, threadWrongMessage],
    {
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const msgFirst = MessageId.make("msg-proj-first");
  const msgSecond = MessageId.make("msg-proj-second");
  const msgOffShell = MessageId.make("msg-proj-off-shell");
  const msgMissing = MessageId.make("msg-proj-missing");
  const offShellThreadId = ThreadId.make("thread-not-in-shell");
  let releaseSecondProbe: (() => void) | null = null;
  const secondProbeGate = new Promise<void>((resolve) => {
    releaseSecondProbe = resolve;
  });

  using _deliveryStatusRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
    (input: { readonly threadId: ThreadId; readonly messageId: MessageId }) => {
      if (input.threadId === threadConfirmedFirst.id && input.messageId === msgFirst) {
        return Effect.succeed({ status: "confirmed" });
      }
      if (input.threadId === threadConfirmedSecond.id && input.messageId === msgSecond) {
        return Effect.promise(() => secondProbeGate).pipe(Effect.as({ status: "confirmed" }));
      }
      if (input.threadId === offShellThreadId && input.messageId === msgOffShell) {
        return Effect.succeed({ status: "confirmed" });
      }
      return Effect.succeed({ status: "absent" });
    },
  );

  const draftId = DraftId.make("draft-proj-check");
  const reservedThreadId = ThreadId.make("thread-proj-check");
  const codexSel: ModelSelection = {
    instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
    model: "gpt-5.4",
  };
  const claudeSel: ModelSelection = {
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
    model: "claude-opus-4-6",
  };
  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {
      [draftId]: {
        threadId: reservedThreadId,
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        logicalProjectKey: `${ENVIRONMENT_ID}:${PROJECT_ID}`,
        createdAt: "2026-03-17T19:12:28.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
      },
    },
    logicalProjectDraftThreadKeyByLogicalProjectKey: {
      [`${ENVIRONMENT_ID}:${PROJECT_ID}`]: draftId,
    },
    pendingSendsByThreadKey: {
      [draftId]: [
        {
          id: "rec-proj-multi",
          kind: "multi",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          isLocalDraftThread: true,
          draft: { prompt: "并发严格确认测试", attachments: [] },
          pendingTargets: [
            {
              targetKey: "t-first",
              targetThreadId: threadConfirmedFirst.id,
              messageId: msgFirst,
              modelSelection: codexSel,
            },
            {
              targetKey: "t-second",
              targetThreadId: threadConfirmedSecond.id,
              messageId: msgSecond,
              modelSelection: claudeSel,
            },
            {
              targetKey: "t-off-shell",
              targetThreadId: offShellThreadId,
              messageId: msgOffShell,
              modelSelection: codexSel,
            },
            {
              targetKey: "t-missing",
              targetThreadId: threadWrongMessage.id,
              messageId: msgMissing,
              modelSelection: {
                instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
                model: "gpt-5.5",
              },
            },
          ],
          recovered: true,
        },
      ],
    },
  });

  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  appAtomRegistry.refresh(environmentShell.stateAtom(ENVIRONMENT_ID));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await expect.element(page.getByTestId("sidebar-draft-row").first()).toBeVisible();

  await vi.waitFor(() => {
    const remaining =
      useComposerDraftStore.getState().pendingSendsByThreadKey[draftId]?.[0]?.pendingTargets ?? [];
    expect(remaining.map((target) => target.targetKey)).toEqual(["t-second", "t-missing"]);
  });

  await expect.element(page.getByTestId("pending-send-restore-rec-proj-multi")).toBeDisabled();

  (releaseSecondProbe as (() => void) | null)?.();

  await vi.waitFor(() => {
    const remaining =
      useComposerDraftStore.getState().pendingSendsByThreadKey[draftId]?.[0]?.pendingTargets ?? [];
    expect(remaining.map((target) => target.targetKey)).toEqual(["t-missing"]);
  });

  await expect.element(page.getByTestId("pending-send-restore-rec-proj-multi")).toBeEnabled();
});

it("blocks restore while remote side-chat verification is pending or failed, allows retry check, and prunes once confirmed", async () => {
  const parentThread = threadWithHistory("side-verify-parent", 1);
  const existingSideThread = {
    ...threadWithHistory("side-verify-child", 1),
    sideChatOf: parentThread.id,
  };
  const parentKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, parentThread.id));
  using _environment = installFakeEnvironment([parentThread, existingSideThread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const sideMsgId = MessageId.make("msg-side-already-persisted");
  let probeAttempt = 0;
  let releaseFirstAttempt: (() => void) | null = null;
  const firstAttemptGate = new Promise<void>((resolve) => {
    releaseFirstAttempt = resolve;
  });

  let releaseEmptyTurnCheck: (() => void) | null = null;
  const emptyTurnCheckGate = new Promise<void>((resolve) => {
    releaseEmptyTurnCheck = resolve;
  });
  let checkEmptyTurn = false;
  using _deliveryStatusRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
    (input: { readonly threadId: ThreadId; readonly messageId: MessageId }) => {
      if (checkEmptyTurn && input.threadId === parentThread.id) {
        return Effect.promise(() => emptyTurnCheckGate).pipe(Effect.as({ status: "absent" }));
      }
      if (input.threadId !== existingSideThread.id || input.messageId !== sideMsgId) {
        return Effect.succeed({ status: "absent" });
      }
      probeAttempt += 1;
      if (probeAttempt === 1) {
        return Effect.promise(() => firstAttemptGate).pipe(
          Effect.andThen(Effect.fail(new TestSendRpcError({ message: "temporary rpc error" }))),
        );
      }
      return Effect.succeed({ status: "confirmed" });
    },
  );
  using _dispatchRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type === "message.dispatch") {
        return Effect.fail(new TestSendRpcError({ message: "network dropped mid-flight" }));
      }
      return Effect.succeed({ sequence: 99 });
    },
  );

  useComposerDraftStore.setState({
    pendingSendsByThreadKey: {
      [parentKey]: [
        {
          id: "rec-side-verify",
          kind: "side",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          targetThreadId: existingSideThread.id,
          messageId: sideMsgId,
          draft: { prompt: "/side 远端已落库的侧聊消息", attachments: [] },
          recovered: true,
        },
      ],
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parentThread.id}`] }),
  );
  appAtomRegistry.refresh(environmentShell.stateAtom(ENVIRONMENT_ID));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${parentThread.id}.`)).toBeVisible();

  await expect.element(page.getByTestId("pending-send-restore-rec-side-verify")).toBeDisabled();

  (releaseFirstAttempt as (() => void) | null)?.();

  const retryButton = page.getByTestId("pending-send-recheck-rec-side-verify");
  await expect.element(retryButton).toBeVisible();
  expect(page.getByTestId("pending-send-restore-rec-side-verify").query()).toBeNull();

  await userEvent.click(retryButton);
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().pendingSendsByThreadKey[parentKey]).toBeUndefined();
  });

  checkEmptyTurn = true;
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("空框未知失败消息{Enter}");
  await vi.waitFor(() => {
    const records = useComposerDraftStore.getState().pendingSendsByThreadKey[parentKey] ?? [];
    expect(records).toHaveLength(1);
    expect(records[0]?.recovered).toBe(true);
    expect(records[0]?.verifiedAbsent).toBeUndefined();
  });
  expect((editor.element().textContent ?? "").trim()).toBe("");
  const uncertainRecordId =
    useComposerDraftStore.getState().pendingSendsByThreadKey[parentKey]?.[0]?.id ?? "";
  await expect.element(page.getByTestId(`pending-send-restore-${uncertainRecordId}`)).toBeDisabled();
  (releaseEmptyTurnCheck as (() => void) | null)?.();
  await expect.element(page.getByTestId(`pending-send-restore-${uncertainRecordId}`)).toBeEnabled();
});

it("restores a migrated multi-model pending send from a server thread into an independent new draft instead of single-model B", async () => {
  const serverThreadB = threadWithHistory("server-thread-b", 1);
  const serverKeyB = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, serverThreadB.id));
  using _environment = installFakeEnvironment([serverThreadB], {
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
  });
  using _deliveryStatus = answerAbsentDeliveryStatus();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const claudeTarget: ModelSelection = {
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
    model: "claude-opus-4-6",
  };
  useComposerDraftStore.setState({
    pendingSendsByThreadKey: {
      [serverKeyB]: [
        {
          id: "rec-cross-env-missing-proj",
          kind: "multi",
          createdAt: "2026-03-17T19:12:27.000Z",
          environmentId: EnvironmentId.make("env-remote-a"),
          projectId: ProjectId.make("project-remote-a"),
          draft: { prompt: "跨环境不可用项目消息", attachments: [] },
          pendingTargets: [
            {
              targetKey: "t-remote-a",
              targetThreadId: ThreadId.make("thread-remote-a"),
              messageId: MessageId.make("msg-remote-a"),
              modelSelection: claudeTarget,
            },
          ],
          recovered: true,
          verifiedAbsent: true,
        },
        {
          id: "rec-migrated-multi-a",
          kind: "multi",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          draft: { prompt: "迁移后的多模型 A", attachments: [] },
          pendingTargets: [
            {
              targetKey: "t-claude-only",
              targetThreadId: ThreadId.make("thread-missing-claude"),
              messageId: MessageId.make("msg-missing-claude"),
              modelSelection: claudeTarget,
            },
          ],
          recovered: true,
        },
      ],
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${serverThreadB.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${serverThreadB.id}.`)).toBeVisible();

  await userEvent.click(page.getByTestId("pending-send-restore-rec-cross-env-missing-proj"));
  await expect
    .element(page.getByText(/Original environment or project unavailable|原环境或原项目当前不可用/))
    .toBeVisible();
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${serverThreadB.id}`);
  expect(
    useComposerDraftStore
      .getState()
      .pendingSendsByThreadKey[serverKeyB]?.some((r) => r.id === "rec-cross-env-missing-proj"),
  ).toBe(true);

  const restoreNewDraftButton = page.getByTestId("pending-send-restore-rec-migrated-multi-a");
  await expect.element(restoreNewDraftButton).toBeEnabled();
  await userEvent.click(restoreNewDraftButton);

  await vi.waitFor(() => {
    expect(router.state.location.pathname).toMatch(/^\/draft\//);
  });
  const newDraftId = router.state.location.pathname.replace(/^\/draft\//, "") as DraftId;
  const newDraft = useComposerDraftStore.getState().getComposerDraft(newDraftId);
  expect(newDraft?.prompt).toBe("迁移后的多模型 A");
  expect(newDraft?.fanoutModelSelections).toEqual([claudeTarget]);
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, serverThreadB.id)),
  ).toBeNull();
  expect(
    useComposerDraftStore
      .getState()
      .pendingSendsByThreadKey[serverKeyB]?.some((r) => r.id === "rec-migrated-multi-a"),
  ).toBe(false);
});

it("locks /side to the validated model selection captured at send time even if parent model changes during upload", async () => {
  const thread = threadWithHistory("side-lock-model", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    acceptCommands: true,
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  let releaseUpload: (() => void) | null = null;
  const uploadGate = new Promise<void>((resolve) => {
    releaseUpload = resolve;
  });
  let uploadStarted = false;
  using _mintUpload = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () => {
    uploadStarted = true;
    return Effect.promise(() => uploadGate).pipe(
      Effect.as({
        attachmentId: "upload-side-lock-1",
        relativeUrl: "/upload",
        expiresAt: 0,
      }),
    );
  });
  using _verifyUpload = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-side-lock-1", expiresAt: 0 }),
  );
  const xhrStatus = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const xhrSend = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  using _xhrCleanup = {
    [Symbol.dispose]: () => {
      xhrSend.mockRestore();
      xhrStatus.mockRestore();
    },
  };

  const initialModelSel: ModelSelection = {
    instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
    model: "gpt-5.5",
  };
  const switchedModelSel: ModelSelection = {
    instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
    model: "gpt-5.4",
  };
  useComposerDraftStore
    .getState()
    .setModelSelection(threadRef, initialModelSel, { explicit: true });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "lock.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "lock.png" })).toBeVisible();
  await userEvent.keyboard("/side 锁定点击时模型{Enter}");

  await vi.waitFor(() => expect(uploadStarted).toBe(true));

  useComposerDraftStore
    .getState()
    .setModelSelection(threadRef, switchedModelSel, { explicit: true });
  (releaseUpload as (() => void) | null)?.();

  const { dispatchedCommands } = await import("../../../test/fakeEnvironment");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "锁定点击时模型",
        modelSelection: expect.objectContaining({
          instanceId: initialModelSel.instanceId,
          model: initialModelSel.model,
        }),
      }),
    ),
  );
});

it("blocks silent model fallback on recovered draft when original instance was deleted until user confirms", async () => {
  const thread = threadWithHistory("guard-target-change", 1);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  using _environment = installFakeEnvironment([thread], {
    providers: [CODEX_PROVIDER],
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const dispatched: OrchestrationV2Command[] = [];
  using _deliveryStatus = answerAbsentDeliveryStatus();
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      dispatched.push(command);
      return Effect.succeed({ sequence: dispatched.length + 10 });
    },
  );

  useComposerDraftStore.setState({
    pendingSendsByThreadKey: {
      [threadKey]: [
        {
          id: "rec-deleted-instance",
          kind: "turn",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          targetThreadId: thread.id,
          messageId: MessageId.make("msg-deleted-inst"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex_removed"),
            model: "gpt-5.4",
          },
          draft: { prompt: "不能静默切模型发送", attachments: [] },
          recovered: true,
        },
      ],
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await userEvent.click(page.getByTestId("pending-send-restore-rec-deleted-instance"));
  const editor = page.getByTestId("composer-editor");
  await vi.waitFor(() =>
    expect(editor.element().textContent ?? "").toContain("不能静默切模型发送"),
  );

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await expect
    .element(
      page.getByText(/The selected agent was removed or is unavailable|当前所选智能体已移除或不可用/),
    )
    .toBeVisible();
  expect(dispatched.filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(0);

  useComposerDraftStore.getState().setModelSelection(
    scopeThreadRef(ENVIRONMENT_ID, thread.id),
    {
      instanceId: ProviderInstanceId.make(CODEX_PROVIDER.instanceId),
      model: "gpt-5.4",
    },
    { explicit: true },
  );
  expect(dispatched.filter((cmd) => cmd.type === "message.dispatch")).toHaveLength(0);

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(
      dispatched.some(
        (cmd) => cmd.type === "message.dispatch" && cmd.text === "不能静默切模型发送",
      ),
    ).toBe(true),
  );
});

it("re-polls pending delivery status until confirmed or absent", async () => {
  const thread = threadWithHistory("delivery-repoll-thread", 1);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const msgBecomeConfirmed = MessageId.make("msg-pending-to-confirmed");
  const msgBecomeAbsent = MessageId.make("msg-pending-to-absent");
  const callsByMessage = new Map<MessageId, number>();

  using _deliveryStatusRpc = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getMessageDeliveryStatus,
    (input: { readonly threadId: ThreadId; readonly messageId: MessageId }) => {
      const count = (callsByMessage.get(input.messageId) ?? 0) + 1;
      callsByMessage.set(input.messageId, count);
      if (count === 1) {
        return Effect.succeed({ status: "pending" });
      }
      if (input.messageId === msgBecomeConfirmed) {
        return Effect.succeed({ status: "confirmed" });
      }
      return Effect.succeed({ status: "absent" });
    },
  );

  useComposerDraftStore.setState({
    pendingSendsByThreadKey: {
      [threadKey]: [
        {
          id: "rec-pending-confirmed",
          kind: "turn",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          targetThreadId: thread.id,
          messageId: msgBecomeConfirmed,
          draft: { prompt: "稍后确认的消息", attachments: [] },
          recovered: true,
        },
        {
          id: "rec-pending-absent",
          kind: "turn",
          createdAt: "2026-03-17T19:12:29.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: PROJECT_ID,
          targetThreadId: thread.id,
          messageId: msgBecomeAbsent,
          draft: { prompt: "稍后确认缺失的消息", attachments: [] },
          recovered: true,
        },
      ],
    },
  });

  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await expect.element(page.getByTestId("pending-send-restore-rec-pending-confirmed")).toBeDisabled();
  await expect.element(page.getByTestId("pending-send-restore-rec-pending-absent")).toBeDisabled();

  await vi.waitFor(
    () => {
      const records = useComposerDraftStore.getState().pendingSendsByThreadKey[threadKey] ?? [];
      expect(records.map((record) => record.id)).toEqual(["rec-pending-absent"]);
    },
    { timeout: 3000 },
  );

  const restoreAbsent = page.getByTestId("pending-send-restore-rec-pending-absent");
  await expect.element(restoreAbsent, { timeout: 3000 }).toBeEnabled();
  expect(callsByMessage.get(msgBecomeConfirmed)).toBeGreaterThanOrEqual(2);
  expect(callsByMessage.get(msgBecomeAbsent)).toBeGreaterThanOrEqual(2);

  await userEvent.click(restoreAbsent);
  const editor = page.getByTestId("composer-editor");
  await vi.waitFor(() =>
    expect(editor.element().textContent ?? "").toContain("稍后确认缺失的消息"),
  );
});

it("guards targetContextMismatch separately for single-model turns and multi-model fanout drafts", async () => {
  const otherProjectId = ProjectId.make("project-other");
  const missingProjectId = ProjectId.make("project-missing");
  const draftId = DraftId.make("draft-context-mismatch");
  const reservedThreadId = ThreadId.make("thread-context-mismatch");
  using _environment = installFakeEnvironment([], {
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    extraProjects: [{ id: otherProjectId, title: "other-project" }],
  });
  using _deliveryStatus = answerAbsentDeliveryStatus();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

  const claudeTarget: ModelSelection = {
    instanceId: ProviderInstanceId.make(CLAUDE_PROVIDER.instanceId),
    model: "claude-opus-4-6",
  };

  useComposerDraftStore.setState({
    draftThreadsByThreadKey: {
      [draftId]: {
        threadId: reservedThreadId,
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        logicalProjectKey: `${ENVIRONMENT_ID}:${PROJECT_ID}`,
        createdAt: "2026-03-17T19:12:28.000Z",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        envMode: "local",
        startFromOrigin: false,
      },
    },
    logicalProjectDraftThreadKeyByLogicalProjectKey: {
      [`${ENVIRONMENT_ID}:${PROJECT_ID}`]: draftId,
    },
    pendingSendsByThreadKey: {
      [draftId]: [
        {
          id: "rec-single-mismatch",
          kind: "turn",
          createdAt: "2026-03-17T19:12:27.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: otherProjectId,
          targetThreadId: ThreadId.make("thread-other-project"),
          messageId: MessageId.make("msg-single-mismatch"),
          draft: { prompt: "跨项目单模型消息", attachments: [] },
          recovered: true,
          verifiedAbsent: true,
        },
        {
          id: "rec-multi-mismatch-unavailable",
          kind: "multi",
          createdAt: "2026-03-17T19:12:28.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: missingProjectId,
          draft: { prompt: "不可用项目多模型消息", attachments: [] },
          pendingTargets: [
            {
              targetKey: "t-missing-proj",
              targetThreadId: ThreadId.make("thread-missing-proj"),
              messageId: MessageId.make("msg-missing-proj"),
              modelSelection: claudeTarget,
            },
          ],
          recovered: true,
          verifiedAbsent: true,
        },
        {
          id: "rec-multi-mismatch-available",
          kind: "multi",
          createdAt: "2026-03-17T19:12:29.000Z",
          environmentId: ENVIRONMENT_ID,
          projectId: otherProjectId,
          draft: { prompt: "可用跨项目多模型消息", attachments: [] },
          pendingTargets: [
            {
              targetKey: "t-other-proj",
              targetThreadId: ThreadId.make("thread-other-proj"),
              messageId: MessageId.make("msg-other-proj"),
              modelSelection: claudeTarget,
            },
          ],
          recovered: true,
          verifiedAbsent: true,
        },
      ],
    },
  });

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  appAtomRegistry.refresh(environmentShell.stateAtom(ENVIRONMENT_ID));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await userEvent.click(page.getByTestId("pending-send-restore-rec-single-mismatch"));
  await expect
    .element(page.getByText(/Original environment or project changed|原环境或原项目已变更/))
    .toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "").toBe("");
  expect(
    useComposerDraftStore
      .getState()
      .pendingSendsByThreadKey[draftId]?.some((record) => record.id === "rec-single-mismatch"),
  ).toBe(true);

  await userEvent.click(page.getByTestId("pending-send-restore-rec-multi-mismatch-unavailable"));
  await expect
    .element(page.getByText(/Original environment or project unavailable|原环境或原项目当前不可用/))
    .toBeVisible();
  expect(router.state.location.pathname).toBe(`/draft/${draftId}`);
  expect(
    useComposerDraftStore
      .getState()
      .pendingSendsByThreadKey[draftId]?.some(
        (record) => record.id === "rec-multi-mismatch-unavailable",
      ),
  ).toBe(true);

  await userEvent.click(page.getByTestId("pending-send-restore-rec-multi-mismatch-available"));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toMatch(/^\/draft\//);
    expect(router.state.location.pathname).not.toBe(`/draft/${draftId}`);
  });
  const nextDraftId = router.state.location.pathname.replace(/^\/draft\//, "") as DraftId;
  const nextSession = useComposerDraftStore.getState().getDraftSession(nextDraftId);
  expect(nextSession?.projectId).toBe(otherProjectId);
  expect(nextSession?.runtimeMode).toBeNull();
  const nextDraft = useComposerDraftStore.getState().getComposerDraft(nextDraftId);
  expect(nextDraft?.prompt).toBe("可用跨项目多模型消息");
  expect(nextDraft?.fanoutModelSelections).toEqual([claudeTarget]);
});
