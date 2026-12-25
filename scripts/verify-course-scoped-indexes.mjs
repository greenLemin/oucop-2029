import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration0003 = await readFile(
  new URL("../supabase/migrations/202612180003_embeddings.sql", import.meta.url),
  "utf8",
);
const migration0006 = await readFile(
  new URL("../supabase/migrations/202612180006_dual_fts_purpose_filter.sql", import.meta.url),
  "utf8",
);
const migration0011 = await readFile(
  new URL("../supabase/migrations/202612180011_course_scoped_indexes.sql", import.meta.url),
  "utf8",
);

const EXPECTED_COURSES = [
  ["pharmaceutical-biotechnology", "chunks_embedding_pharmaceutical_biotechnology"],
  ["pharmaceutical-care-i-health-module", "chunks_embedding_pharmaceutical_care_i_health_module"],
  ["pharmacokinetics", "chunks_embedding_pharmacokinetics"],
  ["pharmacy-practice-iii", "chunks_embedding_pharmacy_practice_iii"],
  ["principles-of-drug-action-ii", "chunks_embedding_principles_of_drug_action_ii"],
  ["public-health-policy", "chunks_embedding_public_health_policy"],
];

// 1. Static contract checks on 202612180011_course_scoped_indexes.sql
assert.ok(
  !/^\s*(begin|commit)\s*;/im.test(migration0011),
  "migration 0011 must not open/commit its own transaction",
);
assert.ok(
  !/\b(?:create|drop)\s+index\s+concurrently\b/i.test(migration0011),
  "migration 0011 must avoid CREATE/DROP INDEX CONCURRENTLY so it runs in transaction blocks",
);
assert.ok(
  migration0011.includes("create extension if not exists btree_gin with schema extensions;"),
  "migration 0011 must enable btree_gin in extensions schema",
);
assert.ok(
  migration0011.includes("alter table public.chunks\n  add column if not exists purpose text;"),
  "migration 0011 must denormalize purpose onto public.chunks",
);
assert.ok(
  migration0011.includes("alter table public.pages\n  alter column search set storage main;"),
  "migration 0011 must set pages.search storage to MAIN",
);
const compositeGinDefinition =
  "create index if not exists pages_course_purpose_search_gin\n" +
  "  on public.pages using gin (course, purpose, search);";
assert.ok(
  migration0011.includes(compositeGinDefinition),
  "migration 0011 must define transaction-safe composite GIN index",
);
assert.ok(
  migration0011.includes("202612180012_nfkc_fts_normalization.sql") &&
    /drop column search/i.test(migration0011) &&
    migration0011.includes("on public.pages using gin (course, purpose, search);"),
  "migration 0011 must document recreating composite GIN after PR 234 rebuilds pages.search",
);
const createGinPos = migration0011.indexOf(
  "create index if not exists pages_course_purpose_search_gin",
);
const dropOldGinPos = migration0011.indexOf(
  "drop index if exists public.pages_search;",
);
assert.ok(createGinPos > 0, "migration 0011 must create pages_course_purpose_search_gin");
assert.ok(dropOldGinPos > createGinPos, "migration 0011 must drop legacy pages_search after creating composite GIN index");
assert.ok(
  !/drop\s+index\s+(?:if\s+exists\s+)?(?:public\.)?chunks_embedding\s*;/i.test(migration0011),
  "migration 0011 must retain the global fallback chunks_embedding HNSW index",
);
for (const [courseId, indexName] of EXPECTED_COURSES) {
  assert.ok(
    migration0011.includes(`create index if not exists ${indexName}`),
    `migration 0011 must create partial HNSW index ${indexName}`,
  );
  assert.ok(
    migration0011.includes(`where course = '${courseId}' and embedding is not null;`),
    `partial HNSW index ${indexName} must filter by course = '${courseId}' and embedding is not null`,
  );
}
assert.ok(
  migration0011.includes("insert into chunks(id, course, document_id, page, ordinal, purpose, body)"),
  "replace_corpus must populate chunks.purpose",
);
assert.ok(
  migration0011.includes("and p.purpose in ('teaching', 'reference', 'formula', 'practice', 'key')"),
  "replace_corpus must preserve chunkable purposes",
);
assert.ok(
  migration0011.includes("drop function if exists public.hybrid_search(text, text, halfvec, text[], int);"),
  "migration 0011 must drop 5-argument hybrid_search signature",
);
assert.ok(
  migration0011.includes("drop function if exists public.hybrid_search(text, text, halfvec, text[], int, text[]);"),
  "migration 0011 must drop 6-argument hybrid_search signature",
);
assert.ok(
  migration0011.includes("language plpgsql"),
  "hybrid_search must be rewritten in plpgsql",
);
assert.ok(
  migration0011.includes("set hnsw.iterative_scan = 'relaxed_order'"),
  "hybrid_search must preserve hnsw.iterative_scan = 'relaxed_order'",
);
assert.ok(
  migration0011.includes("select 1 from public.courses c where c.id = course_id"),
  "hybrid_search must validate course_id against public.courses",
);
assert.ok(
  migration0011.includes("where c.course = %L") && migration0011.includes("where p.course = %L"),
  "hybrid_search must quote course_id with %L inside format()",
);
assert.ok(
  migration0011.includes("revoke all on function public.hybrid_search(text, text, halfvec, text[], int, text[]) from public, anon, authenticated;"),
  "hybrid_search must revoke access from public, anon, and authenticated",
);
assert.ok(
  migration0011.includes("grant execute on function public.hybrid_search(text, text, halfvec, text[], int, text[]) to service_role;"),
  "hybrid_search must grant execute to service_role",
);

// 2. Executable PGlite integration tests (real PostgreSQL + btree_gin)
let PGlite;
let btreeGin;
try {
  ({ PGlite } = await import("@electric-sql/pglite"));
  ({ btree_gin: btreeGin } = await import("@electric-sql/pglite/contrib/btree_gin"));
} catch {
  PGlite = undefined;
}

if (!PGlite) {
  console.log("Verified migration 0011 static contracts (PGlite unavailable; executable SQL tests skipped).");
  process.exit(0);
}

// Adapt pgvector-specific DDL (HNSW indexes and halfvec(512) typmod) for PGlite
// while keeping all table DDL, btree_gin composite GIN index, replace_corpus,
// save_embeddings, and the full PL/pgSQL hybrid_search body verbatim.
function adaptForPglite(sql) {
  return sql
    .replace(/halfvec\(512\)/g, "halfvec")
    .replace(/create index if not exists chunks_embedding_[\s\S]*?;/g, "");
}

const pg = new PGlite({ extensions: { btree_gin: btreeGin } });

try {
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema if not exists extensions;

    -- Lightweight halfvec + cosine distance (<=>) shim in extensions schema
    -- so save_embeddings and hybrid_search run verbatim in PGlite.
    create domain extensions.halfvec as real[];

    create function extensions.halfvec_cosine_distance(a extensions.halfvec, b extensions.halfvec)
    returns float8
    language sql
    immutable
    strict
    as $$
      with pairs as (
        select x, y
        from unnest(a::real[], b::real[]) as t(x, y)
      )
      select case
        when sum(x * x) = 0 or sum(y * y) = 0 then 1.0::float8
        else (1.0 - sum(x * y) / (sqrt(sum(x * x)) * sqrt(sum(y * y))))::float8
      end
      from pairs
    $$;

    create operator extensions.<=> (
      leftarg = extensions.halfvec,
      rightarg = extensions.halfvec,
      function = extensions.halfvec_cosine_distance
    );

    set search_path = public, extensions;

    create table public.courses(
      id text primary key,
      manifest text not null,
      revision text not null,
      final_scope jsonb
    );
    create table public.documents(
      course text references public.courses,
      id text,
      r2_key text unique not null,
      sha256 text not null,
      pages int not null,
      metadata jsonb not null,
      primary key(course, id)
    );
    create table public.pages(
      course text,
      document_id text,
      page int check(page > 0),
      purpose text not null,
      body text not null,
      search tsvector generated always as (to_tsvector('simple', body)) stored,
      primary key(course, document_id, page),
      foreign key(course, document_id) references public.documents
    );
    create index pages_search on public.pages using gin(search);
    create table public.chunks(
      id bigint primary key,
      course text not null,
      document_id text not null,
      page int not null,
      ordinal int not null,
      body text not null,
      embedding extensions.halfvec,
      foreign key(course, document_id, page) references public.pages,
      unique(course, document_id, page, ordinal)
    );
    create sequence public.new_chunk_id start with 1000000;
  `);

  // Apply 0003 (save_embeddings) and 0006 (dual FTS + baseline hybrid_search)
  await pg.exec(adaptForPglite(migration0003));
  await pg.exec(adaptForPglite(migration0006));

  // Seed courses, documents, pages, and chunks BEFORE applying 0011 to verify
  // online backfill of chunks.purpose and preservation of existing embeddings.
  await pg.exec(`
    insert into public.courses(id, manifest, revision) values
      ('pharmacokinetics', 'm-pk', 'rev-1'),
      ('public-health-policy', 'm-php', 'rev-1'),
      ('new-elective-course', 'm-new', 'rev-1');

    insert into public.documents(course, id, r2_key, sha256, pages, metadata) values
      ('pharmacokinetics', 'pk-lec-1', 'r2/pk-lec-1', 'sha1', 4, '{}'),
      ('pharmacokinetics', 'pk-exam-1', 'r2/pk-exam-1', 'sha2', 2, '{}'),
      ('public-health-policy', 'php-lec-1', 'r2/php-lec-1', 'sha3', 2, '{}'),
      ('new-elective-course', 'new-lec-1', 'r2/new-lec-1', 'sha4', 1, '{}');
  `);

  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "pharmacokinetics",
    "m-pk",
    "rev-2",
    JSON.stringify([
      { documentId: "pk-lec-1", page: 1, purpose: "teaching", text: "Vancomycin elimination half-life t½ depends on renal clearance and glomerular filtration." },
      { documentId: "pk-lec-1", page: 2, purpose: "formula", text: "Elimination rate constant ke = 0.693 / t1/2 and volume of distribution Vd." },
      { documentId: "pk-lec-1", page: 3, purpose: "reference", text: "Vancomycin steady state trough monitoring and clearance dosing table." },
      { documentId: "pk-lec-1", page: 4, purpose: "noncontent", text: "Vancomycin cover slide copyright." },
      { documentId: "pk-exam-1", page: 1, purpose: "practice", text: "Practice question: calculate vancomycin t1/2 for a patient with reduced clearance." },
      { documentId: "pk-exam-1", page: 2, purpose: "key", text: "Answer key: vancomycin t1/2 increases when renal clearance declines." },
    ]),
  ]);

  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "public-health-policy",
    "m-php",
    "rev-2",
    JSON.stringify([
      { documentId: "php-lec-1", page: 1, purpose: "teaching", text: "Medicaid formulary policy and public health vaccination coverage." },
      { documentId: "php-lec-1", page: 2, purpose: "reference", text: "Epidemiology incidence rate and Medicare Part D benefit design." },
    ]),
  ]);

  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "new-elective-course",
    "m-new",
    "rev-2",
    JSON.stringify([
      { documentId: "new-lec-1", page: 1, purpose: "teaching", text: "Novel elective course pharmacogenomics CYP2D6 metabolism." },
    ]),
  ]);

  // Populate embeddings via save_embeddings (0003) before applying 0011.
  const preChunks = await pg.query("select id, course, document_id, page from public.chunks order by id");
  const vectorByKey = {
    "pharmacokinetics:pk-lec-1:1": "{1,0,0,0}",
    "pharmacokinetics:pk-lec-1:2": "{0.8,0.6,0,0}",
    "pharmacokinetics:pk-lec-1:3": "{0.6,0.8,0,0}",
    "pharmacokinetics:pk-exam-1:1": "{0.95,0.3,0,0}",
    "pharmacokinetics:pk-exam-1:2": "{0.9,0.4,0,0}",
    "public-health-policy:php-lec-1:1": "{0,0,1,0}",
    "public-health-policy:php-lec-1:2": "{0,0,0.8,0.6}",
    "new-elective-course:new-lec-1:1": "{0,1,0,0}",
  };
  const embedPayload = preChunks.rows.map((row) => ({
    id: Number(row.id),
    embedding: vectorByKey[`${row.course}:${row.document_id}:${row.page}`],
  }));
  const savedBefore = await pg.query("select public.save_embeddings($1::jsonb) as n", [
    JSON.stringify(embedPayload),
  ]);
  assert.equal(savedBefore.rows[0].n, preChunks.rows.length, "save_embeddings should save all pre-migration chunks");

  // Capture baseline 0006 hybrid_search outputs before applying 0011.
  const benchmarkQueries = [
    {
      label: "hybrid default purposes",
      sql: `select * from public.hybrid_search('pharmacokinetics', '"vancomycin" OR "t1/2"', '{1,0,0,0}'::extensions.halfvec, null, 10)`,
    },
    {
      label: "semantic-only 5-arg (chat_passages shape)",
      sql: `select * from public.hybrid_search('pharmacokinetics', '', '{1,0,0,0}'::extensions.halfvec, array['pk-lec-1'], 24)`,
    },
    {
      label: "lexical-only dual FTS t1/2",
      sql: `select * from public.hybrid_search('pharmacokinetics', '"t1/2" OR "eliminating"', null, null, 10)`,
    },
    {
      label: "explicit practice+key purposes",
      sql: `select * from public.hybrid_search('pharmacokinetics', '"vancomycin"', '{1,0,0,0}'::extensions.halfvec, array['pk-exam-1'], 10, array['teaching','reference','formula','practice','key'])`,
    },
    {
      label: "null allowed_purposes",
      sql: `select * from public.hybrid_search('pharmacokinetics', '"vancomycin"', '{1,0,0,0}'::extensions.halfvec, null, 10, null)`,
    },
    {
      label: "public-health-policy semantic-only",
      sql: `select * from public.hybrid_search('public-health-policy', '', '{0,0,1,0}'::extensions.halfvec, null, 10)`,
    },
    {
      label: "new-elective-course fallback",
      sql: `select * from public.hybrid_search('new-elective-course', '"pharmacogenomics"', '{0,1,0,0}'::extensions.halfvec, null, 10)`,
    },
  ];

  const baselineResults = new Map();
  for (const item of benchmarkQueries) {
    const res = await pg.query(item.sql);
    baselineResults.set(item.label, res.rows);
    assert.ok(res.rows.length > 0, `baseline query "${item.label}" should return rows`);
  }

  // Apply 0011 once inside an explicit transaction block (matching Supabase
  // migration tooling) and again to verify idempotency.
  await pg.exec("begin");
  try {
    await pg.exec(adaptForPglite(migration0011));
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(adaptForPglite(migration0011));

  // Verify chunks.purpose backfilled, NOT NULL, and existing embeddings intact.
  const purposeCheck = await pg.query(`
    select count(*) as total,
           count(*) filter (where c.purpose = p.purpose) as matched,
           count(*) filter (where c.embedding is not null) as embedded
    from public.chunks c
    join public.pages p on p.course = c.course and p.document_id = c.document_id and p.page = c.page
  `);
  assert.equal(Number(purposeCheck.rows[0].total), preChunks.rows.length);
  assert.equal(Number(purposeCheck.rows[0].matched), preChunks.rows.length, "all chunks.purpose rows must match pages.purpose");
  assert.equal(Number(purposeCheck.rows[0].embedded), preChunks.rows.length, "existing embeddings must be preserved");

  const nullableCheck = await pg.query(`
    select is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'chunks' and column_name = 'purpose'
  `);
  assert.equal(nullableCheck.rows[0].is_nullable, "NO", "chunks.purpose must be NOT NULL");

  // Verify pages.search storage is MAIN ('m').
  const storageCheck = await pg.query(`
    select attstorage from pg_attribute
    where attrelid = 'public.pages'::regclass and attname = 'search'
  `);
  assert.equal(storageCheck.rows[0].attstorage, "m", "pages.search storage must be MAIN ('m')");

  // Verify composite GIN index exists and legacy pages_search was dropped.
  const pageIndexes = await pg.query(`
    select indexname from pg_indexes
    where schemaname = 'public' and tablename = 'pages'
    order by indexname
  `);
  const pageIndexNames = pageIndexes.rows.map((row) => row.indexname);
  assert.ok(pageIndexNames.includes("pages_course_purpose_search_gin"), "composite GIN index must exist");
  assert.ok(!pageIndexNames.includes("pages_search"), "legacy pages_search index must be dropped");

  // Seed realistic page volume in pharmacokinetics so PostgreSQL naturally
  // chooses the composite GIN index with default planner settings (no GUC overrides).
  await pg.exec(`
    insert into public.documents(course, id, r2_key, sha256, pages, metadata)
    values ('pharmacokinetics', 'pk-filler', 'r2/pk-filler', 'sha-fill', 300, '{}');
    insert into public.pages(course, document_id, page, purpose, body)
    select
      'pharmacokinetics',
      'pk-filler',
      g,
      case when g % 4 = 0 then 'practice' else 'teaching' end,
      'General pharmacology background slide ' || g || ' covering receptors and absorption.'
    from generate_series(1, 300) g;
    analyze public.pages;
  `);

  // Verify EXPLAIN uses pages_course_purpose_search_gin with course, purpose,
  // and search predicates pushed into the single composite GIN index without
  // BitmapAnd against pages_pkey (leaving indexscan enabled so pages_pkey competes).
  await pg.exec("set enable_seqscan = off");
  const explainRes = await pg.query(`
    explain (format json)
    select p.document_id, p.page, ts_rank_cd(p.search, q) as weight
    from public.pages p,
      lateral (select public.fts_websearch_query('english'::regconfig, '"vancomycin"') || public.fts_websearch_query('simple'::regconfig, '"vancomycin"') as q) tq
    where p.course = 'pharmacokinetics'
      and p.purpose = any(array['teaching','reference','formula'])
      and p.search @@ tq.q
    order by weight desc
    limit 150
  `);
  await pg.exec("set enable_seqscan = on");
  const planText = JSON.stringify(explainRes.rows[0]["QUERY PLAN"]);
  assert.ok(
    planText.includes("pages_course_purpose_search_gin"),
    `lexical plan must use pages_course_purpose_search_gin, got: ${planText}`,
  );
  assert.ok(
    planText.includes("(course = 'pharmacokinetics'::text)") &&
      planText.includes("(purpose = ANY ('{teaching,reference,formula}'::text[]))") &&
      planText.includes("(search @@ "),
    `composite GIN Index Cond must push course, purpose, and search predicates, got: ${planText}`,
  );
  assert.ok(
    !planText.includes("BitmapAnd") && !planText.includes("pages_pkey"),
    `lexical plan must avoid BitmapAnd with pages_pkey, got: ${planText}`,
  );

  // Verify exact top-K and RRF score equivalence with baseline 0006 outputs.
  for (const item of benchmarkQueries) {
    const res = await pg.query(item.sql);
    const expected = baselineResults.get(item.label);
    assert.deepEqual(
      res.rows.map((r) => ({ document_id: r.document_id, page: r.page, score: Number(r.score.toFixed(12)) })),
      expected.map((r) => ({ document_id: r.document_id, page: r.page, score: Number(r.score.toFixed(12)) })),
      `hybrid_search results changed for "${item.label}"`,
    );
  }

  // Verify whitespace-only keywords skips lexical cleanly and empty inputs return 0 rows.
  const blankRes = await pg.query(
    `select * from public.hybrid_search('pharmacokinetics', '   ', '{1,0,0,0}'::extensions.halfvec, array['pk-lec-1'], 24)`,
  );
  assert.deepEqual(blankRes.rows, baselineResults.get("semantic-only 5-arg (chat_passages shape)"));
  const emptyRes = await pg.query(
    `select * from public.hybrid_search('pharmacokinetics', '   ', null, null, 10)`,
  );
  assert.equal(emptyRes.rows.length, 0, "empty keywords + null vector should return 0 rows");

  // Verify hybrid_search rejects invalid and SQL-injection course_id values.
  for (const badCourse of [null, "", "nonexistent-course", "pharmacokinetics' OR 1=1 --", "pharmacokinetics'; drop table public.courses; --"]) {
    await assert.rejects(
      pg.query(
        "select * from public.hybrid_search($1, '\"vancomycin\"', null, null, 10)",
        [badCourse],
      ),
      (err) => err.code === "22023" && /Invalid course_id/.test(err.message),
      `hybrid_search must reject invalid course_id: ${String(badCourse)}`,
    );
  }

  // Verify replace_corpus populates chunks.purpose and save_embeddings still works post-0011.
  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "new-elective-course",
    "m-new",
    "rev-3",
    JSON.stringify([
      { documentId: "new-lec-1", page: 1, purpose: "reference", text: "Updated pharmacogenomics reference page." },
    ]),
  ]);
  const newChunk = await pg.query(
    "select id, purpose, embedding from public.chunks where course = 'new-elective-course'",
  );
  assert.equal(newChunk.rows.length, 1);
  assert.equal(newChunk.rows[0].purpose, "reference", "replace_corpus must populate chunks.purpose");
  assert.equal(newChunk.rows[0].embedding, null);
  const savedAfter = await pg.query("select public.save_embeddings($1::jsonb) as n", [
    JSON.stringify([{ id: Number(newChunk.rows[0].id), embedding: "{0,1,0,0}" }]),
  ]);
  assert.equal(savedAfter.rows[0].n, 1, "save_embeddings must continue working after migration 0011");

  console.log(
    `Verified migration 0011 static contracts, ${benchmarkQueries.length} hybrid_search equivalence cases, ` +
    "invalid course_id rejection, composite GIN plan, MAIN storage, and replace_corpus/save_embeddings against PGlite.",
  );
} finally {
  await pg.close();
}
