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
    select 0.1::double precision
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
    .replace(/create index if not exists chunks_embedding_[\s\S]*?;/gi, "");

const migrationFiles = [
  "supabase/migrations/202612180006_dual_fts_purpose_filter.sql",
  "supabase/migrations/202612180010_narrow_corpus_retrieval.sql",
  "supabase/migrations/202612180011_course_scoped_indexes.sql",
  "supabase/migrations/202612180012_nfkc_fts_normalization.sql",
  "supabase/migrations/202612180014_search_course_pages_plpgsql.sql",
  // Run 0014 a second time to verify idempotency.
  "supabase/migrations/202612180014_search_course_pages_plpgsql.sql",
];
for (const file of migrationFiles) {
  const sql = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
  await pg.exec(adaptForPglite(sql));
}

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
      value = `[${value.join(",")}]`;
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
  const filters: { col: string; op: "eq" | "in"; value: unknown }[] = [];
  const orders: string[] = [];
  let limitCount: number | null = null;
  let rangeSlice: [number, number] | null = null;
  const builder = {
    select() { return builder; },
    eq(col: string, value: unknown) { filters.push({ col, op: "eq", value }); return builder; },
    in(col: string, values: unknown[]) { filters.push({ col, op: "in", value: values }); return builder; },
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
    async maybeSingle() {
      const result = await run();
      return { data: result.data[0] ?? null, error: null };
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
      } else {
        params.push(f.value);
        clauses.push(`${f.col} = any($${params.length})`);
      }
    }
    const where = clauses.length ? ` where ${clauses.join(" and ")}` : "";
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
    database: () => { from: (t: string) => unknown; rpc: (n: string, a: Record<string, unknown>) => Promise<unknown> };
    bucket: () => { get: () => Promise<never>; head: () => Promise<null>; put: () => Promise<void>; delete: () => Promise<void> };
    exams: Map<string, unknown[]>;
  };
};
globalRef.__pgNarrowAdapter = {
  database: () => ({
    from: (table: string) => makeQueryBuilder(table),
    rpc: (name: string, args: Record<string, unknown>) => executeRpc(name, args),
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
        verifyTeachingQuote,
        questionTeachingPages,
        verifiedPracticeKeySource,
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
            export const config = {};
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

  // 2. verifyTeachingQuote: 1-row PK lookup, rejects key/noncontent/out-of-scope.
  resetMetrics();
  const quoteOk = await corpus.verifyTeachingQuote(
    pk.scope,
    { documentId: "lec-1-renal", page: 1, label: "Lecture 1 · p. 1" },
    "renal glomerular filtration with half-life t1/2 = 6 hours",
  );
  assert.equal(quoteOk, true);
  assert.equal(metrics.pageRowsReturned, 1, "verifyTeachingQuote must fetch only 1 row");
  assert.equal(metrics.r2Reads, 0);

  const quoteKey = await corpus.verifyTeachingQuote(
    pk.scope,
    { documentId: "practice-v1-key", page: 1, label: "Key · p. 1" },
    "Correct answer: B. 750 mg/day",
  );
  assert.equal(quoteKey, false, "verifyTeachingQuote must reject exam-key");

  const quoteExcluded = await corpus.verifyTeachingQuote(
    pk.scope,
    { documentId: "lec-2-excluded", page: 1, label: "Excluded · p. 1" },
    "Excluded lecture mentioning vancomycin",
  );
  assert.equal(quoteExcluded, false, "verifyTeachingQuote must reject out-of-finalScope page");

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

  // 4. verifiedPracticeKeySource: keyed exam-key document query.
  resetMetrics();
  const verifiedKey = await corpus.verifiedPracticeKeySource(
    pk.scope,
    { version: "V1", question: "1", wantsKey: true },
    "750 mg/day via Matzke method with 1-hour infusion",
  );
  assert.deepEqual(verifiedKey, {
    documentId: "practice-v1-key",
    page: 1,
    label: "Practice Exam V1 Answer Key · p. 1",
  });
  assert.equal(metrics.pageRowsReturned, 1, "verifiedPracticeKeySource must fetch only the key document pages");

  // 5. lecturePages: scoped to teaching docs in objective topics, excludes noncontent/exam/key.
  resetMetrics();
  const lectures = await corpus.lecturePages(pk.scope, pk.scope.data.objectives, undefined, new AbortController().signal);
  assert.equal(lectures.revision, pk.revision);
  assert.ok(lectures.pages.length === 44, `expected 44 teaching pages in lec-1-renal, got ${lectures.pages.length}`);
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

  // 13. Migration 0014 invariants: pages_search dropped, pages_course_purpose_search_gin
  // and MAIN storage retained, invalid course_id rejected, and empty-channel fallbacks work.
  const pageIndexes = await pg.query<{ indexname: string }>(
    `select indexname from pg_indexes where schemaname = 'public' and tablename = 'pages' order by indexname`,
  );
  const pageIndexNames = pageIndexes.rows.map((r) => r.indexname);
  assert.ok(pageIndexNames.includes("pages_course_purpose_search_gin"), "pages_course_purpose_search_gin must exist after migration 0014");
  assert.ok(!pageIndexNames.includes("pages_search"), "duplicate public.pages_search GIN index must be dropped by migration 0014");

  const searchStorage = await pg.query<{ attstorage: string }>(
    `select attstorage from pg_attribute where attrelid = 'public.pages'::regclass and attname = 'search'`,
  );
  assert.equal(searchStorage.rows[0]?.attstorage, "m", "public.pages.search storage must remain MAIN ('m')");

  for (const badCourse of [null, "", "nonexistent-course", "pharmacokinetics' OR 1=1 --", "pharmacokinetics'; drop table public.courses; --"]) {
    await assert.rejects(
      pg.query("select * from public.search_course_pages($1, 'vancomycin')", [badCourse]),
      (err: { code?: string; message?: string }) => err.code === "22023" && /Invalid course_id/.test(err.message ?? ""),
      `search_course_pages must reject invalid course_id: ${String(badCourse)}`,
    );
  }

  // Blank keywords + null vector still returns explicit extra_pages and scoped fallbacks.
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

  console.log(
    `Narrow Postgres corpus retrieval checks passed (8 courses, 1 multi-course RPC returning ${metrics.pageRowsReturned} rows, 0 R2 reads, 0 .range() scans).`,
  );
} finally {
  await rm(tempDir, { recursive: true, force: true });
  await pg.close();
}
