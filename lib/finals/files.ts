import { bucket, FinalsError } from "./db";
import type { Document } from "./types";

function objectKey(course: string, document: Document) {
  return "finals/" + course + "/" + document.id + "/" + document.sha256 + ".pdf";
}

async function sha256Hex(bytes: BufferSource) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyStoredPdf(course: string, document: Document) {
  // Edition assets are content-addressed and hashed by verify:final-sync before packaging.
  const object = await bucket().get(objectKey(course, document));
  if (!object) return false;
  if (object.size !== document.bytes) {
    await object.body.cancel();
    return false;
  }
  return await sha256Hex(await object.arrayBuffer()) === document.sha256;
}

export async function fileAvailable(course: string, document: Document) {
  return Boolean(await bucket().head(objectKey(course, document)));
}

const PDF_CACHE_CONTROL = "private, max-age=86400, immutable";

function pdfEtag(document: Document) {
  return `"${document.sha256}"`;
}

function pdfContentDisposition(document: Document, download: boolean) {
  return (download ? "attachment" : "inline") + "; filename*=UTF-8''" + encodeURIComponent(document.file);
}

function matchesIfNoneMatch(header: string | null | undefined, etag: string) {
  if (!header) return false;
  return header.split(",").some((part) => {
    const candidate = part.trim();
    if (!candidate) return false;
    if (candidate === "*") return true;
    const normalized = candidate.startsWith("W/") ? candidate.slice(2).trim() : candidate;
    return normalized === etag;
  });
}

function notModifiedResponse(etag: string) {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      "Cache-Control": PDF_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

type ParsedByteRange =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "valid"; start: number; end: number };

function parseByteRange(range: string | null | undefined, totalSize: number): ParsedByteRange {
  if (!range) return { kind: "none" };
  const match = range.trim().match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return { kind: "none" };
  const [, startRaw, endRaw] = match;
  if (!startRaw && !endRaw) return { kind: "invalid" };
  if (totalSize <= 0) return { kind: "invalid" };

  let start: number;
  let end: number;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "invalid" };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Math.min(totalSize - 1, Number(endRaw)) : totalSize - 1;
  }

  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= totalSize || start > end) {
    return { kind: "invalid" };
  }
  return { kind: "valid", start, end };
}

export async function headPdf(course: string, document: Document, download: boolean, ifNoneMatch?: string | null) {
  const object = await bucket().head(objectKey(course, document));
  if (!object) throw new FinalsError("This PDF isn’t available yet.", 404);
  const etag = pdfEtag(document);
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    return notModifiedResponse(etag);
  }
  const size = typeof object.size === "number" ? object.size : document.bytes;
  return new Response(null, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
      ETag: etag,
      "Cache-Control": PDF_CACHE_CONTROL,
      "Content-Disposition": pdfContentDisposition(document, download),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function servePdf(
  course: string,
  document: Document,
  download: boolean,
  range?: string | null,
  ifNoneMatch?: string | null,
) {
  const key = objectKey(course, document);
  const etag = pdfEtag(document);
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    const existing = await bucket().head(key);
    if (!existing) throw new FinalsError("This PDF isn’t available yet.", 404);
    return notModifiedResponse(etag);
  }

  const hasByteRange = Boolean(range && /^bytes=(\d*)-(\d*)$/.test(range.trim()));
  if (hasByteRange) {
    const head = await bucket().head(key);
    if (!head) throw new FinalsError("This PDF isn’t available yet.", 404);
    const totalSize = typeof head.size === "number" ? head.size : document.bytes;
    const parsed = parseByteRange(range, totalSize);
    if (parsed.kind === "invalid") {
      return new Response(null, {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalSize}`,
          "Cache-Control": "private, no-store",
        },
      });
    }
    if (parsed.kind === "valid") {
      const length = parsed.end - parsed.start + 1;
      const object = await bucket().get(key, { range: { offset: parsed.start, length } });
      if (!object) throw new FinalsError("This PDF isn’t available yet.", 404);
      const size = typeof object.size === "number" ? object.size : totalSize;
      return new Response(object.body, {
        status: 206,
        headers: {
          "Content-Type": "application/pdf",
          "Accept-Ranges": "bytes",
          "Content-Range": `bytes ${parsed.start}-${parsed.end}/${size}`,
          "Content-Length": String(length),
          ETag: etag,
          "Cache-Control": PDF_CACHE_CONTROL,
          "Content-Disposition": pdfContentDisposition(document, download),
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
  }

  const object = await bucket().get(key);
  if (!object) throw new FinalsError("This PDF isn’t available yet.", 404);
  const size = typeof object.size === "number" ? object.size : document.bytes;
  return new Response(object.body, {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Accept-Ranges": "bytes",
      "Content-Length": String(size),
      ETag: etag,
      "Cache-Control": PDF_CACHE_CONTROL,
      "Content-Disposition": pdfContentDisposition(document, download),
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function importPdf(course: string, document: Document, request: Request) {
  if (!request.body || request.headers.get("Content-Type")?.split(";")[0] !== "application/pdf")
    throw new FinalsError("Choose the original course PDF.", 415);
  const reader = request.body.getReader();
  const bytes = new Uint8Array(document.bytes);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.byteLength) {
        await reader.cancel();
        throw new FinalsError("The PDF does not match the supplied original.");
      }
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (offset !== bytes.byteLength) throw new FinalsError("The PDF does not match the supplied original.");
  if (await sha256Hex(bytes) !== document.sha256) throw new FinalsError("The PDF does not match the supplied original.");
  await bucket().put(objectKey(course, document), bytes, { httpMetadata: { contentType: "application/pdf" } });
}
