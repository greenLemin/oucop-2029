"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  AlertCircle,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  X,
} from "lucide-react";
import { Group as ResizablePanelGroup, Panel as ResizablePanel, Separator as ResizableSeparator } from "react-resizable-panels";
import { courseApi, sourceLink } from "@/lib/finals/links";
import { PdfPageCanvas } from "./PdfPageCanvas";
import styles from "./CitationDrawer.module.css";

export type CitationRequest = {
  course: string;
  documentId: string;
  page?: number | null;
  label?: string;
  highlightQuery?: string;
};

type PageTextResponse = {
  documentId: string;
  title: string;
  page: number;
  totalPages: number;
  text: string;
};

type CitationDrawerContextValue = {
  activeCitation: CitationRequest | null;
  currentPage: number;
  openCitation: (request: CitationRequest, trigger?: HTMLElement | null) => void;
  closeCitation: () => void;
};

const CitationDrawerContext = createContext<CitationDrawerContextValue | null>(null);

const DESKTOP_QUERY = "(min-width: 1024px)";

function subscribeDesktop(callback: () => void) {
  if (typeof window === "undefined") return () => {};
  const mql = window.matchMedia(DESKTOP_QUERY);
  mql.addEventListener("change", callback);
  return () => mql.removeEventListener("change", callback);
}

function getDesktopSnapshot() {
  if (typeof window === "undefined") return true;
  return window.matchMedia(DESKTOP_QUERY).matches;
}

function getDesktopServerSnapshot() {
  return true;
}

export function useCitationDrawer(): CitationDrawerContextValue {
  const ctx = useContext(CitationDrawerContext);
  if (!ctx) {
    return {
      activeCitation: null,
      currentPage: 1,
      openCitation: () => {},
      closeCitation: () => {},
    };
  }
  return ctx;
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
  const [totalPages, setTotalPages] = useState<number | null>(null);
  const [tab, setTab] = useState<"pdf" | "text">("pdf");
  const [zoom, setZoom] = useState(100);
  const [drawerWidthPct, setDrawerWidthPct] = useState(48);
  const [pdfUnavailable, setPdfUnavailable] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [pageTextState, setPageTextState] = useState<{
    key: string;
    data?: PageTextResponse;
    error?: string;
  } | null>(null);

  const triggerRef = useRef<HTMLElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);

  const closeCitation = useCallback(() => {
    setActiveCitation(null);
    const trigger = triggerRef.current;
    triggerRef.current = null;
    if (trigger && trigger.isConnected) {
      window.requestAnimationFrame(() => {
        trigger.focus();
      });
    }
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
      const nextPage =
        request.page && Number.isInteger(request.page) && request.page > 0 ? request.page : 1;
      setActiveCitation(request);
      setCurrentPage(nextPage);
      setPageInput(String(nextPage));
      setTotalPages(null);
      setTab("pdf");
      setPdfUnavailable(null);
    },
    [],
  );

  // Move focus into the drawer when opened
  useEffect(() => {
    if (!activeCitation) return;
    const frame = window.requestAnimationFrame(() => {
      closeButtonRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeCitation]);

  // Escape key closes drawer
  useEffect(() => {
    if (!activeCitation) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeCitation();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeCitation, closeCitation]);

  const docKey = activeCitation
    ? `${activeCitation.course}::${activeCitation.documentId}`
    : "";
  const pageKey = activeCitation ? `${docKey}::${currentPage}` : "";

  // Fetch indexed CoursePage text for Page text tab and 404 fallback
  useEffect(() => {
    if (!activeCitation) return;
    const controller = new AbortController();
    const requestKey = `${activeCitation.course}::${activeCitation.documentId}::${currentPage}`;
    const url =
      courseApi(activeCitation.course) +
      "?" +
      new URLSearchParams({
        view: "page",
        document: activeCitation.documentId,
        page: String(currentPage),
      }).toString();

    fetch(url, { signal: controller.signal })
      .then(async (res) => {
        const body = (await res.json()) as PageTextResponse | { error?: string };
        if (!res.ok) {
          const errMsg = "error" in body && body.error ? body.error : "Indexed page text is unavailable.";
          setPageTextState({ key: requestKey, error: errMsg });
          return;
        }
        const data = body as PageTextResponse;
        setPageTextState({ key: requestKey, data });
        setTotalPages((prev) => prev ?? data.totalPages);
      })
      .catch((cause) => {
        if (controller.signal.aborted) return;
        setPageTextState({
          key: requestKey,
          error: cause instanceof Error ? cause.message : "Could not load indexed page text.",
        });
      });

    return () => controller.abort();
  }, [activeCitation, currentPage]);

  const goToPage = useCallback(
    (next: number) => {
      const max = totalPages ?? 9999;
      const clamped = Math.max(1, Math.min(max, Math.floor(next)));
      setCurrentPage(clamped);
      setPageInput(String(clamped));
    },
    [totalPages],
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

  const handleTotalPages = useCallback((total: number) => {
    setTotalPages(total);
  }, []);

  const contextValue = useMemo<CitationDrawerContextValue>(
    () => ({
      activeCitation,
      currentPage,
      openCitation,
      closeCitation,
    }),
    [activeCitation, currentPage, openCitation, closeCitation],
  );

  const activePageText = pageTextState?.key === pageKey ? pageTextState : null;
  const activePdfUnavailable = pdfUnavailable?.key === docKey ? pdfUnavailable : null;
  const resolvedTitle =
    activePageText?.data?.title || activeCitation?.label || "Course document";
  const resolvedTotalPages = totalPages ?? activePageText?.data?.totalPages ?? null;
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
          <div className={styles.tablist} role="tablist" aria-label="Document view mode">
            <button
              type="button"
              role="tab"
              id="citation-tab-pdf"
              aria-selected={tab === "pdf"}
              aria-controls="citation-panel-pdf"
              className={styles.tabBtn}
              onClick={() => setTab("pdf")}
            >
              PDF
            </button>
            <button
              type="button"
              role="tab"
              id="citation-tab-text"
              aria-selected={tab === "text"}
              aria-controls="citation-panel-text"
              className={styles.tabBtn}
              onClick={() => setTab("text")}
            >
              Page text
            </button>
          </div>

          <div className={styles.divider} aria-hidden="true" />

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
          <button
            ref={closeButtonRef}
            type="button"
            className={styles.iconAction}
            aria-label="Close PDF drawer"
            title="Close (Esc)"
            onClick={closeCitation}
          >
            <X size={16} aria-hidden="true" />
          </button>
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
            <AlertCircle size={16} className={styles.recoveryIcon} aria-hidden="true" />
            <span>{activePdfUnavailable.message}</span>
          </div>
        )}

        {tab === "pdf" ? (
          <div
            id="citation-panel-pdf"
            role="tabpanel"
            aria-labelledby="citation-tab-pdf"
            style={{ width: "100%", display: "flex", justifyContent: "center" }}
          >
            {activePdfUnavailable ? (
              <div className={styles.loadingState}>
                Switch to <strong>Page text</strong> to read the indexed lecture slide.
              </div>
            ) : (
              <PdfPageCanvas
                pdfUrl={pdfBaseUrl}
                page={currentPage}
                zoom={zoom}
                onTotalPages={handleTotalPages}
                onLoadError={handlePdfError}
              />
            )}
          </div>
        ) : (
          <div
            id="citation-panel-text"
            role="tabpanel"
            aria-labelledby="citation-tab-text"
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
              <p className={styles.textBody}>{activePageText.error}</p>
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
        )}
      </div>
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
              defaultSize="52%"
              minSize="32%"
              maxSize="72%"
              className={styles.spacerPanel}
            >
              <div aria-hidden="true" />
            </ResizablePanel>

            <ResizableSeparator
              className={styles.resizeHandle}
              aria-label="Resize PDF drawer"
            >
              <div className={styles.resizePill} />
            </ResizableSeparator>

            <ResizablePanel
              id="citation-drawer-panel"
              defaultSize="48%"
              minSize="28%"
              maxSize="68%"
              className={styles.drawerPanel}
            >
              <aside
                aria-label="PDF verification drawer"
                style={{ height: "100%", width: "100%" }}
              >
                {drawerContent}
              </aside>
            </ResizablePanel>
          </ResizablePanelGroup>
        </div>
      )}

      {isOpen && !isDesktop && (
        <div
          className={styles.mobileBackdrop}
          onClick={(event) => {
            if (event.target === event.currentTarget) closeCitation();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="citation-drawer-title"
            className={styles.mobileSheet}
          >
            {drawerContent}
          </div>
        </div>
      )}
    </CitationDrawerContext.Provider>
  );
}
