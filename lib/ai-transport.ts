export const RETRY_BASE_MS = 250;
export const RETRY_MAX_MS = 2_000;
export const MAX_RETRIES = 3;
export const MIN_RETRY_BUDGET_MS = 150;
export const MAX_IN_REQUEST_RETRY_AFTER_MS = 5_000;

export function parseRetryAfterMs(
  header: string | null,
  now = Date.now(),
): number | undefined {
  const value = header?.trim();
  if (!value || value.startsWith("-")) return undefined;
  const delay = /^\d+(\.\d+)?$/.test(value)
    ? Number(value) * 1000
    : Date.parse(value) - now;
  return Number.isFinite(delay) ? Math.max(0, Math.round(delay)) : undefined;
}

// POST /chat/completions is not idempotent. A 5xx or a network failure after
// the request was dispatched may already have generated (and billed) a
// completion, so only 429s (rejected before dispatch) and transport failures
// known to happen while connecting are retried automatically.
export function isRetryableStatus(status: number): boolean {
  return status === 429;
}

const connectFailureCodes = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function connectFailureCode(cause: unknown, depth = 0): string | undefined {
  if (!cause || typeof cause !== "object" || depth > 4) return undefined;
  const record = cause as {
    code?: unknown;
    message?: unknown;
    errors?: unknown;
    cause?: unknown;
  };
  if (typeof record.code === "string")
    return connectFailureCodes.has(record.code) ? record.code : undefined;
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    let matched: string | undefined;
    for (const nested of record.errors) {
      const code = connectFailureCode(nested, depth + 1);
      if (!code) return undefined;
      matched = code;
    }
    return matched;
  }
  if (typeof record.message === "string") {
    const match =
      /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ENETDOWN|EADDRNOTAVAIL|UND_ERR_CONNECT_TIMEOUT)\b/.exec(
        record.message,
      );
    if (match) return match[1];
  }
  return connectFailureCode(record.cause, depth + 1);
}

export function isRetryableTransportError(
  cause: unknown,
  ...signals: (AbortSignal | undefined)[]
): boolean {
  if (signals.some((signal) => signal?.aborted)) return false;
  if (cause instanceof Error && cause.name === "TimeoutError") return false;
  return connectFailureCode(cause) !== undefined;
}

export function jitteredBackoffMs(
  attempt: number,
  baseMs = RETRY_BASE_MS,
  maxMs = RETRY_MAX_MS,
): number {
  const ceiling = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.floor(ceiling * (0.5 + Math.random() * 0.5));
}

export function retryDelayMs(
  attempt: number,
  response?: Response,
  now?: number,
): number {
  // Honor Retry-After in full; canRetry rejects it when it exceeds the
  // remaining request budget instead of clamping or retrying early.
  const hinted = response
    ? parseRetryAfterMs(response.headers.get("retry-after"), now)
    : undefined;
  if (hinted !== undefined) return hinted;
  return jitteredBackoffMs(attempt);
}

export type CanRetryOptions = {
  attempt: number;
  delayMs: number;
  signal: AbortSignal;
  remainingSubrequests: number;
  deadlineMs?: number;
  maxDelayWithoutDeadlineMs?: number;
  now?: number;
};

export function canRetry({
  attempt,
  delayMs,
  signal,
  remainingSubrequests,
  deadlineMs,
  maxDelayWithoutDeadlineMs = MAX_IN_REQUEST_RETRY_AFTER_MS,
  now = Date.now(),
}: CanRetryOptions): boolean {
  if (attempt >= MAX_RETRIES || signal.aborted) return false;
  if (remainingSubrequests <= 0) return false;
  if (deadlineMs !== undefined) {
    return delayMs <= deadlineMs - now - MIN_RETRY_BUDGET_MS;
  }
  return delayMs <= maxDelayWithoutDeadlineMs;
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

export type ReadUtf8TextOptions = {
  signal?: AbortSignal;
  maxBytes?: number;
  onMaxBytes?: () => Error;
};

export async function readUtf8Text(
  body: ReadableStream<Uint8Array>,
  options: ReadUtf8TextOptions = {},
): Promise<string> {
  const { signal, maxBytes, onMaxBytes } = options;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const stop = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", stop, { once: true });
  let text = "";
  let remainingBytes = maxBytes;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        text += decoder.decode();
        return text;
      }
      if (remainingBytes !== undefined) {
        if (value.byteLength > remainingBytes) {
          throw onMaxBytes?.() ?? new Error("stream_byte_limit");
        }
        remainingBytes -= value.byteLength;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal?.removeEventListener("abort", stop);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
