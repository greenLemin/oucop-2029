import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { validateSettings } from "@/lib/finals/custom-generator";
import type { BuildState } from "@/lib/finals/custom-store";
import {
  db,
  errorResponse,
  FinalsError,
  isFinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";
import {
  requireGuestSameOrigin,
  verifyGuestBuildForImport,
} from "@/lib/finals/guest-ai";

export const dynamic = "force-dynamic";
const bodySchema = z
  .object({
    course: z.string().min(1).max(100),
    continuation: z.string().min(1).max(1_850_000),
  })
  .strict();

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
        throw new FinalsError("This guest draft is too large to import.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    return bodySchema.parse(JSON.parse(body + decoder.decode()));
  } catch (error) {
    if (isFinalsError(error)) throw error;
    throw new FinalsError("This guest draft import is invalid.", 400);
  } finally {
    reader.releaseLock();
  }
}

async function draftId(userId: string, continuation: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(userId + "\0guest-ai-draft-v1\0" + continuation),
    ),
  );
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function POST(request: Request) {
  try {
    requireGuestSameOrigin(request);
    const user = await requireApiUser(request);
    const { course, continuation } = await boundedJson(request);
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const build = await verifyGuestBuildForImport(continuation, catalog.id);
    const state = build.state as BuildState;
    const scope = {
      user: user.userId,
      course: catalog.id,
      courseTitle: catalog.title,
      data: catalog.data,
      customOnly: catalog.customOnly,
    };
    validateSettings(scope, state.settings);
    if (
      !Number.isInteger(state.stalls) ||
      !Array.isArray(state.questions) ||
      state.questions.length > state.settings.total ||
      JSON.stringify(state).length > 900_000
    )
      throw new FinalsError("This guest draft does not match the course.", 422);

    const id = await draftId(user.userId, continuation);
    const status =
      state.questions.length === state.settings.total
        ? "ready"
        : state.pause || state.issue
          ? "paused"
          : "building";
    const serialized = JSON.stringify(state);
    await db()
      .prepare(
        `INSERT INTO finals_custom_exams(id,user_id,course,title,status,state,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        id,
        user.userId,
        catalog.id,
        build.title,
        status,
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
      stored.title !== build.title ||
      stored.status !== status ||
      stored.state !== serialized
    )
      throw new FinalsError(
        "This guest draft conflicts with an existing saved exam.",
        409,
      );
    return json(
      {
        acknowledgedIds: [build.id],
        exam: { id, title: build.title, course: catalog.id, status },
      },
      201,
    );
  } catch (error) {
    return errorResponse(error);
  }
}
