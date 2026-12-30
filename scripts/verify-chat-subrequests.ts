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
  failNextPending: boolean;
  deferredPendingStarted: number;
  releaseDeferredPending?: () => void;
  pushProviderChunk?: (chunk: string) => void;
  finishProvider?: () => void;
  completeSavesSent: number;
  cancelledSavesSent: number;
  completionCalls: number;
  classifierCalls: number;
  historyIndexWrites: number;
  deferIndexEmbedding: boolean;
  indexEmbeddingStarted: number;
  releaseIndexEmbedding?: () => void;
  failIndexEmbedding: boolean;
  lastIndexEmbeddingSignal?: AbortSignal | null;
  savedCheckpoints: { id: string; messageId: string; summary: string; inputTokens: number; createdAt: number }[];
  branchQueries: number;
  failBranchQueryAt: number | null;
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
  failNextPending: false,
  deferredPendingStarted: 0,
  completeSavesSent: 0,
  cancelledSavesSent: 0,
  completionCalls: 0,
  classifierCalls: 0,
  historyIndexWrites: 0,
  deferIndexEmbedding: false,
  indexEmbeddingStarted: 0,
  failIndexEmbedding: false,
  lastIndexEmbeddingSignal: null,
  savedCheckpoints: [],
  branchQueries: 0,
  failBranchQueryAt: null,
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
  FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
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
  if (sql.startsWith("SELECT c.id,c.attachment_id,c.content,c.locator FROM chat_attachment_chunks c") && sql.includes("c.search @@")) return ok([]);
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
  if (sql.startsWith("SELECT id FROM chat_messages WHERE thread_id=? AND search @@")) return ok([]);
  if (sql.startsWith("SELECT ranked.id FROM (") && sql.includes("FROM chat_history_vectors")) return ok([]);
  if (sql.startsWith("WITH RECURSIVE branch")) {
    state.branchQueries++;
    if (state.failBranchQueryAt !== null && state.branchQueries === state.failBranchQueryAt) {
      throw new Error("Injected branch pagination failure");
    }
    const threadId = String(args[0] ?? "");
    let cursor: string | null = args[1] ? String(args[1]) : null;
    const depthMatch = sql.match(/branch\.depth<(\d+)/);
    const maxDepth = depthMatch ? Number(depthMatch[1]) : 511;
    const rows: {
      id: string;
      parentId: string | null;
      role: "user" | "assistant";
      text: string;
      status: string;
      studyText: string | null;
    }[] = [];
    for (let depth = 0; cursor && depth <= maxDepth; depth++) {
      const message = state.messages.get(cursor);
      if (!message || message.threadId !== threadId) break;
      let studyText: string | null = null;
      try {
        const parsed = JSON.parse(message.payload) as { studyContext?: { context?: string } };
        if (typeof parsed.studyContext?.context === "string") {
          studyText = parsed.studyContext.context;
        }
      } catch {
        // ignore invalid fixture payload
      }
      rows.push({
        id: message.id,
        parentId: message.parentId,
        role: message.role,
        text: message.text,
        status: message.status,
        studyText,
      });
      cursor = message.parentId;
    }
    return ok(rows);
  }
  if (sql.startsWith("UPDATE chat_messages SET status='interrupted', quiz_eligible=0 WHERE id=? AND thread_id=? AND status='pending'")) {
    const [messageId, threadId] = args;
    const message = state.messages.get(String(messageId));
    if (!message || message.threadId !== String(threadId) || message.status !== "pending") return ok([], 0);
    message.status = "interrupted";
    message.quizEligible = 0;
    return ok([], 1);
  }
  if (sql.startsWith("UPDATE chat_messages SET status='interrupted'")) return ok([], 0);
  if (sql.startsWith("UPDATE chat_runs SET status='interrupted', updated_at=? WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling')")) {
    const [now, runId, ownerId, threadId] = args;
    const run = state.runs.get(String(runId));
    if (!run || run.owner !== String(ownerId) || run.threadId !== String(threadId) ||
        (run.status !== "running" && run.status !== "cancelling")) return ok([], 0);
    run.status = "interrupted";
    run.updatedAt = Number(now);
    return ok([], 1);
  }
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
  if (sql.startsWith("INSERT INTO chat_checkpoints")) {
    const [id, , , messageId, payload, createdAt] = args;
    const parsed = JSON.parse(String(payload)) as { summary: string; inputTokens: number };
    state.savedCheckpoints.push({
      id: String(id),
      messageId: String(messageId),
      summary: parsed.summary,
      inputTokens: parsed.inputTokens,
      createdAt: Number(createdAt),
    });
    return ok([], 1);
  }
  if (sql.startsWith("INSERT INTO chat_quizzes")) return ok([], 1);
  if (sql.startsWith("INSERT INTO chat_history_vectors")) {
    state.historyIndexWrites++;
    return ok([], 1);
  }
  if (sql.startsWith("DELETE FROM chat_history_vectors")) return ok([], 0);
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
  if (sql.startsWith("SELECT 1 AS ok WHERE ")) return ok([{ ok: 1 }]);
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
  const cancelledSave = decoded.find(
    (statement) =>
      statement.sql.startsWith("UPDATE chat_messages SET text=") &&
      statement.args[1] === "cancelled",
  );
  if (completeSave) state.completeSavesSent++;
  if (cancelledSave) state.cancelledSavesSent++;
  if (pendingSave && state.failNextPending) {
    state.failNextPending = false;
    throw new Error("Simulated transient checkpoint failure");
  }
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
      export {
        beginRun,
        cancelRun,
        getMessage,
        BRANCH_HISTORY_PAGE_SIZE,
        HISTORY_PAGINATION_RESERVE,
      } from './lib/chat/store';
      export { runWithRequestSignal, runWithWaitUntil } from './lib/worker-context';
      export { database } from './db/index';
      export { clearCapabilityCache, embeddingAliases } from './lib/chat/models';
      export { DEFAULT_EMBEDDING_MODEL, manifestDigest, workspaceQueryVector } from './lib/finals/corpus';
      export { selectDeterministicVectorShards, retrieveContext, NATIVE_MEDIA_BUDGET } from './lib/chat/retrieval';
      export { fitContext } from './lib/chat/context';
      export {
        streamCompletion,
        collectCompletion,
        embedContent,
        ProviderError,
        createJsonBody,
        encodeBase64Chunk,
      } from './lib/chat/provider';
      export { admitProviderCall, releaseProviderCall } from './lib/finals/ai-admission';
      export {
        runWithSubrequestBudget,
        subrequestCount,
        remainingSubrequests,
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
        POST_STREAM_RESERVE,
        MAIN_TURN_RESERVE,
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
            export const activeCourses = fixture().courses;
            export const findCourse = (id) => {
              const course = fixture().courses.find((entry) => entry.id === id);
              return course ? { id: course.id, title: course.title, data: course.data } : undefined;
            };
            export const findActiveCourse = findCourse;
            export const findDocument = (data, id) => data.documents.find((document) => document.id === id);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
          contents: `export const getAccount = async () => null; export const getApiAccount = getAccount;`,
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
    BRANCH_HISTORY_PAGE_SIZE,
    HISTORY_PAGINATION_RESERVE,
    runWithRequestSignal,
    runWithWaitUntil,
    getMessage,
    DEFAULT_EMBEDDING_MODEL,
    manifestDigest,
    workspaceQueryVector,
    selectDeterministicVectorShards,
    retrieveContext,
    NATIVE_MEDIA_BUDGET,
    fitContext,
    streamCompletion,
    collectCompletion,
    embedContent,
    ProviderError,
    createJsonBody,
    encodeBase64Chunk,
    admitProviderCall,
    releaseProviderCall,
    database,
    clearCapabilityCache,
    embeddingAliases,
    runWithSubrequestBudget,
    subrequestCount,
    remainingSubrequests,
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
    POST_STREAM_RESERVE,
    MAIN_TURN_RESERVE,
  } = chat as {
    startRun(request: Request, owner: string, threadId: string, options: Record<string, unknown>, tutor?: Record<string, unknown>): Promise<Response>;
    beginRun(owner: string, threadId: string, input: Record<string, unknown>, existingThread?: unknown, tier?: string, beforeWrite?: () => Promise<void>): Promise<unknown>;
    cancelRun(owner: string, threadId: string, runId: string): Promise<void>;
    BRANCH_HISTORY_PAGE_SIZE: number;
    HISTORY_PAGINATION_RESERVE: number;
    runWithRequestSignal<T>(signal: AbortSignal | undefined, fn: () => T): T;
    runWithWaitUntil<T>(waitUntilFn: (promise: Promise<unknown>) => void, fn: () => T): T;
    getMessage(thread: string, id: string): Promise<{ id: string; text: string; status: string }>;
    DEFAULT_EMBEDDING_MODEL: string;
    manifestDigest(data: unknown): Promise<string>;
    workspaceQueryVector(embedding: { alias: string; values: number[] } | undefined): number[] | undefined;
    embeddingAliases(): string[];
    selectDeterministicVectorShards<T>(shards: readonly T[], limit?: number): T[];
    retrieveContext(input: Record<string, unknown>): Promise<{ evidence: unknown[]; mediaParts: unknown[]; mediaBytes: number; history: string[]; semantic: boolean }>;
    NATIVE_MEDIA_BUDGET: number;
    fitContext(options: Record<string, unknown>): Promise<{ messages: unknown[]; estimatedInput: number; mediaTokens: number }>;
    streamCompletion(input: Record<string, unknown>): Promise<{ finish: string; tokens: number; reasoningEvents: number }>;
    collectCompletion(input: Record<string, unknown>, maximum?: number): Promise<string>;
    embedContent(key: string, alias: string, input: string[], signal: AbortSignal, subrequestReserve?: number): Promise<number[][]>;
    ProviderError: new (code: string, status?: number) => Error & { code: string; status?: number };
    createJsonBody(payload: unknown): { body: string | ReadableStream<Uint8Array>; duplex?: "half" };
    encodeBase64Chunk(bytes: Uint8Array): Uint8Array;
    admitProviderCall(input: { user: string; pool: string; clientIp?: string }): Promise<string>;
    releaseProviderCall(callId: string): Promise<void>;
    database(): unknown;
    clearCapabilityCache(): void;
    runWithSubrequestBudget<T>(fn: () => T): T;
    subrequestCount(): number;
    remainingSubrequests(reserve?: number): number;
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
    POST_STREAM_RESERVE: number;
    MAIN_TURN_RESERVE: number;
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
        if (name === "release_ai_call") return Response.json(null);
        if (name === "admit_rate_scopes") return Response.json({ admitted: true });
        if (name === "refund_rate_scopes") return Response.json(null);
        if (name === "hybrid_search") return Response.json([]);
        if (name === "workspace_hybrid_search") {
          const args = bodyText ? (JSON.parse(bodyText) as { course_ids?: string[] }) : {};
          const ids = new Set(args.course_ids ?? []);
          const rows = state.courses
            .filter((course) => ids.has(course.id))
            .flatMap((course) =>
              course.data.pages.map((page) => ({
                course: course.id,
                document_id: page.documentId,
                page: page.page,
                purpose: "teaching",
                body: page.text,
                score: 0.03,
              })),
            );
          return Response.json(rows);
        }
        if (name === "search_course_pages") {
          const args = bodyText ? (JSON.parse(bodyText) as { course_id?: string; doc_ids?: string[] | null }) : {};
          const found = state.courses.find((row) => row.id === args.course_id);
          const rows = (found?.data.pages ?? [])
            .filter((page) => !args.doc_ids || args.doc_ids.includes(page.documentId))
            .map(({ documentId, page, text }) => ({
              document_id: documentId,
              page,
              purpose: "teaching",
              body: text,
              score: 0.02,
            }));
          return Response.json(rows);
        }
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
      const parsed = JSON.parse(bodyText || "{}") as { input?: string[] };
      const count = Array.isArray(parsed.input) ? parsed.input.length : 1;
      const isHistoryIndex = count >= 2;
      if (isHistoryIndex) {
        state.lastIndexEmbeddingSignal = init?.signal ?? null;
        if (state.failIndexEmbedding) {
          return new Response(JSON.stringify({ error: { message: "embedding failed" } }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (state.deferIndexEmbedding) {
          state.indexEmbeddingStarted++;
          await new Promise<void>((resolve) => {
            state.releaseIndexEmbedding = resolve;
          });
        }
      }
      return Response.json({
        data: Array.from({ length: count }, (_, index) => ({
          index,
          embedding: Array.from({ length: 256 }, () => 0.05),
        })),
      });
    }
    if (urlString.includes("/chat/completions")) {
      state.completionCalls++;
      const body = JSON.parse(bodyText || "{}") as { messages?: { content?: unknown }[] };
      const firstText = JSON.stringify(body.messages?.[0]?.content ?? "");
      if (firstText.includes("Classify the supplied answer")) {
        state.classifierCalls++;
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
            state.pushProviderChunk = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`,
                ));
              } catch {
                /* aborted/closed */
              }
            };
            state.finishProvider = () => {
              try {
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
                ));
                controller.close();
              } catch {
                /* aborted/closed */
              }
            };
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
            state.pushProviderChunk = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(
                  `data: ${JSON.stringify({ choices: [{ delta: { content: chunk }, finish_reason: null }] })}\n\n`,
                ));
              } catch {
                /* aborted/closed */
              }
            };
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
    state.failNextPending = false;
    state.deferredPendingStarted = 0;
    state.releaseDeferredPending = undefined;
    state.pushProviderChunk = undefined;
    state.finishProvider = undefined;
    state.completeSavesSent = 0;
    state.cancelledSavesSent = 0;
    state.completionCalls = 0;
    state.classifierCalls = 0;
    state.historyIndexWrites = 0;
    state.deferIndexEmbedding = false;
    state.indexEmbeddingStarted = 0;
    state.releaseIndexEmbedding = undefined;
    state.failIndexEmbedding = false;
    state.lastIndexEmbeddingSignal = null;
  }

  async function drainBackground(tasks: Promise<unknown>[]) {
    let cursor = 0;
    while (cursor < tasks.length) {
      const batch = tasks.slice(cursor);
      cursor = tasks.length;
      await Promise.all(batch);
    }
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
    const backgroundTasks: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => backgroundTasks.push(promise),
      () =>
        runWithSubrequestBudget(async () => {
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
          await drainBackground(backgroundTasks);
          state.lastBody = body;
          budgetFinal = subrequestCount();
          actualOutbound = state.outbound;
        }),
    );
    assert.equal(state.completionCalls, 1, `${input.label}: substantive turn must make exactly 1 completion call`);
    assert.equal(state.classifierCalls, 0, `${input.label}: post-stream quiz classifier LLM call must not run`);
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
      lookupChunks: chunks,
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
    assert.ok(shardBatch, "vector shard metadata query ran in initial retrieval batch");
    assert.ok(
      !shardBatch.some((sql) => sql.includes("LIMIT 240")),
      "initial retrieval batch must not execute speculative LIMIT 240 chunk preload",
    );
    assert.equal(state.lookupChunkQueries, 1, "semantic hit absent from lexical FTS fetched by exact hit ID");
    assert.ok(
      state.lastBody.includes("unique evidence marker semantic attachment chunk content"),
      "exact-ID semantic hit reached evidence/citations",
    );
    assert.ok(total <= 45, `attachment-heavy cold 6-course turn used ${total} subrequests`);
    assert.ok(courses.length === 6);
    // Run again with reversed shard input order to assert exact same R2 read subset.
    const firstReads = shardGets.slice();
    const repeat = await runTurn({
      label: "attachment-heavy",
      threadId: "thread-attachment-heavy-2",
      attachments: attachments.map((attachment) => ({ ...attachment, thread_id: "thread-attachment-heavy-2" })),
      chunks,
      lookupChunks: chunks,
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
    assert.ok(
      !state.batchLog.flat().some((sql) => sql.includes("LIMIT 240")),
      "retrieval must never execute a speculative LIMIT 240 chunk preload",
    );
    assert.equal(state.lookupChunkQueries, 1, "semantic vector hit fetched by exact hit ID");
    assert.ok(state.lastBody.includes("outside preload semantic content"), "exact hit chunk reached evidence/citations");
    assert.ok(total < SUBREQUEST_LIMIT);
  }

  // 3b. Post-R2 exact-ID chunk lookup degrades safely when remaining subrequests are at MAIN_TURN_RESERVE.
  {
    state.courses.length = 0;
    const threadId = "thread-exact-id-budget-guard";
    const attachments: AttachmentState[] = [{
      id: "att-budget-guard",
      thread_id: threadId,
      user_id: "owner-private",
      name: "guarded.pdf",
      mime_type: "application/pdf",
      object_key: "guarded-key",
      size: 100,
      status: "complete",
    }];
    state.attachments = attachments;
    state.chunks = [];
    state.lookupChunks = [{
      id: "chunk-budget-hit",
      attachment_id: "att-budget-guard",
      content: "semantic hit that must be skipped when budget is at MAIN_TURN_RESERVE",
      locator: null,
    }];
    state.shards = [{
      attachment_id: "att-budget-guard",
      ordinal: 0,
      object_key: "shard-budget-guard",
    }];
    state.bucket.set("shard-budget-guard", {
      size: 100,
      async json() {
        return [{ id: "chunk-budget-hit", values: Array.from({ length: 256 }, () => 0.1) }];
      },
    });
    resetCounters();
    let countAfter = 0;
    await runWithSubrequestBudget(async () => {
      // Leave exactly 3 subrequests above MAIN_TURN_RESERVE:
      // 1 embed + 1 initial study_batch + 1 R2 shard read = 3, leaving 0 for post-R2 chunk lookup.
      trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 3);
      await retrieveContext({
        owner: "owner-private",
        thread: threadId,
        query: "Explain the unique evidence marker",
        history: [],
        attachments: [],
        preloadedAttachments: attachments,
        sourceIds: [],
        evidenceOnly: true,
        credential: String(state.env.OU_LITELLM_API_KEY),
        embedding: { alias: "Qwen3.8 VL Embedding 8B", media: [] },
        model: {
          key: "deepseek",
          label: "DeepSeek",
          alias: "DeepSeek V4 Flash 1017",
          status: "verified",
          media: ["image"],
          efforts: ["low"],
          includeUsage: true,
        },
        models: [],
        signal: new AbortController().signal,
        onStatus: () => {},
      });
      countAfter = subrequestCount();
    });
    assert.equal(state.lookupChunkQueries, 0, "post-R2 exact-ID lookup must be skipped when budget hits MAIN_TURN_RESERVE");
    assert.ok(
      countAfter <= SUBREQUEST_TARGET - MAIN_TURN_RESERVE,
      `budget guard must preserve MAIN_TURN_RESERVE (count=${countAfter})`,
    );
  }

  // 4. Warm 6-course private chat and warm single-course tutor turn stay well below cap.
  let warmChatTotal = 0;
  {
    state.courses.length = 0;
    const warmCourses = (await addCourses("cold-chat")).map((course) => course.id);
    const coldTotal = await runTurn({ label: "cold-chat", course: undefined, owner: "owner-cold", threadId: "thread-cold-chat" });
    assert.ok(coldTotal < SUBREQUEST_LIMIT, `cold 6-course chat used ${coldTotal}`);
    const coldSnapshotGets = state.r2Gets.filter((key) => key.startsWith("finals/") && key.includes("/corpus-"));
    assert.equal(coldSnapshotGets.length, 0, "cold 6-course workspace chat must not read R2 corpus snapshots");
    assert.ok(coldTotal <= 20, `cold 6-course chat (${coldTotal}) should avoid R2 snapshot downloads`);
    console.log(`cold 6-course chat=${coldTotal}`);
    warmChatTotal = await runTurn({ label: "warm-chat", owner: "owner-warm", threadId: "thread-warm-chat" });
    assert.ok(warmChatTotal <= coldTotal, `warm chat (${warmChatTotal}) should not exceed cold (${coldTotal})`);
    assert.ok(warmChatTotal < SUBREQUEST_LIMIT);
    const warmSnapshotGets = state.r2Gets.filter((key) => key.startsWith("finals/") && key.includes("/corpus-"));
    assert.equal(warmSnapshotGets.length, 0, "warm 6-course workspace chat must not read R2 corpus snapshots");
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

  // 5. Budget-aware 15s heartbeat polling over a 120s turn: <= 8 checks, never permanently stops,
  // switches to cancellation-only polls at production reserve thresholds (chat reserve 4,
  // guest reserve 6), and stays under the cap.
  {
    const base = Math.max(warmChatTotal, attachmentTotal);
    for (const [label, postStreamReserve] of [["chat", 4], ["guest", 6]] as const) {
      let count = base;
      let elapsed = 0;
      let ticks = 0;
      let beats = 0;
      let pollOnlyBeats = 0;
      let maxDelay = 0;
      const delayValues: number[] = [];
      while (true) {
        const available = Math.max(0, SUBREQUEST_TARGET - count - postStreamReserve);
        const delay = heartbeatDelayMs({ elapsedMs: elapsed, available, ticks });
        if (delay === undefined) break;
        elapsed += delay;
        if (elapsed > 120_000) break;
        maxDelay = Math.max(maxDelay, delay);
        delayValues.push(delay);
        const pollOnly =
          Math.max(0, SUBREQUEST_TARGET - count - postStreamReserve - CANCELLATION_RESERVE) <= 0;
        if (pollOnly) pollOnlyBeats++;
        count += 1;
        ticks += 1;
        beats += 1;
      }
      assert.ok(beats > 0 && beats <= 8, `${label}: simulated 120s turn should schedule 1..8 beats, got ${beats}`);
      const threshold = SUBREQUEST_TARGET - postStreamReserve - CANCELLATION_RESERVE;
      if (base >= threshold) {
        assert.equal(
          pollOnlyBeats,
          beats,
          `${label}: count>=${threshold} should use cancellation-only polls`,
        );
      } else if (base + beats - 1 >= threshold) {
        assert.ok(pollOnlyBeats > 0, `${label}: near-budget turn should switch to reserved cancellation polls`);
      } else {
        assert.equal(
          pollOnlyBeats,
          0,
          `${label}: low-budget turn (base=${base}, beats=${beats}) should stay within normal checkpoint budget (<${threshold})`,
        );
        // Still verify the near-budget transition to cancellation-only polls explicitly.
        let nearCount = threshold - 2;
        let nearElapsed = 0;
        let nearTicks = 0;
        let nearPollOnly = 0;
        while (true) {
          const available = Math.max(0, SUBREQUEST_TARGET - nearCount - postStreamReserve);
          const delay = heartbeatDelayMs({ elapsedMs: nearElapsed, available, ticks: nearTicks });
          if (delay === undefined) break;
          nearElapsed += delay;
          if (nearElapsed > 120_000) break;
          if (Math.max(0, SUBREQUEST_TARGET - nearCount - postStreamReserve - CANCELLATION_RESERVE) <= 0) {
            nearPollOnly++;
          }
          nearCount += 1;
          nearTicks += 1;
        }
        assert.ok(nearPollOnly > 0, `${label}: near-budget turn should switch to reserved cancellation polls`);
      }
      assert.ok(count <= SUBREQUEST_TARGET && count < SUBREQUEST_LIMIT, `${label}: simulated 120s turn budget=${count}`);
      assert.ok(
        maxDelay <= CANCELLATION_MAX_LATENCY_MS,
        `${label}: scheduled ${beats} polls with max delay ${maxDelay}ms <= ${CANCELLATION_MAX_LATENCY_MS}ms`,
      );
      assert.equal(delayValues[0], HEARTBEAT_MIN_MS, `${label}: first beat uses 15s checkpoint cadence`);
      for (let available = 25; available <= 30; available++) {
        let elapsedMs = 0;
        let ticks = 0;
        let normalBeats = 0;
        while (true) {
          const delay = heartbeatDelayMs({ elapsedMs, available: available - ticks, ticks });
          if (delay === undefined) break;
          elapsedMs += delay;
          if (elapsedMs > 120_000) break;
          assert.equal(delay, HEARTBEAT_MIN_MS, `available=${available} keeps 15s cadence`);
          assert.ok(delay <= CANCELLATION_MAX_LATENCY_MS);
          ticks++;
          normalBeats++;
        }
        assert.ok(normalBeats <= 8, `available=${available} produces <=8 beats in 120s, got ${normalBeats}`);
      }
      console.log(
        `simulated 120s turn (${label}) base=${base}: heartbeats=${beats}, pollOnly=${pollOnlyBeats}, maxDelay=${maxDelay}ms, total=${count}`,
      );
    }
    for (const available of [1, 2, 4, 8, 9, 12, 13, 24, 25, 30, 32, 40, SUBREQUEST_TARGET]) {
      for (const elapsedMs of [0, 30_000, 60_000, 119_000, 120_000, 150_000]) {
        for (let ticks = 0; ticks < 8; ticks++) {
          const delay = heartbeatDelayMs({ elapsedMs, available, ticks });
          assert.ok(
            delay !== undefined &&
              delay >= HEARTBEAT_MIN_MS &&
              delay <= CANCELLATION_MAX_LATENCY_MS,
            `available=${available} elapsed=${elapsedMs} ticks=${ticks} delay=${delay}ms must stay in [${HEARTBEAT_MIN_MS}, ${CANCELLATION_MAX_LATENCY_MS}]ms`,
          );
        }
      }
    }
    assert.equal(
      heartbeatDelayMs({ elapsedMs: 0, available: 0, ticks: 0 }),
      undefined,
      "exhausted heartbeat budget stops scheduling polls",
    );
    assert.equal(HEARTBEAT_MIN_MS, 15_000);
    assert.equal(CANCELLATION_MAX_LATENCY_MS, 15_000);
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

  // 6. Dirty-only checkpoints and cross-tab cancellation on next 15s tick.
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
        while (Date.now() < deadline && !(assistant.text.includes("Partial chunk") && capturedHeartbeatDelays.length >= 4)) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        assert.ok(assistant.text.includes("Partial chunk"), "partial answer saved by heartbeat");
        assert.equal(state.pendingSaves, 1, `unchanged stream should only write 1 pending checkpoint, got ${state.pendingSaves}`);
        assert.ok(state.cancelPolls >= 2, `unchanged ticks should fall back to read-only runCancelled polls, got ${state.cancelPolls}`);
        assert.ok(capturedHeartbeatDelays.length >= 4, "heartbeat timer scheduled repeatedly");
        assert.equal(capturedHeartbeatDelays[0], 15_000, `first heartbeat delay ${capturedHeartbeatDelays[0]} === 15000ms`);
        // Emit new content and cancel cross-tab so the next dirty checkpoint observes 'cancelling'.
        state.pushProviderChunk?.(" more text");
        await new Promise((resolve) => realSetTimeout(resolve, 5));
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
        assert.ok(assistant.text.includes("more text"), "partial answer persisted on cancellation");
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
        // Simulate an expensive pre-stream turn so the save pool is exhausted
        // and polling continues on the reserved cancellation budget.
        trackSubrequest(25);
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
        assert.equal(state.pendingSaves, 0, "near-budget run must not spend save budget when pollOnly");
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
      const backgroundTasks: Promise<unknown>[] = [];
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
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
            await drainBackground(backgroundTasks);
            assert.ok(!body.includes("event: error"), "deferred heartbeat must not emit a bogus error");
            assert.ok(body.includes("event: done"), "done event must still be emitted");
            assert.equal(state.runs.get(runId)?.status, "complete");
            assert.equal(state.messages.get(state.runs.get(runId)!.assistantId)?.status, "complete");
          }),
      );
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
        resumeMultipartUpload(key: string, uploadId: string): {
          uploadPart(part: number, value: Uint8Array): Promise<unknown>;
          complete(parts: unknown[]): Promise<unknown>;
          abort(): Promise<void>;
        };
      };
      const meteredUpload = await wrapped.createMultipartUpload("multipart-key");
      await meteredUpload.uploadPart(1, new Uint8Array([1]));
      await meteredUpload.complete([]);
      await meteredUpload.abort();
      assert.equal(subrequestCount(), 4, "create + uploadPart + complete + abort all metered");
      const resumedUpload = wrapped.resumeMultipartUpload("multipart-key", "upload-1");
      assert.equal(subrequestCount(), 4, "synchronous resumeMultipartUpload handle creation must not count as a subrequest");
      await resumedUpload.abort();
      assert.equal(subrequestCount(), 5, "resumeMultipartUpload().abort() must track exactly 1 subrequest");
    });
    assert.equal(state.outbound - outboundBefore, 5, "multipart metering matches actual R2 operations");
    const workerSource = await readFile(new URL("../worker/index.ts", import.meta.url), "utf8");
    const dbSource = await readFile(new URL("../db/index.ts", import.meta.url), "utf8");
    assert.match(workerSource, /new\s+AuthClient\(\{[\s\S]*?fetch:\s*supabaseFetch\b/, "worker auth Supabase client uses supabaseFetch");
    assert.match(dbSource, /export\s+function\s+supabaseFetch\b[\s\S]*?return\s+trackedFetch\(/, "supabaseFetch delegates to trackedFetch");
  }

  // 11. Dual FTS + purpose filtering still preserved in batched chat/corpus SQL.
  const retrievalSource = await readFile(new URL("../lib/chat/retrieval.ts", import.meta.url), "utf8");
  const corpusSource = await readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  const storageGcSource = await readFile(new URL("../lib/storage-gc.ts", import.meta.url), "utf8");
  const runsSource = await readFile(new URL("../lib/chat/runs.ts", import.meta.url), "utf8");
  assert.match(retrievalSource, /search @@ \(websearch_to_tsquery\('english',\s*\?\)\s*\|\|\s*websearch_to_tsquery\('simple',\s*\?\)\)/);
  assert.match(corpusSource, /allowed_purposes\s*:\s*allowedPurposes/);
  assert.match(retrievalSource, /maxVectorShardReads\s*=\s*10/);
  assert.match(retrievalSource, /ROW_NUMBER\(\) OVER \(PARTITION BY attachment_id/);
  assert.match(retrievalSource, /chunkLookupStatements/);
  assert.doesNotMatch(
    retrievalSource,
    /chunkLookupLimit|LIMIT\s+240/,
    "speculative LIMIT 240 chunk preload must not be reintroduced",
  );
  assert.match(
    retrievalSource,
    /v\.message_id IN \(SELECT jsonb_array_elements_text\(\?\)\)/,
    "historySemanticIdx must filter active ancestor IDs in SQL",
  );
  assert.match(storageGcSource, /isCorpusSnapshotKey/);

  // 12a. Client disconnect (request.signal abort + SSE reader close) detaches the
  // writer without aborting upstream generation, persists complete under waitUntil
  // inside a detached Supabase context, and replays without a second provider call.
  {
    state.courses.length = 0;
    const [course] = await addCourses("disconnect-resume", 1);
    const owner = `tutor:${course.id}:account:owner-disconnect-resume`;
    const threadId = "thread-disconnect-resume";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    state.deferPending = true;
    const backgroundTasks: Promise<unknown>[] = [];
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const abortController = new AbortController();
            const request = new Request("https://example.test/api/chat/runs", {
              method: "POST",
              body: JSON.stringify({ id: runId }),
              signal: abortController.signal,
            });
            const runInput = {
              id: runId,
              text: "Explain the unique evidence marker",
              model: "deepseek",
              effort: "low",
            };
            const tutorScope = {
              course: course.id,
              title: `Course ${course.id}`,
              user: "owner-disconnect-resume",
              guest: false,
            };
            const response = await runWithRequestSignal(abortController.signal, () =>
              startRun(request, owner, threadId, runInput, tutorScope),
            );
            const reader = response.body!.getReader();
            const decoder = new TextDecoder();
            let seen = "";
            while (!seen.includes("event: delta")) {
              const { value, done } = await reader.read();
              if (done) break;
              seen += decoder.decode(value, { stream: true });
            }
            assert.ok(seen.includes("event: delta"), "initial SSE delta emitted before disconnect");
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline && state.deferredPendingStarted < 1) {
              await new Promise((resolve) => realSetTimeout(resolve, 5));
            }
            assert.ok(state.deferredPendingStarted >= 1, "in-flight pending checkpoint should start");
            // Simulate abrupt client disconnect: abort request.signal AND cancel SSE reader.
            abortController.abort();
            await reader.cancel().catch(() => {});
            await new Promise((resolve) => realSetTimeout(resolve, 30));
            // Upstream stream must still be alive after client disconnect.
            assert.equal(state.runs.get(runId)?.status, "running", "disconnect must not cancel active run");
            assert.equal(state.cancelledSavesSent, 0, "disconnect must not save cancelled");
            const completionsBeforeFinish = state.completionCalls;
            // Push more tokens after disconnect, release deferred checkpoint, and finish upstream.
            state.deferPending = false;
            state.pushProviderChunk?.(" continued after disconnect");
            state.releaseDeferredPending?.();
            await new Promise((resolve) => realSetTimeout(resolve, 10));
            state.finishProvider?.();
            await drainBackground(backgroundTasks);
            assert.equal(
              state.runs.get(runId)?.status,
              "complete",
              "detached run must persist complete after client disconnect",
            );
            const assistant = state.messages.get(state.runs.get(runId)!.assistantId);
            assert.equal(assistant?.status, "complete");
            assert.ok(
              assistant?.text.includes("continued after disconnect"),
              "persisted answer must include tokens generated after client disconnect",
            );
            assert.equal(state.threads.get(threadId)?.activeRunId, null);

            // Reconnecting with the same runId replays the persisted answer without a 409/502 or second provider call.
            const replayResponse = await startRun(
              new Request("https://example.test/api/chat/runs", { method: "POST" }),
              owner,
              threadId,
              runInput,
              tutorScope,
            );
            assert.equal(replayResponse.status, 200);
            const replayBody = await replayResponse.text();
            assert.ok(replayBody.includes("event: start"), "replay must emit start");
            assert.ok(replayBody.includes("continued after disconnect"), "replay must stream persisted text");
            assert.ok(replayBody.includes("event: done"), "replay must emit done");
            assert.ok(!replayBody.includes("event: error"), "replay must not emit error");
            assert.equal(
              state.completionCalls,
              completionsBeforeFinish,
              "replay must not trigger a second upstream model call",
            );
          }),
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
      state.deferPending = false;
    }
  }

  // 12b. Explicit cancelRun during an in-flight pending checkpoint awaits the
  // checkpoint, aborts stopper, and saves cancelled with latest partial text.
  {
    state.courses.length = 0;
    const [course] = await addCourses("explicit-cancel-checkpoint", 1);
    const owner = `tutor:${course.id}:account:owner-explicit-cancel`;
    const threadId = "thread-explicit-cancel";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    state.deferPending = true;
    const backgroundTasks: Promise<unknown>[] = [];
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const abortController = new AbortController();
            const request = new Request("https://example.test/api/chat/runs", {
              method: "POST",
              body: JSON.stringify({ id: runId }),
              signal: abortController.signal,
            });
            const response = await startRun(
              request,
              owner,
              threadId,
              { id: runId, text: "Explain the unique evidence marker", model: "deepseek", effort: "low" },
              { course: course.id, title: `Course ${course.id}`, user: "owner-explicit-cancel", guest: false },
            );
            const bodyPromise = response.text().catch(() => "");
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline && state.deferredPendingStarted < 1) {
              await new Promise((resolve) => realSetTimeout(resolve, 5));
            }
            assert.ok(state.deferredPendingStarted >= 1, "in-flight pending checkpoint should start");
            state.pushProviderChunk?.(" final partial");
            await new Promise((resolve) => realSetTimeout(resolve, 5));
            // Simulate user clicking Stop: abort local stream and call DELETE /runs/:runId.
            abortController.abort();
            await cancelRun(owner, threadId, runId);
            await new Promise((resolve) => realSetTimeout(resolve, 40));
            assert.equal(state.cancelledSavesSent, 0, "terminal cancelled save must await in-flight pending checkpoint");
            state.deferPending = false;
            state.releaseDeferredPending?.();
            await bodyPromise;
            await drainBackground(backgroundTasks);
            assert.equal(state.runs.get(runId)?.status, "cancelled");
            assert.equal(state.messages.get(state.runs.get(runId)!.assistantId)?.status, "cancelled");
            assert.ok(
              state.messages.get(state.runs.get(runId)!.assistantId)?.text.includes("final partial"),
              "terminal cancelled save preserves latest partial text after in-flight pending checkpoint",
            );
            assert.equal(state.threads.get(threadId)?.activeRunId, null);
          }),
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
      state.deferPending = false;
    }
  }

  // 12c. Turn timeout fallback aborts upstream generation and persists status interrupted (not cancelled).
  {
    state.courses.length = 0;
    const [course] = await addCourses("timeout-fallback", 1);
    const owner = `tutor:${course.id}:account:owner-timeout`;
    const threadId = "thread-timeout-fallback";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "slow";
    resetCounters();
    const backgroundTasks: Promise<unknown>[] = [];
    const realAbortTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ((ms: number) =>
      realAbortTimeout(ms === TURN_TIMEOUT_MS ? 60 : ms)) as typeof AbortSignal.timeout;
    try {
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const response = await startRun(
              new Request("https://example.test/api/chat/runs", { method: "POST" }),
              owner,
              threadId,
              { id: runId, text: "Explain the unique evidence marker", model: "deepseek", effort: "low" },
              { course: course.id, title: `Course ${course.id}`, user: "owner-timeout", guest: false },
            );
            const body = await response.text();
            await drainBackground(backgroundTasks);
            assert.ok(body.includes("event: error"), "timed-out run must emit SSE error event");
            assert.equal(
              state.runs.get(runId)?.status,
              "interrupted",
              "turn timeout must persist status interrupted, not cancelled",
            );
            assert.equal(
              state.messages.get(state.runs.get(runId)!.assistantId)?.status,
              "interrupted",
            );
            assert.equal(state.threads.get(threadId)?.activeRunId, null);
          }),
      );
    } finally {
      AbortSignal.timeout = realAbortTimeout;
      state.providerMode = "fast";
    }
  }

  // 13. Simulated 120-second active stream issues <= 8 dirty checkpoint/cancellation
  // study_batch calls and zero DB calls inline inside callbacks.delta.
  {
    state.courses.length = 0;
    const [course] = await addCourses("sim-120s", 1);
    const owner = `tutor:${course.id}:account:owner-120s`;
    const threadId = "thread-120s";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "deferredComplete";
    resetCounters();
    const realDateNow = Date.now.bind(Date);
    let virtualElapsed = 0;
    Date.now = () => realDateNow() + virtualElapsed;
    let scheduledBeats = 0;
    let completedBeats = 0;
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        if (virtualElapsed + timeout > 120_000) {
          // Exceeded 120s window: do not fire further heartbeat ticks.
          return realSetTimeout(() => {}, 60_000);
        }
        virtualElapsed += timeout;
        const beat = ++scheduledBeats;
        return realSetTimeout(
          () => {
            state.pushProviderChunk?.(` token-${beat}`);
            // Let the stream parser turn the pushed chunk into dirty text before
            // the heartbeat handler snapshots it.
            realSetTimeout(
              () => {
                completedBeats++;
                (handler as (...values: unknown[]) => void)(...args);
              },
              15,
            );
          },
          20,
        );
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      const backgroundTasks: Promise<unknown>[] = [];
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const request = new Request("https://example.test/api/chat/runs", {
              method: "POST",
              body: JSON.stringify({ id: runId }),
            });
            const response = await startRun(
              request,
              owner,
              threadId,
              { id: runId, text: "Explain the unique evidence marker", model: "deepseek", effort: "low" },
              { course: course.id, title: `Course ${course.id}`, user: "owner-120s", guest: false },
            );
            const bodyPromise = response.text();
            const deadline = realDateNow() + 3_000;
            while (
              realDateNow() < deadline &&
              (virtualElapsed < 120_000 || completedBeats < scheduledBeats)
            ) {
              await new Promise((resolve) => realSetTimeout(resolve, 10));
            }
            await new Promise((resolve) => realSetTimeout(resolve, 100));
            const batchesBeforeBurst = state.batchLog.length;
            for (let i = 0; i < 20; i++) state.pushProviderChunk?.(` burst-${i}`);
            assert.equal(
              state.batchLog.length,
              batchesBeforeBurst,
              "callbacks.delta must never trigger inline study_batch calls",
            );
            state.finishProvider?.();
            const body = await bodyPromise;
            await drainBackground(backgroundTasks);
            assert.ok(body.includes("event: done"), "120s simulated stream completes cleanly");
            assert.ok(
              state.pendingSaves >= 1 && state.pendingSaves <= 8,
              `120s stream should persist dirty checkpoints (1..8 pending saves), got ${state.pendingSaves}`,
            );
            const combinedChecks = state.pendingSaves + state.cancelPolls;
            assert.ok(
              combinedChecks <= 8,
              `120s stream must issue <=8 checkpoint/cancellation study_batch calls, got ${combinedChecks} (pendingSaves=${state.pendingSaves}, cancelPolls=${state.cancelPolls})`,
            );
          }),
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
      Date.now = realDateNow;
      state.providerMode = "fast";
    }
  }

  // 14. Background checkpoint error is caught and logged without crashing SSE stream;
  // zero updated rows on a checkpoint aborts upstream streaming.
  {
    state.courses.length = 0;
    const [course] = await addCourses("checkpoint-err", 1);
    const owner = `tutor:${course.id}:account:owner-err`;
    const threadId = "thread-err";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "deferredComplete";
    resetCounters();
    state.failNextPending = true;
    const warnings: unknown[][] = [];
    const realWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 15, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      const backgroundTasks: Promise<unknown>[] = [];
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const request = new Request("https://example.test/api/chat/runs", {
              method: "POST",
              body: JSON.stringify({ id: runId }),
            });
            const response = await startRun(
              request,
              owner,
              threadId,
              { id: runId, text: "Explain the unique evidence marker", model: "deepseek", effort: "low" },
              { course: course.id, title: `Course ${course.id}`, user: "owner-err", guest: false },
            );
            const bodyPromise = response.text();
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline && state.pendingSaves < 1) {
              await new Promise((resolve) => realSetTimeout(resolve, 5));
            }
            assert.ok(
              warnings.some((entry) => String(entry[0]).includes("checkpoint")),
              "background checkpoint failure must be logged via console.warn",
            );
            assert.ok(state.pendingSaves >= 1, "dirty content retried and saved on subsequent tick");
            state.finishProvider?.();
            const body = await bodyPromise;
            await drainBackground(backgroundTasks);
            assert.ok(body.includes("event: done"), "stream completes despite transient checkpoint failure");
            assert.ok(!body.includes("event: error"), "transient checkpoint failure must not emit SSE error");
          }),
      );
    } finally {
      console.warn = realWarn;
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
      state.failNextPending = false;
    }

    // Zero updated rows on background checkpoint aborts upstream streaming.
    const threadIdZero = "thread-zero-rows";
    const runIdZero = crypto.randomUUID();
    seedThread(owner, threadIdZero);
    state.providerMode = "slow";
    resetCounters();
    const scaledSetTimeout2 = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 15, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout2;
    try {
      await runWithSubrequestBudget(async () => {
        const request = new Request("https://example.test/api/chat/runs", {
          method: "POST",
          body: JSON.stringify({ id: runIdZero }),
        });
        const response = await startRun(
          request,
          owner,
          threadIdZero,
          { id: runIdZero, text: "Explain the unique evidence marker", model: "deepseek", effort: "low" },
          { course: course.id, title: `Course ${course.id}`, user: "owner-err", guest: false },
        );
        const bodyPromise = response.text().catch(() => "");
        const deadline = Date.now() + 2_000;
        while (Date.now() < deadline && state.pendingSaves < 1) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        // Externally mark run interrupted so the next dirty save("pending") updates 0 rows.
        state.runs.get(runIdZero)!.status = "interrupted";
        state.pushProviderChunk?.(" after-external-interrupt");
        await bodyPromise;
        assert.equal(state.runs.get(runIdZero)?.status, "interrupted");
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
    }
  }

  // 15. Regression guards: no inline DB write in callbacks.delta and no 2,500ms setInterval polling.
  {
    const deltaMatch = runsSource.match(/async delta\([^)]*\)\s*\{([\s\S]*?)\n\s*\},/);
    assert.ok(deltaMatch, "callbacks.delta found in lib/chat/runs.ts");
    const deltaBody = deltaMatch[1];
    assert.ok(!/\bsave\s*\(|\bsaveRun\s*\(|\bdb\s*\(|study_batch/.test(deltaBody), "callbacks.delta must not call save/saveRun/db/study_batch");
    assert.ok(!/setInterval\s*\(/.test(runsSource), "lib/chat/runs.ts must not use setInterval polling");
    assert.ok(!/\b2_?500\b/.test(runsSource), "lib/chat/runs.ts must not re-introduce 2,500ms polling");
  }

  // 17. SSE stream closes immediately after done (before indexHistory completes),
  // quizEligible is populated locally with 0 classifier calls, and indexHistory
  // runs in waitUntil with a detached signal.
  {
    state.courses.length = 0;
    const [course] = await addCourses("bg-index", 1);
    const owner = `tutor:${course.id}:account:owner-bg`;
    const threadId = "thread-bg-index";
    const runId = crypto.randomUUID();
    state.attachments = [];
    state.chunks = [];
    state.lookupChunks = [];
    state.shards = [];
    seedThread(owner, threadId);
    state.providerMode = "fast";
    resetCounters();
    state.deferIndexEmbedding = true;
    const backgroundTasks: Promise<unknown>[] = [];
    const controller = new AbortController();
    await runWithWaitUntil(
      (promise) => backgroundTasks.push(promise),
      () =>
        runWithSubrequestBudget(async () => {
          const request = new Request("https://example.test/api/chat/runs", {
            method: "POST",
            body: JSON.stringify({ id: runId }),
            signal: controller.signal,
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
            },
            { course: course.id, title: `Course ${course.id}`, user: "owner-bg", guest: false },
          );
          const body = await response.text();
          assert.ok(body.includes("event: done"), "stream must emit done before indexHistory resolves");
          const doneMatch = /event: done\ndata: (.+)\n/.exec(body);
          assert.ok(doneMatch, "done event payload must be present");
          const doneData = JSON.parse(doneMatch[1]) as { message?: { quizEligible?: boolean; status?: string } };
          assert.equal(doneData.message?.status, "complete");
          assert.equal(doneData.message?.quizEligible, true, "substantive cited answer must be quizEligible locally");
          assert.equal(state.completionCalls, 1, "substantive turn must invoke exactly 1 completion");
          assert.equal(state.classifierCalls, 0, "no post-stream classifier completion call");
          assert.equal(state.historyIndexWrites, 0, "stream closed before background indexHistory finished");
          // Abort the request signal after stream close; detached indexHistory signal must remain active.
          controller.abort();
          const deadline = Date.now() + 2_000;
          while (Date.now() < deadline && state.indexEmbeddingStarted < 1) {
            await new Promise((resolve) => realSetTimeout(resolve, 5));
          }
          assert.equal(state.indexEmbeddingStarted, 1, "indexHistory must start in waitUntil");
          assert.ok(state.lastIndexEmbeddingSignal, "indexHistory must pass an AbortSignal");
          assert.equal(
            state.lastIndexEmbeddingSignal?.aborted,
            false,
            "indexHistory signal must be detached from request.signal",
          );
          state.releaseIndexEmbedding?.();
          await drainBackground(backgroundTasks);
          assert.equal(state.historyIndexWrites, 2, "background indexHistory upserted user and assistant vectors via waitUntil");
          assert.ok(subrequestCount() <= SUBREQUEST_TARGET, `total subrequests ${subrequestCount()} <= ${SUBREQUEST_TARGET}`);
        }),
    );
  }

  // 18. Background indexHistory failure is silent and never fails the completed turn.
  {
    state.courses.length = 0;
    const [course] = await addCourses("bg-fail", 1);
    const owner = `tutor:${course.id}:account:owner-bg-fail`;
    const threadId = "thread-bg-fail";
    const runId = crypto.randomUUID();
    seedThread(owner, threadId);
    state.providerMode = "fast";
    resetCounters();
    state.failIndexEmbedding = true;
    const backgroundTasks: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => backgroundTasks.push(promise),
      () =>
        runWithSubrequestBudget(async () => {
          const request = new Request("https://example.test/api/chat/runs", {
            method: "POST",
            body: JSON.stringify({ id: runId }),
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
            },
            { course: course.id, title: `Course ${course.id}`, user: "owner-bg-fail", guest: false },
          );
          const body = await response.text();
          assert.ok(body.includes("event: done"));
          assert.ok(!body.includes("event: error"));
          await drainBackground(backgroundTasks);
          assert.equal(state.historyIndexWrites, 0, "failed embedding skips vector write silently");
          assert.equal(state.runs.get(runId)?.status, "complete");
        }),
    );
  }

  // 19. Background indexHistory is skipped cleanly when remainingSubrequests() < 4.
  {
    state.courses.length = 0;
    const [course] = await addCourses("bg-budget", 1);
    const owner = `tutor:${course.id}:account:owner-bg-budget`;
    const threadId = "thread-bg-budget";
    const runId = crypto.randomUUID();
    seedThread(owner, threadId);
    state.providerMode = "fast";
    resetCounters();
    const backgroundTasks: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => backgroundTasks.push(promise),
      () =>
        runWithSubrequestBudget(async () => {
          // Pre-consume budget so fewer than 4 subrequests remain after save("complete").
          // A single-course tutor turn uses ~8 subrequests before indexHistory in this fixture;
          // adding 37 puts post-save count at ~45 (remaining = 3 < 4).
          trackSubrequest(37);
          const request = new Request("https://example.test/api/chat/runs", {
            method: "POST",
            body: JSON.stringify({ id: runId }),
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
            },
            { course: course.id, title: `Course ${course.id}`, user: "owner-bg-budget", guest: false },
          );
          const body = await response.text();
          assert.ok(body.includes("event: done"));
          await drainBackground(backgroundTasks);
          assert.equal(state.historyIndexWrites, 0, "indexHistory must be skipped when remainingSubrequests < 4");
          assert.ok(subrequestCount() <= SUBREQUEST_TARGET, `budget stayed within target (${subrequestCount()})`);
        }),
    );
  }

  // 20. Client disconnect after streamCompletion returns finish === "stop" does not
  // persist the completed answer as "cancelled".
  {
    state.courses.length = 0;
    const [course] = await addCourses("disconnect-complete", 1);
    const owner = `tutor:${course.id}:account:owner-disc`;
    const threadId = "thread-disconnect-complete";
    const runId = crypto.randomUUID();
    seedThread(owner, threadId);
    state.providerMode = "deferredComplete";
    resetCounters();
    state.deferPending = true;
    const backgroundTasks: Promise<unknown>[] = [];
    const controller = new AbortController();
    const scaledSetTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledSetTimeout;
    try {
      await runWithWaitUntil(
        (promise) => backgroundTasks.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
            const request = new Request("https://example.test/api/chat/runs", {
              method: "POST",
              body: JSON.stringify({ id: runId }),
              signal: controller.signal,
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
              },
              { course: course.id, title: `Course ${course.id}`, user: "owner-disc", guest: false },
            );
            const bodyPromise = response.text().catch(() => "");
            const deadline = Date.now() + 2_000;
            while (Date.now() < deadline && state.deferredPendingStarted < 1) {
              await new Promise((resolve) => realSetTimeout(resolve, 5));
            }
            assert.ok(state.deferredPendingStarted >= 1);
            // Finish streamCompletion with finish === "stop", then immediately disconnect
            // while drainHeartbeat() is still waiting on the deferred pending save.
            state.finishProvider?.();
            await new Promise((resolve) => realSetTimeout(resolve, 40));
            controller.abort();
            await new Promise((resolve) => realSetTimeout(resolve, 20));
            state.releaseDeferredPending?.();
            await bodyPromise;
            await drainBackground(backgroundTasks);
            assert.equal(
              state.runs.get(runId)?.status,
              "complete",
              "disconnect after finish=stop must persist run as complete, not cancelled",
            );
            assert.equal(
              state.messages.get(state.runs.get(runId)!.assistantId)?.status,
              "complete",
              "disconnect after finish=stop must persist message as complete, not cancelled",
            );
          }),
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
      state.providerMode = "fast";
      state.deferPending = false;
    }
  }
  // 16. Citations emit before streaming deltas and persist filtered citations on cancel and interrupt.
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

    // 16a. Normal turn emits event: citations before event: delta.
    state.providerMode = "fast";
    resetCounters();
    const citeBackgroundTasks: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (promise) => citeBackgroundTasks.push(promise),
      () =>
        runWithSubrequestBudget(async () => {
          const runId = crypto.randomUUID();
          const request = new Request("https://example.test/api/chat/runs", { method: "POST" });
          const response = await startRun(request, owner, threadId, {
            id: runId,
            text: "Explain the unique evidence marker for cite-0 cite-1 cite-2",
            model: "deepseek",
            effort: "low",
          });
          const body = await response.text();
          await drainBackground(citeBackgroundTasks);
          const citationsAt = body.indexOf("event: citations");
          const deltaAt = body.indexOf("event: delta");
          assert.ok(citationsAt > 0, "citations event must be emitted");
          assert.ok(deltaAt > citationsAt, "citations event must be emitted before first delta");
          const savedMsg = state.messages.get(state.runs.get(runId)!.assistantId);
          const savedCitations = JSON.parse(savedMsg?.citations ?? "[]") as { id: string; href: string; excerpt?: string }[];
          assert.deepEqual(savedCitations.map((c) => c.id), ["S1"], "completed turn saves only referenced citations");
          assert.ok(savedCitations[0]?.href.startsWith("/api/finals/"), "saved citation preserves full href");
          assert.ok((savedCitations[0]?.excerpt?.length ?? 0) > 0, "saved citation preserves verbatim excerpt");
        }),
    );

    // 16b. Explicitly cancelled turn persists normalized partial text and referenced citations.
    state.providerMode = "slowCited";
    resetCounters();
    const citeCancelBackground: Promise<unknown>[] = [];
    const scaledCiteTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]) => {
      if (typeof timeout === "number" && timeout >= 4_000) {
        return realSetTimeout(handler as (...values: unknown[]) => void, 20, ...args);
      }
      return realSetTimeout(handler as (...values: unknown[]) => void, timeout, ...args);
    }) as unknown as typeof setTimeout;
    globalThis.setTimeout = scaledCiteTimeout;
    try {
      await runWithWaitUntil(
        (promise) => citeCancelBackground.push(promise),
        () =>
          runWithSubrequestBudget(async () => {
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
            assert.ok(seen.includes("event: citations"), "citations arrived before cancel");
            assert.ok(seen.indexOf("event: citations") < seen.indexOf("event: delta"), "citations arrived before delta");
            abortController.abort();
            await reader.cancel().catch(() => {});
            await cancelRun(owner, threadId, runId);
            await drainBackground(citeCancelBackground);
            const assistantId = state.runs.get(runId)!.assistantId;
            const cancelledMsg = state.messages.get(assistantId);
            assert.equal(cancelledMsg?.status, "cancelled", "explicitly cancelled turn persists cancelled status");
            assert.ok(cancelledMsg?.text.includes("[S1][S2]"), "grouped markers normalized before cancelled save");
            const cancelledCitations = JSON.parse(cancelledMsg?.citations ?? "[]") as { id: string; href: string; excerpt?: string }[];
            assert.deepEqual(
              cancelledCitations.map((c) => c.id),
              ["S1", "S2"],
              "cancelled turn persists only referenced citations (excluding unreferenced S3)",
            );
            assert.ok(cancelledCitations.every((c) => c.href.startsWith("/api/finals/") && (c.excerpt?.length ?? 0) > 0));
          }),
      );
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    // 16c. Interrupted turn persists normalized partial text and referenced citations.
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

    // 13b. Cold turn study_batch call-count budget + immediate SSE close + local quiz_eligible + background indexHistory.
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

    let releaseIndexHistory!: () => void;
    let indexHistoryStarted = false;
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
            // Stream MUST close before background indexHistory finishes!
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
      assert.equal(state.classifierCalls, 0, "local heuristic quiz eligibility must not issue a classifier LLM call");

      // Verify exact done payload fields match messageView shape.
      assert.ok(doneMessage, "done message must exist");
      assert.equal(doneMessage.role, "assistant");
      assert.equal(doneMessage.status, "complete");
      assert.equal(doneMessage.quizEligible, true);
      assert.ok(typeof doneMessage.id === "string" && doneMessage.id.length > 0);
      assert.ok(typeof doneMessage.parentId === "string" && doneMessage.parentId.length > 0);
      assert.ok(typeof doneMessage.text === "string" && doneMessage.text.length > 0);
      assert.ok(Array.isArray(doneMessage.citations));
      assert.equal(doneMessage.quiz, undefined);

      const savedAssistant = state.messages.get(String(doneMessage.id));
      assert.equal(savedAssistant?.quizEligible, 1, "complete turn persists local heuristic quiz_eligible=1 immediately");

      // Release background indexHistory task and verify it completes in waitUntil.
      const waitDeadline = Date.now() + 1_000;
      while (Date.now() < waitDeadline && !indexHistoryStarted) {
        await new Promise((resolve) => realSetTimeout(resolve, 5));
      }
      assert.equal(indexHistoryStarted, true, "background indexHistory must start");
      releaseIndexHistory();
      await drainBackground(waitUntilPromises);
      assert.equal(indexHistoryFinished, true);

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
              rationaleAligned: true,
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

      // 14. Provider fetchWithRetry: never retries 5xx, gates 429 & pre-connect retries on remainingSubrequests().
      {
        const retrySignal = new AbortController().signal;
        for (const status of [500, 502, 503, 504]) {
          let attempts = 0;
          globalThis.fetch = (async () => {
            attempts++;
            return new Response(JSON.stringify({ error: "upstream" }), {
              status,
              headers: { "Content-Type": "application/json" },
            });
          }) as typeof fetch;
          await runWithSubrequestBudget(async () => {
            await assert.rejects(
              () =>
                streamCompletion({
                  key: "fixture-key",
                  alias: "DeepSeek V4 Flash 1017",
                  effort: "low",
                  signal: retrySignal,
                  messages: [{ role: "user", content: "hi" }],
                }),
              (error: unknown) =>
                error instanceof ProviderError && error.status === status,
              `HTTP ${status} must fail with ProviderError`,
            );
            assert.equal(attempts, 1, `HTTP ${status} must never be retried`);
            assert.equal(subrequestCount(), 1);
          });
        }

        // 14b. HTTP 429 retries when budget allows, and stops when remainingSubrequests(reserve) reaches 0.
        {
          let attempts = 0;
          globalThis.fetch = (async () => {
            attempts++;
            if (attempts === 1) {
              return new Response("rate limited", {
                status: 429,
                headers: { "Retry-After": "0" },
              });
            }
            return new Response(sse([{ content: "Recovered", finish: "stop" }]), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }) as typeof fetch;
          await runWithSubrequestBudget(async () => {
            const text = await collectCompletion({
              key: "fixture-key",
              alias: "DeepSeek V4 Flash 1017",
              effort: "low",
              signal: retrySignal,
              messages: [{ role: "user", content: "hi" }],
            });
            assert.equal(text, "Recovered");
            assert.equal(attempts, 2, "429 should retry once when subrequest budget allows");
          });

          // Exhaust budget so only 1 retry fits above POST_STREAM_RESERVE (48 - 5 = 43).
          attempts = 0;
          globalThis.fetch = (async () => {
            attempts++;
            return new Response("rate limited", {
              status: 429,
              headers: { "Retry-After": "0" },
            });
          }) as typeof fetch;
          await runWithSubrequestBudget(async () => {
            // Start at 41: initial attempt -> 42 (remaining(5) = 1 > 0 -> retry), retry -> 43 (remaining(5) = 0 -> stop).
            trackSubrequest(SUBREQUEST_TARGET - POST_STREAM_RESERVE - 2);
            await assert.rejects(
              () =>
                streamCompletion({
                  key: "fixture-key",
                  alias: "DeepSeek V4 Flash 1017",
                  effort: "low",
                  signal: retrySignal,
                  messages: [{ role: "user", content: "hi" }],
                }),
              (error: unknown) =>
                error instanceof ProviderError && error.status === 429,
            );
            assert.equal(attempts, 2, "429 retries must stop when remainingSubrequests(POST_STREAM_RESERVE) reaches 0");
            assert.equal(remainingSubrequests(POST_STREAM_RESERVE), 0);
            assert.ok(subrequestCount() <= SUBREQUEST_TARGET - POST_STREAM_RESERVE);
          });
        }

        // 14c. Pre-connect transport errors retry within budget; post-dispatch errors never retry.
        {
          let attempts = 0;
          globalThis.fetch = (async () => {
            attempts++;
            const err = Object.assign(new TypeError("fetch failed"), {
              cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
            });
            throw err;
          }) as typeof fetch;
          await runWithSubrequestBudget(async () => {
            // Only enough budget for 1 attempt (0 retries above POST_STREAM_RESERVE).
            trackSubrequest(SUBREQUEST_TARGET - POST_STREAM_RESERVE - 1);
            await assert.rejects(
              () =>
                streamCompletion({
                  key: "fixture-key",
                  alias: "DeepSeek V4 Flash 1017",
                  effort: "low",
                  signal: retrySignal,
                  messages: [{ role: "user", content: "hi" }],
                }),
            );
            assert.equal(attempts, 1, "pre-connect retry must stop when budget is exhausted");
          });

          attempts = 0;
          globalThis.fetch = (async () => {
            attempts++;
            throw new Error("socket closed after request sent");
          }) as typeof fetch;
          await runWithSubrequestBudget(async () => {
            await assert.rejects(
              () =>
                streamCompletion({
                  key: "fixture-key",
                  alias: "DeepSeek V4 Flash 1017",
                  effort: "low",
                  signal: retrySignal,
                  messages: [{ role: "user", content: "hi" }],
                }),
            );
            assert.equal(attempts, 1, "post-dispatch transport error must never be retried");
          });
        }
      }

      // 14d. Embedding retries preserve POST_STREAM_RESERVE and stop at the reserve boundary.
      {
        let attempts = 0;
        globalThis.fetch = (async () => {
          attempts++;
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0" },
          });
        }) as typeof fetch;
        await runWithSubrequestBudget(async () => {
          trackSubrequest(SUBREQUEST_TARGET - POST_STREAM_RESERVE - 1);
          await assert.rejects(() =>
            embedContent(
              "fixture-key",
              "Qwen3.8 VL Embedding 8B",
              ["query"],
              new AbortController().signal,
            ),
          );
          assert.equal(attempts, 1, "embedding retries must stop when remainingSubrequests(POST_STREAM_RESERVE) reaches 0");
          assert.equal(remainingSubrequests(POST_STREAM_RESERVE), 0);
          assert.ok(
            subrequestCount() <= SUBREQUEST_TARGET - POST_STREAM_RESERVE,
            `embedding retries must preserve POST_STREAM_RESERVE (count=${subrequestCount()})`,
          );
        });
        globalThis.fetch = baseFetch;
      }

      // 15. Media preprocessing guards halt before exhausting MAIN_TURN_RESERVE across attachments and fallback models.
      {
        const mediaThreadId = "thread-media-budget";
        seedThread(owner, mediaThreadId);
        const savedAttachments = state.attachments.slice();
        const savedR2Gets = state.r2Gets.slice();
        try {
          const smallBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4]);
          const mediaFiles: AttachmentState[] = [
            {
              id: "att-img-1",
              thread_id: mediaThreadId,
              user_id: owner,
              name: "slide-1.png",
              mime_type: "image/png",
              object_key: "media/slide-1.png",
              size: smallBytes.byteLength,
              status: "ready",
            },
            {
              id: "att-img-2",
              thread_id: mediaThreadId,
              user_id: owner,
              name: "slide-2.png",
              mime_type: "image/png",
              object_key: "media/slide-2.png",
              size: smallBytes.byteLength,
              status: "ready",
            },
          ];
          state.bucket.set("media/slide-1.png", {
            size: smallBytes.byteLength,
            async bytes() { return smallBytes; },
          });
          state.bucket.set("media/slide-2.png", {
            size: smallBytes.byteLength,
            async bytes() { return smallBytes; },
          });
          state.attachments = mediaFiles;

          let preprocessorCalls = 0;
          globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
            const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (urlString.includes("/chat/completions")) {
              preprocessorCalls++;
              return new Response(JSON.stringify({ error: "busy" }), {
                status: 503,
                headers: { "Content-Type": "application/json" },
              });
            }
            return baseFetch(input, init);
          }) as typeof fetch;

          const textOnlyModel = {
            key: "glm",
            alias: "GLM 5.3",
            label: "GLM 5.3",
            context: 1_048_576,
            efforts: ["low", "high", "max"],
            defaultEffort: "max",
            media: [],
            status: "verified",
            includeUsage: true,
          };
          const fallbackModels = [
            textOnlyModel,
            { ...textOnlyModel, key: "qwen-flash", alias: "Qwen3.8 Flash Next", label: "Qwen3.8 Flash Next", media: ["image", "video"] },
            { ...textOnlyModel, key: "qwen-small", alias: "Qwen3.8-27B (small)", label: "Qwen3.8 27B", media: ["image", "video"] },
            { ...textOnlyModel, key: "minimax", alias: "Minimax M3.1", label: "MiniMax M3.1 Flash", media: ["image", "video"] },
            { ...textOnlyModel, key: "deepseek", alias: "DeepSeek V4 Flash 1017", label: "DeepSeek V4.1 Flash 1017", media: ["image"] },
          ];

          // Pre-consume budget so only 3 subrequests remain above MAIN_TURN_RESERVE:
          // Attachment 1 uses 1 R2 get + at most 2 fallback attempts (stopping before 3rd & 4th fallbacks and never starting attachment 2).
          state.r2Gets = [];
          await runWithSubrequestBudget(async () => {
            trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 3);
            await assert.rejects(
              () =>
                retrieveContext({
                  owner,
                  thread: mediaThreadId,
                  query: "What is on these slides?",
                  history: [],
                  attachments: ["att-img-1", "att-img-2"],
                  preloadedAttachments: mediaFiles,
                  sourceIds: [],
                  evidenceOnly: true,
                  credential: "fixture-key",
                  embedding: undefined,
                  model: textOnlyModel,
                  models: fallbackModels,
                  signal: new AbortController().signal,
                  onStatus() {},
                }),
              (error: unknown) =>
                Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 503),
              "explicitly selected media with exhausted fallback budget must return 503",
            );
            assert.ok(
              subrequestCount() <= SUBREQUEST_TARGET - MAIN_TURN_RESERVE,
              `media preprocessing must preserve MAIN_TURN_RESERVE (count=${subrequestCount()})`,
            );
            assert.equal(state.r2Gets.length, 1, "second attachment must not be fetched once reserve is hit");
            assert.ok(preprocessorCalls <= 2, `fallback loop must halt early on low budget (calls=${preprocessorCalls})`);
          });
        } finally {
          state.attachments = savedAttachments;
          state.r2Gets = savedR2Gets;
          globalThis.fetch = baseFetch;
        }
      }

      // 16. fitContext stops compacting when subrequest budget is low and preserves prior checkpoints.
      {
        const compactThreadId = "thread-compact-budget";
        seedThread(owner, compactThreadId);
        state.savedCheckpoints = [];
        let compactionCalls = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (urlString.includes("/chat/completions")) {
            compactionCalls++;
            const summaryJson = JSON.stringify({
              facts: [`Compacted batch ${compactionCalls}`],
              decisions: [],
              openQuestions: [],
              studyState: [],
              activeSkills: [],
              sourceReferences: [],
            });
            return new Response(sse([{ content: summaryJson, finish: "stop" }]), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return baseFetch(input, init);
        }) as typeof fetch;

        // Build history large enough to require 2+ compaction cycles (~130k tokens per chunk, threshold ~200k).
        const bigText = "pharmacology mechanism ".repeat(20_000); // ~460KB -> ~131k tokens per turn
        const longHistory = Array.from({ length: 10 }, (_, index) => ({
          id: `turn-${index}`,
          parentId: index === 0 ? null : `turn-${index - 1}`,
          role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
          text: bigText,
          status: "complete",
        }));
        const compactModel = {
          key: "deepseek",
          alias: "DeepSeek V4 Flash 1017",
          label: "DeepSeek V4.1 Flash 1017",
          context: 200_000,
          efforts: ["low", "high"],
          defaultEffort: "low",
          media: ["image"],
          status: "verified",
          includeUsage: true,
        };

        // Allow exactly 1 compaction cycle (2 subrequests: 1 collectCompletion + 1 saveCheckpoint) above MAIN_TURN_RESERVE.
        await runWithSubrequestBudget(async () => {
          trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 2);
          await assert.rejects(
            () =>
              fitContext({
                owner,
                thread: compactThreadId,
                history: longHistory,
                preloadedCheckpoints: [],
                system: "System prompt",
                credential: "fixture-key",
                model: compactModel,
                mediaBytes: 0,
                signal: new AbortController().signal,
                onStatus() {},
              }),
            (error: unknown) =>
              Boolean(
                error &&
                  typeof error === "object" &&
                  "status" in error &&
                  (error as { status?: number }).status === 503,
              ),
            "fitContext must pause with 503 when remaining subrequests cannot cover another compaction cycle + main reply",
          );
          assert.equal(compactionCalls, 1, "exactly one compaction cycle should run before budget guard stops");
          assert.equal(state.savedCheckpoints.length, 1, "completed checkpoint from cycle 1 must be preserved");
          assert.equal(
            subrequestCount(),
            SUBREQUEST_TARGET - MAIN_TURN_RESERVE,
            "compaction must preserve MAIN_TURN_RESERVE",
          );
        });

        // Resuming with the saved checkpoint must advance from the saved checkpoint rather than restarting from turn-0.
        const firstCheckpointMsgId = state.savedCheckpoints[0].messageId;
        await runWithSubrequestBudget(async () => {
          trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 2);
          await assert.rejects(
            () =>
              fitContext({
                owner,
                thread: compactThreadId,
                history: longHistory,
                preloadedCheckpoints: state.savedCheckpoints.slice(),
                system: "System prompt",
                credential: "fixture-key",
                model: compactModel,
                mediaBytes: 0,
                signal: new AbortController().signal,
                onStatus() {},
              }),
            (error: unknown) =>
              Boolean(error && typeof error === "object" && "status" in error && (error as { status?: number }).status === 503),
          );
          assert.equal(state.savedCheckpoints.length, 2, "resumed compaction should save the next checkpoint");
          assert.notEqual(
            state.savedCheckpoints[1].messageId,
            firstCheckpointMsgId,
            "resumed compaction must progress past the prior checkpoint",
          );
        });
        globalThis.fetch = baseFetch;
      }

      // 17. Low-budget quiz turn fails resumable before generating or persisting an unverified quiz.
      {
        const lowBudgetQuizThread = "thread-quiz-low-budget";
        seedThread(owner, lowBudgetQuizThread);
        resetCounters();
        const quizPayload = JSON.stringify({
          title: "Low Budget Quiz",
          questions: [
            {
              prompt: "Which organ is primarily responsible for first-pass metabolism of oral drugs?",
              choices: ["Liver", "Kidney", "Lung", "Spleen"],
              answer: 0,
              rationale: "Oral drugs enter the portal circulation and pass through the liver before systemic distribution.",
            },
          ],
        });
        let quizGenCalls = 0;
        let verifyQuizCalls = 0;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const bodyText = typeof init?.body === "string" ? init.body : "";
          if (urlString.includes("/chat/completions")) {
            const body = JSON.parse(bodyText || "{}") as { messages?: { content?: unknown }[] };
            const combined = JSON.stringify(body.messages ?? []);
            if (combined.includes("Independently solve each question")) {
              verifyQuizCalls++;
            } else {
              quizGenCalls++;
            }
            return new Response(sse([{ content: quizPayload, finish: "stop" }]), {
              status: 200,
              headers: { "Content-Type": "text/event-stream" },
            });
          }
          return baseFetch(input, init);
        }) as typeof fetch;

        const quizWaitUntil: Promise<unknown>[] = [];
        let lowBudgetBody = "";
        let finalBudgetCount = 0;
        await runWithWaitUntil(
          (promise) => {
            quizWaitUntil.push(promise);
          },
          async () => {
            await runWithSubrequestBudget(async () => {
              // Pre-consume subrequests so setup + retrieval leaves too little budget
              // for quiz generation + verification + saveQuiz + POST_STREAM_RESERVE.
              trackSubrequest(SUBREQUEST_TARGET - 14);
              const response = await startRun(
                new Request("https://example.test/api/chat/runs", { method: "POST" }),
                owner,
                lowBudgetQuizThread,
                {
                  id: crypto.randomUUID(),
                  text: "Quiz me on the unique evidence marker",
                  quiz: true,
                  model: "deepseek",
                  effort: "low",
                },
                { course: course.id, title: `Course ${course.id}`, user: "owner-budget", guest: false },
              );
              lowBudgetBody = await response.text();
              finalBudgetCount = subrequestCount();
            });
          },
        );
        await Promise.allSettled(quizWaitUntil);
        assert.match(lowBudgetBody, /event: error\ndata: /, "low-budget quiz turn must emit an error event");
        assert.match(lowBudgetBody, /low on request budget/, "low-budget quiz turn returns a resumable budget error");
        assert.equal(quizGenCalls, 0, "quiz generation must not run without reserved verification + save budget");
        assert.equal(verifyQuizCalls, 0, "verifyQuiz must not run partially without reserved budget");
        const quizInsertBatches = state.batchLog.filter((stmts) =>
          stmts.some((sql) => sql.trim().startsWith("INSERT INTO chat_quizzes")),
        );
        assert.equal(quizInsertBatches.length, 0, "low-budget quiz turn must never persist an unverified quiz");
        assert.ok(finalBudgetCount <= SUBREQUEST_TARGET, `low-budget quiz turn must stay within SUBREQUEST_TARGET (got ${finalBudgetCount})`);
        globalThis.fetch = baseFetch;
      }

      // 18. Native media cap (4 MiB) and streamed chunked JSON serialization without duplicate multi-MB string copies.
      {
        assert.equal(NATIVE_MEDIA_BUDGET, 4 * 1024 * 1024, "combined native media cap must be reduced to 4 MiB");

        // 18a. Base64 chunk encoder matches Buffer.toString('base64') across all length mod 3 cases.
        for (const len of [0, 1, 2, 3, 4, 5, 24_575, 24_576, 24_577, 50_000]) {
          const sample = new Uint8Array(len);
          for (let i = 0; i < len; i++) sample[i] = (i * 31 + 7) & 0xff;
          const encoded = new TextDecoder().decode(encodeBase64Chunk(sample));
          assert.equal(encoded, Buffer.from(sample).toString("base64"), `base64 mismatch for len=${len}`);
        }

        // 18b. Streamed JSON body emits bounded chunks (<= 64 KiB each) for a 3 MiB binary media attachment.
        const mediaPayloadBytes = new Uint8Array(3 * 1024 * 1024 + 1);
        for (let i = 0; i < mediaPayloadBytes.length; i++) mediaPayloadBytes[i] = i & 0xff;
        const built = createJsonBody({
          model: "Qwen3.8 Flash Next",
          stream: true,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "Describe this lecture slide." },
                { type: "image_url", image_url: { media: { mime: "image/png", bytes: mediaPayloadBytes } } },
              ],
            },
          ],
        });
        assert.equal(built.duplex, "half", "streamed media body must set duplex: 'half'");
        assert.ok(built.body instanceof ReadableStream, "media payload must serialize as a ReadableStream");
        const reader = (built.body as ReadableStream<Uint8Array>).getReader();
        const streamedChunks: Uint8Array[] = [];
        let maxChunkBytes = 0;
        let totalStreamedBytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          maxChunkBytes = Math.max(maxChunkBytes, value.byteLength);
          totalStreamedBytes += value.byteLength;
          streamedChunks.push(value);
        }
        assert.ok(streamedChunks.length > 100, `expected chunked streaming for 3 MiB media (chunks=${streamedChunks.length})`);
        assert.ok(maxChunkBytes <= 65_536, `no single streamed chunk may exceed 64 KiB (max=${maxChunkBytes})`);
        const assembled = Buffer.concat(streamedChunks).toString("utf8");
        assert.equal(Buffer.byteLength(assembled), totalStreamedBytes);
        const parsedStreamed = JSON.parse(assembled) as {
          model: string;
          messages: { content: ({ type: string; image_url?: { url: string } })[] }[];
        };
        assert.equal(parsedStreamed.model, "Qwen3.8 Flash Next");
        assert.equal(
          parsedStreamed.messages[0].content[1].image_url?.url,
          "data:image/png;base64," + Buffer.from(mediaPayloadBytes).toString("base64"),
          "streamed JSON must reconstruct exact RFC 4648 data URL",
        );

        // 18c. Combined native media cap rejects attachments exceeding 4 MiB without fetching from R2.
        const capThreadId = "thread-media-cap";
        seedThread(owner, capThreadId);
        const savedAttachments = state.attachments.slice();
        const savedR2Gets = state.r2Gets.slice();
        try {
          const twoAndHalfMiB = 2.5 * 1024 * 1024;
          const capFiles: AttachmentState[] = [
            {
              id: "att-cap-1",
              thread_id: capThreadId,
              user_id: owner,
              name: "big-1.png",
              mime_type: "image/png",
              object_key: "media/big-1.png",
              size: twoAndHalfMiB,
              status: "ready",
            },
            {
              id: "att-cap-2",
              thread_id: capThreadId,
              user_id: owner,
              name: "big-2.png",
              mime_type: "image/png",
              object_key: "media/big-2.png",
              size: twoAndHalfMiB,
              status: "ready",
            },
          ];
          state.bucket.set("media/big-1.png", {
            size: twoAndHalfMiB,
            async bytes() { return new Uint8Array(twoAndHalfMiB); },
          });
          state.bucket.set("media/big-2.png", {
            size: twoAndHalfMiB,
            async bytes() { return new Uint8Array(twoAndHalfMiB); },
          });
          state.attachments = capFiles;
          state.r2Gets = [];
          const multimodalModel = {
            key: "qwen-flash",
            alias: "Qwen3.8 Flash Next",
            label: "Qwen3.8 Flash Next",
            context: 1_000_000,
            efforts: ["low", "medium"],
            defaultEffort: "low",
            media: ["image", "video"],
            status: "verified",
            includeUsage: true,
          };
          await runWithSubrequestBudget(async () => {
            await assert.rejects(
              () =>
                retrieveContext({
                  owner,
                  thread: capThreadId,
                  query: "Compare both images",
                  history: [],
                  attachments: ["att-cap-1", "att-cap-2"],
                  preloadedAttachments: capFiles,
                  sourceIds: [],
                  evidenceOnly: true,
                  credential: "fixture-key",
                  embedding: undefined,
                  model: multimodalModel,
                  models: [multimodalModel],
                  signal: new AbortController().signal,
                  onStatus() {},
                }),
              (error: unknown) =>
                Boolean(
                  error &&
                    typeof error === "object" &&
                    "status" in error &&
                    (error as { status?: number }).status === 413,
                ),
              "combined media > 4 MiB must be rejected with HTTP 413",
            );
            assert.equal(state.r2Gets.length, 1, "second attachment exceeding 4 MiB combined cap must not be fetched from R2");
          });

          // 18d. Native media evidence receives explicit nativeMedia metadata and post-ranking [S#] labels in mediaParts.
          const labelFile: AttachmentState = {
            id: "att-slide-1",
            thread_id: capThreadId,
            user_id: owner,
            name: "pharmacology-slide.png",
            mime_type: "image/png",
            object_key: "media/pharmacology-slide.png",
            size: 128,
            status: "ready",
          };
          state.bucket.set("media/pharmacology-slide.png", {
            size: 128,
            async bytes() { return new Uint8Array(128); },
          });
          state.attachments = [labelFile];
          state.r2Gets = [];
          await runWithSubrequestBudget(async () => {
            const ctx = await retrieveContext({
              owner,
              thread: capThreadId,
              query: "Quiz me on this pharmacology slide",
              history: [],
              attachments: ["att-slide-1"],
              preloadedAttachments: [labelFile],
              sourceIds: [],
              evidenceOnly: true,
              credential: "fixture-key",
              embedding: undefined,
              model: multimodalModel,
              models: [multimodalModel],
              signal: new AbortController().signal,
              onStatus() {},
            });
            const ev = ctx.evidence as { id: string; label: string; nativeMedia?: string }[];
            const parts = ctx.mediaParts as { type: string; text?: string }[];
            assert.equal(ev.length, 1);
            assert.equal(ev[0]?.id, "S1");
            assert.equal(ev[0]?.nativeMedia, "image");
            assert.equal(parts.length, 2);
            assert.equal(parts[0]?.type, "text");
            assert.equal(parts[0]?.text, "Attached source [S1]: pharmacology-slide.png");
            assert.equal(parts[1]?.type, "image_url");
          });
        } finally {
          state.attachments = savedAttachments;
          state.r2Gets = savedR2Gets;
        }
      }

      // 19. Default Study Chat embedding alias aligns with corpus index model while keeping strict mismatch guard.
      {
        const savedChatEmbeddingModel = state.env.FINALS_CHAT_EMBEDDING_MODEL;
        const savedChatEmbeddingFallback = state.env.FINALS_CHAT_EMBEDDING_FALLBACK;
        const savedCorpusEmbeddingModel = state.env.FINALS_EMBEDDING_MODEL;
        const realWarn = console.warn;
        const warnings: unknown[][] = [];
        console.warn = (...args: unknown[]) => {
          warnings.push(args);
        };
        try {
          delete state.env.FINALS_CHAT_EMBEDDING_MODEL;
          delete state.env.FINALS_CHAT_EMBEDDING_FALLBACK;

          const resolved = embeddingAliases();
          assert.deepEqual(
            resolved,
            [String(savedCorpusEmbeddingModel)],
            "unset FINALS_CHAT_EMBEDDING_MODEL must resolve to FINALS_EMBEDDING_MODEL",
          );
          assert.equal(resolved[0], DEFAULT_EMBEDDING_MODEL);

          const sampleValues = Array.from({ length: 512 }, (_, idx) => (idx + 1) / 512);
          const alignedVector = workspaceQueryVector({
            alias: resolved[0],
            values: sampleValues,
          });
          assert.ok(alignedVector && alignedVector.length === 512, "aligned Study Chat alias must produce a non-empty 512-dim workspace query vector");
          assert.equal(warnings.length, 0, "aligned alias must not emit a mismatch warning");

          // Explicit mismatched alias still returns undefined and logs a structured warning without query text.
          const mismatchedVector = workspaceQueryVector({
            alias: "Qwen3.8 VL Embedding 8B",
            values: sampleValues,
          });
          assert.equal(mismatchedVector, undefined, "mismatched embedding alias must return undefined");
          assert.equal(warnings.length, 1, "mismatched embedding alias must emit a structured warning");
          const mismatchLog = JSON.parse(String(warnings[0][0])) as Record<string, unknown>;
          assert.equal(mismatchLog.event, "finals_workspace_embedding_alias_mismatch");
          assert.equal(mismatchLog.chatAlias, "Qwen3.8 VL Embedding 8B");
          assert.equal(mismatchLog.corpusModel, DEFAULT_EMBEDDING_MODEL);

          // Undefined embedding returns undefined without logging a mismatch warning.
          assert.equal(workspaceQueryVector(undefined), undefined);
          assert.equal(warnings.length, 1);

          // Explicit override preserves the operator override as primary with corpus model fallback.
          state.env.FINALS_CHAT_EMBEDDING_MODEL = "Custom Chat Embedding";
          assert.deepEqual(embeddingAliases(), [
            "Custom Chat Embedding",
            String(savedCorpusEmbeddingModel),
          ]);

          // When both chat and corpus env vars are unset, fall back to DEFAULT_EMBEDDING_MODEL.
          delete state.env.FINALS_CHAT_EMBEDDING_MODEL;
          delete state.env.FINALS_EMBEDDING_MODEL;
          assert.deepEqual(embeddingAliases(), [DEFAULT_EMBEDDING_MODEL]);
        } finally {
          console.warn = realWarn;
          state.env.FINALS_CHAT_EMBEDDING_MODEL = savedChatEmbeddingModel;
          state.env.FINALS_CHAT_EMBEDDING_FALLBACK = savedChatEmbeddingFallback;
          state.env.FINALS_EMBEDDING_MODEL = savedCorpusEmbeddingModel;
        }
      }
    } finally {
      globalThis.fetch = baseFetch;
    }
  }

  // 26. Widen history CTE pages: 3,000-message branch loads in <= 6 total pages (1 bundled + 5 follow-up) in chronological order.
  {
    const owner = "owner-long-branch";
    const threadId = "thread-3000-msgs";
    let prevId: string | null = null;
    for (let i = 0; i < 2999; i++) {
      const id = `msg-3000-${i}`;
      state.messages.set(id, {
        id,
        threadId,
        parentId: prevId,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `turn-${i}`,
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      prevId = id;
    }
    state.threads.set(threadId, {
      id: threadId,
      owner,
      title: "Long branch",
      headId: prevId,
      updatedAt: Date.now(),
      revision: 1,
      activeRunId: null,
      skillJson: "[]",
    });
    resetCounters();
    state.branchQueries = 0;
    state.failBranchQueryAt = null;
    assert.equal(BRANCH_HISTORY_PAGE_SIZE, 512, "branch history CTE page size must be 512 rows");
    let usedSubrequests = 0;
    let started: { replay: false; history: { id: string; text: string }[] } | undefined;
    await runWithSubrequestBudget(async () => {
      started = (await beginRun(owner, threadId, {
        id: "run-3000-msgs",
        text: "turn-2999",
        model: "deepseek",
        effort: "low",
      })) as { replay: false; history: { id: string; text: string }[] };
      usedSubrequests = subrequestCount();
    });
    assert.ok(started && !started.replay, "3,000-message beginRun must start cleanly");
    assert.equal(started.history.length, 3000, "beginRun must load all 3,000 messages when budget allows");
    assert.equal(started.history[0]?.id, "msg-3000-0", "oldest turn must be first in chronological order");
    assert.equal(started.history[2998]?.id, "msg-3000-2998", "second-newest turn must precede new user message");
    assert.equal(started.history[2999]?.text, "turn-2999", "new user turn must be last in chronological order");
    assert.equal(state.branchQueries, 6, "3,000 messages must require at most 6 total history pages (1 bundled + 5 follow-up)");
    assert.ok(
      usedSubrequests < SUBREQUEST_TARGET,
      `3,000-message beginRun must stay well within SUBREQUEST_TARGET (used=${usedSubrequests})`,
    );
  }

  // 27. beginRun pagination budget guard stops cleanly before breaching HISTORY_PAGINATION_RESERVE and keeps most recent turns in chronological order.
  {
    const owner = "owner-budget-branch";
    const threadId = "thread-budget-branch";
    let prevId: string | null = null;
    for (let i = 0; i < 2999; i++) {
      const id = `msg-bguard-${i}`;
      state.messages.set(id, {
        id,
        threadId,
        parentId: prevId,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `bg-turn-${i}`,
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      prevId = id;
    }
    state.threads.set(threadId, {
      id: threadId,
      owner,
      title: "Budget guarded branch",
      headId: prevId,
      updatedAt: Date.now(),
      revision: 1,
      activeRunId: null,
      skillJson: "[]",
    });
    resetCounters();
    state.branchQueries = 0;
    state.failBranchQueryAt = null;
    let remainingAfter = -1;
    let started: { replay: false; history: { id: string; text: string }[] } | undefined;
    await runWithSubrequestBudget(async () => {
      // Leave room for beginRun's 2 initial batches (read + write) plus exactly 2 follow-up pagination queries above HISTORY_PAGINATION_RESERVE.
      trackSubrequest(SUBREQUEST_TARGET - HISTORY_PAGINATION_RESERVE - 4);
      started = (await beginRun(owner, threadId, {
        id: "run-budget-branch",
        text: "bg-turn-2999",
        model: "deepseek",
        effort: "low",
      })) as { replay: false; history: { id: string; text: string }[] };
      remainingAfter = remainingSubrequests(HISTORY_PAGINATION_RESERVE);
    });
    assert.ok(started && !started.replay, "budget-guarded beginRun must start cleanly");
    assert.equal(state.branchQueries, 3, "beginRun must load 1 bundled page + at most 2 follow-up pages");
    assert.equal(
      started.history.length,
      BRANCH_HISTORY_PAGE_SIZE * 3,
      "beginRun must return the 3 most recent loaded pages (1,536 turns)",
    );
    assert.equal(
      started.history[0]?.id,
      `msg-bguard-${3000 - BRANCH_HISTORY_PAGE_SIZE * 3}`,
      "oldest retained turn must be first in chronological order",
    );
    assert.equal(
      started.history.at(-1)?.text,
      "bg-turn-2999",
      "newest user turn must be last in chronological order",
    );
    assert.equal(remainingAfter, 0, "pagination must stop at HISTORY_PAGINATION_RESERVE without breaching it");
    assert.equal(
      POST_STREAM_RESERVE,
      5,
      "POST_STREAM_RESERVE must remain 5",
    );
    assert.equal(
      MAIN_TURN_RESERVE,
      6,
      "MAIN_TURN_RESERVE must remain 6",
    );
  }

  // 28. Error thrown during beginRun pagination clears active_run_id, marks run/assistant interrupted, and allows immediate retry without HTTP 409.
  {
    const owner = "owner-fail-branch";
    const threadId = "thread-fail-branch";
    let prevId: string | null = null;
    for (let i = 0; i < 600; i++) {
      const id = `msg-fail-${i}`;
      state.messages.set(id, {
        id,
        threadId,
        parentId: prevId,
        role: i % 2 === 0 ? "user" : "assistant",
        text: `fail-turn-${i}`,
        status: "complete",
        citations: "[]",
        usage: null,
        quizEligible: 0,
        payload: "{}",
      });
      prevId = id;
    }
    state.threads.set(threadId, {
      id: threadId,
      owner,
      title: "Failing branch",
      headId: prevId,
      updatedAt: Date.now(),
      revision: 1,
      activeRunId: null,
      skillJson: "[]",
    });
    resetCounters();
    state.branchQueries = 0;
    state.failBranchQueryAt = 2; // fail on first follow-up pagination query
    const firstRunId = "run-fail-branch-1";
    await assert.rejects(
      () =>
        runWithSubrequestBudget(() =>
          beginRun(owner, threadId, {
            id: firstRunId,
            text: "first attempt",
            model: "deepseek",
            effort: "low",
          }),
        ),
      /Injected branch pagination failure/,
      "beginRun must rethrow pagination error",
    );
    const threadAfterFailure = state.threads.get(threadId)!;
    assert.equal(
      threadAfterFailure.activeRunId,
      null,
      "failed beginRun pagination must immediately clear chat_threads.active_run_id",
    );
    const failedRun = state.runs.get(firstRunId);
    assert.equal(failedRun?.status, "interrupted", "failed beginRun pagination must mark chat_runs row interrupted");
    const failedAssistant = failedRun ? state.messages.get(failedRun.assistantId) : undefined;
    assert.equal(
      failedAssistant?.status,
      "interrupted",
      "failed beginRun pagination must mark pending assistant message interrupted",
    );

    // Immediate retry must succeed cleanly without HTTP 409.
    state.failBranchQueryAt = null;
    state.branchQueries = 0;
    const retry = (await runWithSubrequestBudget(() =>
      beginRun(owner, threadId, {
        id: "run-fail-branch-2",
        text: "immediate retry",
        model: "deepseek",
        effort: "low",
      }),
    )) as { replay: boolean; history: { text: string }[] };
    assert.equal(retry.replay, false, "immediate retry after pagination failure must start a fresh run without 409");
    assert.equal(retry.history.at(-1)?.text, "immediate retry", "retry must include the retried user turn");
  }

  // 29. privateSearch guards R2 shard batches with remainingSubrequests(MAIN_TURN_RESERVE) and slices batches to available budget.
  {
    const owner = "owner-shard-guard";
    const threadId = "thread-shard-guard";
    const attachments: AttachmentState[] = [{
      id: "att-shard-guard",
      thread_id: threadId,
      user_id: owner,
      name: "notes.pdf",
      mime_type: "application/pdf",
      object_key: "notes-guard.pdf",
      size: 1000,
      status: "ready",
    }];
    const shards: ShardState[] = Array.from({ length: 10 }, (_, index) => ({
      attachment_id: "att-shard-guard",
      ordinal: index,
      object_key: `shard-guard-${index}`,
    }));
    for (const shard of shards) {
      state.bucket.set(shard.object_key, {
        size: 100,
        async json() {
          return [{ id: `chunk-${shard.ordinal}`, values: Array.from({ length: 256 }, () => 0.05) }];
        },
      });
    }
    const savedCourses = state.courses.splice(0);
    const savedAttachments = state.attachments;
    const savedShards = state.shards;
    const savedChunks = state.chunks;
    const savedLookup = state.lookupChunks;
    try {
      state.attachments = attachments;
      state.shards = shards;
      state.chunks = [];
      state.lookupChunks = [];

      // 29a. Exactly 5 subrequests remain for privateSearch after 1 embed + 1 initial SQL batch:
      // must read batch of 4 + sliced batch of 1 = 5 shards total, leaving 0 above MAIN_TURN_RESERVE.
      resetCounters();
      let remainingAfterPartial = -1;
      await runWithSubrequestBudget(async () => {
        trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 7); // 1 embed + 1 SQL batch + 5 shard reads
        await retrieveContext({
          owner,
          thread: threadId,
          query: "Explain pharmacology notes",
          history: [],
          attachments: [],
          preloadedAttachments: attachments,
          sourceIds: [],
          evidenceOnly: true,
          credential: String(state.env.OU_LITELLM_API_KEY),
          embedding: { alias: "Qwen3.8 VL Embedding 8B", media: [] },
          model: {
            key: "deepseek",
            label: "DeepSeek",
            alias: "DeepSeek V4 Flash 1017",
            status: "verified",
            media: ["image"],
            efforts: ["low"],
            includeUsage: true,
          },
          models: [],
          signal: new AbortController().signal,
          onStatus: () => {},
        });
        remainingAfterPartial = remainingSubrequests(MAIN_TURN_RESERVE);
      });
      const partialShardGets = state.r2Gets.filter((key) => key.startsWith("shard-guard-"));
      assert.equal(partialShardGets.length, 5, "privateSearch must slice batches to read at most 5 available R2 shards");
      assert.equal(remainingAfterPartial, 0, "privateSearch must stop cleanly at MAIN_TURN_RESERVE");

      // 29b. 0 subrequests remain for privateSearch after 1 embed + 1 initial SQL batch: must read 0 shards.
      resetCounters();
      let remainingAfterZero = -1;
      await runWithSubrequestBudget(async () => {
        trackSubrequest(SUBREQUEST_TARGET - MAIN_TURN_RESERVE - 2); // 1 embed + 1 SQL batch + 0 shard reads
        await retrieveContext({
          owner,
          thread: threadId,
          query: "Explain pharmacology notes",
          history: [],
          attachments: [],
          preloadedAttachments: attachments,
          sourceIds: [],
          evidenceOnly: true,
          credential: String(state.env.OU_LITELLM_API_KEY),
          embedding: { alias: "Qwen3.8 VL Embedding 8B", media: [] },
          model: {
            key: "deepseek",
            label: "DeepSeek",
            alias: "DeepSeek V4 Flash 1017",
            status: "verified",
            media: ["image"],
            efforts: ["low"],
            includeUsage: true,
          },
          models: [],
          signal: new AbortController().signal,
          onStatus: () => {},
        });
        remainingAfterZero = remainingSubrequests(MAIN_TURN_RESERVE);
      });
      const zeroShardGets = state.r2Gets.filter((key) => key.startsWith("shard-guard-"));
      assert.equal(zeroShardGets.length, 0, "privateSearch must read 0 R2 shards when budget is already at MAIN_TURN_RESERVE");
      assert.equal(remainingAfterZero, 0, "privateSearch must not breach MAIN_TURN_RESERVE when budget is exhausted");
    } finally {
      state.courses.splice(0, state.courses.length, ...savedCourses);
      state.attachments = savedAttachments;
      state.shards = savedShards;
      state.chunks = savedChunks;
      state.lookupChunks = savedLookup;
    }
  }

  // 30. Route test: app/api/chat/[...path]/route.ts counts getAccount() auth lookup inside the active subrequest budget context.
  {
    const routeBundled = await build({
      stdin: {
        contents: `
          export { GET } from './app/api/chat/[...path]/route';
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
          name: "chat-route-budget-fixture",
          setup(builder) {
            builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "workers-env", namespace: "route-fixture" }));
            builder.onResolve({ filter: /^next\/headers$/ }, () => ({ path: "next-headers", namespace: "route-fixture" }));
            builder.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "route-fixture" }));
            builder.onResolve({ filter: /^@\/lib\/chat\/actions$/ }, () => ({ path: "chat-actions", namespace: "route-fixture" }));
            builder.onLoad({ filter: /^workers-env$/, namespace: "route-fixture" }, () => ({
              contents: `
                const fixture = () => globalThis.__chatFixture;
                export const env = new Proxy({}, { get: (_, key) => fixture().env[String(key)] });
              `,
              loader: "js",
            }));
            builder.onLoad({ filter: /^next-headers$/, namespace: "route-fixture" }, () => ({
              contents: `
                export async function headers() {
                  return new Headers({ cookie: "oucop_access=fixture-access-token" });
                }
              `,
              loader: "js",
            }));
            builder.onLoad({ filter: /^next-navigation$/, namespace: "route-fixture" }, () => ({
              contents: `
                export function redirect(url) {
                  throw new Error("unexpected redirect: " + url);
                }
              `,
              loader: "js",
            }));
            builder.onLoad({ filter: /^chat-actions$/, namespace: "route-fixture" }, () => ({
              contents: `
                import { remainingSubrequests, subrequestCount, SUBREQUEST_TARGET } from './lib/subrequest-budget';
                export async function chatAction(_request, path, userId) {
                  return Response.json({
                    userId,
                    path,
                    subrequestCount: subrequestCount(),
                    remaining: remainingSubrequests(),
                    inBudgetContext: Number.isFinite(remainingSubrequests()),
                    target: SUBREQUEST_TARGET,
                  });
                }
              `,
              resolveDir: process.cwd(),
              loader: "js",
            }));
          },
        },
      ],
    });
    const routeModulePath = join(directory, "chat-route.mjs");
    await writeFile(routeModulePath, routeBundled.outputFiles[0].text);
    const routeMod = (await import(routeModulePath)) as {
      GET(request: Request, context: { params: Promise<{ path: string[] }> }): Promise<Response>;
    };
    const prevPrivateChat = state.env.FINALS_PRIVATE_CHAT;
    const prevFetch = globalThis.fetch;
    let authCalls = 0;
    try {
      state.env.FINALS_PRIVATE_CHAT = "true";
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const urlString = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const url = new URL(urlString);
        if (url.hostname === "supabase.test" && url.pathname === "/auth/v1/user") {
          authCalls++;
          return Response.json({
            id: "admin-user-1",
            email: "admin@oucop.test",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: { oucop_admin: true },
          });
        }
        return prevFetch(input, init);
      }) as typeof fetch;

      // Call route GET directly WITHOUT an outer runWithSubrequestBudget so the route handler itself must create the context.
      const response = await routeMod.GET(
        new Request("https://example.test/api/chat/threads", {
          method: "GET",
          headers: { origin: "https://example.test" },
        }),
        { params: Promise.resolve({ path: ["threads"] }) },
      );
      assert.equal(response.status, 200, "chat API route GET must succeed for authenticated admin");
      const body = (await response.json()) as {
        userId: string;
        subrequestCount: number;
        remaining: number;
        inBudgetContext: boolean;
        target: number;
      };
      assert.equal(authCalls, 1, "requireChat must perform 1 Supabase auth getUser lookup");
      assert.equal(body.userId, "admin-user-1");
      assert.equal(body.inBudgetContext, true, "chat API route must establish an active subrequest budget context");
      assert.equal(body.subrequestCount, 1, "auth lookup via getAccount() must count as 1 subrequest inside the route budget");
      assert.equal(body.remaining, body.target - 1, "remainingSubrequests() must reflect the counted auth subrequest");
    } finally {
      globalThis.fetch = prevFetch;
      state.env.FINALS_PRIVATE_CHAT = prevPrivateChat;
    }
  }

  console.log(
    `Chat subrequest, recall determinism, heartbeat/cancellation race, beginRun rejection, post-stream waitUntil/disconnect, and dual-FTS/purpose checks passed (warm chat=${warmChatTotal}, attachment=${attachmentTotal}, target<=${SUBREQUEST_TARGET}).`,
  );
} finally {
  globalThis.setTimeout = realSetTimeout;
  globalThis.fetch = realFetch;
  await rm(directory, { recursive: true, force: true });
}
