"use client";

import {
  useEffect,
  useRef,
  type CSSProperties,
  type MouseEvent,
  type ReactNode,
} from "react";
import { FileText } from "lucide-react";
import { sanitizeDisplaySnippet } from "../finals/Shared";
import { splitCitationLabel, type CitationItem } from "./citations";
import { useAnchoredPopover } from "./popover";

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
  const { id, anchorName, triggerRef, popoverRef, open, show, close } =
    useAnchoredPopover<HTMLAnchorElement>("center");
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

  const openPreview = () => {
    clearCloseTimer();
    show();
  };

  const scheduleClose = () => {
    clearCloseTimer();
    closeTimerRef.current = window.setTimeout(() => {
      close();
    }, 120);
  };

  useEffect(() => {
    return () => {
      clearCloseTimer();
      close();
    };
  }, [close]);

  return (
    <span className="chat-inline-cite-wrap">
      <a
        ref={triggerRef}
        href={citation.href}
        className={"chat-inline-cite" + (active ? " is-active" : "")}
        style={{ anchorName } as CSSProperties}
        aria-describedby={open ? id : undefined}
        onMouseEnter={openPreview}
        onMouseLeave={scheduleClose}
        onFocus={openPreview}
        onBlur={scheduleClose}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            clearCloseTimer();
            close();
          }
        }}
        onClick={(event) => {
          if (onOpen && shouldInterceptCitationClick(event)) {
            event.preventDefault();
            clearCloseTimer();
            close();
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
        role="tooltip"
        data-align="center"
        className="chat-popover chat-cite-popover"
        style={{ positionAnchor: anchorName } as CSSProperties}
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
