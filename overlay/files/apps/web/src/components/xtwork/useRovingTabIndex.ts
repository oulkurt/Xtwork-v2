import type { KeyboardEvent } from "react";

export type RovingOrientation = "horizontal" | "vertical" | "both";

export function getNextRovingIndex(
  currentIndex: number,
  count: number,
  key: string,
  orientation: RovingOrientation = "horizontal",
): number | null {
  if (count <= 0) return null;
  const isPrev =
    orientation === "both"
      ? key === "ArrowLeft" || key === "ArrowUp"
      : key === (orientation === "horizontal" ? "ArrowLeft" : "ArrowUp");
  const isNext =
    orientation === "both"
      ? key === "ArrowRight" || key === "ArrowDown"
      : key === (orientation === "horizontal" ? "ArrowRight" : "ArrowDown");
  if (isPrev) {
    return (currentIndex - 1 + count) % count;
  }
  if (isNext) {
    return (currentIndex + 1) % count;
  }
  if (key === "Home") {
    return 0;
  }
  if (key === "End") {
    return count - 1;
  }
  return null;
}

export function handleRovingKeyDown(
  event: KeyboardEvent<HTMLElement>,
  currentIndex: number,
  count: number,
  onSelect: (index: number) => void,
  orientation: RovingOrientation = "horizontal",
): boolean {
  const nextIndex = getNextRovingIndex(currentIndex, count, event.key, orientation);
  if (nextIndex === null) return false;
  event.preventDefault();
  onSelect(nextIndex);
  const parent = event.currentTarget.parentElement;
  if (parent) {
    const items = parent.querySelectorAll<HTMLElement>('[role="tab"], [role="radio"]');
    items[nextIndex]?.focus();
  }
  return true;
}
