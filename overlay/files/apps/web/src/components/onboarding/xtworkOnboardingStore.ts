import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";
import {
  composerDraftHasUserContent,
  DraftId,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { stripCompanyInvitationIgnoringContextReferences } from "../chat/companyInvitationSanitizer";
import { isBuiltInAssistantSnapshot } from "../settings/xtworkProviderPresentation";
import { toastManager } from "../ui/toast";

export type OnboardingNavigationFailureKind =
  | "chief-send"
  | "chief-enter"
  | "channels"
  | "thread"
  | "archived";

export async function tryOnboardingNavigate(action: () => Promise<unknown>): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    return false;
  }
}

export function notifyOnboardingNavigationFailed(
  kind: OnboardingNavigationFailureKind,
  isEn: boolean,
  options?: { readonly setupCompleted?: boolean | undefined },
): void {
  const setupCompleted = options?.setupCompleted === true;
  const message =
    kind === "chief-send"
      ? {
          title: isEn ? "Draft kept without sending" : "已保留草稿，未自动发送",
          description: setupCompleted
            ? isEn
              ? "Setup finished, but navigation failed. Open your Chief chat to review your draft and send."
              : "初始化已完成，未能自动跳转对话。请手动回到总主管对话查看草稿与附件并发送。"
            : isEn
              ? "Couldn't jump to your Chief chat automatically. Open it manually to review your draft and attachments."
              : "未能自动跳转对话，正文与附件已保留在总主管草稿中，请手动回对话查看并发送。",
        }
      : kind === "channels"
        ? {
            title: isEn ? "Couldn't open personal channels automatically" : "未能自动打开个人渠道",
            description: setupCompleted
              ? isEn
                ? "Setup finished. Open Personal Channels from Settings."
                : "初始化已完成，请从设置中手动打开个人渠道。"
              : isEn
                ? "Open Personal Channels from Settings."
                : "请从设置中手动打开个人渠道。",
          }
        : kind === "thread"
          ? {
              title: isEn ? "Couldn't open imported chat automatically" : "未能自动打开导入的对话",
              description: isEn
                ? "Legacy chats are imported. Open the conversation from the sidebar."
                : "旧版对话已导入，请从侧边栏手动打开该对话。",
            }
          : kind === "archived"
            ? {
                title: isEn ? "Couldn't open archived chats automatically" : "未能自动打开已归档对话",
                description: isEn
                  ? "Legacy chats are imported. Open Archived Chats from Settings."
                  : "旧版对话已导入，请从设置中手动打开已归档列表。",
              }
            : {
                title: isEn ? "Couldn't open Chief chat automatically" : "未能自动跳转总主管对话",
                description: isEn
                  ? "Setup finished. Open your Chief chat from the sidebar."
                  : "初始化已完成，请从侧边栏手动打开总主管对话。",
              };
  toastManager.add({
    type: "info",
    title: message.title,
    description: message.description,
  });
}

export type OnboardingModalKind = "reopen" | "whatsnew" | "legacy" | null;

export function resolveOnboardingDraftId(input: {
  readonly mode: "initial" | "reopened";
  readonly environmentId: EnvironmentId | null;
  readonly leaderId?: string | null | undefined;
}): DraftId {
  const envPart = input.environmentId?.trim() || "__pending__";
  if (input.mode === "initial") {
    return DraftId.make(`xtwork-onboarding:initial:${envPart}`);
  }
  const leaderPart = input.leaderId?.trim() || "default";
  return DraftId.make(`xtwork-onboarding:reopen:${envPart}:${leaderPart}`);
}

export interface OnboardingHandoffSend {
  readonly token: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly draftId: DraftId | null;
  readonly expectedPrompt: string;
  readonly expectedImageIds: readonly string[];
  readonly expectedFileIds: readonly string[];
  readonly expectedModelSelection: ModelSelection;
  readonly createdAt: number;
}

export interface TransferOnboardingDraftResult {
  readonly transferred: boolean;
  readonly reason: "ok" | "source-empty" | "destination-occupied";
  readonly prompt: string;
  readonly imageIds: readonly string[];
  readonly fileIds: readonly string[];
  readonly modelSelection: ModelSelection | null;
}

let activeModal: OnboardingModalKind = null;
let returnFocusEl: HTMLElement | null = null;
let activeHandoff: OnboardingHandoffSend | null = null;
let pendingUnmountClear: { readonly token: string; readonly owner: object } | null = null;
let handoffSeq = 0;
const listeners = new Set<() => void>();
const handoffListeners = new Set<() => void>();

interface TrackedAttachmentTask {
  key: string;
  readonly promise: Promise<void>;
}

const pendingAttachmentTasks = new Set<TrackedAttachmentTask>();
const promotedDraftTargets = new Map<string, DraftId>();

export function trackOnboardingAttachmentTask(draftId: DraftId, task: Promise<void>): void {
  const entry: TrackedAttachmentTask = { key: String(draftId), promise: task };
  pendingAttachmentTasks.add(entry);
  void task.finally(() => {
    pendingAttachmentTasks.delete(entry);
    const hasRemainingForKey = Array.from(pendingAttachmentTasks).some(
      (item) => item.key === entry.key,
    );
    if (!hasRemainingForKey) {
      for (const [fromKey, target] of promotedDraftTargets) {
        if (String(target) === entry.key) {
          promotedDraftTargets.delete(fromKey);
        }
      }
    }
  });
}

export function hasPendingOnboardingAttachmentTasks(draftId: DraftId): boolean {
  const key = String(resolvePromotedOnboardingDraftId(draftId));
  for (const item of pendingAttachmentTasks) {
    if (item.key === key) return true;
  }
  return false;
}

export async function waitForOnboardingAttachmentTasks(draftId: DraftId): Promise<void> {
  while (true) {
    const key = String(resolvePromotedOnboardingDraftId(draftId));
    const matching = Array.from(pendingAttachmentTasks)
      .filter((item) => item.key === key)
      .map((item) => item.promise);
    if (matching.length === 0) return;
    await Promise.allSettled(matching);
  }
}

export function resolvePromotedOnboardingDraftId(draftId: DraftId): DraftId {
  return promotedDraftTargets.get(String(draftId)) ?? draftId;
}

export function promoteOnboardingDraftKey(fromDraftId: DraftId, toDraftId: DraftId): void {
  if (fromDraftId === toDraftId) return;
  const store = useComposerDraftStore.getState();
  if (composerDraftHasUserContent(store.getComposerDraft(toDraftId))) {
    return;
  }
  const fromKey = String(fromDraftId);
  const toKey = String(toDraftId);
  const transfer = transferOnboardingDraftToTarget(fromDraftId, toDraftId);
  if (transfer.reason === "destination-occupied") {
    return;
  }
  let migratedTaskCount = 0;
  for (const entry of pendingAttachmentTasks) {
    if (entry.key === fromKey) {
      entry.key = toKey;
      migratedTaskCount += 1;
    }
  }
  for (const [prevFrom, prevTarget] of promotedDraftTargets) {
    if (String(prevTarget) === fromKey) {
      promotedDraftTargets.set(prevFrom, toDraftId);
    }
  }
  if (migratedTaskCount > 0) {
    promotedDraftTargets.set(fromKey, toDraftId);
  } else {
    promotedDraftTargets.delete(fromKey);
  }
}

function setModal(next: OnboardingModalKind) {
  if (activeModal === next) return;
  activeModal = next;
  for (const listener of listeners) listener();
}

function setHandoff(next: OnboardingHandoffSend | null) {
  if (next === null || (activeHandoff && activeHandoff.token !== next.token)) {
    pendingUnmountClear = null;
  }
  if (activeHandoff === next) return;
  activeHandoff = next;
  for (const listener of handoffListeners) listener();
}

function openModal(kind: Exclude<OnboardingModalKind, null>, trigger?: HTMLElement | null) {
  setHandoff(null);
  returnFocusEl =
    trigger instanceof HTMLElement
      ? trigger
      : typeof document !== "undefined" && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
  setModal(kind);
}

function closeModal(kind: Exclude<OnboardingModalKind, null>, shouldRestoreFocus = true) {
  if (activeModal !== kind) return;
  setModal(null);
  const target = returnFocusEl;
  returnFocusEl = null;
  if (shouldRestoreFocus && target && typeof window !== "undefined") {
    window.requestAnimationFrame(() => {
      const restoreTarget = visibleOnboardingElement(target) ?? onboardingReturnFocusElement();
      restoreTarget?.focus({ preventScroll: true });
    });
  }
}

export const openReopenedOnboarding = (trigger?: HTMLElement | null) => openModal("reopen", trigger);
export const closeReopenedOnboarding = (restore = true) => closeModal("reopen", restore);

function visibleOnboardingElement(element: HTMLElement | null): HTMLElement | null {
  if (!element || !element.isConnected) return null;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return element;
}

export function onboardingReturnFocusElement(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  for (const selector of [
    '[data-testid="composer-editor"]',
    '[data-chat-composer-transition-prompt="true"]',
    '[data-testid="sidebar-help-menu-trigger"]',
  ]) {
    const candidate = visibleOnboardingElement(document.querySelector<HTMLElement>(selector));
    if (candidate) return candidate;
  }
  return null;
}

export function notifyOnboardingStagedDraft(isEn: boolean): void {
  const toastId = toastManager.add({
    type: "info",
    timeout: 0,
    title: isEn ? "New draft saved, not sent yet" : "新草稿已暂存，尚未发送",
    description: isEn
      ? "The scratch chat could not be opened. Your original draft is intact, and you can recover the new draft anytime from Help & Guide."
      : "临时对话没能打开。原草稿还在，新草稿也可以从「帮助与引导」找回。",
    data: { actionLayout: "stacked-end" },
    actionProps: {
      children: isEn ? "Open saved draft" : "打开暂存草稿",
      onClick: () => {
        toastManager.close(toastId);
        openReopenedOnboarding(onboardingReturnFocusElement());
      },
    },
  });
}

export const openWhatsNewDrawer = (trigger?: HTMLElement | null) => openModal("whatsnew", trigger);
export const closeWhatsNewDrawer = (restore = true) => closeModal("whatsnew", restore);
export const openLegacyImportModal = (trigger?: HTMLElement | null) => openModal("legacy", trigger);
export const closeLegacyImportModal = (restore = true) => closeModal("legacy", restore);

export type OnboardingHandoffProviderEntry = Pick<
  ProviderInstanceEntry,
  "instanceId" | "driverKind" | "models" | "snapshot"
>;

export function isAllowedOnboardingHandoffModelSelection(
  selection: ModelSelection,
  providerEntry?: OnboardingHandoffProviderEntry | null,
): boolean {
  const trimmedModel = selection.model.trim();
  if (!trimmedModel) return false;
  if (trimmedModel !== "default") return true;
  if (!providerEntry) return false;
  if (providerEntry.instanceId !== selection.instanceId) return false;
  if (providerEntry.driverKind === "pi" || isBuiltInAssistantSnapshot(providerEntry.snapshot)) {
    return false;
  }
  return providerEntry.models.some((model) => model.slug === "default");
}

export function scheduleOnboardingHandoffSend(
  input: Omit<OnboardingHandoffSend, "token" | "createdAt"> & {
    readonly providerEntry?: OnboardingHandoffProviderEntry | null | undefined;
  },
): string {
  const { providerEntry, ...handoffInput } = input;
  if (
    stripCompanyInvitationIgnoringContextReferences(handoffInput.expectedPrompt).matched ||
    !isAllowedOnboardingHandoffModelSelection(handoffInput.expectedModelSelection, providerEntry)
  ) {
    setHandoff(null);
    return "";
  }
  handoffSeq += 1;
  const token = `xtwork-onb-send-${handoffSeq}-${Date.now()}`;
  setHandoff({
    ...handoffInput,
    token,
    createdAt: Date.now(),
  });
  return token;
}

export function peekOnboardingHandoffSend(): OnboardingHandoffSend | null {
  return activeHandoff;
}

export function consumeOnboardingHandoffSend(token: string): OnboardingHandoffSend | null {
  if (!activeHandoff || activeHandoff.token !== token) return null;
  const matched = activeHandoff;
  setHandoff(null);
  return matched;
}

export function clearOnboardingHandoffSend(token?: string): void {
  if (!activeHandoff) return;
  if (token !== undefined && activeHandoff.token !== token) return;
  setHandoff(null);
}

export function scheduleOnboardingHandoffUnmountClear(token: string, owner: object): void {
  if (!activeHandoff || activeHandoff.token !== token) return;
  const entry = { token, owner };
  pendingUnmountClear = entry;
  queueMicrotask(() => {
    if (pendingUnmountClear !== entry) return;
    pendingUnmountClear = null;
    if (activeHandoff?.token === token) {
      setHandoff(null);
    }
  });
}

export function reconcileOnboardingHandoffUnmountClear(token: string, owner: object): boolean {
  if (!pendingUnmountClear || pendingUnmountClear.token !== token) {
    return true;
  }
  if (pendingUnmountClear.owner === owner) {
    pendingUnmountClear = null;
    return true;
  }
  pendingUnmountClear = null;
  if (activeHandoff?.token === token) {
    setHandoff(null);
  }
  return false;
}

export function useOnboardingHandoffSend(): OnboardingHandoffSend | null {
  return useSyncExternalStore(
    (listener) => {
      handoffListeners.add(listener);
      return () => {
        handoffListeners.delete(listener);
      };
    },
    () => activeHandoff,
    () => null,
  );
}

export function transferOnboardingDraftToTarget(
  sourceTarget: DraftId,
  destinationTarget: ComposerThreadTarget,
  explicitModelSelection?: ModelSelection | null,
): TransferOnboardingDraftResult {
  const store = useComposerDraftStore.getState();
  let sourceBefore = store.getComposerDraft(sourceTarget);
  if (sourceBefore) {
    const sanitized = stripCompanyInvitationIgnoringContextReferences(sourceBefore.prompt);
    if (sanitized.matched) {
      store.setPrompt(sourceTarget, sanitized.cleaned);
      sourceBefore = store.getComposerDraft(sourceTarget);
    }
  }
  if (!composerDraftHasUserContent(sourceBefore) || !sourceBefore) {
    return {
      transferred: false,
      reason: "source-empty",
      prompt: "",
      imageIds: [],
      fileIds: [],
      modelSelection: null,
    };
  }
  const existingDest = store.getComposerDraft(destinationTarget);
  if (composerDraftHasUserContent(existingDest)) {
    return {
      transferred: false,
      reason: "destination-occupied",
      prompt: sourceBefore.prompt,
      imageIds: sourceBefore.images.map((image) => image.id),
      fileIds: sourceBefore.files.map((file) => file.id),
      modelSelection: explicitModelSelection ?? null,
    };
  }

  const expectedPrompt = sourceBefore.prompt;
  const expectedImageIds = sourceBefore.images.map((image) => image.id);
  const expectedFileIds = sourceBefore.files.map((file) => file.id);
  const resolvedSelection =
    explicitModelSelection ??
    (sourceBefore.activeProvider
      ? (sourceBefore.modelSelectionByProvider[sourceBefore.activeProvider] ?? null)
      : null);

  store.moveComposerContent(sourceTarget, destinationTarget);

  const sourceAfter = store.getComposerDraft(sourceTarget);
  const destAfter = store.getComposerDraft(destinationTarget);
  const movedCleanly =
    !composerDraftHasUserContent(sourceAfter) &&
    destAfter !== null &&
    composerDraftHasUserContent(destAfter) &&
    destAfter.prompt === expectedPrompt &&
    destAfter.images.length === expectedImageIds.length &&
    destAfter.images.every((image, index) => image.id === expectedImageIds[index]) &&
    destAfter.files.length === expectedFileIds.length &&
    destAfter.files.every((file, index) => file.id === expectedFileIds[index]);

  if (!movedCleanly) {
    return {
      transferred: false,
      reason: "destination-occupied",
      prompt: expectedPrompt,
      imageIds: expectedImageIds,
      fileIds: expectedFileIds,
      modelSelection: resolvedSelection,
    };
  }

  if (resolvedSelection) {
    store.setModelSelection(destinationTarget, resolvedSelection, { explicit: true });
  }

  return {
    transferred: true,
    reason: "ok",
    prompt: destAfter.prompt,
    imageIds: destAfter.images.map((image) => image.id),
    fileIds: destAfter.files.map((file) => file.id),
    modelSelection: resolvedSelection,
  };
}

export function resetXtworkOnboardingUiForTests(): void {
  returnFocusEl = null;
  pendingUnmountClear = null;
  pendingAttachmentTasks.clear();
  promotedDraftTargets.clear();
  setModal(null);
  setHandoff(null);
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useXtworkOnboardingModal(): OnboardingModalKind {
  return useSyncExternalStore(subscribe, () => activeModal, () => null);
}
