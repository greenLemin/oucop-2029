import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

type AbortBehavior = { kind: "ok" } | { kind: "throw"; error: unknown };

interface TestBucketState {
  existingKeys: Set<string>;
  aborted: Array<{ key: string; uploadId: string }>;
  deleted: string[];
  abortBehavior: AbortBehavior;
}

const bucketState: TestBucketState = {
  existingKeys: new Set(),
  aborted: [],
  deleted: [],
  abortBehavior: { kind: "ok" },
};

function resetBucketState() {
  bucketState.existingKeys.clear();
  bucketState.aborted.length = 0;
  bucketState.deleted.length = 0;
  bucketState.abortBehavior = { kind: "ok" };
}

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
    const params = this.values as Array<
      null | number | bigint | string | Uint8Array
    >;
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

const mockBucket = {
  async head(key: string) {
    return bucketState.existingKeys.has(key) ? { key, size: 128 } : null;
  },
  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      async abort() {
        bucketState.aborted.push({ key, uploadId });
        if (bucketState.abortBehavior.kind === "throw") {
          throw bucketState.abortBehavior.error;
        }
      },
    };
  },
  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    bucketState.deleted.push(...list);
  },
};

const g = globalThis as Record<string, unknown>;
g.__VERIFY_ENV__ = { COURSE_PDFS: mockBucket };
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
        source: "export const study = globalThis.__VERIFY_STUDY__;",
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

const { deleteThread } = await import("@/lib/chat/store");
const { deleteAttachment } = await import("@/lib/chat/files");
const { abortMultipartUploadIfExists, UPLOAD_LEASE_MS } =
  await import("@/lib/chat/multipart");
const { isFinalsError } = await import("@/lib/finals/db");

assert.equal(UPLOAD_LEASE_MS, 60 * 60 * 1000);

const OWNER = "owner-1";

function seedThread(id: string) {
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Test', ?, ?)",
    )
    .run(id, OWNER, now, now);
}

function seedAttachment(opts: {
  id: string;
  threadId: string;
  status: string;
  createdAt: number;
  objectKey?: string;
  session?: {
    uploadId: string;
    state: string;
    leaseAt: number | null;
    createdAt?: number;
  };
}) {
  const objectKey = opts.objectKey ?? `private-chat/test/${opts.id}`;
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'notes.pdf', 'application/pdf', 1024, ?, ?, ?)",
    )
    .run(opts.id, opts.threadId, OWNER, objectKey, opts.status, opts.createdAt);
  if (opts.session) {
    sqlite
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        opts.id,
        opts.session.uploadId,
        opts.session.state,
        opts.session.createdAt ?? opts.createdAt,
        opts.session.leaseAt !== null ? "lease-tok" : null,
        opts.session.leaseAt,
      );
  }
  return objectKey;
}

function threadExists(id: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT id FROM chat_threads WHERE id=?").get(id),
  );
}

function attachmentExists(id: string): boolean {
  return Boolean(
    sqlite.prepare("SELECT id FROM chat_attachments WHERE id=?").get(id),
  );
}

async function expectStatus(fn: () => Promise<unknown>, status: number) {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    isFinalsError(caught),
    `Expected FinalsError, got ${String(caught)}`,
  );
  assert.equal(caught.status, status);
}

// 1. Active (< 1h) multipart uploads block deleteThread and deleteAttachment with HTTP 409
for (const state of ["part", "completing", "deleting"] as const) {
  resetBucketState();
  const now = Date.now();
  const threadId = `thread-active-mp-${state}`;
  const attId = `att-active-mp-${state}`;
  seedThread(threadId);
  seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: now - 5 * 60 * 1000,
    session: {
      uploadId: `upload-${state}`,
      state,
      leaseAt: now - 5 * 60 * 1000,
    },
  });
  await expectStatus(() => deleteThread(OWNER, threadId), 409);
  await expectStatus(() => deleteAttachment(threadId, OWNER, attId), 409);
  assert.equal(threadExists(threadId), true);
  assert.equal(attachmentExists(attId), true);
  assert.equal(bucketState.aborted.length, 0);
}

// 2. Active (< 1h) single-request upload (s.state IS NULL) blocks deleteThread with HTTP 409
{
  resetBucketState();
  const now = Date.now();
  const threadId = "thread-active-single";
  seedThread(threadId);
  seedAttachment({
    id: "att-active-single",
    threadId,
    status: "uploading",
    createdAt: now - 5 * 60 * 1000,
  });
  await expectStatus(() => deleteThread(OWNER, threadId), 409);
  assert.equal(threadExists(threadId), true);
}

// 3. Stale (>= 1h) multipart uploads (part, completing, deleting) are reclaimed by deleteThread and aborted in R2
for (const state of ["part", "completing", "deleting"] as const) {
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = `thread-stale-mp-${state}`;
  const attId = `att-stale-mp-${state}`;
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: `stale-upload-${state}`,
      state,
      leaseAt: staleAt,
    },
  });
  await deleteThread(OWNER, threadId);
  assert.equal(threadExists(threadId), false);
  assert.equal(attachmentExists(attId), false);
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: `stale-upload-${state}` },
  ]);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 4. Stale (>= 1h) single-request upload (s.state IS NULL) is reclaimed by deleteThread
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-stale-single";
  const attId = "att-stale-single";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
  });
  await deleteThread(OWNER, threadId);
  assert.equal(threadExists(threadId), false);
  assert.equal(attachmentExists(attId), false);
  assert.deepEqual(bucketState.aborted, []);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 5. Non-open session with lease_at IS NULL does not deadlock deleteThread
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-null-lease";
  const attId = "att-null-lease";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "upload-null-lease",
      state: "part",
      leaseAt: null,
    },
  });
  await deleteThread(OWNER, threadId);
  assert.equal(threadExists(threadId), false);
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: "upload-null-lease" },
  ]);
}

// 6. Existing R2 object (bucket.head returns object) skips abort in deleteThread and deleteAttachment
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-head-exists";
  const attId = "att-head-exists";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "upload-already-completed-in-r2",
      state: "completing",
      leaseAt: staleAt,
    },
  });
  bucketState.existingKeys.add(key);
  await deleteThread(OWNER, threadId);
  assert.equal(threadExists(threadId), false);
  assert.deepEqual(bucketState.aborted, []);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 7. Missing-upload errors (NoSuchUpload, code 10024, HTTP 404, $metadata 404, string, nested cause, not-found) are idempotent success
const missingErrors: unknown[] = [
  Object.assign(new Error("The specified multipart upload does not exist."), {
    name: "NoSuchUpload",
  }),
  Object.assign(new Error("R2Error: multipart upload missing (10024)"), {
    code: 10024,
  }),
  Object.assign(new Error("HTTP 404 Not Found"), { status: 404 }),
  new Error("Upload not found"),
  Object.assign(new Error("R2 error"), {
    $metadata: { httpStatusCode: 404 },
  }),
  "NoSuchUpload: multipart upload does not exist",
  new Error("Abort failed", {
    cause: Object.assign(new Error("Wrapped missing upload"), {
      code: "NoSuchUpload",
    }),
  }),
  new Error("Outer failure", {
    cause: new Error("Inner failure", {
      cause: "HTTP 404 Not Found",
    }),
  }),
];

for (const [idx, err] of missingErrors.entries()) {
  resetBucketState();
  bucketState.abortBehavior = { kind: "throw", error: err };
  await abortMultipartUploadIfExists(`key-${idx}`, `upload-${idx}`);
  assert.equal(bucketState.aborted.length, 1);
}

// 7a. deleteThread succeeds when R2 abort throws NoSuchUpload
{
  resetBucketState();
  const staleAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const threadId = "thread-expired-r2";
  const attId = "att-expired-r2";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "expired-r2-upload",
      state: "open",
      leaseAt: null,
    },
  });
  bucketState.abortBehavior = {
    kind: "throw",
    error: Object.assign(new Error("NoSuchUpload"), { code: 10024 }),
  };
  await deleteThread(OWNER, threadId);
  assert.equal(threadExists(threadId), false);
  assert.equal(attachmentExists(attId), false);
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: "expired-r2-upload" },
  ]);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 7b. deleteAttachment succeeds when R2 abort throws NoSuchUpload on a stale deleting session
{
  resetBucketState();
  const staleAt = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const threadId = "thread-expired-r2-att";
  const attId = "att-expired-r2-att";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "expired-r2-att-upload",
      state: "deleting",
      leaseAt: staleAt,
    },
  });
  bucketState.abortBehavior = {
    kind: "throw",
    error: Object.assign(
      new Error("The specified multipart upload does not exist."),
      {
        status: 404,
      },
    ),
  };
  await deleteAttachment(threadId, OWNER, attId);
  assert.equal(attachmentExists(attId), false);
  assert.equal(threadExists(threadId), true);
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: "expired-r2-att-upload" },
  ]);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 8. Transient R2 errors and authorization errors rethrow and roll back locks
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-r2-outage";
  const attId = "att-r2-outage";
  seedThread(threadId);
  seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "upload-r2-outage",
      state: "part",
      leaseAt: staleAt,
    },
  });
  const transientErr = Object.assign(new Error("Service Unavailable"), {
    status: 503,
  });
  bucketState.abortBehavior = { kind: "throw", error: transientErr };
  await assert.rejects(
    () => deleteThread(OWNER, threadId),
    /Service Unavailable/,
  );
  const threadRow = sqlite
    .prepare("SELECT active_run_id FROM chat_threads WHERE id=?")
    .get(threadId) as { active_run_id: string | null };
  assert.equal(threadRow.active_run_id, null);
  assert.equal(threadExists(threadId), true);

  await assert.rejects(
    () => deleteAttachment(threadId, OWNER, attId),
    /Service Unavailable/,
  );
  const sessionRow = sqlite
    .prepare(
      "SELECT state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id=?",
    )
    .get(attId) as {
    state: string;
    lease_token: string | null;
    lease_at: number | null;
  };
  assert.equal(sessionRow.state, "open");
  assert.equal(sessionRow.lease_token, null);
  assert.equal(sessionRow.lease_at, null);
  assert.equal(attachmentExists(attId), true);

  // Authorization error also rethrows
  bucketState.abortBehavior = {
    kind: "throw",
    error: Object.assign(new Error("AccessDenied"), { status: 403 }),
  };
  await assert.rejects(
    () => abortMultipartUploadIfExists("k", "u"),
    /AccessDenied/,
  );

  // Self-referential cause error does not overflow stack and still rethrows
  const selfRefError = new Error("Self-referential transient failure");
  (selfRefError as { cause?: unknown }).cause = selfRefError;
  bucketState.abortBehavior = { kind: "throw", error: selfRefError };
  await assert.rejects(
    () => abortMultipartUploadIfExists("k", "u"),
    /Self-referential transient failure/,
  );
}

console.log("Chat upload deletion recovery verification passed.");
