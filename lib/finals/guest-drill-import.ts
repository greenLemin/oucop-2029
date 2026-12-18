import { submittedQuestions } from "./attempts";
import { z } from "zod";
import { drillPool, findCourse } from "./catalog";
import { applyQuestionCorrections } from "./question-grading";
import { gradeAnswer, sanitizeAnswer } from "./answers";
import { calculationImportItemSchema } from "./guest-drill-contract";
import { reconstructCalculationQuestion } from "./calculation-templates";
import { db, FinalsError, isFinalsError } from "./db";
import { guestAttemptId } from "./guest-import-contract";
import { dueDrillTitle } from "./review-constants";
import { reviewSubmissionStatements } from "./review-state";
import type { AttemptState, CourseData, Question } from "./types";

const answerSchema = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const common = z.object({
  id: z.string().uuid(), course: z.string().min(1).max(100), kind: z.enum(["catalog", "calculation"]),
  title: z.string().min(1).max(100), dueDrill: z.boolean().optional(), mode: z.enum(["exam", "study"]),
  createdAt: z.number().int().positive(), updatedAt: z.number().int().positive(), deadline: z.number().int().positive().nullable(),
  submittedAt: z.number().int().positive().nullable(), answers: z.record(z.string().min(1).max(100), answerSchema),
  flags: z.array(z.string().min(1).max(100)).max(20), checked: z.array(z.string().min(1).max(100)).max(20),
  cursor: z.number().int().nonnegative().max(9),
}).strict();
const catalogRecordSchema = common.extend({ kind: z.literal("catalog"), questionIds: z.array(z.string().min(1).max(100)).min(1).max(10) }).strict();
const calculationRecordSchema = common.extend({ kind: z.literal("calculation"), calculations: z.array(calculationImportItemSchema).min(1).max(10) }).strict();
const reviewRecordSchema = common.extend({
  kind: z.literal("review"), mode: z.literal("study"), deadline: z.null(),
  questionIds: z.array(z.string().min(1).max(100)).min(1).max(200),
  reviewSources: z.array(z.string().uuid()).min(1).max(200),
  cursor: z.number().int().nonnegative().max(199),
  flags: z.array(z.string().min(1).max(100)).max(200), checked: z.array(z.string().min(1).max(100)).max(200),
}).strict();
const batchSchema = z.object({ version: z.literal(1), records: z.array(z.discriminatedUnion("kind", [catalogRecordSchema, calculationRecordSchema, reviewRecordSchema])).min(1).max(20) }).strict();
type RecordInput = z.infer<typeof batchSchema>["records"][number];

type StoredAttempt = {
  id: string; user_id: string; course: string; version: string | null; custom_exam_id: string | null; title: string; mode: string;
  created_at: number; updated_at: number; deadline: number | null; submitted_at: number | null; score: number | null; state: string; review_synced: number;
};

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map((key) => JSON.stringify(key) + ":" + stable(record[key])).join(",") + "}";
}

function comparableState(state: AttemptState): string {
  const copy = { ...state };
  delete copy.gradingRevisions;
  return stable(copy);
}

function isCompatibleDrillRow(
  stored: StoredAttempt | undefined,
  userId: string,
  course: string,
  record: RecordInput,
  state: AttemptState,
) {
  return Boolean(stored && stored.user_id === userId && stored.course === course && stored.version === null &&
    stored.custom_exam_id === null && stored.title === record.title && stored.mode === record.mode &&
    stored.created_at === record.createdAt && stored.updated_at === record.updatedAt && stored.deadline === record.deadline &&
    stored.submitted_at === record.submittedAt && comparableState(JSON.parse(stored.state) as AttemptState) === comparableState(state));
}

async function resolveReviewSource(scope: { course: string; user: string; data: CourseData }, sourceId: string) {
  const derivedId = await guestAttemptId(scope.user, sourceId);
  try {
    return await submittedQuestions(scope, derivedId);
  } catch (error) {
    if (derivedId === sourceId || !isFinalsError(error) || error.status !== 404) throw error;
    return submittedQuestions(scope, sourceId);
  }
}

function parseBody(value: unknown): RecordInput[] {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest drill import is invalid.");
  const records = parsed.data.records;
  if (new Set(records.map(({ id }) => id)).size !== records.length) throw new FinalsError("This guest import contains duplicate records.");
  return records;
}

async function prepareRecord(record: RecordInput, userId: string) {
  const catalog = findCourse(record.course);
  if (!catalog) throw new FinalsError("A guest drill refers to an unavailable course.", 422);
  let questions: Question[];
  if (record.kind === "review") {
    const ids = [...new Set(record.reviewSources)];
    if (record.reviewSources.length !== record.questionIds.length || ids.length > 15 || (ids.length > 1 && record.questionIds.length > 15))
      throw new FinalsError("Invalid review session sources.", 422);
    const scope = { course: catalog.id, user: userId, data: catalog.data };
    const sources = new Map(await Promise.all(ids.map(async id => [id, await resolveReviewSource(scope, id)] as const)));
    questions = record.questionIds.map((qid, index) => {
      const question = sources.get(record.reviewSources[index])?.find(q => q.id === qid);
      if (!question) throw new FinalsError("Review question missing from the original session.", 422);
      return { ...question, number: index + 1 };
    });
  } else if (record.kind === "catalog") {
    if (new Set(record.questionIds).size !== record.questionIds.length) throw new FinalsError("A guest drill contains duplicate questions.", 422);
    const bank = new Map(drillPool(catalog.data).map((question) => [question.id, question]));
    const originals = record.questionIds.map((id) => bank.get(id));
    if (originals.some((question) => !question)) throw new FinalsError("A guest drill contains an unavailable question.", 422);
    questions = originals as Question[];
  } else {
    if (new Set(record.calculations.map(({ id }) => id)).size !== record.calculations.length)
      throw new FinalsError("A calculation drill contains duplicate questions.", 422);
    try {
      questions = record.calculations.map((item, index) => reconstructCalculationQuestion(record.course, item, catalog.data, index + 1));
    } catch (error) {
      throw new FinalsError(error instanceof Error ? error.message : "A calculation drill is invalid.", 422);
    }
  }
  const questionIds = questions.map(({ id }) => id);
  if (questionIds.length === 0 || new Set(questionIds).size !== questionIds.length || record.cursor >= questions.length)
    throw new FinalsError("A guest drill cursor or question list is invalid.", 422);
  const allowed = new Set(questionIds);
  if (Object.keys(record.answers).some((id) => !allowed.has(id)) || [...record.flags, ...record.checked].some((id) => !allowed.has(id)) ||
      new Set(record.flags).size !== record.flags.length || new Set(record.checked).size !== record.checked.length)
    throw new FinalsError("A guest drill refers to an unavailable question.", 422);
  if (record.createdAt > record.updatedAt || record.createdAt > Date.now() + 5 * 60_000 || record.updatedAt > Date.now() + 5 * 60_000 ||
      record.submittedAt !== null && (record.submittedAt < record.createdAt || record.submittedAt > record.updatedAt || record.submittedAt > Date.now() + 5 * 60_000) ||
      record.deadline !== null && record.deadline <= record.createdAt)
    throw new FinalsError("A guest drill contains an invalid timestamp.", 422);
  const corrected = await applyQuestionCorrections({ user: userId, course: catalog.id }, questions);
  const answers: AttemptState["answers"] = {};
  for (const [id, supplied] of Object.entries(record.answers)) {
    const question = corrected.questions.find(({ id: qid }) => qid === id);
    const clean = question && sanitizeAnswer(question, supplied);
    if (!clean) throw new FinalsError("A guest response does not match its question.", 422);
    answers[id] = clean;
  }
  const score = record.submittedAt === null
    ? null
    : corrected.questions.filter((question) => gradeAnswer(question, answers[question.id])).length;
  const state: AttemptState = {
    questionIds, answers, flags: [...record.flags], checked: [...record.checked], cursor: record.cursor,
    requiredFields: Object.fromEntries(corrected.questions.map(({ id, fields }) => [id, fields?.map(({ id: field }) => field) ?? []])),
    ...(record.kind !== "catalog" ? { snapshot: corrected.questions } : {}),
    ...(record.submittedAt !== null && Object.keys(corrected.revisions).length ? { gradingRevisions: corrected.revisions } : {}),
  };
  const targetId = await guestAttemptId(userId, record.id);
  return { targetId, record, catalog, questions: corrected.questions, state, score };
}

export async function importGuestDrillRecords(userId: string, value: unknown) {
  const records = parseBody(value);
  const prepared = await Promise.all(records.map((record) => prepareRecord(record, userId)));
  const database = db();
  const now = Date.now();
  if (records.some(({ createdAt, updatedAt }) => createdAt > now + 5 * 60_000 || updatedAt > now + 5 * 60_000))
    throw new FinalsError("A guest drill contains an invalid timestamp.", 422);

  // Legacy imports stored rows under the raw browser UUID. Only migrate rows owned by this user
  // that still match the incoming drill, so retries repair them instead of creating duplicates.
  const legacyIds = prepared.filter(({ targetId, record }) => targetId !== record.id).map(({ record }) => record.id);
  const legacyRows = legacyIds.length
    ? (await database.prepare(`SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,state,review_synced
        FROM finals_attempts WHERE user_id=? AND id IN (${legacyIds.map(() => "?").join(",")})`)
        .bind(userId, ...legacyIds).all<StoredAttempt>()).results
    : [];
  const legacyById = new Map(legacyRows.map((row) => [row.id, row]));

  const writes: import("@/db").Statement[] = [];
  for (const entry of prepared) {
    const { targetId, record, catalog, state, score } = entry;
    if (targetId !== record.id) {
      const legacy = legacyById.get(record.id);
      if (legacy && isCompatibleDrillRow(legacy, userId, catalog.id, record, state)) {
        const reviewSynced = record.submittedAt === null ? 0 : 2;
        writes.push(
          database.prepare(`UPDATE finals_attempts SET id=?,score=?,state=?,review_synced=CASE WHEN review_synced=1 THEN 1 ELSE ? END
            WHERE id=? AND user_id=? AND course=? AND NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=?)`)
            .bind(targetId, score, JSON.stringify(state), reviewSynced, record.id, userId, catalog.id, targetId),
          database.prepare(`UPDATE finals_review_state SET attempt_id=?
            WHERE user_id=? AND course=? AND attempt_id=? AND NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=? AND user_id=?)`)
            .bind(targetId, userId, catalog.id, record.id, record.id, userId),
          database.prepare(`UPDATE finals_review_state SET last_submission_id=?
            WHERE user_id=? AND course=? AND last_submission_id=? AND NOT EXISTS (SELECT 1 FROM finals_attempts WHERE id=? AND user_id=?)`)
            .bind(targetId, userId, catalog.id, record.id, record.id, userId),
        );
      }
    }
    const title = record.title;
    writes.push(database.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .bind(targetId, userId, catalog.id, null, null, title, record.mode, record.createdAt, record.updatedAt, record.deadline,
        record.submittedAt, score, 0, JSON.stringify(state), record.submittedAt === null ? 0 : 2));
  }
  await database.batch(writes);

  const acknowledgedIds: string[] = [];
  const pendingReview: Array<{ course: string; id: string; submittedAt: number; isDueDrill: boolean; state: AttemptState; questions: Question[] }> = [];
  for (const entry of prepared) {
    const { targetId, record, catalog, state, questions } = entry;
    const stored = await database.prepare(`SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,
      submitted_at,score,state,review_synced FROM finals_attempts WHERE id=? AND user_id=?`)
      .bind(targetId, userId).first<StoredAttempt>();
    if (!isCompatibleDrillRow(stored ?? undefined, userId, catalog.id, record, state)) continue;
    if (record.submittedAt !== null && stored!.review_synced !== 1) {
      pendingReview.push({
        course: catalog.id, id: targetId, submittedAt: record.submittedAt,
        isDueDrill: record.dueDrill === true || record.title === dueDrillTitle, state, questions,
      });
    }
    acknowledgedIds.push(record.id);
  }
  pendingReview.sort((a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id));
  const reviewWrites = pendingReview.flatMap(({ course, id, submittedAt, isDueDrill, state, questions }) =>
    reviewSubmissionStatements({ user: userId, course }, { id, submittedAt, isDueDrill, state, questions }));
  if (reviewWrites.length) await database.batch(reviewWrites);
  return { acknowledgedIds };
}
