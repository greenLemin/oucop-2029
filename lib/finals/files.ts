import { bucket, FinalsError } from "./db";
import {
  pdfObjectKey,
  servePdfFromBucket,
  sha256Hex,
  verifyStoredPdfWithBucket,
  type PdfStorageBucket,
} from "./pdf-serving";
import type { Document } from "./types";

function pdfBucket() {
  return bucket() as unknown as PdfStorageBucket;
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
  if (
    !request.body ||
    request.headers.get("Content-Type")?.split(";")[0] !== "application/pdf"
  )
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
  if (offset !== bytes.byteLength)
    throw new FinalsError("The PDF does not match the supplied original.");
  if ((await sha256Hex(bytes)) !== document.sha256)
    throw new FinalsError("The PDF does not match the supplied original.");
  await bucket().put(pdfObjectKey(course, document), bytes, {
    httpMetadata: { contentType: "application/pdf" },
  });
}
