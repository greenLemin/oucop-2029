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

export function formatStableUuid(value: ArrayBuffer) {
  const digest = new Uint8Array(value);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function scopedGuestAttemptId(userId: string, sourceId: string) {
  return formatStableUuid(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(userId + "\0guest-attempt-v1\0" + sourceId)));
}

export async function importGuestRecords(userId: string, value: unknown) {
  const records = parseBody(value);
  const prepared = await Promise.all(records.map(async (record) => ({
    ...validRecord(record),
    attemptId: await scopedGuestAttemptId(userId, record.id),
  })));
  const database = db();
  const now = Date.now();

  if (records.some(({ createdAt, updatedAt, submittedAt }) =>
    createdAt > now + 5 * 60_000 || updatedAt > now + 5 * 60_000 || (submittedAt !== null && submittedAt > now + 5 * 60_000))) {
    throw new FinalsError("A guest record contains an invalid timestamp.", 422);
  }

  await database.batch(prepared.map(({ record, attemptId, state }) => {
    const created = record.createdAt;
    const updated = record.updatedAt;
    const deadline = record.deadline;
    const submittedAt = record.submittedAt;
    const title = versionTitle(record.version);
    return database.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
      .bind(attemptId, userId, record.course, record.version, title,
        record.mode, created, updated, deadline, submittedAt, null, 0, JSON.stringify(state), submittedAt === null ? 0 : 2);
  }));

  const owned: StoredAttempt[] = [];
  for (let offset = 0; offset < prepared.length; offset += 50) {
    const ids = prepared.slice(offset, offset + 50).map(({ attemptId }) => attemptId);
    const result = await database.prepare(`SELECT id,course,version,mode,created_at,updated_at,deadline,submitted_at,state,review_synced
      FROM finals_attempts WHERE user_id=? AND id IN (${ids.map(() => "?").join(",")})`)
      .bind(userId, ...ids).all<StoredAttempt>();
    owned.push(...result.results);
  }
  const preparedByAttemptId = new Map(prepared.map((entry) => [entry.attemptId, entry]));
  const compatible = new Map(owned.filter((row) => {
    const source = preparedByAttemptId.get(row.id);
    return source && isSameGuestAttempt(row, { ...source.record, id: source.attemptId }, source.state);
  }).map((row) => [row.id, row]));

  const reviewWrites = [];
  for (const row of compatible.values()) {
    if (row.submitted_at === null || row.review_synced === 1) continue;
    const source = preparedByAttemptId.get(row.id)!;
    const state = JSON.parse(row.state) as AttemptState;
    const corrected = await applyQuestionCorrections({ user: userId, course: row.course }, source.questions as Question[]);
    const score = corrected.questions.filter((question) => gradeAnswer(question, state.answers[question.id])).length;
    await database.prepare(`UPDATE finals_attempts SET score=?,review_synced=2 WHERE id=? AND user_id=? AND course=? AND submitted_at=?`)
      .bind(score, row.id, userId, row.course, row.submitted_at).run();
    reviewWrites.push(...reviewSubmissionStatements({ user: userId, course: row.course }, {
      id: row.id, submittedAt: row.submitted_at, isDueDrill: false, state, questions: corrected.questions,
    }));
  }
  if (reviewWrites.length) await database.batch(reviewWrites);

  const acknowledgedIds: string[] = [];
  const importedIds: Record<string, string> = {};
  for (const { record, attemptId } of prepared) {
    if (!compatible.has(attemptId)) continue;
    acknowledgedIds.push(record.id);
    importedIds[record.id] = attemptId;
  }
  return { acknowledgedIds, importedIds };
}

export function validateGuestImportBodySize(bytes: number) {
  if (bytes > 512_000) throw new FinalsError("This guest import is too large.", 413);
}
