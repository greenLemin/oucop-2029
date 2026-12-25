/// <reference types="vite/client" />
"use client";

import { useEffect, useRef, useState } from "react";
import { AlertCircle, RotateCw } from "lucide-react";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { clampPageNumber } from "@/lib/finals/citation-navigation";
import styles from "./CitationDrawer.module.css";

type PdfLoadError = {
  status?: number;
  message: string;
};

type LoadedDocument = {
  url: string;
  retryToken: number;
  pdf: PDFDocumentProxy;
};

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
    const controller = new AbortController();
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let openedPdf: PDFDocumentProxy | null = null;

    async function loadDocument() {
      try {
        const response = await fetch(pdfUrl, { signal: controller.signal });
        if (!response.ok) {
          let message = "This PDF isn’t available yet.";
          try {
            const payload = (await response.json()) as { error?: string };
            if (payload?.error) message = payload.error;
          } catch {
            // Non-JSON error body
          }
          if (active) {
            setLoaded(null);
            onLoadErrorRef.current({ status: response.status, message });
          }
          return;
        }
        const bytes = await response.arrayBuffer();
        if (!active) return;

        const [pdfjs, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (!active) return;

        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        loadingTask = pdfjs.getDocument({ data: new Uint8Array(bytes) });
        const pdf = await loadingTask.promise;
        openedPdf = pdf;
        if (!active) {
          void pdf.cleanup();
          return;
        }
        onTotalPagesRef.current(pdf.numPages);
        setRenderError(null);
        setLoaded({ url: pdfUrl, retryToken, pdf });
      } catch (cause) {
        if (!active || controller.signal.aborted) return;
        const message =
          cause instanceof Error ? cause.message : "Could not render this PDF right now.";
        setLoaded(null);
        onLoadErrorRef.current({ message });
      }
    }

    void loadDocument();

    return () => {
      active = false;
      controller.abort();
      if (openedPdf) {
        void openedPdf.cleanup();
      }
      if (loadingTask) {
        void loadingTask.destroy();
      }
    };
  }, [pdfUrl, retryToken]);

  const activeDoc =
    loaded?.url === pdfUrl && loaded.retryToken === retryToken ? loaded.pdf : null;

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
      <canvas
        ref={canvasRef}
        role="img"
        className={isLoading ? styles.canvasHidden : styles.canvas}
        aria-label={canvasLabel}
      >
        {canvasLabel}. Switch to the Page text tab to read the full selectable text for this page.
      </canvas>
    </div>
  );
}
