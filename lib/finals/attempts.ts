import { logError } from "../observability/logger";
import { sourceLink as reviewSourceLink } from "./links";
import { answerComplete, gradeAnswer, sanitizeAnswer } from "./answers";
import { scorePercent } from "./decimal-compare";
import { activeCourses, drillPool, drillPoolItems, findCourse, hasCourseExams, hydrateCourseData, isInactiveCourseStub, loadCourseExam, loadDrillQuestionIds, loadDrillQuestions, loadResolveQuestions, objectiveScores, publicQuestion, resolveQuestions, reviewQuestion, runWithCatalogRequestScope, versionTitle } from "./catalog";
import type { DrillPool, DrillPoolItem, DrillQuestionProgress } from "./catalog";
import { finalObjectives } from "./final-scope";
import { calculationDrill, calculationDrillCapabilities } from "./calculation-templates";
import { db, FinalsError, isFinalsError } from "./db";
import { buildState, readySet, readySets } from "./custom-store";
import type { SavedRow } from "./custom-store";
import { computeObjectiveCoverage, type ObjectiveCoverageAttempt } from "./objective-coverage";
import { applyQuestionCorrections, correctionsMap, loadQuestionCorrections, publicHealthRepair, questionCorrectionsStatement } from "./question-grading";
import type { ActiveCorrection, Corrections } from "./question-grading";
import { clampReviewBatchSize } from "./review-batch";
import { dueDrillTitle, legacyReviewAttemptsStatement, listAllReviewStateStatement, listDueReviewStatement, listReviewStateStatement, pendingReviewAttemptsStatement, reconcileStaleReviewStateStatement, reviewSubmissionStatements, setReviewFlag, syncResponseReserve, syncReviewHistory } from "./review-state";
import { remainingSubrequests } from "@/lib/subrequest-budget";
import type { DrillReviewStateRow, PendingAttempt, ReviewFilter, ReviewStateRow } from "./review-state";
import { isValidExamDate } from "./today-study";
import { practiceKeySource } from "./tutor-study";
import {
  countPoolEntries,
  deduplicateCoursePoolQuestions,
  isMixedCourse,
  MIXED_COURSE_ID,
  MIXED_COURSE_TITLE,
  MIXED_MAX_COUNT,
  MIXED_MIN_COUNT,
  MIXED_MIN_COURSES,
  mixedAttemptTitle,
  reviewQuestionIdFor,
  selectBalancedMixedQuestions,
  sumPoolCounts,
  type CourseQuestionBucket,
  type MixedCoursePoolSummary,
  type MixedDrillPoolResponse,
} from "./mixed";
import { ATTEMPT_TREND_MAX_POINTS, buildAttemptTrendFromParts } from "./attempt-trend";
import type { Answer, Attempt, AttemptState, AttemptSummary, AttemptTrend, CourseData, CourseReadiness, CourseStudySummary, Objective, Question, QuestionReview, ReviewItem, SaveAttemptAck, SaveAttemptResponse, VersionActivity } from "./types";

const EMPTY_MIXED_DATA: CourseData = { documents: [], pages: [], objectives: [], exams: {}, drills: [] };

export function mixedScope(user: string): Scope {
  return { user, course: MIXED_COURSE_ID, data: EMPTY_MIXED_DATA };
}

type Scope = { user: string; course: string; data: CourseData; customOnly?: boolean };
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
type Start = {
  id: string; mode: AttemptRow["mode"]; version?: string; customExamId?: string; focus?: string; minutes?: number;
  sourceAttemptId?: string; reviewFilter?: ReviewFilter; calculationFocus?: string; batchSize?: number;
  pool?: DrillPool; topics?: string[]; count?: number;
};
const FINAL_SYNC_MS = 2000;
const ATTEMPT_SUMMARY_COLUMNS = `id, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, (state::jsonb - 'snapshot' - 'flags' - 'checked' - 'gradingRevisions')::text AS state`;
const ATTEMPT_LIST_COLUMNS = `id, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, (state::jsonb - 'snapshot' - 'flags' - 'checked')::text AS state`;

type Save = { finalSync?: boolean; id: string; revision: number; qid?: string; answer?: Answer; flagged?: boolean; cursor?: number; check?: boolean };

function parse(row: AttemptRow): AttemptState {
  return JSON.parse(row.state) as AttemptState;
}

function countAnsweredFromState(state: AttemptState): number {
  return state.questionIds.filter((id) => {
    const answer = state.answers[id];
    const fields = state.requiredFields?.[id];
    return fields?.length ? typeof answer === "object" && fields.every((field) => answer[field]?.trim()) : typeof answer === "string";
  }).length;
}

async function summary(row: AttemptRow, course: string, data: CourseData, parsedState?: AttemptState): Promise<AttemptSummary> {
  const state = parsedState ?? parse(row);
  return {
    id: row.id, version: row.version, customExamId: row.custom_exam_id,
    kind: row.custom_exam_id ? "ai" : row.version ? "premade" : "drill",
    title: row.title, mode: row.mode, createdAt: row.created_at,
    updatedAt: row.updated_at, deadline: row.deadline, submittedAt: row.submitted_at, score: row.score,
    total: state.questionIds.length,
    answered: state.requiredFields
      ? countAnsweredFromState(state)
      : (await loadResolveQuestions(course, data, state.questionIds, row.version)).filter((q) => answerComplete(q, state.answers[q.id])).length,
  };
}

type QuestionContext = {
  corrections?: Corrections;
  hydratedData?: CourseData;
  customExams?: Map<string, Question[]>;
};

async function originalQuestions(scope: Scope, row: AttemptRow, state: AttemptState, ctx?: QuestionContext) {
  if (state.snapshot) return state.snapshot;
  if (row.custom_exam_id) {
    const cached = ctx?.customExams?.get(row.custom_exam_id);
    if (cached) return cached;
    const questions = (await readySets(scope, [row.custom_exam_id])).get(row.custom_exam_id);
    if (!questions) throw new FinalsError("Exam questions are unavailable.", 404);
    if (ctx) {
      ctx.customExams ??= new Map();
      ctx.customExams.set(row.custom_exam_id, questions);
    }
    return questions;
  }
  return loadResolveQuestions(scope.course, ctx?.hydratedData ?? scope.data, state.questionIds, row.version);
}

async function questionsFor(scope: Scope, row: AttemptRow, state: AttemptState, ctx?: QuestionContext) {
  // Mixed attempts always freeze their snapshot at creation so historical attempts remain immutable.
  if (isMixedCourse(scope.course)) {
    return { questions: state.snapshot ?? [], revisions: {} };
  }
  return applyQuestionCorrections(scope, await originalQuestions(scope, row, state, ctx), ctx?.corrections);
}

function prepareReconcileUpdate(
  scope: Scope,
  row: AttemptRow,
  state: AttemptState,
  grading: Awaited<ReturnType<typeof questionsFor>>,
) {
  if (row.submitted_at === null) return null;
  const { questions, revisions } = grading;
  if (state.questionIds.length > 0 && questions.length === 0) return null;
  if (row.score !== null && Object.entries(revisions).every(([id, revision]) => state.gradingRevisions?.[id] === revision)) {
    return null;
  }
  const score = questions.filter((question) => gradeAnswer(question, state.answers[question.id])).length;
  if (Object.keys(revisions).length) state.gradingRevisions = revisions;
  return db().prepare(`UPDATE finals_attempts SET score=?,state=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NOT NULL RETURNING *`)
    .bind(score, JSON.stringify(state), row.id, scope.user, scope.course, row.revision);
}

export async function reconcileScore(
  scope: Scope, row: AttemptRow, grading?: Awaited<ReturnType<typeof questionsFor>>,
): Promise<AttemptRow> {
  if (row.submitted_at === null) return row;
  const state = parse(row);
  const resolved = grading ?? await questionsFor(scope, row, state);
  const statement = prepareReconcileUpdate(scope, row, state, resolved);
  if (!statement) return row;
  const updated = await statement.first<AttemptRow>();
  return updated ?? required(scope, row.id);
}

function reviewFlagsStatement(scope: Scope, questionIds: string[]) {
  return db().prepare(`SELECT question_id,flagged FROM finals_review_state
    WHERE user_id=? AND course=? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(?::jsonb) WHERE value=question_id)`)
    .bind(scope.user, scope.course, JSON.stringify(questionIds));
}

async function view(row: AttemptRow, scope: Scope, ctx?: QuestionContext): Promise<Attempt> {
  const state = parse(row);
  const mixed = isMixedCourse(scope.course);
  let grading: Awaited<ReturnType<typeof questionsFor>>;
  let reviewFlagRows: { question_id: string; flagged: number }[] = [];
  if (mixed) {
    grading = await questionsFor(scope, row, state, ctx);
    if (row.submitted_at !== null && grading.questions.length) {
      const byCourse = new Map<string, Array<{ attemptQid: string; reviewQid: string }>>();
      for (const question of grading.questions) {
        const targetCourse = question.sourceCourse;
        if (!targetCourse || isMixedCourse(targetCourse)) continue;
        let list = byCourse.get(targetCourse);
        if (!list) {
          list = [];
          byCourse.set(targetCourse, list);
        }
        list.push({ attemptQid: question.id, reviewQid: reviewQuestionIdFor(question) });
      }
      if (byCourse.size) {
        const courseEntries = [...byCourse.entries()];
        const results = await db().batch<{ question_id: string; flagged: number }>(
          courseEntries.map(([targetCourse, items]) =>
            reviewFlagsStatement(
              { user: scope.user, course: targetCourse, data: EMPTY_MIXED_DATA },
              items.map(({ reviewQid }) => reviewQid),
            ),
          ),
        );
        for (let i = 0; i < courseEntries.length; i++) {
          const [, items] = courseEntries[i]!;
          const reviewToAttempt = new Map<string, string[]>();
          for (const { attemptQid, reviewQid } of items) {
            const existing = reviewToAttempt.get(reviewQid);
            if (existing) existing.push(attemptQid);
            else reviewToAttempt.set(reviewQid, [attemptQid]);
          }
          for (const record of results[i]?.results ?? []) {
            for (const attemptQid of reviewToAttempt.get(record.question_id) ?? []) {
              reviewFlagRows.push({ question_id: attemptQid, flagged: record.flagged });
            }
          }
        }
      }
    }
  } else if (row.submitted_at !== null) {
    if (ctx?.corrections) {
      const [resolvedGrading, records] = await Promise.all([
        questionsFor(scope, row, state, ctx),
        reviewFlagsStatement(scope, state.questionIds).all<{ question_id: string; flagged: number }>(),
      ]);
      grading = resolvedGrading;
      reviewFlagRows = records.results;
    } else {
      const [originals, [correctionsRes, flagsRes]] = await Promise.all([
        originalQuestions(scope, row, state, ctx),
        db().batch([
          questionCorrectionsStatement(scope),
          reviewFlagsStatement(scope, state.questionIds),
        ]),
      ]);
      const corrections = correctionsMap(correctionsRes.results as unknown as ActiveCorrection[]);
      grading = await applyQuestionCorrections(scope, originals, corrections);
      reviewFlagRows = flagsRes.results as unknown as { question_id: string; flagged: number }[];
    }
  } else {
    grading = await questionsFor(scope, row, state, ctx);
  }
  const { questions } = grading;
  row = await reconcileScore(scope, row, grading);
  const data = ctx?.hydratedData ?? scope.data;
  const reviews = questions.filter(({ id }) => row.submitted_at !== null || state.checked.includes(id)).map((question) => {
    const questionData = (mixed && question.sourceCourse ? findCourse(question.sourceCourse)?.data : undefined) ?? data;
    return {
      ...reviewQuestion(question, state),
      rationaleSource: practiceKeySource(questionData, reviewQuestionIdFor(question), question.sources),
    };
  });
  const flags = new Set(state.flags);
  for (const record of reviewFlagRows) {
    if (record.flagged) flags.add(record.question_id);
    else flags.delete(record.question_id);
  }
  const viewObjectives: Objective[] = mixed
    ? (() => {
        const seen = new Set<string>();
        const combined: Objective[] = [];
        for (const question of questions) {
          if (!question.sourceCourse) continue;
          const courseData = findCourse(question.sourceCourse)?.data;
          if (!courseData) continue;
          for (const objective of courseData.objectives) {
            if (seen.has(objective.id)) continue;
            seen.add(objective.id);
            combined.push(objective);
          }
        }
        return combined;
      })()
    : data.objectives;
  return {
    ...(await summary(row, scope.course, data, state)), serverTime: Date.now(), revision: row.revision, questions: questions.map(publicQuestion), answers: state.answers,
    flags: [...flags], cursor: state.cursor, feedback: Object.fromEntries(reviews.map((review) => [review.id, review])),
    objectives: row.submitted_at === null ? [] : objectiveScores(viewObjectives, reviews),
  };
}

function findAttemptStatement(scope: Scope, id: string) {
  return db().prepare("SELECT * FROM finals_attempts WHERE id=? AND user_id=? AND course=?")
    .bind(id, scope.user, scope.course);
}

async function find(scope: Scope, id: string) {
  return findAttemptStatement(scope, id).first<AttemptRow>();
}

async function required(scope: Scope, id: string) {
  const row = await find(scope, id);
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  return row;
}

export type ReviewSourceLookup = {
  course: string;
  data: CourseData;
  sourceId: string;
  derivedId: string;
};

export async function submittedQuestionsBatch(
  userId: string,
  lookups: readonly ReviewSourceLookup[],
): Promise<Map<string, Map<string, Question[]>>> {
  const byCourse = new Map<string, Map<string, Question[]>>();
  if (!lookups.length) return byCourse;

  // Deduplicate lookups by (course, sourceId) and group candidate attempt IDs per course.
  const uniqueLookups = new Map<string, ReviewSourceLookup>();
  const candidateIdsByCourse = new Map<string, Set<string>>();
  for (const lookup of lookups) {
    const key = `${lookup.course}\0${lookup.sourceId}`;
    if (!uniqueLookups.has(key)) uniqueLookups.set(key, lookup);
    let ids = candidateIdsByCourse.get(lookup.course);
    if (!ids) {
      ids = new Set<string>();
      candidateIdsByCourse.set(lookup.course, ids);
    }
    ids.add(lookup.derivedId);
    if (lookup.sourceId !== lookup.derivedId) ids.add(lookup.sourceId);
  }

  const database = db();
  const attemptStatements: import("@/db").Statement[] = [];
  const attemptStatementCourses: string[] = [];
  for (const [course, idSet] of candidateIdsByCourse) {
    const ids = [...idSet];
    for (let offset = 0; offset < ids.length; offset += 50) {
      const chunk = ids.slice(offset, offset + 50);
      attemptStatements.push(
        database
          .prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND id IN (${chunk.map(() => "?").join(",")})`)
          .bind(userId, course, ...chunk),
      );
      attemptStatementCourses.push(course);
    }
  }

  const attemptsByCourse = new Map<string, Map<string, AttemptRow>>();
  for (let offset = 0; offset < attemptStatements.length; offset += 500) {
    const results = await database.batch<AttemptRow>(attemptStatements.slice(offset, offset + 500));
    for (let i = 0; i < results.length; i++) {
      const course = attemptStatementCourses[offset + i];
      let courseRows = attemptsByCourse.get(course);
      if (!courseRows) {
        courseRows = new Map<string, AttemptRow>();
        attemptsByCourse.set(course, courseRows);
      }
      for (const row of results[i].results) courseRows.set(row.id, row);
    }
  }

  const resolved: Array<{ lookup: ReviewSourceLookup; source: AttemptRow; state: AttemptState }> = [];
  const customIdsByCourse = new Map<string, Set<string>>();
  for (const lookup of uniqueLookups.values()) {
    const courseRows = attemptsByCourse.get(lookup.course);
    const derivedRow = courseRows?.get(lookup.derivedId);
    const rawRow = lookup.derivedId === lookup.sourceId ? undefined : courseRows?.get(lookup.sourceId);
    const source = derivedRow ?? rawRow;
    if (!source) throw new FinalsError("This attempt could not be found.", 404);
    if (source.submitted_at === null) {
      throw new FinalsError("Complete the source session before importing this review.", 422);
    }
    const state = parse(source);
    resolved.push({ lookup, source, state });
    if (!state.snapshot && source.custom_exam_id) {
      let customIds = customIdsByCourse.get(lookup.course);
      if (!customIds) {
        customIds = new Set<string>();
        customIdsByCourse.set(lookup.course, customIds);
      }
      customIds.add(source.custom_exam_id);
    }
  }

  const customExamsByCourse = new Map<string, Map<string, Question[]>>();
  if (customIdsByCourse.size) {
    const customStatements: import("@/db").Statement[] = [];
    const customStatementCourses: string[] = [];
    for (const [course, idSet] of customIdsByCourse) {
      const ids = [...idSet];
      for (let offset = 0; offset < ids.length; offset += 50) {
        const chunk = ids.slice(offset, offset + 50);
        customStatements.push(
          database
            .prepare(`SELECT * FROM finals_custom_exams WHERE user_id=? AND course=? AND status IN ('ready','deleted')
              AND id IN (${chunk.map(() => "?").join(",")})`)
            .bind(userId, course, ...chunk),
        );
        customStatementCourses.push(course);
      }
    }
    for (let offset = 0; offset < customStatements.length; offset += 500) {
      const results = await database.batch<SavedRow>(customStatements.slice(offset, offset + 500));
      for (let i = 0; i < results.length; i++) {
        const course = customStatementCourses[offset + i];
        let courseExams = customExamsByCourse.get(course);
        if (!courseExams) {
          courseExams = new Map<string, Question[]>();
          customExamsByCourse.set(course, courseExams);
        }
        for (const row of results[i].results) {
          courseExams.set(row.id, buildState(row).questions);
        }
      }
    }
  }

  await Promise.all(
    resolved.map(async ({ lookup, source, state }) => {
      const courseCustomExams = customExamsByCourse.get(lookup.course);
      if (!state.snapshot && source.custom_exam_id && !courseCustomExams?.has(source.custom_exam_id)) {
        throw new FinalsError("Exam questions are unavailable.", 404);
      }
      const scope: Scope = { user: userId, course: lookup.course, data: lookup.data };
      const questions = await originalQuestions(scope, source, state, { customExams: courseCustomExams });
      let courseMap = byCourse.get(lookup.course);
      if (!courseMap) {
        courseMap = new Map<string, Question[]>();
        byCourse.set(lookup.course, courseMap);
      }
      courseMap.set(lookup.sourceId, questions);
    }),
  );

  return byCourse;
}

async function buildFinalizationStatements(
  scope: Scope,
  row: AttemptRow,
  ctx?: QuestionContext,
  now = Date.now(),
) {
  const state = parse(row);
  const { questions, revisions } = await questionsFor(scope, row, state, ctx);
  const score = questions.filter((q) => gradeAnswer(q, state.answers[q.id])).length;
  if (Object.keys(revisions).length) state.gradingRevisions = revisions;
  return [
    db().prepare(`UPDATE finals_attempts SET submitted_at=?,score=?,updated_at=?,state=?,review_synced=2,revision=revision+1
      WHERE id=? AND user_id=? AND course=? AND submitted_at IS NULL AND revision=? RETURNING *`)
      .bind(now, score, now, JSON.stringify(state), row.id, scope.user, scope.course, row.revision),
    ...reviewSubmissionStatements(scope, {
      id: row.id,
      submittedAt: now,
      state,
      questions,
      isDueDrill: (state.dueDrill === true || row.title === dueDrillTitle) && row.version === null && row.custom_exam_id === null,
      allowReflag: true,
    }),
  ];
}

async function finalize(scope: Scope, row: AttemptRow, ctx?: QuestionContext) {
  if (row.submitted_at !== null) return row;
  const statements = [
    ...(await buildFinalizationStatements(scope, row, ctx)),
    findAttemptStatement(scope, row.id),
  ];
  const results = await db().batch(statements);
  const finalized = (results[0]?.results[0] as unknown as AttemptRow | undefined) ?? null;
  if (finalized) return finalized;
  const updated = (results[results.length - 1]?.results[0] as unknown as AttemptRow | undefined) ?? null;
  if (!updated) throw new FinalsError("This attempt could not be found.", 404);
  if (updated.submitted_at !== null) return updated;
  throw new FinalsError("This attempt was updated on another device. Reload it before submitting.", 409);
}

async function finalizeExpiredAttempt(scope: Scope, row: AttemptRow, ctx?: QuestionContext) {
  try {
    return await finalize(scope, row, ctx);
  } catch (error) {
    if (!isFinalsError(error) || error.status !== 409) throw error;
    const latest = await required(scope, row.id);
    if (latest.submitted_at !== null || latest.deadline === null || latest.deadline + FINAL_SYNC_MS > Date.now()) {
      return latest;
    }
    return finalize(scope, latest, ctx);
  }
}

async function requiredWithContext(scope: Scope, id: string): Promise<{ row: AttemptRow; ctx: QuestionContext }> {
  const [attemptRes, correctionsRes] = await db().batch([
    findAttemptStatement(scope, id),
    questionCorrectionsStatement(scope),
  ]);
  const row = (attemptRes.results[0] as unknown as AttemptRow | undefined) ?? null;
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  const ctx: QuestionContext = {
    corrections: correctionsMap(correctionsRes.results as unknown as ActiveCorrection[]),
  };
  return { row, ctx };
}

async function viewAttemptWithExpiry(scope: Scope, row: AttemptRow, ctx: QuestionContext) {
  if (row.submitted_at === null && row.deadline !== null && row.deadline + FINAL_SYNC_MS <= Date.now()) {
    row = await finalizeExpiredAttempt(scope, row, ctx);
  }
  return view(row, scope, ctx);
}

export async function getAttempt(scope: Scope, id: string) {
  const { row, ctx } = await requiredWithContext(scope, id);
  return viewAttemptWithExpiry(scope, row, ctx);
}

function listAttemptsStatement(scope: Scope, offset: number) {
  return db().prepare(`SELECT ${ATTEMPT_LIST_COLUMNS} FROM finals_attempts WHERE user_id=? AND course=? ORDER BY updated_at DESC, id DESC LIMIT 31 OFFSET ?`)
    .bind(scope.user, scope.course, offset);
}

function needsAttemptReconcile(
  course: string,
  row: AttemptRow,
  state: AttemptState,
  corrections: Corrections,
): boolean {
  if (row.score === null) return true;
  return state.questionIds.some((id) => {
    const correction = corrections.get(id);
    const expectedRevision = correction && !state.requiredFields?.[id]?.length
      ? correction.id
      : course === publicHealthRepair.course && id === publicHealthRepair.questionId
        ? publicHealthRepair.revision
        : undefined;
    return expectedRevision !== undefined && state.gradingRevisions?.[id] !== expectedRevision;
  });
}

async function fetchAttemptsByIds(scope: Scope, ids: string[]): Promise<Map<string, AttemptRow>> {
  const unique = [...new Set(ids)];
  const byId = new Map<string, AttemptRow>();
  if (!unique.length) return byId;
  const statements = [];
  for (let offset = 0; offset < unique.length; offset += 50) {
    const chunk = unique.slice(offset, offset + 50);
    statements.push(
      db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND id IN (${chunk.map(() => "?").join(",")})`)
        .bind(scope.user, scope.course, ...chunk),
    );
  }
  for (let offset = 0; offset < statements.length; offset += 500) {
    const batches = await db().batch<AttemptRow>(statements.slice(offset, offset + 500));
    for (const { results } of batches) {
      for (const row of results) byId.set(row.id, row);
    }
  }
  return byId;
}

type TrendPointRow = {
  id: string;
  version: string | null;
  custom_exam_id: string | null;
  title: string;
  mode: "exam" | "study";
  submitted_at: number | string;
  score: number | string;
  total: number | string;
};

type TrendAggregateRow = {
  mode: "exam" | "study";
  count: number | string;
  correct: number | string;
  total: number | string;
};

const ATTEMPT_TOTAL_SQL = `CASE WHEN pg_input_is_valid(state, 'jsonb') THEN
  CASE WHEN jsonb_typeof(state::jsonb -> 'questionIds') = 'array'
    THEN jsonb_array_length(state::jsonb -> 'questionIds')
    ELSE 0 END
ELSE 0 END`;

function attemptTrendPointsStatement(scope: Scope) {
  return db().prepare(`SELECT id, version, custom_exam_id, title, mode, submitted_at, score, total
    FROM (
      SELECT id, version, custom_exam_id, title, mode, submitted_at, score,
        ${ATTEMPT_TOTAL_SQL} AS total
      FROM finals_attempts
      WHERE user_id=? AND course=? AND submitted_at IS NOT NULL AND score IS NOT NULL
    ) AS submitted
    WHERE total > 0
    ORDER BY submitted_at DESC, id DESC
    LIMIT ${ATTEMPT_TREND_MAX_POINTS}`)
    .bind(scope.user, scope.course);
}

function attemptTrendSummaryStatement(scope: Scope) {
  return db().prepare(`SELECT mode, COUNT(*) AS count, SUM(score) AS correct, SUM(total) AS total
    FROM (
      SELECT mode, score, ${ATTEMPT_TOTAL_SQL} AS total
      FROM finals_attempts
      WHERE user_id=? AND course=? AND submitted_at IS NOT NULL AND score IS NOT NULL
    ) AS submitted
    WHERE total > 0
    GROUP BY mode`)
    .bind(scope.user, scope.course);
}

function buildServerAttemptTrend(
  pointRows: TrendPointRow[],
  aggregateRows: TrendAggregateRow[],
): AttemptTrend {
  return buildAttemptTrendFromParts(
    pointRows.map((row) => ({
      id: row.id,
      version: row.version,
      customExamId: row.custom_exam_id,
      title: row.title,
      mode: row.mode,
      submittedAt: Number(row.submitted_at),
      score: Number(row.score),
      total: Number(row.total),
    })),
    aggregateRows.map((row) => ({
      mode: row.mode,
      count: Number(row.count) || 0,
      correct: Number(row.correct) || 0,
      total: Number(row.total) || 0,
    })),
  );
}

export async function listAttempts(scope: Scope, offset = 0) {
  const includeTrend = offset === 0;
  const initialStatements = [
    expiredAttemptsStatement(scope),
    listAttemptsStatement(scope, offset),
    questionCorrectionsStatement(scope),
    ...(includeTrend ? [attemptTrendPointsStatement(scope), attemptTrendSummaryStatement(scope)] : []),
  ];
  const initialResults = await db().batch(initialStatements);
  const [expiredRes, recordsRes, correctionsRes] = initialResults;
  let trendPointRows = includeTrend ? (initialResults[3]?.results as unknown as TrendPointRow[] ?? []) : [];
  let trendAggregateRows = includeTrend ? (initialResults[4]?.results as unknown as TrendAggregateRow[] ?? []) : [];
  const expiredRows = expiredRes.results as unknown as AttemptRow[];
  const corrections = correctionsMap(correctionsRes.results as unknown as ActiveCorrection[]);
  let records = recordsRes.results as unknown as AttemptRow[];
  if (expiredRows.length) {
    await finalizeExpiredRows(scope, expiredRows, { corrections });
    if (includeTrend) {
      const [refreshedRecords, refreshedPoints, refreshedSummary] = await db().batch([
        listAttemptsStatement(scope, offset),
        attemptTrendPointsStatement(scope),
        attemptTrendSummaryStatement(scope),
      ]);
      records = refreshedRecords.results as unknown as AttemptRow[];
      trendPointRows = refreshedPoints.results as unknown as TrendPointRow[];
      trendAggregateRows = refreshedSummary.results as unknown as TrendAggregateRow[];
    } else {
      records = (await listAttemptsStatement(scope, offset).all<AttemptRow>()).results;
    }
  }
  const page = records.slice(0, 30);
  const rows: Array<{ row: AttemptRow; state?: AttemptState }> = [];
  const affectedEntries: Array<{ index: number; id: string }> = [];
  for (let index = 0; index < page.length; index++) {
    const row = page[index];
    if (row.submitted_at === null) {
      rows.push({ row });
      continue;
    }
    const state = parse(row);
    rows.push({ row, state });
    if (needsAttemptReconcile(scope.course, row, state, corrections)) {
      affectedEntries.push({ index, id: row.id });
    }
  }
  let reconciledAny = false;
  if (affectedEntries.length) {
    const fullRows = await fetchAttemptsByIds(scope, affectedEntries.map(({ id }) => id));
    const parsedAffected: Array<{ index: number; row: AttemptRow; state: AttemptState }> = [];
    const customIds: string[] = [];
    for (const { index, id } of affectedEntries) {
      const fullRow = fullRows.get(id);
      if (!fullRow) continue;
      const fullState = parse(fullRow);
      parsedAffected.push({ index, row: fullRow, state: fullState });
      if (!fullState.snapshot && fullRow.custom_exam_id) customIds.push(fullRow.custom_exam_id);
    }
    const customExams = customIds.length ? await readySets(scope, customIds) : undefined;
    const ctx: QuestionContext = { corrections, customExams };
    const pendingUpdates: Array<{ index: number; row: AttemptRow; state: AttemptState; statement: import("@/db").Statement }> = [];
    for (const { index, row, state } of parsedAffected) {
      const grading = await applyQuestionCorrections(scope, await originalQuestions(scope, row, state, ctx), corrections);
      const statement = prepareReconcileUpdate(scope, row, state, grading);
      if (statement) {
        pendingUpdates.push({ index, row, state, statement });
      } else {
        rows[index] = { row, state };
      }
    }
    if (pendingUpdates.length) {
      reconciledAny = true;
      const updateResults = await db().batch<AttemptRow>(pendingUpdates.map(({ statement }) => statement));
      const conflicted: Array<{ index: number; id: string }> = [];
      for (let i = 0; i < pendingUpdates.length; i++) {
        const updated = updateResults[i]?.results[0];
        if (updated) {
          rows[pendingUpdates[i].index] = { row: updated, state: pendingUpdates[i].state };
        } else {
          conflicted.push({ index: pendingUpdates[i].index, id: pendingUpdates[i].row.id });
        }
      }
      if (conflicted.length) {
        const refetched = await fetchAttemptsByIds(scope, conflicted.map(({ id }) => id));
        for (const { index, id } of conflicted) {
          const latest = refetched.get(id);
          if (!latest) throw new FinalsError("This attempt could not be found.", 404);
          rows[index] = { row: latest };
        }
      }
    }
  }
  if (includeTrend && reconciledAny) {
    const [refreshedPoints, refreshedSummary] = await db().batch([
      attemptTrendPointsStatement(scope),
      attemptTrendSummaryStatement(scope),
    ]);
    trendPointRows = refreshedPoints.results as unknown as TrendPointRow[];
    trendAggregateRows = refreshedSummary.results as unknown as TrendAggregateRow[];
  }
  const attempts = await Promise.all(rows.map(({ row, state }) => summary(row, scope.course, scope.data, state)));
  const more = records.length > 30;
  return includeTrend
    ? { attempts, more, trend: buildServerAttemptTrend(trendPointRows, trendAggregateRows) }
    : { attempts, more };
}

function latestOpenStatement(scope: Scope, now = Date.now()) {
  return db().prepare(`
    SELECT ${ATTEMPT_SUMMARY_COLUMNS} FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) ORDER BY updated_at DESC, id DESC LIMIT 1
  `).bind(scope.user, scope.course, now);
}

function latestSubmittedStatement(scope: Scope) {
  return db().prepare(`SELECT id, deadline, submitted_at FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
    ORDER BY submitted_at DESC, id DESC LIMIT 1`).bind(scope.user, scope.course);
}

export const LATEST_COURSE_PRACTICE_VERSIONS_SQL = `SELECT id, version, submitted_at AS submittedAt FROM (
      SELECT id, version, submitted_at, ROW_NUMBER() OVER (
        PARTITION BY version ORDER BY (submitted_at IS NULL) DESC, submitted_at DESC, updated_at DESC, id DESC
      ) AS rank FROM finals_attempts
      WHERE user_id=? AND course=? AND version IS NOT NULL AND custom_exam_id IS NULL
        AND (submitted_at IS NOT NULL OR deadline IS NULL OR deadline>?)
    ) AS ranked WHERE rank=1`;

function latestCoursePracticeVersionsStatement(scope: Scope, now = Date.now()) {
  return db().prepare(LATEST_COURSE_PRACTICE_VERSIONS_SQL).bind(scope.user, scope.course, now);
}

const VERSIONS_QUERY_ERROR_CODES = new Set(["42P01", "42703", "42883", "42601"]);

function isVersionsQueryUnsupported(error: unknown): boolean {
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  if (VERSIONS_QUERY_ERROR_CODES.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /\b(?:relation|column|function|operator|type)\b.*\bdoes not exist\b|\bsyntax error\b|could not find a function/i.test(message);
}

async function fetchCoursePracticeSnapshot(scope: Scope, includeExpired: boolean) {
  const now = Date.now();
  const coreStatements = [
    ...(includeExpired ? [expiredAttemptsStatement(scope, now)] : []),
    latestOpenStatement(scope, now),
    latestSubmittedStatement(scope),
  ];
  try {
    const results = await db().batch([
      ...coreStatements,
      // One link per booklet, without fetching the answer snapshots or paginating history.
      latestCoursePracticeVersionsStatement(scope, now),
    ]);
    const offset = includeExpired ? 1 : 0;
    return {
      expiredRows: includeExpired ? (results[0].results as unknown as AttemptRow[]) : [],
      openRow: (results[offset].results[0] as unknown as AttemptRow | undefined) ?? null,
      latestSubmitted: (results[offset + 1].results[0] as unknown as Pick<AttemptRow, "id" | "deadline" | "submitted_at"> | undefined) ?? null,
      versions: results[offset + 2].results as unknown as VersionActivity[],
    };
  } catch (error) {
    if (!isVersionsQueryUnsupported(error)) throw error;
    logError("latest_course_practice_versions_error", {
      course: scope.course,
      code:
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined,
      name: error instanceof Error ? error.name : typeof error,
    });
    const results = await db().batch(coreStatements);
    const offset = includeExpired ? 1 : 0;
    return {
      expiredRows: includeExpired ? (results[0].results as unknown as AttemptRow[]) : [],
      openRow: (results[offset].results[0] as unknown as AttemptRow | undefined) ?? null,
      latestSubmitted: (results[offset + 1].results[0] as unknown as Pick<AttemptRow, "id" | "deadline" | "submitted_at"> | undefined) ?? null,
      versions: [] as VersionActivity[],
    };
  }
}

export async function latestCoursePractice(scope: Scope) {
  let snapshot = await fetchCoursePracticeSnapshot(scope, true);
  if (snapshot.expiredRows.length) {
    await finalizeExpiredRows(scope, snapshot.expiredRows);
    snapshot = await fetchCoursePracticeSnapshot(scope, false);
  }
  const open = snapshot.openRow ? await summary(snapshot.openRow, scope.course, scope.data) : null;
  let expired: AttemptSummary | null = null;
  const latestSubmitted = snapshot.latestSubmitted;
  if (latestSubmitted?.deadline != null && latestSubmitted.submitted_at != null &&
    latestSubmitted.submitted_at >= latestSubmitted.deadline) {
    const [expiredRowRes, correctionsRes] = await db().batch([
      findAttemptStatement(scope, latestSubmitted.id),
      questionCorrectionsStatement(scope),
    ]);
    const expiredRow = (expiredRowRes.results[0] as unknown as AttemptRow | undefined) ?? null;
    if (expiredRow) {
      const corrections = correctionsMap(correctionsRes.results as unknown as ActiveCorrection[]);
      const grading = await questionsFor(scope, expiredRow, parse(expiredRow), { corrections });
      expired = await summary(await reconcileScore(scope, expiredRow, grading), scope.course, scope.data);
    }
  }
  return { open, expired, versions: snapshot.versions };
}

function latestLauncherResultStatement(user: string, ids: string[]) {
  return db().prepare(`SELECT id, course, title FROM finals_attempts WHERE user_id=? AND submitted_at IS NOT NULL
    AND course IN (${ids.map(() => "?").join(",")}) ORDER BY submitted_at DESC, id DESC LIMIT 1`)
    .bind(user, ...ids);
}

function latestLauncherPracticeStatement(user: string, ids: string[], now = Date.now()) {
  const placeholders = ids.map(() => "?").join(", ");
  return db().prepare(`SELECT ${ATTEMPT_SUMMARY_COLUMNS}, course FROM finals_attempts WHERE user_id=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) AND course IN (${placeholders}) ORDER BY updated_at DESC, id DESC LIMIT 1`)
    .bind(user, now, ...ids);
}

function launcherDueReviewStatement(user: string, ids: string[], now = Date.now()) {
  const placeholders = ids.map(() => "?").join(", ");
  return db().prepare(`SELECT course, COUNT(*) AS due FROM finals_review_state
    WHERE user_id=? AND course IN (${placeholders}) AND due_at IS NOT NULL AND due_at<=?
    GROUP BY course`)
    .bind(user, ...ids, now);
}

function launcherPendingCoursesStatement(user: string, ids: string[]) {
  const placeholders = ids.map(() => "?").join(", ");
  return db().prepare(`SELECT DISTINCT course FROM finals_attempts
    WHERE user_id=? AND course IN (${placeholders}) AND review_synced IN (0, 2) AND submitted_at IS NOT NULL`)
    .bind(user, ...ids);
}

function launcherStudySummaryStatement(user: string, ids: string[], now = Date.now()) {
  const placeholders = ids.map(() => "?").join(", ");
  return db().prepare(`SELECT course,
    MAX(CASE WHEN id = 'study-plan' AND j->>'kind' = 'plan'
      AND COALESCE(LOWER(j->>'deleted'), 'false') NOT IN ('true', '1', 't')
      THEN NULLIF(TRIM(COALESCE(j->>'examDate', '')), '') END) AS exam_date,
    MAX(CASE WHEN id = 'study-plan' AND j->>'kind' = 'plan'
      AND COALESCE(LOWER(j->>'deleted'), 'false') NOT IN ('true', '1', 't')
      AND (j->>'minutes') ~ '^\\d+$'
      THEN (j->>'minutes')::int END) AS minutes,
    SUM(CASE WHEN j->>'kind' = 'card'
      AND COALESCE(LOWER(j->>'deleted'), 'false') NOT IN ('true', '1', 't')
      AND COALESCE(LOWER(j->>'suspended'), 'false') NOT IN ('true', '1', 't')
      AND (
        j->>'dueAt' IS NULL
        OR j->>'dueAt' = ''
        OR ((j->>'dueAt') ~ '^\\d+$' AND (j->>'dueAt')::bigint <= ?)
      )
      THEN 1 ELSE 0 END) AS due_cards
    FROM (
      SELECT course, id, CASE WHEN pg_input_is_valid(payload, 'jsonb') THEN payload::jsonb ELSE NULL END AS j
      FROM finals_study_items
      WHERE user_id=? AND course IN (${placeholders})
    ) AS parsed
    WHERE j IS NOT NULL AND (id = 'study-plan' OR j->>'kind' = 'card')
    GROUP BY course`)
    .bind(now, user, ...ids);
}

function launcherLatestScoresStatement(user: string, ids: string[]) {
  const placeholders = ids.map(() => "?").join(", ");
  return db().prepare(`SELECT course, score,
    CASE WHEN pg_input_is_valid(state, 'jsonb') THEN
      CASE WHEN jsonb_typeof(state::jsonb -> 'questionIds') = 'array'
        THEN jsonb_array_length(state::jsonb -> 'questionIds')
        ELSE 0 END
    ELSE 0 END AS total
    FROM (
      SELECT course, score, state, ROW_NUMBER() OVER (
        PARTITION BY course ORDER BY submitted_at DESC, id DESC
      ) AS rank FROM finals_attempts
      WHERE user_id=? AND submitted_at IS NOT NULL AND score IS NOT NULL AND course IN (${placeholders})
    ) AS latest WHERE rank=1`)
    .bind(user, ...ids);
}

const LAUNCHER_RECONCILE_MAX_COURSES = 2;
const LAUNCHER_RECONCILE_RESERVE = 8;

async function reconcileLauncherReviewCourse(user: string, courseId: string): Promise<boolean> {
  const course = findCourse(courseId);
  if (!course) return false;
  const scope: Scope = { user, course: course.id, data: course.data, customOnly: course.customOnly };
  try {
    const [correctionRows, pendingRows, legacyRows] = await db().batch([
      questionCorrectionsStatement(scope),
      pendingReviewAttemptsStatement(scope),
      legacyReviewAttemptsStatement(scope),
    ]);
    const pending = pendingRows.results as unknown as PendingAttempt[];
    const legacy = legacyRows.results as unknown as PendingAttempt[];
    if (!pending.length && !legacy.length) return false;
    const corrections = correctionsMap(correctionRows.results as unknown as ActiveCorrection[]);
    const loader = new ReviewLoader(scope, corrections);
    await importReviewHistory(scope, loader, { pending, legacy });
    return true;
  } catch (error) {
    logError("launcher_readiness_replay_error", {
      course: courseId,
      code:
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined,
      name: error instanceof Error ? error.name : typeof error,
    });
    return false;
  }
}

async function reconcileLauncherPendingReadiness(
  user: string,
  ids: string[],
  pendingCourseIds: string[],
): Promise<{ course: string; due: number | string }[] | null> {
  if (!pendingCourseIds.length) return null;
  const activeIds = new Set(ids);
  const candidates = pendingCourseIds
    .filter((courseId) => activeIds.has(courseId))
    .slice(0, LAUNCHER_RECONCILE_MAX_COURSES);
  if (!candidates.length) return null;
  await runWithCatalogRequestScope(async () => {
    for (const courseId of candidates) {
      if (remainingSubrequests(LAUNCHER_RECONCILE_RESERVE) <= 0) break;
      await reconcileLauncherReviewCourse(user, courseId);
    }
  });
  const refreshedDue = await launcherDueReviewStatement(user, ids, Date.now())
    .all<{ course: string; due: number | string }>()
    .catch((error) => {
      logError("launcher_readiness_due_refresh_error", {
        code:
          error && typeof error === "object" && "code" in error
            ? (error as { code?: unknown }).code
            : undefined,
        name: error instanceof Error ? error.name : typeof error,
      });
      return null;
    });
  return refreshedDue ? refreshedDue.results : null;
}

async function formatLauncherPractice(row: (AttemptRow & { course: string }) | null | undefined) {
  if (!row) return null;
  if (isMixedCourse(row.course)) {
    return {
      course: MIXED_COURSE_ID,
      courseTitle: MIXED_COURSE_TITLE,
      attempt: await summary(row, MIXED_COURSE_ID, EMPTY_MIXED_DATA),
      serverTime: Date.now(),
    };
  }
  const course = findCourse(row.course);
  return course ? { course: course.id, courseTitle: course.title, attempt: await summary(row, course.id, course.data), serverTime: Date.now() } : null;
}

export function formatLauncherReadiness(
  dueRows: { course: string; due: number | string }[],
  latestRows: { course: string; score: number | string; total: number | string }[],
): Record<string, CourseReadiness> {
  const readiness: Record<string, CourseReadiness> = {};
  for (const row of dueRows) {
    const due = Number(row.due) || 0;
    if (due > 0) readiness[row.course] = { due, latestPercent: null };
  }
  for (const row of latestRows) {
    const total = Number(row.total) || 0;
    if (total <= 0) continue;
    const latestPercent = scorePercent(Number(row.score) || 0, total);
    readiness[row.course] = { due: readiness[row.course]?.due ?? 0, latestPercent };
  }
  return readiness;
}

type LauncherStudyRow = {
  course: string;
  exam_date: string | null;
  minutes: number | string | null;
  due_cards: number | string | null;
};

function formatLauncherStudy(rows: LauncherStudyRow[]): Record<string, CourseStudySummary> {
  const study: Record<string, CourseStudySummary> = {};
  for (const row of rows) {
    const examDate = isValidExamDate(row.exam_date) ? row.exam_date.trim() : null;
    const rawMinutes = row.minutes !== null && row.minutes !== undefined ? Number(row.minutes) : NaN;
    const minutes = Number.isFinite(rawMinutes) && rawMinutes > 0 ? Math.round(rawMinutes) : null;
    const dueCards = Math.max(0, Number(row.due_cards) || 0);
    if (examDate !== null || minutes !== null || dueCards > 0) {
      study[row.course] = { examDate, minutes, dueCards };
    }
  }
  return study;
}

export async function launcherSummary(user: string) {
  const ids = activeCourses.map(({ id }) => id);
  if (!ids.length) {
    return {
      resume: null as Awaited<ReturnType<typeof formatLauncherPractice>>,
      recent: null as { id: string; course: string; title: string } | null,
      readiness: {} as Record<string, CourseReadiness>,
      study: {} as Record<string, CourseStudySummary>,
      readinessKnown: true,
    };
  }
  const attemptCourseIds = [...ids, MIXED_COURSE_ID];
  const now = Date.now();
  try {
    const [practiceRes, resultRes, dueRes, latestRes, pendingRes, studyRes] = await db().batch([
      latestLauncherPracticeStatement(user, attemptCourseIds, now),
      latestLauncherResultStatement(user, attemptCourseIds),
      launcherDueReviewStatement(user, ids, now),
      launcherLatestScoresStatement(user, ids),
      launcherPendingCoursesStatement(user, ids),
      launcherStudySummaryStatement(user, ids, now),
    ]);
    const practiceRow = practiceRes.results[0] as unknown as (AttemptRow & { course: string }) | undefined;
    const recent = (resultRes.results[0] as unknown as { id: string; course: string; title: string } | undefined) ?? null;
    let dueRows = dueRes.results as unknown as { course: string; due: number | string }[];
    const latestRows = latestRes.results as unknown as { course: string; score: number | string; total: number | string }[];
    const pendingCourseIds = (pendingRes.results as unknown as { course: string }[]).map(({ course }) => course);
    const studyRows = studyRes.results as unknown as LauncherStudyRow[];
    const refreshedDue = await reconcileLauncherPendingReadiness(user, ids, pendingCourseIds);
    if (refreshedDue) dueRows = refreshedDue;
    return {
      resume: await formatLauncherPractice(practiceRow),
      recent,
      readiness: formatLauncherReadiness(dueRows, latestRows),
      study: formatLauncherStudy(studyRows),
      readinessKnown: true,
    };
  } catch (error) {
    // Readiness statements should not blank resume/recent if they fail (or the
    // combined batch rolls back). Retry the core launcher panels without readiness.
    logError("launcher_summary_readiness_fallback", {
      code:
        error && typeof error === "object" && "code" in error
          ? (error as { code?: unknown }).code
          : undefined,
      name: error instanceof Error ? error.name : typeof error,
    });
    try {
      const [practiceRes, resultRes] = await db().batch([
        latestLauncherPracticeStatement(user, attemptCourseIds, now),
        latestLauncherResultStatement(user, attemptCourseIds),
      ]);
      const practiceRow = practiceRes.results[0] as unknown as (AttemptRow & { course: string }) | undefined;
      const recent = (resultRes.results[0] as unknown as { id: string; course: string; title: string } | undefined) ?? null;
      return {
        resume: await formatLauncherPractice(practiceRow),
        recent,
        readiness: {} as Record<string, CourseReadiness>,
        study: {} as Record<string, CourseStudySummary>,
        readinessKnown: false,
      };
    } catch {
      return {
        resume: null as Awaited<ReturnType<typeof formatLauncherPractice>>,
        recent: null as { id: string; course: string; title: string } | null,
        readiness: {} as Record<string, CourseReadiness>,
        study: {} as Record<string, CourseStudySummary>,
        readinessKnown: false,
      };
    }
  }
}

function expiredAttemptsStatement(scope: Scope, now = Date.now()) {
  return db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=?
    AND submitted_at IS NULL AND deadline IS NOT NULL AND deadline<=?`)
    .bind(scope.user, scope.course, now - FINAL_SYNC_MS);
}

function submittedAttemptsStatement(scope: Scope) {
  return db().prepare(`
    SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
    ORDER BY submitted_at DESC, id DESC LIMIT 200
  `).bind(scope.user, scope.course);
}

function correctedReviewCandidatesStatement(scope: Scope) {
  return db().prepare(`SELECT r.* FROM finals_review_state r WHERE r.user_id=? AND r.course=?
    AND EXISTS (SELECT 1 FROM finals_question_corrections c
      WHERE c.course=r.course AND c.question_id=r.question_id AND c.subject IN ('',r.user_id))`)
    .bind(scope.user, scope.course);
}

async function finalizeExpiredRows(scope: Scope, rows: AttemptRow[], ctx?: QuestionContext) {
  let pending = rows.filter((row) =>
    row.submitted_at === null && row.deadline !== null && row.deadline + FINAL_SYNC_MS <= Date.now(),
  );
  if (!pending.length) return;

  const missingCustomIds = new Set<string>();
  let needsBank = false;
  for (const row of pending) {
    if (parse(row).snapshot) continue;
    if (row.custom_exam_id) {
      if (!ctx?.customExams?.has(row.custom_exam_id)) missingCustomIds.add(row.custom_exam_id);
    } else {
      needsBank = true;
    }
  }
  const [corrections, fetchedCustomExams, hydratedData] = await Promise.all([
    ctx?.corrections ? Promise.resolve(ctx.corrections) : loadQuestionCorrections(scope),
    missingCustomIds.size ? readySets(scope, [...missingCustomIds]) : Promise.resolve(new Map<string, Question[]>()),
    needsBank
      ? (ctx?.hydratedData ? Promise.resolve(ctx.hydratedData) : hydrateCourseData(scope.course, scope.data))
      : Promise.resolve(ctx?.hydratedData),
  ]);
  const customExams = fetchedCustomExams.size
    ? new Map([...(ctx?.customExams ?? []), ...fetchedCustomExams])
    : ctx?.customExams;
  const sharedCtx: QuestionContext = {
    corrections,
    hydratedData,
    customExams,
  };

  while (pending.length) {
    const now = Date.now();
    const groups = await Promise.all(
      pending.map(async (row) => ({
        row,
        statements: await buildFinalizationStatements(scope, row, sharedCtx, now),
      })),
    );
    const conflicted: AttemptRow[] = [];
    let batchStatements: import("@/db").Statement[] = [];
    let batchEntries: Array<{ row: AttemptRow; updateIndex: number }> = [];

    const flush = async () => {
      if (!batchStatements.length) return;
      const results = await db().batch<AttemptRow>(batchStatements);
      for (const { row, updateIndex } of batchEntries) {
        if (!results[updateIndex]?.results.length) conflicted.push(row);
      }
      batchStatements = [];
      batchEntries = [];
    };

    for (const { row, statements } of groups) {
      if (batchStatements.length > 0 && batchStatements.length + statements.length > 500) {
        await flush();
      }
      batchEntries.push({ row, updateIndex: batchStatements.length });
      batchStatements.push(...statements);
    }
    await flush();

    if (!conflicted.length) break;
    const refetched = await fetchAttemptsByIds(scope, conflicted.map(({ id }) => id));
    const nextPending: AttemptRow[] = [];
    const retryNow = Date.now();
    for (const prev of conflicted) {
      const next = refetched.get(prev.id);
      if (!next) continue;
      if (
        next.revision !== prev.revision &&
        next.submitted_at === null &&
        next.deadline !== null &&
        next.deadline + FINAL_SYNC_MS <= retryNow
      ) {
        nextPending.push(next);
      }
    }
    pending = nextPending;
  }
}

type AttemptLike = Pick<AttemptRow, "id" | "version" | "custom_exam_id" | "state">;
type HydratedAttempt = { questions: Question[]; questionsById: ReadonlyMap<string, Question>; state: AttemptState };

class ReviewLoader {
  readonly corrections: Corrections;
  readonly customExams = new Map<string, Question[]>();
  private readonly loadedCustomExamIds = new Set<string>();
  readonly attempts = new Map<string, HydratedAttempt>();
  readonly rawAttempts = new Map<string, AttemptLike>();
  hydratedData?: CourseData;
  private courseDataPromise?: Promise<CourseData>;

  constructor(
    private readonly scope: Scope,
    corrections: Corrections,
    courseDataPromise?: Promise<CourseData>,
  ) {
    this.corrections = corrections;
    this.courseDataPromise = courseDataPromise;
  }

  registerRawAttempts(rows: AttemptLike[]) {
    for (const row of rows) {
      if (!this.rawAttempts.has(row.id)) this.rawAttempts.set(row.id, row);
    }
  }

  async ensureCourseData(): Promise<CourseData> {
    if (this.hydratedData) return this.hydratedData;
    this.courseDataPromise ??= hydrateCourseData(this.scope.course, this.scope.data);
    this.hydratedData = await this.courseDataPromise;
    return this.hydratedData;
  }

  async loadCustomExams(ids: string[]) {
    const missing = [...new Set(ids)].filter((id) => !this.loadedCustomExamIds.has(id));
    if (!missing.length) return;
    const loaded = await readySets(this.scope, missing);
    for (const id of missing) {
      this.loadedCustomExamIds.add(id);
      const questions = loaded.get(id);
      if (questions) this.customExams.set(id, questions);
    }
  }

  async hydrateAttempts(rows: AttemptLike[], options: { strictCustom?: boolean } = {}) {
    const pending = rows.filter((row) => !this.attempts.has(row.id));
    if (!pending.length) return;
    const parsed = pending.map((row) => ({ row, state: JSON.parse(row.state) as AttemptState }));
    const customIds: string[] = [];
    let needsBank = false;
    for (const { row, state } of parsed) {
      if (state.snapshot) continue;
      if (row.custom_exam_id) customIds.push(row.custom_exam_id);
      else needsBank = true;
    }
    const [, courseData] = await Promise.all([
      this.loadCustomExams(customIds),
      needsBank ? this.ensureCourseData() : Promise.resolve(this.hydratedData),
    ]);
    for (const { row, state } of parsed) {
      let original: Question[];
      if (state.snapshot) {
        original = state.snapshot;
      } else if (row.custom_exam_id) {
        const saved = this.customExams.get(row.custom_exam_id);
        if (!saved && options.strictCustom) throw new FinalsError("Exam questions are unavailable.", 404);
        original = saved ?? [];
      } else {
        original = courseData
          ? resolveQuestions(courseData, state.questionIds)
          : await loadResolveQuestions(this.scope.course, this.scope.data, state.questionIds, row.version);
      }
      const { questions } = await applyQuestionCorrections(this.scope, original, this.corrections);
      const questionsById = new Map<string, Question>();
      for (const question of questions) {
        if (!questionsById.has(question.id)) questionsById.set(question.id, question);
      }
      this.attempts.set(row.id, { questions, questionsById, state });
    }
  }

  async reviewDetails(entries: ReviewStateRow[]) {
    const ids = [...new Set(entries.map(({ attempt_id }) => attempt_id))];
    if (!ids.length) return [];
    const fromRaw: AttemptLike[] = [];
    const missingIds: string[] = [];
    for (const id of ids) {
      if (this.attempts.has(id)) continue;
      const raw = this.rawAttempts.get(id);
      if (raw) fromRaw.push(raw);
      else missingIds.push(id);
    }
    if (missingIds.length) {
      const statements = [];
      for (let offset = 0; offset < missingIds.length; offset += 50) {
        const chunk = missingIds.slice(offset, offset + 50);
        statements.push(
          db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
            AND id IN (${chunk.map(() => "?").join(",")})`).bind(this.scope.user, this.scope.course, ...chunk),
        );
      }
      const fetched: AttemptRow[] = [];
      for (let offset = 0; offset < statements.length; offset += 500) {
        const batches = await db().batch<AttemptRow>(statements.slice(offset, offset + 500));
        for (const { results } of batches) fetched.push(...results);
      }
      fromRaw.push(...fetched);
    }
    if (fromRaw.length) await this.hydrateAttempts(fromRaw);
    return entries.flatMap((entry) => {
      const attempt = this.attempts.get(entry.attempt_id);
      const question = attempt?.questionsById.get(entry.question_id);
      return question && attempt ? [{ entry, question, response: attempt.state.answers[question.id], missed: !gradeAnswer(question, attempt.state.answers[question.id]) }] : [];
    });
  }
}

async function loadReviewContext(
  scope: Scope,
  options: { prehydrateBank?: boolean; existingAttemptId?: string; includeSubmittedAttempts?: boolean } = {},
) {
  const includeSubmittedAttempts = options.includeSubmittedAttempts ?? false;
  const courseDataPromise = options.prehydrateBank
    ? hydrateCourseData(scope.course, scope.data)
    : undefined;
  const statements = [expiredAttemptsStatement(scope)];
  let submittedIndex = -1;
  if (includeSubmittedAttempts) {
    submittedIndex = statements.length;
    statements.push(submittedAttemptsStatement(scope));
  }
  const correctionsIndex = statements.length;
  statements.push(questionCorrectionsStatement(scope));
  const pendingIndex = statements.length;
  statements.push(pendingReviewAttemptsStatement(scope));
  const legacyIndex = statements.length;
  statements.push(legacyReviewAttemptsStatement(scope));
  const correctedIndex = statements.length;
  statements.push(correctedReviewCandidatesStatement(scope));
  let existingIndex = -1;
  if (options.existingAttemptId) {
    existingIndex = statements.length;
    statements.push(findAttemptStatement(scope, options.existingAttemptId));
  }
  const [initialResults] = await Promise.all([
    db().batch(statements),
    courseDataPromise ?? Promise.resolve(undefined),
  ]);
  const expiredRows = initialResults[0].results as unknown as AttemptRow[];
  let submittedRows = submittedIndex >= 0
    ? (initialResults[submittedIndex].results as unknown as AttemptRow[])
    : [];
  const corrections = correctionsMap(initialResults[correctionsIndex].results as unknown as ActiveCorrection[]);
  let pending = initialResults[pendingIndex].results as unknown as PendingAttempt[];
  let legacy = initialResults[legacyIndex].results as unknown as PendingAttempt[];
  let correctedCandidates = initialResults[correctedIndex].results as unknown as ReviewStateRow[];
  const existing = existingIndex >= 0
    ? ((initialResults[existingIndex]?.results[0] as unknown as AttemptRow | undefined) ?? null)
    : null;

  const loader = new ReviewLoader(scope, corrections, courseDataPromise);
  if (courseDataPromise) loader.hydratedData = await courseDataPromise;

  if (existing) {
    return { loader, existing, submittedRows, pending, legacy, correctedCandidates };
  }

  if (expiredRows.length) {
    await finalizeExpiredRows(scope, expiredRows, {
      corrections: loader.corrections,
      hydratedData: loader.hydratedData,
      customExams: loader.customExams,
    });
    const refreshStatements = [];
    let refreshSubmittedIndex = -1;
    if (includeSubmittedAttempts) {
      refreshSubmittedIndex = refreshStatements.length;
      refreshStatements.push(submittedAttemptsStatement(scope));
    }
    const refreshPendingIndex = refreshStatements.length;
    refreshStatements.push(pendingReviewAttemptsStatement(scope));
    const refreshLegacyIndex = refreshStatements.length;
    refreshStatements.push(legacyReviewAttemptsStatement(scope));
    const refreshCorrectedIndex = refreshStatements.length;
    refreshStatements.push(correctedReviewCandidatesStatement(scope));

    const refreshResults = await db().batch(refreshStatements);
    submittedRows = refreshSubmittedIndex >= 0
      ? (refreshResults[refreshSubmittedIndex].results as unknown as AttemptRow[])
      : [];
    pending = refreshResults[refreshPendingIndex].results as unknown as PendingAttempt[];
    legacy = refreshResults[refreshLegacyIndex].results as unknown as PendingAttempt[];
    correctedCandidates = refreshResults[refreshCorrectedIndex].results as unknown as ReviewStateRow[];
  }

  if (submittedRows.length) loader.registerRawAttempts(submittedRows);
  return { loader, existing: null, submittedRows, pending, legacy, correctedCandidates };
}

function summarizeSubmittedRecords(rows: AttemptRow[], loader: ReviewLoader) {
  const byQuestion = new Map<string, { question: Question; state: AttemptState; attemptId: string }>();
  const submittedAttempts: ObjectiveCoverageAttempt[] = [];
  for (const row of rows) {
    const attempt = loader.attempts.get(row.id);
    if (!attempt) continue;
    const { questions, state } = attempt;
    submittedAttempts.push({
      id: row.id,
      submittedAt: row.submitted_at === null ? null : Number(row.submitted_at),
      questions,
      answers: state.answers,
    });
    for (const question of questions) {
      if (!byQuestion.has(question.id)) byQuestion.set(question.id, { question, state, attemptId: row.id });
    }
  }
  return {
    records: [...byQuestion.values()],
    submittedAttempts,
    hasSubmissions: rows.length > 0,
  };
}

async function reviewRecords(scope: Scope, courseDataPromise?: Promise<CourseData>) {
  const [initialResults] = await Promise.all([
    db().batch([
      expiredAttemptsStatement(scope),
      submittedAttemptsStatement(scope),
      questionCorrectionsStatement(scope),
    ]),
    courseDataPromise ?? Promise.resolve(undefined),
  ]);
  const expiredRows = initialResults[0].results as unknown as AttemptRow[];
  let submittedRows = initialResults[1].results as unknown as AttemptRow[];
  const corrections = correctionsMap(initialResults[2].results as unknown as ActiveCorrection[]);
  const loader = new ReviewLoader(scope, corrections, courseDataPromise);
  if (courseDataPromise) loader.hydratedData = await courseDataPromise;
  if (expiredRows.length) {
    await finalizeExpiredRows(scope, expiredRows, {
      corrections: loader.corrections,
      hydratedData: loader.hydratedData,
      customExams: loader.customExams,
    });
    submittedRows = (await submittedAttemptsStatement(scope).all<AttemptRow>()).results;
  }
  await loader.hydrateAttempts(submittedRows);
  return summarizeSubmittedRecords(submittedRows, loader);
}

function isUnresolvedQuestionError(error: unknown) {
  return error instanceof FinalsError
    || (error instanceof Error && error.message === "A saved question is unavailable.");
}

type ReviewHistoryImport = {
  more: boolean;
  deferred: boolean;
  deferredReason?: "budget" | "conflict";
  importingHistory: boolean;
};

async function importReviewHistory(
  scope: Scope,
  loader: ReviewLoader,
  preloaded: { pending: PendingAttempt[]; legacy: PendingAttempt[] },
): Promise<ReviewHistoryImport> {
  if (!preloaded.pending.length && !preloaded.legacy.length) {
    return { more: false, deferred: false, importingHistory: false };
  }
  const toSync = [...preloaded.pending, ...preloaded.legacy]
    .sort((a, b) => Number(a.submitted_at) - Number(b.submitted_at)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, 17);
  try {
    await loader.hydrateAttempts(toSync, { strictCustom: true });
  } catch (error) {
    if (!isUnresolvedQuestionError(error)) throw error;
  }
  const retryLoaders = new Map<number, Promise<ReviewLoader>>();
  const activeLoader = (generation: number) => {
    if (generation === 0) return Promise.resolve(loader);
    let pending = retryLoaders.get(generation);
    if (!pending) {
      pending = (async () => {
        const corrections = await loadQuestionCorrections(scope);
        return new ReviewLoader(scope, corrections);
      })();
      retryLoaders.set(generation, pending);
    }
    return pending;
  };
  const outcome = await syncReviewHistory(scope, async (row, generation) => {
    const active = await activeLoader(generation);
    const loaded = active.attempts.get(row.id);
    if (loaded) return loaded.questions;
    try {
      await active.hydrateAttempts([row], { strictCustom: true });
    } catch (error) {
      if (isUnresolvedQuestionError(error)) return [];
      throw error;
    }
    return active.attempts.get(row.id)?.questions ?? [];
  }, preloaded);
  return {
    more: outcome.more,
    deferred: outcome.deferred,
    deferredReason: outcome.deferredReason,
    // Stop automatic polling when a budget-deferred sync made no progress; conflict
    // retries and syncs that wrote rows can continue on the next poll.
    importingHistory:
      outcome.more &&
      (!outcome.deferred ||
        outcome.progress ||
        outcome.deferredReason === "conflict"),
  };
}

async function refreshCorrectedReviewEntries(
  scope: Scope,
  loader: ReviewLoader,
  candidates: ReviewStateRow[],
) {
  if (!candidates.length) return;
  const changed = (await loader.reviewDetails(candidates)).filter(({ entry, missed }) => Number(missed) !== entry.missed);
  const now = Date.now();
  for (let offset = 0; offset < changed.length; offset += 25) {
    if (remainingSubrequests(syncResponseReserve) < 1) break;
    await db().batch(changed.slice(offset, offset + 25).map(({ entry, missed }) => db().prepare(`
      UPDATE finals_review_state SET missed=?,
        due_at=CASE WHEN ?=1 THEN CASE WHEN due_at IS NULL OR due_at>? THEN ? ELSE due_at END
          WHEN flagged=0 AND streak=0 THEN NULL ELSE due_at END,
        streak=CASE WHEN ?=1 THEN 0 ELSE streak END,
        due_from_flag=CASE WHEN ?=1 THEN 0 WHEN flagged=1 AND streak=0 THEN 1 ELSE due_from_flag END
      WHERE user_id=? AND course=? AND question_id=? AND attempt_id=? AND missed=?`)
      .bind(Number(missed), Number(missed), now, now, Number(missed), Number(missed),
        scope.user, scope.course, entry.question_id, entry.attempt_id, entry.missed)));
  }
}

type ReviewRecord = { question: Question; state: AttemptState; attemptId: string };
type CachedReview = (record: ReviewRecord) => ReturnType<typeof reviewQuestion>;

function reviewCache(): CachedReview {
  const cache = new Map<string, ReturnType<typeof reviewQuestion>>();
  return (record) => {
    const key = `${record.attemptId}:${record.question.id}`;
    let reviewed = cache.get(key);
    if (!reviewed) {
      reviewed = reviewQuestion(record.question, record.state);
      cache.set(key, reviewed);
    }
    return reviewed;
  };
}

function buildObjectivePerformance(scope: Scope, records: ReviewRecord[], cachedReview: CachedReview = reviewCache()) {
  return objectiveScores(scope.data.objectives, records.map(cachedReview));
}

function buildCoverage(scope: Scope, submittedAttempts: ObjectiveCoverageAttempt[], pool: Question[]) {
  const available = new Set(pool.flatMap(({ objectiveIds }) => objectiveIds));
  return computeObjectiveCoverage(scope.data.objectives, submittedAttempts).map((objective) => ({
    ...objective,
    drillAvailable: available.has(objective.id),
  }));
}

export async function objectiveCoverage(scope: Scope) {
  const courseDataPromise = hydrateCourseData(scope.course, scope.data);
  const [{ records, submittedAttempts, hasSubmissions }, hydratedData] = await Promise.all([
    reviewRecords(scope, courseDataPromise),
    courseDataPromise,
  ]);
  const pool = drillPool(hydratedData);
  const cachedReview = reviewCache();
  return {
    objectives: buildObjectivePerformance(scope, records, cachedReview),
    coverage: buildCoverage(scope, submittedAttempts, pool),
    hasSubmissions,
  };
}

export async function setPersistentReviewFlag(scope: Scope, input: { attemptId: string; qid: string; flagged: boolean }) {
  const row = await required(scope, input.attemptId);
  const state = parse(row);
  if (row.submitted_at === null || !state.questionIds.includes(input.qid)) {
    throw new FinalsError("Open a submitted question to update its review flag.", 404);
  }
  let targetCourse = scope.course;
  let targetQuestionId = input.qid;
  if (isMixedCourse(scope.course)) {
    const question = state.snapshot?.find(({ id }) => id === input.qid);
    if (!question?.sourceCourse || isMixedCourse(question.sourceCourse)) {
      throw new FinalsError("That question cannot be flagged for review.", 404);
    }
    targetCourse = question.sourceCourse;
    targetQuestionId = reviewQuestionIdFor(question);
  }
  await setReviewFlag({ user: scope.user, course: targetCourse }, { attemptId: input.attemptId, questionId: targetQuestionId, flagged: input.flagged });
  const updated = await db().prepare(`
    SELECT due_at FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?
  `).bind(scope.user, targetCourse, targetQuestionId).first<{ due_at: number | null }>();
  return { flagged: input.flagged, dueAt: updated?.due_at ?? null };
}

export async function reviewQueue(scope: Scope) {
  const { loader, submittedRows, pending, legacy, correctedCandidates } = await loadReviewContext(scope, {
    prehydrateBank: true,
    includeSubmittedAttempts: true,
  });
  await loader.hydrateAttempts(submittedRows);
  const { records, submittedAttempts, hasSubmissions } = summarizeSubmittedRecords(submittedRows, loader);
  const history = await importReviewHistory(scope, loader, { pending, legacy });
  const importingHistory = history.importingHistory;
  await refreshCorrectedReviewEntries(scope, loader, correctedCandidates);
  const now = Date.now();
  const [, reviewRows] = await db().batch([
    reconcileStaleReviewStateStatement(scope),
    listReviewStateStatement(scope, now),
  ]);
  const all = reviewRows.results as unknown as ReviewStateRow[];
  const dueCount = all.filter((entry) => entry.due_at !== null && entry.due_at <= now).length;
  const details = await loader.reviewDetails(all);
  const items: ReviewItem[] = details.flatMap(({ entry, question, missed, response }) => {
    const flagged = Boolean(entry.flagged);
    const unsure = Boolean(entry.unsure);
    const isDue = entry.due_at !== null && entry.due_at <= now;
    return missed || flagged || unsure || isDue ? [{ id: question.id, stem: question.stem, objectiveIds: question.objectiveIds,
      missed, flagged, unsure, attemptId: entry.attempt_id, dueAt:entry.due_at??undefined,
      response:typeof response==="string"?response:response?Object.values(response).join(", "):"Unanswered",
      rationale:question.rationale,sourceLabel:question.sources[0]?.label,sourceHref:question.sources[0]?reviewSourceLink(scope.course,question.sources[0]):undefined }] : [];
  });
  const cachedReview = reviewCache();
  const objectivePerformance = buildObjectivePerformance(scope, records, cachedReview);
  const pool = drillPool(await loader.ensureCourseData());
  const coverage = buildCoverage(scope, submittedAttempts, pool);
  const submittedAttemptIds = submittedRows.map((row) => row.id);
  return { items, objectives: objectivePerformance, coverage, hasSubmissions, importingHistory, dueCount, submittedAttemptIds };
}

async function drillProgress(
  scope: Scope,
  courseDataPromise?: Promise<CourseData>,
): Promise<Map<string, DrillQuestionProgress>> {
  const [{ records }, reviewStateRows] = await Promise.all([
    reviewRecords(scope, courseDataPromise),
    listAllReviewStateStatement(scope).all<DrillReviewStateRow>(),
  ]);
  const map = new Map<string, DrillQuestionProgress>();
  for (const { question, state } of records) {
    const answered = state.answers[question.id] !== undefined;
    const missed = !gradeAnswer(question, state.answers[question.id]);
    const flagged = state.flags.includes(question.id);
    map.set(question.id, { answered, missed, flagged });
  }
  for (const row of reviewStateRows.results) {
    const existing = map.get(row.question_id);
    const flagged = row.explicit_flag
      ? Boolean(row.flagged)
      : Boolean(existing?.flagged || row.flagged);
    const missed = existing ? existing.missed : Boolean(row.missed);
    const answered = existing ? existing.answered : row.last_submission_at !== null;
    map.set(row.question_id, { answered, missed, flagged });
  }
  return map;
}

export async function drillPoolSummary(scope: Scope): Promise<{ items: DrillPoolItem[] }> {
  const courseDataPromise = hydrateCourseData(scope.course, scope.data);
  const [hydrated, progress] = await Promise.all([
    courseDataPromise,
    drillProgress(scope, courseDataPromise),
  ]);
  return { items: drillPoolItems(hydrated, progress) };
}

function resolveSelectedActiveCourses(courseIds: readonly string[]) {
  const uniqueIds = [...new Set(courseIds.map((id) => id.trim()).filter(Boolean))];
  const activeSet = new Set(activeCourses.map(({ id }) => id));
  const resolved = uniqueIds.map((id) => {
    if (!activeSet.has(id)) throw new FinalsError("One or more selected courses are unavailable.", 400);
    const catalog = findCourse(id);
    if (!catalog || isInactiveCourseStub(catalog.data)) {
      throw new FinalsError("One or more selected courses are unavailable.", 400);
    }
    return catalog;
  });
  return resolved;
}

export async function mixedDrillPoolSummary(
  user: string,
  courseIds: readonly string[],
): Promise<MixedDrillPoolResponse> {
  const selected = resolveSelectedActiveCourses(courseIds);
  if (!selected.length) {
    return { courses: [], totals: { all: 0, unused: 0, incorrect: 0, flagged: 0 } };
  }
  const courses: MixedCoursePoolSummary[] = await runWithCatalogRequestScope(() =>
    Promise.all(
      selected.map(async (catalog) => {
        const courseScope: Scope = { user, course: catalog.id, data: catalog.data, customOnly: catalog.customOnly };
        if (catalog.customOnly && !hasCourseExams(catalog.data) && !(catalog.data.drills?.length)) {
          return {
            course: catalog.id,
            counts: { all: 0, unused: 0, incorrect: 0, flagged: 0 },
            customOnly: true,
          };
        }
        const courseDataPromise = hydrateCourseData(catalog.id, catalog.data);
        const [hydrated, progress] = await Promise.all([
          courseDataPromise,
          drillProgress(courseScope, courseDataPromise),
        ]);
        const entries = deduplicateCoursePoolQuestions(drillPool(hydrated), progress);
        return {
          course: catalog.id,
          counts: countPoolEntries(entries),
          ...(catalog.customOnly ? { customOnly: true } : {}),
        };
      }),
    ),
  );
  return {
    courses,
    totals: sumPoolCounts(courses.map((entry) => entry.counts)),
  };
}

export type StartMixed = {
  id: string;
  courses?: string[];
  pool?: DrillPool;
  count?: number;
  mode: "exam" | "study";
  minutes?: number;
  sourceAttemptId?: string;
};

export async function startMixedAttempt(user: string, input: StartMixed) {
  const scope = mixedScope(user);
  const existing = await find(scope, input.id);
  if (existing) return viewAttemptWithExpiry(scope, existing, {});

  let questions: Question[];
  let title: string;
  let mode: "exam" | "study" = input.mode;
  let minutes: number | undefined = input.minutes;

  if (input.sourceAttemptId) {
    const source = await required(scope, input.sourceAttemptId);
    if (source.submitted_at === null) {
      throw new FinalsError("Submit the original attempt before retrying its missed questions.", 409);
    }
    const sourceState = parse(source);
    questions = (sourceState.snapshot ?? [])
      .filter((question) => !gradeAnswer(question, sourceState.answers[question.id]))
      .map((question, index) => ({ ...question, number: index + 1 }));
    title = "Retry missed questions";
    mode = "study";
    minutes = undefined;
  } else {
    const selected = resolveSelectedActiveCourses(input.courses ?? []);
    if (selected.length < MIXED_MIN_COURSES) {
      throw new FinalsError("Select at least two active courses to start mixed practice.", 400);
    }
    const pool: DrillPool = input.pool ?? "all";
    const count = Math.max(MIXED_MIN_COUNT, Math.min(MIXED_MAX_COUNT, input.count ?? 20));
    const buckets: CourseQuestionBucket[] = await runWithCatalogRequestScope(() =>
      Promise.all(
        selected.map(async (catalog) => {
          const courseScope: Scope = { user, course: catalog.id, data: catalog.data, customOnly: catalog.customOnly };
          if (catalog.customOnly && !hasCourseExams(catalog.data) && !(catalog.data.drills?.length)) {
            return { course: catalog.id, entries: [] };
          }
          const courseDataPromise = hydrateCourseData(catalog.id, catalog.data);
          const [hydrated, progress, corrections] = await Promise.all([
            courseDataPromise,
            drillProgress(courseScope, courseDataPromise),
            loadQuestionCorrections(courseScope),
          ]);
          const { questions: correctedPool } = await applyQuestionCorrections(
            courseScope,
            drillPool(hydrated),
            corrections,
          );
          return {
            course: catalog.id,
            entries: deduplicateCoursePoolQuestions(correctedPool, progress),
          };
        }),
      ),
    );
    questions = selectBalancedMixedQuestions(buckets, { pool, count });
    title = mixedAttemptTitle(pool, selected.length, mode);
    if (mode === "study") minutes = undefined;
  }

  if (!questions.length) {
    throw new FinalsError("There are no matching questions for this selection.", 404);
  }

  const state: AttemptState = {
    questionIds: questions.map(({ id }) => id),
    answers: {},
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: Object.fromEntries(questions.map(({ id, fields }) => [id, fields?.map((field) => field.id) ?? []])),
    snapshot: questions,
  };
  const now = Date.now();
  const [, created] = await db().batch([
    db().prepare(`
      INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,deadline,state,custom_exam_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
    `).bind(
      input.id,
      scope.user,
      MIXED_COURSE_ID,
      null,
      title,
      mode,
      now,
      now,
      minutes ? now + minutes * 60_000 : null,
      JSON.stringify(state),
      null,
    ),
    findAttemptStatement(scope, input.id),
  ]);
  const row = (created.results[0] as unknown as AttemptRow | undefined) ?? null;
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  return viewAttemptWithExpiry(scope, row, {});
}

const DRILL_POOL_LABELS: Record<DrillPool, string> = {
  all: "Quick drill",
  unused: "Unused drill",
  incorrect: "Incorrect drill",
  flagged: "Flagged drill",
};

function drillAttemptTitle(
  data: CourseData,
  focus: string,
  pool: DrillPool,
  topics?: string[],
): string {
  if (topics?.length) {
    const scopeLabel =
      topics.length === 1
        ? (data.objectives.find((objective) => objective.id === topics[0])?.title ?? topics[0])
        : `${topics.length} topics`;
    return pool === "all" ? `${scopeLabel} drill` : `${DRILL_POOL_LABELS[pool]} · ${scopeLabel}`;
  }
  if (focus !== "mixed") {
    const scopeLabel = data.objectives.find((objective) => objective.id === focus)?.title ?? focus;
    return pool === "all" ? `${scopeLabel} drill` : `${DRILL_POOL_LABELS[pool]} · ${scopeLabel}`;
  }
  return pool === "all" ? "Mixed practice" : DRILL_POOL_LABELS[pool];
}

export async function startAttempt(scope: Scope, input: Start) {
  const hasDrillFilters = Boolean(input.pool !== undefined || input.topics?.length || input.count !== undefined);
  const isRetry = Boolean(input.sourceAttemptId);
  if (isRetry && (input.version || input.customExamId || input.focus || input.reviewFilter || hasDrillFilters)) {
    throw new FinalsError("Choose one practice activity.");
  }
  const calculationCapabilities = input.calculationFocus
    ? calculationDrillCapabilities(scope.course, scope.data.objectives)
    : null;
  if (input.calculationFocus && (!calculationCapabilities?.supported || isRetry || input.version ||
    input.customExamId || input.focus || input.reviewFilter || hasDrillFilters)) {
    throw new FinalsError(
      calculationCapabilities?.supported
        ? "Choose a calculation drill by itself."
        : "Calculation drills are not available for this course.",
    );
  }
  if (input.reviewFilter && input.focus !== "review") throw new FinalsError("Choose a review drill to use a review filter.");
  const isDue = input.focus === "due" && !input.version && !input.customExamId;
  const isReview = input.focus === "review" && !input.version && !input.customExamId;
  if (hasDrillFilters && (input.version || input.customExamId || isDue || isReview)) {
    throw new FinalsError("Drill filters can only be used with quick drills.");
  }
  if (scope.customOnly && !input.customExamId && !isReview && !isRetry && !hasCourseExams(scope.data)) {
    throw new FinalsError("Start a saved custom exam or a review drill for this course.");
  }
  const { version, focus = "mixed", customExamId } = input;
  let { mode, minutes } = input;
  let questions: Question[];
  let title: string;
  let questionCtx: QuestionContext | undefined;
  if (isReview || isDue) {
    const { loader, existing, pending, legacy, correctedCandidates } = await loadReviewContext(scope, {
      prehydrateBank: isReview,
      existingAttemptId: input.id,
      includeSubmittedAttempts: false,
    });
    if (existing) {
      return view(existing, scope, {
        corrections: loader.corrections,
        hydratedData: loader.hydratedData,
        customExams: loader.customExams,
      });
    }
    const history = await importReviewHistory(scope, loader, { pending, legacy });
    if (history.more) {
      throw new FinalsError(
        history.deferredReason === "conflict"
          ? "Review history is still being prepared. Refresh the review queue and try again."
          : "Earlier practice is still being imported into the review queue. Refresh the review queue and try again once it finishes.",
        503,
      );
    }
    await refreshCorrectedReviewEntries(scope, loader, correctedCandidates);
    const now = Date.now();
    const dueLimit = clampReviewBatchSize(input.batchSize);
    const reviewLimit = input.batchSize !== undefined ? clampReviewBatchSize(input.batchSize) : 15;
    const filter = input.reviewFilter ?? "all";
    const [, reviewRows] = await db().batch([
      reconcileStaleReviewStateStatement(scope),
      isDue ? listDueReviewStatement(scope, now, dueLimit) : listReviewStateStatement(scope, now, filter, reviewLimit),
    ]);
    const selected = reviewRows.results as unknown as ReviewStateRow[];
    questions = (await loader.reviewDetails(selected)).map(({ question }, index) => ({ ...question, number: index + 1 }));
    title = isDue ? dueDrillTitle : "Review drill";
    mode = "study";
    minutes = undefined;
    questionCtx = {
      corrections: loader.corrections,
      hydratedData: loader.hydratedData,
      customExams: loader.customExams,
    };
  } else {
    const existing = await find(scope, input.id);
    if (existing) return view(existing, scope);
    if (input.sourceAttemptId) {
      const source = await required(scope, input.sourceAttemptId);
      if (source.submitted_at === null) throw new FinalsError("Submit the original attempt before retrying its missed questions.", 409);
      const state = parse(source);
      questions = (await questionsFor(scope, source, state)).questions
        .filter((question) => !gradeAnswer(question, state.answers[question.id]))
        .map((question, index) => ({ ...question, number: index + 1 }));
      title = "Retry missed questions";
      mode = "study";
      minutes = undefined;
    } else if (input.calculationFocus && calculationCapabilities) {
      const titles = [...new Set([calculationCapabilities.title, ...calculationCapabilities.legacyTitles])];
      const recent = await db().prepare(`SELECT state FROM finals_attempts WHERE user_id=? AND course=?
        AND title IN (${titles.map(() => "?").join(",")})
        AND version IS NULL AND custom_exam_id IS NULL ORDER BY updated_at DESC, id DESC LIMIT 12`)
        .bind(scope.user, scope.course, ...titles).all<Pick<AttemptRow, "state">>();
      const previous = recent.results.flatMap((row) => (JSON.parse(row.state) as AttemptState).snapshot ?? []);
      questions = calculationDrill(scope.course, scope.data, input.calculationFocus, previous);
      if (questions.length !== 3) throw new FinalsError("Could not create a calculation drill for this topic. Try another topic.", 422);
      title = calculationCapabilities.title;
      mode = "study";
      minutes = undefined;
    } else if (customExamId) {
      if (version || input.focus) throw new FinalsError("Choose one practice exam.");
      const saved = await readySet(scope, customExamId);
      ({ questions, title } = saved);
      ({ mode, minutes } = saved.settings);
    } else if (version) {
      questions = (await loadCourseExam(scope.course, version, scope.data)) ?? [];
      title = versionTitle(version);
    } else {
      const pool: DrillPool = input.pool ?? "all";
      const drillCount = Math.max(1, Math.min(40, input.count ?? 10));
      const topics = input.topics?.length ? [...new Set(input.topics)] : undefined;
      if (topics) {
        const activeObjectives = finalObjectives(scope.data);
        const validIds = new Set(activeObjectives.map((objective) => objective.id));
        const validTopics = new Set(activeObjectives.map((objective) => objective.topic));
        if (topics.some((entry) => !validIds.has(entry) && !validTopics.has(entry))) {
          throw new FinalsError("One or more selected topics are unavailable for this course.", 400);
        }
      }
      const courseDataPromise = hydrateCourseData(scope.course, scope.data);
      const progress = await drillProgress(scope, courseDataPromise);
      const hydrated = await courseDataPromise;
      questionCtx = { hydratedData: hydrated };
      questions = await loadDrillQuestions(scope.course, hydrated, focus, drillCount, progress, {
        pool,
        topics,
      });
      title = drillAttemptTitle(scope.data, focus, pool, topics);
    }
  }
  if (!questions.length) throw new FinalsError("There are no questions for this selection.", 404);
  const needsDrillSnapshotCheck = !version && !customExamId && !isRetry && !isDue && !input.calculationFocus;
  const addedDrillIds = needsDrillSnapshotCheck
    ? await loadDrillQuestionIds(scope.course, questionCtx?.hydratedData ?? scope.data)
    : undefined;
  const snapshot = isRetry || isDue || Boolean(input.calculationFocus) || Boolean(addedDrillIds && questions.some(({ id }) => addedDrillIds.has(id))) ||
    (isReview && (scope.customOnly || questions.some(({ id }) => id.startsWith("custom-"))));
  const state: AttemptState = { questionIds: questions.map(({ id }) => id), answers: {}, flags: [], checked: [], cursor: 0,
    requiredFields: Object.fromEntries(questions.map(({ id, fields }) => [id, fields?.map((field) => field.id) ?? []])),
    ...(snapshot ? { snapshot: questions } : {}),
  };
  const now = Date.now();
  const [, created] = await db().batch([
    db().prepare(`
      INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,deadline,state,custom_exam_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
    `).bind(input.id, scope.user, scope.course, version ?? null, title, mode, now, now,
      minutes ? now + minutes * 60_000 : null, JSON.stringify(state), customExamId ?? null),
    findAttemptStatement(scope, input.id),
  ]);
  let row = (created.results[0] as unknown as AttemptRow | undefined) ?? null;
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  if (row.submitted_at === null && row.deadline !== null && row.deadline + FINAL_SYNC_MS <= Date.now()) {
    row = await finalizeExpiredAttempt(scope, row, questionCtx);
  }
  return view(row, scope, questionCtx);
}

export async function saveAttempt(scope: Scope, input: Save): Promise<SaveAttemptResponse> {
  const { row, ctx } = await requiredWithContext(scope, input.id);
  if (row.submitted_at !== null) return view(row, scope, ctx);
  const now = Date.now();
  const finalSync = Boolean(input.finalSync && input.qid && typeof input.answer === "object" &&
    input.cursor === undefined && input.flagged === undefined && !input.check);
  if (input.finalSync && !finalSync) return view(row, scope, ctx);
  const grace = finalSync ? FINAL_SYNC_MS : 0;
  if (row.deadline !== null && now >= row.deadline + grace) return viewAttemptWithExpiry(scope, row, ctx);
  if (row.revision !== input.revision) return view(row, scope, ctx);
  const state = parse(row);
  if (input.cursor !== undefined) {
    if (input.cursor < 0 || input.cursor >= state.questionIds.length) throw new FinalsError("That question is unavailable.");
    state.cursor = input.cursor;
  }
  let resolvedQuestions: Question[] | undefined;
  let question: Question | undefined;
  let newlyChecked = false;
  let alreadyCheckedOnCheck = false;
  if (input.qid) {
    if (!state.questionIds.includes(input.qid)) throw new FinalsError("That question is unavailable.", 404);
    const qid = input.qid;
    const checked = state.checked.includes(qid);
    if (!checked && (input.answer !== undefined || input.check)) {
      resolvedQuestions = (await questionsFor(scope, row, state, ctx)).questions;
      question = resolvedQuestions.find(({ id }) => id === qid);
    }
    if (input.answer !== undefined && !checked) {
      if (!question) throw new FinalsError("That question is unavailable.", 404);
      if (finalSync && !question.fields?.length) return view(row, scope, ctx);
      const answer = sanitizeAnswer(question, input.answer);
      if (answer === undefined) throw new FinalsError("That response does not match the question.");
      if (typeof answer === "object" && !Object.keys(answer).length) delete state.answers[qid];
      else state.answers[qid] = answer;
    }
    if (input.flagged === true && !state.flags.includes(qid)) state.flags.push(qid);
    if (input.flagged === false) state.flags = state.flags.filter((flag) => flag !== qid);
    if (input.check) {
      if (!checked) {
        if (row.mode !== "study" || !question || !answerComplete(question, state.answers[qid])) {
          throw new FinalsError(question?.fields?.length ? "Complete every answer field before checking." : "Choose an answer before checking it.");
        }
        state.checked.push(qid);
        newlyChecked = true;
      } else {
        alreadyCheckedOnCheck = true;
      }
    }
  }
  const writeTime = Date.now();
  if (row.deadline !== null && writeTime >= row.deadline + grace) return viewAttemptWithExpiry(scope, row, ctx);
  const updated = await db().prepare(`
    UPDATE finals_attempts SET state=?,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NULL AND (deadline IS NULL OR deadline>?)
    RETURNING *
  `).bind(JSON.stringify(state), writeTime, row.id, scope.user, scope.course, row.revision, writeTime - grace).first<AttemptRow>();
  if (!updated) return viewAttemptWithExpiry(scope, await required(scope, row.id), ctx);
  if (alreadyCheckedOnCheck) return view(updated, scope, ctx);
  const data = ctx.hydratedData ?? scope.data;
  const questionData = (isMixedCourse(scope.course) && question?.sourceCourse ? findCourse(question.sourceCourse)?.data : undefined) ?? data;
  const feedback: QuestionReview | undefined = newlyChecked && question
    ? {
        ...reviewQuestion(question, state),
        rationaleSource: practiceKeySource(questionData, reviewQuestionIdFor(question), question.sources),
      }
    : undefined;
  const answered = state.requiredFields
    ? countAnsweredFromState(state)
    : (resolvedQuestions ?? await loadResolveQuestions(scope.course, data, state.questionIds, updated.version))
        .filter((q) => answerComplete(q, state.answers[q.id])).length;
  const ack: SaveAttemptAck = {
    kind: "ack",
    id: updated.id,
    revision: updated.revision,
    updatedAt: updated.updated_at,
    serverTime: Date.now(),
    deadline: updated.deadline,
    submittedAt: null,
    cursor: state.cursor,
    answered,
    flags: state.flags,
    ...(input.qid ? { qid: input.qid } : {}),
    ...(input.qid && input.answer !== undefined ? { answer: state.answers[input.qid] ?? null } : {}),
    ...(feedback ? { feedback } : {}),
  };
  return ack;
}

export async function submitAttempt(scope: Scope, id: string, revision: number) {
  const { row, ctx } = await requiredWithContext(scope, id);
  if (row.revision !== revision && row.submitted_at === null && (row.deadline === null || row.deadline + FINAL_SYNC_MS > Date.now()))
    throw new FinalsError("This attempt was updated on another device. Reload it before submitting.", 409);
  return view(await finalize(scope, row, ctx), scope, ctx);
}

export async function gradedQuestion(scope: Scope, attemptId: string, qid: string) {
  const attempt = await getAttempt(scope, attemptId);
  if (!Object.hasOwn(attempt.feedback, qid)) throw new FinalsError("Grade this question before asking for an explanation.", 403);
  const question = attempt.questions.find(({ id }) => id === qid);
  if (!question) throw new FinalsError("This question is unavailable.", 404);
  return { question, feedback: attempt.feedback[qid] };
}

export async function backfillPublicHealthScores(cursor?: string) {
  const course = findCourse(publicHealthRepair.course);
  if (!course) throw new FinalsError("This course is unavailable.", 404);
  if (isInactiveCourseStub(course.data)) {
    throw new FinalsError("Public Health & Policy course data is not bundled in this build.", 503);
  }
  const rows = await db().prepare(`SELECT * FROM finals_attempts WHERE course=? AND submitted_at IS NOT NULL
    AND id>? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(state::jsonb->'questionIds') WHERE value=?)
    ORDER BY id LIMIT 26`).bind(course.id, cursor ?? "", publicHealthRepair.questionId)
    .all<AttemptRow & { user_id: string }>();
  const batch = rows.results.slice(0, 25);
  if (!batch.length) return { updated: 0, scanned: 0, skipped: 0, skippedIds: [] as string[], next: null };

  const uniqueUsers = [...new Set(batch.map((row) => row.user_id))];
  const customByUser = new Map<string, Set<string>>();
  for (const row of batch) {
    if (!row.custom_exam_id) continue;
    const state = parse(row);
    if (state.snapshot) continue;
    let ids = customByUser.get(row.user_id);
    if (!ids) {
      ids = new Set();
      customByUser.set(row.user_id, ids);
    }
    ids.add(row.custom_exam_id);
  }

  const preloadStatements: import("@/db").Statement[] = uniqueUsers.map((user) =>
    questionCorrectionsStatement({ course: course.id, user }),
  );
  const customEntries = [...customByUser.entries()].map(([user, ids]) => ({ user, ids: [...ids] }));
  for (const { user, ids } of customEntries) {
    preloadStatements.push(
      db().prepare(`SELECT id, state FROM finals_custom_exams WHERE user_id=? AND course=? AND status IN ('ready','deleted')
        AND id IN (${ids.map(() => "?").join(",")})`).bind(user, course.id, ...ids),
    );
  }

  const [hydratedData, preloadResults] = await Promise.all([
    hydrateCourseData(course.id, course.data),
    db().batch(preloadStatements),
  ]);

  const correctionsByUser = new Map<string, Corrections>();
  uniqueUsers.forEach((user, index) => {
    correctionsByUser.set(
      user,
      correctionsMap(preloadResults[index].results as unknown as ActiveCorrection[]),
    );
  });
  const customExamsByUser = new Map<string, Map<string, Question[]>>();
  customEntries.forEach(({ user }, index) => {
    const map = new Map<string, Question[]>();
    const savedRows = preloadResults[uniqueUsers.length + index].results as unknown as { id: string; state: string }[];
    for (const saved of savedRows) {
      map.set(saved.id, (JSON.parse(saved.state) as { questions: Question[] }).questions);
    }
    customExamsByUser.set(user, map);
  });

  const attemptStatements: import("@/db").Statement[] = [];
  const reviewStatements: import("@/db").Statement[] = [];
  let skipped = 0;
  const skippedIds: string[] = [];
  const now = Date.now();
  for (const row of batch) {
    const state = parse(row);
    const userCustomExams = customExamsByUser.get(row.user_id);
    if (row.custom_exam_id && !state.snapshot && !userCustomExams?.has(row.custom_exam_id)) {
      skipped++;
      skippedIds.push(row.id);
      continue;
    }
    const scope: Scope = { course: course.id, user: row.user_id, data: hydratedData };
    let grading: Awaited<ReturnType<typeof questionsFor>>;
    try {
      grading = await questionsFor(scope, row, state, {
        corrections: correctionsByUser.get(row.user_id),
        hydratedData,
        customExams: userCustomExams,
      });
    } catch (error) {
      if (isFinalsError(error) && error.status === 404) {
        skipped++;
        skippedIds.push(row.id);
        continue;
      }
      throw error;
    }
    const { questions, revisions } = grading;
    if (state.questionIds.length > 0 && questions.length === 0) continue;
    if (row.score !== null && Object.entries(revisions).every(([id, revision]) => state.gradingRevisions?.[id] === revision)) continue;
    const score = questions.filter((question) => gradeAnswer(question, state.answers[question.id])).length;
    if (Object.keys(revisions).length) state.gradingRevisions = revisions;
    attemptStatements.push(
      db().prepare(`UPDATE finals_attempts SET score=?,state=?,revision=revision+1
        WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NOT NULL RETURNING id, revision`)
        .bind(score, JSON.stringify(state), row.id, row.user_id, course.id, row.revision),
    );
    const repairedQuestion = questions.find((question) => question.id === publicHealthRepair.questionId);
    if (repairedQuestion) {
      const missed = Number(!gradeAnswer(repairedQuestion, state.answers[repairedQuestion.id]));
      reviewStatements.push(
        db().prepare(`UPDATE finals_review_state SET missed=?,
          due_at=CASE WHEN ?=1 THEN CASE WHEN due_at IS NULL OR due_at>? THEN ? ELSE due_at END
            WHEN flagged=0 AND streak=0 THEN NULL ELSE due_at END,
          streak=CASE WHEN ?=1 THEN 0 ELSE streak END,
          due_from_flag=CASE WHEN ?=1 THEN 0 WHEN flagged=1 AND streak=0 THEN 1 ELSE due_from_flag END
        WHERE user_id=? AND course=? AND question_id=? AND attempt_id=? AND missed<>?`)
          .bind(missed, missed, now, now, missed, missed,
            row.user_id, course.id, publicHealthRepair.questionId, row.id, missed),
      );
    }
  }

  const updateStatements = [...attemptStatements, ...reviewStatements];
  let updated = 0;
  if (updateStatements.length) {
    const updateResults = await db().batch(updateStatements);
    for (let i = 0; i < attemptStatements.length; i++) {
      if (updateResults[i].results.length > 0) updated++;
    }
  }
  return {
    updated,
    scanned: batch.length,
    skipped,
    skippedIds,
    next: rows.results.length > 25 ? (batch.at(-1)?.id ?? null) : null,
  };
}
