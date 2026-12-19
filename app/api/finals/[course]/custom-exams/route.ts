import { CLIENT_TAB_ID_PATTERN } from "@/lib/finals/build-progress";
import { copyExam } from "@/lib/finals/exam-copy";
import { z } from "zod";
import { findCourse } from "@/lib/finals/catalog";
import { calculationObjectives } from "@/lib/finals/custom-capabilities";
import { generationCorpusReady } from "@/lib/finals/corpus";
import {
  advanceBuild,
  settingsIssue,
  validateSettings,
} from "@/lib/finals/custom-generator";
import {
  buildState,
  createSaved,
  deleteSaved,
  customSummary,
  findSaved,
  listSaved,
  renameSaved,
  setSavedStatus,
} from "@/lib/finals/custom-store";
import {
  errorResponse,
  FinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";
import { providerAvailable } from "@/lib/finals/tutor-ai";
import type { CustomSummary } from "@/lib/finals/custom-types";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ course: string }> };
const uuid = z.string().uuid();
const title = z.string().trim().min(1).max(80);
const ids = z.array(z.string().trim().min(1).max(115)).min(1).max(90);
const settings = z.object({
  difficulty: z
    .enum(["foundational", "applied", "challenging", "mixed"])
    .default("mixed"),
  documentIds: z.array(z.string().min(1).max(150)).max(60).optional(),
  preset: z.string().max(50).optional(),
  grounded: z.literal(true).default(true),
  total: z.number().int().min(1).max(100),
  multipleChoice: z.number().int().min(0).max(100),
  calculations: z.number().int().min(0).max(100),
  mode: z.enum(["exam", "study"]),
  minutes: z.number().int().min(1).max(240).optional(),
  focus: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("all") }),
    z.object({ kind: z.literal("lectures"), ids }),
    z.object({ kind: z.literal("objectives"), ids }),
  ]),
});
const clientTabId = z.string().trim().regex(CLIENT_TAB_ID_PATTERN).optional();
const actions = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("shorten"),
    id: uuid,
    revision: z.number().int(),
  }),
  z.object({
    action: z.literal("replace"),
    id: uuid,
    revision: z.number().int(),
    number: z.number().int().min(1).max(100),
  }),
  z.object({ action: z.literal("create"), id: uuid, title, settings }),
  z.object({
    action: z.literal("advance"),
    id: uuid,
    revision: z.number().int().nonnegative().safe().optional(),
    clientTabId,
  }),
  z.object({
    action: z.literal("pause"),
    id: uuid,
    revision: z.number().int().nonnegative().safe().optional(),
  }),
  z.object({
    action: z.literal("resume"),
    id: uuid,
    revision: z.number().int().nonnegative().safe().optional(),
    automatic: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("delete"),
    id: uuid,
    revision: z.number().int().nonnegative().safe(),
  }),
  z.object({ action: z.literal("rename"), id: uuid, title }),
]);

async function getScope(request: Request, context: Context) {
  const { userId: user } = await requireApiUser(request);
  const { course } = await context.params;
  const catalog = findCourse(course);
  if (!catalog) throw new FinalsError("This course is unavailable.", 404);
  return {
    user,
    course,
    courseTitle: catalog.title,
    data: catalog.data,
    customOnly: catalog.customOnly,
    clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
  };
}

async function requireGenerationProvider() {
  if (!providerAvailable())
    throw new FinalsError(
      "AI exam generation is unavailable. Start preset practice or open a saved exam.",
      503,
    );
}

async function corpusReady(scope: Awaited<ReturnType<typeof getScope>>) {
  return (
    (!scope.customOnly && !scope.data.finalScope) ||
    generationCorpusReady(scope).catch(() => false)
  );
}

function builderResponse(summary: CustomSummary) {
  const response = json(summary, summary.leaseBusy ? 202 : 200);
  if (summary.leaseBusy) response.headers.set("Retry-After", "1");
  return response;
}

function summaryResponse(row: Awaited<ReturnType<typeof findSaved>>) {
  return builderResponse(customSummary(row));
}

export async function GET(request: Request, context: Context) {
  try {
    const scope = await getScope(request, context);
    const params = new URL(request.url).searchParams;
    const id = params.get("id");
    if (id !== null) {
      const parsed = uuid.safeParse(id);
      if (!parsed.success)
        throw new FinalsError("This saved exam could not be found.", 404);
      return json(customSummary(await findSaved(scope, parsed.data)));
    }
    const offset = Math.max(
      0,
      Math.min(3000, Number.parseInt(params.get("offset") ?? "", 10) || 0),
    );
    const generationAvailable = providerAvailable();
    const [library, indexed] = await Promise.all([
      listSaved(scope, offset),
      corpusReady(scope),
    ]);
    return json({
      ...library,
      calculationObjectives: calculationObjectives(scope.course),
      generationReady: generationAvailable,
      corpusReady: indexed,
      generationMode: indexed ? "grounded" : "hybrid",
      generationIssue: !generationAvailable
        ? "AI exam generation is currently unavailable."
        : undefined,
    });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: Request, context: Context) {
  try {
    const scope = await getScope(request, context);
    if (
      !request.body ||
      !request.headers.get("Content-Type")?.startsWith("application/json")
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
        if (size > 12_000) {
          await reader.cancel();
          throw new FinalsError("This request is too large.", 413);
        }
        body += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    let input: unknown;
    try {
      input = JSON.parse(body + decoder.decode());
    } catch {
      throw new FinalsError("This exam setting is invalid.");
    }
    const parsed = actions.safeParse(input);
    if (!parsed.success)
      throw new FinalsError("Check the exam settings and try again.");
    const action = parsed.data;
    switch (action.action) {
      case "delete":
        await deleteSaved(scope, action.id, action.revision);
        return json({ deleted: true });
      case "shorten":
      case "replace": {
        const row = await findSaved(scope, action.id);
        if (row.revision !== action.revision)
          throw new FinalsError(
            "This exam changed. Refresh and try again.",
            409,
          );
        const original = buildState(row);
        if (
          action.action === "shorten" &&
          (row.status !== "paused" ||
            original.pause?.kind !== "evidence" ||
            !original.questions.length)
        )
          throw new FinalsError(
            "Only a source-limited draft with generated questions can be kept as a partial exam.",
            409,
          );
        if (action.action === "replace" && row.status !== "ready")
          throw new FinalsError(
            "Finish building this exam before replacing a question.",
            409,
          );
        const state = copyExam(
          original.settings,
          original.questions,
          action.action === "replace" ? action.number : undefined,
        );
        if (action.action === "replace") {
          validateSettings(scope, state.settings);
          await requireGenerationProvider();
        }
        return json(
          customSummary(
            await createSaved(
              scope,
              crypto.randomUUID(),
              row.title.slice(0, 65) +
                (action.action === "replace"
                  ? " · revised"
                  : " · verified partial"),
              state,
            ),
          ),
          201,
        );
      }
      case "create": {
        if (scope.customOnly && action.settings.calculations)
          throw new FinalsError("This course supports multiple-choice exams.");
        validateSettings(scope, action.settings);
        await requireGenerationProvider();
        const issue = settingsIssue(scope, action.settings);
        return json(
          customSummary(
            await createSaved(scope, action.id, action.title, {
              settings: action.settings,
              issue,
              questions: [],
              stalls: 0,
            }),
          ),
          201,
        );
      }
      case "advance":
        await requireGenerationProvider();
        return builderResponse(
          await advanceBuild(
            scope,
            action.id,
            AbortSignal.any([request.signal, AbortSignal.timeout(95_000)]),
            action.revision,
            action.clientTabId,
          ),
        );
      case "pause":
        return summaryResponse(
          await setSavedStatus(
            scope,
            action.id,
            "paused",
            false,
            action.revision,
          ),
        );
      case "resume": {
        const row = await findSaved(scope, action.id);
        if (row.status !== "ready") await requireGenerationProvider();
        if (
          row.status !== "paused" ||
          settingsIssue(scope, buildState(row).settings)
        )
          return json(customSummary(row));
        return summaryResponse(
          await setSavedStatus(
            scope,
            action.id,
            "building",
            action.automatic,
            action.revision,
          ),
        );
      }
      case "rename":
        return json(
          customSummary(await renameSaved(scope, action.id, action.title)),
        );
    }
  } catch (error) {
    return errorResponse(error);
  }
}
