import { useCallback, useEffect, useId, useRef, useState } from "react";

export type PopoverRole = "dialog" | "group";

export function useAnchoredPopover(align: "start" | "end") {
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
      CSS.supports("position-area", "block-start span-inline-end")
    ) {
      panel.style.left = "";
      panel.style.top = "";
      panel.style.maxHeight = "";
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const width = Math.min(panel.offsetWidth || 280, window.innerWidth - 24);
    const height = panel.offsetHeight || 260;
    const gap = 8;
    const preferTop = rect.top - height - gap >= 12;
    const top = preferTop
      ? Math.max(12, rect.top - height - gap)
      : Math.max(12, Math.min(window.innerHeight - height - 12, rect.bottom + gap));
    const rawLeft = align === "start" ? rect.left : rect.right - width;
    const left = Math.max(
      12,
      Math.min(rawLeft, window.innerWidth - width - 12),
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${Math.max(160, window.innerHeight - 24)}px`;
  }, [align]);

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
    window.addEventListener("resize", placeFallback, { passive: true });
    window.addEventListener("scroll", placeFallback, { passive: true, capture: true });
    return () => {
      window.removeEventListener("resize", placeFallback);
      window.removeEventListener("scroll", placeFallback, true);
    };
  }, [open, placeFallback]);

  const close = useCallback(() => {
    const panel = popoverRef.current as
      | (HTMLDivElement & { hidePopover?: () => void })
      | null;
    if (panel?.matches(":popover-open")) {
      panel.hidePopover?.();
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
    "data-align": align,
  });

  return { id, triggerRef, popoverRef, open, close, triggerProps, popoverProps };
}
