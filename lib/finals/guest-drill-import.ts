import { submittedQuestionsBatch, type ReviewSourceLookup } from "./attempts";
import { z } from "zod";
import { findCourse, loadDrillPool, runWithCatalogRequestScope } from "./catalog";
import { applyQuestionCorrections, correctionsMap, questionCorrectionsStatement } from "./question-grading";
import type { ActiveCorrection, Corrections } from "./question-grading";
import { gradeAnswer, sanitizeAnswer } from "./answers";
import { calculationImportItemSchema, isSameGuestDrill } from "./guest-drill-contract";
import { reconstructCalculationQuestion } from "./calculation-templates";
import { db, FinalsError } from "./db";
import { guestAttemptId } from "./guest-import-contract";
import { buildLegacyAttemptMigrationStatements } from "./guest-legacy-migration";
import type { AttemptState, Question } from "./types";

const answerSchema = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const common = z.strictObject({
  id: z.uuid(), course: z.string().min(1).max(100), kind: z.enum(["catalog", "calculation"]),
  title: z.string().min(1).max(100), dueDrill: z.boolean().optional(), mode: z.enum(["exam", "study"]),
  createdAt: z.number().int().positive(), updatedAt: z.number().int().positive(), deadline: z.number().int().positive().nullable(),
  submittedAt: z.number().int().positive().nullable(), answers: z.record(z.string().min(1).max(100), answerSchema),
  flags: z.array(z.string().min(1).max(100)).max(20), checked: z.array(z.string().min(1).max(100)).max(20),
  cursor: z.number().int().nonnegative().max(9),
});
const catalogRecordSchema = common.extend({ kind: z.literal("catalog"), questionIds: z.array(z.string().min(1).max(100)).min(1).max(10) });
const calculationRecordSchema = common.extend({ kind: z.literal("calculation"), calculations: z.array(calculationImportItemSchema).min(1).max(10) });
const reviewRecordSchema = common.extend({
  kind: z.literal("review"), mode: z.literal("study"), deadline: z.null(),
  questionIds: z.array(z.string().min(1).max(100)).min(1).max(200),
  reviewSources: z.array(z.uuid()).min(1).max(200),
  cursor: z.number().int().nonnegative().max(199),
  flags: z.array(z.string().min(1).max(100)).max(200), checked: z.array(z.string().min(1).max(100)).max(200),
});
const batchSchema = z.strictObject({ version: z.literal(1), records: z.array(z.discriminatedUnion("kind", [catalogRecordSchema, calculationRecordSchema, reviewRecordSchema])).min(1).max(20) });
export const MAX_BATCH_REVIEW_SOURCES = 20;
type RecordInput = z.infer<typeof batchSchema>["records"][number];
type CourseCatalog = NonNullable<ReturnType<typeof findCourse>>;

type StoredAttempt = {
  id: string; user_id: string; course: string; version: string | null; custom_exam_id: string | null; title: string; mode: string;
  created_at: number; updated_at: number; deadline: number | null; submitted_at: number | null; score: number | null; revision: number; state: string; review_synced: number;
};

function parseBody(value: unknown): RecordInput[] {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest drill import is invalid.");
  const records = parsed.data.records;
  if (new Set(records.map(({ id }) => id)).size !== records.length) throw new FinalsError("This guest import contains duplicate records.");
  return records;
}

function prevalidateRecord(record: RecordInput, now: number) {
  const catalog = findCourse(record.course);
  if (!catalog) throw new FinalsError("A guest drill refers to an unavailable course.", 422);
  let uniqueReviewSources: string[] = [];
  if (record.kind === "review") {
    uniqueReviewSources = [...new Set(record.reviewSources)];
    if (record.reviewSources.length !== record.questionIds.length || uniqueReviewSources.length > 15 || (uniqueReviewSources.length > 1 && record.questionIds.length > 15))
      throw new FinalsError("Invalid review session sources.", 422);
  } else if (record.kind === "catalog") {
    if (new Set(record.questionIds).size !== record.questionIds.length) throw new FinalsError("A guest drill contains duplicate questions.", 422);
  } else {
    if (new Set(record.calculations.map(({ id }) => id)).size !== record.calculations.length)
      throw new FinalsError("A calculation drill contains duplicate questions.", 422);
  }
  if (record.createdAt > record.updatedAt || record.createdAt > now + 5 * 60_000 || record.updatedAt > now + 5 * 60_000 ||
      record.submittedAt !== null && (record.submittedAt < record.createdAt || record.submittedAt > record.updatedAt || record.submittedAt > now + 5 * 60_000) ||
      record.deadline !== null && record.deadline <= record.createdAt)
    throw new FinalsError("A guest drill contains an invalid timestamp.", 422);
  return { record, catalog, uniqueReviewSources };
}

async function validateRecord(
  prevalidated: { record: RecordInput; catalog: CourseCatalog; uniqueReviewSources: string[] },
  userId: string,
  reviewSourcesByCourse: ReadonlyMap<string, ReadonlyMap<string, Question[]>>,
) {
  const { record, catalog } = prevalidated;
  let questions: Question[];
  if (record.kind === "review") {
    const sources = reviewSourcesByCourse.get(catalog.id);
    questions = record.questionIds.map((qid, index) => {
      const question = sources?.get(record.reviewSources[index])?.find(q => q.id === qid);
      if (!question) throw new FinalsError("Review question missing from the original session.", 422);
      return { ...question, number: index + 1 };
    });
  } else if (record.kind === "catalog") {
    const bank = new Map((await loadDrillPool(catalog.id, catalog.data)).map((question) => [question.id, question]));
    const originals = record.questionIds.map((id) => bank.get(id));
    if (originals.some((question) => !question)) throw new FinalsError("A guest drill contains an unavailable question.", 422);
    questions = originals as Question[];
  } else {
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
  const targetId = await guestAttemptId(userId, record.id);
  return { targetId, record, catalog, questions, questionIds };
}

async function prepareRecord(
  validated: Awaited<ReturnType<typeof validateRecord>>,
  userId: string,
  corrections: Corrections,
) {
  const { targetId, record, catalog, questions, questionIds } = validated;
  const corrected = await applyQuestionCorrections({ user: userId, course: catalog.id }, questions, corrections);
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
    ...(record.dueDrill ? { dueDrill: true } : {}),
  };
  return { targetId, record, catalog, questions: corrected.questions, state, score };
}

export async function importGuestDrillRecords(userId: string, value: unknown) {
  const records = parseBody(value);
  const now = Date.now();
  const prevalidated = records.map((record) => prevalidateRecord(record, now));

  const reviewLookupEntries = new Map<string, { course: string; data: CourseCatalog["data"]; sourceId: string }>();
  for (const { catalog, uniqueReviewSources } of prevalidated) {
    for (const sourceId of uniqueReviewSources) {
      const key = `${catalog.id}\0${sourceId}`;
      if (!reviewLookupEntries.has(key)) {
        reviewLookupEntries.set(key, { course: catalog.id, data: catalog.data, sourceId });
      }
    }
  }
  if (prevalidated.length > 1 && reviewLookupEntries.size > MAX_BATCH_REVIEW_SOURCES) {
    throw new FinalsError("Too many review sources in a single batch.", 422);
  }

  const validated = await runWithCatalogRequestScope(async () => {
    const reviewLookups: ReviewSourceLookup[] = await Promise.all(
      [...reviewLookupEntries.values()].map(async (entry) => ({
        ...entry,
        derivedId: await guestAttemptId(userId, entry.sourceId),
      })),
    );
    const reviewSourcesByCourse = reviewLookups.length
      ? await submittedQuestionsBatch(userId, reviewLookups)
      : new Map<string, Map<string, Question[]>>();
    return Promise.all(prevalidated.map((entry) => validateRecord(entry, userId, reviewSourcesByCourse)));
  });

  const database = db();

  // Preload question corrections once per distinct course alongside the legacy row lookup in one RPC.
  const distinctCourses = [...new Set(validated.map(({ catalog }) => catalog.id))];
  const legacyIds = validated.filter(({ targetId, record }) => targetId !== record.id).map(({ record }) => record.id);
  const legacyStatements: import("@/db").Statement[] = [];
  for (let offset = 0; offset < legacyIds.length; offset += 50) {
    const chunk = legacyIds.slice(offset, offset + 50);
    legacyStatements.push(
      database.prepare(`SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced
        FROM finals_attempts WHERE user_id=? AND id IN (${chunk.map(() => "?").join(",")})`)
        .bind(userId, ...chunk),
    );
  }
  const readStatements = [
    ...distinctCourses.map((course) => questionCorrectionsStatement({ user: userId, course })),
    ...legacyStatements,
  ];
  const readResults = await database.batch(readStatements);
  const correctionsByCourse = new Map<string, Corrections>(
    distinctCourses.map((course, index) => [
      course,
      correctionsMap(readResults[index].results as unknown as ActiveCorrection[]),
    ]),
  );
  // Legacy imports stored rows under the raw browser UUID. Only migrate rows owned by this user
  // that still match the incoming drill; guard every write with the selected row version so a
  // concurrent save, submit, or expiry finalization is never overwritten.
  const legacyRows: StoredAttempt[] = [];
  for (let index = distinctCourses.length; index < readResults.length; index++) {
    legacyRows.push(...(readResults[index].results as unknown as StoredAttempt[]));
  }
  const legacyById = new Map(legacyRows.map((row) => [row.id, row]));

  const prepared = await Promise.all(
    validated.map((entry) => prepareRecord(entry, userId, correctionsByCourse.get(entry.catalog.id) ?? new Map())),
  );

  const writes: import("@/db").Statement[] = [];
  const conflictedLegacyIds = new Set<string>();
  for (const entry of prepared) {
    const { targetId, record, catalog, state, score } = entry;
    const serializedState = JSON.stringify(state);
    const legacy = targetId === record.id ? undefined : legacyById.get(record.id);
    if (legacy) {
      if (legacy.user_id === userId && isSameGuestDrill(legacy, { ...record, course: catalog.id }, state, record.id)) {
        writes.push(...buildLegacyAttemptMigrationStatements(database, {
          userId,
          course: catalog.id,
          legacyId: record.id,
          targetId,
          legacyRevision: legacy.revision,
          legacyState: legacy.state,
          legacySubmittedAt: legacy.submitted_at,
          recordSubmittedAt: record.submittedAt,
          score,
          serializedState,
        }));
      } else {
        conflictedLegacyIds.add(targetId);
      }
    } else {
      const title = record.title;
      writes.push(database.prepare(`INSERT INTO finals_attempts
        (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .bind(targetId, userId, catalog.id, null, null, title, record.mode, record.createdAt, record.updatedAt, record.deadline,
          record.submittedAt, score, 0, serializedState, record.submittedAt === null ? 0 : 2));
    }
  }
  await database.batch(writes);

  const verifyIds = prepared
    .filter(({ targetId }) => !conflictedLegacyIds.has(targetId))
    .map(({ targetId }) => targetId);
  const storedRows: StoredAttempt[] = [];
  if (verifyIds.length) {
    const verifyStatements: import("@/db").Statement[] = [];
    for (let offset = 0; offset < verifyIds.length; offset += 50) {
      const chunk = verifyIds.slice(offset, offset + 50);
      verifyStatements.push(
        database.prepare(`SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,
          submitted_at,score,revision,state,review_synced FROM finals_attempts WHERE user_id=? AND id IN (${chunk.map(() => "?").join(",")})`)
          .bind(userId, ...chunk),
      );
    }
    const verifyResults = await database.batch<StoredAttempt>(verifyStatements);
    for (const { results } of verifyResults) storedRows.push(...results);
  }
  const storedById = new Map(storedRows.map((row) => [row.id, row]));

  const acknowledgedIds: string[] = [];
  const attemptIdMap: Record<string, string> = {};
  for (const entry of prepared) {
    const { targetId, record, catalog, state } = entry;
    if (conflictedLegacyIds.has(targetId)) continue;
    const stored = storedById.get(targetId);
    if (!stored || stored.user_id !== userId || !isSameGuestDrill(stored, { ...record, course: catalog.id }, state, targetId)) continue;
    acknowledgedIds.push(record.id);
    attemptIdMap[record.id] = targetId;
  }
  return { acknowledgedIds, attemptIdMap };
}
