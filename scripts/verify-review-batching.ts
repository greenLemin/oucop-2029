import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { CourseData, Question } from "../lib/finals/types";

const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

function slimCourseData(raw: CourseData): CourseData {
  return {
    documents: raw.documents,
    pages: [],
    objectives: raw.objectives,
    exams: {},
    drills: [],
    examMeta: Object.fromEntries(
      Object.entries(raw.exams).map(([version, questions]) => [
        version,
        {
          total: questions.length,
          written: questions.filter((q) => Boolean(q.fields?.length)).length,
        },
      ]),
    ),
    ...(raw.finalScope !== undefined ? { finalScope: raw.finalScope } : {}),
  };
}

type LoggedBatch = {
  kind: "study_batch" | "postgrest";
  url: string;
  queries: string[];
  responseBytes: number;
};

const rpcLog: LoggedBatch[] = [];
let studyBatchFault: ((statements: { query: string; args: unknown[] }[]) => boolean) | null = null;
const pg = new PGlite();

const studyMigration = await readFile(
  path.join(root, "supabase/migrations/202612180002_study.sql"),
  "utf8",
);
const batchMigration = await readFile(
  path.join(root, "supabase/migrations/202612180007_ai_admission_and_study_batch.sql"),
  "utf8",
);
const summaryJsonMigration = await readFile(
  path.join(root, "supabase/migrations/202612180017_finals_custom_exams_summary_json.sql"),
  "utf8",
);
const scopedBatchMigration = await readFile(
  path.join(root, "supabase/migrations/202612180021_scoped_study_batch_locks_and_rate_rpc.sql"),
  "utf8",
);
const dedupJsonMigration = await readFile(
  path.join(root, "supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql"),
  "utf8",
);
const reviewSummaryMigration = await readFile(
  path.join(root, "supabase/migrations/202612180035_finals_attempts_review_summary.sql"),
  "utf8",
);
await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
await pg.exec(studyMigration);
await pg.exec(batchMigration);
await pg.exec(summaryJsonMigration);
await pg.exec(scopedBatchMigration);
await pg.exec(dedupJsonMigration);
await pg.exec(reviewSummaryMigration);

// Wire global fetch so @supabase/postgrest-js + trackedFetch hit PGlite's real public.study_batch
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
      lock_keys?: string[];
    };
    const logEntry: LoggedBatch = {
      kind: "study_batch",
      url,
      queries: body.statements.map((s) => s.query),
      responseBytes: 0,
    };
    rpcLog.push(logEntry);
    if (studyBatchFault?.(body.statements)) {
      return new Response(JSON.stringify({ message: "Simulated transient study_batch error" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
    const res = await pg.query<{ out: unknown }>(
      "select public.study_batch($1::jsonb, $2::text[]) as out",
      [JSON.stringify(body.statements), body.lock_keys ?? null],
    );
    const serialized = JSON.stringify(res.rows[0]?.out ?? []);
    logEntry.responseBytes = Buffer.byteLength(serialized, "utf8");
    return new Response(serialized, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT practice_questions"], responseBytes: 0 });
    const parsedUrl = new URL(url);
    const versionParam = parsedUrl.searchParams.get("version");
    const targetVersion = versionParam?.startsWith("eq.") ? versionParam.slice(3) : undefined;
    const rows = Object.entries(fullCourseData.exams)
      .filter(([v]) => !targetVersion || v === targetVersion)
      .flatMap(([v, questions]) =>
        questions.map((payload) => ({ version: v, payload })),
      );
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/drills")) {
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT drills"], responseBytes: 0 });
    const rows = (fullCourseData.drills ?? []).map((payload) => ({ payload }));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const authState = { userId: "bench-user" };
(globalThis as Record<string, unknown>).__reviewBatchAuth = authState;

const bundled = await build({
  stdin: {
    contents: `
      export { launcherSummary, reviewQueue, startAttempt, objectiveCoverage, submitAttempt, setPersistentReviewFlag, listAttempts } from "./lib/finals/attempts";
      export { syncReviewHistory } from "./lib/finals/review-state";
      export { questionBank, questionBankIndex, resolveQuestions } from "./lib/finals/catalog";
      export { readySets } from "./lib/finals/custom-store";
      export { importGuestRecords } from "./lib/finals/guest-import";
      export { importGuestDrillRecords } from "./lib/finals/guest-drill-import";
      export { POST as importGuestExamPOST } from "./app/api/guest/import-exam/route";
      export { signGuestExamArtifact } from "./lib/finals/guest-ai";
      export { computeGuestCourseReadiness, guestReadinessProjection } from "./lib/finals/guest-store";
      export { runWithSubrequestBudget, subrequestCount, trackSubrequest, SUBREQUEST_TARGET } from "./lib/subrequest-budget";
      export { GET as finalsGET, POST as finalsPOST } from "./app/api/finals/[course]/route";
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
      name: "review-batch-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "cloudflare:workers",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^cloudflare:workers$/, namespace: "fixture" }, () => ({
          contents: `
            export const env = {
              SUPABASE_URL: "https://fixture.supabase.co",
              SUPABASE_SECRET_KEY: "fixture-secret-key",
              SUPABASE_PUBLISHABLE_KEY: "fixture-publishable-key",
              FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key-0123456789abcdef",
            };
          `,
          loader: "js",
        }));
        builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({
          path: "account",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
          contents: `
            export async function getAccount() {
              const userId = globalThis.__reviewBatchAuth?.userId;
              return userId ? { userId, email: userId + "@test.local", admin: false } : null;
            }
            export const getApiAccount = getAccount;
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "review-batching-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type BundleApi = {
  launcherSummary: (user: string) => Promise<{
    resume: { course: string; attempt: { id: string } } | null;
    recent: { id: string; course: string; title: string } | null;
    readiness: Record<string, { due: number; latestPercent: number | null }>;
  }>;
  importGuestRecords: (userId: string, value: unknown) => Promise<{ acknowledgedIds: string[] }>;
  importGuestDrillRecords: (userId: string, value: unknown) => Promise<{ acknowledgedIds: string[] }>;
  importGuestExamPOST: (request: Request) => Promise<Response>;
  signGuestExamArtifact: (artifact: {
    version: 1;
    kind: "p2-finals-guest-exam";
    id: string;
    course: string;
    createdAt: number;
    title: string;
    settings: { total: number; multipleChoice: number; calculations: number; mode: "exam" | "study"; minutes?: number; focus: { kind: "all" } | { kind: "lectures" | "objectives"; ids: string[] } };
    questions: Question[];
  }) => Promise<string>;
  computeGuestCourseReadiness: (
    records: Array<{
      id: string;
      course: string;
      submittedAt: number | null;
      updatedAt: number;
      dueDrill: boolean;
      flags: string[];
      questions: { id: string; correct: boolean }[];
    }>,
    now?: number,
  ) => { due: number; latestPercent: number | null } | undefined;
  guestReadinessProjection: (item: {
    id: string;
    course: string;
    kind?: "exam" | "drill" | "ai";
    version?: string;
    title: string;
    mode: "exam" | "study";
    createdAt: number;
    updatedAt: number;
    deadline: number | null;
    submittedAt: number | null;
    questions: Question[];
    answers: Record<string, string>;
    flags: string[];
    checked: string[];
    cursor: number;
    dueDrill?: boolean;
  }) => {
    id: string;
    course: string;
    submittedAt: number | null;
    updatedAt: number;
    dueDrill: boolean;
    flags: string[];
    questions: { id: string; correct: boolean }[];
  };
  reviewQueue: (scope: { user: string; course: string; data: CourseData }) => Promise<{
    items: { id: string; missed: boolean; flagged: boolean; unsure?: boolean; attemptId: string; dueAt?: number }[];
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
    importingHistory: boolean;
    dueCount: number;
    submittedAttemptIds: string[];
  }>;
  startAttempt: (
    scope: { user: string; course: string; data: CourseData },
    input: {
      id: string;
      mode: "exam" | "study";
      focus?: string;
      reviewFilter?: "all" | "missed" | "flagged" | "due" | "unsure";
      minutes?: number;
      batchSize?: number;
    },
  ) => Promise<{ id: string; title: string; questions: { id: string }[] }>;
  objectiveCoverage: (scope: { user: string; course: string; data: CourseData }) => Promise<{
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
  }>;
  questionBank: (data: CourseData) => Question[];
  questionBankIndex: (data: CourseData) => ReadonlyMap<string, Question>;
  resolveQuestions: (data: CourseData, ids: string[]) => Question[];
  readySets: (scope: { user: string; course: string }, ids: string[]) => Promise<Map<string, Question[]>>;
  listAttempts: (scope: { user: string; course: string; data: CourseData }, offset?: number) => Promise<{
    attempts: { id: string; score: number | null; submittedAt: number | null }[];
    more: boolean;
  }>;
  syncReviewHistory: (
    scope: { user: string; course: string },
    loadQuestions: (attempt: { id: string; title: string; version: string | null; custom_exam_id: string | null; state: string; submitted_at: number }, generation: number) => Promise<Question[]>,
    preloaded?: { pending: unknown[]; legacy: unknown[] },
    reserve?: number,
  ) => Promise<{ more: boolean; deferred: boolean; deferredReason?: "budget" | "conflict"; progress: boolean }>;
  runWithSubrequestBudget: <T>(fn: () => Promise<T>) => Promise<T>;
  subrequestCount: () => number;
  trackSubrequest: (count?: number) => void;
  SUBREQUEST_TARGET: number;
  finalsGET: (request: Request, context: { params: Promise<{ course: string }> }) => Promise<Response>;
  finalsPOST: (request: Request, context: { params: Promise<{ course: string }> }) => Promise<Response>;
};

const api = (await import(bundlePath)) as BundleApi;

async function measure<T>(fn: () => Promise<T>) {
  rpcLog.length = 0;
  let subrequests = 0;
  const result = await api.runWithSubrequestBudget(async () => {
    const out = await fn();
    subrequests = api.subrequestCount();
    return out;
  });
  const studyBatches = rpcLog.filter((entry) => entry.kind === "study_batch");
  return {
    result,
    subrequests,
    studyBatches,
    studyBatchResponseBytes: studyBatches.reduce((sum, entry) => sum + entry.responseBytes, 0),
    postgrestReads: rpcLog.filter((entry) => entry.kind === "postgrest"),
    allQueries: rpcLog.flatMap((entry) => entry.queries),
  };
}

function wrongChoice(q: Question): string {
  return q.answer === "A" ? "B" : "A";
}

async function seedAttempt(opts: {
  id: string;
  user: string;
  version?: string | null;
  customExamId?: string | null;
  title?: string;
  questions: Question[];
  answers: Record<string, string>;
  flags?: string[];
  submittedAt: number | null;
  deadline?: number | null;
  reviewSynced?: number;
  snapshot?: boolean;
}) {
  const state = {
    questionIds: opts.questions.map((q) => q.id),
    answers: opts.answers,
    flags: opts.flags ?? [],
    checked: [],
    cursor: 0,
    requiredFields: Object.fromEntries(opts.questions.map((q) => [q.id, q.fields?.map((f) => f.id) ?? []])),
    ...(opts.snapshot ? { snapshot: opts.questions } : {}),
  };
  const score = opts.submittedAt !== null
    ? opts.questions.filter((q) => opts.answers[q.id] === q.answer).length
    : null;
  const now = opts.submittedAt ?? Date.now();
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
     VALUES ($1,$2,$3,$4,$5,$6,'study',$7,$8,$9,$10,$11,$12,$13)`,
    [
      opts.id,
      opts.user,
      course,
      opts.version ?? null,
      opts.customExamId ?? null,
      opts.title ?? "Practice Exam V1",
      now - 1000,
      now,
      opts.deadline ?? null,
      opts.submittedAt,
      score,
      JSON.stringify(state),
      opts.reviewSynced ?? 1,
    ],
  );
}

async function seedReviewState(opts: {
  user: string;
  questionId: string;
  attemptId: string;
  missed: number;
  flagged: number;
  dueAt: number | null;
  dueFromFlag?: number;
  streak?: number;
  lastSubmissionAt: number;
}) {
  await pg.query(
    `INSERT INTO study.finals_review_state
      (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
     VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10,$11)`,
    [
      opts.user,
      course,
      opts.questionId,
      opts.attemptId,
      opts.flagged,
      opts.missed,
      opts.dueAt,
      opts.dueFromFlag ?? 0,
      opts.streak ?? 0,
      opts.lastSubmissionAt,
      opts.attemptId,
    ],
  );
}

try {
  const v1 = fullCourseData.exams.V1.slice(0, 6);
  const v2 = fullCourseData.exams.V2.slice(0, 4);
  const now = Date.now();
  const day = 86_400_000;

  // =========================================================================
  // 1. Steady-state reviewQueue, startAttempt (review & due), view=coverage
  // =========================================================================
  const steadyUser = "user-steady";
  const steadyAttemptId = crypto.randomUUID();
  const steadyAnswers = {
    [v1[0].id]: wrongChoice(v1[0]), // missed
    [v1[1].id]: wrongChoice(v1[1]), // missed
    [v1[2].id]: v1[2].answer!,      // correct + flagged
    [v1[3].id]: v1[3].answer!,      // correct + due
    [v1[4].id]: v1[4].answer!,      // correct + not due
    [v1[5].id]: wrongChoice(v1[5]), // missed + due
  };
  await seedAttempt({
    id: steadyAttemptId,
    user: steadyUser,
    version: "V1",
    questions: v1,
    answers: steadyAnswers,
    flags: [v1[2].id],
    submittedAt: now - 2 * day,
    reviewSynced: 1,
  });
  await seedReviewState({ user: steadyUser, questionId: v1[0].id, attemptId: steadyAttemptId, missed: 1, flagged: 0, dueAt: now - day, lastSubmissionAt: now - 2 * day });
  await seedReviewState({ user: steadyUser, questionId: v1[1].id, attemptId: steadyAttemptId, missed: 1, flagged: 0, dueAt: now + 2 * day, lastSubmissionAt: now - 2 * day });
  await seedReviewState({ user: steadyUser, questionId: v1[2].id, attemptId: steadyAttemptId, missed: 0, flagged: 1, dueAt: now - day, dueFromFlag: 1, lastSubmissionAt: now - 2 * day });
  await seedReviewState({ user: steadyUser, questionId: v1[3].id, attemptId: steadyAttemptId, missed: 0, flagged: 0, dueAt: now - 1000, streak: 1, lastSubmissionAt: now - 2 * day });
  await seedReviewState({ user: steadyUser, questionId: v1[5].id, attemptId: steadyAttemptId, missed: 1, flagged: 0, dueAt: now - 500, lastSubmissionAt: now - 2 * day });

  const steadyScope = { user: steadyUser, course, data: fullCourseData };

  // 1a. Steady-state reviewQueue
  const rq = await measure(() => api.reviewQueue(steadyScope));
  assert.ok(rq.subrequests <= 3, `Expected reviewQueue steady-state <= 3 RPCs, got ${rq.subrequests}`);
  assert.equal(rq.result.hasSubmissions, true);
  assert.equal(rq.result.importingHistory, false);
  assert.equal(rq.result.items.length, 5);
  assert.equal(rq.result.dueCount, 4, "dueCount derived in memory must match due_at <= now");
  const correctionQueries = rq.allQueries.filter((q) => q.includes("SELECT c.seq,c.id,c.question_id,c.revision FROM finals_question_corrections c"));
  assert.equal(correctionQueries.length, 1, `loadQuestionCorrections must run at most once per reviewQueue, ran ${correctionQueries.length}`);
  const dueQueries = rq.allQueries.filter((q) => q.includes("ORDER BY due_at"));
  assert.equal(dueQueries.length, 0, "reviewQueue must not run listDueReview separately");

  // 1b. Steady-state startAttempt (review drill)
  const startReviewId = crypto.randomUUID();
  const sr = await measure(() =>
    api.startAttempt(steadyScope, { id: startReviewId, mode: "study", focus: "review", reviewFilter: "missed" }),
  );
  assert.ok(sr.subrequests <= 4, `Expected startAttempt(review) steady-state <= 4 RPCs, got ${sr.subrequests}`);
  assert.equal(sr.result.title, "Review drill");
  assert.equal(sr.result.questions.length, 3, "missed filter selects only missed questions");

  // 1b-batch. Steady-state startAttempt (review drill with explicit batchSize)
  const startReviewBatchId = crypto.randomUUID();
  const srBatch = await measure(() =>
    api.startAttempt(steadyScope, {
      id: startReviewBatchId,
      mode: "study",
      focus: "review",
      reviewFilter: "missed",
      batchSize: 2,
    }),
  );
  assert.ok(srBatch.subrequests <= 4, `Expected startAttempt(review, batchSize) steady-state <= 4 RPCs, got ${srBatch.subrequests}`);
  assert.equal(srBatch.result.title, "Review drill");
  assert.equal(srBatch.result.questions.length, 2, "explicit batchSize limits review drill question count");

  // 1b-http-batch. HTTP POST /api/finals/[course] applies batchSize to focus: "review"
  authState.userId = steadyUser;
  const httpReviewBatchId = crypto.randomUUID();
  const httpReviewBatchRes = await api.finalsPOST(
    new Request(`http://localhost/api/finals/${course}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
      },
      body: JSON.stringify({
        action: "start",
        id: httpReviewBatchId,
        mode: "study",
        focus: "review",
        reviewFilter: "all",
        batchSize: 2,
      }),
    }),
    { params: Promise.resolve({ course }) },
  );
  assert.equal(httpReviewBatchRes.status, 200, "POST /api/finals/[course] accepts batchSize for focus='review'");
  const httpReviewBatchBody = (await httpReviewBatchRes.json()) as { id: string; title: string; questions: { id: string }[] };
  assert.equal(httpReviewBatchBody.id, httpReviewBatchId);
  assert.equal(httpReviewBatchBody.title, "Review drill");
  assert.equal(httpReviewBatchBody.questions.length, 2, "HTTP focus='review' respects explicit batchSize");

  // 1c. Steady-state startAttempt (idempotent retry with existing id)
  const srIdem = await measure(() =>
    api.startAttempt(steadyScope, { id: startReviewId, mode: "study", focus: "review", reviewFilter: "missed" }),
  );
  assert.equal(srIdem.subrequests, 1, `Expected idempotent startAttempt to complete in 1 RPC, got ${srIdem.subrequests}`);
  assert.equal(srIdem.result.id, startReviewId);

  // 1c-due. Steady-state startAttempt (review drill filtered to due)
  const startDueFilterId = crypto.randomUUID();
  const srDue = await measure(() =>
    api.startAttempt(steadyScope, { id: startDueFilterId, mode: "study", focus: "review", reviewFilter: "due" }),
  );
  assert.ok(srDue.subrequests <= 4, `Expected startAttempt(review, due) steady-state <= 4 RPCs, got ${srDue.subrequests}`);
  assert.equal(srDue.result.title, "Review drill");
  const dueFilterIds = new Set(srDue.result.questions.map((q) => q.id));
  assert.equal(srDue.result.questions.length, 4, "due reviewFilter selects all due questions up to 15");
  assert.ok(dueFilterIds.has(v1[3].id), "due reviewFilter includes due-only spaced-repetition questions");
  assert.ok(!dueFilterIds.has(v1[1].id), "due reviewFilter excludes missed questions that are not yet due");

  // 1c-http. HTTP POST /api/finals/[course] accepts reviewFilter: "due"
  authState.userId = steadyUser;
  const httpDueFilterId = crypto.randomUUID();
  const httpDueRes = await api.finalsPOST(
    new Request(`http://localhost/api/finals/${course}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
      },
      body: JSON.stringify({
        action: "start",
        id: httpDueFilterId,
        mode: "study",
        focus: "review",
        reviewFilter: "due",
      }),
    }),
    { params: Promise.resolve({ course }) },
  );
  assert.equal(httpDueRes.status, 200, "POST /api/finals/[course] accepts reviewFilter='due'");
  const httpDueBody = (await httpDueRes.json()) as { id: string; title: string; questions: { id: string }[] };
  assert.equal(httpDueBody.id, httpDueFilterId);
  assert.equal(httpDueBody.title, "Review drill");
  assert.equal(httpDueBody.questions.length, 4, "HTTP due reviewFilter returns the 4 due questions");

  // 1d. Steady-state startAttempt (due drill)
  const startDueId = crypto.randomUUID();
  const sd = await measure(() =>
    api.startAttempt(steadyScope, { id: startDueId, mode: "study", focus: "due" }),
  );
  assert.ok(sd.subrequests <= 4, `Expected startAttempt(due) steady-state <= 4 RPCs, got ${sd.subrequests}`);
  assert.equal(sd.result.questions.length, 4, "due drill selects due questions in due_at order");

  // 1e. Coverage-only callers: objectiveCoverage and GET ?view=coverage
  const cov = await measure(() => api.objectiveCoverage(steadyScope));
  assert.ok(cov.subrequests <= 2, `Expected objectiveCoverage <= 2 RPCs, got ${cov.subrequests}`);
  assert.deepEqual(cov.result.objectives, rq.result.objectives, "objectiveCoverage.objectives must match reviewQueue.objectives");
  assert.deepEqual(cov.result.coverage, rq.result.coverage, "objectiveCoverage.coverage must match reviewQueue.coverage");
  assert.equal(cov.result.hasSubmissions, rq.result.hasSubmissions);
  assert.equal(
    cov.allQueries.some((q) => q.includes("finals_review_state") || q.includes("review_synced")),
    false,
    "objectiveCoverage must not query finals_review_state or review_synced",
  );

  // Test HTTP route GET /api/finals/[course]?view=coverage
  authState.userId = steadyUser;
  const httpCov = await measure(async () => {
    const res = await api.finalsGET(
      new Request(`http://localhost/api/finals/${course}?view=coverage`),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(res.status, 200);
    return (await res.json()) as typeof cov.result;
  });
  assert.ok(httpCov.subrequests <= 2, `Expected GET ?view=coverage <= 2 RPCs, got ${httpCov.subrequests}`);
  assert.deepEqual(httpCov.result.coverage, rq.result.coverage);

  // =========================================================================
  // 2. Edge case: Unsynced attempts (review_synced IN (0, 2)) without per-attempt required()
  // =========================================================================
  const syncUser = "user-sync";
  const pendingId = crypto.randomUUID();
  const legacyId = crypto.randomUUID();
  await seedAttempt({
    id: pendingId,
    user: syncUser,
    version: "V1",
    questions: [v1[0]],
    answers: { [v1[0].id]: wrongChoice(v1[0]) },
    submittedAt: now - 3 * day,
    reviewSynced: 2,
  });
  await seedAttempt({
    id: legacyId,
    user: syncUser,
    version: "V2",
    questions: [v2[0]],
    answers: { [v2[0].id]: wrongChoice(v2[0]) },
    submittedAt: now - 4 * day,
    reviewSynced: 0,
  });
  const syncRun = await measure(() => api.reviewQueue({ user: syncUser, course, data: fullCourseData }));
  assert.equal(syncRun.result.items.length, 2, "Both pending and legacy unsynced attempts are synced");
  assert.equal(syncRun.result.importingHistory, false);
  const perAttemptSelects = syncRun.allQueries.filter((q) =>
    q.includes("SELECT * FROM finals_attempts WHERE id=?"),
  );
  assert.equal(perAttemptSelects.length, 0, "syncReviewHistory must not call per-attempt required(scope, id)");

  // =========================================================================
  // 3. Edge case: Expired attempt finalized before reviewRecords & visible in same response
  // =========================================================================
  const expUser = "user-expired";
  const expId = crypto.randomUUID();
  await seedAttempt({
    id: expId,
    user: expUser,
    version: "V1",
    questions: [v1[0]],
    answers: { [v1[0].id]: wrongChoice(v1[0]) },
    submittedAt: null,
    deadline: now - 10_000,
    reviewSynced: 0,
  });
  const expRun = await measure(() => api.reviewQueue({ user: expUser, course, data: fullCourseData }));
  assert.equal(expRun.result.hasSubmissions, true, "Freshly finalized expired attempt appears in same response");
  assert.equal(expRun.result.items.length, 1);
  assert.equal(expRun.result.items[0].attemptId, expId);

  // =========================================================================
  // 4. Edge case: Question correction flips missed state + single correction load
  // =========================================================================
  const corrUser = "user-correction";
  const corrAttemptId = crypto.randomUUID();
  const chosenAnswer = wrongChoice(v1[0]);
  await seedAttempt({
    id: corrAttemptId,
    user: corrUser,
    version: "V1",
    questions: [v1[0]],
    answers: { [v1[0].id]: chosenAnswer },
    submittedAt: now - day,
    reviewSynced: 1,
  });
  await seedReviewState({
    user: corrUser,
    questionId: v1[0].id,
    attemptId: corrAttemptId,
    missed: 1,
    flagged: 0,
    dueAt: now - 1000,
    lastSubmissionAt: now - day,
  });
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
     VALUES ($1,$2,'',$3,'original','{}',$4,'[]',$5)`,
    [
      crypto.randomUUID(),
      course,
      v1[0].id,
      JSON.stringify({ answer: chosenAnswer, rationale: "Corrected key", sources: v1[0].sources }),
      now,
    ],
  );
  const corrRun = await measure(() => api.reviewQueue({ user: corrUser, course, data: fullCourseData }));
  assert.equal(corrRun.result.items.length, 0, "Corrected question is no longer missed or due");
  assert.equal(corrRun.result.dueCount, 0);
  assert.equal(
    corrRun.allQueries.filter((q) => q.includes("SELECT c.seq,c.id,c.question_id,c.revision FROM finals_question_corrections c")).length,
    1,
    "loadQuestionCorrections runs once even when corrections exist",
  );
  // Clean up shared correction so it doesn't affect other tests
  await pg.query("DELETE FROM study.finals_question_corrections WHERE course=$1", [course]);

  // =========================================================================
  // 5. Edge case: Stale review state reconciled atomically before listReviewState
  // =========================================================================
  const staleUser = "user-stale";
  const staleAttemptId = crypto.randomUUID();
  const staleSubAt = now - day;
  await seedAttempt({
    id: staleAttemptId,
    user: staleUser,
    version: "V1",
    questions: [v1[0], v1[1]],
    answers: { [v1[0].id]: v1[0].answer!, [v1[1].id]: v1[1].answer! },
    submittedAt: staleSubAt,
    reviewSynced: 1,
  });
  await seedReviewState({
    user: staleUser,
    questionId: v1[0].id,
    attemptId: staleAttemptId,
    missed: 0,
    flagged: 0,
    dueAt: staleSubAt - 1000,
    dueFromFlag: 0,
    streak: 0,
    lastSubmissionAt: staleSubAt,
  });
  await seedReviewState({
    user: staleUser,
    questionId: v1[1].id,
    attemptId: staleAttemptId,
    missed: 0,
    flagged: 0,
    dueAt: staleSubAt - 1000,
    dueFromFlag: 1,
    streak: 0,
    lastSubmissionAt: staleSubAt,
  });
  const staleRun = await measure(() => api.reviewQueue({ user: staleUser, course, data: fullCourseData }));
  assert.equal(staleRun.result.items.length, 0, "Reconciled stale items are no longer due in same response");
  assert.equal(staleRun.result.dueCount, 0);
  const staleRows = await pg.query<{ question_id: string; due_at: string | null; streak: string }>(
    "SELECT question_id, due_at, streak FROM study.finals_review_state WHERE user_id=$1 ORDER BY question_id",
    [staleUser],
  );
  const byQid = new Map(staleRows.rows.map((r) => [r.question_id, r]));
  assert.equal(Number(byQid.get(v1[0].id)?.due_at), staleSubAt + 3 * day, "stale row rescheduled +3d");
  assert.equal(Number(byQid.get(v1[0].id)?.streak), 1);
  assert.equal(byQid.get(v1[1].id)?.due_at, null, "stale flag-only row cleared");

  // =========================================================================
  // 6. Edge case: Chunked readySets (>50 custom exams) batched in 1 db().batch() RPC
  // =========================================================================
  const chunkUser = "user-chunks";
  const customIds: string[] = [];
  for (let i = 0; i < 65; i++) {
    const cid = crypto.randomUUID();
    customIds.push(cid);
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1,$2,$3,$4,'ready',$5,$6,1)`,
      [cid, chunkUser, course, `Custom ${i}`, JSON.stringify({ questions: [v1[0]], settings: { mode: "study" } }), now],
    );
  }
  const chunkRun = await measure(() => api.readySets({ user: chunkUser, course }, customIds));
  assert.equal(chunkRun.result.size, 65);
  assert.equal(chunkRun.subrequests, 1, `Expected 65 custom exams readySets to take 1 batched RPC, got ${chunkRun.subrequests}`);

  // =========================================================================
  // 7. Edge case: Cold course bank pre-hydrated once in parallel (no per-version serial RPCs)
  // =========================================================================
  const coldUser = "user-cold";
  await seedAttempt({
    id: crypto.randomUUID(),
    user: coldUser,
    version: "V1",
    questions: [v1[0]],
    answers: { [v1[0].id]: wrongChoice(v1[0]) },
    submittedAt: now - 2 * day,
    reviewSynced: 1,
  });
  await seedAttempt({
    id: crypto.randomUUID(),
    user: coldUser,
    version: "V2",
    questions: [v2[0]],
    answers: { [v2[0].id]: wrongChoice(v2[0]) },
    submittedAt: now - day,
    reviewSynced: 1,
  });
  const coldRun = await measure(() => api.reviewQueue({ user: coldUser, course, data: slimCourseData(fullCourseData) }));
  assert.equal(coldRun.studyBatches.length, 2, "Cold reviewQueue still uses only 2 study_batch RPCs");
  assert.equal(
    coldRun.postgrestReads.filter((r) => r.url.includes("version=eq.")).length,
    0,
    "Cold reviewQueue pre-hydrates full course bank once instead of per-version RPCs",
  );
  assert.ok(coldRun.postgrestReads.length > 0, "Cold reviewQueue fetched the course bank from Supabase");

  // =========================================================================
  // 7b. Edge case: Fallback reviewDetails (>50 missing attempt IDs beyond LIMIT 200) batched in 1 RPC
  // =========================================================================
  const fallbackUser = "user-fallback";
  const allV1 = fullCourseData.exams.V1;
  const oldAttemptIds: string[] = [];
  for (let i = 0; i < 60; i++) {
    const q = { ...allV1[i % allV1.length], id: `old-q-${i}` };
    const aid = crypto.randomUUID();
    oldAttemptIds.push(aid);
    await seedAttempt({
      id: aid,
      user: fallbackUser,
      questions: [q],
      answers: { [q.id]: wrongChoice(q) },
      submittedAt: now - 10 * day + i,
      reviewSynced: 1,
      snapshot: true,
    });
    await seedReviewState({
      user: fallbackUser,
      questionId: q.id,
      attemptId: aid,
      missed: 1,
      flagged: 0,
      dueAt: now - day,
      lastSubmissionAt: now - 10 * day + i,
    });
  }
  // Seed 200 newer attempts so the 60 old attempts fall outside submittedAttemptsStatement LIMIT 200
  const fillerQ = { ...allV1[0], id: "filler-q" };
  for (let i = 0; i < 200; i++) {
    await seedAttempt({
      id: crypto.randomUUID(),
      user: fallbackUser,
      questions: [fillerQ],
      answers: { [fillerQ.id]: fillerQ.answer! },
      submittedAt: now - day + i,
      reviewSynced: 1,
      snapshot: true,
    });
  }
  const fallbackRun = await measure(() => api.reviewQueue({ user: fallbackUser, course, data: fullCourseData }));
  assert.equal(fallbackRun.result.items.length, 60, "All 60 older review items are resolved");
  assert.equal(
    fallbackRun.studyBatches.length,
    3,
    `Expected fallback reviewQueue (60 missing attempt IDs across 2 chunks) to take 3 study_batch RPCs (init + reconcile/list + 1 batched fallback), got ${fallbackRun.studyBatches.length}`,
  );

  // 7b-batch. focus="review" with batchSize=10 returns 10 items, while omitting batchSize defaults to 15
  const batchUser = "user-review-batch";
  const batchQuestions = allV1.slice(0, 20);
  assert.equal(batchQuestions.length, 20, "V1 must have at least 20 questions for batching check");
  const batchAttemptId = crypto.randomUUID();
  await seedAttempt({
    id: batchAttemptId,
    user: batchUser,
    version: "V1",
    questions: batchQuestions,
    answers: Object.fromEntries(batchQuestions.map((q) => [q.id, wrongChoice(q)])),
    submittedAt: now - 2 * day,
    reviewSynced: 1,
  });
  for (let i = 0; i < batchQuestions.length; i++) {
    await seedReviewState({
      user: batchUser,
      questionId: batchQuestions[i].id,
      attemptId: batchAttemptId,
      missed: 1,
      flagged: 0,
      dueAt: now - day + i,
      lastSubmissionAt: now - 2 * day + i,
    });
  }
  const batchScope = { user: batchUser, course, data: fullCourseData };
  const reviewBatch10 = await api.startAttempt(batchScope, {
    id: crypto.randomUUID(),
    mode: "study",
    focus: "review",
    reviewFilter: "all",
    batchSize: 10,
  });
  assert.equal(reviewBatch10.title, "Review drill");
  assert.equal(reviewBatch10.questions.length, 10, "focus='review' with batchSize=10 returns at most 10 questions");

  const reviewDefault15 = await api.startAttempt(batchScope, {
    id: crypto.randomUUID(),
    mode: "study",
    focus: "review",
    reviewFilter: "all",
  });
  assert.equal(reviewDefault15.title, "Review drill");
  assert.equal(reviewDefault15.questions.length, 15, "focus='review' without batchSize defaults to 15 questions");

  // =========================================================================
  // 7b. Signed-in Unsure confidence ratings in reviewQueue & reviewFilter="unsure"
  // =========================================================================
  const unsureUser = "unsure-user";
  const unsureCorrectQ = allV1[0];
  const unsureMissedQ = allV1[1];
  const confidentCorrectQ = allV1[2];
  const unsureAttemptId = crypto.randomUUID();
  await seedAttempt({
    id: unsureAttemptId,
    user: unsureUser,
    version: "V1",
    questions: [unsureCorrectQ, unsureMissedQ, confidentCorrectQ],
    answers: {
      [unsureCorrectQ.id]: unsureCorrectQ.answer!,
      [unsureMissedQ.id]: wrongChoice(unsureMissedQ),
      [confidentCorrectQ.id]: confidentCorrectQ.answer!,
    },
    submittedAt: now - 5_000,
    reviewSynced: 0,
  });
  await pg.query(
    `INSERT INTO study.finals_study_items (user_id, course, id, payload, updated_at)
     VALUES ($1,$2,$3,$4,$5), ($1,$2,$6,$7,$5), ($1,$2,$8,$9,$5)`,
    [
      unsureUser,
      course,
      "confidence:" + unsureCorrectQ.id,
      JSON.stringify({ id: "confidence:" + unsureCorrectQ.id, kind: "note", confidence: 1, title: "Unsure", body: "", objectiveIds: unsureCorrectQ.objectiveIds, updatedAt: now }),
      now,
      "confidence:" + unsureMissedQ.id,
      JSON.stringify({ id: "confidence:" + unsureMissedQ.id, kind: "note", confidence: 1, title: "Unsure", body: "", objectiveIds: unsureMissedQ.objectiveIds, updatedAt: now }),
      "confidence:" + confidentCorrectQ.id,
      JSON.stringify({ id: "confidence:" + confidentCorrectQ.id, kind: "note", confidence: 3, title: "Confident", body: "", objectiveIds: confidentCorrectQ.objectiveIds, updatedAt: now }),
    ],
  );
  const unsureUnsubmittedId = crypto.randomUUID();
  await seedAttempt({
    id: unsureUnsubmittedId,
    user: unsureUser,
    version: "V1",
    questions: [allV1[3]],
    answers: {},
    submittedAt: null,
    reviewSynced: 0,
  });
  // First call syncs review_synced=0 -> finals_review_state; second call tests steady-state RPC budget.
  await api.reviewQueue({ user: unsureUser, course, data: fullCourseData });
  const unsureQueueRun = await measure(() => api.reviewQueue({ user: unsureUser, course, data: fullCourseData }));
  assert.ok(unsureQueueRun.subrequests <= 3, `Expected unsure reviewQueue <= 3 RPCs, got ${unsureQueueRun.subrequests}`);
  assert.ok(
    unsureQueueRun.result.submittedAttemptIds.includes(unsureAttemptId),
    "reviewQueue.submittedAttemptIds includes submitted attempts",
  );
  assert.ok(
    !unsureQueueRun.result.submittedAttemptIds.includes(unsureUnsubmittedId),
    "reviewQueue.submittedAttemptIds excludes unsubmitted attempts",
  );
  assert.equal(unsureQueueRun.result.items.length, 2, "Unflagged correct Unsure + missed Unsure produce exactly 2 rows (no duplicates, Confident excluded)");
  assert.equal(unsureQueueRun.result.dueCount, 1, "Unsure-only question does not inflate dueCount");
  const unsureOnlyRow = unsureQueueRun.result.items.find((item) => item.id === unsureCorrectQ.id);
  const unsureMissedRow = unsureQueueRun.result.items.find((item) => item.id === unsureMissedQ.id);
  assert.ok(unsureOnlyRow && unsureOnlyRow.unsure && !unsureOnlyRow.missed && !unsureOnlyRow.flagged && unsureOnlyRow.dueAt === undefined,
    "Unflagged correct answer marked Unsure has unsure=true and no dueAt");
  assert.ok(unsureMissedRow && unsureMissedRow.unsure && unsureMissedRow.missed,
    "Missed + Unsure question has both missed=true and unsure=true on one row");

  const unsureDrill = await api.startAttempt(
    { user: unsureUser, course, data: fullCourseData },
    { id: crypto.randomUUID(), mode: "study", focus: "review", reviewFilter: "unsure" },
  );
  assert.deepEqual(
    unsureDrill.questions.map((q) => q.id).sort(),
    [unsureCorrectQ.id, unsureMissedQ.id].sort(),
    'startAttempt with reviewFilter="unsure" selects only Unsure questions',
  );

  // Changing unflagged correct question from Unsure (1) to Confident (3) removes it from queue
  await pg.query(
    `UPDATE study.finals_study_items SET payload=$1, updated_at=$2 WHERE user_id=$3 AND course=$4 AND id=$5`,
    [
      JSON.stringify({ id: "confidence:" + unsureCorrectQ.id, kind: "note", confidence: 3, title: "Confident", body: "", objectiveIds: unsureCorrectQ.objectiveIds, updatedAt: now + 1000 }),
      now + 1000,
      unsureUser,
      course,
      "confidence:" + unsureCorrectQ.id,
    ],
  );
  const afterConfident = await api.reviewQueue({ user: unsureUser, course, data: fullCourseData });
  assert.deepEqual(
    afterConfident.items.map((item) => item.id),
    [unsureMissedQ.id],
    "Changing unflagged correct answer from Unsure to Confident removes it from signed-in review queue",
  );

  // =========================================================================
  // 8. Static check: CustomExams.tsx and tutorContext.ts use view=coverage
  // =========================================================================
  const customExamsSrc = await readFile(path.join(root, "components/finals/CustomExams.tsx"), "utf8");
  const tutorContextSrc = await readFile(path.join(root, "components/chat/tutorContext.ts"), "utf8");
  assert.ok(customExamsSrc.includes('view: "coverage"'), "CustomExams.tsx must request view=coverage");
  assert.ok(!customExamsSrc.includes('view: "review"'), "CustomExams.tsx must not request view=review");
  assert.ok(tutorContextSrc.includes('view: "coverage"'), "tutorContext.ts must request view=coverage");
  assert.ok(!tutorContextSrc.includes('view: "review"'), "tutorContext.ts must not request view=review");

  // =========================================================================
  // 9. listAttempts with 23 affected custom-exam attempts + 1 expired attempt (<= 10 subrequests)
  // =========================================================================
  const listUser = "user-list-custom";
  const correctedQ = { ...v1[0], id: "custom-list-q0" };
  const correctedChoice = wrongChoice(correctedQ);
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
     VALUES ($1,$2,$3,$4,'original','{}',$5,'[]',$6)`,
    [
      crypto.randomUUID(),
      course,
      listUser,
      correctedQ.id,
      JSON.stringify({ answer: correctedChoice, rationale: "Corrected key", sources: correctedQ.sources }),
      now,
    ],
  );
  const affectedAttemptIds: string[] = [];
  for (let i = 0; i < 23; i++) {
    const cid = crypto.randomUUID();
    const aid = crypto.randomUUID();
    affectedAttemptIds.push(aid);
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1,$2,$3,$4,'ready',$5,$6,1)`,
      [cid, listUser, course, `Custom List ${i}`, JSON.stringify({ questions: [correctedQ], settings: { mode: "study" } }), now - i],
    );
    await seedAttempt({
      id: aid,
      user: listUser,
      customExamId: cid,
      title: `Custom List ${i}`,
      questions: [correctedQ],
      answers: { [correctedQ.id]: correctedChoice },
      submittedAt: now - 10_000 - i * 1000,
      reviewSynced: 1,
    });
  }
  const expiredCustomId = crypto.randomUUID();
  const expiredListAttemptId = crypto.randomUUID();
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
     VALUES ($1,$2,$3,$4,'ready',$5,$6,1)`,
    [expiredCustomId, listUser, course, "Expired Custom", JSON.stringify({ questions: [correctedQ], settings: { mode: "exam", minutes: 5 } }), now],
  );
  await seedAttempt({
    id: expiredListAttemptId,
    user: listUser,
    customExamId: expiredCustomId,
    title: "Expired Custom",
    questions: [correctedQ],
    answers: { [correctedQ.id]: correctedChoice },
    submittedAt: null,
    deadline: now - 10_000,
    reviewSynced: 0,
  });

  authState.userId = listUser;
  const listRun = await measure(async () => {
    const res = await api.finalsGET(
      new Request(`http://localhost/api/finals/${course}?view=attempts`),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { attempts: { id: string; score: number | null; submittedAt: number | null }[]; more: boolean };
  });
  assert.ok(
    listRun.subrequests <= 10,
    `Expected listAttempts (23 affected custom exams + 1 expired) <= 10 subrequests, got ${listRun.subrequests}`,
  );
  assert.ok(listRun.subrequests < api.SUBREQUEST_TARGET, `listAttempts must stay below SUBREQUEST_TARGET (${api.SUBREQUEST_TARGET})`);
  assert.equal(listRun.result.attempts.length, 24);
  for (const attempt of listRun.result.attempts) {
    assert.equal(attempt.score, 1, `Attempt ${attempt.id} should be reconciled/finalized to score 1`);
    assert.ok(attempt.submittedAt !== null, `Attempt ${attempt.id} should be submitted`);
  }

  // =========================================================================
  // 10. listAttempts finalizing 10 expired custom-exam attempts (<= 4 subrequests)
  // =========================================================================
  const expBatchUser = "user-expired-batch";
  const expBatchIds: string[] = [];
  for (let i = 0; i < 10; i++) {
    const cid = crypto.randomUUID();
    const aid = crypto.randomUUID();
    expBatchIds.push(aid);
    const q = { ...v1[i % v1.length], id: `exp-custom-q-${i}` };
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1,$2,$3,$4,'ready',$5,$6,1)`,
      [cid, expBatchUser, course, `Expired Custom ${i}`, JSON.stringify({ questions: [q], settings: { mode: "exam", minutes: 5 } }), now - i],
    );
    await seedAttempt({
      id: aid,
      user: expBatchUser,
      customExamId: cid,
      title: `Expired Custom ${i}`,
      questions: [q],
      answers: { [q.id]: wrongChoice(q) },
      submittedAt: null,
      deadline: now - 10_000 - i * 1000,
      reviewSynced: 0,
    });
  }
  const expBatchRun = await measure(() =>
    api.listAttempts({ user: expBatchUser, course, data: fullCourseData }),
  );
  assert.ok(
    expBatchRun.subrequests <= 4,
    `Expected listAttempts finalizing 10 expired custom exams <= 4 subrequests, got ${expBatchRun.subrequests}`,
  );
  assert.equal(expBatchRun.result.attempts.length, 10, "listAttempts must return all 10 finalized custom-exam attempts");
  for (const attempt of expBatchRun.result.attempts) {
    assert.ok(attempt.submittedAt !== null, `Finalized attempt ${attempt.id} should have submittedAt populated`);
  }
  const expRowsAfter = await pg.query<{ id: string; submitted_at: string | null; review_synced: number }>(
    "SELECT id, submitted_at, review_synced FROM study.finals_attempts WHERE user_id=$1",
    [expBatchUser],
  );
  assert.equal(expRowsAfter.rows.length, 10);
  for (const row of expRowsAfter.rows) {
    assert.ok(row.submitted_at !== null, `Expired attempt ${row.id} should be finalized`);
    assert.equal(Number(row.review_synced), 1, `Expired attempt ${row.id} should have review_synced=1`);
  }

  // =========================================================================
  // 11. syncReviewHistory reads existing review state in 1 subrequest across >100 questions
  // =========================================================================
  const wideSyncUser = "user-wide-sync";
  const wideQuestionCount = 128; // 16 attempts x 8 unique questions each (> 50-question old chunk size)
  const wideQuestionMap = new Map<string, Question>();
  for (let a = 0; a < 16; a++) {
    const qs: Question[] = [];
    const ans: Record<string, string> = {};
    for (let j = 0; j < 8; j++) {
      const idx = a * 8 + j;
      const q = { ...v1[idx % v1.length], id: `wide-q-${idx}` };
      wideQuestionMap.set(q.id, q);
      qs.push(q);
      ans[q.id] = wrongChoice(q);
    }
    await seedAttempt({
      id: crypto.randomUUID(),
      user: wideSyncUser,
      title: `Wide Sync ${a}`,
      questions: qs,
      answers: ans,
      submittedAt: now - 20 * day + a * 1000,
      reviewSynced: 2,
      snapshot: true,
    });
  }
  assert.equal(wideQuestionMap.size, wideQuestionCount);
  const wideSyncRun = await measure(() =>
    api.syncReviewHistory(
      { user: wideSyncUser, course },
      async (row) => (JSON.parse(row.state) as { snapshot: Question[] }).snapshot,
    ),
  );
  assert.equal(wideSyncRun.result.more, false, "All 16 attempts fit in one page");
  assert.equal(wideSyncRun.result.deferred, false, "Wide sync completes without budget deferral");
  assert.equal(wideSyncRun.result.progress, true, "Wide sync writes review state for imported attempts");
  const reviewLookupQueries = wideSyncRun.allQueries.filter((q) =>
    q.includes("SELECT question_id, last_submission_at, last_submission_id FROM finals_review_state"),
  );
  assert.equal(
    reviewLookupQueries.length,
    1,
    `syncReviewHistory must read existing review state in 1 query for 128 questions, ran ${reviewLookupQueries.length}`,
  );
  assert.ok(
    reviewLookupQueries[0].includes("jsonb_array_elements_text"),
    "syncReviewHistory review-state lookup must use jsonb_array_elements_text",
  );

  // =========================================================================
  // 12. Subrequest budget guard stops rebuild/scan cleanly without a no-progress polling loop
  // =========================================================================
  const budgetUser = "user-budget-guard";
  const rebuildQ = { ...v1[0], id: "budget-rebuild-q0" };
  const newerSyncedId = crypto.randomUUID();
  const olderPendingId = crypto.randomUUID();
  // Seed 65 synced filler attempts so scanMatchingAttempts requires 2 pages (LIMIT 50)
  for (let i = 0; i < 65; i++) {
    const fq = { ...v1[1], id: `budget-filler-${i}` };
    await seedAttempt({
      id: crypto.randomUUID(),
      user: budgetUser,
      title: `Filler ${i}`,
      questions: [fq],
      answers: { [fq.id]: fq.answer! },
      submittedAt: now - 15 * day + i * 1000,
      reviewSynced: 1,
      snapshot: true,
    });
  }
  // Newer synced attempt for rebuildQ (so review state has last_submission_at > olderPending)
  await seedAttempt({
    id: newerSyncedId,
    user: budgetUser,
    title: "Newer synced",
    questions: [rebuildQ],
    answers: { [rebuildQ.id]: rebuildQ.answer! },
    submittedAt: now - 2 * day,
    reviewSynced: 1,
    snapshot: true,
  });
  await seedReviewState({
    user: budgetUser,
    questionId: rebuildQ.id,
    attemptId: newerSyncedId,
    missed: 0,
    flagged: 0,
    dueAt: null,
    lastSubmissionAt: now - 2 * day,
  });
  // Older unsynced attempt for rebuildQ triggers rebuildAffectedReviewState -> scanMatchingAttempts
  await seedAttempt({
    id: olderPendingId,
    user: budgetUser,
    title: "Older pending",
    questions: [rebuildQ],
    answers: { [rebuildQ.id]: wrongChoice(rebuildQ) },
    submittedAt: now - 20 * day,
    reviewSynced: 2,
    snapshot: true,
  });

  // Pre-spend budget so remainingSubrequests(reserve) hits 0 during scanMatchingAttempts
  authState.userId = budgetUser;
  const budgetExhaustedReview = await measure(async () => {
    api.trackSubrequest(api.SUBREQUEST_TARGET - 9); // leaves 9 before SUBREQUEST_TARGET (48)
    const res = await api.finalsGET(
      new Request(`http://localhost/api/finals/${course}?view=review`),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(res.status, 200);
    return (await res.json()) as { importingHistory: boolean; hasSubmissions: boolean };
  });
  assert.equal(
    budgetExhaustedReview.result.importingHistory,
    false,
    "Exhausted budget with zero progress must not return importingHistory=true",
  );
  assert.ok(
    budgetExhaustedReview.subrequests <= api.SUBREQUEST_TARGET,
    `GET ?view=review with exhausted budget must stay <= SUBREQUEST_TARGET (${api.SUBREQUEST_TARGET}), got ${budgetExhaustedReview.subrequests}`,
  );

  // Verify POST action=start (focus=review) refuses to create an incomplete drill when sync defers.
  const budgetStartId = crypto.randomUUID();
  const budgetStartRun = await measure(async () => {
    api.trackSubrequest(api.SUBREQUEST_TARGET - 10);
    const res = await api.finalsPOST(
      new Request(`http://localhost/api/finals/${course}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost",
          "Sec-Fetch-Site": "same-origin",
        },
        body: JSON.stringify({ action: "start", id: budgetStartId, mode: "study", focus: "review" }),
      }),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(res.status, 503, "Deferred review history must return a resumable 503");
    const body = (await res.json()) as { error?: string };
    assert.match(body.error ?? "", /review queue|history/i, "Resumable deferral error explains the review queue is still importing");
    return res.status;
  });
  assert.ok(
    budgetStartRun.subrequests <= api.SUBREQUEST_TARGET,
    `POST action=start with tight budget must stay <= SUBREQUEST_TARGET (${api.SUBREQUEST_TARGET}), got ${budgetStartRun.subrequests}`,
  );
  const skippedAttempt = await pg.query<{ id: string }>(
    "SELECT id FROM study.finals_attempts WHERE id=$1",
    [budgetStartId],
  );
  assert.equal(skippedAttempt.rows.length, 0, "Deferred review history must not create an incomplete review drill");

  // Now run reviewQueue with full fresh budget — rebuild finishes cleanly and importingHistory becomes false
  const budgetRecoveredReview = await measure(() =>
    api.reviewQueue({ user: budgetUser, course, data: fullCourseData }),
  );
  assert.equal(budgetRecoveredReview.result.importingHistory, false, "Next load finishes remaining rebuild cleanly");
  assert.ok(
    budgetRecoveredReview.subrequests < api.SUBREQUEST_TARGET,
    `Full rebuild reviewQueue must stay < SUBREQUEST_TARGET (${api.SUBREQUEST_TARGET}), got ${budgetRecoveredReview.subrequests}`,
  );
  const rebuiltRow = await pg.query<{ streak: string; missed: string }>(
    "SELECT streak, missed FROM study.finals_review_state WHERE user_id=$1 AND question_id=$2",
    [budgetUser, rebuildQ.id],
  );
  assert.equal(Number(rebuiltRow.rows[0]?.missed), 0);
  assert.equal(Number(rebuiltRow.rows[0]?.streak), 1, "Rebuilt review state reflects older miss -> newer correct");

  // =========================================================================
  // 13. Scale regression & CPU benchmark: 200 submitted attempts + 200 review entries
  // =========================================================================
  const scaleUser = "user-scale-200";
  const examVersions = Object.keys(fullCourseData.exams);
  const scaleReviewEntries: {
    attemptId: string;
    question: Question;
    missed: boolean;
    flagged: boolean;
    dueAt: number;
    subAt: number;
  }[] = [];
  const scaleAttempts: { id: string; questionIds: string[] }[] = [];
  const seenScaleQuestions = new Set<string>();

  for (let i = 0; i < 200; i++) {
    const ver = examVersions[i % examVersions.length];
    const qs = fullCourseData.exams[ver];
    const mcqQs = qs.filter((q) => Boolean(q.answer) && !q.fields?.length);
    const aid = crypto.randomUUID();
    const subAt = now - (200 - i) * 1000;
    const targetIdx = mcqQs.length - 1 - (Math.floor(i / examVersions.length) % mcqQs.length);
    const targetQ = mcqQs[targetIdx];
    const shouldMiss = i % 3 !== 0;
    const shouldFlag = i % 3 === 0;
    const answers: Record<string, string> = {};
    for (const q of qs) {
      if (!q.answer) continue;
      answers[q.id] = q.id === targetQ.id && shouldMiss ? wrongChoice(q) : q.answer;
    }
    await seedAttempt({
      id: aid,
      user: scaleUser,
      version: ver,
      title: `Practice Exam ${ver}`,
      questions: qs,
      answers,
      flags: shouldFlag ? [targetQ.id] : [],
      submittedAt: subAt,
      reviewSynced: 1,
    });
    scaleAttempts.push({ id: aid, questionIds: qs.map((q) => q.id) });

    if (!seenScaleQuestions.has(targetQ.id)) {
      seenScaleQuestions.add(targetQ.id);
      const dueAt = now - day + i;
      await seedReviewState({
        user: scaleUser,
        questionId: targetQ.id,
        attemptId: aid,
        missed: shouldMiss ? 1 : 0,
        flagged: shouldFlag ? 1 : 0,
        dueAt,
        dueFromFlag: shouldFlag ? 1 : 0,
        lastSubmissionAt: subAt,
      });
      scaleReviewEntries.push({
        attemptId: aid,
        question: targetQ,
        missed: shouldMiss,
        flagged: shouldFlag,
        dueAt,
        subAt,
      });
    }
  }
  assert.equal(scaleReviewEntries.length, 200, "Seeded 200 distinct review entries across 200 attempts");

  function instrumentCourseData(base: CourseData) {
    let examValueReads = 0;
    const examsProxy = new Proxy(base.exams, {
      get(target, prop, receiver) {
        if (typeof prop === "string" && Object.hasOwn(target, prop)) examValueReads++;
        return Reflect.get(target, prop, receiver);
      },
    });
    return {
      data: { ...base, exams: examsProxy } as CourseData,
      reads: () => examValueReads,
    };
  }

  // 9a. Regression test: questionBank(data) builds at most once per CourseData across 200 attempts
  const rqTracked = instrumentCourseData(fullCourseData);
  const rqStart = performance.now();
  const rqScale = await measure(() => api.reviewQueue({ user: scaleUser, course, data: rqTracked.data }));
  const rqElapsedMs = performance.now() - rqStart;
  assert.ok(rqScale.subrequests <= 3, `Expected 200-attempt reviewQueue <= 3 RPCs, got ${rqScale.subrequests}`);
  assert.ok(
    rqTracked.reads() <= examVersions.length * 2,
    `reviewQueue across 200 attempts must not rebuild bank Map per attempt (expected <= ${examVersions.length * 2} reads, got ${rqTracked.reads()})`,
  );
  assert.equal(rqScale.result.items.length, 200, "reviewQueue resolves all 200 review entries via questionsById");
  assert.equal(rqScale.result.dueCount, 200);
  const scaleItemById = new Map(rqScale.result.items.map((item) => [item.id, item]));
  for (const expected of scaleReviewEntries) {
    const actual = scaleItemById.get(expected.question.id);
    assert.ok(actual, `reviewQueue must include ${expected.question.id}`);
    assert.equal(actual.attemptId, expected.attemptId);
    assert.equal(actual.missed, expected.missed, `missed outcome matches for ${expected.question.id}`);
    assert.equal(actual.flagged, expected.flagged, `flagged outcome matches for ${expected.question.id}`);
    assert.equal(actual.dueAt, expected.dueAt);
  }

  const covTracked = instrumentCourseData(fullCourseData);
  const covStart = performance.now();
  const covScale = await measure(() => api.objectiveCoverage({ user: scaleUser, course, data: covTracked.data }));
  const covElapsedMs = performance.now() - covStart;
  assert.ok(covScale.subrequests <= 2, `Expected 200-attempt objectiveCoverage <= 2 RPCs, got ${covScale.subrequests}`);
  assert.ok(
    covTracked.reads() <= examVersions.length * 2,
    `objectiveCoverage across 200 attempts must not rebuild bank Map per attempt (expected <= ${examVersions.length * 2} reads, got ${covTracked.reads()})`,
  );
  assert.deepEqual(covScale.result.objectives, rqScale.result.objectives);
  assert.deepEqual(covScale.result.coverage, rqScale.result.coverage);

  // 9b. Before-vs-after CPU benchmark for 200 attempts hydration + 200 review-detail lookups
  const benchRuns = 5;
  let baselineCpuMs = 0;
  let optimizedCpuMs = 0;
  for (let run = 0; run < benchRuns; run++) {
    // Uncached baseline: rebuilds full course bank Map per attempt + linear questions.find() per review entry
    const baseStart = performance.now();
    const baseAttempts = new Map<string, Question[]>();
    for (const attempt of scaleAttempts) {
      const bank = new Map(api.questionBank(fullCourseData).map((q) => [q.id, q]));
      baseAttempts.set(attempt.id, attempt.questionIds.map((id) => bank.get(id)!));
    }
    let baseMatched = 0;
    for (const entry of scaleReviewEntries) {
      const found = baseAttempts.get(entry.attemptId)?.find(({ id }) => id === entry.question.id);
      if (found) baseMatched++;
    }
    baselineCpuMs += performance.now() - baseStart;
    assert.equal(baseMatched, 200);

    // Optimized path: WeakMap-cached questionBankIndex + per-attempt questionsById Map
    const freshData: CourseData = { ...fullCourseData };
    const optStart = performance.now();
    const optAttempts = new Map<string, ReadonlyMap<string, Question>>();
    for (const attempt of scaleAttempts) {
      const qs = api.resolveQuestions(freshData, attempt.questionIds);
      const byId = new Map<string, Question>();
      for (const q of qs) {
        if (!byId.has(q.id)) byId.set(q.id, q);
      }
      optAttempts.set(attempt.id, byId);
    }
    let optMatched = 0;
    for (const entry of scaleReviewEntries) {
      const found = optAttempts.get(entry.attemptId)?.get(entry.question.id);
      if (found) optMatched++;
    }
    optimizedCpuMs += performance.now() - optStart;
    assert.equal(optMatched, 200);
  }
  const avgBaselineCpuMs = baselineCpuMs / benchRuns;
  const avgOptimizedCpuMs = optimizedCpuMs / benchRuns;
  const cpuReductionPct = ((avgBaselineCpuMs - avgOptimizedCpuMs) / avgBaselineCpuMs) * 100;
  assert.ok(
    cpuReductionPct >= 70,
    `Expected >= 70% CPU reduction for 200-attempt hydration + review-detail lookup, got ${cpuReductionPct.toFixed(1)}% (baseline: ${avgBaselineCpuMs.toFixed(2)}ms, optimized: ${avgOptimizedCpuMs.toFixed(2)}ms)`,
  );

  // =========================================================================
  // 10. launcherSummary: steady-state zero-pending executes zero replay writes
  // =========================================================================
  const steadyLauncherUser = "user-launcher-steady";
  const steadyLauncherAttemptId = crypto.randomUUID();
  await seedAttempt({
    id: steadyLauncherAttemptId,
    user: steadyLauncherUser,
    version: "V1",
    questions: v1.slice(0, 2),
    answers: { [v1[0].id]: wrongChoice(v1[0]), [v1[1].id]: v1[1].answer! },
    submittedAt: now - 2 * day,
    reviewSynced: 1,
  });
  await seedReviewState({
    user: steadyLauncherUser,
    questionId: v1[0].id,
    attemptId: steadyLauncherAttemptId,
    missed: 1,
    flagged: 0,
    dueAt: now - day,
    lastSubmissionAt: now - 2 * day,
  });
  // Unsubmitted draft (review_synced = 0, submitted_at IS NULL) must not trigger replay
  await seedAttempt({
    id: crypto.randomUUID(),
    user: steadyLauncherUser,
    version: "V2",
    questions: v2.slice(0, 2),
    answers: {},
    submittedAt: null,
    reviewSynced: 0,
  });
  const steadyLauncherRun = await measure(() => api.launcherSummary(steadyLauncherUser));
  assert.deepEqual(steadyLauncherRun.result.readiness[course], { due: 1, latestPercent: 50 });
  assert.equal(steadyLauncherRun.studyBatches.length, 1, "Steady-state launcherSummary should use 1 study_batch RPC");
  assert.equal(steadyLauncherRun.postgrestReads.length, 0, "Steady-state launcherSummary must not hydrate course banks");
  assert.equal(
    steadyLauncherRun.allQueries.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)),
    false,
    "Steady-state launcherSummary must execute zero replay writes",
  );

  // =========================================================================
  // 11. launcherSummary: guest-import parity for premade, drill, and AI exams
  // =========================================================================
  const pkCourse = "pharmacokinetics";
  const pkCourseData = JSON.parse(
    await readFile(path.join(root, "data", `${pkCourse}.json`), "utf8"),
  ) as CourseData;
  const pkV6 = pkCourseData.exams.V6.filter((q) => q.answer && !q.fields?.length);

  // 11a. Premade exam guest import -> launcherSummary parity
  {
    const premadeUser = "user-launcher-premade";
    const premadeQuestions = fullCourseData.exams.V1;
    const mcV1 = premadeQuestions.filter((q) => q.answer && !q.fields?.length);
    const missedQ = mcV1[0];
    const flaggedCorrectQ = mcV1[1];
    const submittedAt = now - 3 * 60_000;
    const answers: Record<string, string> = Object.fromEntries(
      premadeQuestions.map((q) => [
        q.id,
        q.id === missedQ.id ? wrongChoice(q) : (q.answer ?? "A"),
      ]),
    );
    const flags = [flaggedCorrectQ.id];
    const guestId = crypto.randomUUID();
    const expectedGuest = api.computeGuestCourseReadiness([
      api.guestReadinessProjection({
        id: guestId,
        course,
        kind: "exam",
        version: "V1",
        title: "Practice Exam 1",
        mode: "exam",
        createdAt: submittedAt - 60_000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        questions: premadeQuestions,
        answers,
        flags,
        checked: [],
        cursor: 0,
      }),
    ], now);
    assert.ok(expectedGuest && expectedGuest.due >= 2, "Guest premade readiness must include missed and flagged questions");

    const imported = await api.importGuestRecords(premadeUser, {
      version: 1,
      records: [{
        id: guestId,
        course,
        version: "V1",
        mode: "exam",
        createdAt: submittedAt - 60_000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        answers,
        flags,
        checked: [],
        cursor: 0,
      }],
    });
    assert.deepEqual(imported.acknowledgedIds, [guestId]);

    const { readiness } = await api.launcherSummary(premadeUser);
    assert.deepEqual(
      readiness[course],
      expectedGuest,
      "Premade guest import launcherSummary readiness must match guestCourseReadiness on first refresh",
    );
    const syncedCheck = await pg.query<{ review_synced: string | number }>(
      "SELECT review_synced FROM study.finals_attempts WHERE user_id=$1 AND course=$2",
      [premadeUser, course],
    );
    assert.equal(Number(syncedCheck.rows[0]?.review_synced), 1, "Premade attempt must be marked review_synced=1 after replay");
  }

  // 11b. Quick drill guest import -> launcherSummary parity
  {
    const drillUser = "user-launcher-drill";
    const drillQuestions = [pkV6[0], pkV6[1], pkV6[2]];
    const submittedAt = now - 2 * 60_000;
    const answers: Record<string, string> = {
      [drillQuestions[0].id]: wrongChoice(drillQuestions[0]),
      [drillQuestions[1].id]: drillQuestions[1].answer!,
      [drillQuestions[2].id]: drillQuestions[2].answer!,
    };
    const flags = [drillQuestions[1].id];
    const guestId = crypto.randomUUID();
    const expectedGuest = api.computeGuestCourseReadiness([
      api.guestReadinessProjection({
        id: guestId,
        course: pkCourse,
        kind: "drill",
        title: "Quick drill",
        mode: "study",
        createdAt: submittedAt - 30_000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        questions: drillQuestions,
        answers,
        flags,
        checked: drillQuestions.map((q) => q.id),
        cursor: 2,
      }),
    ], now);
    assert.deepEqual(expectedGuest, { due: 2, latestPercent: 67 });

    const imported = await api.importGuestDrillRecords(drillUser, {
      version: 1,
      records: [{
        id: guestId,
        course: pkCourse,
        kind: "catalog",
        title: "Quick drill",
        mode: "study",
        createdAt: submittedAt - 30_000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        questionIds: drillQuestions.map((q) => q.id),
        answers,
        flags,
        checked: drillQuestions.map((q) => q.id),
        cursor: 2,
      }],
    });
    assert.deepEqual(imported.acknowledgedIds, [guestId]);

    const { readiness } = await api.launcherSummary(drillUser);
    assert.deepEqual(
      readiness[pkCourse],
      expectedGuest,
      "Quick drill guest import launcherSummary readiness must match guestCourseReadiness on first refresh",
    );
  }

  // 11c. AI exam guest import -> launcherSummary parity
  {
    const aiUser = "user-launcher-ai";
    authState.userId = aiUser;
    const validObjectiveId = pkCourseData.objectives[0].id;
    const aiQuestions: Question[] = Array.from({ length: 10 }, (_, idx) => ({
      ...pkV6[idx],
      id: `custom-ai-q-${idx + 1}`,
      number: idx + 1,
      objectiveIds: [validObjectiveId],
    }));
    const artifactId = crypto.randomUUID();
    const guestAttemptId = crypto.randomUUID();
    const submittedAt = now - 60_000;
    const answers: Record<string, string> = Object.fromEntries(
      aiQuestions.map((q, idx) => [q.id, idx < 3 ? wrongChoice(q) : q.answer!]),
    );
    const flags = [aiQuestions[4].id];
    const expectedGuest = api.computeGuestCourseReadiness([
      api.guestReadinessProjection({
        id: guestAttemptId,
        course: pkCourse,
        kind: "ai",
        title: "Guest AI Final",
        mode: "exam",
        createdAt: submittedAt - 30_000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        questions: aiQuestions,
        answers,
        flags,
        checked: [],
        cursor: 9,
      }),
    ], now);
    assert.deepEqual(expectedGuest, { due: 4, latestPercent: 70 });

    const signedArtifact = await api.signGuestExamArtifact({
      version: 1,
      kind: "p2-finals-guest-exam",
      id: artifactId,
      course: pkCourse,
      createdAt: submittedAt - 45_000,
      title: "Guest AI Final",
      settings: { total: 10, multipleChoice: 10, calculations: 0, mode: "exam", minutes: 30, focus: { kind: "all" } },
      questions: aiQuestions,
    });
    const req = new Request("http://localhost/api/guest/import-exam", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify({
        artifact: signedArtifact,
        attempts: [{
          id: guestAttemptId,
          guestAIId: artifactId,
          mode: "exam",
          createdAt: submittedAt - 30_000,
          updatedAt: submittedAt,
          deadline: null,
          submittedAt,
          answers,
          flags,
          checked: [],
          cursor: 9,
        }],
      }),
    });
    const res = await api.importGuestExamPOST(req);
    assert.equal(res.status, 201, `Expected 201 from import-exam, got ${res.status}: ${await res.clone().text()}`);
    authState.userId = "bench-user";

    const { readiness } = await api.launcherSummary(aiUser);
    assert.deepEqual(
      readiness[pkCourse],
      expectedGuest,
      "AI exam guest import launcherSummary readiness must match guestCourseReadiness on first refresh",
    );
  }

  // =========================================================================
  // 12. launcherSummary: legacy review_synced=0 + pending review_synced=2 reconciliation
  // =========================================================================
  {
    const crossDeviceUser = "user-launcher-cross-device";
    await seedAttempt({
      id: crypto.randomUUID(),
      user: crossDeviceUser,
      questions: [{ ...v1[0], id: "legacy-q-1" }],
      answers: { "legacy-q-1": wrongChoice(v1[0]) },
      submittedAt: now - 3 * day,
      reviewSynced: 0,
      snapshot: true,
    });
    await seedAttempt({
      id: crypto.randomUUID(),
      user: crossDeviceUser,
      questions: [{ ...v1[1], id: "pending-q-2" }],
      answers: { "pending-q-2": wrongChoice(v1[1]) },
      submittedAt: now - 2 * day,
      reviewSynced: 2,
      snapshot: true,
    });
    const { readiness } = await api.launcherSummary(crossDeviceUser);
    assert.deepEqual(readiness[course], { due: 2, latestPercent: 0 });
  }

  // =========================================================================
  // 12b. launcherSummary integrates pending review reconciliation into readiness
  // =========================================================================
  {
    const summaryUser = "user-launcher-summary-pending";
    const summaryAttemptId = crypto.randomUUID();
    await seedAttempt({
      id: summaryAttemptId,
      user: summaryUser,
      questions: [{ ...v1[2], id: "summary-pending-q" }],
      answers: { "summary-pending-q": wrongChoice(v1[2]) },
      submittedAt: now - day,
      reviewSynced: 2,
      snapshot: true,
    });
    const summary = await api.launcherSummary(summaryUser);
    assert.deepEqual(summary.readiness[course], { due: 1, latestPercent: 0 }, "launcherSummary reconciles pending history before computing readiness");
    const synced = await pg.query<{ review_synced: string | number }>(
      "SELECT review_synced FROM study.finals_attempts WHERE id=$1",
      [summaryAttemptId],
    );
    assert.equal(Number(synced.rows[0]?.review_synced), 1, "launcherSummary replay marks pending history synced");
  }

  // =========================================================================
  // 13. launcherSummary: transient replay failure in one course preserves unaffected courses & latest scores
  // =========================================================================
  {
    const faultUser = "user-launcher-fault";
    await seedAttempt({
      id: crypto.randomUUID(),
      user: faultUser,
      questions: [v1[0], v1[1]],
      answers: { [v1[0].id]: wrongChoice(v1[0]), [v1[1].id]: v1[1].answer! },
      submittedAt: now - 2 * day,
      reviewSynced: 2,
      snapshot: true,
    });
    const pkAttemptId = crypto.randomUUID();
    const pkState = {
      questionIds: [pkV6[0].id, pkV6[1].id],
      answers: { [pkV6[0].id]: wrongChoice(pkV6[0]), [pkV6[1].id]: pkV6[1].answer! },
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: { [pkV6[0].id]: [], [pkV6[1].id]: [] },
      snapshot: [pkV6[0], pkV6[1]],
    };
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
       VALUES ($1,$2,$3,NULL,NULL,'PK Drill','study',$4,$4,NULL,$4,1,$5,2)`,
      [pkAttemptId, faultUser, pkCourse, now - day, JSON.stringify(pkState)],
    );

    studyBatchFault = (statements) =>
      statements.some((s) => s.query.includes("review_synced=2") && s.args.includes(pkCourse));
    try {
      const { readiness } = await api.launcherSummary(faultUser);
      assert.deepEqual(readiness[course], { due: 1, latestPercent: 50 }, "Unaffected course must still reconcile due count");
      assert.deepEqual(readiness[pkCourse], { due: 0, latestPercent: 50 }, "Failed course must still return its latest score");
    } finally {
      studyBatchFault = null;
    }
    // Subsequent load recovers cleanly once the transient error clears
    const { readiness: recovered } = await api.launcherSummary(faultUser);
    assert.deepEqual(recovered[pkCourse], { due: 1, latestPercent: 50 }, "Failed course must recover on next launcherSummary");
  }

  // =========================================================================
  // 14. launcherSummary: backlog > historyPageSize (16) replays 1 bounded page per load
  // =========================================================================
  {
    const backlogUser = "user-launcher-backlog";
    for (let i = 0; i < 20; i++) {
      const q = { ...v1[0], id: `backlog-q-${i}` };
      await seedAttempt({
        id: crypto.randomUUID(),
        user: backlogUser,
        questions: [q],
        answers: { [q.id]: wrongChoice(q) },
        submittedAt: now - (30 - i) * 60_000,
        reviewSynced: 2,
        snapshot: true,
      });
    }
    const { readiness: firstPass } = await api.launcherSummary(backlogUser);
    assert.deepEqual(
      firstPass[course],
      { due: 16, latestPercent: 0 },
      "First launcherSummary pass must replay exactly one historyPageSize (16) page",
    );
    const remainingAfterFirst = await pg.query<{ pending: string | number }>(
      "SELECT COUNT(*) AS pending FROM study.finals_attempts WHERE user_id=$1 AND course=$2 AND review_synced=2",
      [backlogUser, course],
    );
    assert.equal(Number(remainingAfterFirst.rows[0]?.pending), 4, "4 attempts must remain pending after first bounded page");

    const { readiness: secondPass } = await api.launcherSummary(backlogUser);
    assert.deepEqual(secondPass[course], { due: 20, latestPercent: 0 }, "Second launcherSummary pass must finish remaining 4 attempts");
    const remainingAfterSecond = await pg.query<{ pending: string | number }>(
      "SELECT COUNT(*) AS pending FROM study.finals_attempts WHERE user_id=$1 AND course=$2 AND review_synced=2",
      [backlogUser, course],
    );
    assert.equal(Number(remainingAfterSecond.rows[0]?.pending), 0, "Zero attempts should remain pending after second pass");
  }
  // =========================================================================
  // 15. Opt-in submitted history & SQL review filter / LIMIT payload verification (200 attempts)
  // =========================================================================
  let reviewQueue200Bytes = 0;
  let dueDrill200Bytes = 0;
  let maxReviewDrill200Bytes = 0;
  let idempotentRetry200Bytes = 0;
  let expiredRefresh200Bytes = 0;
  {
    const payloadUser = "user-drill-payload-200";
    const payloadScope = { user: payloadUser, course, data: fullCourseData };
    const bankQuestions = api.questionBank(fullCourseData).filter((q) => Boolean(q.answer));
    assert.ok(bankQuestions.length >= 210, "Expected at least 210 MCQ bank questions in pharmacy-practice-iii");
    const snapshotSize = 9;
    const seededAttempts: Array<{ id: string; submittedAt: number; primaryQuestion: Question }> = [];
    for (let i = 0; i < 200; i++) {
      const aid = crypto.randomUUID();
      const submittedAt = now - (210 - i) * 60_000;
      const primary = bankQuestions[i];
      const fillerStart = (i * 3) % Math.max(1, allV1.length - snapshotSize);
      const questions = [
        primary,
        ...allV1.slice(fillerStart, fillerStart + snapshotSize - 1).filter((q) => q.id !== primary.id),
      ];
      const answers: Record<string, string> = {};
      for (const q of questions) answers[q.id] = q.answer ?? "A";
      // Make review-queue candidates missed when appropriate
      const isMissed = i >= 170 && i < 190; // 20 missed
      if (isMissed) answers[primary.id] = wrongChoice(primary);
      await seedAttempt({
        id: aid,
        user: payloadUser,
        questions,
        answers,
        flags: i >= 175 && i < 195 ? [primary.id] : [],
        submittedAt,
        reviewSynced: 1,
        snapshot: true,
      });
      seededAttempts.push({ id: aid, submittedAt, primaryQuestion: primary });
    }

    // Seed 30 review-state entries (indices 170..199) covering >15 items per filter,
    // plus 2 non-matching entries (indices 168..169) that must be excluded.
    const dueSeeded: Array<{ qid: string; dueAt: number }> = [];
    for (let i = 168; i < 200; i++) {
      const { id: aid, submittedAt, primaryQuestion } = seededAttempts[i];
      const missed = i >= 170 && i < 190 ? 1 : 0; // 20 missed
      const flagged = i >= 175 && i < 195 ? 1 : 0; // 20 flagged
      const isDueItem = i >= 178 && i < 198; // 20 due
      const isUnsureItem = i >= 180 && i < 200; // 20 unsure
      const dueAt = isDueItem ? now - (200 - i) * 1000 : now + 5 * day;
      if (isDueItem) dueSeeded.push({ qid: primaryQuestion.id, dueAt });
      await seedReviewState({
        user: payloadUser,
        questionId: primaryQuestion.id,
        attemptId: aid,
        missed,
        flagged,
        dueAt,
        lastSubmissionAt: submittedAt,
      });
      if (isUnsureItem) {
        await pg.query(
          `INSERT INTO study.finals_study_items (user_id, course, id, payload, updated_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [payloadUser, course, `confidence:${primaryQuestion.id}`, JSON.stringify({ confidence: 1 }), now],
        );
      }
    }

    const isSubmittedLimit200 = (q: string) =>
      q.includes("FROM finals_attempts") && q.includes("LIMIT 200");

    // 15a. reviewQueue MUST still execute submittedAttemptsStatement (LIMIT 200) and return full summary
    const rqPayload = await measure(() => api.reviewQueue(payloadScope));
    reviewQueue200Bytes = rqPayload.studyBatchResponseBytes;
    assert.ok(
      rqPayload.allQueries.some(isSubmittedLimit200),
      "reviewQueue must still execute submittedAttemptsStatement (LIMIT 200)",
    );
    assert.equal(rqPayload.result.items.length, 30, "reviewQueue returns all 30 active review items");
    assert.equal(rqPayload.result.dueCount, 20, "reviewQueue dueCount matches 20 due items");
    assert.equal(rqPayload.result.hasSubmissions, true);
    assert.ok(rqPayload.result.objectives.length > 0, "reviewQueue populates objective mastery");
    assert.ok(rqPayload.result.coverage.length > 0, "reviewQueue populates course coverage");

    // 15b. Due drill start: zero LIMIT 200, < 300 KiB, exact due_at ordering
    const dueDrillId = crypto.randomUUID();
    const dueRun = await measure(() =>
      api.startAttempt(payloadScope, { id: dueDrillId, mode: "study", focus: "due" }),
    );
    dueDrill200Bytes = dueRun.studyBatchResponseBytes;
    assert.equal(
      dueRun.allQueries.filter(isSubmittedLimit200).length,
      0,
      "Due drill start must never execute submittedAttemptsStatement (LIMIT 200)",
    );
    assert.ok(
      dueRun.studyBatchResponseBytes < 300 * 1024,
      `Due drill study_batch payload must be < 300 KiB, got ${(dueRun.studyBatchResponseBytes / 1024).toFixed(1)} KiB`,
    );
    const expectedDueIds = dueSeeded
      .sort((a, b) => a.dueAt - b.dueAt || (a.qid < b.qid ? -1 : a.qid > b.qid ? 1 : 0))
      .slice(0, 5)
      .map((item) => item.qid);
    assert.deepEqual(
      dueRun.result.questions.map((q) => q.id),
      expectedDueIds,
      "Due drill must select exact top 5 due questions in due_at order",
    );

    // 15c. Review drill start across all 5 filters: zero LIMIT 200, SQL filter + LIMIT ?, < 300 KiB, exact baseline JS parity
    const filterExpectations: Array<{
      filter: "all" | "missed" | "flagged" | "due" | "unsure";
      sqlPredicate: RegExp;
      jsPredicate: (item: typeof rqPayload.result.items[number]) => boolean;
    }> = [
      {
        filter: "all",
        sqlPredicate: /r\.missed=1 OR r\.flagged=1 OR \(r\.due_at IS NOT NULL AND r\.due_at<=\(\$1->>\d+\)::bigint\) OR s\.id IS NOT NULL/,
        jsPredicate: () => true,
      },
      {
        filter: "missed",
        sqlPredicate: /AND r\.missed=1\b/,
        jsPredicate: (item) => item.missed,
      },
      {
        filter: "flagged",
        sqlPredicate: /AND r\.flagged=1\b/,
        jsPredicate: (item) => item.flagged,
      },
      {
        filter: "due",
        sqlPredicate: /AND \(r\.due_at IS NOT NULL AND r\.due_at<=\(\$1->>\d+\)::bigint\)/,
        jsPredicate: (item) => item.dueAt !== undefined && item.dueAt <= now,
      },
      {
        filter: "unsure",
        sqlPredicate: /AND s\.id IS NOT NULL\b/,
        jsPredicate: (item) => Boolean(item.unsure),
      },
    ];

    let retryTargetId = "";
    for (const { filter, sqlPredicate, jsPredicate } of filterExpectations) {
      const drillId = crypto.randomUUID();
      if (!retryTargetId) retryTargetId = drillId;
      const run = await measure(() =>
        api.startAttempt(payloadScope, { id: drillId, mode: "study", focus: "review", reviewFilter: filter }),
      );
      maxReviewDrill200Bytes = Math.max(maxReviewDrill200Bytes, run.studyBatchResponseBytes);
      assert.equal(
        run.allQueries.filter(isSubmittedLimit200).length,
        0,
        `Review drill (${filter}) must never execute submittedAttemptsStatement (LIMIT 200)`,
      );
      const listQuery = run.allQueries.find(
        (q) => q.includes("FROM finals_review_state r") && q.includes("LEFT JOIN finals_study_items s"),
      );
      assert.ok(listQuery, `Review drill (${filter}) must query finals_review_state`);
      assert.match(
        listQuery,
        sqlPredicate,
        `Review drill (${filter}) SQL must contain filter predicate ${sqlPredicate}`,
      );
      assert.match(
        listQuery,
        /ORDER BY r\.last_submission_at DESC, r\.last_submission_id DESC, r\.question_id LIMIT \(\$1->>\d+\)::bigint/,
        `Review drill (${filter}) SQL must preserve ORDER BY and append parameterized LIMIT`,
      );
      assert.ok(
        run.studyBatchResponseBytes < 300 * 1024,
        `Review drill (${filter}) study_batch payload must be < 300 KiB, got ${(run.studyBatchResponseBytes / 1024).toFixed(1)} KiB`,
      );
      const expectedIds = rqPayload.result.items
        .filter(jsPredicate)
        .slice(0, 15)
        .map((item) => item.id);
      assert.equal(expectedIds.length, 15, `Fixture must have at least 15 matching items for filter=${filter}`);
      assert.deepEqual(
        run.result.questions.map((q) => q.id),
        expectedIds,
        `Review drill (${filter}) must match baseline JS-filtered & sliced question IDs in exact order`,
      );
    }

    // 15d. Idempotent retry with existingAttemptId: zero LIMIT 200, 1 RPC, < 300 KiB
    const retryRun = await measure(() =>
      api.startAttempt(payloadScope, { id: retryTargetId, mode: "study", focus: "review", reviewFilter: "all" }),
    );
    idempotentRetry200Bytes = retryRun.studyBatchResponseBytes;
    assert.equal(
      retryRun.allQueries.filter(isSubmittedLimit200).length,
      0,
      "Idempotent startAttempt retry must never execute submittedAttemptsStatement (LIMIT 200)",
    );
    assert.equal(retryRun.subrequests, 1, "Idempotent startAttempt retry completes in 1 RPC");
    assert.ok(
      retryRun.studyBatchResponseBytes < 300 * 1024,
      `Idempotent retry study_batch payload must be < 300 KiB, got ${(retryRun.studyBatchResponseBytes / 1024).toFixed(1)} KiB`,
    );

    // 15e. Expired-attempt refresh path: zero LIMIT 200 in both initial and refresh batches, < 300 KiB
    const expiredId = crypto.randomUUID();
    const expiredQ = bankQuestions[205];
    await seedAttempt({
      id: expiredId,
      user: payloadUser,
      questions: [expiredQ],
      answers: { [expiredQ.id]: wrongChoice(expiredQ) },
      submittedAt: null,
      deadline: now - 10_000,
      reviewSynced: 0,
      snapshot: true,
    });
    const expDrillId = crypto.randomUUID();
    const expDrillRun = await measure(() =>
      api.startAttempt(payloadScope, { id: expDrillId, mode: "study", focus: "review", reviewFilter: "missed" }),
    );
    expiredRefresh200Bytes = expDrillRun.studyBatchResponseBytes;
    assert.equal(
      expDrillRun.allQueries.filter(isSubmittedLimit200).length,
      0,
      "Expired-attempt refresh path in startAttempt must never execute submittedAttemptsStatement (LIMIT 200)",
    );
    assert.ok(
      expDrillRun.studyBatchResponseBytes < 300 * 1024,
      `Expired-refresh drill study_batch payload must be < 300 KiB, got ${(expDrillRun.studyBatchResponseBytes / 1024).toFixed(1)} KiB`,
    );
    assert.equal(
      expDrillRun.result.questions[0]?.id,
      expiredQ.id,
      "Freshly finalized expired attempt's missed question appears first in missed review drill",
    );
    const finalizedRow = await pg.query<{ submitted_at: string | null }>(
      "SELECT submitted_at FROM study.finals_attempts WHERE id=$1",
      [expiredId],
    );
    assert.ok(finalizedRow.rows[0]?.submitted_at !== null, "Expired attempt was finalized");
  }

  // Print benchmark summary
  console.log("Review batching & coverage benchmark (steady-state PostgREST RPCs via subrequestCount()):");
  console.log(`  reviewQueue:           ${rq.subrequests} RPCs (baseline: 10–13+, target: <= 3)`);
  console.log(`  startAttempt (review): ${sr.subrequests} RPCs (baseline: 12+, target: <= 4)`);
  console.log(`  startAttempt (due):    ${sd.subrequests} RPCs (baseline: 12+, target: <= 4)`);
  console.log(`  objectiveCoverage:     ${cov.subrequests} RPCs (baseline: 10–13+, target: <= 2)`);
  console.log(`  GET ?view=coverage:    ${httpCov.subrequests} RPCs (baseline: 10–13+, target: <= 2)`);
  console.log(`  readySets (65 exams):  ${chunkRun.subrequests} RPC  (baseline: 2 sequential, target: 1)`);
  console.log(`  listAttempts (23+1):   ${listRun.subrequests} RPCs (baseline: 52, target: <= 10)`);
  console.log(`  listAttempts (10 exp): ${expBatchRun.subrequests} RPCs (baseline: 21–31, target: <= 4)`);
  console.log(`  syncReview (128 qs):   ${reviewLookupQueries.length} lookup RPC (baseline: 3 sequential, target: 1)`);
  console.log("200-attempt / 200-review-entry scale benchmark (pharmacy-practice-iii, 700-question bank):");
  console.log(`  hydration + review lookup CPU: ${avgOptimizedCpuMs.toFixed(2)}ms vs ${avgBaselineCpuMs.toFixed(2)}ms baseline (${cpuReductionPct.toFixed(1)}% reduction, target: >= 70%)`);
  console.log(`  end-to-end PGlite reviewQueue:       ${rqElapsedMs.toFixed(2)}ms (${rqScale.subrequests} RPCs)`);
  console.log(`  end-to-end PGlite objectiveCoverage: ${covElapsedMs.toFixed(2)}ms (${covScale.subrequests} RPCs)`);
  console.log("200-attempt drill-start study_batch payload bytes (pharmacy-practice-iii):");
  console.log(`  reviewQueue (opt-in LIMIT 200):      ${(reviewQueue200Bytes / 1024).toFixed(1)} KiB`);
  console.log(`  startAttempt (due, 5 qs):            ${(dueDrill200Bytes / 1024).toFixed(1)} KiB (target: < 300 KiB)`);
  console.log(`  startAttempt (review max, 15 qs):    ${(maxReviewDrill200Bytes / 1024).toFixed(1)} KiB (target: < 300 KiB)`);
  console.log(`  startAttempt (idempotent retry):     ${(idempotentRetry200Bytes / 1024).toFixed(1)} KiB (target: < 300 KiB)`);
  console.log(`  startAttempt (expired refresh):      ${(expiredRefresh200Bytes / 1024).toFixed(1)} KiB (target: < 300 KiB)`);
  console.log("All review batching and coverage verification checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}

