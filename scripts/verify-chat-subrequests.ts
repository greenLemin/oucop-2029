import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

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

type ThreadState = {
  id: string;
  owner: string;
  title: string;
  headId: string | null;
  updatedAt: number;
  revision: number;
  activeRunId: string | null;
  skillJson: string;
};

type MessageState = {
  id: string;
  threadId: string;
  parentId: string | null;
  role: "user" | "assistant";
  text: string;
  status: string;
  citations: string;
  usage: string | null;
  quizEligible: number;
  payload: string;
};

type RunState = {
  id: string;
  threadId: string;
  owner: string;
  assistantId: string;
  status: string;
  updatedAt: number;
  payload: string;
};

type AttachmentState = {
  id: string;
  thread_id: string;
  user_id: string;
  name: string;
  mime_type: string;
  object_key: string;
  size: number;
  status: string;
};

type FixtureState = {
  env: Record<string, string>;
  config: Record<string, string>;
  courses: CourseFixture[];
  capabilityRows: { key: string; fingerprint: string; payload: string }[];
  threads: Map<string, ThreadState>;
  messages: Map<string, MessageState>;
  runs: Map<string, RunState>;
  attachments: AttachmentState[];
  chunks: { id: string; attachment_id: string; content: string; locator: string | null }[];
  shards: { object_key: string }[];
  bucket: Map<string, unknown>;
  outbound: number;
  internalTrack: () => void;
  fetchCalls: string[];
  r2Gets: string[];
  batchLog: string[][];
  providerMode: "fast" | "slow";
  pendingSaves: number;
  cancelAfterPendingSaves: number;
  slowCancelSignal: AbortSignal | null;
};

const state: FixtureState = {
  env: {},
  config: {},
  courses: [],
  capabilityRows: [],
  threads: new Map(),
  messages: new Map(),
  runs: new Map(),
  attachments: [],
  chunks: [],
  shards: [],
  bucket: new Map(),
  outbound: 0,
  internalTrack: () => {},
  fetchCalls: [],
  r2Gets: [],
  batchLog: [],
  providerMode: "fast",
  pendingSaves: 0,
  cancelAfterPendingSaves: 0,
  slowCancelSignal: null,
};

const globalFixture = globalThis as typeof globalThis & {
  __chatFixture: FixtureState & {
    study: unknown;
    bucketProxy: unknown;
    database: () => unknown;
    findCourse: (id: string) => unknown;
  };
  __chatTrack: () => void;
};
globalFixture.__chatFixture = Object.assign(state, {
  study: null,
  bucketProxy: null,
  database: () => null,
  findCourse: () => undefined,
});

function trackBoth() {
  state.outbound++;
  globalFixture.__chatTrack?.();
}

function makeCourse(prefix: string, index: number): CourseFixture {
  const id = `${prefix}-${index}`;
  const docId = `${id}-doc`;
  const text = `${id} unique evidence marker teaching notes with enough detail for retrieval.`;
  return {
    id,
    title: `Course ${id}`,
    manifest: "",
    revision: `rev-${id}`,
    data: {
      documents: [{
        id: docId,
        title: "Fixture Lecture",
        file: `${docId}.pdf`,
        bytes: 100,
        sha256: createHash("sha256").update(docId).digest("hex"),
        pages: 1,
        group: "fixture",
        kind: "slide",
        relativePath: `${docId}.pdf`,
      }],
      pages: [{ documentId: docId, page: 1, text }],
      objectives: [],
      finalScope: { teaching: { [docId]: true } },
    },
  };
}

function snapshotFor(course: CourseFixture) {
  const corpus = {
    course: course.id,
    documents: course.data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })),
    pages: course.data.pages.map(({ documentId, page, text }) => ({
      documentId,
      page,
      text,
      purpose: "teaching",
    })),
  };
  const body = JSON.stringify(corpus);
  return {
    size: Buffer.byteLength(body),
    customMetadata: { revision: course.revision, manifest: course.manifest },
    async json() {
      return JSON.parse(body);
    },
  };
}

function makeR2Proxy() {
  const methods = {
    async get(key: string) {
      trackBoth();
      state.r2Gets.push(key);
      return state.bucket.get(key) ?? null;
    },
    async head(key: string) {
      trackBoth();
      return state.bucket.get(key) ?? null;
    },
    async put(key: string, value: unknown) {
      trackBoth();
      state.bucket.set(key, value);
    },
    async delete(key: string) {
      trackBoth();
      state.bucket.delete(key);
    },
  };
  return new Proxy(methods, {
    get(target, property) {
      const member = Reflect.get(target, property) as unknown;
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

function messageColumnsRow(message: MessageState) {
  return {
    id: message.id,
    parentId: message.parentId,
    role: message.role,
    text: message.text,
    status: message.status,
    citations: message.citations,
    usage: message.usage,
    quiz_eligible: message.quizEligible,
    payload: message.payload,
  };
}

function executeStatement(sqlInput: string, args: unknown[]): { results: unknown[]; meta: { changes: number }; success: boolean } {
  const sql = sqlInput.trim().replace(/\s+/g, " ");
  const ok = (results: unknown[] = [], changes = 0) => ({ results, meta: { changes }, success: true });
  if (sql.startsWith("SELECT key,fingerprint,payload FROM chat_capabilities")) {
    const keys = new Set(args.map(String));
    return ok(state.capabilityRows.filter((row) => keys.has(row.key)));
  }
  if (sql.startsWith("DELETE FROM finals_ai_active WHERE call_id=")) return ok([], 1);
  if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE call_id=")) return ok([], 1);
  if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE expires_at<=")) return ok([], 0);
  if (sql.startsWith("DELETE FROM finals_ai_active WHERE expires_at<=")) return ok([], 0);
  if (sql.startsWith("SELECT id,title,pinned,head_id AS")) {
    const thread = state.threads.get(String(args[0]));
    if (!thread || thread.owner !== String(args[1])) return ok([]);
    return ok([{
      id: thread.id,
      title: thread.title,
      pinned: 0,
      headId: thread.headId,
      updatedAt: thread.updatedAt,
      revision: thread.revision,
      activeRunId: thread.activeRunId,
      skillJson: thread.skillJson,
    }]);
  }
  if (
    sql.startsWith("SELECT id FROM chat_runs WHERE id=?") ||
    sql.startsWith("SELECT r.id,r.thread_id AS threadId")
  ) {
    return ok(state.runs.has(String(args[0])) ? [{ id: String(args[0]) }] : []);
  }
  if (sql.startsWith("SELECT id,name,slug,description,instructions FROM chat_skills")) return ok([]);
  if (sql.startsWith("SELECT id,name,mime_type,object_key,size,status FROM chat_attachments")) {
    const threadId = String(args[0]);
    const owner = String(args[1]);
    return ok(state.attachments.filter((row) => row.thread_id === threadId && row.user_id === owner));
  }
  if (sql.startsWith("SELECT id,message_id AS messageId,payload,created_at AS createdAt FROM chat_checkpoints")) return ok([]);
  if (sql.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND role='user' LIMIT 1")) {
    const threadId = String(args[0]);
    const first = [...state.messages.values()].find((message) => message.threadId === threadId && message.role === "user");
    return ok(first ? [{ id: first.id }] : []);
  }
  if (sql.startsWith("SELECT m.id FROM chat_messages m JOIN chat_threads t")) {
    const thread = state.threads.get(String(args[0]));
    if (!thread || thread.owner !== String(args[1]) || !thread.headId) return ok([]);
    const message = state.messages.get(thread.headId);
    return ok(message ? [{ id: message.id }] : []);
  }
  if (sql.startsWith("SELECT status,updated_at AS updatedAt FROM chat_runs")) {
    const run = state.runs.get(String(args[0]));
    if (!run || run.owner !== String(args[1]) || run.threadId !== String(args[2])) return ok([]);
    return ok([{ status: run.status, updatedAt: run.updatedAt }]);
  }
  if (sql.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND id=?")) {
    const message = state.messages.get(String(args[1]));
    if (!message || message.threadId !== String(args[0])) return ok([]);
    return ok([{ id: message.id }]);
  }
  if (sql.startsWith("SELECT id,parent_id AS parentId,role,text,status,citations,usage,quiz_eligible,payload FROM chat_messages")) {
    const message = state.messages.get(String(args[1]));
    if (!message || message.threadId !== String(args[0])) return ok([]);
    return ok([messageColumnsRow(message)]);
  }
  if (sql.startsWith("SELECT q.payload AS quiz,a.payload AS attempt FROM chat_quizzes")) return ok([]);
  if (sql.startsWith("SELECT q.payload,a.payload AS attempt FROM chat_quizzes")) return ok([]);
  if (sql.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_search s")) {
    return ok([]);
  }
  if (sql.startsWith("SELECT object_key FROM chat_vector_shards")) {
    return ok(state.shards);
  }
  if (sql.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c")) {
    return ok(state.chunks);
  }
  if (sql.startsWith("SELECT item_id AS id FROM chat_search WHERE")) return ok([]);
  if (sql.startsWith("SELECT v.message_id AS id,v.\"values\" AS data FROM chat_history_vectors")) return ok([]);
  if (sql.startsWith("WITH RECURSIVE branch")) return ok([]);
  if (sql.startsWith("UPDATE chat_messages SET status='interrupted'")) return ok([], 0);
  if (sql.startsWith("UPDATE chat_runs SET status='interrupted'")) return ok([], 0);
  if (sql.startsWith("UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id IN")) return ok([], 0);
  if (sql.startsWith("UPDATE chat_threads SET title=")) {
    const [title, headId, activeRunId, updatedAt, settings, id, ownerId, revision] = args;
    const thread = state.threads.get(String(id));
    if (!thread || thread.owner !== String(ownerId) || thread.revision !== Number(revision) || thread.activeRunId !== null)
      return ok([], 0);
    thread.title = String(title);
    thread.headId = String(headId);
    thread.activeRunId = String(activeRunId);
    thread.updatedAt = Number(updatedAt);
    thread.skillJson = String(settings);
    thread.revision += 1;
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_messages") && sql.includes("'user'")) {
    const [id, threadId, parentId, , text, payload] = args;
    state.messages.set(String(id), {
      id: String(id),
      threadId: String(threadId),
      parentId: parentId ? String(parentId) : null,
      role: "user",
      text: String(text),
      status: "complete",
      citations: "[]",
      usage: null,
      quizEligible: 0,
      payload: String(payload),
    });
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_messages") && sql.includes("'assistant'")) {
    const [id, threadId, parentId, , status] = args;
    state.messages.set(String(id), {
      id: String(id),
      threadId: String(threadId),
      parentId: parentId ? String(parentId) : null,
      role: "assistant",
      text: "",
      status: status ? String(status) : "pending",
      citations: "[]",
      usage: null,
      quizEligible: 0,
      payload: "{}",
    });
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_runs")) {
    const [id, threadId, owner, assistantId, , updatedAt, , , payload] = args;
    state.runs.set(String(id), {
      id: String(id),
      threadId: String(threadId),
      owner: String(owner),
      assistantId: String(assistantId),
      status: "running",
      updatedAt: Number(updatedAt),
      payload: String(payload ?? "{}"),
    });
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_history_vectors")) return ok([], 1);
  if (sql.startsWith("INSERT INTO chat_message_reasoning")) return ok([], 1);
  if (sql.startsWith("UPDATE chat_messages SET text=")) {
    const [text, status, , , citations, usage, quizEligible, assistantId, threadId, runId] = args;
    const run = state.runs.get(String(runId));
    const message = state.messages.get(String(assistantId));
    if (!run || !message || message.threadId !== String(threadId)) return ok([], 0);
    if (run.status !== "running" && run.status !== "cancelling") return ok([], 0);
    message.text = String(text);
    message.status = status === "complete" && run.status === "cancelling" ? "cancelled" : String(status);
    message.citations = String(citations);
    message.usage = usage ? String(usage) : null;
    message.quizEligible = Number(quizEligible);
    if (status === "pending") state.pendingSaves++;
    if (sql.includes("RETURNING")) return ok([messageColumnsRow(message)], 1);
    return ok([], 1);
  }
  if (sql.startsWith("UPDATE chat_runs SET status=CASE")) {
    const [status, , now, runId, ownerId, threadId] = args;
    const run = state.runs.get(String(runId));
    if (!run || run.owner !== String(ownerId) || run.threadId !== String(threadId) ||
        (run.status !== "running" && run.status !== "cancelling")) return ok([], 0);
    if (status !== "pending") run.status = run.status === "cancelling" ? "cancelled" : String(status);
    run.updatedAt = Number(now);
    return ok(sql.includes("RETURNING") ? [{ status: run.status }] : [], 1);
  }
  if (sql.startsWith("UPDATE chat_runs SET status='cancelling'")) {
    const [runId, threadId, owner] = args;
    const run = state.runs.get(String(runId));
    if (!run || run.owner !== String(owner) || run.threadId !== String(threadId) || run.status !== "running") return ok([], 0);
    run.status = "cancelling";
    return ok([], 1);
  }
  if (sql.startsWith("UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id=?")) {
    const [threadId, owner, runId] = args;
    const thread = state.threads.get(String(threadId));
    if (!thread || thread.owner !== String(owner) || thread.activeRunId !== String(runId)) return ok([], 0);
    thread.activeRunId = null;
    return ok([], 1);
  }
  throw new Error("Unhandled fixture SQL: " + sql);
}

type StudyResult = { results: unknown[]; meta: { changes: number }; success: boolean };
type FixtureStatement = {
  sql: string;
  values: unknown[];
  bind(...args: unknown[]): FixtureStatement;
  all(): Promise<StudyResult>;
  run(): Promise<StudyResult>;
  first(column?: string): Promise<unknown>;
};

function makeStatement(sql: string, values: unknown[] = []): FixtureStatement {
  const statement: FixtureStatement = {
    sql,
    values,
    bind(...args: unknown[]) {
      return makeStatement(sql, args);
    },
    async all(): Promise<StudyResult> {
      const results = await fixtureStudyBatch([statement]);
      return results[0];
    },
    run(): Promise<StudyResult> {
      return statement.all();
    },
    async first(column?: string): Promise<unknown> {
      const result = await statement.all();
      const row = result.results[0] as Record<string, unknown> | undefined;
      return column ? ((row?.[column] ?? null) as unknown) : (row ?? null);
    },
  };
  return statement;
}

async function fixtureStudyBatch(statements: FixtureStatement[]): Promise<StudyResult[]> {
  trackBoth();
  state.batchLog.push(statements.map((statement) => statement.sql.trim().replace(/\s+/g, " ")));
  return statements.map((statement) => executeStatement(statement.sql, statement.values));
}

const study = {
  prepare(sql: string) {
    return makeStatement(sql);
  },
  batch(statements: FixtureStatement[]) {
    return fixtureStudyBatch(statements);
  },
};
globalFixture.__chatFixture.study = study;
globalFixture.__chatFixture.bucketProxy = makeR2Proxy();

function makeDatabaseBuilder(table: string) {
  const spec: { equals: [string, unknown][]; in: [string, unknown[]] | null; range: [number, number] | null } = {
    equals: [],
    in: null,
    range: null,
  };
  let counted = false;
  const resolve = () => {
    if (!counted) {
      counted = true;
      trackBoth();
    }
    if (table === "courses") {
      let rows = state.courses.map(({ id, manifest, revision }) => ({ id, manifest, revision }));
      if (spec.in) rows = rows.filter((row) => (spec.in![1] as string[]).includes(row.id));
      for (const [column, value] of spec.equals) if (column === "id") rows = rows.filter((row) => row.id === value);
      return { data: rows, error: null };
    }
    if (table === "documents") {
      const course = spec.equals.find(([column]) => column === "course")?.[1];
      const found = state.courses.find((row) => row.id === String(course));
      return {
        data: found?.data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })) ?? [],
        error: null,
      };
    }
    if (table === "pages") {
      const course = spec.equals.find(([column]) => column === "course")?.[1];
      const found = state.courses.find((row) => row.id === String(course));
      let rows = found?.data.pages.map(({ documentId, page, text }) => ({
        documentId,
        page,
        purpose: "teaching",
        text,
      })) ?? [];
      if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
      return { data: rows, error: null };
    }
    return { data: [], error: null };
  };
  const builder = {
    select() { return builder; },
    eq(column: string, value: unknown) { spec.equals.push([column, value]); return builder; },
    in(column: string, values: unknown[]) { spec.in = [column, values]; return builder; },
    order() { return builder; },
    range(from: number, to: number) { spec.range = [from, to]; return builder; },
    async maybeSingle() {
      const result = resolve();
      return { data: result.data?.[0] ?? null, error: null };
    },
    then(resolvePromise: (value: unknown) => unknown, rejectPromise?: (reason: unknown) => unknown) {
      return Promise.resolve(resolve()).then(resolvePromise, rejectPromise);
    },
  };
  return builder;
}

globalFixture.__chatFixture.database = () => ({
  from(table: string) {
    return makeDatabaseBuilder(table);
  },
  async rpc(name: string) {
    trackBoth();
    if (name === "admit_ai_call") return { data: { admitted: true }, error: null };
    if (name === "hybrid_search") return { data: [], error: null };
    if (name === "replace_corpus") return { data: null, error: null };
    return { data: null, error: null };
  },
});

state.env = {
  OU_LITELLM_BASE_URL: "https://provider.test/v1",
  OU_LITELLM_API_KEY: "fixture-key",
  FINALS_EMBEDDING_ENDPOINT: "https://provider.test/v1/embeddings",
  FINALS_EMBEDDING_MODEL: "Qwen3 VL Embedding 8B",
  FINALS_EMBEDDING_DIMENSIONS: "512",
  FINALS_CHAT_EMBEDDING_MODEL: "Qwen3.8 VL Embedding 8B",
  FINALS_CHAT_EMBEDDING_FALLBACK: "Qwen3 VL Embedding 8B",
  FINALS_LIVE_AI: "true",
};
state.config = { ...state.env };

const bundled = await build({
  stdin: {
    contents: `
      export { startRun } from './lib/chat/runs';
      export { beginRun, cancelRun } from './lib/chat/store';
      export { manifestDigest } from './lib/finals/corpus';
      export { admitProviderCall, releaseProviderCall } from './lib/finals/ai-admission';
      export {
        runWithSubrequestBudget,
        subrequestCount,
        trackSubrequest,
        heartbeatDelayMs,
        SUBREQUEST_TARGET,
        SUBREQUEST_LIMIT,
        HEARTBEAT_MIN_MS,
      } from './lib/subrequest-budget';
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
      name: "chat-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^@\/lib\/finals\/db$/ }, () => ({ path: "finals-db", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/db$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "finals-db", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "fixture" }));
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers-env", namespace: "fixture" }));
        builder.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({ path: "catalog", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts")) return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__chatFixture;
            export const config = new Proxy({}, { get: (_, key) => fixture().config[String(key)] });
            export const db = () => fixture().study;
            export const bucket = () => fixture().bucketProxy;
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `export const database = () => globalThis.__chatFixture.database();`,
          loader: "js",
        }));
        builder.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__chatFixture;
            export const env = new Proxy({}, { get: (_, key) => fixture().env[String(key)] });
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__chatFixture;
            export const courses = fixture().courses;
            export const findCourse = (id) => {
              const course = fixture().courses.find((entry) => entry.id === id);
              return course ? { id: course.id, title: course.title, data: course.data } : undefined;
            };
            export const findDocument = (data, id) => data.documents.find((document) => document.id === id);
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const directory = await mkdtemp(join(tmpdir(), "verify-chat-budget-"));
const realSetTimeout = globalThis.setTimeout.bind(globalThis);
const realFetch = globalThis.fetch.bind(globalThis);
let capturedHeartbeatDelays: number[] = [];
try {
  const modulePath = join(directory, "chat.mjs");
  await writeFile(modulePath, bundled.outputFiles[0].text);
  const chat = await import(modulePath);
  const {
    startRun,
    beginRun,
    cancelRun,
    manifestDigest,
    admitProviderCall,
    releaseProviderCall,
    runWithSubrequestBudget,
    subrequestCount,
    trackSubrequest,
    heartbeatDelayMs,
    SUBREQUEST_TARGET,
    SUBREQUEST_LIMIT,
    HEARTBEAT_MIN_MS,
  } = chat as {
    startRun(request: Request, owner: string, threadId: string, options: Record<string, unknown>, tutor?: Record<string, unknown>): Promise<Response>;
    beginRun(owner: string, threadId: string, input: Record<string, unknown>, existingThread?: unknown, guest?: boolean, beforeWrite?: () => Promise<void>): Promise<unknown>;
    cancelRun(owner: string, threadId: string, runId: string): Promise<void>;
    manifestDigest(data: unknown): Promise<string>;
    admitProviderCall(input: { user: string; pool: string; clientIp?: string }): Promise<string>;
    releaseProviderCall(callId: string): Promise<void>;
    runWithSubrequestBudget<T>(fn: () => T): T;
    subrequestCount(): number;
    trackSubrequest(count?: number): void;
    heartbeatDelayMs(input: { elapsedMs: number; available: number; ticks: number }): number | undefined;
    SUBREQUEST_TARGET: number;
    SUBREQUEST_LIMIT: number;
    HEARTBEAT_MIN_MS: number;
  };
  globalFixture.__chatTrack = () => trackSubrequest();
  globalFixture.__chatFixture.findCourse = (id: string) =>
    globalFixture.__chatFixture.courses.find((course) => course.id === id);

  const encoder = new TextEncoder();
  function sse(chunks: { content?: string; finish?: string | null; usage?: { prompt_tokens: number; completion_tokens: number } }[]) {
    let payload = "";
    for (const chunk of chunks) {
      const choice: Record<string, unknown> = {};
      if (chunk.content !== undefined) choice.delta = { content: chunk.content };
      if (chunk.finish) choice.finish_reason = chunk.finish;
      payload += `data: ${JSON.stringify({ choices: [choice], ...(chunk.usage ? { usage: chunk.usage } : {}) })}\n\n`;
    }
    payload += "data: [DONE]\n\n";
    return payload;
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    state.fetchCalls.push(url);
    state.outbound++;
    if (url.includes("/embeddings")) {
      return Response.json({ data: [{ index: 0, embedding: Array.from({ length: 256 }, () => 0.05) }] });
    }
    if (url.includes("/chat/completions")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { content?: unknown }[] };
      const firstText = JSON.stringify(body.messages?.[0]?.content ?? "");
      if (firstText.includes("Classify the supplied answer")) {
        return new Response(sse([{ content: '{"eligible":false}', finish: "stop" }]), {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      if (state.providerMode === "slow") {
        const signal = init?.signal ?? null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial chunk..." }, finish_reason: null }] })}\n\n`,
            ));
            signal?.addEventListener("abort", () => {
              try {
                controller.error(new DOMException("Aborted", "AbortError"));
              } catch {
                /* already closed */
              }
            }, { once: true });
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      const answer =
        "Long verified answer with enough tokens to exercise post-stream checks and citations [S1]. " +
        "Additional detail keeps the classifier path active while staying deterministic.";
      return new Response(sse([
        { content: answer, finish: null },
        { content: "", finish: "stop", usage: { prompt_tokens: 100, completion_tokens: 40 } },
      ]), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    throw new Error("Unexpected fetch URL: " + url);
  }) as typeof fetch;

  async function addCourses(prefix: string, count = 6) {
    const added: CourseFixture[] = [];
    for (let index = 0; index < count; index++) {
      const course = makeCourse(prefix, index);
      course.manifest = await manifestDigest(course.data);
      state.courses.push(course);
      state.bucket.set(`finals/${course.id}/corpus-${course.revision}.json`, snapshotFor(course));
      added.push(course);
    }
    return added;
  }

  function setupCredentials() {
    const apiKey = state.env.OU_LITELLM_API_KEY;
    const fingerprint = (parts: unknown[]) =>
      createHash("sha256").update(JSON.stringify([apiKey, ...parts])).digest("hex");
    state.capabilityRows = [
      {
        key: "deepseek",
        fingerprint: fingerprint(["DeepSeek V4 Flash 1017"]),
        payload: JSON.stringify({ efforts: ["off", "low", "high", "max"], media: ["image"], usage: true }),
      },
      {
        key: "embeddings",
        fingerprint: fingerprint(["Qwen3.8 VL Embedding 8B", "Qwen3 VL Embedding 8B"]),
        payload: JSON.stringify({ alias: "Qwen3.8 VL Embedding 8B", media: [] }),
      },
    ];
  }
  setupCredentials();

  function seedThread(owner: string, threadId: string) {
    state.threads.set(threadId, {
      id: threadId,
      owner,
      title: "New chat",
      headId: null,
      updatedAt: Date.now(),
      revision: 0,
      activeRunId: null,
      skillJson: "[]",
    });
    for (const [id, message] of state.messages) {
      if (message.threadId === threadId) state.messages.delete(id);
    }
    for (const [id, run] of state.runs) {
      if (run.threadId === threadId) state.runs.delete(id);
    }
  }

  function resetCounters() {
    state.outbound = 0;
    state.batchLog = [];
    state.fetchCalls = [];
    state.r2Gets = [];
    state.pendingSaves = 0;
  }

  async function runTurn(input: {
    label: string;
    owner?: string;
    threadId?: string;
    course?: string;
    attachments?: AttachmentState[];
    chunks?: FixtureState["chunks"];
    shards?: FixtureState["shards"];
  }) {
    const baseOwner = input.owner ?? "owner-private";
    const owner = input.course ? `tutor:${input.course}:account:${baseOwner}` : baseOwner;
    const threadId = input.threadId ?? `thread-${input.label}`;
    state.attachments = input.attachments ?? [];
    state.chunks = input.chunks ?? [];
    state.shards = input.shards ?? [];
    seedThread(owner, threadId);
    state.providerMode = "fast";
    resetCounters();
    const runId = crypto.randomUUID();
    const request = new Request("https://example.test/api/chat/runs", {
      method: "POST",
      body: JSON.stringify({ id: runId }),
    });
    let budgetFinal = 0;
    let actualOutbound = 0;
    await runWithSubrequestBudget(async () => {
      const callId = await admitProviderCall({
        user: owner,
        pool: input.course ? "tutor" : "private-chat",
      });
      const response = await startRun(
        request,
        owner,
        threadId,
        {
          id: runId,
          text: "Explain the unique evidence marker",
          model: "deepseek",
          effort: "low",
          attachmentIds: (input.attachments ?? []).map((attachment) => attachment.id),
        },
        input.course
          ? { course: input.course, title: `Course ${input.course}`, user: owner, guest: false }
          : undefined,
      );
      await releaseProviderCall(callId);
      const body = await response.text();
      assert.ok(!body.includes("event: error"), `${input.label}: stream errored: ${body.slice(-500)}`);
      assert.ok(body.includes("event: done"), `${input.label}: stream did not complete`);
      budgetFinal = subrequestCount();
      actualOutbound = state.outbound;
    });
    assert.equal(budgetFinal, actualOutbound, `${input.label}: budget tracker must match actual subrequests`);
    assert.ok(actualOutbound < SUBREQUEST_LIMIT, `${input.label}: ${actualOutbound} subrequests must stay below 50`);
    return actualOutbound;
  }

  // 1. Attachment-heavy cold 6-course chat: capped shard reads, folded chunk lookup, < 50.
  let attachmentTotal = 0;
  {
    const courses = await addCourses("attached");
    const attachments: AttachmentState[] = [
      {
        id: "att-media",
        thread_id: "thread-attachment-heavy",
        user_id: "owner-private",
        name: "diagram.png",
        mime_type: "image/png",
        object_key: "media-key",
        size: 4,
        status: "complete",
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `att-text-${i}`,
        thread_id: "thread-attachment-heavy",
        user_id: "owner-private",
        name: `notes-${i}.pdf`,
        mime_type: "application/pdf",
        object_key: `text-key-${i}`,
        size: 100,
        status: "complete",
      })),
    ];
    state.bucket.set("media-key", {
      size: 4,
      async bytes() { return new Uint8Array([1, 2, 3, 4]); },
    });
    const shards = Array.from({ length: 12 }, (_, i) => ({ object_key: `shard-${i}` }));
    for (const shard of shards) {
      state.bucket.set(shard.object_key, {
        size: 100,
        async json() {
          return [{ id: "chunk-semantic-1", values: Array.from({ length: 256 }, () => 0.1) }];
        },
      });
    }
    const chunks = [{
      id: "chunk-semantic-1",
      attachment_id: "att-text-0",
      content: "unique evidence marker semantic attachment chunk content",
      locator: null,
    }];
    const total = await runTurn({
      label: "attachment-heavy",
      threadId: "thread-attachment-heavy",
      attachments,
      chunks,
      shards,
    });
    attachmentTotal = total;
    const shardGets = state.r2Gets.filter((key) => key.startsWith("shard-"));
    assert.equal(shardGets.length, 8, "vector shard R2 reads must be capped at 8");
    assert.ok(state.r2Gets.includes("media-key"), "native media attachment should still load");
    const shardBatch = state.batchLog.find((batch) =>
      batch.some((sql) => sql.includes("SELECT object_key FROM chat_vector_shards")),
    );
    assert.ok(shardBatch?.some((sql) => sql.includes("FROM chat_attachment_chunks c JOIN")), "chunk lookup must share the retrieval batch");
    assert.ok(
      !state.batchLog.flat().some((sql) => sql.includes("WHERE a.user_id=? AND a.thread_id=? AND c.id IN")),
      "missing semantic chunks must not trigger an extra unbatched query",
    );
    assert.ok(total <= 45, `attachment-heavy cold 6-course turn used ${total} subrequests`);
    assert.ok(courses.length === 6);
    console.log(`attachment-heavy cold 6-course=${total}, shardGets=${shardGets.length}`);
  }

  // 2. Warm 6-course private chat and warm single-course tutor turn stay well below cap.
  let warmChatTotal = 0;
  {
    state.courses.length = 0;
    const warmCourses = (await addCourses("cold-chat")).map((course) => course.id);
    const coldTotal = await runTurn({ label: "cold-chat", course: undefined, owner: "owner-cold", threadId: "thread-cold-chat" });
    assert.ok(coldTotal < SUBREQUEST_LIMIT, `cold 6-course chat used ${coldTotal}`);
    console.log(`cold 6-course chat=${coldTotal}`);
    // Use the same courses? runTurn resets thread but retrieval includes all courses registered,
    // so run again for a warm snapshot cache hit.
    warmChatTotal = await runTurn({ label: "warm-chat", owner: "owner-warm", threadId: "thread-warm-chat" });
    assert.ok(warmChatTotal < coldTotal, `warm chat (${warmChatTotal}) should use fewer subrequests than cold (${coldTotal})`);
    assert.ok(warmChatTotal < SUBREQUEST_LIMIT);
    const tutorCourse = warmCourses.at(-1)!;
    const tutorTotal = await runTurn({
      label: "tutor",
      owner: "owner-tutor",
      threadId: "thread-tutor",
      course: tutorCourse,
    });
    assert.ok(tutorTotal < SUBREQUEST_LIMIT, `single-course tutor used ${tutorTotal}`);
    console.log(`warm 6-course chat=${warmChatTotal}, single-course tutor=${tutorTotal}`);
  }

  // 3. Budget-aware heartbeat simulation over a 120s cold/attachment-heavy turn.
  {
    const base = Math.max(warmChatTotal, attachmentTotal);
    let count = base;
    let elapsed = 0;
    let ticks = 0;
    let beats = 0;
    while (true) {
      const available = SUBREQUEST_TARGET - count;
      const delay = heartbeatDelayMs({ elapsedMs: elapsed, available, ticks });
      if (delay === undefined) break;
      elapsed += delay;
      if (elapsed > 120_000) break;
      if (ticks < 4) assert.ok(delay <= 5_000, "heartbeat must stay <=5s while budget allows");
      count += 1;
      ticks += 1;
      beats += 1;
    }
    assert.ok(beats > 0, "long turn should retain budget for heartbeats");
    assert.ok(count <= SUBREQUEST_TARGET && count < SUBREQUEST_LIMIT, `simulated 120s turn budget=${count}`);
    console.log(`simulated 120s turn from base=${base}: heartbeats=${beats}, total=${count}`);
    assert.equal(HEARTBEAT_MIN_MS, 4_500);
    assert.ok(HEARTBEAT_MIN_MS <= 5_000, "responsive heartbeat cadence must be <=5s");
  }

  // 4. Cross-tab cancellation and partial pending-save stay responsive (scaled timers).
  {
    state.courses.length = 0;
    await addCourses("cancel");
    const owner = "owner-cancel";
    const threadId = "thread-cancel";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    capturedHeartbeatDelays = [];
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        capturedHeartbeatDelays.push(timeout);
        return realSetTimeout(handler as (...values: unknown[]) => void, 30, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      await runWithSubrequestBudget(async () => {
        const callId = await admitProviderCall({ user: owner, pool: "private-chat" });
        const request = new Request("https://example.test/api/chat/runs", { method: "POST", body: JSON.stringify({ id: runId }) });
        const response = await startRun(request, owner, threadId, {
          id: runId,
          text: "Explain the unique evidence marker",
          model: "deepseek",
          effort: "low",
        });
        const bodyPromise = response.text().catch(() => "");
        await releaseProviderCall(callId);
        const assistant = [...state.messages.values()].find((message) => message.threadId === threadId && message.role === "assistant");
        assert.ok(assistant, "assistant pending message created");
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && !(assistant.text.includes("Partial chunk") && state.pendingSaves > 0)) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        assert.ok(assistant.text.includes("Partial chunk"), "partial answer should be saved by heartbeat");
        assert.ok(state.pendingSaves > 0, "pending save must occur before completion");
        assert.ok(capturedHeartbeatDelays.length > 0, "heartbeat timer scheduled");
        assert.equal(capturedHeartbeatDelays[0], HEARTBEAT_MIN_MS, "first heartbeat should use the responsive 4.5s cadence");
        assert.ok(capturedHeartbeatDelays[0] <= 5_000, `first heartbeat delay ${capturedHeartbeatDelays[0]} should be <=5s`);
        const cancelStarted = Date.now();
        await cancelRun(owner, threadId, runId);
        await bodyPromise;
        const deadline2 = Date.now() + 2_000;
        while (Date.now() < deadline2 && state.runs.get(runId)?.status !== "cancelled") {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        const latency = Date.now() - cancelStarted;
        assert.ok(latency < 1_000, `scaled cancellation detection took ${latency}ms`);
        assert.equal(state.runs.get(runId)?.status, "cancelled");
        assert.equal(assistant.status, "cancelled");
        assert.equal(state.threads.get(threadId)?.activeRunId, null);
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
    }
  }

  // 5. Rejected beginRun performs only validation reads, never reconciliation writes.
  {
    const owner = "owner-rejected";
    const threadId = "thread-rejected";
    seedThread(owner, threadId);
    const staleRunId = crypto.randomUUID();
    const staleAssistantId = crypto.randomUUID();
    state.runs.set(staleRunId, {
      id: staleRunId,
      threadId,
      owner,
      assistantId: staleAssistantId,
      status: "running",
      updatedAt: Date.now() - 200_000,
      payload: "{}",
    });
    state.messages.set(staleAssistantId, {
      id: staleAssistantId,
      threadId,
      parentId: null,
      role: "assistant",
      text: "",
      status: "pending",
      citations: "[]",
      usage: null,
      quizEligible: 0,
      payload: "{}",
    });
    const beforeBatches = state.batchLog.length;
    state.batchLog = [];
    const beforeRuns = JSON.parse(JSON.stringify([...state.runs.entries()]));
    const beforeMessages = JSON.parse(JSON.stringify([...state.messages.entries()]));
    await assert.rejects(
      () => beginRun(owner, threadId, {
        id: crypto.randomUUID(),
        text: "hello",
        model: "deepseek",
        effort: "low",
        parentId: crypto.randomUUID(),
      }),
      (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 404),
    );
    const executedStatements = state.batchLog.flat().map((sql) => sql.trim());
    assert.ok(executedStatements.length > 0, "rejected beginRun should perform validation reads");
    assert.ok(
      executedStatements.every((sql) => /^select\b/i.test(sql)),
      "rejected beginRun must not commit reconciliation or mutation statements: " + executedStatements.filter((sql) => !/^select\b/i.test(sql)).join(" | "),
    );
    assert.deepEqual(JSON.parse(JSON.stringify([...state.runs.entries()])), beforeRuns);
    assert.deepEqual(JSON.parse(JSON.stringify([...state.messages.entries()])), beforeMessages);
    assert.equal(state.threads.get(threadId)?.activeRunId, null);
    void beforeBatches;
  }

  // 6. Dual FTS + purpose filtering still preserved in batched chat/corpus SQL.
  const { readFile } = await import("node:fs/promises");
  const retrievalSource = await readFile(new URL("../lib/chat/retrieval.ts", import.meta.url), "utf8");
  const corpusSource = await readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  assert.match(retrievalSource, /to_tsvector\('english'[\s\S]*to_tsvector\('simple'/);
  assert.match(corpusSource, /allowed_purposes\s*:\s*allowedPurposes/);
  assert.match(retrievalSource, /maxVectorShardReads\s*=\s*8/);
  assert.match(retrievalSource, /chunkLookupLimit/);

  console.log(
    `Chat subrequest, heartbeat/cancellation, beginRun rejection, and dual-FTS/purpose checks passed (warm chat=${warmChatTotal}, target<=${SUBREQUEST_TARGET}).`,
  );
} finally {
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = realFetch;
  await rm(directory, { recursive: true, force: true });
}
