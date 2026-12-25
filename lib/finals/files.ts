import { bucket, FinalsError } from "./db";
import {
  pdfObjectKey,
  servePdfFromBucket,
  sha256Hex,
  verifyStoredPdfWithBucket,
  type PdfStorageBucket,
} from "./pdf-serving";
import type { Document } from "./types";

const PDF_LIST_TTL_MS = 60_000;
const PDF_LIST_MISSING_TTL_MS = 15_000;
const pdfKeyCache = new Map<string, { keys: Set<string>; until: number }>();

function pdfBucket() {
  return bucket() as unknown as PdfStorageBucket;
}

export async function listCoursePdfKeys(
  course: string,
  requiredKeys?: readonly string[],
): Promise<Set<string> | null> {
  const now = Date.now();
  const cached = pdfKeyCache.get(course);
  if (cached && cached.until > now) {
    if (requiredKeys?.some((key) => !cached.keys.has(key))) {
      cached.until = Math.min(cached.until, now + PDF_LIST_MISSING_TTL_MS);
    }
    return cached.keys;
  }
  if (cached) pdfKeyCache.delete(course);

  const r2 = bucket();
  if (!r2) return null;

  const prefix = "finals/" + course + "/";
  const keys = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const listed = await r2.list({
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    for (const object of listed.objects) {
      keys.add(object.key);
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }

  const hasMissing = Boolean(requiredKeys?.some((key) => !keys.has(key)));
  const ttl = hasMissing ? PDF_LIST_MISSING_TTL_MS : PDF_LIST_TTL_MS;
  pdfKeyCache.set(course, { keys, until: Date.now() + ttl });
  return keys;
}

export async function verifyStoredPdf(course: string, document: Document) {
  // Edition assets are content-addressed and hashed by verify:final-sync before packaging.
  return verifyStoredPdfWithBucket(pdfBucket(), pdfObjectKey(course, document), document);
}

export async function fileAvailable(course: string, document: Document) {
  return Boolean(await bucket().head(pdfObjectKey(course, document)));
}

export async function servePdf(
  course: string,
  document: Document,
  download: boolean,
  range?: string | null,
  ifNoneMatch?: string | null,
) {
  return servePdfFromBucket(
    pdfBucket(),
    pdfObjectKey(course, document),
    document,
    download,
    range,
    ifNoneMatch,
    () => new FinalsError("This PDF isn’t available yet.", 404),
  );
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
  await bucket().put(pdfObjectKey(course, document), bytes, { httpMetadata: { contentType: "application/pdf" } });
  pdfKeyCache.delete(course);
}
