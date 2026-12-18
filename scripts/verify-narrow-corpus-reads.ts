import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";

const migration06 = await readFile(
  new URL("../supabase/migrations/202612180006_dual_fts_purpose_filter.sql", import.meta.url),
  "utf8",
);
const migration10 = await readFile(
  new URL("../supabase/migrations/202612180010_narrow_corpus_reads.sql", import.meta.url),
  "utf8",
);
const corpusSource = await readFile(
  new URL("../lib/finals/corpus.ts", import.meta.url),
  "utf8",
);

// 1. Static guard: hot paths must not contain OFFSET .range() pagination or legacy full-corpus cache.
assert.ok(!corpusSource.includes(".range("), "lib/finals/corpus.ts must not issue OFFSET .range() pagination");
assert.ok(!corpusSource.includes("fetchCorpusFromDatabase"), "fetchCorpusFromDatabase must be removed");
assert.ok(!corpusSource.includes("async function readCorpus"), "readCorpus must be removed");
assert.ok(!corpusSource.includes("async function getIndex"), "getIndex process-local full-corpus cache must be removed");

// 2. Real Postgres integration via PGlite.
const pg = new PGlite();
try {
  // Set up roles, extensions stub (halfvec -> float8[] for PGlite without pgvector),
  // and core catalog tables matching 202612180001_catalog.sql.
  await pg.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema if not exists extensions;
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

  // Apply 202612180006 (stripping pgvector-specific GUC and dimension modifier for PGlite domain compatibility).
  const adaptForPglite = (sql: string) =>
    sql
      .replace(/\bhalfvec(?:\(\d+\))?/gi, "extensions.halfvec")
      .replace(/set\s+hnsw\.iterative_scan\s*=\s*'[^']*'/gi, "");

  await pg.exec(adaptForPglite(migration06));
  // Apply 202612180010 twice to verify idempotency.
  await pg.exec(adaptForPglite(migration10));
  await pg.exec(adaptForPglite(migration10));

  // Verify service_role-only execute permissions on all 4 new RPC functions.
  const signatures = [
    "public.corpus_status(text)",
    "public.corpus_pages_by_keys(text, jsonb)",
    "public.search_course_pages(text, text, extensions.halfvec, text[], integer, text[], jsonb, integer, boolean)",
    "public.survey_course_pages(text, text[], text[], integer, integer, jsonb)",
  ];
  for (const sig of signatures) {
    const priv = await pg.query<{ svc: boolean; anon: boolean; auth: boolean; pub: boolean }>(
      `select
        has_function_privilege('service_role', $1, 'EXECUTE') as svc,
        has_function_privilege('anon', $1, 'EXECUTE') as anon,
        has_function_privilege('authenticated', $1, 'EXECUTE') as auth,
        has_function_privilege('public', $1, 'EXECUTE') as pub`,
      [sig],
    );
    assert.equal(priv.rows[0]?.svc, true, `${sig} must be executable by service_role`);
    assert.equal(priv.rows[0]?.anon, false, `${sig} must not be executable by anon`);
    assert.equal(priv.rows[0]?.auth, false, `${sig} must not be executable by authenticated`);
    assert.equal(priv.rows[0]?.pub, false, `${sig} must not be executable by public`);
  }

  // Seed 6 courses with realistic multi-document page distributions (~900 pages total).
  type DocMeta = {
    id: string;
    title: string;
    file: string;
    bytes: number;
    sha256: string;
    pages: number;
    group: string;
    kind: string;
    relativePath: string;
  };
  const courseIds = [
    "pharmacokinetics",
    "pharmacy-practice-iii",
    "pharmaceutical-biotechnology",
    "principles-of-drug-action-ii",
    "public-health-policy",
    "pharmaceutical-care-i-health-module",
  ] as const;

  const courseDataById = new Map<string, {
    manifest: string;
    revision: string;
    data: {
      documents: DocMeta[];
      pages: { documentId: string; page: number; text: string }[];
      objectives: { id: string; title: string; topic: string; evidencePages?: { documentId: string; page: number }[] }[];
      exams: Record<string, { number: number; sources: { documentId: string; page: number }[] }[]>;
      finalScope?: { teaching: Record<string, boolean | number[]>; excludedObjectiveIds: string[]; topics: unknown[] };
    };
  }>();

  let chunkSeq = 1;
  for (const courseId of courseIds) {
    const docs: DocMeta[] = [
      { id: "lec-1", title: "Lecture 1 Fundamentals", file: "lec-1.pdf", bytes: 1000, sha256: createHash("sha256").update(`${courseId}-lec-1`).digest("hex"), pages: 60, group: "unit-1", kind: "slide", relativePath: "lec-1.pdf" },
      { id: "lec-2", title: "Lecture 2 Advanced Clinical", file: "lec-2.pdf", bytes: 1000, sha256: createHash("sha256").update(`${courseId}-lec-2`).digest("hex"), pages: 60, group: "unit-2", kind: "slide", relativePath: "lec-2.pdf" },
      { id: "practice-v1", title: "Practice Exam V1", file: "v1.pdf", bytes: 1000, sha256: createHash("sha256").update(`${courseId}-v1`).digest("hex"), pages: 15, group: "practice", kind: "exam", relativePath: "v1.pdf" },
      { id: "practice-v1-key", title: "Practice Exam V1 Key", file: "v1-key.pdf", bytes: 1000, sha256: createHash("sha256").update(`${courseId}-v1-key`).digest("hex"), pages: 15, group: "practice", kind: "exam-key", relativePath: "v1-key.pdf" },
    ];
    const identity = [...docs].sort((a, b) => a.id.localeCompare(b.id)).map(({ id, sha256, pages }) => [id, sha256, pages]);
    const manifest = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const revision = createHash("sha256").update(`rev-${courseId}`).digest("hex");

    await pg.query(
      "insert into public.courses(id, manifest, revision) values ($1, $2, $3)",
      [courseId, manifest, revision],
    );
    for (const doc of docs) {
      await pg.query(
        "insert into public.documents(course, id, r2_key, sha256, pages, metadata) values ($1, $2, $3, $4, $5, '{}'::jsonb)",
        [courseId, doc.id, `${courseId}/${doc.id}.pdf`, doc.sha256, doc.pages],
      );
    }

    for (const doc of docs) {
      for (let p = 1; p <= doc.pages; p++) {
        let purpose = doc.kind === "exam" ? "practice" : doc.kind === "exam-key" ? "key" : "teaching";
        let body = `Standard ${courseId} ${doc.id} slide ${p} background material on drug therapy.`;
        if (doc.id === "lec-1" && p === 1) {
          purpose = "noncontent";
          body = "Title slide";
        } else if (doc.id === "lec-1" && p === 2) {
          body = "   ";
        } else if (courseId === "pharmacokinetics" && doc.id === "lec-1" && p === 12) {
          body = "Vancomycin elimination is primarily renal via glomerular filtration with t½ = 6 hours in normal kidneys.";
        } else if (courseId === "pharmacokinetics" && doc.id === "lec-2" && p === 18) {
          body = "Matzke worked example: Calculated daily dose = 1500 mg/day; deliver as 750 mg q12h.";
        } else if (courseId === "pharmacokinetics" && doc.id === "lec-2" && p === 19) {
          body = "Matzke worked example setup: estimate CrCl before dosing.";
        } else if (doc.id === "lec-2" && p === 25) {
          body = `${courseId} anchored clinical guideline: monitor serum trough concentration prior to fourth dose.`;
        } else if (doc.id === "practice-v1" && p === 3) {
          body = "Question 7. What is the primary route of vancomycin elimination?\nA. Hepatic\nB. Renal\nQuestion 8. Next item.";
        } else if (doc.id === "practice-v1-key" && p === 4) {
          body = "Question 7. Correct answer: B. Answer and rationale: Vancomycin is eliminated primarily by glomerular filtration in the kidney.\nQuestion 8. Next key.";
        }
        await pg.query(
          "insert into public.pages(course, document_id, page, purpose, body) values ($1, $2, $3, $4, $5)",
          [courseId, doc.id, p, purpose, body],
        );
        if (purpose !== "noncontent" && body.trim()) {
          const emb = p % 2 === 0 ? "{0.1,0.2}" : null;
          await pg.query(
            "insert into public.chunks(id, course, document_id, page, ordinal, body, embedding) values ($1, $2, $3, $4, 0, $5, $6::extensions.halfvec)",
            [chunkSeq++, courseId, doc.id, p, body, emb],
          );
        }
      }
    }

    courseDataById.set(courseId, {
      manifest,
      revision,
      data: {
        documents: docs,
        pages: [],
        objectives: [
          {
            id: "obj-1",
            title: "Renal elimination of vancomycin",
            topic: "unit-1",
            evidencePages: [{ documentId: "lec-2", page: 25 }],
          },
        ],
        exams: {
          V1: [{ number: 7, sources: [{ documentId: "practice-v1", page: 3 }, { documentId: "practice-v1-key", page: 4 }] }],
        },
        finalScope: {
          teaching: { "lec-1": true, "lec-2": true },
          excludedObjectiveIds: [],
          topics: [],
        },
      },
    });
  }

  // 3. Bundle lib/finals/corpus.ts wired to real PGlite + strict query telemetry/guard.
  type QueryEvent = { kind: "from" | "rpc"; target: string; rowsReturned: number; filters?: string[] };
  const queryLog: QueryEvent[] = [];

  const globalHook = globalThis as typeof globalThis & {
    __pgliteCorpus: {
      query: typeof pg.query;
      log: QueryEvent[];
    };
  };
  globalHook.__pgliteCorpus = {
    query: pg.query.bind(pg),
    log: queryLog,
  };

  const bundled = await build({
    stdin: {
      contents: `export {
        manifestDigest,
        currentCorpusRevisions,
        verifyTeachingQuote,
        questionTeachingPages,
        corpusStatus,
        verifiedPracticeKeySource,
        lecturePages,
        retrieveEvidence,
        retrieveWorkspaceCourseEvidence,
      } from './lib/finals/corpus';`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "pglite-corpus-bridge",
        setup(builder) {
          builder.onResolve({ filter: /^\.\/db$/ }, (args) =>
            args.importer.includes("/lib/finals/") ? { path: "finals-db", namespace: "bridge" } : undefined,
          );
          builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "bridge" }));
          builder.onResolve({ filter: /^\.\/catalog$/ }, () => ({ path: "catalog", namespace: "bridge" }));
          builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "admission", namespace: "bridge" }));
          builder.onLoad({ filter: /^finals-db$/, namespace: "bridge" }, () => ({
            contents: `
              export const config = { FINALS_LIVE_AI: "false" };
              export const bucket = () => null;
              export const db = () => { throw new Error("Unexpected D1 db() call"); };
              export class FinalsError extends Error {
                constructor(message, status = 400) { super(message); this.status = status; this.isFinalsError = true; }
              }
              export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
            `,
            loader: "js",
          }));
          builder.onLoad({ filter: /^catalog$/, namespace: "bridge" }, () => ({
            contents: `
              export const findDocument = (data, id) => data.documents.find((doc) => doc.id === id);
              export const loadCourseExam = async (_course, version, data) => data.exams?.[version];
            `,
            loader: "js",
          }));
          builder.onLoad({ filter: /^admission$/, namespace: "bridge" }, () => ({
            contents: `export async function admitProviderCall() { return "c"; } export async function releaseProviderCall() {}`,
            loader: "js",
          }));
          builder.onLoad({ filter: /^database$/, namespace: "bridge" }, () => ({
            contents: `
              const bridge = () => globalThis.__pgliteCorpus;
              function fromTable(table) {
                const state = { columns: "*", wheres: [], params: [], orders: [] };
                const builder = {
                  select(cols) { state.columns = cols; return builder; },
                  eq(col, val) {
                    state.params.push(val);
                    state.wheres.push(col + " = $" + state.params.length);
                    return builder;
                  },
                  in(col, vals) {
                    state.params.push(vals);
                    state.wheres.push(col + " = any($" + state.params.length + ")");
                    return builder;
                  },
                  order(col) { state.orders.push(col + " asc"); return builder; },
                  range() {
                    throw new Error("REGRESSION: OFFSET .range() pagination called on public." + table);
                  },
                  async maybeSingle() {
                    const res = await exec();
                    return { data: res.data?.[0] ?? null, error: res.error };
                  },
                  then(resolve, reject) {
                    return exec().then(resolve, reject);
                  },
                };
                async function exec() {
                  if (table === "pages" && !state.wheres.some((w) => w.startsWith("document_id"))) {
                    throw new Error("REGRESSION: Unbounded public.pages scan without document_id filter: " + state.wheres.join(" AND "));
                  }
                  const whereSql = state.wheres.length ? " where " + state.wheres.join(" and ") : "";
                  const orderSql = state.orders.length ? " order by " + state.orders.join(", ") : "";
                  const sql = "select " + state.columns + " from public." + table + whereSql + orderSql;
                  const out = await bridge().query(sql, state.params);
                  bridge().log.push({ kind: "from", target: table, rowsReturned: out.rows.length, filters: [...state.wheres] });
                  return { data: out.rows, error: null };
                }
                return builder;
              }
              async function callRpc(name, args = {}) {
                let out;
                if (name === "corpus_status") {
                  out = await bridge().query("select * from public.corpus_status($1)", [args.course_id]);
                } else if (name === "corpus_pages_by_keys") {
                  out = await bridge().query("select * from public.corpus_pages_by_keys($1, $2::jsonb)", [args.course_id, JSON.stringify(args.page_keys ?? [])]);
                } else if (name === "search_course_pages") {
                  out = await bridge().query(
                    "select * from public.search_course_pages($1, $2, $3::extensions.halfvec, $4::text[], $5::int, $6::text[], $7::jsonb, $8::int, $9::boolean)",
                    [
                      args.course_id,
                      args.keywords ?? "",
                      args.query_vector ?? null,
                      args.doc_ids ?? null,
                      args.limit_count ?? 60,
                      args.allowed_purposes ?? ["teaching", "reference", "formula"],
                      JSON.stringify(args.extra_pages ?? []),
                      args.requested_page ?? null,
                      Boolean(args.include_scoped_fallback),
                    ],
                  );
                } else if (name === "survey_course_pages") {
                  out = await bridge().query(
                    "select * from public.survey_course_pages($1, $2::text[], $3::text[], $4::int, $5::int, $6::jsonb)",
                    [
                      args.course_id,
                      args.doc_ids ?? null,
                      args.allowed_purposes ?? ["teaching", "reference", "formula"],
                      args.per_doc_limit ?? 3,
                      args.total_limit ?? 48,
                      JSON.stringify(args.extra_pages ?? []),
                    ],
                  );
                } else {
                  throw new Error("Unexpected RPC call: " + name);
                }
                bridge().log.push({ kind: "rpc", target: name, rowsReturned: out.rows.length });
                return { data: out.rows, error: null };
              }
              export function database() {
                return { from: fromTable, rpc: callRpc };
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const tempDir = await mkdtemp(join(tmpdir(), "verify-narrow-corpus-"));
  try {
    const modPath = join(tempDir, "corpus.mjs");
    await writeFile(modPath, bundled.outputFiles[0].text);
    const corpus = await import(modPath);

    const pk = courseDataById.get("pharmacokinetics")!;
    const pkScope = { course: "pharmacokinetics", data: pk.data };

    // A. verifyTeachingQuote: 1 courses check + 1 exact PK lookup on pages (1 row).
    queryLog.length = 0;
    const quoteOk = await corpus.verifyTeachingQuote(
      pkScope,
      { documentId: "lec-1", page: 12, label: "Lecture 1 · p. 12" },
      "Vancomycin elimination is primarily renal via glomerular filtration with t1/2 = 6 hours",
    );
    assert.equal(quoteOk, true, "verifyTeachingQuote should match valid teaching quote");
    assert.equal(queryLog.filter((e) => e.target === "courses").length, 1, "verifyTeachingQuote reads courses once");
    assert.equal(queryLog.filter((e) => e.target === "pages").length, 1, "verifyTeachingQuote reads 1 exact page");
    assert.equal(queryLog.find((e) => e.target === "pages")?.rowsReturned, 1);

    // B. questionTeachingPages: local filter short-circuit + exact batch key lookup.
    queryLog.length = 0;
    const qPages = await corpus.questionTeachingPages(
      pkScope,
      [
        { documentId: "practice-v1-key", page: 4, label: "Key" },
        { documentId: "lec-1", page: 12, label: "Lecture 1 · p. 12" },
        { documentId: "lec-2", page: 25, label: "Lecture 2 · p. 25" },
      ],
      "vancomycin renal trough",
    );
    assert.equal(qPages.length, 2, "questionTeachingPages returns only teaching pages");
    assert.equal(queryLog.filter((e) => e.target === "courses").length, 1);
    assert.equal(queryLog.filter((e) => e.target === "corpus_pages_by_keys").length, 1);
    assert.equal(queryLog.find((e) => e.target === "corpus_pages_by_keys")?.rowsReturned, 2);

    // Local-only exclusion skips DB completely.
    queryLog.length = 0;
    const excludedQ = await corpus.questionTeachingPages(
      pkScope,
      [{ documentId: "practice-v1-key", page: 4, label: "Key" }],
      "vancomycin",
    );
    assert.deepEqual(excludedQ, []);
    assert.equal(queryLog.length, 0, "all-excluded sources should make 0 DB calls");

    // C. corpusStatus: single corpus_status RPC, 0 page downloads.
    queryLog.length = 0;
    const status = await corpus.corpusStatus("pharmacokinetics");
    assert.ok(status, "corpusStatus should return counts for existing course");
    assert.equal(status.documents, 4);
    assert.equal(status.pages, 150);
    assert.equal(status.searchable, 148, "excludes 1 noncontent and 1 blank page");
    assert.equal(status.chunks, 148);
    assert.equal(status.vectorReady, false);
    assert.equal(queryLog.length, 1);
    assert.equal(queryLog[0]?.target, "corpus_status");

    const missingStatus = await corpus.corpusStatus("nonexistent-course");
    assert.equal(missingStatus, null);

    // D. verifiedPracticeKeySource: narrow document_id + purpose='key' query.
    queryLog.length = 0;
    const keySource = await corpus.verifiedPracticeKeySource(
      pkScope,
      { version: "V1", question: "7", wantsKey: true },
      "Vancomycin is eliminated primarily by glomerular filtration in the kidney.",
    );
    assert.equal(keySource?.documentId, "practice-v1-key");
    assert.equal(keySource?.page, 4);
    assert.equal(queryLog.length, 1);
    assert.equal(queryLog[0]?.target, "pages");
    assert.equal(queryLog[0]?.rowsReturned, 15, "only fetches the 15 pages of practice-v1-key");

    // E. lecturePages: 1 courses read + narrow target document_id query.
    queryLog.length = 0;
    const lectures = await corpus.lecturePages(
      pkScope,
      pk.data.objectives,
      ["lec-1"],
      new AbortController().signal,
    );
    assert.equal(lectures.revision, pk.revision);
    assert.equal(lectures.pages.length, 58, "60 pages minus 1 noncontent and 1 blank");
    assert.equal(queryLog.filter((e) => e.target === "courses").length, 1);
    assert.equal(queryLog.filter((e) => e.target === "pages").length, 1);

    // F. retrieveEvidence: ordinary ask, Matzke worked result, verified/anchor pages, survey, exact practiceQuestion.
    queryLog.length = 0;
    const askResult = await corpus.retrieveEvidence(
      pkScope,
      "How does vancomycin leave through the kidneys?",
      undefined,
      { purpose: "course-ask" },
    );
    assert.ok(askResult.some((e: { source: { documentId: string; page: number } }) => e.source.documentId === "lec-1" && e.source.page === 12));
    assert.equal(queryLog.filter((e) => e.target === "courses").length, 1, "retrieveEvidence reads courses once");
    assert.equal(queryLog.filter((e) => e.target === "search_course_pages").length, 1);

    // Matzke worked example ranking preserved.
    const matzkeResult = await corpus.retrieveEvidence(
      pkScope,
      "For the Matzke worked example, what daily dose and schedule should we deliver?",
      undefined,
      { purpose: "course-ask" },
    );
    assert.equal(matzkeResult[0]?.source.documentId, "lec-2");
    assert.equal(matzkeResult[0]?.source.page, 18, "worked Matzke calculation must rank first");

    // Verified + anchor pages included via extra_pages.
    const anchoredResult = await corpus.retrieveEvidence(
      pkScope,
      "vancomycin elimination",
      "obj-1",
      { purpose: "course-ask", anchorSources: [{ documentId: "lec-2", page: 25, label: "Lecture 2 · p. 25" }] },
    );
    assert.ok(anchoredResult.some((e: { source: { documentId: string; page: number } }) => e.source.documentId === "lec-2" && e.source.page === 25));

    // Survey mode uses bounded survey_course_pages RPC.
    queryLog.length = 0;
    const surveyResult = await corpus.retrieveEvidence(
      pkScope,
      "",
      undefined,
      { purpose: "course-ask", survey: true },
    );
    assert.ok(surveyResult.length > 0 && surveyResult.length <= 6);
    assert.equal(queryLog.filter((e) => e.target === "survey_course_pages").length, 1);
    assert.ok((queryLog.find((e) => e.target === "survey_course_pages")?.rowsReturned ?? 999) <= 48);

    // Exact practiceQuestion lookup queries only exam/key docs.
    queryLog.length = 0;
    const exactPractice = await corpus.retrieveEvidence(
      pkScope,
      "Explain V1 Q7 answer key",
      undefined,
      { purpose: "materials", practiceReference: { version: "V1", question: "7", wantsKey: true } },
    );
    assert.ok(exactPractice.some((e: { source: { documentId: string; page: number } }) => e.source.documentId === "practice-v1-key" && e.source.page === 4));
    assert.equal(queryLog.filter((e) => e.target === "pages").length, 1);
    assert.equal(queryLog.find((e) => e.target === "pages")?.rowsReturned, 30, "only practice-v1 + practice-v1-key (30 rows)");

    // G. retrieveWorkspaceCourseEvidence across all 6 courses with batched revisions.
    queryLog.length = 0;
    const manifests = await Promise.all(
      courseIds.map(async (id) => ({ course: id, manifest: await corpus.manifestDigest(courseDataById.get(id)!.data) })),
    );
    const revisions = await corpus.currentCorpusRevisions(manifests);
    assert.equal(revisions.size, 6);
    const workspaceResults = await Promise.all(
      courseIds.map((id) =>
        corpus.retrieveWorkspaceCourseEvidence(
          { course: id, data: courseDataById.get(id)!.data },
          "serum trough concentration",
          undefined,
          undefined,
          new AbortController().signal,
          undefined,
          revisions.get(id) ?? null,
        ),
      ),
    );
    assert.ok(workspaceResults.every((hits) => hits.length > 0), "all 6 courses should return matching passages");
    assert.equal(queryLog.filter((e) => e.target === "courses").length, 1, "6-course workspace reads courses once total");
    assert.equal(queryLog.filter((e) => e.target === "search_course_pages").length, 6);
    const totalWorkspaceRows = queryLog
      .filter((e) => e.target === "search_course_pages")
      .reduce((sum, e) => sum + e.rowsReturned, 0);
    assert.ok(totalWorkspaceRows < 90, `6-course workspace fetched only ${totalWorkspaceRows} candidate rows vs 900 total`);

    // 4. Before-and-after benchmark on PGlite (legacy 500-row OFFSET download vs narrow reads).
    async function legacyFullCourseDownload(courseId: string) {
      const docsRes = await pg.query<{ pages: number }>("select pages from public.documents where course = $1", [courseId]);
      const total = docsRes.rows.reduce((s, r) => s + r.pages, 0);
      let rows = 0;
      for (let offset = 0; offset < total; offset += 500) {
        const res = await pg.query(
          "select document_id, page, purpose, body from public.pages where course = $1 order by document_id asc, page asc limit 500 offset $2",
          [courseId, offset],
        );
        rows += res.rows.length;
      }
      return rows;
    }

    const bench = async (name: string, legacyFn: () => Promise<number>, narrowFn: () => Promise<number>) => {
      const t0 = performance.now();
      const legacyRows = await legacyFn();
      const legacyMs = performance.now() - t0;
      const t1 = performance.now();
      const narrowRows = await narrowFn();
      const narrowMs = performance.now() - t1;
      const reductionPct = legacyRows > 0 ? ((legacyRows - narrowRows) / legacyRows) * 100 : 0;
      console.log(
        `  ${name}: legacy=${legacyRows} rows (${legacyMs.toFixed(2)}ms) -> narrow=${narrowRows} rows (${narrowMs.toFixed(2)}ms) [${reductionPct.toFixed(1)}% fewer rows]`,
      );
      assert.ok(reductionPct >= 90, `${name}: expected >=90% reduction in public.pages rows fetched, got ${reductionPct.toFixed(1)}%`);
    };

    console.log("Before-and-after PGlite benchmarks (900 live rows across 6 courses):");
    await bench(
      "verifyTeachingQuote",
      () => legacyFullCourseDownload("pharmacokinetics"),
      async () => {
        queryLog.length = 0;
        await corpus.verifyTeachingQuote(
          pkScope,
          { documentId: "lec-1", page: 12, label: "Lecture 1 · p. 12" },
          "Vancomycin elimination is primarily renal",
        );
        return queryLog.filter((e) => e.target === "pages").reduce((s, e) => s + e.rowsReturned, 0);
      },
    );
    await bench(
      "corpusStatus",
      () => legacyFullCourseDownload("pharmacokinetics"),
      async () => {
        queryLog.length = 0;
        await corpus.corpusStatus("pharmacokinetics");
        return queryLog.filter((e) => e.target === "pages").reduce((s, e) => s + e.rowsReturned, 0);
      },
    );
    await bench(
      "single-course Ask",
      () => legacyFullCourseDownload("pharmacokinetics"),
      async () => {
        queryLog.length = 0;
        await corpus.retrieveEvidence(pkScope, "vancomycin renal glomerular filtration", undefined, { purpose: "course-ask" });
        return queryLog.filter((e) => e.target === "search_course_pages").reduce((s, e) => s + e.rowsReturned, 0);
      },
    );
    await bench(
      "6-course workspace retrieval",
      async () => {
        let total = 0;
        for (const id of courseIds) total += await legacyFullCourseDownload(id);
        return total;
      },
      async () => {
        queryLog.length = 0;
        const revs = await corpus.currentCorpusRevisions(manifests);
        await Promise.all(
          courseIds.map((id) =>
            corpus.retrieveWorkspaceCourseEvidence(
              { course: id, data: courseDataById.get(id)!.data },
              "serum trough concentration",
              undefined,
              undefined,
              new AbortController().signal,
              undefined,
              revs.get(id) ?? null,
            ),
          ),
        );
        return queryLog.filter((e) => e.target === "search_course_pages").reduce((s, e) => s + e.rowsReturned, 0);
      },
    );

    console.log("Narrow corpus read, PGlite SQL RPC, permission, and benchmark checks passed.");
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
} finally {
  await pg.close();
}
