export class ProviderError extends Error {
  constructor(
    readonly code: string,
    readonly status?: number,
    readonly responseFormat?: "HTML" | "JSON",
    readonly retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

export type ChatRequestError = Error & {
  status?: number;
  retryAfterSeconds?: number;
};

export function parseRetryAfterSeconds(
  header: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isFinite(dateMs)) return undefined;
  const diff = Math.ceil((dateMs - nowMs) / 1000);
  return diff > 0 ? diff : undefined;
}

export function formatRetryAfterDelay(seconds: number): string {
  const whole = Math.max(1, Math.ceil(seconds));
  if (whole < 60) {
    return `${whole} second${whole === 1 ? "" : "s"}`;
  }
  const minutes = Math.ceil(whole / 60);
  return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
}

export function formatChatRunError(
  error: unknown,
  isFinals?: (value: unknown) => value is { message: string },
): string {
  if (isFinals?.(error)) return error.message;
  if (error instanceof ProviderError) {
    if (error.status === 429) {
      return error.retryAfterSeconds
        ? `OU is busy. Try again in ${formatRetryAfterDelay(error.retryAfterSeconds)}.`
        : "OU is busy. Try again shortly.";
    }
    if (error.status === 401 || error.status === 403) {
      return "OU denied this model request. Verify the model again in provider settings.";
    }
    if (error.code === "stream_incomplete") {
      return "OU ended the response early. The partial answer was saved.";
    }
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "The response timed out. Regenerate to continue.";
  }
  return "Chat couldn’t complete the response. Regenerate to try again.";
}

export function chatRequestError(
  message: string,
  status?: number,
  retryAfterSeconds?: number,
): ChatRequestError {
  const error = new Error(message) as ChatRequestError;
  error.status = status;
  error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

export async function readChatJson<T = Record<string, unknown>>(
  response: Response,
  fallbackError = "Request failed",
): Promise<T> {
  const headerRetryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
  if (response.status === 204) return {} as T;
  let value: unknown;
  try {
    const raw = await response.text();
    if (!raw.trim()) {
      throw new SyntaxError("Empty response body");
    }
    value = JSON.parse(raw);
  } catch {
    throw chatRequestError(
      response.ok
        ? "The Site returned an unreadable response. Try again."
        : "Sign in or reload the Site to continue.",
      response.status,
      headerRetryAfter,
    );
  }
  if (!response.ok) {
    const detail =
      value && typeof value === "object" && "error" in value && typeof value.error === "string"
        ? value.error
        : "";
    const bodyRetryAfter =
      value &&
      typeof value === "object" &&
      "retryAfterSeconds" in value &&
      typeof value.retryAfterSeconds === "number" &&
      value.retryAfterSeconds > 0
        ? Math.ceil(value.retryAfterSeconds)
        : undefined;
    throw chatRequestError(
      detail || fallbackError,
      response.status,
      headerRetryAfter ?? bodyRetryAfter,
    );
  }
  return value as T;
}
