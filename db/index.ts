import { env } from "cloudflare:workers";
import { createClient } from "@supabase/supabase-js";
import { trackedFetch } from "../lib/subrequest-budget";

function createDatabaseClient(url: string, key: string) {
  return createClient(url, key, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      fetch: trackedFetch,
    },
  });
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
