import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Boot real PostgreSQL (PGlite) with study schema + study_import_tutor_threads RPC migration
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
  "supabase/migrations/202612180025_study_import_tutor_threads_rpc.sql",
];
for (const rel of migrationPaths) {
  await pg.exec(await readFile(path.join(root, rel), "utf8"));
}
await pg.exec("set search_path = public, study;");

// 2. Verify function metadata: security invoker, search_path, service_role-only EXECUTE
const fnMeta = await pg.query<{
  prosecdef: boolean;
  proconfig: string[] | null;
  svc: boolean;
  anon: boolean;
  auth: boolean;
}>(`
  select
    p.prosecdef,
    p.proconfig,
    has_function_privilege('service_role', 'public.study_import_tutor_threads(text[],text[],text,bigint,bigint,bigint,jsonb)', 'EXECUTE') as svc,
    has_function_privilege('anon', 'public.study_import_tutor_threads(text[],text[],text,bigint,bigint,bigint,jsonb)', 'EXECUTE') as anon,
    has_function_privilege('authenticated', 'public.study_import_tutor_threads(text[],text[],text,bigint,bigint,bigint,jsonb)', 'EXECUTE') as auth
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname = 'study_import_tutor_threads'
`);
assert.equal(fnMeta.rows.length, 1, "study_import_tutor_threads must have exactly one overload");
assert.equal(fnMeta.rows[0].prosecdef, false, "study_import_tutor_threads must be security invoker");
assert.ok(
  fnMeta.rows[0].proconfig?.includes("search_path=pg_catalog, study"),
  `study_import_tutor_threads must set search_path = pg_catalog, study, got ${JSON.stringify(fnMeta.rows[0].proconfig)}`,
);
assert.equal(fnMeta.rows[0].svc, true, "service_role must have EXECUTE");
assert.equal(fnMeta.rows[0].anon, false, "anon must not have EXECUTE");
assert.equal(fnMeta.rows[0].auth, false, "authenticated must not have EXECUTE");

// 3. Verify sorted dual-key pg_advisory_xact_lock acquisition (quota:guest-chat & quota:tutor-account)
const expectedHashes = await pg.query<{ key: string; h: string }>(`
  select k as key, hashtextextended(k, 0)::text as h
  from unnest(array['quota:guest-chat', 'quota:tutor-account']) as k
  order by 1
`);
const migrationSql = await readFile(
  path.join(root, "supabase/migrations/202612180025_study_import_tutor_threads_rpc.sql"),
  "utf8",
);
assert.match(
  migrationSql,
  /unnest\(array\['quota:guest-chat',\s*'quota:tutor-account'\]\)[\s\S]*order by 1[\s\S]*pg_advisory_xact_lock\(hashtextextended\(v_lock_key,\s*0\)\)/i,
  "RPC must acquire quota:guest-chat and quota:tutor-account advisory locks in sorted order",
);

const observedLocks = await pg.transaction(async (tx) => {
  await tx.query(
    `select public.study_import_tutor_threads($1::text[], $2::text[], $3::text, $4::bigint, $5::bigint, $6::bigint, $7::jsonb)`,
    [
      ["tutor:pharmacokinetics:guest:lock-probe"],
      ["tutor:pharmacokinetics:account:lock-acct"],
      "lock-acct",
      Date.now(),
      125_000,
      3_600_000,
      JSON.stringify({
        max_threads: 25,
        max_global_threads: 10000,
        max_skills: 25,
        max_global_skills: 10000,
        max_files: 25,
        max_owner_bytes: 100000000,
        max_global_files: 10000,
        max_global_bytes: 2000000000,
        max_messages: 2000,
        max_transcript_chars: 12000000,
        max_global_messages: 200000,
        max_global_transcript_chars: 200000000,
        max_chunks: 2500,
        max_chunk_chars: 10000000,
        max_global_chunks: 500000,
        max_global_chunk_chars: 200000000,
      }),
    ],
  );
  const locks = await tx.query<{ lock_id: string }>(`
    select (((classid::bigint << 32) | (objid::bigint & x'ffffffff'::bigint))::text) as lock_id
    from pg_locks
    where locktype = 'advisory' and granted = true
  `);
  return new Set(locks.rows.map((r) => r.lock_id));
});
for (const { key, h } of expectedHashes.rows) {
  assert.ok(observedLocks.has(h), `study_import_tutor_threads must hold transaction advisory lock for ${key}`);
}

// 4. Wire fetch mock for lib/chat/tutor.ts + lib/chat/store.ts against PGlite
const originalFetch = globalThis.fetch;
let lastRpcPayload: Record<string, unknown> | null = null;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.endsWith("/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements?: unknown[];
      lock_keys?: string[];
      gate?: unknown;
    };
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
  if (url.endsWith("/rest/v1/rpc/study_import_tutor_threads")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    lastRpcPayload = body;
    try {
      const res = await pg.query<{ out: unknown }>(
        "select public.study_import_tutor_threads($1::text[], $2::text[], $3::text, $4::bigint, $5::bigint, $6::bigint, $7::jsonb) as out",
        [
          body.p_guest_owners,
          body.p_account_owners,
          body.p_account_scope,
          body.p_now,
          body.p_busy_window_ms,
          body.p_upload_reservation_ttl_ms,
          JSON.stringify(body.p_limits),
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

const { env } = (await import("cloudflare:workers")) as unknown as {
  env: Record<string, string>;
};
env.SUPABASE_URL = "https://fixture.supabase.co";
env.SUPABASE_SECRET_KEY = "test-secret-key";

const { importTutorThreads } = await import("../lib/chat/tutor");
const { quotaPolicyForTier } = await import("../lib/chat/guest-limits");
const { deleteThread } = await import("../lib/chat/store");
const {
  clearGuestTutorMarker,
  hasGuestTutorMarker,
  noteGuestTutorActivity,
  syncGuestTutor,
} = await import("../components/chat/tutorSync");

async function resetTables() {
  await pg.exec(`
    delete from study.chat_upload_parts;
    delete from study.chat_upload_sessions;
    delete from study.chat_attachment_chunks;
    delete from study.chat_attachments;
    delete from study.chat_checkpoints;
    delete from study.chat_quiz_attempts;
    delete from study.chat_quizzes;
    delete from study.chat_message_reasoning;
    delete from study.chat_messages;
    delete from study.chat_runs;
    delete from study.chat_skills;
    delete from study.chat_threads;
  `);
}

async function seedFullGuestBundle(guestId: string, course: string, now: number) {
  const owner = `tutor:${course}:guest:${guestId}`;
  const threadId = `t-${guestId}`;
  const msgId = `m-${guestId}`;
  const runId = `r-${guestId}`;
  const quizId = `q-${guestId}`;
  const attId = `a-${guestId}`;
  const skillId = `s-${guestId}`;

  await pg.query(
    `insert into study.chat_skills(id, owner_id, name, slug, description, instructions, updated_at) values ($1,$2,'Shared Skill','shared-slug','d','i',$3)`,
    [skillId, owner, now],
  );
  await pg.query(
    `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ($1,$2,'Guest Thread',$3,$3)`,
    [threadId, owner, now],
  );
  await pg.query(
    `insert into study.chat_messages(id, thread_id, role, created_at, text, status, payload) values ($1,$2,'assistant',$3,'hello','complete','{}')`,
    [msgId, threadId, now],
  );
  await pg.query(
    `insert into study.chat_message_reasoning(message_id, content, summary) values ($1,'think','sum')`,
    [msgId],
  );
  await pg.query(
    `insert into study.chat_runs(id, thread_id, owner_id, assistant_id, status, created_at, updated_at, payload) values ($1,$2,$3,$4,'complete',$5,$5,'{}')`,
    [runId, threadId, owner, msgId, now],
  );
  await pg.query(
    `insert into study.chat_quizzes(id, owner_id, thread_id, message_id, payload, created_at) values ($1,$2,$3,$4,'{}',$5)`,
    [quizId, owner, threadId, msgId, now],
  );
  await pg.query(
    `insert into study.chat_quiz_attempts(id, quiz_id, owner_id, payload, created_at) values ($1,$2,$3,'{}',$4)`,
    [`qa-${guestId}`, quizId, owner, now],
  );
  await pg.query(
    `insert into study.chat_checkpoints(id, thread_id, owner_id, message_id, payload, created_at) values ($1,$2,$3,$4,'{}',$5)`,
    [`cp-${guestId}`, threadId, owner, msgId, now],
  );
  await pg.query(
    `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ($1,$2,$3,'doc.pdf','application/pdf',256,'guest-chat/k','ready',$4)`,
    [attId, threadId, owner, now],
  );
  await pg.query(
    `insert into study.chat_attachment_chunks(id, attachment_id, ordinal, content, locator) values ($1,$2,0,'chunk-body','{}')`,
    [`ch-${guestId}`, attId],
  );
  return { owner, threadId, msgId, runId, quizId, attId, skillId };
}

async function countGuestRowsAcrossSevenTables(guestOwner: string): Promise<number> {
  const res = await pg.query<{ total: string }>(
    `select (
      (select count(*) from study.chat_skills where owner_id = $1) +
      (select count(*) from study.chat_threads where owner_id = $1) +
      (select count(*) from study.chat_runs where owner_id = $1) +
      (select count(*) from study.chat_quizzes where owner_id = $1) +
      (select count(*) from study.chat_quiz_attempts where owner_id = $1) +
      (select count(*) from study.chat_checkpoints where owner_id = $1) +
      (select count(*) from study.chat_attachments where user_id = $1)
    )::text as total`,
    [guestOwner],
  );
  return Number(res.rows[0].total);
}

// 5. Atomic 7-table commit + conflicting skill slug rename + zero guest rows remaining
await resetTables();
const now = Date.now();
const acctOwner = "tutor:pharmacokinetics:account:acct-atomic";
await pg.query(
  `insert into study.chat_skills(id, owner_id, name, slug, description, instructions, updated_at) values ('acct-skill-1',$1,'Existing','shared-slug','d','i',$2)`,
  [acctOwner, now],
);
const bundle1 = await seedFullGuestBundle("g-atomic", "pharmacokinetics", now);
assert.equal(await countGuestRowsAcrossSevenTables(bundle1.owner), 7);

const atomicRes = await importTutorThreads("g-atomic", "acct-atomic");
assert.equal(atomicRes.threads, 1);
assert.equal(atomicRes.skills, 1);
assert.equal(atomicRes.imported, 7);
assert.equal(
  await countGuestRowsAcrossSevenTables(bundle1.owner),
  0,
  "zero guest rows may remain across all 7 tables after commit",
);

const renamedSkill = await pg.query<{ owner_id: string; slug: string }>(
  `select owner_id, slug from study.chat_skills where id = $1`,
  [bundle1.skillId],
);
assert.equal(renamedSkill.rows[0]?.owner_id, acctOwner);
assert.equal(renamedSkill.rows[0]?.slug, `g-${bundle1.skillId}`, "conflicting skill slug must be renamed to g-<id>");

// Verify passed limits match quotaPolicyForTier("tutor-account")
const expectedPolicy = quotaPolicyForTier("tutor-account")!;
const sentLimits = ((lastRpcPayload as Record<string, unknown> | null)?.p_limits ?? {}) as Record<
  string,
  number | null
>;
assert.equal(sentLimits.max_threads, expectedPolicy.maxThreads);
assert.equal(sentLimits.max_global_threads, expectedPolicy.maxGlobalThreads);
assert.equal(sentLimits.max_skills, expectedPolicy.maxSkills);
assert.equal(sentLimits.max_global_skills, expectedPolicy.maxGlobalSkills);
assert.equal(sentLimits.max_files, expectedPolicy.maxFiles);
assert.equal(sentLimits.max_owner_bytes, expectedPolicy.maxOwnerBytes);
assert.equal(sentLimits.max_global_files, expectedPolicy.maxGlobalFiles);
assert.equal(sentLimits.max_global_bytes, expectedPolicy.maxGlobalBytes);
assert.equal(sentLimits.max_messages, expectedPolicy.maxMessages);
assert.equal(sentLimits.max_transcript_chars, expectedPolicy.maxTranscriptChars);
assert.equal(sentLimits.max_global_messages, expectedPolicy.maxGlobalMessages);
assert.equal(sentLimits.max_global_transcript_chars, expectedPolicy.maxGlobalTranscriptChars);
assert.equal(sentLimits.max_chunks, expectedPolicy.maxChunks);
assert.equal(sentLimits.max_chunk_chars, expectedPolicy.maxChunkChars);
assert.equal(sentLimits.max_global_chunks, expectedPolicy.maxGlobalChunks);
assert.equal(sentLimits.max_global_chunk_chars, expectedPolicy.maxGlobalChunkChars);

// 6. Busy rollback: active run within 125s -> HTTP 409 + Retry-After: 3, all 7 tables untouched
await resetTables();
const bundleBusy = await seedFullGuestBundle("g-busy", "pharmacokinetics", now);
await pg.query(
  `update study.chat_threads set active_run_id = 'run-live', updated_at = $1 where id = $2`,
  [now - 5_000, bundleBusy.threadId],
);
await assert.rejects(
  importTutorThreads("g-busy", "acct-busy"),
  (err: unknown) => {
    const e = err as { status?: number; headers?: Record<string, string> };
    return e?.status === 409 && e?.headers?.["Retry-After"] === "3";
  },
  "active run within 125s must throw 409 with Retry-After: 3",
);
assert.equal(
  await countGuestRowsAcrossSevenTables(bundleBusy.owner),
  7,
  "busy error must leave all 7 guest tables untouched",
);

// 7. Older deletion rollback: active_run_id = 'deleting' with very old updated_at -> HTTP 409 + Retry-After: 3
await pg.query(
  `update study.chat_threads set active_run_id = 'deleting', updated_at = $1 where id = $2`,
  [now - 86_400_000, bundleBusy.threadId],
);
await assert.rejects(
  importTutorThreads("g-busy", "acct-busy"),
  (err: unknown) => {
    const e = err as { status?: number; headers?: Record<string, string> };
    return e?.status === 409 && e?.headers?.["Retry-After"] === "3";
  },
  "older deleting thread must still throw 409 with Retry-After: 3 regardless of updated_at",
);
assert.equal(
  await countGuestRowsAcrossSevenTables(bundleBusy.owner),
  7,
  "older deletion conflict must leave all 7 guest tables untouched",
);

// 8. Stale non-deleting active_run_id older than 125s is allowed to import
await pg.query(
  `update study.chat_threads set active_run_id = 'run-stale', updated_at = $1 where id = $2`,
  [now - 200_000, bundleBusy.threadId],
);
const staleRes = await importTutorThreads("g-busy", "acct-busy");
assert.equal(staleRes.imported, 7, "stale non-deleting active_run_id older than 125s must import cleanly");

// 9. deleteThread defense-in-depth: refreshes updated_at when setting active_run_id = 'deleting'
await resetTables();
const oldTs = now - 86_400_000;
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ('del-t1', 'tutor:pharmacokinetics:guest:g-del', 'Old', $1, $1)`,
  [oldTs],
);
// Intercept deleteThread's second batch to inspect updated_at right after active_run_id='deleting' is set
const prevFetch = globalThis.fetch;
let capturedDeletingUpdatedAt: number | null = null;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const res = await prevFetch(input, init);
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.endsWith("/rest/v1/rpc/study_batch") && String(init?.body ?? "").includes("active_run_id='deleting'")) {
    const row = await pg.query<{ active_run_id: string | null; updated_at: string }>(
      `select active_run_id, updated_at::text from study.chat_threads where id = 'del-t1'`,
    );
    if (row.rows[0]?.active_run_id === "deleting") {
      capturedDeletingUpdatedAt = Number(row.rows[0].updated_at);
    }
  }
  return res;
}) as typeof fetch;
await deleteThread("tutor:pharmacokinetics:guest:g-del", "del-t1");
globalThis.fetch = prevFetch;
assert.ok(
  capturedDeletingUpdatedAt !== null && capturedDeletingUpdatedAt > oldTs + 60_000,
  `deleteThread must refresh updated_at when marking active_run_id='deleting' (old=${oldTs}, captured=${capturedDeletingUpdatedAt})`,
);

// 10. Quota rollback + env override sync from lib/chat/guest-limits.ts
await resetTables();
const bundleQuota = await seedFullGuestBundle("g-quota", "pharmacokinetics", now);
const prevMaxFiles = env.FINALS_TUTOR_CHAT_MAX_FILES;
env.FINALS_TUTOR_CHAT_MAX_FILES = "1";
await pg.query(
  `insert into study.chat_threads(id, owner_id, title, created_at, updated_at) values ('acct-q-t1','tutor:pharmacokinetics:account:acct-q','Acct',$1,$1)`,
  [now],
);
await pg.query(
  `insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values ('acct-q-a1','acct-q-t1','tutor:pharmacokinetics:account:acct-q','a.pdf','application/pdf',100,'tutor-chat/k','ready',$1)`,
  [now],
);
await assert.rejects(
  importTutorThreads("g-quota", "acct-q"),
  (err: unknown) => {
    const e = err as { status?: number; headers?: Record<string, string> };
    return e?.status === 409 && !e?.headers?.["Retry-After"];
  },
  "env-overridden maxFiles quota failure must throw 409 without Retry-After",
);
assert.equal(
  await countGuestRowsAcrossSevenTables(bundleQuota.owner),
  7,
  "quota failure must roll back all 7 tables",
);
if (prevMaxFiles === undefined) delete env.FINALS_TUTOR_CHAT_MAX_FILES;
else env.FINALS_TUTOR_CHAT_MAX_FILES = prevMaxFiles;

// 11. Stale uploading attachment (>1h old) does NOT count against max_files (matching activeGuestAttachmentSql)
env.FINALS_TUTOR_CHAT_MAX_FILES = "1";
await pg.query(
  `update study.chat_attachments set status = 'uploading', created_at = $1 where id = 'acct-q-a1'`,
  [now - 7_200_000],
);
const staleUploadRes = await importTutorThreads("g-quota", "acct-q");
assert.equal(staleUploadRes.imported, 7, "stale abandoned uploading reservation must not block import");
if (prevMaxFiles === undefined) delete env.FINALS_TUTOR_CHAT_MAX_FILES;
else env.FINALS_TUTOR_CHAT_MAX_FILES = prevMaxFiles;

// 12. Verify components/chat/tutorSync.ts retains localStorage["p2-tutor-sync"] on 409 busy, 409 quota, and 503, and clears only on full completion
const createMemStorage = () => {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
  };
};
const prevLocal = globalThis.localStorage;
const prevSession = globalThis.sessionStorage;
Object.defineProperty(globalThis, "localStorage", { value: createMemStorage(), configurable: true, writable: true });
Object.defineProperty(globalThis, "sessionStorage", { value: createMemStorage(), configurable: true, writable: true });

try {
  clearGuestTutorMarker();
  noteGuestTutorActivity();
  assert.equal(hasGuestTutorMarker(), true);

  // Busy 409 with Retry-After -> keeps marker
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "Finish the guest response before syncing Tutor chats." }), {
      status: 409,
      headers: { "Retry-After": "3" },
    })) as typeof fetch;
  await assert.rejects(syncGuestTutor({ force: true }));
  assert.equal(hasGuestTutorMarker(), true, "busy 409 must keep p2-tutor-sync marker");

  // Quota 409 without Retry-After -> keeps marker
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "Tutor Chat account limit reached." }), {
      status: 409,
    })) as typeof fetch;
  await assert.rejects(syncGuestTutor({ force: true }));
  assert.equal(hasGuestTutorMarker(), true, "quota 409 must keep p2-tutor-sync marker");

  // Unexpected 503 -> keeps marker
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: "This request couldn’t be completed. Please try again." }), {
      status: 503,
    })) as typeof fetch;
  await assert.rejects(syncGuestTutor({ force: true }));
  assert.equal(hasGuestTutorMarker(), true, "503 must keep p2-tutor-sync marker");

  // Full completion 200 -> clears marker
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ status: "imported", threads: 1, skills: 1, imported: 7 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
  const done = await syncGuestTutor({ force: true });
  assert.equal(done.status, "imported");
  assert.equal(hasGuestTutorMarker(), false, "full completion must clear p2-tutor-sync marker");
} finally {
  Object.defineProperty(globalThis, "localStorage", { value: prevLocal, configurable: true, writable: true });
  Object.defineProperty(globalThis, "sessionStorage", { value: prevSession, configurable: true, writable: true });
  globalThis.fetch = originalFetch;
  await pg.close();
}

console.log("Transactional study_import_tutor_threads RPC, locks, rollback, quotas, and tutorSync checks passed.");
