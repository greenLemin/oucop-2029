/// <reference types="vite/client" />
import { unzipSync, strFromU8 } from "fflate";

type Page = {
  content: string;
  locator: { page?: number; slide?: number; section?: string };
};
export type ExtractionOptions = {
  ocr?: boolean;
  progress?: (message: string) => void;
  signal?: AbortSignal;
};
const LIMIT = 25 * 1024 * 1024;
const MAX_EXPANDED = 100 * 1024 * 1024;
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
export async function extractDocument(
  file: File,
  options: ExtractionOptions = {},
): Promise<Page[] | null> {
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
    const emptyPages: {
      number: number;
      page: Awaited<ReturnType<typeof pdf.getPage>>;
    }[] = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      options.signal?.throwIfAborted();
      const page = await pdf.getPage(i);
      const text = await page.getTextContent();
      const content = text.items
        .map((x) => ("str" in x ? x.str : ""))
        .join(" ")
        .trim();
      pages.push({ content, locator: { page: i } });
      if (!content) emptyPages.push({ number: i, page });
    }
    if (options.ocr && emptyPages.length) {
      const targets = emptyPages.slice(0, 12);
      options.progress?.(
        `Running local English OCR on ${targets.length} scanned page${targets.length === 1 ? "" : "s"}…`,
      );
      const { createWorker } = await import("tesseract.js");
      const worker = await createWorker("eng", 1, {
        workerPath: "/guided-ocr/worker.min.js",
        corePath: "/guided-ocr/tesseract-core-lstm.wasm.js",
        langPath: "/guided-ocr",
        gzip: true,
      });
      try {
        for (const target of targets) {
          options.progress?.(
            `Reading scanned page ${target.number} of ${pdf.numPages} locally…`,
          );
          const base = target.page.getViewport({ scale: 1 });
          const viewport = target.page.getViewport({
            scale: Math.min(1.5, 2600 / Math.max(base.width, base.height)),
          });
          const canvas = document.createElement("canvas");
          canvas.width = Math.ceil(viewport.width);
          canvas.height = Math.ceil(viewport.height);
          const context = canvas.getContext("2d");
          if (!context) continue;
          await target.page.render({ canvas, canvasContext: context, viewport })
            .promise;
          options.signal?.throwIfAborted();
          const result = await worker.recognize(canvas);
          pages[target.number - 1].content = result.data.text.trim();
          canvas.width = 0;
          canvas.height = 0;
        }
      } finally {
        await worker.terminate();
      }
      const unreadable = targets
        .filter((target) => !pages[target.number - 1].content)
        .map((target) => target.number);
      const omitted = emptyPages.length - targets.length;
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
    await pdf.cleanup();
    return pages;
  }
  if (!name.endsWith(".docx") && !name.endsWith(".pptx")) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Inspect central directory sizes before decompression to prevent ZIP bombs.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let total = 0,
    entries = 0;
  for (let i = 0; i + 46 <= bytes.length; i++)
    if (view.getUint32(i, true) === 0x02014b50) {
      const size = view.getUint32(i + 24, true),
        compressed = view.getUint32(i + 20, true);
      total += size;
      entries++;
      if (
        size > MAX_EXPANDED ||
        total > MAX_EXPANDED ||
        entries > 5000 ||
        (size > 1024 * 1024 && size > compressed * 200)
      )
        throw new Error("Document archive exceeds extraction limits");
      i +=
        45 +
        view.getUint16(i + 28, true) +
        view.getUint16(i + 30, true) +
        view.getUint16(i + 32, true);
    }
  if (!entries) throw new Error("Invalid document archive");
  const zip = unzipSync(bytes, {
    filter: (f) =>
      name.endsWith(".docx")
        ? f.name === "word/document.xml"
        : /^ppt\/slides\/slide\d+\.xml$/.test(f.name),
  });
  if (name.endsWith(".docx")) {
    const data = zip["word/document.xml"];
    if (!data) throw new Error("Document text is missing");
    return [
      { content: xmlText(strFromU8(data)), locator: { section: "Document" } },
    ];
  }
  return Object.entries(zip)
    .sort(
      ([a], [b]) =>
        Number(a.match(/slide(\d+)/)?.[1]) - Number(b.match(/slide(\d+)/)?.[1]),
    )
    .map(([path, data]) => ({
      content: xmlText(strFromU8(data)),
      locator: { slide: Number(path.match(/slide(\d+)/)?.[1]) },
    }));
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
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pages: pages.slice(offset, offset + batch),
          offset,
          done: offset + batch >= pages.length,
        }),
        signal: options.signal,
      },
    );
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error || "Extraction failed");
    }
  }
}
