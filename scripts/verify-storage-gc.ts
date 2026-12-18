import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  compileStudySql,
  isLegacyCorpusKey,
  runStorageGc,
  type GcR2Bucket,
  type StudyClient,
  type StudyResult,
  type StudyStatement,
} from "../lib/storage-gc";

const NOW = 1_750_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function validateStudyBatchSql(sql: string, values: unknown[], batchLen: number) {
  assert.ok(batchLen <= 500, `study_batch limit exceeded: ${batchLen}`);
  const compiled = compileStudySql(sql, values);
  const query = compiled.query.trim();
  assert.match(
    query,
    /^(select|insert into|update|delete from|with)\s/i,
    `Invalid study_batch statement start: ${query}`,
  );
  assert.doesNotMatch(
    query,
    /(;|--|\/\*)/,
    `Forbidden SQL token in study_batch statement: ${query}`,
  );
  assert.match(
    query,
    /\b(finals_[a-z_]+|chat_[a-z_]+)\b/i,
    `Missing finals_/chat_ table reference in study_batch statement: ${query}`,
  );
}

function createSqliteStudyClient(
  db: DatabaseSync,
  options?: { failOnSqlMatch?: RegExp; onExecute?: (sql: string) => void },
): StudyClient {
  function runOne<T>(stmt: StudyStatement): StudyResult<T> {
    if (options?.failOnSqlMatch?.test(stmt.sql)) {
      throw new Error(`Injected DB failure for: ${stmt.sql.slice(0, 60)}`);
    }
    options?.onExecute?.(stmt.sql);
    const prepared = db.prepare(stmt.sql);
    const params = stmt.values as Array<string | number | null | Uint8Array>;
    if (/^\s*select\b/i.test(stmt.sql)) {
      const results = prepared.all(...params) as T[];
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = prepared.run(...params);
    return {
      results: [],
      meta: { changes: Number(info.changes ?? 0) },
      success: true,
    };
  }

  class LocalStatement implements StudyStatement {
    constructor(
      readonly sql: string,
      readonly values: unknown[] = [],
    ) {}
    bind(...args: unknown[]): StudyStatement {
      return new LocalStatement(this.sql, args);
    }
    compile() {
      return compileStudySql(this.sql, this.values);
    }
    async all<T = Record<string, unknown>>(): Promise<StudyResult<T>> {
      return (await batch<T>([this]))[0];
    }
    run<T = Record<string, unknown>>(): Promise<StudyResult<T>> {
      return this.all<T>();
    }
    async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
      const row = (await this.all<T>()).results[0];
      return column
        ? ((row as Record<string, T>)?.[column] ?? null)
        : (row ?? null);
    }
  }

  async function batch<T = Record<string, unknown>>(
    items: StudyStatement[],
  ): Promise<StudyResult<T>[]> {
    assert.ok(items.length <= 500, `Batch exceeded 500 statements: ${items.length}`);
    for (const item of items) {
      validateStudyBatchSql(item.sql, item.values, items.length);
    }
    return items.map((item) => runOne<T>(item));
  }

  return {
    prepare: (sql: string) => new LocalStatement(sql),
    batch,
  };
}

function createSchema(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE finals_guest_steps (
      session_hash text NOT NULL,
      build_id text NOT NULL,
      step_id text NOT NULL,
      operation text NOT NULL,
      continuation_hash text NOT NULL,
      lease_token text,
      lease_until integer DEFAULT 0 NOT NULL,
      result_key text,
      result_bytes integer,
      expires_at integer NOT NULL,
      updated_at integer NOT NULL,
      PRIMARY KEY(session_hash, build_id, step_id)
    );
    CREATE INDEX finals_guest_steps_expires_at ON finals_guest_steps (expires_at);

    CREATE TABLE finals_ai_admissions (
      call_id text NOT NULL,
      scope_key text NOT NULL,
      window_start integer NOT NULL,
      expires_at integer NOT NULL,
      PRIMARY KEY(call_id, scope_key)
    );

    CREATE TABLE finals_ai_active (
      call_id text NOT NULL,
      scope_key text NOT NULL,
      expires_at integer NOT NULL,
      PRIMARY KEY(call_id, scope_key)
    );

    CREATE TABLE chat_attachments (
      id text PRIMARY KEY NOT NULL,
      thread_id text NOT NULL,
      user_id text NOT NULL,
      name text NOT NULL,
      mime_type text NOT NULL,
      size integer NOT NULL,
      object_key text NOT NULL,
      status text NOT NULL,
      extracted_text text,
      created_at integer NOT NULL
    );
    CREATE TABLE chat_attachment_chunks (
      id text PRIMARY KEY NOT NULL,
      attachment_id text NOT NULL,
      ordinal integer NOT NULL,
      content text NOT NULL,
      locator text
    );
    CREATE TABLE chat_vector_shards (
      attachment_id text NOT NULL,
      model text NOT NULL,
      ordinal integer NOT NULL,
      object_key text NOT NULL,
      PRIMARY KEY (attachment_id, model, ordinal)
    );
    CREATE TABLE chat_upload_sessions (
      attachment_id text PRIMARY KEY,
      upload_id text NOT NULL,
      state text NOT NULL DEFAULT 'open',
      created_at integer NOT NULL,
      lease_token text,
      lease_at integer
    );
    CREATE TABLE chat_upload_parts (
      attachment_id text NOT NULL,
      part_number integer NOT NULL,
      etag text NOT NULL,
      PRIMARY KEY (attachment_id, part_number)
    );

    CREATE TABLE finals_question_reports (
      id text PRIMARY KEY NOT NULL,
      course text NOT NULL,
      subject text NOT NULL,
      question_id text NOT NULL,
      reporter_id text NOT NULL,
      attempt_id text NOT NULL,
      based_on text NOT NULL,
      category text NOT NULL,
      status text NOT NULL,
      lease text,
      lease_until integer DEFAULT 0 NOT NULL,
      detail text,
      created_at integer NOT NULL,
      updated_at integer NOT NULL
    );
    CREATE TABLE finals_report_snapshots (
      report_id text PRIMARY KEY NOT NULL,
      item text NOT NULL
    );
    CREATE TABLE finals_report_proposals (
      report_id text PRIMARY KEY NOT NULL,
      proposal text NOT NULL,
      created_at integer NOT NULL
    );
  `);
}

class MockR2Bucket implements GcR2Bucket {
  objects = new Map<string, number>();
  abortedUploads: Array<{ key: string; uploadId: string }> = [];
  events: string[] = [];
  failDeleteKeys = new Set<string>();
  alreadyAbortedUploadIds = new Set<string>();
  failList = false;

  put(key: string, size = 100) {
    this.objects.set(key, size);
  }

  async list(options?: R2ListOptions) {
    if (this.failList) throw new Error("R2 list unavailable");
    const prefix = options?.prefix ?? "";
    const limit = options?.limit ?? 1000;
    const matched = [...this.objects.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b));
    const sliced = matched.slice(0, limit).map(([key, size]) => ({ key, size }) as R2Object);
    return {
      objects: sliced,
      truncated: matched.length > limit,
    };
  }

  async delete(keys: string | string[]) {
    const list = Array.isArray(keys) ? keys : [keys];
    for (const key of list) {
      if (this.failDeleteKeys.has(key)) {
        throw new Error(`R2 delete error for ${key}`);
      }
      this.events.push(`r2:delete:${key}`);
      this.objects.delete(key);
    }
  }

  async head(key: string) {
    const size = this.objects.get(key);
    return size === undefined ? null : { key, size };
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    return {
      abort: async () => {
        this.events.push(`r2:abort:${key}:${uploadId}`);
        if (this.alreadyAbortedUploadIds.has(uploadId)) {
          throw new Error("NoSuchUpload: upload already aborted");
        }
        this.abortedUploads.push({ key, uploadId });
      },
    };
  }
}

async function testFullSweepAndGuardrails() {
  const db = new DatabaseSync(":memory:");
  createSchema(db);
  const bucket = new MockR2Bucket();
  const events = bucket.events;
  const study = createSqliteStudyClient(db, {
    onExecute: (sql) => {
      if (/DELETE FROM finals_guest_steps/i.test(sql)) {
        events.push("db:delete:finals_guest_steps");
      }
    },
  });

  // 1. Seed finals_guest_steps:
  // - expired with R2 object -> should delete R2 BEFORE DB
  // - expired without R2 object -> should delete DB
  // - expired but actively leased -> should skip
  // - active (not expired) -> should keep
  bucket.put("guest-ai-steps/s1/b1/step-exp.json");
  bucket.put("guest-ai-steps/s1/b1/step-active.json");
  db.exec(`
    INSERT INTO finals_guest_steps VALUES
      ('s1','b1','step-exp','advance','c1',NULL,0,'guest-ai-steps/s1/b1/step-exp.json',42,${NOW - 1000},${NOW - 2000}),
      ('s1','b1','step-exp-nor2','advance','c2',NULL,0,NULL,NULL,${NOW - 500},${NOW - 1500}),
      ('s1','b1','step-leased','advance','c3','tok',${NOW + 60_000},NULL,NULL,${NOW - 100},${NOW - 1000}),
      ('s1','b1','step-active','advance','c4',NULL,0,'guest-ai-steps/s1/b1/step-active.json',42,${NOW + HOUR},${NOW - 100});
  `);

  // 2. Seed chat_upload_sessions & chat_attachments:
  // - stale multipart (>1h) -> abort R2, delete R2 object + shards + DB rows
  // - stale multipart already aborted in R2 -> idempotent abort succeeds, deletes DB rows
  // - active in-lease (<1h) multipart -> MUST SKIP
  // - stale completed session metadata (>1h) -> deletes session/parts metadata ONLY, keeps attachment + R2
  // - orphaned 'uploading' attachment (>1h, no session) -> deletes R2 + DB
  // - recent 'uploading' attachment (<1h, no session) -> MUST KEEP
  bucket.put("private-chat/u1/att-stale");
  bucket.put("private-chat/u1/att-stale/vectors/m/0");
  bucket.put("private-chat/u1/att-aborted");
  bucket.put("private-chat/u1/att-active");
  bucket.put("private-chat/u1/att-done");
  bucket.put("private-chat/u1/att-orphan");
  bucket.put("private-chat/u1/att-recent-orphan");
  bucket.alreadyAbortedUploadIds.add("up-already-aborted");

  db.exec(`
    INSERT INTO chat_attachments VALUES
      ('att-stale','t1','u1','a.pdf','application/pdf',100,'private-chat/u1/att-stale','uploading',NULL,${NOW - 2 * HOUR}),
      ('att-aborted','t1','u1','b.pdf','application/pdf',100,'private-chat/u1/att-aborted','uploading',NULL,${NOW - 3 * HOUR}),
      ('att-active','t1','u1','c.pdf','application/pdf',100,'private-chat/u1/att-active','uploading',NULL,${NOW - 10 * 60_000}),
      ('att-done','t1','u1','d.pdf','application/pdf',100,'private-chat/u1/att-done','ready','hello',${NOW - 4 * HOUR}),
      ('att-orphan','t1','u1','e.pdf','application/pdf',100,'private-chat/u1/att-orphan','uploading',NULL,${NOW - 2 * HOUR}),
      ('att-recent-orphan','t1','u1','f.pdf','application/pdf',100,'private-chat/u1/att-recent-orphan','uploading',NULL,${NOW - 5 * 60_000});

    INSERT INTO chat_vector_shards VALUES
      ('att-stale','m',0,'private-chat/u1/att-stale/vectors/m/0');

    INSERT INTO chat_upload_sessions VALUES
      ('att-stale','up-stale','open',${NOW - 2 * HOUR},NULL,NULL),
      ('att-aborted','up-already-aborted','part',${NOW - 3 * HOUR},'old-tok',${NOW - 2 * HOUR}),
      ('att-active','up-active','part',${NOW - 10 * 60_000},'live-tok',${NOW - 5 * 60_000}),
      ('att-done','up-done','complete',${NOW - 4 * HOUR},NULL,NULL);

    INSERT INTO chat_upload_parts VALUES
      ('att-stale',1,'etag1'),
      ('att-active',1,'etag2'),
      ('att-done',1,'etag3');
  `);

  // 3. Seed finals_ai_admissions and finals_ai_active:
  db.exec(`
    INSERT INTO finals_ai_admissions VALUES
      ('c-exp-1','global',${NOW - 120_000},${NOW - 60_000}),
      ('c-exp-2','global',${NOW - 120_000},${NOW - 1}),
      ('c-live','global',${NOW},${NOW + 60_000});

    INSERT INTO finals_ai_active VALUES
      ('c-exp-1','global',${NOW - 5000}),
      ('c-live','global',${NOW + 60_000});
  `);

  // 4. Seed finals_question_reports, finals_report_snapshots, finals_report_proposals:
  db.exec(`
    INSERT INTO finals_question_reports VALUES
      ('rep-old-resolved','pk','','q1','u1','a1','orig','answer_key','corrected',NULL,0,'done',${NOW - 40 * DAY},${NOW - 35 * DAY}),
      ('rep-recent-resolved','pk','','q2','u1','a1','orig','answer_key','no_change',NULL,0,'done',${NOW - 5 * DAY},${NOW - 5 * DAY}),
      ('rep-needs-owner','pk','','q3','u1','a1','orig','answer_key','needs_owner',NULL,0,'wait',${NOW - 45 * DAY},${NOW - 40 * DAY});

    INSERT INTO finals_report_snapshots VALUES
      ('rep-old-resolved','{}'),
      ('rep-recent-resolved','{}'),
      ('rep-needs-owner','{}'),
      ('rep-orphan','{}');

    INSERT INTO finals_report_proposals VALUES
      ('rep-old-resolved','{}',${NOW - 40 * DAY}),
      ('rep-recent-resolved','{}',${NOW - 5 * DAY}),
      ('rep-needs-owner','{}',${NOW - 45 * DAY}),
      ('rep-orphan-old','{}',${NOW - 40 * DAY});
  `);

  // 5. Seed R2 legacy corpus objects + active catalog PDFs:
  bucket.put("finals-corpus/pk/rev1/model-draft.bin");
  bucket.put("finals-corpus/pk/rev1/model-vectors.bin");
  bucket.put("finals-corpus/pk/corpus.json");
  bucket.put("finals-corpus/pk/unexpected-note.txt");
  bucket.put("finals-index/pda/rev2/model-draft.bin");
  bucket.put("finals-index/pda/corpus.json");
  bucket.put("finals/pk/doc1/abc123.pdf"); // ACTIVE catalog PDF — MUST NOT BE DELETED

  const logs: unknown[] = [];
  const summary = await runStorageGc({
    bucket,
    study,
    now: NOW,
    batchSize: 100,
    cron: "0 */6 * * *",
    scheduledTime: NOW,
    logger: {
      log: (...args: unknown[]) => logs.push(args),
      error: (...args: unknown[]) => logs.push(args),
    },
  });

  assert.equal(summary.ok, true, `Expected summary.ok=true, got: ${JSON.stringify(summary)}`);
  assert.equal(summary.cron, "0 */6 * * *");
  assert.equal(logs.length, 1, "Expected 1 structured summary log");

  // Verify finals_guest_steps:
  assert.equal(summary.categories.finals_guest_steps.deleted, 2);
  assert.equal(summary.categories.finals_guest_steps.r2Deleted, 1);
  assert.equal(summary.categories.finals_guest_steps.skipped, 1);
  assert.equal(bucket.objects.has("guest-ai-steps/s1/b1/step-exp.json"), false);
  assert.equal(bucket.objects.has("guest-ai-steps/s1/b1/step-active.json"), true);
  // Verify R2 delete occurred BEFORE DB delete
  const r2Idx = events.indexOf("r2:delete:guest-ai-steps/s1/b1/step-exp.json");
  const dbIdx = events.indexOf("db:delete:finals_guest_steps");
  assert.ok(r2Idx >= 0 && dbIdx > r2Idx, "Expected R2 delete before DB delete for finals_guest_steps");
  const remainingSteps = db.prepare("SELECT step_id FROM finals_guest_steps ORDER BY step_id").all() as Array<{ step_id: string }>;
  assert.deepEqual(remainingSteps.map((r) => r.step_id), ["step-active", "step-leased"]);

  // Verify chat_upload_sessions & chat_attachments:
  assert.equal(summary.categories.chat_upload_sessions.deleted, 4); // att-stale, att-aborted, att-done metadata, att-orphan
  assert.equal(summary.categories.chat_upload_sessions.skipped, 1); // att-active
  assert.equal(summary.categories.chat_upload_sessions.r2Aborted, 1); // att-stale (att-aborted was idempotent NoSuchUpload)
  assert.equal(bucket.objects.has("private-chat/u1/att-stale"), false);
  assert.equal(bucket.objects.has("private-chat/u1/att-stale/vectors/m/0"), false);
  assert.equal(bucket.objects.has("private-chat/u1/att-aborted"), false);
  assert.equal(bucket.objects.has("private-chat/u1/att-orphan"), false);
  assert.equal(bucket.objects.has("private-chat/u1/att-active"), true);
  assert.equal(bucket.objects.has("private-chat/u1/att-done"), true);
  assert.equal(bucket.objects.has("private-chat/u1/att-recent-orphan"), true);
  const remainingAtts = db.prepare("SELECT id FROM chat_attachments ORDER BY id").all() as Array<{ id: string }>;
  assert.deepEqual(remainingAtts.map((r) => r.id), ["att-active", "att-done", "att-recent-orphan"]);
  const remainingSessions = db.prepare("SELECT attachment_id FROM chat_upload_sessions").all() as Array<{ attachment_id: string }>;
  assert.deepEqual(remainingSessions.map((r) => r.attachment_id), ["att-active"]);

  // Verify finals_ai_admissions & finals_ai_active:
  assert.equal(summary.categories.finals_ai_admissions.deleted, 2);
  assert.equal(summary.categories.finals_ai_active.deleted, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM finals_ai_admissions").get() as { c: number }).c, 1);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM finals_ai_active").get() as { c: number }).c, 1);

  // Verify finals_report_snapshots & finals_report_proposals:
  assert.equal(summary.categories.finals_report_snapshots.deleted, 2); // rep-old-resolved + rep-orphan
  assert.equal(summary.categories.finals_report_proposals.deleted, 2); // rep-old-resolved + rep-orphan-old
  const remSnaps = db.prepare("SELECT report_id FROM finals_report_snapshots ORDER BY report_id").all() as Array<{ report_id: string }>;
  assert.deepEqual(remSnaps.map((r) => r.report_id), ["rep-needs-owner", "rep-recent-resolved"]);
  const remProps = db.prepare("SELECT report_id FROM finals_report_proposals ORDER BY report_id").all() as Array<{ report_id: string }>;
  assert.deepEqual(remProps.map((r) => r.report_id), ["rep-needs-owner", "rep-recent-resolved"]);

  // Verify legacy corpus R2 sweep:
  assert.equal(summary.categories.legacy_finals_corpus_r2.deleted, 5);
  assert.equal(summary.categories.legacy_finals_corpus_r2.skipped, 1); // unexpected-note.txt
  assert.equal(bucket.objects.has("finals-corpus/pk/rev1/model-draft.bin"), false);
  assert.equal(bucket.objects.has("finals-corpus/pk/rev1/model-vectors.bin"), false);
  assert.equal(bucket.objects.has("finals-corpus/pk/corpus.json"), false);
  assert.equal(bucket.objects.has("finals-index/pda/rev2/model-draft.bin"), false);
  assert.equal(bucket.objects.has("finals-index/pda/corpus.json"), false);
  assert.equal(bucket.objects.has("finals-corpus/pk/unexpected-note.txt"), true);
  assert.equal(bucket.objects.has("finals/pk/doc1/abc123.pdf"), true); // active catalog PDF untouched!
}

async function testFailureIsolationAndBatchCap() {
  const db = new DatabaseSync(":memory:");
  createSchema(db);
  const bucket = new MockR2Bucket();
  bucket.failList = true; // Inject failure into legacy_finals_corpus_r2

  // Insert 5 expired admissions and run with batchSize=2 to verify bounded sweep
  for (let i = 0; i < 5; i++) {
    db.prepare("INSERT INTO finals_ai_admissions VALUES (?, 'global', ?, ?)").run(
      `call-${i}`,
      NOW - 120_000,
      NOW - 10_000,
    );
  }
  // Inject failure into finals_ai_active
  const study = createSqliteStudyClient(db, {
    failOnSqlMatch: /finals_ai_active/,
  });

  const errors: unknown[] = [];
  const summary = await runStorageGc({
    bucket,
    study,
    now: NOW,
    batchSize: 2,
    logger: {
      log: () => undefined,
      error: (...args: unknown[]) => errors.push(args),
    },
  });

  assert.equal(summary.ok, false);
  assert.ok(summary.categories.finals_ai_active.error, "Expected finals_ai_active error");
  assert.ok(summary.categories.legacy_finals_corpus_r2.error, "Expected legacy_finals_corpus_r2 error");
  assert.equal(summary.categories.finals_ai_admissions.deleted, 2, "Expected bounded batchSize=2 deletion");
  assert.equal(summary.categories.finals_ai_admissions.error, undefined);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM finals_ai_admissions").get() as { c: number }).c, 3);
  assert.equal(errors.length, 2);
}

async function testGuestStepR2FailureKeepsDbRow() {
  const db = new DatabaseSync(":memory:");
  createSchema(db);
  const bucket = new MockR2Bucket();
  bucket.put("guest-ai-steps/s1/b1/fail.json");
  bucket.failDeleteKeys.add("guest-ai-steps/s1/b1/fail.json");
  db.exec(`
    INSERT INTO finals_guest_steps VALUES
      ('s1','b1','fail','advance','c1',NULL,0,'guest-ai-steps/s1/b1/fail.json',10,${NOW - 1000},${NOW - 2000});
  `);

  const study = createSqliteStudyClient(db);
  const summary = await runStorageGc({
    bucket,
    study,
    now: NOW,
    logger: { log: () => undefined, error: () => undefined },
  });

  assert.equal(summary.ok, false);
  assert.equal(summary.categories.finals_guest_steps.deleted, 0);
  assert.ok(summary.categories.finals_guest_steps.error);
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM finals_guest_steps").get() as { c: number }).c, 1);
}

function testConfigAndHelperContracts() {
  const wrangler = JSON.parse(readFileSync("wrangler.jsonc", "utf8")) as {
    triggers?: { crons?: string[] };
  };
  assert.ok(
    Array.isArray(wrangler.triggers?.crons) && wrangler.triggers.crons.length >= 1,
    "wrangler.jsonc must configure triggers.crons",
  );

  const workerSource = readFileSync("worker/index.ts", "utf8");
  assert.match(workerSource, /async\s+scheduled\s*\(/, "worker/index.ts must export scheduled() handler");
  assert.match(workerSource, /runStorageGcForEnv/, "worker/index.ts must invoke storage GC");

  const migrationSql = readFileSync(
    "supabase/migrations/202612180006_storage_gc_indexes.sql",
    "utf8",
  );
  assert.match(
    migrationSql,
    /CREATE INDEX IF NOT EXISTS\s+\w+\s+ON\s+study\.finals_guest_steps\s*\(\s*expires_at\s*\)/i,
    "Migration must index study.finals_guest_steps(expires_at)",
  );

  assert.equal(isLegacyCorpusKey("finals-corpus/pk/r1/m-draft.bin"), true);
  assert.equal(isLegacyCorpusKey("finals-corpus/pk/r1/m-vectors.bin"), true);
  assert.equal(isLegacyCorpusKey("finals-corpus/pk/corpus.json"), true);
  assert.equal(isLegacyCorpusKey("finals-index/pk/corpus.json"), true);
  assert.equal(isLegacyCorpusKey("finals/pk/doc1/abc.pdf"), false);
  assert.equal(isLegacyCorpusKey("private-chat/u1/att1"), false);
  assert.equal(isLegacyCorpusKey("guest-ai-steps/s/b/step.json"), false);
}

async function main() {
  testConfigAndHelperContracts();
  await testFullSweepAndGuardrails();
  await testFailureIsolationAndBatchCap();
  await testGuestStepR2FailureKeepsDbRow();
  console.log("Storage GC verification passed.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
