import { z } from "zod";
import { database } from "@/db";
import {
  findCourse,
  findDocument,
  isInactiveCourseStub,
} from "@/lib/finals/catalog";
import {
  getAttempt,
  listAttempts,
  reviewQueue,
  saveAttempt,
  setPersistentReviewFlag,
  startAttempt,
  submitAttempt,
} from "@/lib/finals/attempts";
import {
  errorResponse,
  FinalsError,
  json,
  requireApiUser,
} from "@/lib/finals/db";
import { generationCorpusReady, retrieveEvidence } from "@/lib/finals/corpus";
import {
  dropChat,
  getChat,
  gradeTutorQuestion,
  listChats,
  sendTurn,
  stopChat,
} from "@/lib/finals/tutor";
import {
  questionReportStatus,
  reportCategories,
  reportQuestion,
} from "@/lib/finals/question-reports";
import { providerAvailable } from "@/lib/finals/tutor-ai";
import { choices, tutorModes } from "@/lib/finals/types";
import type { TutorTurn } from "@/lib/finals/tutor";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ course: string }> };
const uuid = z.string().uuid();
const version = z.string().regex(/^V[1-9][0-9]?$/);
const topic = z.string().trim().min(1).max(115);
const qid = z.string().min(1).max(100);
const revision = z.number().int().nonnegative();
const actions = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("start"),
    id: uuid,
    mode: z.enum(["exam", "study"]),
    version: version.optional(),
    focus: topic.optional(),
    customExamId: uuid.optional(),
    sourceAttemptId: uuid.optional(),
    reviewFilter: z.enum(["all", "missed", "flagged"]).optional(),
    calculationFocus: topic.optional(),
    minutes: z.number().int().min(1).max(240).optional(),
  }),
  z.object({
    action: z.literal("save"),
    id: uuid,
    revision,
    finalSync: z.boolean().optional(),
    qid: qid.optional(),
    answer: z
      .union([
        z.enum(choices),
        z.record(z.string().min(1).max(40), z.string().max(140)),
      ])
      .optional(),
    flagged: z.boolean().optional(),
    check: z.boolean().optional(),
    cursor: z.number().int().min(0).max(999).optional(),
  }),
  z.object({ action: z.literal("submit"), id: uuid, revision }),
  z.object({
    action: z.literal("review-flag"),
    attemptId: uuid,
    qid,
    flagged: z.boolean(),
  }),
  z.object({
    action: z.literal("report-question"),
    attemptId: uuid,
    qid,
    category: z.enum(reportCategories),
  }),
  z.object({
    action: z.literal("send"),
    chatId: uuid,
    turnId: uuid,
    runId: uuid,
    mode: z.enum(tutorModes),
    text: z.string().trim().max(1100),
    topic: topic.optional(),
    attemptId: uuid.optional(),
    qid: qid.optional(),
  }),
  z.object({ action: z.literal("stop"), chatId: uuid, runId: uuid }),
  z.object({ action: z.literal("deleteChat"), chatId: uuid }),
  z.object({
    action: z.literal("gradeTutor"),
    chatId: uuid,
    messageId: uuid,
    index: z.number().int().min(0).max(5),
    choice: z.number().int().min(0).max(4),
  }),
]);

async function scopeFor(request: Request, context: Context) {
  const person = await requireApiUser(request);
  const { course } = await context.params;
  const catalog = findCourse(course);
  if (!catalog) throw new FinalsError("This course is unavailable.", 404);
  if (isInactiveCourseStub(catalog.data))
    throw new FinalsError("This course is unavailable.", 404);
  return {
    user: person.userId,
    course,
    courseTitle: catalog.title,
    data: catalog.data,
    customOnly: catalog.customOnly,
    clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
  };
}

function requiredId(value: string | null) {
  const id = uuid.safeParse(value);
  if (!id.success) throw new FinalsError("That item is unavailable.", 404);
  return id.data;
}

export async function GET(request: Request, context: Context) {
  try {
    const search = new URL(request.url).searchParams;
    const id = search.get("id");
    const view = search.get("view");
    if (view === "materials") {
      const { course } = await context.params;
      const catalog = findCourse(course);
      if (!catalog) throw new FinalsError("This course is unavailable.", 404);
      if (isInactiveCourseStub(catalog.data))
        throw new FinalsError("This course is unavailable.", 404);
      const query = (search.get("q") ?? "").trim().slice(0, 150);
      const requestedGroup = (search.get("group") ?? "").trim().slice(0, 80);
      const group = catalog.data.documents.some(
        (doc) => doc.group === requestedGroup,
      )
        ? requestedGroup
        : undefined;
      return json({
        matches:
          query.length >= 2
            ? await retrieveEvidence(
                { course, data: catalog.data },
                query,
                undefined,
                {
                  purpose: "materials",
                  signal: request.signal,
                  materialsGroup: group,
                },
              )
            : [],
      });
    }
    if (view === "page") {
      const { course } = await context.params;
      const catalog = findCourse(course);
      if (!catalog) throw new FinalsError("This course is unavailable.", 404);
      if (isInactiveCourseStub(catalog.data))
        throw new FinalsError("This course is unavailable.", 404);
      const documentId = (search.get("document") ?? "").trim();
      const doc = documentId
        ? findDocument(catalog.data, documentId)
        : undefined;
      if (!doc) throw new FinalsError("This course file is unavailable.", 404);
      const rawPage = search.get("page");
      const pageNum = rawPage === null || rawPage === "" ? 1 : Number(rawPage);
      if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > doc.pages) {
        return json(
          { error: "That page is unavailable.", totalPages: doc.pages },
          404,
        );
      }
      let text = catalog.data.pages.find(
        (item) => item.documentId === doc.id && item.page === pageNum,
      )?.text;
      if (text === undefined) {
        const { data: row, error } = await database()
          .from("pages")
          .select("body")
          .eq("course", course)
          .eq("document_id", doc.id)
          .eq("page", pageNum)
          .maybeSingle();
        if (error)
          throw new FinalsError("That page is temporarily unavailable.", 503);
        text = row?.body ?? "";
      }
      return new Response(
        JSON.stringify({
          documentId: doc.id,
          title: doc.title,
          page: pageNum,
          totalPages: doc.pages,
          text,
        }),
        {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    const scope = await scopeFor(request, context);
    switch (view) {
      case "attempt":
        return json(await getAttempt(scope, requiredId(id)));
      case "attempts": {
        const offset = Math.max(
          0,
          Math.min(3000, Number.parseInt(search.get("offset") ?? "", 10) || 0),
        );
        return json(await listAttempts(scope, offset));
      }
      case "review":
        return json(await reviewQueue(scope));
      case "question-report": {
        const questionId = qid.safeParse(search.get("qid"));
        if (!questionId.success)
          throw new FinalsError("That question is unavailable.", 404);
        return json(
          await questionReportStatus(
            scope,
            requiredId(id),
            requiredId(search.get("attemptId")),
            questionId.data,
          ),
        );
      }
      case "chat":
        return json(await getChat(scope, requiredId(id)));
      case "chats": {
        const [chats, corpusReady] = await Promise.all([
          listChats(scope),
          scope.customOnly
            ? generationCorpusReady(scope).catch(() => false)
            : undefined,
        ]);
        return json({ chats, available: providerAvailable(), corpusReady });
      }
      default:
        return json({ error: "This study view is unavailable." }, 404);
    }
  } catch (error) {
    return errorResponse(error);
  }
}

async function boundedJson(request: Request) {
  if (
    !request.headers.get("Content-Type")?.startsWith("application/json") ||
    !request.body
  )
    throw new FinalsError("This action needs a JSON request.", 415);
  const stream = request.body.getReader();
  const decoder = new TextDecoder();
  let body = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8000) {
        await stream.cancel();
        throw new FinalsError("This request is too large.", 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    try {
      return JSON.parse(body + decoder.decode()) as unknown;
    } catch {
      throw new FinalsError("This request is invalid.", 400);
    }
  } finally {
    stream.releaseLock();
  }
}

function tutorStream(
  scope: Awaited<ReturnType<typeof scopeFor>>,
  turn: TutorTurn,
  signal: AbortSignal,
) {
  const encoder = new TextEncoder();
  const aborter = new AbortController();
  const abort = () => aborter.abort();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: unknown) => {
        if (open)
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      emit({ status: "working" });
      void sendTurn(scope, turn, aborter.signal)
        .then((chat) => emit({ chat }))
        .catch(async (error: unknown) => {
          const response = errorResponse(error);
          emit(await response.json());
        })
        .finally(() => {
          signal.removeEventListener("abort", abort);
          if (open) controller.close();
        });
    },
    cancel() {
      open = false;
      signal.removeEventListener("abort", abort);
      abort();
    },
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson",
      "Cache-Control": "private, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export async function POST(request: Request, context: Context) {
  try {
    const scope = await scopeFor(request, context);
    const parsed = actions.safeParse(await boundedJson(request));
    if (!parsed.success) throw new FinalsError("This study action is invalid.");
    const action = parsed.data;
    if (scope.customOnly && action.action === "gradeTutor")
      throw new FinalsError("This study view is unavailable.", 404);
    if (scope.customOnly && action.action === "send") {
      if (action.mode === "ask" && !action.attemptId && !action.qid) {
        if (!action.text)
          throw new FinalsError("Enter a question about this course.");
      } else if (
        action.mode !== "explain" ||
        !action.attemptId ||
        !action.qid
      ) {
        throw new FinalsError(
          "Open a graded question to request an explanation.",
          404,
        );
      }
    }
    switch (action.action) {
      case "start":
        return json(await startAttempt(scope, action));
      case "save":
        return json(await saveAttempt(scope, action));
      case "submit":
        return json(await submitAttempt(scope, action.id, action.revision));
      case "review-flag":
        return json(await setPersistentReviewFlag(scope, action));
      case "report-question":
        return json(await reportQuestion(scope, action));
      case "send":
        return tutorStream(scope, action, request.signal);
      case "stop": {
        await stopChat(scope, action.chatId, action.runId);
        return json({ ok: true });
      }
      case "deleteChat": {
        await dropChat(scope, action.chatId);
        return json({ ok: true });
      }
      case "gradeTutor":
        return json(
          await gradeTutorQuestion(
            scope,
            action.chatId,
            action.messageId,
            action.index,
            action.choice,
          ),
        );
    }
  } catch (error) {
    return errorResponse(error);
  }
}
