import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { validateSettings } from "@/lib/finals/custom-generator";
import type { BuildState } from "@/lib/finals/custom-store";
import { gradeAnswer, sanitizeAnswer } from "@/lib/finals/answers";
import {
  db,
  errorResponse,
  FinalsError,
  isFinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";
import { verifyGuestExamArtifact } from "@/lib/finals/guest-ai";
import { reviewSubmissionStatements } from "@/lib/finals/review-state";
import type { AttemptState } from "@/lib/finals/types";

export const dynamic = "force-dynamic";
const answerSchema = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const attemptSchema = z
  .object({
    id: z.string().uuid(),
    guestAIId: z.string().uuid(),
    mode: z.enum(["exam", "study"]),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    deadline: z.number().int().positive().nullable(),
    submittedAt: z.number().int().positive().nullable(),
    answers: z.record(z.string().min(1).max(100), answerSchema),
    flags: z.array(z.string().min(1).max(100)).max(100),
    checked: z.array(z.string().min(1).max(100)).max(100),
    cursor: z.number().int().nonnegative().max(999),
  })
  .strict();
const importBodySchema = z
  .object({
    artifact: z.string().min(1).max(1_400_000),
    attempts: z.array(attemptSchema).max(20).optional(),
  })
  .strict();

function stable(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stable).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + stable(record[key]))
      .join(",") +
    "}"
  );
}

async function importId(userId: string, token: string) {
  return stableUuid(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(userId + "\0exam\0" + token),
    ),
  );
}

function stableUuid(value: ArrayBuffer) {
  const digest = new Uint8Array(value);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function importAttemptId(
  userId: string,
  artifact: string,
  guestAttemptId: string,
) {
  return stableUuid(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        userId + "\0attempt\0" + artifact + "\0" + guestAttemptId,
      ),
    ),
  );
}

async function boundedJson(request: Request) {
  if (
    !request.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("application/json") ||
    !request.body
  )
    throw new FinalsError("This action needs a JSON request.", 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 2_000_000) {
        await reader.cancel();
        throw new FinalsError("This guest exam is too large to import.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    try {
      return importBodySchema.parse(JSON.parse(body + decoder.decode()));
    } catch (error) {
      if (isFinalsError(error)) throw error;
      throw new FinalsError("This guest exam import is invalid.", 400);
    }
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const { artifact: token, attempts = [] } = await boundedJson(request);
    const artifact = await verifyGuestExamArtifact(token);
    const catalog = findCourse(artifact.course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const scope = {
      user: user.userId,
      course: catalog.id,
      courseTitle: catalog.title,
      data: catalog.data,
      customOnly: catalog.customOnly,
    };
    if (catalog.customOnly && artifact.settings.calculations)
      throw new FinalsError(
        "This course supports multiple-choice exams only.",
        422,
      );
    validateSettings(scope, artifact.settings);
    const objectives = new Set(catalog.data.objectives.map(({ id }) => id));
    if (
      artifact.questions.length !== artifact.settings.total ||
      artifact.questions.filter(({ fields }) => fields?.length).length !==
        artifact.settings.calculations ||
      new Set(artifact.questions.map(({ id }) => id)).size !==
        artifact.questions.length ||
      artifact.questions.some(
        (question, index) =>
          question.number !== index + 1 ||
          !question.objectiveIds.length ||
          question.objectiveIds.some((id) => !objectives.has(id)),
      )
    )
      throw new FinalsError(
        "This guest exam does not match the selected course.",
        422,
      );

    const id = await importId(user.userId, token);
    const state: BuildState = {
      settings: artifact.settings,
      questions: artifact.questions,
      stalls: 0,
      issue: null,
    };
    const serialized = JSON.stringify(state);
    const existing = await db()
      .prepare(
        "SELECT user_id,course,title,status,state FROM finals_custom_exams WHERE id=?",
      )
      .bind(id)
      .first<{
        user_id: string;
        course: string;
        title: string;
        status: string;
        state: string;
      }>();
    if (
      existing &&
      (existing.user_id !== user.userId ||
        existing.course !== catalog.id ||
        existing.title !== artifact.title ||
        existing.status !== "ready" ||
        existing.state !== serialized)
    )
      throw new FinalsError(
        "This guest exam import conflicts with an existing saved exam.",
        409,
      );
    if (!existing) {
      await db()
        .prepare(
          `INSERT INTO finals_custom_exams(id,user_id,course,title,status,state,updated_at)
        VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          id,
          user.userId,
          catalog.id,
          artifact.title,
          "ready",
          serialized,
          Date.now(),
        )
        .run();
      const stored = await db()
        .prepare(
          "SELECT user_id,course,title,status,state FROM finals_custom_exams WHERE id=?",
        )
        .bind(id)
        .first<{
          user_id: string;
          course: string;
          title: string;
          status: string;
          state: string;
        }>();
      if (
        !stored ||
        stored.user_id !== user.userId ||
        stored.course !== catalog.id ||
        stored.title !== artifact.title ||
        stored.status !== "ready" ||
        stored.state !== serialized
      )
        throw new FinalsError(
          "This guest exam import conflicts with an existing saved exam.",
          409,
        );
    }
    const questionById = new Map(
      artifact.questions.map((question) => [question.id, question]),
    );
    const validAttempts = await Promise.all(
      attempts.map(async (attempt) => {
        if (
          attempt.guestAIId !== artifact.id ||
          new Set(attempt.flags).size !== attempt.flags.length ||
          new Set(attempt.checked).size !== attempt.checked.length ||
          [...attempt.flags, ...attempt.checked].some(
            (qid) => !questionById.has(qid),
          ) ||
          attempt.cursor >= artifact.questions.length ||
          attempt.createdAt > attempt.updatedAt ||
          attempt.createdAt > Date.now() + 5 * 60_000 ||
          attempt.updatedAt > Date.now() + 5 * 60_000 ||
          (attempt.submittedAt !== null &&
            (attempt.submittedAt < attempt.createdAt ||
              attempt.submittedAt > Date.now() + 5 * 60_000)) ||
          (attempt.deadline !== null && attempt.deadline <= attempt.createdAt)
        )
          throw new FinalsError("A generated guest attempt is invalid.", 422);
        const answers: AttemptState["answers"] = {};
        for (const [qid, answer] of Object.entries(attempt.answers)) {
          const question = questionById.get(qid);
          if (!question)
            throw new FinalsError(
              "A generated guest response refers to an unavailable question.",
              422,
            );
          if (typeof answer === "object" && !question.fields?.length)
            throw new FinalsError(
              "A generated guest response does not match its question.",
              422,
            );
          if (
            typeof answer === "object" &&
            Object.keys(answer).some(
              (fieldId) =>
                !question.fields?.some(({ id: field }) => field === fieldId),
            )
          )
            throw new FinalsError(
              "A generated guest response contains an unavailable field.",
              422,
            );
          const clean = sanitizeAnswer(question, answer);
          if (clean === undefined)
            throw new FinalsError(
              "A generated guest response does not match its question.",
              422,
            );
          answers[qid] = clean;
        }
        const attemptState: AttemptState = {
          questionIds: artifact.questions.map(
            ({ id: questionId }) => questionId,
          ),
          answers,
          flags: [...attempt.flags],
          checked: [...attempt.checked],
          cursor: Math.min(attempt.cursor, artifact.questions.length - 1),
          requiredFields: Object.fromEntries(
            artifact.questions.map(({ id: questionId, fields }) => [
              questionId,
              fields?.map(({ id: fieldId }) => fieldId) ?? [],
            ]),
          ),
          snapshot: artifact.questions,
        };
        const score =
          attempt.submittedAt === null
            ? null
            : artifact.questions.filter((question) =>
                gradeAnswer(question, attemptState.answers[question.id]),
              ).length;
        return {
          ...attempt,
          sourceId: attempt.id,
          id: await importAttemptId(user.userId, token, attempt.id),
          state: attemptState,
          score,
        };
      }),
    );
    for (const imported of validAttempts) {
      await db()
        .prepare(
          `INSERT INTO finals_attempts
        (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,review_synced,state)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          imported.id,
          user.userId,
          catalog.id,
          null,
          id,
          artifact.title,
          imported.mode,
          imported.createdAt,
          imported.updatedAt,
          imported.deadline,
          imported.submittedAt,
          imported.score,
          0,
          imported.submittedAt === null ? 0 : 2,
          JSON.stringify(imported.state),
        )
        .run();
    }

    const acknowledgedIds: string[] = [];
    const attemptIdMap: Record<string, string> = {};
    const reviewSubmissions: Array<{
      id: string;
      submittedAt: number;
      state: AttemptState;
    }> = [];
    for (const imported of validAttempts) {
      const stored = await db()
        .prepare(
          `SELECT id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,
        submitted_at,score,revision,review_synced,state FROM finals_attempts WHERE id=?`,
        )
        .bind(imported.id)
        .first<{
          id: string;
          user_id: string;
          course: string;
          version: string | null;
          custom_exam_id: string | null;
          title: string;
          mode: string;
          created_at: number;
          updated_at: number;
          deadline: number | null;
          submitted_at: number | null;
          score: number | null;
          revision: number;
          review_synced: number;
          state: string;
        }>();
      if (
        !stored ||
        stored.user_id !== user.userId ||
        stored.course !== catalog.id ||
        stored.version !== null ||
        stored.custom_exam_id !== id ||
        stored.title !== artifact.title ||
        stored.mode !== imported.mode ||
        stored.created_at !== imported.createdAt ||
        stored.updated_at !== imported.updatedAt ||
        stored.deadline !== imported.deadline ||
        stored.submitted_at !== imported.submittedAt ||
        stored.score !== imported.score ||
        stable(JSON.parse(stored.state)) !== stable(imported.state)
      )
        continue;
      acknowledgedIds.push(imported.sourceId);
      attemptIdMap[imported.sourceId] = imported.id;
      if (imported.submittedAt !== null && stored.review_synced !== 1)
        reviewSubmissions.push({
          id: imported.id,
          submittedAt: imported.submittedAt,
          state: imported.state,
        });
    }
    reviewSubmissions.sort(
      (a, b) => a.submittedAt - b.submittedAt || a.id.localeCompare(b.id),
    );
    for (const submission of reviewSubmissions)
      await db().batch(
        reviewSubmissionStatements(
          { user: user.userId, course: catalog.id },
          {
            id: submission.id,
            submittedAt: submission.submittedAt,
            isDueDrill: false,
            state: submission.state,
            questions: artifact.questions,
          },
        ),
      );
    return json(
      {
        exam: {
          id,
          artifactId: artifact.id,
          title: artifact.title,
          course: catalog.id,
          status: "ready",
        },
        acknowledgedArtifactIds: [artifact.id],
        acknowledgedIds,
        attemptIdMap,
      },
      201,
    );
  } catch (error) {
    return errorResponse(error);
  }
}
