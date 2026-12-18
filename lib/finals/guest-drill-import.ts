import { submittedQuestions } from "./attempts";
import { z } from "zod";
import { drillPool, findCourse } from "./catalog";
import { applyQuestionCorrections } from "./question-grading";
import { gradeAnswer, sanitizeAnswer } from "./answers";
import { calculationImportItemSchema } from "./guest-drill-contract";
import { reconstructCalculationQuestion } from "./calculation-templates";
import { db, FinalsError, isFinalsError } from "./db";
import { formatStableUuid, scopedGuestAttemptId } from "./guest-import";
import { reviewSubmissionStatements } from "./review-state";
import type { AttemptState, Question } from "./types";

const answerSchema = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const common = z.object({
  id: z.string().uuid(), course: z.string().min(1).max(100), kind: z.enum(["catalog", "calculation"]),
  title: z.string().min(1).max(100), mode: z.enum(["exam", "study"]),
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
const batchSchema = z.object({
  version: z.literal(1),
  records: z.array(z.discriminatedUnion("kind", [catalogRecordSchema, calculationRecordSchema, reviewRecordSchema])).min(1).max(20),
  sourceIds: z.record(z.string().uuid(), z.string().uuid()).optional(),
}).strict();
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

export async function scopedGuestDrillId(userId: string, sourceId: string) {
  return formatStableUuid(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId + "\0guest-drill-v1\0" + sourceId)));
}

function parseBody(value: unknown): { records: RecordInput[]; sourceIds?: Record<string, string> } {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest drill import is invalid.");
  const records = parsed.data.records;
  if (new Set(records.map(({ id }) => id)).size !== records.length) throw new FinalsError("This guest import contains duplicate records.");
  return { records, sourceIds: parsed.data.sourceIds };
}

async function resolveReviewSource(
  scope: Parameters<typeof submittedQuestions>[0],
  userId: string,
  sourceId: string,
  mappedId?: string,
) {
  const candidates = new Set<string>();
  if (mappedId) candidates.add(mappedId);
  candidates.add(await scopedGuestAttemptId(userId, sourceId));
  candidates.add(await scopedGuestDrillId(userId, sourceId));
  candidates.add(sourceId);
  for (const candidate of candidates) {
    try {
      return await submittedQuestions(scope, candidate);
    } catch (error) {
      if (isFinalsError(error) && error.status === 404) continue;
      throw error;
    }
  }
  throw new FinalsError("This attempt could not be found.", 404);
}

async function prepareRecord(record: RecordInput, userId: string, sourceIds?: Record<string, string>) {
  const catalog = findCourse(record.course);
  if (!catalog) throw new FinalsError("A guest drill refers to an unavailable course.", 422);
  let questions: Question[];
  if (record.kind === "review") {
    const ids = [...new Set(record.reviewSources)];
    if (record.reviewSources.length !== record.questionIds.length || ids.length > 15 || (ids.length > 1 && record.questionIds.length > 15))
      throw new FinalsError("Invalid review session sources.", 422);
    const scope = { course: catalog.id, user: userId, data: catalog.data };
    const sources = new Map(await Promise.all(ids.map(async id => [id, await resolveReviewSource(scope, userId, id, sourceIds?.[id])] as const)));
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
  const state: AttemptState = {
    questionIds, answers, flags: [...record.flags], checked: [...record.checked], cursor: record.cursor,
    requiredFields: Object.fromEntries(corrected.questions.map(({ id, fields }) => [id, fields?.map(({ id: field }) => field) ?? []])),
    ...(record.kind !== "catalog" ? { snapshot: corrected.questions } : {}),
  };
  return { record, attemptId: await scopedGuestDrillId(userId, record.id), catalog, questions: corrected.questions, state };
}

export async function importGuestDrillRecords(userId: string, value: unknown) {
  const { records, sourceIds } = parseBody(value);
  const prepared = await Promise.all(records.map((record) => prepareRecord(record, userId, sourceIds)));
  const database = db();
  const now = Date.now();
  if (records.some(({ createdAt, updatedAt }) => createdAt > now + 5 * 60_000 || updatedAt > now + 5 * 60_000))
    throw new FinalsError("A guest drill contains an invalid timestamp.", 422);

  await database.batch(prepared.map(({ record, attemptId, catalog, state }) => {
    const title = record.title;
    const score = record.submittedAt === null ? null : 0;
    return database.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .bind(attemptId, userId, catalog.id, null, null, title, record.mode, record.createdAt, record.updatedAt, record.deadline,
        record.submittedAt, score, 0, JSON.stringify(state), record.submittedAt === null ? 0 : 2);
  }));

  const acknowledgedIds: string[] = [];
  const importedIds: Record<string, string> = {};
  const reviewWrites: import("@/db").Statement[] = [];
  for (const entry of prepared) {
    const { record, attemptId, catalog, state, questions } = entry;
    const stored = await database.prepare(`SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,
      submitted_at,score,state,review_synced FROM finals_attempts WHERE id=? AND user_id=?`)
      .bind(attemptId, userId).first<StoredAttempt>();
    if (!stored || stored.course !== catalog.id || stored.version !== null || stored.custom_exam_id !== null || stored.title !== record.title ||
      stored.mode !== record.mode || stored.created_at !== record.createdAt || stored.updated_at !== record.updatedAt || stored.deadline !== record.deadline ||
      stored.submitted_at !== record.submittedAt || stable(JSON.parse(stored.state)) !== stable(state)) continue;
    if (record.submittedAt !== null) {
      const score = questions.filter((question) => gradeAnswer(question, state.answers[question.id])).length;
      await database.prepare("UPDATE finals_attempts SET score=? WHERE id=? AND user_id=? AND submitted_at=?")
        .bind(score, attemptId, userId, record.submittedAt).run();
      if (stored.review_synced !== 1) reviewWrites.push(...reviewSubmissionStatements({ user: userId, course: catalog.id }, {
        id: attemptId, submittedAt: record.submittedAt, isDueDrill: false, state, questions,
      }));
    }
    acknowledgedIds.push(record.id);
    importedIds[record.id] = attemptId;
  }
  if (reviewWrites.length) await database.batch(reviewWrites);
  return { acknowledgedIds, importedIds };
}
