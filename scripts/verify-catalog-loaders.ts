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
  signal: AbortSignal | null;
};
type RpcResult = { data: unknown; error: { code?: string; message?: string } | null };
type StudyStatement = { sql: string; values: unknown[] };
type StudyResult = { results: Record<string, unknown>[]; meta: { changes: number }; success: boolean };
type BucketListOptions = { prefix?: string; cursor?: string };
type Fixture = {
  databaseCalls: number;
  studyDbCalls: number;
  rpcCalls: { name: string; args: Record<string, unknown>; signal: AbortSignal | null }[];
  selectCalls: SelectSpec[];
  evidenceCalls: { kind: "teaching" | "retrieve"; course: string; query: string; objectiveId?: string }[];
  ouCalls: { system: string; content: string; model: string }[];
  rpc: (name: string, args: Record<string, unknown>, signal: AbortSignal | null) => Promise<RpcResult>;
  select: (spec: SelectSpec) => Promise<RpcResult>;
  studyRows: Map<string, Record<string, unknown>>;
  studyAll: (sql: string, values: unknown[]) => StudyResult | Promise<StudyResult>;
  studyRun: (sql: string, values: unknown[]) => StudyResult;
  studyBatch: (statements: StudyStatement[]) => StudyResult[];
  bucketKeys: Set<string>;
  bucketHeadCalls: string[];
  bucketListCalls: BucketListOptions[];
  bucketPutCalls: string[];
  bucketListPageSize: number;
  onBucketList?: (options: BucketListOptions) => Promise<void> | void;
  retrieveEvidence: (scope: { course: string; data: CourseData }, query: string, objectiveId?: string) => Promise<unknown[]>;
  completeWithOu: (request: { system: string; content: string; model: string }) => Promise<{ text: string; meta: Record<string, unknown> }>;
};

function defaultStudyAll(): StudyResult {
  return { results: [], meta: { changes: 0 }, success: true };
}

function defaultStudyRun(): StudyResult {
  return { results: [], meta: { changes: 1 }, success: true };
}

function defaultStudyBatch(statements: StudyStatement[]): StudyResult[] {
  return statements.map(() => ({ results: [], meta: { changes: 0 }, success: true }));
}

const fixture: Fixture = {
  databaseCalls: 0,
  studyDbCalls: 0,
  rpcCalls: [],
  selectCalls: [],
  evidenceCalls: [],
  ouCalls: [],
  rpc: async () => { throw new Error("Unexpected catalog RPC call"); },
  select: async () => { throw new Error("Unexpected catalog PostgREST call"); },
  studyRows: new Map(),
  studyAll: defaultStudyAll,
  studyRun: defaultStudyRun,
  studyBatch: defaultStudyBatch,
  bucketKeys: new Set(),
  bucketHeadCalls: [],
  bucketListCalls: [],
  bucketPutCalls: [],
  bucketListPageSize: 1000,
  onBucketList: undefined,
  retrieveEvidence: async () => { throw new Error("Unexpected retrieveEvidence call"); },
  completeWithOu: async () => { throw new Error("Unexpected completeWithOu call"); },
};
(globalThis as typeof globalThis & { __catalogFixture: Fixture }).__catalogFixture = fixture;

function reset(next: Partial<Pick<Fixture, "rpc" | "select" | "studyAll" | "studyRun" | "studyBatch" | "onBucketList" | "retrieveEvidence" | "completeWithOu">> = {}) {
  fixture.databaseCalls = 0;
  fixture.studyDbCalls = 0;
  fixture.rpcCalls = [];
  fixture.selectCalls = [];
  fixture.evidenceCalls = [];
  fixture.ouCalls = [];
  fixture.studyRows = new Map();
  fixture.rpc = next.rpc ?? (async () => { throw new Error("Unexpected catalog RPC call"); });
  fixture.select = next.select ?? (async () => { throw new Error("Unexpected catalog PostgREST call"); });
  fixture.studyAll = next.studyAll ?? defaultStudyAll;
  fixture.studyRun = next.studyRun ?? defaultStudyRun;
  fixture.studyBatch = next.studyBatch ?? defaultStudyBatch;
  fixture.bucketHeadCalls = [];
  fixture.bucketListCalls = [];
  fixture.bucketPutCalls = [];
  fixture.bucketListPageSize = 1000;
  fixture.onBucketList = next.onBucketList;
  fixture.retrieveEvidence = next.retrieveEvidence ?? (async () => { throw new Error("Unexpected retrieveEvidence call"); });
  fixture.completeWithOu = next.completeWithOu ?? (async () => { throw new Error("Unexpected completeWithOu call"); });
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
      export { GET as fileGET } from "./app/api/finals/[course]/file/[document]/route";
      export { guestAttemptSkipsBank, guestDrillPool, guestRevisions, healthExamsUnavailable } from "./lib/finals/guest-bank";
      export { allFilesAvailable, fileAvailable, importPdf } from "./lib/finals/files";
      export { pdfObjectKey } from "./lib/finals/pdf-serving";
      export { isSharedQuestion } from "./lib/finals/question-subject";
      export { importGuestRecords } from "./lib/finals/guest-import";
      export { backfillPublicHealthScores, reconcileScore } from "./lib/finals/attempts";
      export { inspectQuestionReport, probeQuestionReport, retryQuestionReport } from "./lib/finals/question-reports";
      export { probeBuilderProfile } from "./lib/finals/custom-generator";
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
        builder.onResolve({ filter: /^\.\/corpus$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "corpus-stub", namespace: "catalog-fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\/ou-provider$/ }, (args) => {
          if (args.importer.includes("/lib/finals/")) return { path: "ou-provider-stub", namespace: "catalog-fixture" };
          return undefined;
        });
        builder.onResolve({ filter: /^\.\.\/\.\.\/data\/.*\.json$/ }, (args) => {
          if (args.path.endsWith("calculation-templates.json")) return undefined;
          return {
            path: path.resolve(args.resolveDir, args.path),
            namespace: "catalog-data",
          };
        });
        builder.onLoad({ filter: /.*/, namespace: "catalog-data" }, (args) => {
          if (args.path.endsWith("edition-pages.json")) return { contents: "export default {};", loader: "js" };
          if (args.path.endsWith("public-health-policy.json")) {
            return {
              contents: JSON.stringify({
                documents: [], pages: [], objectives: [], exams: {}, drills: [], examMeta: {}, inactive: true,
              }),
              loader: "json",
            };
          }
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
                  let signal = null;
                  const builder = {
                    abortSignal(nextSignal) { signal = nextSignal; return builder; },
                    then(resolve, reject) {
                      current.rpcCalls.push({ name, args, signal });
                      return Promise.resolve(current.rpc(name, args, signal)).then(resolve, reject);
                    },
                  };
                  return builder;
                },
                from(table) {
                  const spec = { table, columns: "*", eq: [], order: [], range: null, signal: null };
                  const builder = {
                    select(columns) { spec.columns = columns; return builder; },
                    eq(column, value) { spec.eq.push([column, value]); return builder; },
                    order(column) { spec.order.push(column); return builder; },
                    range(from, to) { spec.range = [from, to]; return builder; },
                    abortSignal(nextSignal) { spec.signal = nextSignal; return builder; },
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
            export const config = {
              OU_LITELLM_API_KEY: "fixture-key",
              GUIDED_LEARNING_TEXT_MODEL: "fixture-primary",
              GUIDED_LEARNING_TEXT_ALTERNATE: "fixture-alternate",
            };
            export function bucket() {
              const current = fixture();
              return {
                async head(key) {
                  current.bucketHeadCalls.push(key);
                  return current.bucketKeys.has(key) ? { key } : null;
                },
                async list(options = {}) {
                  current.bucketListCalls.push(options);
                  if (current.onBucketList) await current.onBucketList(options);
                  const prefix = options.prefix ?? "";
                  const matching = [...current.bucketKeys].filter((key) => key.startsWith(prefix)).sort();
                  const start = options.cursor ? Number(options.cursor) : 0;
                  const end = start + current.bucketListPageSize;
                  const slice = matching.slice(start, end);
                  const truncated = end < matching.length;
                  return truncated
                    ? { objects: slice.map((key) => ({ key })), truncated: true, cursor: String(end) }
                    : { objects: slice.map((key) => ({ key })), truncated: false };
                },
                async put(key, value) {
                  if (value && typeof value.getReader === "function") {
                    const reader = value.getReader();
                    try {
                      while (!(await reader.read()).done) {}
                    } finally {
                      reader.releaseLock();
                    }
                  }
                  current.bucketPutCalls.push(key);
                  current.bucketKeys.add(key);
                },
              };
            }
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
              const current = fixture();
              current.studyDbCalls++;
              return {
                prepare(sql) {
                  const statement = {
                    sql,
                    values: [],
                    bind(...args) { statement.values = args; return statement; },
                    all: async () => current.studyAll(sql, statement.values),
                    first: async (column) => {
                      const row = (await current.studyAll(sql, statement.values)).results[0] ?? null;
                      return column ? (row?.[column] ?? null) : row;
                    },
                    run: async () => current.studyRun(sql, statement.values),
                  };
                  return statement;
                },
                batch: async (items) => current.studyBatch(items.map((item) => ({ sql: item.sql, values: item.values }))),
              };
            }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^corpus-stub$/, namespace: "catalog-fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__catalogFixture;
            export async function questionTeachingPages(scope, _sources, query) {
              fixture().evidenceCalls.push({ kind: "teaching", course: scope.course, query });
              return [];
            }
            export async function retrieveEvidence(scope, query, objectiveId) {
              fixture().evidenceCalls.push({ kind: "retrieve", course: scope.course, query, objectiveId });
              return fixture().retrieveEvidence(scope, query, objectiveId);
            }
            export async function verifyTeachingQuote() { return true; }
            export async function lecturePages() { return []; }
          `,
          loader: "js",
        }));
        builder.onLoad({ filter: /^ou-provider-stub$/, namespace: "catalog-fixture" }, () => ({
          contents: `
            const fixture = () => globalThis.__catalogFixture;
            export class OuError extends Error {
              constructor(kind, message, extra = {}) {
                super(message);
                this.kind = kind;
                Object.assign(this, extra);
              }
            }
            export function ouBytes(text) { return new TextEncoder().encode(text).length; }
            export function parseOuJson(text) { return JSON.parse(text); }
            export async function completeWithOu(request) {
              fixture().ouCalls.push({ system: request.system, content: request.content, model: request.model });
              return fixture().completeWithOu(request);
            }
          `,
          loader: "js",
        }));
      },
    },
  ],
});

type CatalogModule = {
  BANK_FETCH_TIMEOUT_MS: number;
  loadCourseBank(course: string, data?: CourseData, options?: { timeoutMs?: number }): Promise<{ exams: Record<string, Question[]>; drills: Question[] }>;
  loadCourseExam(course: string, version: string, data?: CourseData, options?: { timeoutMs?: number }): Promise<Question[] | undefined>;
  hydrateCourseData(course: string, data: CourseData, options?: { timeoutMs?: number }): Promise<CourseData>;
  loadAllQuestions(course: string, data?: CourseData): Promise<Question[]>;
  loadQuestionBank(course: string, data?: CourseData): Promise<Question[]>;
  loadDrillPool(course: string, data: CourseData): Promise<Question[]>;
  loadResolveQuestions(course: string, data: CourseData, ids: string[], version?: string | null): Promise<Question[]>;
  loadDrillQuestions(course: string, data: CourseData, objective: string, count?: number, progress?: ReadonlyMap<string, boolean>): Promise<Question[]>;
  courseExamMeta(data: Pick<CourseData, "exams" | "examMeta">): Record<string, { total: number; written: number }>;
  courseExamVersions(data: Pick<CourseData, "exams" | "examMeta">): string[];
  isInactiveCourseStub(data?: Partial<CourseData>): boolean;
  runWithCatalogRequestScope<T>(fn: () => T): T;
  findCourse(id: string): { id: string; data: CourseData } | undefined;
  drillPool(data: CourseData): Question[];
  allQuestions(data: CourseData): Question[];
  guestBankGET(request: Request, context: { params: Promise<{ course: string }> }): Promise<Response>;
  fileGET(request: Request, context: { params: Promise<{ course: string; document: string }> }): Promise<Response>;
  guestAttemptSkipsBank(params: { attemptId?: string | null; section?: string | null; result?: string | null }): boolean;
  guestDrillPool(data: CourseData, versions: string[]): Question[];
  guestRevisions(course: string, data: CourseData, versions: string[]): Promise<Record<string, string>>;
  healthExamsUnavailable(course: string, data: CourseData): Promise<boolean>;
  allFilesAvailable(course: string, documents: CourseData["documents"]): Promise<boolean>;
  fileAvailable(course: string, document: CourseData["documents"][number]): Promise<boolean>;
  importPdf(course: string, document: CourseData["documents"][number], request: Request): Promise<void>;
  pdfObjectKey(course: string, document: Pick<CourseData["documents"][number], "id" | "sha256">): string;
  isSharedQuestion(drills: Question[], exams: Question[], questionId: string): boolean;
  importGuestRecords(userId: string, value: unknown): Promise<{ acknowledgedIds: string[] }>;
  backfillPublicHealthScores(cursor?: string): Promise<{ updated: number; scanned: number; next: string | null }>;
  reconcileScore(
    scope: { user: string; course: string; data: CourseData; customOnly?: boolean },
    row: {
      id: string; version: string | null; custom_exam_id: string | null; title: string; mode: "exam" | "study";
      created_at: number; updated_at: number; deadline: number | null; submitted_at: number | null;
      score: number | null; revision: number; state: string;
    },
    grading?: { questions: Question[]; revisions: Record<string, string> },
  ): Promise<{ score: number | null; revision: number }>;
  inspectQuestionReport(id: string): Promise<unknown>;
  probeQuestionReport(user: string): Promise<{ verified: boolean }>;
  retryQuestionReport(id: string): Promise<{ id: string; status: string; detail: string | null }>;
  probeBuilderProfile(
    user: string, profileName: "primary" | "alternate", signal: AbortSignal, clientIp?: string, cycle?: number,
  ): Promise<{ profile: string; valid: boolean; stages: string[]; streak: number; eligible: boolean }>;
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
  isInactiveCourseStub,
  runWithCatalogRequestScope,
  findCourse,
  drillPool,
  allQuestions,
  guestBankGET,
  fileGET,
  guestAttemptSkipsBank,
  guestDrillPool,
  guestRevisions,
  healthExamsUnavailable,
  allFilesAvailable,
  fileAvailable,
  importPdf,
  pdfObjectKey,
  isSharedQuestion,
  importGuestRecords,
  backfillPublicHealthScores,
  reconcileScore,
  inspectQuestionReport,
  probeQuestionReport,
  retryQuestionReport,
  probeBuilderProfile,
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

function installGuestImportStudyDb() {
  fixture.studyBatch = (statements) => {
    for (const { sql, values } of statements) {
      if (/^\s*INSERT INTO finals_attempts\b/i.test(sql)) {
        const [
          id, user_id, course, version, title, mode, created_at, updated_at,
          deadline, submitted_at, score, revision, state, review_synced,
        ] = values;
        const key = String(id);
        if (!fixture.studyRows.has(key)) {
          fixture.studyRows.set(key, {
            id, user_id, course, version, title, mode, created_at, updated_at,
            deadline, submitted_at, score, revision, state, review_synced,
          });
        }
      }
    }
    return statements.map(() => ({ results: [], meta: { changes: 1 }, success: true }));
  };
  fixture.studyAll = (sql, values) => {
    if (/FROM finals_attempts\b/i.test(sql) && /WHERE user_id=\? AND id IN/i.test(sql)) {
      const [userId, ...ids] = values;
      const results = ids.flatMap((id) => {
        const row = fixture.studyRows.get(String(id));
        if (!row || row.user_id !== userId) return [];
        const rest = { ...row };
        delete rest.user_id;
        return [rest];
      });
      return { results, meta: { changes: 0 }, success: true };
    }
    return { results: [], meta: { changes: 0 }, success: true };
  };
}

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
    assert.match(inactive.code, /inactive:\s*true/, "default Worker stub carries explicit inactive marker");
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
    const results = await runWithCatalogRequestScope(() =>
      Promise.all(Array.from({ length: 20 }, () => loadCourseExam(course, "V1", slim))));
    assert.equal(calls, 1, "20 parallel loadCourseExam calls in one request issue one RPC");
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
    const banks = await runWithCatalogRequestScope(() =>
      Promise.all(Array.from({ length: 20 }, () => loadCourseBank(bankCourse, makeData({ V1: 1 })))));
    assert.equal(calls, 1, "20 parallel loadCourseBank calls in one request issue one RPC");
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
    const [drills, bank] = await runWithCatalogRequestScope(() => Promise.all([
      loadDrillPool(reportCourse, makeData({ V1: 1 })),
      loadAllQuestions(reportCourse, makeData({ V1: 1 })),
    ]));
    assert.equal(calls, 1, "question report loaders share one in-flight bank RPC per request");
    assert.deepEqual(drills.map(({ id }: Question) => id), ["parallel-q1", "parallel-drill"]);
    assert.deepEqual(bank.map(({ id }: Question) => id), ["parallel-q1"]);

    // Two concurrent request scopes must not share pending promises or failures.
    const isolatedCourse = "fixture-concurrent-requests";
    let isolatedCalls = 0;
    reset({
      rpc: async () => {
        const call = ++isolatedCalls;
        await sleep(25);
        if (call === 1) throw new Error("request A failure");
        return { data: { exams: { V1: [q1] }, drills: [] }, error: null };
      },
    });
    const requestA = runWithCatalogRequestScope(() => loadCourseBank(isolatedCourse, makeData({ V1: 1 })));
    const requestB = runWithCatalogRequestScope(() => loadCourseBank(isolatedCourse, makeData({ V1: 1 })));
    const [settledA, settledB] = await Promise.allSettled([requestA, requestB]);
    assert.equal(isolatedCalls, 2, "concurrent requests issue separate in-flight RPCs");
    assert.equal(settledA.status, "rejected", "request A keeps its own failure");
    assert.equal(settledB.status, "fulfilled", "request B is not affected by request A's failure");
    assert.equal(settledB.status === "fulfilled" ? settledB.value.exams.V1[0].id : "", q1.id);

    // Two successful concurrent request scopes also stay isolated (no cross-request promise sharing).
    const separateCourse = "fixture-separate-requests";
    let separateCalls = 0;
    reset({
      rpc: async () => {
        separateCalls++;
        await sleep(25);
        return { data: { exams: { V1: [q1] }, drills: [] }, error: null };
      },
    });
    const [separateA, separateB] = await Promise.all([
      runWithCatalogRequestScope(() => loadCourseBank(separateCourse, makeData({ V1: 1 }))),
      runWithCatalogRequestScope(() => loadCourseBank(separateCourse, makeData({ V1: 1 }))),
    ]);
    assert.equal(separateCalls, 2, "two concurrent request scopes do not share a pending promise");
    assert.notEqual(separateA, separateB, "each request receives its own bank resolution");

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
    await assert.rejects(() => runWithCatalogRequestScope(() => loadCourseBank(retryCourse, makeData({ V1: 1 }))), /temporary catalog failure/);
    shouldFail = false;
    const recovered = await runWithCatalogRequestScope(() => loadCourseBank(retryCourse, makeData({ V1: 1 })));
    assert.equal(calls, 2, "failed in-flight request is cleared and retried");
    assert.equal(recovered.exams.V1[0].id, q1.id);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 61_000;
      await runWithCatalogRequestScope(() => loadCourseBank(retryCourse, makeData({ V1: 1 })));
      assert.equal(calls, 2, "bank cache stays warm past 60s under 5-minute TTL");
      Date.now = () => realNow() + 301_000;
      await runWithCatalogRequestScope(() => loadCourseBank(retryCourse, makeData({ V1: 1 })));
    } finally {
      Date.now = realNow;
    }
    assert.equal(calls, 3, "expired bank cache refetches after 5-minute TTL");
  }

  // 5b. Guest import preloads one course bank per unique course for a 20-record batch.
  {
    const biotech = localCourse("pharmaceutical-biotechnology");
    const versions = Object.keys(biotech.exams);
    const now = Date.now();
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        assert.equal(args.course_id, "pharmaceutical-biotechnology");
        assert.equal(args.exam_version, null, "guest import preloads full course bank");
        return { data: { exams: biotech.exams, drills: biotech.drills ?? [] }, error: null };
      },
    });
    installGuestImportStudyDb();
    const records = Array.from({ length: 20 }, (_, index) => ({
      id: crypto.randomUUID(),
      course: "pharmaceutical-biotechnology",
      version: versions[index % versions.length],
      mode: index % 2 ? "study" : "exam",
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
      deadline: null,
      submittedAt: null,
      answers: {},
      flags: [],
      checked: [],
      cursor: 0,
    }));
    const imported = await importGuestRecords("alice", { version: 1, records });
    assert.equal(fixture.rpcCalls.length, 1, "guest import preloads one bank RPC for a 20-record batch");
    assert.deepEqual(imported.acknowledgedIds, records.map(({ id }) => id));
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

  // 8b. Default Worker inactive-course stub stays unavailable without catalog RPCs.
  {
    const phpFull = localCourse("public-health-policy");
    const phpStub = findCourse("public-health-policy")?.data;
    assert.ok(phpStub, "fixture catalog contains public-health-policy");
    assert.equal(isInactiveCourseStub(phpStub), true, "default Worker fixture marks public-health-policy inactive");
    assert.deepEqual(phpStub.documents, [], "default Worker stub has empty metadata");
    const legacyEmptyStub: CourseData = {
      documents: [], pages: [], objectives: [], exams: {}, drills: [], examMeta: {},
    };
    assert.equal(isInactiveCourseStub(legacyEmptyStub), true, "empty metadata stub shape is guarded without flag");
    reset();
    assert.deepEqual(await loadCourseBank("public-health-policy", phpStub), { exams: {}, drills: [] });
    assert.deepEqual(await loadCourseBank("public-health-policy", legacyEmptyStub), { exams: {}, drills: [] });
    assert.equal(await loadCourseExam("public-health-policy", "V1", phpStub), undefined);
    assert.equal(await hydrateCourseData("public-health-policy", phpStub), phpStub);
    assert.deepEqual(await loadAllQuestions("public-health-policy", phpStub), []);
    assert.deepEqual(await loadQuestionBank("public-health-policy", phpStub), []);
    assert.deepEqual(await loadDrillPool("public-health-policy", phpStub), []);
    assert.deepEqual(await loadDrillQuestions("public-health-policy", phpStub, "mixed", 10), []);
    assert.deepEqual(await guestRevisions("public-health-policy", phpStub, []), {});
    const inactiveRevisions = await guestRevisions("public-health-policy", phpStub, ["V1"]);
    assert.ok(inactiveRevisions.V1 && inactiveRevisions.V1.length === 64, "inactive revisions use empty digest without study db");
    assert.equal(fixture.databaseCalls, 0, "inactive stub loads no Supabase data");
    assert.equal(fixture.studyDbCalls, 0, "inactive stub guest revisions skip study db");
    const inactivePool = await guestBankGET(
      new Request("http://localhost/api/finals/public-health-policy/guest-bank?pool=drills"),
      { params: Promise.resolve({ course: "public-health-policy" }) },
    );
    assert.equal(inactivePool.status, 404, "default Worker guest-bank rejects stripped inactive course");
    assert.equal(fixture.databaseCalls, 0, "inactive guest-bank rejects before catalog RPC");
    assert.equal(fixture.studyDbCalls, 0, "inactive guest-bank rejects before study db");

    // Active slim metadata (INCLUDE_INACTIVE_COURSES build) and full Node data still work.
    const activeSlim = slimOf(phpFull);
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        assert.equal(args.course_id, "public-health-policy");
        assert.equal(args.exam_version, null);
        return { data: { exams: phpFull.exams, drills: phpFull.drills ?? [] }, error: null };
      },
    });
    const activeBank = await runWithCatalogRequestScope(() => loadCourseBank("public-health-policy", activeSlim));
    assert.deepEqual(Object.keys(activeBank.exams), Object.keys(phpFull.exams), "active slim metadata loads full bank");
    assert.equal(fixture.rpcCalls.length, 1);
    const stillInactive = await loadCourseBank("public-health-policy", phpStub);
    assert.deepEqual(stillInactive, { exams: {}, drills: [] }, "inactive stub guard wins over cached bank");
    assert.equal(fixture.rpcCalls.length, 1, "inactive stub does not issue RPC even after active cache");
    reset();
    const nodeExam = await loadCourseExam("public-health-policy", "V1", phpFull);
    assert.deepEqual(nodeExam, phpFull.exams.V1, "full local Node data remains hydrated");
    assert.equal(fixture.databaseCalls, 0);
  }

  // 8c. Default Worker admin probes target active courses and stubbed course paths fail fast.
  {
    const phpFull = localCourse("public-health-policy");
    const phpStub = findCourse("public-health-policy")?.data;
    assert.ok(phpStub && isInactiveCourseStub(phpStub), "public-health-policy is stubbed in default Worker fixture");

    // backfillPublicHealthScores fails fast with HTTP 503 without touching DB.
    reset();
    await assert.rejects(
      () => backfillPublicHealthScores(),
      (error: unknown) => error instanceof Error && "status" in error && (error as { status?: number }).status === 503,
      "backfillPublicHealthScores rejects with HTTP 503 when public-health-policy is stubbed",
    );
    assert.equal(fixture.databaseCalls, 0, "stubbed backfill skips Supabase");
    assert.equal(fixture.studyDbCalls, 0, "stubbed backfill skips study DB");

    // reconcileScore leaves null scores untouched when questionIds is non-empty and questions is empty.
    reset();
    const nullScoreRow = {
      id: crypto.randomUUID(),
      version: "V1",
      custom_exam_id: null,
      title: "Older result",
      mode: "exam" as const,
      created_at: 1,
      updated_at: 2,
      deadline: null,
      submitted_at: 2,
      score: null,
      revision: 3,
      state: JSON.stringify({
        questionIds: ["php-v1-q11"],
        answers: { "php-v1-q11": "C" },
        flags: [],
        checked: [],
        cursor: 0,
      }),
    };
    const untouched = await reconcileScore(
      { user: "learner", course: "public-health-policy", data: phpStub },
      nullScoreRow,
      { questions: [], revisions: {} },
    );
    assert.equal(untouched, nullScoreRow, "reconcileScore returns row unchanged when questions cannot be resolved");
    assert.equal(untouched.score, null, "null score is never zeroed on empty questions");
    assert.equal(fixture.studyDbCalls, 0, "reconcileScore does not write to DB when questions are empty");

    // reconcileScore preserves state.snapshot grading even when the course is stubbed.
    const phpQ11 = phpFull.exams.V1.find((q) => q.id === "php-v1-q11");
    assert.ok(phpQ11, "public-health-policy fixture contains php-v1-q11");
    let updatedScore: number | null = null;
    reset({
      studyAll: (sql, values) => {
        if (/UPDATE finals_attempts SET score=\?/i.test(sql)) {
          updatedScore = Number(values[0]);
          return {
            results: [{ ...snapshotRow, score: updatedScore, revision: snapshotRow.revision + 1 }],
            meta: { changes: 1 },
            success: true,
          };
        }
        return { results: [], meta: { changes: 0 }, success: true };
      },
    });
    const snapshotRow = {
      ...nullScoreRow,
      id: crypto.randomUUID(),
      state: JSON.stringify({
        questionIds: [phpQ11.id],
        answers: { [phpQ11.id]: "C" },
        flags: [],
        checked: [],
        cursor: 0,
        snapshot: [{ ...phpQ11, answer: "B" }],
      }),
    };
    const gradedSnapshot = await reconcileScore(
      { user: "learner", course: "public-health-policy", data: phpStub },
      snapshotRow,
    );
    assert.equal(updatedScore, 1, "reconcileScore still grades historical state.snapshot on stubbed course");
    assert.equal(gradedSnapshot.score, 1);

    // processReport (via retryQuestionReport) and inspectQuestionReport guard against stubbed courses.
    const reportRow = {
      id: crypto.randomUUID(),
      course: "public-health-policy",
      subject: "",
      question_id: "php-v1-q11",
      reporter_id: "learner",
      attempt_id: crypto.randomUUID(),
      based_on: "php-v1-q11-key-c",
      category: "answer_key",
      status: "pending",
      lease: null as string | null,
      detail: null as string | null,
      updated_at: 1,
    };
    reset({
      studyAll: (sql, values) => {
        if (/SELECT \* FROM finals_question_reports WHERE id=\?/i.test(sql)) {
          return { results: [{ ...reportRow }], meta: { changes: 0 }, success: true };
        }
        if (/UPDATE finals_question_reports SET lease=\?/i.test(sql)) {
          reportRow.lease = String(values[0]);
          reportRow.status = "reviewing";
          return { results: [{ id: reportRow.id }], meta: { changes: 1 }, success: true };
        }
        return { results: [], meta: { changes: 0 }, success: true };
      },
      studyRun: (sql, values) => {
        if (/UPDATE finals_question_reports SET status=\?,detail=\?/i.test(sql)) {
          reportRow.status = String(values[0]);
          reportRow.detail = String(values[1]);
          reportRow.lease = null;
        }
        return { results: [], meta: { changes: 1 }, success: true };
      },
    });
    const retried = await retryQuestionReport(reportRow.id);
    assert.equal(retried.status, "needs_owner", "processReport returns needs_owner for stubbed course");
    assert.equal(retried.detail, "Course material is unavailable.");
    assert.equal(fixture.evidenceCalls.length, 0, "stubbed processReport skips evidence retrieval");
    assert.equal(fixture.ouCalls.length, 0, "stubbed processReport skips LiteLLM");

    await assert.rejects(
      () => inspectQuestionReport(reportRow.id),
      (error: unknown) => error instanceof Error && "status" in error && (error as { status?: number }).status === 404,
      "inspectQuestionReport throws HTTP 404 for stubbed course",
    );

    // probeQuestionReport targets active course pharmacy-practice-iii and recovers question.answer.
    const pp3Full = localCourse("pharmacy-practice-iii");
    const pp3TeachingDoc = pp3Full.documents.find((doc) => !["exam", "exam-key", "assignment-key", "scope-guide"].includes(doc.kind));
    assert.ok(pp3TeachingDoc, "pharmacy-practice-iii has teaching documents");
    const probePassage = "Course reference passage supporting the single verified multiple-choice answer option cleanly.";
    let probedStem = "";
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        assert.equal(args.course_id, "pharmacy-practice-iii", "probeQuestionReport targets active pharmacy-practice-iii");
        return { data: { exams: pp3Full.exams, drills: pp3Full.drills ?? [] }, error: null };
      },
      retrieveEvidence: async (scope) => {
        assert.equal(scope.course, "pharmacy-practice-iii");
        return [{
          id: "S1",
          source: { documentId: pp3TeachingDoc.id, page: 1, label: pp3TeachingDoc.title + " · p. 1" },
          text: probePassage,
        }];
      },
      completeWithOu: async (request) => {
        const pack = JSON.parse(request.content) as { stem: string; choices: string[] };
        probedStem = pack.stem;
        const matched = drillPool(pp3Full).find((q) => q.stem === pack.stem);
        assert.ok(matched?.answer, "probed question comes from active drill pool with a valid answer");
        return {
          text: JSON.stringify({
            verdict: "supported",
            choice: matched.answer,
            rationale: "The teaching passage directly establishes the correct answer.",
            existingRationaleSupported: true,
            citations: [{ id: "S1", quote: probePassage.slice(0, 60) }],
          }),
          meta: {},
        };
      },
    });
    const probeResult = await probeQuestionReport("owner");
    assert.deepEqual(probeResult, { verified: true }, "probeQuestionReport succeeds on active course under default Worker stub");
    assert.ok(probedStem.length > 0, "probeQuestionReport sent a question stem to verification judges");
    assert.equal(fixture.ouCalls.length, 2, "probeQuestionReport ran both verification judges");

    // probeBuilderProfile cycle 2 targets pharmacy-practice-iii instead of stubbed public-health-policy.
    const builderPassage = "Clinical documentation establishes continuity of care and supports pharmacy team communication across visits.";
    reset({
      retrieveEvidence: async (scope, _query, objectiveId) => {
        assert.equal(scope.course, "pharmacy-practice-iii", "builder canary cycle 2 targets pharmacy-practice-iii");
        assert.equal(objectiveId, pp3Full.objectives[0].id, "builder canary cycle 2 uses pharmacy-practice-iii first objective");
        return [{
          id: "S1",
          source: { documentId: pp3TeachingDoc.id, page: 1, label: pp3TeachingDoc.title + " · p. 1" },
          text: builderPassage,
        }];
      },
      completeWithOu: async (request) => {
        const payload = JSON.parse(request.content) as { task?: string; items?: unknown[]; evidence?: unknown[] };
        if (payload.task?.startsWith("Write 1 original four-option applied question")) {
          return {
            text: JSON.stringify({
              items: [{
                stem: "Which outcome is directly supported by structured clinical documentation during pharmacist follow-up?",
                options: ["Continuity of care across visits", "Eliminating medication reconciliation", "Replacing verbal handoffs entirely", "Avoiding EHR updates"],
                answer: 0,
                citation: "S1",
              }],
            }),
            meta: {},
          };
        }
        if (payload.task?.startsWith("Solve this question independently")) {
          return {
            text: JSON.stringify({
              items: [{ i: 0, answer: "A", quote: builderPassage.slice(0, 60) }],
            }),
            meta: {},
          };
        }
        if (payload.task?.startsWith("Write 1 original four-option applied foundational PharmD question")) {
          return {
            text: JSON.stringify({
              items: [{
                stem: "During a patient care transition, which documentation practice best supports medication safety?",
                options: ["Recording accurate medication changes", "Omitting allergy updates", "Using unstandardized abbreviations", "Delaying chart entry indefinitely"],
                answer: 0,
              }],
            }),
            meta: {},
          };
        }
        return {
          text: JSON.stringify({
            items: [{
              i: 0,
              decision: "verified",
              answer: "A",
              confidence: 0.98,
              rationale: "Recording accurate medication changes directly supports patient safety during care transitions.",
            }],
          }),
          meta: {},
        };
      },
    });
    const builderCanary = await probeBuilderProfile("owner", "primary", AbortSignal.timeout(5_000), undefined, 2);
    assert.equal(builderCanary.valid, true, "builder canary cycle 2 passes on pharmacy-practice-iii");
    assert.deepEqual(builderCanary.stages, ["course-proposal", "course-verification", "knowledge-proposal", "knowledge-verification"]);
    assert.ok(fixture.evidenceCalls.some((call) => call.course === "pharmacy-practice-iii"), "builder canary retrieved pharmacy-practice-iii evidence");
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

  // 10b. Default Worker stripped-course guest import returns the unavailable-exam path.
  {
    reset();
    const now = Date.now();
    const phpRecord = {
      id: crypto.randomUUID(), course: "public-health-policy", version: "V1", mode: "exam",
      createdAt: now - 1_000, updatedAt: now, deadline: null, submittedAt: null,
      answers: {}, flags: [], checked: [], cursor: 0,
    };
    await assert.rejects(
      () => importGuestRecords("alice", { version: 1, records: [phpRecord] }),
      (error: unknown) => error instanceof Error && "status" in error &&
        (error as { status?: number }).status === 422 && /unavailable exam/.test(error.message),
    );
    assert.equal(fixture.databaseCalls, 0, "stripped inactive guest import skips catalog RPC");
    assert.equal(fixture.studyDbCalls, 0, "stripped inactive guest import rejects before study db");
  }

  // 11. Migration 0009 shape and service_role-only grants.
  {
    const migration = readFileSync(path.join(root, "supabase/migrations/202612180009_catalog_read_rpc.sql"), "utf8");
    assert.match(migration, /create or replace function public\.course_question_bank\s*\(\s*course_id text,\s*exam_version text default null\s*\)/i);
    assert.match(migration, /returns jsonb/i);
    assert.match(migration, /language sql/i);
    assert.match(migration, /stable/i);
    assert.match(migration, /from public\.practice_exams e/i);
    assert.match(migration, /select jsonb_agg\(pq\.payload order by pq\.ordinal\)[\s\S]*from public\.practice_questions pq/i);
    assert.match(migration, /select jsonb_agg\(d\.payload order by d\.ordinal\)[\s\S]*from public\.drills d/i);
    assert.match(migration, /revoke all on function public\.course_question_bank\(text, text\) from public, anon, authenticated/i);
    assert.match(migration, /grant execute on function public\.course_question_bank\(text, text\) to service_role/i);
    assert.doesNotMatch(migration, /grant execute[^;]*(?:to|,)\s*(?:public|anon|authenticated)\b/i);
  }

  // 12. Health Module R2 prefix listing cache, pagination, positive fileAvailable cache, and importPdf invalidation.
  {
    const healthCourse = "pharmaceutical-care-i-health-module";
    const healthSlim = findCourse(healthCourse)?.data;
    assert.ok(healthSlim, "health module exists in slim catalog");
    const examDocs = healthSlim.documents.filter((doc) => doc.kind === "exam" || doc.kind === "exam-key");
    assert.equal(examDocs.length, 20, "health module has 20 exam and exam-key PDFs");

    const missingDoc = examDocs[0];
    const missingBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
    const missingHash = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", missingBytes)),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    const syntheticMissingDoc = { ...missingDoc, bytes: missingBytes.byteLength, sha256: missingHash };
    const healthDataWithSynthetic: CourseData = {
      ...healthSlim,
      documents: healthSlim.documents.map((doc) => (doc.id === missingDoc.id ? syntheticMissingDoc : doc)),
    };

    fixture.bucketKeys = new Set(examDocs.slice(1).map((doc) => pdfObjectKey(healthCourse, doc)));
    reset();
    assert.equal(await healthExamsUnavailable(healthCourse, healthDataWithSynthetic), true, "missing one PDF marks health exams unavailable");
    assert.equal(fixture.bucketListCalls.length, 1, "cold healthExamsUnavailable uses 1 bucket().list() call");
    assert.equal(fixture.bucketHeadCalls.length, 0, "healthExamsUnavailable issues 0 bucket().head() calls");
    assert.equal(fixture.bucketListCalls[0].prefix, `finals/${healthCourse}/`);

    // Repeated call within negative TTL (30s) uses 0 R2 calls.
    assert.equal(await healthExamsUnavailable(healthCourse, healthDataWithSynthetic), true);
    assert.equal(fixture.bucketListCalls.length, 1, "warm negative cache issues 0 R2 calls");
    assert.equal(fixture.bucketHeadCalls.length, 0);

    // Negative cache expires after 30s and rechecks R2.
    const realNowForNeg = Date.now;
    try {
      Date.now = () => realNowForNeg() + 31_000;
      assert.equal(await healthExamsUnavailable(healthCourse, healthDataWithSynthetic), true);
      assert.equal(fixture.bucketListCalls.length, 2, "expired negative cache rechecks R2 after 30s");
    } finally {
      Date.now = realNowForNeg;
    }

    // Positive fileAvailable for a discovered key hits cache with 0 head() calls.
    assert.equal(await fileAvailable(healthCourse, examDocs[1]), true);
    assert.equal(fixture.bucketHeadCalls.length, 0, "fileAvailable hits positive cache populated by list()");

    // Standalone fileAvailable caches positive head() results by content-addressed key.
    const extraDoc = { ...examDocs[1], id: "standalone-doc", sha256: "b".repeat(64) };
    fixture.bucketKeys.add(pdfObjectKey("pharmacokinetics", extraDoc));
    assert.equal(await fileAvailable("pharmacokinetics", extraDoc), true);
    assert.equal(fixture.bucketHeadCalls.length, 1, "cold fileAvailable calls bucket().head() once");
    assert.equal(await fileAvailable("pharmacokinetics", extraDoc), true);
    assert.equal(fixture.bucketHeadCalls.length, 1, "warm positive fileAvailable skips bucket().head()");

    // importPdf invalidates the negative course availability cache immediately.
    await importPdf(
      healthCourse,
      syntheticMissingDoc,
      new Request("http://localhost/upload", {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: missingBytes,
      }),
    );
    assert.equal(fixture.bucketPutCalls.length, 1, "importPdf writes verified PDF to R2");
    assert.equal(await healthExamsUnavailable(healthCourse, healthDataWithSynthetic), false, "importPdf invalidates negative availability cache");
    assert.equal(fixture.bucketListCalls.length, 3, "post-import check performs 1 fresh list() call");
    assert.equal(await healthExamsUnavailable(healthCourse, healthDataWithSynthetic), false);
    assert.equal(fixture.bucketListCalls.length, 3, "warm positive cache issues 0 R2 calls");

    // Paginated list() collects all pages when truncated.
    const pagedCourse = "fixture-paged-course";
    const pagedDocs = [
      { ...missingDoc, id: "p1", sha256: "1".repeat(64) },
      { ...missingDoc, id: "p2", sha256: "2".repeat(64) },
      { ...missingDoc, id: "p3", sha256: "3".repeat(64) },
    ];
    fixture.bucketKeys = new Set(pagedDocs.map((doc) => pdfObjectKey(pagedCourse, doc)));
    reset();
    fixture.bucketListPageSize = 2;
    assert.equal(await allFilesAvailable(pagedCourse, pagedDocs), true, "paginated bucket().list() finds keys across pages");
    assert.equal(fixture.bucketListCalls.length, 2, "paginated list() follows cursor until truncated is false");
  }

  // 13. All 5 active courses stay resident in bankCache and guestRevisions reuses WeakMap digests.
  {
    const activeIds = [
      "pharmacy-practice-iii",
      "pharmacokinetics",
      "pharmaceutical-biotechnology",
      "pharmaceutical-care-i-health-module",
      "principles-of-drug-action-ii",
    ];
    const fullByCourse = Object.fromEntries(activeIds.map((id) => [id, localCourse(id)]));
    const realNow = Date.now;
    const clockOffset = 600_000;
    const rpcByCourse = new Map<string, number>();
    reset({
      rpc: async (name, args) => {
        assert.equal(name, "course_question_bank");
        const id = String(args.course_id);
        rpcByCourse.set(id, (rpcByCourse.get(id) ?? 0) + 1);
        const raw = fullByCourse[id];
        return { data: { exams: raw.exams, drills: raw.drills ?? [] }, error: null };
      },
    });
    const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
    let digestCalls = 0;
    try {
      // Advance clock past earlier tests so all 5 active courses start cold.
      Date.now = () => realNow() + clockOffset;
      for (const id of activeIds) {
        const slim = findCourse(id)?.data;
        assert.ok(slim);
        const bank = await loadCourseBank(id, slim);
        assert.ok(Object.keys(bank.exams).length > 0, `${id} bank loaded`);
      }
      assert.equal(fixture.rpcCalls.length, 5, "cold pass loads each of the 5 active courses once");

      // Second pass across all 5 courses must hit bankCache with 0 evictions.
      for (const id of activeIds) {
        const slim = findCourse(id)?.data;
        assert.ok(slim);
        await loadCourseBank(id, slim);
      }
      assert.equal(fixture.rpcCalls.length, 5, "all 5 active courses stay resident in bankCache with 0 evictions");

      // Prime WeakMap revision digests for all 5 courses.
      for (const id of activeIds) {
        const slim = findCourse(id)?.data;
        assert.ok(slim);
        const versions = courseExamVersions(slim);
        const revs = await guestRevisions(id, slim, versions);
        assert.equal(Object.keys(revs).length, versions.length);
      }

      // Repeat guestRevisions across all 5 courses must reuse WeakMap digests with 0 SHA-256 recomputations.
      crypto.subtle.digest = (async (...args: Parameters<typeof crypto.subtle.digest>) => {
        digestCalls++;
        return originalDigest(...args);
      }) as typeof crypto.subtle.digest;
      for (const id of activeIds) {
        const slim = findCourse(id)?.data;
        assert.ok(slim);
        await guestRevisions(id, slim, courseExamVersions(slim));
      }
      assert.equal(digestCalls, 0, "guestRevisions reuses WeakMap digests across all 5 active courses with 0 rehashing");
      assert.equal(fixture.rpcCalls.length, 5, "repeat guestRevisions triggers 0 bank refetches");
    } finally {
      crypto.subtle.digest = originalDigest;
      Date.now = realNow;
    }
  }

  // 14. GET /api/finals/[course]/guest-bank starts healthExamsUnavailable, loadQuestionCorrections, and bank load concurrently.
  {
    const healthCourse = "pharmaceutical-care-i-health-module";
    const healthFull = localCourse(healthCourse);
    const healthSlim = findCourse(healthCourse)?.data;
    assert.ok(healthSlim);
    const examDocs = healthSlim.documents.filter((doc) => doc.kind === "exam" || doc.kind === "exam-key");
    fixture.bucketKeys = new Set(examDocs.map((doc) => pdfObjectKey(healthCourse, doc)));
    const realNow = Date.now;
    try {
      // Advance clock so both availability cache and bankCache are cold.
      Date.now = () => realNow() + 2_000_000;
      const started: string[] = [];
      let releaseAll!: () => void;
      const gate = new Promise<void>((resolve) => { releaseAll = resolve; });
      const checkReady = () => {
        if (started.length === 3) releaseAll();
      };
      reset({
        onBucketList: async () => {
          started.push("r2");
          checkReady();
          await gate;
        },
        studyAll: async () => {
          started.push("corrections");
          checkReady();
          await gate;
          return { results: [], meta: { changes: 0 }, success: true };
        },
        rpc: async (_name, args) => {
          started.push("bank");
          checkReady();
          await gate;
          const ver = args.exam_version as string | null;
          return {
            data: ver
              ? { exams: { [ver]: healthFull.exams[ver] }, drills: [] }
              : { exams: healthFull.exams, drills: healthFull.drills ?? [] },
            error: null,
          };
        },
      });
      const response = await guestBankGET(
        new Request(`http://localhost/api/finals/${healthCourse}/guest-bank?version=V1`),
        { params: Promise.resolve({ course: healthCourse }) },
      );
      assert.equal(response.status, 200, "concurrent guest-bank version request succeeds");
      assert.equal(started.length, 3, "all three async sources started concurrently before barrier released");
      assert.deepEqual(new Set(started), new Set(["r2", "corrections", "bank"]));

      // Also verify ?pool=drills starts all three concurrently on a cold cache.
      Date.now = () => realNow() + 2_700_000;
      started.length = 0;
      let releaseDrills!: () => void;
      const drillsGate = new Promise<void>((resolve) => { releaseDrills = resolve; });
      const checkDrillsReady = () => {
        if (started.length === 3) releaseDrills();
      };
      reset({
        onBucketList: async () => {
          started.push("r2");
          checkDrillsReady();
          await drillsGate;
        },
        studyAll: async () => {
          started.push("corrections");
          checkDrillsReady();
          await drillsGate;
          return { results: [], meta: { changes: 0 }, success: true };
        },
        rpc: async () => {
          started.push("bank");
          checkDrillsReady();
          await drillsGate;
          return { data: { exams: healthFull.exams, drills: healthFull.drills ?? [] }, error: null };
        },
      });
      const drillsResponse = await guestBankGET(
        new Request(`http://localhost/api/finals/${healthCourse}/guest-bank?pool=drills`),
        { params: Promise.resolve({ course: healthCourse }) },
      );
      assert.equal(drillsResponse.status, 200, "concurrent guest-bank drills request succeeds");
      assert.equal(started.length, 3, "drills pool starts all three async sources concurrently");
      assert.deepEqual(new Set(started), new Set(["r2", "corrections", "bank"]));
    } finally {
      Date.now = realNow;
    }
  }

  // 15. Cold figure redirect for exam document calls loadCourseExam instead of loadAllQuestions.
  {
    const healthCourse = "pharmaceutical-care-i-health-module";
    const healthFull = localCourse(healthCourse);
    const v1Figure = healthFull.exams.V1.flatMap((q) => q.figures ?? []).find((f) => f.documentId === "practice-v1");
    assert.ok(v1Figure, "health module V1 has a practice-v1 figure");
    const slideFigure = Object.values(healthFull.exams).flat().flatMap((q) => q.figures ?? []).find((f) => f.documentId === "l7-slides");
    assert.ok(slideFigure, "health module has a non-exam l7-slides figure");

    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 3_000_000;
      reset({
        rpc: async (name, args) => {
          assert.equal(name, "course_question_bank");
          const ver = args.exam_version as string | null;
          if (ver) {
            return { data: { exams: { [ver]: healthFull.exams[ver] }, drills: [] }, error: null };
          }
          return { data: { exams: healthFull.exams, drills: healthFull.drills ?? [] }, error: null };
        },
      });
      const examFigRes = await fileGET(
        new Request(`http://localhost/api/finals/${healthCourse}/file/practice-v1?figure=${encodeURIComponent(v1Figure.id)}`),
        { params: Promise.resolve({ course: healthCourse, document: "practice-v1" }) },
      );
      assert.equal(examFigRes.status, 307, "exam figure returns 307 redirect");
      assert.equal(examFigRes.headers.get("Location"), v1Figure.image);
      assert.equal(fixture.rpcCalls.length, 1, "cold exam figure issues 1 scoped RPC");
      assert.deepEqual(fixture.rpcCalls[0].args, { course_id: healthCourse, exam_version: "V1" },
        "cold exam figure calls loadCourseExam for V1 instead of loadAllQuestions");

      const slideFigRes = await fileGET(
        new Request(`http://localhost/api/finals/${healthCourse}/file/l7-slides?figure=${encodeURIComponent(slideFigure.id)}`),
        { params: Promise.resolve({ course: healthCourse, document: "l7-slides" }) },
      );
      assert.equal(slideFigRes.status, 307, "non-exam figure returns 307 redirect");
      assert.equal(slideFigRes.headers.get("Location"), slideFigure.image);
      assert.equal(fixture.rpcCalls.length, 2, "non-exam figure falls back to loadAllQuestions");
      assert.deepEqual(fixture.rpcCalls[1].args, { course_id: healthCourse, exam_version: null });
    } finally {
      Date.now = realNow;
    }
  }

  // 16. Bounded AbortSignal timeout on RPC and PostgREST fallback queries.
  {
    assert.ok(catalog.BANK_FETCH_TIMEOUT_MS > 0 && catalog.BANK_FETCH_TIMEOUT_MS <= 15_000,
      "BANK_FETCH_TIMEOUT_MS is a positive bounded timeout");
    const waitForAbort = (signal: AbortSignal | null) =>
      new Promise<RpcResult>((resolve) => {
        if (!signal) return;
        const keepAlive = setTimeout(() => {}, 5_000);
        const onAbort = () => {
          clearTimeout(keepAlive);
          resolve({ data: null, error: { message: "AbortError: timed out" } });
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });

    // Hung RPC aborts within timeoutMs and does NOT fall back to PostgREST.
    reset({
      rpc: (_name, _args, signal) => waitForAbort(signal),
    });
    const rpcStart = Date.now();
    await assert.rejects(
      () => loadCourseBank("fixture-timeout-rpc", makeData({ V1: 1 }), { timeoutMs: 40 }),
      (error: unknown) => error instanceof Error && "status" in error && (error as { status?: number }).status === 503,
      "hung RPC aborts with 503 FinalsError",
    );
    assert.ok(Date.now() - rpcStart < 1_000, "hung RPC aborts promptly within configured timeout");
    assert.ok(fixture.rpcCalls[0]?.signal instanceof AbortSignal, "RPC receives an AbortSignal");
    assert.equal(fixture.selectCalls.length, 0, "timed-out RPC does not fall through to PostgREST");

    // Hung PostgREST fallback query aborts within timeoutMs.
    reset({
      rpc: async () => ({ data: null, error: { code: "PGRST202", message: "RPC missing" } }),
      select: (spec) => waitForAbort(spec.signal),
    });
    const fallbackStart = Date.now();
    await assert.rejects(
      () => loadCourseExam("fixture-timeout-fallback", "V1", makeData({ V1: 1 }), { timeoutMs: 40 }),
      (error: unknown) => error instanceof Error && "status" in error && (error as { status?: number }).status === 503,
      "hung PostgREST fallback aborts with 503 FinalsError",
    );
    assert.ok(Date.now() - fallbackStart < 1_000, "hung PostgREST fallback aborts promptly within configured timeout");
    assert.ok(fixture.selectCalls[0]?.signal instanceof AbortSignal, "PostgREST fallback receives an AbortSignal");
  }

  // 17. Guest bank hydration skips only explicit submitted/result views.
  {
    assert.equal(guestAttemptSkipsBank({ attemptId: "attempt-1", section: "history" }), false,
      "unsubmitted attempt resumed from section=history still hydrates the guest bank");
    assert.equal(guestAttemptSkipsBank({ attemptId: "attempt-1" }), false,
      "in-progress attempt without review markers still hydrates the guest bank");
    assert.equal(guestAttemptSkipsBank({ attemptId: "attempt-1", section: "history", result: "all" }), true,
      "submitted result marker skips guest bank hydration");
    assert.equal(guestAttemptSkipsBank({ attemptId: "attempt-1", section: "queue" }), true,
      "submitted review queue marker skips guest bank hydration");
    assert.equal(guestAttemptSkipsBank({ section: "history", result: "all" }), false,
      "view without an attempt still hydrates the guest bank");
  }

  console.log("Catalog loader checks passed: RPC, PostgREST fallback, per-request dedupe, guest-import preload, hydrated shortcuts, inactive stub guard, partial banks, slim Worker flows, report classification, migration shape, R2 prefix cache, 5-course retention, guest-bank concurrency, scoped figure redirects, timeout aborts, guest result view markers.");
} finally {
  await rm(directory, { recursive: true, force: true });
}
