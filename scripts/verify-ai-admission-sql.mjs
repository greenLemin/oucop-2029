import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration0007Sql = await readFile(
  new URL("../supabase/migrations/202612180007_ai_admission_and_study_batch.sql", import.meta.url),
  "utf8",
);
const migration0013Sql = await readFile(
  new URL("../supabase/migrations/202612180013_admit_ai_call_scoped_counters.sql", import.meta.url),
  "utf8",
);
const migration0021Sql = await readFile(
  new URL("../supabase/migrations/202612180021_scoped_study_batch_locks_and_rate_rpc.sql", import.meta.url),
  "utf8",
);
const migration0018Sql = await readFile(
  new URL("../supabase/migrations/202612180018_sweep_expired_ai_admissions.sql", import.meta.url),
  "utf8",
);
const migration0019Sql = await readFile(
  new URL("../supabase/migrations/202612180019_admit_ai_call_usage_logging.sql", import.meta.url),
  "utf8",
);
const overviewSource = await readFile(
  new URL("../components/finals/AiOverview.tsx", import.meta.url),
  "utf8",
);

// Executable mirror of the PL/pgSQL lexical classifier. This always runs so
// scanner regressions are caught even when PGlite is unavailable; the PGlite
// section below runs the same cases against the actual migration SQL.
function classifyQuery(queryRaw) {
  const query = queryRaw.trim();
  if (/^select\s/i.test(query)) return true;
  if (!/^with\s/i.test(query) && !/\breturning\b/i.test(query)) return false;

  let i = 0;
  let inSingle = false;
  let escapeSingle = false;
  let inDouble = false;
  let escapeDouble = false;
  let dollarTag = "";
  let parenDepth = 0;
  let mainKw = "";
  let expectCteBody = false;
  let sawCteBody = false;
  const isWordStart = (ch) => /^[A-Za-z_]$/.test(ch);
  const isWordChar = (ch) => /^[A-Za-z0-9_$]$/.test(ch);
  const mainKeywords = new Set([
    "select", "insert", "update", "delete", "values", "table", "merge",
  ]);
  const dmlKeywords = new Set(["insert", "update", "delete", "merge"]);

  while (i < query.length) {
    if (dollarTag) {
      if (query.startsWith(dollarTag, i)) {
        i += dollarTag.length;
        dollarTag = "";
      } else {
        i += 1;
      }
      continue;
    }
    const ch = query[i];
    if (inSingle) {
      if (escapeSingle && ch === "\\") {
        i += 2;
      } else if (ch === "'") {
        if (query[i + 1] === "'") {
          i += 2;
        } else {
          inSingle = false;
          escapeSingle = false;
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (inDouble) {
      if (escapeDouble && ch === "\\") {
        i += 2;
      } else if (ch === '"') {
        if (query[i + 1] === '"') {
          i += 2;
        } else {
          inDouble = false;
          escapeDouble = false;
          i += 1;
        }
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'") {
      escapeSingle = false;
      if (i > 0) {
        const prev = query[i - 1];
        if ((prev === "e" || prev === "E") &&
          (i === 1 || !isWordChar(query[i - 2]))) {
          escapeSingle = true;
        } else if (prev === "&" && i > 1 && query[i - 2].toLowerCase() === "u" &&
          (i === 2 || !isWordChar(query[i - 3]))) {
          escapeSingle = true;
        }
      }
      inSingle = true;
      i += 1;
    } else if (ch === '"') {
      escapeDouble = i > 1 && query[i - 1] === "&" &&
        query[i - 2].toLowerCase() === "u" &&
        (i === 2 || !isWordChar(query[i - 3]));
      inDouble = true;
      i += 1;
    } else if (ch === "$") {
      let j = i + 1;
      if (query[j] === "$") {
        dollarTag = "$$";
        i = j + 1;
      } else if (j < query.length && isWordStart(query[j])) {
        j += 1;
        while (j < query.length && /^[A-Za-z0-9_]$/.test(query[j])) j += 1;
        if (query[j] === "$") {
          dollarTag = query.slice(i, j + 1);
          i = j + 1;
        } else {
          i += 1;
        }
      } else {
        i += 1;
      }
    } else if (ch === "(") {
      if (parenDepth === 0 && expectCteBody) {
        expectCteBody = false;
        sawCteBody = true;
        parenDepth = 1;
      } else if (parenDepth === 0 && sawCteBody && mainKw === "" &&
        /^\s*(\(|(select|insert|update|delete|values|table|with|merge)(?![A-Za-z0-9_$]))/i
          .test(query.slice(i + 1))) {
        return true;
      } else {
        parenDepth += 1;
      }
      i += 1;
    } else if (ch === ")") {
      if (parenDepth > 0) parenDepth -= 1;
      i += 1;
    } else if (isWordStart(ch)) {
      let j = i + 1;
      while (j < query.length && isWordChar(query[j])) j += 1;
      const word = query.slice(i, j).toLowerCase();
      if (parenDepth === 0) {
        if (word === "as" && mainKw === "") expectCteBody = true;
        if (mainKw === "" && mainKeywords.has(word)) {
          mainKw = word;
          if (word === "select" || word === "values" || word === "table") return true;
        } else if (word === "returning" && dmlKeywords.has(mainKw)) {
          return true;
        }
      }
      i = j;
    } else {
      i += 1;
    }
  }
  return false;
}

const classifierCases = [
  ["WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='sub' WHERE id IN (SELECT id FROM c)", false],
  ["WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(SELECT 'x') WHERE id IN (SELECT id FROM c)", false],
  ["WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(WITH d AS (SELECT 'y' AS v FROM finals_probe) SELECT v FROM d) WHERE id IN (SELECT id FROM c)", false],
  ["WITH c(id) AS (VALUES (4)) INSERT INTO finals_probe(id,value) SELECT 40, 's' WHERE EXISTS (SELECT 1 FROM c)", false],
  ["WITH c(id) AS (VALUES (40)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c)", false],
  ["WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='ret' WHERE id IN (SELECT id FROM c) RETURNING id", true],
  ["WITH c(id) AS (VALUES (41)) INSERT INTO finals_probe(id,value) SELECT id, 'r' FROM c RETURNING id", true],
  ["WITH c(id) AS (VALUES (42)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c) RETURNING id", true],
  ["WITH c AS (SELECT id FROM finals_probe WHERE id=1) (SELECT id FROM c)", true],
  ["WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) ((SELECT x FROM c))", true],
  ["WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) (VALUES (1))", true],
  ["WITH c AS (SELECT id FROM finals_probe WHERE id=1) (TABLE c)", true],
  ["WITH c AS (SELECT id FROM finals_probe WHERE id=1) SELECT id FROM c", true],
  ["WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n<3) SEARCH DEPTH FIRST BY n SET seq CYCLE n SET is_cycle USING path SELECT n FROM r, finals_probe WHERE finals_probe.id=1 ORDER BY n", true],
  ["WITH cte(x) AS MATERIALIZED (SELECT id FROM finals_probe WHERE id=1), cte2(y) AS NOT MATERIALIZED (SELECT x FROM cte) SELECT y FROM cte2", true],
  ["INSERT INTO finals_probe(id,value) VALUES (50, 'returning')", false],
  ["INSERT INTO finals_probe(id,value) VALUES (51, $tag$returning$tag$)", false],
  ["INSERT INTO finals_probe(id,value) VALUES (52, E'it\\'s returning')", false],
  ["INSERT INTO finals_probe(id,value) SELECT 53, value FROM finals_probe WHERE id=1 AND EXISTS (SELECT 1 FROM finals_probe AS \"returning\" WHERE \"returning\".id=1)", false],
  ["INSERT INTO finals_probe(id,value) VALUES (54, 'x') RETURNING id", true],
  ["WITH c AS (SELECT 'returning'::text AS v FROM finals_probe WHERE id=1) INSERT INTO finals_probe(id,value) SELECT 55, v FROM c", false],
  ["WITH c AS (SELECT 'insert'::text AS v FROM finals_probe WHERE id=1) SELECT v, 'delete' AS k FROM c", true],
  ["INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE FALSE", false],
];
for (const [query, expected] of classifierCases) {
  assert.equal(
    classifyQuery(query),
    expected,
    `classifier returned ${!expected} for: ${query}`,
  );
}

assert.match(overviewSource, /\.first<number>\("count"\)/, "AiOverview must read the count column");
assert.ok(!overviewSource.includes('.first<number>("count(*)")'), "bare count(*) column alias is wrong");
const overviewQueries = [...overviewSource.matchAll(/safeCount\("([^"]+)"\)/g)].map((match) => match[1]);
assert.equal(overviewQueries.length, 2, "expected both AiOverview count queries");
for (const query of overviewQueries) {
  assert.match(query, /\bAS count\b/i, `AiOverview query must alias count: ${query}`);
}
assert.match(overviewSource, /const metricsUnavailable = active === null \|\| minute === null;/);
assert.match(overviewSource, /\{active\} active requests · \{minute\} requests this minute/);

// Static migration 0013 contract checks.
const studyBatch0013Start = migration0013Sql.indexOf("create or replace function public.study_batch");
assert.ok(studyBatch0013Start > 0, "migration 0013 must redefine public.study_batch");
const studyBatch0013Sql = migration0013Sql.slice(studyBatch0013Start);
assert.match(
  studyBatch0013Sql,
  /if statements::text like '%INSERT INTO finals_ai_admissions%' then\s+perform pg_advisory_xact_lock\(290010\);/,
  "migration 0013 public.study_batch must preserve the 0004 guest quota/report admission marker",
);
assert.ok(
  studyBatch0013Sql.indexOf("pg_advisory_xact_lock(290010)") <
    studyBatch0013Sql.indexOf("for item in select * from jsonb_array_elements(statements)"),
  "migration 0013 admission marker lock must be acquired before executing any statement",
);
assert.ok(
  !studyBatch0013Sql.includes("admit_ai_call:global"),
  "migration 0013 public.study_batch must not acquire the global admission lock",
);
assert.match(
  migration0013Sql,
  /revoke all on table study\.finals_ai_rate_counters, study\.finals_ai_active_counters\s+from public, anon, authenticated;/,
);
assert.match(
  migration0013Sql,
  /grant select, insert, update, delete on table study\.finals_ai_rate_counters, study\.finals_ai_active_counters\s+to service_role;/,
);
const admit0013Start = migration0013Sql.indexOf("create or replace function public.admit_ai_call");
const admit0013End = migration0013Sql.indexOf("revoke all on function public.admit_ai_call");
assert.ok(admit0013Start >= 0 && admit0013End > admit0013Start, "migration 0013 must define public.admit_ai_call");
const admit0013Sql = migration0013Sql.slice(admit0013Start, admit0013End);
assert.ok(
  !admit0013Sql.includes("admit_ai_call:global"),
  "migration 0013 public.admit_ai_call must not acquire a global advisory lock",
);
assert.ok(
  admit0013Sql.includes("pg_advisory_xact_lock(hashtextextended(v_lock_scope, 0))"),
  "migration 0013 public.admit_ai_call must lock only caller user/ip scopes",
);
assert.ok(
  admit0013Sql.includes("finals_ai_rate_counters") && admit0013Sql.includes("finals_ai_active_counters"),
  "migration 0013 public.admit_ai_call must use atomic rate and active counter tables",
);
const periodicCleanupStart = admit0013Sql.indexOf("if v_bucket = 0 then");
const periodicCleanupEnd = admit0013Sql.indexOf("-- Subtransaction ensures", periodicCleanupStart);
assert.ok(
  periodicCleanupStart > 0 && periodicCleanupEnd > periodicCleanupStart,
  "migration 0013 must contain the periodic cleanup block before admission",
);
const periodicCleanupSql = admit0013Sql.slice(periodicCleanupStart, periodicCleanupEnd);
assert.ok(
  periodicCleanupSql.includes("delete from finals_ai_rate_counters"),
  "periodic cleanup must prune expired rate counters",
);
assert.ok(
  periodicCleanupSql.includes("scope_key <> 'global'"),
  "periodic cleanup must prune expired non-counter active rows",
);
assert.ok(
  !periodicCleanupSql.includes("finals_ai_active_counters"),
  "periodic cleanup must not lock or recompute active counters",
);
assert.ok(
  !periodicCleanupSql.includes("scope_key = 'global' or scope_key like 'global:%'") &&
    !periodicCleanupSql.includes("scope_key = 'anon-global' or scope_key like 'anon-global:%'"),
  "periodic cleanup must not partially delete counter-scoped active rows",
);
const release0013Start = migration0013Sql.indexOf("create or replace function public.release_ai_call");
const release0013End = migration0013Sql.indexOf("revoke all on function public.release_ai_call");
assert.ok(release0013Start >= 0 && release0013End > release0013Start, "migration 0013 must define public.release_ai_call");
const release0013Sql = migration0013Sql.slice(release0013Start, release0013End);
assert.match(
  release0013Sql,
  /order by c\.scope_key\s+for update;/,
  "migration 0013 release_ai_call must lock affected counters in deterministic order",
);
const releaseLockPos = release0013Sql.indexOf("order by c.scope_key");
const releaseCounterDeletePos = release0013Sql.indexOf("with deleted as (", releaseLockPos);
assert.ok(
  releaseLockPos > release0013Sql.indexOf("delete from finals_ai_active") &&
    releaseCounterDeletePos > releaseLockPos,
  "migration 0013 release_ai_call must lock counters before deleting global leases",
);
assert.match(
  migration0013Sql,
  /revoke all on function public\.release_ai_call\(text\) from public, anon, authenticated;/,
);
assert.match(
  migration0013Sql,
  /grant execute on function public\.release_ai_call\(text\) to service_role;/,
);

// Static migration 0021 contract checks (regression guard against global lock 290010
// and legacy fallback lock, plus storage_gc_* allowlist and per-scope window bounds).
const studyBatch0021Start = migration0021Sql.indexOf("create or replace function public.study_batch");
assert.ok(studyBatch0021Start > 0, "migration 0021 must redefine public.study_batch");
const studyBatch0021Sql = migration0021Sql.slice(studyBatch0021Start);
assert.ok(
  !studyBatch0021Sql.includes("290010"),
  "migration 0021 public.study_batch must not reintroduce global advisory lock 290010",
);
assert.ok(
  !studyBatch0021Sql.includes("quota:legacy-admissions"),
  "migration 0021 public.study_batch must not acquire quota:legacy-admissions fallback lock",
);
assert.ok(
  studyBatch0021Sql.includes("pg_advisory_xact_lock(hashtextextended(v_lock_key, 0))"),
  "migration 0021 public.study_batch must acquire domain-scoped advisory locks via hashtextextended",
);
assert.ok(
  studyBatch0021Sql.includes("\\m(finals_[a-z_]+|chat_[a-z_]+|storage_gc_[a-z_]+)\\M"),
  "migration 0021 public.study_batch allowlist must preserve storage_gc_* tables",
);
assert.match(
  migration0021Sql,
  /create or replace function public\.admit_rate_scopes\(/,
  "migration 0021 must define public.admit_rate_scopes",
);
assert.ok(
  migration0021Sql.includes("^-?[0-9]{1,9}$") && migration0021Sql.includes("^-?[0-9]{1,18}$"),
  "migration 0021 admit_rate_scopes must validate integer string bounds safely",
);
assert.match(
  migration0021Sql,
  /create or replace function public\.refund_rate_scopes\(/,
  "migration 0021 must define public.refund_rate_scopes",
);
assert.match(
  migration0021Sql,
  /revoke all on function public\.admit_rate_scopes\(text, jsonb, bigint, bigint, bigint\)\s+from public, anon, authenticated;/,
);
assert.match(
  migration0021Sql,
  /grant execute on function public\.admit_rate_scopes\(text, jsonb, bigint, bigint, bigint\)\s+to service_role;/,
);
assert.match(
  migration0021Sql,
  /revoke all on function public\.refund_rate_scopes\(text\[\], bigint\)\s+from public, anon, authenticated;/,
);
assert.match(
  migration0021Sql,
  /grant execute on function public\.refund_rate_scopes\(text\[\], bigint\)\s+to service_role;/,
);
assert.match(
  migration0021Sql,
  /revoke all on function public\.study_batch\(jsonb, text\[\]\) from public, anon, authenticated;/,
);
assert.match(
  migration0021Sql,
  /grant execute on function public\.study_batch\(jsonb, text\[\]\) to service_role;/,
);

// Static migration 0018 contract checks.
assert.match(
  migration0018Sql,
  /create or replace function public\.sweep_expired_ai_admissions\(/i,
  "migration 0018 must define public.sweep_expired_ai_admissions",
);
assert.match(
  migration0018Sql,
  /security invoker/i,
  "migration 0018 sweep_expired_ai_admissions must be security invoker",
);
assert.match(
  migration0018Sql,
  /where scope_key in \('anon-global', 'global'\)\s+order by scope_key\s+for update;/i,
  "migration 0018 must lock counter rows in alphabetical scope_key order",
);
assert.match(
  migration0018Sql,
  /revoke all on function public\.sweep_expired_ai_admissions\(bigint, integer, boolean, text\)\s+from public, anon, authenticated;/i,
);
assert.match(
  migration0018Sql,
  /grant execute on function public\.sweep_expired_ai_admissions\(bigint, integer, boolean, text\)\s+to service_role;/i,
);

let PGlite;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
} catch {
  PGlite = undefined;
}

if (!PGlite) {
  console.log(
    `Verified ${classifierCases.length} study_batch scanner classifier cases and AiOverview SQL static contracts ` +
    "(PGlite unavailable; executable SQL integration skipped).",
  );
} else {
  const pg = new PGlite();
  try {
    await pg.exec(`
      create role anon;
      create role authenticated;
      create role service_role;
      create schema study;
      create table study.finals_ai_admissions (
        call_id text not null,
        scope_key text not null,
        window_start bigint not null,
        expires_at bigint not null,
        primary key (call_id, scope_key)
      );
      create index finals_ai_admission_scope on study.finals_ai_admissions (scope_key, window_start, expires_at);
      create table study.finals_ai_active (
        call_id text not null,
        scope_key text not null,
        expires_at bigint not null,
        primary key (call_id, scope_key)
      );
      create index finals_ai_active_scope on study.finals_ai_active (scope_key, expires_at);
      create table study.finals_ai_calls (
        id text primary key not null,
        user_id text not null,
        day text not null,
        pool text not null
      );
      create index finals_ai_calls_day on study.finals_ai_calls (day);
      create table study.chat_runs (
        id text primary key,
        thread_id text not null,
        owner_id text not null,
        updated_at bigint not null,
        status text not null
      );
      create table study.finals_probe (id bigint primary key, value text);
      insert into study.finals_probe(id, value) values (1, 'one'), (2, 'two');
      create table study.storage_gc_cursors (
        cursor_key text primary key,
        cursor_value text,
        updated_at bigint not null default 0
      );
    `);

    // Baseline benchmark using migration 0004 style study_batch (global lock 290010 + COUNT(*) inserts).
    const migration0004Sql = await readFile(
      new URL("../supabase/migrations/202612180004_transactions.sql", import.meta.url),
      "utf8",
    );
    await pg.exec(migration0004Sql);
    await pg.exec("set search_path = study");

    const nowMs = Date.now();
    const windowStartMs = Math.floor(nowMs / 60_000) * 60_000;
    const admissionExpMs = windowStartMs + 120_000;
    const activeExpMs = nowMs + 135_000;

    function percentile(sorted, p) {
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
      return sorted[idx];
    }

    // Warm up query plans before timing.
    const baselineLatencies = [];
    const baselineStart = performance.now();
    await Promise.all(
      Array.from({ length: 20 }, async (_, u) => {
        const callId = `baseline-call-${u}`;
        const userScope = `user:bench-${u}`;
        const ipScope = `ip:bench-${u}`;
        const t0 = performance.now();
        await pg.query("select public.study_batch($1::jsonb)", [
          JSON.stringify([
            { query: "DELETE FROM finals_ai_admissions WHERE expires_at<=($1->>'0')::bigint", args: [nowMs] },
            { query: "DELETE FROM finals_ai_active WHERE expires_at<=($1->>'0')::bigint", args: [nowMs] },
          ]),
        ]);
        const scopes = [
          [userScope, 180, 2],
          [ipScope, 600, 48],
          ["global", 1200, 96],
        ];
        const stmts = [];
        for (const [scopeKey, perMin, conc] of scopes) {
          stmts.push({
            query: `INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at)
              SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE (
                SELECT COUNT(*) FROM finals_ai_admissions WHERE scope_key=($1->>'4') AND window_start=($1->>'5')::bigint AND expires_at>($1->>'6')::bigint
              )<($1->>'7')::bigint`,
            args: [callId, scopeKey, windowStartMs, admissionExpMs, scopeKey, windowStartMs, nowMs, perMin],
          });
          stmts.push({
            query: `INSERT INTO finals_ai_active(call_id,scope_key,expires_at)
              SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint WHERE (
                SELECT COUNT(*) FROM finals_ai_active WHERE scope_key=($1->>'3') AND expires_at>($1->>'4')::bigint
              )<($1->>'5')::bigint`,
            args: [callId, scopeKey, activeExpMs, scopeKey, nowMs, conc],
          });
        }
        await pg.query("select public.study_batch($1::jsonb)", [JSON.stringify(stmts)]);
        baselineLatencies.push(performance.now() - t0);
      }),
    );
    const baselineTotalMs = performance.now() - baselineStart;
    baselineLatencies.sort((a, b) => a - b);

    // Clean baseline rows before applying 0007 and 0010 migrations (twice each for idempotency).
    await pg.exec("truncate study.finals_ai_admissions, study.finals_ai_active");
    await pg.exec(migration0007Sql);
    await pg.exec(migration0013Sql);
    await pg.exec(migration0013Sql);
    await pg.exec(migration0018Sql);
    await pg.exec(migration0018Sql);
    await pg.exec("set search_path = study");

    // Verify live function definitions and table privileges in Postgres.
    const { rows: privilegeRows } = await pg.query(`
      select
        has_table_privilege('service_role', 'study.finals_ai_rate_counters', 'SELECT') as svc_rate_select,
        has_table_privilege('service_role', 'study.finals_ai_rate_counters', 'INSERT,UPDATE,DELETE') as svc_rate_write,
        has_table_privilege('service_role', 'study.finals_ai_active_counters', 'SELECT') as svc_active_select,
        has_table_privilege('service_role', 'study.finals_ai_active_counters', 'INSERT,UPDATE,DELETE') as svc_active_write,
        has_table_privilege('anon', 'study.finals_ai_rate_counters', 'SELECT') as anon_rate_select,
        has_table_privilege('authenticated', 'study.finals_ai_rate_counters', 'SELECT') as auth_rate_select,
        has_table_privilege('anon', 'study.finals_ai_active_counters', 'SELECT') as anon_active_select,
        has_table_privilege('authenticated', 'study.finals_ai_active_counters', 'SELECT') as auth_active_select
    `);
    for (const [column, value] of Object.entries(privilegeRows[0])) {
      assert.equal(
        value,
        column.startsWith("svc_"),
        `unexpected table privilege ${column}=${value}`,
      );
    }
    const { rows: sweepPrivRows } = await pg.query(`
      select
        has_function_privilege('service_role', 'public.sweep_expired_ai_admissions(bigint,integer,boolean,text)', 'EXECUTE') as svc_exec,
        has_function_privilege('anon', 'public.sweep_expired_ai_admissions(bigint,integer,boolean,text)', 'EXECUTE') as anon_exec,
        has_function_privilege('authenticated', 'public.sweep_expired_ai_admissions(bigint,integer,boolean,text)', 'EXECUTE') as auth_exec,
        has_function_privilege('public', 'public.sweep_expired_ai_admissions(bigint,integer,boolean,text)', 'EXECUTE') as pub_exec
    `);
    assert.deepEqual(
      sweepPrivRows[0],
      { svc_exec: true, anon_exec: false, auth_exec: false, pub_exec: false },
      "sweep_expired_ai_admissions must be executable only by service_role",
    );

    const { rows: batchDefRows } = await pg.query(
      "select pg_get_functiondef('public.study_batch(jsonb)'::regprocedure) as def",
    );
    assert.ok(
      batchDefRows[0].def.includes("pg_advisory_xact_lock(290010)"),
      "live public.study_batch must preserve the 290010 admission marker lock",
    );
    assert.ok(
      !batchDefRows[0].def.includes("admit_ai_call:global"),
      "live public.study_batch must not contain the global admission lock",
    );
    const { rows: admitDefRows } = await pg.query(
      "select pg_get_functiondef('public.admit_ai_call(text,text,integer,integer,text,integer,integer,integer,integer,bigint,bigint,bigint,bigint,text,integer,integer,integer,integer)'::regprocedure) as def",
    );
    assert.ok(
      !admitDefRows[0].def.includes("admit_ai_call:global"),
      "live public.admit_ai_call must not contain global advisory lock",
    );

    async function runStudyBatch(query, args = []) {
      const result = await pg.query(
        "select public.study_batch($1::jsonb) as out",
        [JSON.stringify([{ query, args }])],
      );
      return result.rows[0].out[0];
    }
    function assertWrite(result, changes, label) {
      assert.equal(result.results.length, 0, `${label}: expected no result rows`);
      assert.equal(result.meta.changes, changes, `${label}: unexpected changes count`);
    }
    function assertRows(result, rows, label) {
      assert.equal(result.results.length, rows, `${label}: unexpected result rows`);
      assert.equal(result.meta.changes, rows, `${label}: unexpected changes count`);
    }

    let result = await runStudyBatch(
      "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='in-subquery' WHERE id IN (SELECT id FROM c)",
    );
    assertWrite(result, 1, "rowless CTE UPDATE IN subquery");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(SELECT 'inline-subquery') WHERE id IN (SELECT id FROM c)",
    );
    assertWrite(result, 1, "rowless CTE UPDATE SET subquery");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(WITH d AS (SELECT 'nested' AS v FROM finals_probe WHERE id=1) SELECT v FROM d) WHERE id IN (SELECT id FROM c)",
    );
    assertWrite(result, 1, "rowless CTE UPDATE nested CTE subquery");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (4)) INSERT INTO finals_probe(id,value) SELECT 40, 'inserted' FROM c WHERE EXISTS (SELECT 1 FROM c)",
    );
    assertWrite(result, 1, "rowless CTE INSERT EXISTS subquery");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (40)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c)",
    );
    assertWrite(result, 1, "rowless CTE DELETE IN subquery");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='updated-returning' WHERE id IN (SELECT id FROM c) RETURNING id",
    );
    assertRows(result, 1, "CTE UPDATE RETURNING");

    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (41)) INSERT INTO finals_probe(id,value) SELECT id, 'insert-returning' FROM c RETURNING id",
    );
    assertRows(result, 1, "CTE INSERT RETURNING");

    await pg.exec("insert into study.finals_probe(id,value) values (42,'delete-returning')");
    result = await runStudyBatch(
      "WITH c(id) AS (VALUES (42)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c) RETURNING id",
    );
    assertRows(result, 1, "CTE DELETE RETURNING");

    result = await runStudyBatch(
      "WITH c AS (SELECT id FROM finals_probe WHERE id=1) (SELECT id FROM c)",
    );
    assertRows(result, 1, "parenthesized SELECT main");

    result = await runStudyBatch(
      "WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) ((SELECT x FROM c))",
    );
    assertRows(result, 1, "doubly parenthesized SELECT main");

    result = await runStudyBatch(
      "WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) (VALUES (1))",
    );
    assertRows(result, 1, "parenthesized VALUES main");

    result = await runStudyBatch(
      "WITH c AS (SELECT id FROM finals_probe WHERE id=1) (TABLE c)",
    );
    assertRows(result, 1, "parenthesized TABLE main");

    result = await runStudyBatch(
      "WITH c AS (SELECT id FROM finals_probe WHERE id=1) SELECT id FROM c",
    );
    assertRows(result, 1, "WITH SELECT main");

    result = await runStudyBatch(
      "WITH cte(x) AS MATERIALIZED (SELECT id FROM finals_probe WHERE id=1), cte2(y) AS NOT MATERIALIZED (SELECT x FROM cte) SELECT y FROM cte2",
    );
    assertRows(result, 1, "column-list/materialized CTE SELECT");

    result = await runStudyBatch(
      "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n<3) SEARCH DEPTH FIRST BY n SET seq CYCLE n SET is_cycle USING path SELECT n FROM r, finals_probe WHERE finals_probe.id=1 ORDER BY n",
    );
    assertRows(result, 3, "SEARCH/CYCLE recursive main");

    result = await runStudyBatch(
      "INSERT INTO finals_probe(id,value) VALUES (50, 'returning')",
    );
    assertWrite(result, 1, "literal returning keyword");

    result = await runStudyBatch(
      "INSERT INTO finals_probe(id,value) VALUES (51, $tag$returning$tag$)",
    );
    assertWrite(result, 1, "dollar-quoted returning keyword");

    result = await runStudyBatch(
      "INSERT INTO finals_probe(id,value) VALUES (52, E'it\\'s returning')",
    );
    assertWrite(result, 1, "E-string escaped returning keyword");

    result = await runStudyBatch(
      "INSERT INTO finals_probe(id,value) SELECT 53, value FROM finals_probe WHERE id=1 AND EXISTS (SELECT 1 FROM finals_probe AS \"returning\" WHERE \"returning\".id=1)",
    );
    assertWrite(result, 1, "quoted identifier returning keyword");

    result = await runStudyBatch(
      "INSERT INTO finals_probe(id,value) VALUES (54, 'x') RETURNING id",
    );
    assertRows(result, 1, "top-level RETURNING");

    result = await runStudyBatch(
      "WITH c AS (SELECT 'returning'::text AS v FROM finals_probe WHERE id=1) INSERT INTO finals_probe(id,value) SELECT 55, v FROM c",
    );
    assertWrite(result, 1, "CTE literal returning keyword in writable CTE");

    result = await runStudyBatch(
      "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE FALSE",
      ["guest-quota-lock", "guest-quota-lock", 0, 0],
    );
    assertWrite(result, 0, "guestQuotaLock no-op marker");

    // Verify the guest admission marker lock is acquired before executing statements.
    await pg.exec("begin");
    await pg.query("select public.study_batch($1::jsonb)", [
      JSON.stringify([
        {
          query:
            "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE FALSE",
          args: ["guest-quota-lock", "guest-quota-lock", 0, 0],
        },
      ]),
    ]);
    const { rows: batchLockRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(batchLockRows.length, 1, "study_batch admission marker must hold one advisory lock");
    assert.equal(Number(batchLockRows[0].objid), 290010, "study_batch admission marker must lock 290010");

    // Functional tests for public.admit_ai_call and public.release_ai_call.
    async function callAdmit(opts) {
      const { rows } = await pg.query(
        `select public.admit_ai_call(
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
        ) as out`,
        [
          opts.callId,
          opts.userScope,
          opts.userPerMin ?? 180,
          opts.userConc ?? 2,
          opts.ipScope ?? null,
          opts.ipScope ? (opts.ipPerMin ?? 600) : null,
          opts.ipScope ? (opts.ipConc ?? 48) : null,
          opts.globalPerMin ?? 1200,
          opts.globalConc ?? 96,
          opts.now ?? nowMs,
          opts.windowStart ?? windowStartMs,
          opts.admissionExp ?? admissionExpMs,
          opts.activeExp ?? activeExpMs,
          opts.anonIpScope ?? null,
          opts.anonIpScope ? (opts.anonIpPerMin ?? 30) : null,
          opts.anonIpScope ? (opts.anonIpConc ?? 2) : null,
          opts.anonGlobalPerMin ?? null,
          opts.anonGlobalConc ?? null,
        ],
      );
      return rows[0].out;
    }

    // 1. Per-user concurrency cap & atomic rollback on denial
    let out = await callAdmit({ callId: "u1-c1", userScope: "user:u1", ipScope: "ip:ip1", userConc: 1 });
    assert.deepEqual(out, { admitted: true });
    out = await callAdmit({ callId: "u1-c2", userScope: "user:u1", ipScope: "ip:ip1", userConc: 1 });
    assert.deepEqual(out, { admitted: false, scope: "user", kind: "concurrency" });
    const { rows: u1RateAfterDeny } = await pg.query(
      "select count from study.finals_ai_rate_counters where scope_key = 'user:u1' and window_start = $1",
      [windowStartMs],
    );
    assert.equal(Number(u1RateAfterDeny[0].count), 1, "denied concurrency must roll back rate increment");

    // Release u1-c1 (and verify idempotent second release)
    await pg.query("select public.release_ai_call($1)", ["u1-c1"]);
    await pg.query("select public.release_ai_call($1)", ["u1-c1"]);
    const { rows: globalActiveAfterRelease } = await pg.query(
      "select active_count from study.finals_ai_active_counters where scope_key = 'global'",
    );
    assert.equal(Number(globalActiveAfterRelease[0].active_count), 0, "release_ai_call must decrement global active_count once");

    // 2. Per-user rate cap
    out = await callAdmit({ callId: "u1-c3", userScope: "user:u1", ipScope: "ip:ip1", userPerMin: 1, userConc: 2 });
    assert.deepEqual(out, { admitted: false, scope: "user", kind: "rate" });

    // 3. Per-IP concurrency cap & atomic rollback of user rate counter
    out = await callAdmit({ callId: "ip-c1", userScope: "user:u2", ipScope: "ip:shared", ipConc: 1 });
    assert.deepEqual(out, { admitted: true });
    out = await callAdmit({ callId: "ip-c2", userScope: "user:u3", ipScope: "ip:shared", ipConc: 1 });
    assert.deepEqual(out, { admitted: false, scope: "ip", kind: "concurrency" });
    const { rows: u3RateAfterIpDeny } = await pg.query(
      "select count from study.finals_ai_rate_counters where scope_key = 'user:u3' and window_start = $1",
      [windowStartMs],
    );
    assert.equal(u3RateAfterIpDeny.length, 0, "IP denial must roll back user rate counter insert");
    await pg.query("select public.release_ai_call($1)", ["ip-c1"]);

    // 4. Global concurrency cap + self-healing expired-lease recovery
    out = await callAdmit({
      callId: "g-c1",
      userScope: "user:g1",
      ipScope: "ip:g1",
      globalConc: 1,
      activeExp: nowMs + 5_000,
    });
    assert.deepEqual(out, { admitted: true });
    out = await callAdmit({
      callId: "g-c2",
      userScope: "user:g2",
      ipScope: "ip:g2",
      globalConc: 1,
      now: nowMs + 1_000,
    });
    assert.deepEqual(out, { admitted: false, scope: "global", kind: "concurrency" });
    // Advance clock past g-c1's expiry without calling release_ai_call; next call must self-heal and admit.
    out = await callAdmit({
      callId: "g-c3",
      userScope: "user:g2",
      ipScope: "ip:g2",
      globalConc: 1,
      now: nowMs + 10_000,
      activeExp: nowMs + 145_000,
    });
    assert.deepEqual(out, { admitted: true }, "expired global lease must self-heal without explicit release");
    await pg.query("select public.release_ai_call($1)", ["g-c3"]);

    // 5. Global rate cap rollback
    const { rows: beforeGlobalDeny } = await pg.query(
      "select count from study.finals_ai_rate_counters where scope_key = 'global' and window_start = $1",
      [windowStartMs],
    );
    const currentGlobalRate = Number(beforeGlobalDeny[0].count);
    out = await callAdmit({
      callId: "g-rate-deny",
      userScope: "user:g-rate",
      ipScope: "ip:g-rate",
      globalPerMin: currentGlobalRate,
    });
    assert.deepEqual(out, { admitted: false, scope: "global", kind: "rate" });
    const { rows: afterGlobalDeny } = await pg.query(
      "select count from study.finals_ai_rate_counters where scope_key = 'user:g-rate' and window_start = $1",
      [windowStartMs],
    );
    assert.equal(afterGlobalDeny.length, 0, "global rate denial must roll back user rate counter");

    // 5b. Periodic cleanup must NOT partially delete counter-scoped leases or
    // recompute counters while expired rows remain: >200 expired counter rows and
    // subsequent release_ai_call must never undercount global/anon-global counters.
    await pg.exec("truncate study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters");
    await pg.exec(`
      insert into study.finals_ai_active(call_id, scope_key, expires_at)
      select
        'cleanup-expired-global-' || g,
        case when g % 2 = 0 then 'global' else 'global:3' end,
        ${nowMs - 1000}
      from generate_series(1, 205) as g;
      insert into study.finals_ai_active(call_id, scope_key, expires_at)
      select
        'cleanup-expired-anon-' || g,
        case when g % 2 = 0 then 'anon-global' else 'anon-global:2' end,
        ${nowMs - 500}
      from generate_series(1, 202) as g;
      insert into study.finals_ai_active(call_id, scope_key, expires_at) values
        ('cleanup-live-global', 'global:1', ${nowMs + 60000}),
        ('cleanup-live-anon', 'anon-global', ${nowMs + 60000}),
        ('cleanup-expired-user', 'user:cleanup-stale', ${nowMs - 500});
      insert into study.finals_ai_active_counters(scope_key, active_count, updated_at) values
        ('anon-global', 203, ${nowMs}),
        ('global', 206, ${nowMs});
      insert into study.finals_ai_rate_counters(scope_key, window_start, count, expires_at) values
        ('user:cleanup-stale', 1, 3, ${nowMs - 500});
    `);
    let cleanupCallId = null;
    for (let i = 0; i < 1000 && cleanupCallId === null; i++) {
      const candidate = `cleanup-call-${i}`;
      const { rows: bucketRows } = await pg.query(
        "select (hashtextextended($1, 0) & 15)::integer as bucket",
        [candidate],
      );
      if (Number(bucketRows[0].bucket) === 0) cleanupCallId = candidate;
    }
    assert.ok(cleanupCallId, "must find a call id in the periodic cleanup bucket");
    out = await callAdmit({
      callId: cleanupCallId,
      userScope: "user:cleanup-new",
      ipScope: null,
      now: nowMs,
      globalConc: 1000,
    });
    assert.deepEqual(out, { admitted: true });
    const { rows: cleanupPartialRows } = await pg.query(
      `select
        (select count(*)::integer from study.finals_ai_active
          where expires_at <= $1
            and (scope_key = 'global' or scope_key like 'global:%')) as expired_global,
        (select count(*)::integer from study.finals_ai_active
          where expires_at <= $1
            and (scope_key = 'anon-global' or scope_key like 'anon-global:%')) as expired_anon,
        (select count(*)::integer from study.finals_ai_active
          where expires_at <= $1
            and scope_key <> 'global' and scope_key not like 'global:%'
            and scope_key <> 'anon-global' and scope_key not like 'anon-global:%') as expired_other,
        (select count(*)::integer from study.finals_ai_rate_counters where expires_at <= $1) as rate_expired`,
      [nowMs],
    );
    assert.equal(Number(cleanupPartialRows[0].expired_global), 205, "periodic cleanup must not partially delete expired global leases");
    assert.equal(Number(cleanupPartialRows[0].expired_anon), 202, "periodic cleanup must not partially delete expired anon-global leases");
    assert.equal(Number(cleanupPartialRows[0].expired_other), 0, "cleanup must delete expired non-counter active rows");
    assert.equal(Number(cleanupPartialRows[0].rate_expired), 0, "cleanup must delete expired rate rows");
    const { rows: cleanupCounterRows } = await pg.query(
      "select scope_key, active_count from study.finals_ai_active_counters order by scope_key",
    );
    assert.deepEqual(
      cleanupCounterRows.map((row) => [row.scope_key, Number(row.active_count)]),
      [["anon-global", 203], ["global", 207]],
      "periodic cleanup must leave active counters untouched before admitting",
    );

    const { rows: leftoverExpiredRows } = await pg.query(
      `select call_id
       from study.finals_ai_active
       where (scope_key = 'global' or scope_key like 'global:%')
         and expires_at <= $1
       order by call_id
       limit 1`,
      [nowMs],
    );
    assert.equal(leftoverExpiredRows.length, 1, "must have a leftover expired global lease after partial cleanup window");
    const leftoverExpiredCallId = leftoverExpiredRows[0].call_id;
    await pg.query("select public.release_ai_call($1)", [leftoverExpiredCallId]);
    const { rows: cleanupAfterRelease } = await pg.query(
      `select
        (select active_count::integer from study.finals_ai_active_counters where scope_key = 'global') as counter,
        (select count(*)::integer from study.finals_ai_active
          where (scope_key = 'global' or scope_key like 'global:%') and expires_at > $1) as live,
        (select count(*)::integer from study.finals_ai_active
          where (scope_key = 'global' or scope_key like 'global:%') and expires_at <= $1) as expired,
        (select count(*)::integer from study.finals_ai_active
          where scope_key = 'global' or scope_key like 'global:%') as total`,
      [nowMs],
    );
    assert.equal(Number(cleanupAfterRelease[0].live), 2, "two global leases should be live after cleanup admission");
    assert.equal(Number(cleanupAfterRelease[0].expired), 204, "releasing one leftover expired lease must delete only that lease");
    assert.equal(Number(cleanupAfterRelease[0].counter), Number(cleanupAfterRelease[0].total), "global counter must stay consistent with remaining rows after expired release");
    assert.ok(
      Number(cleanupAfterRelease[0].counter) >= Number(cleanupAfterRelease[0].live),
      "release of a leftover expired lease must never undercount below live rows",
    );

    // Self-heal deletes ALL >200 expired anon-global leases for the scope before
    // recomputing active_count, so subsequent release/counter behavior stays exact.
    out = await callAdmit({
      callId: "cleanup-selfheal-anon",
      userScope: "user:cleanup-selfheal",
      ipScope: null,
      anonIpScope: "anon-ip:cleanup-selfheal",
      anonGlobalPerMin: 100,
      anonGlobalConc: 3,
      now: nowMs,
      globalConc: 1000,
    });
    assert.deepEqual(out, { admitted: true });
    const { rows: selfHealRows } = await pg.query(
      `select
        (select active_count::integer from study.finals_ai_active_counters where scope_key = 'anon-global') as counter,
        (select count(*)::integer from study.finals_ai_active
          where (scope_key = 'anon-global' or scope_key like 'anon-global:%') and expires_at > $1) as live,
        (select count(*)::integer from study.finals_ai_active
          where (scope_key = 'anon-global' or scope_key like 'anon-global:%') and expires_at <= $1) as expired`,
      [nowMs],
    );
    assert.deepEqual(
      [Number(selfHealRows[0].counter), Number(selfHealRows[0].live), Number(selfHealRows[0].expired)],
      [2, 2, 0],
      "self-heal must delete all expired anon-global leases and set counter to live+1",
    );
    await pg.query("select public.release_ai_call($1)", ["cleanup-selfheal-anon"]);
    const { rows: selfHealReleaseRows } = await pg.query(
      `select active_count::integer as counter
       from study.finals_ai_active_counters where scope_key = 'anon-global'`,
    );
    assert.equal(Number(selfHealReleaseRows[0].counter), 1, "release after self-heal must decrement anon-global counter exactly once");

    // 5c. release_ai_call decrements both global and anon-global counters once and deletes all leases.
    await pg.exec("truncate study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters");
    out = await callAdmit({
      callId: "anon-rel-1",
      userScope: "user:anon-rel",
      ipScope: "ip:anon-rel",
      anonIpScope: "anon-ip:anon-rel",
      anonGlobalPerMin: 10,
      anonGlobalConc: 4,
      userConc: 2,
      globalConc: 10,
    });
    assert.deepEqual(out, { admitted: true });
    await pg.query("select public.release_ai_call($1)", ["anon-rel-1"]);
    await pg.query("select public.release_ai_call($1)", ["anon-rel-1"]);
    const { rows: releasedBothRows } = await pg.query(
      "select scope_key, active_count from study.finals_ai_active_counters where scope_key in ('anon-global', 'global') order by scope_key",
    );
    assert.deepEqual(
      releasedBothRows.map((row) => [row.scope_key, Number(row.active_count)]),
      [["anon-global", 0], ["global", 0]],
      "release_ai_call must decrement both counters exactly once",
    );
    const { rows: activeAfterBoth } = await pg.query(
      "select count(*)::integer as n from study.finals_ai_active where call_id = 'anon-rel-1'",
    );
    assert.equal(Number(activeAfterBoth[0].n), 0, "release_ai_call must delete all call leases");

    // 6. Verify pg_locks inside a transaction holds ONLY user and ip scoped advisory locks (no global lock)
    await pg.exec("begin");
    await callAdmit({ callId: "lock-check-1", userScope: "user:lock-u1", ipScope: "ip:lock-ip1" });
    const { rows: lockRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(lockRows.length, 2, "admit_ai_call must hold exactly 2 scoped advisory locks (user + ip) and zero global locks");

    // 7. 20-distinct-user concurrent admission benchmark (post-fix)
    await pg.exec("truncate study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters");
    const postFixLatencies = [];
    const postFixStart = performance.now();
    const postFixPromises = Array.from({ length: 20 }, async (_, u) => {
      const t0 = performance.now();
      const res = await callAdmit({
        callId: `postfix-call-${u}`,
        userScope: `user:bench-${u}`,
        ipScope: `ip:bench-${u}`,
      });
      postFixLatencies.push(performance.now() - t0);
      assert.deepEqual(res, { admitted: true });
    });
    await Promise.all(postFixPromises);
    const postFixTotalMs = performance.now() - postFixStart;
    postFixLatencies.sort((a, b) => a - b);

    // Verify exact global counts after 20 concurrent admissions
    const { rows: benchGlobalCount } = await pg.query(
      "select count from study.finals_ai_rate_counters where scope_key = 'global' and window_start = $1",
      [windowStartMs],
    );
    assert.equal(Number(benchGlobalCount[0].count), 20, "20 distinct users must record exact global rate count of 20");
    const { rows: benchGlobalActive } = await pg.query(
      "select active_count from study.finals_ai_active_counters where scope_key = 'global'",
    );
    assert.equal(Number(benchGlobalActive[0].active_count), 20, "20 distinct users must record exact global active_count of 20");

    // 8. AiOverview SQL verification against finals_ai_active and finals_ai_rate_counters
    await pg.exec("truncate study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters");
    await pg.exec(`
      insert into study.finals_ai_active(call_id, scope_key, expires_at) values
        ('active-global', 'global', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-stripe', 'global:7', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-user', 'user:u', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-expired', 'global:3', (extract(epoch from clock_timestamp())*1000 - 1000)::bigint);
      insert into study.finals_ai_rate_counters(scope_key, window_start, count, expires_at) values
        ('global', (floor(extract(epoch from clock_timestamp())/60)*60000)::bigint, 2, (extract(epoch from clock_timestamp())*1000 + 120000)::bigint),
        ('user:u', (floor(extract(epoch from clock_timestamp())/60)*60000)::bigint, 5, (extract(epoch from clock_timestamp())*1000 + 120000)::bigint);
    `);
    for (const query of overviewQueries) {
      const { rows, fields } = await pg.query(query);
      assert.deepEqual(fields.map((field) => field.name), ["count"], `unexpected column name for ${query}`);
      assert.ok(!("count(*)" in rows[0]), "bare count(*) must not be assumed as the returned column name");
      assert.equal(
        Number(rows[0].count),
        2,
        `unexpected AiOverview global count (user/expired rows excluded) for ${query}`,
      );
    }

    // 9. Apply migration 0021 (twice for idempotency) and verify scoped study_batch locks,
    //    zero references to global lock 290010 or quota:legacy-admissions, storage_gc_* allowlist,
    //    admit_rate_scopes (with per-scope windows), and refund_rate_scopes.
    await pg.exec(migration0021Sql);
    await pg.exec(migration0021Sql);
    await pg.exec("set search_path = study");

    // Live regression check: public.study_batch(jsonb, text[]) must not reference 290010
    // or quota:legacy-admissions, and old 1-arg overload must be dropped.
    const { rows: overloadRows } = await pg.query(
      "select oid::regprocedure::text as sig from pg_proc where pronamespace = 'public'::regnamespace and proname = 'study_batch'",
    );
    assert.deepEqual(
      overloadRows.map((r) => r.sig),
      ["public.study_batch(jsonb,text[])"],
      "public.study_batch must have only the (jsonb, text[]) overload with default null",
    );
    const { rows: batch0021DefRows } = await pg.query(
      "select pg_get_functiondef('public.study_batch(jsonb,text[])'::regprocedure) as def",
    );
    assert.ok(
      !batch0021DefRows[0].def.includes("290010"),
      "live public.study_batch must not contain global lock 290010",
    );
    assert.ok(
      !batch0021DefRows[0].def.includes("quota:legacy-admissions"),
      "live public.study_batch must not contain quota:legacy-admissions fallback lock",
    );
    assert.ok(
      batch0021DefRows[0].def.includes("pg_advisory_xact_lock(hashtextextended(v_lock_key, 0))"),
      "live public.study_batch must use hashtextextended scoped advisory locks",
    );
    assert.ok(
      batch0021DefRows[0].def.includes("\\m(finals_[a-z_]+|chat_[a-z_]+|storage_gc_[a-z_]+)\\M"),
      "live public.study_batch allowlist must include storage_gc_* tables",
    );

    // Verify execute privileges on 0021 RPCs are strictly service_role only.
    const { rows: rpcPrivRows } = await pg.query(`
      select
        has_function_privilege('service_role', 'public.admit_rate_scopes(text,jsonb,bigint,bigint,bigint)', 'EXECUTE') as svc_admit_rate,
        has_function_privilege('anon', 'public.admit_rate_scopes(text,jsonb,bigint,bigint,bigint)', 'EXECUTE') as anon_admit_rate,
        has_function_privilege('authenticated', 'public.admit_rate_scopes(text,jsonb,bigint,bigint,bigint)', 'EXECUTE') as auth_admit_rate,
        has_function_privilege('service_role', 'public.refund_rate_scopes(text[],bigint)', 'EXECUTE') as svc_refund_rate,
        has_function_privilege('anon', 'public.refund_rate_scopes(text[],bigint)', 'EXECUTE') as anon_refund_rate,
        has_function_privilege('authenticated', 'public.refund_rate_scopes(text[],bigint)', 'EXECUTE') as auth_refund_rate,
        has_function_privilege('service_role', 'public.study_batch(jsonb,text[])', 'EXECUTE') as svc_study_batch,
        has_function_privilege('anon', 'public.study_batch(jsonb,text[])', 'EXECUTE') as anon_study_batch,
        has_function_privilege('authenticated', 'public.study_batch(jsonb,text[])', 'EXECUTE') as auth_study_batch
    `);
    for (const [col, val] of Object.entries(rpcPrivRows[0])) {
      assert.equal(val, col.startsWith("svc_"), `unexpected RPC privilege ${col}=${val}`);
    }

    // Verify 1-arg backward-compatible study_batch call still works and holds zero advisory locks.
    await pg.exec("begin");
    const oneArgRes = await pg.query("select public.study_batch($1::jsonb) as out", [
      JSON.stringify([{ query: "SELECT id FROM finals_probe WHERE id = 1", args: [] }]),
    ]);
    assert.equal(oneArgRes.rows[0].out[0].results.length, 1, "1-arg study_batch must remain backward compatible");
    const { rows: unlockedRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(unlockedRows.length, 0, "unlocked study_batch must hold zero advisory locks");

    // Verify ZERO advisory locks are acquired when lock_keys is omitted or empty,
    // even when SQL text contains 'INSERT INTO finals_ai_admissions'.
    const legacyMarkerStmt = [
      {
        query:
          "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE FALSE",
        args: { 0: "legacy-marker-check", 1: "legacy-marker-check", 2: 0, 3: 0 },
      },
    ];
    await pg.exec("begin");
    await pg.query("select public.study_batch($1::jsonb)", [JSON.stringify(legacyMarkerStmt)]);
    const { rows: omittedLockRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(
      omittedLockRows.length,
      0,
      "omitted lock_keys must hold zero advisory locks even for INSERT INTO finals_ai_admissions",
    );

    await pg.exec("begin");
    await pg.query("select public.study_batch($1::jsonb, $2::text[])", [
      JSON.stringify(legacyMarkerStmt),
      [],
    ]);
    const { rows: emptyLockRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(
      emptyLockRows.length,
      0,
      "empty lock_keys must hold zero advisory locks even for INSERT INTO finals_ai_admissions",
    );

    // Verify storage_gc_cursors passes the study_batch allowlist scanner for SELECT/INSERT/UPDATE.
    const gcBatchRes = await pg.query("select public.study_batch($1::jsonb) as out", [
      JSON.stringify([
        {
          query: "INSERT INTO storage_gc_cursors(cursor_key, cursor_value, updated_at) VALUES (($1->>'0'), ($1->>'1'), ($1->>'2')::bigint)",
          args: { 0: "gc-test", 1: "page-1", 2: nowMs },
        },
        {
          query: "UPDATE storage_gc_cursors SET cursor_value = ($1->>'0'), updated_at = ($1->>'1')::bigint WHERE cursor_key = ($1->>'2')",
          args: { 0: "page-2", 1: nowMs + 1, 2: "gc-test" },
        },
        {
          query: "SELECT cursor_key, cursor_value, updated_at FROM storage_gc_cursors WHERE cursor_key = ($1->>'0')",
          args: { 0: "gc-test" },
        },
      ]),
    ]);
    assert.equal(gcBatchRes.rows[0].out[0].meta.changes, 1, "INSERT into storage_gc_cursors must pass allowlist");
    assert.equal(gcBatchRes.rows[0].out[1].meta.changes, 1, "UPDATE on storage_gc_cursors must pass allowlist");
    assert.equal(gcBatchRes.rows[0].out[2].results.length, 1, "SELECT from storage_gc_cursors must pass allowlist");
    assert.equal(gcBatchRes.rows[0].out[2].results[0].cursor_value, "page-2");
    await assert.rejects(
      pg.query("select public.study_batch($1::jsonb)", [
        JSON.stringify([{ query: "SELECT 1 FROM pg_tables LIMIT 1", args: [] }]),
      ]),
      /Invalid study operation/,
      "non-allowlisted table must still be rejected by study_batch",
    );

    // Verify scoped lock_keys acquire distinct hashtextextended locks and never 290010.
    const lockHashes = new Map();
    for (const domainKey of ["quota:tutor-account", "quota:guest-chat", "quota:guest-steps"]) {
      await pg.exec("begin");
      await pg.query("select public.study_batch($1::jsonb, $2::text[])", [
        JSON.stringify([{ query: "SELECT id FROM finals_probe WHERE id = 1", args: [] }]),
        [domainKey],
      ]);
      const { rows: domainLocks } = await pg.query(
        "select classid, objid from pg_locks where locktype = 'advisory' and granted",
      );
      const { rows: expectedHash } = await pg.query(
        "select ((hashtextextended($1, 0) >> 32) & 4294967295)::bigint as hi, (hashtextextended($1, 0) & 4294967295)::bigint as lo",
        [domainKey],
      );
      await pg.exec("rollback");
      assert.equal(domainLocks.length, 1, `study_batch(${domainKey}) must hold exactly 1 advisory lock`);
      assert.notEqual(Number(domainLocks[0].objid), 290010, `study_batch(${domainKey}) must never lock 290010`);
      const lockPair = `${Number(domainLocks[0].classid)}:${Number(domainLocks[0].objid)}`;
      const expectedPair = `${Number(expectedHash[0].hi)}:${Number(expectedHash[0].lo)}`;
      assert.equal(lockPair, expectedPair, `study_batch(${domainKey}) must lock hashtextextended('${domainKey}', 0)`);
      lockHashes.set(domainKey, lockPair);
    }
    assert.equal(new Set(lockHashes.values()).size, 3, "all 3 quota domains must map to distinct advisory lock keys");

    // Verify multi-key deduplication and sorting.
    await pg.exec("begin");
    await pg.query("select public.study_batch($1::jsonb, $2::text[])", [
      JSON.stringify([{ query: "SELECT id FROM finals_probe WHERE id = 1", args: [] }]),
      ["quota:guest-steps", "quota:guest-chat", "quota:guest-steps"],
    ]);
    const { rows: multiLocks } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("rollback");
    assert.equal(multiLocks.length, 2, "duplicate lock_keys must deduplicate to 2 distinct advisory locks");

    // Verify public.admit_rate_scopes: per-user, per-IP, global enforcement, atomic rollback on
    // partial denial, zero advisory locks, bounded 1-in-16 cleanup, and refund_rate_scopes.
    await pg.exec("truncate study.finals_ai_rate_counters");
    async function callAdmitRateScopes(callId, scopes, opts = {}) {
      const { rows } = await pg.query(
        "select public.admit_rate_scopes($1, $2::jsonb, $3, $4, $5) as out",
        [
          callId,
          JSON.stringify(scopes),
          opts.now ?? nowMs,
          opts.windowStart ?? windowStartMs,
          opts.expiresAt ?? admissionExpMs,
        ],
      );
      return rows[0].out;
    }

    // Holds zero advisory locks.
    await pg.exec("begin");
    const rateOut1 = await callAdmitRateScopes("rate-1", [
      { scope_key: "chat-write:user:u1", limit: 2 },
      { scope_key: "chat-write:ip:ip1", limit: 3 },
      { scope_key: "chat-write:global", limit: 5 },
    ]);
    const { rows: rateLockRows } = await pg.query(
      "select classid, objid from pg_locks where locktype = 'advisory' and granted",
    );
    await pg.exec("commit");
    assert.deepEqual(rateOut1, { admitted: true });
    assert.equal(rateLockRows.length, 0, "admit_rate_scopes must acquire zero advisory locks");

    // Second call succeeds (user=2/2, ip=2/3, global=2/5).
    assert.deepEqual(
      await callAdmitRateScopes("rate-2", [
        { scope_key: "chat-write:user:u1", limit: 2 },
        { scope_key: "chat-write:ip:ip1", limit: 3 },
        { scope_key: "chat-write:global", limit: 5 },
      ]),
      { admitted: true },
    );

    // Third call hits user limit (2/2) and MUST roll back global and ip increments atomically!
    const rateDeniedUser = await callAdmitRateScopes("rate-3", [
      { scope_key: "chat-write:user:u1", limit: 2 },
      { scope_key: "chat-write:ip:ip1", limit: 3 },
      { scope_key: "chat-write:global", limit: 5 },
    ]);
    assert.deepEqual(rateDeniedUser, { admitted: false, scope: "chat-write:user:u1" });
    const { rows: afterUserDenyCounts } = await pg.query(
      "select scope_key, count from study.finals_ai_rate_counters where window_start = $1 order by scope_key",
      [windowStartMs],
    );
    assert.deepEqual(
      afterUserDenyCounts.map((r) => [r.scope_key, Number(r.count)]),
      [
        ["chat-write:global", 2],
        ["chat-write:ip:ip1", 2],
        ["chat-write:user:u1", 2],
      ],
      "partial denial on user scope must roll back global and IP counter increments",
    );

    // Global denial rolls back new user and IP inserts completely.
    const rateDeniedGlobal = await callAdmitRateScopes("rate-4", [
      { scope_key: "chat-write:user:u-fresh", limit: 10 },
      { scope_key: "chat-write:ip:ip-fresh", limit: 10 },
      { scope_key: "chat-write:global", limit: 2 },
    ]);
    assert.deepEqual(rateDeniedGlobal, { admitted: false, scope: "chat-write:global" });
    const { rows: freshAfterGlobalDeny } = await pg.query(
      "select scope_key from study.finals_ai_rate_counters where scope_key in ('chat-write:user:u-fresh', 'chat-write:ip:ip-fresh')",
    );
    assert.equal(freshAfterGlobalDeny.length, 0, "global denial must leave zero rows for fresh user/ip scopes");

    // Refund semantics: guest-report admission + refund restores counts and clamps at 0.
    const reportWindow = Math.floor(nowMs / 86_400_000) * 86_400_000;
    assert.deepEqual(
      await callAdmitRateScopes(
        "report-1",
        [
          { scope_key: "guest-report-ip:r1", limit: 1 },
          { scope_key: "guest-report-global", limit: 2 },
        ],
        { windowStart: reportWindow, expiresAt: reportWindow + 172_800_000 },
      ),
      { admitted: true },
    );
    assert.deepEqual(
      await callAdmitRateScopes(
        "report-2",
        [
          { scope_key: "guest-report-ip:r1", limit: 1 },
          { scope_key: "guest-report-global", limit: 2 },
        ],
        { windowStart: reportWindow, expiresAt: reportWindow + 172_800_000 },
      ),
      { admitted: false, scope: "guest-report-ip:r1" },
    );
    await pg.query("select public.refund_rate_scopes($1::text[], $2)", [
      ["guest-report-ip:r1", "guest-report-global"],
      reportWindow,
    ]);
    // Second refund clamps safely at 0.
    await pg.query("select public.refund_rate_scopes($1::text[], $2)", [
      ["guest-report-ip:r1", "guest-report-global"],
      reportWindow,
    ]);
    const { rows: refundedRows } = await pg.query(
      "select scope_key, count from study.finals_ai_rate_counters where window_start = $1 order by scope_key",
      [reportWindow],
    );
    assert.deepEqual(
      refundedRows.map((r) => [r.scope_key, Number(r.count)]),
      [
        ["guest-report-global", 0],
        ["guest-report-ip:r1", 0],
      ],
      "refund_rate_scopes must decrement counts and clamp at 0",
    );
    // After refund, the next report admission succeeds.
    assert.deepEqual(
      await callAdmitRateScopes(
        "report-3",
        [
          { scope_key: "guest-report-ip:r1", limit: 1 },
          { scope_key: "guest-report-global", limit: 2 },
        ],
        { windowStart: reportWindow, expiresAt: reportWindow + 172_800_000 },
      ),
      { admitted: true },
    );

    // Bounded 1-in-16 cleanup in admit_rate_scopes deletes at most 200 expired rows per call.
    await pg.exec("truncate study.finals_ai_rate_counters");
    await pg.exec(`
      insert into study.finals_ai_rate_counters(scope_key, window_start, count, expires_at)
      select 'expired-rate-' || g, 1, 1, ${nowMs - 1000}
      from generate_series(1, 250) as g;
    `);
    assert.deepEqual(
      await callAdmitRateScopes(cleanupCallId, [{ scope_key: "chat-write:global", limit: 100 }]),
      { admitted: true },
    );
    const { rows: remainingExpiredRate } = await pg.query(
      "select count(*)::integer as n from study.finals_ai_rate_counters where expires_at <= $1",
      [nowMs],
    );
    assert.equal(
      Number(remainingExpiredRate[0].n),
      50,
      "admit_rate_scopes 1-in-16 cleanup must be bounded to 200 expired rows per call",
    );

    // Per-scope windows: single admit_rate_scopes call enforces both 1-minute and 24-hour windows atomically.
    await pg.exec("truncate study.finals_ai_rate_counters");
    const minWindow = Math.floor(nowMs / 60_000) * 60_000;
    const minExpires = minWindow + 120_000;
    const dayWindow = Math.floor(nowMs / 86_400_000) * 86_400_000;
    const dayExpires = dayWindow + 172_800_000;

    // 1. Both 1-minute and 24-hour succeed, storing per-scope window_start and expires_at.
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-1",
        [
          { scope_key: "multi:user:u1", limit: 2, window_start: minWindow, expires_at: minExpires },
          { scope_key: "multi:user:u1", limit: 2, window_start: dayWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: true },
    );
    const { rows: pwRows1 } = await pg.query(
      "select scope_key, window_start, count, expires_at from study.finals_ai_rate_counters order by scope_key, window_start",
    );
    assert.deepEqual(
      pwRows1.map((r) => [r.scope_key, Number(r.window_start), Number(r.count), Number(r.expires_at)]),
      [
        ["multi:user:u1", dayWindow, 1, dayExpires],
        ["multi:user:u1", minWindow, 1, minExpires],
      ],
      "admit_rate_scopes must store distinct per-scope window_start and expires_at values",
    );

    // 2. 24-hour cap denies (1/1) and MUST roll back the 1-minute increment (even when 1-min sorts first).
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-deny-day",
        [
          { scope_key: "a-min:user:u1", limit: 5, window_start: minWindow, expires_at: minExpires },
          { scope_key: "z-day:user:u1", limit: 1, window_start: dayWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: true },
    );
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-deny-day-2",
        [
          { scope_key: "a-min:user:u1", limit: 5, window_start: minWindow, expires_at: minExpires },
          { scope_key: "z-day:user:u1", limit: 1, window_start: dayWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: false, scope: "z-day:user:u1" },
    );
    const { rows: afterDayDenyRows } = await pg.query(
      "select scope_key, count from study.finals_ai_rate_counters where scope_key in ('a-min:user:u1', 'z-day:user:u1') order by scope_key",
    );
    assert.deepEqual(
      afterDayDenyRows.map((r) => [r.scope_key, Number(r.count)]),
      [
        ["a-min:user:u1", 1],
        ["z-day:user:u1", 1],
      ],
      "24-hour window denial must atomically roll back the 1-minute window increment",
    );

    // 3. 1-minute cap denies (1/1) and MUST roll back the 24-hour increment (same scope_key: dayWindow < minWindow).
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-deny-min-1",
        [
          { scope_key: "same:user:u2", limit: 1, window_start: minWindow, expires_at: minExpires },
          { scope_key: "same:user:u2", limit: 5, window_start: dayWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: true },
    );
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-deny-min-2",
        [
          { scope_key: "same:user:u2", limit: 1, window_start: minWindow, expires_at: minExpires },
          { scope_key: "same:user:u2", limit: 5, window_start: dayWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: false, scope: "same:user:u2" },
    );
    const { rows: afterMinDenyRows } = await pg.query(
      "select window_start, count from study.finals_ai_rate_counters where scope_key = 'same:user:u2' order by window_start",
    );
    assert.deepEqual(
      afterMinDenyRows.map((r) => [Number(r.window_start), Number(r.count)]),
      [
        [dayWindow, 1],
        [minWindow, 1],
      ],
      "1-minute window denial must atomically roll back the 24-hour window increment",
    );

    // 4. Deduplication on (scope_key, window_start) keeps min(limit) and max(expires_at),
    //    including when one entry omits window_start/expires_at and falls back to defaults.
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-dedup-1",
        [
          { scope_key: "dedup:user:u3", limit: 5 },
          { scope_key: "dedup:user:u3", limit: 1, window_start: minWindow, expires_at: dayExpires },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: true },
    );
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-dedup-2",
        [{ scope_key: "dedup:user:u3", limit: 5, window_start: minWindow, expires_at: minExpires }],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: true },
    );
    // Re-running with duplicate (limit 5 + limit 2) must enforce min(limit)=2 and preserve max(expires_at).
    assert.deepEqual(
      await callAdmitRateScopes(
        "pw-dedup-3",
        [
          { scope_key: "dedup:user:u3", limit: 5 },
          { scope_key: "dedup:user:u3", limit: 2, window_start: minWindow, expires_at: dayExpires + 1000 },
        ],
        { windowStart: minWindow, expiresAt: minExpires },
      ),
      { admitted: false, scope: "dedup:user:u3" },
    );
    const { rows: dedupRows } = await pg.query(
      "select count, expires_at from study.finals_ai_rate_counters where scope_key = 'dedup:user:u3' and window_start = $1",
      [minWindow],
    );
    assert.deepEqual(
      [Number(dedupRows[0].count), Number(dedupRows[0].expires_at)],
      [2, dayExpires],
      "duplicate (scope_key, window_start) must enforce min(limit) and retain max(expires_at)",
    );

    // 5. Safe integer validation rejects huge digit strings and non-integers cleanly.
    const invalidScopeCases = [
      [{ scope_key: "bad:limit-overflow", limit: "9999999999" }],
      [{ scope_key: "bad:limit-float", limit: "1.5" }],
      [{ scope_key: "bad:limit-str", limit: "abc" }],
      [{ scope_key: "bad:ws-overflow", limit: 1, window_start: "9999999999999999999" }],
      [{ scope_key: "bad:ws-empty", limit: 1, window_start: "" }],
      [{ scope_key: "bad:ws-bool", limit: 1, window_start: true }],
      [{ scope_key: "bad:exp-overflow", limit: 1, expires_at: "9999999999999999999" }],
      [{ scope_key: "bad:exp-float", limit: 1, expires_at: "123.45" }],
      [{ scope_key: "bad:exp-array", limit: 1, expires_at: [] }],
    ];
    for (const invalidScopes of invalidScopeCases) {
      await assert.rejects(
        callAdmitRateScopes("pw-invalid", invalidScopes),
        /Invalid rate scope entry/,
        `expected Invalid rate scope entry for ${JSON.stringify(invalidScopes)}`,
      );
    }

    console.log(
      `Verified ${classifierCases.length} study_batch scanner cases, scoped study_batch locks (zero 290010/legacy-admissions), storage_gc_cursors allowlist, admit_ai_call, release_ai_call, admit_rate_scopes (with per-scope windows), refund_rate_scopes, and AiOverview SQL against PGlite.`,
    );

    // 9. Atomic public.sweep_expired_ai_admissions verification (dry-run, counter reconciliation, release safety, bounded batching, 30-day calls cutoff)
    await pg.exec("truncate study.finals_ai_admissions, study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters, study.finals_ai_calls");
    const sweepNow = Date.UTC(2026, 11, 20, 18, 0, 0); // 2026-12-20 12:00 America/Chicago -> 30d cutoff = 2026-11-20
    await pg.exec(`
      insert into study.finals_ai_active_counters(scope_key, active_count, updated_at) values
        ('anon-global', 5, ${sweepNow}),
        ('global', 6, ${sweepNow});
      insert into study.finals_ai_active(call_id, scope_key, expires_at) values
        ('exp-g-1', 'global', ${sweepNow - 5000}),
        ('exp-g-2', 'global:2', ${sweepNow - 4000}),
        ('exp-g-3', 'global', ${sweepNow}),
        ('live-g-1', 'global', ${sweepNow + 60000}),
        ('live-g-2', 'global:1', ${sweepNow + 60000}),
        ('exp-ag-1', 'anon-global', ${sweepNow - 3000}),
        ('exp-ag-2', 'anon-global:4', ${sweepNow - 2000}),
        ('live-ag-1', 'anon-global', ${sweepNow + 60000}),
        ('exp-u-1', 'user:u1', ${sweepNow - 3000}),
        ('exp-u-2', 'user:u2', ${sweepNow - 2000}),
        ('exp-u-3', 'user:u3', ${sweepNow - 1000}),
        ('live-u-1', 'user:u4', ${sweepNow + 60000});
      insert into study.finals_ai_admissions(call_id, scope_key, window_start, expires_at) values
        ('adm-exp-1', 'chat-write:global', ${sweepNow - 120000}, ${sweepNow - 3000}),
        ('adm-exp-2', 'chat-write:global', ${sweepNow - 120000}, ${sweepNow - 2000}),
        ('adm-exp-3', 'chat-write:global', ${sweepNow - 120000}, ${sweepNow - 1000}),
        ('adm-live-1', 'chat-write:global', ${sweepNow}, ${sweepNow + 60000});
      insert into study.finals_ai_rate_counters(scope_key, window_start, count, expires_at) values
        ('user:r1', 1, 2, ${sweepNow - 3000}),
        ('user:r2', 1, 3, ${sweepNow - 2000}),
        ('user:r3', 1, 4, ${sweepNow - 1000}),
        ('user:r4', 2, 1, ${sweepNow + 60000});
      insert into study.finals_ai_calls(id, user_id, day, pool) values
        ('call-old-1', 'u1', '2026-11-18', 'learner'),
        ('call-old-2', 'u1', '2026-11-19', 'learner'),
        ('call-old-3', 'u2', '2026-11-19', 'builder'),
        ('call-boundary', 'u2', '2026-11-20', 'learner'),
        ('call-recent', 'u3', '2026-12-20', 'learner');
    `);

    // 9a. Dry-run returns candidate counts without mutating any table or counter.
    const { rows: drySweepRows } = await pg.query(
      "select public.sweep_expired_ai_admissions($1, $2, true, null) as out",
      [sweepNow, 2],
    );
    assert.deepEqual(
      drySweepRows[0].out,
      {
        finals_ai_admissions: 2,
        finals_ai_active: 7, // 5 expired counter-scoped + 2 bounded non-counter
        finals_ai_rate_counters: 2,
        finals_ai_calls: 2,
        dry_run: true,
        has_more: false,
      },
      "dry-run sweep_expired_ai_admissions must return bounded candidate counts",
    );
    const { rows: afterDryCounts } = await pg.query(`
      select
        (select count(*)::integer from study.finals_ai_admissions) as admissions,
        (select count(*)::integer from study.finals_ai_active) as active,
        (select count(*)::integer from study.finals_ai_rate_counters) as rates,
        (select count(*)::integer from study.finals_ai_calls) as calls,
        (select active_count::integer from study.finals_ai_active_counters where scope_key = 'anon-global') as anon_counter,
        (select active_count::integer from study.finals_ai_active_counters where scope_key = 'global') as global_counter
    `);
    assert.deepEqual(
      afterDryCounts[0],
      { admissions: 4, active: 12, rates: 4, calls: 5, anon_counter: 5, global_counter: 6 },
      "dry-run sweep_expired_ai_admissions must perform zero mutations",
    );

    // 9b. First live batch deletes all expired counter-scoped leases, reconciles counters,
    // and deletes at most p_batch_size (2) rows from each bounded table.
    const { rows: sweepBatch1 } = await pg.query(
      "select public.sweep_expired_ai_admissions($1, $2, false, null) as out",
      [sweepNow, 2],
    );
    assert.deepEqual(
      sweepBatch1[0].out,
      {
        finals_ai_admissions: 2,
        finals_ai_active: 7, // all 5 counter-scoped + 2 non-counter
        finals_ai_rate_counters: 2,
        finals_ai_calls: 2,
        dry_run: false,
        has_more: true,
      },
      "first live sweep batch must reconcile counter scopes in full and bound non-counter tables",
    );
    const { rows: countersAfterSweep } = await pg.query(
      "select scope_key, active_count::integer from study.finals_ai_active_counters order by scope_key",
    );
    assert.deepEqual(
      countersAfterSweep.map((row) => [row.scope_key, Number(row.active_count)]),
      [["anon-global", 1], ["global", 2]],
      "sweep_expired_ai_admissions must reconcile active_count to exact live row counts",
    );

    // 9c. Subsequent release_ai_call for an already-swept call_id deletes 0 rows and does not underflow.
    await pg.query("select public.release_ai_call($1)", ["exp-g-1"]);
    await pg.query("select public.release_ai_call($1)", ["exp-ag-1"]);
    const { rows: countersAfterLateRelease } = await pg.query(
      "select scope_key, active_count::integer from study.finals_ai_active_counters order by scope_key",
    );
    assert.deepEqual(
      countersAfterLateRelease.map((row) => [row.scope_key, Number(row.active_count)]),
      [["anon-global", 1], ["global", 2]],
      "release_ai_call for already-swept call_id must not underflow active_count",
    );

    // 9d. Second live batch drains the remaining expired rows and sets has_more = false.
    const { rows: sweepBatch2 } = await pg.query(
      "select public.sweep_expired_ai_admissions($1, $2, false, null) as out",
      [sweepNow, 2],
    );
    assert.deepEqual(
      sweepBatch2[0].out,
      {
        finals_ai_admissions: 1,
        finals_ai_active: 1,
        finals_ai_rate_counters: 1,
        finals_ai_calls: 1,
        dry_run: false,
        has_more: false,
      },
      "second live sweep batch must drain remaining expired rows and signal completion",
    );
    const { rows: remainingAfterSweep } = await pg.query(`
      select
        (select count(*)::integer from study.finals_ai_admissions) as admissions,
        (select count(*)::integer from study.finals_ai_active) as active,
        (select count(*)::integer from study.finals_ai_rate_counters) as rates,
        (select array_agg(id order by id) from study.finals_ai_calls) as call_ids
    `);
    assert.deepEqual(
      remainingAfterSweep[0],
      { admissions: 1, active: 4, rates: 1, call_ids: ["call-boundary", "call-recent"] },
      "sweep_expired_ai_admissions must preserve live rows and 30-day boundary/recent calls",
    );

    // 10. Verify migration 0019 (folded finals_ai_calls usage logging; retention lives in sweep_expired_ai_admissions).
    assert.ok(
      !migration0019Sql.includes("p_cutoff_day"),
      "migration 0019 admit_ai_call must not accept p_cutoff_day",
    );
    assert.ok(
      !/delete\s+from\s+(?:study\.)?finals_ai_calls/i.test(migration0019Sql),
      "migration 0019 admit_ai_call must not delete from finals_ai_calls",
    );
    await pg.exec(migration0019Sql);
    await pg.exec(migration0019Sql);
    const { rows: m19Overloads } = await pg.query(
      `select oid::regprocedure::text as sig, pronargs
       from pg_proc
       where pronamespace = 'public'::regnamespace
         and proname = 'admit_ai_call'
       order by pronargs`,
    );
    assert.equal(m19Overloads.length, 1, "migration 0019 must leave a single public.admit_ai_call overload");
    assert.equal(Number(m19Overloads[0].pronargs), 21, "public.admit_ai_call must accept exactly 21 arguments");

    await pg.exec("truncate study.finals_ai_active, study.finals_ai_rate_counters, study.finals_ai_active_counters, study.finals_ai_calls");
    await pg.exec(`
      insert into study.finals_ai_calls(id, user_id, day, pool) values
        ('old-usage', 'u-old', '2026-10-01', 'learner'),
        ('recent-usage', 'u-recent', '2026-12-20', 'learner');
    `);

    // 10a. Backward-compatible 18-arg call works and writes no finals_ai_calls row.
    const compatRes = await callAdmit({
      callId: "m19-compat",
      userScope: "user:m19-compat",
    });
    assert.deepEqual(compatRes, { admitted: true });
    const { rows: afterCompat } = await pg.query("select id from study.finals_ai_calls order by id");
    assert.deepEqual(afterCompat.map((r) => r.id), ["old-usage", "recent-usage"], "18-arg call must not insert or delete finals_ai_calls");

    // 10b. Admitted 21-arg call with usage fields inserts a row and leaves existing usage rows untouched.
    const { rows: m19AdmitRows } = await pg.query(
      `select public.admit_ai_call(
        $1, $2, 1, 1, null, null, null, 1200, 96, $3, $4, $5, $6,
        null, null, null, null, null,
        $7, $8, $9
      ) as out`,
      ["m19-admit-1", "user:m19-u1", nowMs, windowStartMs, admissionExpMs, activeExpMs, "user-1", "2026-12-26", "learner"],
    );
    assert.deepEqual(m19AdmitRows[0].out, { admitted: true });
    const { rows: insertedUsage } = await pg.query(
      "select id, user_id, day, pool from study.finals_ai_calls where id = 'm19-admit-1'",
    );
    assert.deepEqual(insertedUsage, [{ id: "m19-admit-1", user_id: "user-1", day: "2026-12-26", pool: "learner" }]);
    const { rows: stillHasOld } = await pg.query("select id from study.finals_ai_calls where id = 'old-usage'");
    assert.equal(stillHasOld.length, 1, "old usage row must remain untouched by admit_ai_call");

    // 10c. Denied 21-arg call writes NO finals_ai_calls row and leaves existing usage rows untouched.
    const { rows: m19DeniedRows } = await pg.query(
      `select public.admit_ai_call(
        $1, $2, 1, 1, null, null, null, 1200, 96, $3, $4, $5, $6,
        null, null, null, null, null,
        $7, $8, $9
      ) as out`,
      ["m19-denied-1", "user:m19-u1", nowMs, windowStartMs, admissionExpMs, activeExpMs, "user-1", "2026-12-26", "learner"],
    );
    assert.equal(m19DeniedRows[0].out.admitted, false);
    const { rows: deniedUsage } = await pg.query("select id from study.finals_ai_calls where id = 'm19-denied-1'");
    assert.equal(deniedUsage.length, 0, "denied call must not insert into finals_ai_calls");
    const { rows: oldStillPresent } = await pg.query("select id from study.finals_ai_calls where id = 'old-usage'");
    assert.equal(oldStillPresent.length, 1, "denied call must not delete old usage rows");

    // 10d. Second admitted call with question-report pool inserts cleanly without deleting old usage rows.
    const { rows: m19SecondRows } = await pg.query(
      `select public.admit_ai_call(
        $1, $2, 10, 2, null, null, null, 1200, 96, $3, $4, $5, $6,
        null, null, null, null, null,
        $7, $8, $9
      ) as out`,
      ["m19-admit-2", "user:m19-u2", nowMs, windowStartMs, admissionExpMs, activeExpMs, "user-2", "2026-12-26", "question-report"],
    );
    assert.deepEqual(m19SecondRows[0].out, { admitted: true });
    const { rows: allUsage } = await pg.query("select id, user_id, day, pool from study.finals_ai_calls order by id");
    assert.deepEqual(allUsage, [
      { id: "m19-admit-1", user_id: "user-1", day: "2026-12-26", pool: "learner" },
      { id: "m19-admit-2", user_id: "user-2", day: "2026-12-26", pool: "question-report" },
      { id: "old-usage", user_id: "u-old", day: "2026-10-01", pool: "learner" },
      { id: "recent-usage", user_id: "u-recent", day: "2026-12-20", pool: "learner" },
    ]);

    console.log(
      `Verified ${classifierCases.length} study_batch scanner cases, marker-locked study_batch, scoped admit_ai_call, release_ai_call, sweep_expired_ai_admissions, and AiOverview SQL against PGlite.`,
    );
    console.log(
      `20-user burst benchmark (ms) — baseline study_batch: total=${baselineTotalMs.toFixed(2)} p50=${percentile(baselineLatencies, 50).toFixed(2)} p95=${percentile(baselineLatencies, 95).toFixed(2)} max=${percentile(baselineLatencies, 100).toFixed(2)} | ` +
      `post-fix admit_ai_call: total=${postFixTotalMs.toFixed(2)} p50=${percentile(postFixLatencies, 50).toFixed(2)} p95=${percentile(postFixLatencies, 95).toFixed(2)} max=${percentile(postFixLatencies, 100).toFixed(2)}`,
    );
  } finally {
    await pg.close();
  }
}
