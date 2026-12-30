import { env } from "cloudflare:workers";
import { AuthClient } from "@supabase/auth-js";
import { PostgrestClient } from "@supabase/postgrest-js";
import { trackedFetch } from "../lib/subrequest-budget";
import { logError } from "../lib/observability/logger";
import { getSupabaseAbortContext } from "../lib/worker-context";

export function normalizeSupabaseBaseUrl(url: string): string {
  const trimmed = (url ?? "").trim();
  if (!trimmed) {
    throw new Error("SUPABASE_URL is required.");
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new Error("Invalid SUPABASE_URL: must be a valid HTTP or HTTPS URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid SUPABASE_URL: provided URL is malformed.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Invalid SUPABASE_URL: must be a valid HTTP or HTTPS URL.");
  }
  return trimmed.replace(/\/+$/, "");
}

function isCloudflareWorkers(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.userAgent === "Cloudflare-Workers"
  );
}

export const SUPABASE_FETCH_TIMEOUT_MS = 15_000;
export const SUPABASE_AUTH_TIMEOUT_MS = 5_000;

function isAbortOrTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function composeSupabaseSignal(
  callerSignal: AbortSignal | null | undefined,
  ambientSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal | undefined {
  const timeoutSignal =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
  const signals: AbortSignal[] = [];
  if (callerSignal) signals.push(callerSignal);
  if (ambientSignal && ambientSignal !== callerSignal) {
    signals.push(ambientSignal);
  }
  if (timeoutSignal) signals.push(timeoutSignal);
  if (signals.length === 0) return undefined;
  if (signals.length === 1) return signals[0];
  return AbortSignal.any(signals);
}

export function supabaseFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = SUPABASE_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const callerSignal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const ambient = getSupabaseAbortContext();
  const effectiveTimeoutMs =
    ambient?.timeoutMs !== undefined &&
    Number.isFinite(ambient.timeoutMs) &&
    ambient.timeoutMs > 0
      ? Math.min(timeoutMs, ambient.timeoutMs)
      : timeoutMs;
  const signal = composeSupabaseSignal(
    callerSignal,
    ambient?.signal,
    effectiveTimeoutMs,
  );
  if (!isCloudflareWorkers()) {
    return trackedFetch(input, { ...init, signal });
  }
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (!headers.has("Accept-Encoding")) {
    headers.set("Accept-Encoding", "gzip");
  }
  return trackedFetch(input, { ...init, headers, signal });
}

function createAuthOutageResponse(
  message: string,
  errorCode: string,
): Response {
  return new Response(JSON.stringify({ message, error_code: errorCode }), {
    status: 408,
    headers: { "Content-Type": "application/json" },
  });
}

export async function supabaseAuthFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMs = SUPABASE_AUTH_TIMEOUT_MS,
): Promise<Response> {
  const callerSignal =
    init?.signal ?? (input instanceof Request ? input.signal : undefined);
  const ambientSignal = getSupabaseAbortContext()?.signal;
  try {
    const response = await supabaseFetch(input, init, timeoutMs);
    // AuthClient.refreshSession retries AuthRetryableFetchError (thrown for
    // HTTP 5xx NETWORK_ERROR_CODES and rejected fetches) with exponential
    // backoff for up to 30s. Converting upstream 5xx responses into a synthetic
    // HTTP 408 stops retry backoff immediately while preserving
    // isAuthOutageError(error) === true and logging the upstream failure class.
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => {});
      return createAuthOutageResponse(
        `Auth upstream error (HTTP ${response.status})`,
        `upstream_http_${response.status}`,
      );
    }
    return response;
  } catch (error) {
    if (callerSignal?.aborted || ambientSignal?.aborted) {
      throw error;
    }
    if (isAbortOrTimeoutError(error)) {
      return createAuthOutageResponse(
        "Auth request timed out",
        "upstream_timeout",
      );
    }
    return createAuthOutageResponse(
      "Auth request failed",
      "upstream_network_error",
    );
  }
}

supabaseFetch.auth = supabaseAuthFetch;

function createDatabaseClient(url: string, key: string) {
  const baseUrl = normalizeSupabaseBaseUrl(url);
  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
  };
  const rest = new PostgrestClient(`${baseUrl}/rest/v1`, {
    headers,
    schema: "public",
    fetch: supabaseFetch,
  });
  const auth = new AuthClient({
    url: `${baseUrl}/auth/v1`,
    headers,
    fetch: supabaseFetch.auth,
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
    hasCustomAuthorizationHeader: true,
  });
  return {
    from: rest.from.bind(rest),
    rpc: rest.rpc.bind(rest),
    auth,
  };
}

let cachedDatabase:
  | { url: string; key: string; client: ReturnType<typeof createDatabaseClient> }
  | undefined;

export function database() {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SECRET_KEY;
  if (
    cachedDatabase &&
    cachedDatabase.url === url &&
    cachedDatabase.key === key
  ) {
    return cachedDatabase.client;
  }
  const client = createDatabaseClient(url, key);
  cachedDatabase = { url, key, client };
  return client;
}

type Result<T> = { results: T[]; meta: { changes: number }; success: boolean };
export type BatchLock = { readonly lockKey: string };
export type BatchGate = { readonly gate: Statement };
export type BatchItem = Statement | BatchLock | BatchGate;
export type BatchOptions = { readonly signal?: AbortSignal };

function normalizeBatchSignal(
  options?: BatchOptions | AbortSignal,
): AbortSignal | undefined {
  if (!options) return undefined;
  return options instanceof AbortSignal ? options : options.signal;
}

function isBatchLock(item: BatchItem): item is BatchLock {
  return "lockKey" in item && typeof item.lockKey === "string";
}

function isBatchGate(item: BatchItem): item is BatchGate {
  return (
    "gate" in item &&
    item.gate != null &&
    typeof item.gate === "object" &&
    "compile" in item.gate &&
    typeof item.gate.compile === "function"
  );
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export class Statement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new Statement(this.sql, args);
  }
  compile() {
    let index = 0;
    const binaryIndices = new Set<number>();
    const args = this.values.map((value, i) => {
      if (value instanceof ArrayBuffer) {
        binaryIndices.add(i);
        return encodeBase64Bytes(new Uint8Array(value));
      }
      if (ArrayBuffer.isView(value)) {
        binaryIndices.add(i);
        return encodeBase64Bytes(
          new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
        );
      }
      return value;
    });
    const query = this.sql
      .replace(/\bAS ([a-z]\w*[A-Z]\w*)\b/g, 'AS "$1"')
      .replace(/\?/g, () => {
        const i = index++,
          value = args[i];
        if (value == null) return "NULL";
        if (binaryIndices.has(i)) return "decode(($1->>" + i + "),'base64')";
        if (Array.isArray(value)) return "($1->" + i + ")";
        const ref = "($1->>" + i + ")";
        return typeof value === "number" ? ref + "::bigint" : ref;
      });
    if (index !== args.length) throw Error("Study parameter mismatch");
    return { query, args };
  }
  async all<T = Record<string, unknown>>(options?: BatchOptions | AbortSignal) {
    return (await batch<T>([this], options))[0];
  }
  run<T = Record<string, unknown>>(options?: BatchOptions | AbortSignal) {
    return this.all<T>(options);
  }
  async first<T = Record<string, unknown>>(
    column?: string,
    options?: BatchOptions | AbortSignal,
  ): Promise<T | null> {
    const row = (await this.all<T>(options)).results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}
function batch<T = Record<string, unknown>>(
  items: Statement[],
  options?: BatchOptions | AbortSignal,
): Promise<Result<T>[]>;
function batch<T = Record<string, unknown>>(
  items: BatchItem[],
  options?: BatchOptions | AbortSignal,
): Promise<Result<T>[]>;
async function batch<T = Record<string, unknown>>(
  items: BatchItem[],
  options?: BatchOptions | AbortSignal,
): Promise<Result<T>[]> {
  const signal = normalizeBatchSignal(options);
  signal?.throwIfAborted();
  if (!items.length) return [];
  const lockKeys: string[] = [];
  const compiled: ReturnType<Statement["compile"]>[] = [];
  const placeholderIndices = new Set<number>();
  let compiledGate: ReturnType<Statement["compile"]> | undefined;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (isBatchLock(item)) {
      const key = item.lockKey.trim();
      if (!key) throw Error("Study batch lock key must be non-empty");
      lockKeys.push(key);
      placeholderIndices.add(i);
    } else if (isBatchGate(item)) {
      if (compiledGate) throw Error("Study batch supports at most one gate");
      compiledGate = item.gate.compile();
      placeholderIndices.add(i);
    } else {
      compiled.push(item.compile());
    }
  }
  if (!compiled.length) {
    return items.map(() => ({ results: [], meta: { changes: 0 }, success: true }));
  }
  const payload: {
    statements: ReturnType<Statement["compile"]>[];
    lock_keys?: string[];
    gate?: ReturnType<Statement["compile"]>;
  } = { statements: compiled };
  if (lockKeys.length) {
    payload.lock_keys = [...new Set(lockKeys)].sort();
  }
  if (compiledGate) {
    payload.gate = compiledGate;
  }
  signal?.throwIfAborted();
  let query = database().rpc("study_batch", payload);
  if (signal) query = query.abortSignal(signal);
  let result: {
    data: Result<T>[] | null;
    error: { message: string; code?: string } | null;
  };
  try {
    result = await query;
  } catch (err) {
    signal?.throwIfAborted();
    throw err;
  }
  signal?.throwIfAborted();
  const { data, error } = result;
  if (error) {
    logError("study_batch", { code: error.code });
    const wrapped = Error(error.message) as Error & { code?: string };
    if (error.code) wrapped.code = error.code;
    throw wrapped;
  }
  if (!data) {
    throw Error("Study batch returned no data");
  }
  if (!placeholderIndices.size) return data;
  const out: Result<T>[] = [];
  let dataIdx = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (placeholderIndices.has(i)) {
      out.push({ results: [], meta: { changes: 0 }, success: true });
    } else {
      out.push(data[dataIdx++]);
    }
  }
  return out;
}
export const study = { prepare: (sql: string) => new Statement(sql), batch };
