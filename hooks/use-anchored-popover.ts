"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

export type AnchoredPopoverOptions = {
  placement?: "top" | "bottom";
  align?: "start" | "end";
  /**
   * Optional CSS selector for navigable items inside the popover panel.
   * When provided, enables ArrowDown, ArrowUp, Home, and End navigation.
   */
  itemSelector?: string;
};

export function nextMenuItemIndex(
  currentIndex: number,
  count: number,
  key: string,
): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "Home":
      return 0;
    case "End":
      return count - 1;
    case "ArrowDown":
      return currentIndex < 0 ? 0 : (currentIndex + 1) % count;
    case "ArrowUp":
      return currentIndex < 0 ? count - 1 : (currentIndex - 1 + count) % count;
    default:
      return null;
  }
}

function getNavigableItems(
  panel: HTMLElement,
  selector: string,
): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => {
      if (el.hasAttribute("disabled") || el.closest("[inert], [hidden]")) {
        return false;
      }
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden") {
        return false;
      }
      return el.getClientRects().length > 0;
    },
  );
}

function isFocusDroppedOrInside(panel: HTMLElement): boolean {
  const active = document.activeElement;
  return !active || active === document.body || panel.contains(active);
}

export function useAnchoredPopover(options: AnchoredPopoverOptions = {}) {
  const { placement = "bottom", align = "end", itemSelector } = options;
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const hadFocusInsideRef = useRef(false);
  const [open, setOpen] = useState(false);

  const placeFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = popoverRef.current;
    if (!trigger || !panel) return;
    if (
      typeof CSS !== "undefined" &&
      CSS.supports("position-area", "block-end span-inline-start")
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
      placement === "top" ? fitsTop || !fitsBottom : !fitsBottom && fitsTop;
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

  const close = useCallback(() => {
    const panel = popoverRef.current as
      (HTMLDivElement & { hidePopover?: () => void }) | null;
    const hadFocus = Boolean(
      panel && document.activeElement && panel.contains(document.activeElement),
    );
    hadFocusInsideRef.current = false;
    if (panel?.matches(":popover-open")) {
      panel.hidePopover?.();
    }
    if (hadFocus) {
      triggerRef.current?.focus();
    }
  }, []);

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
        hadFocusInsideRef.current = false;
        requestAnimationFrame(placeFallback);
      } else if (hadFocusInsideRef.current) {
        hadFocusInsideRef.current = false;
        if (isFocusDroppedOrInside(panel)) {
          triggerRef.current?.focus();
        }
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

  useEffect(() => {
    if (!open) return;
    const panel = popoverRef.current;
    const trigger = triggerRef.current;
    if (!panel) return;

    const onPanelKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!itemSelector) return;
      const items = getNavigableItems(panel, itemSelector);
      const currentIndex = items.indexOf(document.activeElement as HTMLElement);
      const nextIndex = nextMenuItemIndex(
        currentIndex,
        items.length,
        event.key,
      );
      if (nextIndex === null) return;
      event.preventDefault();
      items[nextIndex]?.focus();
    };

    const onTriggerKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (!itemSelector) return;
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = getNavigableItems(panel, itemSelector);
      const nextIndex = nextMenuItemIndex(-1, items.length, event.key);
      if (nextIndex === null) return;
      event.preventDefault();
      items[nextIndex]?.focus();
    };

    panel.addEventListener("keydown", onPanelKeyDown);
    trigger?.addEventListener("keydown", onTriggerKeyDown);
    return () => {
      panel.removeEventListener("keydown", onPanelKeyDown);
      trigger?.removeEventListener("keydown", onTriggerKeyDown);
    };
  }, [open, itemSelector, close]);

  return { id, triggerRef, popoverRef, open, close };
}
