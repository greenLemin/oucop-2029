import { z } from "zod";
import { requireChat } from "@/lib/chat/access";
import { listAttachments } from "@/lib/chat/files";
import { chatConfiguration, runProbe } from "@/lib/chat/models";
import { courseSources, indexAttachment } from "@/lib/chat/retrieval";
import { startRun } from "@/lib/chat/runs";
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
import { errorResponse, FinalsError, json } from "@/lib/finals/db";

export const dynamic = "force-dynamic";
type Context = { params: Promise<{ path: string[] }> };
const id = z.string().uuid();
const ids = z.array(id).max(50);
const title = z.string().trim().min(1).max(120);
const runShape = z
  .object({
    id,
    text: z.string().max(100_000).optional(),
    parentId: id.optional(),
    editId: id.optional(),
    regenerateId: id.optional(),
    model: z.string().max(50),
    effort: z.string().max(12),
    study: z.boolean().optional(),
    quiz: z.boolean().optional(),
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
      if (size > 450_000)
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

async function handle(request: Request, context: Context) {
  try {
    const owner = (await requireChat(request)).userId;
    const { path } = await context.params;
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
      if (item === "probe" && method === "POST") {
        const { key } = await body(
          request,
          z.object({ key: z.string().max(40) }),
        );
        return json({ capability: await runProbe(key, request.signal) });
      }
    }
    if (resource === "sources" && !item && method === "GET")
      return json({ sources: courseSources() });
    if (resource === "skills" && !action) {
      if (!item && method === "GET")
        return json({ skills: await listSkills(owner) });
      if (!item && method === "POST")
        return json(
          { skill: await putSkill(owner, await body(request, skillShape)) },
          201,
        );
      if (id.safeParse(item).success) {
        if (method === "PATCH")
          return json({
            skill: await putSkill(owner, await body(request, skillShape), item),
          });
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
          return json({ thread: await createThread(owner, input.title) }, 201);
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
                  z.object({ title: title.optional(), headId: id.optional() }),
                ),
              ),
            });
          if (method === "DELETE") {
            await deleteThread(owner, item);
            return new Response(null, { status: 204 });
          }
        }
        if (action === "runs" && !subaction) {
          if (method === "POST" && !target)
            return await startRun(
              request,
              owner,
              item,
              await body(request, runShape),
            );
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
  } catch (error) {
    return errorResponse(error);
  }
}

export const GET = handle;
export const POST = handle;
export const PATCH = handle;
export const DELETE = handle;
