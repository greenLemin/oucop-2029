import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

const sqlite = new DatabaseSync(":memory:");
sqlite.exec(`
  CREATE TABLE chat_threads (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT 'New chat',
    pinned INTEGER NOT NULL DEFAULT 0,
    head_id TEXT,
    active_run_id TEXT,
    thread_skill_ids TEXT NOT NULL DEFAULT '[]',
    revision INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE chat_messages (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    parent_id TEXT,
    role TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'complete',
    citations TEXT,
    usage TEXT,
    quiz_eligible INTEGER,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_message_reasoning (
    message_id TEXT PRIMARY KEY NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    summary TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE chat_runs (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    assistant_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    effort TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE chat_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    object_key TEXT NOT NULL,
    status TEXT NOT NULL,
    extracted_text TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_upload_sessions (
    attachment_id TEXT PRIMARY KEY NOT NULL,
    upload_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL,
    lease_token TEXT,
    lease_at INTEGER
  );
  CREATE TABLE chat_upload_parts (
    attachment_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    etag TEXT NOT NULL,
    PRIMARY KEY (attachment_id, part_number)
  );
  CREATE TABLE chat_vector_shards (
    id TEXT PRIMARY KEY NOT NULL,
    attachment_id TEXT NOT NULL,
    object_key TEXT NOT NULL
  );
  CREATE TABLE chat_attachment_chunks (
    id TEXT PRIMARY KEY NOT NULL,
    attachment_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    content TEXT NOT NULL,
    locator TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE chat_quizzes (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_quiz_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    quiz_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_history_vectors (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL
  );
  CREATE TABLE chat_checkpoints (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL
  );
`);

class SqliteStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new SqliteStatement(this.sql, args);
  }
  private execute<T = Record<string, unknown>>() {
    const stmt = sqlite.prepare(this.sql);
    const trimmed = this.sql.trim().toUpperCase();
    const returnsRows =
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("WITH") ||
      /\bRETURNING\b/i.test(this.sql);
    const params = this.values as Array<null | number | bigint | string | Uint8Array>;
    if (returnsRows) {
      const results = stmt.all(...params) as T[];
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...params);
    return {
      results: [] as T[],
      meta: { changes: Number(info.changes) },
      success: true,
    };
  }
  async all<T = Record<string, unknown>>() {
    return this.execute<T>();
  }
  async run<T = Record<string, unknown>>() {
    return this.execute<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = this.execute<T>().results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}

const mockStudy = {
  prepare: (sql: string) => new SqliteStatement(sql),
  batch: async <T = Record<string, unknown>>(items: SqliteStatement[]) =>
    Promise.all(items.map((item) => item.all<T>())),
};

const g = globalThis as Record<string, unknown>;
g.__VERIFY_ENV__ = { COURSE_PDFS: {} };
g.__VERIFY_STUDY__ = mockStudy;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "verify:cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "@/db") {
      return { url: "verify:db", shortCircuit: true };
    }
    if (specifier === "@/app/account") {
      return { url: "verify:account", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "verify:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const env = globalThis.__VERIFY_ENV__;",
      };
    }
    if (url === "verify:db") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export const study = globalThis.__VERIFY_STUDY__; export const database = () => ({});",
      };
    }
    if (url === "verify:account") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function getAccount() { return null; }",
      };
    }
    return nextLoad(url, context);
  },
});

const { beginRun, getMessage, getRunReplay } = await import("@/lib/chat/store");
const { isFinalsError } = await import("@/lib/finals/db");

const OWNER = "owner-1";
const THREAD = "thread-idempotent";
const now = Date.now();
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
  )
  .run(THREAD, OWNER, now, now);

function counts() {
  return {
    runs: (sqlite.prepare("SELECT COUNT(*) AS c FROM chat_runs").get() as { c: number }).c,
    users: (sqlite
      .prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE role='user'")
      .get() as { c: number }).c,
    assistants: (sqlite
      .prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE role='assistant'")
      .get() as { c: number }).c,
  };
}

const input = {
  id: crypto.randomUUID(),
  text: "Explain first-pass metabolism.",
  model: "deepseek",
  effort: "off",
  threadSkillIds: [],
};

// First accepted request creates one run, one user turn and one assistant turn.
const first = await beginRun(OWNER, THREAD, input);
assert.equal(first.replay, false);
if ("replay" in first && first.replay) throw new Error("unexpected replay");
assert.deepEqual(counts(), { runs: 1, users: 1, assistants: 1 });

// Retrying the same run id after a lost response replays the original run
// instead of inserting duplicate messages or failing permanently.
const second = await beginRun(OWNER, THREAD, input);
assert.equal(second.replay, true);
assert.equal(second.assistantId, first.assistantId);
assert.equal(second.userId, first.userId);
assert.equal(second.text, input.text);
assert.equal(second.input.id, input.id);
assert.deepEqual(counts(), { runs: 1, users: 1, assistants: 1 });

// Once the original response completes, another retry still replays it without
// creating a new run or turn.
sqlite
  .prepare("UPDATE chat_runs SET status='complete', updated_at=? WHERE id=?")
  .run(Date.now(), input.id);
sqlite
  .prepare(
    "UPDATE chat_messages SET status='complete', text='Completed answer' WHERE id=?",
  )
  .run(first.assistantId);
sqlite
  .prepare("UPDATE chat_threads SET active_run_id=NULL WHERE id=?")
  .run(THREAD);

const replay = await getRunReplay(OWNER, THREAD, input.id);
assert.ok(replay, "completed run must be replayable");
assert.equal(replay.runId, input.id);
const third = await beginRun(OWNER, THREAD, input);
assert.equal(third.replay, true);
assert.equal(third.assistantId, first.assistantId);
assert.equal(third.userId, first.userId);
assert.deepEqual(counts(), { runs: 1, users: 1, assistants: 1 });
const completed = await getMessage(THREAD, first.assistantId);
assert.equal(completed.status, "complete");
assert.equal(completed.text, "Completed answer");

// The HTTP run endpoint replays the stored completed response for the same
// idempotency key without creating another user/assistant turn.
const { startRun } = await import("@/lib/chat/runs");
const replayResponse = await startRun(
  new Request("http://localhost/api/chat"),
  OWNER,
  THREAD,
  input,
);
assert.equal(replayResponse.status, 200);
const replayBody = await replayResponse.text();
assert.ok(replayBody.includes("event: start"));
assert.ok(replayBody.includes(`"assistantId":"${first.assistantId}"`));
assert.ok(replayBody.includes("event: done"));
assert.ok(replayBody.includes("Completed answer"));
assert.deepEqual(counts(), { runs: 1, users: 1, assistants: 1 });

// A retry while the original run is still running waits for it to finish and
// streams the saved result without inserting another turn.
const PENDING_THREAD = "thread-pending-replay";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
  )
  .run(PENDING_THREAD, OWNER, now, now);
const pendingInput = {
  id: crypto.randomUUID(),
  text: "Still running",
  model: "deepseek",
  effort: "off",
};
const pendingRun = await beginRun(OWNER, PENDING_THREAD, pendingInput);
assert.equal(pendingRun.replay, false);
if ("replay" in pendingRun && pendingRun.replay) throw new Error("unexpected replay");
const countsBeforePendingReplay = counts();
const pendingResponsePromise = startRun(
  new Request("http://localhost/api/chat"),
  OWNER,
  PENDING_THREAD,
  pendingInput,
);
setTimeout(() => {
  sqlite
    .prepare("UPDATE chat_runs SET status='complete', updated_at=? WHERE id=?")
    .run(Date.now(), pendingInput.id);
  sqlite
    .prepare(
      "UPDATE chat_messages SET status='complete', text='Live replayed answer' WHERE id=?",
    )
    .run(pendingRun.assistantId);
  sqlite
    .prepare("UPDATE chat_threads SET active_run_id=NULL WHERE id=?")
    .run(PENDING_THREAD);
}, 80);
const pendingReplayResponse = await pendingResponsePromise;
assert.equal(pendingReplayResponse.status, 200);
const pendingReplayBody = await pendingReplayResponse.text();
assert.ok(pendingReplayBody.includes("event: start"));
assert.ok(pendingReplayBody.includes("Live replayed answer"));
assert.ok(pendingReplayBody.includes("event: done"));
assert.deepEqual(counts(), countsBeforePendingReplay);

// Reusing a run id against a different thread is rejected rather than leaking
// or creating a second run.
const OTHER = "thread-other";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Other', ?, ?)",
  )
  .run(OTHER, OWNER, now, now);
let mismatch: unknown;
try {
  await beginRun(OWNER, OTHER, input);
} catch (error) {
  mismatch = error;
}
assert.ok(isFinalsError(mismatch));
assert.equal(mismatch.status, 409);
assert.deepEqual(counts(), countsBeforePendingReplay);

// Regeneration retries also reuse the existing generated turn.
const REGEN_THREAD = "thread-regenerate";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Saved', ?, ?)",
  )
  .run(REGEN_THREAD, OWNER, now, now);
const userTurn = crypto.randomUUID();
const assistantTurn = crypto.randomUUID();
sqlite
  .prepare(
    "INSERT INTO chat_messages(id,thread_id,parent_id,role,text,status,payload,created_at) VALUES (?,?,NULL,'user',?,'complete',?,?)",
  )
  .run(userTurn, REGEN_THREAD, "Original prompt", JSON.stringify({ text: "Original prompt" }), now);
sqlite
  .prepare(
    "INSERT INTO chat_messages(id,thread_id,parent_id,role,text,status,payload,created_at) VALUES (?,?,?,'assistant',?,'complete',?,?)",
  )
  .run(assistantTurn, REGEN_THREAD, userTurn, "Original answer", "{}", now);
const regenInput = {
  id: crypto.randomUUID(),
  regenerateId: assistantTurn,
  model: "deepseek",
  effort: "off",
};
const regenFirst = await beginRun(OWNER, REGEN_THREAD, regenInput);
assert.equal(regenFirst.replay, false);
if ("replay" in regenFirst && regenFirst.replay) throw new Error("unexpected replay");
const beforeRegenReplay = counts();
const regenReplay = await beginRun(OWNER, REGEN_THREAD, regenInput);
assert.equal(regenReplay.replay, true);
assert.equal(regenReplay.assistantId, regenFirst.assistantId);
assert.equal(regenReplay.userId, userTurn);
assert.equal(regenReplay.text, "Original prompt");
assert.deepEqual(counts(), beforeRegenReplay);

console.log("Chat run idempotency and lost-response retry checks passed.");
