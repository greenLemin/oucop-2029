/// <reference types="vite/client" />
"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, RotateCw } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import {
  DEFAULT_PDF_DOCUMENT_CACHE_LIMIT,
  PdfDocumentCache,
} from "@/lib/finals/citation-cache";
import { clampPageNumber } from "@/lib/finals/citation-navigation";
import {
  PDF_RANGE_CHUNK_SIZE,
  loadPdfjs,
  mapPdfLoadError,
  type PdfLoadError,
} from "@/lib/finals/pdf-client-loader";
import styles from "./CitationDrawer.module.css";

type LoadedDocument = {
  url: string;
  retryToken: number;
  pdf: PDFDocumentProxy;
};

const pdfDocumentCache = new PdfDocumentCache<PDFDocumentProxy>(
  DEFAULT_PDF_DOCUMENT_CACHE_LIMIT,
);

export function PdfPageCanvas({
  pdfUrl,
  page,
  zoom,
  retryToken = 0,
  documentTitle,
  totalPages,
  onTotalPages,
  onLoadError,
  onSwitchToPageText,
  overlay,
}: {
  pdfUrl: string;
  page: number;
  zoom: number;
  retryToken?: number;
  documentTitle?: string;
  totalPages?: number | null;
  onTotalPages: (total: number) => void;
  onLoadError: (error: PdfLoadError) => void;
  onSwitchToPageText?: () => void;
  overlay?: ReactNode;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const onTotalPagesRef = useRef(onTotalPages);
  const onLoadErrorRef = useRef(onLoadError);
  const [loaded, setLoaded] = useState<LoadedDocument | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [renderRetryKey, setRenderRetryKey] = useState(0);
  const [containerWidth, setContainerWidth] = useState(560);

  useEffect(() => {
    onTotalPagesRef.current = onTotalPages;
    onLoadErrorRef.current = onLoadError;
  });

  useEffect(() => {
    const node = stageRef.current;
    if (!node) return;
    const updateWidth = () => {
      const next = Math.max(260, Math.floor(node.clientWidth - 24));
      setContainerWidth((prev) => (Math.abs(prev - next) >= 4 ? next : prev));
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let cachedOnLoad = false;

    pdfDocumentCache.pin(pdfUrl);

    const existing = retryToken === 0 ? pdfDocumentCache.get(pdfUrl) : undefined;
    if (existing) {
      onTotalPagesRef.current(existing.numPages);
      return () => {
        pdfDocumentCache.unpin(pdfUrl);
      };
    }

    async function loadDocument() {
      try {
        const pdfjs = await loadPdfjs();
        if (!active) return;

        loadingTask = pdfjs.getDocument({
          url: pdfUrl,
          disableAutoFetch: true,
          disableStream: true,
          rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
        });
        const pdf = await loadingTask.promise;
        if (!active) {
          void Promise.resolve(pdf.cleanup()).catch(() => {});
          void Promise.resolve(loadingTask.destroy()).catch(() => {});
          return;
        }
        pdfDocumentCache.set(pdfUrl, pdf);
        cachedOnLoad = true;
        onTotalPagesRef.current(pdf.numPages);
        setRenderError(null);
        setLoaded({ url: pdfUrl, retryToken, pdf });
      } catch (cause) {
        if (!active) return;
        if (
          cause &&
          typeof cause === "object" &&
          "name" in cause &&
          cause.name === "AbortException"
        ) {
          return;
        }
        setLoaded(null);
        onLoadErrorRef.current(mapPdfLoadError(cause));
      }
    }

    void loadDocument();

    return () => {
      active = false;
      if (loadingTask && !cachedOnLoad) {
        void Promise.resolve(loadingTask.destroy()).catch(() => {});
      }
      pdfDocumentCache.unpin(pdfUrl);
    };
  }, [pdfUrl, retryToken]);

  const loadedDoc =
    loaded?.url === pdfUrl && loaded.retryToken === retryToken ? loaded.pdf : null;
  const cachedDoc =
    retryToken === 0 ? pdfDocumentCache.peek(pdfUrl) ?? null : null;
  const activeDoc = loadedDoc ?? cachedDoc;

  useEffect(() => {
    void renderRetryKey;
    if (!activeDoc) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;

    async function renderPage() {
      if (!activeDoc || !canvas) return;
      try {
        const safePage = clampPageNumber(page, activeDoc.numPages);
        const pdfPage = await activeDoc.getPage(safePage);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const fitScale = Math.min(2.2, containerWidth / Math.max(1, baseViewport.width));
        const displayScale = fitScale * (zoom / 100);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = pdfPage.getViewport({ scale: displayScale * dpr });

        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        canvas.style.width = `${Math.ceil(baseViewport.width * displayScale)}px`;
        canvas.style.height = `${Math.ceil(baseViewport.height * displayScale)}px`;

        const context = canvas.getContext("2d");
        if (!context) return;
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, canvas.width, canvas.height);

        renderTask = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport,
        });
        await renderTask.promise;
        if (!cancelled) {
          setRenderError(null);
        }
      } catch (cause) {
        if (cancelled) return;
        if (cause && typeof cause === "object" && "name" in cause && cause.name === "RenderingCancelledException") {
          return;
        }
        setRenderError("Could not render this page. Switch to Page text to inspect the indexed slide.");
      }
    }

    void renderPage();

    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [activeDoc, page, zoom, containerWidth, renderRetryKey]);

  const isLoading = !activeDoc;
  const trimmedTitle = documentTitle?.trim();
  const knownTotal =
    typeof totalPages === "number" && Number.isInteger(totalPages) && totalPages > 0
      ? totalPages
      : activeDoc?.numPages ?? null;
  const pageContext = knownTotal ? `page ${page} of ${knownTotal}` : `page ${page}`;
  const canvasLabel = trimmedTitle
    ? `${trimmedTitle}, ${pageContext}`
    : `Rendered PDF ${pageContext}`;

  return (
    <div ref={stageRef} className={styles.canvasWrap}>
      {isLoading && (
        <div className={styles.loadingState} role="status" aria-live="polite">
          Loading PDF page {page}…
        </div>
      )}
      {renderError && activeDoc && (
        <div className={styles.recoveryNotice}>
          <div className={styles.recoveryContent} role="alert">
            <AlertCircle size={16} className={styles.recoveryIcon} aria-hidden="true" />
            <span>{renderError}</span>
          </div>
          <div className={styles.recoveryActions}>
            <button
              type="button"
              className={styles.retryBtn}
              onClick={() => {
                setRenderError(null);
                setRenderRetryKey((key) => key + 1);
              }}
            >
              <RotateCw size={14} aria-hidden="true" />
              <span>Retry</span>
            </button>
            {onSwitchToPageText && (
              <button
                type="button"
                className={styles.retryBtnSecondary}
                onClick={onSwitchToPageText}
              >
                View Page text
              </button>
            )}
          </div>
        </div>
      )}
      <div className={isLoading ? styles.canvasFrameHidden : styles.canvasFrame}>
        <canvas
          ref={canvasRef}
          role="img"
          className={styles.canvas}
          aria-label={canvasLabel}
        >
          {canvasLabel}. Switch to the Page text tab to read the full selectable text for this page.
        </canvas>
        {!isLoading && overlay}
      </div>
    </div>
  );
}
