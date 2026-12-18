import { meter } from "./meter";
import { waitUntil } from "@/lib/worker-context";
import { admitGuestThreadWrite, admitProviderCall, releaseProviderCall } from "@/lib/finals/ai-admission";
import { z } from "zod";
import type { TutorScope } from "./tutor";
import { deleteAttachment, listAttachments, readAttachment, saveExtractedPages, uploadAttachment } from "./files";
import { completeMultipart, startMultipart, uploadPart } from "./multipart";
import { chatConfiguration, runProbe } from "@/lib/chat/models";
import { courseSources, indexAttachment } from "@/lib/chat/retrieval";
import { abortActiveRun, startRun } from "@/lib/chat/runs";
import {
  cancelRun,
  createThread,
  deleteSkill,
  deleteThread,
  getThread,
  gradeQuiz,
  listSkills,
  listThreads,
  putSkill,
  threadDetail,
  updateThread,
} from "@/lib/chat/store";
import { config, FinalsError, json } from "@/lib/finals/db";


const id = z.string().uuid();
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
  const pool = tutor ? (tutor.guest ? "anonymous" : "tutor") : "private-chat";
  const admission = {
    user: tutor?.user ?? owner,
    pool,
    clientIp: request.headers.get("cf-connecting-ip")?.trim() || undefined,
    unseededGuest: tutor?.unseededGuest,
  };
  let leaseId: string | undefined;
  let acquiring: Promise<string> | undefined;
  let released = false;
  let retained = false;

  const acquire = async () => {
    if (leaseId) return leaseId;
    if (!acquiring) {
      acquiring = admitProviderCall(admission).then(
        (id) => {
          leaseId = id;
          return id;
        },
        (error) => {
          acquiring = undefined;
          throw error;
        },
      );
    }
    return acquiring;
  };

  const release = async () => {
    if (released) return;
    released = true;
    const id = leaseId ?? (acquiring ? await acquiring.catch(() => undefined) : undefined);
    if (id) await releaseProviderCall(id).catch(() => {});
  };

  return meter.run(
    {
      async measure(kind, call) {
        await acquire();
        const start = Date.now();
        let success = false;
        try {
          const result = await call();
          success = true;
          return result;
        } finally {
          console.info("chat_provider", { pool, kind, success, ms: Date.now() - start });
        }
      },
      retainLease() {
        retained = true;
        return release;
      },
    },
    async () => {
      try {
        return await dispatchChat(request, path, owner, tutor);
      } finally {
        if (!retained) {
          const pending = release();
          waitUntil(pending);
          await pending;
        }
      }
    },
  );
}
async function dispatchChat(request: Request, path: string[], owner: string, tutor?: TutorScope) {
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
      if (tutor?.guest) throw new FinalsError("Sign in to save custom skills.", 401);
      return json(
        { skill: await putSkill(owner, await body(request, skillShape)) },
        201,
      );
    }
    if (id.safeParse(item).success) {
      if (method === "PATCH") {
        if (tutor?.guest) throw new FinalsError("Sign in to save custom skills.", 401);
        return json({
          skill: await putSkill(owner, await body(request, skillShape), item),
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
        if (tutor?.guest) {
          await admitGuestThreadWrite({
            user: tutor.user,
            clientIp: request.headers.get("cf-connecting-ip") ?? undefined,
          });
        }
        const input = await body(
          request,
          z.object({ title: title.optional() }),
        );
        return json(
          {
            thread: await createThread(
              owner,
              input.title,
              tutor?.guest ? { guest: true } : undefined,
            ),
          },
          201,
        );
      }
    } else if (id.safeParse(item).success) {
      if (!action) {
        if (method === "GET") {
          const result = await threadDetail(
            owner,
            item,
            search.get("before") ?? undefined,
          );
          return json({
            ...result,
            attachments: await listAttachments(item, owner),
          });
        }
        if (method === "PATCH")
          return json({
            thread: await updateThread(
              owner,
              item,
              await body(
                request,
                z.object({ title: title.optional(), headId: id.optional(), pinned:z.boolean().optional() }),
              ),
            ),
          });
        if (method === "DELETE") {
          await deleteThread(owner, item);
          return new Response(null, { status: 204 });
        }
      }
      if (action === "attachments")
        return attachmentAction(request, owner, item, path.slice(3), tutor);
      if (action === "runs" && !subaction) {
        if (method === "POST" && !target) {
          const input = await body(request, runShape);
          if (!tutor && input.studyContext) throw new FinalsError("Invalid study context.");
          if (tutor && config.FINALS_LIVE_AI === "false")
            throw new FinalsError("AI tutoring is temporarily unavailable.", 503);
          if (tutor && input.sourceIds?.length) {
            const allowed = new Set(courseSources(tutor.course).map(({ id }) => id));
            if (input.sourceIds.some((key) => !allowed.has(key)))
              throw new FinalsError("Choose materials from this course.");
          }
          return startRun(request, owner, item, input, tutor);
        }
        if (method === "DELETE" && id.safeParse(target).success) {
          await getThread(owner, item);
          abortActiveRun(owner, item, target);
          await cancelRun(owner, item, target);
          return new Response(null, { status: 204 });
        }
      }
      if (action === "index" && !target && method === "POST") {
        if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
        const { id: attachment } = await body(request, z.object({ id }));
        const { key, embedding } = await chatConfiguration();
        if (!key || !embedding?.alias)
          return json({ more: false, indexed: 0, retrieval: "full-text" });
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
  tutor?: TutorScope,
) {
  const [file, action, part] = path;
  const method = request.method;
  if (!file) {
    if (method === "GET") return json({ attachments: await listAttachments(thread, owner) });
    if (method === "POST") {
      if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
      return json({ attachment: await uploadAttachment(request, thread, owner) }, 201);
    }
  }
  if (file === "multipart" && !action && method === "POST") {
    if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
    const input = await body(request, z.object({
      attachmentId: id.optional(), name: z.string().optional(), mimeType: z.string().optional(),
      size: z.number().optional(), duration: z.number().optional(),
    }), 4096);
    return json(await startMultipart(thread, owner, input));
  }
  if (id.safeParse(file).success && path.length <= 3) {
    if (!action && method === "GET") return readAttachment(request, thread, owner, file);
    if (!action && method === "DELETE") {
      await deleteAttachment(thread, owner, file);
      return new Response(null, { status: 204 });
    }
    if (action === "parts" && part && method === "PUT") {
      if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
      return json({ part: await uploadPart(request, thread, owner, file, Number(part)) });
    }
    if (action === "complete" && !part && method === "POST") {
      if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
      return json({ attachment: await completeMultipart(thread, owner, file) });
    }
    if (action === "extract" && !part && method === "POST") {
      if (tutor?.guest) throw new FinalsError("Sign in to upload files.", 401);
      const input = await body(request, z.object({
        pages: z.array(z.object({
          content: z.string(),
          locator: z.object({ page: z.number().optional(), slide: z.number().optional(), section: z.string().optional() }).optional(),
        })),
        offset: z.number().default(0), done: z.boolean().default(false),
      }), 2_100_000);
      await saveExtractedPages(thread, owner, file, input.pages, input.offset, input.done);
      return json({ status: input.done ? "ready" : "processing" });
    }
  }
  throw new FinalsError("File action not found.", 404);
}
