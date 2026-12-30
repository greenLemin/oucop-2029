import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { Attempt, AttemptState, Choice, CourseData, Question, SaveAttemptResponse } from "../lib/finals/types";

const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

const pg = new PGlite();
const studyMigration = await readFile(
  path.join(root, "supabase/migrations/202612180002_study.sql"),
  "utf8",
);
const batchMigration = await readFile(
  path.join(root, "supabase/migrations/202612180007_ai_admission_and_study_batch.sql"),
  "utf8",
);
await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
await pg.exec(studyMigration);
await pg.exec(batchMigration);

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
    };
    const res = await pg.query<{ out: unknown }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify(body.statements)],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    const rows = Object.entries(fullCourseData.exams).flatMap(([v, questions]) =>
      questions.map((payload) => ({ version: v, payload })),
    );
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/drills")) {
    const rows = (fullCourseData.drills ?? []).map((payload) => ({ payload }));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const bundled = await build({
  stdin: {
    contents: `
      export {
        startAttempt,
        saveAttempt,
        submitAttempt,
        getAttempt,
        listAttempts,
        latestCoursePractice,
        launcherSummary,
        reviewQueue,
      } from "./lib/finals/attempts";
      export { resolveQuestions } from "./lib/finals/catalog";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  absWorkingDir: root,
  tsconfig: path.join(root, "tsconfig.json"),
  plugins: [
    {
      name: "immutability-fixture",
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
        builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({
          path: "account-stub",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^account-stub$/, namespace: "fixture" }, () => ({
          contents: `
            export async function getAccount() { return null; }
            export const getApiAccount = getAccount;
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "verify-attempt-immutability-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type Api = {
  startAttempt: (scope: { user: string; course: string; data: CourseData }, input: Record<string, unknown>) => Promise<Attempt>;
  saveAttempt: (scope: { user: string; course: string; data: CourseData }, input: Record<string, unknown>) => Promise<SaveAttemptResponse>;
  submitAttempt: (scope: { user: string; course: string; data: CourseData }, id: string, revision: number) => Promise<Attempt>;
  getAttempt: (scope: { user: string; course: string; data: CourseData }, id: string) => Promise<Attempt>;
  listAttempts: (scope: { user: string; course: string; data: CourseData }, offset?: number) => Promise<{ attempts: { id: string; score: number | null; total: number; submittedAt: number | null }[]; more: boolean }>;
  latestCoursePractice: (scope: { user: string; course: string; data: CourseData }) => Promise<{ open: unknown; expired: { id: string; score: number | null } | null }>;
  launcherSummary: (user: string) => Promise<{ readiness: Record<string, { due: number; latestPercent: number | null }> }>;
  reviewQueue: (scope: { user: string; course: string; data: CourseData }) => Promise<{ items: { id: string; missed: boolean }[]; dueCount: number }>;
  resolveQuestions: (data: CourseData, ids: string[], options?: { fallbackArchived?: boolean }) => Question[];
};

const api = (await import(bundlePath)) as Api;

function wrongChoice(q: Question): Choice {
  return q.answer === "A" ? "B" : "A";
}

try {
  const user = "immutability-student";
  const scope = { user, course, data: fullCourseData };
  const firstVersion = Object.keys(fullCourseData.exams)[0]!;
  const versionQuestions = fullCourseData.exams[firstVersion]!;
  const mcQuestion = versionQuestions.find((q) => !q.fields?.length && q.answer)!;
  assert.ok(mcQuestion, "course has a multiple-choice question");

  // 1. startAttempt always persists a complete state.snapshot for premade, custom exam, and standard bank drills.
  const premadeId = crypto.randomUUID();
  const premadeStarted = await api.startAttempt(scope, { id: premadeId, mode: "exam", version: firstVersion });
  const premadeRowBefore = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    [premadeId],
  );
  const premadeStateBefore = JSON.parse(premadeRowBefore.rows[0]!.state) as AttemptState;
  assert.equal(premadeStateBefore.snapshot?.length, versionQuestions.length, "premade startAttempt persists full state.snapshot");

  const customExamId = crypto.randomUUID();
  const customQuestion: Question = { ...mcQuestion, id: "custom-imm-q1", number: 1 };
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
     VALUES ($1,$2,$3,'Custom Immutability','ready',$4,$5,1)`,
    [customExamId, user, course, JSON.stringify({ questions: [customQuestion], settings: { mode: "exam" } }), Date.now()],
  );
  const customAttemptId = crypto.randomUUID();
  await api.startAttempt(scope, { id: customAttemptId, mode: "exam", customExamId });
  const customRowBefore = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    [customAttemptId],
  );
  const customStateBefore = JSON.parse(customRowBefore.rows[0]!.state) as AttemptState;
  assert.equal(customStateBefore.snapshot?.length, 1, "custom exam startAttempt persists full state.snapshot");

  const drillAttemptId = crypto.randomUUID();
  await api.startAttempt(scope, { id: drillAttemptId, mode: "study", count: 5 });
  const drillRowBefore = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    [drillAttemptId],
  );
  const drillStateBefore = JSON.parse(drillRowBefore.rows[0]!.state) as AttemptState;
  assert.equal(drillStateBefore.snapshot?.length, drillStateBefore.questionIds.length, "standard bank drill startAttempt persists full state.snapshot");

  // 2. Submit premade attempt with original answer key, then approve a post-submission correction.
  const saved = await api.saveAttempt(scope, {
    id: premadeId,
    revision: premadeStarted.revision,
    qid: mcQuestion.id,
    answer: mcQuestion.answer!,
  });
  const submitted = await api.submitAttempt(scope, premadeId, saved.revision);
  assert.equal(submitted.score, 1, "premade attempt submits with original score 1");

  const rowAtSubmission = await pg.query<{ score: number; revision: number; state: string }>(
    `SELECT score, revision, state FROM study.finals_attempts WHERE id = $1`,
    [premadeId],
  );
  const snapshotAtSubmission = rowAtSubmission.rows[0]!.state;
  const revisionAtSubmission = rowAtSubmission.rows[0]!.revision;

  const newAnswer = wrongChoice(mcQuestion);
  const correctionId = crypto.randomUUID();
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
     VALUES ($1,$2,'',$3,'original','{}',$4,'[]',$5)`,
    [
      correctionId,
      course,
      mcQuestion.id,
      JSON.stringify({ answer: newAnswer, rationale: "Updated rationale after submission", sources: mcQuestion.sources }),
      Date.now(),
    ],
  );

  // 3. Reading submitted attempt, listAttempts, and launcherSummary after correction preserves frozen score/revision/snapshot
  //    and surfaces a read-only correction notice.
  const reopened = await api.getAttempt(scope, premadeId);
  assert.equal(reopened.score, 1, "submitted attempt keeps frozen score after admin correction");
  assert.equal(reopened.revision, revisionAtSubmission, "submitted attempt revision does not increment on read");
  assert.equal(reopened.feedback[mcQuestion.id]?.correct, true, "submitted feedback keeps original grading outcome");
  assert.equal(reopened.feedback[mcQuestion.id]?.answer, mcQuestion.answer, "submitted feedback keeps original answer key");
  assert.equal(reopened.correctionNotices?.[mcQuestion.id]?.correctionId, correctionId, "newer correction surfaces as read-only notice");
  assert.equal(reopened.correctionNotices?.[mcQuestion.id]?.answer, newAnswer);

  const listed = await api.listAttempts(scope);
  const listedPremade = listed.attempts.find((a) => a.id === premadeId);
  assert.equal(listedPremade?.score, 1, "listAttempts matches frozen submitted score");

  const launcher = await api.launcherSummary(user);
  const expectedPercent = Math.round((1 / versionQuestions.length) * 100);
  assert.equal(
    launcher.readiness[course]?.latestPercent,
    expectedPercent,
    "launcherSummary latestPercent matches listAttempts and getAttempt after admin correction",
  );

  const rowAfterReads = await pg.query<{ score: number; revision: number; state: string }>(
    `SELECT score, revision, state FROM study.finals_attempts WHERE id = $1`,
    [premadeId],
  );
  assert.equal(rowAfterReads.rows[0]!.score, 1, "DB score unchanged after reads");
  assert.equal(rowAfterReads.rows[0]!.revision, revisionAtSubmission, "DB revision unchanged after reads");
  assert.equal(rowAfterReads.rows[0]!.state, snapshotAtSubmission, "DB state.snapshot unchanged after reads");

  // 4. Open attempts still receive active corrections until submission, and freeze them into state.snapshot at finalization.
  const openAttemptId = crypto.randomUUID();
  const openStarted = await api.startAttempt(scope, { id: openAttemptId, mode: "study", version: firstVersion });
  const openSaved = await api.saveAttempt(scope, {
    id: openAttemptId,
    revision: openStarted.revision,
    qid: mcQuestion.id,
    answer: newAnswer,
    check: true,
  });
  const openFeedback = openSaved.kind === "ack" ? openSaved.feedback : openSaved.feedback[mcQuestion.id];
  assert.equal(openFeedback?.correct, true, "open attempt applies active correction while unsubmitted");
  const openSubmitted = await api.submitAttempt(scope, openAttemptId, openSaved.revision);
  assert.equal(openSubmitted.score, 1, "open attempt finalizes with active correction");
  assert.equal(openSubmitted.correctionNotices, undefined, "correction already captured at submission is not duplicated as a newer notice");
  const openFinalRow = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    [openAttemptId],
  );
  const openFinalState = JSON.parse(openFinalRow.rows[0]!.state) as AttemptState;
  assert.equal(openFinalState.gradingRevisions?.[mcQuestion.id], correctionId, "finalization records gradingRevisions");
  assert.equal(
    openFinalState.snapshot?.find((q) => q.id === mcQuestion.id)?.answer,
    newAnswer,
    "finalization freezes corrected question into state.snapshot",
  );

  // 5. Spaced-repetition reviewQueue continues to evaluate review eligibility without mutating historical attempt scores.
  const rq = await api.reviewQueue(scope);
  assert.ok(Array.isArray(rq.items), "reviewQueue succeeds after post-submission correction");
  const rowAfterReview = await pg.query<{ score: number; revision: number }>(
    `SELECT score, revision FROM study.finals_attempts WHERE id = $1`,
    [premadeId],
  );
  assert.equal(rowAfterReview.rows[0]!.score, 1, "reviewQueue does not rewrite historical attempt score");
  assert.equal(rowAfterReview.rows[0]!.revision, revisionAtSubmission, "reviewQueue does not mutate historical attempt revision");

  // 6. Bank question removal: snapshot attempts load unchanged, and legacy non-snapshot submitted attempts degrade safely.
  const strippedCourseData: CourseData = {
    ...fullCourseData,
    exams: Object.fromEntries(
      Object.entries(fullCourseData.exams).map(([version, qs]) => [
        version,
        qs.filter((q) => q.id !== mcQuestion.id),
      ]),
    ),
    drills: (fullCourseData.drills ?? []).filter((q) => q.id !== mcQuestion.id),
  };
  const strippedScope = { user, course, data: strippedCourseData };

  const reopenedFromSnapshot = await api.getAttempt(strippedScope, premadeId);
  assert.equal(
    reopenedFromSnapshot.questions.find((q) => q.id === mcQuestion.id)?.stem,
    mcQuestion.stem,
    "submitted attempt with state.snapshot opens intact after bank question removal",
  );

  const legacyBankId = crypto.randomUUID();
  const legacyBankState: AttemptState = {
    questionIds: [mcQuestion.id],
    answers: { [mcQuestion.id]: mcQuestion.answer! },
    flags: [],
    checked: [],
    cursor: 0,
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, submitted_at, score, revision, state, review_synced)
     VALUES ($1,$2,$3,$4,'Legacy V1','exam',$5,$5,$5,1,0,$6,1)`,
    [legacyBankId, user, course, firstVersion, Date.now() - 100_000, JSON.stringify(legacyBankState)],
  );
  const legacyAttempt = await api.getAttempt(strippedScope, legacyBankId);
  assert.equal(legacyAttempt.score, 1, "legacy submitted bank attempt keeps frozen score without crashing");
  assert.equal(legacyAttempt.questions.length, 1, "legacy submitted bank attempt degrades missing question to placeholder");
  assert.match(legacyAttempt.questions[0]!.stem, /archived question/i);

  const legacyCustomId = crypto.randomUUID();
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, submitted_at, score, revision, state, review_synced)
     VALUES ($1,$2,$3,NULL,$4,'Legacy Custom','exam',$5,$5,$5,1,0,$6,1)`,
    [legacyCustomId, user, course, crypto.randomUUID(), Date.now() - 100_000, JSON.stringify(legacyBankState)],
  );
  const legacyCustomAttempt = await api.getAttempt(strippedScope, legacyCustomId);
  assert.equal(legacyCustomAttempt.score, 1, "legacy submitted custom attempt degrades missing custom exam to placeholder");
  assert.match(legacyCustomAttempt.questions[0]!.stem, /archived question/i);

  // Strict resolveQuestions still throws when fallbackArchived is not enabled.
  assert.throws(
    () => api.resolveQuestions(strippedCourseData, [mcQuestion.id]),
    { message: "A saved question is unavailable." },
  );
  const fallbackResolved = api.resolveQuestions(strippedCourseData, [mcQuestion.id], { fallbackArchived: true });
  assert.equal(fallbackResolved[0]?.archived, true);

  console.log("Attempt snapshot & score immutability verification passed.");
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
