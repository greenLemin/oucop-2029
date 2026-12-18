import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";

// Polyfill Cloudflare Workers FixedLengthStream for Node test harness.
class NodeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(expectedLength: number) {
    let seen = 0;
    super({
      transform(chunk, controller) {
        seen += chunk.byteLength;
        if (seen > expectedLength) {
          controller.error(new Error("FixedLengthStream overflow"));
          return;
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        if (seen !== expectedLength) {
          controller.error(new Error("FixedLengthStream underflow"));
        }
      },
    });
  }
}
(globalThis as unknown as { FixedLengthStream: typeof NodeFixedLengthStream }).FixedLengthStream =
  NodeFixedLengthStream;

// Controllable in-memory R2 mock.
type MockPartHandler = (
  key: string,
  uploadId: string,
  partNumber: number,
  body: ReadableStream<Uint8Array>,
) => Promise<{ partNumber: number; etag: string }>;

const r2Objects = new Map<string, Uint8Array>();
const r2Uploads = new Map<
  string,
  { key: string; parts: Map<number, Uint8Array>; aborted: boolean; completed: boolean }
>();
let customUploadPartHandler: MockPartHandler | null = null;

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const mockBucket = {
  async createMultipartUpload(key: string) {
    const uploadId = `u-${crypto.randomUUID()}`;
    r2Uploads.set(uploadId, { key, parts: new Map(), aborted: false, completed: false });
    return {
      key,
      uploadId,
      async abort() {
        const u = r2Uploads.get(uploadId);
        if (u) u.aborted = true;
      },
    };
  },
  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      key,
      uploadId,
      async uploadPart(partNumber: number, body: ReadableStream<Uint8Array>) {
        if (customUploadPartHandler) {
          return customUploadPartHandler(key, uploadId, partNumber, body);
        }
        const bytes = await readAllBytes(body);
        const u = r2Uploads.get(uploadId);
        if (!u || u.aborted || u.completed) throw new Error("Upload not active");
        u.parts.set(partNumber, bytes);
        return { partNumber, etag: `etag-${partNumber}-${bytes.byteLength}` };
      },
      async complete(parts: { partNumber: number; etag: string }[]) {
        const u = r2Uploads.get(uploadId);
        if (!u || u.aborted) throw new Error("Upload not active");
        const ordered = parts
          .slice()
          .sort((a, b) => a.partNumber - b.partNumber)
          .map((p) => u.parts.get(p.partNumber) ?? new Uint8Array());
        const total = ordered.reduce((sum, b) => sum + b.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const buf of ordered) {
          merged.set(buf, offset);
          offset += buf.byteLength;
        }
        u.completed = true;
        r2Objects.set(key, merged);
        return { key, size: total };
      },
      async abort() {
        const u = r2Uploads.get(uploadId);
        if (u) u.aborted = true;
      },
    };
  },
  async head(key: string) {
    const obj = r2Objects.get(key);
    return obj ? { key, size: obj.byteLength } : null;
  },
  async get(key: string) {
    const obj = r2Objects.get(key);
    if (!obj) return null;
    return {
      async text() {
        return new TextDecoder().decode(obj);
      },
      async arrayBuffer() {
        return obj.buffer.slice(obj.byteOffset, obj.byteOffset + obj.byteLength);
      },
    };
  },
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      r2Objects.delete(k);
    }
  },
};

// In-memory SQLite database initialized with all drizzle migrations.
const sqlite = new DatabaseSync(":memory:");
const drizzleDir = new URL("../drizzle/", import.meta.url);
const migrationFiles = (await readdir(drizzleDir))
  .filter((f) => /^\d{4}_.*\.sql$/.test(f))
  .sort();
for (const file of migrationFiles) {
  const sql = await readFile(new URL(file, drizzleDir), "utf8");
  for (const stmt of sql
    .split("--> statement-breakpoint")
    .map((s) => s.trim())
    .filter(Boolean)) {
    sqlite.exec(stmt);
  }
}

type BoundValue = string | number | Uint8Array | null;
class SqliteStatement {
  constructor(
    readonly sql: string,
    readonly values: BoundValue[] = [],
  ) {}
  bind(...args: unknown[]) {
    return new SqliteStatement(
      this.sql,
      args.map((v) => (v === undefined ? null : (v as BoundValue))),
    );
  }
  async all<T = Record<string, unknown>>() {
    const stmt = sqlite.prepare(this.sql);
    const trimmed = this.sql.trim().toUpperCase();
    const returnsRows =
      trimmed.startsWith("SELECT") ||
      trimmed.startsWith("WITH") ||
      trimmed.includes("RETURNING");
    if (returnsRows) {
      const results = (stmt.all(...this.values) as Record<string, unknown>[]).map(
        (row) => ({ ...row }) as T,
      );
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...this.values);
    return {
      results: [] as T[],
      meta: { changes: Number(info.changes) },
      success: true,
    };
  }
  run<T = Record<string, unknown>>() {
    return this.all<T>();
  }
  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const row = (await this.all<T>()).results[0];
    return column
      ? ((row as Record<string, T>)?.[column] ?? null)
      : (row ?? null);
  }
}

const sqliteStudy = {
  prepare: (sql: string) => new SqliteStatement(sql),
  async batch<T = Record<string, unknown>>(items: SqliteStatement[]) {
    const out: { results: T[]; meta: { changes: number }; success: boolean }[] = [];
    for (const item of items) {
      out.push(await item.all<T>());
    }
    return out;
  },
};

// Expose mocks on globalThis for module hooks.
(globalThis as Record<string, unknown>).__MOCK_STUDY__ = sqliteStudy;
(globalThis as Record<string, unknown>).__MOCK_ENV__ = { COURSE_PDFS: mockBucket };

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "mock:cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "@/db") {
      return { url: "mock:db", shortCircuit: true };
    }
    if (specifier === "@/app/account") {
      return { url: "mock:account", shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "mock:cloudflare-workers") {
      return {
        format: "module",
        source: "export const env = globalThis.__MOCK_ENV__;",
        shortCircuit: true,
      };
    }
    if (url === "mock:db") {
      return {
        format: "module",
        source:
          'export const study = globalThis.__MOCK_STUDY__;\nexport function stripNulBytes(text, replacement = "") { return text.replaceAll("\\u0000", replacement); }',
        shortCircuit: true,
      };
    }
    if (url === "mock:account") {
      return {
        format: "module",
        source: "export async function getAccount() { return null; }",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const multipart = await import("../lib/chat/multipart");
const files = await import("../lib/chat/files");
const store = await import("../lib/chat/store");
const clientUpload = await import("../components/chat/upload");
const { isFinalsError } = await import("../lib/finals/db");

const PART = 8 * 1024 * 1024;
const USER = "user-1";

function makePartRequest(size: number, fillByte = 65): Request {
  const buf = new Uint8Array(size);
  buf.fill(fillByte);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split into chunks to exercise real streaming.
      const chunkSize = Math.min(size, 1024 * 1024);
      for (let off = 0; off < size; off += chunkSize) {
        controller.enqueue(buf.subarray(off, Math.min(off + chunkSize, size)));
      }
      controller.close();
    },
  });
  return new Request("http://localhost/api/chat/part", {
    method: "PUT",
    headers: { "content-length": String(size) },
    body: stream,
    duplex: "half",
  } as RequestInit);
}

async function expectFinalsStatus(fn: () => Promise<unknown>, status: number) {
  let caught: unknown;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(isFinalsError(caught), `Expected FinalsError(${status}), got: ${caught}`);
  assert.equal(caught.status, status, `Expected status ${status}, got ${caught.status}: ${caught.message}`);
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// 1. Regression check: LEASE_MS must be 2 minutes (not 1 hour)
// ============================================================================
assert.equal(multipart.LEASE_MS, 2 * 60 * 1000, "LEASE_MS must be 2 minutes (120000 ms)");
console.log("PASS [1/6]: LEASE_MS regression check (120000 ms)");

// ============================================================================
// 2. Parallel part upload test + regression check for no session-wide lock
// ============================================================================
{
  const thread = await store.createThread(USER, "Parallel parts");
  const totalSize = 25 * 1024 * 1024; // 4 parts: 8, 8, 8, 1 MiB
  const started = await multipart.startMultipart(thread.id, USER, {
    name: "lecture.pdf",
    mimeType: "application/pdf",
    size: totalSize,
  });
  const id = started.attachment.id;

  let activeParts = 0;
  let maxActiveParts = 0;
  let observedStateDuringTransfer: { state: string; lease_token: string | null } | null = null;

  customUploadPartHandler = async (_key, uploadId, partNumber, body) => {
    activeParts++;
    maxActiveParts = Math.max(maxActiveParts, activeParts);
    if (!observedStateDuringTransfer) {
      observedStateDuringTransfer = await sqliteStudy
        .prepare("SELECT state, lease_token FROM chat_upload_sessions WHERE attachment_id=?")
        .bind(id)
        .first<{ state: string; lease_token: string | null }>();
    }
    const bytes = await readAllBytes(body);
    await delay(50);
    const u = r2Uploads.get(uploadId)!;
    u.parts.set(partNumber, bytes);
    activeParts--;
    return { partNumber, etag: `etag-parallel-${partNumber}` };
  };

  try {
    const partSizes = [PART, PART, PART, 1 * 1024 * 1024];
    const results = await Promise.all(
      partSizes.map((sz, idx) =>
        multipart.uploadPart(makePartRequest(sz, 65 + idx), thread.id, USER, id, idx + 1),
      ),
    );
    assert.equal(results.length, 4);
    assert.equal(maxActiveParts, 4, `Expected 4 concurrent R2 part uploads, saw ${maxActiveParts}`);
    assert.deepEqual(
      observedStateDuringTransfer,
      { state: "open", lease_token: null },
      "uploadPart must not acquire a session-wide exclusive lock",
    );
    const stored = await sqliteStudy
      .prepare("SELECT part_number, etag FROM chat_upload_parts WHERE attachment_id=? ORDER BY part_number")
      .bind(id)
      .all<{ part_number: number; etag: string }>();
    assert.deepEqual(stored.results, [
      { part_number: 1, etag: "etag-parallel-1" },
      { part_number: 2, etag: "etag-parallel-2" },
      { part_number: 3, etag: "etag-parallel-3" },
      { part_number: 4, etag: "etag-parallel-4" },
    ]);

    const completed = await multipart.completeMultipart(thread.id, USER, id);
    assert.equal(completed.status, "uploaded");
    // Idempotency check
    const completedAgain = await multipart.completeMultipart(thread.id, USER, id);
    assert.equal(completedAgain.id, id);
  } finally {
    customUploadPartHandler = null;
  }
}
console.log("PASS [2/6]: Parallel 4-part upload + lock-free regression check");

// ============================================================================
// 3. Race safety tests (deleteAttachment & completeMultipart vs in-flight uploadPart)
// ============================================================================
{
  // Case A: deleteAttachment while uploadPart stream is pending in R2
  const thread = await store.createThread(USER, "Race delete");
  const started = await multipart.startMultipart(thread.id, USER, {
    name: "race-delete.pdf",
    mimeType: "application/pdf",
    size: PART + 16,
  });
  const id = started.attachment.id;

  let releasePart!: () => void;
  let partStarted!: () => void;
  const partStartedPromise = new Promise<void>((r) => (partStarted = r));
  const partGate = new Promise<void>((r) => (releasePart = r));

  customUploadPartHandler = async (_key, _uploadId, partNumber, body) => {
    await readAllBytes(body);
    partStarted();
    await partGate;
    return { partNumber, etag: "late-etag-after-delete" };
  };

  try {
    const inFlight = multipart.uploadPart(makePartRequest(PART), thread.id, USER, id, 1);
    await partStartedPromise;

    // Delete attachment while part 1 is still streaming in R2.
    await files.deleteAttachment(thread.id, USER, id);

    // Now let the late part finish R2 and attempt to commit to D1/SQLite.
    releasePart();
    await expectFinalsStatus(() => inFlight, 409);

    const orphans = await sqliteStudy
      .prepare("SELECT * FROM chat_upload_parts WHERE attachment_id=?")
      .bind(id)
      .all();
    assert.equal(orphans.results.length, 0, "Zero orphan rows should remain after delete race");
  } finally {
    customUploadPartHandler = null;
  }

  // Case B: completeMultipart while a late uploadPart stream is pending in R2
  const thread2 = await store.createThread(USER, "Race complete");
  const started2 = await multipart.startMultipart(thread2.id, USER, {
    name: "race-complete.pdf",
    mimeType: "application/pdf",
    size: PART + 16,
  });
  const id2 = started2.attachment.id;
  await multipart.uploadPart(makePartRequest(PART), thread2.id, USER, id2, 1);
  await multipart.uploadPart(makePartRequest(16), thread2.id, USER, id2, 2);

  let releaseLate!: () => void;
  let lateStarted!: () => void;
  const lateStartedPromise = new Promise<void>((r) => (lateStarted = r));
  const lateGate = new Promise<void>((r) => (releaseLate = r));

  customUploadPartHandler = async (_key, _uploadId, partNumber, body) => {
    await readAllBytes(body);
    lateStarted();
    await lateGate;
    return { partNumber, etag: "late-etag-after-complete" };
  };

  try {
    const lateUpload = multipart.uploadPart(makePartRequest(16), thread2.id, USER, id2, 2);
    await lateStartedPromise;

    await multipart.completeMultipart(thread2.id, USER, id2);
    releaseLate();
    await expectFinalsStatus(() => lateUpload, 409);

    const row = await sqliteStudy
      .prepare("SELECT etag FROM chat_upload_parts WHERE attachment_id=? AND part_number=2")
      .bind(id2)
      .first<{ etag: string }>();
    assert.notEqual(row?.etag, "late-etag-after-complete", "Late commit must not overwrite ETag");

    // Pre-stream check: calling uploadPart when state is 'complete' must fail with 409 without touching R2.
    let r2Called = false;
    customUploadPartHandler = async () => {
      r2Called = true;
      return { partNumber: 1, etag: "should-not-run" };
    };
    await expectFinalsStatus(
      () => multipart.uploadPart(makePartRequest(PART), thread2.id, USER, id2, 1),
      409,
    );
    assert.equal(r2Called, false, "uploadPart must reject non-open state before streaming to R2");
  } finally {
    customUploadPartHandler = null;
  }
}
console.log("PASS [3/6]: Race safety (deleteAttachment & completeMultipart vs in-flight uploadPart)");

// ============================================================================
// 4. Stale lease recovery test (> 2 minutes, well under 1 hour)
// ============================================================================
{
  const staleAt = Date.now() - multipart.LEASE_MS - 5_000; // 2m 5s ago (< 1 hour)
  const freshAt = Date.now() - 10_000; // 10s ago (active)

  // 4a. completeMultipart reclaims expired completing lease, rejects active lease
  const t1 = await store.createThread(USER, "Stale complete");
  const s1 = await multipart.startMultipart(t1.id, USER, {
    name: "stale-complete.pdf",
    mimeType: "application/pdf",
    size: PART + 8,
  });
  await multipart.uploadPart(makePartRequest(PART), t1.id, USER, s1.attachment.id, 1);
  await multipart.uploadPart(makePartRequest(8), t1.id, USER, s1.attachment.id, 2);

  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='completing', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(freshAt, s1.attachment.id)
    .run();
  await expectFinalsStatus(() => multipart.completeMultipart(t1.id, USER, s1.attachment.id), 409);

  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='completing', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(staleAt, s1.attachment.id)
    .run();
  const done1 = await multipart.completeMultipart(t1.id, USER, s1.attachment.id);
  assert.equal(done1.status, "uploaded");

  // 4b. deleteAttachment reclaims expired deleting & completing leases, rejects active lease
  const t2 = await store.createThread(USER, "Stale deleteAttachment");
  const s2 = await multipart.startMultipart(t2.id, USER, {
    name: "stale-delete.pdf",
    mimeType: "application/pdf",
    size: PART + 8,
  });
  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='deleting', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(freshAt, s2.attachment.id)
    .run();
  await expectFinalsStatus(() => files.deleteAttachment(t2.id, USER, s2.attachment.id), 409);

  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='deleting', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(staleAt, s2.attachment.id)
    .run();
  await files.deleteAttachment(t2.id, USER, s2.attachment.id);

  // 4c. deleteThread reclaims expired completing/deleting leases, rejects active lease
  const t3 = await store.createThread(USER, "Stale deleteThread");
  const s3 = await multipart.startMultipart(t3.id, USER, {
    name: "stale-thread.pdf",
    mimeType: "application/pdf",
    size: PART + 8,
  });
  const uploadId3 = (
    await sqliteStudy
      .prepare("SELECT upload_id FROM chat_upload_sessions WHERE attachment_id=?")
      .bind(s3.attachment.id)
      .first<{ upload_id: string }>()
  )!.upload_id;

  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='completing', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(freshAt, s3.attachment.id)
    .run();
  await expectFinalsStatus(() => store.deleteThread(USER, t3.id), 409);

  await sqliteStudy
    .prepare("UPDATE chat_upload_sessions SET state='completing', lease_token='tok', lease_at=? WHERE attachment_id=?")
    .bind(staleAt, s3.attachment.id)
    .run();
  await store.deleteThread(USER, t3.id);
  assert.equal(r2Uploads.get(uploadId3)?.aborted, true, "deleteThread should abort reclaimed R2 upload");
}
console.log("PASS [4/6]: Stale lease recovery (completeMultipart, deleteAttachment, deleteThread)");

// ============================================================================
// 5. Client concurrency & resume test (components/chat/upload.ts)
// ============================================================================
class MemoryStorage {
  private map = new Map<string, string>();
  getItem(k: string) {
    return this.map.has(k) ? this.map.get(k)! : null;
  }
  setItem(k: string, v: string) {
    this.map.set(k, String(v));
  }
  removeItem(k: string) {
    this.map.delete(k);
  }
  clear() {
    this.map.clear();
  }
  keys() {
    return [...this.map.keys()];
  }
}

function createLocalStorageProxy(storage: MemoryStorage) {
  return new Proxy(storage, {
    ownKeys() {
      return storage.keys();
    },
    getOwnPropertyDescriptor(_target, prop) {
      if (typeof prop === "string" && storage.getItem(prop) !== null) {
        return { enumerable: true, configurable: true, value: storage.getItem(prop) };
      }
      return undefined;
    },
  });
}

function makeFakeFile(name: string, size: number, lastModified = 123456): File {
  return {
    name,
    size,
    type: "application/pdf",
    lastModified,
    slice(start = 0, end = size) {
      return new Uint8Array(Math.max(0, end - start)) as unknown as Blob;
    },
  } as unknown as File;
}

const originalFetch = globalThis.fetch;
{
  const mem = new MemoryStorage();
  (globalThis as unknown as { localStorage: Storage }).localStorage = createLocalStorageProxy(
    mem,
  ) as unknown as Storage;

  // 5a. 5-part file (40 MiB) to verify concurrency is capped at 4 and /complete runs last
  let inFlight = 0;
  let maxInFlight = 0;
  let completedParts = 0;
  let completeCalledBeforeAllFinished = false;
  const uploadedNumbers: number[] = [];

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/multipart")) {
      return Response.json({ attachment: { id: "att-5part" }, parts: [] });
    }
    const partMatch = /\/parts\/(\d+)$/.exec(u);
    if (partMatch && init?.method === "PUT") {
      const n = Number(partMatch[1]);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await delay(40);
      uploadedNumbers.push(n);
      completedParts++;
      inFlight--;
      return Response.json({ part: { partNumber: n, etag: `e-${n}` } });
    }
    if (u.endsWith("/complete")) {
      if (completedParts !== 5 || inFlight !== 0) completeCalledBeforeAllFinished = true;
      return Response.json({ attachment: { id: "att-5part" } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }) as typeof fetch;

  const id5 = await clientUpload.uploadFile("thread-c", makeFakeFile("big.pdf", 5 * PART));
  assert.equal(id5, "att-5part");
  assert.equal(maxInFlight, 4, `Expected max concurrency 4, got ${maxInFlight}`);
  assert.deepEqual(uploadedNumbers.slice().sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(completeCalledBeforeAllFinished, false, "/complete must only run after all parts finish");

  // 5b. Resume skips already completed parts (1 and 3) and uploads 2 and 4 concurrently
  const resumeFile = makeFakeFile("resume.pdf", 25 * 1024 * 1024, 999);
  const resumeKey = "p2-chat-upload:" + JSON.stringify(["thread-r", resumeFile.name, resumeFile.size, resumeFile.lastModified]);
  mem.setItem(resumeKey, "att-resume");

  let resumeInFlight = 0;
  let resumeMaxInFlight = 0;
  const resumedParts: number[] = [];
  let resumeCompleteCount = 0;

  globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith("/multipart")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.attachmentId, "att-resume");
      return Response.json({
        attachment: { id: "att-resume" },
        parts: [{ partNumber: 1 }, { partNumber: 3 }],
      });
    }
    const partMatch = /\/parts\/(\d+)$/.exec(u);
    if (partMatch && init?.method === "PUT") {
      const n = Number(partMatch[1]);
      resumeInFlight++;
      resumeMaxInFlight = Math.max(resumeMaxInFlight, resumeInFlight);
      await delay(40);
      resumedParts.push(n);
      resumeInFlight--;
      return Response.json({ part: { partNumber: n, etag: `e-${n}` } });
    }
    if (u.endsWith("/complete")) {
      assert.equal(resumeInFlight, 0);
      resumeCompleteCount++;
      return Response.json({ attachment: { id: "att-resume" } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }) as typeof fetch;

  const idR = await clientUpload.uploadFile("thread-r", resumeFile);
  assert.equal(idR, "att-resume");
  assert.deepEqual(resumedParts.slice().sort((a, b) => a - b), [2, 4]);
  assert.equal(resumeMaxInFlight, 2, "Remaining 2 parts should upload concurrently");
  assert.equal(resumeCompleteCount, 1);
  assert.equal(mem.getItem(resumeKey), null, "localStorage key should be cleared after complete");
}
console.log("PASS [5/6]: Client bounded concurrency (cap=4) and resume behavior");

// ============================================================================
// 6. Before-and-after benchmark (25 MiB = 4 parts, 80 ms simulated part RTT)
// ============================================================================
{
  const SIMULATED_PART_RTT_MS = 80;
  const COMPLETE_RTT_MS = 15;
  const START_RTT_MS = 15;
  const file25MiB = makeFakeFile("benchmark-25mib.pdf", 25 * 1024 * 1024, 42);

  // Baseline: sequential 4-part upload (previous behavior)
  const seqStart = performance.now();
  await delay(START_RTT_MS);
  for (let i = 1; i <= 4; i++) {
    await delay(SIMULATED_PART_RTT_MS);
  }
  await delay(COMPLETE_RTT_MS);
  const seqMs = performance.now() - seqStart;

  // After: parallel uploadFile
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.endsWith("/multipart")) {
      await delay(START_RTT_MS);
      return Response.json({ attachment: { id: "att-bench" }, parts: [] });
    }
    if (/\/parts\/\d+$/.test(u)) {
      await delay(SIMULATED_PART_RTT_MS);
      return Response.json({ part: { partNumber: 1, etag: "e" } });
    }
    if (u.endsWith("/complete")) {
      await delay(COMPLETE_RTT_MS);
      return Response.json({ attachment: { id: "att-bench" } });
    }
    throw new Error(`Unexpected fetch: ${u}`);
  }) as typeof fetch;

  const parStart = performance.now();
  await clientUpload.uploadFile("thread-bench", file25MiB);
  const parMs = performance.now() - parStart;

  const speedup = seqMs / parMs;
  assert.ok(
    speedup >= 2.5,
    `Expected >=2.5x speedup over sequential upload, got ${speedup.toFixed(2)}x (seq=${seqMs.toFixed(1)}ms, par=${parMs.toFixed(1)}ms)`,
  );
  console.log(
    `PASS [6/6]: 25 MiB (4-part) benchmark: sequential=${seqMs.toFixed(1)}ms, parallel=${parMs.toFixed(1)}ms, speedup=${speedup.toFixed(2)}x`,
  );
}

globalThis.fetch = originalFetch;
console.log("All multipart parallel upload verification checks passed.");
