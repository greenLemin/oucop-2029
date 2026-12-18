import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration0007Sql = await readFile(
  new URL("../supabase/migrations/202612180007_ai_admission_and_study_batch.sql", import.meta.url),
  "utf8",
);
const migration0010Sql = await readFile(
  new URL("../supabase/migrations/202612180010_admit_ai_call_scoped_counters.sql", import.meta.url),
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
assert.match(overviewSource, /\{active\} active requests · \{minute\} calls admitted this minute/);

// Static migration 0010 contract checks.
const studyBatch0010Start = migration0010Sql.indexOf("create or replace function public.study_batch");
assert.ok(studyBatch0010Start > 0, "migration 0010 must redefine public.study_batch");
const studyBatch0010Sql = migration0010Sql.slice(studyBatch0010Start);
assert.ok(
  !studyBatch0010Sql.includes("pg_advisory_xact_lock(290010)"),
  "migration 0010 public.study_batch must not contain pg_advisory_xact_lock(290010)",
);
assert.ok(
  !studyBatch0010Sql.includes("pg_advisory_xact_lock"),
  "migration 0010 public.study_batch must hold zero advisory locks",
);
const admit0010Start = migration0010Sql.indexOf("create or replace function public.admit_ai_call");
const admit0010End = migration0010Sql.indexOf("revoke all on function public.admit_ai_call");
assert.ok(admit0010Start >= 0 && admit0010End > admit0010Start, "migration 0010 must define public.admit_ai_call");
const admit0010Sql = migration0010Sql.slice(admit0010Start, admit0010End);
assert.ok(
  !admit0010Sql.includes("admit_ai_call:global"),
  "migration 0010 public.admit_ai_call must not acquire a global advisory lock",
);
assert.ok(
  admit0010Sql.includes("pg_advisory_xact_lock(hashtextextended(v_lock_scope, 0))"),
  "migration 0010 public.admit_ai_call must lock only caller user/ip scopes",
);
assert.ok(
  admit0010Sql.includes("finals_ai_rate_counters") && admit0010Sql.includes("finals_ai_active_counters"),
  "migration 0010 public.admit_ai_call must use atomic rate and active counter tables",
);
assert.match(
  migration0010Sql,
  /revoke all on function public\.release_ai_call\(text\) from public, anon, authenticated;/,
);
assert.match(
  migration0010Sql,
  /grant execute on function public\.release_ai_call\(text\) to service_role;/,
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
      create table study.chat_runs (
        id text primary key,
        thread_id text not null,
        owner_id text not null,
        updated_at bigint not null,
        status text not null
      );
      create table study.finals_probe (id bigint primary key, value text);
      insert into study.finals_probe(id, value) values (1, 'one'), (2, 'two');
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
    await pg.exec(migration0010Sql);
    await pg.exec(migration0010Sql);
    await pg.exec("set search_path = study");

    // Verify live function definitions in Postgres.
    const { rows: batchDefRows } = await pg.query(
      "select pg_get_functiondef('public.study_batch(jsonb)'::regprocedure) as def",
    );
    assert.ok(
      !batchDefRows[0].def.includes("pg_advisory_xact_lock"),
      "live public.study_batch must not contain pg_advisory_xact_lock",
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

    console.log(
      `Verified ${classifierCases.length} study_batch scanner cases, lock-free study_batch, scoped admit_ai_call, release_ai_call, and AiOverview SQL against PGlite.`,
    );
    console.log(
      `20-user burst benchmark (ms) — baseline study_batch: total=${baselineTotalMs.toFixed(2)} p50=${percentile(baselineLatencies, 50).toFixed(2)} p95=${percentile(baselineLatencies, 95).toFixed(2)} max=${percentile(baselineLatencies, 100).toFixed(2)} | ` +
      `post-fix admit_ai_call: total=${postFixTotalMs.toFixed(2)} p50=${percentile(postFixLatencies, 50).toFixed(2)} p95=${percentile(postFixLatencies, 95).toFixed(2)} max=${percentile(postFixLatencies, 100).toFixed(2)}`,
    );
  } finally {
    await pg.close();
  }
}
