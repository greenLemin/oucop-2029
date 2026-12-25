/// <reference types="vite/client" />

export const PDF_RANGE_CHUNK_SIZE = 65536;

export type PdfLoadError = {
  status?: number;
  message: string;
};

type PdfjsModule = typeof import("pdfjs-dist");

let pdfjsPromise: Promise<PdfjsModule> | null = null;

/**
 * Memoizes the dynamic imports of `pdfjs-dist` and its worker URL so the
 * browser initializes the PDF worker once per session instead of repeating
 * dynamic imports behind a full PDF download.
 */
export function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ])
      .then(([pdfjs, worker]) => {
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        return pdfjs;
      })
      .catch((error) => {
        pdfjsPromise = null;
        throw error;
      });
  }
  return pdfjsPromise;
}

/**
 * Maps errors thrown by `pdfjs.getDocument` (such as `ResponseException` or
 * `MissingPDFException`) into the structured `{ status?, message }` shape
 * expected by `CitationDrawer`'s recovery flow.
 */
export function mapPdfLoadError(cause: unknown): PdfLoadError {
  if (cause && typeof cause === "object") {
    const record = cause as {
      name?: unknown;
      status?: unknown;
      missing?: unknown;
      message?: unknown;
    };
    const status =
      typeof record.status === "number" && Number.isFinite(record.status)
        ? record.status
        : undefined;
    const isMissing =
      status === 404 ||
      record.missing === true ||
      record.name === "MissingPDFException";
    if (isMissing) {
      return {
        status: 404,
        message: "This PDF isn’t available yet.",
      };
    }
    if (status !== undefined) {
      const message =
        typeof record.message === "string" && record.message.trim()
          ? record.message
          : "Could not render this PDF right now.";
      return { status, message };
    }
  }
  const message =
    cause instanceof Error && cause.message.trim()
      ? cause.message
      : "Could not render this PDF right now.";
  return { message };
}
