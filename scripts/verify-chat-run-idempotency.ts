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
  CREATE TABLE chat_skills (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE chat_checkpoints (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL,
    owner_id TEXT NOT NULL DEFAULT '',
    message_id TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL DEFAULT 0
  );
`);

let messageLookupCount = 0;
const guestAdmissionState = { count: 0 };
let batchHook:
  | {
      test: (items: SqliteStatement[]) => boolean;
      run: () => void;
    }
  | null = null;

class SqliteStatement {
  constructor(
    readonly sql: string,
    readonly values: unknown[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new SqliteStatement(this.sql, args);
  }
  private execute<T = Record<string, unknown>>() {
    if (this.sql.includes("FROM chat_messages WHERE thread_id=? AND id=?"))
      messageLookupCount++;
    const sqliteSql = this.sql.replace(
      /m\.payload::jsonb #>> '\{studyContext,context\}'/g,
      "json_extract(m.payload, '$.studyContext.context')",
    );
    const stmt = sqlite.prepare(sqliteSql);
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
  batch: async <T = Record<string, unknown>>(items: SqliteStatement[]) => {
    if (batchHook?.test(items)) {
      const hook = batchHook;
      batchHook = null;
      hook.run();
    }
    return Promise.all(items.map((item) => item.all<T>()));
  },
};

const g = globalThis as Record<string, unknown>;
g.__VERIFY_ENV__ = { COURSE_PDFS: {} };
g.__VERIFY_STUDY__ = mockStudy;
g.__VERIFY_GUEST_ADMISSIONS__ = guestAdmissionState;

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
    if (
      specifier === "./models" &&
      context.parentURL?.endsWith("/lib/chat/runs.ts")
    ) {
      return { url: "verify:chat-models", shortCircuit: true };
    }
    if (
      specifier === "@/lib/finals/ai-admission" &&
      context.parentURL?.endsWith("/lib/chat/runs.ts")
    ) {
      return { url: "verify:ai-admission", shortCircuit: true };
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
        source:
          "export async function getAccount() { return null; } export async function getAccountStatus() { return { user: null, authUnavailable: false }; }",
      };
    }
    if (url === "verify:ai-admission") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function admitGuestChatWrite() {
          globalThis.__VERIFY_GUEST_ADMISSIONS__.count++;
        }
        export async function admitTutorAccountWrite() {
          globalThis.__VERIFY_GUEST_ADMISSIONS__.count++;
        }`,
      };
    }
    if (url === "verify:chat-models") {
      return {
        format: "module",
        shortCircuit: true,
        source: `export async function chatConfiguration() {
          return {
            key: "verify-key",
            embedding: undefined,
            models: [{
              key: "deepseek",
              alias: "deepseek",
              label: "DeepSeek",
              context: 100000,
              efforts: ["off", "high"],
              defaultEffort: "off",
              status: "verified",
              reason: undefined,
              media: [],
              includeUsage: false,
            }],
          };
        }
        export function auxiliaryEffort(model) {
          return model.efforts.includes("off") ? "off" : model.efforts[0];
        }`,
      };
    }
    return nextLoad(url, context);
  },
});

const { beginRun, getMessage, getMessageQuizEligibility, getRunReplay } = await import("@/lib/chat/store");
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

const replay = await getRunReplay(OWNER, THREAD, input);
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

// Background quiz eligibility resolves the pending null state without leaking
// any answer key or changing the message payload shape.
const pendingEligibility = await getMessageQuizEligibility(
  OWNER,
  THREAD,
  first.assistantId,
);
assert.equal(pendingEligibility.pending, true);
assert.equal(pendingEligibility.quizEligible, false);
sqlite
  .prepare(
    "UPDATE chat_messages SET quiz_eligible=? WHERE id=? AND thread_id=?",
  )
  .run(1, first.assistantId, THREAD);
const confirmedEligibility = await getMessageQuizEligibility(
  OWNER,
  THREAD,
  first.assistantId,
);
assert.equal(confirmedEligibility.pending, false);
assert.equal(confirmedEligibility.quizEligible, true);
assert.deepEqual(
  Object.keys(confirmedEligibility).sort(),
  ["id", "pending", "quizEligible", "status"],
  "eligibility check returns only lightweight status fields",
);
sqlite
  .prepare(
    "UPDATE chat_messages SET quiz_eligible=? WHERE id=? AND thread_id=?",
  )
  .run(0, first.assistantId, THREAD);
const ineligible = await getMessageQuizEligibility(
  OWNER,
  THREAD,
  first.assistantId,
);
assert.equal(ineligible.pending, false);
assert.equal(ineligible.quizEligible, false);
await assert.rejects(
  () => getMessageQuizEligibility("other-owner", THREAD, first.assistantId),
  (error: unknown) =>
    Boolean(
      error &&
        typeof error === "object" &&
        "status" in error &&
        (error as { status?: number }).status === 404,
    ),
);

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


async function expectConflict(fn: () => Promise<unknown>, label: string) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(isFinalsError(caught), `${label}: expected FinalsError, got ${String(caught)}`);
  assert.equal(caught.status, 409, `${label}: expected 409`);
}

// Input mismatch on an existing run id is rejected without creating writes.
const countsBeforeMismatch = counts();
const mismatchCases: Array<[string, Record<string, unknown>]> = [
  ["text", { text: "Different prompt" }],
  ["model", { model: "other-model" }],
  ["effort", { effort: "high" }],
  ["studyContext", { studyContext: { label: "Other", context: "Different" } }],
  [
    "preferences",
    { preferences: { mode: "quiz", depth: "brief", count: 3, difficulty: "challenge" } },
  ],
  ["attachmentIds", { attachmentIds: [crypto.randomUUID()] }],
  ["sourceIds", { sourceIds: ["other-source"] }],
  ["skillIds", { skillIds: [crypto.randomUUID()] }],
  ["study", { study: true }],
  ["quiz", { quiz: true }],
  ["evidenceOnly", { evidenceOnly: true }],
  ["parentId", { parentId: crypto.randomUUID() }],
  ["editId", { editId: crypto.randomUUID() }],
  ["regenerateId", { regenerateId: crypto.randomUUID() }],
];
for (const [label, patch] of mismatchCases) {
  await expectConflict(
    () => getRunReplay(OWNER, THREAD, { ...input, ...patch } as typeof input),
    `input mismatch ${label}`,
  );
  await expectConflict(
    () => beginRun(OWNER, THREAD, { ...input, ...patch } as typeof input),
    `beginRun mismatch ${label}`,
  );
}
assert.deepEqual(counts(), countsBeforeMismatch);


// Replay still validates the model/effort and applies guest write admission;
// invalid or mismatched replay requests do not consume guest admission budget.
await expectConflict(
  () =>
    startRun(
      new Request("http://localhost/api/chat"),
      OWNER,
      THREAD,
      { ...input, model: "other-model" },
    ),
  "replay model validation",
);
const guestScope = {
  course: "pharmacokinetics",
  title: "Pharmacokinetics",
  user: "guest-1",
  guest: true,
};
const admissionsBefore = guestAdmissionState.count;
const guestReplay = await startRun(
  new Request("http://localhost/api/chat"),
  OWNER,
  THREAD,
  input,
  guestScope,
);
assert.equal(guestReplay.status, 200);
await guestReplay.text();
assert.equal(guestAdmissionState.count, admissionsBefore + 1);
await expectConflict(
  () =>
    startRun(
      new Request("http://localhost/api/chat"),
      OWNER,
      THREAD,
      { ...input, text: "guest mismatch" },
      guestScope,
    ),
  "guest replay mismatch",
);
assert.equal(guestAdmissionState.count, admissionsBefore + 1);
await expectConflict(
  () =>
    startRun(
      new Request("http://localhost/api/chat"),
      OWNER,
      THREAD,
      { ...input, model: "other-model" },
      guestScope,
    ),
  "guest replay model validation",
);
assert.equal(guestAdmissionState.count, admissionsBefore + 1);

// Cross-owner and cross-thread mismatch are rejected.
await expectConflict(
  () => getRunReplay("other-owner", THREAD, input),
  "cross-owner replay",
);
await expectConflict(
  () => getRunReplay(OWNER, OTHER, input),
  "cross-thread replay",
);

// Completed run replays; interrupted/cancelled runs report an error event.
for (const status of ["interrupted", "cancelled"] as const) {
  const STATE_THREAD = `thread-${status}-replay`;
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
    )
    .run(STATE_THREAD, OWNER, now, now);
  const stateInput = {
    id: crypto.randomUUID(),
    text: `Prompt for ${status}`,
    model: "deepseek",
    effort: "off",
  };
  const stateRun = await beginRun(OWNER, STATE_THREAD, stateInput);
  assert.equal(stateRun.replay, false);
  if ("replay" in stateRun && stateRun.replay) throw new Error("unexpected replay");
  sqlite
    .prepare("UPDATE chat_runs SET status=?, updated_at=? WHERE id=?")
    .run(status, Date.now(), stateInput.id);
  sqlite
    .prepare("UPDATE chat_messages SET status=? WHERE id=?")
    .run(status, stateRun.assistantId);
  sqlite
    .prepare("UPDATE chat_threads SET active_run_id=NULL WHERE id=?")
    .run(STATE_THREAD);
  const beforeStateCounts = counts();
  const stateResponse = await startRun(
    new Request("http://localhost/api/chat"),
    OWNER,
    STATE_THREAD,
    stateInput,
  );
  assert.equal(stateResponse.status, 200);
  const stateBody = await stateResponse.text();
  assert.ok(stateBody.includes("event: start"));
  assert.ok(stateBody.includes("event: error"));
  assert.ok(!stateBody.includes("event: done"));
  assert.ok(
    stateBody.includes(status === "cancelled" ? "stopped" : "interrupted"),
  );
  assert.deepEqual(counts(), beforeStateCounts);
}

// Edit requests replay the edited prompt and reject changed edit payloads.
const EDIT_THREAD = "thread-edit-replay";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Saved', ?, ?)",
  )
  .run(EDIT_THREAD, OWNER, now, now);
const editTarget = crypto.randomUUID();
sqlite
  .prepare(
    "INSERT INTO chat_messages(id,thread_id,parent_id,role,text,status,payload,created_at) VALUES (?,?,NULL,'user',?,'complete',?,?)",
  )
  .run(editTarget, EDIT_THREAD, "Original edit target", JSON.stringify({ text: "Original edit target" }), now);
const editInput = {
  id: crypto.randomUUID(),
  editId: editTarget,
  text: "Edited prompt",
  model: "deepseek",
  effort: "off",
};
const editFirst = await beginRun(OWNER, EDIT_THREAD, editInput);
assert.equal(editFirst.replay, false);
if ("replay" in editFirst && editFirst.replay) throw new Error("unexpected replay");
const afterEditCounts = counts();
const editReplay = await beginRun(OWNER, EDIT_THREAD, editInput);
assert.equal(editReplay.replay, true);
assert.equal(editReplay.assistantId, editFirst.assistantId);
assert.equal(editReplay.userId, editFirst.userId);
assert.equal(editReplay.text, "Edited prompt");
assert.equal(editReplay.input.editId, editTarget);
assert.deepEqual(counts(), afterEditCounts);
await expectConflict(
  () => beginRun(OWNER, EDIT_THREAD, { ...editInput, text: "Changed edit" }),
  "edit mismatch",
);
await expectConflict(
  () => beginRun(OWNER, EDIT_THREAD, { ...editInput, editId: crypto.randomUUID() }),
  "editId mismatch",
);
assert.deepEqual(counts(), afterEditCounts);

// Regenerate replay validation compares regenerate options too.
await expectConflict(
  () => getRunReplay(OWNER, REGEN_THREAD, { ...regenInput, model: "other-model" }),
  "regenerate model mismatch",
);
await expectConflict(
  () => getRunReplay(OWNER, REGEN_THREAD, { ...regenInput, effort: "high" }),
  "regenerate effort mismatch",
);
await expectConflict(
  () => getRunReplay(OWNER, REGEN_THREAD, { ...regenInput, regenerateId: crypto.randomUUID() }),
  "regenerate id mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, REGEN_THREAD, {
      ...regenInput,
      preferences: { mode: "quiz", depth: "brief", count: 3, difficulty: "challenge" },
    }),
  "regenerate preferences mismatch",
);

// Regenerate replay text is optional/effective-prompt based, not compared to
// the stripped payload.text field.
assert.ok(
  await getRunReplay(OWNER, REGEN_THREAD, {
    ...regenInput,
    text: "Original prompt",
  }),
  "regenerate accepts matching prompt text",
);
assert.ok(
  await getRunReplay(OWNER, REGEN_THREAD, { ...regenInput, text: "   " }),
  "regenerate accepts empty text",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, REGEN_THREAD, {
      ...regenInput,
      text: "Wrong prompt",
    }),
  "regenerate text mismatch",
);

const replaySettings = {
  study: false,
  quiz: false,
  preferences: {
    mode: "ask" as const,
    depth: "standard" as const,
    count: 5,
    difficulty: "exam" as const,
  },
  skillIds: [] as string[],
  threadSkillIds: [] as string[],
  sourceIds: [] as string[],
  attachmentIds: [] as string[],
  evidenceOnly: false,
};

function completeStoredRun(
  threadId: string,
  runId: string,
  assistantId: string,
  text = "Completed",
) {
  sqlite
    .prepare("UPDATE chat_runs SET status='complete', updated_at=? WHERE id=?")
    .run(Date.now(), runId);
  sqlite
    .prepare("UPDATE chat_messages SET status='complete', text=? WHERE id=?")
    .run(text, assistantId);
  sqlite
    .prepare("UPDATE chat_threads SET active_run_id=NULL WHERE id=?")
    .run(threadId);
}

// Regenerate after an edit inherits editId into the stored regenerate payload;
// client retries send only regenerateId + settings and must still replay.
completeStoredRun(EDIT_THREAD, editInput.id, editFirst.assistantId, "Edited answer");
const editRegenInput = {
  id: crypto.randomUUID(),
  regenerateId: editFirst.assistantId,
  model: "deepseek",
  effort: "off",
  ...replaySettings,
};
const editRegen = await beginRun(OWNER, EDIT_THREAD, editRegenInput);
assert.equal(editRegen.replay, false);
if ("replay" in editRegen && editRegen.replay) throw new Error("unexpected replay");
const editRegenRow = sqlite
  .prepare("SELECT payload FROM chat_runs WHERE id=?")
  .get(editRegenInput.id) as { payload: string };
const editRegenPayload = JSON.parse(editRegenRow.payload) as Record<string, unknown>;
assert.equal(editRegenPayload.editId, editTarget);
assert.equal(editRegenPayload.regenerateId, editFirst.assistantId);
const afterEditRegenCounts = counts();
const editRegenReplay = await beginRun(OWNER, EDIT_THREAD, editRegenInput);
assert.equal(editRegenReplay.replay, true);
assert.equal(editRegenReplay.assistantId, editRegen.assistantId);
assert.equal(editRegenReplay.text, "Edited prompt");
assert.ok(
  await getRunReplay(OWNER, EDIT_THREAD, {
    ...editRegenInput,
    text: "Edited prompt",
  }),
  "regenerate-after-edit accepts matching text",
);
assert.ok(
  await getRunReplay(OWNER, EDIT_THREAD, { ...editRegenInput, text: "" }),
  "regenerate-after-edit accepts empty text",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, EDIT_THREAD, {
      ...editRegenInput,
      text: "Wrong edited prompt",
    }),
  "regenerate-after-edit text mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, EDIT_THREAD, {
      ...editRegenInput,
      model: "other-model",
    }),
  "regenerate-after-edit model mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, EDIT_THREAD, {
      ...editRegenInput,
      preferences: { mode: "quiz", depth: "brief", count: 3, difficulty: "challenge" },
    }),
  "regenerate-after-edit preferences mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, EDIT_THREAD, {
      ...editRegenInput,
      regenerateId: crypto.randomUUID(),
    }),
  "regenerate-after-edit id mismatch",
);
assert.deepEqual(counts(), afterEditRegenCounts);

// Regenerate after quizFromId inherits quizFromId into the stored payload.
const QUIZ_THREAD = "thread-quizfrom-replay";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
  )
  .run(QUIZ_THREAD, OWNER, now, now);
const quizInput = {
  id: crypto.randomUUID(),
  quizFromId: crypto.randomUUID(),
  model: "deepseek",
  effort: "off",
  ...replaySettings,
};
const quizFirst = await beginRun(OWNER, QUIZ_THREAD, quizInput);
assert.equal(quizFirst.replay, false);
if ("replay" in quizFirst && quizFirst.replay) throw new Error("unexpected replay");
assert.equal(quizFirst.text, "Quiz me on this answer.");
completeStoredRun(QUIZ_THREAD, quizInput.id, quizFirst.assistantId, "Quiz answer");
const quizRegenInput = {
  id: crypto.randomUUID(),
  regenerateId: quizFirst.assistantId,
  model: "deepseek",
  effort: "off",
  ...replaySettings,
};
const quizRegen = await beginRun(OWNER, QUIZ_THREAD, quizRegenInput);
assert.equal(quizRegen.replay, false);
if ("replay" in quizRegen && quizRegen.replay) throw new Error("unexpected replay");
const quizRegenRow = sqlite
  .prepare("SELECT payload FROM chat_runs WHERE id=?")
  .get(quizRegenInput.id) as { payload: string };
const quizRegenPayload = JSON.parse(quizRegenRow.payload) as Record<string, unknown>;
assert.equal(quizRegenPayload.quizFromId, quizInput.quizFromId);
assert.equal(quizRegenPayload.regenerateId, quizFirst.assistantId);
const afterQuizRegenCounts = counts();
const quizRegenReplay = await beginRun(OWNER, QUIZ_THREAD, quizRegenInput);
assert.equal(quizRegenReplay.replay, true);
assert.equal(quizRegenReplay.assistantId, quizRegen.assistantId);
assert.equal(quizRegenReplay.text, "Quiz me on this answer.");
assert.ok(
  await getRunReplay(OWNER, QUIZ_THREAD, {
    ...quizRegenInput,
    text: "Quiz me on this answer.",
  }),
  "regenerate-after-quizFromId accepts matching text",
);
assert.ok(
  await getRunReplay(OWNER, QUIZ_THREAD, { ...quizRegenInput, text: "  " }),
  "regenerate-after-quizFromId accepts empty text",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, QUIZ_THREAD, {
      ...quizRegenInput,
      text: "Wrong quiz prompt",
    }),
  "regenerate-after-quizFromId text mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, QUIZ_THREAD, {
      ...quizRegenInput,
      quizFromId: crypto.randomUUID(),
    }),
  "regenerate-after-quizFromId flag mismatch",
);
assert.deepEqual(counts(), afterQuizRegenCounts);

// Regenerate after drillQuizId inherits drillQuizId into the stored payload.
const DRILL_THREAD = "thread-drill-replay";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
  )
  .run(DRILL_THREAD, OWNER, now, now);
const drillInput = {
  id: crypto.randomUUID(),
  drillQuizId: crypto.randomUUID(),
  model: "deepseek",
  effort: "off",
  ...replaySettings,
};
const drillFirst = await beginRun(OWNER, DRILL_THREAD, drillInput);
assert.equal(drillFirst.replay, false);
if ("replay" in drillFirst && drillFirst.replay) throw new Error("unexpected replay");
assert.equal(drillFirst.text, "Help me practice the concepts I missed.");
completeStoredRun(DRILL_THREAD, drillInput.id, drillFirst.assistantId, "Drill answer");
const drillRegenInput = {
  id: crypto.randomUUID(),
  regenerateId: drillFirst.assistantId,
  model: "deepseek",
  effort: "off",
  ...replaySettings,
};
const drillRegen = await beginRun(OWNER, DRILL_THREAD, drillRegenInput);
assert.equal(drillRegen.replay, false);
if ("replay" in drillRegen && drillRegen.replay) throw new Error("unexpected replay");
const drillRegenRow = sqlite
  .prepare("SELECT payload FROM chat_runs WHERE id=?")
  .get(drillRegenInput.id) as { payload: string };
const drillRegenPayload = JSON.parse(drillRegenRow.payload) as Record<string, unknown>;
assert.equal(drillRegenPayload.drillQuizId, drillInput.drillQuizId);
assert.equal(drillRegenPayload.regenerateId, drillFirst.assistantId);
const afterDrillRegenCounts = counts();
const drillRegenReplay = await beginRun(OWNER, DRILL_THREAD, drillRegenInput);
assert.equal(drillRegenReplay.replay, true);
assert.equal(drillRegenReplay.assistantId, drillRegen.assistantId);
assert.equal(drillRegenReplay.text, "Help me practice the concepts I missed.");
assert.ok(
  await getRunReplay(OWNER, DRILL_THREAD, {
    ...drillRegenInput,
    text: "Help me practice the concepts I missed.",
  }),
  "regenerate-after-drill accepts matching text",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, DRILL_THREAD, {
      ...drillRegenInput,
      text: "Wrong drill prompt",
    }),
  "regenerate-after-drill text mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, DRILL_THREAD, {
      ...drillRegenInput,
      effort: "high",
    }),
  "regenerate-after-drill effort mismatch",
);
await expectConflict(
  () =>
    getRunReplay(OWNER, DRILL_THREAD, {
      ...drillRegenInput,
      drillQuizId: crypto.randomUUID(),
    }),
  "regenerate-after-drill flag mismatch",
);
assert.deepEqual(counts(), afterDrillRegenCounts);

// Concurrent same-runId cross-thread race: winner inserts a run on thread A
// just before loser's batch for thread B. Loser must not update thread B.
const RACE_A = "thread-race-a";
const RACE_B = "thread-race-b";
for (const id of [RACE_A, RACE_B]) {
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
    )
    .run(id, OWNER, now, now);
}
const raceInput = {
  id: crypto.randomUUID(),
  text: "Concurrent race prompt",
  model: "deepseek",
  effort: "off",
};
const raceWinnerAssistant = crypto.randomUUID();
const raceWinnerUser = crypto.randomUUID();
const racePayload = JSON.stringify({ ...raceInput, text: undefined });
let raceWinnerAfter: unknown;
batchHook = {
  test: (items) =>
    items.some((item) =>
      item.sql.includes("UPDATE chat_threads SET title=?,head_id=?,active_run_id=?"),
    ),
  run: () => {
    sqlite
      .prepare(
        "UPDATE chat_threads SET title=?,head_id=?,active_run_id=?,revision=revision+1,updated_at=? WHERE id=?",
      )
      .run("Concurrent race prompt", raceWinnerAssistant, raceInput.id, now, RACE_A);
    sqlite
      .prepare(
        "INSERT INTO chat_messages(id,thread_id,parent_id,role,text,status,payload,created_at) VALUES (?,?,NULL,'user',?,'complete',?,?)",
      )
      .run(raceWinnerUser, RACE_A, raceInput.text, racePayload, now);
    sqlite
      .prepare(
        "INSERT INTO chat_messages(id,thread_id,parent_id,role,text,status,payload,created_at) VALUES (?,?,?,'assistant',?,'pending',?,?)",
      )
      .run(raceWinnerAssistant, RACE_A, raceWinnerUser, "", "{}", now);
    sqlite
      .prepare(
        "INSERT INTO chat_runs(id,thread_id,owner_id,assistant_id,status,created_at,updated_at,model,effort,payload) VALUES (?,?,?,?,'running',?,?,?,?,?)",
      )
      .run(
        raceInput.id,
        RACE_A,
        OWNER,
        raceWinnerAssistant,
        now,
        now,
        raceInput.model,
        raceInput.effort,
        racePayload,
      );
    raceWinnerAfter = sqlite.prepare("SELECT * FROM chat_threads WHERE id=?").get(RACE_A);
  },
};
const raceBefore = {
  a: sqlite.prepare("SELECT * FROM chat_threads WHERE id=?").get(RACE_A),
  b: sqlite.prepare("SELECT * FROM chat_threads WHERE id=?").get(RACE_B),
  counts: counts(),
};
await expectConflict(() => beginRun(OWNER, RACE_B, raceInput), "concurrent race loser");
batchHook = null;
assert.deepEqual(
  sqlite.prepare("SELECT * FROM chat_threads WHERE id=?").get(RACE_B),
  raceBefore.b,
  "loser must not mutate thread active_run_id/head_id/revision",
);
assert.deepEqual(
  sqlite.prepare("SELECT * FROM chat_threads WHERE id=?").get(RACE_A),
  raceWinnerAfter,
  "winner thread state must remain intact",
);
assert.equal(
  (sqlite.prepare("SELECT COUNT(*) AS c FROM chat_messages WHERE thread_id=?").get(RACE_B) as { c: number }).c,
  0,
  "loser must not insert messages",
);
assert.equal(
  (sqlite.prepare("SELECT COUNT(*) AS c FROM chat_runs WHERE thread_id=?").get(RACE_B) as { c: number }).c,
  0,
  "loser must not insert runs",
);
const raceRunRow = sqlite.prepare("SELECT * FROM chat_runs WHERE id=?").get(raceInput.id) as Record<string, unknown>;
assert.equal(raceRunRow.thread_id, RACE_A);
assert.equal(raceRunRow.assistant_id, raceWinnerAssistant);

// Disconnected replay clients stop polling promptly instead of running 120s.
const DISC_THREAD = "thread-disconnect-replay";
sqlite
  .prepare(
    "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'New chat', ?, ?)",
  )
  .run(DISC_THREAD, OWNER, now, now);
const discInput = {
  id: crypto.randomUUID(),
  text: "Disconnect replay prompt",
  model: "deepseek",
  effort: "off",
};
const discRun = await beginRun(OWNER, DISC_THREAD, discInput);
assert.equal(discRun.replay, false);
if ("replay" in discRun && discRun.replay) throw new Error("unexpected replay");
const discResponse = await startRun(
  new Request("http://localhost/api/chat"),
  OWNER,
  DISC_THREAD,
  discInput,
);
assert.equal(discResponse.status, 200);
const discReader = discResponse.body!.getReader();
const firstChunk = await discReader.read();
assert.ok(!firstChunk.done, "replay should emit initial chunk");
messageLookupCount = 0;
await new Promise((resolve) => setTimeout(resolve, 40));
await discReader.cancel();
await new Promise((resolve) => setTimeout(resolve, 600));
const afterCancelCount = messageLookupCount;
await new Promise((resolve) => setTimeout(resolve, 600));
assert.equal(
  messageLookupCount,
  afterCancelCount,
  "disconnected replay must stop polling and clean its timer",
);
assert.ok(afterCancelCount <= 2, `expected polling to stop quickly, saw ${afterCancelCount}`);

console.log("Chat run idempotency and lost-response retry checks passed.");
