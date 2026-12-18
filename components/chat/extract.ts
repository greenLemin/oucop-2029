/// <reference types="vite/client" />
import type { OfficeWorkerResponse } from "./office-extract.worker";

export type Page = {
  content: string;
  locator: { page?: number; slide?: number; section?: string };
};
export type ExtractionOptions = {
  ocr?: boolean;
  progress?: (message: string) => void;
};
export type ExtractionBatch = {
  pages: Page[];
  offset: number;
  done: boolean;
};

const LIMIT = 25 * 1024 * 1024;
const PDF_PAGE_CONCURRENCY = 12;
const CHUNK_SIZE = 19000;
const UPLOAD_BATCH_MAX_PAGES = 100;
const UPLOAD_BATCH_MAX_BYTES = 1_500_000;
const UPLOAD_BATCH_CONCURRENCY = 4;
const BATCH_ENVELOPE_BYTES = 64;

export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let failed = false;
  const workers = Array.from({ length: limit }, async () => {
    while (!failed) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        await task(items[index], index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  });
  await Promise.all(workers);
}

export function packExtractionBatches(
  pages: readonly Page[],
  maxPages = UPLOAD_BATCH_MAX_PAGES,
  maxBytes = UPLOAD_BATCH_MAX_BYTES,
): ExtractionBatch[] {
  if (pages.length === 0) {
    return [{ pages: [], offset: 0, done: true }];
  }
  const encoder = new TextEncoder();
  const batches: ExtractionBatch[] = [];
  let current: Page[] = [];
  let currentOffset = 0;
  let currentBytes = BATCH_ENVELOPE_BYTES;

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    const pageBytes = encoder.encode(JSON.stringify(page)).byteLength;
    const nextBytes = currentBytes + (current.length > 0 ? 1 : 0) + pageBytes;
    if (
      current.length > 0 &&
      (current.length >= maxPages || nextBytes > maxBytes)
    ) {
      batches.push({ pages: current, offset: currentOffset, done: false });
      current = [];
      currentOffset = i;
      currentBytes = BATCH_ENVELOPE_BYTES;
    }
    current.push(page);
    currentBytes += (current.length > 1 ? 1 : 0) + pageBytes;
  }

  if (current.length > 0) {
    batches.push({ pages: current, offset: currentOffset, done: true });
  }
  return batches;
}

async function extractOfficeInWorker(file: File): Promise<Page[]> {
  const [buffer, { default: OfficeExtractWorker }] = await Promise.all([
    file.arrayBuffer(),
    import("./office-extract.worker?worker"),
  ]);
  const worker = new OfficeExtractWorker();
  try {
    return await new Promise<Page[]>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<OfficeWorkerResponse>) => {
        const response = event.data;
        if (response.ok) resolve(response.pages);
        else reject(new Error(response.error));
      };
      worker.onerror = (event) => {
        reject(new Error(event.message || "Extraction failed"));
      };
      worker.onmessageerror = () => {
        reject(new Error("Extraction failed"));
      };
      worker.postMessage({ buffer, name: file.name }, [buffer]);
    });
  } finally {
    worker.terminate();
  }
}

export async function extractDocument(
  file: File,
  options: ExtractionOptions = {},
): Promise<Page[] | null> {
  if (file.size > LIMIT) throw new Error("File exceeds the 25 MB limit");
  const name = file.name.toLowerCase();
  if (name.endsWith(".pdf") || file.type === "application/pdf") {
    const [pdfjs, worker] = await Promise.all([
      import("pdfjs-dist"),
      import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
    ]);
    pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
    const pdf = await pdfjs.getDocument({ data: await file.arrayBuffer() })
      .promise;
    try {
      if (pdf.numPages > 1000)
        throw new Error("PDF exceeds the 1,000 page limit");
      const pages: Page[] = new Array(pdf.numPages);
      const emptyPageNumbers: number[] = [];
      const pageNumbers = Array.from(
        { length: pdf.numPages },
        (_, index) => index + 1,
      );
      await runWithConcurrency(
        pageNumbers,
        PDF_PAGE_CONCURRENCY,
        async (pageNumber) => {
          const page = await pdf.getPage(pageNumber);
          try {
            const text = await page.getTextContent();
            const content = text.items
              .map((x) => ("str" in x ? x.str : ""))
              .join(" ")
              .trim();
            pages[pageNumber - 1] = { content, locator: { page: pageNumber } };
            if (!content) emptyPageNumbers.push(pageNumber);
          } finally {
            page.cleanup();
          }
        },
      );
      emptyPageNumbers.sort((a, b) => a - b);
      if (options.ocr && emptyPageNumbers.length) {
        const targets = emptyPageNumbers.slice(0, 12);
        options.progress?.(
          `Running local English OCR on ${targets.length} scanned page${targets.length === 1 ? "" : "s"}…`,
        );
        const { createWorker } = await import("tesseract.js");
        const ocrWorker = await createWorker("eng", 1, {
          workerPath: "/guided-ocr/worker.min.js",
          corePath: "/guided-ocr/tesseract-core-lstm.wasm.js",
          langPath: "/guided-ocr",
          gzip: true,
        });
        try {
          for (const pageNumber of targets) {
            options.progress?.(
              `Reading scanned page ${pageNumber} of ${pdf.numPages} locally…`,
            );
            const page = await pdf.getPage(pageNumber);
            try {
              const base = page.getViewport({ scale: 1 });
              const viewport = page.getViewport({
                scale: Math.min(1.5, 2600 / Math.max(base.width, base.height)),
              });
              const canvas = document.createElement("canvas");
              canvas.width = Math.ceil(viewport.width);
              canvas.height = Math.ceil(viewport.height);
              const context = canvas.getContext("2d");
              if (!context) continue;
              await page.render({ canvas, canvasContext: context, viewport })
                .promise;
              const result = await ocrWorker.recognize(canvas);
              pages[pageNumber - 1].content = result.data.text.trim();
              canvas.width = 0;
              canvas.height = 0;
            } finally {
              page.cleanup();
            }
          }
        } finally {
          await ocrWorker.terminate();
        }
        const unreadable = targets.filter(
          (pageNumber) => !pages[pageNumber - 1].content,
        );
        const omitted = emptyPageNumbers.length - targets.length;
        options.progress?.(
          unreadable.length || omitted
            ? `OCR coverage incomplete. Unreadable pages: ${unreadable.length ? unreadable.join(", ") : "none"}${omitted ? `; OCR limit left ${omitted} pages unread` : ""}.`
            : `OCR read ${targets.length} scanned page${targets.length === 1 ? "" : "s"} locally.`,
        );
      } else {
        const blank = pages
          .map((page, index) => (page.content.trim() ? 0 : index + 1))
          .filter(Boolean);
        if (blank.length)
          options.progress?.(
            `No selectable text on page${blank.length === 1 ? "" : "s"} ${blank.join(", ")}.`,
          );
      }
      return pages;
    } finally {
      await pdf.cleanup();
    }
  }
  if (!name.endsWith(".docx") && !name.endsWith(".pptx")) return null;
  return extractOfficeInWorker(file);
}

export async function videoDuration(file: File): Promise<number | undefined> {
  if (!file.type.startsWith("video/")) return undefined;
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement("video");
    video.preload = "metadata";
    video.onloadedmetadata = () => {
      URL.revokeObjectURL(url);
      if (
        !Number.isFinite(video.duration) ||
        video.duration <= 0 ||
        video.duration > 600
      )
        reject(new Error("Video must be 10 minutes or less"));
      else resolve(video.duration);
    };
    video.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not read video duration"));
    };
    video.src = url;
  });
}

export async function uploadExtractedPages(
  threadId: string,
  id: string,
  extracted: readonly Page[],
  apiBase = "/api/chat",
) {
  const pages = extracted.flatMap((page) => {
    const pieces: Page[] = [];
    for (let i = 0; i < page.content.length || i === 0; i += CHUNK_SIZE)
      pieces.push({
        content: page.content.slice(i, i + CHUNK_SIZE),
        locator: page.locator,
      });
    return pieces;
  });

  const batches = packExtractionBatches(pages);
  const endpoint = `${apiBase}/threads/${threadId}/attachments/${id}/extract`;

  const sendBatch = async (batch: ExtractionBatch) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(batch),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || "Extraction failed");
    }
  };

  const earlierBatches = batches.slice(0, -1);
  const finalBatch = batches[batches.length - 1];
  if (earlierBatches.length > 0) {
    await runWithConcurrency(
      earlierBatches,
      UPLOAD_BATCH_CONCURRENCY,
      sendBatch,
    );
  }
  await sendBatch(finalBatch);
}

export async function uploadExtraction(
  threadId: string,
  id: string,
  file: File,
  apiBase = "/api/chat",
  options: ExtractionOptions = {},
) {
  const extracted = await extractDocument(file, options);
  if (!extracted) return;
  await uploadExtractedPages(threadId, id, extracted, apiBase);
}
