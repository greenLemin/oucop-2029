import assert from "node:assert/strict";
import { readFile as readText } from "node:fs/promises";

const readFile = async (path, encoding) => (await readText(path, encoding)).replaceAll("\r\n", "\n");

const migration0003 = await readFile(
  new URL("../supabase/migrations/202612180003_embeddings.sql", import.meta.url),
  "utf8",
);
const migration0006 = await readFile(
  new URL("../supabase/migrations/202612180006_dual_fts_purpose_filter.sql", import.meta.url),
  "utf8",
);
const migration0010 = await readFile(
  new URL("../supabase/migrations/202612180010_narrow_corpus_retrieval.sql", import.meta.url),
  "utf8",
);
const migration0011 = await readFile(
  new URL("../supabase/migrations/202612180011_course_scoped_indexes.sql", import.meta.url),
  "utf8",
);
const migration0012 = await readFile(
  new URL("../supabase/migrations/202612180012_nfkc_fts_normalization.sql", import.meta.url),
  "utf8",
);
const migration0014 = await readFile(
  new URL("../supabase/migrations/202612180014_search_rpcs_plpgsql_dispatch.sql", import.meta.url),
  "utf8",
);
const migration0031 = await readFile(
  new URL("../supabase/migrations/202612180031_incremental_replace_corpus.sql", import.meta.url),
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

// 1b. Static contract checks on 202612180014_search_rpcs_plpgsql_dispatch.sql
assert.ok(
  !/^\s*(begin|commit)\s*;/im.test(migration0014),
  "migration 0014 must not open/commit its own transaction",
);
assert.ok(
  !/\b(?:create|drop)\s+index\s+concurrently\b/i.test(migration0014),
  "migration 0014 must avoid CREATE/DROP INDEX CONCURRENTLY so it runs in transaction blocks",
);
assert.ok(
  migration0014.includes("alter table public.pages\n  alter column search set storage main;"),
  "migration 0014 must keep MAIN storage on public.pages.search",
);
assert.ok(
  migration0014.includes("create index if not exists pages_course_purpose_search_gin\n  on public.pages using gin (course, purpose, search);"),
  "migration 0014 must keep pages_course_purpose_search_gin",
);
assert.ok(
  migration0014.includes("drop index if exists public.pages_search;"),
  "migration 0014 must drop duplicate public.pages_search GIN index",
);
assert.ok(
  !/drop\s+index\s+(?:if\s+exists\s+)?(?:public\.)?chunks_embedding\s*;/i.test(migration0014),
  "migration 0014 must retain global fallback public.chunks_embedding HNSW index",
);
assert.ok(
  migration0014.includes("create or replace function public.search_course_pages(") &&
    migration0014.includes("language plpgsql") &&
    migration0014.includes("set hnsw.iterative_scan = 'relaxed_order'"),
  "migration 0014 must redefine search_course_pages in plpgsql with hnsw.iterative_scan = 'relaxed_order'",
);
assert.ok(
  migration0014.includes("select c.final_scope\n    into v_final_scope\n  from public.courses c\n  where c.id = course_id;"),
  "search_course_pages must validate course_id and load final_scope once from public.courses",
);
assert.ok(
  migration0014.includes("where c.course = %L") && migration0014.includes("where p.course = %L"),
  "search_course_pages must quote course_id with %L in both semantic and lexical CTEs",
);
const semanticBlockMatch = migration0014.match(/semantic as \(([\s\S]*?)\)\s*\$q\$,/);
assert.ok(semanticBlockMatch, "migration 0014 must define semantic CTE");
assert.ok(
  !/\bjoin\s+public\.pages\b/i.test(semanticBlockMatch[1]) &&
    semanticBlockMatch[1].includes("c.purpose <> 'noncontent'") &&
    migration0014.includes("c.purpose = any($4)"),
  "search_course_pages semantic CTE must filter chunks.purpose without joining public.pages",
);
assert.ok(
  migration0014.includes("and (doc_ids is null or d.id = any(doc_ids))"),
  "workspace_hybrid_search per-course doc count query must filter by doc_ids when provided",
);
assert.ok(
  migration0014.includes("'semantic as ' || sem_branches[1]"),
  "workspace_hybrid_search must omit outer semantic_union wrapper for a single branch",
);
assert.ok(
  migration0014.includes(
    "revoke all on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) from public, anon, authenticated;",
  ),
  "search_course_pages must revoke access from public, anon, and authenticated",
);
assert.ok(
  migration0014.includes(
    "grant execute on function public.search_course_pages(text, text, halfvec, text[], int, text[], jsonb, int, boolean, boolean) to service_role;",
  ),
  "search_course_pages must grant execute to service_role",
);
assert.ok(
  migration0014.includes(
    "revoke all on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) from public, anon, authenticated;",
  ),
  "workspace_hybrid_search must revoke access from public, anon, and authenticated",
);
assert.ok(
  migration0014.includes(
    "grant execute on function public.workspace_hybrid_search(text[], text, halfvec, text[], int, text[], int) to service_role;",
  ),
  "workspace_hybrid_search must grant execute to service_role",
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
    .replace(/set\s+hnsw\.iterative_scan\s*=\s*'[^']*'/gi, "")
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

  // Apply 0003 (save_embeddings), 0006 (dual FTS + baseline hybrid_search), and 0010 (baseline search_course_pages)
  await pg.exec(adaptForPglite(migration0003));
  await pg.exec(adaptForPglite(migration0006));
  await pg.exec(adaptForPglite(migration0010));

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

  // Capture baseline 0010 search_course_pages outputs before applying 0011/0012/0014.
  await pg.query(
    `update public.courses set final_scope = $1::jsonb where id = 'pharmacokinetics'`,
    [JSON.stringify({ teaching: { "pk-lec-1": [1, 2, 3], "pk-exam-1": [1] } })],
  );
  const searchCoursePagesCases = [
    {
      label: "hybrid default purposes with final_scope",
      sql: `select * from public.search_course_pages('pharmacokinetics', '"vancomycin" OR "t1/2"', '{1,0,0,0}'::extensions.halfvec, null, 10)`,
    },
    {
      label: "semantic-only with doc_ids",
      sql: `select * from public.search_course_pages('pharmacokinetics', '', '{1,0,0,0}'::extensions.halfvec, array['pk-lec-1'], 10)`,
    },
    {
      label: "lexical-only dual FTS",
      sql: `select * from public.search_course_pages('pharmacokinetics', '"t1/2" OR "eliminating"', null, null, 10)`,
    },
    {
      label: "explicit practice+key purposes with respect_final_scope=false",
      sql: `select * from public.search_course_pages('pharmacokinetics', '"vancomycin"', '{1,0,0,0}'::extensions.halfvec, array['pk-exam-1'], 10, array['teaching','reference','formula','practice','key'], '[]'::jsonb, null, false, false)`,
    },
    {
      label: "null allowed_purposes",
      sql: `select * from public.search_course_pages('pharmacokinetics', '"vancomycin"', '{1,0,0,0}'::extensions.halfvec, null, 10, null)`,
    },
    {
      label: "extra_pages with blank keywords and null vector",
      sql: `select * from public.search_course_pages('pharmacokinetics', '   ', null, null, 10, array['teaching','reference','formula'], '[{"documentId":"pk-lec-1","page":2}]'::jsonb)`,
    },
    {
      label: "requested_page with doc_ids",
      sql: `select * from public.search_course_pages('pharmacokinetics', '"vancomycin"', null, array['pk-lec-1'], 1, array['teaching','reference','formula'], '[]'::jsonb, 2, false, true)`,
    },
    {
      label: "scoped fallback with blank keywords",
      sql: `select * from public.search_course_pages('pharmacokinetics', '', null, array['pk-lec-1'], 2, array['teaching','reference','formula'], '[]'::jsonb, null, true, true)`,
    },
    {
      label: "public-health-policy semantic-only",
      sql: `select * from public.search_course_pages('public-health-policy', '', '{0,0,1,0}'::extensions.halfvec, null, 10)`,
    },
    {
      label: "new-elective-course fallback",
      sql: `select * from public.search_course_pages('new-elective-course', '"pharmacogenomics"', '{0,1,0,0}'::extensions.halfvec, null, 10)`,
    },
  ];
  const baselineSearchCoursePages = new Map();
  for (const item of searchCoursePagesCases) {
    const res = await pg.query(item.sql);
    baselineSearchCoursePages.set(item.label, res.rows);
    assert.ok(res.rows.length > 0, `baseline search_course_pages "${item.label}" should return rows`);
  }
  await pg.query(`update public.courses set final_scope = null where id = 'pharmacokinetics'`);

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

  // 3. Apply 0012 (which recreates duplicate pages_search) then 0014 in a transaction + idempotency re-run.
  await pg.exec(adaptForPglite(migration0012));
  const post0012Indexes = await pg.query(`
    select indexname from pg_indexes
    where schemaname = 'public' and tablename = 'pages'
  `);
  assert.ok(
    post0012Indexes.rows.some((r) => r.indexname === "pages_search"),
    "migration 0012 recreates duplicate pages_search before migration 0014 drops it",
  );

  await pg.exec("begin");
  try {
    await pg.exec(adaptForPglite(migration0014));
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(adaptForPglite(migration0014));

  // Verify 0014 drops pages_search while keeping pages_course_purpose_search_gin and MAIN storage.
  const post0014Indexes = await pg.query(`
    select indexname from pg_indexes
    where schemaname = 'public' and tablename = 'pages'
    order by indexname
  `);
  const post0014IndexNames = post0014Indexes.rows.map((r) => r.indexname);
  assert.ok(post0014IndexNames.includes("pages_course_purpose_search_gin"), "composite GIN index must remain after 0014");
  assert.ok(!post0014IndexNames.includes("pages_search"), "duplicate pages_search GIN index must be dropped by 0014");

  const post0014Storage = await pg.query(`
    select attstorage from pg_attribute
    where attrelid = 'public.pages'::regclass and attname = 'search'
  `);
  assert.equal(post0014Storage.rows[0].attstorage, "m", "pages.search storage must remain MAIN ('m') after 0014");

  // Remove the filler document added for the 0011 GIN EXPLAIN test and restore
  // the baseline pharmacokinetics final_scope + new-elective-course page so
  // 0014 search_course_pages outputs can be compared 1:1 against 0010 baseline.
  await pg.exec(`
    delete from public.pages where course = 'pharmacokinetics' and document_id = 'pk-filler';
    delete from public.documents where course = 'pharmacokinetics' and id = 'pk-filler';
  `);
  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "new-elective-course",
    "m-new",
    "rev-4",
    JSON.stringify([
      { documentId: "new-lec-1", page: 1, purpose: "teaching", text: "Novel elective course pharmacogenomics CYP2D6 metabolism." },
    ]),
  ]);
  const restoredChunk = await pg.query("select id from public.chunks where course = 'new-elective-course'");
  await pg.query("select public.save_embeddings($1::jsonb)", [
    JSON.stringify([{ id: Number(restoredChunk.rows[0].id), embedding: "{0,1,0,0}" }]),
  ]);
  await pg.query(
    `update public.courses set final_scope = $1::jsonb where id = 'pharmacokinetics'`,
    [JSON.stringify({ teaching: { "pk-lec-1": [1, 2, 3], "pk-exam-1": [1] } })],
  );

  // Verify exact result parity between 0010 static SQL and 0014 dynamic PL/pgSQL search_course_pages.
  for (const item of searchCoursePagesCases) {
    const res = await pg.query(item.sql);
    const expected = baselineSearchCoursePages.get(item.label);
    const normalize = (rows) =>
      rows.map((r) => ({
        document_id: r.document_id,
        page: r.page,
        purpose: r.purpose,
        body: r.body,
        score: Number(r.score.toFixed(12)),
      }));
    assert.deepEqual(
      normalize(res.rows),
      normalize(expected),
      `search_course_pages results changed after 0014 for "${item.label}"`,
    );
  }

  // Verify search_course_pages skips empty channels cleanly and rejects invalid/injection course_id.
  const emptySearch = await pg.query(
    `select * from public.search_course_pages('pharmacokinetics', '   ', null, null, 10)`,
  );
  assert.equal(emptySearch.rows.length, 0, "empty keywords + null vector + no fallbacks must return 0 rows");

  for (const badCourse of [null, "", "nonexistent-course", "pharmacokinetics' OR 1=1 --", "pharmacokinetics'; drop table public.courses; --"]) {
    await assert.rejects(
      pg.query(
        "select * from public.search_course_pages($1, '\"vancomycin\"', null, null, 10)",
        [badCourse],
      ),
      (err) => err.code === "22023" && /Invalid course_id/.test(err.message),
      `search_course_pages must reject invalid course_id: ${String(badCourse)}`,
    );
  }

  // Verify EXPLAIN partial index predicate matching for all 6 indexed courses
  // using partial indexes with the exact migration 0011 WHERE predicates, and
  // confirm no public.pages join occurs in the semantic candidate scan.
  for (const [courseId, indexName] of EXPECTED_COURSES) {
    await pg.exec(`
      create index if not exists ${indexName}
        on public.chunks (id)
        where course = '${courseId}' and embedding is not null;
    `);
  }
  await pg.exec("analyze public.chunks;");
  await pg.exec("set enable_seqscan = off");
  for (const [courseId, indexName] of EXPECTED_COURSES) {
    const semExplain = await pg.query(`
      explain (format json)
      select c.document_id, c.page, c.embedding <=> '{1,0,0,0}'::extensions.halfvec as distance
      from public.chunks c
      where c.course = '${courseId}'
        and c.embedding is not null
        and c.purpose <> 'noncontent'
        and c.purpose = any(array['teaching','reference','formula'])
      order by c.embedding <=> '{1,0,0,0}'::extensions.halfvec
      limit 150
    `);
    const semPlanText = JSON.stringify(semExplain.rows[0]["QUERY PLAN"]);
    assert.ok(
      semPlanText.includes(indexName),
      `semantic EXPLAIN for ${courseId} must match partial index ${indexName}, got: ${semPlanText}`,
    );
    assert.ok(
      !semPlanText.includes('"Relation Name":"pages"'),
      `semantic EXPLAIN for ${courseId} must not join public.pages, got: ${semPlanText}`,
    );
  }
  await pg.exec("set enable_seqscan = on");

  // 4. Apply 0031 incremental replace_corpus in a transaction + idempotency re-run
  // and verify single-page edits preserve unchanged chunk IDs and embeddings.
  assert.ok(
    !/^\s*(begin|commit)\s*;/im.test(migration0031),
    "migration 0031 must not open/commit its own transaction",
  );
  assert.ok(
    migration0031.includes("and p.purpose in ('teaching', 'reference', 'formula', 'practice', 'key')"),
    "migration 0031 replace_corpus must preserve chunkable purposes",
  );
  assert.ok(
    migration0031.includes("substr(p.body, 1 + i * 1640, 1800)"),
    "migration 0031 replace_corpus must preserve 1800-char / 1640-stride chunking window",
  );
  assert.ok(
    migration0031.includes("revoke all on function public.replace_corpus(text, text, text, jsonb) from public, anon, authenticated;"),
    "migration 0031 replace_corpus must revoke access from public, anon, authenticated",
  );
  assert.ok(
    migration0031.includes("grant execute on function public.replace_corpus(text, text, text, jsonb) to service_role;"),
    "migration 0031 replace_corpus must grant execute to service_role",
  );

  await pg.exec("begin");
  try {
    await pg.exec(adaptForPglite(migration0031));
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(adaptForPglite(migration0031));

  const pkBefore = await pg.query(`
    select id, document_id, page, ordinal, purpose, embedding
    from public.chunks
    where course = 'pharmacokinetics'
    order by document_id, page, ordinal
  `);
  const beforeByKey = new Map(
    pkBefore.rows.map((r) => [`${r.document_id}:${r.page}:${r.ordinal}`, { id: Number(r.id), embedding: r.embedding }]),
  );
  assert.equal(pkBefore.rows.length, 5, "pharmacokinetics should have 5 embedded chunks before incremental edit");
  assert.ok(pkBefore.rows.every((r) => r.embedding !== null), "all pharmacokinetics chunks should start embedded");

  const pkItemsV1 = [
    { documentId: "pk-lec-1", page: 1, purpose: "teaching", text: "Vancomycin elimination half-life t½ depends on renal clearance and glomerular filtration." },
    { documentId: "pk-lec-1", page: 2, purpose: "formula", text: "Elimination rate constant ke = 0.693 / t1/2 and volume of distribution Vd." },
    { documentId: "pk-lec-1", page: 3, purpose: "reference", text: "Vancomycin steady state trough monitoring and clearance dosing table." },
    { documentId: "pk-lec-1", page: 4, purpose: "noncontent", text: "Vancomycin cover slide copyright." },
    { documentId: "pk-exam-1", page: 1, purpose: "practice", text: "Practice question: calculate vancomycin t1/2 for a patient with reduced clearance." },
    { documentId: "pk-exam-1", page: 2, purpose: "key", text: "Answer key: vancomycin t1/2 increases when renal clearance declines." },
  ];

  // Identical re-import preserves 100% of chunk IDs and embeddings.
  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "pharmacokinetics",
    "m-pk",
    "rev-same",
    JSON.stringify(pkItemsV1),
  ]);
  const pkAfterSame = await pg.query(`
    select id, document_id, page, ordinal, embedding
    from public.chunks
    where course = 'pharmacokinetics'
    order by document_id, page, ordinal
  `);
  assert.equal(pkAfterSame.rows.length, 5);
  for (const row of pkAfterSame.rows) {
    const prev = beforeByKey.get(`${row.document_id}:${row.page}:${row.ordinal}`);
    assert.ok(prev);
    assert.equal(Number(row.id), prev.id, "identical re-import must preserve chunk id");
    assert.deepEqual(row.embedding, prev.embedding, "identical re-import must preserve embedding");
  }

  // Single-page edit preserves embeddings on all 4 unchanged chunkable pages
  // and leaves only the edited page (pk-lec-1:2) unembedded.
  const pkItemsEdited = pkItemsV1.map((item) =>
    item.documentId === "pk-lec-1" && item.page === 2
      ? { ...item, text: "Updated OCR: elimination rate constant ke = 0.693 / t1/2 and Vd." }
      : item,
  );
  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "pharmacokinetics",
    "m-pk",
    "rev-edited",
    JSON.stringify(pkItemsEdited),
  ]);
  const pkAfterEdit = await pg.query(`
    select id, document_id, page, ordinal, purpose, body, embedding
    from public.chunks
    where course = 'pharmacokinetics'
    order by document_id, page, ordinal
  `);
  assert.equal(pkAfterEdit.rows.length, 5);
  for (const row of pkAfterEdit.rows) {
    const key = `${row.document_id}:${row.page}:${row.ordinal}`;
    const prev = beforeByKey.get(key);
    assert.ok(prev);
    if (row.document_id === "pk-lec-1" && row.page === 2) {
      assert.notEqual(Number(row.id), prev.id, "edited page must receive a fresh chunk id");
      assert.equal(row.embedding, null, "edited page chunk must be unembedded");
      assert.match(row.body, /Updated OCR/);
    } else {
      assert.equal(Number(row.id), prev.id, `unchanged page ${key} must preserve chunk id`);
      assert.deepEqual(row.embedding, prev.embedding, `unchanged page ${key} must preserve embedding`);
    }
  }

  // Changing a page's purpose to noncontent drops its chunks without disturbing other pages.
  const pkItemsNoncontent = pkItemsEdited.map((item) =>
    item.documentId === "pk-exam-1" && item.page === 2
      ? { ...item, purpose: "noncontent" }
      : item,
  );
  await pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
    "pharmacokinetics",
    "m-pk",
    "rev-noncontent",
    JSON.stringify(pkItemsNoncontent),
  ]);
  const pkAfterNoncontent = await pg.query(`
    select id, document_id, page, ordinal, embedding
    from public.chunks
    where course = 'pharmacokinetics'
    order by document_id, page, ordinal
  `);
  assert.equal(pkAfterNoncontent.rows.length, 4, "changing page purpose to noncontent must remove its chunk");
  assert.ok(!pkAfterNoncontent.rows.some((r) => r.document_id === "pk-exam-1" && r.page === 2));

  // Missing-page failure rolls back atomically.
  await assert.rejects(
    pg.query("select public.replace_corpus($1, $2, $3, $4::jsonb)", [
      "pharmacokinetics",
      "m-pk",
      "rev-broken",
      JSON.stringify(pkItemsNoncontent.slice(1)),
    ]),
    /Missing page/,
  );
  const pkRevisionAfterFail = await pg.query("select revision from public.courses where id = 'pharmacokinetics'");
  assert.equal(pkRevisionAfterFail.rows[0].revision, "rev-noncontent", "failed replace_corpus must roll back revision atomically");
  const pkChunksAfterFail = await pg.query("select count(*) as n from public.chunks where course = 'pharmacokinetics'");
  assert.equal(Number(pkChunksAfterFail.rows[0].n), 4, "failed replace_corpus must roll back chunk deletions atomically");

  console.log(
    `Verified migrations 0011, 0014 & 0031 static contracts, ${benchmarkQueries.length} hybrid_search + ${searchCoursePagesCases.length} search_course_pages equivalence cases, ` +
    "invalid course_id rejection, duplicate pages_search removal, partial index & composite GIN EXPLAIN plans, MAIN storage, and incremental replace_corpus/save_embeddings against PGlite.",
  );
} finally {
  await pg.close();
}
