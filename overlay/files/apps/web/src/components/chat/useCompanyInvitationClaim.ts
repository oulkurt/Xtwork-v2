import {
  COMPANY_INVITATION,
  isCompanyInvitationText,
} from "@t3tools/shared/xtworkCompanyInvitation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelChannelsStateView } from "../settings/XtworkModelChannelsSettings";
import { claimCompanyAccess } from "../xtwork/modelChannelsApi";
import { applyModelChannelsState } from "../xtwork/modelChannelsStore";
import { hasCompanyAccess } from "./companyBadge";

export interface CompanyInvitationAnchor {
  readonly x: number;
  readonly y: number;
  readonly viewportX?: number | undefined;
  readonly viewportY?: number | undefined;
}

export type CompanyInvitationClaimState =
  | { readonly phase: "idle" }
  | {
      readonly phase: "verifying";
      readonly triggerId: number;
      readonly slow: boolean;
      readonly anchor: CompanyInvitationAnchor | null;
    }
  | {
      readonly phase: "handoff";
      readonly triggerId: number;
      readonly anchor: CompanyInvitationAnchor | null;
      readonly startY: number;
    }
  | {
      readonly phase: "error";
      readonly message: string;
    };

export interface UseCompanyInvitationClaimOptions {
  readonly enabled: boolean;
  readonly blocked: boolean;
  readonly lang: "zh" | "en";
  readonly scopeKey: string;
  readonly onSuccess: (state: ModelChannelsStateView, triggerEl: HTMLElement | null) => void;
  readonly onRestoreFocus?: (() => void) | undefined;
}

export interface CompanyInvitationClaimController {
  readonly state: CompanyInvitationClaimState;
  readonly announcement: string;
  readonly submit: (
    rawInvitation: string,
    options?: {
      readonly triggerEl?: HTMLElement | null | undefined;
      readonly anchor?: CompanyInvitationAnchor | null | undefined;
    },
  ) => boolean;
  readonly retry: (options?: {
    readonly triggerEl?: HTMLElement | null | undefined;
    readonly anchor?: CompanyInvitationAnchor | null | undefined;
  }) => void;
  readonly cancel: (options?: {
    readonly restoreFocus?: boolean | undefined;
    readonly announce?: boolean | undefined;
  }) => void;
  readonly dismissError: (options?: { readonly restoreFocus?: boolean | undefined }) => void;
}

const SLOW_STATUS_MS = 160;
const VERIFY_LIFT_DURATION_MS = 200;
const VERIFY_LIFT_FROM_Y = 2;
const VERIFY_LIFT_TO_Y = -44;
const HANDOFF_DURATION_MS = 300;
const DUPLICATE_SUCCESS_GUARD_MS = 400;
const SENSITIVE_PATH_PATTERN = /(?:\/Users\/|\/home\/|\/private\/|\/var\/|\/tmp\/|[A-Za-z]:\\)/;

function computeCurrentLiftY(elapsedMs: number): number {
  const progress = Math.max(0, Math.min(1, elapsedMs / VERIFY_LIFT_DURATION_MS));
  const eased = 1 - (1 - progress) ** 3;
  return VERIFY_LIFT_FROM_Y + (VERIFY_LIFT_TO_Y - VERIFY_LIFT_FROM_Y) * eased;
}

function clampViewportAnchor(
  containerRect: DOMRect,
  x: number,
  y: number,
): CompanyInvitationAnchor {
  const rawViewportX = containerRect.left + x;
  const rawViewportY = containerRect.top + y;
  const maxViewportX =
    typeof window !== "undefined" ? Math.max(12, window.innerWidth - 148) : rawViewportX;
  const maxViewportY =
    typeof window !== "undefined" ? Math.max(12, window.innerHeight - 36) : rawViewportY;
  return {
    x,
    y,
    viewportX: Math.max(12, Math.min(rawViewportX, maxViewportX)),
    viewportY: Math.max(12, Math.min(rawViewportY, maxViewportY)),
  };
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function sanitizeClaimErrorMessage(cause: unknown, isEn: boolean): string {
  const fallback = isEn ? "Could not activate access. Try again." : "未能完成验证，请重试。";
  if (!(cause instanceof Error)) return fallback;
  const raw = cause.message.trim();
  if (!raw) return fallback;
  if (raw.includes(COMPANY_INVITATION) || SENSITIVE_PATH_PATTERN.test(raw)) {
    return fallback;
  }
  return raw;
}

export function measureTextareaCaretAnchor(
  textarea: HTMLTextAreaElement | null,
  container: HTMLElement | null,
): CompanyInvitationAnchor | null {
  if (!textarea || !container || typeof window === "undefined") return null;
  const containerRect = container.getBoundingClientRect();
  const textareaRect = textarea.getBoundingClientRect();
  if (containerRect.width <= 0 || textareaRect.width <= 0) return null;
  const style = window.getComputedStyle(textarea);
  const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
  const paddingTop = Number.parseFloat(style.paddingTop) || 0;
  const lineHeight =
    Number.parseFloat(style.lineHeight) || (Number.parseFloat(style.fontSize) || 16) * 1.45;
  const fontSize = Number.parseFloat(style.fontSize) || 16;
  const caretIndex = Math.max(0, Math.min(textarea.selectionStart ?? 0, textarea.value.length));
  const beforeCaret = textarea.value.slice(0, caretIndex);
  const lines = beforeCaret.split("\n");
  const currentLineText = lines.at(-1) ?? "";
  const estimatedCharWidth = fontSize * 0.62;
  const rawX =
    textareaRect.left -
    containerRect.left +
    paddingLeft +
    Math.min(currentLineText.length * estimatedCharWidth, Math.max(0, textareaRect.width - 140));
  const rawY =
    textareaRect.top -
    containerRect.top +
    paddingTop +
    Math.max(0, (lines.length - 1) * lineHeight - textarea.scrollTop);
  const x = Math.max(12, Math.min(rawX, Math.max(12, containerRect.width - 148)));
  const y = Math.max(8, Math.min(rawY, Math.max(8, containerRect.height - 28)));
  return clampViewportAnchor(containerRect, x, y);
}

export function measureSelectionCaretAnchor(
  container: HTMLElement | null,
): CompanyInvitationAnchor | null {
  if (!container || typeof window === "undefined") return null;
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width <= 0) return null;
  const selection = window.getSelection();
  if (selection && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0);
    const rects = range.getClientRects();
    const caretRect = rects.length > 0 ? rects[0] : range.getBoundingClientRect();
    if (
      caretRect &&
      (caretRect.width > 0 || caretRect.height > 0 || caretRect.left > 0 || caretRect.top > 0) &&
      caretRect.left >= containerRect.left - 8 &&
      caretRect.left <= containerRect.right + 8 &&
      caretRect.top >= containerRect.top - 8 &&
      caretRect.top <= containerRect.bottom + 8
    ) {
      const x = Math.max(
        12,
        Math.min(caretRect.left - containerRect.left, Math.max(12, containerRect.width - 148)),
      );
      const y = Math.max(
        8,
        Math.min(caretRect.top - containerRect.top, Math.max(8, containerRect.height - 28)),
      );
      return clampViewportAnchor(containerRect, x, y);
    }
  }
  return clampViewportAnchor(containerRect, 14, 12);
}

export function useCompanyInvitationClaim(
  options: UseCompanyInvitationClaimOptions,
): CompanyInvitationClaimController {
  const { enabled, blocked, lang, scopeKey, onSuccess, onRestoreFocus } = options;
  const isEn = lang === "en";

  const [state, setState] = useState<CompanyInvitationClaimState>({ phase: "idle" });
  const [announcement, setAnnouncement] = useState("");

  const mountedRef = useRef(true);
  const enabledRef = useRef(enabled);
  const blockedRef = useRef(blocked);
  const prevBlockedRef = useRef(blocked);
  const isEnRef = useRef(isEn);
  const stateRef = useRef<CompanyInvitationClaimState>(state);
  const epochRef = useRef(0);
  const triggerSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const slowTimerRef = useRef<number | null>(null);
  const handoffTimerRef = useRef<number | null>(null);
  const triggerElRef = useRef<HTMLElement | null>(null);
  const lastAnchorRef = useRef<CompanyInvitationAnchor | null>(null);
  const recentSuccessUntilRef = useRef(0);
  const onSuccessRef = useRef(onSuccess);
  const onRestoreFocusRef = useRef(onRestoreFocus);

  enabledRef.current = enabled;
  blockedRef.current = blocked;
  isEnRef.current = isEn;
  stateRef.current = state;
  onSuccessRef.current = onSuccess;
  onRestoreFocusRef.current = onRestoreFocus;

  const clearTimers = useCallback(() => {
    if (typeof window === "undefined") return;
    if (slowTimerRef.current !== null) {
      window.clearTimeout(slowTimerRef.current);
      slowTimerRef.current = null;
    }
    if (handoffTimerRef.current !== null) {
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = null;
    }
  }, []);

  const cancel = useCallback(
    (cancelOptions?: {
      readonly restoreFocus?: boolean | undefined;
      readonly announce?: boolean | undefined;
    }) => {
      const wasVerifying = stateRef.current.phase === "verifying";
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      clearTimers();
      triggerElRef.current = null;
      const idle: CompanyInvitationClaimState = { phase: "idle" };
      stateRef.current = idle;
      if (!mountedRef.current) return;
      setState(idle);
      if (cancelOptions?.announce && wasVerifying) {
        setAnnouncement(isEnRef.current ? "Verification cancelled." : "已取消验证。");
      }
      if (cancelOptions?.restoreFocus && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          onRestoreFocusRef.current?.();
        });
      }
    },
    [clearTimers],
  );

  const dismissError = useCallback(
    (dismissOptions?: { readonly restoreFocus?: boolean | undefined }) => {
      if (stateRef.current.phase !== "error") return;
      const idle: CompanyInvitationClaimState = { phase: "idle" };
      stateRef.current = idle;
      setState(idle);
      if (dismissOptions?.restoreFocus && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          onRestoreFocusRef.current?.();
        });
      }
    },
    [],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      clearTimers();
    };
  }, [clearTimers]);

  useEffect(() => {
    recentSuccessUntilRef.current = 0;
    cancel({ restoreFocus: false, announce: false });
    setAnnouncement("");
  }, [scopeKey, cancel]);

  useEffect(() => {
    if (!enabled) {
      cancel({ restoreFocus: false, announce: false });
    }
  }, [enabled, cancel]);

  useEffect(() => {
    const wasBlocked = prevBlockedRef.current;
    prevBlockedRef.current = blocked;
    if (blocked && stateRef.current.phase === "verifying") {
      cancel({ restoreFocus: false, announce: false });
      return;
    }
    if (wasBlocked && !blocked) {
      recentSuccessUntilRef.current = 0;
      if (stateRef.current.phase === "handoff") {
        clearTimers();
        const idle: CompanyInvitationClaimState = { phase: "idle" };
        stateRef.current = idle;
        setState(idle);
      }
    }
  }, [blocked, cancel, clearTimers]);

  const submit = useCallback(
    (
      rawInvitation: string,
      submitOptions?: {
        readonly triggerEl?: HTMLElement | null | undefined;
        readonly anchor?: CompanyInvitationAnchor | null | undefined;
      },
    ): boolean => {
      if (!enabledRef.current || !isCompanyInvitationText(rawInvitation)) {
        return false;
      }
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (
        blockedRef.current ||
        stateRef.current.phase === "verifying" ||
        stateRef.current.phase === "handoff" ||
        now < recentSuccessUntilRef.current
      ) {
        return true;
      }

      clearTimers();
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const myEpoch = epochRef.current + 1;
      epochRef.current = myEpoch;
      triggerSeqRef.current += 1;
      const myTriggerId = triggerSeqRef.current;
      const anchor = submitOptions?.anchor ?? lastAnchorRef.current;
      lastAnchorRef.current = anchor ?? null;
      triggerElRef.current = submitOptions?.triggerEl ?? null;
      const startedAt =
        typeof performance !== "undefined" ? performance.now() : Date.now();

      const reduced = prefersReducedMotion();
      const verifyingState: CompanyInvitationClaimState = {
        phase: "verifying",
        triggerId: myTriggerId,
        slow: reduced,
        anchor: anchor ?? null,
      };
      stateRef.current = verifyingState;
      setState(verifyingState);
      setAnnouncement(isEnRef.current ? "Invitation received, verifying…" : "已收到口令，正在验证…");

      if (!reduced && typeof window !== "undefined") {
        slowTimerRef.current = window.setTimeout(() => {
          slowTimerRef.current = null;
          if (!mountedRef.current || epochRef.current !== myEpoch) return;
          if (stateRef.current.phase !== "verifying") return;
          const nextSlowState: CompanyInvitationClaimState = {
            ...stateRef.current,
            slow: true,
          };
          stateRef.current = nextSlowState;
          setState(nextSlowState);
        }, SLOW_STATUS_MS);
      }

      void claimCompanyAccess(COMPANY_INVITATION, controller.signal)
        .then((result) => {
          if (
            controller.signal.aborted ||
            epochRef.current !== myEpoch ||
            !mountedRef.current ||
            !enabledRef.current ||
            blockedRef.current
          ) {
            return;
          }
          clearTimers();
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          if (result.accepted !== true || !hasCompanyAccess(result.state)) {
            const message = isEnRef.current
              ? "Could not activate access. Try again."
              : "未能完成验证，请重试。";
            const errorState: CompanyInvitationClaimState = { phase: "error", message };
            stateRef.current = errorState;
            setState(errorState);
            setAnnouncement("");
            return;
          }

          applyModelChannelsState(result.state);
          const targetTrigger = triggerElRef.current;
          triggerElRef.current = null;
          setAnnouncement(
            isEnRef.current ? "Verified. Badge opened." : "验证通过，已打开工牌。",
          );

          const successAt =
            typeof performance !== "undefined" ? performance.now() : Date.now();
          recentSuccessUntilRef.current = successAt + DUPLICATE_SUCCESS_GUARD_MS;

          if (prefersReducedMotion()) {
            const idle: CompanyInvitationClaimState = { phase: "idle" };
            stateRef.current = idle;
            setState(idle);
          } else {
            const startY = computeCurrentLiftY(Math.max(0, successAt - startedAt));
            const handoffState: CompanyInvitationClaimState = {
              phase: "handoff",
              triggerId: myTriggerId,
              anchor: anchor ?? null,
              startY,
            };
            stateRef.current = handoffState;
            setState(handoffState);
            handoffTimerRef.current = window.setTimeout(() => {
              handoffTimerRef.current = null;
              if (!mountedRef.current || epochRef.current !== myEpoch) return;
              if (stateRef.current.phase === "handoff") {
                const idle: CompanyInvitationClaimState = { phase: "idle" };
                stateRef.current = idle;
                setState(idle);
              }
            }, HANDOFF_DURATION_MS);
          }

          onSuccessRef.current(result.state, targetTrigger);
        })
        .catch((cause) => {
          if (
            controller.signal.aborted ||
            epochRef.current !== myEpoch ||
            !mountedRef.current ||
            !enabledRef.current
          ) {
            return;
          }
          clearTimers();
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
          const message = sanitizeClaimErrorMessage(cause, isEnRef.current);
          const errorState: CompanyInvitationClaimState = { phase: "error", message };
          stateRef.current = errorState;
          setState(errorState);
          setAnnouncement("");
        });

      return true;
    },
    [clearTimers],
  );

  const retry = useCallback(
    (retryOptions?: {
      readonly triggerEl?: HTMLElement | null | undefined;
      readonly anchor?: CompanyInvitationAnchor | null | undefined;
    }) => {
      if (stateRef.current.phase !== "error") return;
      void submit(COMPANY_INVITATION, {
        triggerEl: retryOptions?.triggerEl ?? triggerElRef.current,
        anchor: retryOptions?.anchor ?? lastAnchorRef.current,
      });
    },
    [submit],
  );

  return {
    state,
    announcement,
    submit,
    retry,
    cancel,
    dismissError,
  };
}
