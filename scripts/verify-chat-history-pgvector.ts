import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

// ---------------------------------------------------------------------------
// 1. Static regression guards (must fail if raw "values" download or
//    privateSearch values.reduce is reintroduced)
// ---------------------------------------------------------------------------
{
  const retrievalSrc = readFileSync(
    path.join(repoRoot, "lib/chat/retrieval.ts"),
    "utf8",
  );

  assert.ok(
    !retrievalSrc.includes('v."values" AS data'),
    'Regression: retrieveContext must not select raw v."values" AS data from chat_history_vectors',
  );
  assert.ok(
    !/SELECT\s+[^;]*\bv\."values"\s*(?:AS\s+\w+\s*)?(?:,|\s+FROM\s+chat_history_vectors)/i.test(
      retrievalSrc,
    ),
    'Regression: retrieveContext must not fetch raw "values" column payloads from chat_history_vectors',
  );
  assert.ok(
    !/FROM\s+chat_history_vectors[\s\S]{0,250}LIMIT\s+700/i.test(retrievalSrc),
    "Regression: retrieveContext must not fetch up to 700 raw chat_history_vectors rows",
  );
  assert.ok(
    retrievalSrc.includes("OPERATOR(extensions.<=>)"),
    "retrieveContext must compute cosine distance inside Postgres with pgvector OPERATOR(extensions.<=>)",
  );
  assert.ok(
    retrievalSrc.includes("LIMIT 5"),
    "retrieveContext must cap Postgres history vector results at LIMIT 5",
  );

  // Extract privateSearch function body and ensure values.reduce is not used.
  const privateSearchStart = retrievalSrc.indexOf("async function privateSearch(");
  assert.ok(privateSearchStart >= 0, "privateSearch function must exist");
  const nextFnIdx = retrievalSrc.indexOf("\nexport function selectHistoryFromMatches(", privateSearchStart);
  assert.ok(nextFnIdx > privateSearchStart, "expected function boundary after privateSearch");
  const privateSearchBody = retrievalSrc.slice(privateSearchStart, nextFnIdx);
  assert.ok(
    !privateSearchBody.includes("values.reduce"),
    "Regression: privateSearch must not use values.reduce; use a direct indexed loop",
  );
  assert.ok(
    /for\s*\(\s*let\s+\w+\s*=\s*0\s*;/.test(privateSearchBody),
    "privateSearch must use a direct indexed for-loop for dot-product scoring",
  );

  const migrationSrc = readFileSync(
    path.join(repoRoot, "supabase/migrations/202612180032_chat_history_vectors_pgvector.sql"),
    "utf8",
  );
  assert.ok(
    migrationSrc.includes("extensions.vector(256)"),
    "migration must add extensions.vector(256) column to study.chat_history_vectors",
  );
  assert.ok(
    /revoke\s+all\s+on\s+function\s+study\.decode_history_vector_jsonb\(jsonb\)\s+from\s+public,\s*anon,\s*authenticated/i.test(
      migrationSrc,
    ),
    "migration must revoke EXECUTE on study.decode_history_vector_jsonb from public, anon, authenticated",
  );
  assert.ok(
    /grant\s+execute\s+on\s+function\s+study\.decode_history_vector_jsonb\(jsonb\)\s+to\s+service_role/i.test(
      migrationSrc,
    ),
    "migration must grant EXECUTE on study.decode_history_vector_jsonb to service_role",
  );
}

// ---------------------------------------------------------------------------
// 2. Behavioral unit & integration tests (comparing baseline JS ranking
//    against pgvector SQL contract + privateSearch indexed loop)
// ---------------------------------------------------------------------------

type StoredHistoryRow = {
  message_id: string;
  thread_id: string;
  model: string;
  created_at: number;
  embedding: Float32Array | null;
  legacyBytes: number[] | null;
};

type SqlCall = { sql: string; args: unknown[] };

const testState = {
  rows: [] as StoredHistoryRow[],
  lexicalIds: [] as string[],
  sqlCalls: [] as SqlCall[],
  batchCount: 0,
  queryEmbedding: new Array<number>(256).fill(0),
  embedOutputs: [] as number[][],
  shards: [] as { attachmentId: string; ordinal: number; object_key: string; shardRank: number }[],
  shardData: new Map<string, { id: string; values: number[] }[]>(),
  attachments: [] as {
    id: string;
    name: string;
    mime_type: string;
    object_key: string;
    size: number;
    status: string;
  }[],
  chunks: [] as {
    id: string;
    attachment_id: string;
    content: string;
    locator: string | null;
  }[],
};

function decodeLegacyBytes(bytes: number[]): Float32Array {
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

function encodeLegacyBytes(vec: Float32Array): number[] {
  return [...new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength)];
}

function baselineNormalize(values: number[]): Float32Array {
  const result = Float32Array.from(values.slice(0, 256));
  const norm = Math.hypot(...result) || 1;
  for (let i = 0; i < result.length; i++) result[i] /= norm;
  return result;
}

// Reference baseline implementation from pre-migration lib/chat/retrieval.ts
function baselineSearchHistoryFromRows(
  history: { id: string; text: string }[],
  lexical: { id: string }[],
  vectorRows: { id: string; data: number[] }[],
  semantic: { alias: string; values: number[] } | undefined,
): string[] {
  const ancestorIds = new Set(history.map(({ id }) => id));
  const semanticMatches: string[] = [];
  if (semantic && vectorRows.length) {
    const query = baselineNormalize(semantic.values);
    semanticMatches.push(
      ...vectorRows
        .filter(({ id }) => ancestorIds.has(id))
        .map(({ id, data }) => {
          const embedding = new Float32Array(Uint8Array.from(data).buffer);
          let similarity = 0;
          for (let i = 0; i < embedding.length; i++)
            similarity += embedding[i] * (query[i] ?? 0);
          return { id, similarity };
        })
        .filter(({ similarity }) => similarity > 0.31)
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, 5)
        .map(({ id }) => id),
    );
  }
  const selected = new Set(
    [...semanticMatches, ...lexical.map(({ id }) => id)]
      .filter((id) => ancestorIds.has(id))
      .slice(0, 5),
  );
  return history
    .filter(({ id }) => selected.has(id))
    .map(({ text }) => text.slice(0, 1100));
}

function pgvectorCosineDistance(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < 256; i++) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return Number.NaN;
  return 1 - dot / denom;
}

(globalThis as Record<string, unknown>).__pgvectorHistoryTestState = testState;
(globalThis as Record<string, unknown>).__pgvectorDecodeLegacy = decodeLegacyBytes;
(globalThis as Record<string, unknown>).__pgvectorCosineDistance = pgvectorCosineDistance;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:pgvec-cf", shortCircuit: true };
    }
    if (specifier === "@/lib/finals/catalog") {
      return { url: "virtual:pgvec-catalog", shortCircuit: true };
    }
    if (specifier === "@/lib/finals/corpus") {
      return { url: "virtual:pgvec-corpus", shortCircuit: true };
    }
    if (specifier === "@/lib/finals/db") {
      return { url: "virtual:pgvec-db", shortCircuit: true };
    }
    if (specifier === "./provider" && context.parentURL?.endsWith("/lib/chat/retrieval.ts")) {
      return { url: "virtual:pgvec-provider", shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = path.join(repoRoot, specifier.slice(2));
      return nextResolve(target, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:pgvec-cf") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const env = {};`,
      };
    }
    if (url === "virtual:pgvec-catalog") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export const courses = []; export const activeCourses = courses; export function findCourse() { return undefined; } export function findActiveCourse() { return undefined; }`,
      };
    }
    if (url === "virtual:pgvec-corpus") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const DEFAULT_EMBEDDING_MODEL = "Qwen3 VL Embedding 8B";
          export async function currentCorpusRevisions() { return new Map(); }
          export async function manifestDigest() { return "m"; }
          export async function retrieveWorkspaceCourseEvidence() { return []; }
          export async function retrieveWorkspaceMultiCourseEvidence() { return new Map(); }
        `,
      };
    }
    if (url === "virtual:pgvec-provider") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export async function embedContent(_cred, _alias, inputs) {
            const state = globalThis.__pgvectorHistoryTestState;
            if (state.embedOutputs.length) {
              return state.embedOutputs.slice(0, inputs.length);
            }
            return inputs.map(() => state.queryEmbedding);
          }
          export async function collectCompletion() { return ""; }
        `,
      };
    }
    if (url === "virtual:pgvec-db") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const config = {};
          export class FinalsError extends Error {
            constructor(message, status = 500) {
              super(message);
              this.status = status;
            }
          }
          export const bucket = () => ({
            async get(key) {
              const state = globalThis.__pgvectorHistoryTestState;
              const records = state.shardData.get(key);
              if (!records) return null;
              return {
                size: 1024,
                async json() { return records; },
              };
            },
          });
          function execSql(sql, args) {
            const state = globalThis.__pgvectorHistoryTestState;
            const normalized = sql.replace(/\\s+/g, " ").trim();
            state.sqlCalls.push({ sql: normalized, args });
            if (normalized.startsWith("SELECT id,name,mime_type,object_key,size,status FROM chat_attachments")) {
              return { results: state.attachments, meta: { changes: 0 }, success: true };
            }
            if (normalized.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c")) {
              if (normalized.includes("c.id IN (")) {
                const ids = new Set(args.slice(2).map(String));
                return { results: state.chunks.filter((c) => ids.has(c.id)), meta: { changes: 0 }, success: true };
              }
              return { results: [], meta: { changes: 0 }, success: true };
            }
            if (normalized.startsWith("SELECT attachment_id AS attachmentId,ordinal,object_key,shard_rank AS shardRank FROM")) {
              return { results: state.shards, meta: { changes: 0 }, success: true };
            }
            if (normalized.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND search @@")) {
              return { results: state.lexicalIds.map((id) => ({ id })), meta: { changes: 0 }, success: true };
            }
            if (normalized.startsWith("INSERT INTO chat_history_vectors")) {
              const [message_id, thread_id, model, vecLiteral] = args;
              const parsed = JSON.parse(String(vecLiteral));
              const existingIdx = state.rows.findIndex((r) => r.message_id === message_id);
              const next = {
                message_id: String(message_id),
                thread_id: String(thread_id),
                model: String(model),
                created_at: Date.now(),
                embedding: Float32Array.from(parsed),
                legacyBytes: null,
              };
              if (existingIdx >= 0) state.rows[existingIdx] = next;
              else state.rows.push(next);
              return { results: [], meta: { changes: 1 }, success: true };
            }
            if (normalized.startsWith("DELETE FROM chat_history_vectors")) {
              return { results: [], meta: { changes: 0 }, success: true };
            }
            if (normalized.includes("FROM chat_history_vectors v")) {
              const queryVec = Float32Array.from(JSON.parse(String(args[0])));
              const threadId = String(args[1]);
              const model = String(args[2]);
              const allowed = new Set((Array.isArray(args[3]) ? args[3] : []).map(String));
              const ranked = state.rows
                .filter((row) => row.thread_id === threadId && row.model === model && allowed.has(row.message_id))
                .map((row) => {
                  const vec = row.embedding ?? (row.legacyBytes ? globalThis.__pgvectorDecodeLegacy(row.legacyBytes) : null);
                  if (!vec) return { id: row.message_id, created_at: row.created_at, distance: null };
                  return {
                    id: row.message_id,
                    created_at: row.created_at,
                    distance: globalThis.__pgvectorCosineDistance(vec, queryVec),
                  };
                })
                .filter((r) => r.distance !== null && !Number.isNaN(r.distance) && (1 - r.distance) > 0.31)
                .sort((a, b) => a.distance - b.distance || b.created_at - a.created_at || a.id.localeCompare(b.id))
                .slice(0, 5)
                .map(({ id }) => ({ id }));
              return { results: ranked, meta: { changes: 0 }, success: true };
            }
            return { results: [], meta: { changes: 0 }, success: true };
          }
          export const db = () => ({
            prepare(sql) {
              let bound = [];
              const stmt = {
                sql,
                get args() { return bound; },
                bind(...args) { bound = args; return stmt; },
                async all() { return execSql(sql, bound); },
                async first() { return execSql(sql, bound).results[0] ?? null; },
                async run() { return execSql(sql, bound); },
              };
              return stmt;
            },
            async batch(stmts) {
              globalThis.__pgvectorHistoryTestState.batchCount++;
              return stmts.map((stmt) => execSql(stmt.sql, stmt.args));
            },
          });
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  formatHistoryVectorLiteral,
  indexHistory,
  retrieveContext,
  selectHistoryFromMatches,
} = await import("../lib/chat/retrieval");

// Deterministic PRNG for repeatable 700-row parity testing
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeUnitVectorWithCosine(target: Float32Array, desiredSim: number, seed: number): Float32Array {
  const rand = mulberry32(seed);
  const ortho = new Float32Array(256);
  let dot = 0;
  for (let i = 0; i < 256; i++) {
    ortho[i] = rand() * 2 - 1;
    dot += ortho[i] * target[i];
  }
  let normSq = 0;
  for (let i = 0; i < 256; i++) {
    ortho[i] -= dot * target[i];
    normSq += ortho[i] * ortho[i];
  }
  const orthoNorm = Math.sqrt(normSq) || 1;
  const sinPart = Math.sqrt(Math.max(0, 1 - desiredSim * desiredSim));
  const out = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    out[i] = desiredSim * target[i] + sinPart * (ortho[i] / orthoNorm);
  }
  const norm = Math.hypot(...out) || 1;
  for (let i = 0; i < 256; i++) out[i] /= norm;
  return out;
}

const baseModel = {
  key: "qwen-small",
  label: "Qwen Small",
  alias: "qwen-small",
  status: "verified" as const,
  media: [] as ("image" | "video")[],
  context: 32000,
  efforts: [] as string[],
  defaultEffort: "",
  reason: undefined,
  includeUsage: false,
};

const baseEmbedding = {
  alias: "embed-256",
  media: [] as ("image" | "video")[],
};

// Test 1: formatHistoryVectorLiteral unit-normalizes, zero-pads, and sanitizes
{
  const shortLit = formatHistoryVectorLiteral([3, 4]);
  const parsedShort = JSON.parse(shortLit) as number[];
  assert.equal(parsedShort.length, 256, "short vectors must be zero-padded to 256 dimensions");
  assert.ok(Math.abs(parsedShort[0] - 0.6) < 1e-6);
  assert.ok(Math.abs(parsedShort[1] - 0.8) < 1e-6);
  assert.equal(parsedShort[2], 0);
  assert.equal(parsedShort[255], 0);

  const nonFiniteLit = formatHistoryVectorLiteral([Number.NaN, Number.POSITIVE_INFINITY, 1]);
  const parsedNonFinite = JSON.parse(nonFiniteLit) as number[];
  assert.equal(parsedNonFinite.length, 256);
  assert.equal(parsedNonFinite[0], 0);
  assert.equal(parsedNonFinite[1], 0);
  assert.ok(Math.abs(parsedNonFinite[2] - 1) < 1e-6);
}

// Test 2: indexHistory writes native pgvector(256) literal to embedding column
{
  testState.rows = [];
  testState.sqlCalls = [];
  testState.embedOutputs = [
    Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0)),
    Array.from({ length: 256 }, (_, i) => (i === 1 ? 2 : 0)),
  ];
  await indexHistory({
    thread: "t-index",
    credential: "cred",
    alias: "embed-256",
    turns: [
      { id: "m-short", text: "too short" },
      { id: "m-1", text: "Pharmacokinetics clearance depends on renal filtration rate." },
      { id: "m-2", text: "Vancomycin trough monitoring reduces nephrotoxicity risk." },
    ],
    signal: new AbortController().signal,
  });
  assert.equal(testState.rows.length, 2, "indexHistory must skip turns shorter than 24 chars");
  const insertCalls = testState.sqlCalls.filter((call) =>
    call.sql.startsWith("INSERT "),
  );
  const deleteCalls = testState.sqlCalls.filter((call) =>
    call.sql.startsWith("DELETE FROM chat_history_vectors"),
  );
  assert.equal(insertCalls.length, 2, "indexHistory must issue 2 vector inserts");
  assert.ok(
    insertCalls.every(
      (call) =>
        call.sql.includes("INSERT INTO chat_history_vectors(message_id,thread_id,model,embedding)") &&
        call.sql.includes("?::extensions.vector(256)"),
    ),
    "indexHistory must write native pgvector(256) literals to embedding column",
  );
  assert.equal(deleteCalls.length, 1, "indexHistory must enforce per-thread sliding cap in the same batch");
  assert.equal(testState.rows[0].embedding?.length, 256);
  assert.ok(Math.abs((testState.rows[1].embedding?.[1] ?? 0) - 1) < 1e-6);
}

// Test 3: 700-row parity test (ancestor isolation, >0.31 threshold, legacy fallback,
//         top-5 ranking, lexical merge order, 1100-char truncation)
{
  testState.rows = [];
  testState.sqlCalls = [];
  testState.batchCount = 0;
  testState.embedOutputs = [];
  testState.attachments = [];
  testState.shards = [];
  testState.chunks = [];
  testState.shardData.clear();

  const rand = mulberry32(20261228);
  const rawQuery = Array.from({ length: 256 }, () => rand() * 2 - 1);
  const normQuery = baselineNormalize(rawQuery);
  testState.queryEmbedding = rawQuery;

  const history: {
    id: string;
    parentId: string | null;
    role: "user" | "assistant";
    text: string;
    status: string;
  }[] = [];
  const baselineVectorRows: { id: string; data: number[] }[] = [];

  // Create 700 total rows: 650 active ancestors + 50 off-branch messages
  // Place known similarities at specific indices:
  //   - off-branch messages with similarity 0.99 (must be excluded!)
  //   - active messages with similarities 0.92, 0.85 (legacy jsonb only!), 0.78, 0.61, 0.44, 0.35 (6th), 0.31 (excluded), 0.309 (excluded), zero vector (excluded)
  const specialActiveSims = new Map<number, { sim: number; legacyOnly?: boolean; zero?: boolean }>([
    [10, { sim: 0.92 }],
    [120, { sim: 0.85, legacyOnly: true }],
    [250, { sim: 0.78 }],
    [390, { sim: 0.61 }],
    [510, { sim: 0.44 }],
    [550, { sim: 0.35 }],
    [600, { sim: 0.31 }],
    [601, { sim: 0.309 }],
    [602, { sim: 0, zero: true }],
  ]);

  for (let i = 0; i < 650; i++) {
    const id = `active-${String(i).padStart(3, "0")}`;
    const longSuffix = i === 10 ? " " + "x".repeat(1400) : "";
    history.push({
      id,
      parentId: i === 0 ? null : `active-${String(i - 1).padStart(3, "0")}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Active turn ${id}: vancomycin clearance note.${longSuffix}`,
      status: "complete",
    });
    const spec = specialActiveSims.get(i);
    const vec = spec?.zero
      ? new Float32Array(256)
      : makeUnitVectorWithCosine(
          normQuery,
          spec ? spec.sim : (rand() * 0.5 - 0.25), // noise in [-0.25, 0.25] < 0.31
          1000 + i,
        );
    const bytes = encodeLegacyBytes(vec);
    baselineVectorRows.push({ id, data: bytes });
    testState.rows.push({
      message_id: id,
      thread_id: "thread-700",
      model: "embed-256",
      created_at: 1000 + i,
      embedding: spec?.legacyOnly ? null : vec,
      legacyBytes: spec?.legacyOnly ? bytes : null,
    });
  }

  for (let i = 0; i < 50; i++) {
    const id = `offbranch-${String(i).padStart(2, "0")}`;
    const vec = makeUnitVectorWithCosine(normQuery, 0.99, 9000 + i);
    const bytes = encodeLegacyBytes(vec);
    baselineVectorRows.push({ id, data: bytes });
    testState.rows.push({
      message_id: id,
      thread_id: "thread-700",
      model: "embed-256",
      created_at: 5000 + i,
      embedding: vec,
      legacyBytes: null,
    });
  }

  // Baseline vectorRows sorted by created_at DESC (as baseline SQL did)
  const baselineSorted = [...baselineVectorRows].reverse();
  testState.lexicalIds = ["active-005", "active-120", "offbranch-01"];

  const expectedHistory = baselineSearchHistoryFromRows(
    history,
    testState.lexicalIds.map((id) => ({ id })),
    baselineSorted,
    { alias: "embed-256", values: rawQuery },
  );

  const actual = await retrieveContext({
    owner: "owner-1",
    thread: "thread-700",
    query: "vancomycin clearance",
    history,
    attachments: [],
    preloadedAttachments: [],
    sourceIds: [],
    evidenceOnly: false,
    credential: "cred",
    embedding: baseEmbedding,
    model: baseModel,
    models: [baseModel],
    signal: new AbortController().signal,
    onStatus: () => {},
  });

  assert.equal(testState.batchCount, 1, "history ranking must run within the single retrieval db().batch call");
  assert.deepEqual(
    actual.history,
    expectedHistory,
    "pgvector history recall must match baseline searchHistoryFromRows identically",
  );
  assert.equal(actual.history.length, 5, "must cap recalled turns at 5");
  assert.equal(actual.history[0].length, 1100, "must truncate long turns to 1,100 characters");
  assert.ok(
    actual.history.some((text) => text.startsWith("Active turn active-120:")),
    "legacy jsonb-only row must still be recalled via fallback",
  );
  assert.ok(
    actual.history.every((text) => text.startsWith("Active turn active-")),
    "off-branch turns must never leak into recalled history",
  );

  // Also test lexical fill when fewer than 5 semantic matches pass >0.31
  const partialMerged = selectHistoryFromMatches(
    history,
    [{ id: "active-001" }, { id: "offbranch-00" }, { id: "active-002" }, { id: "active-003" }, { id: "active-004" }],
    [{ id: "active-010" }, { id: "active-120" }],
  );
  assert.equal(partialMerged.length, 5, "semantic + lexical merge must fill up to 5 active ancestor turns");
  assert.ok(partialMerged.some((t) => t.startsWith("Active turn active-001:")));
  assert.ok(partialMerged.some((t) => t.startsWith("Active turn active-002:")));
  assert.ok(partialMerged.some((t) => t.startsWith("Active turn active-003:")));
  assert.ok(!partialMerged.some((t) => t.startsWith("Active turn active-004:")));
}

// Test 4: evidenceOnly skips all chat_history_vectors queries
{
  testState.sqlCalls = [];
  const res = await retrieveContext({
    owner: "owner-1",
    thread: "thread-700",
    query: "vancomycin clearance",
    history: [{ id: "active-010", parentId: null, role: "user", text: "Prior turn", status: "complete" }],
    attachments: [],
    preloadedAttachments: [],
    sourceIds: [],
    evidenceOnly: true,
    credential: "cred",
    embedding: baseEmbedding,
    model: baseModel,
    models: [baseModel],
    signal: new AbortController().signal,
    onStatus: () => {},
  });
  assert.deepEqual(res.history, [], "evidenceOnly must return empty history");
  assert.equal(
    testState.sqlCalls.some((c) => c.sql.includes("chat_history_vectors")),
    false,
    "evidenceOnly must not query chat_history_vectors",
  );
}

// Test 5: privateSearch indexed loop matches reduce scoring on R2 vector shards
{
  testState.sqlCalls = [];
  const queryVec = Array.from({ length: 256 }, (_, i) => (i === 0 ? 1 : 0));
  testState.queryEmbedding = queryVec;
  testState.attachments = [
    {
      id: "att-1",
      name: "notes.pdf",
      mime_type: "application/pdf",
      object_key: "att/notes.pdf",
      size: 2048,
      status: "ready",
    },
  ];
  testState.shards = [
    { attachmentId: "att-1", ordinal: 0, object_key: "shard-0", shardRank: 1 },
  ];
  testState.shardData.set("shard-0", [
    { id: "chunk-high", values: [0.9, 0.1] }, // shorter than 256
    { id: "chunk-low", values: [0.2, 0.9] },  // <= 0.3 threshold
    { id: "chunk-mid", values: [0.5, 0.2] },
  ]);
  testState.chunks = [
    { id: "chunk-high", attachment_id: "att-1", content: "High relevance chunk", locator: '{"page":1}' },
    { id: "chunk-mid", attachment_id: "att-1", content: "Mid relevance chunk", locator: '{"page":2}' },
    { id: "chunk-low", attachment_id: "att-1", content: "Low relevance chunk", locator: '{"page":3}' },
  ];

  const res = await retrieveContext({
    owner: "owner-1",
    thread: "thread-700",
    query: "vancomycin",
    history: [],
    attachments: [],
    preloadedAttachments: testState.attachments,
    sourceIds: [],
    evidenceOnly: true,
    credential: "cred",
    embedding: baseEmbedding,
    model: baseModel,
    models: [baseModel],
    signal: new AbortController().signal,
    onStatus: () => {},
  });

  assert.deepEqual(
    res.evidence.map((item) => item.label),
    ["notes.pdf · p. 1", "notes.pdf · p. 2"],
    "privateSearch indexed loop must preserve exact >0.3 threshold and score ordering",
  );
}

console.log("PASS verify-chat-history-pgvector: all static, unit, and integration checks passed.");
