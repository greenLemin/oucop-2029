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
  return verifyStoredPdfWithBucket(
    pdfBucket(),
    pdfObjectKey(course, document),
    document,
  );
}

export async function fileAvailable(course: string, document: Document) {
  return Boolean(await bucket().head(pdfObjectKey(course, document)));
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

export async function importPdf(
  course: string,
  document: Document,
  request: Request,
) {
  return importPdfWithBucket(
    pdfBucket(),
    pdfObjectKey(course, document),
    document,
    request,
    (message, status) => new FinalsError(message, status),
  );
}
