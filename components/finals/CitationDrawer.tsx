"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  AlertCircle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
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
  clampPageNumber,
  DEFAULT_DRAWER_WIDTH_PCT,
  describeDrawerWidth,
  isDrawerEscapeFocus,
  mergeDocumentTotal,
  nextCitationTab,
  nextDrawerWidthPreset,
  type CitationTab,
  type DocumentTotalState,
} from "@/lib/finals/citation-navigation";
import {
  getVisibleFocusableElements,
  resolveNextTrapFocusIndex,
} from "@/hooks/use-modal-focus-trap";
import { courseApi, sourceLink } from "@/lib/finals/links";
import {
  CitationDrawerContext,
  type CitationDrawerContextValue,
  type CitationRequest,
} from "./citation-drawer-context";
import { PdfPageCanvas } from "./PdfPageCanvas";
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

const DESKTOP_QUERY = "(min-width: 1024px)";

function subscribeDesktop(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia(DESKTOP_QUERY);
  mql.addEventListener("change", callback);
  window.addEventListener("resize", callback);
  return () => {
    mql.removeEventListener("change", callback);
    window.removeEventListener("resize", callback);
  };
}

function getDesktopSnapshot() {
  if (typeof window === "undefined") return true;
  return window.matchMedia(DESKTOP_QUERY).matches;
}

function getDesktopServerSnapshot() {
  return true;
}

function hasOpenTopLayer() {
  if (typeof document === "undefined") return false;
  if (document.querySelector("dialog[open]")) return true;
  try {
    return Boolean(document.querySelector(":popover-open"));
  } catch {
    return false;
  }
}

function outsideDialog(
  event: { clientX: number; clientY: number },
  dialog: HTMLDialogElement,
) {
  const rect = dialog.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

function MobileCitationDialog({
  onClose,
  initialFocusRef,
  children,
}: {
  onClose: () => void;
  initialFocusRef: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const pointerDownOutside = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    const initial = initialFocusRef.current;
    if (initial && dialog.contains(initial)) initial.focus();
  }, [initialFocusRef]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Tab" || event.defaultPrevented) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusables = getVisibleFocusableElements(dialog);
    if (focusables.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const activeElement = document.activeElement as HTMLElement | null;
    const currentIndex =
      activeElement && dialog.contains(activeElement) ? focusables.indexOf(activeElement) : -1;
    const wrapIndex = resolveNextTrapFocusIndex(
      currentIndex,
      focusables.length,
      event.shiftKey,
    );
    if (wrapIndex !== null) {
      event.preventDefault();
      focusables[wrapIndex]?.focus();
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className={styles.mobileDialog}
      aria-modal="true"
      aria-labelledby="citation-drawer-title"
      closedby="any"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onClose}
      onPointerDown={(event) => {
        const dialog = dialogRef.current;
        pointerDownOutside.current = Boolean(
          dialog && dialog.open && outsideDialog(event, dialog),
        );
      }}
      onClick={(event) => {
        const dialog = dialogRef.current;
        if (
          dialog &&
          dialog.open &&
          pointerDownOutside.current &&
          outsideDialog(event, dialog)
        ) {
          onClose();
        }
        pointerDownOutside.current = false;
      }}
    >
      {children}
    </dialog>
  );
}

function HighlightedPageText({ text, query }: { text: string; query?: string }) {
  const trimmed = query?.trim() ?? "";
  if (!trimmed || trimmed.length < 2) return <>{text}</>;
  const lowerText = text.toLowerCase();
  const lowerQuery = trimmed.toLowerCase();
  const parts: ReactNode[] = [];
  let start = 0;
  let matchIndex = lowerText.indexOf(lowerQuery, start);
  let key = 0;
  while (matchIndex !== -1) {
    if (matchIndex > start) {
      parts.push(text.slice(start, matchIndex));
    }
    parts.push(<mark key={key++}>{text.slice(matchIndex, matchIndex + trimmed.length)}</mark>);
    start = matchIndex + trimmed.length;
    matchIndex = lowerText.indexOf(lowerQuery, start);
  }
  if (start < text.length) {
    parts.push(text.slice(start));
  }
  return <>{parts}</>;
}

const MIN_ZOOM = 70;
const MAX_ZOOM = 175;
const ZOOM_STEP = 15;

export function CitationDrawerProvider({ children }: { children: ReactNode }) {
  const isDesktop = useSyncExternalStore(
    subscribeDesktop,
    getDesktopSnapshot,
    getDesktopServerSnapshot,
  );
  const [activeCitation, setActiveCitation] = useState<CitationRequest | null>(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [totalPagesState, setTotalPagesState] = useState<DocumentTotalState>(null);
  const [tab, setTab] = useState<CitationTab>("pdf");
  const [zoom, setZoom] = useState(100);
  const [drawerWidthPct, setDrawerWidthPct] = useState(DEFAULT_DRAWER_WIDTH_PCT);
  const [widthAnnouncement, setWidthAnnouncement] = useState("");
  const [pdfUnavailable, setPdfUnavailable] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [pdfRetryKey, setPdfRetryKey] = useState(0);
  const [pageTextRetryKey, setPageTextRetryKey] = useState(0);
  const [pageTextState, setPageTextState] = useState<{
    key: string;
    data?: PageTextResponse;
    error?: string;
  } | null>(null);

  const triggerRef = useRef<HTMLElement | null>(null);
  const pendingFocusRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopCloseButtonRef = useRef<HTMLButtonElement | null>(null);
  const desktopAsideRef = useRef<HTMLElement | null>(null);
  const desktopResizeHandleRef = useRef<HTMLDivElement | null>(null);
  const desktopGroupRef = useGroupRef();
  const pdfTabRef = useRef<HTMLButtonElement | null>(null);
  const textTabRef = useRef<HTMLButtonElement | null>(null);

  const docKey = activeCitation
    ? `${activeCitation.course}::${activeCitation.documentId}`
    : "";
  const pageKey = activeCitation ? `${docKey}::${currentPage}` : "";
  const activePageText = pageTextState?.key === pageKey ? pageTextState : null;
  const totalPages = totalPagesState?.key === docKey ? totalPagesState.total : null;
  const resolvedTotalPages = totalPages ?? activePageText?.data?.totalPages ?? null;

  const closeCitation = useCallback(() => {
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger) pendingFocusRef.current = trigger;
    setWidthAnnouncement("");
    setActiveCitation(null);
  }, []);

  const openCitation = useCallback(
    (request: CitationRequest, trigger?: HTMLElement | null) => {
      const targetTrigger =
        trigger ??
        (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null);
      if (targetTrigger && !targetTrigger.closest("[data-citation-drawer]")) {
        triggerRef.current = targetTrigger;
      }
      const requestDocKey = `${request.course}::${request.documentId}`;
      const knownTotal =
        totalPagesState?.key === requestDocKey ? totalPagesState.total : null;
      const requestedPage =
        request.page && Number.isInteger(request.page) && request.page > 0 ? request.page : 1;
      const nextPage = clampPageNumber(requestedPage, knownTotal);
      pendingFocusRef.current = null;
      setActiveCitation(request);
      setCurrentPage(nextPage);
      setPageInput(String(nextPage));
      setTab("pdf");
      setPdfUnavailable(null);
    },
    [totalPagesState],
  );

  // Restore focus to the triggering pill after the drawer (and modal top layer) unmounts.
  useEffect(() => {
    if (activeCitation) return;
    const trigger = pendingFocusRef.current;
    if (!trigger) return;
    pendingFocusRef.current = null;
    if (trigger.isConnected) trigger.focus();
  }, [activeCitation]);

  // Move focus into the drawer when opened or when the desktop split view mounts after a breakpoint toggle.
  useEffect(() => {
    if (!activeCitation) return;
    const target = isDesktop ? desktopCloseButtonRef : closeButtonRef;
    const frame = window.requestAnimationFrame(() => {
      target.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeCitation, isDesktop]);

  // Desktop split view is non-modal; Escape only closes it when focus is in the drawer or resize handle.
  useEffect(() => {
    if (!activeCitation || !isDesktop) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || hasOpenTopLayer()) return;
      if (
        !isDrawerEscapeFocus(
          event.target,
          document.activeElement,
          desktopAsideRef.current,
          desktopResizeHandleRef.current,
        )
      ) {
        return;
      }
      event.preventDefault();
      closeCitation();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [activeCitation, isDesktop, closeCitation]);

  // Fetch indexed CoursePage text for Page text tab and 404 fallback
  useEffect(() => {
    void pageTextRetryKey;
    if (!activeCitation) return;
    const controller = new AbortController();
    const requestDocKey = `${activeCitation.course}::${activeCitation.documentId}`;
    const requestKey = `${requestDocKey}::${currentPage}`;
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
        setCurrentPage(clamped);
        setPageInput(String(clamped));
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
  }, [activeCitation, currentPage, pageTextRetryKey]);

  const goToPage = useCallback(
    (next: number) => {
      const clamped = clampPageNumber(next, resolvedTotalPages);
      setCurrentPage(clamped);
      setPageInput(String(clamped));
    },
    [resolvedTotalPages],
  );

  const handlePdfError = useCallback(
    (error: { status?: number; message: string }) => {
      if (!docKey) return;
      setPdfUnavailable({
        key: docKey,
        message:
          error.status === 404
            ? "This PDF hasn’t been uploaded to course storage yet. Showing the indexed page text below."
            : error.message,
      });
      setTab("text");
    },
    [docKey],
  );

  const handleRetryPdf = useCallback(() => {
    setPdfUnavailable(null);
    setPdfRetryKey((n) => n + 1);
    setTab("pdf");
    window.requestAnimationFrame(() => {
      pdfTabRef.current?.focus();
    });
  }, []);

  const handleRetryPageText = useCallback(() => {
    setPageTextState(null);
    setPageTextRetryKey((n) => n + 1);
    window.requestAnimationFrame(() => {
      textTabRef.current?.focus();
    });
  }, []);

  const handleSwitchToPageText = useCallback(() => {
    setTab("text");
    window.requestAnimationFrame(() => {
      textTabRef.current?.focus();
    });
  }, []);

  const handleTotalPages = useCallback(
    (total: number) => {
      if (!docKey || !Number.isInteger(total) || total < 1) return;
      setTotalPagesState((prev) => mergeDocumentTotal(prev, docKey, total));
      const clamped = clampPageNumber(currentPage, total);
      if (clamped !== currentPage) {
        setCurrentPage(clamped);
        setPageInput(String(clamped));
      }
    },
    [docKey, currentPage],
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
    setDrawerWidthPct(finalWidth);
    setWidthAnnouncement(
      `PDF drawer width set to ${targetPreset.label} (${targetPreset.widthPct}%).`,
    );
  }, [drawerWidthPct, desktopGroupRef]);

  const contextValue = useMemo<CitationDrawerContextValue>(
    () => ({
      activeCitation,
      currentPage,
      openCitation,
      closeCitation,
    }),
    [activeCitation, currentPage, openCitation, closeCitation],
  );

  const activePdfUnavailable = pdfUnavailable?.key === docKey ? pdfUnavailable : null;
  const resolvedTitle =
    activePageText?.data?.title || activeCitation?.label || "Course document";
  const pdfBaseUrl = activeCitation
    ? sourceLink(activeCitation.course, {
        documentId: activeCitation.documentId,
        page: null,
        label: resolvedTitle,
      })
    : "";
  const pdfPageUrl = activeCitation
    ? sourceLink(activeCitation.course, {
        documentId: activeCitation.documentId,
        page: currentPage,
        label: resolvedTitle,
      })
    : "";
  const downloadUrl = activeCitation
    ? sourceLink(
        activeCitation.course,
        {
          documentId: activeCitation.documentId,
          page: null,
          label: resolvedTitle,
        },
        true,
      )
    : "";

  const drawerContent = activeCitation ? (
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
            {activePdfUnavailable ? (
              <>
                <button
                  type="button"
                  disabled
                  className={styles.iconAction}
                  aria-label={`Download unavailable: ${resolvedTitle} PDF file is unavailable`}
                  title="Download unavailable — PDF file is unavailable"
                >
                  <Download size={16} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  disabled
                  className={styles.iconAction}
                  aria-label={`Open in new tab unavailable: ${resolvedTitle} PDF file is unavailable`}
                  title="Open in new tab unavailable — PDF file is unavailable"
                >
                  <ExternalLink size={16} aria-hidden="true" />
                </button>
              </>
            ) : (
              <>
                <a
                  href={downloadUrl}
                  download
                  className={styles.iconAction}
                  aria-label={`Download ${resolvedTitle}`}
                  title="Download PDF"
                >
                  <Download size={16} aria-hidden="true" />
                </a>
                <a
                  href={pdfPageUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={styles.iconAction}
                  aria-label={`Open ${resolvedTitle} in new tab`}
                  title="Open in new tab"
                >
                  <ExternalLink size={16} aria-hidden="true" />
                </a>
              </>
            )}
            <button
              ref={isDesktop ? desktopCloseButtonRef : closeButtonRef}
              type="button"
              className={styles.iconAction}
              aria-label="Close PDF drawer"
              title="Close (Esc)"
              onClick={closeCitation}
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

        {tab === "pdf" && (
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
        )}
      </div>

      {/* Document Stage */}
      <div className={styles.stage}>
        {activePdfUnavailable && (
          <div className={styles.recoveryNotice} role="status">
            <div className={styles.recoveryContent}>
              <AlertCircle size={16} className={styles.recoveryIcon} aria-hidden="true" />
              <span>{activePdfUnavailable.message}</span>
            </div>
            <div className={styles.recoveryActions}>
              <button
                type="button"
                className={styles.recoveryBtn}
                onClick={handleRetryPdf}
              >
                <RotateCw size={14} aria-hidden="true" />
                <span>Retry PDF</span>
              </button>
            </div>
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
                Switch to <strong>Page text</strong> to read the indexed lecture slide, or try loading the PDF again.
              </p>
              <div className={styles.errorPanelActions}>
                <button
                  type="button"
                  className={styles.recoveryBtn}
                  onClick={handleRetryPdf}
                >
                  <RotateCw size={14} aria-hidden="true" />
                  <span>Retry PDF</span>
                </button>
                <button
                  type="button"
                  className={styles.recoveryBtnSecondary}
                  onClick={handleSwitchToPageText}
                >
                  View Page text
                </button>
              </div>
            </div>
          ) : (
            <PdfPageCanvas
              pdfUrl={pdfBaseUrl}
              page={currentPage}
              zoom={zoom}
              retryKey={pdfRetryKey}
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
            <span>
              Page {currentPage}
              {resolvedTotalPages !== null ? ` of ${resolvedTotalPages}` : ""}
            </span>
          </div>
          {!activePageText ? (
            <p className={styles.textBody}>Loading indexed page text…</p>
          ) : activePageText.error ? (
            <div className={styles.textErrorState} role="alert">
              <p className={styles.textBody}>{activePageText.error}</p>
              <button
                type="button"
                className={styles.recoveryBtn}
                onClick={handleRetryPageText}
              >
                <RotateCw size={14} aria-hidden="true" />
                <span>Retry</span>
              </button>
            </div>
          ) : activePageText.data?.text?.trim() ? (
            <pre className={styles.textBody}>
              <HighlightedPageText
                text={activePageText.data.text}
                query={activeCitation.highlightQuery}
              />
            </pre>
          ) : (
            <p className={styles.textBody}>
              No selectable text was indexed for page {currentPage}.
            </p>
          )}
        </div>
      </div>
      {isDesktop && (
        <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
          {widthAnnouncement}
        </span>
      )}
    </div>
  ) : null;

  const isOpen = Boolean(activeCitation);
  const shellStyle =
    isOpen && isDesktop
      ? ({ "--citation-drawer-width": `${drawerWidthPct}%` } as CSSProperties)
      : undefined;

  return (
    <CitationDrawerContext.Provider value={contextValue}>
      <div
        className={
          styles.workspaceShell + (isOpen && isDesktop ? ` ${styles.workspaceShellOpen}` : "")
        }
        style={shellStyle}
      >
        {children}
      </div>

      {isOpen && isDesktop && (
        <div className={styles.desktopOverlay}>
          <ResizablePanelGroup
            groupRef={desktopGroupRef}
            orientation="horizontal"
            className={styles.desktopGroup}
            onLayoutChange={(layout) => {
              const pct = layout["citation-drawer-panel"];
              if (typeof pct === "number" && pct >= 25 && pct <= 75) {
                setDrawerWidthPct(pct);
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
                style={{ height: "100%", width: "100%" }}
              >
                {drawerContent}
              </aside>
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      )}

      {isOpen && !isDesktop && drawerContent && (
        <MobileCitationDialog
          onClose={closeCitation}
          initialFocusRef={closeButtonRef}
        >
          {drawerContent}
        </MobileCitationDialog>
      )}
    </CitationDrawerContext.Provider>
  );
}
