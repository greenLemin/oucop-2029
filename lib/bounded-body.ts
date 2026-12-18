export type BoundedBodyResult =
  | { ok: true; text: string }
  | { ok: false; status: 400 | 413 };

export function parseMediaType(contentType: string | null): string | null {
  if (!contentType) return null;
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType || null;
}

export async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<BoundedBodyResult> {
  if (!request.body) return { ok: false, status: 400 };
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // A failed cancel must not turn the size-limit response into a 500.
        }
        return { ok: false, status: 413 };
      }
      text += decoder.decode(value, { stream: true });
    }
    return { ok: true, text: text + decoder.decode() };
  } finally {
    reader.releaseLock();
  }
}
