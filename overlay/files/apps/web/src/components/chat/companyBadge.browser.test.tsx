import { COMPANY_INVITATION, isCompanyInvitationText } from "@t3tools/shared/xtworkCompanyInvitation";
import {
  makeThreadRequestsResolvedAnnouncer,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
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
import {
  companyChannel,
  companyModelGranted,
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
