import { useCallback, useEffect, useId, useRef, useState } from "react";

export type PopoverAlign = "start" | "center" | "end";

function supportsAnchorPositioning() {
  return (
    typeof CSS !== "undefined" &&
    CSS.supports("position-area", "block-start span-inline-end") &&
    CSS.supports("anchor-name", "--chat-anchor")
  );
}

export function useAnchoredPopover<T extends HTMLElement = HTMLButtonElement>(
  align: PopoverAlign,
) {
  const id = useId();
  const anchorName = `--chat-anchor-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const triggerRef = useRef<T>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  const placeFallback = useCallback(() => {
    const trigger = triggerRef.current;
    const panel = popoverRef.current;
    if (!trigger || !panel) return;
    if (supportsAnchorPositioning()) {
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
      : Math.max(
          12,
          Math.min(window.innerHeight - height - 12, rect.bottom + gap),
        );
    const rawLeft =
      align === "start"
        ? rect.left
        : align === "center"
          ? rect.left + rect.width / 2 - width / 2
          : rect.right - width;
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
    window.addEventListener("scroll", placeFallback, {
      passive: true,
      capture: true,
    });
    return () => {
      window.removeEventListener("resize", placeFallback);
      window.removeEventListener("scroll", placeFallback, true);
    };
  }, [open, placeFallback]);

  const show = useCallback(() => {
    const panel = popoverRef.current as
      | (HTMLDivElement & { showPopover?: () => void })
      | null;
    if (!panel) return;
    if (typeof panel.showPopover === "function") {
      try {
        if (!panel.matches(":popover-open")) {
          panel.showPopover();
        }
      } catch {
        /* ignore if detached or unsupported */
      }
      requestAnimationFrame(placeFallback);
    } else {
      setOpen(true);
      requestAnimationFrame(placeFallback);
    }
  }, [placeFallback]);

  const close = useCallback(() => {
    const panel = popoverRef.current as
      | (HTMLDivElement & { hidePopover?: () => void })
      | null;
    if (panel && typeof panel.hidePopover === "function") {
      try {
        if (panel.matches(":popover-open")) {
          panel.hidePopover();
        }
      } catch {
        /* ignore */
      }
    } else {
      setOpen(false);
    }
  }, []);

  return { id, anchorName, triggerRef, popoverRef, open, show, close };
}
