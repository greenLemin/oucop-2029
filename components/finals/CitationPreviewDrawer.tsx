"use client";
/// <reference types="vite/client" />

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Download,
  ExternalLink,
  Loader2,
  Minus,
  Plus,
  RotateCw,
  X,
} from "lucide-react";
import { courseApi, sourceLink } from "@/lib/finals/links";
import { documentKindLabels } from "@/lib/finals/text";
import type { DocumentSummary } from "@/lib/finals/types";
import styles from "./CitationPreviewDrawer.module.css";

export type PreviewTarget = {
  course: string;
  documentId: string;
  page: number;
  citedPage: number | null;
  label?: string;
};

type PageTextPayload = {
  course: string;
  documentId: string;
  title: string;
  kind: string;
  page: number;
  pages: number;
  text: string;
};

type PdfJsModule = typeof import("pdfjs-dist");
type PdfDocProxy = Awaited<ReturnType<PdfJsModule["getDocument"]>["promise"]>;
type PdfRenderTask = { cancel: () => void; promise: Promise<void> };

let pdfJsPromise: Promise<PdfJsModule> | null = null;

function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfJsPromise) {
    pdfJsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]).then(([pdfjs, worker]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjs;
    });
  }
  return pdfJsPromise;
}

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

export function CitationPreviewDrawer({
  target,
  documentMeta,
  onClose,
}: {
  target: PreviewTarget | null;
  documentMeta?: DocumentSummary;
  onClose: () => void;
}) {
  if (!target) return null;
  const targetKey = `${target.course}:${target.documentId}:${target.page}:${target.citedPage ?? ""}`;
  return (
    <CitationPreviewDrawerContent
      key={targetKey}
      target={target}
      documentMeta={documentMeta}
      onClose={onClose}
    />
  );
}

function CitationPreviewDrawerContent({
  target,
  documentMeta,
  onClose,
}: {
  target: PreviewTarget;
  documentMeta?: DocumentSummary;
  onClose: () => void;
}) {
  const titleId = useId();
  const drawerRef = useRef<HTMLDivElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const wellRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pdfDocRef = useRef<PdfDocProxy | null>(null);
  const renderTaskRef = useRef<PdfRenderTask | null>(null);

  const [page, setPage] = useState(target.page);
  const [draftPageInput, setDraftPageInput] = useState<string | null>(null);
  const [totalPages, setTotalPages] = useState(documentMeta?.pages ?? 0);
  const [zoom, setZoom] = useState<number>(1);
  const [wellWidth, setWellWidth] = useState<number>(580);
  const [textExpanded, setTextExpanded] = useState(false);
  const [retryTick, setRetryTick] = useState(0);
  const [renderedPage, setRenderedPage] = useState<number | null>(null);

  const pdfKey = `${target.course}:${target.documentId}:${retryTick}`;
  const [pdfRecord, setPdfRecord] = useState<{
    key: string;
    status: "ready" | "error";
    error?: string;
  } | null>(null);
  const pdfStatus = pdfRecord?.key === pdfKey ? pdfRecord.status : "loading";
  const pdfError = pdfRecord?.key === pdfKey ? (pdfRecord.error ?? "") : "";

  const pageTextKey = `${target.course}:${target.documentId}:${page}`;
  const [pageTextRecord, setPageTextRecord] = useState<{
    key: string;
    status: "ready" | "error";
    data?: PageTextPayload;
  } | null>(null);
  const pageTextStatus =
    pageTextRecord?.key === pageTextKey ? pageTextRecord.status : "loading";
  const pageTextData =
    pageTextRecord?.key === pageTextKey ? pageTextRecord.data : undefined;

  // Body scroll lock + focus capture/restoration.
  useEffect(() => {
    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const raf = requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(raf);
      document.body.style.overflow = prevOverflow;
      const previous = previousFocusRef.current;
      if (previous && previous.isConnected) {
        previous.focus();
      }
    };
  }, []);

  // Track viewer well width so the rendered PDF fits cleanly without horizontal overflow.
  useEffect(() => {
    const el = wellRef.current;
    if (!el) return;
    const updateWidth = () => {
      const style = window.getComputedStyle(el);
      const padX =
        (Number.parseFloat(style.paddingLeft) || 0) +
        (Number.parseFloat(style.paddingRight) || 0);
      const available = Math.max(240, el.clientWidth - padX);
      setWellWidth(available);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const goToPage = useCallback(
    (next: number) => {
      const upper = totalPages > 0 ? totalPages : Number.MAX_SAFE_INTEGER;
      const clamped = Math.max(1, Math.min(upper, Math.trunc(next)));
      setDraftPageInput(null);
      setPage(clamped);
    },
    [totalPages],
  );

  // Keyboard handling: Escape to close, Tab trap, ArrowLeft/ArrowRight page nav.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }

      if (event.key === "Tab") {
        const container = drawerRef.current;
        if (!container) return;
        const focusable = Array.from(
          container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        ).filter((el) => el.offsetParent !== null);
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (event.shiftKey) {
          if (!active || active === first || !container.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !container.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      const tag = (event.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (event.key === "ArrowLeft" && page > 1) {
        event.preventDefault();
        goToPage(page - 1);
      } else if (event.key === "ArrowRight" && (totalPages === 0 || page < totalPages)) {
        event.preventDefault();
        goToPage(page + 1);
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, page, totalPages, goToPage]);

  // Fetch extracted page text immediately on open and page change.
  useEffect(() => {
    const controller = new AbortController();
    const url = `${courseApi(target.course)}/file/${encodeURIComponent(target.documentId)}/page/${page}`;
    void fetch(url, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error("Could not load extracted page text.");
        return (await res.json()) as PageTextPayload;
      })
      .then((data) => {
        if (controller.signal.aborted) return;
        setPageTextRecord({ key: pageTextKey, status: "ready", data });
        if (data.pages > 0) {
          setTotalPages((current) => (current > 0 ? current : data.pages));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setPageTextRecord({ key: pageTextKey, status: "error" });
        }
      });
    return () => controller.abort();
  }, [target.course, target.documentId, page, pageTextKey]);

  // Dynamically load pdfjs-dist and open the PDF document via byte-range streaming.
  useEffect(() => {
    let cancelled = false;
    const pdfUrl = `${courseApi(target.course)}/file/${encodeURIComponent(target.documentId)}`;
    let loadingTask: ReturnType<PdfJsModule["getDocument"]> | null = null;

    void loadPdfJs()
      .then((pdfjs) => {
        if (cancelled) return;
        loadingTask = pdfjs.getDocument({
          url: pdfUrl,
          disableAutoFetch: true,
          disableStream: false,
          rangeChunkSize: 65536,
        });
        return loadingTask.promise;
      })
      .then((doc) => {
        if (!doc) return;
        if (cancelled) {
          void doc.cleanup();
          return;
        }
        pdfDocRef.current = doc;
        setTotalPages(doc.numPages);
        setPage((current) => Math.max(1, Math.min(doc.numPages, current)));
        setPdfRecord({ key: pdfKey, status: "ready" });
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        const message =
          cause instanceof Error && cause.message
            ? cause.message
            : "PDF binary is currently unavailable.";
        setPdfRecord({ key: pdfKey, status: "error", error: message });
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }
      if (loadingTask) {
        void loadingTask.destroy();
      }
      if (pdfDocRef.current) {
        const doc = pdfDocRef.current;
        pdfDocRef.current = null;
        void doc.cleanup();
      }
    };
  }, [target.course, target.documentId, pdfKey]);

  // Render the active page onto the canvas when document, page, zoom, or container width changes.
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (pdfStatus !== "ready" || !doc || !canvas) return;

    let cancelled = false;
    const targetPage = Math.max(1, Math.min(doc.numPages, page));

    if (renderTaskRef.current) {
      renderTaskRef.current.cancel();
      renderTaskRef.current = null;
    }

    void doc
      .getPage(targetPage)
      .then((pdfPage) => {
        if (cancelled) return;
        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const fitWidth = Math.min(wellWidth, 620);
        const fitScale = Math.max(0.35, fitWidth / baseViewport.width);
        const scale = fitScale * zoom;
        const viewport = pdfPage.getViewport({ scale });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        canvas.width = Math.ceil(viewport.width * dpr);
        canvas.height = Math.ceil(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const context = canvas.getContext("2d");
        if (!context) return;
        context.setTransform(dpr, 0, 0, dpr, 0, 0);

        const task = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport,
        }) as unknown as PdfRenderTask;
        renderTaskRef.current = task;
        return task.promise;
      })
      .then(() => {
        if (!cancelled) {
          setRenderedPage(targetPage);
        }
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        if (
          cause &&
          typeof cause === "object" &&
          "name" in cause &&
          (cause as { name?: string }).name === "RenderingCancelledException"
        ) {
          return;
        }
        setPdfRecord({ key: pdfKey, status: "error", error: "Could not render this PDF page." });
      });

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        renderTaskRef.current.cancel();
        renderTaskRef.current = null;
      }
    };
  }, [pdfStatus, pdfKey, page, zoom, wellWidth]);

  const title = pageTextData?.title || documentMeta?.title || target.label || target.documentId;
  const kindKey = pageTextData?.kind || documentMeta?.kind || "";
  const kindLabel = documentKindLabels[kindKey] ?? "Course PDF";
  const effectivePages = totalPages || pageTextData?.pages || documentMeta?.pages || 0;
  const pageCountLabel = effectivePages > 0 ? `${page} of ${effectivePages}` : `${page}`;
  const isCitedPage = target.citedPage !== null && page === target.citedPage;
  const subtitle = `${kindLabel} · ${isCitedPage ? "Cited page" : "Page"} ${pageCountLabel}`;

  const openHref = sourceLink(target.course, {
    documentId: target.documentId,
    page,
    label: title,
  });
  const downloadHref = sourceLink(
    target.course,
    { documentId: target.documentId, page: null, label: title },
    true,
  );

  const zoomIndex = ZOOM_STEPS.findIndex((step) => step >= zoom - 0.001);
  const canZoomOut = zoom > ZOOM_STEPS[0];
  const canZoomIn = zoom < ZOOM_STEPS[ZOOM_STEPS.length - 1];

  const handleZoomOut = () => {
    const idx = zoomIndex > 0 ? zoomIndex - 1 : 0;
    setZoom(ZOOM_STEPS[idx]);
  };

  const handleZoomIn = () => {
    const idx =
      zoomIndex >= 0 && zoomIndex < ZOOM_STEPS.length - 1
        ? zoomIndex + 1
        : ZOOM_STEPS.length - 1;
    setZoom(ZOOM_STEPS[idx]);
  };

  const commitPageInput = () => {
    const raw = draftPageInput ?? String(page);
    const parsed = Number.parseInt(raw, 10);
    setDraftPageInput(null);
    if (Number.isInteger(parsed) && parsed >= 1) {
      goToPage(parsed);
    }
  };

  const extractedText = pageTextData?.text ?? "";
  const showFallbackCard = pdfStatus === "error" || (pdfStatus === "loading" && Boolean(extractedText));

  return (
    <>
      <div
        className={styles.scrim}
        aria-hidden="true"
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        className={styles.drawer}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-citation-drawer="open"
      >
        <header className={styles.header}>
          <div className={styles.headingCopy}>
            <h2 id={titleId} className={styles.title}>
              {title}
            </h2>
            <p className={styles.subtitle}>{subtitle}</p>
          </div>
          <div className={styles.headerActions}>
            <a
              className={styles.handoffLink}
              href={openHref}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${title} in new tab`}
            >
              <span className={styles.handoffLabelFull}>Open in new tab</span>
              <span className={styles.handoffLabelShort}>New tab</span>
              <ExternalLink size={14} aria-hidden="true" />
            </a>
            <a
              className={styles.headerIconBtn}
              href={downloadHref}
              download
              title="Download PDF"
              aria-label={`Download ${title}`}
            >
              <Download size={16} aria-hidden="true" />
            </a>
            <button
              ref={closeBtnRef}
              type="button"
              className={styles.closeBtn}
              aria-label="Close PDF preview"
              onClick={onClose}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div className={styles.toolbar} role="toolbar" aria-label="PDF page and zoom controls">
          <div className={styles.toolbarGroup}>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label="Previous page"
              disabled={page <= 1}
              onClick={() => goToPage(page - 1)}
            >
              <ChevronLeft size={17} aria-hidden="true" />
            </button>
            <form
              className={styles.pageForm}
              onSubmit={(event) => {
                event.preventDefault();
                commitPageInput();
              }}
            >
              <span>Page</span>
              <input
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                aria-label="Jump to page number"
                className={styles.pageInput}
                value={draftPageInput ?? String(page)}
                onChange={(event) => setDraftPageInput(event.target.value.replace(/[^\d]/g, ""))}
                onBlur={commitPageInput}
              />
              {effectivePages > 0 && (
                <span className={styles.pageTotal}>/ {effectivePages}</span>
              )}
            </form>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label="Next page"
              disabled={effectivePages > 0 && page >= effectivePages}
              onClick={() => goToPage(page + 1)}
            >
              <ChevronRight size={17} aria-hidden="true" />
            </button>
            {target.citedPage !== null && page !== target.citedPage && (
              <button
                type="button"
                className={styles.citedJumpBtn}
                onClick={() => goToPage(target.citedPage!)}
              >
                Cited p. {target.citedPage}
              </button>
            )}
          </div>

          <div className={styles.toolbarGroup}>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label="Zoom out"
              disabled={!canZoomOut || pdfStatus !== "ready"}
              onClick={handleZoomOut}
            >
              <Minus size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.zoomLabel}
              aria-label={`Reset zoom, current ${Math.round(zoom * 100)}%`}
              disabled={pdfStatus !== "ready"}
              onClick={() => setZoom(1)}
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              className={styles.toolBtn}
              aria-label="Zoom in"
              disabled={!canZoomIn || pdfStatus !== "ready"}
              onClick={handleZoomIn}
            >
              <Plus size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div ref={wellRef} className={styles.well}>
          {pdfStatus === "loading" && (
            <div className={styles.loadingPill} role="status">
              <Loader2 size={15} className={styles.spinner} aria-hidden="true" />
              <span>Loading PDF page {page}…</span>
            </div>
          )}

          {pdfStatus === "ready" && (
            <div
              className={styles.canvasFrame}
              data-rendered-page={renderedPage ?? undefined}
            >
              <canvas
                ref={canvasRef}
                className={styles.canvas}
                aria-label={`${title}, page ${page}`}
              />
            </div>
          )}

          {showFallbackCard && (
            <article className={styles.fallbackCard} aria-live="polite">
              {pdfStatus === "error" && (
                <div className={styles.fallbackBanner} role="alert">
                  <span className={styles.fallbackBannerCopy}>
                    <AlertTriangle size={16} aria-hidden="true" style={{ flexShrink: 0 }} />
                    <span>
                      {pdfError.includes("404") || pdfError.toLowerCase().includes("missing")
                        ? "This PDF file is currently unavailable. Showing extracted page text below."
                        : "PDF preview could not be loaded. Showing extracted page text below."}
                    </span>
                  </span>
                  <button
                    type="button"
                    className={styles.retryBtn}
                    onClick={() => setRetryTick((count) => count + 1)}
                  >
                    <RotateCw size={13} aria-hidden="true" />
                    <span>Retry PDF</span>
                  </button>
                </div>
              )}
              <div className={styles.fallbackHeader}>
                <strong>Extracted text · Page {page}</strong>
                {effectivePages > 0 && <span>Page {page} of {effectivePages}</span>}
              </div>
              <div className={styles.fallbackBody}>
                {pageTextStatus === "loading" ? (
                  <span className={styles.fallbackEmpty}>Loading extracted page text…</span>
                ) : extractedText ? (
                  extractedText
                ) : (
                  <span className={styles.fallbackEmpty}>
                    No extracted text is available for this page. Use Open in new tab or Download PDF to inspect the original file.
                  </span>
                )}
              </div>
            </article>
          )}
        </div>

        <footer className={styles.footer}>
          <button
            type="button"
            className={styles.footerToggle}
            aria-expanded={textExpanded}
            onClick={() => setTextExpanded((current) => !current)}
          >
            <span>Extracted page text (Page {page})</span>
            {textExpanded ? (
              <ChevronUp size={16} aria-hidden="true" />
            ) : (
              <ChevronDown size={16} aria-hidden="true" />
            )}
          </button>
          {textExpanded ? (
            <div className={styles.footerExpanded}>
              {pageTextStatus === "loading"
                ? "Loading extracted page text…"
                : extractedText || "No extracted text available for this page."}
            </div>
          ) : (
            <div className={styles.footerPreview}>
              {pageTextStatus === "loading"
                ? "Loading extracted page text…"
                : extractedText || "No extracted text available for this page."}
            </div>
          )}
        </footer>
      </aside>
    </>
  );
}
