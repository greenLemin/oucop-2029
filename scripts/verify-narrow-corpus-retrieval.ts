import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { PGlite } from "@electric-sql/pglite";
import { btree_gin } from "@electric-sql/pglite/contrib/btree_gin";

const pg = new PGlite({ extensions: { btree_gin } });

await pg.exec(`
  create schema if not exists extensions;
  do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
  end $$;
  create domain extensions.halfvec as double precision[];
  create function extensions.halfvec_distance(a extensions.halfvec, b extensions.halfvec)
  returns double precision language sql immutable strict as $$
    with pairs as (
      select x, y
      from unnest(a::double precision[], b::double precision[]) as t(x, y)
    )
    select case
      when sum(x * x) = 0 or sum(y * y) = 0 then 1.0::double precision
      else (1.0 - sum(x * y) / (sqrt(sum(x * x)) * sqrt(sum(y * y))))::double precision
    end
    from pairs
  $$;
  create operator extensions.<=> (
    leftarg = extensions.halfvec,
    rightarg = extensions.halfvec,
    procedure = extensions.halfvec_distance
  );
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

const adaptForPglite = (sql: string) =>
  sql
    .replace(/\bhalfvec(?:\(\d+\))?/gi, "extensions.halfvec")
    .replace(/set\s+hnsw\.iterative_scan\s*=\s*'[^']*'/gi, "")
    .replace(/create\s+index\s+if\s+not\s+exists\s+chunks_embedding_[\s\S]*?;/gi, "");

const migrationFiles = [
  "supabase/migrations/202612180006_dual_fts_purpose_filter.sql",
  "supabase/migrations/202612180010_narrow_corpus_retrieval.sql",
  "supabase/migrations/202612180011_course_scoped_indexes.sql",
  "supabase/migrations/202612180012_nfkc_fts_normalization.sql",
];
for (const file of migrationFiles) {
  const sql = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
  await pg.exec(adaptForPglite(sql));
}
const migration0014Sql = adaptForPglite(
  await readFile(
    new URL("../supabase/migrations/202612180014_search_rpcs_plpgsql_dispatch.sql", import.meta.url),
    "utf8",
  ),
);
const migration0028Sql = adaptForPglite(
  await readFile(
    new URL("../supabase/migrations/202612180028_bound_workspace_hybrid_page_match.sql", import.meta.url),
    "utf8",
  ),
);
const migration0029Sql = adaptForPglite(
  await readFile(
    new URL("../supabase/migrations/202612180029_search_course_pages_semantic_similarity.sql", import.meta.url),
    "utf8",
  ),
);
const migration0034Sql = adaptForPglite(
  await readFile(
    new URL("../supabase/migrations/202612180034_workspace_hybrid_search_semantic_similarity.sql", import.meta.url),
    "utf8",
  ),
);

// Verify service_role-only execution grants on all 5 new RPCs.
const rpcSignatures = [
  "public.corpus_final_scope_allows(jsonb, text, int)",
  "public.corpus_status(text)",
  "public.corpus_pages_by_keys(text, jsonb)",
  "public.search_course_pages(text, text, extensions.halfvec, text[], int, text[], jsonb, int, boolean, boolean)",
  "public.survey_course_pages(text, text[], text[], int, int, jsonb, boolean)",
  "public.workspace_hybrid_search(text[], text, extensions.halfvec, text[], int, text[], int)",
];
for (const sig of rpcSignatures) {
  const { rows } = await pg.query<{
    svc: boolean;
    anon: boolean;
    auth: boolean;
    pub: boolean;
  }>(
    `select
      has_function_privilege('service_role', $1, 'EXECUTE') as svc,
      has_function_privilege('anon', $1, 'EXECUTE') as anon,
      has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
      has_function_privilege('public', $1, 'EXECUTE') as pub`,
    [sig],
  );
  assert.equal(rows[0]?.svc, true, `${sig} must be executable by service_role`);
  assert.equal(rows[0]?.anon, false, `${sig} must not be executable by anon`);
  assert.equal(rows[0]?.auth, false, `${sig} must not be executable by authenticated`);
  assert.equal(rows[0]?.pub, false, `${sig} must not be executable by public`);
}

// Wire a real-Postgres-backed database() adapter with strict telemetry.
const metrics = {
  r2Reads: 0,
  pageRowsReturned: 0,
  rpcCalls: [] as string[],
  rpcArgs: [] as { name: string; args: Record<string, unknown> }[],
  tableQueries: [] as string[],
};
function resetMetrics() {
  metrics.r2Reads = 0;
  metrics.pageRowsReturned = 0;
  metrics.rpcCalls.length = 0;
  metrics.rpcArgs.length = 0;
  metrics.tableQueries.length = 0;
}

const rpcParamOrder: Record<string, string[]> = {
  corpus_status: ["course_id"],
  corpus_pages_by_keys: ["course_id", "page_keys"],
  search_course_pages: [
    "course_id",
    "keywords",
    "query_vector",
    "doc_ids",
    "limit_count",
    "allowed_purposes",
    "extra_pages",
    "requested_page",
    "include_scoped_fallback",
    "respect_final_scope",
  ],
  survey_course_pages: [
    "course_id",
    "doc_ids",
    "allowed_purposes",
    "per_doc_limit",
    "total_limit",
    "extra_pages",
    "respect_final_scope",
  ],
  workspace_hybrid_search: [
    "course_ids",
    "keywords",
    "query_vector",
    "doc_ids",
    "limit_count",
    "allowed_purposes",
    "requested_page",
  ],
  replace_corpus: ["course_id", "expected_manifest", "new_revision", "items"],
};

async function executeRpc(name: string, args: Record<string, unknown>) {
  metrics.rpcCalls.push(name);
  metrics.rpcArgs.push({ name, args });
  const order = rpcParamOrder[name];
  assert.ok(order, `Unexpected RPC call: ${name}`);
  const present: string[] = [];
  const params: unknown[] = [];
  for (const key of order) {
    if (args[key] === undefined) continue;
    let value = args[key];
    let cast = "";
    if (key === "page_keys" || key === "extra_pages" || key === "items") {
      value = JSON.stringify(value);
      cast = "::jsonb";
    } else if (key === "query_vector" && Array.isArray(value)) {
      value = `{${value.join(",")}}`;
      cast = "::extensions.halfvec";
    }
    params.push(value);
    present.push(`${key} => $${params.length}${cast}`);
  }
  const sql = `select * from public.${name}(${present.join(", ")})`;
  const res = await pg.query(sql, params);
  if (["corpus_pages_by_keys", "search_course_pages", "survey_course_pages", "workspace_hybrid_search"].includes(name)) {
    metrics.pageRowsReturned += res.rows.length;
  }
  return { data: res.rows, error: null };
}

function makeQueryBuilder(table: string) {
  const filters: { col: string; op: "eq" | "in" | "not_in"; value: unknown }[] = [];
  const orders: string[] = [];
  let limitCount: number | null = null;
  let rangeSlice: [number, number] | null = null;
  let headCount = false;
  const builder = {
    select(_columns?: string, options?: { count?: string; head?: boolean }) {
      headCount = Boolean(options?.head && options?.count === "exact");
      return builder;
    },
    eq(col: string, value: unknown) { filters.push({ col, op: "eq", value }); return builder; },
    in(col: string, values: unknown[]) { filters.push({ col, op: "in", value: values }); return builder; },
    not(col: string, op: string, value: string) {
      if (op === "in") {
        const items = value.replace(/^\(|\)$/g, "").split(",").filter(Boolean);
        filters.push({ col, op: "not_in", value: items });
      }
      return builder;
    },
    order(col: string) { orders.push(col); return builder; },
    limit(n: number) { limitCount = n; return builder; },
    range(from: number, to: number) {
      const docFiltered = filters.some((f) => f.col === "document_id");
      if (table !== "pages" || !docFiltered) {
        throw new Error(`Forbidden unfiltered .range() full-table pagination on ${table}`);
      }
      rangeSlice = [from, to];
      return builder;
    },
    abortSignal() { return builder; },
    async maybeSingle() {
      const result = await run();
      return { data: result.data?.[0] ?? null, error: null };
    },
    then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
      return run().then(resolve, reject);
    },
  };
  async function run() {
    metrics.tableQueries.push(table);
    const clauses: string[] = [];
    const params: unknown[] = [];
    for (const f of filters) {
      if (f.op === "eq") {
        params.push(f.value);
        clauses.push(`${f.col} = $${params.length}`);
      } else if (f.op === "in") {
        params.push(f.value);
        clauses.push(`${f.col} = any($${params.length})`);
      } else {
        params.push(f.value);
        clauses.push(`not (${f.col} = any($${params.length}))`);
      }
    }
    const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
    if (headCount) {
      const res = await pg.query<{ count: number }>(`select count(*)::int as count from public.${table}${where}`, params);
      return { data: null, count: res.rows[0]?.count ?? 0, error: null };
    }
    const orderBy = orders.length ? ` order by ${orders.join(", ")}` : "";
    const slice = rangeSlice
      ? ` offset ${rangeSlice[0]} limit ${rangeSlice[1] - rangeSlice[0] + 1}`
      : limitCount !== null ? ` limit ${limitCount}` : "";
    const res = await pg.query(`select * from public.${table}${where}${orderBy}${slice}`, params);
    if (table === "pages") metrics.pageRowsReturned += res.rows.length;
    return { data: res.rows, error: null };
  }
  return builder;
}

const globalRef = globalThis as typeof globalThis & {
  __pgNarrowAdapter: {
    config: Record<string, string | undefined>;
    database: () => { from: (t: string) => unknown; rpc: (n: string, a: Record<string, unknown>) => unknown };
    bucket: () => { get: () => Promise<never>; head: () => Promise<null>; put: () => Promise<void>; delete: () => Promise<void> };
    exams: Map<string, unknown[]>;
  };
};
globalRef.__pgNarrowAdapter = {
  config: {
    FINALS_EMBEDDING_DIMENSIONS: "128",
    OU_LITELLM_BASE_URL: "https://mock-embeddings.local",
  },
  database: () => ({
    from: (table: string) => makeQueryBuilder(table),
    rpc: (name: string, args: Record<string, unknown>) => {
      const builder = {
        abortSignal() { return builder; },
        then(resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) {
          return executeRpc(name, args).then(resolve, reject);
        },
      };
      return builder;
    },
  }),
  bucket: () => ({
    async get() {
      metrics.r2Reads++;
      throw new Error("Hot path must never read R2 corpus snapshots");
    },
    async head() { return null; },
    async put() {},
    async delete() {},
  }),
  exams: new Map(),
};

const bundled = await build({
  stdin: {
    contents: `
      export {
        manifestDigest,
        corpusStatus,
        verifyTeachingQuotes,
        questionTeachingPages,
        fetchDocumentPages,
        lecturePages,
        retrieveEvidence,
        retrieveWorkspaceCourseEvidence,
        retrieveWorkspaceMultiCourseEvidence,
      } from './lib/finals/corpus';
    `,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "pg-narrow-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/db$/ }, (args) =>
          args.importer.includes("/lib/finals/") ? { path: "finals-db", namespace: "fixture" } : undefined,
        );
        builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) =>
          args.importer.includes("/lib/finals/") ? { path: "catalog", namespace: "fixture" } : undefined,
        );
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "admission", namespace: "fixture" }));
        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            export const config = globalThis.__pgNarrowAdapter.config;
            export const bucket = () => globalThis.__pgNarrowAdapter.bucket();
            export const db = () => { throw new Error("Unexpected db() call"); };
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (e) => Boolean(e && e.isFinalsError);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `export const database = () => globalThis.__pgNarrowAdapter.database();`,
          loader: "js",
        }));
        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            export const findDocument = (data, id) => data.documents.find((d) => d.id === id);
            export const loadCourseExam = async (course, version) => globalThis.__pgNarrowAdapter.exams.get(course + ":" + version);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^admission$/, namespace: "fixture" }, () => ({
          contents: `export async function admitProviderCall() { return "call"; } export async function releaseProviderCall() {}`,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(join(tmpdir(), "verify-narrow-pg-"));
try {
  const modPath = join(tempDir, "corpus.mjs");
  await writeFile(modPath, bundled.outputFiles[0].text);
  const corpus = await import(modPath);

  const sha = (seed: string) => createHash("sha256").update(seed).digest("hex");

  type SeedDoc = {
    id: string;
    title: string;
    group: string;
    kind: string;
    pages: { page: number; purpose: string; text: string }[];
  };

  async function seedCourse(courseId: string, docs: SeedDoc[], finalScope?: { teaching: Record<string, boolean | number[]>; excludedObjectiveIds: string[]; topics: string[] }) {
    const data = {
      documents: docs.map((d) => ({
        id: d.id,
        title: d.title,
        file: `${d.id}.pdf`,
        bytes: 100,
        sha256: sha(`${courseId}:${d.id}`),
        pages: d.pages.length,
        group: d.group,
        kind: d.kind,
        relativePath: `${d.id}.pdf`,
      })),
      exams: {},
      objectives: [
        {
          id: "obj-renal",
          topic: "renal",
          title: "Vancomycin renal elimination and Matzke dosing",
          evidencePages: [{ documentId: docs[0].id, page: 1 }],
        },
      ],
      finalScope,
    };
    const manifest = await corpus.manifestDigest(data);
    const revision = sha(`rev:${courseId}:${manifest}`);
    await pg.query(
      `insert into public.courses(id, manifest, revision, final_scope) values ($1, $2, $3, $4::jsonb)`,
      [courseId, manifest, revision, finalScope ? JSON.stringify(finalScope) : null],
    );
    for (const d of data.documents) {
      await pg.query(
        `insert into public.documents(course, id, r2_key, sha256, pages, metadata) values ($1, $2, $3, $4, $5, $6::jsonb)`,
        [courseId, d.id, `${courseId}/${d.id}.pdf`, d.sha256, d.pages, JSON.stringify({ id: d.id, title: d.title, group: d.group, kind: d.kind })],
      );
    }
    const items = docs.flatMap((d) =>
      d.pages.map((p) => ({ documentId: d.id, page: p.page, purpose: p.purpose, text: p.text })),
    );
    await executeRpc("replace_corpus", {
      course_id: courseId,
      expected_manifest: manifest,
      new_revision: revision,
      items,
    });
    return { scope: { course: courseId, data }, manifest, revision };
  }

  // Seed pharmacokinetics with rich edge cases + 40 filler slides.
  const pkFiller = Array.from({ length: 40 }, (_, i) => ({
    page: i + 6,
    purpose: "teaching",
    text: `Pharmacokinetics filler slide ${i + 6} discussing general compartment kinetics.`,
  }));
  const pk = await seedCourse(
    "pharmacokinetics",
    [
      {
        id: "lec-1-renal",
        title: "Lecture 1 Renal Dosing",
        group: "renal",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Vancomycin elimination occurs primarily via renal glomerular filtration with half-life t½ = 6 hours." },
          { page: 2, purpose: "teaching", text: "Matzke method overview: estimates vancomycin clearance from CrCl in renal impairment." },
          { page: 3, purpose: "teaching", text: "Matzke worked example: CrCl 40 mL/min. Calculated | Daily Dose = 750 mg/day; deliver as 750 mg IV q24h." },
          { page: 4, purpose: "teaching", text: "Supplemental trough monitoring note: target AUC/MIC ratio 400 to 600 for MRSA bacteremia." },
          { page: 5, purpose: "noncontent", text: "Title slide cover page only." },
          ...pkFiller,
        ],
      },
      {
        id: "lec-2-excluded",
        title: "Lecture 2 Excluded Topic",
        group: "excluded",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Excluded lecture mentioning vancomycin clearance outside final scope." },
        ],
      },
      {
        id: "scope-guide-1",
        title: "Final Exam Scope Guide",
        group: "renal",
        kind: "scope-guide",
        pages: [
          { page: 1, purpose: "reference", text: "Scope guide: vancomycin Matzke worked example is tested on the final." },
        ],
      },
      {
        id: "practice-v1",
        title: "Practice Exam V1",
        group: "renal",
        kind: "exam",
        pages: [
          { page: 1, purpose: "practice", text: "1. What is the Matzke daily dose for CrCl 40 mL/min?\nA. 500 mg\nB. 750 mg\n\n2. What is the half-life of gentamicin?\nA. 2 hours" },
        ],
      },
      {
        id: "practice-v1-key",
        title: "Practice Exam V1 Answer Key",
        group: "renal",
        kind: "exam-key",
        pages: [
          { page: 1, purpose: "key", text: "1. Answer and rationale:\nCorrect answer: B. 750 mg/day via Matzke method with 1-\nhour infusion.\n\n2. Answer and rationale:\nCorrect answer: A. Gentamicin t1/2 is 2 hours." },
        ],
      },
    ],
    {
      teaching: { "lec-1-renal": true },
      excludedObjectiveIds: [],
      topics: ["renal"],
    },
  );

  // Seed 5 additional courses (total 6 courses) for multi-course workspace chat verification.
  const otherCourses = [];
  for (let i = 2; i <= 6; i++) {
    const courseId = `course-${i}`;
    const pages = Array.from({ length: 20 }, (_, idx) => ({
      page: idx + 1,
      purpose: "teaching",
      text: idx === 0
        ? `Course ${i} pharmacology slide: vancomycin nephrotoxicity risk and therapeutic drug monitoring.`
        : `Course ${i} routine slide ${idx + 1} covering standard curriculum concepts.`,
    }));
    const seeded = await seedCourse(
      courseId,
      [{ id: `${courseId}-doc`, title: `Course ${i} Lecture`, group: "core", kind: "slide", pages }],
      { teaching: { [`${courseId}-doc`]: true }, excludedObjectiveIds: [], topics: ["core"] },
    );
    otherCourses.push(seeded);
  }

  // 1. corpusStatus: SQL aggregates, 0 page rows returned.
  resetMetrics();
  const status = await corpus.corpusStatus("pharmacokinetics");
  assert.ok(status);
  assert.equal(status.documents, 5);
  assert.equal(status.pages, 49);
  assert.equal(status.searchable, 48); // excludes 1 noncontent page
  assert.equal(status.chunks, 48);
  assert.equal(status.embedded, 0);
  assert.equal(status.vectorReady, false);
  assert.equal(metrics.pageRowsReturned, 0, "corpusStatus must return 0 page rows");
  assert.equal(metrics.r2Reads, 0);

  // 2. verifyTeachingQuotes: keyed batch lookup via corpus_pages_by_keys, rejects key/noncontent/out-of-scope.
  resetMetrics();
  const quotes = await corpus.verifyTeachingQuotes(
    pk.scope,
    [
      {
        source: { documentId: "lec-1-renal", page: 1, label: "Lecture 1 · p. 1" },
        quote: "renal glomerular filtration with half-life t1/2 = 6 hours",
      },
      {
        source: { documentId: "practice-v1-key", page: 1, label: "Key · p. 1" },
        quote: "Correct answer: B. 750 mg/day",
      },
      {
        source: { documentId: "lec-2-excluded", page: 1, label: "Excluded · p. 1" },
        quote: "Excluded lecture mentioning vancomycin",
      },
    ],
  );
  assert.deepEqual(quotes, [true, false, false], "verifyTeachingQuotes must verify valid quote and reject exam-key and out-of-finalScope pages");
  assert.equal(metrics.pageRowsReturned, 1, "verifyTeachingQuotes must fetch only 1 row");
  assert.equal(metrics.r2Reads, 0);
  assert.ok(metrics.rpcCalls.includes("corpus_pages_by_keys"));

  // 3. questionTeachingPages: keyed batch lookup via corpus_pages_by_keys.
  resetMetrics();
  const teachingPages = await corpus.questionTeachingPages(
    pk.scope,
    [
      { documentId: "lec-1-renal", page: 1, label: "L1 · p. 1" },
      { documentId: "practice-v1-key", page: 1, label: "Key · p. 1" },
      { documentId: "lec-2-excluded", page: 1, label: "Excluded · p. 1" },
    ],
    "vancomycin glomerular",
  );
  assert.equal(teachingPages.length, 1);
  assert.equal(teachingPages[0].source.documentId, "lec-1-renal");
  assert.equal(metrics.pageRowsReturned, 1, "questionTeachingPages must only fetch eligible keys");
  assert.ok(metrics.rpcCalls.includes("corpus_pages_by_keys"));

  // 4. lecturePages: scoped to teaching docs in objective topics, excludes noncontent/exam/key in SQL, single revision lookup.
  resetMetrics();
  const lectures = await corpus.lecturePages(pk.scope, pk.scope.data.objectives, undefined, new AbortController().signal);
  assert.equal(lectures.revision, pk.revision);
  assert.ok(lectures.pages.length === 44, `expected 44 teaching pages in lec-1-renal, got ${lectures.pages.length}`);
  assert.equal(metrics.pageRowsReturned, 44, "lecturePages must filter out noncontent page in SQL rather than transferring it");
  assert.equal(
    metrics.tableQueries.filter((table) => table === "courses").length,
    1,
    "lecturePages must check currentCorpusRevision once",
  );
  assert.ok(lectures.pages.every((p: { source: { documentId: string } }) => p.source.documentId === "lec-1-renal"));
  assert.equal(metrics.r2Reads, 0);

  // 6. retrieveEvidence: ordinary course Ask, Matzke worked-example ranking, hint exclusion, practiceQuestion, anchor, survey.
  resetMetrics();
  const matzke = await corpus.retrieveEvidence(
    pk.scope,
    "What is the Matzke worked example calculated daily dose schedule?",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(matzke.length > 0);
  assert.equal(matzke[0].source.documentId, "lec-1-renal");
  assert.equal(matzke[0].source.page, 3, "Matzke worked example result slide must rank #1");
  assert.ok(matzke.every((e: { source: { documentId: string } }) => !["practice-v1", "practice-v1-key", "scope-guide-1", "lec-2-excluded"].includes(e.source.documentId)));
  assert.ok(metrics.pageRowsReturned < 10, `expected narrow candidate set, got ${metrics.pageRowsReturned} rows`);
  assert.equal(metrics.r2Reads, 0);

  // practiceQuestion exact boundary extraction (question 1 only, does not leak question 2).
  resetMetrics();
  const exactQ1 = await corpus.retrieveEvidence(
    pk.scope,
    "Explain practice exam V1 question 1 answer",
    undefined,
    { purpose: "tutor", practiceReference: { version: "V1", question: "1", wantsKey: true }, signal: new AbortController().signal },
  );
  assert.equal(exactQ1.length, 2);
  assert.equal(exactQ1[0].source.documentId, "practice-v1-key");
  assert.ok(exactQ1[0].text.includes("750 mg/day"));
  assert.ok(!exactQ1[0].text.includes("Gentamicin"), "practiceQuestion must not leak question 2");
  assert.equal(metrics.pageRowsReturned, 2);

  // Hint mode excludes exam-key.
  resetMetrics();
  const hintQ1 = await corpus.retrieveEvidence(
    pk.scope,
    "Give me a hint for practice exam V1 question 1",
    undefined,
    { purpose: "hint", practiceReference: { version: "V1", question: "1", wantsKey: true }, signal: new AbortController().signal },
  );
  assert.ok(hintQ1.every((e: { source: { documentId: string } }) => e.source.documentId !== "practice-v1-key"), "hint must exclude exam-key");

  // Anchor page included even without lexical overlap.
  resetMetrics();
  const anchored = await corpus.retrieveEvidence(
    pk.scope,
    "Explain trough monitoring AUC",
    undefined,
    {
      purpose: "course-ask",
      anchorSources: [{ documentId: "lec-1-renal", page: 1, label: "L1 · p. 1" }],
      signal: new AbortController().signal,
    },
  );
  assert.equal(anchored[0].source.page, 1, "anchor page must be boosted to #1");

  // Survey mode (empty query) uses survey_course_pages.
  resetMetrics();
  const surveyed = await corpus.retrieveEvidence(
    pk.scope,
    "",
    undefined,
    { purpose: "generation", survey: true, signal: new AbortController().signal },
  );
  assert.ok(surveyed.length > 0);
  assert.ok(metrics.rpcCalls.includes("survey_course_pages"));
  assert.ok(metrics.pageRowsReturned <= 10);

  // 7. retrieveWorkspaceCourseEvidence: single-course, selected single-doc requestedPage, hint exclusion.
  resetMetrics();
  const singlePage = await corpus.retrieveWorkspaceCourseEvidence(
    pk.scope,
    "Summarize slide 3",
    new Set(["lec-1-renal"]),
    undefined,
    new AbortController().signal,
    undefined,
    pk.revision,
  );
  assert.equal(singlePage.length, 1);
  assert.equal(singlePage[0].source.page, 3);
  assert.equal(metrics.pageRowsReturned, 1, "single-doc requestedPage must fetch only 1 row");

  resetMetrics();
  const hintWorkspace = await corpus.retrieveWorkspaceCourseEvidence(
    pk.scope,
    "Give me a hint on Matzke 750 mg without revealing the answer",
    new Set(["practice-v1-key", "lec-1-renal"]),
    undefined,
    new AbortController().signal,
    undefined,
    pk.revision,
  );
  assert.ok(hintWorkspace.every((e: { source: { documentId: string } }) => e.source.documentId !== "practice-v1-key"));

  // 8. retrieveWorkspaceMultiCourseEvidence: 6 courses in 1 RPC, narrow candidate set, zero R2 reads.
  resetMetrics();
  const allScopes = [pk.scope, ...otherCourses.map((c) => c.scope)];
  const multi = await corpus.retrieveWorkspaceMultiCourseEvidence(
    allScopes,
    "vancomycin renal nephrotoxicity",
    undefined,
    new AbortController().signal,
  );
  assert.equal(metrics.rpcCalls.filter((name) => name === "workspace_hybrid_search").length, 1, "6-course search must issue 1 workspace_hybrid_search RPC");
  assert.equal(metrics.r2Reads, 0, "6-course search must issue 0 R2 reads");
  assert.ok(metrics.pageRowsReturned <= 12, `6-course search returned only ${metrics.pageRowsReturned} rows out of 149 total`);
  assert.ok((multi.get("pharmacokinetics") ?? []).length > 0, "pharmacokinetics matched in multi-course search");
  assert.ok((multi.get("course-2") ?? []).length > 0, "course-2 matched in multi-course search");
  assert.ok((multi.get("course-6") ?? []).length > 0, "course-6 matched in multi-course search");
  for (const [, matches] of multi) {
    assert.ok(
      matches.every((m: { source: { documentId: string } }) => !["practice-v1-key", "scope-guide-1", "lec-2-excluded"].includes(m.source.documentId)),
      "multi-course search must enforce purpose and finalScope isolation",
    );
  }

  // 9. Regression: excluded pages inside an allowed document must not starve a
  // page-level finalScope page. Query matches 120 excluded pages more strongly
  // than the single allowed page; SQL must filter final_scope before LIMIT 80/60.
  const starvationPages = Array.from({ length: 121 }, (_, idx) => ({
    page: idx + 1,
    purpose: "teaching",
    text: idx === 0
      ? "Vancomycin renal dosing overview for the target trough."
      : `Vancomycin renal clearance vancomycin renal clearance ${idx} vancomycin renal clearance vancomycin renal clearance vancomycin renal clearance.`,
  }));
  const starvation = await seedCourse(
    "scope-starvation",
    [{
      id: "starvation-doc",
      title: "Starvation Lecture",
      group: "renal",
      kind: "slide",
      pages: starvationPages,
    }],
    {
      teaching: { "starvation-doc": [1] },
      excludedObjectiveIds: [],
      topics: ["renal"],
    },
  );

  resetMetrics();
  const starvedAsk = await corpus.retrieveEvidence(
    starvation.scope,
    "vancomycin renal",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(starvedAsk.length > 0, "page-level finalScope allowed page must not be starved by excluded pages");
  assert.equal(starvedAsk[0].source.documentId, "starvation-doc");
  assert.equal(starvedAsk[0].source.page, 1, "only the finalScope-allowed page may be returned");
  assert.equal(metrics.pageRowsReturned, 1, "SQL must filter excluded finalScope pages before LIMIT");
  assert.equal(metrics.r2Reads, 0);

  resetMetrics();
  const starvedWorkspace = await corpus.retrieveWorkspaceCourseEvidence(
    starvation.scope,
    "vancomycin renal",
    undefined,
    undefined,
    new AbortController().signal,
    undefined,
    starvation.revision,
  );
  assert.ok(starvedWorkspace.length > 0, "workspace search must not lose page-level finalScope matches");
  assert.equal(starvedWorkspace[0].source.page, 1);
  assert.equal(metrics.pageRowsReturned, 1, "workspace SQL must filter excluded finalScope pages before LIMIT");
  assert.equal(metrics.r2Reads, 0);

  // 10. Regression: a dominant excluded course (finalScope-excluded document)
  // and a dominant excluded document kind must not consume the global candidate
  // budget before allowed courses are ranked.
  const dominantText = (label: string, idx: number) =>
    `${label} vancomycin nephrotoxicity vancomycin nephrotoxicity ${idx} ${label} vancomycin nephrotoxicity vancomycin nephrotoxicity.`;
  const dominantScope = await seedCourse(
    "dominant-scope-excluded",
    [{
      id: "dom-scope-doc",
      title: "Dominant Excluded Scope",
      group: "excluded",
      kind: "slide",
      pages: Array.from({ length: 100 }, (_, idx) => ({
        page: idx + 1,
        purpose: "teaching",
        text: dominantText("scopeexcluded", idx + 1),
      })),
    }],
    { teaching: {}, excludedObjectiveIds: [], topics: ["excluded"] },
  );
  const dominantKind = await seedCourse(
    "dominant-kind-excluded",
    [{
      id: "dom-kind-doc",
      title: "Dominant Excluded Kind",
      group: "excluded",
      kind: "exam",
      pages: Array.from({ length: 100 }, (_, idx) => ({
        page: idx + 1,
        purpose: "teaching",
        text: dominantText("kindexcluded", idx + 1),
      })),
    }],
    { teaching: { "dom-kind-doc": true }, excludedObjectiveIds: [], topics: ["excluded"] },
  );

  resetMetrics();
  const multiWithExcluded = await corpus.retrieveWorkspaceMultiCourseEvidence(
    [pk.scope, ...otherCourses.map((c) => c.scope), dominantScope.scope, dominantKind.scope],
    "vancomycin nephrotoxicity",
    undefined,
    new AbortController().signal,
  );
  assert.equal(metrics.rpcCalls.filter((name) => name === "workspace_hybrid_search").length, 1);
  assert.ok((multiWithExcluded.get("pharmacokinetics") ?? []).length > 0,
    "finalScope-excluded and kind-excluded dominant courses must not starve pharmacokinetics");
  assert.ok((multiWithExcluded.get("course-2") ?? []).length > 0,
    "allowed course must still match alongside dominant excluded courses");
  assert.equal((multiWithExcluded.get("dominant-scope-excluded") ?? []).length, 0);
  assert.equal((multiWithExcluded.get("dominant-kind-excluded") ?? []).length, 0);
  assert.equal(metrics.r2Reads, 0);

  // 11. Multi-course SQL receives requested page constraint.
  resetMetrics();
  await corpus.retrieveWorkspaceMultiCourseEvidence(
    [pk.scope, ...otherCourses.map((c) => c.scope)],
    "vancomycin slide 2",
    undefined,
    new AbortController().signal,
  );
  const workspaceArgs = metrics.rpcArgs.find(({ name }) => name === "workspace_hybrid_search")?.args;
  assert.equal(workspaceArgs?.requested_page, 2, "multi-course workspace RPC must receive requested_page");

  // 12. Regression: workspace_hybrid_search and search_course_pages must keep
  // the requested page even when positive ranked hits already fill limit_count.
  const requestedDocPages = Array.from({ length: 12 }, (_, idx) => ({
    page: idx + 1,
    purpose: "teaching",
    text: idx < 11
      ? `Vancomycin renal clearance slide ${idx + 1}: vancomycin renal clearance dosing review.`
      : "Requested page twelve contains unique target material with no keyword overlap.",
  }));
  await seedCourse(
    "requested-page-regression",
    [{
      id: "requested-doc",
      title: "Requested Lecture",
      group: "renal",
      kind: "slide",
      pages: requestedDocPages,
    }],
    { teaching: { "requested-doc": true }, excludedObjectiveIds: [], topics: ["renal"] },
  );

  resetMetrics();
  const requestedWorkspace = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["requested-page-regression"],
    keywords: "vancomycin renal",
    query_vector: null,
    doc_ids: ["requested-doc"],
    limit_count: 5,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 12,
  })).data as { course: string; document_id: string; page: number; score: number }[];
  assert.equal(requestedWorkspace.filter((row) => row.score > 0).length, 5, "fixture must fill workspace ranked limit with positive hits");
  assert.ok(requestedWorkspace.some((row) => row.course === "requested-page-regression" && row.document_id === "requested-doc" && row.page === 12),
    "workspace_hybrid_search must include requested_page after the ranked top limit");
  assert.equal(new Set(requestedWorkspace.map((row) => `${row.course}:${row.document_id}:${row.page}`)).size, requestedWorkspace.length,
    "workspace_hybrid_search must dedupe ranked and requested rows");

  resetMetrics();
  const requestedCourse = (await executeRpc("search_course_pages", {
    course_id: "requested-page-regression",
    keywords: "vancomycin renal",
    query_vector: null,
    doc_ids: ["requested-doc"],
    limit_count: 5,
    allowed_purposes: ["teaching", "reference", "formula"],
    extra_pages: [],
    requested_page: 12,
    include_scoped_fallback: false,
    respect_final_scope: true,
  })).data as { document_id: string; page: number; score: number }[];
  assert.equal(requestedCourse.filter((row) => row.score > 0).length, 5, "fixture must fill course ranked limit with positive hits");
  assert.ok(requestedCourse.some((row) => row.document_id === "requested-doc" && row.page === 12),
    "search_course_pages must include requested_page after the ranked top limit");
  assert.equal(new Set(requestedCourse.map((row) => `${row.document_id}:${row.page}`)).size, requestedCourse.length,
    "search_course_pages must dedupe ranked and requested rows");

  // Requested page still obeys allowed purposes and final scope.
  const excludedPurpose = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["pharmacokinetics"],
    keywords: "vancomycin renal",
    query_vector: null,
    doc_ids: ["lec-1-renal"],
    limit_count: 5,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 5,
  })).data as { page: number }[];
  assert.ok(!excludedPurpose.some((row) => row.page === 5), "requested_page must not bypass noncontent/purpose filters");

  const excludedScope = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["scope-starvation"],
    keywords: "vancomycin renal",
    query_vector: null,
    doc_ids: ["starvation-doc"],
    limit_count: 5,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 2,
  })).data as { page: number }[];
  assert.ok(!excludedScope.some((row) => row.page === 2), "requested_page must not bypass final_scope filters");

  // 13. Migration 0014 (dynamic plpgsql course dispatch) parity, index cleanup,
  // security validation, and idempotency verification.
  // Populate deterministic chunk embeddings so vector-only and hybrid parity
  // queries exercise real cosine rankings.
  await pg.exec(`
    update public.chunks
    set embedding = array[
      case when course = 'pharmacokinetics' and document_id = 'lec-1-renal' and page = 1 then 1.0
           when course = 'pharmacokinetics' and document_id = 'lec-1-renal' and page = 2 then 0.9
           when course = 'pharmacokinetics' and document_id = 'lec-1-renal' and page = 3 then 0.85
           when course = 'course-2' and page = 1 then 0.95
           when course = 'course-6' and page = 1 then 0.8
           when course = 'scope-starvation' and page = 1 then 0.7
           when course = 'scope-starvation' and page > 1 then 0.99
           else 0.1 + ((page % 10) * 0.01) end,
      case when document_id like '%excluded%' or document_id like '%exam%' then 0.95
           else 0.2 + ((page % 7) * 0.05) end,
      case when purpose = 'reference' then 0.8 else 0.3 end,
      0.1
    ]::extensions.halfvec;
  `);

  const qVec = [1.0, 0.2, 0.3, 0.1];
  const normalizeParityRows = (rows: Record<string, unknown>[]) =>
    rows.map((r) => ({
      ...(typeof r.course === "string" ? { course: r.course } : {}),
      document_id: String(r.document_id),
      page: Number(r.page),
      purpose: String(r.purpose),
      score: Number(Number(r.score).toFixed(10)),
    }));

  const parityCases: { label: string; rpc: "search_course_pages" | "workspace_hybrid_search"; args: Record<string, unknown> }[] = [
    {
      label: "search_course_pages keyword-only",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: '"vancomycin" OR "Matzke"',
        query_vector: null,
        doc_ids: null,
        limit_count: 15,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: false,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages vector-only (blank keywords)",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: "   ",
        query_vector: qVec,
        doc_ids: null,
        limit_count: 15,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: false,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages hybrid",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: '"vancomycin" OR "t1/2"',
        query_vector: qVec,
        doc_ids: null,
        limit_count: 15,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: false,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages requested_page + extra_pages",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: '"vancomycin"',
        query_vector: qVec,
        doc_ids: ["lec-1-renal"],
        limit_count: 5,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [{ documentId: "lec-1-renal", page: 10 }],
        requested_page: 12,
        include_scoped_fallback: false,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages include_scoped_fallback",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: "",
        query_vector: null,
        doc_ids: ["lec-1-renal"],
        limit_count: 10,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: true,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages page-level final_scope starvation",
      rpc: "search_course_pages",
      args: {
        course_id: "scope-starvation",
        keywords: '"vancomycin"',
        query_vector: qVec,
        doc_ids: null,
        limit_count: 10,
        allowed_purposes: ["teaching", "reference", "formula"],
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: false,
        respect_final_scope: true,
      },
    },
    {
      label: "search_course_pages respect_final_scope=false + null purposes",
      rpc: "search_course_pages",
      args: {
        course_id: "pharmacokinetics",
        keywords: '"vancomycin"',
        query_vector: qVec,
        doc_ids: null,
        limit_count: 15,
        allowed_purposes: null,
        extra_pages: [],
        requested_page: null,
        include_scoped_fallback: false,
        respect_final_scope: false,
      },
    },
    {
      label: "workspace_hybrid_search keyword-only",
      rpc: "workspace_hybrid_search",
      args: {
        course_ids: ["pharmacokinetics", "course-2", "course-6"],
        keywords: '"vancomycin" OR "nephrotoxicity"',
        query_vector: null,
        doc_ids: null,
        limit_count: 20,
        allowed_purposes: ["teaching", "reference", "formula"],
        requested_page: null,
      },
    },
    {
      label: "workspace_hybrid_search vector-only (blank keywords)",
      rpc: "workspace_hybrid_search",
      args: {
        course_ids: ["pharmacokinetics", "course-2", "course-6", "dominant-scope-excluded", "dominant-kind-excluded"],
        keywords: "   ",
        query_vector: qVec,
        doc_ids: null,
        limit_count: 20,
        allowed_purposes: ["teaching", "reference", "formula"],
        requested_page: null,
      },
    },
    {
      label: "workspace_hybrid_search hybrid + requested_page + page-level scope",
      rpc: "workspace_hybrid_search",
      args: {
        course_ids: ["pharmacokinetics", "course-2", "scope-starvation", "dominant-scope-excluded", "dominant-kind-excluded"],
        keywords: '"vancomycin"',
        query_vector: qVec,
        doc_ids: null,
        limit_count: 10,
        allowed_purposes: ["teaching", "reference", "formula"],
        requested_page: 2,
      },
    },
  ];

  // Capture baseline (0010) outputs before applying 0014.
  const baseline0010 = new Map<string, ReturnType<typeof normalizeParityRows>>();
  for (const tc of parityCases) {
    const res = await executeRpc(tc.rpc, tc.args);
    const normalized = normalizeParityRows(res.data as Record<string, unknown>[]);
    assert.ok(normalized.length > 0, `baseline case "${tc.label}" must return rows`);
    baseline0010.set(tc.label, normalized);
  }

  // Apply 0014 inside an explicit transaction block and a second time for idempotency.
  await pg.exec("begin");
  try {
    await pg.exec(migration0014Sql);
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(migration0014Sql);

  // Confirm pg_indexes dropped redundant pages_search while preserving pages_course_purpose_search_gin and MAIN storage.
  const postPageIndexes = await pg.query<{ indexname: string }>(
    `select indexname from pg_indexes where schemaname = 'public' and tablename = 'pages' order by indexname`,
  );
  const postIndexNames = postPageIndexes.rows.map((r) => r.indexname);
  assert.ok(!postIndexNames.includes("pages_search"), "0014 must drop redundant pages_search index");
  assert.ok(postIndexNames.includes("pages_course_purpose_search_gin"), "0014 must preserve pages_course_purpose_search_gin");

  const storageRes = await pg.query<{ attstorage: string }>(
    `select attstorage from pg_attribute where attrelid = 'public.pages'::regclass and attname = 'search'`,
  );
  assert.equal(storageRes.rows[0]?.attstorage, "m", "pages.search must preserve MAIN ('m') storage");

  // Re-verify service_role-only execution grants after 0014.
  for (const sig of rpcSignatures) {
    const { rows } = await pg.query<{ svc: boolean; anon: boolean; auth: boolean; pub: boolean }>(
      `select
        has_function_privilege('service_role', $1, 'EXECUTE') as svc,
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('public', $1, 'EXECUTE') as pub`,
      [sig],
    );
    assert.equal(rows[0]?.svc, true, `${sig} must remain executable by service_role after 0014`);
    assert.equal(rows[0]?.anon, false, `${sig} must remain revoked from anon after 0014`);
    assert.equal(rows[0]?.auth, false, `${sig} must remain revoked from authenticated after 0014`);
    assert.equal(rows[0]?.pub, false, `${sig} must remain revoked from public after 0014`);
  }

  // Verify exact parity between 0010 and 0014 for all cases.
  for (const tc of parityCases) {
    const res = await executeRpc(tc.rpc, tc.args);
    const actual = normalizeParityRows(res.data as Record<string, unknown>[]);
    assert.deepEqual(
      actual,
      baseline0010.get(tc.label),
      `0014 parity mismatch for "${tc.label}"`,
    );
  }

  // Verify empty/null course_ids returns 0 rows and duplicate course_ids deduplicate cleanly.
  const emptyWs = await executeRpc("workspace_hybrid_search", {
    course_ids: [],
    keywords: '"vancomycin"',
    query_vector: qVec,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching"],
    requested_page: null,
  });
  assert.equal((emptyWs.data as unknown[]).length, 0, "empty course_ids must return 0 rows");

  const dupWs = await executeRpc("workspace_hybrid_search", {
    course_ids: ["pharmacokinetics", "pharmacokinetics"],
    keywords: '"vancomycin"',
    query_vector: qVec,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: null,
  });
  const singleWs = await executeRpc("workspace_hybrid_search", {
    course_ids: ["pharmacokinetics"],
    keywords: '"vancomycin"',
    query_vector: qVec,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: null,
  });
  assert.deepEqual(
    normalizeParityRows(dupWs.data as Record<string, unknown>[]),
    normalizeParityRows(singleWs.data as Record<string, unknown>[]),
    "duplicate course_ids must deduplicate cleanly",
  );

  // Verify SQL-injection and unknown course_id rejection in both RPCs.
  for (const badCourse of [null, "", "nonexistent-course", "pharmacokinetics' OR 1=1 --"]) {
    await assert.rejects(
      pg.query("select * from public.search_course_pages($1, '\"vancomycin\"')", [badCourse]),
      (err: { code?: string; message?: string }) =>
        err.code === "22023" && /Invalid course_id/.test(err.message ?? ""),
      `search_course_pages must reject invalid course_id: ${String(badCourse)}`,
    );
    await assert.rejects(
      pg.query("select * from public.workspace_hybrid_search($1::text[], '\"vancomycin\"')", [
        ["pharmacokinetics", badCourse],
      ]),
      (err: { code?: string; message?: string }) =>
        err.code === "22023" && /Invalid course_id/.test(err.message ?? ""),
      `workspace_hybrid_search must reject invalid course_id in course_ids: ${String(badCourse)}`,
    );
  }

  // Verify empty-channel fallbacks: blank keywords + null vector still returns
  // explicit extra_pages and bounded scoped fallbacks (ported from PR #343).
  const extraOnly = (await executeRpc("search_course_pages", {
    course_id: "pharmacokinetics",
    keywords: "   ",
    query_vector: null,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    extra_pages: [{ documentId: "lec-1-renal", page: 2 }],
    requested_page: null,
    include_scoped_fallback: false,
    respect_final_scope: true,
  })).data as { document_id: string; page: number; score: number }[];
  assert.equal(extraOnly.length, 1);
  assert.equal(extraOnly[0].document_id, "lec-1-renal");
  assert.equal(extraOnly[0].page, 2);
  assert.equal(extraOnly[0].score, 0);

  const fallbackOnly = (await executeRpc("search_course_pages", {
    course_id: "pharmacokinetics",
    keywords: "",
    query_vector: null,
    doc_ids: ["lec-1-renal"],
    limit_count: 5,
    allowed_purposes: ["teaching"],
    extra_pages: [],
    requested_page: null,
    include_scoped_fallback: true,
    respect_final_scope: true,
  })).data as { document_id: string; page: number; score: number }[];
  assert.equal(fallbackOnly.length, 5, "scoped fallback must return bounded pages even when keywords and vector are empty");
  assert.ok(fallbackOnly.every((row) => row.document_id === "lec-1-renal" && row.score === 0));

  // Verify doc_ids filtering narrows workspace_hybrid_search's per-course doc count
  // to a single semantic branch without changing results or requiring semantic_union.
  const singleBranchWs = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["pharmacokinetics", "course-2"],
    keywords: "   ",
    query_vector: qVec,
    doc_ids: ["lec-1-renal"],
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: null,
  })).data as { course: string; document_id: string }[];
  assert.ok(singleBranchWs.length > 0, "single-branch doc_ids-filtered workspace_hybrid_search must return rows");
  assert.ok(
    singleBranchWs.every((row) => row.course === "pharmacokinetics" && row.document_id === "lec-1-renal"),
    "doc_ids filter must restrict workspace_hybrid_search to matching course/document rows",
  );

  // Re-run core corpus.ts application paths against post-0014 RPCs.
  resetMetrics();
  const postMatzke = await corpus.retrieveEvidence(
    pk.scope,
    "What is the Matzke worked example calculated daily dose schedule?",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.equal(postMatzke[0].source.documentId, "lec-1-renal");
  assert.equal(postMatzke[0].source.page, 3);

  resetMetrics();
  const postMulti = await corpus.retrieveWorkspaceMultiCourseEvidence(
    [pk.scope, ...otherCourses.map((c) => c.scope)],
    "vancomycin renal nephrotoxicity",
    undefined,
    new AbortController().signal,
  );
  assert.equal(metrics.rpcCalls.filter((name) => name === "workspace_hybrid_search").length, 1);
  assert.ok((postMulti.get("pharmacokinetics") ?? []).length > 0);
  assert.ok((postMulti.get("course-2") ?? []).length > 0);

  // 14. Migration 0029: expose semantic_similarity from search_course_pages and
  // gate retrieveEvidence on real cosine similarity instead of RRF score * 140.
  await pg.exec("begin");
  try {
    await pg.exec(migration0029Sql);
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(migration0029Sql);

  // Re-verify service_role-only execution grants on search_course_pages after 0029.
  {
    const sig = "public.search_course_pages(text, text, extensions.halfvec, text[], int, text[], jsonb, int, boolean, boolean)";
    const { rows } = await pg.query<{ svc: boolean; anon: boolean; auth: boolean; pub: boolean }>(
      `select
        has_function_privilege('service_role', $1, 'EXECUTE') as svc,
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('public', $1, 'EXECUTE') as pub`,
      [sig],
    );
    assert.equal(rows[0]?.svc, true, `${sig} must remain executable by service_role after 0029`);
    assert.equal(rows[0]?.anon, false, `${sig} must remain revoked from anon after 0029`);
    assert.equal(rows[0]?.auth, false, `${sig} must remain revoked from authenticated after 0029`);
    assert.equal(rows[0]?.pub, false, `${sig} must remain revoked from public after 0029`);
  }

  // Verify 0029 preserves exact RRF score parity and populates semantic_similarity accurately.
  for (const tc of parityCases.filter((item) => item.rpc === "search_course_pages")) {
    const res = await executeRpc(tc.rpc, tc.args);
    const rows = res.data as Record<string, unknown>[];
    assert.deepEqual(
      normalizeParityRows(rows),
      baseline0010.get(tc.label),
      `0029 parity mismatch for "${tc.label}"`,
    );
    if (tc.args.query_vector === null) {
      assert.ok(
        rows.every((row) => row.semantic_similarity === null),
        `lexical-only case "${tc.label}" must return semantic_similarity = null for all rows`,
      );
    } else {
      assert.ok(
        rows.some((row) => typeof row.semantic_similarity === "number" && Number.isFinite(row.semantic_similarity)),
        `semantic/hybrid case "${tc.label}" must return numeric semantic_similarity for semantic matches`,
      );
    }
  }

  // Seed a dedicated 128-dim course to verify lexical-only guards, pure-semantic
  // recall beyond rank 10 (ranks 11-15), and low-similarity rejection.
  const makeUnitVec128 = (cosineSim: number) => {
    const sim = Math.max(-1, Math.min(1, cosineSim));
    const ortho = Math.sqrt(Math.max(0, 1 - sim * sim));
    return [sim, ortho, ...Array(126).fill(0)];
  };
  const queryVec128 = makeUnitVec128(1.0);

  const gatingCourse = await seedCourse(
    "semantic-gating",
    [
      {
        id: "doc-a",
        title: "Lecture A Vasodilation",
        group: "cardio",
        kind: "slide",
        pages: Array.from({ length: 10 }, (_, idx) => ({
          page: idx + 1,
          purpose: "teaching",
          text: `Lecture A slide ${idx + 1}: nitric oxide stimulates guanylyl cyclase and raises intracellular cGMP.`,
        })),
      },
      {
        id: "doc-b",
        title: "Lecture B Smooth Muscle Relaxation",
        group: "cardio",
        kind: "slide",
        pages: Array.from({ length: 5 }, (_, idx) => ({
          page: idx + 1,
          purpose: "teaching",
          text: `Lecture B slide ${idx + 1}: cGMP-dependent protein kinase promotes myosin light-chain dephosphorylation.`,
        })),
      },
      {
        id: "doc-low",
        title: "Lecture C Distant Topic",
        group: "cardio",
        kind: "slide",
        pages: Array.from({ length: 3 }, (_, idx) => ({
          page: idx + 1,
          purpose: "teaching",
          text: `Lecture C slide ${idx + 1}: unrelated dermatology vehicle composition notes.`,
        })),
      },
      {
        id: "doc-lex-guard",
        title: "Lecture D Stemmed Lexical Guard",
        group: "renal",
        kind: "slide",
        pages: [
          {
            page: 1,
            purpose: "teaching",
            text: "Renal tubules eliminating organic acids depend on active transport.",
          },
        ],
      },
    ],
    {
      teaching: { "doc-a": true, "doc-b": true, "doc-low": true, "doc-lex-guard": true },
      excludedObjectiveIds: [],
      topics: ["cardio", "renal"],
    },
  );

  // Assign deterministic 128-dim cosine similarities:
  // - doc-a pages 1..10: 0.85 down to 0.76 (ranks 1..10)
  // - doc-b pages 1..5:  0.70 down to 0.66 (ranks 11..15)
  // - doc-low pages 1..3: 0.25, 0.20, 0.15 (ranks 16..18, below cosine floor ~0.3867)
  // - doc-lex-guard page 1: 0.05
  for (let p = 1; p <= 10; p++) {
    const vec = `{${makeUnitVec128(0.86 - p * 0.01).join(",")}}`;
    await pg.query(
      `update public.chunks set embedding = $1::extensions.halfvec where course = 'semantic-gating' and document_id = 'doc-a' and page = $2`,
      [vec, p],
    );
  }
  for (let p = 1; p <= 5; p++) {
    const vec = `{${makeUnitVec128(0.71 - p * 0.01).join(",")}}`;
    await pg.query(
      `update public.chunks set embedding = $1::extensions.halfvec where course = 'semantic-gating' and document_id = 'doc-b' and page = $2`,
      [vec, p],
    );
  }
  for (let p = 1; p <= 3; p++) {
    const vec = `{${makeUnitVec128(0.30 - p * 0.05).join(",")}}`;
    await pg.query(
      `update public.chunks set embedding = $1::extensions.halfvec where course = 'semantic-gating' and document_id = 'doc-low' and page = $2`,
      [vec, p],
    );
  }
  await pg.query(
    `update public.chunks set embedding = $1::extensions.halfvec where course = 'semantic-gating' and document_id = 'doc-lex-guard' and page = 1`,
    [`{${makeUnitVec128(0.05).join(",")}}`],
  );

  // Capture finals_retrieval logs to assert strategy reporting.
  const retrievalLogs: { course?: string; strategy?: string; count?: number }[] = [];
  const originalConsoleLog = console.log;
  const originalConsoleInfo = console.info;
  const recordRetrievalLog = (...args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as { event?: string; course?: string; strategy?: string; count?: number };
        if (parsed.event === "finals_retrieval") {
          retrievalLogs.push(parsed);
          return;
        }
      } catch {
        // Ignore non-JSON lines.
      }
    }
    if (args[0] === "finals_retrieval" && args[1] && typeof args[1] === "object") {
      retrievalLogs.push(args[1] as { course?: string; strategy?: string; count?: number });
    }
  };
  console.log = (...args: unknown[]) => {
    recordRetrievalLog(...args);
    originalConsoleLog(...args);
  };
  console.info = (...args: unknown[]) => {
    recordRetrievalLog(...args);
    originalConsoleInfo(...args);
  };
  const originalFetch = globalThis.fetch;

  try {
    // 14a. Lexical-only fallback (OU_LITELLM_API_KEY unset -> query_vector = null):
    // - search_course_pages returns semantic_similarity = null for all rows.
    // - retrieveEvidence sets meaning = 0, enforces lexical guard on rank 1, and logs strategy: "lexical".
    delete globalRef.__pgNarrowAdapter.config.OU_LITELLM_API_KEY;
    const lexRpcRows = (await executeRpc("search_course_pages", {
      course_id: "semantic-gating",
      keywords: '"elimination"',
      query_vector: null,
      doc_ids: ["doc-lex-guard"],
      limit_count: 80,
      allowed_purposes: ["teaching", "reference", "formula"],
      extra_pages: [],
      requested_page: null,
      include_scoped_fallback: false,
      respect_final_scope: true,
    })).data as { document_id: string; page: number; score: number; semantic_similarity: number | null }[];
    assert.equal(lexRpcRows.length, 1, "English FTS stem should match 'eliminating' for 'elimination' at rank 1");
    assert.ok(lexRpcRows[0].score > 0.016, "rank 1 RRF score should be ~1/61");
    assert.equal(lexRpcRows[0].semantic_similarity, null, "lexical-only RPC must return semantic_similarity = null");

    retrievalLogs.length = 0;
    const lexGuarded = await corpus.retrieveEvidence(
      gatingCourse.scope,
      "elimination",
      undefined,
      { purpose: "course-ask", documentIds: ["doc-lex-guard"], signal: new AbortController().signal },
    );
    assert.equal(lexGuarded.length, 0, "lexical-only run must keep meaning = 0 and enforce lexical guard on rank 1");
    assert.equal(retrievalLogs.at(-1)?.strategy, "lexical", "lexical-only fallback must log strategy: 'lexical'");

    retrievalLogs.length = 0;
    const lexMatched = await corpus.retrieveEvidence(
      pk.scope,
      "What is the Matzke worked example calculated daily dose schedule?",
      undefined,
      { purpose: "course-ask", signal: new AbortController().signal },
    );
    assert.ok(lexMatched.length > 0);
    assert.equal(retrievalLogs.at(-1)?.strategy, "lexical", "lexical-only hit must log strategy: 'lexical', not 'hybrid'");

    // 14b. Pure-semantic RPC check: 15+ pure-semantic matches with keywords = '', limit = 80.
    const pureSemRpc = (await executeRpc("search_course_pages", {
      course_id: "semantic-gating",
      keywords: "",
      query_vector: queryVec128,
      doc_ids: ["doc-a", "doc-b", "doc-low"],
      limit_count: 80,
      allowed_purposes: ["teaching", "reference", "formula"],
      extra_pages: [],
      requested_page: null,
      include_scoped_fallback: false,
      respect_final_scope: true,
    })).data as { document_id: string; page: number; score: number; semantic_similarity: number | null }[];
    assert.equal(pureSemRpc.length, 18, "pure-semantic RPC must return all 18 matching pages across ranks 1..18");
    assert.equal(pureSemRpc[10].document_id, "doc-b", "rank 11 must be doc-b page 1");
    assert.equal(pureSemRpc[14].document_id, "doc-b", "rank 15 must be doc-b page 5");
    assert.ok(
      Math.abs((pureSemRpc[10].semantic_similarity ?? 0) - 0.70) < 1e-4,
      `rank 11 semantic_similarity should be ~0.70, got ${pureSemRpc[10].semantic_similarity}`,
    );
    assert.ok(
      Math.abs((pureSemRpc[14].semantic_similarity ?? 0) - 0.66) < 1e-4,
      `rank 15 semantic_similarity should be ~0.66, got ${pureSemRpc[14].semantic_similarity}`,
    );

    // Enable mock embeddings for retrieveEvidence semantic & hybrid checks.
    globalRef.__pgNarrowAdapter.config.OU_LITELLM_API_KEY = "test-key";
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ data: [{ index: 0, embedding: queryVec128 }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    // 14c. Pure-semantic paraphrase recall beyond rank 10:
    // doc-a occupies ranks 1..10 (capped at 3 per doc by retrieveEvidence);
    // doc-b occupies ranks 11..15 and must survive semantic gating to fill slots 4..6.
    retrievalLogs.length = 0;
    const paraphraseHits = await corpus.retrieveEvidence(
      gatingCourse.scope,
      "everyday phrasing about widening blood vessels",
      undefined,
      { purpose: "course-ask", signal: new AbortController().signal },
    );
    assert.equal(paraphraseHits.length, 6, "pure-semantic paraphrase query must fill all 6 slots using ranks 1..3 and 11..13");
    assert.equal(
      paraphraseHits.filter((e: { source: { documentId: string } }) => e.source.documentId === "doc-a").length,
      3,
      "perDocument cap keeps top 3 from doc-a",
    );
    assert.equal(
      paraphraseHits.filter((e: { source: { documentId: string } }) => e.source.documentId === "doc-b").length,
      3,
      "relevant pure-semantic candidates at ranks 11..15 (doc-b) must survive gating",
    );
    assert.ok(
      paraphraseHits.every((e: { source: { documentId: string } }) => e.source.documentId !== "doc-low"),
      "low-similarity tail pages must not appear in paraphrase results",
    );
    assert.equal(retrievalLogs.at(-1)?.strategy, "hybrid", "semantic run with non-null semantic_similarity must log strategy: 'hybrid'");

    // 14d. Low-similarity semantic candidates below cosine floor are rejected when lexical hits are absent.
    retrievalLogs.length = 0;
    const lowSimRejected = await corpus.retrieveEvidence(
      gatingCourse.scope,
      "everyday phrasing about widening blood vessels",
      undefined,
      { purpose: "course-ask", documentIds: ["doc-low"], signal: new AbortController().signal },
    );
    assert.equal(lowSimRejected.length, 0, "low-similarity semantic candidates below cosine floor must be rejected without lexical hits");
    assert.equal(retrievalLogs.at(-1)?.strategy, "hybrid", "semantic search that returned non-null similarities logs strategy: 'hybrid'");

    // 14e. Other callers of searchCandidatePages (retrieveWorkspaceCourseEvidence) continue working after 0029.
    const postWorkspace = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      "nitric oxide guanylyl cyclase",
      undefined,
      { alias: "Qwen3 VL Embedding 8B", values: queryVec128 },
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
    );
    assert.ok(postWorkspace.length > 0, "retrieveWorkspaceCourseEvidence must continue working with 0029 search_course_pages");
  } finally {
    console.log = originalConsoleLog;
    console.info = originalConsoleInfo;
    globalThis.fetch = originalFetch;
    delete globalRef.__pgNarrowAdapter.config.OU_LITELLM_API_KEY;
  }

  // Guard practiceQuestion exact-match shortcut against opts.documentIds.
  type ScopedEvidenceItem = { id: string; source: { documentId: string } };
  resetMetrics();
  const lectureScopedPractice = (await corpus.retrieveEvidence(
    pk.scope,
    "Explain Practice Exam V1 Question 1 about Matzke daily dose",
    undefined,
    {
      documentIds: ["lec-1-renal"],
      signal: new AbortController().signal,
    },
  )) as ScopedEvidenceItem[];
  assert.ok(
    lectureScopedPractice.length > 0,
    "scoped retrieveEvidence must still search permitted lecture documents",
  );
  assert.ok(
    lectureScopedPractice.every((item) => item.source.documentId === "lec-1-renal"),
    `retrieveEvidence with opts.documentIds excluding exam/key must not return unscoped practice docs, got ${JSON.stringify(lectureScopedPractice.map((i) => i.source.documentId))}`,
  );

  resetMetrics();
  const bookOnlyPractice = (await corpus.retrieveEvidence(
    pk.scope,
    "Explain the answer to Practice Exam V1 Question 1",
    undefined,
    {
      documentIds: ["practice-v1"],
      signal: new AbortController().signal,
    },
  )) as ScopedEvidenceItem[];
  assert.ok(
    bookOnlyPractice.length > 0,
    "retrieveEvidence with opts.documentIds including practice-v1 must return the exact question",
  );
  assert.ok(
    bookOnlyPractice.every((item) => item.source.documentId === "practice-v1"),
    "retrieveEvidence with opts.documentIds=['practice-v1'] must not leak practice-v1-key",
  );
  assert.equal(bookOnlyPractice[0].id, "S1");

  resetMetrics();
  const keyOnlyPractice = (await corpus.retrieveEvidence(
    pk.scope,
    "Explain the answer to Practice Exam V1 Question 1",
    undefined,
    {
      documentIds: ["practice-v1-key"],
      signal: new AbortController().signal,
    },
  )) as ScopedEvidenceItem[];
  assert.ok(
    keyOnlyPractice.length > 0,
    "retrieveEvidence with opts.documentIds including practice-v1-key must return the exact key",
  );
  assert.ok(
    keyOnlyPractice.every((item) => item.source.documentId === "practice-v1-key"),
    "retrieveEvidence with opts.documentIds=['practice-v1-key'] must filter out practice-v1",
  );
  assert.equal(keyOnlyPractice[0].id, "S1");

  resetMetrics();
  const unscopedPractice = (await corpus.retrieveEvidence(
    pk.scope,
    "Explain the answer to Practice Exam V1 Question 1",
    undefined,
    {
      signal: new AbortController().signal,
    },
  )) as ScopedEvidenceItem[];
  assert.ok(
    unscopedPractice.some((item) => item.source.documentId === "practice-v1-key") &&
      unscopedPractice.some((item) => item.source.documentId === "practice-v1"),
    "retrieveEvidence without opts.documentIds must preserve exact exam and key lookup",
  );

  // 14. Migration 0028: gate workspace_hybrid_search page_match on non-empty
  // doc_ids and bound page_match deterministically to clamped_limit.
  await pg.exec("begin");
  try {
    await pg.exec(migration0028Sql);
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  await pg.exec(migration0028Sql);

  // Re-verify service_role-only execution grants on workspace_hybrid_search after 0028.
  const wsSig = "public.workspace_hybrid_search(text[], text, extensions.halfvec, text[], int, text[], int)";
  {
    const { rows } = await pg.query<{ svc: boolean; anon: boolean; auth: boolean; pub: boolean }>(
      `select
        has_function_privilege('service_role', $1, 'EXECUTE') as svc,
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('public', $1, 'EXECUTE') as pub`,
      [wsSig],
    );
    assert.equal(rows[0]?.svc, true, `${wsSig} must remain executable by service_role after 0028`);
    assert.equal(rows[0]?.anon, false, `${wsSig} must remain revoked from anon after 0028`);
    assert.equal(rows[0]?.auth, false, `${wsSig} must remain revoked from authenticated after 0028`);
    assert.equal(rows[0]?.pub, false, `${wsSig} must remain revoked from public after 0028`);
  }

  // Seed a 50-document course where every document has page 3 without keyword
  // overlap and 15 documents have keyword hits on page 1.
  const boundDocIds = Array.from({ length: 50 }, (_, idx) => `bound-doc-${String(idx + 1).padStart(2, "0")}`);
  const boundTeachingScope = Object.fromEntries(boundDocIds.map((id) => [id, true]));
  await seedCourse(
    "page-match-bound",
    boundDocIds.map((id, idx) => ({
      id,
      title: `Bound Lecture ${idx + 1}`,
      group: "renal",
      kind: "slide",
      pages: [
        {
          page: 1,
          purpose: "teaching",
          text: idx < 15
            ? `Bound lecture ${idx + 1}: vancomycin trough monitoring and renal clearance.`
            : `Bound lecture ${idx + 1}: general antimicrobial stewardship overview.`,
        },
        {
          page: 2,
          purpose: "teaching",
          text: `Bound lecture ${idx + 1}: secondary clinical pharmacy review.`,
        },
        {
          page: 3,
          purpose: "teaching",
          text: `Bound lecture ${idx + 1}: reference slide three with distinct appendix notes.`,
        },
      ],
    })),
    { teaching: boundTeachingScope, excludedObjectiveIds: [], topics: ["renal"] },
  );

  // Unscoped doc_ids = null with requested_page = 3 across 50 docs must return
  // at most limit_count rows and zero score=0 page_match rows.
  const unscopedRequested = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["page-match-bound"],
    keywords: '"vancomycin"',
    query_vector: null,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 3,
  })).data as { course: string; document_id: string; page: number; score: number }[];
  assert.ok(unscopedRequested.length > 0 && unscopedRequested.length <= 10,
    `doc_ids=null with requested_page must return at most 10 rows (got ${unscopedRequested.length})`);
  assert.equal(unscopedRequested.filter((row) => row.score === 0).length, 0,
    "doc_ids=null must not append zero-score page_match rows");

  // Blank keywords + null query_vector + doc_ids = null + requested_page must
  // hit the early return and produce 0 rows.
  const unscopedBlankRequested = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["page-match-bound"],
    keywords: "   ",
    query_vector: null,
    doc_ids: null,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 3,
  })).data as unknown[];
  assert.equal(unscopedBlankRequested.length, 0,
    "blank keywords + null vector + doc_ids=null + requested_page must return 0 rows");

  // Empty doc_ids array must also disable page_match cleanly.
  const emptyDocIdsRequested = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["page-match-bound"],
    keywords: "   ",
    query_vector: null,
    doc_ids: [],
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 3,
  })).data as unknown[];
  assert.equal(emptyDocIdsRequested.length, 0,
    "empty doc_ids array must disable page_match and return 0 rows");

  // Non-null doc_ids larger than limit_count must cap page_match at clamped_limit
  // with deterministic (course, document_id, page) ordering.
  const boundedPageMatchOnly = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["page-match-bound"],
    keywords: "   ",
    query_vector: null,
    doc_ids: boundDocIds,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 3,
  })).data as { course: string; document_id: string; page: number; score: number }[];
  assert.equal(boundedPageMatchOnly.length, 10,
    "page_match with 50 doc_ids and limit_count=10 must cap at 10 rows");
  assert.deepEqual(
    boundedPageMatchOnly.map((row) => row.document_id),
    boundDocIds.slice(0, 10),
    "bounded page_match must order deterministically by course, document_id, page",
  );
  assert.ok(boundedPageMatchOnly.every((row) => row.course === "page-match-bound" && row.page === 3 && row.score === 0));

  const boundedPageMatchWithKeywords = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["page-match-bound"],
    keywords: '"vancomycin"',
    query_vector: null,
    doc_ids: boundDocIds,
    limit_count: 10,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 3,
  })).data as { course: string; document_id: string; page: number; score: number }[];
  const rankedBoundHits = boundedPageMatchWithKeywords.filter((row) => row.score > 0);
  const zeroScoreBoundHits = boundedPageMatchWithKeywords.filter((row) => row.score === 0);
  assert.equal(rankedBoundHits.length, 10, "ranked_top must fill limit_count=10 positive hits");
  assert.equal(zeroScoreBoundHits.length, 10, "page_match must cap zero-score rows at clamped_limit=10");
  assert.deepEqual(
    zeroScoreBoundHits.map((row) => row.document_id),
    boundDocIds.slice(0, 10),
    "zero-score page_match rows alongside ranked hits must preserve deterministic ordering",
  );

  // Scoped single-document calls must still return requested_page alongside ranked hits.
  const scopedSingleDoc = (await executeRpc("workspace_hybrid_search", {
    course_ids: ["requested-page-regression"],
    keywords: "vancomycin renal",
    query_vector: null,
    doc_ids: ["requested-doc"],
    limit_count: 5,
    allowed_purposes: ["teaching", "reference", "formula"],
    requested_page: 12,
  })).data as { course: string; document_id: string; page: number; score: number }[];
  assert.equal(scopedSingleDoc.filter((row) => row.score > 0).length, 5,
    "scoped single-document call must preserve ranked top hits after 0028");
  assert.ok(
    scopedSingleDoc.some((row) => row.course === "requested-page-regression" && row.document_id === "requested-doc" && row.page === 12),
    "scoped single-document call must still include requested_page after 0028",
  );
  assert.equal(
    new Set(scopedSingleDoc.map((row) => `${row.course}:${row.document_id}:${row.page}`)).size,
    scopedSingleDoc.length,
    "scoped single-document call must dedupe ranked and requested rows after 0028",
  );

  // 14. Regression: hyphenated lecture range matching and empty/out-of-scope
  // lectureDocs fallback in retrieveEvidence().
  const lectureRangeCourse = await seedCourse(
    "lecture-range-regression",
    [
      {
        id: "l22-23-eicosanoids",
        title: "Lecture 22-23 - Eicosanoids & Adrenal Steroids Slides",
        group: "eicosanoids",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Eicosanoids include prostaglandins, thromboxanes, and leukotrienes derived from arachidonic acid." },
          { page: 2, purpose: "teaching", text: "Adrenal steroids inhibit phospholipase A2 via annexin-1 induction." },
        ],
      },
      {
        id: "l24-25-prostaglandins",
        title: "Lecture 24-25 - Chemistry of Prostaglandins Slides",
        group: "prostaglandins",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Prostaglandin SAR: C-15 hydroxyl group is essential for biological activity." },
        ],
      },
      {
        id: "l27-28-steroids-study-pack",
        title: "Lecture 27-28 - Adrenal Steroids Study Pack",
        group: "steroids",
        kind: "supplement",
        pages: [
          { page: 1, purpose: "teaching", text: "Steroid study pack summarizing glucocorticoid receptor binding and C-11 beta-hydroxyl activity." },
        ],
      },
      {
        id: "l28-sex-hormones",
        title: "Lecture 28 - Chemistry of Sex Hormones Slides",
        group: "steroids",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Sex hormone chemistry covers estradiol aromatic A-ring and progesterone C-20 ketone." },
        ],
      },
      {
        id: "l17-19-aminoglycosides",
        title: "Lecture 17-19 - Aminoglycosides Handout",
        group: "aminoglycosides",
        kind: "reference",
        pages: [
          { page: 1, purpose: "teaching", text: "Aminoglycosides require peak and trough monitoring using Hartford nomogram extended-interval dosing." },
        ],
      },
      {
        id: "l28-bispecific",
        title: "Lecture 28 - Bispecific Antibodies & T-Cell Engagers",
        group: "antibodies",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Knob-and-hole CH3 mutations promote heavy chain heterodimerization while CrossMab prevents light chain mispairing." },
        ],
      },
      {
        id: "l2-excluded",
        title: "Lecture 2 - Excluded Outside Final Scope",
        group: "excluded",
        kind: "slide",
        pages: [
          { page: 1, purpose: "teaching", text: "Excluded eicosanoids slide outside final scope." },
        ],
      },
    ],
    {
      teaching: {
        "l22-23-eicosanoids": true,
        "l24-25-prostaglandins": true,
        "l27-28-steroids-study-pack": true,
        "l28-sex-hormones": true,
        "l17-19-aminoglycosides": true,
        "l28-bispecific": true,
      },
      excludedObjectiveIds: [],
      topics: ["eicosanoids", "prostaglandins", "steroids", "aminoglycosides", "antibodies"],
    },
  );

  // Range endpoints: Lecture 23, L25, Lecture 28 (both range + single doc), Lecture 18, Lecture 19.
  resetMetrics();
  const lec23 = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    "Explain Lecture 23 eicosanoids arachidonic acid",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(lec23.length > 0 && lec23.every((e: { source: { documentId: string } }) => e.source.documentId === "l22-23-eicosanoids"),
    "Lecture 23 must match Lecture 22-23 document");

  resetMetrics();
  const lec25 = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    "Summarize L25 prostaglandin SAR C-15 hydroxyl",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(lec25.length > 0 && lec25.every((e: { source: { documentId: string } }) => e.source.documentId === "l24-25-prostaglandins"),
    "L25 must match Lecture 24-25 document");

  resetMetrics();
  const lec28 = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    "Compare Lecture 28 glucocorticoid receptor and estradiol aromatic A-ring",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  const lec28DocIds = new Set(lec28.map((e: { source: { documentId: string } }) => e.source.documentId));
  assert.ok(lec28DocIds.has("l27-28-steroids-study-pack") && lec28DocIds.has("l28-sex-hormones"),
    "Lecture 28 must include both Lecture 27-28 study pack and Lecture 28 slides");

  for (const label of ["Lecture 18", "Lecture 19"]) {
    resetMetrics();
    const lecAmg = await corpus.retrieveEvidence(
      lectureRangeCourse.scope,
      `Explain ${label} aminoglycosides Hartford nomogram`,
      undefined,
      { purpose: "course-ask", signal: new AbortController().signal },
    );
    assert.ok(lecAmg.length > 0 && lecAmg.every((e: { source: { documentId: string } }) => e.source.documentId === "l17-19-aminoglycosides"),
      `${label} must match Lecture 17-19 aminoglycosides handout`);
  }

  // Empty lecture filter fallback: nonexistent lecture + page must not wipe out retrieval,
  // must keep requested_page unset and include_scoped_fallback false.
  resetMetrics();
  const missingLectureFallback = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    "Explain Lecture 99 page 2 eicosanoids arachidonic acid",
    undefined,
    { purpose: "teaching", signal: new AbortController().signal },
  );
  assert.ok(missingLectureFallback.length > 0 && missingLectureFallback[0].source.documentId === "l22-23-eicosanoids",
    "Unmatched lecture filter must fall back to unfiltered final-scope retrieval");
  const missingLectureRpc = metrics.rpcArgs.find((call) => call.name === "search_course_pages");
  assert.ok(missingLectureRpc, "Fallback must execute search_course_pages");
  assert.equal(missingLectureRpc.args.requested_page, null, "Fallback must not forward requested_page when lectureDocs is undefined");
  assert.equal(missingLectureRpc.args.include_scoped_fallback, false, "Fallback must keep include_scoped_fallback disabled");

  // Out-of-finalScope lecture filter fallback: Lecture 2 only exists in l2-excluded,
  // so documentAllowedInFinalScope must drop it and fall back cleanly without leaking l2-excluded.
  resetMetrics();
  const excludedLectureFallback = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    "Explain Lecture 2 page 1 eicosanoids arachidonic acid",
    undefined,
    { purpose: "teaching", signal: new AbortController().signal },
  );
  assert.ok(excludedLectureFallback.length > 0 && excludedLectureFallback.every((e: { source: { documentId: string } }) => e.source.documentId !== "l2-excluded"),
    "Out-of-scope lecture match must fall back to final-scope documents without leaking excluded docs");
  assert.equal(excludedLectureFallback[0].source.documentId, "l22-23-eicosanoids");
  const excludedLectureRpc = metrics.rpcArgs.find((call) => call.name === "search_course_pages");
  assert.ok(excludedLectureRpc);
  assert.equal(excludedLectureRpc.args.requested_page, null);
  assert.equal(excludedLectureRpc.args.include_scoped_fallback, false);

  // Biological (L1, L2) question-report query must not trigger an empty lecture filter.
  resetMetrics();
  const bioReportQuery =
    "A protein engineer co-expresses heavy chain genes (H1, H2) and light chain genes (L1, L2) using knob-and-hole CH3 mutations; while light chains L1 and L2 can still mispair, CrossMab prevents light chain mispairing and locks L1 exclusively onto heavy chain H1.";
  const bioEvidence = await corpus.retrieveEvidence(
    lectureRangeCourse.scope,
    bioReportQuery,
    undefined,
    { purpose: "teaching", signal: new AbortController().signal },
  );
  assert.ok(bioEvidence.length > 0 && bioEvidence[0].source.documentId === "l28-bispecific",
    "Biological (L1, L2) query must retrieve bispecific antibody teaching evidence");

  // 15. Migration 0034: workspace_hybrid_search projects semantic_similarity,
  // rankWorkspaceCandidates applies calibrated semantic gating, and scoped
  // fallback only runs for explicit broad selected-source intents.
  await pg.exec("begin");
  try {
    await pg.exec(migration0034Sql);
    await pg.exec("commit");
  } catch (error) {
    await pg.exec("rollback");
    throw error;
  }
  // Idempotent replay check.
  await pg.exec(migration0034Sql);

  // Re-verify service_role-only execution grants on workspace_hybrid_search after 0034.
  {
    const { rows } = await pg.query<{ svc: boolean; anon: boolean; auth: boolean; pub: boolean }>(
      `select
        has_function_privilege('service_role', $1, 'EXECUTE') as svc,
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('public', $1, 'EXECUTE') as pub`,
      [wsSig],
    );
    assert.equal(rows[0]?.svc, true, `${wsSig} must remain executable by service_role after 0034`);
    assert.equal(rows[0]?.anon, false, `${wsSig} must remain revoked from anon after 0034`);
    assert.equal(rows[0]?.auth, false, `${wsSig} must remain revoked from authenticated after 0034`);
    assert.equal(rows[0]?.pub, false, `${wsSig} must remain revoked from public after 0034`);
  }

  // 15a. Direct RPC checks: semantic_similarity projected for semantic hits, null for lexical/page_match.
  {
    const wsSemRows = (await executeRpc("workspace_hybrid_search", {
      course_ids: ["semantic-gating"],
      keywords: "",
      query_vector: queryVec128,
      doc_ids: ["doc-a", "doc-low"],
      limit_count: 40,
      allowed_purposes: ["teaching", "reference", "formula"],
      requested_page: null,
    })).data as { course: string; document_id: string; page: number; score: number; semantic_similarity: number | null }[];
    assert.ok(wsSemRows.length > 0, "workspace_hybrid_search must return semantic rows");
    const docAPage1 = wsSemRows.find((r) => r.document_id === "doc-a" && r.page === 1);
    const docLowPage3 = wsSemRows.find((r) => r.document_id === "doc-low" && r.page === 3);
    assert.ok(docAPage1 && Math.abs((docAPage1.semantic_similarity ?? 0) - 0.85) < 1e-4,
      `doc-a page 1 semantic_similarity should be ~0.85, got ${docAPage1?.semantic_similarity}`);
    assert.ok(docLowPage3 && Math.abs((docLowPage3.semantic_similarity ?? 0) - 0.15) < 1e-4,
      `doc-low page 3 semantic_similarity should be ~0.15, got ${docLowPage3?.semantic_similarity}`);

    const wsLexOnly = (await executeRpc("workspace_hybrid_search", {
      course_ids: ["semantic-gating"],
      keywords: '"nitric"',
      query_vector: null,
      doc_ids: null,
      limit_count: 10,
      allowed_purposes: ["teaching", "reference", "formula"],
      requested_page: null,
    })).data as { semantic_similarity: number | null }[];
    assert.ok(wsLexOnly.length > 0);
    assert.ok(wsLexOnly.every((r) => r.semantic_similarity === null),
      "workspace_hybrid_search lexical-only rows must project semantic_similarity = null");

    const wsPageOnly = (await executeRpc("workspace_hybrid_search", {
      course_ids: ["page-match-bound"],
      keywords: "   ",
      query_vector: null,
      doc_ids: ["bound-doc-01"],
      limit_count: 5,
      allowed_purposes: ["teaching", "reference", "formula"],
      requested_page: 3,
    })).data as { semantic_similarity: number | null }[];
    assert.equal(wsPageOnly.length, 1);
    assert.equal(wsPageOnly[0].semantic_similarity, null,
      "workspace_hybrid_search page_match rows must project semantic_similarity = null");
  }

  // 15b. Orthogonal unanswerable query returns 0 pages in both single-course and multi-course workspace retrieval.
  {
    const orthogonalVec128 = Array.from({ length: 128 }, (_, idx) => (idx === 10 ? 1 : 0));
    const embedding = { alias: "Qwen3 VL Embedding 8B", values: orthogonalVec128 };
    const unanswerableQuery = "What is the boiling point of Martian unicornium?";

    const singleCourseOrtho = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      unanswerableQuery,
      undefined,
      embedding,
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
    );
    assert.equal(singleCourseOrtho.length, 0,
      "retrieveWorkspaceCourseEvidence must return 0 pages on orthogonal unanswerable query");

    const multiCourseOrtho = await corpus.retrieveWorkspaceMultiCourseEvidence(
      [gatingCourse.scope, pk.scope],
      unanswerableQuery,
      embedding,
      new AbortController().signal,
    );
    assert.equal((multiCourseOrtho.get("semantic-gating") ?? []).length, 0,
      "retrieveWorkspaceMultiCourseEvidence must return 0 pages for semantic-gating on orthogonal query");
    assert.equal((multiCourseOrtho.get("pharmacokinetics") ?? []).length, 0,
      "retrieveWorkspaceMultiCourseEvidence must return 0 pages for pharmacokinetics on orthogonal query");

    // High-similarity paraphrase query (no lexical hits) still succeeds in both single and multi-course paths.
    const paraphraseEmbedding = { alias: "Qwen3 VL Embedding 8B", values: queryVec128 };
    const singleCoursePara = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      "everyday phrasing about widening blood vessels",
      undefined,
      paraphraseEmbedding,
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
    );
    assert.ok(singleCoursePara.length > 0,
      "retrieveWorkspaceCourseEvidence must keep high-similarity semantic matches");
    assert.ok(singleCoursePara.every((m: { source: { documentId: string } }) => m.source.documentId !== "doc-low"),
      "retrieveWorkspaceCourseEvidence must reject low-similarity doc-low pages");

    const multiCoursePara = await corpus.retrieveWorkspaceMultiCourseEvidence(
      [gatingCourse.scope, pk.scope],
      "everyday phrasing about widening blood vessels",
      paraphraseEmbedding,
      new AbortController().signal,
    );
    const paraHits = multiCoursePara.get("semantic-gating") ?? [];
    assert.ok(paraHits.length > 0,
      "retrieveWorkspaceMultiCourseEvidence must keep high-similarity semantic matches");
    assert.ok(paraHits.every((m: { source: { documentId: string } }) => m.source.documentId !== "doc-low"),
      "retrieveWorkspaceMultiCourseEvidence must reject low-similarity doc-low pages");
  }

  // 15c. Factual query with selected sources and no embeddings returns 0 pages (no score-0 fallback).
  {
    resetMetrics();
    const factualSelected = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      "What is the boiling point of Martian unicornium?",
      new Set(["doc-a", "doc-b"]),
      undefined,
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
    );
    assert.equal(factualSelected.length, 0,
      "factual query with selected sources and no matches must return 0 pages");
    const searchArgs = metrics.rpcArgs.find(({ name }) => name === "search_course_pages")?.args;
    assert.equal(searchArgs?.include_scoped_fallback, false,
      "factual selected-source query must pass include_scoped_fallback: false");
  }

  // 15d. Broad selected-source turn (allowBroadFallback: true) returns representative pages from each selected doc.
  {
    resetMetrics();
    const broadSelected = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      "Compare these two lectures",
      new Set(["doc-a", "doc-b"]),
      undefined,
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
      { allowBroadFallback: true },
    );
    assert.ok(broadSelected.some((m: { source: { documentId: string } }) => m.source.documentId === "doc-a"),
      "broad selected-source fallback must include representative pages from doc-a");
    assert.ok(broadSelected.some((m: { source: { documentId: string } }) => m.source.documentId === "doc-b"),
      "broad selected-source fallback must include representative pages from doc-b");
    const searchArgs = metrics.rpcArgs.find(({ name }) => name === "search_course_pages")?.args;
    assert.equal(searchArgs?.include_scoped_fallback, true,
      "broad selected-source query must pass include_scoped_fallback: true");
  }

  // 15e. Exact page-number lookup and named practice-question lookup remain preserved without lexical/semantic overlap.
  {
    const exactPage = await corpus.retrieveWorkspaceCourseEvidence(
      gatingCourse.scope,
      "Summarize slide 4",
      new Set(["doc-a"]),
      undefined,
      new AbortController().signal,
      undefined,
      gatingCourse.revision,
    );
    assert.equal(exactPage.length, 1, "single-doc requestedPage lookup must still return exact page without overlap");
    assert.equal(exactPage[0].source.documentId, "doc-a");
    assert.equal(exactPage[0].source.page, 4);

    const namedPractice = await corpus.retrieveWorkspaceCourseEvidence(
      pk.scope,
      "Explain this question",
      undefined,
      undefined,
      new AbortController().signal,
      "Explain the answer to Practice Exam V1 Question 1",
      pk.revision,
    );
    assert.ok(
      namedPractice.some((m: { source: { documentId: string } }) => m.source.documentId === "practice-v1"),
      "named practice-question lookup must still return the exact practice booklet without lexical/semantic overlap",
    );
  }

  console.log(
    `Narrow Postgres corpus retrieval, 0014 plpgsql dispatch, 0028 bounded page_match, 0029/0034 semantic_similarity gating checks passed (${parityCases.length} parity cases, 10 courses, 0 R2 reads, 0 .range() scans, pages_search dropped).`,
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
  await pg.close();
}
