import { useCallback, useEffect, useRef, useState } from "react";

export interface ScrollEdgeFadeState<T extends HTMLElement> {
  readonly ref: (node: T | null) => void;
  readonly canScrollStart: boolean;
  readonly canScrollEnd: boolean;
  readonly scrollByStep: (delta: number) => void;
}

export function useScrollEdgeFade<T extends HTMLElement = HTMLDivElement>(): ScrollEdgeFadeState<T> {
  const elementRef = useRef<T | null>(null);
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const el = elementRef.current;
    if (!el) {
      setEdges((prev) => (prev.start || prev.end ? { start: false, end: false } : prev));
      return;
    }
    const maxScroll = el.scrollWidth - el.clientWidth;
    const start = maxScroll > 2 && el.scrollLeft > 2;
    const end = maxScroll > 2 && el.scrollLeft < maxScroll - 2;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  }, []);

  const [node, setNode] = useState<T | null>(null);

  const ref = useCallback((el: T | null) => {
    elementRef.current = el;
    setNode(el);
  }, []);

  useEffect(() => {
    if (!node) return;
    measure();
    const onScroll = () => measure();
    node.addEventListener("scroll", onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => measure()) : null;
    observer?.observe(node);
    const mutationObserver =
      typeof MutationObserver === "function" ? new MutationObserver(() => measure()) : null;
    mutationObserver?.observe(node, { childList: true, subtree: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      observer?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [measure, node]);

  const scrollByStep = useCallback((delta: number) => {
    const el = elementRef.current;
    if (!el) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    el.scrollBy({ left: delta, behavior: reduced ? "auto" : "smooth" });
  }, []);

  return {
    ref,
    canScrollStart: edges.start,
    canScrollEnd: edges.end,
    scrollByStep,
  };
}
