export class ChatRequestError extends Error {
  readonly status?: number;
  readonly authExpired: boolean;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "ChatRequestError";
    this.status = status;
    this.authExpired = status === 401;
  }
}

export function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (
    "name" in error && (error as { name?: unknown }).name === "AbortError"
  );
}

export function isAuthExpiredError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (
    "authExpired" in error &&
    (error as { authExpired?: unknown }).authExpired === true
  ) {
    return true;
  }
  return (
    "status" in error && (error as { status?: unknown }).status === 401
  );
}

export function isTransientAuthOutageError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  return (
    "status" in error && (error as { status?: unknown }).status === 503
  );
}

export function shouldClearPendingSend(options: {
  authExpired: boolean;
  retryTag?: string;
  preservePendingSend?: boolean;
}): boolean {
  if (options.authExpired) return true;
  if (options.retryTag === "send") return false;
  return !options.preservePendingSend;
}

export function fallbackStatusError(
  status: number,
  defaultMessage = "Request failed",
): string {
  if (status === 401) {
    return "Your session expired. Sign in to continue.";
  }
  if (status === 502 || status === 503 || status === 504) {
    return `The chat service is temporarily unavailable (${status}). Retry to try again.`;
  }
  if (status >= 500) {
    return `The server encountered an error (${status}). Retry to try again.`;
  }
  if (status >= 400) {
    return `${defaultMessage} (${status}).`;
  }
  return defaultMessage;
}

export async function chatErrorFromResponse(
  response: Response,
  defaultError = "Request failed",
): Promise<ChatRequestError> {
  let errorText = "";
  try {
    const data = (await response.json()) as { error?: unknown } | null;
    if (data && typeof data.error === "string" && data.error.trim()) {
      errorText = data.error.trim();
    }
  } catch {
    /* non-JSON response body (for example, an HTML 502/503 gateway page) */
  }
  return new ChatRequestError(
    errorText || fallbackStatusError(response.status, defaultError),
    response.status,
  );
}

export async function parseChatResponse(
  response: Response,
  defaultError = "Request failed",
): Promise<unknown> {
  if (response.status === 204) {
    if (!response.ok) {
      throw new ChatRequestError(
        fallbackStatusError(response.status, defaultError),
        response.status,
      );
    }
    return {};
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    if (!response.ok) {
      throw new ChatRequestError(
        fallbackStatusError(response.status, defaultError),
        response.status,
      );
    }
    throw new ChatRequestError(
      "Received an unreadable response from the server. Retry to try again.",
      response.status,
    );
  }
  if (!response.ok) {
    const errorText =
      data &&
      typeof data === "object" &&
      "error" in data &&
      typeof (data as { error?: unknown }).error === "string" &&
      (data as { error: string }).error.trim()
        ? (data as { error: string }).error.trim()
        : fallbackStatusError(response.status, defaultError);
    throw new ChatRequestError(errorText, response.status);
  }
  return data;
}
