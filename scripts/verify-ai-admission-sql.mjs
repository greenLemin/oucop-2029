import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migrationSql = await readFile(
  new URL(
    "../supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
    import.meta.url,
  ),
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
    "select",
    "insert",
    "update",
    "delete",
    "values",
    "table",
    "merge",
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
        if (
          (prev === "e" || prev === "E") &&
          (i === 1 || !isWordChar(query[i - 2]))
        ) {
          escapeSingle = true;
        } else if (
          prev === "&" &&
          i > 1 &&
          query[i - 2].toLowerCase() === "u" &&
          (i === 2 || !isWordChar(query[i - 3]))
        ) {
          escapeSingle = true;
        }
      }
      inSingle = true;
      i += 1;
    } else if (ch === '"') {
      escapeDouble =
        i > 1 &&
        query[i - 1] === "&" &&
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
      } else if (
        parenDepth === 0 &&
        sawCteBody &&
        mainKw === "" &&
        /^\s*(\(|(select|insert|update|delete|values|table|with|merge)(?![A-Za-z0-9_$]))/i.test(
          query.slice(i + 1),
        )
      ) {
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
          if (word === "select" || word === "values" || word === "table")
            return true;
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
  [
    "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='sub' WHERE id IN (SELECT id FROM c)",
    false,
  ],
  [
    "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(SELECT 'x') WHERE id IN (SELECT id FROM c)",
    false,
  ],
  [
    "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value=(WITH d AS (SELECT 'y' AS v FROM finals_probe) SELECT v FROM d) WHERE id IN (SELECT id FROM c)",
    false,
  ],
  [
    "WITH c(id) AS (VALUES (4)) INSERT INTO finals_probe(id,value) SELECT 40, 's' WHERE EXISTS (SELECT 1 FROM c)",
    false,
  ],
  [
    "WITH c(id) AS (VALUES (40)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c)",
    false,
  ],
  [
    "WITH c(id) AS (VALUES (1)) UPDATE finals_probe SET value='ret' WHERE id IN (SELECT id FROM c) RETURNING id",
    true,
  ],
  [
    "WITH c(id) AS (VALUES (41)) INSERT INTO finals_probe(id,value) SELECT id, 'r' FROM c RETURNING id",
    true,
  ],
  [
    "WITH c(id) AS (VALUES (42)) DELETE FROM finals_probe WHERE id IN (SELECT id FROM c) RETURNING id",
    true,
  ],
  [
    "WITH c AS (SELECT id FROM finals_probe WHERE id=1) (SELECT id FROM c)",
    true,
  ],
  [
    "WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) ((SELECT x FROM c))",
    true,
  ],
  ["WITH c AS (SELECT 1 AS x FROM finals_probe WHERE id=1) (VALUES (1))", true],
  ["WITH c AS (SELECT id FROM finals_probe WHERE id=1) (TABLE c)", true],
  ["WITH c AS (SELECT id FROM finals_probe WHERE id=1) SELECT id FROM c", true],
  [
    "WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM r WHERE n<3) SEARCH DEPTH FIRST BY n SET seq CYCLE n SET is_cycle USING path SELECT n FROM r, finals_probe WHERE finals_probe.id=1 ORDER BY n",
    true,
  ],
  [
    "WITH cte(x) AS MATERIALIZED (SELECT id FROM finals_probe WHERE id=1), cte2(y) AS NOT MATERIALIZED (SELECT x FROM cte) SELECT y FROM cte2",
    true,
  ],
  ["INSERT INTO finals_probe(id,value) VALUES (50, 'returning')", false],
  [
    "INSERT INTO finals_probe(id,value) VALUES (51, $tag$returning$tag$)",
    false,
  ],
  [
    "INSERT INTO finals_probe(id,value) VALUES (52, E'it\\'s returning')",
    false,
  ],
  [
    'INSERT INTO finals_probe(id,value) SELECT 53, value FROM finals_probe WHERE id=1 AND EXISTS (SELECT 1 FROM finals_probe AS "returning" WHERE "returning".id=1)',
    false,
  ],
  ["INSERT INTO finals_probe(id,value) VALUES (54, 'x') RETURNING id", true],
  [
    "WITH c AS (SELECT 'returning'::text AS v FROM finals_probe WHERE id=1) INSERT INTO finals_probe(id,value) SELECT 55, v FROM c",
    false,
  ],
  [
    "WITH c AS (SELECT 'insert'::text AS v FROM finals_probe WHERE id=1) SELECT v, 'delete' AS k FROM c",
    true,
  ],
  [
    "INSERT INTO finals_ai_admissions(call_id,scope_key,window_start,expires_at) SELECT ($1->>'0'),($1->>'1'),($1->>'2')::bigint,($1->>'3')::bigint WHERE FALSE",
    false,
  ],
];
for (const [query, expected] of classifierCases) {
  assert.equal(
    classifyQuery(query),
    expected,
    `classifier returned ${!expected} for: ${query}`,
  );
}

assert.match(
  overviewSource,
  /\.first<number>\("count"\)/,
  "AiOverview must read the count column",
);
assert.ok(
  !overviewSource.includes('.first<number>("count(*)")'),
  "bare count(*) column alias is wrong",
);
const overviewQueries = [
  ...overviewSource.matchAll(/safeCount\("([^"]+)"\)/g),
].map((match) => match[1]);
assert.equal(
  overviewQueries.length,
  2,
  "expected both AiOverview count queries",
);
for (const query of overviewQueries) {
  assert.match(
    query,
    /\bAS count\b/i,
    `AiOverview query must alias count: ${query}`,
  );
}
assert.match(
  overviewSource,
  /const metricsUnavailable = active === null \|\| minute === null;/,
);
assert.match(
  overviewSource,
  /\{active\} active requests · \{minute\} calls admitted this minute/,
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
        updated_at bigint not null,
        status text not null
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
      assert.equal(
        result.results.length,
        0,
        `${label}: expected no result rows`,
      );
      assert.equal(
        result.meta.changes,
        changes,
        `${label}: unexpected changes count`,
      );
    }
    function assertRows(result, rows, label) {
      assert.equal(
        result.results.length,
        rows,
        `${label}: unexpected result rows`,
      );
      assert.equal(
        result.meta.changes,
        rows,
        `${label}: unexpected changes count`,
      );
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

    await pg.exec(
      "insert into study.finals_probe(id,value) values (42,'delete-returning')",
    );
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
      'INSERT INTO finals_probe(id,value) SELECT 53, value FROM finals_probe WHERE id=1 AND EXISTS (SELECT 1 FROM finals_probe AS "returning" WHERE "returning".id=1)',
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
      assert.deepEqual(
        fields.map((field) => field.name),
        ["count"],
        `unexpected column name for ${query}`,
      );
      assert.ok(
        !("count(*)" in rows[0]),
        "bare count(*) must not be assumed as the returned column name",
      );
      assert.equal(
        Number(rows[0].count),
        2,
        `unexpected AiOverview global/striped count (user/expired rows excluded) for ${query}`,
      );
    }
    console.log(
      `Verified ${classifierCases.length} study_batch scanner cases, guest marker, and AiOverview SQL against PGlite.`,
    );
  } finally {
    await pg.close();
  }
}
