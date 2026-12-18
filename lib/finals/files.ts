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

const PDF_CACHE_CONTROL = "private, max-age=86400, stale-while-revalidate=604800";

function matchesIfNoneMatch(header: string | null | undefined, etag: string) {
  if (!header) return false;
  const trimmed = header.trim();
  if (trimmed === "*") return true;
  return trimmed.split(",").some((part) => part.trim().replace(/^W\//i, "") === etag);
}

export async function servePdf(
  course: string,
  document: Document,
  download: boolean,
  range?: string | null,
  ifNoneMatch?: string | null,
) {
  const etag = `"${document.sha256}"`;
  const match = range?.match(/^bytes=(\d*)-(\d*)$/);
  if (!match && matchesIfNoneMatch(ifNoneMatch, etag)) {
    const existing = await bucket().head(objectKey(course, document));
    if (!existing) throw new FinalsError("This PDF isn’t available yet.", 404);
    return new Response(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": PDF_CACHE_CONTROL,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  let start = 0;
  let end = document.bytes - 1;
  if (match) {
    start = match[1] ? Number(match[1]) : Math.max(0, document.bytes - Number(match[2]));
    end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
    if (start > end) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + document.bytes } });
  }
  const object = await bucket().get(objectKey(course, document), match ? { range: { offset: start, length: end - start + 1 } } : {});
  if (!object) throw new FinalsError("This PDF isn’t available yet.", 404);
  return new Response(object.body, {
    status: match ? 206 : 200,
    headers: {
      "Content-Type": "application/pdf",
      "Accept-Ranges": "bytes",
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${object.size}` } : {}),
      "Content-Length": String(end - start + 1),
      "Content-Disposition": (download ? "attachment" : "inline") + "; filename*=UTF-8''" + encodeURIComponent(document.file),
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": PDF_CACHE_CONTROL,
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
