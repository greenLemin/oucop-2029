"use client";

import { useEffect, useRef } from "react";
import type { RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "summary",
  "[contenteditable]:not([contenteditable='false'])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export type FocusableCandidate = {
  disabled: boolean;
  hidden: boolean;
  inert: boolean;
  tabIndex: number;
  display: string;
  visibility: string;
  hasLayout: boolean;
};

export function isEligibleFocusable(candidate: FocusableCandidate): boolean {
  return (
    !candidate.disabled &&
    !candidate.hidden &&
    !candidate.inert &&
    candidate.tabIndex >= 0 &&
    candidate.display !== "none" &&
    candidate.visibility !== "hidden" &&
    candidate.visibility !== "collapse" &&
    candidate.hasLayout
  );
}

export function getVisibleFocusableElements(
  container: HTMLElement,
): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  ).filter((el) => {
    const style = window.getComputedStyle(el);
    const disabled = el.hasAttribute("disabled") || el.matches(":disabled");
    return isEligibleFocusable({
      disabled,
      hidden: Boolean(el.closest("[hidden]")),
      inert: Boolean(el.closest("[inert]")),
      tabIndex: el.tabIndex,
      display: style.display,
      visibility: style.visibility,
      hasLayout: el.getClientRects().length > 0,
    });
  });
}

export function resolveNextTrapFocusIndex(
  currentIndex: number,
  count: number,
  shiftKey: boolean,
): number | null {
  if (count <= 0) return null;
  if (shiftKey) {
    return currentIndex <= 0 || currentIndex >= count ? count - 1 : null;
  }
  return currentIndex < 0 || currentIndex >= count - 1 ? 0 : null;
}

export function wrapModalTabFocus(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "defaultPrevented" | "preventDefault">,
  container: HTMLElement | null,
): boolean {
  if (event.key !== "Tab" || event.defaultPrevented || !container) return false;
  const focusables = getVisibleFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return true;
  }

  const activeEl = document.activeElement as HTMLElement | null;
  const currentIndex =
    activeEl && container.contains(activeEl)
      ? focusables.indexOf(activeEl)
      : -1;
  const wrapIndex = resolveNextTrapFocusIndex(
    currentIndex,
    focusables.length,
    event.shiftKey,
  );
  if (wrapIndex !== null) {
    event.preventDefault();
    focusables[wrapIndex]?.focus();
    return true;
  }
  return false;
}

function hasExternalOpenDialog(container: HTMLElement): boolean {
  const dialogs = document.querySelectorAll<HTMLDialogElement>("dialog[open]");
  for (const dialog of dialogs) {
    if (!container.contains(dialog)) return true;
  }
  return false;
}

export function useModalFocusTrap({
  active,
  containerRef,
  initialFocusRef,
  returnFocusRef,
  onEscape,
  inertSelectors = [],
}: {
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onEscape?: () => void;
  inertSelectors?: readonly string[];
}) {
  const wasActiveRef = useRef(false);
  const onEscapeRef = useRef(onEscape);
  const inertKey = inertSelectors.join("\0");

  // Keep the latest Escape handler without re-running trap setup, which would
  // otherwise steal focus back to the initial target on every parent render.
  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) {
      if (wasActiveRef.current) {
        wasActiveRef.current = false;
        returnFocusRef?.current?.focus();
      }
      return;
    }

    const firstActivation = !wasActiveRef.current;
    wasActiveRef.current = true;
    const container = containerRef.current;
    if (!container) return;

    const inertRecords: { el: HTMLElement; prev: boolean }[] = [];
    const selectors = inertKey ? inertKey.split("\0") : [];
    for (const selector of selectors) {
      for (const el of document.querySelectorAll<HTMLElement>(selector)) {
        if (container.contains(el)) continue;
        inertRecords.push({ el, prev: el.inert });
        el.inert = true;
      }
    }

    if (firstActivation) {
      const initialTarget =
        initialFocusRef?.current ?? getVisibleFocusableElements(container)[0];
      initialTarget?.focus();
    }

    return () => {
      for (const { el, prev } of inertRecords) {
        el.inert = prev;
      }
    };
  }, [active, containerRef, initialFocusRef, returnFocusRef, inertKey]);

  useEffect(() => {
    if (!active) return;

    const onKeyDown = (event: KeyboardEvent) => {
      const container = containerRef.current;
      if (!container || hasExternalOpenDialog(container)) return;

      if (event.key === "Escape") {
        if (
          event.defaultPrevented ||
          container.querySelector(":popover-open")
        ) {
          return;
        }
        const handleEscape = onEscapeRef.current;
        if (handleEscape) {
          event.preventDefault();
          handleEscape();
        }
        return;
      }

      wrapModalTabFocus(event, container);
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [active, containerRef]);
}
