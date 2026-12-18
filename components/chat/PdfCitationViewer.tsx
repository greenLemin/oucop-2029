"use client";
/// <reference types="vite/client" />

import { useEffect, useRef, useState } from "react";
import type {
  PDFDocumentLoadingTask,
  PDFDocumentProxy,
  RenderTask,
} from "pdfjs-dist";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ExternalLink,
  FileText,
  Minus,
  Plus,
  X,
} from "lucide-react";
import { sanitizeDisplaySnippet } from "../finals/Shared";
import {
  isPdfCitation,
  parseCitationPage,
  splitCitationLabel,
  stripCitationFragment,
  type CitationItem,
} from "./citations";

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2] as const;

type DocState = {
  url: string;
  numPages: number;
  nonPdf: boolean;
  error: string;
  version: number;
};

type Props = {
  citation: CitationItem;
  mode: "pane" | "sheet";
  onClose: () => void;
};

export function PdfCitationViewer({ citation, mode, onClose }: Props) {
  const parsed = splitCitationLabel(citation.label, citation.href, citation.id);
  const citedPage = parseCitationPage(citation.href) ?? parsed.page;
  const baseUrl = stripCitationFragment(citation.href);
  const expectsPdf = isPdfCitation(citation);
  const sanitizedExcerpt = citation.excerpt
    ? sanitizeDisplaySnippet(citation.excerpt)
    : "";

  const [docState, setDocState] = useState<DocState>({
    url: "",
    numPages: 0,
    nonPdf: false,
    error: "",
    version: 0,
  });
  const [prevCitationHref, setPrevCitationHref] = useState<string>(citation.href);
  const [page, setPage] = useState<number>(citedPage ?? 1);
  const [pageDraft, setPageDraft] = useState<string>(String(citedPage ?? 1));
  const [zoom, setZoom] = useState<number>(1);
  const [excerptOpen, setExcerptOpen] = useState<boolean>(true);
  const [renderingPage, setRenderingPage] = useState<boolean>(false);
  const [renderError, setRenderError] = useState<string>("");
  const [stageWidth, setStageWidth] = useState<number>(560);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pdfDocRef = useRef<PDFDocumentProxy | null>(null);
  const loadingTaskRef = useRef<PDFDocumentLoadingTask | null>(null);
  const loadedUrlRef = useRef<string | null>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const isDocReady = docState.url === baseUrl;
  const loadingDoc = expectsPdf && !isDocReady;
  const nonPdfFallback = !expectsPdf || (isDocReady && docState.nonPdf);
  const numPages = isDocReady ? docState.numPages : 0;
  const error = (isDocReady ? docState.error : "") || renderError;
  const activePage =
    numPages > 0 ? Math.min(Math.max(1, page), numPages) : Math.max(1, page);

  // Sync target page and excerpt strip when a different citation is clicked
  if (prevCitationHref !== citation.href) {
    setPrevCitationHref(citation.href);
    const nextPage = Math.max(1, citedPage ?? 1);
    const clamped =
      numPages > 0 && isDocReady ? Math.min(nextPage, numPages) : nextPage;
    setPage(clamped);
    setPageDraft(String(clamped));
    setExcerptOpen(true);
    setRenderError("");
  }

  // Escape key closes mobile sheet
  useEffect(() => {
    if (mode !== "sheet") return;
    closeButtonRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mode, onClose]);

  // Measure canvas stage width for responsive fit-to-width scaling
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      const width = Math.max(260, el.clientWidth - 40);
      setStageWidth((prev) => (Math.abs(prev - width) > 4 ? width : prev));
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [nonPdfFallback]);

  // Load PDF document when baseUrl changes; destroy previous document on switch
  useEffect(() => {
    const destroyCurrentDoc = () => {
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      const doc = pdfDocRef.current;
      const task = loadingTaskRef.current;
      pdfDocRef.current = null;
      loadingTaskRef.current = null;
      loadedUrlRef.current = null;
      if (doc) void doc.cleanup().catch(() => {});
      if (task) void task.destroy().catch(() => {});
    };

    if (!expectsPdf) {
      destroyCurrentDoc();
      return;
    }

    if (loadedUrlRef.current === baseUrl && pdfDocRef.current) {
      return;
    }

    destroyCurrentDoc();

    const abortController = new AbortController();
    let cancelled = false;
    let task: PDFDocumentLoadingTask | null = null;

    void (async () => {
      try {
        const response = await fetch(baseUrl, {
          signal: abortController.signal,
          credentials: "same-origin",
        });
        if (!response.ok) {
          throw new Error(`Could not load PDF (${response.status})`);
        }
        const contentType = (
          response.headers.get("content-type") ?? ""
        ).toLowerCase();
        if (
          contentType &&
          !contentType.includes("pdf") &&
          !contentType.includes("octet-stream")
        ) {
          if (!cancelled) {
            setDocState((prev) => ({
              url: baseUrl,
              numPages: 0,
              nonPdf: true,
              error: "",
              version: prev.version + 1,
            }));
          }
          return;
        }
        const buffer = await response.arrayBuffer();
        if (cancelled) return;

        const [pdfjs, worker] = await Promise.all([
          import("pdfjs-dist"),
          import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
        ]);
        if (cancelled) return;

        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        task = pdfjs.getDocument({ data: buffer });
        loadingTaskRef.current = task;
        const doc = await task.promise;
        if (cancelled) {
          void doc.cleanup().catch(() => {});
          void task.destroy().catch(() => {});
          return;
        }

        pdfDocRef.current = doc;
        loadedUrlRef.current = baseUrl;
        setDocState((prev) => ({
          url: baseUrl,
          numPages: doc.numPages,
          nonPdf: false,
          error: "",
          version: prev.version + 1,
        }));
        setPage((current) => {
          const clamped = Math.min(Math.max(1, current), doc.numPages);
          setPageDraft(String(clamped));
          return clamped;
        });
      } catch (cause) {
        if (cancelled || abortController.signal.aborted) return;
        setDocState((prev) => ({
          url: baseUrl,
          numPages: 0,
          nonPdf: false,
          error:
            cause instanceof Error
              ? cause.message
              : "Unable to render this PDF in-app.",
          version: prev.version + 1,
        }));
      }
    })();

    return () => {
      cancelled = true;
      abortController.abort();
      if (task && loadedUrlRef.current !== baseUrl) {
        void task.destroy().catch(() => {});
      }
    };
  }, [baseUrl, expectsPdf]);

  // Final cleanup on unmount
  useEffect(() => {
    return () => {
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
      if (pdfDocRef.current) {
        void pdfDocRef.current.cleanup().catch(() => {});
        pdfDocRef.current = null;
      }
      if (loadingTaskRef.current) {
        void loadingTaskRef.current.destroy().catch(() => {});
        loadingTaskRef.current = null;
      }
      loadedUrlRef.current = null;
    };
  }, []);

  // Render active page to canvas, cancelling any in-flight render task
  useEffect(() => {
    const doc = pdfDocRef.current;
    const canvas = canvasRef.current;
    if (!doc || !canvas || nonPdfFallback || loadingDoc || numPages <= 0) return;

    let cancelled = false;
    const targetPage = Math.min(Math.max(1, activePage), doc.numPages);

    renderTaskRef.current?.cancel();
    renderTaskRef.current = null;

    void (async () => {
      setRenderingPage(true);
      try {
        const pdfPage = await doc.getPage(targetPage);
        if (cancelled) return;

        const baseViewport = pdfPage.getViewport({ scale: 1 });
        const fitScale = Math.min(1.6, stageWidth / baseViewport.width);
        const cssScale = Math.max(0.35, fitScale * zoom);
        const dpr = Math.min(window.devicePixelRatio || 1, 2);

        const cssViewport = pdfPage.getViewport({ scale: cssScale });
        const renderViewport = pdfPage.getViewport({ scale: cssScale * dpr });

        const context = canvas.getContext("2d");
        if (!context) return;

        canvas.width = Math.ceil(renderViewport.width);
        canvas.height = Math.ceil(renderViewport.height);
        canvas.style.width = `${Math.ceil(cssViewport.width)}px`;
        canvas.style.height = `${Math.ceil(cssViewport.height)}px`;

        const task = pdfPage.render({
          canvas,
          canvasContext: context,
          viewport: renderViewport,
        });
        renderTaskRef.current = task;
        await task.promise;
        if (!cancelled) {
          setRenderingPage(false);
          setRenderError("");
        }
      } catch (cause) {
        if (
          cancelled ||
          (cause instanceof Error && cause.name === "RenderingCancelledException")
        ) {
          return;
        }
        setRenderError(
          cause instanceof Error ? cause.message : "Could not render PDF page.",
        );
        setRenderingPage(false);
      }
    })();

    return () => {
      cancelled = true;
      renderTaskRef.current?.cancel();
      renderTaskRef.current = null;
    };
  }, [
    activePage,
    zoom,
    stageWidth,
    docState.version,
    nonPdfFallback,
    loadingDoc,
    numPages,
  ]);

  const goToPage = (next: number) => {
    if (numPages <= 0) return;
    const clamped = Math.min(Math.max(1, Math.trunc(next)), numPages);
    setPage(clamped);
    setPageDraft(String(clamped));
  };

  const commitPageDraft = () => {
    const parsedNum = Number.parseInt(pageDraft, 10);
    if (Number.isFinite(parsedNum) && numPages > 0) {
      goToPage(parsedNum);
    } else {
      setPageDraft(String(activePage));
    }
  };

  const stepZoom = (delta: -1 | 1) => {
    const currentIndex = ZOOM_STEPS.findIndex((step) => step >= zoom - 0.001);
    const baseIndex = currentIndex === -1 ? 2 : currentIndex;
    const nextIndex = Math.min(
      ZOOM_STEPS.length - 1,
      Math.max(0, baseIndex + delta),
    );
    setZoom(ZOOM_STEPS[nextIndex]);
  };

  const viewerBody = (
    <section
      className={
        "chat-pdf-viewer" + (mode === "sheet" ? " is-sheet" : " is-pane")
      }
      aria-label={`Source viewer: ${parsed.title}`}
      role={mode === "sheet" ? "dialog" : "region"}
      aria-modal={mode === "sheet" ? "true" : undefined}
    >
      <header className="chat-pdf-header">
        <div className="chat-pdf-title-wrap">
          <FileText size={16} className="chat-pdf-doc-icon" aria-hidden="true" />
          <h2 className="chat-pdf-title" title={parsed.title}>
            {parsed.title}
          </h2>
        </div>

        <div className="chat-pdf-controls">
          {!nonPdfFallback && numPages > 0 && (
            <>
              <div className="chat-pdf-control-group" role="group" aria-label="Page navigation">
                <button
                  type="button"
                  className="chat-pdf-ctrl-btn"
                  aria-label="Previous page"
                  title="Previous page"
                  disabled={activePage <= 1}
                  onClick={() => goToPage(activePage - 1)}
                >
                  <ChevronLeft size={14} aria-hidden="true" />
                </button>
                <span className="chat-pdf-page-readout">
                  <span className="chat-pdf-page-prefix">Page</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    aria-label="Page number"
                    className="chat-pdf-page-input"
                    value={pageDraft}
                    onChange={(e) =>
                      setPageDraft(e.target.value.replace(/[^\d]/g, ""))
                    }
                    onBlur={commitPageDraft}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        commitPageDraft();
                        (e.currentTarget as HTMLInputElement).blur();
                      }
                    }}
                  />
                  <span className="chat-pdf-page-total">of {numPages}</span>
                </span>
                <button
                  type="button"
                  className="chat-pdf-ctrl-btn"
                  aria-label="Next page"
                  title="Next page"
                  disabled={activePage >= numPages}
                  onClick={() => goToPage(activePage + 1)}
                >
                  <ChevronRight size={14} aria-hidden="true" />
                </button>
              </div>

              <div className="chat-pdf-control-group" role="group" aria-label="Zoom controls">
                <button
                  type="button"
                  className="chat-pdf-ctrl-btn"
                  aria-label="Zoom out"
                  title="Zoom out"
                  disabled={zoom <= ZOOM_STEPS[0]}
                  onClick={() => stepZoom(-1)}
                >
                  <Minus size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="chat-pdf-zoom-readout"
                  title="Reset zoom to 100%"
                  onClick={() => setZoom(1)}
                >
                  {Math.round(zoom * 100)}%
                </button>
                <button
                  type="button"
                  className="chat-pdf-ctrl-btn"
                  aria-label="Zoom in"
                  title="Zoom in"
                  disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
                  onClick={() => stepZoom(1)}
                >
                  <Plus size={13} aria-hidden="true" />
                </button>
              </div>
            </>
          )}

          <a
            href={citation.href}
            target="_blank"
            rel="noreferrer"
            className="chat-pdf-icon-btn"
            aria-label="Open original file in new tab"
            title="Open original"
          >
            <ExternalLink size={15} aria-hidden="true" />
          </a>

          <button
            ref={closeButtonRef}
            type="button"
            className="chat-pdf-icon-btn"
            aria-label="Close citation viewer"
            title="Close viewer"
            onClick={onClose}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
      </header>

      {!nonPdfFallback && sanitizedExcerpt ? (
        <div className="chat-pdf-excerpt-strip">
          <div className="chat-pdf-excerpt-head">
            <button
              type="button"
              className="chat-pdf-excerpt-toggle"
              aria-expanded={excerptOpen}
              onClick={() => setExcerptOpen((v) => !v)}
            >
              <span>
                Cited passage{citedPage ? ` · p. ${citedPage}` : ""}
              </span>
              {excerptOpen ? (
                <ChevronUp size={14} aria-hidden="true" />
              ) : (
                <ChevronDown size={14} aria-hidden="true" />
              )}
            </button>
            {citedPage && numPages > 0 && activePage !== citedPage ? (
              <button
                type="button"
                className="chat-pdf-jump-back"
                onClick={() => goToPage(citedPage)}
              >
                Jump to p. {citedPage}
              </button>
            ) : null}
          </div>
          {excerptOpen ? (
            <p className="chat-pdf-excerpt-text">&ldquo;{sanitizedExcerpt}&rdquo;</p>
          ) : null}
        </div>
      ) : null}

      <div className="chat-pdf-stage" ref={stageRef}>
        {nonPdfFallback ? (
          <article className="chat-pdf-passage-card">
            <div className="chat-pdf-passage-meta">
              <span className="chat-pdf-passage-kicker">
                Cited passage{parsed.position ? ` · ${parsed.position}` : ""}
              </span>
              <h3>{parsed.title}</h3>
            </div>
            {sanitizedExcerpt ? (
              <blockquote className="chat-pdf-passage-quote">
                {sanitizedExcerpt}
              </blockquote>
            ) : (
              <p className="chat-pdf-passage-empty">
                Preview is not available inline for this source format. Open the
                original file to inspect it directly.
              </p>
            )}
            <div className="chat-pdf-passage-actions">
              <a
                href={citation.href}
                target="_blank"
                rel="noreferrer"
                className="chat-btn-secondary"
              >
                <ExternalLink size={14} aria-hidden="true" />
                <span>Open original source</span>
              </a>
            </div>
          </article>
        ) : error ? (
          <div className="chat-pdf-status-card" role="alert">
            <p>{error}</p>
            <a
              href={citation.href}
              target="_blank"
              rel="noreferrer"
              className="chat-btn-secondary"
            >
              <ExternalLink size={14} aria-hidden="true" />
              <span>Open original PDF</span>
            </a>
          </div>
        ) : (
          <div className="chat-pdf-canvas-wrap">
            {loadingDoc && (
              <div className="chat-pdf-loading" role="status">
                Loading PDF{citedPage ? ` · page ${citedPage}` : ""}…
              </div>
            )}
            <canvas
              ref={canvasRef}
              className={
                "chat-pdf-canvas" +
                (loadingDoc ? " is-hidden" : "") +
                (renderingPage ? " is-rendering" : "")
              }
              aria-label={`${parsed.title}, page ${activePage}${numPages ? ` of ${numPages}` : ""}`}
            />
          </div>
        )}
      </div>
    </section>
  );

  if (mode === "sheet") {
    return (
      <div
        className="chat-pdf-sheet-backdrop"
        onClick={(event) => {
          if (event.target === event.currentTarget) onClose();
        }}
      >
        {viewerBody}
      </div>
    );
  }

  return viewerBody;
}
