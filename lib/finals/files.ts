import { bucket, FinalsError } from "./db";
import {
  importPdfWithBucket,
  listCourseObjectKeysWithBucket,
  pdfObjectKey,
  servePdfFromBucket,
  verifyStoredPdfWithBucket,
  type PdfStorageBucket,
} from "./pdf-serving";
import type { Document } from "./types";

const PDF_LIST_TTL_MS = 60_000;
const PDF_LIST_MISSING_TTL_MS = 15_000;
const POSITIVE_AVAILABILITY_TTL_MS = 10 * 60_000;
const MAX_CACHED_FILE_KEYS = 512;
const pdfKeyCache = new Map<string, { keys: Set<string>; until: number }>();
const availableFileCache = new Map<string, number>();

function pdfBucket() {
  return bucket() as unknown as Required<PdfStorageBucket>;
}

function setFileAvailable(key: string, until: number) {
  const now = Date.now();
  if (!availableFileCache.has(key) && availableFileCache.size >= MAX_CACHED_FILE_KEYS) {
    for (const [existingKey, expiry] of availableFileCache) {
      if (expiry <= now) availableFileCache.delete(existingKey);
    }
    while (availableFileCache.size >= MAX_CACHED_FILE_KEYS) {
      const oldest = availableFileCache.keys().next().value;
      if (oldest === undefined) break;
      availableFileCache.delete(oldest);
    }
  }
  availableFileCache.set(key, until);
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
  if (!r2 || typeof r2.list !== "function") return null;

  const keys = await listCourseObjectKeysWithBucket(
    r2 as unknown as Pick<Required<PdfStorageBucket>, "list">,
    course,
  );
  const finishedAt = Date.now();
  const positiveUntil = finishedAt + POSITIVE_AVAILABILITY_TTL_MS;
  for (const key of keys) setFileAvailable(key, positiveUntil);

  const hasMissing = Boolean(requiredKeys?.some((key) => !keys.has(key)));
  const ttl = hasMissing ? PDF_LIST_MISSING_TTL_MS : PDF_LIST_TTL_MS;
  pdfKeyCache.set(course, { keys, until: finishedAt + ttl });
  return keys;
}

export async function verifyStoredPdf(course: string, document: Document) {
  // Edition assets are content-addressed and hashed by verify:final-sync before packaging.
  return verifyStoredPdfWithBucket(pdfBucket(), pdfObjectKey(course, document), document);
}

export async function fileAvailable(course: string, document: Document) {
  const key = pdfObjectKey(course, document);
  const now = Date.now();
  const cachedUntil = availableFileCache.get(key);
  if (cachedUntil !== undefined) {
    if (cachedUntil > now) return true;
    availableFileCache.delete(key);
  }
  const r2 = bucket();
  if (!r2 || typeof r2.head !== "function") return false;
  const found = Boolean(await r2.head(key));
  if (found) setFileAvailable(key, Date.now() + POSITIVE_AVAILABILITY_TTL_MS);
  return found;
}

export async function listCourseFiles(course: string) {
  const r2 = bucket();
  if (!r2 || typeof r2.list !== "function") return new Set<string>();
  return listCourseObjectKeysWithBucket(
    r2 as unknown as Pick<Required<PdfStorageBucket>, "list">,
    course,
  );
}

export async function availableFiles(
  course: string,
  documents: readonly Pick<Document, "id" | "sha256">[],
) {
  if (!documents.length) return [];
  const keys = await listCourseFiles(course);
  return documents.map((document) => ({
    id: document.id,
    available: keys.has(pdfObjectKey(course, document)),
  }));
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
  const key = pdfObjectKey(course, document);
  await importPdfWithBucket(
    pdfBucket(),
    key,
    document,
    request,
    (message, status) => new FinalsError(message, status),
  );
  pdfKeyCache.delete(course);
  setFileAvailable(key, Date.now() + POSITIVE_AVAILABILITY_TTL_MS);
}
