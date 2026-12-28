import { z } from "zod";
import { findCourse } from "./catalog";
import { db, FinalsError } from "./db";
import { guestAttemptId } from "./guest-import-contract";
import { canonicalJson, stableUuidV5 } from "./guest-import-utils";
import { tutorModes } from "./types";

const uuid = z.uuid();
const source = z.strictObject({ documentId: z.string().min(1).max(100), page: z.number().int().positive().nullable(), label: z.string().min(1).max(180) });
const citation = z.strictObject({ id: z.string().regex(/^S[1-7]$/), text: z.string().max(1800), source, quote: z.string().max(450).optional() });
const item = z.strictObject({ prompt: z.string().min(1).max(1500), questionId: z.string().max(100).optional(), options: z.array(z.string().max(500)).max(6).optional(),
  answer: z.number().int().nonnegative().max(5).optional(), explanation: z.string().max(2200).optional(), reveal: z.string().max(2200).optional(),
  selected: z.number().int().nonnegative().max(5).optional(), sources: z.array(source).max(10), citations: z.array(citation).max(10).optional() });
const questionView = z.strictObject({ id: z.string().min(1).max(100), number: z.number().int().positive(), stem: z.string().min(1).max(4000), options: z.array(z.string().max(1000)).max(6),
  provenance: z.enum(["course-evidence", "general-knowledge"]).optional(),
  fields: z.array(z.strictObject({ id: z.string().max(40), label: z.string().max(200), unit: z.string().max(60).optional(), decimals: z.number().int().min(0).max(8).optional() })).max(20).optional(),
  figures: z.array(z.strictObject({ id: z.string().max(100), alt: z.string().max(400), documentId: z.string().max(100), page: z.number().int().positive() })).max(10).optional() });
const answer = z.union([z.enum(["A", "B", "C", "D", "E"]), z.record(z.string().min(1).max(40), z.string().max(140))]);
const review = z.strictObject({ id: z.string().min(1).max(100), answer: z.enum(["A", "B", "C", "D", "E"]).optional(), answerText: z.string().max(3000).optional(), response: answer.nullable(),
  fieldResults: z.array(z.strictObject({ id: z.string().max(40), label: z.string().max(200), unit: z.string().max(60).optional(), decimals: z.number().int().min(0).max(8).optional(), expected: z.string().max(140), response: z.string().max(140), correct: z.boolean() })).max(20).optional(),
  correct: z.boolean(), rationale: z.string().max(3000), rationaleSource: source.optional(), objectiveIds: z.array(z.string().max(115)).max(90), sources: z.array(source).max(10),
  provenance: z.enum(["course-evidence", "general-knowledge"]).optional() });
const graded = z.strictObject({ question: questionView, feedback: review });
const message = z.strictObject({ id: uuid, role: z.enum(["student", "tutor"]), text: z.string().max(2200), mode: z.enum(tutorModes), title: z.string().max(180).optional(),
  items: z.array(item).max(10).optional(), sources: z.array(source).max(10).optional(), citations: z.array(citation).max(10).optional(),
  status: z.enum(["grounded", "clarify", "unsupported", "unavailable"]).optional(),
  blocks: z.array(z.strictObject({ text: z.string().max(2200), citations: z.array(z.strictObject({ id: z.string().regex(/^S[1-7]$/), quote: z.string().max(450).optional() })).max(10) })).max(20).optional(),
  unanswered: z.string().max(1200).optional(), retryable: z.boolean().optional(), retryAt: z.number().int().positive().optional(), graded: graded.optional(),
  topic: z.string().max(115).optional(), practiceReference: z.strictObject({ version: z.string().regex(/^V[1-9][0-9]?$/), question: z.string().max(2000).optional(), wantsKey: z.boolean().optional() }).optional(),
  explanation: z.strictObject({ attemptId: uuid, qid: z.string().max(100) }).optional() });
const chatSchema = z.strictObject({ id: uuid, course: z.string().min(1).max(100), title: z.string().min(1).max(80), createdAt: z.number().int().positive(), updatedAt: z.number().int().positive(),
  messages: z.array(message).min(1).max(60) });
const batchSchema = z.array(chatSchema).max(20);
type Chat = z.infer<typeof chatSchema>;
type ChatRow = { id: string; user_id: string; course: string; title: string; updated_at: number; messages: string };

async function stableChatId(userId: string, sourceId: string) {
  return stableUuidV5(userId + "\0guest-tutor-chat-v1\0" + sourceId);
}

export async function importGuestTutorChats(userId: string, value: unknown) {
  const parsed = batchSchema.safeParse(value);
  if (!parsed.success) throw new FinalsError("This guest conversation import is invalid.");
  const chats: Chat[] = parsed.data;
  if (new Set(chats.map(({ id }) => id)).size !== chats.length || chats.some(({ messages }) => new Set(messages.map(({ id }) => id)).size !== messages.length))
    throw new FinalsError("This guest conversation import contains duplicate IDs.");
  const now = Date.now();
  for (const chat of chats) {
    const catalog = findCourse(chat.course);
    if (!catalog) throw new FinalsError("A guest conversation refers to an unavailable course.", 422);
    if (chat.updatedAt < chat.createdAt || chat.createdAt > now + 5 * 60_000 || chat.updatedAt > now + 5 * 60_000)
      throw new FinalsError("A guest conversation contains an invalid timestamp.", 422);
    const objectives = new Set(catalog.data.objectives.map(({ id }) => id));
    if (chat.messages.some(({ topic }) => topic && !catalog.data.objectives.some((objective) => objective.id === topic || objective.topic === topic)) ||
        chat.messages.some(({ graded: item }) => item && item.feedback.objectiveIds.some((id) => !objectives.has(id))))
      throw new FinalsError("A guest conversation contains unavailable course context.", 422);
  }

  if (!chats.length) return { acknowledgedIds: [] };
  const database = db();
  const rawExplanationAttemptIds = new Set<string>();
  for (const chat of chats) {
    for (const msg of chat.messages) {
      if (msg.explanation?.attemptId) rawExplanationAttemptIds.add(msg.explanation.attemptId);
    }
  }
  const derivedAttemptMap = new Map<string, string>();
  if (rawExplanationAttemptIds.size > 0) {
    const candidates = await Promise.all(
      [...rawExplanationAttemptIds].map(async (rawId) => ({
        rawId,
        derivedId: await guestAttemptId(userId, rawId),
      })),
    );
    const uniqueDerivedIds = [...new Set(candidates.map(({ derivedId }) => derivedId))];
    const lookupStatements: import("@/db").Statement[] = [];
    for (let offset = 0; offset < uniqueDerivedIds.length; offset += 50) {
      const chunk = uniqueDerivedIds.slice(offset, offset + 50);
      lookupStatements.push(
        database
          .prepare(`SELECT id FROM finals_attempts WHERE user_id=? AND id IN (${chunk.map(() => "?").join(",")})`)
          .bind(userId, ...chunk),
      );
    }
    const existingDerivedIds = new Set<string>();
    const lookupResults = await database.batch<{ id: string }>(lookupStatements);
    for (const { results } of lookupResults) {
      for (const row of results) existingDerivedIds.add(row.id);
    }
    for (const { rawId, derivedId } of candidates) {
      if (derivedId !== rawId && existingDerivedIds.has(derivedId)) {
        derivedAttemptMap.set(rawId, derivedId);
      }
    }
  }

  const prepared = await Promise.all(chats.map(async (chat) => {
    const messages = derivedAttemptMap.size > 0
      ? chat.messages.map((msg) => {
        const attemptId = msg.explanation?.attemptId;
        const mapped = attemptId ? derivedAttemptMap.get(attemptId) : undefined;
        return mapped ? { ...msg, explanation: { ...msg.explanation!, attemptId: mapped } } : msg;
      })
      : chat.messages;
    return {
      chat,
      id: await stableChatId(userId, chat.id),
      messages,
      serializedMessages: JSON.stringify(messages),
    };
  }));
  await database.batch(prepared.map(({ chat, id, serializedMessages }) =>
    database.prepare(`INSERT INTO finals_chats(id,user_id,course,title,updated_at,messages,run_id,run_until)
      VALUES(?,?,?,?,?,?,NULL,0) ON CONFLICT(id) DO UPDATE SET title=excluded.title,updated_at=excluded.updated_at,messages=excluded.messages
      WHERE finals_chats.user_id=excluded.user_id AND finals_chats.course=excluded.course AND finals_chats.updated_at<=excluded.updated_at`)
      .bind(id, userId, chat.course, chat.title, chat.updatedAt, serializedMessages)));

  const ids = prepared.map(({ id }) => id);
  const storedRows = await database.prepare(`SELECT id,user_id,course,title,updated_at,messages FROM finals_chats
    WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids).all<ChatRow>();
  const storedById = new Map(storedRows.results.map((row) => [row.id, row]));
  const acknowledgedIds: string[] = [];
  for (const { chat, id, messages } of prepared) {
    const stored = storedById.get(id);
    if (stored && stored.user_id === userId && stored.course === chat.course && stored.title === chat.title &&
        stored.updated_at === chat.updatedAt && canonicalJson(JSON.parse(stored.messages)) === canonicalJson(messages))
      acknowledgedIds.push(chat.id);
  }
  return { acknowledgedIds };
}
