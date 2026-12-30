import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { DrillQuestionProgress } from "../lib/finals/drill-pool";
import { activeCourses, findCourse } from "../lib/finals/catalog";
import { courseLink } from "../lib/finals/links";
import {
  MIXED_COURSE_ID,
  countPoolEntries,
  deduplicateCoursePoolQuestions,
  isMixedCourse,
  mixedAttemptTitle,
  reviewQuestionIdFor,
  selectBalancedMixedQuestions,
  sumPoolCounts,
} from "../lib/finals/mixed";
import { publicQuestion, reviewQuestion } from "../lib/finals/question-review";
import { reconcileGuestDrill } from "../lib/finals/guest-store";
import type { AttemptState, Choice, Question } from "../lib/finals/types";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
    }
    if (specifier.endsWith(".module.css")) {
      return {
        url: "data:text/javascript,export default new Proxy({}, { get: (_, prop) => String(prop) });",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { reviewSubmissionStatements } = await import("../lib/finals/review-state");

function makeQuestion(id: string, stem: string, answer: Choice = "A", extra?: Partial<Question>): Question {
  return {
    id,
    number: 1,
    stem,
    options: ["Option A", "Option B"],
    answer,
    rationale: "Because A is correct.",
    objectiveIds: ["OBJ-1"],
    sources: [{ documentId: "doc-1", label: "Lecture 1", page: 1 }],
    ...extra,
  };
}

// 1. Links, active courses, and course status invariants
assert.equal(courseLink(MIXED_COURSE_ID), "/practice/mixed");
assert.equal(isMixedCourse("mixed"), true);
assert.equal(isMixedCourse("pharmacokinetics"), false);
assert.ok(
  !activeCourses.some((course) => course.id === "public-health-policy"),
  "inactive course public-health-policy must be excluded from activeCourses",
);
assert.ok(activeCourses.length >= 2, "at least two active courses are available for mixed practice");
assert.equal(mixedAttemptTitle("all", 2, "exam"), "Timed exam · 2 courses");
assert.equal(mixedAttemptTitle("incorrect", 3, "study"), "Incorrect study · 3 courses");

// 2. Balanced cross-course selection, pool filtering, and cross-course ID collision namespacing
{
  const ppQuestions = [
    makeQuestion("shared-q01", "PP3 question one"),
    makeQuestion("pp-q02", "PP3 question two"),
    makeQuestion("pp-q03", "PP3 question three"),
  ];
  const pkQuestions = [
    makeQuestion("shared-q01", "PK question one (colliding id)"),
    makeQuestion("pk-q02", "PK question two"),
    makeQuestion("pk-q03", "PK question three"),
  ];

  const ppProgress = new Map<string, DrillQuestionProgress>([
    ["shared-q01", { answered: true, missed: true, flagged: false }],
    ["pp-q02", { answered: true, missed: false, flagged: true }],
  ]);
  const pkProgress = new Map<string, DrillQuestionProgress>([
    ["shared-q01", { answered: true, missed: true, flagged: true }],
  ]);

  const ppEntries = deduplicateCoursePoolQuestions(ppQuestions, ppProgress);
  const pkEntries = deduplicateCoursePoolQuestions(pkQuestions, pkProgress);

  const ppCounts = countPoolEntries(ppEntries);
  const pkCounts = countPoolEntries(pkEntries);
  assert.deepEqual(ppCounts, { all: 3, unused: 1, incorrect: 1, flagged: 1 });
  assert.deepEqual(pkCounts, { all: 3, unused: 2, incorrect: 1, flagged: 1 });
  assert.deepEqual(sumPoolCounts([ppCounts, pkCounts]), { all: 6, unused: 3, incorrect: 2, flagged: 2 });

  // Balanced mix across 2 courses for "all" pool (4 questions -> 2 from each)
  const mixedAll = selectBalancedMixedQuestions(
    [
      { course: "pharmacy-practice-iii", entries: ppEntries },
      { course: "pharmacokinetics", entries: pkEntries },
    ],
    { pool: "all", count: 4, random: () => 0.1 },
  );
  assert.equal(mixedAll.length, 4);
  assert.equal(mixedAll.filter((q) => q.sourceCourse === "pharmacy-practice-iii").length, 2);
  assert.equal(mixedAll.filter((q) => q.sourceCourse === "pharmacokinetics").length, 2);
  assert.deepEqual(mixedAll.map((q) => q.number), [1, 2, 3, 4]);

  // Incorrect pool contains both colliding "shared-q01" questions; second must be namespaced
  const mixedIncorrect = selectBalancedMixedQuestions(
    [
      { course: "pharmacy-practice-iii", entries: ppEntries },
      { course: "pharmacokinetics", entries: pkEntries },
    ],
    { pool: "incorrect", count: 10, random: () => 0.1 },
  );
  assert.equal(mixedIncorrect.length, 2);
  assert.equal(mixedIncorrect[0]!.id, "shared-q01");
  assert.equal(mixedIncorrect[0]!.sourceCourse, "pharmacy-practice-iii");
  assert.equal(reviewQuestionIdFor(mixedIncorrect[0]!), "shared-q01");

  assert.equal(mixedIncorrect[1]!.id, "pharmacokinetics::shared-q01");
  assert.equal(mixedIncorrect[1]!.sourceCourse, "pharmacokinetics");
  assert.equal(mixedIncorrect[1]!.sourceQuestionId, "shared-q01");
  assert.equal(reviewQuestionIdFor(mixedIncorrect[1]!), "shared-q01");

  // publicQuestion and reviewQuestion preserve sourceCourse without leaking answer key
  const pub = publicQuestion(mixedIncorrect[1]!);
  assert.equal(pub.sourceCourse, "pharmacokinetics");
  assert.equal("answer" in pub, false);

  const state: AttemptState = {
    questionIds: mixedIncorrect.map((q) => q.id),
    answers: {
      [mixedIncorrect[0]!.id]: "A",
      [mixedIncorrect[1]!.id]: "B",
    },
    flags: [mixedIncorrect[1]!.id],
    checked: [],
    cursor: 0,
    snapshot: mixedIncorrect,
  };
  const rev0 = reviewQuestion(mixedIncorrect[0]!, state);
  const rev1 = reviewQuestion(mixedIncorrect[1]!, state);
  assert.equal(rev0.sourceCourse, "pharmacy-practice-iii");
  assert.equal(rev0.correct, true);
  assert.equal(rev1.sourceCourse, "pharmacokinetics");
  assert.equal(rev1.correct, false);
}

// 3. Real catalog collision check (pharmacy-practice-iii & pharmaceutical-biotechnology share updated-v1-q01)
{
  const pp = findCourse("pharmacy-practice-iii");
  const bio = findCourse("pharmaceutical-biotechnology");
  assert.ok(pp && bio);
  const q1 = Object.values(pp.data.exams).flat().find((q) => q.id === "updated-v1-q01");
  const q2 = Object.values(bio.data.exams).flat().find((q) => q.id === "updated-v1-q01");
  if (q1 && q2) {
    const selected = selectBalancedMixedQuestions(
      [
        { course: "pharmacy-practice-iii", entries: [{ question: q1, state: undefined }] },
        { course: "pharmaceutical-biotechnology", entries: [{ question: q2, state: undefined }] },
      ],
      { pool: "all", count: 2, random: () => 0.1 },
    );
    assert.equal(selected.length, 2);
    assert.equal(new Set(selected.map((q) => q.id)).size, 2, "colliding catalog IDs must be unique in snapshot");
    assert.equal(reviewQuestionIdFor(selected[0]!), "updated-v1-q01");
    assert.equal(reviewQuestionIdFor(selected[1]!), "updated-v1-q01");
  }
}

// 4. Guest mixed snapshot immutability: reconcileGuestDrill must leave mixed attempts untouched
{
  const frozenQuestion = makeQuestion("frozen-1", "Original frozen stem", "A", {
    sourceCourse: "pharmacokinetics",
  });
  const mutatedBankQuestion = makeQuestion("frozen-1", "Mutated bank stem", "B");
  const record = {
    id: "guest-mixed-1",
    course: MIXED_COURSE_ID,
    kind: "drill" as const,
    drillSource: "catalog" as const,
    version: null,
    title: "Timed exam · 2 courses",
    mode: "exam" as const,
    questions: [frozenQuestion],
    answers: { "frozen-1": "A" as Choice },
    flags: [],
    checked: [],
    cursor: 0,
    createdAt: 1_700_000_000_000,
    deadline: null,
    submittedAt: 1_700_000_060_000,
    updatedAt: 1_700_000_060_000,
  };
  const reconciled = reconcileGuestDrill(record, [mutatedBankQuestion]);
  assert.equal(reconciled.questions[0]!.stem, "Original frozen stem", "mixed guest snapshot must remain immutable");
  assert.equal(reconciled.questions[0]!.answer, "A", "mixed guest answer key must remain immutable");
}

// 5. PGlite Postgres verification: reviewSubmissionStatements writes per-sourceCourse rows & sets review_synced = 1
{
  const root = process.cwd();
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

  const now = 1_700_000_000_000;
  const userId = "user-mixed-1";
  const attemptId = "mixed-attempt-1";

  const qPP = makeQuestion("pp-q1", "PP question", "A", {
    sourceCourse: "pharmacy-practice-iii",
  });
  const qPK = makeQuestion("pharmacokinetics::shared-q1", "PK colliding question", "B", {
    sourceCourse: "pharmacokinetics",
    sourceQuestionId: "shared-q1",
  });
  const state: AttemptState = {
    questionIds: [qPP.id, qPK.id],
    answers: {
      [qPP.id]: "A", // correct
      [qPK.id]: "A", // incorrect
    },
    flags: [qPK.id],
    checked: [],
    cursor: 0,
    snapshot: [qPP, qPK],
  };

  await pg.query(
    `INSERT INTO finals_attempts (
      id, user_id, course, version, title, mode, state,
      created_at, updated_at, deadline, submitted_at, score, review_synced
    ) VALUES ($1, $2, $3, NULL, 'Timed exam · 2 courses', 'exam', $4, $5, $5, NULL, $5, 1, 0)`,
    [attemptId, userId, MIXED_COURSE_ID, JSON.stringify(state), now],
  );

  const statements = reviewSubmissionStatements(
    { user: userId, course: MIXED_COURSE_ID },
    {
      id: attemptId,
      submittedAt: now,
      isDueDrill: false,
      questions: [qPP, qPK],
      state,
    },
  );

  const payload = statements.map((stmt) => stmt.compile());
  await pg.query("SELECT public.study_batch($1::jsonb)", [JSON.stringify(payload)]);

  const reviewRows = await pg.query<{
    user_id: string;
    course: string;
    question_id: string;
    attempt_id: string;
    missed: number;
    flagged: number;
    streak: number;
  }>(
    `SELECT user_id, course, question_id, attempt_id, missed, flagged, streak
     FROM finals_review_state
     WHERE user_id = $1
     ORDER BY course, question_id`,
    [userId],
  );

  assert.equal(reviewRows.rows.length, 2, "must write one review row per question under its owning course");
  assert.ok(
    !reviewRows.rows.some((row) => row.course === MIXED_COURSE_ID),
    "finals_review_state must never store rows under course='mixed'",
  );

  const pkRow = reviewRows.rows.find((row) => row.course === "pharmacokinetics");
  assert.ok(pkRow, "pharmacokinetics review row must exist");
  assert.equal(pkRow.question_id, "shared-q1", "namespaced mixed ID must unwrap to canonical sourceQuestionId");
  assert.equal(pkRow.missed, 1);
  assert.equal(pkRow.flagged, 1);
  assert.equal(pkRow.streak, 0);
  assert.equal(pkRow.attempt_id, attemptId);

  const ppRow = reviewRows.rows.find((row) => row.course === "pharmacy-practice-iii");
  assert.ok(ppRow, "pharmacy-practice-iii review row must exist");
  assert.equal(ppRow.question_id, "pp-q1");
  assert.equal(ppRow.missed, 0);
  assert.equal(ppRow.flagged, 0);
  assert.equal(ppRow.attempt_id, attemptId);

  const attemptRow = await pg.query<{ review_synced: number }>(
    `SELECT review_synced FROM finals_attempts WHERE id = $1`,
    [attemptId],
  );
  assert.equal(attemptRow.rows[0]?.review_synced, 1, "finals_attempts.review_synced must be set to 1");

  await pg.close();
}

console.log("Mixed practice verification passed.");
