import { createHash } from "node:crypto";
import type { Document } from "./types";

export type PdfDocumentMeta = Pick<Document, "file" | "bytes" | "sha256">;

export type PdfStorageObject = {
  size: number;
  body: unknown;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

export type PdfStorageListResult = {
  objects: Array<{ key: string }>;
  truncated: boolean;
  cursor?: string;
};

export type PdfStoragePutOptions = {
  sha256?: string;
  httpMetadata?: {
    contentType?: string;
  };
};

export type PdfStorageBucket = {
  head(key: string): Promise<unknown | null>;
  get(
    key: string,
    options?: { range?: { offset: number; length: number } },
  ): Promise<PdfStorageObject | null>;
  list?(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<PdfStorageListResult>;
  put?(
    key: string,
    value: Uint8Array | ReadableStream<Uint8Array>,
    options?: PdfStoragePutOptions,
  ): Promise<unknown>;
};

export const PDF_CACHE_CONTROL =
  "private, max-age=86400, stale-while-revalidate=604800";

const PDF_MISMATCH_MESSAGE = "The PDF does not match the supplied original.";

type FixedLengthStreamConstructor = new (
  expectedLength: number,
) => TransformStream<Uint8Array, Uint8Array>;

function createFixedLengthStream(
  expectedLength: number,
): TransformStream<Uint8Array, Uint8Array> {
  const Ctor = (
    globalThis as { FixedLengthStream?: FixedLengthStreamConstructor }
  ).FixedLengthStream;
  if (typeof Ctor === "function") {
    return new Ctor(expectedLength);
  }
  let written = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      written += chunk.byteLength;
      if (written > expectedLength) {
        controller.error(new TypeError("FixedLengthStream overflow"));
        return;
      }
      controller.enqueue(chunk);
    },
    flush(controller) {
      if (written !== expectedLength) {
        controller.error(new TypeError("FixedLengthStream underflow"));
      }
    },
  });
}

export function pdfObjectKey(
  course: string,
  document: Pick<Document, "id" | "sha256">,
) {
  return (
    "finals/" + course + "/" + document.id + "/" + document.sha256 + ".pdf"
  );
}

export async function listCourseObjectKeysWithBucket(
  bucket: Pick<Required<PdfStorageBucket>, "list">,
  course: string,
): Promise<Set<string>> {
  const keys = new Set<string>();
  const prefix = "finals/" + course + "/";
  let cursor: string | undefined;
  for (;;) {
    const listed = await bucket.list({
      prefix,
      limit: 1000,
      ...(cursor ? { cursor } : {}),
    });
    for (const object of listed.objects) {
      keys.add(object.key);
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
  return keys;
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
  const body = object.body as
    | {
        getReader?: () => ReadableStreamDefaultReader<Uint8Array>;
        cancel?: () => Promise<void> | void;
      }
    | null
    | undefined;
  if (object.size !== document.bytes) {
    await body?.cancel?.();
    return false;
  }
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader();
    const hash = createHash("sha256");
    let totalBytes = 0;
    let finished = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          break;
        }
        const chunk =
          value instanceof Uint8Array ? value : new Uint8Array(value);
        totalBytes += chunk.byteLength;
        if (totalBytes > document.bytes) {
          await reader.cancel();
          finished = true;
          return false;
        }
        hash.update(chunk);
      }
    } catch (error) {
      if (!finished) {
        await reader.cancel().catch(() => {});
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (totalBytes !== document.bytes) return false;
    return hash.digest("hex") === document.sha256;
  }
  if (!object.arrayBuffer) return false;
  const buffer = await object.arrayBuffer();
  if (buffer.byteLength !== document.bytes) return false;
  return (await sha256Hex(buffer)) === document.sha256;
}

export async function importPdfWithBucket(
  bucket: Pick<Required<PdfStorageBucket>, "put">,
  key: string,
  document: Pick<Document, "bytes" | "sha256">,
  request: Request,
  makeError: (message: string, status: number) => Error,
) {
  const contentType = request.headers
    .get("Content-Type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (!request.body || contentType !== "application/pdf") {
    throw makeError("Choose the original course PDF.", 415);
  }

  const hash = createHash("sha256");
  let totalBytes = 0;
  let mismatch = false;
  let computedDigest: string | null = null;

  const meter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > document.bytes) {
        mismatch = true;
        controller.error(makeError(PDF_MISMATCH_MESSAGE, 400));
        return;
      }
      hash.update(bytes);
      controller.enqueue(bytes);
    },
    flush(controller) {
      if (totalBytes !== document.bytes) {
        mismatch = true;
        controller.error(makeError(PDF_MISMATCH_MESSAGE, 400));
        return;
      }
      computedDigest = hash.digest("hex");
      if (computedDigest !== document.sha256) {
        mismatch = true;
        controller.error(makeError(PDF_MISMATCH_MESSAGE, 400));
      }
    },
  });

  const fixed = createFixedLengthStream(document.bytes);
  const pipeAbort = new AbortController();
  const pipePromise = request.body
    .pipeThrough(meter)
    .pipeTo(fixed.writable, { signal: pipeAbort.signal });
  const putPromise = Promise.resolve()
    .then(() =>
      bucket.put(key, fixed.readable, {
        sha256: document.sha256,
        httpMetadata: { contentType: "application/pdf" },
      }),
    )
    .catch(async (error) => {
      pipeAbort.abort(error);
      if (!fixed.readable.locked) {
        await fixed.readable.cancel(error).catch(() => {});
      }
      throw error;
    });

  const [pipeResult, putResult] = await Promise.allSettled([
    pipePromise,
    putPromise,
  ]);

  if (mismatch) {
    throw makeError(PDF_MISMATCH_MESSAGE, 400);
  }
  if (totalBytes === document.bytes) {
    const digest = computedDigest ?? hash.digest("hex");
    if (digest !== document.sha256) {
      throw makeError(PDF_MISMATCH_MESSAGE, 400);
    }
  }
  if (putResult.status === "rejected") {
    throw putResult.reason;
  }
  if (pipeResult.status === "rejected") {
    throw pipeResult.reason;
  }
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
