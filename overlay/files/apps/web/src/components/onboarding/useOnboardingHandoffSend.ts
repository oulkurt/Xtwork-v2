import type { EnvironmentId, ModelSelection, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";
import type { DraftId } from "../../composerDraftStore";
import { toastManager } from "../ui/toast";
import {
  clearOnboardingHandoffSend,
  consumeOnboardingHandoffSend,
  isAllowedOnboardingHandoffModelSelection,
  reconcileOnboardingHandoffUnmountClear,
  scheduleOnboardingHandoffUnmountClear,
  useOnboardingHandoffSend,
  type OnboardingHandoffProviderEntry,
} from "./xtworkOnboardingStore";

const HANDOFF_MAX_AGE_MS = 5_000;

export interface OnboardingHandoffSendContext {
  readonly prompt: string;
  readonly images: ReadonlyArray<{ readonly id: string }>;
  readonly files: ReadonlyArray<{ readonly id: string }>;
  readonly selectedModelSelection: ModelSelection;
  readonly selectedProviderEntry?: OnboardingHandoffProviderEntry | undefined;
  readonly providerAvailable: boolean;
  readonly answeringPendingUserInput: boolean;
  readonly shownPendingApprovalIds: ReadonlyArray<string>;
}

export interface UseOnboardingHandoffSendInput {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly draftId: DraftId | null;
  readonly embedded: boolean;
  readonly readyToSend: boolean;
  readonly waitingForVerification: boolean;
  readonly isEn: boolean;
  readonly fileBlockReason?: string | null | undefined;
  readonly getSendContext: () => OnboardingHandoffSendContext | null;
  readonly triggerSend: () => void;
}

function sameOrderedIds(
  actual: ReadonlyArray<{ readonly id: string }>,
  expected: readonly string[],
): boolean {
  if (actual.length !== expected.length) return false;
  for (let index = 0; index < expected.length; index += 1) {
    if (actual[index]?.id !== expected[index]) return false;
  }
  return true;
}

function modelSelectionMatchesExpected(
  actual: ModelSelection,
  expected: ModelSelection,
  providerEntry?: OnboardingHandoffProviderEntry | null,
): boolean {
  const expectedModel = expected.model.trim();
  const actualModel = actual.model.trim();
  if (!expectedModel || !actualModel) return false;
  if (actual.instanceId !== expected.instanceId || actualModel !== expectedModel) return false;
  if (expectedModel === "default") {
    return isAllowedOnboardingHandoffModelSelection(actual, providerEntry);
  }
  return true;
}

export function useOnboardingHandoffSendEffect({
  environmentId,
  threadId,
  draftId,
  embedded,
  readyToSend,
  waitingForVerification,
  isEn,
  fileBlockReason = null,
  getSendContext,
  triggerSend,
}: UseOnboardingHandoffSendInput): void {
  const pendingHandoff = useOnboardingHandoffSend();
  const mountOwnerRef = useRef<object>({});
  const seenMatchedTokenRef = useRef<string | null>(null);
  const routeIdentity = `${environmentId}:${threadId ?? ""}:${draftId ?? ""}`;
  const previousRouteIdentityRef = useRef(routeIdentity);

  useEffect(() => {
    return () => {
      if (seenMatchedTokenRef.current) {
        scheduleOnboardingHandoffUnmountClear(seenMatchedTokenRef.current, mountOwnerRef.current);
        seenMatchedTokenRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const routeChanged = previousRouteIdentityRef.current !== routeIdentity;
    previousRouteIdentityRef.current = routeIdentity;
    if (embedded || !pendingHandoff) return;

    const elapsedMs = Date.now() - pendingHandoff.createdAt;
    if (elapsedMs > HANDOFF_MAX_AGE_MS) {
      clearOnboardingHandoffSend(pendingHandoff.token);
      seenMatchedTokenRef.current = null;
      return;
    }

    const matchesTarget =
      pendingHandoff.environmentId === environmentId &&
      (pendingHandoff.threadId !== null
        ? threadId === pendingHandoff.threadId
        : pendingHandoff.draftId !== null && draftId === pendingHandoff.draftId);

    if (!matchesTarget) {
      if (seenMatchedTokenRef.current === pendingHandoff.token || routeChanged) {
        clearOnboardingHandoffSend(pendingHandoff.token);
        seenMatchedTokenRef.current = null;
      }
      return;
    }

    if (!reconcileOnboardingHandoffUnmountClear(pendingHandoff.token, mountOwnerRef.current)) {
      seenMatchedTokenRef.current = null;
      return;
    }
    seenMatchedTokenRef.current = pendingHandoff.token;
    if (!readyToSend || waitingForVerification) {
      const remainingMs = Math.max(0, HANDOFF_MAX_AGE_MS - elapsedMs);
      const timer = window.setTimeout(() => {
        clearOnboardingHandoffSend(pendingHandoff.token);
        if (seenMatchedTokenRef.current === pendingHandoff.token) {
          seenMatchedTokenRef.current = null;
        }
      }, remainingMs);
      return () => window.clearTimeout(timer);
    }

    const sendContext = getSendContext();
    if (!sendContext) return;

    const consumed = consumeOnboardingHandoffSend(pendingHandoff.token);
    if (!consumed) return;
    seenMatchedTokenRef.current = null;

    const verified =
      sendContext.providerAvailable &&
      fileBlockReason === null &&
      !sendContext.answeringPendingUserInput &&
      sendContext.shownPendingApprovalIds.length === 0 &&
      sendContext.prompt === consumed.expectedPrompt &&
      sameOrderedIds(sendContext.images, consumed.expectedImageIds) &&
      sameOrderedIds(sendContext.files, consumed.expectedFileIds) &&
      modelSelectionMatchesExpected(
        sendContext.selectedModelSelection,
        consumed.expectedModelSelection,
        sendContext.selectedProviderEntry,
      );

    if (!verified) {
      toastManager.add({
        type: "info",
        title: isEn ? "Draft kept without sending" : "已保留草稿，未自动发送",
        description: isEn
          ? "Model or target state changed. Review and send manually."
          : "当前模型或目标状态已变化，请确认后再手动发送。",
      });
      return;
    }

    triggerSend();
  }, [
    draftId,
    embedded,
    environmentId,
    fileBlockReason,
    getSendContext,
    isEn,
    pendingHandoff,
    readyToSend,
    routeIdentity,
    threadId,
    triggerSend,
    waitingForVerification,
  ]);
}
