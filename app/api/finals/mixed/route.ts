import { z } from "zod";
import {
  getAttempt,
  listAttempts,
  mixedDrillPoolSummary,
  mixedScope,
  saveAttempt,
  setPersistentReviewFlag,
  startMixedAttempt,
  submitAttempt,
} from "@/lib/finals/attempts";
import { errorResponse, FinalsError, json, requireApiUser } from "@/lib/finals/db";
import { MIXED_MAX_COUNT, MIXED_MIN_COUNT, MIXED_MIN_COURSES } from "@/lib/finals/mixed";
import { readBoundedJson } from "@/lib/finals/request-body";
import { choices } from "@/lib/finals/types";
import { withOrCreateSubrequestBudget } from "@/lib/subrequest-budget";

export const dynamic = "force-dynamic";

const uuid = z.uuid();
const qid = z.string().min(1).max(160);
const courseId = z.string().trim().min(1).max(80);
const revision = z.number().int().nonnegative();
const drillPoolFilter = z.enum(["all", "unused", "incorrect", "flagged"]);

const actions = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    id: uuid,
    mode: z.enum(["exam", "study"]),
    courses: z.array(courseId).min(MIXED_MIN_COURSES).max(12).optional(),
    pool: drillPoolFilter.optional(),
    count: z.number().int().min(MIXED_MIN_COUNT).max(MIXED_MAX_COUNT).optional(),
    minutes: z.number().int().min(1).max(240).optional(),
    sourceAttemptId: uuid.optional(),
  }),
  z.object({
    action: z.literal("save"),
    id: uuid,
    revision,
    finalSync: z.boolean().optional(),
    qid: qid.optional(),
    answer: z.union([z.enum(choices), z.record(z.string().min(1).max(40), z.string().max(140))]).optional(),
    flagged: z.boolean().optional(),
    check: z.boolean().optional(),
    cursor: z.number().int().min(0).max(999).optional(),
  }),
  z.object({
    action: z.literal("submit"),
    id: uuid,
    revision,
  }),
  z.object({
    action: z.literal("review-flag"),
    attemptId: uuid,
    qid,
    flagged: z.boolean(),
  }),
]);

function requiredId(value: string | null) {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw new FinalsError("That item is unavailable.", 404);
  return parsed.data;
}

export function GET(request: Request) {
  return withOrCreateSubrequestBudget(async () => {
    try {
      const person = await requireApiUser(request);
      const scope = mixedScope(person.userId);
      const search = new URL(request.url).searchParams;
      const view = search.get("view");
      switch (view) {
        case "drill-pool": {
          const rawCourses = (search.get("courses") ?? "")
            .split(",")
            .map((entry) => entry.trim())
            .filter(Boolean);
          if (rawCourses.length > 12) {
            throw new FinalsError("Too many courses requested.", 400);
          }
          return json(await mixedDrillPoolSummary(person.userId, rawCourses));
        }
        case "attempt":
          return json(await getAttempt(scope, requiredId(search.get("id"))));
        case "attempts": {
          const offset = Math.max(0, Math.min(3000, Number.parseInt(search.get("offset") ?? "", 10) || 0));
          return json(await listAttempts(scope, offset));
        }
        default:
          return json({ error: "This study view is unavailable." }, 404);
      }
    } catch (error) {
      return errorResponse(error);
    }
  });
}

export function POST(request: Request) {
  return withOrCreateSubrequestBudget(async () => {
    try {
      const person = await requireApiUser(request);
      const scope = mixedScope(person.userId);
      const parsed = actions.safeParse(await readBoundedJson(request, { maxBytes: 8_000 }));
      if (!parsed.success) throw new FinalsError("This study action is invalid.");
      const action = parsed.data;
      switch (action.action) {
        case "start":
          return json(await startMixedAttempt(person.userId, action));
        case "save":
          return json(await saveAttempt(scope, action));
        case "submit":
          return json(await submitAttempt(scope, action.id, action.revision));
        case "review-flag":
          return json(await setPersistentReviewFlag(scope, action));
      }
    } catch (error) {
      return errorResponse(error);
    }
  });
}
