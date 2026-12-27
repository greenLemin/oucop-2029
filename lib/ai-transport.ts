export const RETRY_BASE_MS = 250;
export const RETRY_MAX_MS = 2_000;
export const MAX_RETRIES = 3;

export function jitteredBackoffMs(
  attempt: number,
  baseMs = RETRY_BASE_MS,
  maxMs = RETRY_MAX_MS,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(ceiling * (0.5 + Math.random() * 0.5));
}

export function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type ReadUtf8LinesOptions = {
  signal?: AbortSignal;
  maxBytes?: number;
  onMaxBytes?: () => Error;
  maxBufferChars?: number;
  onMaxBufferChars?: () => Error;
};

export async function* readUtf8Lines(
  body: ReadableStream<Uint8Array>,
  options: ReadUtf8LinesOptions = {},
): AsyncGenerator<string> {
  const { signal, maxBytes, onMaxBytes, maxBufferChars, onMaxBufferChars } = options;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const stop = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", stop, { once: true });
  let buffer = "";
  let remainingBytes = maxBytes;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        buffer += decoder.decode();
      } else {
        if (remainingBytes !== undefined) {
          if (value.byteLength > remainingBytes) {
            throw onMaxBytes?.() ?? new Error("stream_byte_limit");
          }
          remainingBytes -= value.byteLength;
        }
        buffer += decoder.decode(value, { stream: true });
      }
      let end: number;
      while ((end = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        yield line;
      }
      if (maxBufferChars !== undefined && buffer.length > maxBufferChars) {
        throw onMaxBufferChars?.() ?? new Error("stream_buffer_limit");
      }
      if (done) {
        if (buffer.length > 0) {
          yield buffer.replace(/\r$/, "");
        }
        break;
      }
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
