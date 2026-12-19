import { z } from "zod";
import { findCourse } from "./catalog";
import { db, FinalsError } from "./db";
import { tutorModes } from "./types";

const uuid = z.string().uuid();
const source = z
  .object({
    documentId: z.string().min(1).max(100),
    page: z.number().int().positive().nullable(),
    label: z.string().min(1).max(180),
  })
  .strict();
const citation = z
  .object({
    id: z.string().regex(/^S[1-7]$/),
    text: z.string().max(1800),
    source,
    quote: z.string().max(450).optional(),
  })
  .strict();
const item = z
  .object({
    prompt: z.string().min(1).max(1500),
    questionId: z.string().max(100).optional(),
    options: z.array(z.string().max(500)).max(6).optional(),
    answer: z.number().int().nonnegative().max(5).optional(),
    explanation: z.string().max(2200).optional(),
    reveal: z.string().max(2200).optional(),
    selected: z.number().int().nonnegative().max(5).optional(),
    sources: z.array(source).max(10),
    citations: z.array(citation).max(10).optional(),
  })
  .strict();
const questionView = z
  .object({
    id: z.string().min(1).max(100),
    number: z.number().int().positive(),
    stem: z.string().min(1).max(4000),
    options: z.array(z.string().max(1000)).max(6),
    provenance: z.enum(["course-evidence", "general-knowledge"]).optional(),
    fields: z
      .array(
        z
          .object({
            id: z.string().max(40),
            label: z.string().max(200),
            unit: z.string().max(60).optional(),
            decimals: z.number().int().min(0).max(8).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    figures: z
      .array(
        z
          .object({
            id: z.string().max(100),
            alt: z.string().max(400),
            documentId: z.string().max(100),
            page: z.number().int().positive(),
          })
          .strict(),
      )
      .max(10)
      .optional(),
  })
  .strict();
const answer = z.union([
  z.enum(["A", "B", "C", "D", "E"]),
  z.record(z.string().min(1).max(40), z.string().max(140)),
]);
const review = z
  .object({
    id: z.string().min(1).max(100),
    answer: z.enum(["A", "B", "C", "D", "E"]).optional(),
    answerText: z.string().max(3000).optional(),
    response: answer.nullable(),
    fieldResults: z
      .array(
        z
          .object({
            id: z.string().max(40),
            label: z.string().max(200),
            unit: z.string().max(60).optional(),
            decimals: z.number().int().min(0).max(8).optional(),
            expected: z.string().max(140),
            response: z.string().max(140),
            correct: z.boolean(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    correct: z.boolean(),
    rationale: z.string().max(3000),
    rationaleSource: source.optional(),
    objectiveIds: z.array(z.string().max(115)).max(90),
    sources: z.array(source).max(10),
    provenance: z.enum(["course-evidence", "general-knowledge"]).optional(),
  })
  .strict();
const graded = z.object({ question: questionView, feedback: review }).strict();
const message = z
  .object({
    id: uuid,
    role: z.enum(["student", "tutor"]),
    text: z.string().max(2200),
    mode: z.enum(tutorModes),
    title: z.string().max(180).optional(),
    items: z.array(item).max(10).optional(),
    sources: z.array(source).max(10).optional(),
    citations: z.array(citation).max(10).optional(),
    status: z
      .enum(["grounded", "clarify", "unsupported", "unavailable"])
      .optional(),
    blocks: z
      .array(
        z
          .object({
            text: z.string().max(2200),
            citations: z
              .array(
                z
                  .object({
                    id: z.string().regex(/^S[1-7]$/),
                    quote: z.string().max(450).optional(),
                  })
                  .strict(),
              )
              .max(10),
          })
          .strict(),
      )
      .max(20)
      .optional(),
    unanswered: z.string().max(1200).optional(),
    retryable: z.boolean().optional(),
    retryAt: z.number().int().positive().optional(),
    graded: graded.optional(),
    topic: z.string().max(115).optional(),
    practiceReference: z
      .object({
        version: z.string().regex(/^V[1-9][0-9]?$/),
        question: z.string().max(2000).optional(),
        wantsKey: z.boolean().optional(),
      })
      .strict()
      .optional(),
    explanation: z
      .object({ attemptId: uuid, qid: z.string().max(100) })
      .strict()
      .optional(),
  })
  .strict();
const chatSchema = z
  .object({
    id: uuid,
    course: z.string().min(1).max(100),
    title: z.string().min(1).max(80),
    createdAt: z.number().int().positive(),
    updatedAt: z.number().int().positive(),
    messages: z.array(message).min(1).max(60),
  })
  .strict();
const batchSchema = z.array(chatSchema).max(20);
type Chat = z.infer<typeof chatSchema>;
type ChatRow = {
  id: string;
  user_id: string;
  course: string;
  title: string;
  updated_at: number;
  messages: string;
};

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => JSON.stringify(key) + ":" + canonical(child))
      .join(",") +
    "}"
  );
}

async function stableChatId(userId: string, sourceId: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(userId + "\0guest-tutor-chat-v1\0" + sourceId),
    ),
  );
  digest[6] = (digest[6] & 15) | 80;
  digest[8] = (digest[8] & 63) | 128;
  const hex = [...digest.subarray(0, 16)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function importGuestTutorChats(userId: string, value: unknown) {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success)
    throw new FinalsError("This guest conversation import is invalid.");
  const chats: Chat[] = parsed.data;
  if (
    new Set(chats.map(({ id }) => id)).size !== chats.length ||
    chats.some(
      ({ messages }) =>
        new Set(messages.map(({ id }) => id)).size !== messages.length,
    )
  )
    throw new FinalsError(
      "This guest conversation import contains duplicate IDs.",
    );
  const now = Date.now();
  for (const chat of chats) {
    const catalog = findCourse(chat.course);
    if (!catalog)
      throw new FinalsError(
        "A guest conversation refers to an unavailable course.",
        422,
      );
    if (
      chat.updatedAt < chat.createdAt ||
      chat.createdAt > now + 5 * 60_000 ||
      chat.updatedAt > now + 5 * 60_000
    )
      throw new FinalsError(
        "A guest conversation contains an invalid timestamp.",
        422,
      );
    const objectives = new Set(catalog.data.objectives.map(({ id }) => id));
    if (
      chat.messages.some(
        ({ topic }) =>
          topic &&
          !catalog.data.objectives.some(
            (objective) => objective.id === topic || objective.topic === topic,
          ),
      ) ||
      chat.messages.some(
        ({ graded: item }) =>
          item && item.feedback.objectiveIds.some((id) => !objectives.has(id)),
      )
    )
      throw new FinalsError(
        "A guest conversation contains unavailable course context.",
        422,
      );
  }

  const acknowledgedIds: string[] = [];
  for (const chat of chats) {
    const id = await stableChatId(userId, chat.id);
    const messages = JSON.stringify(chat.messages);
    await db()
      .prepare(
        `INSERT INTO finals_chats(id,user_id,course,title,updated_at,messages,run_id,run_until)
      VALUES(?,?,?,?,?,?,NULL,0) ON CONFLICT(id) DO UPDATE SET title=excluded.title,updated_at=excluded.updated_at,messages=excluded.messages
      WHERE finals_chats.user_id=excluded.user_id AND finals_chats.course=excluded.course AND finals_chats.updated_at<=excluded.updated_at`,
      )
      .bind(id, userId, chat.course, chat.title, chat.updatedAt, messages)
      .run();
    const stored = await db()
      .prepare(
        "SELECT id,user_id,course,title,updated_at,messages FROM finals_chats WHERE id=?",
      )
      .bind(id)
      .first<ChatRow>();
    if (
      stored &&
      stored.user_id === userId &&
      stored.course === chat.course &&
      stored.title === chat.title &&
      stored.updated_at === chat.updatedAt &&
      canonical(JSON.parse(stored.messages)) === canonical(chat.messages)
    )
      acknowledgedIds.push(chat.id);
  }
  return { acknowledgedIds };
}
