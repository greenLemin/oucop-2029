import { sourceLink as reviewSourceLink } from "./links";
import { answerComplete, gradeAnswer, sanitizeAnswer } from "./answers";
import { activeCourses, drillPool, drillQuestions, findCourse, objectiveScores, publicQuestion, questionBankMap, resolveQuestions, reviewQuestion, versionTitle } from "./catalog";
import { calculationDrill } from "./calculation-templates";
import { db, FinalsError } from "./db";
import { readySet, readySets } from "./custom-store";
import { applyQuestionCorrections, loadQuestionCorrections, publicHealthRepair } from "./question-grading";
import { dueDrillTitle, listDueReview, listDueReviewStatement, listReviewState, listReviewStateStatement,
  reviewSubmissionStatements, setReviewFlag, syncReviewHistory } from "./review-state";
import type { ReviewFilter, ReviewStateRow } from "./review-state";
import type { StudyItem } from "./study-items";
import { extractStudyItemsMetrics, type CourseStudySnapshot, type TodayStudySummary } from "./today-study";
import { DEFAULT_DAILY_REVIEW_CAP, examDateCutoff, MAX_DAILY_REVIEW_CAP, normalizeDailyReviewCap } from "./study-plan";
import { practiceKeySource } from "./tutor-study";
import { choices } from "./types";
import type { Answer, Attempt, AttemptState, AttemptSummary, Choice, CourseData, Question, ReviewItem, VersionActivity } from "./types";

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
  review_synced?: number;
  revision: number;
  state: string;
};
type Corrections = Awaited<ReturnType<typeof loadQuestionCorrections>>;
type CachedAttempt = Pick<AttemptRow, "id" | "custom_exam_id" | "state">;
type ReviewRequestCache = {
  corrections?: Corrections;
  attempts: Map<string, CachedAttempt>;
  customExams: Map<string, Question[] | null>;
  allHistorySynced?: boolean;
};
type Start = {
  id: string; mode: AttemptRow["mode"]; version?: string; customExamId?: string; focus?: string; minutes?: number;
  sourceAttemptId?: string; reviewFilter?: ReviewFilter; calculationFocus?: string; dailyReviewCap?: number;
};
const FINAL_SYNC_MS = 2000;
const calculationTitle = "PK calculation drill";

type Save = { finalSync?: boolean; id: string; revision: number; qid?: string; answer?: Answer; flagged?: boolean; eliminated?: Choice[]; cursor?: number; check?: boolean };

function parse(row: AttemptRow): AttemptState {
  return JSON.parse(row.state) as AttemptState;
}

function isPaused(state: AttemptState): boolean {
  return typeof state.pausedAt === "number" && typeof state.pausedRemainingMs === "number";
}

function summary(row: AttemptRow, data: CourseData): AttemptSummary {
  const state = parse(row);
  return {
    id: row.id, version: row.version, customExamId: row.custom_exam_id,
    kind: row.custom_exam_id ? "ai" : row.version ? "premade" : "drill",
    title: row.title, mode: row.mode, createdAt: row.created_at,
    updatedAt: row.updated_at, deadline: row.deadline,
    ...(isPaused(state) ? { pausedAt: state.pausedAt, pausedRemainingMs: state.pausedRemainingMs } : {}),
    submittedAt: row.submitted_at, score: row.score,
    total: state.questionIds.length, answered: state.requiredFields ? state.questionIds.filter((id) => {
      const answer = state.answers[id];
      const fields = state.requiredFields?.[id];
      return fields?.length ? typeof answer === "object" && fields.every((field) => answer[field]?.trim()) : typeof answer === "string";
    }).length : resolveQuestions(data, state.questionIds).filter((q) => answerComplete(q, state.answers[q.id])).length,
  };
}

async function originalQuestions(scope: Scope, row: AttemptRow, state: AttemptState) {
  if (state.snapshot) return state.snapshot;
  if (row.custom_exam_id) {
    const questions = (await readySets(scope, [row.custom_exam_id])).get(row.custom_exam_id);
    if (!questions) throw new FinalsError("Exam questions are unavailable.", 404);
    return questions;
  }
  return resolveQuestions(scope.data, state.questionIds);
}

async function questionsFor(scope: Scope, row: AttemptRow, state: AttemptState, cache?: ReviewRequestCache) {
  return applyQuestionCorrections(scope, await originalQuestions(scope, row, state), cache ? await cachedCorrections(scope, cache) : undefined);
}

async function reconcileScore(
  scope: Scope, row: AttemptRow, grading?: Awaited<ReturnType<typeof questionsFor>>,
): Promise<AttemptRow> {
  if (row.submitted_at === null) return row;
  const state = parse(row);
  const { questions, revisions } = grading ?? await questionsFor(scope, row, state);
  if (Object.entries(revisions).every(([id, revision]) => state.gradingRevisions?.[id] === revision)) return row;
  const score = questions.filter((question) => gradeAnswer(question, state.answers[question.id])).length;
  state.gradingRevisions = revisions;
  const updated = await db().prepare(`UPDATE finals_attempts SET score=?,state=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NOT NULL RETURNING *`)
    .bind(score, JSON.stringify(state), row.id, scope.user, scope.course, row.revision).first<AttemptRow>();
  return updated ?? required(scope, row.id);
}

async function view(row: AttemptRow, scope: Scope, cache?: ReviewRequestCache): Promise<Attempt> {
  const state = parse(row);
  const grading = await questionsFor(scope, row, state, cache);
  const { questions } = grading;
  row = await reconcileScore(scope, row, grading);
  const { data } = scope;
  const reviews = questions.filter(({ id }) => row.submitted_at !== null || state.checked.includes(id)).map((question) => ({
    ...reviewQuestion(question, state), rationaleSource: practiceKeySource(data, question.id, question.sources),
  }));
  const flags = new Set(state.flags);
  if (row.submitted_at !== null) {
    const records = await db().prepare(`SELECT question_id,flagged FROM finals_review_state
      WHERE user_id=? AND course=? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(?::jsonb) WHERE value=question_id)`)
      .bind(scope.user, scope.course, JSON.stringify(state.questionIds)).all<{ question_id: string; flagged: number }>();
    for (const record of records.results) {
      if (record.flagged) flags.add(record.question_id);
      else flags.delete(record.question_id);
    }
  }
  return {
    ...summary(row, data), serverTime: Date.now(), revision: row.revision, questions: questions.map(publicQuestion), answers: state.answers,
    flags: [...flags], ...(state.eliminated && Object.keys(state.eliminated).length ? { eliminated: state.eliminated } : {}), cursor: state.cursor, feedback: Object.fromEntries(reviews.map((review) => [review.id, review])),
    objectives: row.submitted_at === null ? [] : objectiveScores(data.objectives, reviews),
  };
}

async function find(scope: Scope, id: string) {
  return db().prepare("SELECT * FROM finals_attempts WHERE id=? AND user_id=? AND course=?")
    .bind(id, scope.user, scope.course).first<AttemptRow>();
}

async function required(scope: Scope, id: string) {
  const row = await find(scope, id);
  if (!row) throw new FinalsError("This attempt could not be found.", 404);
  return row;
}

export async function submittedQuestions(scope: Scope, id: string) {
  const source = await required(scope, id);
  if (source.submitted_at === null) throw new FinalsError("Complete the source session before importing this review.", 422);
  return originalQuestions(scope, source, parse(source));
}

async function loadStudyPlanSettings(scope: { user: string; course: string }): Promise<{ dailyReviewCap: number; examDate?: string }> {
  const row = await db().prepare(
    "SELECT payload FROM finals_study_items WHERE user_id=? AND course=? AND id='study-plan'"
  ).bind(scope.user, scope.course).first<{ payload: string }>().catch(() => null);
  if (!row?.payload) return { dailyReviewCap: DEFAULT_DAILY_REVIEW_CAP };
  try {
    const parsed = JSON.parse(row.payload) as { dailyReviewCap?: number; examDate?: string };
    return {
      dailyReviewCap: normalizeDailyReviewCap(parsed.dailyReviewCap),
      examDate: typeof parsed.examDate === "string" ? parsed.examDate : undefined,
    };
  } catch {
    return { dailyReviewCap: DEFAULT_DAILY_REVIEW_CAP };
  }
}

async function finalize(scope: Scope, row: AttemptRow) {
  if (row.submitted_at !== null) return row;
  const state = parse(row);
  delete state.pausedAt;
  delete state.pausedRemainingMs;
  const { questions, revisions } = await questionsFor(scope, row, state);
  const score = questions.filter((q) => gradeAnswer(q, state.answers[q.id])).length;
  if (Object.keys(revisions).length) state.gradingRevisions = revisions;
  const now = Date.now();
  const plan = await loadStudyPlanSettings(scope);
  await db().batch([
    db().prepare(`UPDATE finals_attempts SET submitted_at=?,score=?,updated_at=?,state=?,review_synced=2,revision=revision+1
      WHERE id=? AND user_id=? AND course=? AND submitted_at IS NULL AND revision=?`)
      .bind(now, score, now, JSON.stringify(state), row.id, scope.user, scope.course, row.revision),
    ...reviewSubmissionStatements(scope, { id: row.id, submittedAt: now, state, questions,
      isDueDrill: row.title === dueDrillTitle && row.version === null && row.custom_exam_id === null,
      examCutoffAt: examDateCutoff(plan.examDate, now) }),
  ]);
  return required(scope, row.id);
}

export async function getAttempt(scope: Scope, id: string, cache?: ReviewRequestCache) {
  let row = await required(scope, id);
  const state = parse(row);
  if (row.submitted_at === null && !isPaused(state) && row.deadline !== null && row.deadline + FINAL_SYNC_MS <= Date.now()) row = await finalize(scope, row);
  return view(row, scope, cache);
}

export async function listAttempts(scope: Scope, offset = 0) {
  await finalizeExpired(scope);
  const records = await db().prepare("SELECT * FROM finals_attempts WHERE user_id=? AND course=? ORDER BY updated_at DESC, id DESC LIMIT 31 OFFSET ?")
    .bind(scope.user, scope.course, offset).all<AttemptRow>();
  const corrections = await loadQuestionCorrections(scope);
  const rows = await Promise.all(records.results.slice(0, 30).map(async (row) => {
    if (row.submitted_at === null) return row;
    const state = parse(row);
    const affected = state.questionIds.some((id) => corrections.has(id) ||
      (scope.course === publicHealthRepair.course && id === publicHealthRepair.questionId));
    if (!affected) return row;
    const grading = await applyQuestionCorrections(scope, await originalQuestions(scope, row, state), corrections);
    return reconcileScore(scope, row, grading);
  }));
  return { attempts: rows.map((row) => summary(row, scope.data)), more: records.results.length > 30 };
}

export async function latestOpen(scope: Scope) {
  const row = await db().prepare(`
    SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) ORDER BY updated_at DESC, id DESC LIMIT 1
  `).bind(scope.user, scope.course, Date.now()).first<AttemptRow>();
  return row ? summary(row, scope.data) : null;
}

export async function latestCoursePractice(scope: Scope) {
  await finalizeExpired(scope);
  const [open, latestSubmitted, versions] = await Promise.all([
    latestOpen(scope),
    db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
      ORDER BY submitted_at DESC, id DESC LIMIT 1`).bind(scope.user, scope.course).first<AttemptRow>(),
    // One link per booklet, without fetching the answer snapshots or paginating history.
    db().prepare(`SELECT id, version, submitted_at AS submittedAt FROM (
      SELECT id, version, submitted_at, ROW_NUMBER() OVER (
        PARTITION BY version ORDER BY (submitted_at IS NULL) DESC, submitted_at DESC, updated_at DESC, id DESC
      ) AS rank FROM finals_attempts
      WHERE user_id=? AND course=? AND version IS NOT NULL AND custom_exam_id IS NULL
        AND (submitted_at IS NOT NULL OR deadline IS NULL OR deadline>?)
    ) AS ranked WHERE rank=1`).bind(scope.user, scope.course, Date.now()).all<VersionActivity>(),
  ]);
  const expired = latestSubmitted?.deadline != null && latestSubmitted.submitted_at != null &&
    latestSubmitted.submitted_at >= latestSubmitted.deadline
    ? summary(await reconcileScore(scope, latestSubmitted), scope.data)
    : null;
  return { open, expired, versions: versions.results };
}

export async function latestLauncherResult(user: string) {
  const ids = activeCourses.map(({ id }) => id);
  return db().prepare(`SELECT id, course, title FROM finals_attempts WHERE user_id=? AND submitted_at IS NOT NULL
    AND course IN (${ids.map(() => "?").join(",")}) ORDER BY submitted_at DESC, id DESC LIMIT 1`)
    .bind(user, ...ids).first<{ id: string; course: string; title: string }>();
}

export async function latestLauncherPractice(user: string) {
  const placeholders = activeCourses.map(() => "?").join(", ");
  const row = await db().prepare(`SELECT *, course FROM finals_attempts WHERE user_id=? AND submitted_at IS NULL
    AND (deadline IS NULL OR deadline>?) AND course IN (${placeholders}) ORDER BY updated_at DESC, id DESC LIMIT 1`)
    .bind(user, Date.now(), ...activeCourses.map(({ id }) => id)).first<AttemptRow & { course: string }>();
  if (!row) return null;
  const course = findCourse(row.course);
  return course ? { course: course.id, courseTitle: course.title, attempt: summary(row, course.data), serverTime: Date.now() } : null;
}

export async function launcherStudySummary(user: string, now = Date.now()): Promise<TodayStudySummary> {
  const ids = activeCourses.map(({ id }) => id);
  const placeholders = ids.map(() => "?").join(", ");
  const [dueRows, studyRows, attemptRow] = await Promise.all([
    db().prepare(`SELECT course, COUNT(*) AS due_count FROM finals_review_state
      WHERE user_id=? AND course IN (${placeholders}) AND due_at IS NOT NULL AND due_at<=?
      GROUP BY course`)
      .bind(user, ...ids, now)
      .all<{ course: string; due_count: number | string }>()
      .catch(() => ({ results: [] as { course: string; due_count: number | string }[] })),
    db().prepare(`SELECT course, payload FROM finals_study_items
      WHERE user_id=? AND course IN (${placeholders})`)
      .bind(user, ...ids)
      .all<{ course: string; payload: string }>()
      .catch(() => ({ results: [] as { course: string; payload: string }[] })),
    db().prepare(`SELECT id FROM finals_attempts
      WHERE user_id=? AND course IN (${placeholders}) LIMIT 1`)
      .bind(user, ...ids)
      .first<{ id: string }>()
      .catch(() => null),
  ]);

  const dueByCourse = new Map<string, number>();
  for (const row of dueRows.results) {
    dueByCourse.set(row.course, Number(row.due_count) || 0);
  }

  const itemsByCourse = new Map<string, StudyItem[]>();
  for (const row of studyRows.results) {
    try {
      const parsed = JSON.parse(row.payload) as StudyItem;
      const list = itemsByCourse.get(row.course) ?? [];
      list.push(parsed);
      itemsByCourse.set(row.course, list);
    } catch {
      // Ignore malformed study item payload.
    }
  }

  const courses: CourseStudySnapshot[] = ids.map((courseId) => {
    const metrics = extractStudyItemsMetrics(itemsByCourse.get(courseId) ?? [], now);
    return {
      course: courseId,
      dueQuestions: dueByCourse.get(courseId) ?? 0,
      dueCards: metrics.dueCards,
      ...(metrics.examDate ? { examDate: metrics.examDate } : {}),
    };
  });

  return {
    courses,
    hasAttempts: Boolean(attemptRow),
    generatedAt: now,
  };
}

async function finalizeExpired(scope: Scope) {
  const rows = await db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=?
    AND submitted_at IS NULL AND deadline IS NOT NULL AND deadline<=?`)
    .bind(scope.user, scope.course, Date.now() - FINAL_SYNC_MS).all<AttemptRow>();
  for (const row of rows.results) {
    let current = row;
    while (current.submitted_at === null && !isPaused(parse(current)) && current.deadline !== null && current.deadline + FINAL_SYNC_MS <= Date.now()) {
      const next = await finalize(scope, current);
      if (next.revision === current.revision) break;
      current = next;
    }
  }
}

function createReviewCache(): ReviewRequestCache {
  return { attempts: new Map(), customExams: new Map() };
}

async function cachedCorrections(scope: Scope, cache?: ReviewRequestCache): Promise<Corrections> {
  if (cache?.corrections) return cache.corrections;
  const corrections = await loadQuestionCorrections(scope);
  if (cache) cache.corrections = corrections;
  return corrections;
}

async function loadCustomExams(scope: Scope, ids: string[], cache?: ReviewRequestCache) {
  const unique = [...new Set(ids)];
  const missing = unique.filter((id) => !cache?.customExams.has(id));
  const fetched = new Map<string, Question[]>();
  if (missing.length) {
    const chunks: string[][] = [];
    for (let offset = 0; offset < missing.length; offset += 50) {
      chunks.push(missing.slice(offset, offset + 50));
    }
    const results = await Promise.all(chunks.map((chunk) => readySets(scope, chunk)));
    for (const part of results) {
      for (const [id, questions] of part) fetched.set(id, questions);
    }
    if (cache) {
      for (const id of missing) cache.customExams.set(id, fetched.get(id) ?? null);
    }
  }
  const resolved = new Map<string, Question[]>();
  for (const id of unique) {
    const questions = cache ? cache.customExams.get(id) : fetched.get(id);
    if (questions) resolved.set(id, questions);
  }
  return resolved;
}

async function reviewRecords(scope: Scope, cache?: ReviewRequestCache) {
  await finalizeExpired(scope);
  const rows = await db().prepare(`
    SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
    ORDER BY submitted_at DESC, id DESC LIMIT 200
  `).bind(scope.user, scope.course).all<AttemptRow>();
  if (cache) {
    for (const row of rows.results) cache.attempts.set(row.id, row);
    if (rows.results.length < 200 && rows.results.every((row) => Number(row.review_synced) === 1)) {
      cache.allHistorySynced = true;
    }
  }
  const byQuestion = new Map<string, { question: Question; state: AttemptState; attemptId: string }>();
  const answeredByQuestion = new Map(byQuestion);
  const parsed = rows.results.map((row) => ({ row, state: parse(row) }));
  const ids = [...new Set(parsed.flatMap(({ row, state }) => !state.snapshot && row.custom_exam_id ? [row.custom_exam_id] : []))];
  const [saved, corrections] = await Promise.all([loadCustomExams(scope, ids, cache), cachedCorrections(scope, cache)]);
  let bank: ReadonlyMap<string, Question> | undefined;
  for (const { row, state } of parsed) {
    const original = state.snapshot ?? (row.custom_exam_id
      ? saved.get(row.custom_exam_id) ?? []
      : resolveQuestions(scope.data, state.questionIds, bank ??= questionBankMap(scope.data)));
    const { questions } = await applyQuestionCorrections(scope, original, corrections);
    for (const question of questions) {
      const record = { question, state, attemptId: row.id };
      if (!byQuestion.has(question.id)) byQuestion.set(question.id, record);
      if (!answeredByQuestion.has(question.id) && answerComplete(question, state.answers[question.id])) {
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

async function importReviewHistory(scope: Scope, cache?: ReviewRequestCache) {
  if (cache?.allHistorySynced) return false;
  return syncReviewHistory(scope, async (attempts) => {
    const parsed = attempts.map((row) => {
      if (cache && !cache.attempts.has(row.id)) cache.attempts.set(row.id, row);
      return { row, state: JSON.parse(row.state) as AttemptState };
    });
    const customIds = [...new Set(parsed.flatMap(({ row, state }) => !state.snapshot && row.custom_exam_id ? [row.custom_exam_id] : []))];
    const [saved, corrections] = await Promise.all([loadCustomExams(scope, customIds, cache), cachedCorrections(scope, cache)]);
    const resolved = new Map<string, Question[]>();
    let bank: ReadonlyMap<string, Question> | undefined;
    for (const { row, state } of parsed) {
      let original: Question[];
      if (state.snapshot) {
        original = state.snapshot;
      } else if (row.custom_exam_id) {
        const questions = saved.get(row.custom_exam_id);
        if (!questions) throw new FinalsError("Exam questions are unavailable.", 404);
        original = questions;
      } else {
        original = resolveQuestions(scope.data, state.questionIds, bank ??= questionBankMap(scope.data));
      }
      resolved.set(row.id, (await applyQuestionCorrections(scope, original, corrections)).questions);
    }
    return resolved;
  });
}

async function reviewDetails(scope: Scope, entries: ReviewStateRow[], cache?: ReviewRequestCache) {
  const ids = [...new Set(entries.map(({ attempt_id }) => attempt_id))];
  if (!ids.length) return [];
  const missingAttemptIds = ids.filter((id) => !cache?.attempts.has(id));
  const attemptChunks: string[][] = [];
  for (let offset = 0; offset < missingAttemptIds.length; offset += 50) {
    attemptChunks.push(missingAttemptIds.slice(offset, offset + 50));
  }
  const [corrections, fetchedChunks] = await Promise.all([
    cachedCorrections(scope, cache),
    Promise.all(attemptChunks.map((chunk) =>
      db().prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
        AND id IN (${chunk.map(() => "?").join(",")})`).bind(scope.user, scope.course, ...chunk).all<AttemptRow>())),
  ]);
  const localAttempts = new Map<string, CachedAttempt>();
  for (const chunk of fetchedChunks) {
    for (const row of chunk.results) {
      localAttempts.set(row.id, row);
      cache?.attempts.set(row.id, row);
    }
  }
  const parsed: { row: CachedAttempt; state: AttemptState }[] = [];
  for (const id of ids) {
    const row = cache?.attempts.get(id) ?? localAttempts.get(id);
    if (row) parsed.push({ row, state: JSON.parse(row.state) as AttemptState });
  }
  const customIds = [...new Set(parsed.flatMap(({ row, state }) => !state.snapshot && row.custom_exam_id ? [row.custom_exam_id] : []))];
  const saved = await loadCustomExams(scope, customIds, cache);
  const attempts = new Map<string, { questionsById: Map<string, Question>; state: AttemptState }>();
  let bank: ReadonlyMap<string, Question> | undefined;
  for (const { row, state } of parsed) {
    const original = state.snapshot ?? (row.custom_exam_id
      ? saved.get(row.custom_exam_id) ?? []
      : resolveQuestions(scope.data, state.questionIds, bank ??= questionBankMap(scope.data)));
    const { questions } = await applyQuestionCorrections(scope, original, corrections);
    attempts.set(row.id, { questionsById: new Map(questions.map((q) => [q.id, q])), state });
  }
  return entries.flatMap((entry) => {
    const attempt = attempts.get(entry.attempt_id);
    const question = attempt?.questionsById.get(entry.question_id);
    return question && attempt ? [{ entry, question, response: attempt.state.answers[question.id], missed: !gradeAnswer(question, attempt.state.answers[question.id]) }] : [];
  });
}

async function refreshCorrectedReviewEntries(scope: Scope, cache?: ReviewRequestCache) {
  const corrections = await cachedCorrections(scope, cache);
  if (!corrections.size) return;
  const { results } = await db().prepare(`SELECT r.* FROM finals_review_state r WHERE r.user_id=? AND r.course=?
    AND EXISTS (SELECT 1 FROM finals_question_corrections c
      WHERE c.course=r.course AND c.question_id=r.question_id AND c.subject IN ('',r.user_id))`)
    .bind(scope.user, scope.course).all<ReviewStateRow>();
  if (!results.length) return;
  const changed = (await reviewDetails(scope, results, cache)).filter(({ entry, missed }) => Number(missed) !== entry.missed);
  for (let offset = 0; offset < changed.length; offset += 25) {
    await db().batch(changed.slice(offset, offset + 25).map(({ entry, missed }) => db().prepare(`
      UPDATE finals_review_state SET missed=?,due_at=CASE WHEN ?=1 THEN COALESCE(due_at,?)
        WHEN flagged=0 AND streak=0 THEN NULL ELSE due_at END,
        due_from_flag=CASE WHEN ?=1 THEN 0 ELSE due_from_flag END
      WHERE user_id=? AND course=? AND question_id=? AND attempt_id=? AND missed=?`)
      .bind(Number(missed), Number(missed), Date.now(), Number(missed), scope.user, scope.course, entry.question_id, entry.attempt_id, entry.missed)));
  }
}

export async function setPersistentReviewFlag(scope: Scope, input: { attemptId: string; qid: string; flagged: boolean }) {
  const row = await required(scope, input.attemptId);
  if (row.submitted_at === null || !parse(row).questionIds.includes(input.qid)) {
    throw new FinalsError("Open a submitted question to update its review flag.", 404);
  }
  await setReviewFlag(scope, { attemptId: input.attemptId, questionId: input.qid, flagged: input.flagged });
  return { flagged: input.flagged };
}

export async function reviewQueue(scope: Scope) {
  const cache = createReviewCache();
  const { records, answered, hasSubmissions } = await reviewRecords(scope, cache);
  const importingHistory = await importReviewHistory(scope, cache);
  await refreshCorrectedReviewEntries(scope, cache);
  const [allResult, dueResult] = await db().batch<ReviewStateRow>([
    listReviewStateStatement(scope),
    listDueReviewStatement(scope, Date.now(), MAX_DAILY_REVIEW_CAP),
  ]);
  const all = allResult.results;
  const due = dueResult.results;
  const details = await reviewDetails(scope, all, cache);
  const items: ReviewItem[] = details.flatMap(({ entry, question, missed, response }) => {
    const flagged = Boolean(entry.flagged);
    return missed || flagged ? [{ id: question.id, stem: question.stem, objectiveIds: question.objectiveIds,
      missed, flagged, attemptId: entry.attempt_id, dueAt:entry.due_at??undefined,
      response:typeof response==="string"?response:response?Object.values(response).join(", "):"Unanswered",
      rationale:question.rationale,sourceLabel:question.sources[0]?.label,sourceHref:question.sources[0]?reviewSourceLink(scope.course,question.sources[0]):undefined }] : [];
  });
  const objectivePerformance = objectiveScores(scope.data.objectives, records.map(({ question, state }) => reviewQuestion(question, state)));
  const scores = new Map(objectiveScores(scope.data.objectives, answered.map(({ question, state }) =>
    reviewQuestion(question, state))).map((score) => [score.id, score]));
  const available = new Set(drillPool(scope.data).flatMap(({ objectiveIds }) => objectiveIds));
  const coverage = scope.data.objectives.map((objective) => {
    const score = scores.get(objective.id);
    return { ...objective, answered: score?.total ?? 0, correct: score?.correct ?? 0, drillAvailable: available.has(objective.id) };
  });
  return { items, objectives: objectivePerformance, coverage, hasSubmissions, importingHistory, dueCount: due.length };
}

export async function quizProgress(scope: Scope) {
  return (await reviewRecords(scope)).records.map(({ question, state }) => ({
    id: question.id, missed: !gradeAnswer(question, state.answers[question.id]),
  }));
}

export async function startAttempt(scope: Scope, input: Start) {
  const isRetry = Boolean(input.sourceAttemptId);
  if (isRetry && (input.version || input.customExamId || input.focus || input.reviewFilter)) {
    throw new FinalsError("Choose one practice activity.");
  }
  if (input.calculationFocus && (scope.course !== "pharmacokinetics" || isRetry || input.version ||
    input.customExamId || input.focus || input.reviewFilter)) {
    throw new FinalsError("Choose a pharmacokinetics calculation drill by itself.");
  }
  if (input.reviewFilter && input.focus !== "review") throw new FinalsError("Choose a review drill to use a review filter.");
  const isDue = input.focus === "due" && !input.version && !input.customExamId;
  const isReview = input.focus === "review" && !input.version && !input.customExamId;
  if (scope.customOnly && !input.customExamId && !isReview && !isRetry && !Object.values(scope.data.exams).some((questions) => questions.length)) {
    throw new FinalsError("Start a saved custom exam or a review drill for this course.");
  }
  const existing = await find(scope, input.id);
  if (existing) return view(existing, scope);
  const { version, focus = "mixed", customExamId } = input;
  let { mode, minutes } = input;
  let questions: Question[];
  let title: string;
  let reviewCache: ReviewRequestCache | undefined;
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
  } else if (input.calculationFocus) {
    const recent = await db().prepare(`SELECT state FROM finals_attempts WHERE user_id=? AND course=? AND title=?
      AND version IS NULL AND custom_exam_id IS NULL ORDER BY updated_at DESC, id DESC LIMIT 12`)
      .bind(scope.user, scope.course, calculationTitle).all<Pick<AttemptRow, "state">>();
    const previous = recent.results.flatMap((row) => (JSON.parse(row.state) as AttemptState).snapshot ?? []);
    questions = calculationDrill(scope.course, scope.data, input.calculationFocus, previous);
    if (questions.length !== 3) throw new FinalsError("Could not create a calculation drill for this topic. Try another topic.", 422);
    title = calculationTitle;
    mode = "study";
    minutes = undefined;
  } else if (customExamId) {
    if (version || input.focus) throw new FinalsError("Choose one practice exam.");
    const saved = await readySet(scope, customExamId);
    ({ questions, title } = saved);
    ({ mode, minutes } = saved.settings);
  } else if (version) {
    questions = Object.hasOwn(scope.data.exams, version) ? scope.data.exams[version] : [];
    title = versionTitle(version);
  } else if (isReview || isDue) {
    reviewCache = createReviewCache();
    await finalizeExpired(scope);
    await importReviewHistory(scope, reviewCache);
    await refreshCorrectedReviewEntries(scope, reviewCache);
    const filter = input.reviewFilter ?? "all";
    const dueCap = isDue
      ? normalizeDailyReviewCap(input.dailyReviewCap ?? (await loadStudyPlanSettings(scope)).dailyReviewCap)
      : 15;
    const selected = isDue
      ? await listDueReview(scope, Date.now(), dueCap)
      : await listReviewState(scope, { filter, limit: 15 });
    questions = (await reviewDetails(scope, selected, reviewCache)).map(({ question }, index) => ({ ...question, number: index + 1 }));
    title = isDue ? dueDrillTitle : "Review drill";
    mode = "study";
    minutes = undefined;
  } else {
    const progress = focus === "mixed"
      ? new Map((await quizProgress(scope)).map(({ id, missed }) => [id, missed]))
      : undefined;
    questions = drillQuestions(scope.data, focus, 10, progress);
    title = focus === "mixed" ? "Mixed practice" : (scope.data.objectives.find((objective) => objective.id === focus)?.title ?? focus) + " drill";
  }
  if (!questions.length) throw new FinalsError("There are no questions for this selection.", 404);
  const addedDrillIds = new Set(scope.data.drills?.map(({ id }) => id));
  const snapshot = isRetry || isDue || Boolean(input.calculationFocus) || questions.some(({ id }) => addedDrillIds.has(id)) ||
    (isReview && (scope.customOnly || questions.some(({ id }) => id.startsWith("custom-"))));
  const state: AttemptState = { questionIds: questions.map(({ id }) => id), answers: {}, flags: [], checked: [], cursor: 0,
    requiredFields: Object.fromEntries(questions.map(({ id, fields }) => [id, fields?.map((field) => field.id) ?? []])),
    ...(snapshot ? { snapshot: questions } : {}),
  };
  const now = Date.now();
  await db().prepare(`
    INSERT INTO finals_attempts (id,user_id,course,version,title,mode,created_at,updated_at,deadline,state,custom_exam_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING
  `).bind(input.id, scope.user, scope.course, version ?? null, title, mode, now, now,
    minutes ? now + minutes * 60_000 : null, JSON.stringify(state), customExamId ?? null).run();
  return getAttempt(scope, input.id, reviewCache);
}

export async function saveAttempt(scope: Scope, input: Save) {
  const row = await required(scope, input.id);
  if (row.submitted_at !== null) return view(row, scope);
  const now = Date.now();
  const finalSync = Boolean(input.finalSync && input.qid && typeof input.answer === "object" &&
    input.cursor === undefined && input.flagged === undefined && input.eliminated === undefined && !input.check);
  if (input.finalSync && !finalSync) return view(row, scope);
  const grace = finalSync ? FINAL_SYNC_MS : 0;
  if (row.deadline !== null && now >= row.deadline + grace) return getAttempt(scope, input.id);
  if (row.revision !== input.revision) return view(row, scope);
  const state = parse(row);
  if (isPaused(state)) return view(row, scope);
  if (input.cursor !== undefined) {
    if (input.cursor < 0 || input.cursor >= state.questionIds.length) throw new FinalsError("That question is unavailable.");
    state.cursor = input.cursor;
  }
  if (input.qid) {
    if (!state.questionIds.includes(input.qid)) throw new FinalsError("That question is unavailable.", 404);
    const qid = input.qid;
    const checked = state.checked.includes(qid);
    const question = !checked && (input.answer !== undefined || input.check || input.eliminated !== undefined)
      ? (await questionsFor(scope, row, state)).questions.find(({ id }) => id === qid)
      : undefined;
    if (input.eliminated !== undefined && !checked) {
      if (!question) throw new FinalsError("That question is unavailable.", 404);
      if (!question.fields?.length) {
        const valid = choices.slice(0, question.options.length);
        const nextEliminated = valid.filter((choice) => input.eliminated!.includes(choice));
        const map = { ...state.eliminated };
        if (nextEliminated.length) map[qid] = nextEliminated;
        else delete map[qid];
        if (Object.keys(map).length) state.eliminated = map;
        else delete state.eliminated;
      }
    }
    if (input.answer !== undefined && !checked) {
      if (!question) throw new FinalsError("That question is unavailable.", 404);
      if (finalSync && !question.fields?.length) return view(row, scope);
      const answer = sanitizeAnswer(question, input.answer);
      if (answer === undefined) throw new FinalsError("That response does not match the question.");
      if (typeof answer === "object" && !Object.keys(answer).length) delete state.answers[qid];
      else state.answers[qid] = answer;
      if (typeof answer === "string" && state.eliminated?.[qid]?.includes(answer)) {
        const remaining = state.eliminated[qid].filter((choice) => choice !== answer);
        const map = { ...state.eliminated };
        if (remaining.length) map[qid] = remaining;
        else delete map[qid];
        if (Object.keys(map).length) state.eliminated = map;
        else delete state.eliminated;
      }
    }
    if (input.flagged === true && !state.flags.includes(qid)) state.flags.push(qid);
    if (input.flagged === false) state.flags = state.flags.filter((flag) => flag !== qid);
    if (input.check && !checked) {
      if (row.mode !== "study" || !question || !answerComplete(question, state.answers[qid])) {
        throw new FinalsError(question?.fields?.length ? "Complete every answer field before checking." : "Choose an answer before checking it.");
      }
      state.checked.push(qid);
    }
  }
  const writeTime = Date.now();
  if (row.deadline !== null && writeTime >= row.deadline + grace) return getAttempt(scope, row.id);
  const updated = await db().prepare(`
    UPDATE finals_attempts SET state=?,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NULL AND (deadline IS NULL OR deadline>?)
    RETURNING *
  `).bind(JSON.stringify(state), writeTime, row.id, scope.user, scope.course, row.revision, writeTime - grace).first<AttemptRow>();
  return updated ? view(updated, scope) : getAttempt(scope, row.id);
}

export async function pauseAttempt(scope: Scope, id: string, revision: number) {
  const row = await required(scope, id);
  if (row.submitted_at !== null) return view(row, scope);
  const state = parse(row);
  if (isPaused(state)) return view(row, scope);
  if (row.deadline === null) throw new FinalsError("Only timed attempts can be paused.", 400);
  const now = Date.now();
  if (now >= row.deadline) return getAttempt(scope, id);
  if (row.revision !== revision) return view(row, scope);
  state.pausedAt = now;
  state.pausedRemainingMs = Math.max(1000, row.deadline - now);
  const updated = await db().prepare(`
    UPDATE finals_attempts SET deadline=NULL,state=?,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NULL AND deadline IS NOT NULL AND deadline>?
    RETURNING *
  `).bind(JSON.stringify(state), now, row.id, scope.user, scope.course, row.revision, now).first<AttemptRow>();
  return updated ? view(updated, scope) : getAttempt(scope, row.id);
}

export async function resumeAttempt(scope: Scope, id: string, revision: number) {
  const row = await required(scope, id);
  if (row.submitted_at !== null) return view(row, scope);
  const state = parse(row);
  if (!isPaused(state)) return view(row, scope);
  if (row.revision !== revision) return view(row, scope);
  const now = Date.now();
  const nextDeadline = now + Math.max(1000, state.pausedRemainingMs ?? 1000);
  delete state.pausedAt;
  delete state.pausedRemainingMs;
  const updated = await db().prepare(`
    UPDATE finals_attempts SET deadline=?,state=?,updated_at=?,revision=revision+1
    WHERE id=? AND user_id=? AND course=? AND revision=? AND submitted_at IS NULL
    RETURNING *
  `).bind(nextDeadline, JSON.stringify(state), now, row.id, scope.user, scope.course, row.revision).first<AttemptRow>();
  return updated ? view(updated, scope) : getAttempt(scope, row.id);
}

export async function submitAttempt(scope: Scope, id: string, revision: number) {
  const row = await required(scope, id);
  if (row.revision !== revision && row.submitted_at === null && (row.deadline === null || row.deadline > Date.now()))
    throw new FinalsError("This attempt was updated on another device. Reload it before submitting.", 409);
  return view(await finalize(scope, row), scope);
}

export async function resultBrief(scope: Scope, attemptId?: string) {
  if (attemptId) {
    const result = await getAttempt(scope, attemptId);
    if (result.submittedAt === null) throw new FinalsError("Submit this exam before attaching its results.");
    return result.objectives;
  }
  const { records } = await reviewRecords(scope);
  return objectiveScores(scope.data.objectives, records.map(({ question, state }) => reviewQuestion(question, state)));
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
  const rows = await db().prepare(`SELECT * FROM finals_attempts WHERE course=? AND submitted_at IS NOT NULL
    AND id>? AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(state::jsonb->'questionIds') WHERE value=?)
    ORDER BY id LIMIT 26`).bind(course.id, cursor ?? "", publicHealthRepair.questionId)
    .all<AttemptRow & { user_id: string }>();
  const batch = rows.results.slice(0, 25);
  let updated = 0;
  for (const row of batch) {
    const next = await reconcileScore({ course: course.id, user: row.user_id, data: course.data }, row);
    if (next.revision !== row.revision) updated++;
  }
  return { updated, scanned: batch.length, next: rows.results.length > 25 ? batch.at(-1)?.id : null };
}
