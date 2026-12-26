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
export type BatchLock = { readonly lockKey: string };
export type BatchItem = Statement | BatchLock;

function isBatchLock(item: BatchItem): item is BatchLock {
  return "lockKey" in item && typeof item.lockKey === "string";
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
function batch<T = Record<string, unknown>>(
  items: Statement[],
): Promise<Result<T>[]>;
function batch<T = Record<string, unknown>>(
  items: BatchItem[],
): Promise<Result<T>[]>;
async function batch<T = Record<string, unknown>>(
  items: BatchItem[],
): Promise<Result<T>[]> {
  if (!items.length) return [];
  const lockKeys: string[] = [];
  const compiled: ReturnType<Statement["compile"]>[] = [];
  const lockIndices = new Set<number>();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (isBatchLock(item)) {
      const key = item.lockKey.trim();
      if (!key) throw Error("Study batch lock key must be non-empty");
      lockKeys.push(key);
      lockIndices.add(i);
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
  } = { statements: compiled };
  if (lockKeys.length) {
    payload.lock_keys = [...new Set(lockKeys)].sort();
  }
  const { data, error } = await database().rpc("study_batch", payload);
  if (error) {
    console.error("study_batch", error.code);
    throw Error(error.message);
  }
  if (!lockIndices.size) return data;
  const out: Result<T>[] = [];
  let dataIdx = 0;
  for (let i = 0; i < items.length; i += 1) {
    if (lockIndices.has(i)) {
      out.push({ results: [], meta: { changes: 0 }, success: true });
    } else {
      out.push(data[dataIdx++]);
    }
  }
  return out;
}
export const study = { prepare: (sql: string) => new Statement(sql), batch };
