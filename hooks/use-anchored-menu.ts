"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { handoffFocus } from "./focus-handoff";

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const ACTIVE_ITEM_SELECTOR =
  '[aria-current]:not([aria-current="false"]):not(:disabled), [aria-checked="true"]:not(:disabled), [aria-pressed="true"]:not(:disabled), .is-active:not(:disabled), .is-selected:not(:disabled)';

const MENU_ITEM_SELECTOR = "a[href], button:not(:disabled)";

function isVisible(element: HTMLElement): boolean {
  return element.offsetParent !== null || element.getClientRects().length > 0;
}

function getInitialFocusTarget(panel: HTMLElement): HTMLElement | null {
  const activeCandidates = Array.from(
    panel.querySelectorAll<HTMLElement>(ACTIVE_ITEM_SELECTOR),
  );
  const activeTarget = activeCandidates.find(
    (el) => el.matches(FOCUSABLE_SELECTOR) && isVisible(el),
  );
  if (activeTarget) return activeTarget;

  const focusables = Array.from(
    panel.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
  );
  return focusables.find(isVisible) ?? null;
}

export type ClosePopoverOptions = {
  restoreFocus?: boolean;
};

export function useAnchoredMenu(
  placement: "top" | "bottom" = "bottom",
  align: "start" | "end" = "end",
) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const hadFocusInsideRef = useRef(false);
  const suppressRestoreRef = useRef(false);

  const placeFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = popoverRef.current;
    if (!trigger || !panel) return;
    const positionAreaTest =
      placement === "top"
        ? "block-start span-inline-end"
        : "block-end span-inline-start";
    if (
      typeof CSS !== "undefined" &&
      CSS.supports("position-area", positionAreaTest)
    ) {
      panel.style.left = "";
      panel.style.top = "";
      panel.style.maxHeight = "";
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(panel.offsetWidth || 260, window.innerWidth - 24);
    const height = panel.offsetHeight || 240;
    const gap = 8;
    const fitsTop = rect.top - height - gap >= 12;
    const fitsBottom = rect.bottom + height + gap <= window.innerHeight - 12;
    const putTop =
      placement === "top"
        ? fitsTop || !fitsBottom
        : !fitsBottom && fitsTop;
    const top = putTop
      ? Math.max(12, rect.top - height - gap)
      : Math.max(
          12,
          Math.min(window.innerHeight - height - 12, rect.bottom + gap),
        );
    const rawLeft = align === "start" ? rect.left : rect.right - width;
    const left = Math.max(
      12,
      Math.min(rawLeft, window.innerWidth - width - 12),
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${Math.max(160, window.innerHeight - 24)}px`;
  }, [align, placement]);

  useEffect(() => {
    const panel = popoverRef.current;
    if (!panel) return;

    const onBeforeToggle = (event: Event) => {
      const next = (event as ToggleEvent).newState === "open";
      if (!next) {
        hadFocusInsideRef.current = Boolean(
          document.activeElement && panel.contains(document.activeElement),
        );
      }
    };

    const onToggle = (event: Event) => {
      const next = (event as ToggleEvent).newState === "open";
      setOpen(next);
      if (next) {
        suppressRestoreRef.current = false;
        requestAnimationFrame(() => {
          placeFallback();
          if (!panel.matches(":popover-open")) return;
          if (
            document.activeElement &&
            panel.contains(document.activeElement)
          ) {
            return;
          }
          const target = getInitialFocusTarget(panel);
          target?.focus({ preventScroll: true });
        });
        return;
      }

      const shouldRestore =
        hadFocusInsideRef.current && !suppressRestoreRef.current;
      hadFocusInsideRef.current = false;
      suppressRestoreRef.current = false;

      if (shouldRestore) {
        handoffFocus(() => {
          const active = document.activeElement;
          if (
            !active ||
            active === document.body ||
            active === document.documentElement ||
            panel.contains(active)
          ) {
            return triggerRef.current;
          }
          return null;
        });
      }
    };

    panel.addEventListener("beforetoggle", onBeforeToggle);
    panel.addEventListener("toggle", onToggle);
    return () => {
      panel.removeEventListener("beforetoggle", onBeforeToggle);
      panel.removeEventListener("toggle", onToggle);
    };
  }, [placeFallback]);

  useEffect(() => {
    if (!open) return;
    const onViewportChange = () => placeFallback();
    window.addEventListener("resize", onViewportChange, { passive: true });
    window.addEventListener("scroll", onViewportChange, {
      passive: true,
      capture: true,
    });
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, { capture: true });
    };
  }, [open, placeFallback]);

  const close = useCallback((options?: ClosePopoverOptions | unknown) => {
    const restoreFocus =
      typeof options === "object" &&
      options !== null &&
      "restoreFocus" in options
        ? (options as ClosePopoverOptions).restoreFocus !== false
        : true;
    const panel = popoverRef.current as
      | (HTMLDivElement & { hidePopover?: () => void })
      | null;
    const hadFocus = Boolean(
      panel && document.activeElement && panel.contains(document.activeElement),
    );
    suppressRestoreRef.current = true;
    if (panel?.matches(":popover-open")) {
      panel.hidePopover?.();
    }
    if (restoreFocus && hadFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      event.key !== "ArrowDown" &&
      event.key !== "ArrowUp" &&
      event.key !== "Home" &&
      event.key !== "End"
    ) {
      return;
    }
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(MENU_ITEM_SELECTOR),
    ).filter(isVisible);
    if (!items.length) return;
    event.preventDefault();
    const index = items.indexOf(document.activeElement as HTMLElement);
    const nextIndex =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : event.key === "ArrowDown"
            ? index < 0
              ? 0
              : (index + 1) % items.length
            : index < 0
              ? items.length - 1
              : (index - 1 + items.length) % items.length;
    items[nextIndex]?.focus({ preventScroll: true });
  }, []);

  return { id, triggerRef, popoverRef, open, close, onKeyDown };
}
