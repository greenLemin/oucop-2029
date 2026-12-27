import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import {
  runWithSubrequestBudget,
  SUBREQUEST_TARGET,
  subrequestCount,
  trackSubrequest,
} from "../lib/subrequest-budget";

type AbortBehavior =
  | { kind: "ok" }
  | { kind: "throw"; error: unknown };

type DeleteBehavior =
  | { kind: "ok" }
  | { kind: "throw"; error: unknown };

interface TestBucketState {
  existingKeys: Set<string>;
  objects: Map<string, Uint8Array>;
  headCalls: string[];
  getCalls: Array<{ key: string; options?: unknown }>;
  aborted: Array<{ key: string; uploadId: string }>;
  deleted: string[];
  deleteCalls: string[][];
  abortBehavior: AbortBehavior;
  deleteBehavior: DeleteBehavior;
  streamChunkSize: number;
  failNextDbBatch: Error | null;
  events: string[];
}

const bucketState: TestBucketState = {
  existingKeys: new Set(),
  objects: new Map(),
  headCalls: [],
  getCalls: [],
  aborted: [],
  deleted: [],
  deleteCalls: [],
  abortBehavior: { kind: "ok" },
  deleteBehavior: { kind: "ok" },
  streamChunkSize: 0,
  failNextDbBatch: null,
  events: [],
};

function resetBucketState() {
  bucketState.existingKeys.clear();
  bucketState.objects.clear();
  bucketState.headCalls.length = 0;
  bucketState.getCalls.length = 0;
  bucketState.aborted.length = 0;
  bucketState.deleted.length = 0;
  bucketState.deleteCalls.length = 0;
  bucketState.abortBehavior = { kind: "ok" };
  bucketState.deleteBehavior = { kind: "ok" };
  bucketState.streamChunkSize = 0;
  bucketState.failNextDbBatch = null;
  bucketState.events.length = 0;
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
    updated_at INTEGER NOT NULL,
    quota_tier TEXT GENERATED ALWAYS AS (
      CASE
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
        ELSE 'private-chat'
      END
    ) STORED NOT NULL,
    quota_account TEXT GENERATED ALWAYS AS (
      CASE
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:'
          THEN substr(owner_id, instr(substr(owner_id, 7), ':') + 15)
        ELSE owner_id
      END
    ) STORED NOT NULL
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
    created_at INTEGER NOT NULL,
    quota_tier TEXT GENERATED ALWAYS AS (
      CASE
        WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
        WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
        ELSE 'private-chat'
      END
    ) STORED NOT NULL,
    quota_account TEXT GENERATED ALWAYS AS (
      CASE
        WHEN user_id LIKE 'tutor:%' AND instr(substr(user_id, 7), ':') > 0 AND substr(user_id, instr(substr(user_id, 7), ':') + 7, 8) = 'account:'
          THEN substr(user_id, instr(substr(user_id, 7), ':') + 15)
        ELSE user_id
      END
    ) STORED NOT NULL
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
  CREATE TABLE chat_skills (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    slug TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    instructions TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    quota_tier TEXT GENERATED ALWAYS AS (
      CASE
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:' THEN 'tutor-account'
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 6) = 'guest:' THEN 'guest'
        ELSE 'private-chat'
      END
    ) STORED NOT NULL,
    quota_account TEXT GENERATED ALWAYS AS (
      CASE
        WHEN owner_id LIKE 'tutor:%' AND instr(substr(owner_id, 7), ':') > 0 AND substr(owner_id, instr(substr(owner_id, 7), ':') + 7, 8) = 'account:'
          THEN substr(owner_id, instr(substr(owner_id, 7), ':') + 15)
        ELSE owner_id
      END
    ) STORED NOT NULL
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

  async all<T = Record<string, unknown>>(metered = true) {
    if (metered) trackSubrequest();
    return this.execute<T>();
  }

  async run<T = Record<string, unknown>>(metered = true) {
    if (metered) trackSubrequest();
    return this.execute<T>();
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    trackSubrequest();
    const row = this.execute<T>().results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}

const mockStudy = {
  prepare: (sql: string) => new SqliteStatement(sql),
  batch: async <T = Record<string, unknown>>(items: SqliteStatement[]) => {
    trackSubrequest();
    if (bucketState.failNextDbBatch) {
      const err = bucketState.failNextDbBatch;
      bucketState.failNextDbBatch = null;
      throw err;
    }
    bucketState.events.push("db:batch");
    return Promise.all(
      items.map((item) =>
        "lockKey" in (item as unknown as Record<string, unknown>)
          ? Promise.resolve({
              results: [] as T[],
              meta: { changes: 0 },
              success: true,
            })
          : item.all<T>(false),
      ),
    );
  },
};

function bytesToStream(data: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  const step = chunkSize > 0 ? chunkSize : data.byteLength || 1;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const next = data.subarray(offset, Math.min(data.byteLength, offset + step));
      offset += next.byteLength;
      controller.enqueue(next);
    },
  });
}

const mockBucket = {
  async list(): Promise<R2Objects> {
    return { objects: [], truncated: false, delimitedPrefixes: [] };
  },
  async head(key: string) {
    bucketState.headCalls.push(key);
    return bucketState.existingKeys.has(key)
      ? ({ key, size: 128 } as unknown as R2Object)
      : null;
  },
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | string) {
    let bytes: Uint8Array;
    if (typeof body === "string") {
      bytes = new TextEncoder().encode(body);
    } else if (body instanceof Uint8Array) {
      bytes = body;
    } else {
      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        chunks.push(value);
        total += value.byteLength;
      }
      bytes = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, pos);
        pos += chunk.byteLength;
      }
    }
    bucketState.objects.set(key, bytes);
    bucketState.existingKeys.add(key);
    return { key, size: bytes.byteLength };
  },
  async get(
    key: string,
    options?: { range?: { offset?: number; length?: number } },
  ) {
    bucketState.getCalls.push({ key, options });
    const full = bucketState.objects.get(key);
    if (!full) return null;
    const offset = options?.range?.offset ?? 0;
    const length =
      options?.range?.length !== undefined
        ? Math.min(options.range.length, Math.max(0, full.byteLength - offset))
        : Math.max(0, full.byteLength - offset);
    const slice = full.subarray(offset, offset + length);
    return {
      key,
      size: slice.byteLength,
      body: bytesToStream(slice, bucketState.streamChunkSize),
      async arrayBuffer() {
        return slice.slice().buffer;
      },
      async text() {
        return new TextDecoder().decode(slice);
      },
    };
  },
  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      async abort() {
        bucketState.events.push(`r2:abort:${key}`);
        bucketState.aborted.push({ key, uploadId });
        if (bucketState.abortBehavior.kind === "throw") {
          throw bucketState.abortBehavior.error;
        }
      },
    };
  },
  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    bucketState.events.push(`r2:delete:${list.length}`);
    bucketState.deleteCalls.push([...list]);
    if (bucketState.deleteBehavior.kind === "throw") {
      throw bucketState.deleteBehavior.error;
    }
    for (const key of list) {
      bucketState.objects.delete(key);
      bucketState.existingKeys.delete(key);
    }
    bucketState.deleted.push(...list);
  },
};

const g = globalThis as Record<string, unknown>;
g.__VERIFY_ENV__ = { COURSE_PDFS: mockBucket };
g.__VERIFY_STUDY__ = mockStudy;
if (typeof g.FixedLengthStream === "undefined") {
  g.FixedLengthStream = class FixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
    constructor() {
      super();
    }
  };
}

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

const { createThread, deleteThread, purgeExpiredGuestChats } = await import("@/lib/chat/store");
const {
  deleteAttachment,
  purgeExpiredUploads,
  readAttachment,
  reserveAttachmentSlot,
  uploadAttachment,
} = await import("@/lib/chat/files");
const { abortMultipartUploadIfExists, completeMultipart, UPLOAD_LEASE_MS } = await import(
  "@/lib/chat/multipart"
);
const { uploadLeaseObjectKey } = await import("@/lib/chat/upload-lease");
const { DEFAULT_STORAGE_GC_LIMITS, sweepAbandonedChatUploads } = await import(
  "@/lib/storage-gc"
);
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
  assert.ok(isFinalsError(caught), `Expected FinalsError, got ${String(caught)}`);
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

// 6. deleteThread aborts incomplete multipart uploads directly without bucket.head() and deletes DB rows before R2
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-no-head";
  const attId = "att-no-head";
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
  assert.equal(bucketState.headCalls.length, 0, "deleteThread must not call bucket.head()");
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: "upload-already-completed-in-r2" },
  ]);
  assert.deepEqual(bucketState.deleted, [key]);
  assert.equal(bucketState.events[0], "db:batch", "DB batch runs before R2 abort/delete");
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
    error: Object.assign(new Error("The specified multipart upload does not exist."), {
      status: 404,
    }),
  };
  await deleteAttachment(threadId, OWNER, attId);
  assert.equal(attachmentExists(attId), false);
  assert.equal(threadExists(threadId), true);
  assert.deepEqual(bucketState.aborted, [
    { key, uploadId: "expired-r2-att-upload" },
  ]);
  assert.deepEqual(bucketState.deleted, [key]);
}

// 8. When db().batch() throws in deleteThread or deleteAttachment, no R2 calls run and locks roll back cleanly
{
  resetBucketState();
  const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
  const threadId = "thread-db-outage";
  const attId = "att-db-outage";
  seedThread(threadId);
  const key = seedAttachment({
    id: attId,
    threadId,
    status: "uploading",
    createdAt: staleAt,
    session: {
      uploadId: "upload-db-outage",
      state: "part",
      leaseAt: staleAt,
    },
  });
  bucketState.existingKeys.add(key);
  bucketState.failNextDbBatch = new Error("DB batch unavailable");
  await assert.rejects(() => deleteThread(OWNER, threadId), /DB batch unavailable/);
  const threadRow = sqlite
    .prepare("SELECT active_run_id FROM chat_threads WHERE id=?")
    .get(threadId) as { active_run_id: string | null };
  assert.equal(threadRow.active_run_id, null, "thread deleting lock rolled back");
  assert.equal(threadExists(threadId), true, "thread row preserved");
  assert.equal(attachmentExists(attId), true, "attachment row preserved");
  assert.equal(bucketState.aborted.length, 0, "no R2 abort on DB failure");
  assert.equal(bucketState.deleted.length, 0, "no R2 delete on DB failure");
  assert.equal(bucketState.existingKeys.has(key), true, "R2 object intact");

  bucketState.failNextDbBatch = new Error("DB batch unavailable");
  await assert.rejects(
    () => deleteAttachment(threadId, OWNER, attId),
    /DB batch unavailable/,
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
  assert.equal(sessionRow.state, "open", "upload session lock rolled back");
  assert.equal(sessionRow.lease_token, null);
  assert.equal(sessionRow.lease_at, null);
  assert.equal(attachmentExists(attId), true, "attachment row preserved");
  assert.equal(bucketState.aborted.length, 0, "no R2 abort on DB failure");
  assert.equal(bucketState.deleted.length, 0, "no R2 delete on DB failure");
  assert.equal(bucketState.existingKeys.has(key), true, "R2 object intact");

  // Authorization error still rethrows from abortMultipartUploadIfExists directly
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

// 9. R2 delete/abort errors after DB batch commits are logged without failing deleteAttachment or deleteThread
{
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  try {
    // 9a. deleteAttachment with multiple vector shards uses a single batched R2 delete call and survives R2 error
    resetBucketState();
    const threadId = "thread-r2-err-att";
    const attId = "att-r2-err";
    seedThread(threadId);
    const key = seedAttachment({
      id: attId,
      threadId,
      status: "ready",
      createdAt: Date.now() - 10_000,
    });
    sqlite
      .prepare("INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES (?, ?, ?)")
      .run("s1", attId, `${key}/vectors/qwen/0`);
    sqlite
      .prepare("INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES (?, ?, ?)")
      .run("s2", attId, `${key}/vectors/qwen/8`);
    sqlite
      .prepare("INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content) VALUES (?, ?, ?, ?)")
      .run("c1", attId, 0, "chunk text");
    bucketState.deleteBehavior = { kind: "throw", error: new Error("R2 delete 503") };

    await deleteAttachment(threadId, OWNER, attId);
    assert.equal(attachmentExists(attId), false, "attachment DB row remains deleted");
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks WHERE attachment_id=?").get(attId)?.n,
      0,
      "chunks deleted",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_vector_shards WHERE attachment_id=?").get(attId)?.n,
      0,
      "vector shards deleted",
    );
    assert.equal(bucketState.deleteCalls.length, 1, "single batched bucket().delete call for primary + shards");
    assert.deepEqual(bucketState.deleteCalls[0], [
      key,
      `${key}/vectors/qwen/0`,
      `${key}/vectors/qwen/8`,
    ]);
    assert.equal(bucketState.events[0], "db:batch", "DB batch committed before R2 delete");
    assert.ok(warnings.some((w) => w[0] === "chat_attachment_r2_delete_failed"), "R2 delete error logged");

    // 9b. deleteThread survives R2 abort & delete errors after DB commit
    warnings.length = 0;
    resetBucketState();
    const staleAt = Date.now() - UPLOAD_LEASE_MS - 60_000;
    const threadId2 = "thread-r2-err-thread";
    const attId2 = "att-r2-err-thread";
    seedThread(threadId2);
    seedAttachment({
      id: attId2,
      threadId: threadId2,
      status: "uploading",
      createdAt: staleAt,
      session: {
        uploadId: "up-r2-err",
        state: "part",
        leaseAt: staleAt,
      },
    });
    bucketState.abortBehavior = { kind: "throw", error: Object.assign(new Error("R2 abort 503"), { status: 503 }) };
    bucketState.deleteBehavior = { kind: "throw", error: new Error("R2 delete 503") };
    await deleteThread(OWNER, threadId2);
    assert.equal(threadExists(threadId2), false, "thread DB row remains deleted");
    assert.equal(attachmentExists(attId2), false, "attachment DB row remains deleted");
    assert.ok(warnings.some((w) => w[0] === "chat_thread_multipart_abort_failed"), "R2 abort error logged");
    assert.ok(warnings.some((w) => w[0] === "chat_thread_r2_delete_failed"), "R2 delete error logged");
    const retainedThreadSession = sqlite
      .prepare(
        "SELECT upload_id, state, lease_token FROM chat_upload_sessions WHERE attachment_id=?",
      )
      .get(attId2) as {
      upload_id: string;
      state: string;
      lease_token: string | null;
    };
    assert.equal(retainedThreadSession.upload_id, "up-r2-err", "failed abort retains upload id");
    assert.equal(retainedThreadSession.state, "deleting");
    assert.equal(
      uploadLeaseObjectKey(retainedThreadSession.lease_token),
      `private-chat/test/${attId2}`,
      "retained session keeps object key for GC abort retry",
    );

    // 9c. uploadAttachment catch block deletes DB chunks + attachment row first, then guards R2 delete
    warnings.length = 0;
    resetBucketState();
    const uploadThread = "thread-upload-cleanup";
    seedThread(uploadThread);
    // Simulate indexTextAttachment failing after chunks were written, and R2 delete throwing during cleanup
    const payload = "hello world text";
    const req = new Request("http://localhost/api/chat/threads/t/attachments?name=notes.txt", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": String(Buffer.byteLength(payload)),
      },
      body: payload,
    });
    // Fail the DB batch inside indexTextAttachment (1st batch call), then let catch block's db().batch() succeed,
    // while R2 delete throws!
    bucketState.failNextDbBatch = new Error("Simulated indexing DB failure");
    bucketState.deleteBehavior = { kind: "throw", error: new Error("R2 cleanup 503") };
    await assert.rejects(
      () => uploadAttachment(req, uploadThread, OWNER, "private-chat"),
      /Simulated indexing DB failure/,
    );
    const remainingAtts = sqlite
      .prepare("SELECT COUNT(*) AS n FROM chat_attachments WHERE thread_id=?")
      .get(uploadThread) as { n: number };
    const remainingChunks = sqlite
      .prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks")
      .get() as { n: number };
    assert.equal(remainingAtts.n, 0, "uploadAttachment catch removed chat_attachments row despite R2 error");
    assert.equal(remainingChunks.n, 0, "uploadAttachment catch removed chat_attachment_chunks despite R2 error");
    assert.ok(warnings.some((w) => w[0] === "chat_upload_r2_cleanup_failed"), "upload R2 cleanup error logged");
  } finally {
    console.warn = origWarn;
  }
}

// 10. readAttachment stream-peek sniffing and single-GET behavior
{
  const readThread = "thread-read-sniff";
  seedThread(readThread);

  const seedReadFile = (
    id: string,
    name: string,
    mime: string,
    bytes: Uint8Array,
    prefix = "private-chat/read",
  ) => {
    const key = `${prefix}/${id}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?)",
      )
      .run(id, readThread, OWNER, name, mime, bytes.byteLength, key, Date.now());
    bucketState.objects.set(key, bytes);
    return key;
  };

  // 10a. Non-inline extensions (.txt, .md, .csv, .docx, .pptx) -> 1 GET, application/octet-stream, attachment disposition
  for (const ext of ["txt", "md", "csv", "docx", "pptx"]) {
    resetBucketState();
    const content = new TextEncoder().encode(`sample ${ext} content 1234567890`);
    const id = `att-noninline-${ext}`;
    seedReadFile(id, `doc.${ext}`, "application/octet-stream", content);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 200);
    assert.equal(bucketState.getCalls.length, 1, `.${ext} uses exactly 1 R2 GET`);
    assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.match(res.headers.get("Content-Disposition") ?? "", /^attachment;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), content);
  }

  // 10b. download=1 on PDF -> 1 GET, skips sniffing, application/octet-stream, attachment disposition
  {
    resetBucketState();
    const pdfBytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const id = "att-pdf-download";
    seedReadFile(id, "slides.pdf", "application/pdf", pdfBytes);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}?download=1`),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 200);
    assert.equal(bucketState.getCalls.length, 1, "download=1 uses exactly 1 R2 GET");
    assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
    assert.match(res.headers.get("Content-Disposition") ?? "", /^attachment;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), pdfBytes);
  }

  // 10c. Full-object inline reads (including multi-chunk 3-byte stream) -> 1 GET, verified MIME, byte-identical body
  const inlineCases: Array<{ ext: string; expectedMime: string; bytes: Uint8Array }> = [
    { ext: "pdf", expectedMime: "application/pdf", bytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 65, 66, 67, 68, 69, 70, 71, 72, 73]) },
    { ext: "png", expectedMime: "image/png", bytes: new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 99, 100]) },
    { ext: "jpg", expectedMime: "image/jpeg", bytes: new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 2, 3]) },
    { ext: "gif", expectedMime: "image/gif", bytes: new Uint8Array([71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0, 59]) },
    { ext: "webp", expectedMime: "image/webp", bytes: new Uint8Array([82, 73, 70, 70, 20, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 32, 1, 2]) },
    { ext: "mp4", expectedMime: "video/mp4", bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0, 9, 9]) },
    { ext: "mov", expectedMime: "video/quicktime", bytes: new Uint8Array([0, 0, 0, 20, 102, 116, 121, 112, 113, 116, 32, 32, 0, 0, 0, 0, 7, 8]) },
    { ext: "webm", expectedMime: "video/webm", bytes: new Uint8Array([26, 69, 223, 163, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]) },
  ];
  for (const tc of inlineCases) {
    resetBucketState();
    bucketState.streamChunkSize = 3; // force multiple small chunks across the 16-byte peek boundary
    const id = `att-inline-${tc.ext}`;
    seedReadFile(id, `sample.${tc.ext}`, tc.expectedMime, tc.bytes);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 200);
    assert.equal(bucketState.getCalls.length, 1, `.${tc.ext} full-object read uses exactly 1 R2 GET`);
    assert.equal(res.headers.get("Content-Type"), tc.expectedMime);
    assert.equal(res.headers.get("Content-Length"), String(tc.bytes.byteLength));
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.match(res.headers.get("Content-Disposition") ?? "", /^inline;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), tc.bytes, `.${tc.ext} body is byte-identical`);
  }

  // 10d. Spoofed PDF magic bytes -> 1 GET, fails closed to application/octet-stream + attachment
  {
    resetBucketState();
    const spoofed = new TextEncoder().encode("<html><script>alert(1)</script></html>");
    const id = "att-spoofed-pdf";
    seedReadFile(id, "evil.pdf", "application/pdf", spoofed);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 200);
    assert.equal(bucketState.getCalls.length, 1);
    assert.equal(res.headers.get("Content-Type"), "application/octet-stream");
    assert.match(res.headers.get("Content-Disposition") ?? "", /^attachment;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), spoofed);
  }

  // 10e. Non-zero range read (offset > 0) on inline-sniffable file -> 2 GETs (range + 16-byte prefix fallback)
  {
    resetBucketState();
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 10, 20, 30, 40, 50, 60]);
    const id = "att-mp4-seek";
    seedReadFile(id, "lecture.mp4", "video/mp4", mp4Bytes);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`, {
        headers: { range: "bytes=12-17" },
      }),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 206);
    assert.equal(bucketState.getCalls.length, 2, "offset > 0 inline read uses 2 R2 GETs");
    assert.equal(res.headers.get("Content-Type"), "video/mp4");
    assert.equal(res.headers.get("Content-Range"), `bytes 12-17/${mp4Bytes.byteLength}`);
    assert.equal(res.headers.get("Content-Length"), "6");
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), mp4Bytes.subarray(12, 18));
  }

  // 10f. Short range reads starting at offset 0 fetch the separate 16-byte prefix for sniffing
  const shortRangeCases: Array<{
    ext: string;
    name: string;
    mime: string;
    range: string;
    length: number;
    bytes: Uint8Array;
    expectedLength: number;
  }> = [
    {
      ext: "pdf-0-0",
      name: "slides.pdf",
      mime: "application/pdf",
      range: "bytes=0-0",
      length: 1,
      bytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 65, 66, 67, 68, 69, 70, 71, 72, 73]),
      expectedLength: 1,
    },
    {
      ext: "pdf-0-7",
      name: "slides.pdf",
      mime: "application/pdf",
      range: "bytes=0-7",
      length: 8,
      bytes: new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 65, 66, 67, 68, 69]),
      expectedLength: 8,
    },
    {
      ext: "mp4-0-7",
      name: "lecture.mp4",
      mime: "video/mp4",
      range: "bytes=0-7",
      length: 8,
      bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 2, 0]),
      expectedLength: 8,
    },
  ];
  for (const tc of shortRangeCases) {
    resetBucketState();
    const id = `att-short-range-${tc.ext}`;
    seedReadFile(id, tc.name, tc.mime, tc.bytes);
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`, {
        headers: { range: tc.range },
      }),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 206);
    assert.equal(bucketState.getCalls.length, 2, "offset 0 short range uses ranged GET + 16-byte prefix fallback");
    assert.deepEqual(bucketState.getCalls[1]?.options, {
      range: { offset: 0, length: Math.min(16, tc.bytes.byteLength) },
    });
    assert.equal(res.headers.get("Content-Type"), tc.mime);
    assert.equal(res.headers.get("Content-Range"), `bytes 0-${tc.length - 1}/${tc.bytes.byteLength}`);
    assert.equal(res.headers.get("Content-Length"), String(tc.expectedLength));
    assert.match(res.headers.get("Content-Disposition") ?? "", /^inline;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), tc.bytes.subarray(0, tc.length));
  }

  // 10g. tutor-chat/ objects reconstruct through stream-peek inline reads
  {
    resetBucketState();
    const bytes = new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55, 10, 1, 2, 3, 4, 5, 6, 7]);
    const id = "att-tutor-prefix";
    const key = seedReadFile(id, "tutor.pdf", "application/pdf", bytes, "tutor-chat/read");
    assert.ok(key.startsWith("tutor-chat/"));
    const res = await readAttachment(
      new Request(`http://localhost/api/chat/threads/${readThread}/attachments/${id}`),
      readThread,
      OWNER,
      id,
    );
    assert.equal(res.status, 200);
    assert.equal(bucketState.getCalls.length, 1);
    assert.equal(res.headers.get("Content-Type"), "application/pdf");
    assert.match(res.headers.get("Content-Disposition") ?? "", /^inline;/);
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
  }
}

// 11. Failed multipart aborts retain retryable session rows and GC completes the abort
{
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);
  const logger = {
    log: () => {},
    warn: (...args: unknown[]) => warnings.push(args),
    error: (...args: unknown[]) => warnings.push(args),
  };
  sqlite.exec("DELETE FROM chat_upload_sessions");
  try {
    // 11a. deleteAttachment keeps deleting session after abort failure, then GC retries It
    resetBucketState();
    const now = Date.now();
    const threadId = "thread-delete-attach-retry";
    const attId = "att-delete-attach-retry";
    seedThread(threadId);
    const key = seedAttachment({
      id: attId,
      threadId,
      status: "uploading",
      createdAt: now - 2 * UPLOAD_LEASE_MS,
      session: {
        uploadId: "up-delete-attach-retry",
        state: "part",
        leaseAt: now - UPLOAD_LEASE_MS - 1000,
        createdAt: now - 2 * UPLOAD_LEASE_MS,
      },
    });
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(new Error("R2 abort 503"), { status: 503 }),
    };
    await deleteAttachment(threadId, OWNER, attId);
    assert.equal(attachmentExists(attId), false, "DB attachment row deleted first even when abort fails");
    assert.equal(bucketState.events[0], "db:batch", "DB batch still commits before R2 abort");
    const retained = sqlite
      .prepare(
        "SELECT upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id=?",
      )
      .get(attId) as {
      upload_id: string;
      state: string;
      lease_token: string | null;
      lease_at: number | null;
    };
    assert.ok(retained, "failed deleteAttachment keeps upload session row");
    assert.equal(retained.upload_id, "up-delete-attach-retry");
    assert.equal(retained.state, "deleting");
    assert.equal(uploadLeaseObjectKey(retained.lease_token), key);
    assert.ok(typeof retained.lease_at === "number");
    assert.equal(bucketState.aborted.length, 1, "failed deleteAttachment attempted abort once");
    bucketState.aborted.length = 0;

    const futureNow = retained.lease_at + UPLOAD_LEASE_MS + 1000;
    const dry = await sweepAbandonedChatUploads(
      mockStudy,
      mockBucket,
      futureNow,
      true,
      DEFAULT_STORAGE_GC_LIMITS,
      logger,
    );
    assert.equal(dry.sessionsAborted, 1, "dry-run sees retained abort");
    assert.equal(bucketState.aborted.length, 0, "dry-run does not abort R2");

    bucketState.abortBehavior = { kind: "ok" };
    const live = await sweepAbandonedChatUploads(
      mockStudy,
      mockBucket,
      futureNow,
      false,
      DEFAULT_STORAGE_GC_LIMITS,
      logger,
    );
    assert.equal(live.sessionsAborted, 1);
    assert.equal(live.sessionsDeleted, 1);
    assert.deepEqual(bucketState.aborted, [
      { key, uploadId: "up-delete-attach-retry" },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(attId)?.n,
      0,
      "successful GC retry removes retained session",
    );

    // 11b. deleteThread keeps deleting session after abort failure, then GC retries it
    resetBucketState();
    const threadId2 = "thread-delete-thread-retry";
    const attId2 = "att-delete-thread-retry";
    seedThread(threadId2);
    const key2 = seedAttachment({
      id: attId2,
      threadId: threadId2,
      status: "uploading",
      createdAt: now - 2 * UPLOAD_LEASE_MS,
      session: {
        uploadId: "up-delete-thread-retry",
        state: "part",
        leaseAt: now - UPLOAD_LEASE_MS - 1000,
        createdAt: now - 2 * UPLOAD_LEASE_MS,
      },
    });
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(new Error("R2 abort 503"), { status: 503 }),
    };
    await deleteThread(OWNER, threadId2);
    assert.equal(threadExists(threadId2), false);
    assert.equal(attachmentExists(attId2), false);
    const retained2 = sqlite
      .prepare(
        "SELECT upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id=?",
      )
      .get(attId2) as {
      upload_id: string;
      state: string;
      lease_token: string | null;
      lease_at: number | null;
    };
    assert.ok(retained2, "failed deleteThread keeps upload session row");
    assert.equal(retained2.upload_id, "up-delete-thread-retry");
    assert.equal(retained2.state, "deleting");
    assert.equal(uploadLeaseObjectKey(retained2.lease_token), key2);
    assert.ok(typeof retained2.lease_at === "number");
    assert.equal(bucketState.aborted.length, 1, "failed deleteThread attempted abort once");
    bucketState.aborted.length = 0;

    bucketState.abortBehavior = { kind: "ok" };
    const futureNow2 = retained2.lease_at + UPLOAD_LEASE_MS + 1000;
    const live2 = await sweepAbandonedChatUploads(
      mockStudy,
      mockBucket,
      futureNow2,
      false,
      DEFAULT_STORAGE_GC_LIMITS,
      logger,
    );
    assert.equal(live2.sessionsAborted, 1);
    assert.equal(live2.sessionsDeleted, 1);
    assert.deepEqual(bucketState.aborted, [
      { key: key2, uploadId: "up-delete-thread-retry" },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(attId2)?.n,
      0,
      "successful GC retry removes retained thread upload session",
    );

    // 11c. cleanupRejectedCompletion (HTTP 429 in completeMultipart) retains encoded deleting lease on abort failure, then GC retries it
    warnings.length = 0;
    resetBucketState();
    const guestOwner = "tutor:c1:guest:g-reject-retry";
    const guestThread = "thread-reject-retry";
    const rejectNow = Date.now();
    sqlite
      .prepare(
        "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Guest', ?, ?)",
      )
      .run(guestThread, guestOwner, rejectNow, rejectNow);
    // Seed 5 ready attachments (GUEST_MAX_FILES = 5) so the 6th hits HTTP 429 in assertCompletionQuota
    for (let i = 0; i < 5; i++) {
      sqlite
        .prepare(
          "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'f.pdf', 'application/pdf', 128, ?, 'ready', ?)",
        )
        .run(`att-quota-fill-${i}`, guestThread, guestOwner, `guest-chat/g/${i}`, rejectNow);
    }
    const rejectedAttId = "att-rejected-abort-fail";
    const rejectedKey = `guest-chat/g/${rejectedAttId}`;
    const rejectedShardKey = `${rejectedKey}/vectors/qwen/0`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'over.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
      )
      .run(rejectedAttId, guestThread, guestOwner, rejectedKey, rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'open', ?, NULL, NULL)",
      )
      .run(rejectedAttId, "up-rejected-abort-fail", rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')",
      )
      .run(rejectedAttId);
    sqlite
      .prepare(
        "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content) VALUES ('c-rej', ?, 0, 'chunk')",
      )
      .run(rejectedAttId);
    sqlite
      .prepare(
        "INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES ('s-rej', ?, ?)",
      )
      .run(rejectedAttId, rejectedShardKey);
    bucketState.existingKeys.add(rejectedShardKey);
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(new Error("R2 abort 503"), { status: 503 }),
    };

    await expectStatus(
      () => completeMultipart(guestThread, guestOwner, rejectedAttId, "guest"),
      429,
    );
    assert.equal(attachmentExists(rejectedAttId), false, "rejected completion deletes attachment DB row");
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_upload_parts WHERE attachment_id=?").get(rejectedAttId)?.n,
      0,
      "rejected completion deletes upload parts",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks WHERE attachment_id=?").get(rejectedAttId)?.n,
      0,
      "rejected completion deletes attachment chunks",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_vector_shards WHERE attachment_id=?").get(rejectedAttId)?.n,
      0,
      "rejected completion deletes vector shard rows",
    );
    assert.ok(bucketState.deleted.includes(rejectedKey), "rejected completion deletes primary object key");
    assert.ok(bucketState.deleted.includes(rejectedShardKey), "rejected completion deletes shard object key");
    assert.ok(
      warnings.some((w) => w[0] === "chat_upload_rejected_multipart_abort_failed"),
      "rejected completion logs multipart abort failure warning",
    );

    const retainedRejected = sqlite
      .prepare(
        "SELECT upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id=?",
      )
      .get(rejectedAttId) as {
      upload_id: string;
      state: string;
      lease_token: string | null;
      lease_at: number | null;
    };
    assert.ok(retainedRejected, "failed abort in cleanupRejectedCompletion retains upload session row");
    assert.equal(retainedRejected.upload_id, "up-rejected-abort-fail");
    assert.equal(retainedRejected.state, "deleting", "releaseUpload must not overwrite retained deleting lease");
    assert.equal(uploadLeaseObjectKey(retainedRejected.lease_token), rejectedKey, "retained lease encodes objectKey");
    assert.ok(typeof retainedRejected.lease_at === "number");
    assert.equal(bucketState.aborted.length, 1, "cleanupRejectedCompletion attempted abort once");
    bucketState.aborted.length = 0;

    bucketState.abortBehavior = { kind: "ok" };
    const futureRejectedNow = retainedRejected.lease_at + UPLOAD_LEASE_MS + 1000;
    const gcRejected = await sweepAbandonedChatUploads(
      mockStudy,
      mockBucket,
      futureRejectedNow,
      false,
      DEFAULT_STORAGE_GC_LIMITS,
      logger,
    );
    assert.equal(gcRejected.sessionsAborted, 1);
    assert.equal(gcRejected.sessionsDeleted, 1);
    assert.deepEqual(bucketState.aborted, [
      { key: rejectedKey, uploadId: "up-rejected-abort-fail" },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(rejectedAttId)?.n,
      0,
      "GC retry removes retained rejected-completion session after abort succeeds",
    );

    // 11d. cleanupRejectedCompletion deletes upload session immediately when R2 abort succeeds
    warnings.length = 0;
    resetBucketState();
    const rejectedOkId = "att-rejected-abort-ok";
    const rejectedOkKey = `guest-chat/g/${rejectedOkId}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'over2.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
      )
      .run(rejectedOkId, guestThread, guestOwner, rejectedOkKey, rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'open', ?, NULL, NULL)",
      )
      .run(rejectedOkId, "up-rejected-abort-ok", rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')",
      )
      .run(rejectedOkId);

    await expectStatus(
      () => completeMultipart(guestThread, guestOwner, rejectedOkId, "guest"),
      429,
    );
    assert.equal(attachmentExists(rejectedOkId), false);
    assert.deepEqual(bucketState.aborted, [
      { key: rejectedOkKey, uploadId: "up-rejected-abort-ok" },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(rejectedOkId)?.n,
      0,
      "successful abort in cleanupRejectedCompletion deletes upload session immediately",
    );
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = origWarn;
  }
}

// 12. Batched R2 deletes in purgeExpiredUploads & budgeted inline early exit
{
  const now = Date.now();
  const staleUploadAt = now - UPLOAD_LEASE_MS - 60_000;
  const expiredThreadAt = now - 8 * 24 * 60 * 60 * 1000;

  // 12a. purgeExpiredUploads batches attachment + vector shard keys into one R2 delete call per stale upload
  resetBucketState();
  const batchOwner = "tutor:pda:guest:batch-r2";
  const batchThread = "thread-batch-r2";
  sqlite
    .prepare("INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Batch R2', ?, ?)")
    .run(batchThread, batchOwner, now, now);

  // One direct stale upload (state === null) with 3 vector shards
  const directId = "att-stale-direct-batch";
  const directKey = `guest-chat/batch/${directId}`;
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'd.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
    )
    .run(directId, batchThread, batchOwner, directKey, staleUploadAt);
  bucketState.existingKeys.add(directKey);
  for (let i = 0; i < 3; i++) {
    const sk = `${directKey}/vectors/qwen/${i}`;
    sqlite
      .prepare("INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES (?, ?, ?)")
      .run(`sh-d-${i}`, directId, sk);
    bucketState.existingKeys.add(sk);
  }

  // One multipart stale upload (state === 'open') with 3 vector shards
  const mpId = "att-stale-mp-batch";
  const mpKey = `guest-chat/batch/${mpId}`;
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'm.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
    )
    .run(mpId, batchThread, batchOwner, mpKey, staleUploadAt + 1);
  sqlite
    .prepare(
      "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'open', ?, NULL, NULL)",
    )
    .run(mpId, "up-stale-mp-batch", staleUploadAt + 1);
  for (let i = 0; i < 3; i++) {
    const sk = `${mpKey}/vectors/qwen/${i}`;
    sqlite
      .prepare("INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES (?, ?, ?)")
      .run(`sh-m-${i}`, mpId, sk);
    bucketState.existingKeys.add(sk);
  }

  const purged = await purgeExpiredUploads("guest", now, 5);
  assert.equal(purged, 2);
  assert.equal(
    bucketState.deleteCalls.length,
    2,
    "each stale upload must batch its attachment and all vector shard keys into one R2 delete call",
  );
  assert.equal(bucketState.deleteCalls[0]?.length, 4, "direct stale upload deletes 1 attachment + 3 shards in 1 call");
  assert.equal(bucketState.deleteCalls[1]?.length, 4, "multipart stale upload deletes 1 attachment + 3 shards in 1 call");

  // 12b. purgeExpiredUploads exits early when remaining subrequest budget is tight
  resetBucketState();
  for (let i = 0; i < 6; i++) {
    const id = `att-budget-stale-${i}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 's.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
      )
      .run(id, batchThread, batchOwner, `guest-chat/budget/${id}`, staleUploadAt + i);
  }
  const earlyExitPurged = await runWithSubrequestBudget(async () => {
    trackSubrequest(SUBREQUEST_TARGET - 12); // only 12 left; reserve=6 leaves 6 < UPLOAD_PURGE_ROW_BUDGET
    const count = await purgeExpiredUploads("guest", now, 5);
    assert.ok(subrequestCount() <= SUBREQUEST_TARGET);
    return count;
  });
  assert.equal(earlyExitPurged, 0, "purgeExpiredUploads must exit early without querying when budget is below reserve + row cost");

  // 12c. Guest createThread stays below SUBREQUEST_TARGET (48) even when 6 expired guest threads exist
  resetBucketState();
  for (let i = 0; i < 6; i++) {
    const tid = `gt-backlog-${i}`;
    const gOwner = `tutor:pda:guest:backlog-${i}`;
    sqlite
      .prepare("INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Old', ?, ?)")
      .run(tid, gOwner, expiredThreadAt + i, expiredThreadAt + i);
    const aid = `att-backlog-${i}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'old.pdf', 'application/pdf', 1024, ?, 'ready', ?)",
      )
      .run(aid, tid, gOwner, `guest-chat/backlog/${aid}`, expiredThreadAt + i);
    sqlite
      .prepare("INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES (?, ?, ?)")
      .run(`sh-bl-${i}`, aid, `guest-chat/backlog/${aid}/vectors/qwen/0`);
  }
  const createThreadSubrequests = await runWithSubrequestBudget(async () => {
    const created = await createThread("tutor:pda:guest:fresh-creator", "Fresh chat", "guest");
    assert.ok(created.id);
    return subrequestCount();
  });
  assert.ok(
    createThreadSubrequests < SUBREQUEST_TARGET,
    `guest createThread must stay below ${SUBREQUEST_TARGET} subrequests under expiry backlog (got ${createThreadSubrequests})`,
  );

  // 12d. purgeExpiredGuestChats exits early under tight subrequest budget
  const earlyGuestPurged = await runWithSubrequestBudget(async () => {
    trackSubrequest(SUBREQUEST_TARGET - 10);
    const count = await purgeExpiredGuestChats();
    assert.ok(subrequestCount() <= SUBREQUEST_TARGET);
    return count;
  });
  assert.equal(earlyGuestPurged, 0, "purgeExpiredGuestChats must exit early when budget cannot cover reserve + deleteThread");

  // 12e. Guest reserveAttachmentSlot stays below SUBREQUEST_TARGET (48) when 5+ stale uploads & expired threads exist
  resetBucketState();
  const reserveOwner = "tutor:pda:guest:fresh-uploader";
  const reserveThread = "thread-fresh-uploader";
  sqlite
    .prepare("INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Uploader', ?, ?)")
    .run(reserveThread, reserveOwner, now, now);
  for (let i = 0; i < 6; i++) {
    const id = `att-reserve-stale-${i}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'stale.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
      )
      .run(id, reserveThread, reserveOwner, `guest-chat/reserve/${id}`, staleUploadAt + i);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'open', ?, NULL, NULL)",
      )
      .run(id, `up-reserve-stale-${i}`, staleUploadAt + i);
  }
  const reserveSubrequests = await runWithSubrequestBudget(async () => {
    const slot = await reserveAttachmentSlot({
      thread: reserveThread,
      user: reserveOwner,
      name: "study.pdf",
      mime: "application/pdf",
      size: 2048,
      tier: "guest",
      signedInLimitMessage: "Limit reached.",
    });
    assert.ok(slot.id);
    return subrequestCount();
  });
  assert.ok(
    reserveSubrequests < SUBREQUEST_TARGET,
    `guest reserveAttachmentSlot must stay below ${SUBREQUEST_TARGET} subrequests under stale upload backlog (got ${reserveSubrequests})`,
  );
}

console.log("Chat upload deletion recovery verification passed.");
