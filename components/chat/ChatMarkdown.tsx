"use client";

import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { ExternalLink, FileText } from "lucide-react";
import { extractHighlightQuery } from "@/lib/finals/citation-navigation";
import { parseCoursePdfHref, type ParsedCoursePdfHref } from "@/lib/finals/links";
import { StatusAnnouncer } from "@/components/ui/status-announcer";
import { ScrollRegion } from "@/components/ui/scroll-region";
import { useCitationDrawer } from "../finals/citation-drawer-context";
import { cleanSourceLabel, formatCitationLabel } from "../finals/Shared";
import { remarkCitationLinks } from "./citations";
import { splitStreamingMarkdownBlocks } from "./markdown-blocks";
import {
  hasHighlightableCodeBlock,
  hasMathSyntax,
  useHighlightPlugins,
  useMathPlugins,
} from "./markdown-plugins";
import {
  shouldCaptureCitationEscape,
  shouldKeepCitationPopoverOpenOnBlur,
  shouldOpenCitationPopoverOnFocus,
} from "./citation-interaction";
import type { Message } from "./types";

export type CitationItem = NonNullable<Message["citations"]>[number];

const CITATION_HREF_RE = /^\/(?:api\/(?:finals|chat)\/|chat\/source\/)/;
const PDF_HREF_RE = /\.pdf(?:[?#]|$)/i;
const EMPTY_REHYPE_PLUGINS: NonNullable<
  ComponentProps<typeof ReactMarkdown>["rehypePlugins"]
> = [];

function CopyableCodeBlock({ children }: { children?: ReactNode }) {
  const block = useRef<HTMLPreElement>(null);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const scheduleReset = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      if (mountedRef.current) {
        setCopyStatus("idle");
      }
    }, 1600);
  };

  const handleCopy = async () => {
    if (!block.current) return;
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (!navigator.clipboard?.writeText) {
      setCopyStatus("failed");
      scheduleReset();
      return;
    }
    try {
      await navigator.clipboard.writeText(block.current.innerText);
    } catch {
      if (!mountedRef.current) return;
      setCopyStatus("failed");
      scheduleReset();
      return;
    }
    if (!mountedRef.current) return;
    setCopyStatus("copied");
    scheduleReset();
  };

  const statusMessage =
    copyStatus === "copied"
      ? "Code copied"
      : copyStatus === "failed"
        ? "Couldn't copy code"
        : "";

  return (
    <div className="chat-code">
      <button
        type="button"
        onClick={() => {
          void handleCopy();
        }}
      >
        {copyStatus === "copied"
          ? "Copied"
          : copyStatus === "failed"
            ? "Copy failed"
            : "Copy"}
      </button>
      <StatusAnnouncer srOnly message={statusMessage} />
      <ScrollRegion as="pre" ref={block} role="group" aria-label="Code block">
        {children}
      </ScrollRegion>
    </div>
  );
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractText(props?.children);
  }
  return "";
}

function CoursePdfInlineButton({
  parsedPdf,
  children,
}: {
  parsedPdf: ParsedCoursePdfHref;
  children: ReactNode;
}) {
  const { openCitation } = useCitationDrawer();
  return (
    <button
      type="button"
      className="chat-inline-cite"
      onClick={(event) =>
        openCitation(
          {
            course: parsedPdf.course,
            documentId: parsedPdf.documentId,
            page: parsedPdf.page,
            label:
              typeof children === "string"
                ? cleanSourceLabel(children)
                : undefined,
          },
          event.currentTarget,
        )
      }
    >
      {children}
    </button>
  );
}

function InlineCitationPopover({
  citation,
  children,
}: {
  citation: CitationItem;
  children: ReactNode;
}) {
  const { openCitation } = useCitationDrawer();
  const popoverId = useId();
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLSpanElement>(null);
  const closeTimerRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);
  const pointerInsideRef = useRef(false);
  const restoringFocusRef = useRef(false);
  const dismissedRef = useRef(false);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const open = pinned || hovered || focused;
  const [position, setPosition] = useState<{
    top: number;
    left: number;
    placement: "bottom" | "top";
  } | null>(null);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(() => {
    clearCloseTimer();
    setPinned(false);
    setHovered(false);
    setFocused(false);
  }, [clearCloseTimer]);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const panel = popoverRef.current;
    const panelWidth = Math.min(panel?.offsetWidth || 304, window.innerWidth - 24);
    const panelHeight = panel?.offsetHeight || 168;
    const gap = 8;
    const margin = 12;

    const fitsBelow = rect.bottom + gap + panelHeight <= window.innerHeight - margin;
    const placement: "bottom" | "top" = fitsBelow ? "bottom" : "top";
    const top = fitsBelow
      ? rect.bottom + gap
      : Math.max(margin, rect.top - gap - panelHeight);
    const left = Math.max(
      margin,
      Math.min(rect.left, window.innerWidth - panelWidth - margin),
    );
    setPosition({ top, left, placement });
  }, []);

  useEffect(() => {
    if (!open) return;
    const frame = requestAnimationFrame(updatePosition);
    const onOutsidePointer = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        pointerInsideRef.current = false;
        closeAll();
      }
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const wrapper = wrapperRef.current;
      const active = document.activeElement;
      const target = event.target as Node | null;
      const focusInside = Boolean(
        wrapper &&
          ((active && wrapper.contains(active)) ||
            (target && wrapper.contains(target))),
      );
      if (!shouldCaptureCitationEscape({ key: event.key, focusInside, pinned })) {
        // Hover-only preview: dismiss it without hijacking Escape from other UI.
        dismissedRef.current = true;
        closeAll();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      dismissedRef.current = false;
      closeAll();
      restoringFocusRef.current = true;
      triggerRef.current?.focus();
      restoringFocusRef.current = false;
    };
    window.addEventListener("resize", updatePosition, { passive: true });
    window.addEventListener("scroll", updatePosition, {
      passive: true,
      capture: true,
    });
    document.addEventListener("pointerdown", onOutsidePointer);
    document.addEventListener("keydown", onEscape, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("pointerdown", onOutsidePointer);
      document.removeEventListener("keydown", onEscape, true);
    };
  }, [open, pinned, updatePosition, closeAll]);

  useEffect(() => () => clearCloseTimer(), [clearCloseTimer]);

  const handleClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    clearCloseTimer();
    pointerDownRef.current = false;
    dismissedRef.current = false;
    if (pinned) {
      closeAll();
    } else {
      setPinned(true);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === " " || event.key === "Enter") {
      event.stopPropagation();
    }
  };

  const handleFocus = () => {
    clearCloseTimer();
    if (
      !shouldOpenCitationPopoverOnFocus({
        pointerDown: pointerDownRef.current,
        restoringFocus: restoringFocusRef.current,
      })
    )
      return;
    dismissedRef.current = false;
    setFocused(true);
  };

  const handleMouseEnter = () => {
    pointerInsideRef.current = true;
    clearCloseTimer();
    if (!dismissedRef.current) setHovered(true);
  };

  const handleMouseLeave = () => {
    pointerInsideRef.current = false;
    clearCloseTimer();
    dismissedRef.current = false;
    closeTimerRef.current = window.setTimeout(() => {
      setHovered(false);
    }, 150);
  };

  const handleBlur = (event: React.FocusEvent<HTMLSpanElement>) => {
    const nextTarget = event.relatedTarget as Node | null;
    const relatedTargetInside = Boolean(
      nextTarget && wrapperRef.current?.contains(nextTarget),
    );
    if (relatedTargetInside) return;
    setFocused(false);
    if (
      shouldKeepCitationPopoverOpenOnBlur({
        relatedTargetInside,
        pointerInside: pointerInsideRef.current,
      })
    )
      return;
    closeAll();
  };

  const parsedPdf = parseCoursePdfHref(citation.href);
  const label = formatCitationLabel(
    cleanSourceLabel(citation.label) || citation.label || "Source",
    parsedPdf?.page,
  );
  const isPdf = Boolean(parsedPdf) || PDF_HREF_RE.test(citation.href);
  const excerpt = citation.excerpt?.trim();

  return (
    <span
      ref={wrapperRef}
      className="chat-cite-anchor"
      onPointerEnter={() => {
        pointerInsideRef.current = true;
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false;
      }}
      onPointerDown={() => {
        pointerInsideRef.current = true;
      }}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onBlur={handleBlur}
    >
      <button
        ref={triggerRef}
        type="button"
        className="chat-inline-cite"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? popoverId : undefined}
        aria-label={`Citation ${citation.id}: ${label}`}
        onPointerDown={() => {
          pointerDownRef.current = true;
        }}
        onClick={handleClick}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
      >
        {children}
      </button>

      {open && (
        <span
          ref={popoverRef}
          id={popoverId}
          role="dialog"
          aria-label={`Citation preview ${citation.id}`}
          className="chat-cite-popover"
          data-placement={position?.placement ?? "bottom"}
          style={
            position
              ? { top: `${position.top}px`, left: `${position.left}px` }
              : { visibility: "hidden" }
          }
          onClick={(event) => event.stopPropagation()}
        >
          <span className="chat-cite-popover-head">
            {citation.id} · {label}
          </span>
          {excerpt ? (
            <span className="chat-cite-popover-excerpt">“{excerpt}”</span>
          ) : null}
          <span className="chat-cite-popover-foot">
            {parsedPdf ? (
              <button
                type="button"
                className="chat-cite-popover-link"
                onClick={(event) => {
                  closeAll();
                  openCitation(
                    {
                      course: parsedPdf.course,
                      documentId: parsedPdf.documentId,
                      page: parsedPdf.page,
                      label: cleanSourceLabel(citation.label) || label,
                      excerpt: excerpt || undefined,
                      highlightQuery: extractHighlightQuery(excerpt),
                    },
                    triggerRef.current ?? event.currentTarget,
                  );
                }}
              >
                <FileText size={13} aria-hidden="true" />
                <span>Open PDF</span>
              </button>
            ) : (
              <a
                href={citation.href}
                className="chat-cite-popover-link"
                target="_blank"
                rel="noreferrer"
              >
                <span>{isPdf ? "Open PDF" : "Open source"}</span>
                <ExternalLink size={13} aria-hidden="true" />
              </a>
            )}
          </span>
        </span>
      )}
    </span>
  );
}

export type ChatMarkdownProps = {
  text: string;
  citations?: Message["citations"];
  inline?: boolean;
  highlight?: boolean;
  streaming?: boolean;
  className?: string;
};

type MarkdownBlockProps = {
  content: string;
  remarkPlugins: NonNullable<ComponentProps<typeof ReactMarkdown>["remarkPlugins"]>;
  rehypePlugins: NonNullable<ComponentProps<typeof ReactMarkdown>["rehypePlugins"]>;
  components: Components;
};

const DISALLOWED_MARKDOWN_ELEMENTS = ["img"];

export const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
  content,
  remarkPlugins,
  rehypePlugins,
  components,
}: MarkdownBlockProps) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      disallowedElements={DISALLOWED_MARKDOWN_ELEMENTS}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
});

export const ChatMarkdown = memo(function ChatMarkdown({
  text,
  citations,
  inline = false,
  highlight = false,
  streaming = false,
  className,
}: ChatMarkdownProps) {
  const mathPlugins = useMathPlugins(hasMathSyntax(text));
  const highlightPlugins = useHighlightPlugins(
    highlight && hasHighlightableCodeBlock(text),
  );

  const remarkPlugins = useMemo(() => {
    const plugins: NonNullable<
      ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
    > = [remarkGfm];
    if (mathPlugins) {
      plugins.push(mathPlugins.remarkMath);
    }
    plugins.push([remarkCitationLinks, citations ?? []] as [
      typeof remarkCitationLinks,
      NonNullable<Message["citations"]>,
    ]);
    return plugins;
  }, [citations, mathPlugins]);

  const rehypePluginsPlain = useMemo(
    () => (mathPlugins ? [mathPlugins.rehypeKatex] : EMPTY_REHYPE_PLUGINS),
    [mathPlugins],
  );

  const rehypePlugins = useMemo(() => {
    if (!highlightPlugins) return rehypePluginsPlain;
    return mathPlugins
      ? [mathPlugins.rehypeKatex, highlightPlugins.rehypeHighlight]
      : [highlightPlugins.rehypeHighlight];
  }, [highlightPlugins, mathPlugins, rehypePluginsPlain]);

  const components = useMemo<Components>(() => {
    const byId = new Map<string, CitationItem>();
    const byHref = new Map<string, CitationItem>();
    for (const c of citations ?? []) {
      byId.set(c.id.toUpperCase(), c);
      byHref.set(c.href, c);
    }

    const mapped: Components = {
      a: ({ href, children }) => {
        const isCitation = Boolean(href && CITATION_HREF_RE.test(href));
        if (isCitation && href) {
          const textId = /^\[(S\d+)\]$/i.exec(extractText(children).trim())?.[1];
          const match =
            (textId ? byId.get(textId.toUpperCase()) : undefined) ??
            byHref.get(href);
          if (match) {
            return (
              <InlineCitationPopover citation={match}>
                {children}
              </InlineCitationPopover>
            );
          }
        }
        const parsedPdf = parseCoursePdfHref(href);
        if (parsedPdf) {
          return (
            <CoursePdfInlineButton parsedPdf={parsedPdf}>
              {children}
            </CoursePdfInlineButton>
          );
        }
        return (
          <a
            href={href}
            className={isCitation ? "chat-inline-cite" : undefined}
            target={
              isCitation || PDF_HREF_RE.test(href ?? "") ? "_blank" : undefined
            }
            rel="noreferrer"
          >
            {children}
          </a>
        );
      },
    };

    if (inline) {
      mapped.p = ({ children }) => <span>{children}</span>;
    } else {
      mapped.pre = ({ children }) => (
        <CopyableCodeBlock>{children}</CopyableCodeBlock>
      );
      mapped.table = ({ children }) => (
        <ScrollRegion
          className="chat-markdown-table"
          role="group"
          aria-label="Table"
        >
          <table>{children}</table>
        </ScrollRegion>
      );
    }

    return mapped;
  }, [citations, inline]);

  const streamedBlocks = useMemo(
    () => (streaming && !inline ? splitStreamingMarkdownBlocks(text) : null),
    [streaming, inline, text],
  );

  const rendered = streamedBlocks ? (
    <>
      {streamedBlocks.completed.map((block, index) => (
        <MemoizedMarkdownBlock
          key={index}
          content={block}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          components={components}
        />
      ))}
      {streamedBlocks.tail ? (
        <MemoizedMarkdownBlock
          key="tail"
          content={streamedBlocks.tail}
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePluginsPlain}
          components={components}
        />
      ) : null}
    </>
  ) : (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      disallowedElements={DISALLOWED_MARKDOWN_ELEMENTS}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );

  if (!className) return rendered;
  return inline ? (
    <span className={className}>{rendered}</span>
  ) : (
    <div className={className}>{rendered}</div>
  );
});
