import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPostgrestClient } from "./supabase-clients.mjs";

function parseOptionalPositiveInt(raw, name) {
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

export function parseEmbedConfig(env = process.env) {
  if (!env.OU_LITELLM_API_KEY || env.FINALS_EMBEDDING_DIMENSIONS !== "512") {
    throw Error("Missing OU configuration");
  }
  const startId = parseOptionalPositiveInt(env.START_ID, "START_ID");
  const endId = parseOptionalPositiveInt(env.END_ID, "END_ID");
  if (startId !== null && endId !== null && startId > endId) {
    throw Error(`Invalid ID range: START_ID (${startId}) > END_ID (${endId})`);
  }
  const course = env.COURSE?.trim() || null;
  return {
    startId,
    endId,
    course,
    initialLastId: startId !== null ? startId - 1 : 0,
  };
}

export function buildPendingChunksQuery(
  db,
  { lastId, endId = null, course = null, limit = 32 },
) {
  let query = db
    .from("chunks")
    .select("id,body")
    .gt("id", lastId)
    .is("embedding", null);
  if (course !== null) {
    query = query.eq("course", course);
  }
  if (endId !== null) {
    query = query.lte("id", endId);
  }
  return query.order("id").limit(limit);
}

export async function embedBatch({
  db,
  env = process.env,
  fetchImpl = fetch,
  state,
  config,
  log = console.log,
}) {
  const { data: rows, error } = await buildPendingChunksQuery(db, {
    lastId: state.lastId,
    endId: config.endId,
    course: config.course,
  });
  if (error) throw Error(error.message);
  if (!rows.length) return { done: true, saved: 0 };
  const res = await fetchImpl(env.FINALS_EMBEDDING_ENDPOINT, {
    method: "POST",
    signal: AbortSignal.timeout(60000),
    headers: {
      Authorization: "Bearer " + env.OU_LITELLM_API_KEY,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.FINALS_EMBEDDING_MODEL,
      input: rows.map((r) => r.body),
    }),
  });
  if (!res.ok)
    throw Error(
      "Provider " + res.status + " " + res.headers.get("content-type"),
    );
  const { data } = await res.json();
  if (data.length !== rows.length) throw Error("Count mismatch");
  const vectors = data
    .sort((a, b) => a.index - b.index)
    .map(({ index, embedding }, i) => {
      const v = embedding.slice(0, 512),
        norm = Math.hypot(...v);
      if (index !== i || v.length !== 512 || !norm || !v.every(Number.isFinite))
        throw Error("Invalid embedding");
      return { id: rows[i].id, embedding: v.map((x) => x / norm) };
    });
  const saved = await db.rpc("save_embeddings", { items: vectors });
  if (saved.error) throw Error(saved.error.message);
  const savedCount = Number(saved.data);
  if (!Number.isInteger(savedCount) || savedCount <= 0) {
    const err = Error(
      `save_embeddings saved ${saved.data} rows for batch ending at id ${rows.at(-1).id}`,
    );
    err.retryable = false;
    throw err;
  }
  state.lastId = rows.at(-1).id;
  state.totalEmbedded += savedCount;
  log(state.lastId, savedCount);
  return { done: false, saved: savedCount };
}

/**
 * @param {{
 *   db?: { from: Function, rpc: Function },
 *   env?: NodeJS.ProcessEnv,
 *   fetchImpl?: typeof fetch,
 *   sleep?: (ms: number) => Promise<void>,
 *   log?: (...args: unknown[]) => void,
 *   errorLog?: (...args: unknown[]) => void,
 * }} [options]
 */
export async function runEmbed({
  db = undefined,
  env = process.env,
  fetchImpl = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = console.log,
  errorLog = console.error,
} = {}) {
  const config = parseEmbedConfig(env);
  const client =
    db ?? createPostgrestClient(env.SUPABASE_URL, env.SUPABASE_SECRET_KEY);
  const state = {
    lastId: config.initialLastId,
    totalEmbedded: 0,
  };
  for (let failures = 0; ; ) {
    try {
      const result = await embedBatch({
        db: client,
        env,
        fetchImpl,
        state,
        config,
        log,
      });
      if (result.done) break;
      failures = 0;
    } catch (e) {
      errorLog(e.message);
      if (
        e.retryable === false ||
        ++failures >= 4 ||
        /Provider 40[13]/.test(e.message)
      )
        throw e;
      await sleep(2000 * 2 ** failures);
    }
  }
  log("embedded_total", state.totalEmbedded);
  return { totalEmbedded: state.totalEmbedded, lastId: state.lastId };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  await runEmbed();
}
