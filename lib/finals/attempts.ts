import { sourceLink as reviewSourceLink } from "./links";
import { answerComplete, gradeAnswer, sanitizeAnswer } from "./answers";
import {
  activeCourses,
  findCourse,
  hasCourseExams,
  isInactiveCourseStub,
  loadCourseBank,
  loadCourseExam,
  loadDrillPool,
  loadDrillQuestions,
  loadResolveQuestions,
  objectiveScores,
  publicQuestion,
  reviewQuestion,
  versionTitle,
} from "./catalog";
import {
  calculationDrill,
  calculationDrillCapabilities,
} from "./calculation-templates";
import { db, FinalsError } from "./db";
import { readySet, readySets } from "./custom-store";
import {
  applyQuestionCorrections,
  loadQuestionCorrections,
  publicHealthRepair,
} from "./question-grading";
import {
  dueDrillTitle,
  listDueReview,
  listReviewState,
  reconcileStaleReviewState,
  reviewSubmissionStatements,
  setReviewFlag,
  syncReviewHistory,
} from "./review-state";
import type { ReviewStateRow } from "./review-state";
import { practiceKeySource } from "./tutor-study";
import type {
  Answer,
  Attempt,
  AttemptState,
  AttemptSummary,
  CourseData,
  CourseReadiness,
  Question,
  ReviewItem,
  VersionActivity,
} from "./types";

type Scope = {
  user: string;
  course: string;
  data: CourseData;
  customOnly?: boolean;
};
type AttemptRow = {
  id: string;
  version: string | null;
  custom_exam_id: string | null;
  title: string;
  mode: "exam" | "study";
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  score: number | null;
  revision: number;
  state: string;
};
type ReviewFilter = "all" | "missed" | "flagged";
type Start = {
  id: string;
  mode: AttemptRow["mode"];
  version?: string;
  customExamId?: string;
  focus?: string;
  minutes?: number;
  sourceAttemptId?: string;
  reviewFilter?: ReviewFilter;
  calculationFocus?: string;
};
const FINAL_SYNC_MS = 2000;

type Save = {
  finalSync?: boolean;
  id: string;
  revision: number;
  qid?: string;
  answer?: Answer;
  flagged?: boolean;
  cursor?: number;
  check?: boolean;
};

function parse(row: AttemptRow): AttemptState {
  return JSON.parse(row.state) as AttemptState;
}

async function summary(
  row: AttemptRow,
  course: string,
  data: CourseData,
): Promise<AttemptSummary> {
  const state = parse(row);
  return {
    id: row.id,
    version: row.version,
    customExamId: row.custom_exam_id,
    kind: row.custom_exam_id ? "ai" : row.version ? "premade" : "drill",
    title: row.title,
    mode: row.mode,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deadline: row.deadline,
    submittedAt: row.submitted_at,
    score: row.score,
    total: state.questionIds.length,
    answered: state.requiredFields
      ? state.questionIds.filter((id) => {
          const answer = state.answers[id];
          const fields = state.requiredFields?.[id];
          return fields?.length
            ? typeof answer === "object" &&
                fields.every((field) => answer[field]?.trim())
            : typeof answer === "string";
        }).length
      : (
          await loadResolveQuestions(
            course,
            data,
            state.questionIds,
            row.version,
          )
        ).filter((q) => answerComplete(q, state.answers[q.id])).length,
  };
}

async function originalQuestions(
  scope: Scope,
  row: AttemptRow,
  state: AttemptState,
) {
  if (state.snapshot) return state.snapshot;
  if (row.custom_exam_id) {
    const questions = (await readySets(scope, [row.custom_exam_id])).get(
      row.custom_exam_id,
    );
    if (!questions)
      throw new FinalsError("Exam questions are unavailable.", 404);
    return questions;
  }
  return loadResolveQuestions(
    scope.course,
    scope.data,
    state.questionIds,
    row.version,
  );
}

async function questionsFor(
  scope: Scope,
  row: AttemptRow,
  state: AttemptState,
) {
  return applyQuestionCorrections(
    scope,
    await originalQuestions(scope, row, state),
  );
}

export async function reconcileScore(
  scope: Scope,
  row: AttemptRow,
  grading?: Awaited<ReturnType<typeof questionsFor>>,
): Promise<AttemptRow> {
  if (row.submitted_at === null) return row;
  const state = parse(row);
  const { questions, revisions } =
    grading ?? (await questionsFor(scope, row, state));
  if (state.questionIds.length > 0 && questions.length === 0) return row;
  if (
    row.score !== null &&
    Object.entries(revisions).every(
      ([id, revision]) => state.gradingRevisions?.[id] === revision,
    )
  )
    return row;
  const score = questions.filter((question) =>
    gradeAnswer(question, state.answers[question.id]),
  ).length;
  if (Object.keys(revisions).length) state.gradingRevisions = revisions;
  const updated = await db()
    .prepare(
      `UPDATE finals_attempts SET score=?,state=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NOT NULL RETURNING *`,
    )
    .bind(
      score,
      JSON.stringify(state),
      row.id,
      scope.user,
      scope.course,
      row.revision,
    )
    .first<AttemptRow>();
  return updated ?? required(scope, row.id);
}

async function view(row: AttemptRow, scope: Scope): Promise<Attempt> {
  const state = parse(row);
  const grading = await questionsFor(scope, row, state);
  const { questions } = grading;
  row = await reconcileScore(scope, row, grading);
  const { data } = scope;
  const reviews = questions
    .filter(({ id }) => row.submitted_at !== null || state.checked.includes(id))
    .map((question) => ({
      ...reviewQuestion(question, state),
      rationaleSource: practiceKeySource(data, question.id, question.sources),
    }));
  const flags = new Set(state.flags);
  if (row.submitted_at !== null) {
    const records = await db()
      .prepare(
        `SELECT question_id,flagged FROM finals_review_state
      WHERE user_id=? AND course=? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(?::jsonb) WHERE value=question_id)`,
      )
      .bind(scope.user, scope.course, JSON.stringify(state.questionIds))
      .all<{ question_id: string; flagged: number }>();
    for (const record of records.results) {
      if (record.flagged) flags.add(record.question_id);
      else flags.delete(record.question_id);
    }
  }
  return {
    ...(await summary(row, scope.course, data)),
    serverTime: Date.now(),
    revision: row.revision,
    questions: questions.map(publicQuestion),
    answers: state.answers,
    flags: [...flags],
    cursor: state.cursor,
    feedback: Object.fromEntries(reviews.map((review) => [review.id, review])),
    objectives:
      row.submitted_at === null
        ? []
        : objectiveScores(data.objectives, reviews),
  };
}

async function find(scope: Scope, id: string) {
  return db()
    .prepare(
      "SELECT * FROM finals_attempts WHERE id=? AND user_id=? AND course=?",
    )
    .bind(id, scope.user, scope.course)
    .first<AttemptRow>();
}

async function required(scope: Scope, id: string) {
  const row = await find(scope, id);
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  return row;
}

export async function submittedQuestions(scope: Scope, id: string) {
  const source = await required(scope, id);
  if (source.submitted_at === null)
    throw new FinalsError(
      "Complete the source session before importing this review.",
      422,
    );
  return originalQuestions(scope, source, parse(source));
}

async function finalize(scope: Scope, row: AttemptRow) {
  if (row.submitted_at !== null) return row;
  const state = parse(row);
  const { questions, revisions } = await questionsFor(scope, row, state);
  const score = questions.filter((q) =>
    gradeAnswer(q, state.answers[q.id]),
  ).length;
  if (Object.keys(revisions).length) state.gradingRevisions = revisions;
  const now = Date.now();
  await db().batch([
    db()
      .prepare(
        `UPDATE finals_attempts SET submitted_at=?,score=?,updated_at=?,state=?,review_synced=2,revision=revision+1
      WHERE id=? AND user_id=? AND course=? AND submitted_at IS NULL AND revision=?`,
      )
      .bind(
        now,
        score,
        now,
        JSON.stringify(state),
        row.id,
        scope.user,
        scope.course,
        row.revision,
      ),
    ...reviewSubmissionStatements(scope, {
      id: row.id,
      submittedAt: now,
      state,
      questions,
      isDueDrill:
        row.title === dueDrillTitle &&
        row.version === null &&
        row.custom_exam_id === null,
    }),
  ]);
  return required(scope, row.id);
}

export async function getAttempt(scope: Scope, id: string) {
  let row = await required(scope, id);
  if (
    row.submitted_at === null &&
    row.deadline !== null &&
    row.deadline + FINAL_SYNC_MS <= Date.now()
  )
    row = await finalize(scope, row);
  return view(row, scope);
}

export async function listAttempts(scope: Scope, offset = 0) {
  await finalizeExpired(scope);
  const records = await db()
    .prepare(
      "SELECT * FROM finals_attempts WHERE user_id=? AND course=? ORDER BY updated_at DESC, id DESC LIMIT 31 OFFSET ?",
    )
    .bind(scope.user, scope.course, offset)
    .all<AttemptRow>();
  const corrections = await loadQuestionCorrections(scope);
  const rows = await Promise.all(
    records.results.slice(0, 30).map(async (row) => {
      if (row.submitted_at === null) return row;
      const state = parse(row);
      const affected = state.questionIds.some(
        (id) =>
          corrections.has(id) ||
          (scope.course === publicHealthRepair.course &&
            id === publicHealthRepair.questionId),
      );
      if (!affected && row.score !== null) return row;
      const grading = await applyQuestionCorrections(
        scope,
        await originalQuestions(scope, row, state),
        corrections,
      );
      return reconcileScore(scope, row, grading);
    }),
  );
  return {
    attempts: await Promise.all(
      rows.map((row) => summary(row, scope.course, scope.data)),
    ),
    more: records.results.length > 30,
  };
}

export async function latestOpen(scope: Scope) {
  const row = await db()
    .prepare(
      `
    SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) ORDER BY updated_at DESC, id DESC LIMIT 1
  `,
    )
    .bind(scope.user, scope.course, Date.now())
    .first<AttemptRow>();
  return row ? summary(row, scope.course, scope.data) : null;
}

export const LATEST_COURSE_PRACTICE_VERSIONS_SQL = `SELECT id, version, submitted_at AS submittedAt FROM (
      SELECT id, version, submitted_at, ROW_NUMBER() OVER (
        PARTITION BY version ORDER BY (submitted_at IS NULL) DESC, submitted_at DESC, updated_at DESC, id DESC
      ) AS rank FROM finals_attempts
      WHERE user_id=? AND course=? AND version IS NOT NULL AND custom_exam_id IS NULL
        AND (submitted_at IS NOT NULL OR deadline IS NULL OR deadline>?)
    ) AS ranked WHERE rank=1`;

export async function latestCoursePractice(scope: Scope) {
  await finalizeExpired(scope);
  const [open, latestSubmitted, versions] = await Promise.all([
    latestOpen(scope),
    db()
      .prepare(
        `SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
      ORDER BY submitted_at DESC, id DESC LIMIT 1`,
      )
      .bind(scope.user, scope.course)
      .first<AttemptRow>(),
    // One link per booklet, without fetching the answer snapshots or paginating history.
    db()
      .prepare(LATEST_COURSE_PRACTICE_VERSIONS_SQL)
      .bind(scope.user, scope.course, Date.now())
      .all<VersionActivity>()
      .catch((error) => {
        console.error("latest_course_practice_versions_error", {
          course: scope.course,
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      }),
  ]);
  const expired =
    latestSubmitted?.deadline != null &&
    latestSubmitted.submitted_at != null &&
    latestSubmitted.submitted_at >= latestSubmitted.deadline
      ? await summary(
          await reconcileScore(scope, latestSubmitted),
          scope.course,
          scope.data,
        )
      : null;
  return { open, expired, versions: versions?.results ?? [] };
}

export async function latestLauncherResult(user: string) {
  const ids = activeCourses.map(({ id }) => id);
  return db()
    .prepare(
      `SELECT id, course, title FROM finals_attempts WHERE user_id=? AND submitted_at IS NOT NULL
    AND course IN (${ids.map(() => "?").join(",")}) ORDER BY submitted_at DESC, id DESC LIMIT 1`,
    )
    .bind(user, ...ids)
    .first<{ id: string; course: string; title: string }>();
}

export async function latestLauncherPractice(user: string) {
  const placeholders = activeCourses.map(() => "?").join(", ");
  const row = await db()
    .prepare(
      `SELECT *, course FROM finals_attempts WHERE user_id=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) AND course IN (${placeholders}) ORDER BY updated_at DESC, id DESC LIMIT 1`,
    )
    .bind(user, Date.now(), ...activeCourses.map(({ id }) => id))
    .first<AttemptRow & { course: string }>();
  if (!row) return null;
  const course = findCourse(row.course);
  return course
    ? {
        course: course.id,
        courseTitle: course.title,
        attempt: await summary(row, course.id, course.data),
        serverTime: Date.now(),
      }
    : null;
}

export async function launcherReadiness(
  user: string,
): Promise<Record<string, CourseReadiness>> {
  const ids = activeCourses.map(({ id }) => id);
  if (!ids.length) return {};
  const placeholders = ids.map(() => "?").join(", ");
  const now = Date.now();
  const [dueRows, latestRows] = await Promise.all([
    db()
      .prepare(
        `SELECT course, COUNT(*) AS due FROM finals_review_state
      WHERE user_id=? AND course IN (${placeholders}) AND due_at IS NOT NULL AND due_at<=?
      GROUP BY course`,
      )
      .bind(user, ...ids, now)
      .all<{ course: string; due: number | string }>(),
    db()
      .prepare(
        `SELECT course, score, state FROM (
      SELECT course, score, state, ROW_NUMBER() OVER (
        PARTITION BY course ORDER BY submitted_at DESC, id DESC
      ) AS rank FROM finals_attempts
      WHERE user_id=? AND submitted_at IS NOT NULL AND score IS NOT NULL AND course IN (${placeholders})
    ) AS latest WHERE rank=1`,
      )
      .bind(user, ...ids)
      .all<{ course: string; score: number | string; state: string }>(),
  ]);
  const readiness: Record<string, CourseReadiness> = {};
  for (const row of dueRows.results) {
    const due = Number(row.due) || 0;
    if (due > 0) readiness[row.course] = { due, latestPercent: null };
  }
  for (const row of latestRows.results) {
    let total = 0;
    try {
      const state = JSON.parse(row.state) as Partial<AttemptState>;
      total = Array.isArray(state.questionIds) ? state.questionIds.length : 0;
    } catch {
      total = 0;
    }
    if (total <= 0) continue;
    const latestPercent = Math.round((Number(row.score) / total) * 100);
    readiness[row.course] = {
      due: readiness[row.course]?.due ?? 0,
      latestPercent,
    };
  }
  return readiness;
}

async function finalizeExpired(scope: Scope) {
  const rows = await db()
    .prepare(
      `SELECT * FROM finals_attempts WHERE user_id=? AND course=?
    AND submitted_at IS NULL AND deadline IS NOT NULL AND deadline<=?`,
    )
    .bind(scope.user, scope.course, Date.now() - FINAL_SYNC_MS)
    .all<AttemptRow>();
  for (const row of rows.results) {
    let current = row;
    while (
      current.submitted_at === null &&
      current.deadline !== null &&
      current.deadline + FINAL_SYNC_MS <= Date.now()
    ) {
      const next = await finalize(scope, current);
      if (next.revision === current.revision) break;
      current = next;
    }
  }
}

async function reviewRecords(scope: Scope) {
  await finalizeExpired(scope);
  const rows = await db()
    .prepare(
      `
    SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
    ORDER BY submitted_at DESC, id DESC LIMIT 200
  `,
    )
    .bind(scope.user, scope.course)
    .all<AttemptRow>();
  const byQuestion = new Map<
    string,
    { question: Question; state: AttemptState; attemptId: string }
  >();
  const answeredByQuestion = new Map(byQuestion);
  const ids = [
    ...new Set(
      rows.results.flatMap(({ custom_exam_id }) =>
        custom_exam_id ? [custom_exam_id] : [],
      ),
    ),
  ];
  const [saved, corrections] = await Promise.all([
    readySets(scope, ids),
    loadQuestionCorrections(scope),
  ]);
  for (const row of rows.results) {
    const state = parse(row);
    const original =
      state.snapshot ??
      (row.custom_exam_id
        ? (saved.get(row.custom_exam_id) ?? [])
        : await loadResolveQuestions(
            scope.course,
            scope.data,
            state.questionIds,
            row.version,
          ));
    const { questions } = await applyQuestionCorrections(
      scope,
      original,
      corrections,
    );
    for (const question of questions) {
      const record = { question, state, attemptId: row.id };
      if (!byQuestion.has(question.id)) byQuestion.set(question.id, record);
      if (
        !answeredByQuestion.has(question.id) &&
        answerComplete(question, state.answers[question.id])
      ) {
        answeredByQuestion.set(question.id, record);
      }
    }
  }
  return {
    records: [...byQuestion.values()],
    answered: [...answeredByQuestion.values()],
    hasSubmissions: rows.results.length > 0,
  };
}

async function importReviewHistory(scope: Scope) {
  const corrections = await loadQuestionCorrections(scope);
  return syncReviewHistory(scope, async (id) => {
    const row = await required(scope, id);
    return (
      await applyQuestionCorrections(
        scope,
        await originalQuestions(scope, row, parse(row)),
        corrections,
      )
    ).questions;
  });
}

async function reviewDetails(scope: Scope, entries: ReviewStateRow[]) {
  const ids = [...new Set(entries.map(({ attempt_id }) => attempt_id))];
  const attempts = new Map<
    string,
    { questions: Question[]; state: AttemptState }
  >();
  if (!ids.length) return [];
  const corrections = await loadQuestionCorrections(scope);
  for (let offset = 0; offset < ids.length; offset += 50) {
    const chunk = ids.slice(offset, offset + 50);
    const rows = await db()
      .prepare(
        `SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
      AND id IN (${chunk.map(() => "?").join(",")})`,
      )
      .bind(scope.user, scope.course, ...chunk)
      .all<AttemptRow>();
    const customIds = [
      ...new Set(
        rows.results.flatMap(({ custom_exam_id }) =>
          custom_exam_id ? [custom_exam_id] : [],
        ),
      ),
    ];
    const saved = await readySets(scope, customIds);
    for (const row of rows.results) {
      const state = parse(row);
      const original =
        state.snapshot ??
        (row.custom_exam_id
          ? (saved.get(row.custom_exam_id) ?? [])
          : await loadResolveQuestions(
              scope.course,
              scope.data,
              state.questionIds,
              row.version,
            ));
      const { questions } = await applyQuestionCorrections(
        scope,
        original,
        corrections,
      );
      attempts.set(row.id, { questions, state });
    }
  }
  return entries.flatMap((entry) => {
    const attempt = attempts.get(entry.attempt_id);
    const question = attempt?.questions.find(
      ({ id }) => id === entry.question_id,
    );
    return question && attempt
      ? [
          {
            entry,
            question,
            response: attempt.state.answers[question.id],
            missed: !gradeAnswer(question, attempt.state.answers[question.id]),
          },
        ]
      : [];
  });
}

async function refreshCorrectedReviewEntries(scope: Scope) {
  const { results } = await db()
    .prepare(
      `SELECT r.* FROM finals_review_state r WHERE r.user_id=? AND r.course=?
    AND EXISTS (SELECT 1 FROM finals_question_corrections c
      WHERE c.course=r.course AND c.question_id=r.question_id AND c.subject IN ('',r.user_id))`,
    )
    .bind(scope.user, scope.course)
    .all<ReviewStateRow>();
  const changed = (await reviewDetails(scope, results)).filter(
    ({ entry, missed }) => Number(missed) !== entry.missed,
  );
  const now = Date.now();
  for (let offset = 0; offset < changed.length; offset += 25) {
    await db().batch(
      changed.slice(offset, offset + 25).map(({ entry, missed }) =>
        db()
          .prepare(
            `
      UPDATE finals_review_state SET missed=?,
        due_at=CASE WHEN ?=1 THEN CASE WHEN due_at IS NULL OR due_at>? THEN ? ELSE due_at END
          WHEN flagged=0 AND streak=0 THEN NULL ELSE due_at END,
        streak=CASE WHEN ?=1 THEN 0 ELSE streak END,
        due_from_flag=CASE WHEN ?=1 THEN 0 WHEN flagged=1 AND streak=0 THEN 1 ELSE due_from_flag END
      WHERE user_id=? AND course=? AND question_id=? AND attempt_id=? AND missed=?`,
          )
          .bind(
            Number(missed),
            Number(missed),
            now,
            now,
            Number(missed),
            Number(missed),
            scope.user,
            scope.course,
            entry.question_id,
            entry.attempt_id,
            entry.missed,
          ),
      ),
    );
  }
}

export async function setPersistentReviewFlag(
  scope: Scope,
  input: { attemptId: string; qid: string; flagged: boolean },
) {
  const row = await required(scope, input.attemptId);
  if (
    row.submitted_at === null ||
    !parse(row).questionIds.includes(input.qid)
  ) {
    throw new FinalsError(
      "Open a submitted question to update its review flag.",
      404,
    );
  }
  await setReviewFlag(scope, {
    attemptId: input.attemptId,
    questionId: input.qid,
    flagged: input.flagged,
  });
  const updated = await db()
    .prepare(
      `
    SELECT due_at FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?
  `,
    )
    .bind(scope.user, scope.course, input.qid)
    .first<{ due_at: number | null }>();
  return { flagged: input.flagged, dueAt: updated?.due_at ?? null };
}

export async function reviewQueue(scope: Scope) {
  const { records, answered, hasSubmissions } = await reviewRecords(scope);
  const importingHistory = await importReviewHistory(scope);
  await refreshCorrectedReviewEntries(scope);
  await reconcileStaleReviewState(scope);
  const now = Date.now();
  const [all, due] = await Promise.all([
    listReviewState(scope, now),
    listDueReview(scope, now),
  ]);
  const details = await reviewDetails(scope, all);
  const items: ReviewItem[] = details.flatMap(
    ({ entry, question, missed, response }) => {
      const flagged = Boolean(entry.flagged);
      const isDue = entry.due_at !== null && entry.due_at <= now;
      return missed || flagged || isDue
        ? [
            {
              id: question.id,
              stem: question.stem,
              objectiveIds: question.objectiveIds,
              missed,
              flagged,
              attemptId: entry.attempt_id,
              dueAt: entry.due_at ?? undefined,
              response:
                typeof response === "string"
                  ? response
                  : response
                    ? Object.values(response).join(", ")
                    : "Unanswered",
              rationale: question.rationale,
              sourceLabel: question.sources[0]?.label,
              sourceHref: question.sources[0]
                ? reviewSourceLink(scope.course, question.sources[0])
                : undefined,
            },
          ]
        : [];
    },
  );
  const objectivePerformance = objectiveScores(
    scope.data.objectives,
    records.map(({ question, state }) => reviewQuestion(question, state)),
  );
  const scores = new Map(
    objectiveScores(
      scope.data.objectives,
      answered.map(({ question, state }) => reviewQuestion(question, state)),
    ).map((score) => [score.id, score]),
  );
  const available = new Set(
    (await loadDrillPool(scope.course, scope.data)).flatMap(
      ({ objectiveIds }) => objectiveIds,
    ),
  );
  const coverage = scope.data.objectives.map((objective) => {
    const score = scores.get(objective.id);
    return {
      ...objective,
      answered: score?.total ?? 0,
      correct: score?.correct ?? 0,
      drillAvailable: available.has(objective.id),
    };
  });
  return {
    items,
    objectives: objectivePerformance,
    coverage,
    hasSubmissions,
    importingHistory,
    dueCount: due.length,
  };
}

export async function quizProgress(scope: Scope) {
  return (await reviewRecords(scope)).records.map(({ question, state }) => ({
    id: question.id,
    missed: !gradeAnswer(question, state.answers[question.id]),
  }));
}

export async function startAttempt(scope: Scope, input: Start) {
  const isRetry = Boolean(input.sourceAttemptId);
  if (
    isRetry &&
    (input.version || input.customExamId || input.focus || input.reviewFilter)
  ) {
    throw new FinalsError("Choose one practice activity.");
  }
  const calculationCapabilities = input.calculationFocus
    ? calculationDrillCapabilities(scope.course, scope.data.objectives)
    : null;
  if (
    input.calculationFocus &&
    (!calculationCapabilities?.supported ||
      isRetry ||
      input.version ||
      input.customExamId ||
      input.focus ||
      input.reviewFilter)
  ) {
    throw new FinalsError(
      calculationCapabilities?.supported
        ? "Choose a calculation drill by itself."
        : "Calculation drills are not available for this course.",
    );
  }
  if (input.reviewFilter && input.focus !== "review")
    throw new FinalsError("Choose a review drill to use a review filter.");
  const isDue = input.focus === "due" && !input.version && !input.customExamId;
  const isReview =
    input.focus === "review" && !input.version && !input.customExamId;
  if (
    scope.customOnly &&
    !input.customExamId &&
    !isReview &&
    !isRetry &&
    !hasCourseExams(scope.data)
  ) {
    throw new FinalsError(
      "Start a saved custom exam or a review drill for this course.",
    );
  }
  const existing = await find(scope, input.id);
  if (existing) return view(existing, scope);
  const { version, focus = "mixed", customExamId } = input;
  let { mode, minutes } = input;
  let questions: Question[];
  let title: string;
  if (input.sourceAttemptId) {
    const source = await required(scope, input.sourceAttemptId);
    if (source.submitted_at === null)
      throw new FinalsError(
        "Submit the original attempt before retrying its missed questions.",
        409,
      );
    const state = parse(source);
    questions = (await questionsFor(scope, source, state)).questions
      .filter((question) => !gradeAnswer(question, state.answers[question.id]))
      .map((question, index) => ({ ...question, number: index + 1 }));
    title = "Retry missed questions";
    mode = "study";
    minutes = undefined;
  } else if (input.calculationFocus && calculationCapabilities) {
    const titles = [
      ...new Set([
        calculationCapabilities.title,
        ...calculationCapabilities.legacyTitles,
      ]),
    ];
    const recent = await db()
      .prepare(
        `SELECT state FROM finals_attempts WHERE user_id=? AND course=?
      AND title IN (${titles.map(() => "?").join(",")})
      AND version IS NULL AND custom_exam_id IS NULL ORDER BY updated_at DESC, id DESC LIMIT 12`,
      )
      .bind(scope.user, scope.course, ...titles)
      .all<Pick<AttemptRow, "state">>();
    const previous = recent.results.flatMap(
      (row) => (JSON.parse(row.state) as AttemptState).snapshot ?? [],
    );
    questions = calculationDrill(
      scope.course,
      scope.data,
      input.calculationFocus,
      previous,
    );
    if (questions.length !== 3)
      throw new FinalsError(
        "Could not create a calculation drill for this topic. Try another topic.",
        422,
      );
    title = calculationCapabilities.title;
    mode = "study";
    minutes = undefined;
  } else if (customExamId) {
    if (version || input.focus)
      throw new FinalsError("Choose one practice exam.");
    const saved = await readySet(scope, customExamId);
    ({ questions, title } = saved);
    ({ mode, minutes } = saved.settings);
  } else if (version) {
    questions = (await loadCourseExam(scope.course, version, scope.data)) ?? [];
    title = versionTitle(version);
  } else if (isReview || isDue) {
    await finalizeExpired(scope);
    await importReviewHistory(scope);
    await refreshCorrectedReviewEntries(scope);
    await reconcileStaleReviewState(scope);
    const now = Date.now();
    const entries = isDue
      ? await listDueReview(scope, now, 5)
      : await listReviewState(scope, now);
    const filter = input.reviewFilter ?? "all";
    const selected = entries
      .filter(
        ({ flagged, missed }) =>
          isDue ||
          filter === "all" ||
          (filter === "missed" && missed) ||
          (filter === "flagged" && flagged),
      )
      .slice(0, isDue ? 5 : 15);
    questions = (await reviewDetails(scope, selected)).map(
      ({ question }, index) => ({ ...question, number: index + 1 }),
    );
    title = isDue ? dueDrillTitle : "Review drill";
    mode = "study";
    minutes = undefined;
  } else {
    const progress =
      focus === "mixed"
        ? new Map(
            (await quizProgress(scope)).map(({ id, missed }) => [id, missed]),
          )
        : undefined;
    questions = await loadDrillQuestions(
      scope.course,
      scope.data,
      focus,
      10,
      progress,
    );
    title =
      focus === "mixed"
        ? "Mixed practice"
        : (scope.data.objectives.find((objective) => objective.id === focus)
            ?.title ?? focus) + " drill";
  }
  if (!questions.length)
    throw new FinalsError("There are no questions for this selection.", 404);
  const needsDrillSnapshotCheck =
    !version && !customExamId && !isRetry && !isDue && !input.calculationFocus;
  const addedDrillIds = needsDrillSnapshotCheck
    ? new Set(
        (await loadCourseBank(scope.course, scope.data)).drills.map(
          ({ id }) => id,
        ),
      )
    : undefined;
  const snapshot =
    isRetry ||
    isDue ||
    Boolean(input.calculationFocus) ||
    Boolean(
      addedDrillIds && questions.some(({ id }) => addedDrillIds.has(id)),
    ) ||
    (isReview &&
      (scope.customOnly ||
        questions.some(({ id }) => id.startsWith("custom-"))));
  const state: AttemptState = {
    questionIds: questions.map(({ id }) => id),
    answers: {},
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: Object.fromEntries(
      questions.map(({ id, fields }) => [
        id,
        fields?.map((field) => field.id) ?? [],
      ]),
    ),
    ...(snapshot ? { snapshot: questions } : {}),
  };
  const now = Date.now();
  await db()
    .prepare(
      `
    INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,deadline,state,custom_exam_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
  `,
    )
    .bind(
      input.id,
      scope.user,
      scope.course,
      version ?? null,
      title,
      mode,
      now,
      now,
      minutes ? now + minutes * 60_000 : null,
      JSON.stringify(state),
      customExamId ?? null,
    )
    .run();
  return getAttempt(scope, input.id);
}

export async function saveAttempt(scope: Scope, input: Save) {
  const row = await required(scope, input.id);
  if (row.submitted_at !== null) return view(row, scope);
  const now = Date.now();
  const finalSync = Boolean(
    input.finalSync &&
    input.qid &&
    typeof input.answer === "object" &&
    input.cursor === undefined &&
    input.flagged === undefined &&
    !input.check,
  );
  if (input.finalSync && !finalSync) return view(row, scope);
  const grace = finalSync ? FINAL_SYNC_MS : 0;
  if (row.deadline !== null && now >= row.deadline + grace)
    return getAttempt(scope, input.id);
  if (row.revision !== input.revision) return view(row, scope);
  const state = parse(row);
  if (input.cursor !== undefined) {
    if (input.cursor < 0 || input.cursor >= state.questionIds.length)
      throw new FinalsError("That question is unavailable.");
    state.cursor = input.cursor;
  }
  if (input.qid) {
    if (!state.questionIds.includes(input.qid))
      throw new FinalsError("That question is unavailable.", 404);
    const qid = input.qid;
    const checked = state.checked.includes(qid);
    const question =
      !checked && (input.answer !== undefined || input.check)
        ? (await questionsFor(scope, row, state)).questions.find(
            ({ id }) => id === qid,
          )
        : undefined;
    if (input.answer !== undefined && !checked) {
      if (!question)
        throw new FinalsError("That question is unavailable.", 404);
      if (finalSync && !question.fields?.length) return view(row, scope);
      const answer = sanitizeAnswer(question, input.answer);
      if (answer === undefined)
        throw new FinalsError("That response does not match the question.");
      if (typeof answer === "object" && !Object.keys(answer).length)
        delete state.answers[qid];
      else state.answers[qid] = answer;
    }
    if (input.flagged === true && !state.flags.includes(qid))
      state.flags.push(qid);
    if (input.flagged === false)
      state.flags = state.flags.filter((flag) => flag !== qid);
    if (input.check && !checked) {
      if (
        row.mode !== "study" ||
        !question ||
        !answerComplete(question, state.answers[qid])
      ) {
        throw new FinalsError(
          question?.fields?.length
            ? "Complete every answer field before checking."
            : "Choose an answer before checking it.",
        );
      }
      state.checked.push(qid);
    }
  }
  const writeTime = Date.now();
  if (row.deadline !== null && writeTime >= row.deadline + grace)
    return getAttempt(scope, row.id);
  const updated = await db()
    .prepare(
      `
    UPDATE finals_attempts SET state=?,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NULL AND (deadline IS NULL OR deadline>?)
    RETURNING *
  `,
    )
    .bind(
      JSON.stringify(state),
      writeTime,
      row.id,
      scope.user,
      scope.course,
      row.revision,
      writeTime - grace,
    )
    .first<AttemptRow>();
  return updated ? view(updated, scope) : getAttempt(scope, row.id);
}

export async function submitAttempt(
  scope: Scope,
  id: string,
  revision: number,
) {
  const row = await required(scope, id);
  if (
    row.revision !== revision &&
    row.submitted_at === null &&
    (row.deadline === null || row.deadline > Date.now())
  )
    throw new FinalsError(
      "This attempt was updated on another device. Reload it before submitting.",
      409,
    );
  return view(await finalize(scope, row), scope);
}

export async function resultBrief(scope: Scope, attemptId?: string) {
  if (attemptId) {
    const result = await getAttempt(scope, attemptId);
    if (result.submittedAt === null)
      throw new FinalsError("Submit this exam before attaching its results.");
    return result.objectives;
  }
  return (await reviewQueue(scope)).objectives;
}

export async function gradedQuestion(
  scope: Scope,
  attemptId: string,
  qid: string,
) {
  const attempt = await getAttempt(scope, attemptId);
  if (!Object.hasOwn(attempt.feedback, qid))
    throw new FinalsError(
      "Grade this question before asking for an explanation.",
      403,
    );
  const question = attempt.questions.find(({ id }) => id === qid);
  if (!question) throw new FinalsError("This question is unavailable.", 404);
  return { question, feedback: attempt.feedback[qid] };
}

export async function backfillPublicHealthScores(cursor?: string) {
  const course = findCourse(publicHealthRepair.course);
  if (!course) throw new FinalsError("This course is unavailable.", 404);
  if (isInactiveCourseStub(course.data)) {
    throw new FinalsError(
      "Public Health & Policy course data is not bundled in this build.",
      503,
    );
  }
  const rows = await db()
    .prepare(
      `SELECT * FROM finals_attempts WHERE course=? AND submitted_at IS NOT NULL
    AND id>? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(state::jsonb->'questionIds') WHERE value=?)
    ORDER BY id LIMIT 26`,
    )
    .bind(course.id, cursor ?? "", publicHealthRepair.questionId)
    .all<AttemptRow & { user_id: string }>();
  const batch = rows.results.slice(0, 25);
  let updated = 0;
  for (const row of batch) {
    const next = await reconcileScore(
      { course: course.id, user: row.user_id, data: course.data },
      row,
    );
    if (next.revision !== row.revision) updated++;
  }
  return {
    updated,
    scanned: batch.length,
    next: rows.results.length > 25 ? batch.at(-1)?.id : null,
  };
}
