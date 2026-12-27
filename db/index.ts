import { env } from "cloudflare:workers";
import { AuthClient } from "@supabase/auth-js";
import { PostgrestClient } from "@supabase/postgrest-js";
import { trackedFetch } from "../lib/subrequest-budget";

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

export function supabaseFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  if (!isCloudflareWorkers()) {
    return trackedFetch(input, init);
  }
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (!headers.has("Accept-Encoding")) {
    headers.set("Accept-Encoding", "gzip");
  }
  return trackedFetch(input, { ...init, headers });
}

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
    fetch: supabaseFetch,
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
    const args = this.values.map((value) =>
      value instanceof ArrayBuffer
        ? [...new Uint8Array(value)]
        : ArrayBuffer.isView(value)
          ? [
              ...new Uint8Array(
                value.buffer,
                value.byteOffset,
                value.byteLength,
              ),
            ]
          : value,
    );
    const query = this.sql
      .replace(/\bAS ([a-z]\w*[A-Z]\w*)\b/g, 'AS "$1"')
      .replace(/\?/g, () => {
        const i = index++,
          value = args[i];
        if (value == null) return "NULL";
        if (Array.isArray(value)) return "($1->" + i + ")";
        const ref = "($1->>" + i + ")";
        return typeof value === "number" ? ref + "::bigint" : ref;
      });
    if (index !== args.length) throw Error("Study parameter mismatch");
    return { query, args };
  }
  async all<T = Record<string, unknown>>() {
    return (await batch<T>([this]))[0];
  }
  run<T = Record<string, unknown>>() {
    return this.all<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}
async function batch<T = Record<string, unknown>>(
  items: Statement[],
): Promise<Result<T>[]> {
  if (!items.length) return [];
  const { data, error } = await database().rpc("study_batch", {
    statements: items.map((item) => item.compile()),
  });
  if (error) {
    console.error("study_batch", error.code);
    throw Error(error.message);
  }
  return data;
}
export const study = { prepare: (sql: string) => new Statement(sql), batch };
