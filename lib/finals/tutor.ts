import { db, FinalsError } from "./db";
import type { TutorMessage, TutorState } from "./types";

type Scope = { user: string; course: string };
type ChatRow = { id: string; title: string; updated_at: number; messages: string };

function messagesOf(row: ChatRow) {
  return JSON.parse(row.messages) as TutorMessage[];
}

function publicChat(row: ChatRow): TutorState {
  return {
    id: row.id, title: row.title, updatedAt: row.updated_at,
    messages: messagesOf(row).map((message) => ({
      ...message,
      items: message.items?.map((item) => item.options && item.selected === undefined
        ? { prompt: item.prompt, options: item.options, sources: [] } : item),
    })),
  };
}

async function find(scope: Scope, chatId: string) {
  return db().prepare("SELECT id,title,updated_at,messages FROM finals_chats WHERE id=? AND user_id=? AND course=?")
    .bind(chatId, scope.user, scope.course).first<ChatRow>();
}

export async function getChat(scope: Scope, chatId: string) {
  const chat = await find(scope, chatId);
  if (!chat) throw new FinalsError("This conversation could not be found.", 404);
  return publicChat(chat);
}

export async function listChats(scope: Scope) {
  const rows = await db().prepare(`
    SELECT id,title,updated_at FROM finals_chats
    WHERE user_id=? AND course=? AND messages!='[]' ORDER BY updated_at DESC,id DESC LIMIT 30
  `).bind(scope.user, scope.course).all<Pick<ChatRow, "id" | "title" | "updated_at">>();
  return rows.results.map(({ id, title, updated_at }) => ({ id, title, updatedAt: updated_at }));
}

export async function dropChat(scope: Scope, chatId: string) {
  await db().prepare("DELETE FROM finals_chats WHERE id=? AND user_id=? AND course=?").bind(chatId, scope.user, scope.course).run();
}
