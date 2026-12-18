import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";

type PageRow = {
  documentId: string;
  page: number;
  purpose: "teaching" | "reference" | "formula" | "practice" | "key" | "noncontent";
  text: string;
};

type FixtureDoc = {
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

type FixtureData = {
  documents: FixtureDoc[];
  pages: { documentId: string; page: number; text: string }[];
  objectives: unknown[];
  exams: Record<string, unknown[]>;
  finalScope?: {
    teaching: Record<string, boolean | number[]>;
    excludedObjectiveIds: string[];
    topics: unknown[];
  };
};

type QueryLogEntry = {
  kind: "rpc" | "table" | "r2";
  target: string;
  rows: number;
  ranged?: boolean;
  args?: Record<string, unknown>;
};

type Fixture = {
  config: Record<string, string | undefined>;
  courses: Map<string, { id: string; manifest: string; revision: string }>;
  documents: Map<string, { id: string; sha256: string; pages: number }[]>;
  pages: Map<string, PageRow[]>;
  snapshots: Map<string, unknown>;
  log: QueryLogEntry[];
  missingWorkspaceRpc: boolean;
};

const fixture: Fixture = {
  config: {},
  courses: new Map(),
  documents: new Map(),
  pages: new Map(),
  snapshots: new Map(),
  log: [],
  missingWorkspaceRpc: false,
};

const globalHolder = globalThis as typeof globalThis & { __wsPgFixture: Fixture };
globalHolder.__wsPgFixture = fixture;

const bundled = await build({
  stdin: {
    contents: `
      export {
        manifestDigest,
        retrieveEvidence,
        retrieveWorkspaceCourseEvidence,
        retrieveWorkspaceMultiCourseEvidence,
        currentCorpusRevisions,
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
      name: "workspace-pg-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^\.\/db$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "finals-db", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "fixture" }));
        builder.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "catalog", namespace: "fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "admission", namespace: "fixture" }));
        builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
          contents: `
            const f = () => globalThis.__wsPgFixture;
            export const config = new Proxy({}, { get: (_, key) => f().config[String(key)] });
            export const bucket = () => ({
              async get(key) {
                const value = f().snapshots.get(key) ?? null;
                f().log.push({ kind: "r2", target: key, rows: value ? 1 : 0 });
                return value;
              },
              async head(key) {
                return f().snapshots.get(key) ?? null;
              },
              async put() {},
              async delete() {},
            });
            export const db = () => { throw new Error("Unexpected db() call"); };
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^database$/, namespace: "fixture" }, () => ({
          contents: `
            const f = () => globalThis.__wsPgFixture;
            function parseKeywords(keywords) {
              return String(keywords || "")
                .toLowerCase()
                .split(/\\s+or\\s+/i)
                .map((part) => part.replace(/^"+|"+$/g, "").trim())
                .filter(Boolean);
            }
            function query(table) {
              const spec = { table, equals: [], ins: [], range: null, limitCount: null };
              const builder = {
                select() { return builder; },
                eq(column, value) { spec.equals.push([column, value]); return builder; },
                in(column, values) { spec.ins.push([column, values]); return builder; },
                order() { return builder; },
                limit(n) { spec.limitCount = n; return builder; },
                range(from, to) { spec.range = [from, to]; return builder; },
                async maybeSingle() {
                  const result = resolve();
                  return { data: result.data?.[0] ?? null, error: null };
                },
                then(resolvePromise, rejectPromise) {
                  return Promise.resolve(resolve()).then(resolvePromise, rejectPromise);
                },
              };
              function resolve() {
                const current = f();
                if (spec.table === "courses") {
                  let rows = [...current.courses.values()];
                  for (const [col, vals] of spec.ins) if (col === "id") rows = rows.filter((r) => vals.includes(r.id));
                  for (const [col, val] of spec.equals) if (col === "id") rows = rows.filter((r) => r.id === val);
                  const out = rows.map(({ id, manifest, revision }) => ({ id, manifest, revision }));
                  current.log.push({ kind: "table", target: "courses", rows: out.length });
                  return { data: out, error: null };
                }
                if (spec.table === "documents") {
                  const course = spec.equals.find(([c]) => c === "course")?.[1];
                  const out = current.documents.get(String(course)) ?? [];
                  current.log.push({ kind: "table", target: "documents", rows: out.length });
                  return { data: out, error: null };
                }
                if (spec.table === "pages") {
                  const course = spec.equals.find(([c]) => c === "course")?.[1];
                  let rows = current.pages.get(String(course)) ?? [];
                  for (const [col, val] of spec.equals) {
                    if (col === "document_id") rows = rows.filter((r) => r.documentId === val);
                    if (col === "page") rows = rows.filter((r) => r.page === val);
                    if (col === "purpose") rows = rows.filter((r) => r.purpose === val);
                  }
                  for (const [col, vals] of spec.ins) {
                    if (col === "document_id") rows = rows.filter((r) => vals.includes(r.documentId));
                    if (col === "page") rows = rows.filter((r) => vals.includes(r.page));
                    if (col === "purpose") rows = rows.filter((r) => vals.includes(r.purpose));
                  }
                  if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
                  if (spec.limitCount !== null) rows = rows.slice(0, spec.limitCount);
                  current.log.push({
                    kind: "table",
                    target: "pages",
                    rows: rows.length,
                    ranged: Boolean(spec.range),
                  });
                  return { data: rows, error: null };
                }
                return { data: [], error: null };
              }
              return builder;
            }
            export function database() {
              return {
                from(table) { return query(table); },
                async rpc(name, args) {
                  const current = f();
                  if (name === "workspace_hybrid_search") {
                    if (current.missingWorkspaceRpc) {
                      current.log.push({ kind: "rpc", target: name, rows: 0, args });
                      return { data: null, error: { code: "PGRST202", message: "Could not find the function public.workspace_hybrid_search" } };
                    }
                    const courseIds = args.course_ids ?? [];
                    const docIds = args.doc_ids ?? null;
                    const purposes = args.allowed_purposes ?? ["teaching", "reference", "formula"];
                    const terms = parseKeywords(args.keywords);
                    const limitCount = Math.max(1, Math.min(Number(args.limit_count ?? 40), 100));
                    const matches = [];
                    for (const courseId of courseIds) {
                      for (const page of current.pages.get(courseId) ?? []) {
                        if (docIds && !docIds.includes(page.documentId)) continue;
                        if (purposes && !purposes.includes(page.purpose)) continue;
                        if (!page.text.trim()) continue;
                        const lower = page.text.toLowerCase();
                        const hitCount = terms.filter((t) => lower.includes(t)).length;
                        if (!hitCount && !args.query_vector) continue;
                        matches.push({
                          course: courseId,
                          document_id: page.documentId,
                          page: page.page,
                          purpose: page.purpose,
                          body: page.text,
                          score: (hitCount + (args.query_vector ? 1 : 0)) / 61,
                        });
                      }
                    }
                    matches.sort((a, b) => b.score - a.score || a.course.localeCompare(b.course) || a.page - b.page);
                    const out = matches.slice(0, limitCount);
                    current.log.push({ kind: "rpc", target: name, rows: out.length, args });
                    return { data: out, error: null };
                  }
                  if (name === "hybrid_search") {
                    const courseId = String(args.course_id ?? "");
                    const docIds = args.doc_ids ?? null;
                    const purposes = args.allowed_purposes ?? ["teaching", "reference", "formula"];
                    const terms = parseKeywords(args.keywords);
                    const limitCount = Math.max(1, Math.min(Number(args.limit_count ?? 30), 100));
                    const matches = [];
                    for (const page of current.pages.get(courseId) ?? []) {
                      if (docIds && !docIds.includes(page.documentId)) continue;
                      if (purposes && !purposes.includes(page.purpose)) continue;
                      const lower = page.text.toLowerCase();
                      const hitCount = terms.filter((t) => lower.includes(t)).length;
                      if (!hitCount && !args.query_vector) continue;
                      matches.push({
                        document_id: page.documentId,
                        page: page.page,
                        score: (hitCount + (args.query_vector ? 1 : 0)) / 61,
                      });
                    }
                    matches.sort((a, b) => b.score - a.score || a.page - b.page);
                    const out = matches.slice(0, limitCount);
                    current.log.push({ kind: "rpc", target: name, rows: out.length, args });
                    return { data: out, error: null };
                  }
                  return { data: null, error: null };
                },
              };
            }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^catalog$/, namespace: "fixture" }, () => ({
          contents: `
            export const findDocument = (data, id) => data.documents.find((document) => document.id === id);
            export const loadCourseExam = async (_course, version, data) => data.exams?.[version];
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^admission$/, namespace: "fixture" }, () => ({
          contents: `export async function admitProviderCall() { return "fixture-call"; } export async function releaseProviderCall() {}`,
          loader: "js",
        }));
      },
    },
  ],
});

const directory = await mkdtemp(join(tmpdir(), "verify-ws-pg-"));
try {
  const modulePath = join(directory, "corpus.mjs");
  await writeFile(modulePath, bundled.outputFiles[0].text);
  const mod = (await import(modulePath)) as {
    manifestDigest(data: unknown): Promise<string>;
    retrieveEvidence(
      scope: { course: string; data: FixtureData },
      query: string,
      topic?: string,
      opts?: { purpose?: "course-ask"; signal?: AbortSignal },
    ): Promise<{ text: string; source: { documentId: string; page: number; label: string } }[]>;
    retrieveWorkspaceCourseEvidence(
      scope: { course: string; data: FixtureData },
      query: string,
      selected: ReadonlySet<string> | undefined,
      embedding: undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
      knownRevision?: string | null,
    ): Promise<{ text: string; score: number; source: { documentId: string; page: number; label: string } }[]>;
    retrieveWorkspaceMultiCourseEvidence(
      scopes: readonly { course: string; data: FixtureData }[],
      query: string,
      embedding: undefined,
      signal: AbortSignal,
      tutorPrompt?: string,
    ): Promise<Map<string, { text: string; score: number; source: { documentId: string; page: number; label: string } }[]>>;
  };

  function makeDoc(id: string, title: string, pages: number, kind = "slide"): FixtureDoc {
    return {
      id,
      title,
      file: `${id}.pdf`,
      bytes: 100,
      sha256: createHash("sha256").update(`${id}:${pages}`).digest("hex"),
      pages,
      group: "unit-1",
      kind,
      relativePath: `${id}.pdf`,
    };
  }

  async function seedCourse(
    course: string,
    documents: FixtureDoc[],
    pages: PageRow[],
    finalScope?: FixtureData["finalScope"],
  ) {
    const data: FixtureData = {
      documents,
      pages: pages.map(({ documentId, page, text }) => ({ documentId, page, text })),
      objectives: [],
      exams: {},
      ...(finalScope ? { finalScope } : {}),
    };
    const manifest = await mod.manifestDigest(data);
    const snapshotBody = {
      course,
      manifest,
      documents: documents.map(({ id, sha256, pages: count }) => ({ id, sha256, pages: count })),
      pages: pages.map(({ documentId, page, text, purpose }) => ({ documentId, page, text, purpose })),
    };
    const serialized = JSON.stringify(snapshotBody);
    const revision = createHash("sha256").update(serialized).digest("hex");
    fixture.courses.set(course, { id: course, manifest, revision });
    fixture.documents.set(
      course,
      documents.map(({ id, sha256, pages: count }) => ({ id, sha256, pages: count })),
    );
    fixture.pages.set(course, pages);
    fixture.snapshots.set(`finals/${course}/corpus-${revision}.json`, {
      size: Buffer.byteLength(serialized),
      customMetadata: { course, manifest, revision },
      async json() {
        return JSON.parse(serialized);
      },
    });
    return { course, data, manifest, revision };
  }

  // 1. Seed 6 courses totaling 5,741 pages to mirror production catalog scale.
  const pageCounts = [1200, 1100, 1000, 941, 800, 700];
  assert.equal(pageCounts.reduce((a, b) => a + b, 0), 5741);
  const sixCourses: Awaited<ReturnType<typeof seedCourse>>[] = [];
  for (let c = 0; c < pageCounts.length; c++) {
    const courseId = `course-${c + 1}`;
    const totalPages = pageCounts[c];
    const doc = makeDoc(`lec-${c + 1}`, `Course ${c + 1} Lecture`, totalPages, "slide");
    const pages: PageRow[] = Array.from({ length: totalPages }, (_, idx) => {
      const pageNo = idx + 1;
      const isMatch = pageNo === 42 || pageNo === 100;
      return {
        documentId: doc.id,
        page: pageNo,
        purpose: "teaching",
        text: isMatch
          ? `Vancomycin renal clearance dosing protocol for ${courseId} on slide ${pageNo}.`
          : `General pharmacy curriculum background material paragraph ${pageNo} for ${courseId}.`,
      };
    });
    sixCourses.push(await seedCourse(courseId, [doc], pages));
  }

  // Warm the single-course tutor cache for course-1 via retrieveEvidence.
  fixture.log = [];
  const tutorWarm1 = await mod.retrieveEvidence(
    { course: sixCourses[0].course, data: sixCourses[0].data },
    "vancomycin renal clearance",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(tutorWarm1.length > 0, "single-course tutor retrieveEvidence should find vancomycin pages");
  const r2ReadsAfterWarm = fixture.log.filter((e) => e.kind === "r2").length;
  assert.equal(r2ReadsAfterWarm, 1, "single-course tutor should load 1 R2 snapshot into getIndex cache");

  // 2. Run 3 consecutive 6-course site-wide turns (cold + 2 warm) and record metrics.
  const turnMetrics: { turn: number; elapsedMs: number; queries: number; rowsFetched: number; r2Reads: number; fullScans: number }[] = [];
  for (let turn = 1; turn <= 3; turn++) {
    fixture.log = [];
    const t0 = performance.now();
    const grouped = await mod.retrieveWorkspaceMultiCourseEvidence(
      sixCourses.map(({ course, data }) => ({ course, data })),
      "vancomycin renal clearance dosing",
      undefined,
      new AbortController().signal,
    );
    const elapsedMs = performance.now() - t0;
    const r2Reads = fixture.log.filter((e) => e.kind === "r2").length;
    const docReads = fixture.log.filter((e) => e.kind === "table" && e.target === "documents").length;
    const fullScans = fixture.log.filter((e) => e.kind === "table" && e.target === "pages" && e.ranged).length;
    const rowsFetched = fixture.log.reduce((sum, e) => sum + e.rows, 0);
    assert.equal(r2Reads, 0, `turn ${turn}: site-wide retrieval must perform 0 R2 snapshot reads`);
    assert.equal(docReads, 0, `turn ${turn}: site-wide retrieval must perform 0 full-course document reads`);
    assert.equal(fullScans, 0, `turn ${turn}: site-wide retrieval must perform 0 500-row pages scans`);
    assert.equal(fixture.log.length, 1, `turn ${turn}: multi-course search should issue 1 PostgreSQL RPC`);
    assert.ok(rowsFetched <= 100, `turn ${turn}: rows fetched (${rowsFetched}) must be bounded (<< 5741)`);
    for (const c of sixCourses) {
      const hits = grouped.get(c.course) ?? [];
      assert.equal(hits.length, 2, `turn ${turn}: ${c.course} should return both matching pages`);
    }
    turnMetrics.push({ turn, elapsedMs, queries: fixture.log.length, rowsFetched, r2Reads, fullScans });
  }

  // Verify single-course tutor cache stayed warm (zero eviction from site-wide chat traffic).
  fixture.log = [];
  const tutorWarm2 = await mod.retrieveEvidence(
    { course: sixCourses[0].course, data: sixCourses[0].data },
    "vancomycin renal clearance",
    undefined,
    { purpose: "course-ask", signal: new AbortController().signal },
  );
  assert.ok(tutorWarm2.length > 0);
  assert.equal(
    fixture.log.filter((e) => e.kind === "r2").length,
    0,
    "single-course tutor cache must remain warm with 0 evictions after 3 site-wide 6-course turns",
  );

  // 3. Domain filtering rules: finalTeachingPage, noncontent, hint mode, selected docs, per-doc caps (4 vs 8).
  {
    const slideDoc = makeDoc("slide-1", "Pharmacokinetics Lecture", 12, "slide");
    const scopeDoc = makeDoc("scope-1", "Final Scope Guide", 1, "scope-guide");
    const keyDoc = makeDoc("practice-v2-key", "Practice Exam V2 Key", 2, "exam-key");
    const examDoc = makeDoc("practice-v2", "Practice Exam V2", 2, "exam");
    const pages: PageRow[] = [
      ...Array.from({ length: 10 }, (_, i) => ({
        documentId: "slide-1",
        page: i + 1,
        purpose: "teaching" as const,
        text: `Clearance pharmacokinetics formula detail on page ${i + 1}.`,
      })),
      { documentId: "slide-1", page: 11, purpose: "noncontent", text: "Clearance pharmacokinetics title slide noncontent." },
      { documentId: "slide-1", page: 12, purpose: "teaching", text: "Clearance pharmacokinetics excluded by finalScope." },
      { documentId: "scope-1", page: 1, purpose: "reference", text: "Clearance pharmacokinetics scope guide outline." },
      { documentId: "practice-v2", page: 1, purpose: "practice", text: "Question 3. Calculate clearance for a 70 kg patient.\nA. 2 L/h\nB. 4 L/h\nQuestion 4. Next." },
      { documentId: "practice-v2", page: 2, purpose: "practice", text: "Question 5. Other problem." },
      { documentId: "practice-v2-key", page: 1, purpose: "key", text: "Question 3. Calculate clearance.\nCorrect answer: B. 4 L/h based on renal elimination.\nQuestion 4. Next." },
      { documentId: "practice-v2-key", page: 2, purpose: "key", text: "Question 5. Correct answer: A." },
    ];
    const seeded = await seedCourse(
      "domain-course",
      [slideDoc, scopeDoc, keyDoc, examDoc],
      pages,
      {
        teaching: { "slide-1": [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] },
        excludedObjectiveIds: [],
        topics: [],
      },
    );

    // Unselected: enforces per-doc cap of 4, excludes noncontent, scope-guide, exam/key, and finalScope-excluded page 12.
    fixture.log = [];
    const unselected = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "clearance pharmacokinetics",
      undefined,
      undefined,
      new AbortController().signal,
    );
    assert.equal(unselected.length, 4, "unselected per-document cap must be 4");
    assert.ok(unselected.every((hit) => hit.source.documentId === "slide-1" && hit.source.page <= 10));
    assert.equal(fixture.log.filter((e) => e.kind === "r2").length, 0);

    // Selected: enforces per-doc cap of 8, still excludes noncontent page 11.
    fixture.log = [];
    const selectedSlides = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "clearance pharmacokinetics",
      new Set(["slide-1"]),
      undefined,
      new AbortController().signal,
    );
    assert.equal(selectedSlides.length, 8, "selected per-document cap must be 8");
    assert.ok(!selectedSlides.some((hit) => hit.source.page === 11), "noncontent must remain excluded even when selected");

    // Hint mode with selected exam-key: must exclude answer-key pages and pass hint allowed_purposes.
    fixture.log = [];
    const hintKey = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "Give me a hint without revealing the answer for clearance",
      new Set(["practice-v2-key"]),
      undefined,
      new AbortController().signal,
    );
    assert.equal(hintKey.length, 0, "hint mode must exclude exam-key pages");
    const hintRpc = fixture.log.find((e) => e.kind === "rpc" && e.target === "workspace_hybrid_search");
    assert.ok(hintRpc);
    assert.ok(!(hintRpc.args?.allowed_purposes as string[])?.includes("key"), "hint mode must exclude 'key' from allowed_purposes");

    // Explicit page lookup with single selected doc: fetches only 1 page directly without content keyword match.
    fixture.log = [];
    const explicitPage = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "Summarize page 7",
      new Set(["slide-1"]),
      undefined,
      new AbortController().signal,
    );
    assert.equal(explicitPage.length, 1, "explicit single-doc page lookup should return exact page");
    assert.equal(explicitPage[0].source.page, 7);
    assert.equal(fixture.log.filter((e) => e.kind === "rpc").length, 0, "explicit single-doc page lookup should bypass hybrid RPC");
    assert.equal(fixture.log.filter((e) => e.kind === "table" && e.target === "pages")[0]?.rows, 1);

    // Named practice exam question lookup: fetches only practice-v2 & practice-v2-key pages, returns exact score 100.
    fixture.log = [];
    const practiceExact = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "Explain V2 question 3 answer",
      undefined,
      undefined,
      new AbortController().signal,
      "Explain V2 question 3 answer",
    );
    assert.ok(practiceExact.some((hit) => hit.score === 100 && hit.source.documentId === "practice-v2-key" && hit.text.includes("Correct answer: B")));
    assert.equal(fixture.log.filter((e) => e.kind === "r2").length, 0);
    const practicePageQuery = fixture.log.find((e) => e.kind === "table" && e.target === "pages");
    assert.ok(practicePageQuery && practicePageQuery.rows === 4 && !practicePageQuery.ranged, "practiceQuestion should fetch only target exam/key pages");

    // Named practice exam question lookup in hint mode: omits practice-v2-key.
    fixture.log = [];
    const practiceHint = await mod.retrieveWorkspaceCourseEvidence(
      { course: seeded.course, data: seeded.data },
      "Give me a hint on V2 question 3 answer without revealing",
      undefined,
      undefined,
      new AbortController().signal,
      "Give me a hint on V2 question 3 answer without revealing",
    );
    assert.ok(practiceHint.some((hit) => hit.score === 100 && hit.source.documentId === "practice-v2"));
    assert.ok(!practiceHint.some((hit) => hit.source.documentId === "practice-v2-key"), "hint mode must not include practice key");
  }

  // 4. Manifest/revision consistency throws FinalsError 503 when unavailable.
  {
    await assert.rejects(
      () =>
        mod.retrieveWorkspaceCourseEvidence(
          { course: "missing-course", data: sixCourses[0].data },
          "vancomycin",
          undefined,
          undefined,
          new AbortController().signal,
        ),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 503),
      "missing course must throw FinalsError 503",
    );
    await assert.rejects(
      () =>
        mod.retrieveWorkspaceCourseEvidence(
          { course: sixCourses[0].course, data: sixCourses[0].data },
          "vancomycin",
          undefined,
          undefined,
          new AbortController().signal,
          undefined,
          null,
        ),
      (error: unknown) => Boolean(error && typeof error === "object" && (error as { status?: number }).status === 503),
      "null knownRevision must throw FinalsError 503",
    );
  }

  // 5. PGRST202 fallback uses hybrid_search + targeted pages fetch (still 0 getIndex / 0 R2 reads).
  {
    fixture.missingWorkspaceRpc = true;
    fixture.log = [];
    const fallbackHits = await mod.retrieveWorkspaceCourseEvidence(
      { course: sixCourses[0].course, data: sixCourses[0].data },
      "vancomycin renal clearance",
      undefined,
      undefined,
      new AbortController().signal,
      undefined,
      sixCourses[0].revision,
    );
    fixture.missingWorkspaceRpc = false;
    assert.equal(fallbackHits.length, 2, "PGRST202 fallback should still return matching pages");
    assert.equal(fixture.log.filter((e) => e.kind === "r2").length, 0, "PGRST202 fallback must not call getIndex/R2");
    assert.ok(fixture.log.some((e) => e.kind === "rpc" && e.target === "hybrid_search"));
  }

  // 6. Static regression checks on corpus.ts and SQL migration.
  const corpusSource = await readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  const wsFnStart = corpusSource.indexOf("export async function retrieveWorkspaceCourseEvidence");
  const wsFnEnd = corpusSource.indexOf("export async function lecturePages", wsFnStart);
  assert.ok(wsFnStart > 0 && wsFnEnd > wsFnStart);
  const wsSection = corpusSource.slice(wsFnStart, wsFnEnd);
  assert.ok(!/\bgetIndex\s*\(/.test(wsSection), "workspace retrieval must never call getIndex");

  const migration = await readFile(
    new URL("../supabase/migrations/202612180010_workspace_hybrid_search.sql", import.meta.url),
    "utf8",
  );
  assert.ok(migration.includes("create function public.workspace_hybrid_search("));
  assert.ok(migration.includes("set hnsw.iterative_scan='relaxed_order'"));
  assert.ok(migration.includes("public.fts_websearch_query('english'::regconfig, keywords)"));
  assert.ok(migration.includes("public.fts_websearch_query('simple'::regconfig, keywords)"));
  assert.ok(migration.includes("revoke all on function public.workspace_hybrid_search(text[],text,halfvec,text[],int,text[]) from public,anon,authenticated;"));
  assert.ok(migration.includes("grant execute on function public.workspace_hybrid_search(text[],text,halfvec,text[],int,text[]) to service_role;"));
  const topIdx = migration.indexOf("limit greatest(1,least(limit_count,100))");
  const bodyFilterIdx = migration.indexOf("btrim(p.body)<>''");
  assert.ok(topIdx > 0 && bodyFilterIdx > topIdx, "btrim(p.body)<>'' must remain post-LIMIT to avoid TOAST detoasting");

  console.log("Workspace PostgreSQL hybrid search benchmark (6 courses, 5,741 total pages):");
  for (const m of turnMetrics) {
    console.log(
      `  turn ${m.turn}: ${m.elapsedMs.toFixed(2)} ms | queries=${m.queries} | rows=${m.rowsFetched} | r2Reads=${m.r2Reads} | fullScans=${m.fullScans}`,
    );
  }
  console.log("Workspace PostgreSQL hybrid search regression checks passed.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
