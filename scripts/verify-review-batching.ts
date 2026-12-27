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
await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
await pg.exec(studyMigration);
await pg.exec(batchMigration);
await pg.exec(summaryJsonMigration);
await pg.exec(scopedBatchMigration);

// Wire global fetch so @supabase/supabase-js + trackedFetch hit PGlite's real public.study_batch
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
      lock_keys?: string[];
    };
    rpcLog.push({
      kind: "study_batch",
      url,
      queries: body.statements.map((s) => s.query),
    });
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
    return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT practice_questions"] });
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
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT drills"] });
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
      export { launcherReadiness, reviewQueue, startAttempt, objectiveCoverage, quizProgress, submitAttempt, setPersistentReviewFlag } from "./lib/finals/attempts";
      export { questionBank, questionBankIndex, resolveQuestions } from "./lib/finals/catalog";
      export { readySets } from "./lib/finals/custom-store";
      export { importGuestRecords } from "./lib/finals/guest-import";
      export { importGuestDrillRecords } from "./lib/finals/guest-drill-import";
      export { POST as importGuestExamPOST } from "./app/api/guest/import-exam/route";
      export { signGuestExamArtifact } from "./lib/finals/guest-ai";
      export { computeGuestCourseReadiness, guestReadinessProjection } from "./lib/finals/guest-store";
      export { runWithSubrequestBudget, subrequestCount } from "./lib/subrequest-budget";
      export { GET as finalsGET } from "./app/api/finals/[course]/route";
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
  launcherReadiness: (user: string) => Promise<Record<string, { due: number; latestPercent: number | null }>>;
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
    items: { id: string; missed: boolean; flagged: boolean; attemptId: string; dueAt?: number }[];
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
    importingHistory: boolean;
    dueCount: number;
  }>;
  startAttempt: (
    scope: { user: string; course: string; data: CourseData },
    input: { id: string; mode: "exam" | "study"; focus?: string; reviewFilter?: "all" | "missed" | "flagged"; minutes?: number },
  ) => Promise<{ id: string; title: string; questions: { id: string }[] }>;
  objectiveCoverage: (scope: { user: string; course: string; data: CourseData }) => Promise<{
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
  }>;
  quizProgress: (scope: { user: string; course: string; data: CourseData }) => Promise<{ id: string; missed: boolean }[]>;
  questionBank: (data: CourseData) => Question[];
  questionBankIndex: (data: CourseData) => ReadonlyMap<string, Question>;
  resolveQuestions: (data: CourseData, ids: string[]) => Question[];
  readySets: (scope: { user: string; course: string }, ids: string[]) => Promise<Map<string, Question[]>>;
  runWithSubrequestBudget: <T>(fn: () => Promise<T>) => Promise<T>;
  subrequestCount: () => number;
  finalsGET: (request: Request, context: { params: Promise<{ course: string }> }) => Promise<Response>;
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
  return {
    result,
    subrequests,
    studyBatches: rpcLog.filter((entry) => entry.kind === "study_batch"),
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
  const correctionQueries = rq.allQueries.filter((q) => q.includes("SELECT c.id,c.question_id,c.revision FROM finals_question_corrections c"));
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

  // 1c. Steady-state startAttempt (idempotent retry with existing id)
  const srIdem = await measure(() =>
    api.startAttempt(steadyScope, { id: startReviewId, mode: "study", focus: "review", reviewFilter: "missed" }),
  );
  assert.equal(srIdem.subrequests, 1, `Expected idempotent startAttempt to complete in 1 RPC, got ${srIdem.subrequests}`);
  assert.equal(srIdem.result.id, startReviewId);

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
    corrRun.allQueries.filter((q) => q.includes("SELECT c.id,c.question_id,c.revision FROM finals_question_corrections c")).length,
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
  // 9. Scale regression & CPU benchmark: 200 submitted attempts + 200 review entries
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
  const qpTracked = instrumentCourseData(fullCourseData);
  const qpStart = performance.now();
  const qpScale = await measure(() => api.quizProgress({ user: scaleUser, course, data: qpTracked.data }));
  const qpElapsedMs = performance.now() - qpStart;
  assert.equal(
    qpTracked.reads(),
    examVersions.length,
    `quizProgress across 200 attempts must read each exam version once (${examVersions.length}), got ${qpTracked.reads()}`,
  );
  assert.ok(qpScale.result.length > 0, "quizProgress returns graded question progress across 200 attempts");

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
  // 10. launcherReadiness: steady-state zero-pending executes zero replay writes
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
  const steadyLauncherRun = await measure(() => api.launcherReadiness(steadyLauncherUser));
  assert.deepEqual(steadyLauncherRun.result[course], { due: 1, latestPercent: 50 });
  assert.equal(steadyLauncherRun.studyBatches.length, 1, "Steady-state launcherReadiness should use 1 study_batch RPC");
  assert.equal(steadyLauncherRun.postgrestReads.length, 0, "Steady-state launcherReadiness must not hydrate course banks");
  assert.equal(
    steadyLauncherRun.allQueries.some((q) => /^\s*(INSERT|UPDATE|DELETE)\b/i.test(q)),
    false,
    "Steady-state launcherReadiness must execute zero replay writes",
  );

  // =========================================================================
  // 11. launcherReadiness: guest-import parity for premade, drill, and AI exams
  // =========================================================================
  const pkCourse = "pharmacokinetics";
  const pkCourseData = JSON.parse(
    await readFile(path.join(root, "data", `${pkCourse}.json`), "utf8"),
  ) as CourseData;
  const pkV6 = pkCourseData.exams.V6.filter((q) => q.answer && !q.fields?.length);

  // 11a. Premade exam guest import -> launcherReadiness parity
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

    const readiness = await api.launcherReadiness(premadeUser);
    assert.deepEqual(
      readiness[course],
      expectedGuest,
      "Premade guest import launcherReadiness must match guestCourseReadiness on first refresh",
    );
    const syncedCheck = await pg.query<{ review_synced: string | number }>(
      "SELECT review_synced FROM study.finals_attempts WHERE user_id=$1 AND course=$2",
      [premadeUser, course],
    );
    assert.equal(Number(syncedCheck.rows[0]?.review_synced), 1, "Premade attempt must be marked review_synced=1 after replay");
  }

  // 11b. Quick drill guest import -> launcherReadiness parity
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

    const readiness = await api.launcherReadiness(drillUser);
    assert.deepEqual(
      readiness[pkCourse],
      expectedGuest,
      "Quick drill guest import launcherReadiness must match guestCourseReadiness on first refresh",
    );
  }

  // 11c. AI exam guest import -> launcherReadiness parity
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

    const readiness = await api.launcherReadiness(aiUser);
    assert.deepEqual(
      readiness[pkCourse],
      expectedGuest,
      "AI exam guest import launcherReadiness must match guestCourseReadiness on first refresh",
    );
  }

  // =========================================================================
  // 12. launcherReadiness: legacy review_synced=0 + pending review_synced=2 reconciliation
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
    const readiness = await api.launcherReadiness(crossDeviceUser);
    assert.deepEqual(readiness[course], { due: 2, latestPercent: 0 });
  }

  // =========================================================================
  // 13. launcherReadiness: transient replay failure in one course preserves unaffected courses & latest scores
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
      const readiness = await api.launcherReadiness(faultUser);
      assert.deepEqual(readiness[course], { due: 1, latestPercent: 50 }, "Unaffected course must still reconcile due count");
      assert.deepEqual(readiness[pkCourse], { due: 0, latestPercent: 50 }, "Failed course must still return its latest score");
    } finally {
      studyBatchFault = null;
    }
    // Subsequent load recovers cleanly once the transient error clears
    const recovered = await api.launcherReadiness(faultUser);
    assert.deepEqual(recovered[pkCourse], { due: 1, latestPercent: 50 }, "Failed course must recover on next launcherReadiness");
  }

  // =========================================================================
  // 14. launcherReadiness: backlog > historyPageSize (16) replays 1 bounded page per load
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
    const firstPass = await api.launcherReadiness(backlogUser);
    assert.deepEqual(
      firstPass[course],
      { due: 16, latestPercent: 0 },
      "First launcherReadiness pass must replay exactly one historyPageSize (16) page",
    );
    const remainingAfterFirst = await pg.query<{ pending: string | number }>(
      "SELECT COUNT(*) AS pending FROM study.finals_attempts WHERE user_id=$1 AND course=$2 AND review_synced=2",
      [backlogUser, course],
    );
    assert.equal(Number(remainingAfterFirst.rows[0]?.pending), 4, "4 attempts must remain pending after first bounded page");

    const secondPass = await api.launcherReadiness(backlogUser);
    assert.deepEqual(secondPass[course], { due: 20, latestPercent: 0 }, "Second launcherReadiness pass must finish remaining 4 attempts");
    const remainingAfterSecond = await pg.query<{ pending: string | number }>(
      "SELECT COUNT(*) AS pending FROM study.finals_attempts WHERE user_id=$1 AND course=$2 AND review_synced=2",
      [backlogUser, course],
    );
    assert.equal(Number(remainingAfterSecond.rows[0]?.pending), 0, "Zero attempts should remain pending after second pass");
  }
  // Print benchmark summary
  console.log("Review batching & coverage benchmark (steady-state PostgREST RPCs via subrequestCount()):");
  console.log(`  reviewQueue:           ${rq.subrequests} RPCs (baseline: 10–13+, target: <= 3)`);
  console.log(`  startAttempt (review): ${sr.subrequests} RPCs (baseline: 12+, target: <= 4)`);
  console.log(`  startAttempt (due):    ${sd.subrequests} RPCs (baseline: 12+, target: <= 4)`);
  console.log(`  objectiveCoverage:     ${cov.subrequests} RPCs (baseline: 10–13+, target: <= 2)`);
  console.log(`  GET ?view=coverage:    ${httpCov.subrequests} RPCs (baseline: 10–13+, target: <= 2)`);
  console.log(`  readySets (65 exams):  ${chunkRun.subrequests} RPC  (baseline: 2 sequential, target: 1)`);
  console.log("200-attempt / 200-review-entry scale benchmark (pharmacy-practice-iii, 700-question bank):");
  console.log(`  hydration + review lookup CPU: ${avgOptimizedCpuMs.toFixed(2)}ms vs ${avgBaselineCpuMs.toFixed(2)}ms baseline (${cpuReductionPct.toFixed(1)}% reduction, target: >= 70%)`);
  console.log(`  end-to-end PGlite reviewQueue:       ${rqElapsedMs.toFixed(2)}ms (${rqScale.subrequests} RPCs)`);
  console.log(`  end-to-end PGlite objectiveCoverage: ${covElapsedMs.toFixed(2)}ms (${covScale.subrequests} RPCs)`);
  console.log(`  end-to-end PGlite quizProgress:      ${qpElapsedMs.toFixed(2)}ms (${qpScale.subrequests} RPCs)`);
  console.log("All review batching and coverage verification checks passed.");
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
