import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { AttemptState, Choice, CourseData, Question, ReviewItem } from "../lib/finals/types";
import { drillPool } from "../lib/finals/catalog";

const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

const v1Questions = fullCourseData.exams.V1;
const v2Questions = fullCourseData.exams.V2;
assert.ok(v1Questions && v1Questions.length >= 25, "Expected >= 25 V1 questions");
assert.ok(v2Questions && v2Questions.length >= 25, "Expected >= 25 V2 questions");

const mcQuestions = drillPool(fullCourseData).filter((q) => !q.fields?.length);
assert.ok(mcQuestions.length >= 20, "Expected >= 20 MC questions in drillPool");

function wrongChoice(q: Question): Choice {
  const options: Choice[] = ["A", "B", "C", "D"];
  return options.find((c) => c !== q.answer) ?? "A";
}

function makeCalcQuestion(id: string, objectiveId: string, source: Question["sources"][number]): Question {
  return {
    id,
    number: 1,
    stem: "Calculate the loading dose (mg) and maintenance rate (mg/hr) for a 70 kg patient.",
    options: [],
    fields: [
      {
        id: "loading",
        label: "Loading dose",
        unit: "mg",
        expected: "140",
        decimals: 1,
      },
      {
        id: "rate",
        label: "Maintenance rate",
        unit: "mg/hr",
        expected: "12.5",
        decimals: 1,
      },
    ],
    rationale: "Loading dose = 2 mg/kg * 70 kg = 140 mg; maintenance rate = 12.5 mg/hr.",
    objectiveIds: [objectiveId],
    sources: [source],
  };
}

function makeCustomExamQuestions(examIndex: number, count: number): Question[] {
  const objA = fullCourseData.objectives[examIndex % fullCourseData.objectives.length]!.id;
  const objB = fullCourseData.objectives[(examIndex + 1) % fullCourseData.objectives.length]!.id;
  const source = v1Questions[0]!.sources[0]!;
  const padding = `Clinical pharmacology reference notes for custom exam ${examIndex}: `.repeat(20);
  const questions: Question[] = [];
  for (let i = 0; i < count; i += 1) {
    questions.push({
      id: `custom-bench-${examIndex}-q${i}`,
      number: i + 1,
      stem: `Custom clinical case #${examIndex}-${i}: ${padding}`,
      options: [
        "Option A: Standard first-line therapy with renal dose adjustment",
        "Option B: Alternative second-line agent with hepatic clearance",
        "Option C: Contraindicated combination due to CYP3A4 inhibition",
        "Option D: Supportive monitoring without pharmacologic intervention",
      ],
      answer: (["A", "B", "C", "D"] as const)[i % 4],
      rationale: `Detailed evidence-backed rationale for case #${examIndex}-${i}. ${padding}`,
      objectiveIds: i % 2 === 0 ? [objA] : [objA, objB],
      sources: [source],
    });
  }
  return questions;
}

type LoggedStudyBatch = {
  queries: string[];
  responseBytes: number;
  results: { results: Record<string, unknown>[]; meta: { changes: number }; success: boolean }[];
};

const batchLog: LoggedStudyBatch[] = [];
const pg = new PGlite();

const migrations = [
  "supabase/migrations/202612180002_study.sql",
  "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
  "supabase/migrations/202612180017_finals_custom_exams_summary_json.sql",
  "supabase/migrations/202612180021_scoped_study_batch_locks_and_rate_rpc.sql",
  "supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql",
  "supabase/migrations/202612180033_finals_attempts_review_summary.sql",
];

await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
for (const migration of migrations) {
  await pg.exec(await readFile(path.join(root, migration), "utf8"));
}

const rawJsonParse = JSON.parse;
let stateBlobParseCount = 0;

const globalMetrics = globalThis as typeof globalThis & {
  __gradeAnswerCalls?: number;
};

function withMetrics<T>(fn: () => Promise<T>): Promise<{
  result: T;
  stateBlobParses: number;
  gradeAnswerCalls: number;
  batches: LoggedStudyBatch[];
  totalBytes: number;
  wallMs: number;
}> {
  batchLog.length = 0;
  stateBlobParseCount = 0;
  globalMetrics.__gradeAnswerCalls = 0;
  const start = performance.now();
  const patchedParse: typeof JSON.parse = function patchedJsonParse(
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) {
    if (
      typeof text === "string" &&
      text.startsWith("{") &&
      (text.includes('"questionIds"') || text.includes('"settings"'))
    ) {
      stateBlobParseCount += 1;
    }
    return rawJsonParse.call(JSON, text, reviver);
  };
  JSON.parse = patchedParse;
  return fn().then(
    (result) => {
      const wallMs = performance.now() - start;
      JSON.parse = rawJsonParse;
      const batches = batchLog.map((b) => ({ ...b }));
      const totalBytes = batches.reduce((sum, b) => sum + b.responseBytes, 0);
      return {
        result,
        stateBlobParses: stateBlobParseCount,
        gradeAnswerCalls: globalMetrics.__gradeAnswerCalls ?? 0,
        batches,
        totalBytes,
        wallMs,
      };
    },
    (error) => {
      JSON.parse = rawJsonParse;
      throw error;
    },
  );
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = rawJsonParse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
      lock_keys?: string[];
    };
    const res = await pg.query<{ out: LoggedStudyBatch["results"] }>(
      "select public.study_batch($1::jsonb, $2::text[]) as out",
      [JSON.stringify(body.statements), body.lock_keys ?? null],
    );
    const results = res.rows[0]?.out ?? [];
    const responseText = JSON.stringify(results);
    batchLog.push({
      queries: body.statements.map((s) => s.query),
      responseBytes: Buffer.byteLength(responseText, "utf8"),
      results,
    });
    return new Response(responseText, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const answersPath = path.join(root, "lib/finals/answers.ts");

const bundled = await build({
  stdin: {
    contents: `
      export {
        reviewQueue,
        objectiveCoverage,
        drillPoolSummary,
        startAttempt,
        submitAttempt,
        setPersistentReviewFlag,
      } from "./lib/finals/attempts";
      export { buildAttemptReviewSummary, serializeAttemptReviewSummary } from "./lib/finals/attempt-review-summary";
      export { applyQuestionCorrections, loadQuestionCorrections } from "./lib/finals/question-grading";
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
      name: "attempt-review-summary-fixture",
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
            };
          `,
          loader: "js",
        }));
        // Instrument gradeAnswer calls across the entire bundle.
        builder.onResolve({ filter: /^\.\/answers$/ }, (args) => {
          if (args.importer === answersPath || args.namespace === "grade-instrument") {
            return { path: answersPath };
          }
          if (args.resolveDir.endsWith(path.join("lib", "finals"))) {
            return { path: "answers-instrumented", namespace: "grade-instrument" };
          }
          return null;
        });
        builder.onLoad({ filter: /^answers-instrumented$/, namespace: "grade-instrument" }, () => ({
          resolveDir: root,
          contents: `
            import * as realAnswers from "./lib/finals/answers";
            export * from "./lib/finals/answers";
            export function gradeAnswer(question, answer) {
              globalThis.__gradeAnswerCalls = (globalThis.__gradeAnswerCalls || 0) + 1;
              return realAnswers.gradeAnswer(question, answer);
            }
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "attempt-review-summary-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0]!.text, "utf8");

type Scope = { user: string; course: string; data: CourseData };
type BundleApi = {
  reviewQueue: (scope: Scope) => Promise<{
    items: ReviewItem[];
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
    importingHistory: boolean;
    dueCount: number;
    submittedAttemptIds: string[];
  }>;
  objectiveCoverage: (scope: Scope) => Promise<{
    objectives: { id: string; correct: number; total: number }[];
    coverage: { id: string; answered: number; correct: number; drillAvailable: boolean }[];
    hasSubmissions: boolean;
  }>;
  drillPoolSummary: (scope: Scope) => Promise<{
    items: { objectiveIds: string[]; answered: boolean; missed: boolean; flagged: boolean }[];
  }>;
  startAttempt: (
    scope: Scope,
    input: {
      id: string;
      mode: "exam" | "study";
      pool?: "all" | "unused" | "incorrect" | "flagged";
      topics?: string[];
      count?: number;
    },
  ) => Promise<{ id: string; questions: { id: string }[] }>;
  submitAttempt: (scope: Scope, id: string, revision: number) => Promise<{ id: string; score: number | null }>;
  setPersistentReviewFlag: (
    scope: Scope,
    input: { attemptId: string; qid: string; flagged: boolean },
  ) => Promise<{ flagged: boolean; dueAt: number | null }>;
  buildAttemptReviewSummary: (questions: readonly Question[], state: Pick<AttemptState, "answers" | "flags">) => unknown;
  serializeAttemptReviewSummary: (summary: unknown) => string;
  loadQuestionCorrections: (scope: { user: string; course: string }) => Promise<unknown>;
  applyQuestionCorrections: (
    scope: { user: string; course: string },
    questions: Question[],
    active?: unknown,
  ) => Promise<{ questions: Question[]; revisions: Record<string, string>; correctionSeq: number }>;
};

const api = (await import(bundlePath)) as BundleApi;

function assertZeroStateBlobsTransferred(
  batches: LoggedStudyBatch[],
  label: string,
  ignoreAttemptId?: string,
) {
  for (const batch of batches) {
    for (let i = 0; i < batch.queries.length; i += 1) {
      const query = batch.queries[i] ?? "";
      const rows = batch.results[i]?.results ?? [];
      if (query.includes("FROM finals_attempts")) {
        for (const row of rows) {
          if (ignoreAttemptId && row.id === ignoreAttemptId) continue;
          assert.equal(
            Object.hasOwn(row, "state"),
            false,
            `${label}: expected zero finals_attempts.state blobs transferred, got one in query: ${query}`,
          );
        }
      }
      if (query.includes("FROM finals_custom_exams")) {
        assert.fail(`${label}: expected zero finals_custom_exams queries, got: ${query}`);
      }
    }
  }
}

try {
  const now = Date.now();
  const day = 86_400_000;

  // =========================================================================
  // 1. Materialization on submitAttempt & finalizeExpiredRows
  // =========================================================================
  const matUser = "user-materialize";
  const matScope: Scope = { user: matUser, course, data: fullCourseData };
  const submitAttemptId = crypto.randomUUID();
  const expiredAttemptId = crypto.randomUUID();
  const submitQuestions = mcQuestions.slice(0, 4);
  const submitState: AttemptState = {
    questionIds: submitQuestions.map((q) => q.id),
    answers: {
      [submitQuestions[0]!.id]: submitQuestions[0]!.answer!,
      [submitQuestions[1]!.id]: wrongChoice(submitQuestions[1]!),
    },
    flags: [submitQuestions[2]!.id],
    checked: [],
    cursor: 0,
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
     VALUES ($1, $2, $3, 'V1', 'Submit test', 'exam', $4, $4, NULL, NULL, NULL, 1, $5, NULL, 0)`,
    [submitAttemptId, matUser, course, now - 10_000, JSON.stringify(submitState)],
  );
  await api.submitAttempt(matScope, submitAttemptId, 1);

  const submittedRow = await pg.query<{ review_summary_json: string | null; correction_seq: string | null; score: string | null }>(
    `SELECT review_summary_json, correction_seq, score FROM study.finals_attempts WHERE id = $1`,
    [submitAttemptId],
  );
  assert.ok(submittedRow.rows[0]?.review_summary_json, "submitAttempt must materialize review_summary_json");
  assert.equal(Number(submittedRow.rows[0]?.correction_seq), 0, "submitAttempt must store correction_seq=0 when no corrections exist");
  assert.equal(Number(submittedRow.rows[0]?.score), 1);

  // Expired open attempt should materialize review_summary_json via finalizeExpiredRows
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
     VALUES ($1, $2, $3, 'V1', 'Expired test', 'exam', $4, $4, $5, NULL, NULL, 1, $6, NULL, 0)`,
    [expiredAttemptId, matUser, course, now - 60_000, now - 10_000, JSON.stringify(submitState)],
  );
  await api.objectiveCoverage(matScope);
  const expiredRow = await pg.query<{ review_summary_json: string | null; correction_seq: string | null }>(
    `SELECT review_summary_json, correction_seq FROM study.finals_attempts WHERE id = $1`,
    [expiredAttemptId],
  );
  assert.ok(expiredRow.rows[0]?.review_summary_json, "finalizeExpiredRows must materialize review_summary_json");
  assert.equal(Number(expiredRow.rows[0]?.correction_seq), 0);

  // =========================================================================
  // 2. Equivalence verification (legacy NULL summaries vs materialized summaries)
  //    Covers premade, Decimal.js calculation snapshot (complete + partial),
  //    custom exam, omitted answers, explicit flags, and active corrections.
  // =========================================================================
  const eqUser = "user-equivalence";
  const eqScope: Scope = { user: eqUser, course, data: fullCourseData };

  const eqPremadeQs = mcQuestions.slice(0, 6);
  const eqCalcComplete = makeCalcQuestion("calc-eq-complete", fullCourseData.objectives[0]!.id, v1Questions[0]!.sources[0]!);
  const eqCalcPartial = makeCalcQuestion("calc-eq-partial", fullCourseData.objectives[1]!.id, v1Questions[0]!.sources[0]!);
  const eqCustomExamId = crypto.randomUUID();
  const eqCustomQs = makeCustomExamQuestions(999, 4);

  await pg.query(
    `INSERT INTO study.finals_custom_exams
      (id, user_id, course, title, status, state, updated_at, revision)
     VALUES ($1, $2, $3, 'Equivalence Custom Exam', 'ready', $4, $5, 1)`,
    [
      eqCustomExamId,
      eqUser,
      course,
      JSON.stringify({
        settings: { total: 4, multipleChoice: 4, calculations: 0, mode: "exam", focus: { kind: "all" } },
        questions: eqCustomQs,
        stalls: 0,
        issue: null,
      }),
      now - 5 * day,
    ],
  );

  // Premade attempt (older): q0 wrong, q1 correct, q2 omitted, q3 wrong + flagged, q4 correct, q5 wrong
  const eqPremadeId1 = crypto.randomUUID();
  const eqPremadeState1: AttemptState = {
    questionIds: eqPremadeQs.map((q) => q.id),
    answers: {
      [eqPremadeQs[0]!.id]: wrongChoice(eqPremadeQs[0]!),
      [eqPremadeQs[1]!.id]: eqPremadeQs[1]!.answer!,
      // q2 omitted
      [eqPremadeQs[3]!.id]: wrongChoice(eqPremadeQs[3]!),
      [eqPremadeQs[4]!.id]: eqPremadeQs[4]!.answer!,
      [eqPremadeQs[5]!.id]: wrongChoice(eqPremadeQs[5]!),
    },
    flags: [eqPremadeQs[3]!.id, eqPremadeQs[4]!.id],
    checked: [],
    cursor: 0,
  };

  // Premade attempt (newer): re-answers q0 correctly, omits q1 (so coverage keeps older complete q1!), flags q2
  const eqPremadeId2 = crypto.randomUUID();
  const eqPremadeState2: AttemptState = {
    questionIds: eqPremadeQs.slice(0, 3).map((q) => q.id),
    answers: {
      [eqPremadeQs[0]!.id]: eqPremadeQs[0]!.answer!,
      // q1 omitted in newer attempt -> computeObjectiveCoverage must still see older complete answer for q1!
    },
    flags: [eqPremadeQs[2]!.id],
    checked: [],
    cursor: 0,
  };

  // Calculation snapshot attempt: one exact Decimal.js answer ("140.0", "12.50"), one partial answer (missing second field!)
  const eqCalcId = crypto.randomUUID();
  const eqCalcState: AttemptState = {
    questionIds: [eqCalcComplete.id, eqCalcPartial.id],
    answers: {
      [eqCalcComplete.id]: { loading: "140.0", rate: "12.50" },
      [eqCalcPartial.id]: { loading: "140" }, // incomplete -> answered=true, complete=false, correct=false
    },
    flags: [eqCalcPartial.id],
    checked: [],
    cursor: 0,
    snapshot: [eqCalcComplete, eqCalcPartial],
  };

  // Custom exam attempt (no snapshot, resolves from finals_custom_exams)
  const eqCustomId = crypto.randomUUID();
  const eqCustomState: AttemptState = {
    questionIds: eqCustomQs.map((q) => q.id),
    answers: {
      [eqCustomQs[0]!.id]: eqCustomQs[0]!.answer!,
      [eqCustomQs[1]!.id]: wrongChoice(eqCustomQs[1]!),
      [eqCustomQs[2]!.id]: eqCustomQs[2]!.answer!,
    },
    flags: [eqCustomQs[1]!.id],
    checked: [],
    cursor: 0,
  };

  const eqSeedAttempts = [
    { id: eqPremadeId1, version: "V1", customExamId: null, state: eqPremadeState1, qs: eqPremadeQs, ts: now - 4 * day, score: 2 },
    { id: eqPremadeId2, version: "V1", customExamId: null, state: eqPremadeState2, qs: eqPremadeQs.slice(0, 3), ts: now - 2 * day, score: 1 },
    { id: eqCalcId, version: null, customExamId: null, state: eqCalcState, qs: [eqCalcComplete, eqCalcPartial], ts: now - 3 * day, score: 1 },
    { id: eqCustomId, version: null, customExamId: eqCustomExamId, state: eqCustomState, qs: eqCustomQs, ts: now - day, score: 2 },
  ];

  for (const item of eqSeedAttempts) {
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced, review_summary_json, correction_seq)
       VALUES ($1, $2, $3, $4, 'Eq test', 'exam', $5, $5, NULL, $5, $6, 1, $7, $8, 1, NULL, NULL)`,
      [item.id, eqUser, course, item.version, item.ts, item.score, JSON.stringify(item.state), item.customExamId],
    );
  }

  // Seed finals_review_state including an explicit_flag=1 override clearing a flag
  await pg.query(
    `INSERT INTO study.finals_review_state
      (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
     VALUES
      ($1, $2, $3, $4, 1, 0, 1, $5, 0, 0, $6, $4),
      ($1, $2, $7, $4, 0, 1, 0, NULL, 0, 0, $6, $4),
      ($1, $2, $8, $9, 1, 0, 1, $5, 0, 0, $10, $9),
      ($1, $2, $11, $12, 1, 0, 1, $5, 0, 0, $13, $12)`,
    [
      eqUser,
      course,
      eqPremadeQs[3]!.id,
      eqPremadeId1,
      now - 1000,
      now - 4 * day,
      eqPremadeQs[4]!.id,
      eqCalcPartial.id,
      eqCalcId,
      now - 3 * day,
      eqCustomQs[1]!.id,
      eqCustomId,
      now - day,
    ],
  );

  // Measure legacy (NULL summary) outputs
  const legacyRq = await api.reviewQueue(eqScope);
  const legacyCov = await api.objectiveCoverage(eqScope);
  const legacyDrill = await api.drillPoolSummary(eqScope);
  const legacyIncorrectDrill = await api.startAttempt(eqScope, {
    id: crypto.randomUUID(),
    mode: "study",
    pool: "incorrect",
    count: 40,
  });
  const legacyFlaggedDrill = await api.startAttempt(eqScope, {
    id: crypto.randomUUID(),
    mode: "study",
    pool: "flagged",
    count: 40,
  });

  // Now materialize review_summary_json + correction_seq=0 for all equivalence attempts
  for (const item of eqSeedAttempts) {
    const summary = api.buildAttemptReviewSummary(item.qs, item.state);
    await pg.query(
      `UPDATE study.finals_attempts SET review_summary_json = $1, correction_seq = 0 WHERE id = $2`,
      [api.serializeAttemptReviewSummary(summary), item.id],
    );
  }

  // Measure warm summarized outputs
  const warmRq = await api.reviewQueue(eqScope);
  const warmCov = await withMetrics(() => api.objectiveCoverage(eqScope));
  const warmDrill = await withMetrics(() => api.drillPoolSummary(eqScope));
  const warmIncorrectDrill = await withMetrics(() =>
    api.startAttempt(eqScope, {
      id: crypto.randomUUID(),
      mode: "study",
      pool: "incorrect",
      count: 40,
    }),
  );
  const warmFlaggedDrill = await withMetrics(() =>
    api.startAttempt(eqScope, {
      id: crypto.randomUUID(),
      mode: "study",
      pool: "flagged",
      count: 40,
    }),
  );

  // Verify exact deep equality across all read endpoints!
  assert.deepEqual(warmRq, legacyRq, "reviewQueue output must be deeply equal between legacy and materialized summaries");
  assert.deepEqual(warmCov.result, legacyCov, "objectiveCoverage output must be deeply equal between legacy and materialized summaries");
  assert.deepEqual(warmDrill.result, legacyDrill, "drillPoolSummary output must be deeply equal between legacy and materialized summaries");
  assert.deepEqual(
    warmIncorrectDrill.result.questions.map((q) => q.id).sort(),
    legacyIncorrectDrill.questions.map((q) => q.id).sort(),
    "filtered startAttempt (incorrect) question set must match legacy exactly",
  );
  assert.deepEqual(
    warmFlaggedDrill.result.questions.map((q) => q.id).sort(),
    legacyFlaggedDrill.questions.map((q) => q.id).sort(),
    "filtered startAttempt (flagged) question set must match legacy exactly",
  );
  assertZeroStateBlobsTransferred(warmCov.batches, "warm objectiveCoverage");
  assertZeroStateBlobsTransferred(warmDrill.batches, "warm drillPoolSummary");
  assert.equal(warmCov.gradeAnswerCalls, 0, "warm objectiveCoverage must call gradeAnswer 0 times");
  assert.equal(warmDrill.gradeAnswerCalls, 0, "warm drillPoolSummary must call gradeAnswer 0 times");

  // Verify citation & rationale metadata preserved on reviewQueue items
  for (const item of warmRq.items) {
    assert.ok(Boolean(item.rationale && item.rationale.length > 0), `reviewQueue item ${item.id} must preserve rationale`);
    assert.ok(item.sourceLabel && item.sourceHref, `reviewQueue item ${item.id} must preserve sourceLabel and sourceHref`);
  }

  // =========================================================================
  // 3. Correction invalidation test
  //    Correct eqPremadeQs[5] so the student's previously-wrong answer becomes correct.
  //    Only eqPremadeId1 contains eqPremadeQs[5]; the other 3 attempts must NOT hydrate!
  // =========================================================================
  const targetQ = eqPremadeQs[5]!;
  const studentAnswer = eqPremadeState1.answers[targetQ.id] as Choice;
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
     VALUES ($1, $2, '', $3, 'original', NULL, $4, $5, '[]', $6)`,
    [
      crypto.randomUUID(),
      course,
      targetQ.id,
      JSON.stringify({ answer: targetQ.answer, rationale: targetQ.rationale, sources: targetQ.sources }),
      JSON.stringify({ answer: studentAnswer, rationale: "Corrected rationale.", sources: targetQ.sources }),
      now,
    ],
  );

  // Measure objectiveCoverage after correction: ONLY eqPremadeId1 should be fetched & hydrated!
  const postCorrCov = await withMetrics(() => api.objectiveCoverage(eqScope));
  assert.equal(
    postCorrCov.stateBlobParses,
    1,
    `Correction invalidation must hydrate only the 1 affected attempt, parsed ${postCorrCov.stateBlobParses}`,
  );
  const hydratedAttemptIds = postCorrCov.batches
    .flatMap((b) => b.results)
    .flatMap((r) => r.results)
    .filter((row) => Object.hasOwn(row, "state"))
    .map((row) => String(row.id));
  assert.deepEqual(
    hydratedAttemptIds,
    [eqPremadeId1],
    "Only the attempt containing the newly corrected question may be hydrated",
  );

  // Verify objectiveCoverage, reviewQueue, and drillPoolSummary match legacy NULL-summary regrade after correction
  const postCorrRq = await api.reviewQueue(eqScope);
  const postCorrDrill = await api.drillPoolSummary(eqScope);

  // Compare against fresh NULL-summary ground truth with the correction active
  await pg.query(
    `UPDATE study.finals_attempts SET review_summary_json = NULL, correction_seq = NULL WHERE user_id = $1`,
    [eqUser],
  );
  const groundTruthCov = await api.objectiveCoverage(eqScope);
  const groundTruthRq = await api.reviewQueue(eqScope);
  const groundTruthDrill = await api.drillPoolSummary(eqScope);

  assert.deepEqual(postCorrCov.result, groundTruthCov, "Post-correction objectiveCoverage must match unoptimized ground truth");
  assert.deepEqual(postCorrRq, groundTruthRq, "Post-correction reviewQueue must match unoptimized ground truth");
  assert.deepEqual(postCorrDrill, groundTruthDrill, "Post-correction drillPoolSummary must match unoptimized ground truth");
  assert.notDeepEqual(postCorrCov.result, legacyCov, "Correction must actually change objectiveCoverage score");

  // =========================================================================
  // 4. PGlite Benchmark: 100 submitted attempts (50 premade, 50 custom with large state)
  //    + 20 active review items
  // =========================================================================
  const benchUser = "user-bench-100";
  const benchScope: Scope = { user: benchUser, course, data: fullCourseData };
  const benchPremadeQs = mcQuestions.slice(0, 15);
  const benchSeeded: Array<{ id: string; qs: Question[]; state: AttemptState }> = [];

  for (let i = 0; i < 50; i += 1) {
    const attemptId = `bench-premade-${String(i).padStart(2, "0")}`;
    const answers: AttemptState["answers"] = {};
    for (let j = 0; j < benchPremadeQs.length; j += 1) {
      const q = benchPremadeQs[j]!;
      answers[q.id] = (i + j) % 3 === 0 ? wrongChoice(q) : q.answer!;
    }
    const state: AttemptState = {
      questionIds: benchPremadeQs.map((q) => q.id),
      answers,
      flags: [benchPremadeQs[i % benchPremadeQs.length]!.id],
      checked: [],
      cursor: 0,
      snapshot: benchPremadeQs,
    };
    const ts = now - (120 - i) * 60_000;
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
       VALUES ($1, $2, $3, 'V1', $4, 'exam', $5, $5, NULL, $5, 10, 1, $6, NULL, 1)`,
      [attemptId, benchUser, course, `Premade #${i + 1}`, ts, JSON.stringify(state)],
    );
    benchSeeded.push({ id: attemptId, qs: benchPremadeQs, state });
  }

  for (let i = 0; i < 50; i += 1) {
    const customExamId = `bench-custom-exam-${String(i).padStart(2, "0")}`;
    const attemptId = `bench-custom-${String(i).padStart(2, "0")}`;
    const customQs = makeCustomExamQuestions(i, 15);
    const customState = {
      settings: { total: 15, multipleChoice: 15, calculations: 0, mode: "exam", focus: { kind: "all" } },
      questions: customQs,
      stalls: 0,
      issue: null,
    };
    const ts = now - (60 - i) * 60_000;
    await pg.query(
      `INSERT INTO study.finals_custom_exams
        (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1, $2, $3, $4, 'ready', $5, $6, 1)`,
      [customExamId, benchUser, course, `Custom Exam #${i + 1}`, JSON.stringify(customState), ts],
    );
    const answers: AttemptState["answers"] = {};
    for (let j = 0; j < customQs.length; j += 1) {
      const q = customQs[j]!;
      answers[q.id] = (i + j) % 4 === 0 ? wrongChoice(q) : q.answer!;
    }
    const attemptState: AttemptState = {
      questionIds: customQs.map((q) => q.id),
      answers,
      flags: [customQs[0]!.id],
      checked: [],
      cursor: 0,
    };
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
       VALUES ($1, $2, $3, NULL, $4, 'exam', $5, $5, NULL, $5, 11, 1, $6, $7, 1)`,
      [attemptId, benchUser, course, `Custom Attempt #${i + 1}`, ts, JSON.stringify(attemptState), customExamId],
    );
    benchSeeded.push({ id: attemptId, qs: customQs, state: attemptState });
  }

  // Seed 20 active review items across 5 premade + 5 custom attempts (2 distinct questions per attempt)
  for (let i = 0; i < 10; i += 1) {
    const q = benchPremadeQs[i]!;
    const attemptIdx = 45 + Math.floor(i / 2);
    await pg.query(
      `INSERT INTO study.finals_review_state
        (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
       VALUES ($1, $2, $3, $4, 0, 0, 1, $5, 0, 0, $6, $4)`,
      [benchUser, course, q.id, `bench-premade-${String(attemptIdx).padStart(2, "0")}`, now - 1000, now - 60_000],
    );
  }
  for (let i = 0; i < 10; i += 1) {
    const customAttempt = benchSeeded[50 + 45 + Math.floor(i / 2)]!;
    const q = customAttempt.qs[i % 2]!;
    await pg.query(
      `INSERT INTO study.finals_review_state
        (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
       VALUES ($1, $2, $3, $4, 1, 0, 1, $5, 0, 0, $6, $4)`,
      [benchUser, course, q.id, customAttempt.id, now - 1000, now - 30_000],
    );
  }

  // BEFORE (legacy NULL summaries)
  const beforeCov = await withMetrics(() => api.objectiveCoverage(benchScope));
  const beforeDrill = await withMetrics(() => api.drillPoolSummary(benchScope));
  const beforeRq = await withMetrics(() => api.reviewQueue(benchScope));

  // Materialize summaries for all 100 attempts (with current max correction seq)
  const activeBenchCorrections = await api.loadQuestionCorrections({ user: benchUser, course });
  for (const item of benchSeeded) {
    const corrected = await api.applyQuestionCorrections({ user: benchUser, course }, item.qs, activeBenchCorrections);
    const summary = api.buildAttemptReviewSummary(corrected.questions, item.state);
    await pg.query(
      `UPDATE study.finals_attempts SET review_summary_json = $1, correction_seq = $2 WHERE id = $3`,
      [api.serializeAttemptReviewSummary(summary), corrected.correctionSeq, item.id],
    );
  }

  // AFTER (warm materialized summaries)
  const afterCov = await withMetrics(() => api.objectiveCoverage(benchScope));
  const afterDrill = await withMetrics(() => api.drillPoolSummary(benchScope));
  const afterRq = await withMetrics(() => api.reviewQueue(benchScope));
  const filteredStartId = crypto.randomUUID();
  const afterFilteredStart = await withMetrics(() =>
    api.startAttempt(benchScope, {
      id: filteredStartId,
      mode: "study",
      pool: "incorrect",
      count: 10,
    }),
  );

  // Verify exact parity on 100-attempt benchmark dataset
  assert.deepEqual(afterCov.result, beforeCov.result, "100-attempt objectiveCoverage parity mismatch");
  assert.deepEqual(afterDrill.result, beforeDrill.result, "100-attempt drillPoolSummary parity mismatch");
  assert.deepEqual(afterRq.result, beforeRq.result, "100-attempt reviewQueue parity mismatch");

  // Verify zero state/custom-exam blobs on non-reviewQueue reads
  assertZeroStateBlobsTransferred(afterCov.batches, "100-attempt objectiveCoverage");
  assertZeroStateBlobsTransferred(afterDrill.batches, "100-attempt drillPoolSummary");
  assertZeroStateBlobsTransferred(afterFilteredStart.batches, "100-attempt filtered startAttempt", filteredStartId);

  // Verify reviewQueue grades each active review question at most once (<= 20 calls for 20 items)
  assert.ok(
    afterRq.gradeAnswerCalls <= 20,
    `reviewQueue must grade each of the 20 active review items at most once, got ${afterRq.gradeAnswerCalls}`,
  );

  const metrics = [
    { name: "objectiveCoverage", before: beforeCov, after: afterCov, minByteDrop: 0.85, minGradeDrop: 0.9 },
    { name: "drillPoolSummary", before: beforeDrill, after: afterDrill, minByteDrop: 0.85, minGradeDrop: 0.9 },
    { name: "reviewQueue", before: beforeRq, after: afterRq, minByteDrop: 0.75, minGradeDrop: 0.9 },
  ];

  console.log("100-attempt (50 premade + 50 custom, 20 active review items) PGlite benchmark:");
  for (const m of metrics) {
    const byteDrop = (m.before.totalBytes - m.after.totalBytes) / m.before.totalBytes;
    const gradeDrop =
      m.before.gradeAnswerCalls > 0
        ? (m.before.gradeAnswerCalls - m.after.gradeAnswerCalls) / m.before.gradeAnswerCalls
        : 1;
    console.log(
      `  ${m.name.padEnd(18)} bytes: ${(m.before.totalBytes / 1024).toFixed(1)} KiB -> ${(m.after.totalBytes / 1024).toFixed(1)} KiB (-${(byteDrop * 100).toFixed(1)}%)` +
        ` | state parses: ${m.before.stateBlobParses} -> ${m.after.stateBlobParses}` +
        ` | gradeAnswer: ${m.before.gradeAnswerCalls} -> ${m.after.gradeAnswerCalls} (-${(gradeDrop * 100).toFixed(1)}%)` +
        ` | wall: ${m.before.wallMs.toFixed(1)}ms -> ${m.after.wallMs.toFixed(1)}ms`,
    );
    assert.ok(
      byteDrop >= m.minByteDrop,
      `${m.name} byte reduction ${(byteDrop * 100).toFixed(1)}% is below ${(m.minByteDrop * 100).toFixed(0)}% target`,
    );
    assert.ok(
      gradeDrop >= m.minGradeDrop,
      `${m.name} gradeAnswer reduction ${(gradeDrop * 100).toFixed(1)}% is below ${(m.minGradeDrop * 100).toFixed(0)}% target`,
    );
  }

  console.log("Attempt review summary equivalence, correction invalidation, and benchmark verification passed.");
} finally {
  JSON.parse = rawJsonParse;
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
