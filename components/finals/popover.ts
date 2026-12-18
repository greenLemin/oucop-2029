"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

export type PopoverRole = "dialog" | "group";

export function useAnchoredMenu(
  placement: "top" | "bottom" = "bottom",
  align: "start" | "end" = "end",
) {
  const id = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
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
    const width = Math.min(panel.offsetWidth || 240, window.innerWidth - 24);
    const height = panel.offsetHeight || 220;
    const gap = 8;
    const fitsTop = rect.top - height - gap >= 12;
    const fitsBottom = rect.bottom + height + gap <= window.innerHeight - 12;
    const putTop = placement === "top" ? fitsTop || !fitsBottom : !fitsBottom && fitsTop;
    const top = putTop
      ? Math.max(12, rect.top - height - gap)
      : Math.max(12, Math.min(window.innerHeight - height - 12, rect.bottom + gap));
    const rawLeft = align === "start" ? rect.left : rect.right - width;
    const left = Math.max(12, Math.min(rawLeft, window.innerWidth - width - 12));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${Math.max(160, window.innerHeight - 24)}px`;
  }, [align, placement]);

  useEffect(() => {
    const panel = popoverRef.current;
    if (!panel) return;
    const onToggle = (event: Event) => {
      const next = (event as ToggleEvent).newState === "open";
      setOpen(next);
      if (next) requestAnimationFrame(placeFallback);
    };
    panel.addEventListener("toggle", onToggle);
    return () => panel.removeEventListener("toggle", onToggle);
  }, [placeFallback]);

  useEffect(() => {
    if (!open) return;
    const onViewportChange = () => placeFallback();
    window.addEventListener("resize", onViewportChange, { passive: true });
    window.addEventListener("scroll", onViewportChange, { passive: true, capture: true });
    return () => {
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, { capture: true });
    };
  }, [open, placeFallback]);

  const close = useCallback(() => {
    const panel = popoverRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    const hadFocus = Boolean(panel && document.activeElement && panel.contains(document.activeElement));
    if (panel?.matches(":popover-open")) {
      panel.hidePopover?.();
    }
    if (hadFocus) {
      triggerRef.current?.focus();
    }
  }, []);

  const triggerProps = {
    ref: triggerRef,
    popoverTarget: id,
    "aria-expanded": open,
    "aria-controls": id,
  };

  const popoverProps = (role: PopoverRole = "dialog") => ({
    ref: popoverRef,
    id,
    popover: "auto" as const,
    role,
    "data-placement": placement,
    "data-align": align,
  });

  return { id, triggerRef, popoverRef, open, close, triggerProps, popoverProps };
}
