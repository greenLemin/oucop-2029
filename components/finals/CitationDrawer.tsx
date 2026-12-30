"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import {
  ArrowLeftRight,
  Bookmark,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Download,
  ExternalLink,
  FileText,
  Layers,
  Quote,
  RotateCw,
  X,
} from "lucide-react";
import {
  Group as ResizablePanelGroup,
  Panel as ResizablePanel,
  Separator as ResizableSeparator,
  useGroupRef,
} from "react-resizable-panels";
import {
  DEFAULT_PAGE_TEXT_CACHE_LIMIT,
  LruCache,
  shouldFetchPageText,
} from "@/lib/finals/citation-cache";
import { ScrollRegion } from "@/components/ui/scroll-region";
import {
  clampPageNumber,
  describeDrawerWidth,
  findHighlightRanges,
  formatHighlightMatchLabel,
  mergeDocumentTotal,
  nextCitationTab,
  nextDrawerWidthPreset,
  resolvePageInputValue,
  type CitationTab,
  type DocumentTotalState,
} from "@/lib/finals/citation-navigation";
import { sanitizeDisplaySnippet } from "@/lib/finals/pua-symbols";
import { courseApi, sourceLink } from "@/lib/finals/links";
import {
  buildPdfBookmarkItem,
  buildPdfClipItem,
  pdfBookmarkId,
} from "@/lib/finals/pdf-study";
import { type CitationRequest } from "./citation-drawer-context";
import { MobileCitationDialog, useDesktopDrawerEscape } from "./citation-drawer-dialog";
import { PdfPageCanvas } from "./PdfPageCanvas";
import { OcclusionComposer } from "./OcclusionComposer";
import { useStudy } from "./useStudy";
import styles from "./CitationDrawer.module.css";

export { useCitationDrawer, type CitationRequest } from "./citation-drawer-context";

type PageTextResponse = {
  documentId: string;
  title: string;
  page: number;
  totalPages: number;
  text: string;
};

type PageTextErrorResponse = {
  error?: string;
  totalPages?: number;
};

export function HighlightedPageText({
  text,
  query,
  isActive = true,
  showMissNotice = false,
}: {
  text: string;
  query?: string;
  isActive?: boolean;
  showMissNotice?: boolean;
}) {
  const ranges = findHighlightRanges(text, query);
  const firstMarkRef = useRef<HTMLElement | null>(null);
  const firstRangeKey = ranges.length > 0 ? `${ranges[0].start}:${ranges[0].end}` : "";
  const hasQuery = Boolean(query?.trim());

  useEffect(() => {
    if (!isActive || !firstRangeKey) return;
    const mark = firstMarkRef.current;
    if (!mark || typeof mark.scrollIntoView !== "function") return;
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    mark.scrollIntoView({
      behavior: prefersReducedMotion ? "instant" : "smooth",
      block: "center",
    });
  }, [isActive, firstRangeKey, text]);

  if (ranges.length === 0) {
    return (
      <>
        {showMissNotice && hasQuery && (
          <div className={styles.highlightMissNotice} role="status">
            <CircleAlert size={15} className={styles.highlightMissIcon} aria-hidden="true" />
            <span>
              Exact passage could not be highlighted on this page. Compare the cited passage above
              against the page text below.
            </span>
          </div>
        )}
        <pre className={styles.textBody}>{text}</pre>
      </>
    );
  }

  const parts: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const range = ranges[i];
    if (range.start > cursor) {
      parts.push(text.slice(cursor, range.start));
    }
    parts.push(
      <mark key={i} ref={i === 0 ? firstMarkRef : undefined}>
        {text.slice(range.start, range.end)}
      </mark>,
    );
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push(text.slice(cursor));
  }
  return <pre className={styles.textBody}>{parts}</pre>;
}

const MIN_ZOOM = 70;
const MAX_ZOOM = 175;
const ZOOM_STEP = 15;

const pageTextCache = new LruCache<string, PageTextResponse>(DEFAULT_PAGE_TEXT_CACHE_LIMIT);

function DrawerOcclusionPanel({
  course,
  documentId,
  documentTitle,
  page,
  totalPages,
  onSaved,
  onCancel,
}: {
  course: string;
  documentId: string;
  documentTitle: string;
  page: number;
  totalPages: number | null;
  onSaved: (count: number) => void;
  onCancel: () => void;
}) {
  const study = useStudy(course);
  const [saveError, setSaveError] = useState("");

  return (
    <div className={styles.occlusionPanel}>
      {saveError && (
        <div className={styles.recoveryNotice} role="alert" style={{ marginBottom: "0.75rem" }}>
          <span>{saveError}</span>
        </div>
      )}
      <OcclusionComposer
        course={course}
        fixedSlide={{ documentId, documentTitle, page, totalPages }}
        saveDisabled={!study.ready}
        onSaveCards={(cards) => {
          let savedCount = 0;
          for (const card of cards) {
            if (study.save(card)) savedCount++;
          }
          if (savedCount === 0) {
            setSaveError("Could not save occlusion cards yet. Wait for study storage or retry.");
            return;
          }
          setSaveError("");
          onSaved(savedCount);
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

export type CitationDrawerProps = {
  activeCitation: CitationRequest;
  currentPage: number;
  openNonce: number;
  isDesktop: boolean;
  drawerWidthPct: number;
  onPageChange: (page: number) => void;
  onDrawerWidthChange: (widthPct: number) => void;
  onClose: () => void;
};

export default function CitationDrawer({
  activeCitation,
  currentPage,
  openNonce,
  isDesktop,
  drawerWidthPct,
  onPageChange,
  onDrawerWidthChange,
  onClose,
}: CitationDrawerProps) {
  const [pageInputState, setPageInputState] = useState<{
    nonce: number;
    page: number;
    value: string;
  }>(() => ({
    nonce: openNonce,
    page: currentPage,
    value: String(currentPage),
  }));
  const [totalPagesState, setTotalPagesState] = useState<DocumentTotalState>(null);
  const [tabState, setTabState] = useState<{ nonce: number; tab: CitationTab }>({
    nonce: openNonce,
    tab: "pdf",
  });
  const [zoom, setZoom] = useState(100);
  const [widthAnnouncementState, setWidthAnnouncementState] = useState<{
    nonce: number;
    message: string;
  } | null>(null);
  const [retryState, setRetryState] = useState({ nonce: openNonce, token: 0 });
  const [pageTextRetryState, setPageTextRetryState] = useState({ nonce: openNonce, token: 0 });
  const retryToken = retryState.nonce === openNonce ? retryState.token : 0;
  const pageTextRetryKey = pageTextRetryState.nonce === openNonce ? pageTextRetryState.token : 0;
  const [excerptDismissedState, setExcerptDismissedState] = useState<{ nonce: number } | null>(null);
  const excerptDismissed = excerptDismissedState?.nonce === openNonce;
  const [pdfUnavailable, setPdfUnavailable] = useState<{
    nonce: number;
    key: string;
    message: string;
  } | null>(null);
  const [pageTextState, setPageTextState] = useState<{
    key: string;
    data?: PageTextResponse;
    error?: string;
  } | null>(null);
  const [selectionState, setSelectionState] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const [clipFeedbackState, setClipFeedbackState] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [studyAnnouncementState, setStudyAnnouncementState] = useState<{
    nonce: number;
    message: string;
  } | null>(null);
  const [occlusionState, setOcclusionState] = useState<{
    nonce: number;
    page: number;
    open: boolean;
  } | null>(null);
  const [occlusionNotice, setOcclusionNotice] = useState<{
    nonce: number;
    message: string;
  } | null>(null);

  const study = useStudy(activeCitation.course);

  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopAsideRef = useRef<HTMLElement | null>(null);
  const desktopResizeHandleRef = useRef<HTMLDivElement | null>(null);
  const desktopGroupRef = useGroupRef();
  const pdfTabRef = useRef<HTMLButtonElement | null>(null);
  const textTabRef = useRef<HTMLButtonElement | null>(null);
  const textBodyWrapRef = useRef<HTMLDivElement | null>(null);

  const docKey = `${activeCitation.course}::${activeCitation.documentId}`;
  const pageKey = `${docKey}::${currentPage}`;
  const tab: CitationTab = tabState.nonce === openNonce ? tabState.tab : "pdf";
  const selectionScopeKey = `${openNonce}:${pageKey}:${tab}`;
  const selectedText = selectionState?.key === selectionScopeKey ? selectionState.text : "";
  const clipFeedback =
    clipFeedbackState?.key === `${openNonce}:${pageKey}` ? clipFeedbackState : null;
  const studyAnnouncement =
    studyAnnouncementState?.nonce === openNonce ? studyAnnouncementState.message : "";
  const bookmarkId = pdfBookmarkId(activeCitation.documentId, currentPage);
  const bookmarkItem = study.itemsById.get(bookmarkId);
  const isBookmarked = Boolean(bookmarkItem && !bookmarkItem.deleted);
  const pageInput = resolvePageInputValue(pageInputState, openNonce, currentPage);
  const cachedPageText = pageTextCache.peek(pageKey);
  const activePageText =
    pageTextState?.key === pageKey
      ? pageTextState
      : cachedPageText
        ? { key: pageKey, data: cachedPageText }
        : null;
  const totalPages = totalPagesState?.key === docKey ? totalPagesState.total : null;
  const resolvedTotalPages = totalPages ?? activePageText?.data?.totalPages ?? null;
  const widthAnnouncement =
    widthAnnouncementState?.nonce === openNonce ? widthAnnouncementState.message : "";

  const setTab = useCallback(
    (nextTab: CitationTab) => {
      setTabState({ nonce: openNonce, tab: nextTab });
    },
    [openNonce],
  );

  const setPageInput = useCallback(
    (value: string) => {
      setPageInputState({ nonce: openNonce, page: currentPage, value });
    },
    [currentPage, openNonce],
  );

  // Move focus into the drawer when opened or when the desktop split view mounts after a breakpoint toggle.
  useEffect(() => {
    const target = isDesktop ? desktopCloseButtonRef : closeButtonRef;
    const frame = window.requestAnimationFrame(() => {
      target.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeCitation, openNonce, isDesktop]);

  // Desktop split view is non-modal; Escape only closes it when focus is in the drawer or resize handle.
  useDesktopDrawerEscape({
    isDesktop,
    onClose,
    asideRef: desktopAsideRef,
    resizeHandleRef: desktopResizeHandleRef,
  });

  // Track text selection inside the Page text panel for Study Desk clipping.
  useEffect(() => {
    if (tab !== "text" || typeof document === "undefined") return;
    const syncSelection = () => {
      const container = textBodyWrapRef.current;
      if (!container) return;
      const selection = window.getSelection();
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
        setSelectionState((prev) => (prev?.key === selectionScopeKey ? null : prev));
        return;
      }
      const anchorInside = selection.anchorNode ? container.contains(selection.anchorNode) : false;
      const focusInside = selection.focusNode ? container.contains(selection.focusNode) : false;
      if (!anchorInside && !focusInside) return;
      const text = selection.toString().trim();
      if (text) {
        setSelectionState({ key: selectionScopeKey, text });
      } else {
        setSelectionState((prev) => (prev?.key === selectionScopeKey ? null : prev));
      }
    };
    document.addEventListener("selectionchange", syncSelection);
    return () => document.removeEventListener("selectionchange", syncSelection);
  }, [selectionScopeKey, tab]);

  // Fetch indexed CoursePage text lazily when Page text tab is active (including 404 fallback)
  useEffect(() => {
    const requestDocKey = `${activeCitation.course}::${activeCitation.documentId}`;
    const requestKey = `${requestDocKey}::${currentPage}`;
    const cached = tab === "text" ? pageTextCache.get(requestKey) : undefined;
    if (!shouldFetchPageText(true, tab, Boolean(cached))) return;

    const controller = new AbortController();
    const url =
      courseApi(activeCitation.course) +
      "?" +
      new URLSearchParams({
        view: "page",
        document: activeCitation.documentId,
        page: String(currentPage),
      }).toString();

    const applyReportedTotal = (total: number) => {
      if (!Number.isInteger(total) || total < 1) return;
      setTotalPagesState((prev) => mergeDocumentTotal(prev, requestDocKey, total));
      const clamped = clampPageNumber(currentPage, total);
      if (clamped !== currentPage) {
        onPageChange(clamped);
        setPageInputState({ nonce: openNonce, page: clamped, value: String(clamped) });
      }
    };

    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        const body = (await res.json()) as PageTextResponse | PageTextErrorResponse;
        if (controller.signal.aborted) return;
        if (!res.ok) {
          const errMsg = "error" in body && body.error ? body.error : "Indexed page text is unavailable.";
          setPageTextState({ key: requestKey, error: errMsg });
          if (
            "totalPages" in body &&
            typeof body.totalPages === "number"
          ) {
            applyReportedTotal(body.totalPages);
          }
          return;
        }
        const data = body as PageTextResponse;
        pageTextCache.set(requestKey, data);
        setPageTextState({ key: requestKey, data });
        applyReportedTotal(data.totalPages);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setPageTextState({
          key: requestKey,
          error: cause instanceof Error ? cause.message : "Could not load indexed page text.",
        });
      });

    return () => controller.abort();
  }, [activeCitation, currentPage, openNonce, onPageChange, tab, pageTextRetryKey]);

  const goToPage = useCallback(
    (next: number) => {
      const clamped = clampPageNumber(next, resolvedTotalPages);
      onPageChange(clamped);
      setPageInputState({ nonce: openNonce, page: clamped, value: String(clamped) });
    },
    [resolvedTotalPages, onPageChange, openNonce],
  );

  const handlePdfError = useCallback(
    (error: { status?: number; message: string }) => {
      setPdfUnavailable({
        nonce: openNonce,
        key: docKey,
        message:
          error.status === 404
            ? "This PDF hasn’t been uploaded to course storage yet. Showing the indexed page text below."
            : error.message,
      });
      setTab("text");
    },
    [docKey, openNonce, setTab],
  );

  const handleRetryPdf = useCallback(() => {
    setPdfUnavailable(null);
    setRetryState((current) => ({
      nonce: openNonce,
      token: (current.nonce === openNonce ? current.token : 0) + 1,
    }));
    setTab("pdf");
    window.requestAnimationFrame(() => {
      pdfTabRef.current?.focus();
    });
  }, [openNonce, setTab]);

  const handleRetryPageText = useCallback(() => {
    setPageTextState(null);
    setPageTextRetryState((current) => ({
      nonce: openNonce,
      token: (current.nonce === openNonce ? current.token : 0) + 1,
    }));
    window.requestAnimationFrame(() => {
      textTabRef.current?.focus();
    });
  }, [openNonce]);

  const handleSwitchToPageText = useCallback(() => {
    setTab("text");
    window.requestAnimationFrame(() => {
      textTabRef.current?.focus();
    });
  }, [setTab]);

  const handleTotalPages = useCallback(
    (total: number) => {
      if (!Number.isInteger(total) || total < 1) return;
      setTotalPagesState((prev) => mergeDocumentTotal(prev, docKey, total));
      const clamped = clampPageNumber(currentPage, total);
      if (clamped !== currentPage) {
        onPageChange(clamped);
        setPageInputState({ nonce: openNonce, page: clamped, value: String(clamped) });
      }
    },
    [docKey, currentPage, onPageChange, openNonce],
  );

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    current: CitationTab,
  ) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = nextCitationTab(current, event.key);
    if (!next) return;
    event.preventDefault();
    setTab(next);
    (next === "pdf" ? pdfTabRef : textTabRef).current?.focus();
  };

  const currentWidthLabel = describeDrawerWidth(drawerWidthPct);
  const nextWidthPreset = nextDrawerWidthPreset(drawerWidthPct);

  const handleCycleDrawerWidth = useCallback(() => {
    const targetPreset = nextDrawerWidthPreset(drawerWidthPct);
    const nextLayout = {
      "citation-workspace-spacer": 100 - targetPreset.widthPct,
      "citation-drawer-panel": targetPreset.widthPct,
    };
    const applied = desktopGroupRef.current?.setLayout(nextLayout);
    const appliedWidth = applied?.["citation-drawer-panel"];
    const finalWidth =
      typeof appliedWidth === "number" && appliedWidth >= 25 && appliedWidth <= 75
        ? appliedWidth
        : targetPreset.widthPct;
    onDrawerWidthChange(finalWidth);
    setWidthAnnouncementState({
      nonce: openNonce,
      message: `PDF drawer width set to ${targetPreset.label} (${targetPreset.widthPct}%).`,
    });
  }, [desktopGroupRef, drawerWidthPct, onDrawerWidthChange, openNonce]);

  const activePdfUnavailable =
    pdfUnavailable?.nonce === openNonce && pdfUnavailable.key === docKey ? pdfUnavailable : null;
  const creatingOcclusion =
    occlusionState?.nonce === openNonce && occlusionState.page === currentPage && occlusionState.open;
  const activeOcclusionNotice =
    occlusionNotice?.nonce === openNonce ? occlusionNotice.message : "";
  const resolvedTitle =
    activePageText?.data?.title || activeCitation.label || "Course document";
  const pdfBaseUrl = sourceLink(activeCitation.course, {
    documentId: activeCitation.documentId,
    page: null,
    label: resolvedTitle,
  });
  const pdfPageUrl = sourceLink(activeCitation.course, {
    documentId: activeCitation.documentId,
    page: currentPage,
    label: resolvedTitle,
  });
  const downloadUrl = sourceLink(
    activeCitation.course,
    {
      documentId: activeCitation.documentId,
      page: null,
      label: resolvedTitle,
    },
    true,
  );

  const citedPage = clampPageNumber(activeCitation.page ?? 1, resolvedTotalPages);
  const isOnCitedPage = currentPage === citedPage;
  const activeExcerpt = activeCitation.excerpt?.trim() || "";
  const showExcerptBanner = Boolean(activeExcerpt) && isOnCitedPage && !excerptDismissed;
  const sanitizedPageText = activePageText?.data?.text
    ? sanitizeDisplaySnippet(activePageText.data.text)
    : "";
  const activeHighlightQuery = isOnCitedPage
    ? activeCitation.highlightQuery?.trim() || undefined
    : undefined;
  const highlightMatchCount =
    sanitizedPageText && activeHighlightQuery
      ? findHighlightRanges(sanitizedPageText, activeHighlightQuery).length
      : null;
  const highlightMatchLabel =
    highlightMatchCount !== null ? formatHighlightMatchLabel(highlightMatchCount) : null;

  const handleToggleBookmark = () => {
    if (isBookmarked) {
      const removed = study.remove(bookmarkId);
      setStudyAnnouncementState({
        nonce: openNonce,
        message: removed
          ? `Removed bookmark for ${resolvedTitle}, page ${currentPage}.`
          : "Still loading study storage. Try again in a moment.",
      });
      return;
    }
    const item = buildPdfBookmarkItem({
      course: activeCitation.course,
      documentId: activeCitation.documentId,
      page: currentPage,
      title: resolvedTitle,
    });
    const saved = study.save(item);
    setStudyAnnouncementState({
      nonce: openNonce,
      message: saved
        ? `Bookmarked ${resolvedTitle}, page ${currentPage}.`
        : `Queued bookmark for ${resolvedTitle}, page ${currentPage}.`,
    });
  };

  const handleClipToStudyDesk = (kind: "note" | "card") => {
    const targetText = selectedText || sanitizedPageText;
    const item = buildPdfClipItem({
      kind,
      course: activeCitation.course,
      documentId: activeCitation.documentId,
      page: currentPage,
      title: resolvedTitle,
      text: targetText,
    });
    if (!item) return;
    const saved = study.save(item);
    const kindLabel = kind === "card" ? "flashcard" : "note";
    const message = saved
      ? `Saved ${kindLabel} to Study Desk with citation (p. ${currentPage})`
      : `Queued ${kindLabel} for Study Desk with citation (p. ${currentPage})`;
    setClipFeedbackState({ key: `${openNonce}:${pageKey}`, message });
    setStudyAnnouncementState({ nonce: openNonce, message: `${message}.` });
  };

  const drawerContent = (
    <div className={styles.drawerSurface} data-citation-drawer="true">
      {/* Header */}
      <header className={styles.header}>
        <div className={styles.titleGroup}>
          <FileText size={16} className={styles.titleIcon} aria-hidden="true" />
          <h2 id="citation-drawer-title" className={styles.title} title={resolvedTitle}>
            {resolvedTitle}
          </h2>
        </div>

        <div className={styles.headerActions}>
          <div
            className={styles.tablist}
            role="tablist"
            aria-label="Document view mode"
            aria-orientation="horizontal"
          >
            <button
              ref={pdfTabRef}
              type="button"
              role="tab"
              id="citation-tab-pdf"
              aria-selected={tab === "pdf"}
              aria-controls="citation-panel-pdf"
              tabIndex={tab === "pdf" ? 0 : -1}
              className={styles.tabBtn}
              onClick={() => setTab("pdf")}
              onKeyDown={(event) => handleTabKeyDown(event, "pdf")}
            >
              PDF
            </button>
            <button
              ref={textTabRef}
              type="button"
              role="tab"
              id="citation-tab-text"
              aria-selected={tab === "text"}
              aria-controls="citation-panel-text"
              tabIndex={tab === "text" ? 0 : -1}
              className={styles.tabBtn}
              onClick={() => setTab("text")}
              onKeyDown={(event) => handleTabKeyDown(event, "text")}
            >
              Page text
            </button>
          </div>

          <div className={styles.headerButtons}>
            <div className={styles.divider} aria-hidden="true" />
            {isDesktop && (
              <button
                type="button"
                className={styles.iconAction}
                aria-label={`Resize PDF drawer: current ${currentWidthLabel}, switch to ${nextWidthPreset.label} (${nextWidthPreset.widthPct}%)`}
                title={`Drawer width: ${currentWidthLabel} — switch to ${nextWidthPreset.label} (${nextWidthPreset.widthPct}%)`}
                onClick={handleCycleDrawerWidth}
              >
                <ArrowLeftRight size={16} aria-hidden="true" />
              </button>
            )}
            <a
              href={downloadUrl}
              download
              className={styles.iconAction}
              aria-label={`Download ${resolvedTitle}`}
              aria-disabled={activePdfUnavailable ? true : undefined}
              aria-describedby={
                activePdfUnavailable ? "citation-pdf-recovery-notice" : undefined
              }
              title={
                activePdfUnavailable
                  ? "Download unavailable — PDF file is unavailable"
                  : "Download PDF"
              }
              onClick={(event) => {
                if (activePdfUnavailable) event.preventDefault();
              }}
            >
              <Download size={16} aria-hidden="true" />
            </a>
            <a
              href={pdfPageUrl}
              target="_blank"
              rel="noreferrer"
              className={styles.iconAction}
              aria-label={`Open ${resolvedTitle} in new tab`}
              aria-disabled={activePdfUnavailable ? true : undefined}
              aria-describedby={
                activePdfUnavailable ? "citation-pdf-recovery-notice" : undefined
              }
              title={
                activePdfUnavailable
                  ? "Open in new tab unavailable — PDF file is unavailable"
                  : "Open in new tab"
              }
              onClick={(event) => {
                if (activePdfUnavailable) event.preventDefault();
              }}
            >
              <ExternalLink size={16} aria-hidden="true" />
            </a>
            <button
              ref={isDesktop ? desktopCloseButtonRef : closeButtonRef}
              type="button"
              className={styles.iconAction}
              aria-label="Close PDF drawer"
              title="Close (Esc)"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </div>
        </div>
      </header>

      {/* Utility Bar */}
      <div className={styles.utilityBar}>
        <div className={styles.pagerGroup}>
          <button
            type="button"
            className={styles.navBtn}
            disabled={currentPage <= 1}
            onClick={() => goToPage(currentPage - 1)}
            aria-label="Previous page"
          >
            <ChevronLeft size={14} aria-hidden="true" />
            <span>Previous</span>
          </button>

          <form
            className={styles.pageCounter}
            onSubmit={(event) => {
              event.preventDefault();
              const parsed = Number.parseInt(pageInput, 10);
              if (Number.isInteger(parsed)) goToPage(parsed);
              else setPageInput(String(currentPage));
            }}
          >
            <label htmlFor="citation-page-input" className="sr-only">
              Jump to page
            </label>
            <span>Page</span>
            <input
              id="citation-page-input"
              type="number"
              min={1}
              max={resolvedTotalPages ?? undefined}
              value={pageInput}
              onChange={(event) => setPageInput(event.target.value)}
              onBlur={() => {
                const parsed = Number.parseInt(pageInput, 10);
                if (Number.isInteger(parsed) && parsed !== currentPage) goToPage(parsed);
                else setPageInput(String(currentPage));
              }}
              className={styles.pageInput}
            />
            {resolvedTotalPages !== null && <span>of {resolvedTotalPages}</span>}
          </form>

          <button
            type="button"
            className={styles.navBtn}
            disabled={resolvedTotalPages !== null && currentPage >= resolvedTotalPages}
            onClick={() => goToPage(currentPage + 1)}
            aria-label="Next page"
          >
            <span>Next</span>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.utilityActions}>
          {tab === "pdf" && (
            <>
              {!activePdfUnavailable && (
                <button
                  type="button"
                  className={styles.occlusionBtn}
                  aria-expanded={creatingOcclusion}
                  onClick={() => {
                    setOcclusionNotice(null);
                    setOcclusionState({
                      nonce: openNonce,
                      page: currentPage,
                      open: !creatingOcclusion,
                    });
                  }}
                >
                  <Layers size={15} aria-hidden="true" />
                  <span>{creatingOcclusion ? "Close occlusion" : "Create occlusion card"}</span>
                </button>
              )}
              <div className={styles.zoomGroup} role="group" aria-label="Zoom controls">
                <button
                  type="button"
                  className={styles.zoomBtn}
                  disabled={zoom <= MIN_ZOOM}
                  onClick={() => setZoom((z) => Math.max(MIN_ZOOM, z - ZOOM_STEP))}
                  aria-label="Zoom out"
                >
                  −
                </button>
                <span className={styles.zoomLabel}>{zoom}%</span>
                <button
                  type="button"
                  className={styles.zoomBtn}
                  disabled={zoom >= MAX_ZOOM}
                  onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z + ZOOM_STEP))}
                  aria-label="Zoom in"
                >
                  +
                </button>
              </div>
            </>
          )}
          <button
            type="button"
            className={`${styles.bookmarkBtn}${isBookmarked ? ` ${styles.bookmarkBtnActive}` : ""}`}
            aria-pressed={isBookmarked}
            aria-label={
              isBookmarked
                ? `Remove bookmark for ${resolvedTitle}, page ${currentPage}`
                : `Bookmark ${resolvedTitle}, page ${currentPage}`
            }
            onClick={handleToggleBookmark}
          >
            <Bookmark
              size={15}
              fill={isBookmarked ? "currentColor" : "none"}
              aria-hidden="true"
            />
            <span>{isBookmarked ? "Bookmarked" : "Bookmark"}</span>
          </button>
        </div>
      </div>

      {/* Cited Passage Banner */}
      {showExcerptBanner && (
        <div
          className={styles.excerptBanner}
          role="region"
          aria-label="Cited passage"
        >
          <Quote size={15} className={styles.excerptIcon} aria-hidden="true" />
          <div className={styles.excerptContent}>
            <span id="citation-excerpt-label" className={styles.excerptLabel}>
              Cited passage
            </span>
            <p
              className={styles.excerptText}
              tabIndex={0}
              aria-labelledby="citation-excerpt-label"
            >
              {activeExcerpt}
            </p>
          </div>
          <button
            type="button"
            className={styles.excerptDismiss}
            aria-label="Dismiss cited passage"
            title="Dismiss cited passage"
            onClick={() => {
              setExcerptDismissedState({ nonce: openNonce });
              (tab === "pdf" ? pdfTabRef : textTabRef).current?.focus();
            }}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Document Stage */}
      <ScrollRegion
        className={styles.stage}
        role="region"
        aria-label="Document viewer"
      >
        {activePdfUnavailable && (
          <div className={styles.recoveryNotice}>
            <div
              id="citation-pdf-recovery-notice"
              className={styles.recoveryContent}
              role="status"
            >
              <CircleAlert size={16} className={styles.recoveryIcon} aria-hidden="true" />
              <span className={styles.recoveryMessage}>{activePdfUnavailable.message}</span>
            </div>
            <div className={styles.recoveryActions}>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={handleRetryPdf}
              >
                <RotateCw size={14} aria-hidden="true" />
                <span>Retry PDF</span>
              </button>
            </div>
          </div>
        )}

        {activeOcclusionNotice && (
          <div className={styles.occlusionNotice} role="status" aria-live="polite">
            <span>{activeOcclusionNotice}</span>
            <button
              type="button"
              className={styles.retryBtnSecondary}
              onClick={() => setOcclusionNotice(null)}
            >
              Dismiss
            </button>
          </div>
        )}

        <div
          id="citation-panel-pdf"
          role="tabpanel"
          aria-labelledby="citation-tab-pdf"
          hidden={tab !== "pdf"}
          className={styles.pdfPanel}
        >
          {activePdfUnavailable ? (
            <div className={styles.errorPanel}>
              <p>
                Switch to <strong>Page text</strong> to read the indexed lecture slide.
              </p>
              <div className={styles.errorPanelActions}>
                <button
                  type="button"
                  className={styles.retryBtn}
                  onClick={handleSwitchToPageText}
                >
                  View Page text
                </button>
              </div>
            </div>
          ) : creatingOcclusion ? (
            <DrawerOcclusionPanel
              course={activeCitation.course}
              documentId={activeCitation.documentId}
              documentTitle={resolvedTitle}
              page={currentPage}
              totalPages={resolvedTotalPages}
              onSaved={(count) => {
                setOcclusionState(null);
                setOcclusionNotice({
                  nonce: openNonce,
                  message: `Saved ${count} occlusion ${count === 1 ? "card" : "cards"} to Study desk.`,
                });
              }}
              onCancel={() => setOcclusionState(null)}
            />
          ) : (
            <PdfPageCanvas
              pdfUrl={pdfBaseUrl}
              page={currentPage}
              zoom={zoom}
              retryToken={retryToken}
              documentTitle={resolvedTitle}
              totalPages={resolvedTotalPages}
              onTotalPages={handleTotalPages}
              onLoadError={handlePdfError}
              onSwitchToPageText={handleSwitchToPageText}
            />
          )}
        </div>
        <div
          id="citation-panel-text"
          role="tabpanel"
          aria-labelledby="citation-tab-text"
          hidden={tab !== "text"}
          className={styles.textCard}
        >
          <div className={styles.textCardHeader}>
            <span>{resolvedTitle}</span>
            <span className={styles.textCardMeta}>
              {highlightMatchLabel && (
                <>
                  <span
                    className={
                      highlightMatchCount === 0
                        ? styles.matchCountMiss
                        : styles.matchCountHit
                    }
                  >
                    {highlightMatchLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                </>
              )}
              <span>
                Page {currentPage}
                {resolvedTotalPages !== null ? ` of ${resolvedTotalPages}` : ""}
              </span>
            </span>
          </div>
          {!activePageText ? (
            <p className={styles.textBody}>Loading indexed page text…</p>
          ) : activePageText.error ? (
            <div className={styles.textErrorState}>
              <p className={styles.textBody} role="alert">
                {activePageText.error}
              </p>
              <button
                type="button"
                className={styles.retryBtn}
                onClick={handleRetryPageText}
              >
                <RotateCw size={14} aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          ) : sanitizedPageText ? (
            <>
              <div
                className={styles.clipBar}
                role="region"
                aria-label="Save page text to Study Desk"
              >
                <div className={styles.clipBarInfo}>
                  <span className={styles.clipBarLabel}>Save to Study Desk</span>
                  <span className={styles.clipBarScope}>
                    {selectedText ? "Selected text" : `Full page (p. ${currentPage})`}
                  </span>
                </div>
                <div className={styles.clipBarActions}>
                  <button
                    type="button"
                    className={styles.clipPrimaryBtn}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleClipToStudyDesk("note")}
                  >
                    Save as note
                  </button>
                  <button
                    type="button"
                    className={styles.clipSecondaryBtn}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => handleClipToStudyDesk("card")}
                  >
                    Save as flashcard
                  </button>
                </div>
              </div>
              <div ref={textBodyWrapRef} className={styles.textBodyWrap}>
                <HighlightedPageText
                  text={sanitizedPageText}
                  query={isOnCitedPage ? activeCitation.highlightQuery : undefined}
                  isActive={tab === "text"}
                  showMissNotice={isOnCitedPage}
                />
              </div>
              {clipFeedback && (
                <div className={styles.clipConfirmation} role="status">
                  <div className={styles.clipConfirmationContent}>
                    <CheckCircle2
                      size={16}
                      className={styles.clipConfirmationIcon}
                      aria-hidden="true"
                    />
                    <span>{clipFeedback.message}</span>
                  </div>
                  <button
                    type="button"
                    className={styles.clipConfirmationDismiss}
                    aria-label="Dismiss save confirmation"
                    onClick={() => setClipFeedbackState(null)}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
              )}
            </>
          ) : (
            <p className={styles.textBody}>
              No selectable text was indexed for page {currentPage}.
            </p>
          )}
        </div>
      </ScrollRegion>
      {isDesktop && (
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {widthAnnouncement}
        </span>
      )}
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {studyAnnouncement}
      </span>
    </div>
  );

  if (isDesktop) {
    return (
      <div className={styles.desktopOverlay}>
        <ResizablePanelGroup
          groupRef={desktopGroupRef}
          orientation="horizontal"
          className={styles.desktopGroup}
          onLayoutChange={(layout) => {
            const pct = layout["citation-drawer-panel"];
            if (typeof pct === "number" && pct >= 25 && pct <= 75) {
              onDrawerWidthChange(pct);
            }
          }}
        >
          <ResizablePanel
            id="citation-workspace-spacer"
            defaultSize={`${100 - drawerWidthPct}%`}
            minSize="32%"
            maxSize="72%"
            className={styles.spacerPanel}
          >
            <div aria-hidden="true" />
          </ResizablePanel>

          <ResizableSeparator
            elementRef={desktopResizeHandleRef}
            className={styles.resizeHandle}
            aria-label="Resize PDF drawer"
          >
            <div className={styles.resizePill} />
          </ResizableSeparator>

          <ResizablePanel
            id="citation-drawer-panel"
            defaultSize={`${drawerWidthPct}%`}
            minSize="28%"
            maxSize="68%"
            className={styles.drawerPanel}
          >
            <aside
              ref={desktopAsideRef}
              tabIndex={-1}
              aria-label="PDF verification drawer"
              data-citation-drawer="true"
              style={{ height: "100%", width: "100%" }}
            >
              {drawerContent}
            </aside>
          </ResizablePanel>
        </ResizablePanelGroup>
      </div>
    );
  }

  return (
    <MobileCitationDialog
      onClose={onClose}
      initialFocusRef={closeButtonRef}
    >
      {drawerContent}
    </MobileCitationDialog>
  );
}
