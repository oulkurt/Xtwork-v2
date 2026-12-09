import { useEffect, useRef, useState } from "react";

export interface UseDelayedBusyOptions {
  readonly delayMs?: number;
  readonly minVisibleMs?: number;
}

export function useDelayedBusy(busy: boolean, options: UseDelayedBusyOptions = {}): boolean {
  const delayMs = options.delayMs ?? 300;
  const minVisibleMs = options.minVisibleMs ?? 500;
  const [visible, setVisible] = useState(false);
  const shownAtRef = useRef<number | null>(null);

  useEffect(() => {
    if (busy) {
      if (visible) return;
      if (delayMs <= 0) {
        shownAtRef.current = Date.now();
        setVisible(true);
        return;
      }
      const timer = window.setTimeout(() => {
        shownAtRef.current = Date.now();
        setVisible(true);
      }, delayMs);
      return () => {
        window.clearTimeout(timer);
      };
    }

    if (!visible) return;
    const elapsed = shownAtRef.current === null ? minVisibleMs : Date.now() - shownAtRef.current;
    const remaining = Math.max(0, minVisibleMs - elapsed);
    if (remaining === 0) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => {
      shownAtRef.current = null;
      setVisible(false);
    }, remaining);
    return () => {
      window.clearTimeout(timer);
    };
  }, [busy, delayMs, minVisibleMs, visible]);

  return visible;
}

export async function runWithMinDuration<T>(task: () => Promise<T>, minMs = 600): Promise<T> {
  const startedAt = Date.now();
  let result: T;
  let caughtError: unknown;
  let hasError = false;
  try {
    result = await task();
  } catch (error) {
    caughtError = error;
    hasError = true;
  }
  const remaining = Math.max(0, minMs - (Date.now() - startedAt));
  if (remaining > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, remaining);
    });
  }
  if (hasError) {
    throw caughtError;
  }
  return result!;
}
