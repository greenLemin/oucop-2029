import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  quizEligible: number | null;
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

type ChunkState = {
  id: string;
  attachment_id: string;
  content: string;
  locator: string | null;
};

type ShardState = {
  attachment_id: string;
  ordinal: number;
  object_key: string;
};

type FixtureState = {
  env: Record<string, unknown>;
  courses: CourseFixture[];
  capabilityRows: { key: string; fingerprint: string; payload: string }[];
  threads: Map<string, ThreadState>;
  messages: Map<string, MessageState>;
  runs: Map<string, RunState>;
  attachments: AttachmentState[];
  chunks: ChunkState[];
  lookupChunks: ChunkState[];
  shards: ShardState[];
  bucket: Map<string, unknown>;
  outbound: number;
  fetchCalls: string[];
  r2Gets: string[];
  batchLog: string[][];
  providerMode: "fast" | "slow" | "deferredComplete" | "slowCited" | "interruptCited";
  pendingSaves: number;
  lookupChunkQueries: number;
  cancelPolls: number;
  lastBody: string;
  deferPending: boolean;
  deferredPendingStarted: number;
  releaseDeferredPending?: () => void;
  finishProvider?: () => void;
  completeSavesSent: number;
};

const state: FixtureState = {
  env: {},
  courses: [],
  capabilityRows: [],
  threads: new Map(),
  messages: new Map(),
  runs: new Map(),
  attachments: [],
  chunks: [],
  lookupChunks: [],
  shards: [],
  bucket: new Map(),
  outbound: 0,
  fetchCalls: [],
  r2Gets: [],
  batchLog: [],
  providerMode: "fast",
  pendingSaves: 0,
  lookupChunkQueries: 0,
  cancelPolls: 0,
  lastBody: "",
  deferPending: false,
  deferredPendingStarted: 0,
  completeSavesSent: 0,
};

function makeR2Bucket() {
  const bucket = {
    async get(key: string) {
      state.outbound++;
      state.r2Gets.push(key);
      return state.bucket.get(key) ?? null;
    },
    async head(key: string) {
      state.outbound++;
      return state.bucket.get(key) ?? null;
    },
    async put(key: string, value: unknown) {
      state.outbound++;
      state.bucket.set(key, value);
    },
    async delete(key: string | string[]) {
      state.outbound++;
      if (Array.isArray(key)) for (const entry of key) state.bucket.delete(entry);
      else state.bucket.delete(key);
    },
    async list() {
      state.outbound++;
      return { objects: [], truncated: false, delimitedPrefixes: [] };
    },
    async createMultipartUpload(key: string) {
      state.outbound++;
      return {
        key,
        async uploadPart() {
          state.outbound++;
          return { partNumber: 1, etag: "etag" };
        },
        async complete() {
          state.outbound++;
          return { key };
        },
        async abort() {
          state.outbound++;
        },
      };
    },
    resumeMultipartUpload(key: string) {
      state.outbound++;
      return {
        key,
        async uploadPart() {
          state.outbound++;
          return { partNumber: 1, etag: "etag" };
        },
        async complete() {
          state.outbound++;
          return { key };
        },
        async abort() {
          state.outbound++;
        },
      };
    },
  };
  return bucket;
}

state.env = {
  OU_LITELLM_BASE_URL: "https://provider.test/v1",
  OU_LITELLM_API_KEY: "fixture-key",
  FINALS_EMBEDDING_ENDPOINT: "https://provider.test/v1/embeddings",
  FINALS_EMBEDDING_MODEL: "Qwen3 VL Embedding 8B",
  FINALS_EMBEDDING_DIMENSIONS: "512",
  FINALS_CHAT_EMBEDDING_MODEL: "Qwen3.8 VL Embedding 8B",
  FINALS_CHAT_EMBEDDING_FALLBACK: "Qwen3 VL Embedding 8B",
  FINALS_LIVE_AI: "true",
  SUPABASE_URL: "https://supabase.test",
  SUPABASE_SECRET_KEY: "fixture-secret-key",
  SUPABASE_PUBLISHABLE_KEY: "fixture-publishable-key",
};
state.env.COURSE_PDFS = makeR2Bucket();

const globalFixture = globalThis as typeof globalThis & {
  __chatFixture: FixtureState;
};
globalFixture.__chatFixture = state;

function makeCourse(prefix: string, index: number): CourseFixture {
  const id = `${prefix}-${index}`;
  const docId = `${id}-doc`;
  const text = `${id} unique evidence marker teaching notes with enough detail for retrieval.`;
  return {
    id,
    title: `Course ${id}`,
    manifest: "",
    revision: "",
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

type StudyResult = { results: unknown[]; meta: { changes: number }; success: boolean };

function executeStatement(sqlInput: string, args: unknown[]): StudyResult {
  const sql = sqlInput.trim().replace(/\s+/g, " ");
  const ok = (results: unknown[] = [], changes = 0): StudyResult => ({
    results,
    meta: { changes },
    success: true,
  });
  if (sql.startsWith("SELECT key,fingerprint,payload FROM chat_capabilities")) {
    const keys = new Set(args.map(String));
    return ok(state.capabilityRows.filter((row) => keys.has(row.key)));
  }
  if (sql.startsWith("DELETE FROM finals_ai_active WHERE call_id=")) return ok([], 1);
  if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE call_id=")) return ok([], 1);
  if (sql.startsWith("DELETE FROM finals_ai_admissions WHERE expires_at<=")) return ok([], 0);
  if (sql.startsWith("DELETE FROM finals_ai_active WHERE expires_at<=")) return ok([], 0);
  if (sql.startsWith("INSERT INTO finals_ai_admissions"))
    return ok([], sql.includes("WHERE FALSE") ? 0 : 1);
  if (sql.startsWith("SELECT payload FROM chat_runs WHERE id=? AND owner_id=? AND thread_id=?")) {
    const run = state.runs.get(String(args[0]));
    if (!run || run.owner !== String(args[1]) || run.threadId !== String(args[2])) return ok([]);
    return ok([{ payload: run.payload }]);
  }
  if (sql.startsWith("UPDATE chat_runs SET payload=? WHERE id=? AND owner_id=? AND thread_id=?")) {
    const [payload, runId, ownerId, threadId] = args;
    const run = state.runs.get(String(runId));
    if (!run || run.owner !== String(ownerId) || run.threadId !== String(threadId)) return ok([], 0);
    run.payload = String(payload);
    return ok([], 1);
  }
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
  if (sql.startsWith("SELECT id FROM chat_runs WHERE id=?")) {
    return ok(state.runs.has(String(args[0])) ? [{ id: String(args[0]) }] : []);
  }
  if (sql.startsWith("SELECT r.id,r.thread_id AS threadId")) {
    const run = state.runs.get(String(args[0]));
    if (!run) return ok([]);
    const message = state.messages.get(run.assistantId);
    const user = message?.parentId ? state.messages.get(message.parentId) : undefined;
    return ok([{
      id: run.id,
      threadId: run.threadId,
      ownerId: run.owner,
      assistantId: run.assistantId,
      model: "deepseek",
      effort: "low",
      payload: run.payload,
      userId: user?.id ?? null,
      userText: user?.text ?? null,
    }]);
  }
  if (sql.startsWith("SELECT status FROM chat_runs WHERE id=? AND thread_id=? AND owner_id=?")) {
    const run = state.runs.get(String(args[0]));
    if (!run || run.threadId !== String(args[1]) || run.owner !== String(args[2])) return ok([]);
    return ok([{ status: run.status }]);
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
  if (sql.startsWith("SELECT content,summary FROM chat_message_reasoning")) return ok([]);
  if (sql.startsWith("SELECT q.payload AS quiz,a.payload AS attempt FROM chat_quizzes")) return ok([]);
  if (sql.startsWith("SELECT q.payload,a.payload AS attempt FROM chat_quizzes")) return ok([]);
  if (sql.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_search s")) return ok([]);
  if (sql.startsWith("SELECT attachment_id AS attachmentId,ordinal,object_key,shard_rank AS shardRank FROM")) {
    const grouped = new Map<string, ShardState[]>();
    for (const shard of state.shards) {
      const rows = grouped.get(shard.attachment_id) ?? [];
      rows.push(shard);
      grouped.set(shard.attachment_id, rows);
    }
    const ranked: { attachmentId: string; ordinal: number; object_key: string; shardRank: number }[] = [];
    for (const [attachmentId, rows] of grouped) {
      rows
        .slice()
        .sort((left, right) => left.ordinal - right.ordinal || left.object_key.localeCompare(right.object_key))
        .forEach((row, index) => {
          ranked.push({
            attachmentId,
            ordinal: row.ordinal,
            object_key: row.object_key,
            shardRank: index + 1,
          });
        });
    }
    ranked.sort((left, right) =>
      left.shardRank - right.shardRank ||
      left.ordinal - right.ordinal ||
      left.attachmentId.localeCompare(right.attachmentId) ||
      left.object_key.localeCompare(right.object_key),
    );
    return ok(ranked.slice(0, 10));
  }
  if (sql.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c")) {
    if (sql.includes("c.id IN (")) {
      state.lookupChunkQueries++;
      const ids = new Set(args.slice(2).map(String));
      return ok(state.lookupChunks.filter((chunk) => ids.has(chunk.id)));
    }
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
    const [id, threadId, parentId, , text, payload, , owner, runId] = args;
    const thread = state.threads.get(String(threadId));
    if (
      !thread ||
      thread.owner !== String(owner) ||
      thread.activeRunId !== String(runId) ||
      state.runs.has(String(runId))
    )
      return ok([], 0);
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
    const [id, threadId, parentId, , , owner, runId] = args;
    const thread = state.threads.get(String(threadId));
    if (
      !thread ||
      thread.owner !== String(owner) ||
      thread.activeRunId !== String(runId) ||
      state.runs.has(String(runId))
    )
      return ok([], 0);
    state.messages.set(String(id), {
      id: String(id),
      threadId: String(threadId),
      parentId: parentId ? String(parentId) : null,
      role: "assistant",
      text: "",
      status: "pending",
      citations: "[]",
      usage: null,
      quizEligible: 0,
      payload: "{}",
    });
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_runs")) {
    const [id, threadId, owner, assistantId, , updatedAt, , , payload, , , runId] = args;
    const thread = state.threads.get(String(threadId));
    if (
      !thread ||
      thread.owner !== String(owner) ||
      thread.activeRunId !== String(runId) ||
      state.runs.has(String(runId))
    )
      return ok([], 0);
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
  if (sql.startsWith("INSERT INTO chat_quizzes")) return ok([], 1);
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
    message.quizEligible = quizEligible === null ? null : Number(quizEligible);
    if (status === "pending") state.pendingSaves++;
    if (sql.includes("RETURNING")) return ok([messageColumnsRow(message)], 1);
    return ok([], 1);
  }
  if (sql.startsWith("UPDATE chat_messages SET quiz_eligible=?")) {
    const [eligible, messageId, threadId] = args;
    const message = state.messages.get(String(messageId));
    if (!message || message.threadId !== String(threadId) || message.status !== "complete") return ok([], 0);
    message.quizEligible = Number(eligible);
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

function decodeCompiledStatement(statement: { query: string; args?: unknown[] }) {
  const values: unknown[] = [];
  const sourceArgs = Array.isArray(statement.args) ? statement.args : [];
  const sql = String(statement.query)
    .replace(/\(\$1->>?(\d+)\)(?:::bigint)?/g, (_match, index) => {
      const position = Number(index);
      while (values.length <= position) values.push(sourceArgs[values.length]);
      return "?";
    })
    .replace(/\bAS "([A-Za-z0-9_]+)"/g, "AS $1")
    .trim()
    .replace(/\s+/g, " ");
  while (values.length < sourceArgs.length) values.push(sourceArgs[values.length]);
  return { sql, args: values };
}

async function handleStudyBatch(body: { statements?: { query: string; args?: unknown[] }[] }) {
  const decoded = (body.statements ?? []).map(decodeCompiledStatement);
  state.batchLog.push(decoded.map((statement) => statement.sql));
  if (
    decoded.length === 1 &&
    decoded[0].sql.startsWith("SELECT status FROM chat_runs WHERE id=? AND thread_id=? AND owner_id=?")
  ) {
    state.cancelPolls++;
  }
  const pendingSave = decoded.find(
    (statement) =>
      statement.sql.startsWith("UPDATE chat_messages SET text=") &&
      statement.args[1] === "pending",
  );
  const completeSave = decoded.find(
    (statement) =>
      statement.sql.startsWith("UPDATE chat_messages SET text=") &&
      statement.args[1] === "complete",
  );
  if (completeSave) state.completeSavesSent++;
  if (pendingSave && state.deferPending) {
    state.deferredPendingStarted++;
    await new Promise<void>((resolve) => {
      state.releaseDeferredPending = resolve;
    });
  }
  return decoded.map((statement) => executeStatement(statement.sql, statement.args));
}

function rowsForTable(table: string, url: URL) {
  const param = (name: string) => url.searchParams.get(name) ?? "";
  if (table === "courses") {
    let rows = state.courses.map(({ id, manifest, revision }) => ({ id, manifest, revision }));
    const idFilter = url.searchParams.get("id");
    if (idFilter?.startsWith("in.(") && idFilter.endsWith(")")) {
      const ids = new Set(idFilter.slice(4, -1).split(",").map((value) => value.replace(/^"|"$/g, "")));
      rows = rows.filter((row) => ids.has(row.id));
    }
    if (idFilter?.startsWith("eq.")) rows = rows.filter((row) => row.id === decodeURIComponent(idFilter.slice(3)));
    return rows;
  }
  if (table === "documents") {
    const course = param("course").startsWith("eq.") ? param("course").slice(3) : "";
    const found = state.courses.find((row) => row.id === course);
    return found?.data.documents.map(({ id, sha256, pages }) => ({ id, sha256, pages })) ?? [];
  }
  if (table === "pages") {
    const course = param("course").startsWith("eq.") ? param("course").slice(3) : "";
    const found = state.courses.find((row) => row.id === course);
    let rows = found?.data.pages.map(({ documentId, page, text }) => ({
      documentId,
      page,
      purpose: "teaching",
      text,
    })) ?? [];
    const offset = Number(param("offset") || 0);
    const limit = Number(param("limit") || rows.length);
    rows = rows.slice(Number.isFinite(offset) ? offset : 0, (Number.isFinite(offset) ? offset : 0) + (Number.isFinite(limit) ? limit : rows.length));
    return rows;
  }
  return [];
}

const bundled = await build({
  stdin: {
    contents: `
      export { startRun } from './lib/chat/runs';
      export { beginRun, cancelRun, getMessage } from './lib/chat/store';
      export { runWithWaitUntil } from './lib/worker-context';
      export { database } from './db/index';
      export { clearCapabilityCache } from './lib/chat/models';
      export { manifestDigest } from './lib/finals/corpus';
      export { selectDeterministicVectorShards } from './lib/chat/retrieval';
      export { admitProviderCall, releaseProviderCall } from './lib/finals/ai-admission';
      export {
        runWithSubrequestBudget,
        subrequestCount,
        trackSubrequest,
        heartbeatDelayMs,
        replayDelayMs,
        meteredBucket,
        SUBREQUEST_TARGET,
        SUBREQUEST_LIMIT,
        HEARTBEAT_MIN_MS,
        REPLAY_MIN_MS,
        TURN_TIMEOUT_MS,
        CANCELLATION_RESERVE,
        CANCELLATION_MAX_LATENCY_MS,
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
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers-env", namespace: "fixture" }));
        builder.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({ path: "catalog", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/evidence.ts")) return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({ path: "account", namespace: "fixture" }));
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
        builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
          contents: `export const getAccount = async () => null;`,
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
    getMessage,
    manifestDigest,
    selectDeterministicVectorShards,
    admitProviderCall,
    releaseProviderCall,
    runWithWaitUntil,
    database,
    clearCapabilityCache,
    runWithSubrequestBudget,
    subrequestCount,
    trackSubrequest,
    heartbeatDelayMs,
    replayDelayMs,
    meteredBucket,
    SUBREQUEST_TARGET,
    SUBREQUEST_LIMIT,
    HEARTBEAT_MIN_MS,
    REPLAY_MIN_MS,
    TURN_TIMEOUT_MS,
    CANCELLATION_RESERVE,
    CANCELLATION_MAX_LATENCY_MS,
  } = chat as {
    startRun(request: Request, owner: string, threadId: string, options: Record<string, unknown>, tutor?: Record<string, unknown>): Promise<Response>;
    beginRun(owner: string, threadId: string, input: Record<string, unknown>, existingThread?: unknown, tier?: string, beforeWrite?: () => Promise<void>): Promise<unknown>;
    cancelRun(owner: string, threadId: string, runId: string): Promise<void>;
    getMessage(thread: string, id: string): Promise<{ id: string; text: string; status: string }>;
    manifestDigest(data: unknown): Promise<string>;
    selectDeterministicVectorShards<T>(shards: readonly T[], limit?: number): T[];
    admitProviderCall(input: { user: string; pool: string; clientIp?: string }): Promise<string>;
    releaseProviderCall(callId: string): Promise<void>;
    runWithWaitUntil<T>(waitUntilFn: (promise: Promise<unknown>) => void, fn: () => T): T;
    database(): unknown;
    clearCapabilityCache(): void;
    runWithSubrequestBudget<T>(fn: () => T): T;
    subrequestCount(): number;
    trackSubrequest(count?: number): void;
    heartbeatDelayMs(input: { elapsedMs: number; available: number; ticks: number }): number | undefined;
    replayDelayMs(input: { elapsedMs: number; available: number; polls: number }): number | undefined;
    meteredBucket<T extends object>(value: T): T;
    SUBREQUEST_TARGET: number;
    SUBREQUEST_LIMIT: number;
    HEARTBEAT_MIN_MS: number;
    REPLAY_MIN_MS: number;
    TURN_TIMEOUT_MS: number;
    CANCELLATION_RESERVE: number;
    CANCELLATION_MAX_LATENCY_MS: number;
  };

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
    const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(urlString);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const bodyText = typeof init?.body === "string" ? init.body : "";
    state.fetchCalls.push(urlString);
    state.outbound++;
    if (url.hostname === "supabase.test") {
      if (url.pathname === "/rest/v1/rpc/study_batch") {
        const results = await handleStudyBatch(bodyText ? JSON.parse(bodyText) : {});
        return Response.json(results);
      }
      if (url.pathname.startsWith("/rest/v1/rpc/")) {
        const name = url.pathname.slice("/rest/v1/rpc/".length);
        if (name === "admit_ai_call") return Response.json({ admitted: true });
        if (name === "hybrid_search") return Response.json([]);
        if (name === "replace_corpus") return Response.json(null);
        return Response.json(null);
      }
      if (url.pathname.startsWith("/rest/v1/")) {
        const table = decodeURIComponent(url.pathname.slice("/rest/v1/".length));
        const rows = rowsForTable(table, url);
        const accept = (init?.headers as Record<string, string> | undefined)?.Accept ?? "";
        if (accept.includes("vnd.pgrst.object+json")) {
          if (method === "GET") return Response.json(rows[0] ?? null);
        }
        return Response.json(rows);
      }
    }
    if (urlString.includes("/embeddings")) {
      return Response.json({ data: [{ index: 0, embedding: Array.from({ length: 256 }, () => 0.05) }] });
    }
    if (urlString.includes("/chat/completions")) {
      const body = JSON.parse(bodyText || "{}") as { messages?: { content?: unknown }[] };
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
      if (state.providerMode === "slowCited") {
        const signal = init?.signal ?? null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial dosing rule [S1, S2] " }, finish_reason: null }] })}\n\n`,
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
      if (state.providerMode === "interruptCited") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "Interrupted dosing note [S1, S2]" }, finish_reason: null }] })}\n\n`,
            ));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      if (state.providerMode === "deferredComplete") {
        const signal = init?.signal ?? null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial chunk..." }, finish_reason: null }] })}\n\n`,
            ));
            const finish = () => {
              try {
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: "Finished answer." }, finish_reason: null }] })}\n\n`,
                ));
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n` +
                    "data: [DONE]\n\n",
                ));
                controller.close();
              } catch {
                /* aborted/closed */
              }
            };
            state.finishProvider = finish;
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
    throw new Error("Unexpected fetch URL: " + urlString);
  }) as typeof fetch;

  async function addCourses(prefix: string, count = 6) {
    const added: CourseFixture[] = [];
    for (let index = 0; index < count; index++) {
      const course = makeCourse(prefix, index);
      course.manifest = await manifestDigest(course.data);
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
      course.revision = createHash("sha256").update(JSON.stringify(body)).digest("hex");
      state.courses.push(course);
      state.bucket.set(`finals/${course.id}/corpus-${course.revision}.json`, snapshotFor(course));
      added.push(course);
    }
    return added;
  }

  function setupCredentials() {
    const apiKey = String(state.env.OU_LITELLM_API_KEY);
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
    state.lookupChunkQueries = 0;
    state.cancelPolls = 0;
    state.lastBody = "";
    state.deferPending = false;
    state.deferredPendingStarted = 0;
    state.releaseDeferredPending = undefined;
    state.finishProvider = undefined;
    state.completeSavesSent = 0;
  }

  async function runTurn(input: {
    label: string;
    owner?: string;
    threadId?: string;
    course?: string;
    attachments?: AttachmentState[];
    chunks?: ChunkState[];
    lookupChunks?: ChunkState[];
    shards?: ShardState[];
  }) {
    const baseOwner = input.owner ?? "owner-private";
    const owner = input.course ? `tutor:${input.course}:account:${baseOwner}` : baseOwner;
    const threadId = input.threadId ?? `thread-${input.label}`;
    state.attachments = input.attachments ?? [];
    state.chunks = input.chunks ?? [];
    state.lookupChunks = input.lookupChunks ?? [];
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
    const waitUntilPromises: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => {
        waitUntilPromises.push(promise);
      },
      async () => {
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
          state.lastBody = body;
          budgetFinal = subrequestCount();
          actualOutbound = state.outbound;
        });
      },
    );
    // Background eligibility/indexing must settle before the next turn resets counters.
    await Promise.allSettled(waitUntilPromises);
    assert.ok(actualOutbound > 0);
    assert.equal(budgetFinal, actualOutbound, `${input.label}: real instrumentation count must match actual outbound requests`);
    assert.ok(actualOutbound < SUBREQUEST_LIMIT, `${input.label}: ${actualOutbound} subrequests must stay below 50`);
    return actualOutbound;
  }

  // 1. Deterministic fair shard selection (pure helper).
  {
    const equalOrdinals = [
      { attachment_id: "b", ordinal: 0, object_key: "b/0" },
      { attachment_id: "a", ordinal: 0, object_key: "a/0" },
      { attachment_id: "c", ordinal: 0, object_key: "c/0" },
      { attachment_id: "a", ordinal: 0, object_key: "a/0b" },
    ];
    const shuffled = selectDeterministicVectorShards(equalOrdinals, 10);
    const reversed = selectDeterministicVectorShards([...equalOrdinals].reverse(), 10);
    assert.deepEqual(reversed, shuffled, "equal-ordinal shard selection must be deterministic");
    assert.deepEqual(
      shuffled.map((row) => row.object_key),
      ["a/0", "a/0b", "b/0", "c/0"],
      "deterministic tie-break by attachment/key",
    );
    const manySingle = Array.from({ length: 10 }, (_, index) => ({
      attachment_id: `att-${index}`,
      ordinal: 0,
      object_key: `shard-${index}`,
    }));
    const singleSelected = selectDeterministicVectorShards([...manySingle].reverse(), 10);
    assert.equal(singleSelected.length, 10, ">8 single-shard attachments all selected within cap");
    assert.deepEqual(singleSelected.map((row) => row.object_key), manySingle.map((row) => row.object_key));
    const twelveSingle = Array.from({ length: 12 }, (_, index) => ({
      attachment_id: `att-${String(index).padStart(2, "0")}`,
      ordinal: 0,
      object_key: `shard-${index}`,
    }));
    const capped = selectDeterministicVectorShards([...twelveSingle].reverse(), 10);
    assert.deepEqual(capped.map((row) => row.attachment_id), twelveSingle.slice(0, 10).map((row) => row.attachment_id));
    const manyShards = Array.from({ length: 12 }, (_, index) => ({
      attachment_id: "att-a",
      ordinal: index,
      object_key: `shard-${index}`,
    }));
    assert.deepEqual(
      selectDeterministicVectorShards([...manyShards].reverse(), 10).map((row) => row.ordinal),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    // One attachment with many shards must not starve a single-shard attachment.
    const starvationRows = [
      ...Array.from({ length: 20 }, (_, index) => ({
        attachment_id: "att-heavy",
        ordinal: index + 1,
        object_key: `heavy-${index}`,
      })),
      { attachment_id: "att-light", ordinal: 0, object_key: "light-0" },
    ];
    const starvationSelected = selectDeterministicVectorShards(starvationRows, 10);
    assert.ok(starvationSelected.some((row) => row.attachment_id === "att-light"), "single-shard attachment not starved");
  }

  // 2. Attachment-heavy cold 6-course chat: fair capped shard reads, preloaded lookup, < 50.
  let attachmentTotal = 0;
  {
    state.courses.length = 0;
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
    const shards: ShardState[] = Array.from({ length: 12 }, (_, i) => ({
      attachment_id: `att-text-${i % 4}`,
      ordinal: Math.floor(i / 4),
      object_key: `shard-${i}`,
    })).reverse();
    for (const shard of shards) {
      state.bucket.set(shard.object_key, {
        size: 100,
        async json() {
          return [{ id: "chunk-semantic-1", values: Array.from({ length: 256 }, () => 0.1) }];
        },
      });
    }
    const chunks: ChunkState[] = [{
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
    assert.equal(shardGets.length, 10, "fair vector shard R2 reads capped at 10");
    assert.deepEqual(
      shardGets.slice().sort(),
      Array.from({ length: 10 }, (_, index) => `shard-${index}`).sort(),
      "shard R2 reads are deterministic rank-ordered",
    );
    assert.ok(state.r2Gets.includes("media-key"), "native media attachment should still load");
    const shardBatch = state.batchLog.find((batch) =>
      batch.some((sql) => sql.includes("SELECT attachment_id AS attachmentId,ordinal,object_key")),
    );
    assert.ok(shardBatch?.some((sql) => sql.includes("FROM chat_attachment_chunks c JOIN")), "preload chunk lookup shares retrieval batch");
    assert.equal(state.lookupChunkQueries, 0, "preloaded semantic hit should not need exact lookup");
    assert.ok(total <= 45, `attachment-heavy cold 6-course turn used ${total} subrequests`);
    assert.ok(courses.length === 6);
    // Run again with reversed shard input order to assert exact same R2 read subset.
    const firstReads = shardGets.slice();
    const repeat = await runTurn({
      label: "attachment-heavy",
      threadId: "thread-attachment-heavy-2",
      attachments: attachments.map((attachment) => ({ ...attachment, thread_id: "thread-attachment-heavy-2" })),
      chunks,
      shards: shards.slice().reverse(),
    });
    const repeatReads = state.r2Gets.filter((key) => key.startsWith("shard-"));
    assert.deepEqual(repeatReads, firstReads, "shard selection deterministic across input order");
    void repeat;
    console.log(`attachment-heavy cold 6-course=${total}, shardGets=${shardGets.length}`);
  }

  // 3. Vector hits outside the capped preload are fetched exactly by hit IDs.
  {
    state.courses.length = 0;
    await addCourses("outside-preload");
    const threadId = "thread-outside-preload";
    const attachments: AttachmentState[] = [{
      id: "att-outside",
      thread_id: threadId,
      user_id: "owner-private",
      name: "outside.pdf",
      mime_type: "application/pdf",
      object_key: "outside-key",
      size: 100,
      status: "complete",
    }];
    const shards: ShardState[] = [{
      attachment_id: "att-outside",
      ordinal: 0,
      object_key: "shard-outside",
    }];
    state.bucket.set("shard-outside", {
      size: 100,
      async json() {
        return [{ id: "chunk-outside-preload", values: Array.from({ length: 256 }, () => 0.1) }];
      },
    });
    const lookupChunks: ChunkState[] = [{
      id: "chunk-outside-preload",
      attachment_id: "att-outside",
      content: "unique evidence marker outside preload semantic content",
      locator: null,
    }];
    const preloadFiller: ChunkState[] = Array.from({ length: 240 }, (_, index) => ({
      id: `preload-${index}`,
      attachment_id: "att-outside",
      content: "filler preload chunk without query terms",
      locator: null,
    }));
    assert.equal(preloadFiller.length, 240);
    const total = await runTurn({
      label: "outside-preload",
      threadId,
      attachments,
      chunks: preloadFiller,
      lookupChunks,
      shards,
    });
    assert.ok(state.lookupChunkQueries > 0, "vector hit outside 240-row preload fetched by exact hit IDs");
    assert.ok(state.lastBody.includes("outside preload semantic content"), "exact hit chunk reached evidence/citations");
    assert.ok(total < SUBREQUEST_LIMIT);
  }

  // 4. Warm 6-course private chat and warm single-course tutor turn stay well below cap.
  let warmChatTotal = 0;
  {
    state.courses.length = 0;
    const warmCourses = (await addCourses("cold-chat")).map((course) => course.id);
    const coldTotal = await runTurn({ label: "cold-chat", course: undefined, owner: "owner-cold", threadId: "thread-cold-chat" });
    assert.ok(coldTotal < SUBREQUEST_LIMIT, `cold 6-course chat used ${coldTotal}`);
    console.log(`cold 6-course chat=${coldTotal}`);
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

  // 5. Budget-aware heartbeat polling over a 120s turn: never permanently stops,
  // switches to cancellation-only polls near budget, and stays under the cap.
  {
    const base = Math.max(warmChatTotal, attachmentTotal);
    let count = base;
    let elapsed = 0;
    let ticks = 0;
    let beats = 0;
    let pollOnlyBeats = 0;
    let maxDelay = 0;
    const delayValues: number[] = [];
    while (true) {
      const available = SUBREQUEST_TARGET - count;
      const delay = heartbeatDelayMs({ elapsedMs: elapsed, available, ticks });
      if (delay === undefined) break;
      elapsed += delay;
      if (elapsed > 120_000) break;
      maxDelay = Math.max(maxDelay, delay);
      delayValues.push(delay);
      if (available <= CANCELLATION_RESERVE) pollOnlyBeats++;
      count += 1;
      ticks += 1;
      beats += 1;
    }
    assert.ok(beats > 0, "long turn should retain budget for heartbeats");
    assert.ok(pollOnlyBeats > 0, "near-budget turn should switch to reserved cancellation polls");
    assert.ok(count <= SUBREQUEST_TARGET && count < SUBREQUEST_LIMIT, `simulated 120s turn budget=${count}`);
    assert.ok(
      maxDelay <= CANCELLATION_MAX_LATENCY_MS,
      `scheduled ${beats} polls with max delay ${maxDelay}ms <= ${CANCELLATION_MAX_LATENCY_MS}ms`,
    );
    assert.ok(delayValues[0] <= 5_000, "first beat remains responsive <=5s");
    for (let available = 25; available <= 30; available++) {
      let elapsedMs = 0;
      let ticks = 0;
      for (let index = 0; index < available; index++) {
        const delay = heartbeatDelayMs({ elapsedMs, available: available - index, ticks });
        assert.ok(delay !== undefined && delay <= 5_000, `available=${available} keeps <=5s cadence`);
        elapsedMs += delay;
        ticks++;
      }
    }
    console.log(
      `simulated 120s turn base=${base}: heartbeats=${beats}, pollOnly=${pollOnlyBeats}, maxDelay=${maxDelay}ms, total=${count}`,
    );
    assert.equal(HEARTBEAT_MIN_MS, 4_500);
    assert.ok(HEARTBEAT_MIN_MS <= 5_000);
  }

  // 5b. Single-subrequest getMessage and budget-paced replayRun over 120s.
  {
    const owner = "owner-replay-budget";
    const threadId = "thread-replay-budget";
    seedThread(owner, threadId);
    const msgId = crypto.randomUUID();
    state.messages.set(msgId, {
      id: msgId,
      threadId,
      parentId: null,
      role: "assistant",
      text: "Batched message",
      status: "complete",
      citations: "[]",
      usage: null,
      quizEligible: 0,
      payload: "{}",
    });
    resetCounters();
    await runWithSubrequestBudget(async () => {
      const found = await getMessage(threadId, msgId);
      assert.equal(found.id, msgId);
      assert.equal(found.text, "Batched message");
      assert.equal(subrequestCount(), 1, "getMessage must use a single subrequest");
      assert.equal(state.outbound, 1, "getMessage must issue a single study_batch HTTP call");
      assert.equal(state.batchLog.length, 1);
      assert.equal(state.batchLog[0].length, 3, "getMessage batches all 3 SELECT statements");
    });
    resetCounters();
    await runWithSubrequestBudget(async () => {
      await assert.rejects(
        () => getMessage(threadId, "missing-message-id"),
        (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 404),
      );
      assert.equal(subrequestCount(), 1, "missing getMessage still uses a single subrequest");
    });

    // replayDelayMs pure pacing invariants across 2, 3, and 4 setup subrequests.
    assert.equal(REPLAY_MIN_MS, 250);
    assert.equal(
      replayDelayMs({ elapsedMs: 0, available: Number.POSITIVE_INFINITY, polls: 0 }),
      REPLAY_MIN_MS,
      "unbudgeted replayDelayMs falls back to 250ms",
    );
    assert.equal(
      replayDelayMs({ elapsedMs: 0, available: 0, polls: 0 }),
      undefined,
      "exhausted budget returns undefined",
    );
    for (const setup of [2, 3, 4]) {
      let count = setup;
      let elapsed = 0;
      let polls = 0;
      const delays: number[] = [];
      while (true) {
        if (SUBREQUEST_TARGET - count <= 0) break;
        count += 1;
        const delay = replayDelayMs({
          elapsedMs: elapsed,
          available: SUBREQUEST_TARGET - count,
          polls,
        });
        if (delay === undefined) break;
        delays.push(delay);
        elapsed += delay;
        polls += 1;
        if (elapsed >= TURN_TIMEOUT_MS) break;
      }
      assert.equal(delays[0], REPLAY_MIN_MS, `setup=${setup}: first poll delay stays 250ms`);
      assert.equal(delays[1], REPLAY_MIN_MS, `setup=${setup}: second poll delay stays 250ms`);
      assert.ok(delays[2] > REPLAY_MIN_MS, `setup=${setup}: third poll paces across 120s (${delays[2]}ms)`);
      assert.ok(elapsed >= TURN_TIMEOUT_MS, `setup=${setup}: replay pacing spans 120s (reached ${elapsed}ms)`);
      assert.ok(count <= SUBREQUEST_TARGET && count < SUBREQUEST_LIMIT, `setup=${setup}: total=${count} <= ${SUBREQUEST_TARGET}`);
    }

    // End-to-end replayRun pacing: completes after several polls without exceeding budget.
    {
      const runId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const assistantId = crypto.randomUUID();
      state.messages.set(userId, {
        id: userId,
        threadId,
        parentId: null,
        role: "user",
        text: "Replay prompt",
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.messages.set(assistantId, {
        id: assistantId,
        threadId,
        parentId: userId,
        role: "assistant",
        text: "Partial",
        status: "pending",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.runs.set(runId, {
        id: runId,
        threadId,
        owner,
        assistantId,
        status: "running",
        updatedAt: Date.now(),
        payload: "{}",
      });
      state.threads.get(threadId)!.activeRunId = runId;
      resetCounters();
      const realDateNow = Date.now.bind(Date);
      let virtualElapsed = 0;
      const capturedReplayDelays: number[] = [];
      Date.now = () => realDateNow() + virtualElapsed;
      globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (typeof timeout === "number" && timeout >= REPLAY_MIN_MS && timeout < TURN_TIMEOUT_MS) {
          capturedReplayDelays.push(timeout);
          virtualElapsed += timeout;
          if (capturedReplayDelays.length === 4) {
            const assistant = state.messages.get(assistantId)!;
            assistant.text = "Partial completed answer";
            assistant.status = "complete";
            state.runs.get(runId)!.status = "complete";
            state.threads.get(threadId)!.activeRunId = null;
          }
          return realSetTimeout(handler as (...values: unknown[]) => void, 1, ...args);
        }
        return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
      }) as unknown as typeof setTimeout;
      try {
        await runWithSubrequestBudget(async () => {
          trackSubrequest(3); // simulate setup subrequests (auth + config + admission)
          const response = await startRun(
            new Request("https://example.test/api/chat/runs", { method: "POST" }),
            owner,
            threadId,
            { id: runId, text: "Replay prompt", model: "deepseek", effort: "low" },
          );
          const body = await response.text();
          assert.ok(!body.includes("event: error"), `paced replay must not error: ${body}`);
          assert.ok(body.includes("event: done"), "paced replay must emit done");
          assert.ok(body.includes("Partial completed answer"), "paced replay must stream final text");
          assert.equal(capturedReplayDelays[0], REPLAY_MIN_MS);
          assert.equal(capturedReplayDelays[1], REPLAY_MIN_MS);
          assert.ok(capturedReplayDelays[2] > REPLAY_MIN_MS, `expected paced delay > 250ms, got ${capturedReplayDelays[2]}`);
          assert.ok(subrequestCount() <= SUBREQUEST_TARGET, `budget=${subrequestCount()} <= ${SUBREQUEST_TARGET}`);
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
        Date.now = realDateNow;
      }
    }

    // End-to-end replayRun exits cleanly with TimeoutError when budget is exhausted (never exceeds 48/50).
    for (const preUsed of [SUBREQUEST_TARGET - 4, SUBREQUEST_TARGET - 1]) {
      const runId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const assistantId = crypto.randomUUID();
      state.messages.set(userId, {
        id: userId,
        threadId,
        parentId: null,
        role: "user",
        text: "Exhausted prompt",
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.messages.set(assistantId, {
        id: assistantId,
        threadId,
        parentId: userId,
        role: "assistant",
        text: "",
        status: "pending",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.runs.set(runId, {
        id: runId,
        threadId,
        owner,
        assistantId,
        status: "running",
        updatedAt: Date.now(),
        payload: "{}",
      });
      state.threads.get(threadId)!.activeRunId = runId;
      resetCounters();
      const realDateNow = Date.now.bind(Date);
      let virtualElapsed = 0;
      Date.now = () => realDateNow() + virtualElapsed;
      globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (typeof timeout === "number" && timeout >= REPLAY_MIN_MS && timeout < TURN_TIMEOUT_MS) {
          virtualElapsed += timeout;
          return realSetTimeout(handler as (...values: unknown[]) => void, 1, ...args);
        }
        return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
      }) as unknown as typeof setTimeout;
      try {
        await runWithSubrequestBudget(async () => {
          trackSubrequest(preUsed);
          const response = await startRun(
            new Request("https://example.test/api/chat/runs", { method: "POST" }),
            owner,
            threadId,
            { id: runId, text: "Exhausted prompt", model: "deepseek", effort: "low" },
          );
          const body = await response.text();
          assert.ok(body.includes("event: error"), `exhausted replay (preUsed=${preUsed}) should emit error`);
          assert.ok(
            body.includes("The response timed out. Regenerate to continue."),
            `exhausted replay (preUsed=${preUsed}) should surface retryable timeout message, got: ${body}`,
          );
          assert.ok(
            subrequestCount() <= SUBREQUEST_TARGET,
            `exhausted replay (preUsed=${preUsed}) must not exceed SUBREQUEST_TARGET (${subrequestCount()} <= ${SUBREQUEST_TARGET})`,
          );
          assert.ok(
            preUsed + state.outbound <= SUBREQUEST_TARGET && preUsed + state.outbound < SUBREQUEST_LIMIT,
            `actual outbound (${preUsed + state.outbound}) must stay within budget`,
          );
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
        Date.now = realDateNow;
      }
    }

    // End-to-end replayRun timeout: when the 120s timer fires while budget
    // remains, it must emit the timeout error event instead of closing silently.
    {
      const runId = crypto.randomUUID();
      const userId = crypto.randomUUID();
      const assistantId = crypto.randomUUID();
      state.messages.set(userId, {
        id: userId,
        threadId,
        parentId: null,
        role: "user",
        text: "Timeout replay prompt",
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.messages.set(assistantId, {
        id: assistantId,
        threadId,
        parentId: userId,
        role: "assistant",
        text: "",
        status: "pending",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      state.runs.set(runId, {
        id: runId,
        threadId,
        owner,
        assistantId,
        status: "running",
        updatedAt: Date.now(),
        payload: "{}",
      });
      state.threads.get(threadId)!.activeRunId = runId;
      resetCounters();
      let timeoutHandler: (() => void) | undefined;
      let timeoutFired = false;
      globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
        if (timeout === TURN_TIMEOUT_MS && typeof handler === "function") {
          timeoutHandler = handler as () => void;
          return realSetTimeout(() => {}, 60_000);
        }
        if (
          typeof timeout === "number" &&
          timeout >= REPLAY_MIN_MS &&
          timeout < TURN_TIMEOUT_MS
        ) {
          if (!timeoutFired && timeoutHandler) {
            timeoutFired = true;
            realSetTimeout(timeoutHandler, 2);
          }
          return realSetTimeout(handler as (...values: unknown[]) => void, 2, ...args);
        }
        return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
      }) as unknown as typeof setTimeout;
      try {
        await runWithSubrequestBudget(async () => {
          trackSubrequest(3); // simulate setup subrequests (auth + config + admission)
          const response = await startRun(
            new Request("https://example.test/api/chat/runs", { method: "POST" }),
            owner,
            threadId,
            { id: runId, text: "Timeout replay prompt", model: "deepseek", effort: "low" },
          );
          const body = await response.text();
          assert.ok(timeoutFired, "120s replay timeout timer should be armed and fired");
          assert.ok(body.includes("event: error"), `timed out replay must emit error: ${body}`);
          assert.ok(
            body.includes("The response timed out. Regenerate to continue."),
            `timed out replay must surface retryable timeout message, got: ${body}`,
          );
          assert.ok(!body.includes("event: done"), "timed out replay must not emit done");
          assert.ok(
            subrequestCount() <= SUBREQUEST_TARGET,
            `timed out replay must stay within budget (${subrequestCount()} <= ${SUBREQUEST_TARGET})`,
          );
        });
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
    }
  }

  // 6. Cross-tab cancellation after 4+ heartbeats and partial pending-save.
  {
    state.courses.length = 0;
    await addCourses("cancel");
    const owner = "owner-cancel";
    const threadId = "thread-cancel";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    capturedHeartbeatDelays = [];
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        capturedHeartbeatDelays.push(timeout);
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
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
        while (Date.now() < deadline && !(assistant.text.includes("Partial chunk") && state.pendingSaves >= 4)) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        assert.ok(assistant.text.includes("Partial chunk"), "partial answer saved by heartbeat");
        assert.ok(state.pendingSaves >= 4, `expected >=4 pending saves before cancel, got ${state.pendingSaves}`);
        assert.ok(capturedHeartbeatDelays.length >= 4, "heartbeat timer scheduled repeatedly");
        assert.ok(capturedHeartbeatDelays[0] <= 5_000, `first heartbeat delay ${capturedHeartbeatDelays[0]} <=5s`);
        const cancelStarted = Date.now();
        await cancelRun(owner, threadId, runId);
        await bodyPromise;
        const deadline2 = Date.now() + 2_000;
        while (Date.now() < deadline2 && state.runs.get(runId)?.status !== "cancelled") {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        const latency = Date.now() - cancelStarted;
        assert.ok(latency < 1_000, `scaled late cancellation detection took ${latency}ms`);
        assert.equal(state.runs.get(runId)?.status, "cancelled");
        assert.equal(assistant.status, "cancelled");
        assert.equal(state.threads.get(threadId)?.activeRunId, null);
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
    }
  }

  // 7. Near-budget cancellation-only poll loop remains active until stream end.
  {
    state.courses.length = 0;
    const [course] = await addCourses("near-budget", 1);
    const owner = `tutor:${course.id}:account:owner-near`;
    const threadId = "thread-near-budget";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    capturedHeartbeatDelays = [];
    const realDateNow = Date.now.bind(Date);
    let virtualElapsed = 0;
    const fakeDateNow = () => realDateNow() + virtualElapsed;
    Date.now = fakeDateNow;
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        capturedHeartbeatDelays.push(timeout);
        virtualElapsed += timeout;
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      await runWithSubrequestBudget(async () => {
        // Simulate an expensive pre-stream turn so the save pool is nearly exhausted
        // and polling continues on the reserved cancellation budget.
        trackSubrequest(18);
        const callId = await admitProviderCall({ user: owner, pool: "tutor" });
        const request = new Request("https://example.test/api/chat/runs", { method: "POST", body: JSON.stringify({ id: runId }) });
        const response = await startRun(
          request,
          owner,
          threadId,
          {
            id: runId,
            text: "Explain the unique evidence marker",
            model: "deepseek",
            effort: "low",
          },
          { course: course.id, title: `Course ${course.id}`, user: "owner-near", guest: false },
        );
        const bodyPromise = response.text().catch(() => "");
        await releaseProviderCall(callId);
        const deadline = realDateNow() + 2_000;
        while (realDateNow() < deadline && state.cancelPolls < 4) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        assert.ok(state.cancelPolls >= 4, `near-budget run should issue cancellation-only polls, got ${state.cancelPolls}`);
        assert.ok(capturedHeartbeatDelays.length >= 4);
        assert.ok(
          capturedHeartbeatDelays.every((delay) => delay <= CANCELLATION_MAX_LATENCY_MS),
          `near-budget poll delays ${capturedHeartbeatDelays.join(",")} <= ${CANCELLATION_MAX_LATENCY_MS}ms`,
        );
        await cancelRun(owner, threadId, runId);
        await bodyPromise;
        const deadline2 = realDateNow() + 2_000;
        while (realDateNow() < deadline2 && state.runs.get(runId)?.status !== "cancelled") {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        assert.equal(state.runs.get(runId)?.status, "cancelled");
        assert.equal(state.threads.get(threadId)?.activeRunId, null);
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      Date.now = realDateNow;
      state.providerMode = "fast";
    }
  }

  // 8. Deferred in-flight heartbeat save cannot abort a completed stream or emit a bogus quota error.
  {
    state.courses.length = 0;
    const [course] = await addCourses("race", 1);
    const owner = `tutor:${course.id}:account:owner-race`;
    const threadId = "thread-race";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "deferredComplete";
    resetCounters();
    state.deferPending = true;
    capturedHeartbeatDelays = [];
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      const waitUntilPromises: Promise<unknown>[] = [];
      await runWithWaitUntil(
        (promise) => {
          waitUntilPromises.push(promise);
        },
        async () => {
          await runWithSubrequestBudget(async () => {
            const callId = await admitProviderCall({ user: owner, pool: "tutor" });
            const request = new Request("https://example.test/api/chat/runs", { method: "POST", body: JSON.stringify({ id: runId }) });
            const response = await startRun(
              request,
              owner,
              threadId,
              {
                id: runId,
                text: "Explain the unique evidence marker",
                model: "deepseek",
                effort: "low",
              },
              { course: course.id, title: `Course ${course.id}`, user: "owner-race", guest: false },
            );
            const bodyPromise = response.text();
            await releaseProviderCall(callId);
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline && state.deferredPendingStarted < 1) {
              await new Promise((resolve) => realSetTimeout(resolve, 5));
            }
            assert.ok(state.deferredPendingStarted >= 1, "in-flight pending heartbeat should start");
            assert.equal(state.completeSavesSent, 0, "complete save must wait for in-flight heartbeat");
            state.finishProvider?.();
            await new Promise((resolve) => realSetTimeout(resolve, 60));
            assert.equal(state.completeSavesSent, 0, "finalization awaits deferred heartbeat");
            state.releaseDeferredPending?.();
            const body = await bodyPromise;
            assert.ok(!body.includes("event: error"), "deferred heartbeat must not emit a bogus error");
            assert.ok(body.includes("event: done"), "done event must still be emitted");
            assert.equal(state.runs.get(runId)?.status, "complete");
            assert.equal(state.messages.get(state.runs.get(runId)!.assistantId)?.status, "complete");
          });
        },
      );
      await Promise.allSettled(waitUntilPromises);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
      state.deferPending = false;
    }
  }

  // 9. Rejected beginRun performs only validation reads, never reconciliation writes.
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
  }

  // 10. Real meteredBucket covers multipart upload methods; worker auth client tracks fetch.
  {
    const outboundBefore = state.outbound;
    await runWithSubrequestBudget(async () => {
      const wrapped = meteredBucket(state.env.COURSE_PDFS as object) as {
        createMultipartUpload(key: string): Promise<{
          uploadPart(part: number, value: Uint8Array): Promise<unknown>;
          complete(parts: unknown[]): Promise<unknown>;
          abort(): Promise<void>;
        }>;
      };
      const meteredUpload = await wrapped.createMultipartUpload("multipart-key");
      await meteredUpload.uploadPart(1, new Uint8Array([1]));
      await meteredUpload.complete([]);
      await meteredUpload.abort();
      assert.equal(subrequestCount(), 4, "create + uploadPart + complete + abort all metered");
    });
    assert.equal(state.outbound - outboundBefore, 4, "multipart metering matches actual R2 operations");
    const workerSource = await readFile(new URL("../worker/index.ts", import.meta.url), "utf8");
    assert.match(workerSource, /global:\s*\{\s*fetch:\s*trackedFetch\s*,?\s*\}/, "worker auth Supabase client uses trackedFetch");
  }

  // 11. Dual FTS + purpose filtering still preserved in batched chat/corpus SQL.
  const retrievalSource = await readFile(new URL("../lib/chat/retrieval.ts", import.meta.url), "utf8");
  const corpusSource = await readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  const storageGcSource = await readFile(new URL("../lib/storage-gc.ts", import.meta.url), "utf8");
  assert.match(retrievalSource, /to_tsvector\('english'[\s\S]*to_tsvector\('simple'/);
  assert.match(corpusSource, /allowed_purposes\s*:\s*allowedPurposes/);
  assert.match(retrievalSource, /maxVectorShardReads\s*=\s*10/);
  assert.match(retrievalSource, /ROW_NUMBER\(\) OVER \(PARTITION BY attachment_id/);
  assert.match(retrievalSource, /chunkLookupStatements/);
  assert.match(storageGcSource, /isCorpusSnapshotKey/);

  // 12. Citations emit before streaming deltas and persist filtered citations on cancel and interrupt.
  {
    state.courses.length = 0;
    const added = await addCourses("cite", 3);
    const owner = "owner-cite";
    const threadId = "thread-cite";
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);

    // 12a. Normal turn emits event: citations before event: delta.
    state.providerMode = "fast";
    resetCounters();
    const citeWaitUntil: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => {
        citeWaitUntil.push(promise);
      },
      async () => {
        await runWithSubrequestBudget(async () => {
          const runId = crypto.randomUUID();
          const request = new Request("https://example.test/api/chat/runs", { method: "POST" });
          const response = await startRun(request, owner, threadId, {
            id: runId,
            text: "Explain the unique evidence marker for cite-0 cite-1 cite-2",
            model: "deepseek",
            effort: "low",
          });
          const body = await response.text();
          const citationsAt = body.indexOf("event: citations");
          const deltaAt = body.indexOf("event: delta");
          assert.ok(citationsAt > 0, "citations event must be emitted");
          assert.ok(deltaAt > citationsAt, "citations event must be emitted before first delta");
          const savedMsg = state.messages.get(state.runs.get(runId)!.assistantId);
          const savedCitations = JSON.parse(savedMsg?.citations ?? "[]") as { id: string; href: string; excerpt?: string }[];
          assert.deepEqual(savedCitations.map((c) => c.id), ["S1"], "completed turn saves only referenced citations");
          assert.ok(savedCitations[0]?.href.startsWith("/api/finals/"), "saved citation preserves full href");
          assert.ok((savedCitations[0]?.excerpt?.length ?? 0) > 0, "saved citation preserves verbatim excerpt");
        });
      },
    );
    await Promise.allSettled(citeWaitUntil);

    // 12b. Cancelled turn before first heartbeat persists normalized partial text and referenced citations.
    state.providerMode = "slowCited";
    resetCounters();
    await runWithSubrequestBudget(async () => {
      const runId = crypto.randomUUID();
      const abortController = new AbortController();
      const request = new Request("https://example.test/api/chat/runs", {
        method: "POST",
        signal: abortController.signal,
      });
      const response = await startRun(request, owner, threadId, {
        id: runId,
        text: "Explain the unique evidence marker for cite-0 cite-1 cite-2",
        model: "deepseek",
        effort: "low",
      });
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let seen = "";
      while (!seen.includes("event: delta")) {
        const { value, done } = await reader.read();
        if (done) break;
        seen += decoder.decode(value, { stream: true });
      }
      assert.ok(seen.includes("event: citations"), "citations arrived before abort");
      assert.ok(seen.indexOf("event: citations") < seen.indexOf("event: delta"), "citations arrived before delta");
      abortController.abort();
      await reader.cancel().catch(() => {});
      const deadline = Date.now() + 2_000;
      const assistantId = state.runs.get(runId)!.assistantId;
      while (Date.now() < deadline && state.messages.get(assistantId)?.status !== "cancelled") {
        await new Promise((resolve) => realSetTimeout(resolve, 10));
      }
      const cancelledMsg = state.messages.get(assistantId);
      assert.equal(cancelledMsg?.status, "cancelled", "aborted turn persists cancelled status");
      assert.ok(cancelledMsg?.text.includes("[S1][S2]"), "grouped markers normalized before cancelled save");
      const cancelledCitations = JSON.parse(cancelledMsg?.citations ?? "[]") as { id: string; href: string; excerpt?: string }[];
      assert.deepEqual(
        cancelledCitations.map((c) => c.id),
        ["S1", "S2"],
        "cancelled turn persists only referenced citations (excluding unreferenced S3)",
      );
      assert.ok(cancelledCitations.every((c) => c.href.startsWith("/api/finals/") && (c.excerpt?.length ?? 0) > 0));
    });

    // 12c. Interrupted turn persists normalized partial text and referenced citations.
    state.providerMode = "interruptCited";
    resetCounters();
    await runWithSubrequestBudget(async () => {
      const runId = crypto.randomUUID();
      const request = new Request("https://example.test/api/chat/runs", { method: "POST" });
      const response = await startRun(request, owner, threadId, {
        id: runId,
        text: "Explain the unique evidence marker for cite-0 cite-1 cite-2",
        model: "deepseek",
        effort: "low",
      });
      const body = await response.text();
      assert.ok(body.includes("event: error"), "interrupted stream emits error event");
      const assistantId = state.runs.get(runId)!.assistantId;
      const interruptedMsg = state.messages.get(assistantId);
      assert.equal(interruptedMsg?.status, "interrupted", "failed stream persists interrupted status");
      assert.ok(interruptedMsg?.text.includes("[S1][S2]"), "grouped markers normalized before interrupted save");
      const interruptedCitations = JSON.parse(interruptedMsg?.citations ?? "[]") as { id: string }[];
      assert.deepEqual(
        interruptedCitations.map((c) => c.id),
        ["S1", "S2"],
        "interrupted turn persists only referenced citations",
      );
    });
    assert.equal(added.length, 3);
    state.providerMode = "fast";
  }

  // 13. Isolate Supabase client reuse, setup/post-stream study_batch call-count budgets,
  // immediate SSE close before background quizEligibility/indexHistory, done payload parity,
  // and concurrent 409 revision conflict preservation.
  {
    // 13a. database() reuses the same Supabase client instance per isolate.
    const firstClient = database();
    const secondClient = database();
    assert.equal(firstClient, secondClient, "database() must reuse a single Supabase client per isolate");

    // 13b. Cold turn study_batch call-count budget + immediate SSE close + background quiz_eligible update.
    clearCapabilityCache();
    state.courses.length = 0;
    const [course] = await addCourses("budget-check", 1);
    const owner = `tutor:${course.id}:account:owner-budget`;
    const threadId = "thread-budget-check";
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "fast";
    resetCounters();

    let releaseQuizEligibility!: () => void;
    let releaseIndexHistory!: () => void;
    let quizEligibilityStarted = false;
    let indexHistoryStarted = false;
    let quizEligibilityFinished = false;
    let indexHistoryFinished = false;
    let batchesBeforeDone = 0;
    let postStreamBatchesBeforeDone = 0;
    let streamingFinished = false;
    let doneSeen = false;

    const baseFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      if (urlString.includes("/rest/v1/rpc/study_batch")) {
        if (!doneSeen) {
          batchesBeforeDone++;
          if (streamingFinished) postStreamBatchesBeforeDone++;
        }
        return baseFetch(input, init);
      }
      if (urlString.includes("/chat/completions")) {
        const body = JSON.parse(bodyText || "{}") as { messages?: { content?: unknown }[] };
        const firstText = JSON.stringify(body.messages?.[0]?.content ?? "");
        if (firstText.includes("Classify the supplied answer")) {
          quizEligibilityStarted = true;
          await new Promise<void>((resolve) => {
            releaseQuizEligibility = resolve;
          });
          quizEligibilityFinished = true;
          return new Response(sse([{ content: '{"eligible":true}', finish: "stop" }]), {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        const res = await baseFetch(input, init);
        streamingFinished = true;
        return res;
      }
      if (urlString.includes("/embeddings") && streamingFinished) {
        indexHistoryStarted = true;
        await new Promise<void>((resolve) => {
          releaseIndexHistory = resolve;
        });
        indexHistoryFinished = true;
        const parsed = JSON.parse(bodyText || "{}") as { input?: unknown[] };
        const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
        return Response.json({
          data: Array.from({ length: count }, (_, index) => ({
            index,
            embedding: Array.from({ length: 256 }, () => 0.05),
          })),
        });
      }
      return baseFetch(input, init);
    }) as typeof fetch;

    try {
      const waitUntilPromises: Promise<unknown>[] = [];
      let doneMessage: Record<string, unknown> | undefined;
      await runWithWaitUntil(
        (promise) => {
          waitUntilPromises.push(promise);
        },
        async () => {
          await runWithSubrequestBudget(async () => {
            const runId = crypto.randomUUID();
            const response = await startRun(
              new Request("https://example.test/api/chat/runs", { method: "POST" }),
              owner,
              threadId,
              {
                id: runId,
                text: "Explain the unique evidence marker",
                model: "deepseek",
                effort: "low",
              },
              { course: course.id, title: `Course ${course.id}`, user: "owner-budget", guest: false },
            );
            const body = await response.text();
            doneSeen = true;
            // Stream MUST close before background quizEligibility or indexHistory finish!
            assert.equal(quizEligibilityFinished, false, "SSE stream must close before quizEligibility finishes");
            assert.equal(indexHistoryFinished, false, "SSE stream must close before indexHistory finishes");
            const doneMatch = body.match(/event: done\ndata: ([^\n]+)/);
            assert.ok(doneMatch, "done event must be emitted");
            doneMessage = (JSON.parse(doneMatch[1]) as { message: Record<string, unknown> }).message;
          });
        },
      );

      // Verify setup & post-stream study_batch budgets:
      const capabilityBatches = state.batchLog.filter((stmts) =>
        stmts.some((sql) => sql.startsWith("SELECT key,fingerprint,payload FROM chat_capabilities")),
      );
      assert.equal(capabilityBatches.length, 1, "exactly 1 chat_capabilities query on cold cache");
      const getThreadBatches = state.batchLog.filter((stmts) =>
        stmts.some((sql) => sql.startsWith("SELECT id,title,pinned,head_id AS")),
      );
      assert.equal(getThreadBatches.length, 1, "exactly 1 thread read (inside beginRun, no duplicate getThread)");
      const getMessageBatches = state.batchLog.filter((stmts) =>
        stmts.some((sql) => sql.startsWith("SELECT id,parent_id AS parentId,role,text,status,citations,usage,quiz_eligible,payload FROM chat_messages")),
      );
      assert.equal(getMessageBatches.length, 0, "no getMessage read during startRun");
      const quizReadBatches = state.batchLog.filter((stmts) =>
        stmts.some((sql) => sql.startsWith("SELECT q.payload,a.payload AS attempt FROM chat_quizzes")),
      );
      assert.equal(quizReadBatches.length, 0, "no redundant chat_quizzes read inside saveRun");
      // Pre-retrieval batches: 1 capability + 1 tutor-account admission + beginRun = <=4.
      const preRetrievalBatches = state.batchLog.findIndex((stmts) =>
        stmts.some((sql) => sql.startsWith("UPDATE chat_threads SET title=")),
      ) + 1;
      assert.ok(preRetrievalBatches <= 4, `expected <=4 study_batch calls before retrieveContext, got ${preRetrievalBatches}`);
      assert.equal(postStreamBatchesBeforeDone, 1, `expected 1 study_batch write after streaming before done, got ${postStreamBatchesBeforeDone}`);
      assert.ok(batchesBeforeDone <= 7, `bounded study_batch calls before done: ${batchesBeforeDone}`);

      // Verify exact done payload fields match messageView shape.
      assert.ok(doneMessage, "done message must exist");
      assert.equal(doneMessage.role, "assistant");
      assert.equal(doneMessage.status, "complete");
      assert.equal(doneMessage.quizEligible, false);
      assert.ok(typeof doneMessage.id === "string" && doneMessage.id.length > 0);
      assert.ok(typeof doneMessage.parentId === "string" && doneMessage.parentId.length > 0);
      assert.ok(typeof doneMessage.text === "string" && doneMessage.text.length > 0);
      assert.ok(Array.isArray(doneMessage.citations));
      assert.equal(doneMessage.quiz, undefined);

      const pendingAssistant = state.messages.get(String(doneMessage.id));
      assert.equal(pendingAssistant?.quizEligible, null, "complete turn stores null while background quiz_eligibility is pending");

      // Release background tasks and verify quiz_eligible is persisted to chat_messages.
      const waitDeadline = Date.now() + 1_000;
      while (Date.now() < waitDeadline && (!quizEligibilityStarted || !indexHistoryStarted)) {
        await new Promise((resolve) => realSetTimeout(resolve, 5));
      }
      assert.equal(quizEligibilityStarted, true, "background quizEligibility must start");
      assert.equal(indexHistoryStarted, true, "background indexHistory must start");
      releaseQuizEligibility();
      releaseIndexHistory();
      await Promise.allSettled(waitUntilPromises);
      assert.equal(quizEligibilityFinished, true);
      assert.equal(indexHistoryFinished, true);
      const savedAssistant = state.messages.get(String(doneMessage.id));
      assert.equal(savedAssistant?.quizEligible, 1, "background quizEligibility must update chat_messages.quiz_eligible=1");

      // 13c. Concurrent tab revision conflict still returns HTTP 409 from beginRun.
      const thread = state.threads.get(threadId)!;
      await assert.rejects(
        () =>
          beginRun(
            owner,
            threadId,
            {
              id: crypto.randomUUID(),
              text: "Concurrent edit",
              model: "deepseek",
              effort: "low",
            },
            undefined,
            "private-chat",
            async () => {
              // Simulate another tab incrementing revision between read and write batches.
              thread.revision += 1;
            },
          ),
        (error: unknown) =>
          Boolean(
            error &&
              typeof error === "object" &&
              "status" in error &&
              (error as { status?: number }).status === 409,
          ),
        "concurrent tab revision change must return HTTP 409",
      );

      // 13d. Generated quiz done payload matches messageView shape (publicQuiz + attempt: null) without getMessage.
      {
        const quizThreadId = "thread-quiz-done";
        seedThread(owner, quizThreadId);
        resetCounters();
        const quizPayload = JSON.stringify({
          title: "Pharmacokinetics Check",
          questions: [
            {
              prompt: "Which organ is primarily responsible for first-pass metabolism of oral drugs?",
              choices: ["Liver", "Kidney", "Lung", "Spleen"],
              answer: 0,
              rationale: "Oral drugs enter the portal circulation and pass through the liver before systemic distribution.",
            },
          ],
        });
        const verifyPayload = JSON.stringify({
          checks: [
            {
              index: 0,
              answer: 0,
              unambiguous: true,
              source: "S1",
              quote: "unique evidence marker teaching notes with enough detail",
            },
          ],
        });
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const bodyText = typeof init?.body === "string" ? init.body : "";
          if (urlString.includes("/chat/completions")) {
            const body = JSON.parse(bodyText || "{}") as { messages?: { content?: unknown }[] };
            const combined = JSON.stringify(body.messages ?? []);
            const content = combined.includes("Create a quiz using the request")
              ? quizPayload
              : verifyPayload;
            return new Response(sse([{ content, finish: "stop" }]), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return baseFetch(input, init);
        }) as typeof fetch;

        const quizWaitUntil: Promise<unknown>[] = [];
        let quizDoneMessage: Record<string, unknown> | undefined;
        await runWithWaitUntil(
          (promise) => {
            quizWaitUntil.push(promise);
          },
          async () => {
            await runWithSubrequestBudget(async () => {
              const response = await startRun(
                new Request("https://example.test/api/chat/runs", { method: "POST" }),
                owner,
                quizThreadId,
                {
                  id: crypto.randomUUID(),
                  text: "Quiz me on the unique evidence marker",
                  quiz: true,
                  model: "deepseek",
                  effort: "low",
                },
                { course: course.id, title: `Course ${course.id}`, user: "owner-budget", guest: false },
              );
              const body = await response.text();
              const doneMatch = body.match(/event: done\ndata: ([^\n]+)/);
              assert.ok(doneMatch, "quiz turn must emit done event");
              quizDoneMessage = (JSON.parse(doneMatch[1]) as { message: Record<string, unknown> }).message;
            });
          },
        );
        await Promise.allSettled(quizWaitUntil);
        assert.ok(quizDoneMessage, "quiz done message must exist");
        assert.equal(quizDoneMessage.role, "assistant");
        assert.equal(quizDoneMessage.status, "complete");
        assert.equal(quizDoneMessage.text, "Pharmacokinetics Check");
        assert.equal(quizDoneMessage.quizEligible, false);
        assert.equal(
          state.messages.get(String(quizDoneMessage.id))?.quizEligible,
          0,
          "generated quiz turns persist confirmed false rather than pending eligibility",
        );
        const quizObj = quizDoneMessage.quiz as Record<string, unknown> | undefined;
        assert.ok(quizObj && typeof quizObj.id === "string", "quiz payload must include id");
        assert.equal(quizObj.title, "Pharmacokinetics Check");
        assert.equal(quizObj.attempt, null, "fresh quiz attempt must be null");
        assert.ok(Array.isArray(quizObj.questions) && quizObj.questions.length === 1);
        const firstQ = quizObj.questions[0] as Record<string, unknown>;
        assert.equal("answer" in firstQ, false, "public quiz question must not expose answer key");
        const quizGetMessageBatches = state.batchLog.filter((stmts) =>
          stmts.some((sql) => sql.startsWith("SELECT id,parent_id AS parentId,role,text,status,citations,usage,quiz_eligible,payload FROM chat_messages")),
        );
        assert.equal(quizGetMessageBatches.length, 0, "quiz turn must not call getMessage");
      }
    } finally {
      globalThis.fetch = baseFetch;
    }
  }

  console.log(
    `Chat subrequest, recall determinism, heartbeat/cancellation race, beginRun rejection, and dual-FTS/purpose checks passed (warm chat=${warmChatTotal}, attachment=${attachmentTotal}, target<=${SUBREQUEST_TARGET}).`,
  );
} finally {
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = realFetch;
  await rm(directory, { recursive: true, force: true });
}
