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

function pdfBucket() {
  return bucket() as unknown as Required<PdfStorageBucket>;
}

export async function verifyStoredPdf(course: string, document: Document) {
  // Edition assets are content-addressed and hashed by verify:final-sync before packaging.
  return verifyStoredPdfWithBucket(pdfBucket(), pdfObjectKey(course, document), document);
}

const POSITIVE_AVAILABILITY_TTL_MS = 10 * 60_000;
const NEGATIVE_AVAILABILITY_TTL_MS = 30_000;
const MAX_CACHED_FILE_KEYS = 512;
const availableFileCache = new Map<string, number>();
const courseAvailabilityCache = new Map<string, { available: boolean; signature: string; until: number }>();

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

export async function fileAvailable(course: string, document: Document) {
  const key = pdfObjectKey(course, document);
  const now = Date.now();
  const cachedUntil = availableFileCache.get(key);
  if (cachedUntil !== undefined && cachedUntil > now) return true;
  if (cachedUntil !== undefined) availableFileCache.delete(key);
  const found = Boolean(await bucket().head(key));
  if (found) setFileAvailable(key, Date.now() + POSITIVE_AVAILABILITY_TTL_MS);
  return found;
}

export async function allFilesAvailable(course: string, documents: Document[]) {
  if (!documents.length) return true;
  const expectedKeys = documents.map((doc) => pdfObjectKey(course, doc));
  const signature = expectedKeys.join("\n");
  const now = Date.now();
  const cached = courseAvailabilityCache.get(course);
  if (cached && cached.until > now && cached.signature === signature) return cached.available;

  const prefix = "finals/" + course + "/";
  const existing = new Set<string>();
  const r2 = bucket();
  let cursor: string | undefined;
  for (;;) {
    const page = await r2.list(cursor ? { prefix, cursor } : { prefix });
    for (const object of page.objects) existing.add(object.key);
    if (!page.truncated) break;
    cursor = page.cursor;
  }

  const finishedAt = Date.now();
  let allPresent = true;
  for (const key of expectedKeys) {
    if (existing.has(key)) {
      setFileAvailable(key, finishedAt + POSITIVE_AVAILABILITY_TTL_MS);
    } else {
      allPresent = false;
    }
  }
  courseAvailabilityCache.set(course, {
    available: allPresent,
    signature,
    until: finishedAt + (allPresent ? POSITIVE_AVAILABILITY_TTL_MS : NEGATIVE_AVAILABILITY_TTL_MS),
  });
  return allPresent;
}

export async function listCourseFiles(course: string) {
  return listCourseObjectKeysWithBucket(pdfBucket(), course);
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
  courseAvailabilityCache.delete(course);
  setFileAvailable(key, Date.now() + POSITIVE_AVAILABILITY_TTL_MS);
}
