"use client";

import type { RefObject } from "react";

export type FocusTarget =
  | RefObject<HTMLElement | null>
  | (() => HTMLElement | null)
  | HTMLElement
  | null;

/**
 * Transfers keyboard focus on the next animation frame after a state update
 * hides or unmounts the previously focused control.
 */
export function handoffFocus(
  target: FocusTarget,
  options: FocusOptions = { preventScroll: true },
): () => void {
  const frame = requestAnimationFrame(() => {
    const element =
      typeof target === "function"
        ? target()
        : target && "current" in target
          ? target.current
          : target;
    element?.focus(options);
  });
  return () => cancelAnimationFrame(frame);
}
