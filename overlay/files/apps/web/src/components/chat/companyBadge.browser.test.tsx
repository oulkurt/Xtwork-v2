import "~/index.css";
import {
  COMPANY_INVITATION,
  extractPastedCompanyInvitation,
  isCompanyInvitationText,
} from "@t3tools/shared/xtworkCompanyInvitation";
import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { DraftId, partializeComposerDraftStoreState, useComposerDraftStore } from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { previewAnnotationContextReference } from "../../lib/composerContextRecords";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  withdrawDisplacedCustomAnswerFromPrompt,
} from "../../pendingUserInput";
import {
  questionAttachmentDraftId,
  usePendingUserInputAnswers,
} from "../../questionAttachments";
import {
  PROMPT_STASH_STORAGE_KEY,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import {
  clearReplyQuote,
  setReplyQuote,
} from "../leader/leaderWorkCardsStore";
import { interceptWorkCardReplyQuoteSend } from "../leader/useLeaderComposerIntercept";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { ToastProvider } from "../ui/toast";
import { resetModelChannelsStoreForTests } from "../xtwork/modelChannelsStore";
import { XtworkOnboardingScreen } from "../onboarding/XtworkOnboardingScreen";
import { CompanyBadgeControl, XtworkCompanyBadge } from "./XtworkCompanyBadge";
import {
  COMPOSER_FLOAT_NOTICE_RESIZE_EVENT,
  ComposerFloatLane,
  ComposerFloatNotice,
  measureComposerFloatNoticeClearance,
} from "./ComposerFloatNotice";
import { XtworkLegacyContinuationBar } from "./XtworkLegacyContinuationBar";
import {
  companyChannel,
  companyModelGranted,
  extractCompanyInvitationFromPaste,
  firstCompanyModel,
  hasAssignedModel,
  hasCompanyAccess,
  isCompanyInvitation,
} from "./companyBadge";
import {
  findCompanyInvitationAnswerQuestionIds,
  isStandaloneCompanyInvitationForGuard,
  stripCompanyInvitationIgnoringContextReferences,
} from "./companyInvitationSanitizer";

it("recognizes one invitation line and leaves mixed text and file pastes alone", () => {
  const token = COMPANY_INVITATION;
  const data = new DataTransfer();
  for (const suffix of ["", "\n", "\r\n"]) {
    expect(isCompanyInvitation(token + suffix, data)).toBe(true);
    expect(isCompanyInvitationText(token + suffix)).toBe(true);
  }
  const partialWord = token.slice(0, Math.max(1, Math.floor(token.length / 2)));
  expect(isCompanyInvitationText(`普通正文里包含 ${partialWord} 局部词`)).toBe(false);
  expect(isCompanyInvitationText(`前缀 ${token} 后缀`)).toBe(false);
  for (const text of [" " + token, token + "\n\n", token + "\r", token + "\nnotes"]) {
    expect(isCompanyInvitation(text, data)).toBe(false);
  }
  data.items.add(new File(["notes"], "notes.txt"));
  expect(isCompanyInvitation(token, data)).toBe(false);
});

it("extracts canonical invitation constant from full pasted share copy while keeping strict hand-typed and mixed-file boundaries", () => {
  const token = COMPANY_INVITATION;
  const shareSamples = [
    token,
    `欢迎一起体验！复制整段粘贴即可：${token}（直接粘贴）`,
    `第一行说明\r\n   ${token}  \n重复一次：${token}\n结尾附注`,
    `「${token}」!`,
  ];
  for (const sample of shareSamples) {
    const dt = new DataTransfer();
    dt.setData("text/plain", sample);
    dt.setData("text/html", `<p>${sample}</p>`);
    expect(extractPastedCompanyInvitation(sample)).toBe(token);
    expect(extractCompanyInvitationFromPaste(sample, dt)).toBe(token);
  }

  expect(isCompanyInvitationText(`欢迎一起体验：${token}`)).toBe(false);
  expect(isCompanyInvitationText(`${token}\n${token}`)).toBe(false);

  const missingLast = token.slice(0, -1);
  const missingFirst = token.slice(1);
  const alteredMiddle = `${token.slice(0, 3)} ${token.slice(3)}`;
  for (const nonMatch of ["普通分享文案不含标记", missingLast, missingFirst, alteredMiddle, token.toLowerCase()]) {
    const dt = new DataTransfer();
    dt.setData("text/plain", nonMatch);
    dt.setData("text/html", `<div>${nonMatch}</div>`);
    expect(extractPastedCompanyInvitation(nonMatch)).toBeNull();
    expect(extractCompanyInvitationFromPaste(nonMatch, dt)).toBeNull();
  }

  const mixedDt = new DataTransfer();
  mixedDt.setData("text/plain", `分享文案 ${token}`);
  mixedDt.items.add(new File(["notes"], "notes.txt", { type: "text/plain" }));
  expect(extractCompanyInvitationFromPaste(`分享文案 ${token}`, mixedDt)).toBeNull();
});

it("only adopts an authorized company model when company access is eligible and draft stays empty", () => {
  const state: ModelChannelsStateView = {
    catalogVersion: "test",
    catalog: [],
    channels: [{
      id: "xiaotong-work-team", name: "Team", provider: "company-team", baseUrl: "",
      enabled: true, hasCredentials: true, isTeamChannel: true, mixEnabled: true,
      immutableFields: [], createdAt: 0, updatedAt: 0,
      models: [{ id: "a", name: "A", enabled: true }, { id: "b", name: "B", enabled: true }],
    }],
    companyAuth: {
      phase: "signed-in", revision: 3,
      member: { subject: "test", userId: 1, name: "Test", username: "test" },
    },
    companyAccess: { eligible: true, revision: 1 },
    oauthSessions: [],
    defaultModelSlug: "xiaotong-work-team/a",
    enabledModelCount: 2,
    zeroChannelState: false,
  };
  const { companyAccess: _omittedCompanyAccess, ...restState } = state;
  const stateWithoutAccess: ModelChannelsStateView = restState;
  expect(hasCompanyAccess(state)).toBe(true);
  expect(hasCompanyAccess({ ...state, companyAccess: { eligible: false, revision: 2 } })).toBe(false);
  expect(hasCompanyAccess(stateWithoutAccess)).toBe(false);
  expect(firstCompanyModel(state, true, true)).toBe(state.defaultModelSlug);
  expect(firstCompanyModel({ ...state, companyAccess: { eligible: false, revision: 2 } }, true, true)).toBeNull();
  expect(firstCompanyModel(stateWithoutAccess, true, true)).toBeNull();
  expect(companyChannel({ ...state, companyAccess: { eligible: false, revision: 2 } })).toBeUndefined();
  expect(companyModelGranted({ ...state, companyAccess: { eligible: false, revision: 2 } }, "xiaotong-work-team/a")).toBe(false);
  expect(firstCompanyModel(state, true, false)).toBeNull();
  expect(firstCompanyModel(state, false, true)).toBeNull();
  expect(firstCompanyModel({ ...state, channels: [] }, true, true)).toBeNull();
  expect(firstCompanyModel({ ...state, companyAuth: { revision: 4, phase: "signed-out" } }, true, true)).toBeNull();
  expect(companyModelGranted(state, "xiaotong-work-team/mix")).toBe(true);
  expect(companyModelGranted(state, "personal/mix")).toBe(false);
  expect(companyModelGranted(state, "xiaotong-work-team/c")).toBe(false);
  expect(hasAssignedModel({ instanceId: "xtworkPi", model: "personal/mix" })).toBe(true);
  expect(hasAssignedModel({ instanceId: "personal", model: "default" })).toBe(true);
});

it("never persists a standalone company invitation in composer drafts", () => {
  const draftId = DraftId.make("draft-invitation-persist-check");
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, COMPANY_INVITATION);
  const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(JSON.stringify(persisted)).not.toContain(COMPANY_INVITATION);
  expect(persisted.draftsByThreadKey[draftId]).toBeUndefined();

  const file = new File(["keep"], "keep.txt", { type: "text/plain" });
  store.addFiles(draftId, [
    {
      type: "file",
      id: "file-keep-1",
      name: "keep.txt",
      mimeType: "text/plain",
      sizeBytes: file.size,
      file,
    },
  ]);
  const persistedWithFile = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(JSON.stringify(persistedWithFile)).not.toContain(COMPANY_INVITATION);
  expect(persistedWithFile.draftsByThreadKey[draftId]?.prompt).toBe("");
  expect(persistedWithFile.draftsByThreadKey[draftId]?.files).toHaveLength(1);
  store.clearComposerContent(draftId);
});

it("never persists a standalone company invitation in prompt stash or restored storage", () => {
  const stash = usePromptStashStore.getState();
  const initialCount = stash.entries.length;
  const blocked = stash.stashEntry({
    id: "stash-invite-only",
    prompt: COMPANY_INVITATION,
    createdAt: new Date().toISOString(),
    attachments: [],
    droppedImageNames: [],
    unreadableImageNames: [],
    pendingImageCount: 0,
  });
  expect(blocked.written).toBe(false);
  expect(usePromptStashStore.getState().entries).toHaveLength(initialCount);
  expect(window.localStorage.getItem(PROMPT_STASH_STORAGE_KEY) ?? "").not.toContain(
    COMPANY_INVITATION,
  );

  writePromptStashStorageForTest(
    JSON.stringify({
      version: 2,
      state: {
        entries: [
          {
            id: "tampered-invite",
            prompt: `${COMPANY_INVITATION}\n`,
            createdAt: "2026-01-01T00:00:00.000Z",
            attachments: [],
            droppedImageNames: [],
            unreadableImageNames: [],
            pendingImageCount: 0,
          },
          {
            id: "normal-stash",
            prompt: "keep normal prompt",
            createdAt: "2026-01-01T00:00:01.000Z",
            attachments: [],
            droppedImageNames: [],
            unreadableImageNames: [],
            pendingImageCount: 0,
          },
        ],
      },
    }),
  );
  const restored = usePromptStashStore.getState().entries;
  expect(restored.map((entry) => entry.id)).toEqual(["normal-stash"]);
  expect(JSON.stringify(restored)).not.toContain(COMPANY_INVITATION);
  usePromptStashStore.getState().takeEntry("normal-stash");
});

it("strips standalone invitation before and alongside system preview-annotation references while preserving partial-word prose", () => {
  const annotation = {
    id: "ann-guard-1",
    pageUrl: "http://localhost:3000",
    pageTitle: "Preview",
    comment: "Adjust padding",
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const refToken = formatInlineContextReference(previewAnnotationContextReference(annotation));
  const stripped = stripCompanyInvitationIgnoringContextReferences(`${COMPANY_INVITATION} ${refToken} `);
  expect(stripped.matched).toBe(true);
  expect(stripped.cleaned).toBe(refToken);
  expect(stripped.cleaned).not.toContain(COMPANY_INVITATION);

  const partialWord = COMPANY_INVITATION.slice(0, Math.max(1, Math.floor(COMPANY_INVITATION.length / 2)));
  const proseWithRef = `普通正文包含 ${partialWord} 局部词 ${refToken}`;
  const kept = stripCompanyInvitationIgnoringContextReferences(proseWithRef);
  expect(kept.matched).toBe(false);
  expect(kept.cleaned).toBe(proseWithRef);

  const draftId = DraftId.make("draft-annotation-invitation-check");
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, COMPANY_INVITATION);
  store.addPreviewAnnotation(draftId, annotation);
  const livePrompt = useComposerDraftStore.getState().getComposerDraft(draftId)?.prompt ?? "";
  expect(livePrompt).not.toContain(COMPANY_INVITATION);
  expect(livePrompt).toContain(refToken);
  const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(JSON.stringify(persisted)).not.toContain(COMPANY_INVITATION);
  store.clearComposerContent(draftId);
});

it("blocks whitespace-padded invitations across guards, persistence, multi-question answers, and reply-quote", async () => {
  const padded = `  ${COMPANY_INVITATION}  `;
  const multilinePadded = `\n${COMPANY_INVITATION}\t`;
  const partialWord = COMPANY_INVITATION.slice(0, Math.max(1, Math.floor(COMPANY_INVITATION.length / 2)));

  expect(isCompanyInvitationText(padded)).toBe(false);
  expect(isStandaloneCompanyInvitationForGuard(padded)).toBe(true);
  expect(isStandaloneCompanyInvitationForGuard(multilinePadded)).toBe(true);
  expect(stripCompanyInvitationIgnoringContextReferences(padded)).toEqual({
    matched: true,
    cleaned: "",
  });
  expect(stripCompanyInvitationIgnoringContextReferences(multilinePadded)).toEqual({
    matched: true,
    cleaned: "",
  });

  const draftId = DraftId.make("draft-padded-invitation-check");
  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, padded);
  const persisted = partializeComposerDraftStoreState(useComposerDraftStore.getState());
  expect(JSON.stringify(persisted)).not.toContain(COMPANY_INVITATION);
  store.clearComposerContent(draftId);

  expect(
    findCompanyInvitationAnswerQuestionIds(
      { q1: padded, q2: `普通回答含 ${partialWord}` },
      { q1: { customAnswer: padded }, q2: { customAnswer: `普通回答含 ${partialWord}` } },
    ),
  ).toEqual(["q1"]);
  expect(
    findCompanyInvitationAnswerQuestionIds(
      { q1: "Option A", q2: `普通回答含 ${partialWord}` },
      { q1: { customAnswer: "" }, q2: { customAnswer: `普通回答含 ${partialWord}` } },
    ),
  ).toEqual([]);

  const envId = EnvironmentId.make("env-reply-quote-guard");
  const threadId = ThreadId.make("thread-reply-quote-guard");
  const prevDesktopBridge = window.desktopBridge;
  window.desktopBridge = {} as NonNullable<Window["desktopBridge"]>;
  setReplyQuote({
    environmentId: envId,
    originThreadId: threadId,
    taskId: "task-guard-1",
    threadId: "work-thread-guard-1",
    title: "Work Task",
    assigneeName: "小瞳",
  });
  try {
    const intercepted = await interceptWorkCardReplyQuoteSend({
      prompt: padded,
      activeThreadId: threadId,
      environmentId: envId,
      primaryEnvironmentId: envId,
      hasAttachments: false,
      isServerThread: true,
      isEn: false,
    });
    expect(intercepted).toEqual({ handled: true, clearComposer: true });
  } finally {
    clearReplyQuote(envId, threadId);
    if (prevDesktopBridge === undefined) {
      delete window.desktopBridge;
    } else {
      window.desktopBridge = prevDesktopBridge;
    }
  }
});

it("sanitizes displaced custom answers and stop/timeout returns in both directions while keeping attachments and withdraw", () => {
  const padded = `  ${COMPANY_INVITATION}  `;
  const partialWord = COMPANY_INVITATION.slice(0, Math.max(1, Math.floor(COMPANY_INVITATION.length / 2)));

  expect(carryDisplacedCustomAnswerIntoPrompt("已有草稿", padded)).toBe("已有草稿");
  expect(carryDisplacedCustomAnswerIntoPrompt(padded, "正常回答")).toBe("正常回答");
  expect(carryDisplacedCustomAnswerIntoPrompt(padded, padded)).toBe("");

  const combined = carryDisplacedCustomAnswerIntoPrompt("已有草稿", `包含 ${partialWord} 的正常回答`);
  expect(combined).toBe(`已有草稿\n\n包含 ${partialWord} 的正常回答`);
  expect(withdrawDisplacedCustomAnswerFromPrompt(combined, `包含 ${partialWord} 的正常回答`)).toBe(
    "已有草稿",
  );

  const envId = EnvironmentId.make("env-stop-return-guard");
  const threadId = ThreadId.make("thread-stop-return-guard");
  const store = useComposerDraftStore.getState();

  const reqNormalDraft = RuntimeRequestId.make("req-normal-draft-inv-answer");
  store.setPrompt({ environmentId: envId, threadId }, "原有草稿");
  const qNormal = questionAttachmentDraftId(envId, threadId, reqNormalDraft, "q1");
  store.addFiles(qNormal, [
    {
      type: "file",
      id: "att-keep-1",
      name: "keep.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["keep"], "keep.txt", { type: "text/plain" }),
    },
  ]);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(envId, threadId, reqNormalDraft)]: {
      q1: { customAnswer: padded },
    },
  });
  makeThreadRequestsResolvedAnnouncer(envId, threadId)([
    { id: reqNormalDraft, status: "cancelled" },
  ]);
  const draftAfterCancel = useComposerDraftStore
    .getState()
    .getComposerDraft({ environmentId: envId, threadId });
  expect(draftAfterCancel?.prompt).toBe("原有草稿");
  expect(draftAfterCancel?.prompt).not.toContain(COMPANY_INVITATION);
  expect(draftAfterCancel?.files.map((file) => file.name)).toEqual(["keep.txt"]);
  store.clearComposerContent({ environmentId: envId, threadId });

  const reqReverse = RuntimeRequestId.make("req-inv-draft-normal-answer");
  store.setPrompt({ environmentId: envId, threadId }, padded);
  const qReverse = questionAttachmentDraftId(envId, threadId, reqReverse, "q1");
  store.addFiles(qReverse, [
    {
      type: "file",
      id: "att-keep-2",
      name: "report.txt",
      mimeType: "text/plain",
      sizeBytes: 6,
      file: new File(["report"], "report.txt", { type: "text/plain" }),
    },
  ]);
  usePendingUserInputAnswers.setState({
    [userInputDraftKey(envId, threadId, reqReverse)]: {
      q1: { customAnswer: "正常补充回答" },
    },
  });
  makeThreadRequestsResolvedAnnouncer(envId, threadId)([
    { id: reqReverse, status: "expired" },
  ]);
  const draftAfterExpire = useComposerDraftStore
    .getState()
    .getComposerDraft({ environmentId: envId, threadId });
  expect(draftAfterExpire?.prompt).toBe("正常补充回答");
  expect(draftAfterExpire?.prompt).not.toContain(COMPANY_INVITATION);
  expect(draftAfterExpire?.files.map((file) => file.name)).toEqual(["report.txt"]);
  store.clearComposerContent({ environmentId: envId, threadId });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetModelChannelsStoreForTests();
});

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function makeBadgeState(overrides?: Partial<ModelChannelsStateView>): ModelChannelsStateView {
  return {
    catalogVersion: "test",
    catalog: [],
    channels: [],
    companyAccess: { eligible: true, revision: 1 },
    companyAuth: { phase: "signed-out", revision: 1 },
    oauthSessions: [],
    defaultModelSlug: null,
    enabledModelCount: 0,
    zeroChannelState: true,
    ...overrides,
  };
}

function stubBadgeBridge() {
  vi.stubGlobal("desktopBridge", {
    xtwork: true,
    getLocalEnvironmentEnabled: () => true,
    getLocalEnvironmentBootstraps: () => [],
    getLocalEnvironmentBearerToken: async () => "test-desktop-bearer",
    openExternal: vi.fn(async () => true),
  });
}

function pointer(
  el: Element,
  type: "pointerdown" | "pointermove" | "pointerup" | "pointercancel",
  x: number,
  y: number,
  pointerId: number,
) {
  el.dispatchEvent(
    new PointerEvent(type, {
      pointerId,
      isPrimary: true,
      button: 0,
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
    }),
  );
}

it("drops welcome badge by card or strap once, cancels safely after >100ms on Esc/blur/resize inside real dialog, and keeps click/keyboard/sync paths", async () => {
  await page.viewport(1280, 900);
  stubBadgeBridge();

  let eligible = false;
  let state = makeBadgeState({ companyAccess: { eligible: false, revision: 0 } });
  let loginCalls = 0;
  let syncCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) return jsonResponse(state);
      if (url.endsWith("/api/xtwork/channels/company/claim") && init?.method === "POST") {
        eligible = true;
        state = makeBadgeState({ companyAccess: { eligible: true, revision: 1 } });
        return jsonResponse({ accepted: true, companyAccess: { eligible: true, revision: 1 }, state });
      }
      if (url.endsWith("/api/xtwork/channels/company/login") && init?.method === "POST") {
        loginCalls += 1;
        state = makeBadgeState({
          companyAuth: { phase: "waiting", revision: loginCalls + 1, authUrl: "https://example.invalid/wecom" },
        });
        return jsonResponse({ state: state.companyAuth, authUrl: "https://example.invalid/wecom" });
      }
      if (url.endsWith("/api/xtwork/channels/company/cancel") && init?.method === "POST") {
        state = makeBadgeState({ companyAuth: { phase: "signed-out", revision: 10 + loginCalls } });
        return jsonResponse({ companyAuth: state.companyAuth });
      }
      if (url.endsWith("/api/xtwork/channels/company/sync") && init?.method === "POST") {
        syncCalls += 1;
        return jsonResponse({ ok: true, state, models: [] });
      }
      return jsonResponse({});
    }),
  );

  await using _screen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={DraftId.make("welcome-badge-minimal")}
        chiefDraft={{ name: "小瞳", avatar: "", role: "", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => {}}
        onOpenLegacyImport={() => {}}
        onSendDraft={() => {}}
        onPrimaryAction={() => {}}
      />
    </ToastProvider>,
    { router: "/" },
  );

  const input = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  const dt = new DataTransfer();
  dt.setData("text/plain", COMPANY_INVITATION);
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));

  await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();

  const card = document.querySelector<HTMLButtonElement>('[data-testid="onboarding-connect-dialog"] .xt-badge-card')!;
  const btn = page.getByRole("button", { name: "用企业微信验证" }).element() as HTMLButtonElement;
  await expect.poll(() => btn.hasAttribute("data-badge-drop-target")).toBe(true);
  const dragOverBtn = async (id: number, onStrap = false) => {
    const startEl = onStrap ? card.querySelector<SVGElement>("[data-strap]")! : card;
    const sRect = startEl.getBoundingClientRect();
    const bRect = btn.getBoundingClientRect();
    pointer(startEl, "pointerdown", sRect.left + sRect.width / 2, sRect.top + sRect.height / 2, id);
    pointer(card, "pointermove", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, id);
    await expect.poll(() => btn.hasAttribute("data-badge-sensing")).toBe(true);
    return { sRect, bRect };
  };

  for (const [id, waitMs, cancel] of [
    [1, 500, () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))],
    [2, 120, () => window.dispatchEvent(new Event("blur"))],
    [3, 120, () => window.dispatchEvent(new Event("resize"))],
    [4, 120, () => pointer(card, "pointercancel", 0, 0, 4)],
  ] as const) {
    const { sRect } = await dragOverBtn(id);
    cancel();
    expect(btn.hasAttribute("data-badge-sensing")).toBe(false);
    await new Promise((r) => setTimeout(r, waitMs));
    pointer(card, "pointerup", sRect.left + sRect.width / 2, sRect.top + sRect.height / 2, id);
    card.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
    expect(loginCalls).toBe(0);
    await expect.element(page.getByTestId("onboarding-connect-dialog")).toBeVisible();
  }

  const { bRect: outRect } = await dragOverBtn(5);
  const outX = outRect.left - card.offsetWidth / 2 - 20;
  const outY = outRect.top + outRect.height / 2;
  pointer(card, "pointermove", outX, outY, 5);
  expect(btn.hasAttribute("data-badge-sensing")).toBe(false);
  expect(btn.querySelector(".xt-badge-drop-label")?.textContent).toBe("用企业微信验证");
  pointer(card, "pointerup", outX, outY, 5);
  expect(loginCalls).toBe(0);

  const { bRect: jumpOutRect } = await dragOverBtn(8);
  pointer(card, "pointerup", jumpOutRect.right + 160, jumpOutRect.bottom + 140, 8);
  expect(loginCalls).toBe(0);

  const { bRect } = await dragOverBtn(6);
  pointer(card, "pointerup", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 6);
  pointer(card, "pointerup", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 6);
  card.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("button", { name: "取消验证" })).toBeVisible();
  expect(loginCalls).toBe(1);

  await page.getByRole("button", { name: "取消验证" }).click();
  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();

  const { bRect: strapDropRect } = await dragOverBtn(7, true);
  pointer(card, "pointerup", strapDropRect.left + strapDropRect.width / 2, strapDropRect.top + strapDropRect.height / 2, 7);
  await expect.element(page.getByRole("button", { name: "取消验证" })).toBeVisible();
  expect(loginCalls).toBe(2);

  await page.getByRole("button", { name: "取消验证" }).click();
  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();
  card.focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("button", { name: "取消验证" })).toBeVisible();
  expect(loginCalls).toBe(3);
  expect(eligible).toBe(true);
  expect(syncCalls).toBe(0);
});

it("blocks drop on async state change or signed-in badge and keeps main chat badge targeting composer picker only", async () => {
  await page.viewport(1280, 900);
  stubBadgeBridge();

  let state = makeBadgeState();
  let loginCalls = 0;
  let syncCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) return jsonResponse(state);
      if (url.endsWith("/api/xtwork/channels/company/login") && init?.method === "POST") {
        loginCalls += 1;
        return jsonResponse({
          state: { phase: "waiting", revision: 9, authUrl: "https://example.invalid/wecom" },
          authUrl: "https://example.invalid/wecom",
        });
      }
      if (url.endsWith("/api/xtwork/channels/company/sync") && init?.method === "POST") {
        syncCalls += 1;
        return jsonResponse({ ok: true, state, models: [] });
      }
      return jsonResponse({});
    }),
  );

  const standalone = await render(
    <ToastProvider>
      <XtworkCompanyBadge standalone catalog={[]} onClose={() => {}} />
    </ToastProvider>,
    { router: "/" },
  );
  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();
  const card = document.querySelector<HTMLButtonElement>(".xt-badge-card")!;
  const btn = page.getByRole("button", { name: "用企业微信验证" }).element() as HTMLButtonElement;
  const cRect = card.getBoundingClientRect();
  const bRect = btn.getBoundingClientRect();

  pointer(card, "pointerdown", cRect.left + cRect.width / 2, cRect.top + cRect.height / 2, 10);
  pointer(card, "pointermove", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 10);
  await expect.poll(() => btn.hasAttribute("data-badge-sensing")).toBe(true);

  state = makeBadgeState({
    companyAuth: {
      phase: "signed-in",
      revision: 3,
      member: { subject: "u1", userId: 1, name: "Test", username: "test" },
    },
  });
  await standalone.rerender(
    <ToastProvider>
      <XtworkCompanyBadge standalone catalog={[{ slug: "a" }] as never} onClose={() => {}} />
    </ToastProvider>,
  );
  await expect.element(page.getByRole("button", { name: "重新同步" })).toBeVisible();
  expect(btn.hasAttribute("data-badge-sensing")).toBe(false);
  pointer(card, "pointerup", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 10);
  expect(loginCalls).toBe(0);
  await page.getByRole("button", { name: "重新同步" }).click();
  await expect.poll(() => syncCalls).toBe(1);
  await standalone.unmount();

  state = makeBadgeState();
  await using _chat = await render(
    <ToastProvider>
      <form style={{ padding: 40, display: "flex", flexDirection: "column", gap: 60 }}>
        <XtworkCompanyBadge catalog={[]} threadId="chat-target" modelName="GPT-5" canSelect={false} onClose={() => {}} />
        <button type="button" data-chat-provider-model-picker="" style={{ width: 160, height: 36 }}>
          GPT-5
        </button>
      </form>
    </ToastProvider>,
    { router: "/" },
  );

  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();
  const chatCard = document.querySelector<HTMLButtonElement>(".xt-badge-card")!;
  const ownBtn = page.getByRole("button", { name: "用企业微信验证" }).element() as HTMLButtonElement;
  const picker = document.querySelector<HTMLButtonElement>("[data-chat-provider-model-picker]")!;
  const chatCardRect = chatCard.getBoundingClientRect();
  const ownBtnRect = ownBtn.getBoundingClientRect();
  pointer(chatCard, "pointerdown", chatCardRect.left + chatCardRect.width / 2, chatCardRect.top + chatCardRect.height / 2, 20);
  pointer(chatCard, "pointermove", ownBtnRect.left + ownBtnRect.width / 2, ownBtnRect.top + ownBtnRect.height / 2, 20);
  expect(ownBtn.hasAttribute("data-badge-sensing")).toBe(false);
  pointer(chatCard, "pointerup", ownBtnRect.left + ownBtnRect.width / 2, ownBtnRect.top + ownBtnRect.height / 2, 20);
  expect(loginCalls).toBe(0);

  const pickerRect = picker.getBoundingClientRect();
  pointer(chatCard, "pointerdown", chatCardRect.left + chatCardRect.width / 2, chatCardRect.top + chatCardRect.height / 2, 21);
  pointer(chatCard, "pointermove", pickerRect.left + pickerRect.width / 2, pickerRect.top + pickerRect.height / 2, 21);
  await expect.poll(() => picker.hasAttribute("data-badge-sensing")).toBe(true);
  expect(ownBtn.hasAttribute("data-badge-sensing")).toBe(false);
  pointer(chatCard, "pointerup", pickerRect.left + pickerRect.width / 2, pickerRect.top + pickerRect.height / 2, 21);
  await expect.poll(() => loginCalls).toBe(1);
});

it("suppresses click after Escape under 4px movement, keeps clear snapped gaps across narrow and short viewports, and zeroes drop button transition under reduced motion", async () => {
  stubBadgeBridge();
  const state = makeBadgeState();
  let loginCalls = 0;

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) return jsonResponse(state);
      if (url.endsWith("/api/xtwork/channels/company/claim") && init?.method === "POST") {
        return jsonResponse({ accepted: true, companyAccess: state.companyAccess, state });
      }
      if (url.endsWith("/api/xtwork/channels/company/login") && init?.method === "POST") {
        loginCalls += 1;
        return jsonResponse({
          state: { phase: "waiting", revision: loginCalls + 1, authUrl: "https://example.invalid/wecom" },
          authUrl: "https://example.invalid/wecom",
        });
      }
      if (url.endsWith("/api/xtwork/channels/company/cancel") && init?.method === "POST") {
        return jsonResponse({ companyAuth: { phase: "signed-out", revision: 10 + loginCalls } });
      }
      return jsonResponse({});
    }),
  );

  await page.viewport(1280, 900);
  await using _screen = await render(
    <ToastProvider>
      <XtworkOnboardingScreen
        mode="initial"
        draftId={DraftId.make("welcome-badge-geometry-and-esc")}
        chiefDraft={{ name: "小瞳", avatar: "", role: "", defaultProjectId: "" }}
        submitting={false}
        onOpenCustomize={() => {}}
        onOpenLegacyImport={() => {}}
        onSendDraft={() => {}}
        onPrimaryAction={() => {}}
      />
    </ToastProvider>,
    { router: "/" },
  );

  const input = page.getByTestId("onboarding-composer-input").element() as HTMLTextAreaElement;
  const dt = new DataTransfer();
  dt.setData("text/plain", COMPANY_INVITATION);
  input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("button", { name: "用企业微信验证" })).toBeVisible();

  const card = document.querySelector<HTMLButtonElement>('[data-testid="onboarding-connect-dialog"] .xt-badge-card')!;
  await expect
    .poll(
      () =>
        document.querySelector<HTMLButtonElement>(
          '[data-testid="onboarding-connect-dialog"] [data-badge-drop-target]',
        ) !== null,
    )
    .toBe(true);
  const btn = document.querySelector<HTMLButtonElement>('[data-testid="onboarding-connect-dialog"] [data-badge-drop-target]')!;

  const r0 = card.getBoundingClientRect();
  pointer(card, "pointerdown", r0.left + r0.width / 2, r0.top + r0.height / 2, 30);
  pointer(card, "pointermove", r0.left + r0.width / 2 + 2, r0.top + r0.height / 2 + 1, 30);
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  pointer(card, "pointerup", r0.left + r0.width / 2 + 2, r0.top + r0.height / 2 + 1, 30);
  card.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
  expect(loginCalls).toBe(0);

  for (const [w, h] of [
    [320, 610],
    [390, 760],
    [520, 358],
    [1280, 900],
  ] as const) {
    await page.viewport(w, h);
    await new Promise((r) => setTimeout(r, 80));
    const tray = document.querySelector<HTMLElement>('[data-testid="onboarding-connect-dialog"] .xt-badge-tray')!;
    const copy = document.querySelector<HTMLElement>('[data-testid="onboarding-connect-dialog"] .xt-badge-copy')!;
    const footer = document.querySelector<HTMLElement>('[data-testid="onboarding-connect-dialog"] [data-slot="dialog-footer"]')!;
    const scrollVp = document.querySelector<HTMLElement>('[data-testid="onboarding-connect-dialog"] [data-slot="scroll-area-viewport"]')!;
    const cRest = card.getBoundingClientRect();
    const bRect = btn.getBoundingClientRect();
    pointer(card, "pointerdown", cRest.left + cRest.width / 2, cRest.top + cRest.height / 2, 40);
    pointer(card, "pointermove", bRect.left + bRect.width / 2, bRect.top + bRect.height / 2, 40);
    await expect.poll(() => btn.hasAttribute("data-badge-sensing")).toBe(true);
    await new Promise((r) => setTimeout(r, 260));
    const cSnap = card.getBoundingClientRect();
    const tRect = tray.getBoundingClientRect();
    const cpRect = copy.getBoundingClientRect();
    const fRect = footer.getBoundingClientRect();
    const svRect = scrollVp.getBoundingClientRect();
    expect(bRect.left - cSnap.right).toBeGreaterThanOrEqual(10);
    expect(cpRect.left - cSnap.right).toBeGreaterThanOrEqual(10);
    expect(cSnap.bottom).toBeLessThanOrEqual(tRect.bottom + 1);
    expect(cSnap.bottom).toBeLessThanOrEqual(fRect.top - 8);
    if (getComputedStyle(scrollVp).overflowY !== "visible") {
      expect(cSnap.bottom).toBeLessThanOrEqual(svRect.bottom - 10);
    }
    pointer(card, "pointercancel", 0, 0, 40);
    await new Promise((r) => setTimeout(r, 80));
  }

  const dropBtnReducedRules = Array.from(document.styleSheets)
    .flatMap((sheet) => {
      try {
        return Array.from(sheet.cssRules);
      } catch {
        return [];
      }
    })
    .filter(
      (rule): rule is CSSMediaRule =>
        rule instanceof CSSMediaRule && rule.conditionText.includes("prefers-reduced-motion"),
    )
    .flatMap((mediaRule) => Array.from(mediaRule.cssRules))
    .filter(
      (rule): rule is CSSStyleRule =>
        rule instanceof CSSStyleRule &&
        rule.selectorText.includes(".xt-badge-actions button.xt-badge-drop-btn"),
    );
  expect(dropBtnReducedRules.length).toBeGreaterThan(0);
  expect(dropBtnReducedRules.some((rule) => rule.style.transition === "none" || rule.style.transitionDuration === "0s")).toBe(true);

  await page.viewport(1280, 900);
  const cAfter = card.getBoundingClientRect();
  pointer(card, "pointerdown", cAfter.left + cAfter.width / 2, cAfter.top + cAfter.height / 2, 50);
  pointer(card, "pointerup", cAfter.left + cAfter.width / 2, cAfter.top + cAfter.height / 2, 50);
  card.dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true, cancelable: true }));
  await expect.poll(() => loginCalls).toBe(1);
});

it("floats signed-in badge and legacy notice above composer without shifting messages, handles outside click/Esc/focus return, and fits narrow viewports", async () => {
  await page.viewport(1280, 820);
  stubBadgeBridge();

  const signedInState = makeBadgeState({
    channels: [
      {
        id: "xiaotong-work-team",
        name: "Team",
        provider: "company-team",
        baseUrl: "",
        enabled: true,
        hasCredentials: true,
        isTeamChannel: true,
        mixEnabled: true,
        immutableFields: [],
        createdAt: 0,
        updatedAt: 0,
        models: [{ id: "mix", name: "Mix", enabled: true }],
      },
    ],
    companyAuth: {
      phase: "signed-in",
      revision: 3,
      member: { subject: "u1", userId: 1, name: "Test", username: "test" },
    },
    defaultModelSlug: "xiaotong-work-team/mix",
    enabledModelCount: 1,
    zeroChannelState: false,
  });

  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/api/xtwork/channels/state")) return jsonResponse(signedInState);
      return jsonResponse({});
    }),
  );

  function FloatingComposerHarness() {
    const [badgeOpen, setBadgeOpen] = useState(false);
    const [freshArmed, setFreshArmed] = useState(false);
    return (
      <ToastProvider>
        <div
          data-chat-canvas=""
          style={{ position: "relative", height: 680, width: "100%", display: "flex", flexDirection: "column" }}
        >
          <div
            data-testid="mock-timeline"
            style={{ flex: 1, overflowY: "auto", padding: "16px 24px 160px" }}
          >
            {Array.from({ length: 16 }, (_, idx) => (
              <p
                key={idx}
                data-testid={idx === 14 ? "anchor-message" : undefined}
                style={{ margin: "0 0 18px", lineHeight: 1.5 }}
              >
                History message line {idx + 1}
              </p>
            ))}
          </div>
          <div
            data-chat-composer-overlay="true"
            style={{ position: "absolute", left: 0, right: 0, bottom: 0, padding: "0 12px 12px" }}
          >
            <form
              data-chat-composer-form="true"
              className="relative mx-auto w-full"
              style={{ maxWidth: 736 }}
            >
              <ComposerFloatLane>
                {badgeOpen ? (
                  <XtworkCompanyBadge
                    catalog={[]}
                    threadId="t-float"
                    modelName="Mix"
                    canSelect={false}
                    onClose={() => setBadgeOpen(false)}
                  />
                ) : null}
                <XtworkLegacyContinuationBar
                  policy={{ status: "loaded", scope: "full" }}
                  readiness={{
                    ready: false,
                    kind: "no-channel",
                    action: "connect",
                    activeSourceLabel: null,
                    shortReason: null,
                    detailMessage: null,
                  }}
                  freshSessionAvailable={true}
                  freshSessionArmed={freshArmed}
                  badgeOpen={badgeOpen}
                  canOpenBadge={true}
                  syncingCompany={false}
                  onStartFreshTopic={() => setFreshArmed(true)}
                  onCancelFreshTopic={() => setFreshArmed(false)}
                  onOpenBadge={() => setBadgeOpen(true)}
                />
              </ComposerFloatLane>
              <div
                data-chat-composer-main-surface="true"
                style={{
                  border: "1px solid var(--border)",
                  borderRadius: 16,
                  padding: 12,
                  background: "var(--card)",
                }}
              >
                <textarea
                  data-testid="composer-editor"
                  defaultValue="draft"
                  style={{ width: "100%", height: 56 }}
                />
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                  <CompanyBadgeControl
                    threadId="t-float"
                    connect={false}
                    open={badgeOpen}
                    onOpen={() => setBadgeOpen((v) => !v)}
                  />
                </div>
              </div>
            </form>
          </div>
        </div>
      </ToastProvider>
    );
  }

  await using _screen = await render(<FloatingComposerHarness />, { router: "/" });

  const timeline = page.getByTestId("mock-timeline").element() as HTMLElement;
  timeline.scrollTop = 180;
  const anchorMsg = page.getByTestId("anchor-message").element() as HTMLElement;
  const mainSurface = document.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]')!;
  const overlay = document.querySelector<HTMLElement>('[data-chat-composer-overlay="true"]')!;
  const legacyBar = page.getByTestId("xtwork-legacy-continuation-bar").element() as HTMLElement;
  const legacyRow = legacyBar.querySelector<HTMLElement>(".xt-composer-float-row")!;

  await expect
    .poll(() => mainSurface.getBoundingClientRect().top - legacyBar.getBoundingClientRect().bottom)
    .toBeGreaterThanOrEqual(8);

  const surfaceBefore = mainSurface.getBoundingClientRect();
  const msgBefore = anchorMsg.getBoundingClientRect();
  const scrollBefore = timeline.scrollTop;
  const overlayHeightBefore = overlay.getBoundingClientRect().height;
  const rowStyle = getComputedStyle(legacyRow);

  expect(Number.parseFloat(rowStyle.paddingTop)).toBeGreaterThanOrEqual(8);
  expect(Number.parseFloat(rowStyle.paddingBottom)).toBeGreaterThanOrEqual(8);
  expect(Number.parseFloat(rowStyle.paddingLeft)).toBeGreaterThanOrEqual(10);
  expect(Number.parseFloat(rowStyle.paddingRight)).toBeGreaterThanOrEqual(10);

  const miniBtn = document.querySelector<HTMLButtonElement>(".xt-badge-mini")!;
  miniBtn.focus();
  await userEvent.click(miniBtn);
  const tray = document.querySelector<HTMLElement>(".xt-badge-tray")!;
  expect(tray).not.toBeNull();

  await expect
    .poll(() => mainSurface.getBoundingClientRect().top - tray.getBoundingClientRect().bottom)
    .toBeGreaterThanOrEqual(8);

  const surfaceOpen = mainSurface.getBoundingClientRect();
  const msgOpen = anchorMsg.getBoundingClientRect();

  expect(Math.abs(surfaceOpen.top - surfaceBefore.top)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(surfaceOpen.height - surfaceBefore.height)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(overlay.getBoundingClientRect().height - overlayHeightBefore)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(msgOpen.top - msgBefore.top)).toBeLessThanOrEqual(0.5);
  expect(timeline.scrollTop).toBe(scrollBefore);

  await userEvent.keyboard("{Escape}");
  await expect.poll(() => document.querySelector(".xt-badge-tray")).toBeNull();
  await expect.poll(() => document.activeElement).toBe(miniBtn);

  await userEvent.click(miniBtn);
  await expect.poll(() => document.querySelector(".xt-badge-tray")).not.toBeNull();
  await userEvent.click(miniBtn);
  await expect.poll(() => document.querySelector(".xt-badge-tray")).toBeNull();

  await userEvent.click(miniBtn);
  await expect.poll(() => document.querySelector(".xt-badge-tray")).not.toBeNull();
  const editor = page.getByTestId("composer-editor").element() as HTMLTextAreaElement;
  await userEvent.click(editor);
  await expect.poll(() => document.querySelector(".xt-badge-tray")).toBeNull();
  expect(document.activeElement).toBe(editor);

  await page.viewport(360, 640);
  await new Promise((r) => setTimeout(r, 60));
  const narrowBar = page.getByTestId("xtwork-legacy-continuation-bar").element() as HTMLElement;
  const narrowRect = narrowBar.getBoundingClientRect();
  const narrowSurface = mainSurface.getBoundingClientRect();
  expect(narrowRect.left).toBeGreaterThanOrEqual(8);
  expect(narrowRect.right).toBeLessThanOrEqual(352);
  expect(narrowSurface.top - narrowRect.bottom).toBeGreaterThanOrEqual(8);
  await page.getByTestId("legacy-start-fresh-topic-btn").click();
  await expect.element(page.getByTestId("xtwork-legacy-continuation-bar")).toHaveAttribute(
    "data-legacy-state",
    "fresh-topic",
  );
});

it("measures notice-only clearance excluding badge and keeps hero notices above bottom toolbar", async () => {
  await page.viewport(1280, 820);
  stubBadgeBridge();

  const resizeEvents: number[] = [];

  function ReviewHarness() {
    const [showBadge, setShowBadge] = useState(false);
    const [showNotice, setShowNotice] = useState(true);
    return (
      <ToastProvider>
        <div
          data-testid="review-overlay"
          style={{ position: "relative", height: 760, display: "flex", alignItems: "center", justifyContent: "center" }}
        >
          <div
            data-chat-composer-stack="true"
            style={{ position: "relative", width: 640 }}
          >
            <div className="absolute inset-x-0 bottom-full" data-testid="hero-headline">
              <div style={{ height: 48 }}>Hero Headline</div>
            </div>
            <form
              data-chat-composer-form="true"
              className="relative mx-auto w-full"
            >
              <ComposerFloatLane>
                {showBadge ? (
                  <div className="xt-badge-dock">
                    <div className="xt-badge-tray" style={{ height: 140 }}>
                      Badge Overlay
                    </div>
                  </div>
                ) : null}
                {showNotice ? (
                  <ComposerFloatNotice data-testid="persistent-float-notice">
                    Persistent readiness notice
                  </ComposerFloatNotice>
                ) : null}
              </ComposerFloatLane>
              <div
                data-chat-composer-main-surface="true"
                style={{ height: 88, border: "1px solid var(--border)", padding: 12 }}
              >
                <textarea data-testid="review-editor" defaultValue="hello" />
                <button type="button" data-testid="toggle-badge" onClick={() => setShowBadge((v) => !v)}>
                  Toggle Badge
                </button>
                <button type="button" data-testid="toggle-notice" onClick={() => setShowNotice((v) => !v)}>
                  Toggle Notice
                </button>
              </div>
            </form>
            <div
              data-testid="below-form-toolbar"
              style={{ height: 36, display: "flex", alignItems: "center" }}
            >
              Context and Runtime Toolbar
            </div>
          </div>
        </div>
      </ToastProvider>
    );
  }

  await using _screen = await render(<ReviewHarness />, { router: "/" });
  const overlay = page.getByTestId("review-overlay").element() as HTMLElement;
  const onResize = () => {
    resizeEvents.push(measureComposerFloatNoticeClearance(overlay));
  };
  overlay.addEventListener(COMPOSER_FLOAT_NOTICE_RESIZE_EVENT, onResize);

  const notice = page.getByTestId("persistent-float-notice").element() as HTMLElement;
  const form = overlay.querySelector<HTMLElement>('form[data-chat-composer-form="true"]')!;
  const toolbar = page.getByTestId("below-form-toolbar").element() as HTMLElement;

  await expect.poll(() => measureComposerFloatNoticeClearance(overlay)).toBeGreaterThan(20);
  const clearanceWithoutBadge = measureComposerFloatNoticeClearance(overlay);
  expect(notice.getBoundingClientRect().bottom).toBeLessThanOrEqual(form.getBoundingClientRect().top);
  expect(toolbar.getBoundingClientRect().top).toBeGreaterThanOrEqual(form.getBoundingClientRect().bottom - 1);

  await userEvent.click(page.getByTestId("toggle-badge"));
  await expect.poll(() => document.querySelector(".xt-badge-dock")).not.toBeNull();
  expect(measureComposerFloatNoticeClearance(overlay)).toBe(clearanceWithoutBadge);

  await userEvent.click(page.getByTestId("toggle-badge"));
  await expect.poll(() => document.querySelector(".xt-badge-dock")).toBeNull();

  await userEvent.click(page.getByTestId("toggle-notice"));
  await expect.poll(() => measureComposerFloatNoticeClearance(overlay)).toBe(0);
  expect(resizeEvents.length).toBeGreaterThan(0);
  overlay.removeEventListener(COMPOSER_FLOAT_NOTICE_RESIZE_EVENT, onResize);
});
