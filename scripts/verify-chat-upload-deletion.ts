import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import {
  runWithSubrequestBudget,
  subrequestCount,
  SUBREQUEST_TARGET,
  trackSubrequest,
} from "@/lib/subrequest-budget";

type AbortBehavior =
  | { kind: "ok" }
  | { kind: "throw"; error: unknown };

type DeleteBehavior =
  | { kind: "ok" }
  | { kind: "throw"; error: unknown };

type UploadPartBehavior =
  | { kind: "ok" }
  | { kind: "throw"; onPart: number; error: unknown };

type CompleteBehavior =
  | { kind: "ok" }
  | { kind: "throw"; error: unknown };

interface TestBucketState {
  existingKeys: Set<string>;
  objects: Map<string, Uint8Array>;
  headCalls: string[];
  getCalls: Array<{ key: string; options?: unknown }>;
  createdMultiparts: Array<{ key: string; uploadId: string }>;
  uploadedParts: Array<{ key: string; uploadId: string; partNumber: number; size: number }>;
  completedMultiparts: Array<{ key: string; uploadId: string; parts: number }>;
  aborted: Array<{ key: string; uploadId: string }>;
  deleted: string[];
  deleteCalls: string[][];
  abortBehavior: AbortBehavior;
  deleteBehavior: DeleteBehavior;
  uploadPartBehavior: UploadPartBehavior;
  completeBehavior: CompleteBehavior;
  onUploadPart: ((info: { key: string; uploadId: string; partNumber: number }) => void) | null;
  streamChunkSize: number;
  failNextDbBatch: Error | null;
  failNextSessionInsert: Error | null;
  onBeforeDbBatch: ((items: SqliteStatement[]) => void) | null;
  events: string[];
}

const bucketState: TestBucketState = {
  existingKeys: new Set(),
  objects: new Map(),
  headCalls: [],
  getCalls: [],
  createdMultiparts: [],
  uploadedParts: [],
  completedMultiparts: [],
  aborted: [],
  deleted: [],
  deleteCalls: [],
  abortBehavior: { kind: "ok" },
  deleteBehavior: { kind: "ok" },
  uploadPartBehavior: { kind: "ok" },
  completeBehavior: { kind: "ok" },
  onUploadPart: null,
  streamChunkSize: 0,
  failNextDbBatch: null,
  failNextSessionInsert: null,
  onBeforeDbBatch: null,
  events: [],
};

let multipartSeq = 0;

function resetBucketState() {
  bucketState.existingKeys.clear();
  bucketState.objects.clear();
  bucketState.headCalls.length = 0;
  bucketState.getCalls.length = 0;
  bucketState.createdMultiparts.length = 0;
  bucketState.uploadedParts.length = 0;
  bucketState.completedMultiparts.length = 0;
  bucketState.aborted.length = 0;
  bucketState.deleted.length = 0;
  bucketState.deleteCalls.length = 0;
  bucketState.abortBehavior = { kind: "ok" };
  bucketState.deleteBehavior = { kind: "ok" };
  bucketState.uploadPartBehavior = { kind: "ok" };
  bucketState.completeBehavior = { kind: "ok" };
  bucketState.onUploadPart = null;
  bucketState.streamChunkSize = 0;
  bucketState.failNextDbBatch = null;
  bucketState.failNextSessionInsert = null;
  bucketState.onBeforeDbBatch = null;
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
    if (
      bucketState.failNextSessionInsert &&
      /INSERT\s+INTO\s+chat_upload_sessions/i.test(this.sql)
    ) {
      const err = bucketState.failNextSessionInsert;
      bucketState.failNextSessionInsert = null;
      throw err;
    }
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

  async all<T = Record<string, unknown>>(track = true) {
    if (track) trackSubrequest();
    return this.execute<T>();
  }

  async run<T = Record<string, unknown>>() {
    trackSubrequest();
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
    bucketState.onBeforeDbBatch?.(items);
    if (bucketState.failNextDbBatch) {
      const err = bucketState.failNextDbBatch;
      bucketState.failNextDbBatch = null;
      throw err;
    }
    bucketState.events.push("db:batch");
    let gatePassed = true;
    for (const item of items) {
      const candidate = item as unknown as { gate?: SqliteStatement };
      if (candidate.gate instanceof SqliteStatement) {
        const gateResult = await candidate.gate.all(false);
        gatePassed = gateResult.results.length > 0;
        break;
      }
    }
    const out: Array<{ results: T[]; meta: { changes: number }; success: boolean }> = [];
    for (const item of items) {
      const candidate = item as unknown as Record<string, unknown>;
      if ("lockKey" in candidate || "gate" in candidate) {
        out.push({
          results: [] as T[],
          meta: { changes: 0 },
          success: true,
        });
        continue;
      }
      if (!gatePassed && !/^\s*select\s/i.test(item.sql)) {
        out.push({
          results: [] as T[],
          meta: { changes: 0 },
          success: true,
        });
        continue;
      }
      out.push(await item.all<T>(false));
    }
    return out;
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
  async createMultipartUpload(key: string) {
    const uploadId = `mp-upload-${++multipartSeq}`;
    bucketState.events.push(`r2:create-multipart:${key}`);
    bucketState.createdMultiparts.push({ key, uploadId });
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, value: Uint8Array | ArrayBuffer | ReadableStream<Uint8Array>) {
        bucketState.onUploadPart?.({ key, uploadId, partNumber });
        const size =
          value instanceof Uint8Array
            ? value.byteLength
            : value instanceof ArrayBuffer
              ? value.byteLength
              : 0;
        bucketState.uploadedParts.push({ key, uploadId, partNumber, size });
        if (
          bucketState.uploadPartBehavior.kind === "throw" &&
          bucketState.uploadPartBehavior.onPart === partNumber
        ) {
          throw bucketState.uploadPartBehavior.error;
        }
        return { partNumber, etag: `etag-${partNumber}` };
      },
      async complete(uploadedParts: Array<{ partNumber: number; etag: string }>) {
        if (bucketState.completeBehavior.kind === "throw") {
          throw bucketState.completeBehavior.error;
        }
        bucketState.completedMultiparts.push({
          key,
          uploadId,
          parts: uploadedParts.length,
        });
        bucketState.existingKeys.add(key);
        return { key };
      },
      async abort() {
        bucketState.events.push(`r2:abort:${key}`);
        bucketState.aborted.push({ key, uploadId });
        if (bucketState.abortBehavior.kind === "throw") {
          throw bucketState.abortBehavior.error;
        }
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
        source: "export async function getAccount() { return null; } export const getApiAccount = getAccount;",
      };
    }
    return nextLoad(url, context);
  },
});

const { deleteThread } = await import("@/lib/chat/store");
const { deleteAttachment, readAttachment, uploadAttachment } = await import(
  "@/lib/chat/files"
);
const {
  abortMultipartUploadIfExists,
  completeMultipart,
  startMultipart,
  UPLOAD_LEASE_MS,
} = await import("@/lib/chat/multipart");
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
  console.warn = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          warnings.push([parsed.event, parsed]);
          return;
        }
      } catch {
        // Fall through to raw args.
      }
    }
    warnings.push(args);
  };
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
  console.warn = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          warnings.push([parsed.event, parsed]);
          return;
        }
      } catch {
        // Fall through to raw args.
      }
    }
    warnings.push(args);
  };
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

    // 11e. cleanupRejectedCompletion deletes upload session immediately when R2 abort returns NoSuchUpload
    warnings.length = 0;
    resetBucketState();
    const rejectedMissingId = "att-rejected-abort-nosuchupload";
    const rejectedMissingKey = `guest-chat/g/${rejectedMissingId}`;
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'over3.pdf', 'application/pdf', 1024, ?, 'uploading', ?)",
      )
      .run(rejectedMissingId, guestThread, guestOwner, rejectedMissingKey, rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, ?, 'open', ?, NULL, NULL)",
      )
      .run(rejectedMissingId, "up-rejected-abort-nosuchupload", rejectNow);
    sqlite
      .prepare(
        "INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')",
      )
      .run(rejectedMissingId);
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(
        new Error("The specified multipart upload does not exist."),
        { name: "NoSuchUpload" },
      ),
    };

    await expectStatus(
      () => completeMultipart(guestThread, guestOwner, rejectedMissingId, "guest"),
      429,
    );
    assert.equal(attachmentExists(rejectedMissingId), false);
    assert.deepEqual(bucketState.aborted, [
      { key: rejectedMissingKey, uploadId: "up-rejected-abort-nosuchupload" },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(rejectedMissingId)?.n,
      0,
      "NoSuchUpload abort in cleanupRejectedCompletion deletes upload session immediately without reopening",
    );
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = origWarn;
  }
}

// 12. Single-shot >8 MiB uploadAttachment & startMultipart session tracking, abort isolation, and GC retry
{
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          warnings.push([parsed.event, parsed]);
          return;
        }
      } catch {
        // Fall through to raw args.
      }
    }
    warnings.push(args);
  };
  const logger = {
    log: () => {},
    warn: (...args: unknown[]) => warnings.push(args),
    error: (...args: unknown[]) => warnings.push(args),
  };
  const EIGHT_MIB = 8 * 1024 * 1024;
  const LARGE_SIZE = EIGHT_MIB + 1024;

  function makeLargeStream(totalBytes: number): ReadableStream<Uint8Array> {
    const chunkSize = 1024 * 1024;
    let remaining = totalBytes;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining <= 0) {
          controller.close();
          return;
        }
        const nextSize = Math.min(chunkSize, remaining);
        remaining -= nextSize;
        controller.enqueue(new Uint8Array(nextSize));
      },
    });
  }

  sqlite.exec("DELETE FROM chat_upload_sessions");
  try {
    // 12a. Successful >8 MiB uploadAttachment inserts chat_upload_sessions before parts upload and deletes it after complete()
    resetBucketState();
    warnings.length = 0;
    const threadOk = "thread-large-upload-ok";
    seedThread(threadOk);
    let sessionObservedBeforePart = false;
    bucketState.onUploadPart = ({ key, uploadId, partNumber }) => {
      if (partNumber !== 1) return;
      const row = sqlite
        .prepare(
          "SELECT attachment_id, upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE upload_id=?",
        )
        .get(uploadId) as
        | {
            attachment_id: string;
            upload_id: string;
            state: string;
            lease_token: string | null;
            lease_at: number | null;
          }
        | undefined;
      assert.ok(row, "chat_upload_sessions row must exist before first part uploads");
      assert.equal(row.state, "part");
      assert.equal(uploadLeaseObjectKey(row.lease_token), key);
      assert.ok(typeof row.lease_at === "number");
      sessionObservedBeforePart = true;
    };
    const okReq = new Request(
      `http://localhost/api/chat/threads/${threadOk}/attachments?name=large.pdf`,
      {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "content-length": String(LARGE_SIZE),
        },
        body: makeLargeStream(LARGE_SIZE),
        duplex: "half",
      } as RequestInit,
    );
    const createdAtt = await uploadAttachment(okReq, threadOk, OWNER, "private-chat");
    assert.equal(sessionObservedBeforePart, true, "session row existed before uploadPart");
    assert.equal(bucketState.completedMultiparts.length, 1);
    assert.equal(bucketState.completedMultiparts[0]?.parts, 2);
    assert.equal(attachmentExists(createdAtt.id), true);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id=?")
        .get(createdAtt.id)?.n,
      0,
      "uploadAttachment deletes chat_upload_sessions after upload.complete() succeeds",
    );

    // 12b. Mid-stream failure in >8 MiB uploadAttachment records session, calls upload.abort(), and removes both session and attachment when abort succeeds
    resetBucketState();
    warnings.length = 0;
    const threadFailAbortOk = "thread-large-upload-fail-abort-ok";
    seedThread(threadFailAbortOk);
    let observedSessionOnFail = false;
    bucketState.onUploadPart = ({ uploadId, partNumber }) => {
      if (partNumber !== 1) return;
      const row = sqlite
        .prepare("SELECT upload_id FROM chat_upload_sessions WHERE upload_id=?")
        .get(uploadId);
      assert.ok(row, "session row recorded before parts upload");
      observedSessionOnFail = true;
    };
    bucketState.uploadPartBehavior = {
      kind: "throw",
      onPart: 2,
      error: new Error("Simulated mid-stream part 2 failure"),
    };
    const failOkReq = new Request(
      `http://localhost/api/chat/threads/${threadFailAbortOk}/attachments?name=large-fail.pdf`,
      {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "content-length": String(LARGE_SIZE),
        },
        body: makeLargeStream(LARGE_SIZE),
        duplex: "half",
      } as RequestInit,
    );
    await assert.rejects(
      () => uploadAttachment(failOkReq, threadFailAbortOk, OWNER, "private-chat"),
      /Simulated mid-stream part 2 failure/,
    );
    assert.equal(observedSessionOnFail, true);
    assert.equal(bucketState.aborted.length, 1, "upload.abort() called on mid-stream failure");
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_attachments WHERE thread_id=?")
        .get(threadFailAbortOk)?.n,
      0,
      "chat_attachments row removed on mid-stream failure",
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions").get()?.n,
      0,
      "chat_upload_sessions row removed when upload.abort() succeeds",
    );

    // 12c. Simulated upload.abort() error in >8 MiB uploadAttachment still deletes chat_attachments and retains session for sweepAbandonedChatUploads
    resetBucketState();
    warnings.length = 0;
    const threadAbortErr = "thread-large-upload-abort-err";
    seedThread(threadAbortErr);
    bucketState.uploadPartBehavior = {
      kind: "throw",
      onPart: 1,
      error: new Error("Simulated part 1 failure"),
    };
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(new Error("R2 abort 503"), { status: 503 }),
    };
    const abortErrReq = new Request(
      `http://localhost/api/chat/threads/${threadAbortErr}/attachments?name=large-abort-err.pdf`,
      {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "content-length": String(LARGE_SIZE),
        },
        body: makeLargeStream(LARGE_SIZE),
        duplex: "half",
      } as RequestInit,
    );
    await assert.rejects(
      () => uploadAttachment(abortErrReq, threadAbortErr, OWNER, "private-chat"),
      /Simulated part 1 failure/,
    );
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_attachments WHERE thread_id=?")
        .get(threadAbortErr)?.n,
      0,
      "chat_attachments row still deleted when upload.abort() throws",
    );
    assert.ok(
      warnings.some((w) => w[0] === "chat_upload_multipart_abort_failed"),
      "uploadAttachment logs multipart abort failure",
    );
    const createdMultipart = bucketState.createdMultiparts[0];
    assert.ok(createdMultipart);
    const retainedUploadSession = sqlite
      .prepare(
        "SELECT attachment_id, upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE upload_id=?",
      )
      .get(createdMultipart.uploadId) as {
      attachment_id: string;
      upload_id: string;
      state: string;
      lease_token: string | null;
      lease_at: number | null;
    };
    assert.ok(retainedUploadSession, "failed abort retains chat_upload_sessions row");
    assert.equal(retainedUploadSession.state, "deleting");
    assert.equal(
      uploadLeaseObjectKey(retainedUploadSession.lease_token),
      createdMultipart.key,
      "retained session encodes objectKey for GC retry",
    );
    assert.ok(typeof retainedUploadSession.lease_at === "number");

    bucketState.aborted.length = 0;
    bucketState.abortBehavior = { kind: "ok" };
    const gcFuture = retainedUploadSession.lease_at + UPLOAD_LEASE_MS + 1000;
    const gcOutcome = await sweepAbandonedChatUploads(
      mockStudy,
      mockBucket,
      gcFuture,
      false,
      DEFAULT_STORAGE_GC_LIMITS,
      logger,
    );
    assert.equal(gcOutcome.sessionsAborted, 1);
    assert.equal(gcOutcome.sessionsDeleted, 1);
    assert.deepEqual(bucketState.aborted, [
      { key: createdMultipart.key, uploadId: createdMultipart.uploadId },
    ]);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE upload_id=?")
        .get(createdMultipart.uploadId)?.n,
      0,
      "sweepAbandonedChatUploads removes retained session after abort retry succeeds",
    );

    // 12d. Simulated upload.abort() error in startMultipart still deletes chat_attachments
    resetBucketState();
    warnings.length = 0;
    const threadStartErr = "thread-start-mp-abort-err";
    seedThread(threadStartErr);
    bucketState.failNextSessionInsert = new Error("D1 session insert failed");
    bucketState.abortBehavior = {
      kind: "throw",
      error: Object.assign(new Error("R2 abort 503"), { status: 503 }),
    };
    await assert.rejects(
      () =>
        startMultipart(
          threadStartErr,
          OWNER,
          { name: "slides.pdf", mimeType: "application/pdf", size: LARGE_SIZE },
          "private-chat",
        ),
      /D1 session insert failed/,
    );
    assert.equal(bucketState.aborted.length, 1, "startMultipart attempted upload.abort()");
    assert.ok(
      warnings.some((w) => w[0] === "chat_multipart_start_abort_failed"),
      "startMultipart logs multipart abort failure",
    );
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_attachments WHERE thread_id=?")
        .get(threadStartErr)?.n,
      0,
      "startMultipart still deletes chat_attachments when upload.abort() throws",
    );

    // 13. deleteThread with 25 incomplete Tutor Chat uploads aborts all inline within SUBREQUEST_TARGET
    resetBucketState();
    warnings.length = 0;
    const tutorThreadId = "thread-budget-25-uploads";
    const staleAt25 = Date.now() - UPLOAD_LEASE_MS - 60_000;
    seedThread(tutorThreadId);
    const tutorKeys: string[] = [];
    for (let i = 0; i < 25; i++) {
      const key = seedAttachment({
        id: `att-tutor-25-${i}`,
        threadId: tutorThreadId,
        status: "uploading",
        createdAt: staleAt25,
        session: {
          uploadId: `upload-tutor-25-${i}`,
          state: "open",
          leaseAt: null,
        },
      });
      tutorKeys.push(key);
    }
    const tutorSubrequests = await runWithSubrequestBudget(async () => {
      // Simulate worst-case 2 auth subrequests (getUser + token refresh) before deleteThread.
      trackSubrequest(2);
      await deleteThread(OWNER, tutorThreadId);
      return subrequestCount();
    });
    assert.equal(threadExists(tutorThreadId), false);
    assert.equal(bucketState.aborted.length, 25, "all 25 Tutor Chat uploads aborted inline");
    assert.equal(bucketState.deleted.length, 25, "all 25 R2 keys deleted");
    assert.equal(bucketState.deleteCalls.length, 1, "all 25 R2 keys deleted in 1 batch call");
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id LIKE 'att-tutor-25-%'")
        .get()?.n,
      0,
      "all 25 upload sessions deleted in a single post-loop batch",
    );
    assert.equal(
      bucketState.events.filter((e) => e === "db:batch").length,
      3,
      "reconcileRun + thread delete + batched session delete = 3 db.batch calls",
    );
    assert.ok(
      tutorSubrequests <= SUBREQUEST_TARGET,
      `expected <= ${SUBREQUEST_TARGET} subrequests for 25 uploads, got ${tutorSubrequests}`,
    );
    assert.equal(
      tutorSubrequests,
      2 + 6 + 25 + 1 + 1,
      "exact subrequest accounting: 2 auth + 6 pre-loop DB + 25 aborts + 1 session batch delete + 1 R2 delete",
    );

    // 14. deleteThread with 50 incomplete private uploads stays <= SUBREQUEST_TARGET, completes R2 deletes, and defers excess to background GC
    resetBucketState();
    warnings.length = 0;
    const privateThreadId = "thread-budget-50-uploads";
    const staleAt50 = Date.now() - UPLOAD_LEASE_MS - 60_000;
    seedThread(privateThreadId);
    for (let i = 0; i < 50; i++) {
      seedAttachment({
        id: `att-priv-50-${i}`,
        threadId: privateThreadId,
        status: "uploading",
        createdAt: staleAt50,
        session: {
          uploadId: `upload-priv-50-${i}`,
          state: "open",
          leaseAt: null,
        },
      });
    }
    const privateSubrequests = await runWithSubrequestBudget(async () => {
      // Simulate worst-case 2 auth subrequests before deleteThread.
      trackSubrequest(2);
      await deleteThread(OWNER, privateThreadId);
      return subrequestCount();
    });
    assert.equal(threadExists(privateThreadId), false);
    assert.ok(
      privateSubrequests <= SUBREQUEST_TARGET,
      `expected <= ${SUBREQUEST_TARGET} subrequests for 50 uploads, got ${privateSubrequests}`,
    );
    assert.equal(
      bucketState.aborted.length,
      38,
      "aborts 38 uploads inline (48 - 2 auth - 6 pre-loop DB - 2 cleanup reserve)",
    );
    assert.equal(bucketState.deleted.length, 50, "all 50 R2 object keys still deleted within budget");
    assert.equal(bucketState.deleteCalls.length, 1, "all 50 R2 keys deleted in 1 batch call");
    assert.ok(
      warnings.some((w) => w[0] === "chat_thread_multipart_abort_deferred"),
      "logs deferral warning when multipart abort loop hits budget reserve",
    );
    const deferredSessions = sqlite
      .prepare(
        "SELECT attachment_id, upload_id, state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id LIKE 'att-priv-50-%'",
      )
      .all() as Array<{
      attachment_id: string;
      upload_id: string;
      state: string;
      lease_token: string | null;
      lease_at: number | null;
    }>;
    assert.equal(deferredSessions.length, 12, "12 deferred uploads remain in chat_upload_sessions for background GC");
    for (const session of deferredSessions) {
      assert.equal(session.state, "deleting");
      assert.ok(uploadLeaseObjectKey(session.lease_token), "deferred session carries encoded objectKey");
      assert.ok(typeof session.lease_at === "number");
    }
    // Verify background GC reclaims all deferred state='deleting' sessions once lease expires.
    bucketState.aborted.length = 0;
    const deferredGcTime = (deferredSessions[0].lease_at ?? Date.now()) + UPLOAD_LEASE_MS + 1000;
    let totalGcAborted = 0;
    let totalGcDeleted = 0;
    for (let pass = 0; pass < 3; pass++) {
      const gcOutcome = await sweepAbandonedChatUploads(
        mockStudy,
        mockBucket,
        deferredGcTime,
        false,
        DEFAULT_STORAGE_GC_LIMITS,
        logger,
      );
      totalGcAborted += gcOutcome.sessionsAborted;
      totalGcDeleted += gcOutcome.sessionsDeleted;
      if (gcOutcome.sessionsDeleted === 0) break;
    }
    assert.equal(totalGcAborted, 12);
    assert.equal(totalGcDeleted, 12);
    assert.equal(
      sqlite
        .prepare("SELECT COUNT(*) AS n FROM chat_upload_sessions WHERE attachment_id LIKE 'att-priv-50-%'")
        .get()?.n,
      0,
      "sweepAbandonedChatUploads reclaims all deferred state='deleting' sessions",
    );

    // 15. Post-loop session batch delete failure logs warning and still runs R2 object deletes
    resetBucketState();
    warnings.length = 0;
    const batchFailThreadId = "thread-session-batch-fail";
    const staleAtFail = Date.now() - UPLOAD_LEASE_MS - 60_000;
    seedThread(batchFailThreadId);
    const failKey = seedAttachment({
      id: "att-session-batch-fail",
      threadId: batchFailThreadId,
      status: "uploading",
      createdAt: staleAtFail,
      session: {
        uploadId: "upload-session-batch-fail",
        state: "open",
        leaseAt: null,
      },
    });
    const origBatch = mockStudy.batch;
    let batchCount = 0;
    mockStudy.batch = async <T = Record<string, unknown>>(items: SqliteStatement[]) => {
      batchCount += 1;
      // 1 = reconcileRun, 2 = thread delete batch, 3 = post-loop session delete batch
      if (batchCount === 3) {
        trackSubrequest();
        throw new Error("Simulated post-loop session batch delete failure");
      }
      return origBatch<T>(items);
    };
    try {
      await deleteThread(OWNER, batchFailThreadId);
    } finally {
      mockStudy.batch = origBatch;
    }
    assert.equal(threadExists(batchFailThreadId), false);
    assert.equal(bucketState.aborted.length, 1);
    assert.deepEqual(bucketState.deleted, [failKey], "R2 delete still runs after session batch delete throws");
    assert.ok(
      warnings.some((w) => w[0] === "chat_thread_upload_sessions_delete_failed"),
      "logs warning when post-loop session batch delete fails",
    );
  } finally {
    console.warn = origWarn;
  }
}

// 13. Owner-mismatch cleanup no-ops: transferred threads/attachments keep DB children, upload sessions, and R2 objects intact
{
  const guestOwner = "tutor:pharmacokinetics:guest:race-guest-1";
  const accountOwner = "tutor:pharmacokinetics:account:race-student-1";

  // 13a. deleteThread owner mismatch before delete batch skips child deletes, multipart abort, and R2 delete
  resetBucketState();
  const threadRace = "thread-owner-race-1";
  const attRace = "att-owner-race-1";
  const keyRace = "guest-chat/race/att-owner-race-1";
  const shardKeyRace = "guest-chat/race/att-owner-race-1-shard-0";
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Race Thread', ?, ?)",
    )
    .run(threadRace, guestOwner, now, now);
  sqlite
    .prepare(
      "INSERT INTO chat_messages (id, thread_id, role, text, status, created_at) VALUES ('m-race-1', ?, 'user', 'hi', 'complete', ?)",
    )
    .run(threadRace, now);
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'notes.pdf', 'application/pdf', 128, ?, 'ready', ?)",
    )
    .run(attRace, threadRace, guestOwner, keyRace, now);
  sqlite
    .prepare(
      "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES ('c-race-1', ?, 0, 'chunk', '{}')",
    )
    .run(attRace);
  sqlite
    .prepare(
      "INSERT INTO chat_vector_shards (id, attachment_id, object_key) VALUES ('vs-race-1', ?, ?)",
    )
    .run(attRace, shardKeyRace);
  sqlite
    .prepare(
      "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, 'up-owner-race', 'open', ?, NULL, NULL)",
    )
    .run(attRace, now - UPLOAD_LEASE_MS - 5000);
  bucketState.existingKeys.add(keyRace);
  bucketState.existingKeys.add(shardKeyRace);

  bucketState.onBeforeDbBatch = (items) => {
    const isDeleteBatch = items.some(
      (item) => typeof item.sql === "string" && item.sql.includes("DELETE FROM chat_threads"),
    );
    if (isDeleteBatch) {
      sqlite.prepare("UPDATE chat_threads SET owner_id=? WHERE id=?").run(accountOwner, threadRace);
      sqlite.prepare("UPDATE chat_attachments SET user_id=? WHERE id=?").run(accountOwner, attRace);
    }
  };
  await deleteThread(guestOwner, threadRace);
  bucketState.onBeforeDbBatch = null;

  assert.equal(
    sqlite.prepare("SELECT owner_id FROM chat_threads WHERE id=?").get(threadRace)?.owner_id,
    accountOwner,
    "transferred thread must survive deleteThread owner mismatch",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE thread_id=?").get(threadRace)?.n,
    1,
    "transferred thread messages must survive deleteThread owner mismatch",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachments WHERE id=?").get(attRace)?.n,
    1,
    "transferred attachment must survive deleteThread owner mismatch",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks WHERE attachment_id=?").get(attRace)?.n,
    1,
    "transferred chunks must survive deleteThread owner mismatch",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_vector_shards WHERE attachment_id=?").get(attRace)?.n,
    1,
    "transferred shards must survive deleteThread owner mismatch",
  );
  assert.equal(
    sqlite.prepare("SELECT state FROM chat_upload_sessions WHERE attachment_id=?").get(attRace)?.state,
    "open",
    "transferred upload session must remain open",
  );
  assert.equal(bucketState.aborted.length, 0, "deleteThread must skip multipart abort on owner mismatch");
  assert.equal(bucketState.deleted.length, 0, "deleteThread must skip R2 delete on owner mismatch");

  // 13b. cleanupRejectedCompletion (429 in completeMultipart) skips child deletes, abort, and R2 delete on owner mismatch
  resetBucketState();
  const threadMpRace = "thread-mp-owner-race";
  const attMpRace = "att-mp-owner-race";
  const keyMpRace = "guest-chat/race/att-mp-owner-race";
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'MP Race', ?, ?)",
    )
    .run(threadMpRace, guestOwner, now, now);
  // Seed 5 ready files for guestOwner so assertCompletionQuota rejects with 429
  for (let i = 0; i < 5; i++) {
    sqlite
      .prepare(
        "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, 'application/pdf', 100, ?, 'ready', ?)",
      )
      .run(`mp-quota-fill-${i}`, threadMpRace, guestOwner, `f${i}.pdf`, `guest-chat/fill/${i}`, now);
  }
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, 'big.pdf', 'application/pdf', 128, ?, 'uploading', ?)",
    )
    .run(attMpRace, threadMpRace, guestOwner, keyMpRace, now);
  sqlite
    .prepare(
      "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, created_at, lease_token, lease_at) VALUES (?, 'up-mp-owner-race', 'open', ?, NULL, NULL)",
    )
    .run(attMpRace, now);
  sqlite
    .prepare(
      "INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')",
    )
    .run(attMpRace);
  sqlite
    .prepare(
      "INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES ('c-mp-race', ?, 0, 'chunk', '{}')",
    )
    .run(attMpRace);
  bucketState.existingKeys.add(keyMpRace);

  bucketState.onBeforeDbBatch = (items) => {
    const isCleanupClaim = items.some(
      (item) => typeof item.sql === "string" && item.sql.includes("SET state='deleting'"),
    );
    if (isCleanupClaim) {
      sqlite.prepare("UPDATE chat_attachments SET user_id=? WHERE id=?").run(accountOwner, attMpRace);
    }
  };
  await expectStatus(
    () => completeMultipart(threadMpRace, guestOwner, attMpRace, "guest"),
    429,
  );
  bucketState.onBeforeDbBatch = null;

  assert.equal(
    sqlite.prepare("SELECT user_id FROM chat_attachments WHERE id=?").get(attMpRace)?.user_id,
    accountOwner,
    "transferred attachment must survive rejected completion cleanup",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_upload_parts WHERE attachment_id=?").get(attMpRace)?.n,
    1,
    "transferred upload parts must survive rejected completion cleanup",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks WHERE attachment_id=?").get(attMpRace)?.n,
    1,
    "transferred chunks must survive rejected completion cleanup",
  );
  assert.equal(bucketState.aborted.length, 0, "rejected completion must skip abort on owner mismatch");
  assert.equal(bucketState.deleted.length, 0, "rejected completion must skip R2 delete on owner mismatch");

  // 13c. uploadAttachment catch path skips chunk delete and R2 delete when ownership transferred mid-upload
  resetBucketState();
  const threadUpRace = "thread-upload-owner-race";
  const guestOwner2 = "tutor:pharmacokinetics:guest:race-guest-2";
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, created_at, updated_at) VALUES (?, ?, 'Upload Race', ?, ?)",
    )
    .run(threadUpRace, guestOwner2, now, now);
  const bodyBytes = new TextEncoder().encode("hello world");
  // Trigger failure during indexTextAttachment by making bucket.get return null after put,
  // and transfer ownership right before the catch cleanup batch executes.
  let uploadedAttId = "";
  let uploadedKey = "";
  bucketState.onBeforeDbBatch = (items) => {
    const isCatchCleanup = items.some(
      (item) => typeof item.sql === "string" && item.sql.includes("DELETE FROM chat_attachments WHERE id = ? AND user_id = ? AND status = 'uploading'"),
    );
    if (isCatchCleanup && uploadedAttId) {
      sqlite.prepare("UPDATE chat_attachments SET user_id=? WHERE id=?").run(accountOwner, uploadedAttId);
    }
  };
  const origGet = mockBucket.get;
  mockBucket.get = async (key: string) => {
    const row = sqlite
      .prepare("SELECT id, object_key FROM chat_attachments WHERE object_key=?")
      .get(key) as { id: string; object_key: string } | undefined;
    if (row) {
      uploadedAttId = row.id;
      uploadedKey = row.object_key;
      sqlite
        .prepare("INSERT INTO chat_attachment_chunks (id, attachment_id, ordinal, content, locator) VALUES ('c-up-race', ?, 0, 'keep', '{}')")
        .run(row.id);
    }
    return null;
  };
  try {
    const req = new Request("https://example.test/upload?name=notes.txt", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "content-length": String(bodyBytes.byteLength),
      },
      body: bodyBytes,
    });
    await assert.rejects(() => uploadAttachment(req, threadUpRace, guestOwner2, "guest"), /File not found/);
  } finally {
    mockBucket.get = origGet;
    bucketState.onBeforeDbBatch = null;
  }
  assert.ok(uploadedAttId, "uploadAttachment created an attachment row");
  assert.equal(
    sqlite.prepare("SELECT user_id FROM chat_attachments WHERE id=?").get(uploadedAttId)?.user_id,
    accountOwner,
    "transferred attachment must survive uploadAttachment catch cleanup",
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS n FROM chat_attachment_chunks WHERE attachment_id=?").get(uploadedAttId)?.n,
    1,
    "transferred chunks must survive uploadAttachment catch cleanup",
  );
  assert.equal(
    bucketState.deleted.includes(uploadedKey),
    false,
    "uploadAttachment catch cleanup must skip R2 delete when attachment delete matches 0 rows",
  );
}

console.log("Chat upload deletion recovery verification passed.");
