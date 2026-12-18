import { drillCounts, getAttempt, listAttempts, reviewQueue, saveAttempt, setPersistentReviewFlag, startAttempt, submitAttempt } from "@/lib/finals/attempts";
import { finalsActionSchema, qidSchema, topicSchema, uuidSchema } from "@/lib/finals/api-schema";
import { findCourse } from "@/lib/finals/catalog";
import { errorResponse, FinalsError, json, requireApiUser } from "@/lib/finals/db";
import { generationCorpusReady, retrieveEvidence } from "@/lib/finals/corpus";
import { dropChat, getChat, gradeTutorQuestion, listChats, sendTurn, stopChat } from "@/lib/finals/tutor";
import { questionReportStatus, reportQuestion } from "@/lib/finals/question-reports";
import { providerAvailable } from "@/lib/finals/tutor-ai";
import type { TutorTurn } from "@/lib/finals/tutor";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ course: string }> };

async function scopeFor(request: Request, context: Context) {
  const person = await requireApiUser(request);
  const { course } = await context.params;
  const catalog = findCourse(course);
  if (!catalog) throw new FinalsError("This course is unavailable.", 404);
  return {
    user: person.userId, course, courseTitle: catalog.title, data: catalog.data, customOnly: catalog.customOnly,
    clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
  };
}

function requiredId(value: string | null) {
  const id = uuidSchema.safeParse(value);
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
      const query = (search.get("q") ?? "").trim().slice(0, 150);
      const requestedGroup = (search.get("group") ?? "").trim().slice(0, 80);
      const group = catalog.data.documents.some((doc) => doc.group === requestedGroup) ? requestedGroup : undefined;
      return json({ matches: query.length >= 2 ? await retrieveEvidence({ course, data: catalog.data }, query, undefined,
        { purpose: "materials", signal: request.signal, materialsGroup: group }) : [] });
    }
    const scope = await scopeFor(request, context);
    switch (view) {
      case "attempt": return json(await getAttempt(scope, requiredId(id)));
      case "attempts": {
        const offset = Math.max(0, Math.min(3000, Number.parseInt(search.get("offset") ?? "", 10) || 0));
        return json(await listAttempts(scope, offset));
      }
      case "review": return json(await reviewQueue(scope));
      case "drill-counts": {
        const requestedFocus = topicSchema.safeParse(search.get("focus") ?? "mixed");
        if (!requestedFocus.success) throw new FinalsError("Choose a valid practice topic.", 400);
        return json(await drillCounts(scope, requestedFocus.data));
      }
      case "question-report": {
        const questionId = qidSchema.safeParse(search.get("qid"));
        if (!questionId.success) throw new FinalsError("That question is unavailable.", 404);
        return json(await questionReportStatus(scope, requiredId(id), requiredId(search.get("attemptId")), questionId.data));
      }
      case "chat": return json(await getChat(scope, requiredId(id)));
      case "chats": {
        const [chats, corpusReady] = await Promise.all([
          listChats(scope),
          scope.customOnly ? generationCorpusReady(scope).catch(() => false) : undefined,
        ]);
        return json({ chats, available: providerAvailable(), corpusReady });
      }
      default: return json({ error: "This study view is unavailable." }, 404);
    }
  } catch (error) {
    return errorResponse(error);
  }
}

async function boundedJson(request: Request) {
  if (!request.headers.get("Content-Type")?.startsWith("application/json") || !request.body)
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
    try { return JSON.parse(body + decoder.decode()) as unknown; }
    catch { throw new FinalsError("This request is invalid.", 400); }
  } finally {
    stream.releaseLock();
  }
}

function tutorStream(scope: Awaited<ReturnType<typeof scopeFor>>, turn: TutorTurn, signal: AbortSignal) {
  const encoder = new TextEncoder();
  const aborter = new AbortController();
  const abort = () => aborter.abort();
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: unknown) => {
        if (open) controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      emit({ status: "working" });
      void sendTurn(scope, turn, aborter.signal).then((chat) => emit({ chat })).catch(async (error: unknown) => {
        const response = errorResponse(error);
        emit(await response.json());
      }).finally(() => {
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
    headers: { "Content-Type": "application/x-ndjson", "Cache-Control": "private, no-store, no-transform", "X-Content-Type-Options": "nosniff" },
  });
}

export async function POST(request: Request, context: Context) {
  try {
    const scope = await scopeFor(request, context);
    const parsed = finalsActionSchema.safeParse(await boundedJson(request));
    if (!parsed.success) throw new FinalsError("This study action is invalid.");
    const action = parsed.data;
    if (scope.customOnly && action.action === "gradeTutor") throw new FinalsError("This study view is unavailable.", 404);
    if (scope.customOnly && action.action === "send") {
      if (action.mode === "ask" && !action.attemptId && !action.qid) {
        if (!action.text) throw new FinalsError("Enter a question about this course.");
      } else if (action.mode !== "explain" || !action.attemptId || !action.qid) {
        throw new FinalsError("Open a graded question to request an explanation.", 404);
      }
    }
    switch (action.action) {
      case "start": return json(await startAttempt(scope, action));
      case "save": return json(await saveAttempt(scope, action));
      case "submit": return json(await submitAttempt(scope, action.id, action.revision));
      case "review-flag": return json(await setPersistentReviewFlag(scope, action));
      case "report-question": return json(await reportQuestion(scope, action));
      case "send": return tutorStream(scope, action, request.signal);
      case "stop": {
        await stopChat(scope, action.chatId, action.runId);
        return json({ ok: true });
      }
      case "deleteChat": {
        await dropChat(scope, action.chatId);
        return json({ ok: true });
      }
      case "gradeTutor": return json(await gradeTutorQuestion(scope, action.chatId, action.messageId, action.index, action.choice));
    }
  } catch (error) {
    return errorResponse(error);
  }
}
