import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { validateSettings } from "@/lib/finals/custom-generator";
import { serializeDedup, serializeSummary, type BuildState } from "@/lib/finals/custom-store";
import { db, errorResponse, FinalsError, json, requireApiUser } from "@/lib/finals/db";
import { readBoundedJson } from "@/lib/finals/request-body";
import { verifyGuestBuildForImportWithToken } from "@/lib/finals/guest-ai";
import { stableUuidV5 } from "@/lib/finals/guest-import-utils";

export const dynamic = "force-dynamic";
const bodySchema = z.strictObject({
  course: z.string().min(1).max(100),
  continuation: z.string().min(1).max(1_850_000),
  title: z.string().trim().min(1).max(80).optional(),
});

async function draftId(userId: string, continuation: string) {
  return stableUuidV5(userId + "\0guest-ai-draft-v1\0" + continuation);
}

export async function POST(request: Request) {
  try {
    const user = await requireApiUser(request);
    const { course, continuation, title } = await readBoundedJson(request, {
      maxBytes: 2_000_000,
      tooLargeMessage: "This guest draft is too large to import.",
      invalidMessage: "This guest draft import is invalid.",
      schema: bodySchema,
    });
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const { build, canonicalToken } = await verifyGuestBuildForImportWithToken(continuation, catalog.id);
    const examTitle = title ?? build.title;
    const state = build.state as BuildState;
    const scope = { user: user.userId, course: catalog.id, courseTitle: catalog.title, data: catalog.data, customOnly: catalog.customOnly };
    validateSettings(scope, state.settings);
    if (!Number.isInteger(state.stalls) || !Array.isArray(state.questions) ||
      state.questions.length > state.settings.total || JSON.stringify(state).length > 900_000)
      throw new FinalsError("This guest draft does not match the course.", 422);

    const id = await draftId(user.userId, canonicalToken);
    const status = state.questions.length === state.settings.total ? "ready" : state.pause || state.issue ? "paused" : "building";
    const serialized = JSON.stringify(state);
    const summaryJson = serializeSummary(state);
    const dedupJson = serializeDedup(state);
    const database = db();
    type StoredDraft = { user_id: string; course: string; title: string; status: string };
    const [, storedResult] = await database.batch<StoredDraft>([
      database.prepare(`INSERT INTO finals_custom_exams(id,user_id,course,title,status,state,summary_json,dedup_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`)
        .bind(id, user.userId, catalog.id, examTitle, status, serialized, summaryJson, dedupJson, Date.now()),
      database.prepare("SELECT user_id,course,title,status FROM finals_custom_exams WHERE id=?")
        .bind(id),
    ]);
    const stored = storedResult?.results[0];
    if (!stored || stored.user_id !== user.userId || stored.course !== catalog.id)
      throw new FinalsError("This guest draft conflicts with an existing saved exam.", 409);
    return json({ acknowledgedIds: [build.id], exam: { id, title: stored.title, course: catalog.id, status: stored.status } }, 201);
  } catch (error) {
    return errorResponse(error);
  }
}
