// A deleting attachment row is removed before the R2 multipart abort runs.
// The upload session row survives so GC can retry the abort, and carries the
// object key in its lease token because the session table predates this state.
const SEPARATOR = "\n";

export function encodeUploadLeaseToken(
  token: string,
  objectKey: string,
): string {
  return `${token}${SEPARATOR}${objectKey}`;
}

export function decodeUploadLeaseToken(
  value: string | null | undefined,
): { token: string; objectKey: string } | null {
  if (!value) return null;
  const index = value.indexOf(SEPARATOR);
  if (index <= 0) return null;
  const objectKey = value.slice(index + SEPARATOR.length);
  if (!objectKey) return null;
  return { token: value.slice(0, index), objectKey };
}

export function uploadLeaseObjectKey(
  value: string | null | undefined,
): string | null {
  return decodeUploadLeaseToken(value)?.objectKey ?? null;
}
