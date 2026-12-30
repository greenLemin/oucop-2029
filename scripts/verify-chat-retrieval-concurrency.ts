import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

type Deferred = {
  promise: Promise<void>;
  resolve: () => void;
};

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

type CourseFixture = {
  id: string;
  title: string;
  manifest: string;
  revision: string;
  data: {
    documents: {
      id: string;
      title: string;
      file: string;
      bytes: number;
      sha256: string;
      pages: number;
      group: string;
      kind: string;
      relativePath: string;
    }[];
    pages: { documentId: string; page: number; text: string }[];
    objectives: unknown[];
    finalScope: { teaching: Record<string, boolean> };
  };
};

type AttachmentFixture = {
  id: string;
  thread_id: string;
  user_id: string;
  name: string;
  mime_type: string;
  object_key: string;
  size: number;
  status: string;
};

type ChunkFixture = {
  id: string;
  attachment_id: string;
  content: string;
  locator: string | null;
};

type FixtureState = {
  courses: CourseFixture[];
  attachments: AttachmentFixture[];
  chunks: ChunkFixture[];
  ftsChunkIds: Set<string> | null;
  shards: { attachmentId: string; ordinal: number; object_key: string; shardRank: number }[];
  historyLexicalIds: string[];
  historyVectors: { id: string; data: number[] }[];
  bucket: Map<string, unknown>;
  r2Gets: string[];
  sqlStatements: string[];
  sqlCalls: { sql: string; args: unknown[] }[];
  gates: {
    attachments: () => Promise<void> | null;
    embed: () => Promise<void> | null;
    studyBatch: () => Promise<void> | null;
    courseRevision: () => Promise<void> | null;
    r2Get: (key: string) => Promise<void> | null;
    hybridSearch: (courseId: string) => Promise<void> | null;
  };
  failEmbed: boolean;
  embedInputs: string[][];
  failCourses: Set<string>;
  hybridSearchScores: Map<string, { document_id: string; page: number; score: number; semantic_similarity?: number | null }[]>;
  rpcArgs: { name: string; args: Record<string, unknown> }[];
  eventSeq: number;
  events: { kind: string; id: string; seq: number }[];
  activeHybridSearches: number;
  maxActiveHybridSearches: number;
};

const state: FixtureState = {
  courses: [],
  attachments: [],
  chunks: [],
  ftsChunkIds: null,
  shards: [],
  historyLexicalIds: [],
  historyVectors: [],
  bucket: new Map(),
  r2Gets: [],
  sqlStatements: [],
  sqlCalls: [],
  gates: {
    attachments: () => null,
    embed: () => null,
    studyBatch: () => null,
    courseRevision: () => null,
    r2Get: () => null,
    hybridSearch: () => null,
  },
  failEmbed: false,
  embedInputs: [],
  failCourses: new Set(),
  hybridSearchScores: new Map(),
  rpcArgs: [],
  eventSeq: 0,
  events: [],
  activeHybridSearches: 0,
  maxActiveHybridSearches: 0,
};

const globalFixture = globalThis as typeof globalThis & {
  __retrievalConcurrencyFixture: FixtureState;
};
globalFixture.__retrievalConcurrencyFixture = state;

function makeCourse(id: string, text: string): CourseFixture {
  const docId = `${id}-doc`;
  return {
    id,
    title: `Course ${id}`,
    manifest: "",
    revision: "",
    data: {
      documents: [
        {
          id: docId,
          title: `Lecture ${id}`,
          file: `${docId}.pdf`,
          bytes: 120,
          sha256: createHash("sha256").update(docId).digest("hex"),
          pages: 1,
          group: "unit-1",
          kind: "slide",
          relativePath: `${docId}.pdf`,
        },
      ],
      pages: [{ documentId: docId, page: 1, text }],
      objectives: [],
      finalScope: { teaching: { [docId]: true } },
    },
  };
}

function makeSnapshot(course: CourseFixture) {
  const body = {
    course: course.id,
    manifest: course.manifest,
    documents: course.data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
    pages: course.data.pages.map(({ documentId, page, text }) => ({
      documentId,
      page,
      text,
      purpose: "teaching",
    })),
  };
  const serialized = JSON.stringify(body);
  return {
    size: Buffer.byteLength(serialized),
    customMetadata: {
      course: course.id,
      manifest: course.manifest,
      revision: course.revision,
    },
    async json() {
      return JSON.parse(serialized);
    },
  };
}

const bundled = await build({
  stdin: {
    contents: `
      export {
        decodeHistoryVector,
        indexHistory,
        MAX_THREAD_HISTORY_VECTORS,
        retrieveContext,
        searchHistoryFromRows,
      } from './lib/chat/retrieval';
      export { manifestDigest, retrieveWorkspaceCourseEvidence } from './lib/finals/corpus';
      export { FinalsError } from './lib/finals/db';
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "retrieval-concurrency-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "workers-env",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({
          path: "catalog",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts") || args.importer.endsWith("/lib/finals/corpus.ts")) {
            return { path: "catalog", namespace: "fixture" };
          }
          return undefined;
        });
        builder.onResolve({ filter: /^(?:@\/lib\/finals\/db|\.\/lib\/finals\/db|\.\.?\/(?:finals\/)?db)$/ }, () => ({
          path: "finals-db",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^@\/db$/ }, () => ({
          path: "database",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({
          path: "admission",
          namespace: "fixture",
        }));
        builder.onResolve({ filter: /^\.\/provider$/ }, (args) => {
          if (args.importer.endsWith("/lib/chat/retrieval.ts")) {
            return { path: "provider", namespace: "fixture" };
          }
          return undefined;
        });

        builder.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
          contents: `export const env = {};`,
          loader: "js",
        }));

        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__retrievalConcurrencyFixture;
            export const courses = fixture().courses;
            export const activeCourses = fixture().courses;
            export const findCourse = (id) => {
              const course = fixture().courses.find((entry) => entry.id === id);
              return course ? { id: course.id, title: course.title, data: course.data } : undefined;
            };
            export const findActiveCourse = findCourse;
            export const findDocument = (data, id) => data.documents.find((document) => document.id === id);
            export const loadCourseExam = async () => undefined;
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__retrievalConcurrencyFixture;
            const waitGate = (gate, signal) => {
              if (signal?.aborted) return Promise.reject(signal.reason);
              if (!gate) return Promise.resolve();
              if (!signal) return gate;
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                gate.then(
                  () => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                  },
                  (err) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(err);
                  },
                );
              });
            };
            const extractSignal = (options) => (options instanceof AbortSignal ? options : options?.signal);
            export const config = {
              FINALS_EMBEDDING_MODEL: "Qwen3 VL Embedding 8B",
              FINALS_EMBEDDING_DIMENSIONS: "256",
            };
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
            export const bucket = () => ({
              async get(key) {
                const f = fixture();
                f.r2Gets.push(key);
                f.events.push({ kind: "r2_get_start", id: key, seq: ++f.eventSeq });
                try {
                  await waitGate(f.gates.r2Get(key), undefined);
                } finally {
                  f.events.push({ kind: "r2_get_end", id: key, seq: ++f.eventSeq });
                }
                return f.bucket.get(key) ?? null;
              },
              async head(key) {
                return fixture().bucket.get(key) ?? null;
              },
              async put(key, value) {
                fixture().bucket.set(key, value);
              },
              async delete(key) {
                fixture().bucket.delete(key);
              },
            });
            function execSql(sql, args) {
              const f = fixture();
              const normalized = sql.trim().replace(/\\s+/g, " ");
              f.sqlStatements.push(normalized);
              f.sqlCalls.push({ sql: normalized, args });
              if (normalized.startsWith("SELECT id,name,mime_type,object_key,size,status FROM chat_attachments")) {
                const [threadId, owner] = args;
                return {
                  results: f.attachments.filter((row) => row.thread_id === threadId && row.user_id === owner),
                  meta: { changes: 0 },
                  success: true,
                };
              }
              if (normalized.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c") && normalized.includes("c.search @@")) {
                const rows = f.ftsChunkIds
                  ? f.chunks.filter((chunk) => f.ftsChunkIds.has(chunk.id))
                  : f.chunks;
                return { results: rows, meta: { changes: 0 }, success: true };
              }
              if (normalized.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c") && normalized.includes("c.id IN (")) {
                const ids = new Set(args.slice(2).map(String));
                return {
                  results: f.chunks
                    .filter((chunk) => ids.has(chunk.id))
                    .sort((left, right) => left.id.localeCompare(right.id)),
                  meta: { changes: 0 },
                  success: true,
                };
              }
              if (normalized.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c")) {
                return { results: f.chunks, meta: { changes: 0 }, success: true };
              }
              if (normalized.startsWith("SELECT attachment_id AS attachmentId,ordinal,object_key,shard_rank AS shardRank FROM")) {
                return { results: f.shards, meta: { changes: 0 }, success: true };
              }
              if (normalized.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND search @@")) {
                return {
                  results: f.historyLexicalIds.map((id) => ({ id })),
                  meta: { changes: 0 },
                  success: true,
                };
              }
              if (normalized.startsWith("DELETE FROM chat_history_vectors")) {
                return { results: [], meta: { changes: 0 }, success: true };
              }
              if (normalized.includes("FROM chat_history_vectors v")) {
                const rawQuery = String(args[0] ?? "[]");
                const queryVec = JSON.parse(rawQuery);
                let rows = f.historyVectors;
                if (normalized.includes("jsonb_array_elements_text(?)")) {
                  const allowed = new Set((Array.isArray(args[3]) ? args[3] : []).map(String));
                  rows = rows.filter((row) => allowed.has(row.id));
                }
                const ranked = rows
                  .map((row, idx) => {
                    const emb = new Float32Array(Uint8Array.from(row.data).buffer);
                    let dot = 0;
                    let normA = 0;
                    let normB = 0;
                    const len = Math.max(emb.length, queryVec.length);
                    for (let i = 0; i < len; i++) {
                      const a = emb[i] ?? 0;
                      const b = queryVec[i] ?? 0;
                      dot += a * b;
                      normA += a * a;
                      normB += b * b;
                    }
                    const denom = Math.sqrt(normA) * Math.sqrt(normB);
                    const similarity = denom > 0 ? dot / denom : Number.NaN;
                    return { id: row.id, similarity, idx };
                  })
                  .filter((entry) => Number.isFinite(entry.similarity) && entry.similarity > 0.31)
                  .sort((left, right) => right.similarity - left.similarity || left.idx - right.idx)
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
                  async all(options) {
                    const signal = extractSignal(options);
                    signal?.throwIfAborted();
                    const f = fixture();
                    f.events.push({ kind: "attachments_start", id: "attachments", seq: ++f.eventSeq });
                    try {
                      await waitGate(f.gates.attachments(), signal);
                    } finally {
                      f.events.push({ kind: "attachments_end", id: "attachments", seq: ++f.eventSeq });
                    }
                    return execSql(sql, bound);
                  },
                  async first(_column, options) {
                    const res = await stmt.all(options);
                    return res.results[0] ?? null;
                  },
                  async run(options) {
                    return stmt.all(options);
                  },
                };
                return stmt;
              },
              async batch(statements, options) {
                const signal = extractSignal(options);
                signal?.throwIfAborted();
                const f = fixture();
                f.events.push({ kind: "study_batch_start", id: "batch", seq: ++f.eventSeq });
                try {
                  await waitGate(f.gates.studyBatch(), signal);
                } finally {
                  f.events.push({ kind: "study_batch_end", id: "batch", seq: ++f.eventSeq });
                }
                return statements.map((stmt) => execSql(stmt.sql, stmt.args));
              },
            });
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__retrievalConcurrencyFixture;
            const waitGate = (gate, signal) => {
              if (signal?.aborted) return Promise.reject(signal.reason);
              if (!gate) return Promise.resolve();
              if (!signal) return gate;
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                gate.then(
                  () => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                  },
                  (err) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(err);
                  },
                );
              });
            };
            function query(table) {
              const spec = { table, equals: [], inValues: null, signal: null };
              const builder = {
                select() { return builder; },
                eq(col, val) { spec.equals.push([col, val]); return builder; },
                in(col, vals) { spec.inValues = [col, vals]; return builder; },
                order() { return builder; },
                range() { return builder; },
                abortSignal(nextSignal) { spec.signal = nextSignal; return builder; },
                async maybeSingle() {
                  const f = fixture();
                  if (spec.table === "courses") {
                    const gate = f.gates.courseRevision();
                    if (gate) {
                      f.events.push({ kind: "revision_start", id: "courses", seq: ++f.eventSeq });
                      try {
                        await waitGate(gate, spec.signal);
                      } finally {
                        f.events.push({ kind: "revision_end", id: "courses", seq: ++f.eventSeq });
                      }
                    }
                  }
                  const res = resolve();
                  return { data: res.data?.[0] ?? null, error: null };
                },
                then(res, rej) {
                  const run = async () => {
                    const f = fixture();
                    if (spec.table === "courses") {
                      const gate = f.gates.courseRevision();
                      if (gate) {
                        f.events.push({ kind: "revision_start", id: "courses", seq: ++f.eventSeq });
                        try {
                          await waitGate(gate, spec.signal);
                        } finally {
                          f.events.push({ kind: "revision_end", id: "courses", seq: ++f.eventSeq });
                        }
                      }
                    }
                    return resolve();
                  };
                  return run().then(res, rej);
                },
              };
              function resolve() {
                const f = fixture();
                if (spec.table === "courses") {
                  let rows = f.courses
                    .filter((c) => !f.failCourses.has(c.id))
                    .map(({ id, manifest, revision }) => ({ id, manifest, revision }));
                  if (spec.inValues) rows = rows.filter((r) => spec.inValues[1].includes(r.id));
                  for (const [col, val] of spec.equals) {
                    if (col === "id") rows = rows.filter((r) => r.id === val);
                  }
                  return { data: rows, error: null };
                }
                if (spec.table === "documents") {
                  const courseId = spec.equals.find(([col]) => col === "course")?.[1];
                  if (f.failCourses.has(String(courseId))) return { data: null, error: { message: "unavailable" } };
                  const course = f.courses.find((c) => c.id === courseId);
                  return { data: course?.data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })) ?? [], error: null };
                }
                if (spec.table === "pages") {
                  const courseId = spec.equals.find(([col]) => col === "course")?.[1];
                  if (f.failCourses.has(String(courseId))) return { data: null, error: { message: "unavailable" } };
                  const course = f.courses.find((c) => c.id === courseId);
                  return {
                    data: course?.data.pages.map(({ documentId, page, text }) => ({ documentId, page, purpose: "teaching", text })) ?? [],
                    error: null,
                  };
                }
                return { data: [], error: null };
              }
              return builder;
            }
            export function database() {
              return {
                from(table) { return query(table); },
                rpc(name, args) {
                  let signal = null;
                  const run = async () => {
                  const f = fixture();
                  f.rpcArgs.push({ name, args });
                  if (name === "hybrid_search" || name === "search_course_pages") {
                    const courseId = String(args.course_id);
                    f.activeHybridSearches++;
                    f.maxActiveHybridSearches = Math.max(f.maxActiveHybridSearches, f.activeHybridSearches);
                    f.events.push({ kind: "hybrid_start", id: courseId, seq: ++f.eventSeq });
                    try {
                      await waitGate(f.gates.hybridSearch(courseId), signal);
                    } finally {
                      f.activeHybridSearches--;
                      f.events.push({ kind: "hybrid_end", id: courseId, seq: ++f.eventSeq });
                    }
                    const hits = f.hybridSearchScores.get(courseId) ?? [];
                    if (name === "hybrid_search") return { data: hits, error: null };
                    const course = f.courses.find((c) => c.id === courseId);
                    const allowedDocs = Array.isArray(args.doc_ids) ? new Set(args.doc_ids) : null;
                    const hasVector = Array.isArray(args.query_vector) && args.query_vector.length > 0;
                    const rows = hits
                      .filter((hit) => !allowedDocs || allowedDocs.has(hit.document_id))
                      .map((hit) => {
                        const page = course?.data.pages.find(
                          (p) => p.documentId === hit.document_id && p.page === hit.page,
                        );
                        return {
                          document_id: hit.document_id,
                          page: hit.page,
                          purpose: "teaching",
                          body: page?.text ?? "",
                          score: hit.score,
                          semantic_similarity: hasVector
                            ? (hit.semantic_similarity !== undefined ? hit.semantic_similarity : 0.65)
                            : null,
                        };
                      });
                    return { data: rows, error: null };
                  }
                  if (name === "workspace_hybrid_search") {
                    const courseIds = Array.isArray(args.course_ids) ? args.course_ids.map(String) : [];
                    const hasVector = Array.isArray(args.query_vector) && args.query_vector.length > 0;
                    f.activeHybridSearches++;
                    f.maxActiveHybridSearches = Math.max(f.maxActiveHybridSearches, f.activeHybridSearches);
                    f.events.push({ kind: "hybrid_start", id: "workspace", seq: ++f.eventSeq });
                    try {
                      await waitGate(f.gates.hybridSearch("workspace"), signal);
                    } finally {
                      f.activeHybridSearches--;
                      f.events.push({ kind: "hybrid_end", id: "workspace", seq: ++f.eventSeq });
                    }
                    const rows = [];
                    for (const courseId of courseIds) {
                      const course = f.courses.find((c) => c.id === courseId);
                      const hits = f.hybridSearchScores.get(courseId) ?? [];
                      for (const hit of hits) {
                        const page = course?.data.pages.find(
                          (p) => p.documentId === hit.document_id && p.page === hit.page,
                        );
                        rows.push({
                          course: courseId,
                          document_id: hit.document_id,
                          page: hit.page,
                          purpose: "teaching",
                          body: page?.text ?? "",
                          score: hit.score,
                          semantic_similarity: hasVector
                            ? (hit.semantic_similarity !== undefined ? hit.semantic_similarity : 0.65)
                            : null,
                        });
                      }
                    }
                    return { data: rows, error: null };
                  }
                  return { data: null, error: null };
                  };
                  const builder = {
                    abortSignal(nextSignal) { signal = nextSignal; return builder; },
                    then(res, rej) { return run().then(res, rej); },
                  };
                  return builder;
                },
              };
            }
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^admission$/, namespace: "fixture" }, () => ({
          contents: `
            export async function admitProviderCall() { return "call"; }
            export async function releaseProviderCall() {}
          `,
          loader: "js",
        }));

        builder.onLoad({ filter: /^provider$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__retrievalConcurrencyFixture;
            const waitGate = (gate, signal) => {
              if (signal?.aborted) return Promise.reject(signal.reason);
              if (!gate) return Promise.resolve();
              if (!signal) return gate;
              return new Promise((resolve, reject) => {
                const onAbort = () => reject(signal.reason);
                signal.addEventListener("abort", onAbort, { once: true });
                gate.then(
                  () => {
                    signal.removeEventListener("abort", onAbort);
                    resolve();
                  },
                  (err) => {
                    signal.removeEventListener("abort", onAbort);
                    reject(err);
                  },
                );
              });
            };
            export async function embedContent(_credential, _alias, inputs, signal) {
              const f = fixture();
              f.embedInputs.push(inputs);
              f.events.push({ kind: "embed_start", id: "embed", seq: ++f.eventSeq });
              try {
                await waitGate(f.gates.embed(), signal);
              } finally {
                f.events.push({ kind: "embed_end", id: "embed", seq: ++f.eventSeq });
              }
              if (f.failEmbed) throw new Error("Embedding service unavailable");
              return inputs.map(() => Array.from({ length: 512 }, () => 0.04419417382415922));
            }
            export async function collectCompletion() { return ""; }
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const dir = await mkdtemp(join(tmpdir(), "verify-chat-retrieval-concurrency-"));
try {
  const modPath = join(dir, "bundle.mjs");
  await writeFile(modPath, bundled.outputFiles[0].text);
  const mod = await import(modPath);
  const { retrieveContext, manifestDigest, retrieveWorkspaceCourseEvidence, FinalsError } = mod as {
    retrieveContext: (input: Record<string, unknown>) => Promise<{
      evidence: { id: string; label: string; href: string; text: string }[];
      mediaParts: unknown[];
      mediaBytes: number;
      history: string[];
      semantic: boolean;
    }>;
    manifestDigest: (data: unknown) => Promise<string>;
    retrieveWorkspaceCourseEvidence: (
      scope: { course: string; data: unknown },
      query: string,
      selected: ReadonlySet<string> | undefined,
      embedding: { alias: string; values: number[] } | undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
      knownRevision?: string | null,
    ) => Promise<{ score: number; text: string; source: { documentId: string; page: number; label: string } }[]>;
    FinalsError: new (message: string, status?: number) => Error & { status: number };
  };

  async function seedCourses(prefix: string, count: number, textFor?: (index: number, id: string) => string) {
    state.courses.length = 0;
    state.hybridSearchScores.clear();
    state.failCourses.clear();
    for (let i = 0; i < count; i++) {
      const id = `${prefix}-${i}`;
      const text = textFor
        ? textFor(i, id)
        : `Vancomycin renal pharmacokinetics dosing protocol marker in ${id}.`;
      const course = makeCourse(id, text);
      course.manifest = await manifestDigest(course.data);
      const body = {
        course: course.id,
        manifest: course.manifest,
        documents: course.data.documents.map(({ id: docId, sha256, pages }) => ({ id: docId, sha256, pages })),
        pages: course.data.pages.map(({ documentId, page, text: pageText }) => ({
          documentId,
          page,
          text: pageText,
          purpose: "teaching",
        })),
      };
      course.revision = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      state.courses.push(course);
      state.bucket.set(`finals/${course.id}/corpus-${course.revision}.json`, makeSnapshot(course));
      state.hybridSearchScores.set(course.id, [
        { document_id: `${course.id}-doc`, page: 1, score: 0.5 },
      ]);
    }
  }

  function resetRunState() {
    state.r2Gets.length = 0;
    state.sqlStatements.length = 0;
    state.sqlCalls.length = 0;
    state.ftsChunkIds = null;
    state.shards = [];
    state.historyVectors = [];
    state.eventSeq = 0;
    state.events.length = 0;
    state.rpcArgs.length = 0;
    state.activeHybridSearches = 0;
    state.maxActiveHybridSearches = 0;
    state.failEmbed = false;
    state.failCourses.clear();
    state.gates = {
      attachments: () => null,
      embed: () => null,
      studyBatch: () => null,
      courseRevision: () => null,
      r2Get: () => null,
      hybridSearch: () => null,
    };
  }

  const baseModel = {
    key: "deepseek",
    label: "DeepSeek",
    alias: "DeepSeek",
    status: "verified",
    media: ["image"],
    efforts: ["low"],
    includeUsage: true,
  };
  const baseEmbedding = { alias: "Qwen3 VL Embedding 8B", media: [] };

  // 1. attachmentRows and embedContent execute concurrently; missing attachment throws 404; embed failure falls back.
  {
    await seedCourses("stage1", 2);
    resetRunState();
    state.attachments = [
      {
        id: "att-1",
        thread_id: "thread-1",
        user_id: "owner-1",
        name: "notes.pdf",
        mime_type: "application/pdf",
        object_key: "notes-key",
        size: 100,
        status: "complete",
      },
    ];
    state.chunks = [
      {
        id: "chunk-1",
        attachment_id: "att-1",
        content: "Vancomycin renal pharmacokinetics dosing notes from uploaded PDF.",
        locator: JSON.stringify({ page: 2 }),
      },
    ];
    const attachmentsStarted = createDeferred();
    const embedStarted = createDeferred();
    const attachmentsGate = createDeferred();
    const embedGate = createDeferred();
    state.gates.attachments = () => {
      attachmentsStarted.resolve();
      return attachmentsGate.promise;
    };
    state.gates.embed = () => {
      embedStarted.resolve();
      return embedGate.promise;
    };
    const statuses: string[] = [];
    try {
      const pending = retrieveContext({
        owner: "owner-1",
        thread: "thread-1",
        query: "vancomycin renal pharmacokinetics",
        history: [],
        attachments: ["att-1"],
        sourceIds: [],
        evidenceOnly: false,
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: (s: string) => statuses.push(s),
      });
      await Promise.all([attachmentsStarted.promise, embedStarted.promise]);
      attachmentsGate.resolve();
      embedGate.resolve();
      await pending;
    } finally {
      attachmentsGate.resolve();
      embedGate.resolve();
      state.gates.attachments = () => null;
      state.gates.embed = () => null;
    }
    const attStartSeq = state.events.find((e) => e.kind === "attachments_start")?.seq ?? Infinity;
    const embStartSeq = state.events.find((e) => e.kind === "embed_start")?.seq ?? Infinity;
    const attEndSeq = state.events.find((e) => e.kind === "attachments_end")?.seq ?? -1;
    const embEndSeq = state.events.find((e) => e.kind === "embed_end")?.seq ?? -1;
    assert.ok(
      attStartSeq < embEndSeq && embStartSeq < attEndSeq,
      "attachmentRows and embedContent must both start before either finishes",
    );

    // Missing selected attachment throws 404 FinalsError.
    await assert.rejects(
      () =>
        retrieveContext({
          owner: "owner-1",
          thread: "thread-1",
          query: "vancomycin renal pharmacokinetics",
          history: [],
          attachments: ["att-missing"],
          sourceIds: [],
          evidenceOnly: false,
          credential: "cred",
          embedding: baseEmbedding,
          model: baseModel,
          models: [baseModel],
          signal: new AbortController().signal,
          onStatus: () => {},
        }),
      (err: unknown) => err instanceof FinalsError && err.status === 404,
      "missing attachment must throw 404 FinalsError",
    );

    // Embed failure emits "Full-text retrieval" fallback.
    resetRunState();
    state.failEmbed = true;
    const fallbackStatuses: string[] = [];
    const fallbackRes = await retrieveContext({
      owner: "owner-1",
      thread: "thread-1",
      query: "vancomycin renal pharmacokinetics",
      history: [],
      attachments: ["att-1"],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: (s: string) => fallbackStatuses.push(s),
    });
    assert.equal(fallbackRes.semantic, false);
    assert.ok(fallbackStatuses.includes("Full-text retrieval"), "embed failure must emit Full-text retrieval");
  }

  // 2. 6-course concurrency overlap: course hybrid search and private/history study_batch
  //    must both enter in flight concurrently before either resolves, with zero R2 snapshot reads.
  {
    await seedCourses("bench", 6);
    resetRunState();
    state.attachments = [
      {
        id: "att-bench",
        thread_id: "thread-bench",
        user_id: "owner-bench",
        name: "slides.pdf",
        mime_type: "application/pdf",
        object_key: "slides-key",
        size: 100,
        status: "complete",
      },
    ];
    state.chunks = [
      {
        id: "chunk-bench-1",
        attachment_id: "att-bench",
        content: "Vancomycin renal pharmacokinetics dosing marker in attachment.",
        locator: JSON.stringify({ page: 1 }),
      },
    ];
    state.historyLexicalIds = ["msg-1"];
    const historyTurns = [
      { id: "msg-1", role: "user", text: "Earlier discussion of vancomycin renal pharmacokinetics." },
    ];
    const hybridStarted = createDeferred();
    const studyBatchStarted = createDeferred();
    const hybridGate = createDeferred();
    const studyBatchGate = createDeferred();
    state.gates.hybridSearch = () => {
      hybridStarted.resolve();
      return hybridGate.promise;
    };
    state.gates.studyBatch = () => {
      studyBatchStarted.resolve();
      return studyBatchGate.promise;
    };

    let res: Awaited<ReturnType<typeof retrieveContext>>;
    try {
      const pending = retrieveContext({
        owner: "owner-bench",
        thread: "thread-bench",
        query: "vancomycin renal pharmacokinetics",
        history: historyTurns,
        attachments: ["att-bench"],
        sourceIds: [],
        evidenceOnly: false,
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
      await Promise.all([hybridStarted.promise, studyBatchStarted.promise]);
      hybridGate.resolve();
      studyBatchGate.resolve();
      res = await pending;
    } finally {
      hybridGate.resolve();
      studyBatchGate.resolve();
      state.gates.hybridSearch = () => null;
      state.gates.studyBatch = () => null;
    }

    assert.equal(state.r2Gets.length, 0, "narrow Postgres retrieval performs zero R2 snapshot reads on cold turns");
    assert.equal(res.history.length, 1, "history search returned matching turn");
    assert.ok(res.evidence.length >= 6, "returned evidence from courses and attachment");

    // Verify private/history SQL batch ran concurrently with course retrieval.
    const batchStart = state.events.find((e) => e.kind === "study_batch_start")?.seq ?? Infinity;
    const batchEnd = state.events.find((e) => e.kind === "study_batch_end")?.seq ?? -1;
    const firstHybridStart = Math.min(
      ...state.events.filter((e) => e.kind === "hybrid_start").map((e) => e.seq),
    );
    const firstHybridEnd = Math.min(
      ...state.events.filter((e) => e.kind === "hybrid_end").map((e) => e.seq),
    );
    assert.ok(
      batchStart < firstHybridEnd && firstHybridStart < batchEnd,
      "private attachment and history batch must overlap concurrently with course searches",
    );

    // Warm second turn across the same 6 courses: still zero R2 snapshot reads.
    state.r2Gets.length = 0;
    await retrieveContext({
      owner: "owner-bench",
      thread: "thread-bench",
      query: "vancomycin renal pharmacokinetics",
      history: historyTurns,
      attachments: ["att-bench"],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(
      state.r2Gets.length,
      0,
      `warm turns must also perform zero R2 snapshot reads (got ${state.r2Gets.length} R2 reads)`,
    );
  }

  // 3. Deterministic tie-breaking by course order regardless of parallel completion order.
  {
    await seedCourses(
      "tie",
      6,
      () => "Identical vancomycin renal pharmacokinetics dosing protocol text for tie breaking.",
    );
    state.attachments = [];
    state.chunks = [];
    state.historyLexicalIds = [];

    const runWithCompletionOrder = async (order: string[]) => {
      resetRunState();
      const gates = new Map<string, Deferred>(order.map((id) => [id, createDeferred()]));
      const started = new Map<string, Deferred>(order.map((id) => [id, createDeferred()]));
      const workspaceStarted = createDeferred();
      let usedWorkspaceRpc = false;
      state.gates.hybridSearch = (id) => {
        if (id === "workspace") {
          usedWorkspaceRpc = true;
          workspaceStarted.resolve();
          return null;
        }
        started.get(id)?.resolve();
        return gates.get(id)?.promise ?? null;
      };
      try {
        const pending = retrieveContext({
          owner: "owner-tie",
          thread: "thread-tie",
          query: "vancomycin renal pharmacokinetics",
          history: [],
          attachments: [],
          sourceIds: [],
          evidenceOnly: true,
          credential: "cred",
          embedding: baseEmbedding,
          model: baseModel,
          models: [baseModel],
          signal: new AbortController().signal,
          onStatus: () => {},
        });
        await Promise.race([
          workspaceStarted.promise,
          Promise.all([...started.values()].map((d) => d.promise)),
        ]);
        if (!usedWorkspaceRpc) {
          for (const id of order) {
            gates.get(id)?.resolve();
            await Promise.resolve();
          }
        }
        return await pending;
      } finally {
        for (const gate of gates.values()) gate.resolve();
        state.gates.hybridSearch = () => null;
      }
    };

    const forward = await runWithCompletionOrder(["tie-0", "tie-1", "tie-2", "tie-3", "tie-4", "tie-5"]);
    const reversed = await runWithCompletionOrder(["tie-5", "tie-4", "tie-3", "tie-2", "tie-1", "tie-0"]);

    assert.deepEqual(
      reversed.evidence,
      forward.evidence,
      "equal-scoring citations must be identical regardless of parallel completion order",
    );
    assert.deepEqual(
      forward.evidence.map((e) => e.label),
      Array.from({ length: 6 }, (_, i) => `Lecture tie-${i} · p. 1`),
      "equal-scoring citations must follow deterministic catalog course order",
    );
    assert.deepEqual(
      forward.evidence.map((e) => e.id),
      ["S1", "S2", "S3", "S4", "S5", "S6"],
    );

    // Also verify evidenceOnly: true skipped history SQL queries.
    assert.ok(
      !state.sqlStatements.some((sql) => sql.includes("kind='message'") || sql.includes("chat_history_vectors")),
      "evidenceOnly: true must skip history queries",
    );
  }

  // 4. Partial course failure returns healthy courses, attachments, and history, and emits unavailability status ONCE.
  {
    await seedCourses("partial", 6);
    resetRunState();
    state.failCourses.add("partial-1");
    state.failCourses.add("partial-4");
    state.attachments = [
      {
        id: "att-p",
        thread_id: "thread-p",
        user_id: "owner-p",
        name: "study.pdf",
        mime_type: "application/pdf",
        object_key: "study-key",
        size: 100,
        status: "complete",
      },
    ];
    state.chunks = [
      {
        id: "chunk-p",
        attachment_id: "att-p",
        content: "Vancomycin renal pharmacokinetics attachment excerpt.",
        locator: JSON.stringify({ page: 1 }),
      },
    ];
    state.historyLexicalIds = ["hist-p"];
    const statuses: string[] = [];
    const partialRes = await retrieveContext({
      owner: "owner-p",
      thread: "thread-p",
      query: "vancomycin renal pharmacokinetics",
      history: [{ id: "hist-p", role: "user", text: "Previous vancomycin renal question." }],
      attachments: ["att-p"],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: (s: string) => statuses.push(s),
    });
    const unavailableCount = statuses.filter(
      (s) => s === "Some course materials are temporarily unavailable.",
    ).length;
    assert.equal(
      unavailableCount,
      1,
      `expected unavailable status once across 2 failed courses, got ${unavailableCount}`,
    );
    assert.equal(partialRes.history.length, 1, "history still returned when courses partially fail");
    assert.ok(
      partialRes.evidence.some((e) => e.label.includes("study.pdf")),
      "attachments still returned when courses partially fail",
    );
    assert.ok(
      partialRes.evidence.filter((e) => e.label.startsWith("Lecture partial-")).length === 4,
      "all 4 healthy courses still returned evidence",
    );
  }

  // 5. AbortSignal propagation rethrows abort immediately instead of treating abort as partial course failure.
  {
    await seedCourses("abort", 6);
    resetRunState();
    state.attachments = [];
    state.chunks = [];
    const controller = new AbortController();
    const statuses: string[] = [];
    const abortGate = createDeferred();
    let hybridEntered = false;
    state.gates.hybridSearch = () => {
      hybridEntered = true;
      if (!controller.signal.aborted) {
        controller.abort(new DOMException("Cancelled by user", "AbortError"));
      }
      return abortGate.promise;
    };
    try {
      await assert.rejects(
        () =>
          retrieveContext({
            owner: "owner-abort",
            thread: "thread-abort",
            query: "vancomycin renal pharmacokinetics",
            history: [],
            attachments: [],
            sourceIds: [],
            evidenceOnly: true,
            credential: "cred",
            embedding: baseEmbedding,
            model: baseModel,
            models: [baseModel],
            signal: controller.signal,
            onStatus: (s: string) => statuses.push(s),
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
        "aborted retrieveContext must reject with AbortError",
      );
    } finally {
      abortGate.resolve();
      state.gates.hybridSearch = () => null;
    }
    assert.equal(hybridEntered, true, "abort must trigger during in-flight hybrid search");
    assert.equal(
      statuses.filter((s) => s === "Some course materials are temporarily unavailable.").length,
      0,
      "abort must not be treated as a partial course failure",
    );
  }

  // 6. Bounded course concurrency caps active in-flight per-course lookups when source-scoped across >6 courses.
  {
    await seedCourses("cap", 10);
    resetRunState();
    state.attachments = [];
    state.chunks = [];
    const waitingGates: Deferred[] = [];
    let releaseScheduled = false;
    state.gates.hybridSearch = () => {
      const gate = createDeferred();
      waitingGates.push(gate);
      if (!releaseScheduled) {
        releaseScheduled = true;
        setImmediate(() => {
          releaseScheduled = false;
          const batch = waitingGates.splice(0, waitingGates.length);
          for (const entry of batch) entry.resolve();
        });
      }
      return gate.promise;
    };
    try {
      await retrieveContext({
        owner: "owner-cap",
        thread: "thread-cap",
        query: "vancomycin renal pharmacokinetics",
        history: [],
        attachments: [],
        sourceIds: state.courses.map((c) => `${c.id}:${c.id}-doc`),
        evidenceOnly: true,
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
    } finally {
      for (const gate of waitingGates.splice(0, waitingGates.length)) gate.resolve();
      state.gates.hybridSearch = () => null;
    }
    assert.ok(
      state.maxActiveHybridSearches <= 6 && state.maxActiveHybridSearches >= 2,
      `expected bounded course concurrency in [2, 6] across 10 courses, got peak=${state.maxActiveHybridSearches}`,
    );
  }

  // 7. Direct retrieveWorkspaceCourseEvidence overlap test (revision validation overlaps search_course_pages).
  {
    await seedCourses("direct", 1);
    resetRunState();
    const revisionStarted = createDeferred();
    const hybridStarted = createDeferred();
    const revisionGate = createDeferred();
    const hybridGate = createDeferred();
    state.gates.courseRevision = () => {
      revisionStarted.resolve();
      return revisionGate.promise;
    };
    state.gates.hybridSearch = () => {
      hybridStarted.resolve();
      return hybridGate.promise;
    };
    const course = state.courses[0];
    let matches: Awaited<ReturnType<typeof retrieveWorkspaceCourseEvidence>>;
    try {
      const pending = retrieveWorkspaceCourseEvidence(
        { course: course.id, data: course.data },
        "vancomycin renal pharmacokinetics",
        undefined,
        undefined,
        new AbortController().signal,
      );
      await Promise.all([revisionStarted.promise, hybridStarted.promise]);
      revisionGate.resolve();
      hybridGate.resolve();
      matches = await pending;
    } finally {
      revisionGate.resolve();
      hybridGate.resolve();
      state.gates.courseRevision = () => null;
      state.gates.hybridSearch = () => null;
    }
    assert.ok(matches.length > 0, "direct retrieveWorkspaceCourseEvidence returned matches");
    assert.equal(state.r2Gets.length, 0, "direct retrieveWorkspaceCourseEvidence performs zero R2 reads");
    const revStartSeq = state.events.find((e) => e.kind === "revision_start")?.seq ?? Infinity;
    const revEndSeq = state.events.find((e) => e.kind === "revision_end")?.seq ?? -1;
    const hybStartSeq = state.events.find((e) => e.kind === "hybrid_start")?.seq ?? Infinity;
    const hybEndSeq = state.events.find((e) => e.kind === "hybrid_end")?.seq ?? -1;
    assert.ok(
      revStartSeq < hybEndSeq && hybStartSeq < revEndSeq,
      "retrieveWorkspaceCourseEvidence must overlap search_course_pages with revision lookup",
    );
  }

  // 8. Exact-ID semantic chunk fetch (no LIMIT 240 preload) and SQL ancestor history filter.
  {
    state.courses.length = 0;
    resetRunState();
    const threadId = "thread-exact-id-history";
    state.attachments = [
      {
        id: "att-big",
        thread_id: threadId,
        user_id: "owner-exact",
        name: "pk-handbook.pdf",
        mime_type: "application/pdf",
        object_key: "pk-handbook-key",
        size: 500_000,
        status: "complete",
      },
    ];
    state.chunks = Array.from({ length: 240 }, (_, i) => ({
      id: `chunk-${String(i).padStart(3, "0")}`,
      attachment_id: "att-big",
      content:
        i === 4 || i === 19 || i === 77
          ? `Vancomycin renal pharmacokinetics target AUC section ${i}.`
          : `Unrelated filler chapter ${i}.`,
      locator: JSON.stringify({ page: i + 1 }),
    }));
    // Only chunk-004 comes back from lexical FTS; chunk-019 and chunk-077 are semantic-only hits.
    state.ftsChunkIds = new Set(["chunk-004"]);
    state.shards = [
      { attachmentId: "att-big", ordinal: 0, object_key: "shard-exact-0", shardRank: 1 },
    ];
    const strongVec = Array.from({ length: 256 }, () => 0.0625);
    const weakVec = Array.from({ length: 256 }, (_, idx) => (idx % 2 === 0 ? 0.0625 : -0.0625));
    const shardPayload = JSON.stringify([
      { id: "chunk-004", values: strongVec },
      { id: "chunk-019", values: strongVec },
      { id: "chunk-077", values: strongVec },
      { id: "chunk-099", values: weakVec },
    ]);
    state.bucket.set("shard-exact-0", {
      size: Buffer.byteLength(shardPayload),
      async json() {
        return JSON.parse(shardPayload);
      },
    });

    const toUint8 = (values: number[]) => {
      const f32 = Float32Array.from(values);
      return [...new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength)];
    };
    const activeHistory = Array.from({ length: 100 }, (_, i) => ({
      id: `active-${String(i).padStart(3, "0")}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Active branch message ${i} on vancomycin dosing.`,
    }));
    const activeTopIds = new Set(["active-001", "active-002", "active-003", "active-004", "active-005"]);
    state.historyLexicalIds = [];
    state.historyVectors = [
      ...Array.from({ length: 600 }, (_, i) => ({
        id: `offbranch-${String(i).padStart(3, "0")}`,
        data: toUint8(strongVec),
      })),
      ...activeHistory.map((turn) => ({
        id: turn.id,
        data: toUint8(activeTopIds.has(turn.id) ? strongVec : weakVec),
      })),
    ];

    const res = await retrieveContext({
      owner: "owner-exact",
      thread: threadId,
      query: "vancomycin renal pharmacokinetics",
      history: activeHistory,
      attachments: [],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });

    // Regression: never execute a speculative LIMIT 240 preload query.
    assert.ok(
      !state.sqlStatements.some((sql) => sql.includes("LIMIT 240")),
      "initial batch must never execute a speculative LIMIT 240 chunk preload",
    );

    // Exact-ID lookup fetched only the 2 missing semantic hits (chunk-019, chunk-077), not chunk-004 or 240 rows.
    const exactLookups = state.sqlCalls.filter((call) => call.sql.includes("c.id IN ("));
    assert.equal(exactLookups.length, 1, "expected exactly 1 exact-ID chunk lookup statement");
    assert.deepEqual(
      exactLookups[0].args.slice(2),
      ["chunk-019", "chunk-077"],
      "exact-ID lookup must request only non-FTS semantic hit IDs in deterministic order",
    );
    assert.deepEqual(
      res.evidence.map((item) => item.label),
      ["pk-handbook.pdf · p. 5", "pk-handbook.pdf · p. 20", "pk-handbook.pdf · p. 78"],
      "evidence preserves exact scoring and deterministic tie-breaking across FTS + exact-ID hits",
    );

    // SQL ancestor history filter bound active ancestor IDs and ranked top 5 active-branch turns in Postgres via pgvector.
    const historyQuery = state.sqlCalls.find((call) => call.sql.includes("FROM chat_history_vectors"));
    assert.ok(historyQuery, "expected chat_history_vectors query");
    assert.ok(
      historyQuery.sql.includes("v.message_id IN (SELECT jsonb_array_elements_text(?))"),
      "historySemanticIdx must filter active ancestor IDs in SQL via jsonb_array_elements_text",
    );
    assert.ok(
      historyQuery.sql.includes("OPERATOR(extensions.<=>)") && historyQuery.sql.includes("LIMIT 5"),
      "historySemanticIdx must rank in Postgres via pgvector cosine distance and LIMIT 5",
    );
    assert.ok(
      !historyQuery.sql.includes('v."values" AS data'),
      "historySemanticIdx must not fetch raw values payloads from chat_history_vectors",
    );
    assert.deepEqual(
      historyQuery.args[3],
      activeHistory.map((turn) => turn.id),
      "historySemanticIdx must bind active ancestor ID array",
    );
    assert.equal(res.history.length, 5, "history returns top 5 active-branch semantic turns");
    assert.ok(
      res.history.every((text) => text.startsWith("Active branch message")),
      "zero off-branch turns returned",
    );

    // Full overlap with initialChunks adds zero exact-ID lookup batches.
    resetRunState();
    state.ftsChunkIds = new Set(["chunk-004", "chunk-019", "chunk-077"]);
    state.shards = [
      { attachmentId: "att-big", ordinal: 0, object_key: "shard-exact-0", shardRank: 1 },
    ];
    await retrieveContext({
      owner: "owner-exact",
      thread: threadId,
      query: "vancomycin renal pharmacokinetics",
      history: [],
      attachments: [],
      sourceIds: [],
      evidenceOnly: true,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(
      state.sqlCalls.filter((call) => call.sql.includes("c.id IN (")).length,
      0,
      "full overlap between semantic hits and initialChunks must add zero exact-ID lookup queries",
    );
  }

  // 9. Empty-terms fallback: unrecognized short clinical query still runs embedContent and activeCourses.
  {
    await seedCourses("fallback", 2);
    resetRunState();
    state.embedInputs = [];
    state.attachments = [];
    state.chunks = [];
    const fallbackRes = await retrieveContext({
      owner: "owner-fallback",
      thread: "thread-fallback",
      query: "  What is K+?  ",
      history: [],
      attachments: [],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.deepEqual(
      state.embedInputs,
      [["What is K+?"]],
      "empty-terms fallback query must embed the trimmed raw query",
    );
    assert.equal(fallbackRes.semantic, true, "fallback query must produce semantic embedding");
    assert.ok(
      state.events.some((e) => e.kind === "hybrid_start"),
      "fallback query must include activeCourses and run course search",
    );
    assert.ok(
      fallbackRes.evidence.length > 0,
      "fallback query must return semantic course evidence",
    );

    // Pure stopword/whitespace queries must still skip embedding and course search.
    for (const stopwordQuery of ["What is this?", "   "]) {
      resetRunState();
      state.embedInputs = [];
      const emptyRes = await retrieveContext({
        owner: "owner-stop",
        thread: "thread-stop",
        query: stopwordQuery,
        history: [],
        attachments: [],
        sourceIds: [],
        evidenceOnly: false,
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
      assert.equal(
        state.embedInputs.length,
        0,
        `stopword/empty query ${JSON.stringify(stopwordQuery)} must not call embedContent`,
      );
      assert.equal(
        state.events.filter((e) => e.kind === "hybrid_start").length,
        0,
        `stopword/empty query ${JSON.stringify(stopwordQuery)} must not search courses`,
      );
      assert.equal(emptyRes.evidence.length, 0);
    }
  }

  // 10. Per-source chunk cap: single-attachment evidenceOnly allows up to 8 chunks,
  // multi-attachment evidenceOnly allows up to 6 per source (global cap 14),
  // and unrestricted mode keeps the 3-chunk cap.
  {
    await seedCourses("cap-evidence", 1);
    resetRunState();
    state.courses.length = 0;
    state.attachments = [
      {
        id: "att-solo",
        thread_id: "thread-solo",
        user_id: "owner-solo",
        name: "SoloStudyGuide.pdf",
        mime_type: "application/pdf",
        object_key: "uploads/solo.pdf",
        size: 1024,
        status: "ready",
      },
      {
        id: "att-second",
        thread_id: "thread-solo",
        user_id: "owner-solo",
        name: "SecondStudyGuide.pdf",
        mime_type: "application/pdf",
        object_key: "uploads/second.pdf",
        size: 1024,
        status: "ready",
      },
    ];
    state.chunks = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `solo-chunk-${i + 1}`,
        attachment_id: "att-solo",
        content: `Vancomycin pharmacokinetics renal dosing section ${i + 1}.`,
        locator: JSON.stringify({ page: i + 1 }),
      })),
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `second-chunk-${i + 1}`,
        attachment_id: "att-second",
        content: `Vancomycin pharmacokinetics trough monitoring section ${i + 1}.`,
        locator: JSON.stringify({ page: i + 1 }),
      })),
    ];

    const soloEvidenceOnly = await retrieveContext({
      owner: "owner-solo",
      thread: "thread-solo",
      query: "vancomycin pharmacokinetics",
      history: [],
      attachments: ["att-solo"],
      sourceIds: [],
      evidenceOnly: true,
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(
      soloEvidenceOnly.evidence.length,
      8,
      "single-attachment evidenceOnly mode must return up to 8 chunks for that attachment",
    );

    const multiEvidenceOnly = await retrieveContext({
      owner: "owner-solo",
      thread: "thread-solo",
      query: "vancomycin pharmacokinetics",
      history: [],
      attachments: ["att-solo", "att-second"],
      sourceIds: [],
      evidenceOnly: true,
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(
      multiEvidenceOnly.evidence.length,
      12,
      "two-attachment evidenceOnly mode must cap each source at 6 chunks (total 12 <= 14)",
    );

    const unrestricted = await retrieveContext({
      owner: "owner-solo",
      thread: "thread-solo",
      query: "vancomycin pharmacokinetics",
      history: [],
      attachments: ["att-solo"],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    const soloInUnrestricted = unrestricted.evidence.filter((e) =>
      e.label.startsWith("SoloStudyGuide.pdf"),
    );
    assert.equal(
      soloInUnrestricted.length,
      3,
      "unrestricted mode must keep the 3-chunk per-source cap",
    );
  }

  // 11. Mixed turn: matching thread attachment outranks orthogonal course slides (only attachment enters evidence).
  {
    await seedCourses("mixed-ortho", 2, (_i, id) => `Unrelated dermatology ointment vehicle notes in ${id}.`);
    resetRunState();
    for (const course of state.courses) {
      state.hybridSearchScores.set(course.id, [
        { document_id: `${course.id}-doc`, page: 1, score: 0.01639, semantic_similarity: 0.0 },
      ]);
    }
    state.attachments = [
      {
        id: "att-clinic",
        thread_id: "thread-mixed",
        user_id: "owner-mixed",
        name: "ClinicNotes.pdf",
        mime_type: "application/pdf",
        object_key: "uploads/clinic.pdf",
        size: 512,
        status: "ready",
      },
    ];
    state.chunks = [
      {
        id: "clinic-chunk-1",
        attachment_id: "att-clinic",
        content: "Zirconium clinic protocol specifies 42 mg twice daily monitoring.",
        locator: JSON.stringify({ page: 1 }),
      },
    ];
    const mixedRes = await retrieveContext({
      owner: "owner-mixed",
      thread: "thread-mixed",
      query: "What is the zirconium clinic protocol dose?",
      history: [],
      attachments: [],
      sourceIds: [],
      evidenceOnly: false,
      credential: "cred",
      embedding: baseEmbedding,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.ok(mixedRes.evidence.length > 0, "matching thread attachment must enter evidence");
    assert.ok(
      mixedRes.evidence.every((item) => item.label.startsWith("ClinicNotes.pdf")),
      `orthogonal course slides must not enter evidence alongside matching attachment, got ${JSON.stringify(mixedRes.evidence.map((e) => e.label))}`,
    );
  }

  // 12. Unanswerable queries return 0 evidence (enabling zero-evidence abstention in runs.ts),
  // while broad selected-source requests (summarize, compare, quiz, cards, guide, empty terms)
  // enable scoped fallback and retrieve representative pages from each selected document.
  {
    await seedCourses("broad-intent", 2, (_i, id) => `Pharmacology lecture teaching notes for ${id}.`);
    resetRunState();
    state.attachments = [];
    state.chunks = [];
    for (const course of state.courses) {
      state.hybridSearchScores.set(course.id, [
        { document_id: `${course.id}-doc`, page: 1, score: 0.01639, semantic_similarity: 0.05 },
      ]);
    }

    // 12a. Unselected tutor quiz/cards/guide turns on unanswerable query return 0 evidence.
    for (const studyMode of ["quiz", "cards", "guide"] as const) {
      resetRunState();
      const res = await retrieveContext({
        course: "broad-intent-0",
        owner: "owner-abstain",
        thread: "thread-abstain",
        query: "What is the half-life of Martian unicornium?",
        history: [],
        attachments: [],
        sourceIds: [],
        evidenceOnly: false,
        studyMode,
        broadFallback: studyMode === "quiz",
        credential: "cred",
        embedding: baseEmbedding,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
      assert.equal(
        res.evidence.length,
        0,
        `unselected tutor ${studyMode} turn on unanswerable query must return 0 evidence`,
      );
    }

    // 12b. Evidence-only factual query with selected sources and no embeddings returns 0 evidence.
    const selectedSources = ["broad-intent-0:broad-intent-0-doc", "broad-intent-1:broad-intent-1-doc"];
    resetRunState();
    const selectedFactual = await retrieveContext({
      owner: "owner-abstain",
      thread: "thread-abstain",
      query: "What is the boiling point of Martian unicornium?",
      history: [],
      attachments: [],
      sourceIds: selectedSources,
      evidenceOnly: true,
      studyMode: "ask",
      credential: "cred",
      embedding: undefined,
      model: baseModel,
      models: [baseModel],
      signal: new AbortController().signal,
      onStatus: () => {},
    });
    assert.equal(selectedFactual.evidence.length, 0,
      "factual selected-source query with no matches must return 0 evidence");
    assert.ok(
      state.rpcArgs
        .filter((call) => call.name === "search_course_pages")
        .every((call) => call.args.include_scoped_fallback === false),
      "factual selected-source query must disable include_scoped_fallback",
    );

    // 12c. Broad selected-source turns enable include_scoped_fallback and return each selected document.
    const broadCases: { label: string; query: string; studyMode?: string; broadFallback?: boolean }[] = [
      { label: "summarize", query: "Summarize these two lectures", studyMode: "ask" },
      { label: "compare", query: "Compare these lectures", studyMode: "compare" },
      { label: "quiz", query: "Quiz me on these slides", studyMode: "quiz", broadFallback: true },
      { label: "cards", query: "Make flashcards for these lectures", studyMode: "cards" },
      { label: "guide", query: "Build a study guide", studyMode: "guide" },
      { label: "empty-terms", query: "What is this?", studyMode: "ask" },
    ];
    for (const testCase of broadCases) {
      resetRunState();
      const broadRes = await retrieveContext({
        owner: "owner-broad",
        thread: "thread-broad",
        query: testCase.query,
        history: [],
        attachments: [],
        sourceIds: selectedSources,
        evidenceOnly: true,
        studyMode: testCase.studyMode,
        broadFallback: testCase.broadFallback,
        credential: "cred",
        embedding: undefined,
        model: baseModel,
        models: [baseModel],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
      assert.ok(
        broadRes.evidence.some((e) => e.label.includes("Lecture broad-intent-0")),
        `broad case (${testCase.label}) must include representative page from broad-intent-0`,
      );
      assert.ok(
        broadRes.evidence.some((e) => e.label.includes("Lecture broad-intent-1")),
        `broad case (${testCase.label}) must include representative page from broad-intent-1`,
      );
      assert.ok(
        state.rpcArgs
          .filter((call) => call.name === "search_course_pages")
          .every((call) => call.args.include_scoped_fallback === true),
        `broad case (${testCase.label}) must enable include_scoped_fallback`,
      );
    }
  }

  // 13. indexHistory writes compact pgvector(256) embedding literals + enforces the
  // 700-row per-thread sliding cap in the same db().batch() call.
  {
    const {
      indexHistory,
      MAX_THREAD_HISTORY_VECTORS,
    } = mod as {
      indexHistory: (input: {
        thread: string;
        credential: string;
        alias: string;
        turns: Array<{ id: string; text: string }>;
        signal: AbortSignal;
      }) => Promise<void>;
      MAX_THREAD_HISTORY_VECTORS: number;
    };

    assert.equal(MAX_THREAD_HISTORY_VECTORS, 700, "per-thread sliding cap must be 700 rows");

    state.sqlCalls.length = 0;
    await indexHistory({
      thread: "thread-cap-check",
      credential: "cred",
      alias: "embed-model",
      turns: [
        { id: "m-1", text: "First turn with enough text to be indexed semantically." },
        { id: "m-2", text: "Second turn with enough text to be indexed semantically." },
      ],
      signal: new AbortController().signal,
    });
    const inserts = state.sqlCalls.filter((c) => c.sql.includes("INSERT INTO chat_history_vectors"));
    const deletes = state.sqlCalls.filter((c) => c.sql.includes("DELETE FROM chat_history_vectors"));
    assert.equal(inserts.length, 2, "indexHistory must insert 2 vectors");
    assert.ok(inserts[0].sql.includes("embedding"), "indexHistory must write to pgvector embedding column");
    assert.ok(inserts[0].sql.includes("?::extensions.vector(256)"), "indexHistory must cast literal to extensions.vector(256)");
    const parsedVec = JSON.parse(String(inserts[0].args[3])) as number[];
    assert.equal(parsedVec.length, 256, "bound pgvector literal must have 256 dimensions");
    assert.equal(deletes.length, 1, "indexHistory must append per-thread sliding cap DELETE in the same batch");
    assert.deepEqual(deletes[0].args, ["thread-cap-check", "thread-cap-check", 700]);
  }

  console.log("Chat retrieval concurrency, benchmark, determinism, cache, partial-failure, semantic-gating, and abort checks passed.");
} finally {
  await rm(dir, { recursive: true, force: true });
}
