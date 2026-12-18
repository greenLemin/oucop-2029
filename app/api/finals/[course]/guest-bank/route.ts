import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { errorResponse, FinalsError, json } from "@/lib/finals/db";
import { finalObjectives } from "@/lib/finals/final-scope";
import { guestDrillPool, guestQuestions, healthExamsUnavailable } from "@/lib/finals/guest-bank";
import { guestBankDigest, selectGuestDrillPool } from "@/lib/finals/guest-practice";
import { loadQuestionCorrections } from "@/lib/finals/question-grading";

export const dynamic = "force-dynamic";

const MAX_DRILL_BODY_BYTES = 64_000;
const questionIdSchema = z.string().min(1).max(100);
const drillRequestSchema = z.object({
  focus: z.string().trim().min(1).max(115).default("mixed"),
  missedIds: z.array(questionIdSchema).max(1000).default([]),
  reviewedIds: z.array(questionIdSchema).max(1000).default([]),
}).strict();

async function readJson(request: Request) {
  if (!request.headers.get("Content-Type")?.toLowerCase().startsWith("application/json") || !request.body)
    throw new FinalsError("This action needs a JSON request.", 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_DRILL_BODY_BYTES) {
        await reader.cancel();
        throw new FinalsError("This request is too large.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    try { return JSON.parse(body + decoder.decode()) as unknown; }
    catch { throw new FinalsError("This request is invalid.", 400); }
  } finally {
    reader.releaseLock();
  }
}

export async function GET(request: Request, context: { params: Promise<{ course: string }> }) {
  try {
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const { data } = catalog;
    const query = new URL(request.url).searchParams;
    const version = query.get("version");
    const pool = query.get("pool");
    if (query.size !== 1 || !(pool === "drills" || version && Object.hasOwn(data.exams, version))) {
      throw new FinalsError("Choose an available exam or quick drill.", 404);
    }

    const unavailable = await healthExamsUnavailable(course, data);
    if (version && unavailable) throw new FinalsError("Practice PDFs are temporarily unavailable. Try again soon.", 503);
    if (version) {
      const corrections = await loadQuestionCorrections({ course, user: "" });
      const questions = await guestQuestions(course, data.exams[version], corrections);
      return json({ version, revision: await guestBankDigest(questions), questions });
    }
    const poolQuestions = guestDrillPool(data, unavailable ? [] : Object.keys(data.exams));
    const selected = selectGuestDrillPool(poolQuestions, finalObjectives(data), "mixed");
    if (!selected.length) return json({ questions: [] });
    const corrections = await loadQuestionCorrections({ course, user: "" });
    return json({ questions: await guestQuestions(course, selected, corrections) });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: { params: Promise<{ course: string }> }) {
  try {
    const { course } = await context.params;
    const catalog = findCourse(course);
    if (!catalog) throw new FinalsError("This course is unavailable.", 404);
    const { data } = catalog;
    const parsed = drillRequestSchema.safeParse(await readJson(request));
    if (!parsed.success) throw new FinalsError("This request is invalid.", 400);
    const { focus, missedIds, reviewedIds } = parsed.data;
    const validFocus = focus === "mixed" || data.objectives.some(({ id, topic }) => focus === id || focus === topic);
    if (!validFocus) throw new FinalsError("Choose an available quick-drill topic.", 400);

    const unavailable = await healthExamsUnavailable(course, data);
    const poolQuestions = guestDrillPool(data, unavailable ? [] : Object.keys(data.exams));
    const selected = selectGuestDrillPool(poolQuestions, finalObjectives(data), focus, missedIds, reviewedIds);
    if (!selected.length) return json({ questions: [] });
    const corrections = await loadQuestionCorrections({ course, user: "" });
    return json({ questions: await guestQuestions(course, selected, corrections) });
  } catch (error) {
    return errorResponse(error);
  }
}
