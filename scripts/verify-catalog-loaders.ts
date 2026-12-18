import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { courseData } from "./vite/course-data";
import type { CourseData, Question } from "../lib/finals/types";

const root = process.cwd();

type SelectSpec = {
  table: string;
  columns: string;
  eq: [string, unknown][];
  order: string[];
  range: [number, number] | null;
};
type RpcResult = { data: unknown; error: { code?: string; message?: string } | null };
type Fixture = {
  databaseCalls: number;
  studyDbCalls: number;
  rpcCalls: { name: string; args: Record<string, unknown> }[];
  selectCalls: SelectSpec[];
  rpc: (name: string, args: Record<string, unknown>) => Promise<RpcResult>;
  select: (spec: SelectSpec) => Promise<RpcResult>;
};

const fixture: Fixture = {
  databaseCalls: 0,
  studyDbCalls: 0,
  rpcCalls: [],
  selectCalls: [],
  rpc: async () => { throw new Error("Unexpected catalog RPC call"); },
  select: async () => { throw new Error("Unexpected catalog PostgREST call"); },
};
(globalThis as typeof globalThis & { __catalogFixture: Fixture }).__catalogFixture = fixture;

function reset(next: Partial<Pick<Fixture, "rpc" | "select">> = {}) {
  fixture.databaseCalls = 0;
  fixture.studyDbCalls = 0;
  fixture.rpcCalls = [];
  fixture.selectCalls = [];
  fixture.rpc = next.rpc ?? (async () => { throw new Error("Unexpected catalog RPC call"); });
  fixture.select = next.select ?? (async () => { throw new Error("Unexpected catalog PostgREST call"); });
}

const dataFiles: Record<string, string> = {
  "pharmacy-practice-iii": "pharmacy-practice-iii",
  pharmacokinetics: "pharmacokinetics",
  "pharmaceutical-biotechnology": "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module": "pharmaceutical-care-i-health-module",
  "public-health-policy": "public-health-policy",
  "principles-of-drug-action-ii": "principles-of-drug-action-ii",
};

function localCourse(course: string): CourseData {
  return JSON.parse(readFileSync(path.join(root, "data", dataFiles[course] + ".json"), "utf8")) as CourseData;
}

function examMetaOf(raw: CourseData) {
  return Object.fromEntries(Object.entries(raw.exams).map(([version, questions]) => [
    version,
    { total: questions.length, written: questions.filter((question) => Boolean(question.fields?.length)).length },
  ]));
}

function slimOf(raw: CourseData): CourseData {
  return {
    documents: raw.documents,
    pages: [],
    objectives: raw.objectives,
    exams: {},
    drills: [],
    examMeta: examMetaOf(raw),
    ...(raw.finalScope !== undefined ? { finalScope: raw.finalScope } : {}),
  };
}

const bundled = await build({
  stdin: {
    contents: `
      export * from "./lib/finals/catalog";
      export { GET as guestBankGET } from "./app/api/finals/[course]/guest-bank/route";
      export { guestDrillPool, guestRevisions } from "./lib/finals/guest-bank";
      export { isSharedQuestion } from "./lib/finals/question-subject";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  absWorkingDir: root,
  plugins: [
    {
      name: "catalog-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^@\/db$/ }, () => ({ path: "database", namespace: "catalog-fixture" }));
        builder.onResolve({ filter: /^@\/lib\/finals\/db$/ }, () => ({ path: "finals-db", namespace: "catalog-fixture" }));
        builder.onResolve({ filter: /^\.\/db$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "finals-db", namespace: "catalog-fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\/files$/ }, (args) => {
          if (args.importer.endsWith("/lib/finals/guest-bank.ts")) return { path: "files-stub", namespace: "catalog-fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\.\/\.\.\/data\/.*\.json$/ }, (args) => ({
          path: path.resolve(args.resolveDir, args.path),
          namespace: "catalog-data",
        }));
        builder.onLoad({ filter: /.*/, namespace: "catalog-data" }, (args) => {
          if (args.path.endsWith("edition-pages.json")) return { contents: "export default {};", loader: "js" };
          const raw = JSON.parse(readFileSync(args.path, "utf8")) as CourseData;
          return { contents: JSON.stringify(slimOf(raw)), loader: "json" };
        });
        builder.onLoad({ filter: /^database$/, namespace: "catalog-fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__catalogFixture;
            export function database() {
              const current = fixture();
              current.databaseCalls++;
              return {
                rpc(name, args) {
                  current.rpcCalls.push({ name, args });
                  return current.rpc(name, args);
                },
                from(table) {
                  const spec = { table, columns: "*", eq: [], order: [], range: null };
                  const builder = {
                    select(columns) { spec.columns = columns; return builder; },
                    eq(column, value) { spec.eq.push([column, value]); return builder; },
                    order(column) { spec.order.push(column); return builder; },
                    range(from, to) { spec.range = [from, to]; return builder; },
                    then(resolve, reject) {
                      current.selectCalls.push(spec);
                      return Promise.resolve(current.select(spec)).then(resolve, reject);
                    },
                  };
                  return builder;
                },
              };
            }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^finals-db$/, namespace: "catalog-fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__catalogFixture;
            export const config = {};
            export const bucket = () => null;
            export class FinalsError extends Error {
              constructor(message, status = 400, headers) {
                super(message);
                this.status = status;
                this.headers = headers;
                this.isFinalsError = true;
              }
            }
            export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
            export function json(value, status = 200) {
              return Response.json(value, { status, headers: { "Cache-Control": "private, no-store" } });
            }
            export function errorResponse(error) {
              return isFinalsError(error) ? json({ error: error.message }, error.status) : json({ error: "Server error" }, 503);
            }
            export function db() {
              fixture().studyDbCalls++;
              return {
                prepare() {
                  const statement = {
                    bind() { return statement; },
                    all: async () => ({ results: [] }),
                    first: async () => null,
                    run: async () => ({ results: [], meta: { changes: 0 } }),
                  };
                  return statement;
                },
                batch: async () => [],
              };
            }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^files-stub$/, namespace: "catalog-fixture" }, () => ({
          contents: `
            export async function fileAvailable() { return true; }
            export async function verifyStoredPdf() { return true; }
            export async function servePdf() {}
            export async function importPdf() {}
          `,
          loader: "js",
        }));
      },
    },
  ],
});

type CatalogModule = {
  loadCourseBank(course: string, data?: CourseData): Promise<{ exams: Record<string, Question[]>; drills: Question[] }>;
  loadCourseExam(course: string, version: string, data?: CourseData): Promise<Question[] | undefined>;
  hydrateCourseData(course: string, data: CourseData): Promise<CourseData>;
  loadAllQuestions(course: string, data?: CourseData): Promise<Question[]>;
  loadQuestionBank(course: string, data?: CourseData): Promise<Question[]>;
  loadDrillPool(course: string, data: CourseData): Promise<Question[]>;
  loadResolveQuestions(course: string, data: CourseData, ids: string[], version?: string | null): Promise<Question[]>;
  loadDrillQuestions(course: string, data: CourseData, objective: string, count?: number, progress?: ReadonlyMap<string, boolean>): Promise<Question[]>;
  courseExamMeta(data: Pick<CourseData, "exams" | "examMeta">): Record<string, { total: number; written: number }>;
  courseExamVersions(data: Pick<CourseData, "exams" | "examMeta">): string[];
  findCourse(id: string): { id: string; data: CourseData } | undefined;
  drillPool(data: CourseData): Question[];
  allQuestions(data: CourseData): Question[];
  guestBankGET(request: Request, context: { params: Promise<{ course: string }> }): Promise<Response>;
  guestDrillPool(data: CourseData, versions: string[]): Question[];
  guestRevisions(course: string, data: CourseData, versions: string[]): Promise<Record<string, string>>;
  isSharedQuestion(drills: Question[], exams: Question[], questionId: string): boolean;
};

const directory = await mkdtemp(path.join(tmpdir(), "verify-catalog-"));
const modulePath = path.join(directory, "catalog.mjs");
await writeFile(modulePath, bundled.outputFiles[0].text);
const catalog = await import(modulePath) as unknown as CatalogModule;

const {
  loadCourseBank,
  loadCourseExam,
  hydrateCourseData,
  loadAllQuestions,
  loadQuestionBank,
  loadDrillPool,
  loadResolveQuestions,
  loadDrillQuestions,
  courseExamMeta,
  courseExamVersions,
  findCourse,
  drillPool,
  allQuestions,
  guestBankGET,
  guestDrillPool,
  guestRevisions,
  isSharedQuestion,
} = catalog;

function makeQuestion(id: string, extra: Partial<Question> = {}): Question {
  return {
    id,
    number: 1,
    stem: "Stem " + id,
    options: ["A", "B", "C", "D"],
    answer: "A",
    rationale: "Rationale " + id,
    objectiveIds: ["O1"],
    sources: [{ documentId: "doc-1", page: 1, label: "Doc" }],
    ...extra,
  };
}

function makeData(versions: Record<string, number>, drills: Question[] = [], finalScope = false): CourseData {
  return {
    documents: [{
      id: "doc-1", title: "Doc", file: "doc.pdf", bytes: 10, sha256: "a".repeat(64),
      pages: 1, group: "Group", kind: "slide", relativePath: "doc.pdf",
    }],
    pages: [],
    objectives: [{ id: "O1", title: "Objective", topic: "Topic" }],
    exams: {},
    drills,
    examMeta: Object.fromEntries(Object.entries(versions).map(([version, total]) => [version, { total, written: 0 }])),
    ...(finalScope ? { finalScope: { teaching: { "doc-1": true }, excludedObjectiveIds: [], topics: [] } } : {}),
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  // 1. Slim Worker payload generator matches the expected metadata-only shape.
  {
    const rawPk = localCourse("pharmacokinetics");
    const plugin = courseData();
    const load = plugin.load as (this: { environment: { name: string } }, id: string) => unknown;
    const absolute = path.join(root, "data", "pharmacokinetics.json") + "?course-data";
    const generated = load.call({ environment: { name: "rsc" } }, absolute) as { code: string };
    assert.ok(generated?.code, "courseData plugin emits slim Worker module");
    const packed = /Buffer\.from\("([^"]+)","base64"\)/.exec(generated.code)?.[1];
    assert.ok(packed, "slim module embeds compressed payload");
    const payload = JSON.parse(brotliDecompressSync(Buffer.from(packed, "base64")).toString("utf8")) as CourseData;
    assert.deepEqual(payload.pages, [], "slim Worker payload omits page text");
    assert.deepEqual(payload.exams, {}, "slim Worker payload omits exam questions");
    assert.deepEqual(payload.drills, [], "slim Worker payload omits drills");
    assert.deepEqual(payload.documents, rawPk.documents);
    assert.deepEqual(payload.objectives, rawPk.objectives);
    assert.deepEqual(payload.finalScope, rawPk.finalScope);
    assert.deepEqual(payload.examMeta, examMetaOf(rawPk));
    assert.ok(!generated.code.includes(rawPk.exams.V6[0].stem.slice(0, 40)), "slim Worker payload omits question stems");
    assert.equal(load.call({ environment: { name: "ssr" } }, absolute), undefined, "courseData plugin only transforms rsc builds");
    const editions = load.call({ environment: { name: "rsc" } }, path.join(root, "data", "edition-pages.json") + "?course-data") as { code: string };
    assert.equal(editions.code, "export default {};", "Worker build stubs edition pages");
    const inactive = load.call({ environment: { name: "rsc" } }, path.join(root, "data", "public-health-policy.json") + "?course-data") as { code: string };
    assert.match(inactive.code, /documents: \[\]/, "default Worker build stubs inactive course");
    const activePlugin = courseData({ includeInactiveCourses: true });
    const activeLoad = activePlugin.load as (this: { environment: { name: string } }, id: string) => unknown;
    const active = activeLoad.call({ environment: { name: "rsc" } }, path.join(root, "data", "public-health-policy.json") + "?course-data") as { code: string };
    assert.match(active.code, /brotliDecompressSync/, "includeInactiveCourses builds inactive course metadata");
  }

  // 2. Hydrated local data shortcuts never reach the database, including invalid versions.
  {
    const fullPk = localCourse("pharmacokinetics");
    reset();
    assert.equal(await loadCourseExam("pharmacokinetics", "V999", fullPk), undefined, "invalid version on hydrated local data returns undefined");
    assert.equal(await loadCourseExam("pharmacokinetics", "constructor", fullPk), undefined, "prototype key is not a locally hydrated exam");
    assert.equal(await loadCourseExam("pharmacokinetics", "V6", fullPk), fullPk.exams.V6, "hydrated exam returns local questions");
    const bank = await loadCourseBank("pharmacokinetics", fullPk);
    assert.equal(bank.exams, fullPk.exams);
    assert.equal(bank.drills, fullPk.drills);
    assert.equal(await hydrateCourseData("pharmacokinetics", fullPk), fullPk, "hydrate is a no-op for hydrated local data");
    assert.equal((await loadAllQuestions("pharmacokinetics", fullPk)).length, Object.values(fullPk.exams).flat().length);
    assert.equal((await loadQuestionBank("pharmacokinetics", fullPk)).length, Object.values(fullPk.exams).flat().length + (fullPk.drills ?? []).length);
    const resolved = await loadResolveQuestions("pharmacokinetics", fullPk, [fullPk.exams.V6[0].id, fullPk.exams.V6[1].id], "V6");
    assert.deepEqual(resolved.map(({ id }: Question) => id), [fullPk.exams.V6[0].id, fullPk.exams.V6[1].id]);
    const pool = await loadDrillPool("pharmacokinetics", fullPk);
    assert.ok(pool.length > 0, "hydrated drill pool uses local data");
    const drills = await loadDrillQuestions("pharmacokinetics", fullPk, "mixed", 10);
    assert.ok(drills.length > 0 && drills.length <= 10);
    assert.equal(fixture.databaseCalls, 0, "hydrated shortcuts do not touch Supabase");
    assert.equal(fixture.studyDbCalls, 0, "hydrated shortcuts do not touch D1/study db");
    reset();
    const slimInvalid = makeData({ V1: 1 });
    assert.equal(await loadCourseExam("fixture-slim-invalid", "V999", slimInvalid), undefined, "invalid version rejected from slim metadata before network");
    assert.equal(fixture.databaseCalls, 0, "invalid slim version avoids catalog RPC");
  }

  // 3. course_question_bank RPC success path and bounded cache hits.
  {
    const course = "fixture-rpc";
    const q1 = makeQuestion("rpc-q1");
    const q2 = makeQuestion("rpc-q2");
    const d1 = makeQuestion("rpc-drill");
    const slim = makeData({ V1: 1, V2: 2 }, [], true);
    let calls = 0;
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        assert.equal(args.course_id, course);
        calls++;
        if (args.exam_version) {
          const question = args.exam_version === "V1" ? q1 : q2;
          return { data: { exams: { [String(args.exam_version)]: [question] }, drills: [] }, error: null };
        }
        return { data: { exams: { V1: [q1], V2: [q2] }, drills: [d1] }, error: null };
      },
    });
    const exam = await loadCourseExam(course, "V1", slim);
    assert.deepEqual(exam, [q1], "loadCourseExam returns RPC questions");
    assert.equal(calls, 1);
    assert.deepEqual(fixture.rpcCalls[0].args, { course_id: course, exam_version: "V1" });
    assert.deepEqual(await loadCourseExam(course, "V1", slim), [q1], "single-exam cache hit");
    assert.equal(calls, 1, "cached exam does not repeat RPC");
    assert.equal(fixture.selectCalls.length, 0, "successful RPC does not fall back to PostgREST");

    const bankCourse = "fixture-rpc-bank";
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        assert.equal(args.course_id, bankCourse);
        assert.equal(args.exam_version, null);
        return { data: { exams: { V2: [q2], V1: [q1] }, drills: [d1] }, error: null };
      },
    });
    const bank = await loadCourseBank(bankCourse, makeData({ V1: 1, V2: 2 }));
    assert.deepEqual(Object.keys(bank.exams), ["V1", "V2"], "bank exams follow metadata order");
    assert.deepEqual(bank.exams.V1, [q1]);
    assert.deepEqual(bank.drills, [d1]);
    const hydrated = await hydrateCourseData(bankCourse, makeData({ V1: 1, V2: 2 }));
    assert.deepEqual(hydrated.documents.length, 1);
    assert.deepEqual(hydrated.objectives, [{ id: "O1", title: "Objective", topic: "Topic" }]);
    assert.deepEqual(hydrated.exams.V1, [q1]);
    assert.deepEqual(hydrated.drills, [d1]);
    assert.ok(hydrated.examMeta && Object.keys(hydrated.examMeta).length === 2, "hydrated data keeps slim examMeta");
    assert.deepEqual((await loadAllQuestions(bankCourse, makeData({ V1: 1, V2: 2 }))).map(({ id }: Question) => id), ["rpc-q1", "rpc-q2"]);
    assert.deepEqual((await loadQuestionBank(bankCourse, makeData({ V1: 1, V2: 2 }))).map(({ id }: Question) => id), ["rpc-q1", "rpc-q2", "rpc-drill"]);
    assert.deepEqual((await loadDrillPool(bankCourse, makeData({ V1: 1, V2: 2 }))).map(({ id }: Question) => id), ["rpc-q1", "rpc-q2", "rpc-drill"]);
    assert.deepEqual((await loadResolveQuestions(bankCourse, makeData({ V1: 1, V2: 2 }), ["rpc-q1"], "V1")).map(({ id }: Question) => id), ["rpc-q1"]);

    // Malformed RPC payload falls back to PostgREST rather than returning bad shapes.
    const malformedCourse = "fixture-rpc-malformed";
    reset({
      rpc: async () => ({ data: { exams: { V1: null }, drills: "bad" }, error: null }),
      select: async (spec) => {
        if (spec.table === "practice_questions") return { data: [{ version: "V1", payload: q1 }], error: null };
        if (spec.table === "drills") return { data: [{ payload: d1 }], error: null };
        return { data: [], error: null };
      },
    });
    const malformed = await loadCourseBank(malformedCourse, makeData({ V1: 1 }));
    assert.deepEqual(malformed.exams.V1, [q1]);
    assert.deepEqual(malformed.drills, [d1]);
    assert.ok(fixture.selectCalls.length >= 2, "malformed RPC payload falls back to PostgREST");
  }

  // 4. PostgREST fallback when the catalog RPC is missing, including pagination.
  {
    const q1 = makeQuestion("fallback-q1");
    const q2 = makeQuestion("fallback-q2");
    const q3 = makeQuestion("fallback-q3");
    const d1 = makeQuestion("fallback-drill");
    const course = "fixture-fallback";
    const practiceRows = [
      { course, version: "V1", ordinal: 1, payload: q1 },
      { course, version: "V1", ordinal: 2, payload: q2 },
      { course, version: "V2", ordinal: 1, payload: q3 },
      { course: "other", version: "V1", ordinal: 1, payload: makeQuestion("other-q") },
    ];
    const drillRows = [
      { course, ordinal: 1, payload: d1 },
      { course: "other", ordinal: 1, payload: makeQuestion("other-drill") },
    ];
    const select = async (spec: SelectSpec): Promise<RpcResult> => {
      if (spec.table === "practice_questions") {
        let rows = practiceRows.filter((row) => spec.eq.every(([column, value]) => (row as Record<string, unknown>)[column] === value));
        if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
        if (spec.columns === "payload") return { data: rows.map(({ payload }) => ({ payload })), error: null };
        if (spec.columns === "version,payload") return { data: rows.map(({ version, payload }) => ({ version, payload })), error: null };
        return { data: rows, error: null };
      }
      if (spec.table === "drills") {
        let rows = drillRows.filter((row) => spec.eq.every(([column, value]) => (row as Record<string, unknown>)[column] === value));
        if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
        return { data: rows.map(({ payload }) => ({ payload })), error: null };
      }
      return { data: [], error: null };
    };
    reset({
      rpc: async () => ({ data: null, error: { code: "PGRST202", message: "Could not find the function public.course_question_bank" } }),
      select,
    });
    const bank = await loadCourseBank(course, makeData({ V1: 2, V2: 1 }));
    assert.deepEqual(Object.keys(bank.exams), ["V1", "V2"]);
    assert.deepEqual(bank.exams.V1, [q1, q2]);
    assert.deepEqual(bank.exams.V2, [q3]);
    assert.deepEqual(bank.drills, [d1], "fallback filters drills by course");
    assert.equal(fixture.rpcCalls.length, 1);
    const practiceQuery = fixture.selectCalls.find((spec) => spec.table === "practice_questions");
    assert.ok(practiceQuery);
    assert.deepEqual(practiceQuery.eq, [["course", course]]);
    assert.deepEqual(practiceQuery.order, ["version", "ordinal"]);
    assert.deepEqual(practiceQuery.range, [0, 999]);
    assert.ok(fixture.selectCalls.some((spec) => spec.table === "drills" && spec.eq[0][1] === course));

    const examCourse = "fixture-fallback-exam";
    const examPracticeRows = [
      { course: examCourse, version: "V1", ordinal: 1, payload: q1 },
      { course: examCourse, version: "V1", ordinal: 2, payload: q2 },
    ];
    reset({
      rpc: async () => ({ data: null, error: { code: "PGRST202", message: "RPC missing" } }),
      select: async (spec) => {
        let rows = examPracticeRows.filter((row) => spec.eq.every(([column, value]) => (row as Record<string, unknown>)[column] === value));
        if (spec.range) rows = rows.slice(spec.range[0], spec.range[1] + 1);
        return { data: rows.map(({ payload }) => ({ payload })), error: null };
      },
    });
    const exam = await loadCourseExam(examCourse, "V1", makeData({ V1: 2 }));
    assert.deepEqual(exam, [q1, q2], "single-exam PostgREST fallback preserves ordinal order");
    assert.equal(fixture.selectCalls.length, 1);
    assert.deepEqual(fixture.selectCalls[0].eq, [["course", examCourse], ["version", "V1"]]);
    assert.deepEqual(fixture.selectCalls[0].order, ["ordinal"]);
    assert.equal(fixture.selectCalls[0].range, null);

    const pageCourse = "fixture-pagination";
    const pageRows = Array.from({ length: 1001 }, (_, index) => ({
      course: pageCourse,
      version: "V1",
      ordinal: index + 1,
      payload: makeQuestion("page-q" + (index + 1)),
    }));
    const pageRanges: [number, number][] = [];
    reset({
      rpc: async () => ({ data: null, error: { code: "PGRST202", message: "RPC missing" } }),
      select: async (spec) => {
        if (spec.table !== "practice_questions") return { data: [], error: null };
        const start = spec.range?.[0] ?? 0;
        const end = spec.range?.[1] ?? pageRows.length - 1;
        if (spec.range) pageRanges.push(spec.range);
        const rows = pageRows.slice(start, end + 1).filter((row) => spec.eq.every(([column, value]) => (row as Record<string, unknown>)[column] === value));
        return { data: rows.map(({ version, payload }) => ({ version, payload })), error: null };
      },
    });
    const pages = await loadCourseBank(pageCourse, makeData({ V1: 1001 }));
    assert.deepEqual(pageRanges, [[0, 999], [1000, 1999]], "fallback paginates practice questions in 1000-row pages");
    assert.equal(pages.exams.V1.length, 1001, "fallback returns every paginated question");
  }

  // 5. In-flight promise dedupe (parallel imports/loads) is safe and clears after settle.
  {
    const q1 = makeQuestion("parallel-q1");
    const d1 = makeQuestion("parallel-drill");
    const course = "fixture-parallel";
    const slim = makeData({ V1: 1 });
    let calls = 0;
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        calls++;
        await sleep(25);
        if (args.exam_version) return { data: { exams: { V1: [q1] }, drills: [] }, error: null };
        return { data: { exams: { V1: [q1] }, drills: [d1] }, error: null };
      },
    });
    const results = await Promise.all(Array.from({ length: 20 }, () => loadCourseExam(course, "V1", slim)));
    assert.equal(calls, 1, "20 parallel loadCourseExam calls issue one RPC");
    assert.ok(results.every((result: Question[] | undefined) => result?.[0]?.id === q1.id));

    const bankCourse = "fixture-parallel-bank";
    calls = 0;
    reset({
      rpc: async () => {
        calls++;
        await sleep(25);
        return { data: { exams: { V1: [q1] }, drills: [d1] }, error: null };
      },
    });
    const banks = await Promise.all(Array.from({ length: 20 }, () => loadCourseBank(bankCourse, makeData({ V1: 1 }))));
    assert.equal(calls, 1, "20 parallel loadCourseBank calls issue one RPC");
    assert.equal(new Set(banks).size, 1, "parallel bank loads share the same resolved bank");
    assert.ok(fixture.selectCalls.length === 0);

    const reportCourse = "fixture-parallel-report";
    calls = 0;
    reset({
      rpc: async () => {
        calls++;
        await sleep(25);
        return { data: { exams: { V1: [q1] }, drills: [d1] }, error: null };
      },
    });
    const [drills, bank] = await Promise.all([
      loadDrillPool(reportCourse, makeData({ V1: 1 })),
      loadAllQuestions(reportCourse, makeData({ V1: 1 })),
    ]);
    assert.equal(calls, 1, "question report loaders share one in-flight bank RPC");
    assert.deepEqual(drills.map(({ id }: Question) => id), ["parallel-q1", "parallel-drill"]);
    assert.deepEqual(bank.map(({ id }: Question) => id), ["parallel-q1"]);

    // Cache TTL: expired entries fetch again; pending promises are cleared after rejection.
    const retryCourse = "fixture-retry";
    let shouldFail = true;
    calls = 0;
    reset({
      rpc: async () => {
        calls++;
        await sleep(5);
        if (shouldFail) throw new Error("temporary catalog failure");
        return { data: { exams: { V1: [q1] }, drills: [] }, error: null };
      },
    });
    await assert.rejects(() => loadCourseBank(retryCourse, makeData({ V1: 1 })), /temporary catalog failure/);
    shouldFail = false;
    const recovered = await loadCourseBank(retryCourse, makeData({ V1: 1 }));
    assert.equal(calls, 2, "failed in-flight request is cleared and retried");
    assert.equal(recovered.exams.V1[0].id, q1.id);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61_000;
      await loadCourseBank(retryCourse, makeData({ V1: 1 }));
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls, 3, "expired bank cache refetches after TTL");
  }

  // 6. Partial/missing banks never throw undefined and stay consistent across loaders.
  {
    const q1 = makeQuestion("partial-q1");
    const partialData: CourseData = {
      ...makeData({ V1: 1, V2: 1 }),
      exams: { V1: [q1] },
      drills: [],
    };
    assert.deepEqual(guestDrillPool(partialData, ["V1", "V2", "V3"]).map(({ id }: Question) => id), ["partial-q1"],
      "guestDrillPool tolerates missing exam bank entries");
    assert.deepEqual(guestDrillPool({ ...partialData, exams: {} }, ["V1"]), [],
      "guestDrillPool tolerates an empty exam bank without throwing");
    reset();
    const revisions = await guestRevisions("fixture-partial-direct", partialData, ["V1", "V2"]);
    assert.ok(revisions.V1 && revisions.V2, "guestRevisions returns digests for present and missing versions");
    assert.notEqual(revisions.V1, revisions.V2);
    const emptyDigest = await guestRevisions("fixture-partial-direct", { ...partialData, exams: { V1: [] } }, ["V2"]);
    assert.equal(revisions.V2, emptyDigest.V2, "missing version digest matches empty question bank");

    const fetchedPartialCourse = "fixture-partial-fetched";
    reset({
      rpc: async () => ({ data: { exams: { V1: [q1] }, drills: [] }, error: null }),
    });
    const hydrated = await hydrateCourseData(fetchedPartialCourse, makeData({ V1: 1, V2: 1 }));
    assert.deepEqual(Object.keys(hydrated.exams), ["V1"]);
    assert.equal(hydrated.examMeta?.V2.total, 1, "partial hydration preserves slim metadata");
    assert.deepEqual(guestDrillPool(hydrated, ["V1", "V2"]).map(({ id }: Question) => id), ["partial-q1"]);
    assert.equal(await loadCourseExam(fetchedPartialCourse, "V2", makeData({ V1: 1, V2: 1 })), undefined,
      "loadCourseExam returns undefined for a missing version in a cached partial bank");
    const missingCourse = "fixture-missing-exam";
    reset({
      rpc: async () => ({ data: { exams: {}, drills: [] }, error: null }),
    });
    assert.equal(await loadCourseExam(missingCourse, "V1", makeData({ V1: 1 })), undefined,
      "loadCourseExam returns undefined when the RPC omits the exam");
    const q3 = makeQuestion("partial-q3");
    reset({
      rpc: async () => ({ data: { exams: { V1: [q1], V2: [q3] }, drills: [] }, error: null }),
    });
    const partialRevisions = await guestRevisions(fetchedPartialCourse, makeData({ V1: 1, V2: 1 }), ["V1", "V2"]);
    assert.ok(partialRevisions.V1 && partialRevisions.V2);
  }

  // 7. Archived/excluded drill report classification follows drillPool + exam bank predicate.
  {
    const biotech = localCourse("pharmaceutical-biotechnology");
    const examIds = new Set(allQuestions(biotech).map(({ id }) => id));
    const drills = biotech.drills ?? [];
    const archivedDrill = drills.find(({ archived, id }) => archived && !examIds.has(id));
    assert.ok(archivedDrill, "biotech has an archived drill not present in exams");
    const activeDrill = drills.find(({ archived, objectiveIds, id }) => !archived && !examIds.has(id) &&
      objectiveIds.every((objectiveId) => !biotech.finalScope?.excludedObjectiveIds.includes(objectiveId)));
    assert.ok(activeDrill, "biotech has an active drill");
    const excludedDrill = drills.find(({ archived, objectiveIds, id }) => !archived && !examIds.has(id) &&
      objectiveIds.some((objectiveId) => biotech.finalScope?.excludedObjectiveIds.includes(objectiveId)));
    assert.ok(excludedDrill, "biotech has a non-archived excluded-objective drill");
    const activePool = drillPool(biotech);
    const examBank = allQuestions(biotech);
    assert.equal(isSharedQuestion(activePool, examBank, archivedDrill.id), false, "archived drill stays a personal report subject");
    assert.equal(isSharedQuestion(activePool, examBank, excludedDrill.id), false, "excluded drill stays a personal report subject");
    assert.equal(isSharedQuestion(activePool, examBank, activeDrill.id), true, "active drill is shared");
    const examQuestion = biotech.exams.V1[0];
    assert.equal(isSharedQuestion(activePool, examBank, examQuestion.id), true, "exam question is shared");
  }

  // 8. Slim Worker guest-bank route flows: exam RPC, cache hit, drill pool, invalid versions.
  {
    const pk = localCourse("pharmacokinetics");
    const slim = findCourse("pharmacokinetics")?.data;
    assert.ok(slim, "fixture catalog contains pharmacokinetics");
    assert.deepEqual(slim.exams, {}, "fixture course data is slim");
    assert.deepEqual(slim.pages, [], "fixture course pages are slim");
    assert.ok(slim.examMeta && Object.keys(slim.examMeta).length > 0, "fixture keeps examMeta");
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        if (args.course_id !== "pharmacokinetics") return { data: null, error: { code: "PGRST202", message: "missing" } };
        const version = args.exam_version as string | null;
        if (version) {
          return { data: { exams: pk.exams[version] ? { [version]: pk.exams[version] } : {}, drills: [] }, error: null };
        }
        return { data: { exams: pk.exams, drills: pk.drills ?? [] }, error: null };
      },
    });
    const request = (query: string) => guestBankGET(
      new Request("http://localhost/api/finals/pharmacokinetics/guest-bank" + query),
      { params: Promise.resolve({ course: "pharmacokinetics" }) },
    );
    const versionResponse = await request("?version=V6");
    assert.equal(versionResponse.status, 200);
    const versionBody = await versionResponse.json() as { version: string; revision: string; questions: Question[] };
    assert.equal(versionBody.version, "V6");
    assert.deepEqual(versionBody.questions.map(({ id }: Question) => id), pk.exams.V6.map(({ id }) => id));
    assert.equal(versionBody.questions.length, 34);
    assert.ok(versionBody.questions.every((question: Question) => question.rationale && !(question.figures ?? []).some((figure) => figure.image)));
    assert.equal(fixture.rpcCalls.length, 1, "cold guest exam bank uses one scoped RPC");
    assert.deepEqual(fixture.rpcCalls[0].args, { course_id: "pharmacokinetics", exam_version: "V6" });

    const warmResponse = await request("?version=V6");
    assert.equal(warmResponse.status, 200);
    assert.equal(((await warmResponse.json()) as { revision: string }).revision, versionBody.revision);
    assert.equal(fixture.rpcCalls.length, 1, "warm guest exam bank hits the isolate cache");

    const poolResponse = await request("?pool=drills");
    assert.equal(poolResponse.status, 200);
    const poolBody = await poolResponse.json() as { questions: Question[] };
    const expectedPool = guestDrillPool(pk, Object.keys(pk.exams)).map(({ id }: Question) => id);
    assert.deepEqual(poolBody.questions.map(({ id }: Question) => id), expectedPool, "guest drill pool matches hydrated Supabase bank");
    assert.equal(fixture.rpcCalls.length, 2, "drill pool hydrates the full course bank once");
    assert.deepEqual(fixture.rpcCalls[1].args, { course_id: "pharmacokinetics", exam_version: null });

    const warmPool = await request("?pool=drills");
    assert.equal(warmPool.status, 200);
    assert.ok(fixture.rpcCalls.length === 2, "warm drill pool uses cached full bank");

    for (const query of ["?version=invalid", "?version=constructor", "?pool=unknown", "?pool=drills&version=V6"]) {
      const response = await request(query);
      assert.equal(response.status, 404, query);
    }
    assert.equal(fixture.rpcCalls.length, 2, "invalid guest bank queries stop before RPCs");
  }

  // 9. Hydrate preserves metadata on partial banks while guest flows tolerate missing versions.
  {
    const partialCourse = "fixture-partial-route-less";
    const q1 = makeQuestion("route-partial-q1");
    reset({
      rpc: async () => ({ data: { exams: { V1: [q1] }, drills: [] }, error: null }),
    });
    const slim = makeData({ V1: 1, V2: 1 }, [], true);
    const hydrated = await hydrateCourseData(partialCourse, slim);
    assert.deepEqual(hydrated.finalScope, slim.finalScope);
    assert.deepEqual(hydrated.examMeta, slim.examMeta);
    assert.deepEqual((await guestRevisions(partialCourse, slim, ["V1", "V2"])).V2, (await guestRevisions(partialCourse, slim, ["V1", "V2"])).V2);
  }

  // 10. COURSE meta helpers still work on slim metadata without loading banks.
  {
    const slimPk = slimOf(localCourse("pharmacokinetics"));
    reset();
    assert.deepEqual(courseExamVersions(slimPk), Object.keys(slimPk.examMeta ?? {}));
    assert.equal(courseExamMeta(slimPk).V6.total, 34);
    assert.equal(fixture.databaseCalls, 0);
  }

  console.log("Catalog loader checks passed: RPC, PostgREST fallback, dedupe, hydrated shortcuts, partial banks, slim Worker flows, report classification.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
