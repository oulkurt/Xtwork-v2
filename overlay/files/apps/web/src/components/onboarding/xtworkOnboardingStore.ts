import { useSyncExternalStore } from "react";

export type OnboardingModalKind = "reopen" | "whatsnew" | "legacy" | null;

let activeModal: OnboardingModalKind = null;
let returnFocusEl: HTMLElement | null = null;
const listeners = new Set<() => void>();

function setModal(next: OnboardingModalKind) {
  if (activeModal === next) return;
  activeModal = next;
  for (const listener of listeners) listener();
}

function openModal(kind: Exclude<OnboardingModalKind, null>, trigger?: HTMLElement | null) {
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
      if (target.isConnected) target.focus({ preventScroll: true });
    });
  }
}

export const openReopenedOnboarding = (trigger?: HTMLElement | null) => openModal("reopen", trigger);
export const closeReopenedOnboarding = (restore = true) => closeModal("reopen", restore);
export const openWhatsNewDrawer = (trigger?: HTMLElement | null) => openModal("whatsnew", trigger);
export const closeWhatsNewDrawer = (restore = true) => closeModal("whatsnew", restore);
export const openLegacyImportModal = (trigger?: HTMLElement | null) => openModal("legacy", trigger);
export const closeLegacyImportModal = (restore = true) => closeModal("legacy", restore);

export function resetXtworkOnboardingUiForTests(): void {
  returnFocusEl = null;
  setModal(null);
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
