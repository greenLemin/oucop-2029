import { z } from "zod";
import { findCourse, versionTitle } from "./catalog";
import { gradeAnswer, sanitizeAnswer } from "./answers";
import { db, FinalsError } from "./db";
import { applyQuestionCorrections } from "./question-grading";
import { reviewSubmissionStatements } from "./review-state";
import { isSameGuestAttempt } from "./guest-import-contract";
import type { AttemptState, Question } from "./types";

const uuid = z.string().uuid();
const answer = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const recordSchema = z.object({
  id: uuid,
  course: z.string().min(1).max(100),
  version: z.string().regex(/^V[1-9][0-9]?$/),
  mode: z.enum(["exam", "study"]),
  createdAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  deadline: z.number().int().positive().nullable(),
  submittedAt: z.number().int().positive().nullable(),
  answers: z.record(z.string().min(1).max(100), answer),
  flags: z.array(z.string().min(1).max(100)).max(100),
  checked: z.array(z.string().min(1).max(100)).max(100),
  cursor: z.number().int().nonnegative().max(999),
}).strict();
const batchSchema = z.object({ version: z.literal(1), records: z.array(recordSchema).min(1).max(20) }).strict();

type ImportRecord = z.infer<typeof recordSchema>;
type StoredAttempt = {
  id: string;
  course: string;
  version: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  score: number | null;
  state: string;
  review_synced: number;
};

function parseBody(value: unknown) {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest import is invalid.");
  if (new Set(parsed.data.records.map(({ id }) => id)).size !== parsed.data.records.length) {
    throw new FinalsError("This guest import contains duplicate records.");
  }
  return parsed.data.records;
}

function validRecord(record: ImportRecord) {
  const catalog = findCourse(record.course);
  const questions = catalog?.data.exams[record.version];
  if (!catalog || !questions?.length) throw new FinalsError("A guest record refers to an unavailable exam.", 422);
  const allowed = new Set(questions.map(({ id }) => id));
  if (Object.keys(record.answers).some((id) => !allowed.has(id)) ||
      [...record.flags, ...record.checked].some((id) => !allowed.has(id))) {
    throw new FinalsError("A guest record contains an unavailable question.", 422);
  }
  const answers: AttemptState["answers"] = {};
  for (const question of questions) {
    const supplied = record.answers[question.id];
    if (supplied === undefined) continue;
    const clean = sanitizeAnswer(question, supplied);
    if (clean === undefined) throw new FinalsError("A guest response does not match its question.", 422);
    answers[question.id] = clean;
  }
  const flags = [...new Set(record.flags)];
  const checked = [...new Set(record.checked)];
  const state: AttemptState = {
    questionIds: questions.map(({ id }) => id), answers, flags, checked,
    cursor: Math.min(record.cursor, questions.length - 1),
    requiredFields: Object.fromEntries(questions.map(({ id, fields }) => [id, fields?.map(({ id: field }) => field) ?? []])),
  };
  return { record, questions, state };
}

export async function importGuestRecords(userId: string, value: unknown) {
  const records = parseBody(value);
  const prepared = records.map(validRecord);
  const database = db();
  const now = Date.now();

  if (records.some(({ createdAt, updatedAt, submittedAt }) =>
    createdAt > now + 5 * 60_000 || updatedAt > now + 5 * 60_000 || (submittedAt !== null && submittedAt > now + 5 * 60_000))) {
    throw new FinalsError("A guest record contains an invalid timestamp.", 422);
  }

  const graded = await Promise.all(prepared.map(async (entry) => {
    if (entry.record.submittedAt === null) {
      return { ...entry, correctedQuestions: entry.questions as Question[], score: null as number | null };
    }
    const corrected = await applyQuestionCorrections({ user: userId, course: entry.record.course }, entry.questions as Question[]);
    const score = corrected.questions.filter((question) => gradeAnswer(question, entry.state.answers[question.id])).length;
    return { ...entry, correctedQuestions: corrected.questions, score };
  }));

  await database.batch(graded.flatMap(({ record, state, correctedQuestions, score }) => {
    const created = record.createdAt;
    const updated = record.updatedAt;
    const deadline = record.deadline;
    const submittedAt = record.submittedAt;
    const title = versionTitle(record.version);
    const insert = database.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .bind(record.id, userId, record.course, record.version, title,
        record.mode, created, updated, deadline, submittedAt, score, 0, JSON.stringify(state), submittedAt === null ? 0 : 2);
    if (submittedAt === null) return [insert];
    return [
      insert,
      ...reviewSubmissionStatements({ user: userId, course: record.course }, {
        id: record.id, submittedAt, isDueDrill: false, state, questions: correctedQuestions,
      }),
    ];
  }));

  const owned: StoredAttempt[] = [];
  for (let offset = 0; offset < records.length; offset += 50) {
    const ids = records.slice(offset, offset + 50).map(({ id }) => id);
    const result = await database.prepare(`SELECT id,course,version,mode,created_at,updated_at,deadline,submitted_at,score,state,review_synced
      FROM finals_attempts WHERE user_id=? AND id IN (${ids.map(() => "?").join(",")})`)
      .bind(userId, ...ids).all<StoredAttempt>();
    owned.push(...result.results);
  }
  const gradedById = new Map(graded.map((entry) => [entry.record.id, entry]));
  const compatible = new Map(owned.filter((row) => {
    const source = gradedById.get(row.id);
    return source && isSameGuestAttempt(row, source.record, source.state);
  }).map((row) => [row.id, row]));

  const repairWrites: import("@/db").Statement[] = [];
  for (const row of compatible.values()) {
    if (row.submitted_at === null) continue;
    const needsScoreRepair = row.score === null;
    const needsReviewSync = row.review_synced !== 1;
    if (!needsScoreRepair && !needsReviewSync) continue;
    const source = gradedById.get(row.id)!;
    if (needsScoreRepair) {
      repairWrites.push(database.prepare(`UPDATE finals_attempts SET score=? WHERE id=? AND user_id=? AND course=? AND submitted_at=? AND score IS NULL`)
        .bind(source.score, row.id, userId, row.course, row.submitted_at));
    }
    if (needsReviewSync) {
      repairWrites.push(...reviewSubmissionStatements({ user: userId, course: row.course }, {
        id: row.id, submittedAt: row.submitted_at, isDueDrill: false, state: source.state, questions: source.correctedQuestions,
      }));
    }
  }
  if (repairWrites.length) await database.batch(repairWrites);

  return { acknowledgedIds: records.map(({ id }) => id).filter((id) => compatible.has(id)) };
}

export function validateGuestImportBodySize(bytes: number) {
  if (bytes > 512_000) throw new FinalsError("This guest import is too large.", 413);
}
