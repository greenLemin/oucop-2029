import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { validateSettings } from "@/lib/finals/custom-generator";
import { serializeDedup, serializeSummary, type BuildState } from "@/lib/finals/custom-store";
import { gradeAnswer, sanitizeAnswer } from "@/lib/finals/answers";
import { db, errorResponse, FinalsError, json, requireApiUser } from "@/lib/finals/db";
import { readBoundedJson } from "@/lib/finals/request-body";
import { verifyGuestExamArtifactWithToken } from "@/lib/finals/guest-ai";
import { stableUuidV5 } from "@/lib/finals/guest-import-utils";
import type { AttemptState } from "@/lib/finals/types";

export const dynamic = "force-dynamic";
const answerSchema = z.union([z.enum(["A", "B", "C", "D", "E"]), z.record(z.string().min(1).max(40), z.string().max(140))]);
const attemptSchema = z.strictObject({
  id: z.uuid(), guestAIId: z.uuid(), mode: z.enum(["exam", "study"]),
  createdAt: z.number().int().positive(), updatedAt: z.number().int().positive(),
  deadline: z.number().int().positive().nullable(), submittedAt: z.number().int().positive().nullable(),
  answers: z.record(z.string().min(1).max(100), answerSchema),
  flags: z.array(z.string().min(1).max(100)).max(100),
  checked: z.array(z.string().min(1).max(100)).max(100), cursor: z.number().int().nonnegative().max(999),
});
const importBodySchema = z.strictObject({
  artifact: z.string().min(1).max(1_400_000),
  attempts: z.array(attemptSchema).max(20).optional(),
  title: z.string().trim().min(1).max(80).optional(),
});

type StoredAttempt = {
  id: string;
  user_id: string;
  course: string;
  version: string | null;
  custom_exam_id: string | null;
  mode: string;
  created_at: number;
  updated_at: number;
  deadline: number | null;
  submitted_at: number | null;
  score: number | null;
  state: string;
};

type ImportedAttemptParity = {
  id: string;
  mode: string;
  createdAt: number;
  updatedAt: number;
  deadline: number | null;
  submittedAt: number | null;
  score: number | null;
  state: AttemptState;
};

function canonicalAnswer(answer: unknown) {
  if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    return Object.fromEntries(
      Object.entries(answer as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return answer;
}

function canonicalAttemptState(state: AttemptState) {
  const requiredFields = state.requiredFields && typeof state.requiredFields === "object" && !Array.isArray(state.requiredFields)
    ? Object.fromEntries(Object.entries(state.requiredFields).sort(([a], [b]) => a.localeCompare(b)))
    : state.requiredFields;
  return JSON.stringify({
    questionIds: state.questionIds,
    answers: Object.fromEntries(
      Object.entries(state.answers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([qid, value]) => [qid, canonicalAnswer(value)]),
    ),
    flags: [...state.flags].sort(),
    checked: [...state.checked].sort(),
    cursor: state.cursor,
    requiredFields,
  });
}

function parseCanonicalAttemptState(raw: string): string | null {
  try {
    const parsed = JSON.parse(raw) as Partial<AttemptState> | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.questionIds) ||
      !parsed.answers || typeof parsed.answers !== "object" || Array.isArray(parsed.answers) ||
      !Array.isArray(parsed.flags) || !Array.isArray(parsed.checked) || typeof parsed.cursor !== "number") {
      return null;
    }
    return canonicalAttemptState(parsed as AttemptState);
  } catch {
    return null;
  }
}

function isAcknowledgedGuestAIAttempt(
  stored: StoredAttempt | undefined,
  imported: ImportedAttemptParity,
  userId: string,
  course: string,
  examId: string,
) {
  if (!stored || stored.id !== imported.id || stored.user_id !== userId || stored.course !== course ||
    stored.version !== null || stored.custom_exam_id !== examId) {
    return false;
  }
  if (stored.updated_at > imported.updatedAt) {
    return imported.submittedAt === null || stored.submitted_at !== null;
  }
  if (stored.mode !== imported.mode || stored.created_at !== imported.createdAt ||
    stored.updated_at !== imported.updatedAt || stored.deadline !== imported.deadline ||
    stored.submitted_at !== imported.submittedAt || stored.score !== imported.score) {
    return false;
  }
  const storedCanonicalState = parseCanonicalAttemptState(stored.state);
  return storedCanonicalState !== null && storedCanonicalState === canonicalAttemptState(imported.state);
}

async function importId(userId: string, token: string) {
  return stableUuidV5(userId + "\0exam\0" + token);
}

async function importAttemptId(userId: string, artifact: string, guestAttemptId: string) {
  return stableUuidV5(userId + "\0attempt\0" + artifact + "\0" + guestAttemptId);
}

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const { artifact: token, attempts = [], title } = await readBoundedJson(request, {
      maxBytes: 2_000_000,
      tooLargeMessage: "This guest exam is too large to import.",
      invalidMessage: "This guest exam import is invalid.",
      schema: importBodySchema,
    });
    const { artifact, canonicalToken } = await verifyGuestExamArtifactWithToken(token);
    const examTitle = title ?? artifact.title;
    const catalog = findCourse(artifact.course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const scope = { user: user.userId, course: catalog.id, courseTitle: catalog.title, data: catalog.data, customOnly: catalog.customOnly };
    if (catalog.customOnly && artifact.settings.calculations)
      throw new FinalsError("This course supports multiple-choice exams only.", 422);
    validateSettings(scope, artifact.settings);
    const objectives = new Set(catalog.data.objectives.map(({ id }) => id));
    if (artifact.questions.length !== artifact.settings.total ||
      artifact.questions.filter(({ fields }) => fields?.length).length !== artifact.settings.calculations ||
      new Set(artifact.questions.map(({ id }) => id)).size !== artifact.questions.length ||
      artifact.questions.some((question, index) => question.number !== index + 1 ||
        !question.objectiveIds.length || question.objectiveIds.some((id) => !objectives.has(id))))
      throw new FinalsError("This guest exam does not match the selected course.", 422);

    const id = await importId(user.userId, canonicalToken);
    const questionById = new Map(artifact.questions.map((question) => [question.id, question]));
    const validAttempts = await Promise.all(attempts.map(async (attempt) => {
      if (attempt.guestAIId !== artifact.id || new Set(attempt.flags).size !== attempt.flags.length ||
        new Set(attempt.checked).size !== attempt.checked.length ||
        [...attempt.flags, ...attempt.checked].some((qid) => !questionById.has(qid)) ||
        attempt.cursor >= artifact.questions.length || attempt.createdAt > attempt.updatedAt ||
        attempt.createdAt > Date.now() + 5 * 60_000 || attempt.updatedAt > Date.now() + 5 * 60_000 ||
        (attempt.submittedAt !== null && (attempt.submittedAt < attempt.createdAt || attempt.submittedAt > Date.now() + 5 * 60_000)) ||
        (attempt.deadline !== null && attempt.deadline <= attempt.createdAt))
        throw new FinalsError("A generated guest attempt is invalid.", 422);
      const answers: AttemptState["answers"] = {};
      for (const [qid, answer] of Object.entries(attempt.answers)) {
        const question = questionById.get(qid);
        if (!question) throw new FinalsError("A generated guest response refers to an unavailable question.", 422);
        if (typeof answer === "object" && !question.fields?.length)
          throw new FinalsError("A generated guest response does not match its question.", 422);
        if (typeof answer === "object" && Object.keys(answer).some((fieldId) => !question.fields?.some(({ id: field }) => field === fieldId)))
          throw new FinalsError("A generated guest response contains an unavailable field.", 422);
        const clean = sanitizeAnswer(question, answer);
        if (clean === undefined) throw new FinalsError("A generated guest response does not match its question.", 422);
        answers[qid] = clean;
      }
      const attemptState: AttemptState = {
        questionIds: artifact.questions.map(({ id: questionId }) => questionId), answers,
        flags: [...attempt.flags], checked: [...attempt.checked], cursor: Math.min(attempt.cursor, artifact.questions.length - 1),
        requiredFields: Object.fromEntries(artifact.questions.map(({ id: questionId, fields }) =>
          [questionId, fields?.map(({ id: fieldId }) => fieldId) ?? []])),
        snapshot: artifact.questions,
      };
      const score = attempt.submittedAt === null ? null : artifact.questions.filter((question) =>
        gradeAnswer(question, attemptState.answers[question.id])).length;
      return { ...attempt, sourceId: attempt.id, id: await importAttemptId(user.userId, canonicalToken, attempt.id), state: attemptState, score };
    }));

    const state: BuildState = { settings: artifact.settings, questions: artifact.questions, stalls: 0, issue: null };
    const serialized = JSON.stringify(state);
    const summaryJson = serializeSummary(state);
    const dedupJson = serializeDedup(state);
    const database = db();
    type StoredExam = { user_id: string; course: string; title: string; status: string };
    const uniqueAttemptIds = [...new Set(validAttempts.map(({ id: attemptId }) => attemptId))];
    const statements = [
      database.prepare(`INSERT INTO finals_custom_exams(id,user_id,course,title,status,state,summary_json,dedup_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .bind(id, user.userId, catalog.id, examTitle, "ready", serialized, summaryJson, dedupJson, Date.now()),
      database.prepare("SELECT user_id,course,title,status FROM finals_custom_exams WHERE id=?")
        .bind(id),
      ...validAttempts.map((imported) =>
        database.prepare(`INSERT INTO finals_attempts
          (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,review_synced,state)
          SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?
          WHERE EXISTS (SELECT 1 FROM finals_custom_exams WHERE id=? AND user_id=? AND course=?)
          ON CONFLICT(id) DO NOTHING`)
          .bind(imported.id, user.userId, catalog.id, null, id, examTitle, imported.mode, imported.createdAt, imported.updatedAt,
            imported.deadline, imported.submittedAt, imported.score, 0, imported.submittedAt === null ? 0 : 2, JSON.stringify(imported.state),
            id, user.userId, catalog.id)),
      ...(uniqueAttemptIds.length
        ? [database.prepare(`SELECT id,user_id,course,version,custom_exam_id,mode,created_at,updated_at,deadline,submitted_at,score,state
            FROM finals_attempts WHERE id IN (${uniqueAttemptIds.map(() => "?").join(",")})`)
            .bind(...uniqueAttemptIds)]
        : []),
    ];
    const batchResults = await database.batch<StoredExam | StoredAttempt>(statements);
    const storedExam = batchResults[1]?.results[0] as StoredExam | undefined;
    if (!storedExam || storedExam.user_id !== user.userId || storedExam.course !== catalog.id)
      throw new FinalsError("This guest exam import conflicts with an existing saved exam.", 409);

    const acknowledgedIds: string[] = [];
    const attemptIdMap: Record<string, string> = {};
    if (validAttempts.length) {
      const storedAttemptRows = (batchResults[batchResults.length - 1]?.results ?? []) as StoredAttempt[];
      const storedById = new Map(storedAttemptRows.map((row) => [row.id, row]));
      for (const imported of validAttempts) {
        const stored = storedById.get(imported.id);
        if (!isAcknowledgedGuestAIAttempt(stored, imported, user.userId, catalog.id, id)) continue;
        acknowledgedIds.push(imported.sourceId);
        attemptIdMap[imported.sourceId] = imported.id;
      }
    }
    return json({ exam: { id, artifactId: artifact.id, title: storedExam.title, course: catalog.id, status: storedExam.status },
      acknowledgedArtifactIds: [artifact.id], acknowledgedIds, attemptIdMap }, 201);
  } catch (error) { return errorResponse(error); }
}
