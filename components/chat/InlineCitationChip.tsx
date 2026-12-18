"use client";

import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from "react";
import { FileText } from "lucide-react";
import { sanitizeDisplaySnippet } from "../finals/Shared";
import { splitCitationLabel, type CitationItem } from "./citations";
import { useAnchoredMenu } from "@/hooks/use-anchored-menu";

export function shouldInterceptCitationClick(event: MouseEvent): boolean {
  return (
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey
  );
}

type Props = {
  citation: CitationItem;
  active?: boolean;
  onOpen?: (citation: CitationItem) => void;
  fallbackText?: ReactNode;
};

export function InlineCitationChip({
  citation,
  active = false,
  onOpen,
  fallbackText,
}: Props) {
  const { id, triggerRef, popoverRef, close } = useAnchoredMenu("top", "end");
  const closeTimerRef = useRef<number | null>(null);

  const parsed = splitCitationLabel(citation.label, citation.href, citation.id);
  const excerpt = citation.excerpt
    ? sanitizeDisplaySnippet(citation.excerpt)
    : "";

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  const showPreview = useCallback(() => {
    clearCloseTimer();
    const panel = popoverRef.current as
      | (HTMLDivElement & { showPopover?: () => void })
      | null;
    panel?.showPopover?.();
  }, [popoverRef]);

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      close({ restoreFocus: false });
    }, 120);
  };

  useEffect(() => {
    return () => {
      clearCloseTimer();
      close({ restoreFocus: false });
    };
  }, [close]);

  return (
    <span className="chat-inline-cite-wrap">
      <a
        ref={triggerRef as Ref<HTMLAnchorElement>}
        href={citation.href}
        className={"chat-inline-cite" + (active ? " is-active" : "")}
        aria-describedby={id}
        onMouseEnter={showPreview}
        onMouseLeave={scheduleClose}
        onFocus={showPreview}
        onBlur={scheduleClose}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            clearCloseTimer();
            close({ restoreFocus: false });
          }
        }}
        onClick={(event) => {
          if (onOpen && shouldInterceptCitationClick(event)) {
            event.preventDefault();
            clearCloseTimer();
            close({ restoreFocus: false });
            onOpen(citation);
          }
        }}
      >
        <FileText size={12} className="chat-inline-cite-icon" aria-hidden="true" />
        <span className="chat-inline-cite-label">
          {parsed.chipText || fallbackText}
        </span>
      </a>

      <div
        id={id}
        ref={popoverRef}
        popover="manual"
        role="dialog"
        aria-label="Citation preview"
        data-align="end"
        className="chat-popover chat-cite-popover"
        onMouseEnter={clearCloseTimer}
        onMouseLeave={scheduleClose}
      >
        <div className="chat-cite-popover-head">
          <span className="chat-cite-popover-title">{parsed.shortTitle}</span>
          {parsed.position ? (
            <span className="chat-cite-popover-badge">{parsed.position}</span>
          ) : null}
        </div>
        {excerpt ? (
          <p className="chat-cite-popover-excerpt">{excerpt}</p>
        ) : (
          <p className="chat-cite-popover-excerpt is-empty">
            Click to inspect this cited source in the viewer.
          </p>
        )}
      </div>
    </span>
  );
}