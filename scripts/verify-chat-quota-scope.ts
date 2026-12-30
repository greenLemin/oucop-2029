import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Static guard: no active chat quota query uses LIKE 'tutor:%:account:%' or LIKE 'tutor:%:guest:%'
const quotaFiles = [
  "lib/chat/guest-limits.ts",
  "lib/chat/store.ts",
  "lib/chat/tutor.ts",
  "lib/chat/files.ts",
  "lib/chat/multipart.ts",
];
for (const rel of quotaFiles) {
  const src = await readFile(path.join(root, rel), "utf8");
  assert.ok(
    !src.includes("tutor:%:account:%") && !src.includes("tutor:%:guest:%"),
    `${rel} must not contain leading-wildcard tutor LIKE quota patterns`,
  );
  assert.ok(
    !/\b(owner_id|user_id)\s+LIKE\b/i.test(src),
    `${rel} must not filter owner_id/user_id with LIKE`,
  );
}

// 2. Real PostgreSQL (PGlite) verification of migration 202612180023
const pg = new PGlite();
await pg.exec(`
  do $$
  begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then
      create role anon nologin;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then
      create role authenticated nologin;
    end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then
      create role service_role nologin;
    end if;
  end $$;
`);

const migrationPaths = [
  "supabase/migrations/202612180002_study.sql",
  "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
  "supabase/migrations/202612180021_scoped_study_batch_locks_and_rate_rpc.sql",
  "supabase/migrations/202612180023_chat_quota_scope_and_batch_gate.sql",
  "supabase/migrations/202612180024_tutor_import_rpc_and_attachment_index.sql",
  "supabase/migrations/202612180033_harden_tutor_import_busy_guards.sql",
];
for (const rel of migrationPaths) {
  await pg.exec(await readFile(path.join(root, rel), "utf8"));
}
await pg.exec("set search_path = public, study;");

// 2a. Verify generated quota_tier and quota_account values across all principal formats
const sampleOwners = [
  ["t-acct", "tutor:pharmacokinetics:account:user-1", "tutor-account", "user-1"],
  ["t-colon", "tutor:pharmacokinetics:account:auth0:user:9", "tutor-account", "auth0:user:9"],
  ["t-guest", "tutor:pharmacokinetics:guest:guest-1", "guest", "tutor:pharmacokinetics:guest:guest-1"],
  ["t-priv", "private-user-1", "private-chat", "private-user-1"],
  ["t-malformed", "tutor:only-two-parts", "private-chat", "tutor:only-two-parts"],
] as const;

for (const [id, ownerId] of sampleOwners) {
  await pg.query(
    `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ($1, $2, 't', 1, 1)`,
    [id, ownerId],
  );
  await pg.query(
    `insert into study.chat_skills(id, owner_id, name, slug, description, instructions, updated_at) values ($1, $2, 'n', $1, 'd', 'i', 1)`,
    [id, ownerId],
  );
  await pg.query(
    `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ($1, $1, $2, 'a.txt', 'text/plain', 10, 'k', 'ready', 1)`,
    [id, ownerId],
  );
}

for (const table of ["chat_threads", "chat_skills", "chat_attachments"] as const) {
  const res = await pg.query<{ id: string; quota_tier: string; quota_account: string }>(
    `select id, quota_tier, quota_account from study.${table} order by id`,
  );
  const byId = new Map(res.rows.map((r) => [r.id, r]));
  for (const [id, , expectedTier, expectedAccount] of sampleOwners) {
    const row = byId.get(id);
    assert.ok(row, `${table} missing row ${id}`);
    assert.equal(row.quota_tier, expectedTier, `${table} quota_tier mismatch for ${id}`);
    assert.equal(row.quota_account, expectedAccount, `${table} quota_account mismatch for ${id}`);
  }
}

// 2b. Verify all required B-tree indexes exist
const idxRes = await pg.query<{ indexname: string }>(
  `select indexname from pg_indexes where schemaname = 'study'`,
);
const idxNames = new Set(idxRes.rows.map((r) => r.indexname));
for (const required of [
  "chat_threads_quota_scope",
  "chat_threads_quota_tier_updated",
  "chat_skills_quota_scope",
  "chat_attachments_quota_scope_status",
  "chat_attachments_user",
  "chat_runs_owner",
  "chat_quizzes_thread",
  "chat_quizzes_owner",
]) {
  assert.ok(idxNames.has(required), `missing required index study.${required}`);
}

// 2c. Verify public.study_batch(jsonb, text[], jsonb) privileges
const privRes = await pg.query<{ svc: boolean; anon: boolean; auth: boolean }>(`
  select
    has_function_privilege('service_role', 'public.study_batch(jsonb,text[],jsonb)', 'EXECUTE') as svc,
    has_function_privilege('anon', 'public.study_batch(jsonb,text[],jsonb)', 'EXECUTE') as anon,
    has_function_privilege('authenticated', 'public.study_batch(jsonb,text[],jsonb)', 'EXECUTE') as auth
`);
assert.equal(privRes.rows[0]?.svc, true, "service_role must have EXECUTE on study_batch");
assert.equal(privRes.rows[0]?.anon, false, "anon must not have EXECUTE on study_batch");
assert.equal(privRes.rows[0]?.auth, false, "authenticated must not have EXECUTE on study_batch");

const importPrivRes = await pg.query<{ svc: boolean; anon: boolean; auth: boolean }>(`
  select
    has_function_privilege('service_role', 'public.import_tutor_threads(text[],text[],text,bigint,bigint,jsonb)', 'EXECUTE') as svc,
    has_function_privilege('anon', 'public.import_tutor_threads(text[],text[],text,bigint,bigint,jsonb)', 'EXECUTE') as anon,
    has_function_privilege('authenticated', 'public.import_tutor_threads(text[],text[],text,bigint,bigint,jsonb)', 'EXECUTE') as auth
`);
assert.equal(importPrivRes.rows[0]?.svc, true, "service_role must have EXECUTE on import_tutor_threads");
assert.equal(importPrivRes.rows[0]?.anon, false, "anon must not have EXECUTE on import_tutor_threads");
assert.equal(importPrivRes.rows[0]?.auth, false, "authenticated must not have EXECUTE on import_tutor_threads");

// 2d. Verify single-gate pass, fail, read-only SELECT preservation, and allowlist enforcement
const gateFailRes = await pg.query<{ out: Array<{ results: unknown[]; meta: { changes: number } }> }>(
  `select public.study_batch($1::jsonb, $2::text[], $3::jsonb) as out`,
  [
    JSON.stringify([
      {
        query: "UPDATE chat_threads SET title = ($1->>0) WHERE id = ($1->>1)",
        args: ["should-not-write", "t-acct"],
      },
      {
        query: "SELECT title FROM chat_threads WHERE id = ($1->>0)",
        args: ["t-acct"],
      },
    ]),
    ["quota:tutor-account"],
    JSON.stringify({
      query: "SELECT 1 AS ok FROM chat_threads WHERE id = ($1->>0) AND 1 = 0",
      args: ["t-acct"],
    }),
  ],
);
assert.equal(gateFailRes.rows[0].out[0].meta.changes, 0, "failed gate must skip mutating UPDATE");
assert.deepEqual(
  gateFailRes.rows[0].out[1].results,
  [{ title: "t" }],
  "failed gate must preserve read-only SELECT and leave row unchanged",
);

const gatePassRes = await pg.query<{ out: Array<{ results: unknown[]; meta: { changes: number } }> }>(
  `select public.study_batch($1::jsonb, $2::text[], $3::jsonb) as out`,
  [
    JSON.stringify([
      {
        query: "UPDATE chat_threads SET title = ($1->>0) WHERE id = ($1->>1)",
        args: ["updated-via-gate", "t-acct"],
      },
    ]),
    ["quota:tutor-account"],
    JSON.stringify({
      query: "SELECT 1 AS ok WHERE (SELECT COUNT(*) FROM chat_threads WHERE quota_tier = ($1->>0) AND quota_account = ($1->>1)) <= 10",
      args: ["tutor-account", "user-1"],
    }),
  ],
);
assert.equal(gatePassRes.rows[0].out[0].meta.changes, 1, "passing gate must execute mutating UPDATE");

// Invalid gate SQL must be rejected
await assert.rejects(
  pg.query(`select public.study_batch($1::jsonb, null, $2::jsonb)`, [
    JSON.stringify([{ query: "SELECT id FROM chat_threads LIMIT 1", args: [] }]),
    JSON.stringify({ query: "DELETE FROM chat_threads", args: [] }),
  ]),
  /Invalid study operation/,
  "non-SELECT gate must be rejected",
);
await assert.rejects(
  pg.query(`select public.study_batch($1::jsonb, null, $2::jsonb)`, [
    JSON.stringify([{ query: "SELECT id FROM chat_threads LIMIT 1", args: [] }]),
    JSON.stringify({ query: "SELECT 1 FROM pg_roles", args: [] }),
  ]),
  /Invalid study operation/,
  "gate referencing non-study table must be rejected",
);
await assert.rejects(
  pg.query(`select public.study_batch($1::jsonb, null, $2::jsonb)`, [
    JSON.stringify([{ query: "DROP TABLE chat_threads", args: [] }]),
    JSON.stringify({
      query: "SELECT 1 AS ok FROM chat_threads WHERE 1 = 0",
      args: [],
    }),
  ]),
  /Invalid study operation/,
  "invalid statement SQL must still be rejected even when gate fails",
);

// 3. End-to-end verification of saveRun and importTutorThreads single-gate payloads via PGlite
type BatchCall = {
  statements: Array<{ query: string; args: unknown[] }>;
  lock_keys?: string[];
  gate?: { query: string; args: unknown[] };
};
const batchCalls: BatchCall[] = [];
const importRpcCalls: Array<Record<string, unknown>> = [];
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.endsWith("/rest/v1/rpc/import_tutor_threads")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    importRpcCalls.push(body);
    try {
      const res = await pg.query<{ out: unknown }>(
        "select public.import_tutor_threads($1::text[], $2::text[], $3::text, $4::bigint, $5::bigint, $6::jsonb) as out",
        [
          body.p_from_owners ?? [],
          body.p_to_owners ?? [],
          body.p_account_scope ?? "",
          body.p_active_run_cutoff ?? 0,
          body.p_upload_cutoff ?? 0,
          JSON.stringify(body.p_limits ?? {}),
        ],
      );
      return new Response(JSON.stringify(res.rows[0].out), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ message: error instanceof Error ? error.message : String(error), code: "P0001" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
  }
  if (url.endsWith("/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as BatchCall;
    batchCalls.push(body);
    try {
      const res = await pg.query<{ out: unknown }>(
        "select public.study_batch($1::jsonb, $2::text[], $3::jsonb) as out",
        [
          JSON.stringify(body.statements ?? []),
          body.lock_keys ?? null,
          body.gate ? JSON.stringify(body.gate) : null,
        ],
      );
      return new Response(JSON.stringify(res.rows[0].out), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (error) {
      return new Response(
        JSON.stringify({ message: error instanceof Error ? error.message : String(error), code: "P0001" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
  }
  return originalFetch(input, init);
}) as typeof fetch;

// Clean seeded test rows before running store/tutor flows
await pg.exec(`
  delete from study.chat_attachment_chunks;
  delete from study.chat_attachments;
  delete from study.chat_message_reasoning;
  delete from study.chat_messages;
  delete from study.chat_runs;
  delete from study.chat_quizzes;
  delete from study.chat_skills;
  delete from study.chat_threads;
`);

const { env } = (await import("cloudflare:workers")) as unknown as {
  env: Record<string, string>;
};
env.SUPABASE_URL = "https://fixture.supabase.co";
env.SUPABASE_SECRET_KEY = "test-secret-key";

const { saveRun } = await import("../lib/chat/store");
const { importTutorThreads } = await import("../lib/chat/tutor");

// 3a. Verify saveRun uses single batch gate (8 subqueries once instead of 24/32)
const tutorOwner = "tutor:pharmacokinetics:account:student-gate";
const threadId = "thread-gate-1";
const runId = "run-gate-1";
const assistantId = "msg-gate-1";
const now = Date.now();
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at, head_id, active_run_id) values ($1,$2,'Gate Test',$3,$3,$4,$5)`,
  [threadId, tutorOwner, now, assistantId, runId],
);
await pg.query(
  `insert into study.chat_messages(id, thread_id, role, created_at, text, status, payload) values ($1,$2,'assistant',$3,'','pending','{}')`,
  [assistantId, threadId, now],
);
await pg.query(
  `insert into study.chat_runs(id, thread_id, owner_id, assistant_id, status, created_at, updated_at, payload) values ($1,$2,$3,$4,'running',$5,$5,'{}')`,
  [runId, threadId, tutorOwner, assistantId, now],
);

batchCalls.length = 0;
const hbRes = await saveRun(
  tutorOwner,
  threadId,
  runId,
  assistantId,
  { text: "Streaming chunk 1", reasoning: "step 1", status: "pending" },
  "tutor-account",
);
assert.equal(hbRes.saved, true, "heartbeat saveRun must succeed");
assert.equal(batchCalls.length, 1, "heartbeat saveRun must execute 1 study_batch RPC");
assert.deepEqual(batchCalls[0].lock_keys, ["quota:tutor-account"]);
assert.ok(batchCalls[0].gate, "heartbeat saveRun must pass a single batch gate");
const hbGateSubqueries = (batchCalls[0].gate!.query.match(/\bSELECT\s+COALESCE\s*\(\s*SUM\(/gi) ?? []).length;
assert.equal(hbGateSubqueries, 10, `saveRun gate must evaluate 10 aggregate subqueries (messages, reasoning, runs, quizzes, vectors x owner+global), got ${hbGateSubqueries}`);
for (const stmt of batchCalls[0].statements) {
  assert.ok(
    !/SUM\(length\(/i.test(stmt.query),
    `saveRun statement must not repeat quota subqueries: ${stmt.query}`,
  );
}

batchCalls.length = 0;
const doneRes = await saveRun(
  tutorOwner,
  threadId,
  runId,
  assistantId,
  { text: "Final answer text", reasoning: "done", status: "complete" },
  "tutor-account",
);
assert.equal(doneRes.saved, true, "completion saveRun must succeed");
assert.equal(doneRes.completed, true, "completion saveRun must mark run complete");
assert.equal(doneRes.threadUpdated, true, "completion saveRun must clear active_run_id");
assert.equal(batchCalls.length, 1, "completion saveRun must execute 1 study_batch RPC");
assert.ok(batchCalls[0].gate, "completion saveRun must pass a single batch gate");
const doneGateSubqueries = (batchCalls[0].gate!.query.match(/\bSELECT\s+COALESCE\s*\(\s*SUM\(/gi) ?? []).length;
assert.equal(doneGateSubqueries, 10, `completion saveRun gate must evaluate 10 aggregate subqueries (messages, reasoning, runs, quizzes, vectors x owner+global), got ${doneGateSubqueries}`);
for (const stmt of batchCalls[0].statements) {
  assert.ok(
    !/SUM\(length\(/i.test(stmt.query),
    `completion saveRun statement must not repeat quota subqueries: ${stmt.query}`,
  );
}

// 3b. Verify importTutorThreads executes the dual-locked RPC and transfers atomically
const guestId = "guest-gate-1";
const guestOwner = `tutor:pharmacokinetics:guest:${guestId}`;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ('g-thread-1', $1, 'Guest Thread', $2, $2)`,
  [guestOwner, now],
);
await pg.query(
  `insert into study.chat_skills(id, owner_id, name, slug, description, instructions, updated_at) values ('g-skill-1', $1, 'Skill', 'skill-1', 'd', 'i', $2)`,
  [guestOwner, now],
);

const importRpcStart = importRpcCalls.length;
const imported = await importTutorThreads(guestId, "student-gate");
assert.equal(imported.threads, 1, "importTutorThreads must transfer 1 guest thread");
assert.equal(imported.skills, 1, "importTutorThreads must transfer 1 guest skill");
assert.equal(imported.imported, 2, "importTutorThreads must report exact imported total");
assert.equal(importRpcCalls.length - importRpcStart, 1, "importTutorThreads must execute 1 import_tutor_threads RPC");
assert.equal(importRpcCalls.at(-1)?.p_account_scope, "student-gate", "import RPC must pass indexed account scope");

// Verify generated columns updated automatically after owner_id transfer
const transferred = await pg.query<{ owner_id: string; quota_tier: string; quota_account: string }>(
  `select owner_id, quota_tier, quota_account from study.chat_threads where id = 'g-thread-1'`,
);
assert.equal(transferred.rows[0]?.owner_id, tutorOwner);
assert.equal(transferred.rows[0]?.quota_tier, "tutor-account");
assert.equal(transferred.rows[0]?.quota_account, "student-gate");

// Active guest run must produce a retryable 409 without moving rows
const busyGuestId = "guest-busy-1";
const busyGuestOwner = `tutor:pharmacokinetics:guest:${busyGuestId}`;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at, active_run_id) values ('busy-thread-1', $1, 'Busy', $2, $2, 'run-live')`,
  [busyGuestOwner, now],
);
await assert.rejects(
  importTutorThreads(busyGuestId, "student-gate"),
  (err: unknown) => {
    const e = err as { status?: number; headers?: Record<string, string> };
    return e?.status === 409 && e?.headers?.["Retry-After"] === "3";
  },
  "busy importTutorThreads must reject with retryable HTTP 409",
);
const busyStillGuest = await pg.query<{ owner_id: string }>(
  `select owner_id from study.chat_threads where id = 'busy-thread-1'`,
);
assert.equal(busyStillGuest.rows[0]?.owner_id, busyGuestOwner, "busy import must leave guest row unchanged");

const expectBusy409 = (err: unknown) => {
  const e = err as { status?: number; headers?: Record<string, string>; message?: string };
  return (
    e?.status === 409 &&
    e?.headers?.["Retry-After"] === "3" &&
    e?.message === "Finish the guest response before syncing Tutor chats."
  );
};

// 3b-ii. Thread with active_run_id = 'deleting' must block import even when updated_at is stale
const deletingGuestId = "guest-deleting-1";
const deletingGuestOwner = `tutor:pharmacokinetics:guest:${deletingGuestId}`;
const staleTs = now - 10 * 60 * 1000;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at, active_run_id) values ('del-thread-1', $1, 'Deleting', $2, $2, 'deleting')`,
  [deletingGuestOwner, staleTs],
);
await assert.rejects(
  importTutorThreads(deletingGuestId, "student-gate"),
  expectBusy409,
  "deleting thread must block import regardless of updated_at",
);
assert.equal(
  (await pg.query<{ owner_id: string }>(`select owner_id from study.chat_threads where id = 'del-thread-1'`)).rows[0]?.owner_id,
  deletingGuestOwner,
  "deleting thread must remain guest-owned",
);

// 3b-iii. Long streaming run (stale chat_threads.updated_at, fresh chat_runs.updated_at) must block import
const hbGuestId = "guest-hb-1";
const hbGuestOwner = `tutor:pharmacokinetics:guest:${hbGuestId}`;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at, active_run_id) values ('hb-thread-1', $1, 'Long Stream', $2, $2, 'hb-run-1')`,
  [hbGuestOwner, staleTs],
);
await pg.query(
  `insert into study.chat_messages(id, thread_id, role, created_at, text, status, payload) values ('hb-msg-1', 'hb-thread-1', 'assistant', $1, '', 'pending', '{}')`,
  [staleTs],
);
await pg.query(
  `insert into study.chat_runs(id, thread_id, owner_id, assistant_id, status, created_at, updated_at, payload) values ('hb-run-1', 'hb-thread-1', $1, 'hb-msg-1', 'running', $2, $3, '{}')`,
  [hbGuestOwner, staleTs, now],
);
await assert.rejects(
  importTutorThreads(hbGuestId, "student-gate"),
  expectBusy409,
  "live chat_runs heartbeat must block import even when chat_threads.updated_at is stale",
);
await pg.query(`update study.chat_runs set status = 'cancelling' where id = 'hb-run-1'`);
await assert.rejects(
  importTutorThreads(hbGuestId, "student-gate"),
  expectBusy409,
  "live cancelling chat_runs heartbeat must block import",
);
assert.equal(
  (await pg.query<{ owner_id: string }>(`select owner_id from study.chat_threads where id = 'hb-thread-1'`)).rows[0]?.owner_id,
  hbGuestOwner,
  "long-running thread must remain guest-owned",
);

// 3b-iv. Active uploads (direct, multipart part/completing, and deleting session) must block import
const uploadGuestId = "guest-upload-1";
const uploadGuestOwner = `tutor:pharmacokinetics:guest:${uploadGuestId}`;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ('up-thread-1', $1, 'Uploading', $2, $2)`,
  [uploadGuestOwner, staleTs],
);
await pg.query(
  `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ('up-att-1', 'up-thread-1', $1, 'a.pdf', 'application/pdf', 100, 'guest-chat/u/up-att-1', 'uploading', $2)`,
  [uploadGuestOwner, now],
);
await assert.rejects(
  importTutorThreads(uploadGuestId, "student-gate"),
  expectBusy409,
  "active direct upload must block import",
);
await pg.query(
  `insert into study.chat_upload_sessions(attachment_id, upload_id, state, created_at, lease_token, lease_at) values ('up-att-1', 'mp-1', 'part', $1, 'tok-1', $2)`,
  [staleTs, now],
);
await assert.rejects(
  importTutorThreads(uploadGuestId, "student-gate"),
  expectBusy409,
  "active multipart upload with live lease must block import",
);
const expiredUploadTs = now - 2 * 60 * 60 * 1000;
await pg.query(
  `update study.chat_upload_sessions set state = 'deleting', created_at = $1, lease_at = $1 where attachment_id = 'up-att-1'`,
  [expiredUploadTs],
);
await assert.rejects(
  importTutorThreads(uploadGuestId, "student-gate"),
  expectBusy409,
  "upload session in deleting state must block import regardless of lease_at",
);

// 3b-v. Abandoned uploads (> upload cutoff, not deleting) and stale non-deleting active_run_id must NOT block import
const staleGuestId = "guest-stale-ok-1";
const staleGuestOwner = `tutor:pharmacokinetics:guest:${staleGuestId}`;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at, active_run_id) values ('stale-thread-1', $1, 'Stale OK', $2, $2, 'crashed-run-1')`,
  [staleGuestOwner, staleTs],
);
await pg.query(
  `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ('stale-att-direct', 'stale-thread-1', $1, 'old.pdf', 'application/pdf', 50, 'guest-chat/s/old', 'uploading', $2)`,
  [staleGuestOwner, expiredUploadTs],
);
await pg.query(
  `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ('stale-att-mp', 'stale-thread-1', $1, 'old2.pdf', 'application/pdf', 50, 'guest-chat/s/old2', 'uploading', $2)`,
  [staleGuestOwner, expiredUploadTs],
);
await pg.query(
  `insert into study.chat_upload_sessions(attachment_id, upload_id, state, created_at, lease_token, lease_at) values ('stale-att-mp', 'mp-old', 'open', $1, null, null)`,
  [expiredUploadTs],
);
const staleImported = await importTutorThreads(staleGuestId, "student-gate");
assert.equal(staleImported.threads, 1, "abandoned uploads and stale crashed run must not block import");
assert.equal(
  (await pg.query<{ owner_id: string }>(`select owner_id from study.chat_threads where id = 'stale-thread-1'`)).rows[0]?.owner_id,
  tutorOwner,
  "stale guest thread must transfer cleanly to account",
);

// 3c. Verify over-limit importTutorThreads rejects with 409 and leaves guest rows untouched
const overGuestId = "guest-over-1";
const overGuestOwner = `tutor:pharmacokinetics:guest:${overGuestId}`;
for (let i = 0; i < 25; i++) {
  await pg.query(
    `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ($1, $2, 'Full', $3, $3)`,
    [`over-acct-${i}`, "tutor:pharmacokinetics:account:student-full", now],
  );
}
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ('over-guest-t1', $1, 'Guest Over', $2, $2)`,
  [overGuestOwner, now],
);
await assert.rejects(
  importTutorThreads(overGuestId, "student-full"),
  (err: unknown) => (err as { status?: number })?.status === 409,
  "over-limit importTutorThreads must reject with HTTP 409",
);
const stillGuest = await pg.query<{ owner_id: string; quota_tier: string }>(
  `select owner_id, quota_tier from study.chat_threads where id = 'over-guest-t1'`,
);
assert.equal(stillGuest.rows[0]?.owner_id, overGuestOwner, "rejected import must leave guest row unchanged");
assert.equal(stillGuest.rows[0]?.quota_tier, "guest");

globalThis.fetch = originalFetch;
await pg.close();

console.log("Chat quota scope columns, indexes, and single-gate batch checks passed.");
