import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migrationSql = await readFile(
  new URL("../supabase/migrations/202612180007_ai_admission_and_study_batch.sql", import.meta.url),
  "utf8",
);
const guestQuotaMigrationSql = await readFile(
  new URL("../supabase/migrations/202612180010_guest_quota_counters_and_admission.sql", import.meta.url),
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
      create table study.finals_ai_active (
        call_id text not null,
        scope_key text not null,
        expires_at bigint not null,
        primary key (call_id, scope_key)
      );
      create table study.chat_runs (
        id text primary key,
        thread_id text not null,
        owner_id text not null,
        assistant_id text not null default '',
        updated_at bigint not null,
        status text not null,
        payload text not null default '{}'
      );
      create table study.chat_threads (
        id text primary key,
        owner_id text not null,
        title text not null default 'New chat',
        created_at bigint not null default 0,
        updated_at bigint not null default 0,
        head_id text,
        revision bigint not null default 0,
        thread_skill_ids text not null default '[]',
        active_run_id text,
        pinned bigint not null default 0
      );
      create table study.chat_skills (
        id text primary key,
        owner_id text not null,
        name text not null,
        slug text not null,
        description text not null,
        instructions text not null,
        updated_at bigint not null
      );
      create table study.chat_messages (
        id text primary key,
        thread_id text not null,
        parent_id text,
        role text not null,
        created_at bigint not null,
        text text not null default '',
        status text not null default 'complete',
        citations text,
        quiz_eligible bigint,
        usage text,
        payload text not null default '{}'
      );
      create table study.chat_message_reasoning (
        message_id text primary key,
        content text not null,
        summary text not null,
        replay text
      );
      create table study.chat_quizzes (
        id text primary key,
        owner_id text not null,
        thread_id text not null,
        message_id text not null unique,
        payload text not null,
        created_at bigint not null
      );
      create table study.chat_attachments (
        id text primary key,
        thread_id text not null,
        user_id text not null,
        name text not null,
        mime_type text not null,
        size bigint not null,
        object_key text not null,
        status text not null,
        extracted_text text,
        created_at bigint not null
      );
      create table study.chat_attachment_chunks (
        id text primary key,
        attachment_id text not null,
        ordinal bigint not null,
        content text not null,
        locator text,
        unique (attachment_id, ordinal)
      );
      create table study.finals_probe (id bigint primary key, value text);
      insert into study.finals_probe(id, value) values (1, 'one'), (2, 'two');
    `);
    await pg.exec(migrationSql);
    await pg.exec(migrationSql);
    await pg.exec("set search_path = study");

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

    await pg.exec(`
      insert into study.finals_ai_active(call_id, scope_key, expires_at) values
        ('active-global', 'global', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-stripe', 'global:7', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-user', 'user:u', (extract(epoch from clock_timestamp())*1000 + 60000)::bigint),
        ('active-expired', 'global:3', (extract(epoch from clock_timestamp())*1000 - 1000)::bigint);
      insert into study.finals_ai_admissions(call_id, scope_key, window_start, expires_at) values
        ('minute-global', 'global', (floor(extract(epoch from clock_timestamp())/60)*60000)::bigint, (extract(epoch from clock_timestamp())*1000 + 120000)::bigint),
        ('minute-stripe', 'global:9', (floor(extract(epoch from clock_timestamp())/60)*60000)::bigint, (extract(epoch from clock_timestamp())*1000 + 120000)::bigint),
        ('minute-user', 'user:u', (floor(extract(epoch from clock_timestamp())/60)*60000)::bigint, (extract(epoch from clock_timestamp())*1000 + 120000)::bigint);
    `);
    for (const query of overviewQueries) {
      const { rows, fields } = await pg.query(query);
      assert.deepEqual(fields.map((field) => field.name), ["count"], `unexpected column name for ${query}`);
      assert.ok(!("count(*)" in rows[0]), "bare count(*) must not be assumed as the returned column name");
      assert.equal(
        Number(rows[0].count),
        2,
        `unexpected AiOverview global/striped count (user/expired rows excluded) for ${query}`,
      );
    }

    // Verify 202612180010_guest_quota_counters_and_admission.sql backfill, idempotency,
    // admit_guest_chat_write RPC, and chat_guest_usage rollback semantics.
    await pg.exec(`
      insert into study.chat_threads(id, owner_id) values
        ('gt1', 'tutor:pk:guest:g1'),
        ('at1', 'tutor:pk:account:u1');
      insert into study.chat_skills(id, owner_id, name, slug, description, instructions, updated_at) values
        ('gs1', 'tutor:pk:guest:g1', 'S1', 's1', 'd', 'i', 1),
        ('as1', 'tutor:pk:account:u1', 'S2', 's2', 'd', 'i', 1);
      insert into study.chat_messages(id, thread_id, role, created_at, text, payload, citations, usage) values
        ('gm1', 'gt1', 'user', 1, 'hello', '{"a":1}', '[]', '{}'),
        ('am1', 'at1', 'user', 1, 'auth-message', '{}', null, null);
      insert into study.chat_message_reasoning(message_id, content, summary) values
        ('gm1', 'think', 'sum');
      insert into study.chat_runs(id, thread_id, owner_id, assistant_id, updated_at, status, payload) values
        ('gr1', 'gt1', 'tutor:pk:guest:g1', 'gm1', 1, 'complete', '{"m":1}');
      insert into study.chat_quizzes(id, owner_id, thread_id, message_id, payload, created_at) values
        ('gq1', 'tutor:pk:guest:g1', 'gt1', 'gm1', '{"q":1}', 1);
      insert into study.chat_attachments(id, thread_id, user_id, name, mime_type, size, object_key, status, created_at) values
        ('ga1', 'gt1', 'tutor:pk:guest:g1', 'a.txt', 'text/plain', 4096, 'guest-chat/x/ga1', 'ready', 1),
        ('aa1', 'at1', 'tutor:pk:account:u1', 'b.txt', 'text/plain', 8192, 'private-chat/x/aa1', 'ready', 1);
      insert into study.chat_attachment_chunks(id, attachment_id, ordinal, content) values
        ('gc1', 'ga1', 0, 'abcdef'),
        ('ac1', 'aa1', 0, 'ignored');
    `);
    await pg.exec(guestQuotaMigrationSql);
    await pg.exec(guestQuotaMigrationSql);

    const usageRows = (
      await pg.query("select * from study.chat_guest_usage order by owner_id")
    ).rows;
    assert.equal(usageRows.length, 2, "backfill must include only guest owner + __global__");
    const globalUsage = usageRows.find((r) => r.owner_id === "__global__");
    const g1Usage = usageRows.find((r) => r.owner_id === "tutor:pk:guest:g1");
    assert.ok(globalUsage && g1Usage);
    // expected transcript_chars: msg(5+7+2+2=16) + reasoning(5+3=8) + run(7) + quiz(7) = 38
    for (const row of [g1Usage, globalUsage]) {
      assert.equal(Number(row.threads), 1);
      assert.equal(Number(row.skills), 1);
      assert.equal(Number(row.messages), 1);
      assert.equal(Number(row.transcript_chars), 38);
      assert.equal(Number(row.attachment_files), 1);
      assert.equal(Number(row.attachment_bytes), 4096);
      assert.equal(Number(row.attachment_chunks), 1);
      assert.equal(Number(row.attachment_chunk_chars), 6);
    }

    // Test admit_guest_chat_write RPC atomicity, rollback, scoped pruning, and global striping
    const nowMs = 1_800_000_000_000;
    const windowStart = Math.floor(nowMs / 60_000) * 60_000;
    const expiresAt = windowStart + 120_000;
    await pg.query(
      "insert into study.finals_ai_admissions(call_id, scope_key, window_start, expires_at) values ($1, $2, $3, $4), ($5, $6, $7, $8)",
      [
        "expired-user", "chat-write:user:u1", windowStart - 60_000, nowMs - 1,
        "legacy-global", "chat-write:global", windowStart, expiresAt,
      ],
    );
    async function callGuestWriteRpc(callId, userScope, userLimit, ipScope, ipLimit, globalLimit) {
      const { rows } = await pg.query(
        "select public.admit_guest_chat_write($1,$2,$3,$4,$5,$6,$7,$8,$9) as out",
        [callId, userScope, userLimit, ipScope, ipLimit, globalLimit, nowMs, windowStart, expiresAt],
      );
      return rows[0].out;
    }
    // Global limit=2 with 1 legacy row -> 1st call succeeds (2/2), 2nd call denied on global with full rollback
    let rpcOut = await callGuestWriteRpc("gw-1", "chat-write:user:u1", 5, "chat-write:ip:ip1", 5, 2);
    assert.deepEqual(rpcOut, { admitted: true });
    // Expired user row must have been pruned
    const expiredLeft = (
      await pg.query("select count(*) as c from study.finals_ai_admissions where call_id='expired-user'")
    ).rows[0].c;
    assert.equal(Number(expiredLeft), 0, "scoped pruning must remove expired user rows");

    // Denied on global -> must roll back user & ip inserts for gw-2
    rpcOut = await callGuestWriteRpc("gw-2", "chat-write:user:u2", 5, "chat-write:ip:ip2", 5, 2);
    assert.deepEqual(rpcOut, { admitted: false, scope: "global", kind: "rate" });
    const leakedGw2 = (
      await pg.query("select count(*) as c from study.finals_ai_admissions where call_id='gw-2'")
    ).rows[0].c;
    assert.equal(Number(leakedGw2), 0, "denied admit_guest_chat_write must roll back all inserted scopes");

    // Denied on IP -> must roll back user insert for gw-3
    rpcOut = await callGuestWriteRpc("gw-3", "chat-write:user:u3", 5, "chat-write:ip:ip1", 1, 10);
    assert.deepEqual(rpcOut, { admitted: false, scope: "ip", kind: "rate" });
    const leakedGw3 = (
      await pg.query("select count(*) as c from study.finals_ai_admissions where call_id='gw-3'")
    ).rows[0].c;
    assert.equal(Number(leakedGw3), 0, "IP-denied admit_guest_chat_write must roll back user insert");

    // Verify study_batch succeeds when global RETURNING cap check is within limit (no plan-time 1/0 constant folding)
    const okCapRes = await pg.query("select public.study_batch($1::jsonb) as out", [
      JSON.stringify([
        {
          query: "UPDATE chat_guest_usage SET updated_at=updated_at WHERE owner_id=($1->>0) RETURNING 1 / CASE WHEN threads > ($1->>1)::bigint THEN 0 ELSE 1 END AS ok",
          args: ["__global__", 100],
        },
      ]),
    ]);
    assert.equal(okCapRes.rows[0].out[0].results[0].ok, 1, "within-cap RETURNING guard must return 1");

    // Verify study_batch rolls back entire batch when global RETURNING cap check triggers 1/0
    await assert.rejects(
      () =>
        pg.query("select public.study_batch($1::jsonb)", [
          JSON.stringify([
            {
              query: "INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at) VALUES (($1->>0),($1->>1),($1->>2),($1->>3)::bigint,($1->>4)::bigint)",
              args: ["gt-overflow", "tutor:pk:guest:g1", "overflow", nowMs, nowMs],
            },
            {
              query: "UPDATE chat_guest_usage SET threads=threads+1 WHERE owner_id=($1->>0) RETURNING 1 / CASE WHEN threads > ($1->>1)::bigint THEN 0 ELSE 1 END AS ok",
              args: ["__global__", 1],
            },
          ]),
        ]),
      /division by zero/i,
    );
    const overflowThread = (
      await pg.query("select count(*) as c from study.chat_threads where id='gt-overflow'")
    ).rows[0].c;
    assert.equal(Number(overflowThread), 0, "global cap abort must roll back inserted thread");

    console.log(
      `Verified ${classifierCases.length} study_batch scanner cases, guest quota backfill, admit_guest_chat_write RPC, and AiOverview SQL against PGlite.`,
    );
  } finally {
    await pg.close();
  }
}
