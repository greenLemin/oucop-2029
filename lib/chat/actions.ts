import { meter, type MeterMetadata, type MeterReporter } from "./meter";
import { ProviderError } from "./provider";
import {
  admitGuestChatWrite,
  admitProviderCall,
  admitTutorAccountWrite,
  releaseProviderCall,
} from "@/lib/finals/ai-admission";
import {settleCleanup} from "@/lib/worker-context";
import { logInfo } from "../observability/logger";
import { z } from "zod";
import { tutorQuotaTier, type ChatQuotaTier, type TutorScope } from "./tutor";
import {
  deleteAttachment,
  listAttachments,
  readAttachment,
  readAttachmentSource,
  saveExtractedPages,
  uploadAttachment,
} from "./files";
import { completeMultipart, startMultipart, uploadPart } from "./multipart";
import { chatConfiguration, runProbe } from "@/lib/chat/models";
import { courseSources, indexAttachment } from "@/lib/chat/retrieval";
import { startRun } from "@/lib/chat/runs";
import {
  cancelRun,
  createThread,
  deleteSkill,
  deleteThread,
  getMessageQuizEligibility,
  getThread,
  gradeQuiz,
  listSkills,
  listThreads,
  putSkill,
  threadDetail,
  updateThread,
} from "@/lib/chat/store";
import { quotaPolicyForTier } from "@/lib/chat/guest-limits";
import { config, FinalsError, json } from "@/lib/finals/db";


const id = z.uuid();
const ids = z.array(id).max(50);
const title = z.string().trim().min(1).max(120);
const runShape = z
  .object({
    id,
    text: z.string().max(100_000).optional(),
    studyContext: z.object({
      label: z.string().trim().min(1).max(180), context: z.string().trim().min(1).max(16000),
    }).optional(),
    parentId: id.optional(),
    editId: id.optional(),
    regenerateId: id.optional(),
    model: z.string().max(50),
    effort: z.string().max(12),
    study: z.boolean().optional(),
    quiz: z.boolean().optional(),
    preferences:z.object({mode:z.enum(["ask","teach","hint","compare","calculation","case","guide","cards","quiz"]),depth:z.enum(["brief","standard","detailed"]),count:z.number().int().min(1).max(12),difficulty:z.enum(["foundational","exam","challenge"])}).optional(),
    quizFromId: id.optional(),
    drillQuizId: id.optional(),
    skillIds: ids.optional(),
    threadSkillIds: ids.optional(),
    attachmentIds: ids.optional(),
    sourceIds: z.array(z.string().max(220)).max(100).optional(),
    evidenceOnly: z.boolean().optional(),
  })
  .refine(
    ({ editId, regenerateId, quizFromId, drillQuizId }) =>
      [editId, regenerateId, quizFromId, drillQuizId].filter(Boolean).length <=
      1,
  );

const skillShape = z.object({
  name: z.string().trim().min(1).max(80),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  description: z.string().trim().max(500).default(""),
  instructions: z.string().trim().min(1).max(4500),
});

async function body<Shape extends z.ZodType>(
  request: Request,
  shape: Shape,
  maxBytes = 450_000,
): Promise<z.output<Shape>> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    throw new FinalsError("Send a JSON request.", 415);
  const reader = request.body?.getReader();
  if (!reader) throw new FinalsError("Provide the action details.");
  let size = 0;
  let content = "";
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes)
        throw new FinalsError("The request is too large.", 413);
      content += decoder.decode(value, { stream: true });
    }
    content += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const parsed = shape.safeParse(JSON.parse(content));
    if (parsed.success) return parsed.data;
  } catch {
    /* report the same validation error */
  }
  throw new FinalsError("One or more action details are invalid.");
}

export async function chatAction(request: Request, path: string[], owner: string, tutor?: TutorScope) {
  const tier = tutorQuotaTier(tutor);
  const limitTutorWrite = async () => {
    if (tier === "guest") {
      await admitGuestChatWrite({
        user: tutor!.user,
        clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
      });
    } else if (tier === "tutor-account") {
      await admitTutorAccountWrite({
        user: tutor!.user,
        clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
      });
    }
  };
  return meter.run(async (kind, call, initial) => {
    const pool = tutor ? (tutor.guest ? "anonymous" : "tutor") : "private-chat";
    const id = await admitProviderCall({
      user: tutor?.user ?? owner,
      pool,
      clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
    });
    const start = Date.now();
    let success = false;
    const meta: MeterMetadata = { ...initial };
    const report: MeterReporter = (update) => {
      for (const [key, value] of Object.entries(update)) {
        if (value !== undefined) {
          (meta as Record<string, unknown>)[key] = value;
        }
      }
    };
    try {
      const result = await call(report);
      success = true;
      return result;
    } catch (error) {
      if (error instanceof ProviderError) {
        if (meta.status === undefined && error.status !== undefined) {
          meta.status = error.status;
        }
        if (meta.code === undefined) {
          meta.code = error.code;
        }
        if (meta.retries === undefined && error.retries !== undefined) {
          meta.retries = error.retries;
        }
        if (meta.requestId === undefined && error.requestId !== undefined) {
          meta.requestId = error.requestId;
        }
      } else if (meta.code === undefined && error instanceof Error) {
        meta.code = error.name;
      }
      throw error;
    } finally {
      await settleCleanup(() => releaseProviderCall(id));
      logInfo("chat_provider", {
        pool,
        kind,
        success,
        ms: Date.now() - start,
        model: meta.model,
        inputTokens: meta.inputTokens,
        outputTokens: meta.outputTokens,
        retries: meta.retries ?? 0,
        status: meta.status,
        code: meta.code,
        requestId: meta.requestId,
      });
    }
  }, () => dispatchChat(request, path, owner, tutor, tier, limitTutorWrite));
}
async function dispatchChat(request: Request, path: string[], owner: string, tutor: TutorScope | undefined, tier: ChatQuotaTier, limitTutorWrite: () => Promise<void>) {
  const [resource, item, action, target, subaction] = path;
  const method = request.method;
  const search = new URL(request.url).searchParams;

  if (resource === "models" && !action) {
    if (!item && method === "GET") {
      const configuration = await chatConfiguration();
      const models = configuration.models.map(
        ({
          key,
          label,
          context,
          efforts,
          defaultEffort,
          status,
          reason,
          media,
        }) => ({
          key,
          label,
          context,
          efforts,
          defaultEffort,
          status,
          reason,
          media,
        }),
      );
      return json({
        models,
        retrieval: configuration.embedding?.alias ? "semantic" : "full-text",
        embedding: configuration.embedding,
      });
    }
    if (!tutor && item === "probe" && method === "POST") {
      const { key } = await body(
        request,
        z.object({ key: z.string().max(40) }),
      );
      return json({ capability: await runProbe(key, request.signal) });
    }
  }
  if (resource === "sources" && !item && method === "GET")
    return json({ sources: courseSources(tutor?.course) });
  if (resource === "skills" && !action) {
    if (!item && method === "GET")
      return json({ skills: await listSkills(owner) });
    if (!item && method === "POST") {
      const input = await body(request, skillShape);
      await limitTutorWrite();
      return json(
        { skill: await putSkill(owner, input, undefined, tier) },
        201,
      );
    }
    if (id.safeParse(item).success) {
      if (method === "PATCH") {
        const input = await body(request, skillShape);
        await limitTutorWrite();
        return json({
          skill: await putSkill(owner, input, item, tier),
        });
      }
      if (method === "DELETE") {
        await deleteSkill(owner, item);
        return new Response(null, { status: 204 });
      }
    }
  }
  if (resource === "threads") {
    if (!item) {
      if (method === "GET")
        return json({
          threads: await listThreads(
            owner,
            (search.get("q") ?? "").slice(0, 160),
          ),
        });
      if (method === "POST") {
        const input = await body(
          request,
          z.object({ title: title.optional() }),
        );
        await limitTutorWrite();
        return json({ thread: await createThread(owner, input.title, tier) }, 201);
      }
    } else if (id.safeParse(item).success) {
      if (!action) {
        if (method === "GET") {
          return json(
            await threadDetail(
              owner,
              item,
              search.get("before") ?? undefined,
            ),
          );
        }
        if (method === "PATCH") {
          const input = await body(
            request,
            z.object({
              title: title.optional(),
              headId: id.optional(),
              pinned: z.boolean().optional(),
              threadSkillIds: ids.optional(),
            }),
          );
          await limitTutorWrite();
          return json({
            thread: await updateThread(owner, item, input),
          });
        }
        if (method === "DELETE") {
          await deleteThread(owner, item);
          return new Response(null, { status: 204 });
        }
      }
      if (
        action === "messages" &&
        !subaction &&
        id.safeParse(target).success &&
        method === "GET"
      ) {
        return json(await getMessageQuizEligibility(owner, item, target));
      }
      if (action === "attachments")
        return attachmentAction(
          request,
          owner,
          item,
          path.slice(3),
          tier,
          limitTutorWrite,
        );
      if (action === "runs" && !subaction) {
        if (method === "POST" && !target) {
          const input = await body(request, runShape);
          if (!tutor && input.studyContext) throw new FinalsError("Invalid study context.");
          if (tutor && config.FINALS_LIVE_AI === "false")
            throw new FinalsError("AI tutoring is temporarily unavailable.", 503);
          if (input.sourceIds?.length) {
            const allowed = new Set(courseSources(tutor?.course).map(({ id }) => id));
            if (input.sourceIds.some((key) => !allowed.has(key)))
              throw new FinalsError(
                tutor ? "Choose materials from this course." : "Choose materials from active courses.",
              );
          }
          const policy = quotaPolicyForTier(tier);
          if (
            policy &&
            ((input.text?.length ?? 0) > policy.maxMessageChars ||
              (input.studyContext?.context.length ?? 0) >
                policy.maxStudyContextChars)
          )
            throw new FinalsError(
              tier === "guest"
                ? "Guest messages must be 12,000 characters or fewer, with study context under 8,000 characters. Sign in for larger inputs."
                : `Tutor Chat messages must be ${policy.maxMessageChars.toLocaleString("en-US")} characters or fewer, with study context under ${policy.maxStudyContextChars.toLocaleString("en-US")} characters.`,
              413,
            );
          return startRun(request, owner, item, input, tutor);
        }
        if (method === "DELETE" && id.safeParse(target).success) {
          await getThread(owner, item);
          await cancelRun(owner, item, target);
          return new Response(null, { status: 204 });
        }
      }
      if (action === "index" && !target && method === "POST") {
        const { id: attachment } = await body(request, z.object({ id }));
        const { key, embedding } = await chatConfiguration();
        if (!key || !embedding?.alias)
          return json({ more: false, indexed: 0, retrieval: "full-text" });
        await limitTutorWrite();
        return json(
          await indexAttachment(
            owner,
            item,
            attachment,
            key,
            embedding,
            AbortSignal.any([request.signal, AbortSignal.timeout(8000)]),
          ),
        );
      }
      if (
        action === "quizzes" &&
        id.safeParse(target).success &&
        subaction === "attempts" &&
        path.length === 5 &&
        method === "POST"
      ) {
        const { answers } = await body(
          request,
          z.object({ answers: z.record(id, z.number().int().min(0).max(4)) }),
        );
        await limitTutorWrite();
        return json({
          attempt: await gradeQuiz(owner, item, target, answers),
        });
      }
    }
  }
  throw new FinalsError("Chat action not found.", 404);
}

async function attachmentAction(
  request: Request,
  owner: string,
  thread: string,
  path: string[],
  tier: ChatQuotaTier = "private-chat",
  limitTutorWrite: () => Promise<void>,
) {
  const [file, action, part] = path;
  const method = request.method;
  if (!file) {
    if (method === "GET") return json({ attachments: await listAttachments(thread, owner) });
    if (method === "POST")
      return json(
        {
          attachment: await uploadAttachment(
            request,
            thread,
            owner,
            tier,
            limitTutorWrite,
          ),
        },
        201,
      );
  }
  if (file === "multipart" && !action && method === "POST") {
    const input = await body(request, z.object({
      attachmentId: id.optional(), name: z.string().optional(), mimeType: z.string().optional(),
      size: z.number().optional(), duration: z.number().optional(),
    }), 4096);
    return json(
      await startMultipart(
        thread,
        owner,
        input,
        tier,
        limitTutorWrite,
      ),
    );
  }
  if (id.safeParse(file).success && path.length <= 3) {
    if (!action && method === "GET") return readAttachment(request, thread, owner, file);
    if (action === "source" && !part && method === "GET") {
      const chunk = new URL(request.url).searchParams.get("chunk") || undefined;
      return json(await readAttachmentSource(thread, owner, file, chunk));
    }
    if (!action && method === "DELETE") {
      await deleteAttachment(thread, owner, file);
      return new Response(null, { status: 204 });
    }
    if (action === "parts" && part && method === "PUT")
      return json({
        part: await uploadPart(
          request,
          thread,
          owner,
          file,
          Number(part),
          tier,
          limitTutorWrite,
        ),
      });
    if (action === "complete" && !part && method === "POST")
      return json({
        attachment: await completeMultipart(
          thread,
          owner,
          file,
          tier,
          limitTutorWrite,
        ),
      });
    if (action === "extract" && !part && method === "POST") {
      const input = await body(request, z.object({
        pages: z.array(z.object({
          content: z.string(),
          locator: z.object({ page: z.number().optional(), slide: z.number().optional(), section: z.string().optional() }).optional(),
        })),
        offset: z.number().default(0), done: z.boolean().default(false),
      }), 2_100_000);
      await saveExtractedPages(
        thread,
        owner,
        file,
        input.pages,
        input.offset,
        input.done,
        tier,
        limitTutorWrite,
      );
      return json({ status: input.done ? "ready" : "processing" });
    }
  }
  throw new FinalsError("File action not found.", 404);
}
