/// <reference types="vite/client" />
import { chatErrorFromResponse } from "./chat-errors";
import {
  extractOfficeXmlEntries,
  type OfficeKind,
  type OfficeXmlEntry,
} from "./office-archive";
import type { OfficeExtractWorkerResponse } from "./office-extract.worker";

type Page = {
  content: string;
  locator: { page?: number; slide?: number; section?: string };
};
export type ExtractionOptions = {
  ocr?: boolean;
  progress?: (message: string) => void;
  signal?: AbortSignal;
  headers?: Record<string, string>;
};
const LIMIT = 25 * 1024 * 1024;
function xmlText(xml: string): string {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("Invalid document XML");
  return Array.from(doc.getElementsByTagNameNS("*", "p"))
    .map((p) =>
      Array.from(p.getElementsByTagNameNS("*", "t"))
        .map((t) => t.textContent || "")
        .join(""),
    )
    .filter(Boolean)
    .join("\n");
}
const YIELD_BUDGET_MS = 8;
function yieldToEventLoop(): Promise<void> {
  const scheduler = (
    globalThis as {
      scheduler?: { yield?: () => Promise<void> };
    }
  ).scheduler;
  if (typeof scheduler?.yield === "function") {
    try {
      return scheduler.yield();
    } catch {
      // Fall through to a task yield when scheduler.yield is unavailable/denied.
    }
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}
class OfficeWorkerUnavailableError extends Error {
  constructor(cause: unknown) {
    super(
      cause instanceof Error ? cause.message : "Document worker unavailable",
    );
    this.name = "OfficeWorkerUnavailableError";
  }
}
let officeWorkerFactory: (() => Promise<Worker> | Worker) | null = null;
export function __setOfficeWorkerFactoryForTest(
  factory: (() => Promise<Worker> | Worker) | null,
) {
  officeWorkerFactory = factory;
}
async function createOfficeWorker(): Promise<Worker> {
  if (officeWorkerFactory) return officeWorkerFactory();
  const { default: OfficeExtractWorker } = await import(
    "./office-extract.worker?worker"
  );
  return new OfficeExtractWorker();
}
async function extractOfficeInWorker(
  buffer: ArrayBuffer,
  kind: OfficeKind,
  signal?: AbortSignal,
): Promise<OfficeXmlEntry[] | null> {
  signal?.throwIfAborted();
  let worker: Worker;
  try {
    worker = await createOfficeWorker();
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === "AbortError") throw error;
    return null;
  }
  if (signal?.aborted) {
    worker.terminate();
    signal.throwIfAborted();
  }
  try {
    return await new Promise<OfficeXmlEntry[]>((resolve, reject) => {
      const cleanup = () => {
        worker.onmessage = null;
        worker.onerror = null;
        worker.onmessageerror = null;
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.onmessage = (event: MessageEvent<OfficeExtractWorkerResponse>) => {
        cleanup();
        const data = event.data;
        if (data?.ok) resolve(data.entries);
        else reject(new Error(data?.error || "Document extraction failed"));
      };
      worker.onerror = (event) => {
        cleanup();
        reject(new Error(event.message || "Document extraction failed"));
      };
      worker.onmessageerror = () => {
        cleanup();
        reject(new Error("Document extraction failed"));
      };
      try {
        worker.postMessage({ buffer, kind }, [buffer]);
      } catch (error) {
        cleanup();
        reject(new OfficeWorkerUnavailableError(error));
      }
    });
  } catch (error) {
    if (error instanceof OfficeWorkerUnavailableError) return null;
    throw error;
  } finally {
    worker.terminate();
  }
}
export async function extractDocument(file: File, options: ExtractionOptions = {}): Promise<Page[] | null> {
  options.signal?.throwIfAborted();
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
    if (pdf.numPages > 1000)
      throw new Error("PDF exceeds the 1,000 page limit");
    const pages: Page[] = [];
    const emptyPages: { number: number; page: Awaited<ReturnType<typeof pdf.getPage>> }[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      options.signal?.throwIfAborted();
      const page = await pdf.getPage(i);
      const text = await page.getTextContent();
      const content = text.items.map((x) => ("str" in x ? x.str : "")).join(" ").trim();
      pages.push({ content, locator: { page: i } });
      if (!content) emptyPages.push({ number: i, page });
    }
    if (options.ocr && emptyPages.length) {
      const targets = emptyPages.slice(0, 12);
      options.progress?.(`Running local English OCR on ${targets.length} scanned page${targets.length === 1 ? "" : "s"}…`);
      const { createWorker } = await import("tesseract.js");
      const worker = await createWorker("eng", 1, { workerPath: "/guided-ocr/worker.min.js", corePath: "/guided-ocr/tesseract-core-lstm.wasm.js", langPath: "/guided-ocr", gzip: true });
      try {
        for (const target of targets) {
          options.progress?.(`Reading scanned page ${target.number} of ${pdf.numPages} locally…`);
          const base=target.page.getViewport({scale:1});
          const viewport = target.page.getViewport({ scale: Math.min(1.5,2600/Math.max(base.width,base.height)) });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) continue;
          await target.page.render({ canvas, canvasContext: context, viewport }).promise;
          options.signal?.throwIfAborted();
          const result = await worker.recognize(canvas);
          pages[target.number - 1].content = result.data.text.trim();
          canvas.width = 0; canvas.height = 0;
        }
      } finally { await worker.terminate(); }
      const unreadable = targets.filter(target => !pages[target.number - 1].content).map(target => target.number);
      const omitted = emptyPages.length - targets.length;
      options.progress?.(unreadable.length || omitted ? `OCR coverage incomplete. Unreadable pages: ${unreadable.length ? unreadable.join(", ") : "none"}${omitted ? `; OCR limit left ${omitted} pages unread` : ""}.` : `OCR read ${targets.length} scanned page${targets.length === 1 ? "" : "s"} locally.`);
    } else {
      const blank = pages.map((page, index) => page.content.trim() ? 0 : index + 1).filter(Boolean);
      if (blank.length) options.progress?.(`No selectable text on page${blank.length === 1 ? "" : "s"} ${blank.join(", ")}.`);
    }
    await pdf.cleanup();
    return pages;
  }
  if (!name.endsWith(".docx") && !name.endsWith(".pptx")) return null;
  const kind: OfficeKind = name.endsWith(".docx") ? "docx" : "pptx";
  const buffer = await file.arrayBuffer();
  options.signal?.throwIfAborted();
  let entries: OfficeXmlEntry[];
  if (typeof Worker !== "undefined") {
    const workerEntries = await extractOfficeInWorker(
      buffer,
      kind,
      options.signal,
    );
    if (workerEntries) {
      entries = workerEntries;
    } else {
      options.signal?.throwIfAborted();
      const fallbackBuffer =
        buffer.byteLength === 0 && file.size > 0
          ? await file.arrayBuffer()
          : buffer;
      options.signal?.throwIfAborted();
      entries = extractOfficeXmlEntries(fallbackBuffer, kind);
    }
  } else {
    entries = extractOfficeXmlEntries(buffer, kind);
  }
  if (kind === "docx") {
    return entries.map((entry) => ({
      content: xmlText(entry.xml),
      locator: entry.locator,
    }));
  }
  const pages: Page[] = [];
  let sliceStart = performance.now();
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && performance.now() - sliceStart >= YIELD_BUDGET_MS) {
      await yieldToEventLoop();
      options.signal?.throwIfAborted();
      sliceStart = performance.now();
    }
    options.signal?.throwIfAborted();
    pages.push({
      content: xmlText(entries[i].xml),
      locator: entries[i].locator,
    });
  }
  return pages;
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
export async function uploadExtraction(
  threadId: string,
  id: string,
  file: File,
  apiBase = "/api/chat",
  options: ExtractionOptions = {},
) {
  options.signal?.throwIfAborted();
  const extracted = await extractDocument(file, options);
  options.signal?.throwIfAborted();
  if (!extracted) return;
  const pages = extracted.flatMap((page) => {
    const pieces: Page[] = [];
    for (let i = 0; i < page.content.length || i === 0; i += 19000)
      pieces.push({
        content: page.content.slice(i, i + 19000),
        locator: page.locator,
      });
    return pieces;
  });
  const batch = 20;
  for (let offset = 0; offset < pages.length || offset === 0; offset += batch) {
    options.signal?.throwIfAborted();
    const res = await fetch(
      `${apiBase}/threads/${threadId}/attachments/${id}/extract`,
      {
        method: "POST",
        headers: { ...options.headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          pages: pages.slice(offset, offset + batch),
          offset,
          done: offset + batch >= pages.length,
        }),
        signal: options.signal,
      },
    );
    if (!res.ok) {
      throw await chatErrorFromResponse(res, "Extraction failed");
    }
  }
}
