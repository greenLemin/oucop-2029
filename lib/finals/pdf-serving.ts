import type { Document } from "./types";

export type PdfDocumentMeta = Pick<Document, "file" | "bytes" | "sha256">;

export type PdfStorageObject = {
  size: number;
  body: unknown;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type PdfStorageBucket = {
  head(key: string): Promise<unknown | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<PdfStorageObject | null>;
  put?(key: string, value: Uint8Array): Promise<void>;
};

export const PDF_CACHE_CONTROL =
  "private, max-age=86400, stale-while-revalidate=604800";

export function pdfObjectKey(
  course: string,
  document: Pick<Document, "id" | "sha256">,
) {
  return (
    "finals/" + course + "/" + document.id + "/" + document.sha256 + ".pdf"
  );
}

export async function sha256Hex(bytes: BufferSource) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

export async function verifyStoredPdfWithBucket(
  bucket: Pick<PdfStorageBucket, "get">,
  key: string,
  document: Pick<Document, "bytes" | "sha256">,
) {
  const object = await bucket.get(key);
  if (!object) return false;
  if (object.size !== document.bytes) {
    const body = object.body as
      { cancel?: () => Promise<void> | void } | null | undefined;
    await body?.cancel?.();
    return false;
  }
  if (!object.arrayBuffer) return false;
  return (await sha256Hex(await object.arrayBuffer())) === document.sha256;
}

export function matchesIfNoneMatch(
  header: string | null | undefined,
  etag: string,
) {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  return trimmed
    .split(",")
    .some((part) => part.trim().replace(/^W\//i, "") === etag);
}

export async function servePdfFromBucket(
  bucket: Pick<PdfStorageBucket, "head" | "get">,
  key: string,
  document: PdfDocumentMeta,
  download: boolean,
  range: string | null | undefined,
  ifNoneMatch: string | null | undefined,
  missing: () => Error,
) {
  const etag = `"${document.sha256}"`;
  // RFC 9110: If-None-Match preconditions are evaluated before Range.
  if (matchesIfNoneMatch(ifNoneMatch, etag)) {
    const existing = await bucket.head(key);
    if (!existing) throw missing();
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": PDF_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  let start = 0;
  let end = document.bytes - 1;
  if (match) {
    start = match[1]
      ? Number(match[1])
      : Math.max(0, document.bytes - Number(match[2]));
    end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": "bytes */" + document.bytes },
      });
    }
  }
  const object = await bucket.get(
    key,
    match ? { range: { offset: start, length: end - start + 1 } } : {},
  );
  if (!object) throw missing();
  return new Response(object.body as BodyInit | null, {
    status: match ? 206 : 200,
    headers: {
      "Content-Type": "application/pdf",
      "Accept-Ranges": "bytes",
      ...(match
        ? { "Content-Range": `bytes ${start}-${end}/${object.size}` }
        : {}),
      "Content-Length": String(end - start + 1),
      "Content-Disposition":
        (download ? "attachment" : "inline") +
        "; filename*=UTF-8''" +
        encodeURIComponent(document.file),
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": PDF_CACHE_CONTROL,
    },
  });
}
