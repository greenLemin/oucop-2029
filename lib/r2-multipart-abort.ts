export const UPLOAD_LEASE_MS = 60 * 60 * 1000;

export interface MultipartAbortBucket {
  resumeMultipartUpload(
    key: string,
    uploadId: string,
  ): { abort(): Promise<void> };
}

const MISSING_MULTIPART_UPLOAD_RE =
  /\b(NoSuchUpload|10024|404)\b|not\s*found|does not exist|no such upload/i;

export function isMissingMultipartUploadError(error: unknown): boolean {
  if (typeof error === "string") {
    return MISSING_MULTIPART_UPLOAD_RE.test(error);
  }
  if (!error || typeof error !== "object") return false;
  const err = error as {
    name?: unknown;
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  if (
    err.name === "NoSuchUpload" ||
    err.code === "NoSuchUpload" ||
    err.code === 10024 ||
    err.code === "10024" ||
    err.status === 404 ||
    err.statusCode === 404 ||
    err.$metadata?.httpStatusCode === 404
  ) {
    return true;
  }
  if (
    typeof err.message === "string" &&
    MISSING_MULTIPART_UPLOAD_RE.test(err.message)
  ) {
    return true;
  }
  if (err.cause && err.cause !== error) {
    return isMissingMultipartUploadError(err.cause);
  }
  return false;
}

export async function abortMultipartUploadIdempotent(
  bucket: MultipartAbortBucket,
  objectKey: string,
  uploadId: string,
): Promise<void> {
  try {
    await bucket.resumeMultipartUpload(objectKey, uploadId).abort();
  } catch (error) {
    if (isMissingMultipartUploadError(error)) return;
    throw error;
  }
}
