import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { env } from "cloudflare:workers";
import {
  runWithRequestSignal,
  runWithWaitUntil,
} from "../lib/worker-context";

const g = globalThis as Record<string, unknown>;
if (typeof g.FixedLengthStream === "undefined") {
  g.FixedLengthStream = class FixedLengthStream extends TransformStream<
    Uint8Array,
    Uint8Array
  > {
    constructor() {
      super();
    }
  };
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
    lease_token TEXT,
    lease_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chat_upload_parts (
    attachment_id TEXT NOT NULL,
    part_number INTEGER NOT NULL,
    etag TEXT NOT NULL,
    PRIMARY KEY (attachment_id, part_number)
  );
  CREATE TABLE chat_attachment_chunks (
    id TEXT PRIMARY KEY NOT NULL,
    attachment_id TEXT NOT NULL,
    ordinal INTEGER NOT NULL,
    content TEXT NOT NULL,
    locator TEXT NOT NULL,
    UNIQUE (attachment_id, ordinal)
  );
  CREATE TABLE chat_vector_shards (
    attachment_id TEXT NOT NULL,
    object_key TEXT NOT NULL,
    PRIMARY KEY (attachment_id, object_key)
  );
  CREATE TABLE chat_quizzes (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL
  );
  CREATE TABLE chat_quiz_attempts (
    id TEXT PRIMARY KEY NOT NULL,
    quiz_id TEXT NOT NULL
  );
  CREATE TABLE chat_checkpoints (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL
  );
  CREATE TABLE chat_history_vectors (
    id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT NOT NULL
  );
  CREATE TABLE guest_quota_locks (
    scope TEXT PRIMARY KEY NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
`);

type BucketHooks = {
  onPut?: (key: string) => Promise<void> | void;
  onHead?: (key: string) => Promise<{ size: number } | null> | { size: number } | null;
  onUploadPart?: (key: string, uploadId: string, partNumber: number) => Promise<void> | void;
  onAbort?: (key: string, uploadId: string) => Promise<void> | void;
  aborted: Array<{ key: string; uploadId: string }>;
  deleted: string[];
};

const bucketHooks: BucketHooks = {
  aborted: [],
  deleted: [],
};

let uploadSeq = 0;

const mockBucket = {
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array | null) {
    if (body instanceof ReadableStream) {
      const reader = body.getReader();
      try {
        while (!(await reader.read()).done) {
          /* drain */
        }
      } catch {
        /* ignore stream errors when hook throws */
      } finally {
        reader.releaseLock();
      }
    }
    if (bucketHooks.onPut) await bucketHooks.onPut(key);
  },
  async head(key: string) {
    if (bucketHooks.onHead) return await bucketHooks.onHead(key);
    return null;
  },
  async get() {
    return null;
  },
  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    bucketHooks.deleted.push(...list);
  },
  async createMultipartUpload(key: string) {
    const uploadId = `upload-${++uploadSeq}`;
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, body: ReadableStream<Uint8Array> | Uint8Array) {
        if (body instanceof ReadableStream) {
          const reader = body.getReader();
          try {
            while (!(await reader.read()).done) {
              /* drain */
            }
          } finally {
            reader.releaseLock();
          }
        }
        if (bucketHooks.onUploadPart) {
          await bucketHooks.onUploadPart(key, uploadId, partNumber);
        }
        return { partNumber, etag: `etag-${partNumber}` };
      },
      async abort() {
        bucketHooks.aborted.push({ key, uploadId });
        if (bucketHooks.onAbort) await bucketHooks.onAbort(key, uploadId);
      },
      async complete() {
        return { key };
      },
    };
  },
  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, body: ReadableStream<Uint8Array> | Uint8Array) {
        if (body instanceof ReadableStream) {
          const reader = body.getReader();
          try {
            while (!(await reader.read()).done) {
              /* drain */
            }
          } finally {
            reader.releaseLock();
          }
        }
        if (bucketHooks.onUploadPart) {
          await bucketHooks.onUploadPart(key, uploadId, partNumber);
        }
        return { partNumber, etag: `etag-${partNumber}` };
      },
      async abort() {
        bucketHooks.aborted.push({ key, uploadId });
        if (bucketHooks.onAbort) await bucketHooks.onAbort(key, uploadId);
      },
      async complete() {
        return { key };
      },
    };
  },
};

function resetDbAndHooks() {
  for (const table of [
    "chat_threads",
    "chat_messages",
    "chat_message_reasoning",
    "chat_runs",
    "chat_attachments",
    "chat_upload_sessions",
    "chat_upload_parts",
    "chat_attachment_chunks",
    "chat_vector_shards",
    "chat_quizzes",
    "chat_quiz_attempts",
    "chat_checkpoints",
    "chat_history_vectors",
    "guest_quota_locks",
  ]) {
    sqlite.exec(`DELETE FROM ${table}`);
  }
  bucketHooks.onPut = undefined;
  bucketHooks.onHead = undefined;
  bucketHooks.onUploadPart = undefined;
  bucketHooks.onAbort = undefined;
  bucketHooks.aborted.length = 0;
  bucketHooks.deleted.length = 0;
}

function executeStatements(statements: Array<{ query: string; args: unknown[] }>) {
  return statements.map(({ query, args }) => {
    const bound: Array<string | number | null> = [];
    const sql = query
      .replace(/\(\$1->>(\d+)\)(?:::bigint)?/g, (_match, rawIdx) => {
        const val = args[Number(rawIdx)];
        bound.push(val === undefined ? null : (val as string | number | null));
        return "?";
      })
      .replace(/\s+/g, " ")
      .replace(/FOR UPDATE/gi, "")
      .trim();
    if (sql.startsWith("SELECT pg_advisory_xact_lock")) {
      return { results: [], meta: { changes: 0 }, success: true };
    }
    const stmt = sqlite.prepare(sql);
    if (/^\s*SELECT\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
      const results = stmt.all(...bound);
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...bound);
    return { results: [], meta: { changes: Number(info.changes ?? 0) }, success: true };
  });
}

function isAbortLikeError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || /AbortError|Client disconnected/i.test(err.message))
  );
}

type FetchHook = (
  url: string,
  body: Record<string, unknown>,
  signal: AbortSignal | null,
) => Promise<Response | null> | Response | null;

let fetchHook: FetchHook | null = null;
const refundCalls: Array<{ signal: AbortSignal | null; abortedAtStart: boolean; payload: unknown }> = [];
const fetchLog: Array<{ url: string; abortedAtStart: boolean }> = [];

function abortError(signal: AbortSignal | null) {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
  fetchLog.push({ url, abortedAtStart: Boolean(signal?.aborted) });

  if (signal?.aborted) {
    throw abortError(signal);
  }

  const rawBody = typeof init?.body === "string" ? init.body : "{}";
  const body = JSON.parse(rawBody) as Record<string, unknown>;

  if (fetchHook) {
    const custom = await fetchHook(url, body, signal);
    if (custom) return custom;
    if (signal?.aborted) {
      throw abortError(signal);
    }
  }

  const parsed = new URL(url);
  if (parsed.pathname === "/rest/v1/rpc/study_batch") {
    const statements = (body.statements ?? []) as Array<{ query: string; args: unknown[] }>;
    const results = executeStatements(statements);
    return Response.json(results);
  }

  if (parsed.pathname === "/rest/v1/rpc/refund_rate_scopes") {
    refundCalls.push({
      signal,
      abortedAtStart: Boolean(signal?.aborted),
      payload: body,
    });
    return Response.json(null);
  }

  throw new Error(`Unexpected fetch URL in verify-disconnect-cleanup: ${url}`);
}) as typeof fetch;

const workerEnv = env as unknown as Record<string, unknown>;
workerEnv.SUPABASE_URL = "https://supabase.test";
workerEnv.SUPABASE_SECRET_KEY = "test-secret-key";
workerEnv.COURSE_PDFS = mockBucket;

const { deleteThread } = await import("../lib/chat/store");
const {
  completeMultipart,
  releaseUpload,
  startMultipart,
  uploadPart,
} = await import("../lib/chat/multipart");
const { deleteAttachment, uploadAttachment } = await import("../lib/chat/files");
const { refundGuestQuestionReport } = await import("../lib/finals/question-reports");

const OWNER = "user-disconnect-test";

function seedThread(id: string, owner = OWNER, activeRunId: string | null = null) {
  const now = Date.now();
  sqlite
    .prepare(
      "INSERT INTO chat_threads (id, owner_id, title, active_run_id, created_at, updated_at) VALUES (?, ?, 'Test Thread', ?, ?, ?)",
    )
    .run(id, owner, activeRunId, now, now);
}

function seedAttachment(
  id: string,
  threadId: string,
  userId = OWNER,
  opts?: { size?: number; status?: string; name?: string; objectKey?: string },
) {
  const now = Date.now();
  const objectKey = opts?.objectKey ?? `private-chat/test/${id}`;
  sqlite
    .prepare(
      "INSERT INTO chat_attachments (id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) VALUES (?, ?, ?, ?, 'application/pdf', ?, ?, ?, ?)",
    )
    .run(
      id,
      threadId,
      userId,
      opts?.name ?? "notes.pdf",
      opts?.size ?? 1024,
      objectKey,
      opts?.status ?? "uploading",
      now,
    );
  return objectKey;
}

function seedUploadSession(
  attachmentId: string,
  uploadId: string,
  state = "open",
  leaseToken: string | null = null,
  leaseAt: number | null = null,
) {
  sqlite
    .prepare(
      "INSERT INTO chat_upload_sessions (attachment_id, upload_id, state, lease_token, lease_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(attachmentId, uploadId, state, leaseToken, leaseAt, Date.now());
}

async function runInAbortedRequest<T>(
  fn: (controller: AbortController, waitUntilPromises: Promise<unknown>[]) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const waitUntilPromises: Promise<unknown>[] = [];
  try {
    return await runWithWaitUntil(
      (p) => waitUntilPromises.push(p),
      () => runWithRequestSignal(controller.signal, () => fn(controller, waitUntilPromises)),
    );
  } finally {
    await Promise.allSettled(waitUntilPromises);
  }
}

try {
  // 1a. deleteThread catch rollback runs detached when client disconnects mid-delete
  {
    resetDbAndHooks();
    seedThread("thread-rollback");
    await runInAbortedRequest(async (controller, waitUntilPromises) => {
      fetchHook = (_url, body) => {
        const statements = (body.statements ?? []) as Array<{ query: string }>;
        if (statements.some((s) => s.query.includes("DELETE FROM chat_threads"))) {
          controller.abort(new DOMException("Client disconnected", "AbortError"));
        }
        return null;
      };
      await assert.rejects(
        () => deleteThread(OWNER, "thread-rollback"),
        isAbortLikeError,
        "deleteThread must rethrow the original AbortError",
      );
      assert.ok(waitUntilPromises.length >= 1, "deleteThread rollback must register with waitUntil");
    });
    fetchHook = null;
    const thread = sqlite
      .prepare("SELECT active_run_id FROM chat_threads WHERE id = ?")
      .get("thread-rollback") as { active_run_id: string | null } | undefined;
    assert.ok(thread, "thread must still exist after failed delete");
    assert.equal(
      thread.active_run_id,
      null,
      "deleteThread rollback must clear active_run_id='deleting' even under aborted signal",
    );
  }

  // 1b. deleteThread post-abort chat_upload_sessions delete runs detached on disconnect
  {
    resetDbAndHooks();
    seedThread("thread-post-abort");
    seedAttachment("att-post-abort", "thread-post-abort");
    seedUploadSession("att-post-abort", "up-post-abort", "open");
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onAbort = () => {
        controller.abort(new DOMException("Client disconnected", "AbortError"));
      };
      await deleteThread(OWNER, "thread-post-abort");
    });
    const session = sqlite
      .prepare("SELECT * FROM chat_upload_sessions WHERE attachment_id = ?")
      .get("att-post-abort");
    assert.equal(
      session,
      undefined,
      "deleteThread post-abort session delete must complete even after client disconnect",
    );
  }

  // 2a. releaseUpload runs detached under an already-aborted signal
  {
    resetDbAndHooks();
    seedThread("thread-release");
    seedAttachment("att-release", "thread-release");
    seedUploadSession("att-release", "up-release", "part", "tok-release", Date.now());
    await runInAbortedRequest(async (controller) => {
      controller.abort(new DOMException("Client disconnected", "AbortError"));
      await releaseUpload("att-release", "tok-release");
    });
    const session = sqlite
      .prepare("SELECT state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id = ?")
      .get("att-release") as { state: string; lease_token: string | null; lease_at: number | null };
    assert.equal(session.state, "open", "releaseUpload must reset state to 'open'");
    assert.equal(session.lease_token, null, "releaseUpload must clear lease_token");
    assert.equal(session.lease_at, null, "releaseUpload must clear lease_at");
  }

  // 2b. uploadPart finally releases lease on client disconnect
  {
    resetDbAndHooks();
    seedThread("thread-part");
    seedAttachment("att-part", "thread-part", OWNER, { size: 16 });
    seedUploadSession("att-part", "up-part", "open");
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onUploadPart = () => {
        const err = new DOMException("Client disconnected", "AbortError");
        controller.abort(err);
        throw err;
      };
      const req = new Request("https://app.test/upload", {
        method: "PUT",
        headers: { "content-length": "16" },
        body: new Uint8Array(16),
      });
      await assert.rejects(
        () => uploadPart(req, "thread-part", OWNER, "att-part", 1),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
        "uploadPart must rethrow original error",
      );
    });
    const session = sqlite
      .prepare("SELECT state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id = ?")
      .get("att-part") as { state: string; lease_token: string | null; lease_at: number | null };
    assert.equal(session.state, "open", "uploadPart finally must release lease to 'open'");
    assert.equal(session.lease_token, null, "uploadPart finally must clear lease_token");
  }

  // 2c. completeMultipart catch releases lease on client disconnect
  {
    resetDbAndHooks();
    seedThread("thread-complete");
    seedAttachment("att-complete", "thread-complete", OWNER, { size: 16 });
    seedUploadSession("att-complete", "up-complete", "open");
    sqlite
      .prepare("INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')")
      .run("att-complete");
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onHead = () => {
        const err = new DOMException("Client disconnected", "AbortError");
        controller.abort(err);
        throw err;
      };
      await assert.rejects(
        () => completeMultipart("thread-complete", OWNER, "att-complete"),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
        "completeMultipart must rethrow original error",
      );
    });
    const session = sqlite
      .prepare("SELECT state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id = ?")
      .get("att-complete") as { state: string; lease_token: string | null; lease_at: number | null };
    assert.equal(session.state, "open", "completeMultipart catch must release lease to 'open'");
    assert.equal(session.lease_token, null, "completeMultipart catch must clear lease_token");
  }

  // 2d. startMultipart catch cleans up attachment + R2 upload under aborted signal
  {
    resetDbAndHooks();
    seedThread("thread-start");
    await runInAbortedRequest(async (controller) => {
      fetchHook = (_url, body) => {
        const statements = (body.statements ?? []) as Array<{ query: string }>;
        if (statements.some((s) => s.query.includes("INSERT INTO chat_upload_sessions"))) {
          controller.abort(new DOMException("Client disconnected", "AbortError"));
        }
        return null;
      };
      await assert.rejects(
        () =>
          startMultipart("thread-start", OWNER, {
            name: "lecture.pdf",
            mimeType: "application/pdf",
            size: 1024,
          }),
        isAbortLikeError,
        "startMultipart must rethrow original AbortError",
      );
    });
    fetchHook = null;
    const count = (
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE thread_id = ?")
        .get("thread-start") as { c: number }
    ).c;
    assert.equal(count, 0, "startMultipart catch must delete leaked chat_attachments row");
    assert.equal(bucketHooks.aborted.length, 1, "startMultipart catch must abort R2 multipart upload");
  }

  // 2e. cleanupRejectedCompletion runs detached on quota-429 under aborted signal
  {
    resetDbAndHooks();
    const guestOwner = "tutor:course1:guest:session1";
    seedThread("thread-quota", guestOwner);
    // Seed an existing 100 MiB file so completing another exceeds guest maxOwnerBytes (429).
    seedAttachment("att-existing", "thread-quota", guestOwner, {
      size: 100 * 1024 * 1024,
      status: "ready",
    });
    seedAttachment("att-rejected", "thread-quota", guestOwner, {
      size: 1024,
      status: "uploading",
    });
    seedUploadSession("att-rejected", "up-rejected", "open");
    sqlite
      .prepare("INSERT INTO chat_upload_parts (attachment_id, part_number, etag) VALUES (?, 1, 'etag-1')")
      .run("att-rejected");
    await runInAbortedRequest(async (controller) => {
      fetchHook = (_url, body) => {
        const statements = (body.statements ?? []) as Array<{ query: string }>;
        // Abort right after assertCompletionQuota runs so cleanupRejectedCompletion executes under aborted signal.
        if (statements.some((s) => s.query.includes("SELECT target.id FROM chat_attachments target"))) {
          const res = executeStatements(statements as Array<{ query: string; args: unknown[] }>);
          controller.abort(new DOMException("Client disconnected", "AbortError"));
          return Response.json(res);
        }
        return null;
      };
      await assert.rejects(
        () => completeMultipart("thread-quota", guestOwner, "att-rejected", "guest"),
        (err: unknown) =>
          err instanceof Error && "status" in err && (err as { status: number }).status === 429,
        "completeMultipart must reject with 429 quota error",
      );
    });
    fetchHook = null;
    assert.equal(
      sqlite.prepare("SELECT * FROM chat_attachments WHERE id = ?").get("att-rejected"),
      undefined,
      "cleanupRejectedCompletion must delete rejected attachment row under aborted signal",
    );
    assert.equal(
      sqlite.prepare("SELECT * FROM chat_upload_sessions WHERE attachment_id = ?").get("att-rejected"),
      undefined,
      "cleanupRejectedCompletion must delete upload session row under aborted signal",
    );
  }

  // 3a. uploadAttachment single-part outer catch cleans up attachment under aborted signal
  {
    resetDbAndHooks();
    seedThread("thread-upload-single");
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onPut = () => {
        const err = new DOMException("Client disconnected", "AbortError");
        controller.abort(err);
        throw err;
      };
      const req = new Request("https://app.test/upload?name=small.pdf", {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "content-length": "16",
        },
        body: new Uint8Array(16),
      });
      await assert.rejects(
        () => uploadAttachment(req, "thread-upload-single", OWNER),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
        "uploadAttachment must rethrow original error",
      );
    });
    const count = (
      sqlite
        .prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE thread_id = ?")
        .get("thread-upload-single") as { c: number }
    ).c;
    assert.equal(count, 0, "uploadAttachment outer catch must delete leaked chat_attachments row");
  }

  // 3b. uploadAttachment multipart inner + outer catch cleans up session and attachment under aborted signal
  {
    resetDbAndHooks();
    seedThread("thread-upload-multi");
    const size = 8 * 1024 * 1024 + 16;
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onUploadPart = () => {
        const err = new DOMException("Client disconnected", "AbortError");
        controller.abort(err);
        throw err;
      };
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(8 * 1024 * 1024));
          c.enqueue(new Uint8Array(16));
          c.close();
        },
      });
      const req = new Request("https://app.test/upload?name=large.pdf", {
        method: "POST",
        headers: {
          "content-type": "application/pdf",
          "content-length": String(size),
        },
        body: stream,
        // @ts-expect-error Node fetch RequestInit supports duplex for ReadableStream
        duplex: "half",
      });
      await assert.rejects(
        () => uploadAttachment(req, "thread-upload-multi", OWNER),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
        "multipart uploadAttachment must rethrow original error",
      );
    });
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS c FROM chat_attachments WHERE thread_id = ?").get("thread-upload-multi") as { c: number }).c,
      0,
      "multipart uploadAttachment catch must delete chat_attachments row",
    );
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS c FROM chat_upload_sessions").get() as { c: number }).c,
      0,
      "multipart uploadAttachment catch must delete chat_upload_sessions row",
    );
    assert.equal(bucketHooks.aborted.length, 1, "multipart uploadAttachment catch must abort R2 multipart upload");
  }

  // 3c. deleteAttachment catch rolls back deleting lease to 'open' under aborted signal
  {
    resetDbAndHooks();
    seedThread("thread-del-att");
    seedAttachment("att-del-rollback", "thread-del-att");
    seedUploadSession("att-del-rollback", "up-del-rollback", "open");
    await runInAbortedRequest(async (controller) => {
      fetchHook = (_url, body) => {
        const statements = (body.statements ?? []) as Array<{ query: string }>;
        if (statements.some((s) => s.query.includes("DELETE FROM chat_attachments"))) {
          controller.abort(new DOMException("Client disconnected", "AbortError"));
        }
        return null;
      };
      await assert.rejects(
        () => deleteAttachment("thread-del-att", OWNER, "att-del-rollback"),
        isAbortLikeError,
        "deleteAttachment must rethrow original AbortError",
      );
    });
    fetchHook = null;
    const session = sqlite
      .prepare("SELECT state, lease_token, lease_at FROM chat_upload_sessions WHERE attachment_id = ?")
      .get("att-del-rollback") as { state: string; lease_token: string | null; lease_at: number | null };
    assert.equal(session.state, "open", "deleteAttachment rollback must reset session state to 'open'");
    assert.equal(session.lease_token, null, "deleteAttachment rollback must clear lease_token");
  }

  // 3d. deleteAttachment post-batch session delete runs detached on disconnect
  {
    resetDbAndHooks();
    seedThread("thread-del-post");
    seedAttachment("att-del-post", "thread-del-post");
    seedUploadSession("att-del-post", "up-del-post", "open");
    await runInAbortedRequest(async (controller) => {
      bucketHooks.onAbort = () => {
        controller.abort(new DOMException("Client disconnected", "AbortError"));
      };
      await deleteAttachment("thread-del-post", OWNER, "att-del-post");
    });
    assert.equal(
      sqlite.prepare("SELECT * FROM chat_upload_sessions WHERE attachment_id = ?").get("att-del-post"),
      undefined,
      "deleteAttachment post-batch session delete must complete under aborted signal",
    );
  }

  // 4a. refundGuestQuestionReport succeeds in one detached attempt under aborted request.signal
  {
    refundCalls.length = 0;
    const token = JSON.stringify({
      v: 1,
      windowStart: Math.floor(Date.now() / 86_400_000) * 86_400_000,
      scopeKeys: ["guest-report-ip:abc", "guest-report-global"],
    });
    await runInAbortedRequest(async (controller, waitUntilPromises) => {
      controller.abort(new DOMException("Client disconnected", "AbortError"));
      await refundGuestQuestionReport(token);
      assert.ok(waitUntilPromises.length >= 1, "refundGuestQuestionReport must register with waitUntil");
      assert.equal(refundCalls.length, 1, "refundGuestQuestionReport must succeed in 1 detached attempt");
      assert.equal(refundCalls[0].abortedAtStart, false, "detached refund fetch must not start aborted");
      assert.notEqual(
        refundCalls[0].signal,
        controller.signal,
        "detached refund signal must not be the client request signal",
      );
    });
  }

  // 4b. refundGuestQuestionReport short-circuits retries immediately when detached deadline expires
  {
    refundCalls.length = 0;
    const token = JSON.stringify({
      v: 1,
      windowStart: Math.floor(Date.now() / 86_400_000) * 86_400_000,
      scopeKeys: ["guest-report-global"],
    });
    const origWarn = console.warn;
    const origError = console.error;
    console.warn = () => {};
    console.error = () => {};
    try {
      await runInAbortedRequest(async (controller) => {
        controller.abort(new DOMException("Client disconnected", "AbortError"));
        fetchHook = (url, body, signal) => {
          if (!url.includes("/rest/v1/rpc/refund_rate_scopes")) return null;
          refundCalls.push({
            signal,
            abortedAtStart: Boolean(signal?.aborted),
            payload: body,
          });
          return new Promise<Response>((_resolve, reject) => {
            const onAbort = () => reject(abortError(signal));
            if (signal?.aborted) {
              onAbort();
            } else {
              signal?.addEventListener("abort", onAbort, { once: true });
            }
          });
        };
        await refundGuestQuestionReport(token, { timeoutMs: 500, deadlineMs: 40 });
      });
    } finally {
      fetchHook = null;
      console.warn = origWarn;
      console.error = origError;
    }
    assert.equal(
      refundCalls.length,
      1,
      `refundGuestQuestionReport must stop retrying immediately after detached deadline aborts (got ${refundCalls.length} attempts)`,
    );
  }

  console.log("Disconnect cleanup verification passed.");
} finally {
  globalThis.fetch = originalFetch;
}
