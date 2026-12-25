import { bucket, db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_CHAT_TTL_MS,
  GUEST_EMPTY_MESSAGE_PAYLOAD_CHARS,
  GUEST_GLOBAL_USAGE_OWNER,
  GUEST_MAX_MESSAGE_CHARS,
  GUEST_MAX_SKILLS,
  GUEST_MAX_STUDY_CONTEXT_CHARS,
  GUEST_MAX_THREADS,
  GUEST_OWNER_LIKE,
  charLength,
  clampNonNegativeExpr,
  existingAssistantCharsSql,
  guestBeginRunQuotaSql,
  guestMaxGlobalMessages,
  guestMaxGlobalSkills,
  guestMaxGlobalThreads,
  guestMaxGlobalTranscriptChars,
  guestSaveRunQuotaSql,
  guestTranscriptDeltaQuotaSql,
  guestUsageLockStatements,
  isGuestOwner,
  isGuestQuotaAbortError,
} from "./guest-limits";
import {
  abortMultipartUploadIfExists,
  UPLOAD_LEASE_MS,
} from "@/lib/chat/multipart";
import { ftsQuery, ftsWordPattern, normalizeFtsText } from "../fts-query";

export type Citation = { id: string; label: string; href: string; excerpt?:string };
export type Usage = {
  input: number;
  output?: number;
  context: number;
  estimated: boolean;
};
export type RunInput = {
  id: string;
  text?: string;
  studyContext?: { label: string; context: string };
  parentId?: string;
  editId?: string;
  regenerateId?: string;
  model: string;
  effort: string;
  study?: boolean;
  preferences?:import("./study").Preferences;
  quiz?: boolean;
  quizFromId?: string;
  drillQuizId?: string;
  skillIds?: string[];
  threadSkillIds?: string[];
  attachmentIds?: string[];
  sourceIds?: string[];
  evidenceOnly?: boolean;
};
export type Turn = {
  id: string;
  parentId: string | null;
  role: "assistant" | "user";
  text: string;
  status: string;
};
export type SkillInput = {
  name: string;
  slug: string;
  description: string;
  instructions: string;
};
type Skill = SkillInput & { id: string };
export type QuizInput = {
  title: string;
  questions: {
    prompt: string;
    choices: string[];
    answer: number;
    rationale: string;
    source?:Citation;
  }[];
  citations: Citation[];
};
type Quiz = Omit<QuizInput, "questions"> & {
  id: string;
  questions: (QuizInput["questions"][number] & { id: string })[];
};
type ThreadRow = {
  pinned:number;
  id: string;
  title: string;
  headId: string | null;
  updatedAt: number;
  revision: number;
  activeRunId: string | null;
  skillJson: string;
};
type MessageRow = Turn & {
  citations: string | null;
  usage: string | null;
  quiz_eligible: number | null;
  payload: string;
};
export type AttachmentRow = {
  id: string;
  name: string;
  mime_type: string;
  object_key: string;
  size: number;
  status: string;
  text?: string | null;
};
export type Checkpoint = {
  id: string;
  messageId: string;
  summary: string;
  inputTokens: number;
  createdAt: number;
};
const threadColumns =
  "id,title,pinned,head_id AS headId,updated_at AS updatedAt,revision,active_run_id AS activeRunId,thread_skill_ids AS skillJson";
const messageColumns =
  "id,parent_id AS parentId,role,text,status,citations,usage,quiz_eligible,payload";
const leaseMs = 125_000;

function parse<T>(value: string | null | undefined, fallback: T): T {
  try {
    return value ? (JSON.parse(value) as T) : fallback;
  } catch {
    return fallback;
  }
}

function threadView({ skillJson, ...row }: ThreadRow) {
  return { ...row, threadSkillIds: parse<string[]>(skillJson, []) };
}

export type ThreadView = ReturnType<typeof threadView>;

export async function getThread(owner: string, id: string) {
  const row = await db()
    .prepare(
      `SELECT ${threadColumns} FROM chat_threads WHERE id=? AND owner_id=?`,
    )
    .bind(id, owner)
    .first<ThreadRow>();
  if (!row) throw new FinalsError("Chat not found.", 404);
  return threadView(row);
}

export async function createThread(
  owner: string,
  title = "New chat",
  guest = false,
) {
  const id = crypto.randomUUID();
  const now = Date.now();
  if (guest) {
    await purgeExpiredGuestChats().catch(() => {});
    const globalMax = guestMaxGlobalThreads();
    let results;
    try {
      results = await db().batch([
        ...guestUsageLockStatements(owner, now),
        db()
          .prepare(
            `INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at)
             SELECT ?,?,?,?,?
             WHERE COALESCE((SELECT threads FROM chat_guest_usage WHERE owner_id=?),0)<?
               AND COALESCE((SELECT threads FROM chat_guest_usage WHERE owner_id=?),0)<?`,
          )
          .bind(
            id,
            owner,
            title,
            now,
            now,
            owner,
            GUEST_MAX_THREADS,
            GUEST_GLOBAL_USAGE_OWNER,
            globalMax,
          ),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET threads=threads+1,updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_threads WHERE id=?)`,
          )
          .bind(now, owner, id),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET threads=threads+1,updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_threads WHERE id=?)
             RETURNING 1 / CASE WHEN threads > ? THEN 0 ELSE 1 END AS ok`,
          )
          .bind(now, GUEST_GLOBAL_USAGE_OWNER, id, globalMax),
      ]);
    } catch (error) {
      if (isGuestQuotaAbortError(error))
        throw new FinalsError(
          "Guest chat limit reached. Delete an existing chat or sign in for unlimited chats.",
          429,
        );
      throw error;
    }
    if (!results[3]?.meta.changes)
      throw new FinalsError(
        "Guest chat limit reached. Delete an existing chat or sign in for unlimited chats.",
        429,
      );
  } else {
    await db()
      .prepare(
        "INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)",
      )
      .bind(id, owner, title, now, now)
      .run();
  }
  return getThread(owner, id);
}

export async function purgeExpiredGuestChats(
  maxAgeMs = GUEST_CHAT_TTL_MS,
  limit = 5,
) {
  const cutoff = Date.now() - maxAgeMs;
  const { results } = await db()
    .prepare(
      "SELECT id, owner_id FROM chat_threads WHERE owner_id LIKE ? AND updated_at<? ORDER BY updated_at LIMIT ?",
    )
    .bind(GUEST_OWNER_LIKE, cutoff, limit)
    .all<{ id: string; owner_id: string }>();
  for (const row of results) {
    await deleteThread(row.owner_id, row.id).catch(() => {});
  }
  const expiredSkills = await db()
    .prepare(
      `SELECT id, owner_id FROM chat_skills WHERE owner_id LIKE ? AND updated_at<?
       AND NOT EXISTS (
         SELECT 1 FROM chat_threads t
         WHERE t.owner_id=chat_skills.owner_id
           AND t.thread_skill_ids LIKE '%' || chat_skills.id || '%'
       )
       ORDER BY updated_at LIMIT 50`,
    )
    .bind(GUEST_OWNER_LIKE, cutoff)
    .all<{ id: string; owner_id: string }>()
    .catch(() => ({ results: [] as { id: string; owner_id: string }[] }));
  const now = Date.now();
  for (const skill of expiredSkills.results) {
    const eligible = `EXISTS (
      SELECT 1 FROM chat_skills s
      WHERE s.id=? AND s.owner_id=? AND s.updated_at<?
        AND NOT EXISTS (
          SELECT 1 FROM chat_threads t
          WHERE t.owner_id=s.owner_id
            AND t.thread_skill_ids LIKE '%' || s.id || '%'
        )
    )`;
    await db()
      .batch([
        ...guestUsageLockStatements(skill.owner_id, now),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET skills=${clampNonNegativeExpr("skills", "-1")},updated_at=?
             WHERE owner_id=? AND ${eligible}`,
          )
          .bind(now, skill.owner_id, skill.id, skill.owner_id, cutoff),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET skills=${clampNonNegativeExpr("skills", "-1")},updated_at=?
             WHERE owner_id=? AND ${eligible}`,
          )
          .bind(now, GUEST_GLOBAL_USAGE_OWNER, skill.id, skill.owner_id, cutoff),
        db()
          .prepare(
            `DELETE FROM chat_skills WHERE id=? AND owner_id=? AND updated_at<?
             AND NOT EXISTS (
               SELECT 1 FROM chat_threads t
               WHERE t.owner_id=chat_skills.owner_id
                 AND t.thread_skill_ids LIKE '%' || chat_skills.id || '%'
             )`,
          )
          .bind(skill.id, skill.owner_id, cutoff),
      ])
      .catch(() => {});
  }
  return results.length;
}

export function fullTextQuery(query: string) {
  const normalized = normalizeFtsText(query);
  const matches = normalized.match(ftsWordPattern) ?? [];
  const seen = new Set<string>();
  const words: string[] = [];
  for (const raw of matches) {
    const word = raw.toLowerCase();
    if (word !== "t1/2" && word.length < 2) continue;
    if (seen.has(word)) continue;
    seen.add(word);
    words.push(word);
    if (words.length === 18) break;
  }
  return ftsQuery(words);
}

export async function listThreads(owner: string, q = "") {
  const match = fullTextQuery(q);
  const like = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
  const where = match
    ? " AND (title ILIKE ? ESCAPE '\\' OR id IN (SELECT thread_id FROM chat_search WHERE (to_tsvector('english',translate(replace(content,'½','1/2'),'⁄₁₂','/12')) @@ websearch_to_tsquery('english',?) OR to_tsvector('simple',translate(replace(content,'½','1/2'),'⁄₁₂','/12')) @@ websearch_to_tsquery('simple',?)) AND kind='message'))"
    : q
      ? " AND title ILIKE ? ESCAPE '\\'"
      : "";
  const { results } = await db()
    .prepare(
      `SELECT ${threadColumns} FROM chat_threads WHERE owner_id=?${where}
    ORDER BY pinned DESC,updated_at DESC LIMIT 200`,
    )
    .bind(owner, ...(match ? [like, match, match] : q ? [like] : []))
    .all<ThreadRow>();
  return results.map(threadView);
}

async function getTurn(thread: string, id: string) {
  return db()
    .prepare(
      `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=?`,
    )
    .bind(thread, id)
    .first<MessageRow>();
}

function reconcileRunStatements(owner: string, thread: string, now = Date.now()) {
  return [
    db()
      .prepare(
        `UPDATE chat_messages SET status='interrupted' WHERE thread_id=? AND status='pending' AND id IN (
      SELECT assistant_id FROM chat_runs WHERE owner_id=? AND thread_id=? AND status IN ('running','cancelling') AND updated_at<?)`,
      )
      .bind(thread, owner, thread, now - leaseMs),
    db()
      .prepare(
        "UPDATE chat_runs SET status='interrupted' WHERE thread_id=? AND owner_id=? AND status IN ('running','cancelling') AND updated_at<?",
      )
      .bind(thread, owner, now - leaseMs),
    db()
      .prepare(
        `UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id IN (
      SELECT id FROM chat_runs WHERE thread_id=? AND status NOT IN ('running','cancelling'))`,
      )
      .bind(thread, owner, thread),
  ];
}

async function reconcileRun(owner: string, thread: string) {
  const result = await db().batch(reconcileRunStatements(owner, thread));
  return result[2]?.meta.changes === 1;
}

export async function updateThread(
  owner: string,
  id: string,
  patch: { title?: string; headId?: string; pinned?:boolean },
) {
  await getThread(owner, id);
  if (patch.headId && !(await getTurn(id, patch.headId)))
    throw new FinalsError("Branch not found.", 404);
  await db()
    .prepare(
      `UPDATE chat_threads SET pinned=COALESCE(?,pinned),title=COALESCE(?,title),head_id=COALESCE(?,head_id),
    revision=revision+1,updated_at=? WHERE id=? AND owner_id=?`,
    )
    .bind(patch.pinned===undefined?null:Number(patch.pinned),patch.title ?? null, patch.headId ?? null, Date.now(), id, owner)
    .run();
  return getThread(owner, id);
}

export async function deleteThread(owner: string, id: string) {
  await reconcileRun(owner, id);
  const thread = await getThread(owner, id);
  if (thread.activeRunId && thread.activeRunId !== "deleting")
    throw new FinalsError(
      "Stop the active response before deleting this chat.",
      409,
    );
  const cutoff = Date.now() - UPLOAD_LEASE_MS;
  const reserved = await db()
    .prepare(
      `UPDATE chat_threads SET active_run_id='deleting' WHERE id=? AND owner_id=?
     AND active_run_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_attachments a LEFT JOIN chat_upload_sessions s ON s.attachment_id=a.id
       WHERE a.thread_id=chat_threads.id AND a.status='uploading'
         AND ((s.state IS NULL AND a.created_at >= ?) OR (s.state NOT IN ('open','complete') AND s.lease_at >= ?)))
     RETURNING id`,
    )
    .bind(id, owner, cutoff, cutoff)
    .first();
  if (!reserved && thread.activeRunId !== "deleting")
    throw new FinalsError("The chat is busy.", 409);
  const { results } = await db()
    .prepare(
      `SELECT object_key FROM chat_attachments WHERE thread_id=? AND user_id=?
    UNION ALL SELECT v.object_key FROM chat_vector_shards v JOIN chat_attachments a ON a.id=v.attachment_id
      WHERE a.thread_id=? AND a.user_id=?`,
    )
    .bind(id, owner, id, owner)
    .all<{ object_key: string }>();
  try {
    const uploads = await db()
      .prepare(
        `SELECT a.object_key,s.upload_id FROM chat_upload_sessions s
      JOIN chat_attachments a ON a.id=s.attachment_id WHERE a.thread_id=? AND a.user_id=? AND s.state != 'complete'`,
      )
      .bind(id, owner)
      .all<{ object_key: string; upload_id: string }>();
    for (const { object_key, upload_id } of uploads.results) {
      if (!(await bucket().head(object_key))) {
        await abortMultipartUploadIfExists(object_key, upload_id);
      }
    }
    for (let i = 0; i < results.length; i += 1000)
      await bucket().delete(
        results.slice(i, i + 1000).map(({ object_key }) => object_key),
      );
    const deleteStatements = [];
    if (isGuestOwner(owner)) {
      const now = Date.now();
      const threadMsgCount =
        "(SELECT COUNT(*) FROM chat_messages WHERE thread_id=?)";
      const threadTranscriptChars =
        "((SELECT COALESCE(SUM(length(text)+length(payload)+length(COALESCE(citations,''))+length(COALESCE(usage,''))),0) FROM chat_messages WHERE thread_id=?)" +
        "+(SELECT COALESCE(SUM(length(r.content)+length(r.summary)),0) FROM chat_message_reasoning r JOIN chat_messages m ON m.id=r.message_id WHERE m.thread_id=?)" +
        "+(SELECT COALESCE(SUM(length(payload)),0) FROM chat_runs WHERE thread_id=?)" +
        "+(SELECT COALESCE(SUM(length(payload)),0) FROM chat_quizzes WHERE thread_id=?))";
      const threadFiles =
        "(SELECT COUNT(*) FROM chat_attachments WHERE thread_id=?)";
      const threadBytes =
        "(SELECT COALESCE(SUM(size),0) FROM chat_attachments WHERE thread_id=?)";
      const threadChunks =
        "(SELECT COUNT(*) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE a.thread_id=?)";
      const threadChunkChars =
        "(SELECT COALESCE(SUM(length(c.content)),0) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE a.thread_id=?)";
      const decrementSql =
        `UPDATE chat_guest_usage SET ` +
        `threads=${clampNonNegativeExpr("threads", "-1")},` +
        `messages=${clampNonNegativeExpr("messages", `-${threadMsgCount}`)},` +
        `transcript_chars=${clampNonNegativeExpr("transcript_chars", `-${threadTranscriptChars}`)},` +
        `attachment_files=${clampNonNegativeExpr("attachment_files", `-${threadFiles}`)},` +
        `attachment_bytes=${clampNonNegativeExpr("attachment_bytes", `-${threadBytes}`)},` +
        `attachment_chunks=${clampNonNegativeExpr("attachment_chunks", `-${threadChunks}`)},` +
        `attachment_chunk_chars=${clampNonNegativeExpr("attachment_chunk_chars", `-${threadChunkChars}`)},` +
        `updated_at=? ` +
        `WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_threads WHERE id=? AND owner_id=? AND active_run_id='deleting')`;
      const decrementArgs = (targetOwner: string) => [
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        id,
        now,
        targetOwner,
        id,
        owner,
      ];
      deleteStatements.push(
        ...guestUsageLockStatements(owner, now),
        db().prepare(decrementSql).bind(...decrementArgs(owner)),
        db()
          .prepare(decrementSql)
          .bind(...decrementArgs(GUEST_GLOBAL_USAGE_OWNER)),
      );
    }
    deleteStatements.push(
      db()
        .prepare(
          "DELETE FROM chat_message_reasoning WHERE message_id IN (SELECT id FROM chat_messages WHERE thread_id=?)",
        )
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_upload_parts WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id=?)",
        )
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_upload_sessions WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id=?)",
        )
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_vector_shards WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id=?)",
        )
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_attachment_chunks WHERE attachment_id IN (SELECT id FROM chat_attachments WHERE thread_id=?)",
        )
        .bind(id),
      db()
        .prepare(
          "DELETE FROM chat_quiz_attempts WHERE quiz_id IN (SELECT id FROM chat_quizzes WHERE thread_id=?)",
        )
        .bind(id),
      ...[
        "chat_history_vectors",
        "chat_messages",
        "chat_runs",
        "chat_attachments",
        "chat_quizzes",
        "chat_checkpoints",
      ].map((table) =>
        db().prepare(`DELETE FROM ${table} WHERE thread_id=?`).bind(id),
      ),
      db()
        .prepare(
          "DELETE FROM chat_threads WHERE id=? AND owner_id=? AND active_run_id='deleting'",
        )
        .bind(id, owner),
    );
    await db().batch(deleteStatements);
  } catch (error) {
    await db()
      .prepare(
        "UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id='deleting'",
      )
      .bind(id, owner)
      .run();
    throw error;
  }
}

export async function branchHistory(
  thread: string,
  headId: string | null,
  limit = 3000,
  maxBytes = 11_000_000,
): Promise<Turn[]> {
  const messages: Turn[] = [];
  let cursor = headId;
  let bytes = 0;
  while (cursor && messages.length < limit) {
    const page = await db()
      .prepare(
        `WITH RECURSIVE branch(id,parent_id,depth) AS (
      SELECT id,parent_id,0 FROM chat_messages WHERE thread_id=? AND id=?
      UNION ALL SELECT m.id,m.parent_id,branch.depth+1 FROM chat_messages m
        JOIN branch ON m.id=branch.parent_id WHERE m.thread_id=? AND branch.depth<63)
      SELECT m.id,m.parent_id AS parentId,m.role,m.text,m.status,
        m.payload::jsonb #>> '{studyContext,context}' AS studyText FROM branch
      JOIN chat_messages m ON m.id=branch.id ORDER BY branch.depth`,
      )
      .bind(thread, cursor, thread)
      .all<Turn & { studyText?: string }>();
    if (!page.results.length) break;
    for (const { studyText, ...turn } of page.results) {
      if (turn.role === "user" && studyText) {
        turn.text = "Here is the specific material I am asking about:\n" + studyText +
          "\n\nMy request about this exact material:\n" + turn.text;
      }
      bytes += turn.text.length * 2;
      if (bytes > maxBytes && messages.length) return messages.reverse();
      messages.push(turn);
      if (messages.length === limit) return messages.reverse();
    }
    cursor = page.results.at(-1)?.parentId ?? null;
  }
  return messages.reverse();
}

function branchHistoryStatement(thread: string, cursor: string) {
  return db()
    .prepare(
      `WITH RECURSIVE branch(id,parent_id,depth) AS (
      SELECT id,parent_id,0 FROM chat_messages WHERE thread_id=? AND id=?
      UNION ALL SELECT m.id,m.parent_id,branch.depth+1 FROM chat_messages m
        JOIN branch ON m.id=branch.parent_id WHERE m.thread_id=? AND branch.depth<63)
      SELECT m.id,m.parent_id AS parentId,m.role,m.text,m.status,
        m.payload::jsonb #>> '{studyContext,context}' AS studyText FROM branch
      JOIN chat_messages m ON m.id=branch.id ORDER BY branch.depth`,
    )
    .bind(thread, cursor, thread);
}

function appendBranchPage(
  page: (Turn & { studyText?: string })[],
  messages: Turn[],
  state: { bytes: number },
  limit: number,
  maxBytes: number,
) {
  for (const { studyText, ...turn } of page) {
    if (turn.role === "user" && studyText) {
      turn.text =
        "Here is the specific material I am asking about:\n" +
        studyText +
        "\n\nMy request about this exact material:\n" +
        turn.text;
    }
    state.bytes += turn.text.length * 2;
    if (state.bytes > maxBytes && messages.length) return true;
    messages.push(turn);
    if (messages.length === limit) return true;
  }
  return false;
}

export type RunReplay = {
  replay: true;
  runId: string;
  threadId: string;
  assistantId: string;
  userId: string;
  input: RunInput;
  text: string;
  threadSkillIds: string[];
};

type RunReplayRow = {
  id: string;
  threadId: string;
  ownerId: string;
  assistantId: string;
  model: string;
  effort: string;
  payload: string;
  userId: string | null;
  userText: string | null;
};

const runReplaySelectSql = `SELECT r.id,r.thread_id AS threadId,r.owner_id AS ownerId,r.assistant_id AS assistantId,
  r.model,r.effort,r.payload,m.parent_id AS userId,u.text AS userText
 FROM chat_runs r
 JOIN chat_messages m ON m.id=r.assistant_id AND m.thread_id=r.thread_id
 LEFT JOIN chat_messages u ON u.id=m.parent_id AND u.thread_id=r.thread_id
 WHERE r.id=?`;

function sameStudyContextValue(
  a?: RunInput["studyContext"],
  b?: RunInput["studyContext"],
) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.label === b.label && a.context === b.context;
}

function samePreferencesValue(
  a?: RunInput["preferences"],
  b?: RunInput["preferences"],
) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    a.mode === b.mode &&
    a.depth === b.depth &&
    a.count === b.count &&
    a.difficulty === b.difficulty
  );
}

function sameArrayValue(a?: string[], b?: string[]) {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

function effectivePromptText(input: RunInput) {
  let text = input.text?.trim() ?? "";
  if (!text && input.quizFromId) text = "Quiz me on this answer.";
  if (!text && input.drillQuizId)
    text = "Help me practice the concepts I missed.";
  if (!text && input.quiz) text = "Quiz me on the current topic.";
  return text;
}

function runReplayMatches(
  row: { model: string; effort: string; userText: string | null },
  payload: Partial<RunInput>,
  input: RunInput,
) {
  if (input.model !== row.model || input.effort !== row.effort) return false;
  if ((input.regenerateId ?? null) !== (payload.regenerateId ?? null))
    return false;
  if (payload.regenerateId) {
    // Regeneration requests inherit omitted options from the original prompt,
    // including editId/quizFromId/drillQuizId flags stored on that prompt.
    if (
      input.editId !== undefined &&
      (input.editId ?? null) !== (payload.editId ?? null)
    )
      return false;
    if (
      input.quizFromId !== undefined &&
      (input.quizFromId ?? null) !== (payload.quizFromId ?? null)
    )
      return false;
    if (
      input.drillQuizId !== undefined &&
      (input.drillQuizId ?? null) !== (payload.drillQuizId ?? null)
    )
      return false;
    const incomingText = input.text?.trim() ?? "";
    const storedPrompt = row.userText?.trim() ?? "";
    if (incomingText && incomingText !== storedPrompt) return false;
    if (
      input.parentId !== undefined &&
      (input.parentId ?? null) !== (payload.parentId ?? null)
    )
      return false;
    if (
      input.studyContext !== undefined &&
      !sameStudyContextValue(input.studyContext, payload.studyContext)
    )
      return false;
    if (
      input.preferences !== undefined &&
      !samePreferencesValue(input.preferences, payload.preferences)
    )
      return false;
    if (
      input.skillIds !== undefined &&
      !sameArrayValue(input.skillIds, payload.skillIds)
    )
      return false;
    if (
      input.threadSkillIds !== undefined &&
      !sameArrayValue(input.threadSkillIds, payload.threadSkillIds)
    )
      return false;
    if (
      input.attachmentIds !== undefined &&
      !sameArrayValue(input.attachmentIds, payload.attachmentIds)
    )
      return false;
    if (
      input.sourceIds !== undefined &&
      !sameArrayValue(input.sourceIds, payload.sourceIds)
    )
      return false;
    if (input.study !== undefined && Boolean(input.study) !== Boolean(payload.study))
      return false;
    if (input.quiz !== undefined && Boolean(input.quiz) !== Boolean(payload.quiz))
      return false;
    if (
      input.evidenceOnly !== undefined &&
      Boolean(input.evidenceOnly) !== Boolean(payload.evidenceOnly)
    )
      return false;
    return true;
  }
  if ((input.editId ?? null) !== (payload.editId ?? null)) return false;
  if ((input.quizFromId ?? null) !== (payload.quizFromId ?? null))
    return false;
  if ((input.drillQuizId ?? null) !== (payload.drillQuizId ?? null))
    return false;
  if ((input.parentId ?? null) !== (payload.parentId ?? null)) return false;
  if (!sameStudyContextValue(input.studyContext, payload.studyContext))
    return false;
  if (!samePreferencesValue(input.preferences, payload.preferences))
    return false;
  if (!sameArrayValue(input.skillIds, payload.skillIds)) return false;
  if (!sameArrayValue(input.threadSkillIds, payload.threadSkillIds)) return false;
  if (!sameArrayValue(input.attachmentIds, payload.attachmentIds)) return false;
  if (!sameArrayValue(input.sourceIds, payload.sourceIds)) return false;
  if (Boolean(input.study) !== Boolean(payload.study)) return false;
  if (Boolean(input.quiz) !== Boolean(payload.quiz)) return false;
  if (Boolean(input.evidenceOnly) !== Boolean(payload.evidenceOnly))
    return false;
  if (effectivePromptText(input) !== (row.userText?.trim() ?? "")) return false;
  return true;
}

function buildRunReplay(
  owner: string,
  threadId: string,
  input: RunInput,
  row: RunReplayRow,
  thread: ThreadView,
): RunReplay {
  if (row.threadId !== threadId || row.ownerId !== owner)
    throw new FinalsError(
      "This run id is unavailable in this chat.",
      409,
    );
  const payload = parse<Partial<RunInput>>(row.payload, {});
  if (!runReplayMatches(row, payload, input))
    throw new FinalsError(
      "This run id was already used with different request details.",
      409,
    );
  return {
    replay: true,
    runId: row.id,
    threadId,
    assistantId: row.assistantId,
    userId: row.userId ?? payload.parentId ?? "",
    input: {
      ...payload,
      id: row.id,
      model: row.model,
      effort: row.effort,
      text: undefined,
    } as RunInput,
    text: row.userText ?? payload.text ?? "",
    threadSkillIds: payload.threadSkillIds ?? thread.threadSkillIds,
  };
}

export async function getRunReplay(
  owner: string,
  threadId: string,
  input: RunInput,
): Promise<RunReplay | undefined> {
  const row = await db()
    .prepare(runReplaySelectSql)
    .bind(input.id)
    .first<RunReplayRow>();
  if (!row) return undefined;
  if (row.threadId !== threadId || row.ownerId !== owner)
    throw new FinalsError(
      "This run id is unavailable in this chat.",
      409,
    );
  const payload = parse<Partial<RunInput>>(row.payload, {});
  if (!runReplayMatches(row, payload, input))
    throw new FinalsError(
      "This run id was already used with different request details.",
      409,
    );
  const thread = await getThread(owner, threadId);
  return buildRunReplay(owner, threadId, input, row, thread);
}

export async function beginRun(
  owner: string,
  threadId: string,
  input: RunInput,
  existingThread?: ThreadView,
  guest = false,
  beforeWrite?: () => Promise<void>,
  validateQuizRefs = false,
) {
  void existingThread;
  if (input.editId && input.regenerateId)
    throw new FinalsError(
      "Choose either a message to edit or a response to regenerate.",
    );
  const now = Date.now();
  const readStatements = [];
  const threadIdx = readStatements.push(
    db()
      .prepare(
        `SELECT ${threadColumns} FROM chat_threads WHERE id=? AND owner_id=?`,
      )
      .bind(threadId, owner),
  ) - 1;
  const replayIdx = readStatements.push(
    db().prepare(runReplaySelectSql).bind(input.id),
  ) - 1;
  const skillsIdx = readStatements.push(
    db()
      .prepare(
        "SELECT id,name,slug,description,instructions FROM chat_skills WHERE owner_id=? ORDER BY name",
      )
      .bind(owner),
  ) - 1;
  const attachmentsIdx = readStatements.push(
    db()
      .prepare(
        `SELECT id,name,mime_type,object_key,size,status FROM chat_attachments
      WHERE thread_id=? AND user_id=? AND status<>'uploading' ORDER BY created_at DESC LIMIT 50`,
      )
      .bind(threadId, owner),
  ) - 1;
  const checkpointsIdx = readStatements.push(
    db()
      .prepare(
        `SELECT id,message_id AS messageId,payload,created_at AS createdAt FROM chat_checkpoints
      WHERE thread_id=? AND owner_id=? ORDER BY created_at DESC LIMIT 200`,
      )
      .bind(threadId, owner),
  ) - 1;
  const historyRowsIdx = !input.regenerateId
    ? readStatements.push(
        db()
          .prepare(
            "SELECT id FROM chat_messages WHERE thread_id=? AND role='user' LIMIT 1",
          )
          .bind(threadId),
      ) - 1
    : -1;
  const parentCheckIdx = input.parentId
    ? readStatements.push(
        db()
          .prepare("SELECT id FROM chat_messages WHERE thread_id=? AND id=?")
          .bind(threadId, input.parentId),
      ) - 1
    : !input.editId && !input.regenerateId
      ? readStatements.push(
          db()
            .prepare(
              `SELECT m.id FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id AND t.head_id=m.id
            WHERE t.id=? AND t.owner_id=?`,
            )
            .bind(threadId, owner),
        ) - 1
      : -1;
  const editTurnIdx = input.editId
    ? readStatements.push(
        db()
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=?`,
          )
          .bind(threadId, input.editId),
      ) - 1
    : -1;
  const regenAnswerIdx = input.regenerateId
    ? readStatements.push(
        db()
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=?`,
          )
          .bind(threadId, input.regenerateId),
      ) - 1
    : -1;
  const precursorIdx = input.quizFromId
    ? readStatements.push(
        db()
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=?`,
          )
          .bind(threadId, input.quizFromId),
      ) - 1
    : -1;
  const missedIdx = input.drillQuizId
    ? readStatements.push(
        db()
          .prepare(
            `SELECT q.payload AS quiz,a.payload AS attempt FROM chat_quizzes q
          JOIN chat_quiz_attempts a ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.id=? AND q.owner_id=? AND q.thread_id=?`,
          )
          .bind(input.drillQuizId, owner, threadId),
      ) - 1
    : -1;

  const readResults = await db().batch(readStatements);
  const threadRow = readResults[threadIdx]?.results[0] as ThreadRow | undefined;
  const replayRow = readResults[replayIdx]?.results[0] as RunReplayRow | undefined;
  if (replayRow) {
    if (replayRow.threadId !== threadId || replayRow.ownerId !== owner)
      throw new FinalsError("This run id is unavailable in this chat.", 409);
    const replayPayload = parse<Partial<RunInput>>(replayRow.payload, {});
    if (!runReplayMatches(replayRow, replayPayload, input))
      throw new FinalsError(
        "This run id was already used with different request details.",
        409,
      );
    if (!threadRow) throw new FinalsError("Chat not found.", 404);
    if (beforeWrite) await beforeWrite();
    return buildRunReplay(
      owner,
      threadId,
      input,
      replayRow,
      threadView(threadRow),
    );
  }
  if (!threadRow) throw new FinalsError("Chat not found.", 404);
  const thread = threadView(threadRow);
  let requiresReconcile = false;
  if (thread.activeRunId) {
    const activeRun = await db()
      .prepare(
        `SELECT status,updated_at AS updatedAt FROM chat_runs
         WHERE id=? AND owner_id=? AND thread_id=?`,
      )
      .bind(thread.activeRunId, owner, threadId)
      .first<{ status: string; updatedAt: number }>();
    const live =
      activeRun &&
      (activeRun.status === "running" || activeRun.status === "cancelling") &&
      Number(activeRun.updatedAt) >= now - leaseMs;
    if (!activeRun || live)
      throw new FinalsError("A response is already running in this chat.", 409);
    requiresReconcile = true;
  }

  let precursor: ReturnType<typeof messageView> | undefined;
  if (precursorIdx >= 0) {
    const precursorRow = readResults[precursorIdx]?.results[0] as
      | MessageRow
      | undefined;
    if (!precursorRow) {
      if (validateQuizRefs) throw new FinalsError("Message not found.", 404);
    } else {
      precursor = messageView(precursorRow);
      if (!precursor.quizEligible)
        throw new FinalsError(
          "This response is not available for a quiz.",
          400,
        );
    }
  }
  let missed: { prompt: string; rationale: string }[] | undefined;
  if (missedIdx >= 0) {
    const missedRow = readResults[missedIdx]?.results[0] as
      | { quiz: string; attempt: string }
      | undefined;
    if (!missedRow) {
      if (validateQuizRefs)
        throw new FinalsError("Complete this quiz before asking for a drill.");
    } else {
      const quiz = JSON.parse(missedRow.quiz) as Quiz;
      const attempts = JSON.parse(missedRow.attempt) as {
        results: { id: string; correct: boolean }[];
      };
      missed = quiz.questions
        .filter(({ id }) =>
          attempts.results.some((result) => result.id === id && !result.correct),
        )
        .map(({ prompt, rationale }) => ({ prompt, rationale }));
    }
  }

  const skills = (readResults[skillsIdx]?.results ?? []) as Skill[];
  const attachments = (readResults[attachmentsIdx]?.results ?? []) as AttachmentRow[];
  const checkpointRows = (readResults[checkpointsIdx]?.results ?? []) as {
    id: string;
    messageId: string;
    payload: string;
    createdAt: number;
  }[];
  const threadCheckpoints: Checkpoint[] = checkpointRows.map(
    ({ payload, ...row }) => ({
      ...row,
      ...parse(payload, { summary: "", inputTokens: 0 }),
    }),
  );

  let parentId = input.parentId ?? thread.headId;
  let userId = crypto.randomUUID();
  let text = input.text?.trim() ?? "";
  let parentVerified = false;
  if (input.editId) {
    const original = readResults[editTurnIdx]?.results[0] as
      | MessageRow
      | undefined;
    if (original?.role !== "user")
      throw new FinalsError("The message to edit is unavailable.", 404);
    parentId = original.parentId;
  } else if (input.regenerateId) {
    const answer = readResults[regenAnswerIdx]?.results[0] as
      | MessageRow
      | undefined;
    const prompt =
      answer?.role === "assistant" && answer.parentId
        ? await getTurn(threadId, answer.parentId)
        : null;
    if (prompt?.role !== "user")
      throw new FinalsError("The response to regenerate is unavailable.", 404);
    const previous = parse<Partial<RunInput>>(prompt.payload, {});
    input = {
      ...previous,
      ...Object.fromEntries(
        Object.entries(input).filter(([, value]) => value !== undefined),
      ),
      id: input.id,
      model: input.model,
      effort: input.effort,
    };
    parentId = prompt.parentId;
    userId = prompt.id;
    text = prompt.text;
  } else if (parentId) {
    parentVerified = Boolean(readResults[parentCheckIdx]?.results[0]);
  }
  if (!text && input.quizFromId) text = "Quiz me on this answer.";
  if (!text && input.drillQuizId)
    text = "Help me practice the concepts I missed.";
  if (!text && input.quiz) text = "Quiz me on the current topic.";
  if (!text && !input.attachmentIds?.length)
    throw new FinalsError("Enter a message or attach a file.");
  if (parentId && !parentVerified && !(await getTurn(threadId, parentId)))
    throw new FinalsError("Branch not found.", 404);
  if (
    guest &&
    (text.length > GUEST_MAX_MESSAGE_CHARS ||
      (input.studyContext?.context.length ?? 0) >
        GUEST_MAX_STUDY_CONTEXT_CHARS)
  )
    throw new FinalsError(
      "Guest messages must be 12,000 characters or fewer, with study context under 8,000 characters. Sign in for larger inputs.",
      413,
    );

  const selectedSkillIds = [
    ...new Set([
      ...(input.threadSkillIds ?? thread.threadSkillIds),
      ...(input.skillIds ?? []),
    ]),
  ];
  const skillSnapshot = selectedSkillIds.flatMap((id) =>
    skills.filter((skill) => skill.id === id),
  );

  if (beforeWrite) await beforeWrite();

  const assistantId = crypto.randomUUID();
  const writeNow = Date.now();
  const owned =
    "EXISTS (SELECT id FROM chat_threads WHERE id=? AND owner_id=? AND active_run_id=?) AND NOT EXISTS (SELECT id FROM chat_runs WHERE id=?)";
  const { id: runId } = input;
  const threadSkillIds = input.threadSkillIds ?? thread.threadSkillIds;
  const settings = JSON.stringify(threadSkillIds);
  const basePayload = JSON.stringify({ ...input, text: undefined });
  const runPayload = guest
    ? basePayload
    : JSON.stringify({ ...input, text: undefined, skills: skillSnapshot });
  const incomingMessages = input.regenerateId ? 1 : 2;
  const incomingChars =
    (input.regenerateId ? 0 : charLength(text)) +
    charLength(basePayload) * (input.regenerateId ? 1 : 2) +
    GUEST_EMPTY_MESSAGE_PAYLOAD_CHARS;
  const guestQuota = guest
    ? guestBeginRunQuotaSql(owner, incomingMessages, incomingChars)
    : undefined;
  const historyRows =
    historyRowsIdx >= 0 ? (readResults[historyRowsIdx]?.results ?? []) : [];
  const hasHistory = historyRows.length > 0;
  const title =
    thread.title === "New chat" && !hasHistory && !input.regenerateId
      ? text.slice(0, 75) || "Attachment chat"
      : thread.title;
  const writeStatements = [];
  if (guest) writeStatements.push(...guestUsageLockStatements(owner, writeNow));
  if (requiresReconcile)
    writeStatements.push(...reconcileRunStatements(owner, threadId, writeNow));
  const updateIdx = writeStatements.push(
    db()
      .prepare(
        `UPDATE chat_threads SET title=?,head_id=?,active_run_id=?,updated_at=?,revision=revision+1,thread_skill_ids=?
      WHERE id=? AND owner_id=? AND revision=? AND active_run_id IS NULL
        AND NOT EXISTS (SELECT id FROM chat_runs WHERE id=?)${
        guestQuota ? ` AND ${guestQuota.sql}` : ""
      }`,
      )
      .bind(
        title,
        assistantId,
        runId,
        writeNow,
        settings,
        threadId,
        owner,
        thread.revision,
        runId,
        ...(guestQuota?.args ?? []),
      ),
  ) - 1;
  if (!input.regenerateId)
    writeStatements.push(
      db()
        .prepare(
          `INSERT INTO chat_messages(id,thread_id,parent_id,role,created_at,text,payload)
        SELECT ?,?,?,'user',?,?,? WHERE ${owned}`,
        )
        .bind(
          userId,
          threadId,
          parentId,
          writeNow,
          text,
          basePayload,
          threadId,
          owner,
          runId,
          runId,
        ),
    );
  writeStatements.push(
    db()
      .prepare(
        `INSERT INTO chat_messages(id,thread_id,parent_id,role,created_at,status) SELECT ?,?,?,'assistant',?,'pending' WHERE ${owned}`,
      )
      .bind(
        assistantId,
        threadId,
        userId,
        writeNow,
        threadId,
        owner,
        runId,
        runId,
      ),
  );
  writeStatements.push(
    db()
      .prepare(
        `INSERT INTO chat_runs(id,thread_id,owner_id,assistant_id,status,created_at,updated_at,model,effort,payload)
      SELECT ?,?,?,?,'running',?,?,?,?,? WHERE ${owned}`,
      )
      .bind(
        runId,
        threadId,
        owner,
        assistantId,
        writeNow,
        writeNow,
        input.model,
        input.effort,
        runPayload,
        threadId,
        owner,
        runId,
        runId,
      ),
  );
  if (guest) {
    writeStatements.push(
      db()
        .prepare(
          `UPDATE chat_guest_usage SET messages=messages+?,transcript_chars=transcript_chars+?,updated_at=?
           WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_runs WHERE id=?)`,
        )
        .bind(incomingMessages, incomingChars, writeNow, owner, runId),
      db()
        .prepare(
          `UPDATE chat_guest_usage SET messages=messages+?,transcript_chars=transcript_chars+?,updated_at=?
           WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_runs WHERE id=?)
           RETURNING 1 / CASE WHEN messages > ? OR transcript_chars > ? THEN 0 ELSE 1 END AS ok`,
        )
        .bind(
          incomingMessages,
          incomingChars,
          writeNow,
          GUEST_GLOBAL_USAGE_OWNER,
          runId,
          guestMaxGlobalMessages(),
          guestMaxGlobalTranscriptChars(),
        ),
    );
  }
  const branchIdx = writeStatements.push(branchHistoryStatement(threadId, userId)) - 1;
  let result;
  try {
    result = await db().batch(writeStatements);
  } catch (error) {
    if (guest && isGuestQuotaAbortError(error)) {
      throw new FinalsError(
        "Guest chat storage limit reached. Delete an old chat or sign in for more space.",
        429,
      );
    }
    try {
      const raced = await getRunReplay(owner, threadId, input);
      if (raced) return raced;
    } catch (replayError) {
      if (replayError instanceof FinalsError) throw replayError;
    }
    throw error;
  }
  if (result[updateIdx]?.meta.changes !== 1) {
    try {
      const raced = await getRunReplay(owner, threadId, input);
      if (raced) return raced;
    } catch (replayError) {
      if (replayError instanceof FinalsError) throw replayError;
    }
    if (guestQuota) {
      const allowed = await db()
        .prepare(`SELECT 1 AS ok WHERE ${guestQuota.sql}`)
        .bind(...guestQuota.args)
        .first();
      if (!allowed)
        throw new FinalsError(
          "Guest chat storage limit reached. Delete an old chat or sign in for more space.",
          429,
        );
    }
    throw new FinalsError(
      "The chat changed in another tab. Reload and try again.",
      409,
    );
  }
  const firstPage = (result[branchIdx]?.results ?? []) as (Turn & {
    studyText?: string;
  })[];
  const historyMessages: Turn[] = [];
  const state = { bytes: 0 };
  const done = appendBranchPage(firstPage, historyMessages, state, 3000, 11_000_000);
  if (!done && firstPage.length === 64) {
    let cursor = firstPage.at(-1)?.parentId ?? null;
    while (cursor && historyMessages.length < 3000) {
      const page = await branchHistoryStatement(threadId, cursor).all<
        Turn & { studyText?: string }
      >();
      if (!page.results.length) break;
      if (appendBranchPage(page.results, historyMessages, state, 3000, 11_000_000))
        break;
      cursor = page.results.at(-1)?.parentId ?? null;
    }
  }
  historyMessages.reverse();
  return {
    replay: false as const,
    assistantId,
    userId,
    input,
    text,
    thread,
    threadSkillIds,
    skillSnapshot,
    attachments,
    checkpoints: threadCheckpoints,
    history: historyMessages,
    precursor,
    missed,
  };
}

export async function cancelRun(
  owner: string,
  threadId: string,
  runId: string,
) {
  await db()
    .prepare(
      `UPDATE chat_runs SET status='cancelling' WHERE id=? AND thread_id=? AND owner_id=? AND status='running'`,
    )
    .bind(runId, threadId, owner)
    .run();
}

export async function runCancelled(
  owner: string,
  threadId: string,
  runId: string,
) {
  const status = await db()
    .prepare(
      "SELECT status FROM chat_runs WHERE id=? AND thread_id=? AND owner_id=?",
    )
    .bind(runId, threadId, owner)
    .first<string>("status");
  return status !== "running";
}

export async function saveRun(
  owner: string,
  threadId: string,
  runId: string,
  assistantId: string,
  state: {
    text: string;
    reasoning?: string;
    reasoningSummary?: string;
    status: string;
    citations?: Citation[];
    quizEligible?: boolean;
    usage?: Usage;
  },
  guest = false,
) {
  const pending = state.status === "pending";
  const now = Date.now();
  const citationsJson = JSON.stringify(state.citations ?? []);
  const usageJson = state.usage ? JSON.stringify(state.usage) : "";
  const reasoning = state.reasoning ?? "";
  const reasoningSummary = state.reasoningSummary ?? "";
  const hasReasoning = reasoning !== "" || reasoningSummary !== "";
  const incomingChars =
    charLength(state.text) +
    (hasReasoning ? charLength(reasoning) + charLength(reasoningSummary) : 0) +
    charLength(citationsJson) +
    (state.usage ? charLength(usageJson) : 0) +
    GUEST_EMPTY_MESSAGE_PAYLOAD_CHARS;
  const guestQuota = guest
    ? guestSaveRunQuotaSql(
        owner,
        incomingChars,
        assistantId,
        threadId,
        hasReasoning,
      )
    : undefined;
  const opId = guest ? crypto.randomUUID() : "";
  const opGuard = guest
    ? " AND EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)"
    : "";
  const opGuardArgs = guest ? [owner, opId] : [];
  const condition =
    "EXISTS (SELECT id FROM chat_runs WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling'))";
  const statements = [];
  if (guest && guestQuota) {
    const existing = existingAssistantCharsSql(
      assistantId,
      threadId,
      hasReasoning,
    );
    const deltaSql = `(? - ${existing.sql})`;
    statements.push(
      ...guestUsageLockStatements(owner, now),
      db()
        .prepare(
          `UPDATE chat_guest_usage
           SET transcript_chars=${clampNonNegativeExpr("transcript_chars", deltaSql)},last_op=?,updated_at=?
           WHERE owner_id=? AND ${condition} AND ${guestQuota.sql}`,
        )
        .bind(
          incomingChars,
          ...existing.args,
          incomingChars,
          ...existing.args,
          opId,
          now,
          owner,
          runId,
          owner,
          threadId,
          ...guestQuota.args,
        ),
      db()
        .prepare(
          `UPDATE chat_guest_usage
           SET transcript_chars=${clampNonNegativeExpr("transcript_chars", deltaSql)},updated_at=?
           WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)
           RETURNING 1 / CASE WHEN transcript_chars > ? THEN 0 ELSE 1 END AS ok`,
        )
        .bind(
          incomingChars,
          ...existing.args,
          incomingChars,
          ...existing.args,
          now,
          GUEST_GLOBAL_USAGE_OWNER,
          owner,
          opId,
          guestMaxGlobalTranscriptChars(),
        ),
    );
  }
  const messageIdx = statements.push(
    db()
      .prepare(
        `UPDATE chat_messages SET text=?,status=CASE WHEN ?='complete' AND (SELECT status FROM chat_runs WHERE id=?)='cancelling'
      THEN 'cancelled' ELSE ? END,citations=?,usage=?,quiz_eligible=? WHERE id=? AND thread_id=? AND ${condition}${opGuard}${
        pending ? "" : ` RETURNING ${messageColumns}`
      }`,
      )
      .bind(
        state.text,
        state.status,
        runId,
        state.status,
        citationsJson,
        state.usage ? usageJson : null,
        state.quizEligible ? 1 : 0,
        assistantId,
        threadId,
        runId,
        owner,
        threadId,
        ...opGuardArgs,
      ),
  ) - 1;
  statements.push(
    db()
      .prepare(
        `INSERT INTO chat_message_reasoning(message_id,content,summary)
      SELECT ?,?,? WHERE ${condition} AND (?<>'' OR ?<>'')${opGuard}
      ON CONFLICT(message_id) DO UPDATE SET content=excluded.content,summary=excluded.summary`,
      )
      .bind(
        assistantId,
        reasoning,
        reasoningSummary,
        runId,
        owner,
        threadId,
        reasoning,
        reasoningSummary,
        ...opGuardArgs,
      ),
  );
  const runIdx = statements.push(
    db()
      .prepare(
        `UPDATE chat_runs SET status=CASE WHEN ?='pending' THEN status
      WHEN status='cancelling' THEN 'cancelled' ELSE ? END,updated_at=?
      WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling')${opGuard}
      RETURNING status`,
      )
      .bind(
        state.status,
        state.status,
        now,
        runId,
        owner,
        threadId,
        ...opGuardArgs,
      ),
  ) - 1;
  const statusIdx = statements.push(
    db()
      .prepare(
        "SELECT status FROM chat_runs WHERE id=? AND thread_id=? AND owner_id=?",
      )
      .bind(runId, threadId, owner),
  ) - 1;
  let threadIdx = -1;
  let quizIdx = -1;
  if (!pending) {
    threadIdx = statements.push(
      db()
        .prepare(
          `UPDATE chat_threads SET active_run_id=NULL
               WHERE id=? AND owner_id=? AND active_run_id=?
                 AND EXISTS (SELECT 1 FROM chat_messages m WHERE m.id=? AND m.thread_id=? AND m.status<>'pending')${opGuard}`,
        )
        .bind(
          threadId,
          owner,
          runId,
          assistantId,
          threadId,
          ...opGuardArgs,
        ),
    ) - 1;
    quizIdx = statements.push(
      db()
        .prepare(
          `SELECT q.payload,a.payload AS attempt FROM chat_quizzes q LEFT JOIN chat_quiz_attempts a
            ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.message_id=? AND q.thread_id=?`,
        )
        .bind(assistantId, threadId),
    ) - 1;
  }
  const rejectRun = async () => {
    const finalStatus =
      state.status === "cancelled" ? "cancelled" : "interrupted";
    await db().batch([
      db()
        .prepare(
          "UPDATE chat_messages SET status=?, quiz_eligible=0 WHERE id=? AND thread_id=? AND status='pending'",
        )
        .bind(finalStatus, assistantId, threadId),
      db()
        .prepare(
          "UPDATE chat_runs SET status=?, updated_at=? WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling')",
        )
        .bind(finalStatus, now, runId, owner, threadId),
      db()
        .prepare(
          "UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id=?",
        )
        .bind(threadId, owner, runId),
    ]);
    return finalStatus;
  };
  let result;
  try {
    result = await db().batch(statements);
  } catch (error) {
    if (guest && isGuestQuotaAbortError(error)) {
      const finalStatus = await rejectRun();
      return {
        saved: false,
        rejected: true,
        status: finalStatus,
        completed: false,
        cancelled: finalStatus === "cancelled",
        message: undefined,
        threadUpdated: false,
      };
    }
    throw error;
  }
  const updated = result[messageIdx]?.meta.changes === 1;
  let rejected = false;
  if (!updated && guestQuota) {
    const allowed = await db()
      .prepare(`SELECT 1 AS ok WHERE ${guestQuota.sql}`)
      .bind(...guestQuota.args)
      .first();
    if (!allowed) {
      rejected = true;
      await rejectRun();
    }
  }
  const updatedRunStatus =
    (result[runIdx]?.results[0] as { status?: string } | undefined)?.status ??
    null;
  const terminalStatus =
    updatedRunStatus ??
    (result[statusIdx]?.results[0] as { status?: string } | undefined)?.status ??
    null;
  const savedRow = !pending
    ? (result[messageIdx]?.results[0] as MessageRow | undefined)
    : undefined;
  const quizRow = !pending && quizIdx >= 0
    ? (result[quizIdx]?.results[0] as
        | { payload: string; attempt: string | null }
        | undefined)
    : undefined;
  const savedReasoning =
    state.reasoning || state.reasoningSummary
      ? {
          content: state.reasoning ?? "",
          summary: state.reasoningSummary ?? "",
        }
      : undefined;
  return {
    saved: updated,
    rejected,
    status: terminalStatus,
    completed: terminalStatus === "complete",
    cancelled:
      terminalStatus === "cancelling" || terminalStatus === "cancelled",
    message: savedRow ? messageView(savedRow, savedReasoning, quizRow) : undefined,
    threadUpdated: threadIdx >= 0 ? result[threadIdx]?.meta.changes === 1 : false,
  };
}

export async function listSkills(owner: string) {
  const { results } = await db()
    .prepare(
      "SELECT id,name,slug,description,instructions FROM chat_skills WHERE owner_id=? ORDER BY name",
    )
    .bind(owner)
    .all<Skill>();
  return results;
}

export async function putSkill(
  owner: string,
  input: SkillInput,
  id?: string,
  guest = false,
) {
  const conflict = await db()
    .prepare("SELECT id FROM chat_skills WHERE owner_id=? AND slug=? AND id<>?")
    .bind(owner, input.slug, id ?? "")
    .first();
  if (conflict)
    throw new FinalsError("A skill already uses this trigger.", 409);
  const now = Date.now();
  if (id) {
    const { meta } = await db()
      .prepare(
        "UPDATE chat_skills SET name=?,slug=?,description=?,instructions=?,updated_at=? WHERE id=? AND owner_id=?",
      )
      .bind(
        input.name,
        input.slug,
        input.description,
        input.instructions,
        now,
        id,
        owner,
      )
      .run();
    if (meta.changes !== 1) throw new FinalsError("Skill not found.", 404);
  } else {
    id = crypto.randomUUID();
    if (guest) {
      const globalMax = guestMaxGlobalSkills();
      let results;
      try {
        results = await db().batch([
          ...guestUsageLockStatements(owner, now),
          db()
            .prepare(
              `INSERT INTO chat_skills(id,owner_id,name,slug,description,instructions,updated_at)
               SELECT ?,?,?,?,?,?,?
               WHERE COALESCE((SELECT skills FROM chat_guest_usage WHERE owner_id=?),0)<?
                 AND COALESCE((SELECT skills FROM chat_guest_usage WHERE owner_id=?),0)<?`,
            )
            .bind(
              id,
              owner,
              input.name,
              input.slug,
              input.description,
              input.instructions,
              now,
              owner,
              GUEST_MAX_SKILLS,
              GUEST_GLOBAL_USAGE_OWNER,
              globalMax,
            ),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET skills=skills+1,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_skills WHERE id=?)`,
            )
            .bind(now, owner, id),
          db()
            .prepare(
              `UPDATE chat_guest_usage SET skills=skills+1,updated_at=?
               WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_skills WHERE id=?)
               RETURNING 1 / CASE WHEN skills > ? THEN 0 ELSE 1 END AS ok`,
            )
            .bind(now, GUEST_GLOBAL_USAGE_OWNER, id, globalMax),
        ]);
      } catch (error) {
        if (isGuestQuotaAbortError(error))
          throw new FinalsError(
            "Guest skill limit reached. Delete an existing skill or sign in for more.",
            429,
          );
        throw error;
      }
      if (!results[3]?.meta.changes)
        throw new FinalsError(
          "Guest skill limit reached. Delete an existing skill or sign in for more.",
          429,
        );
    } else {
      await db()
        .prepare(
          "INSERT INTO chat_skills(id,owner_id,name,slug,description,instructions,updated_at) VALUES(?,?,?,?,?,?,?)",
        )
        .bind(
          id,
          owner,
          input.name,
          input.slug,
          input.description,
          input.instructions,
          now,
        )
        .run();
    }
  }
  return { id, ...input };
}

export async function deleteSkill(owner: string, id: string) {
  if (isGuestOwner(owner)) {
    const now = Date.now();
    await db().batch([
      ...guestUsageLockStatements(owner, now),
      db()
        .prepare(
          `UPDATE chat_guest_usage SET skills=${clampNonNegativeExpr("skills", "-1")},updated_at=?
           WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_skills WHERE owner_id=? AND id=?)`,
        )
        .bind(now, owner, owner, id),
      db()
        .prepare(
          `UPDATE chat_guest_usage SET skills=${clampNonNegativeExpr("skills", "-1")},updated_at=?
           WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_skills WHERE owner_id=? AND id=?)`,
        )
        .bind(now, GUEST_GLOBAL_USAGE_OWNER, owner, id),
      db()
        .prepare("DELETE FROM chat_skills WHERE owner_id=? AND id=?")
        .bind(owner, id),
    ]);
    return;
  }
  await db()
    .prepare("DELETE FROM chat_skills WHERE owner_id=? AND id=?")
    .bind(owner, id)
    .run();
}

export async function snapshotRunSkills(
  owner: string,
  threadId: string,
  id: string,
  skills: SkillInput[],
  assistantId?: string,
  guest = false,
) {
  if (!guest) {
    await db()
      .prepare(
        "UPDATE chat_runs SET payload=jsonb_set(payload::jsonb,'{skills}',?::jsonb)::text WHERE id=? AND owner_id=? AND thread_id=?",
      )
      .bind(JSON.stringify(skills), id, owner, threadId)
      .run();
    return true;
  }
  if (!assistantId) return false;
  const raw = await db()
    .prepare(
      "SELECT payload FROM chat_runs WHERE id=? AND owner_id=? AND thread_id=?",
    )
    .bind(id, owner, threadId)
    .first<string>("payload");
  if (raw === null) return false;
  let nextPayload: string;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    nextPayload = JSON.stringify({ ...parsed, skills });
  } catch {
    return false;
  }
  const delta = charLength(nextPayload) - charLength(raw);
  const quota = guestTranscriptDeltaQuotaSql(owner, delta);
  const now = Date.now();
  const opId = crypto.randomUUID();
  let result;
  try {
    result = await db().batch([
      ...guestUsageLockStatements(owner, now),
      db()
        .prepare(
          `UPDATE chat_guest_usage
           SET transcript_chars=${clampNonNegativeExpr("transcript_chars", "?")},last_op=?,updated_at=?
           WHERE owner_id=?
             AND EXISTS (SELECT 1 FROM chat_runs WHERE id=? AND owner_id=? AND thread_id=?)
             AND ${quota.sql}`,
        )
        .bind(delta, delta, opId, now, owner, id, owner, threadId, ...quota.args),
      db()
        .prepare(
          `UPDATE chat_runs SET payload=?
           WHERE id=? AND owner_id=? AND thread_id=?
             AND EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)`,
        )
        .bind(nextPayload, id, owner, threadId, owner, opId),
      db()
        .prepare(
          `UPDATE chat_guest_usage
           SET transcript_chars=${clampNonNegativeExpr("transcript_chars", "?")},updated_at=?
           WHERE owner_id=?
             AND EXISTS (SELECT 1 FROM chat_guest_usage WHERE owner_id=? AND last_op=?)
           RETURNING 1 / CASE WHEN transcript_chars > ? THEN 0 ELSE 1 END AS ok`,
        )
        .bind(
          delta,
          delta,
          now,
          GUEST_GLOBAL_USAGE_OWNER,
          owner,
          opId,
          guestMaxGlobalTranscriptChars(),
        ),
    ]);
  } catch (error) {
    if (isGuestQuotaAbortError(error)) return false;
    throw error;
  }
  return result[4]?.meta.changes === 1;
}

function publicQuiz(quiz: Quiz) {
  return {
    id: quiz.id,
    title: quiz.title,
    citations: quiz.citations,
    questions: quiz.questions.map(({ id, prompt, choices }) => ({
      id,
      prompt,
      choices,
    })),
  };
}

export async function saveQuiz(
  owner: string,
  thread: string,
  message: string,
  input: QuizInput,
  guest = false,
) {
  const id = crypto.randomUUID();
  const quiz = {
    ...input,
    id,
    questions: input.questions.map((item) => ({
      ...item,
      id: crypto.randomUUID(),
    })),
  };
  const payload = JSON.stringify(quiz);
  const createdAt = Date.now();
  if (guest) {
    const delta = charLength(payload);
    const quota = guestTranscriptDeltaQuotaSql(owner, delta);
    let result;
    try {
      result = await db().batch([
        ...guestUsageLockStatements(owner, createdAt),
        db()
          .prepare(
            `INSERT INTO chat_quizzes(id,owner_id,thread_id,message_id,payload,created_at)
             SELECT ?,?,?,?,?,? WHERE ${quota.sql}`,
          )
          .bind(id, owner, thread, message, payload, createdAt, ...quota.args),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET transcript_chars=transcript_chars+?,updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_quizzes WHERE id=?)`,
          )
          .bind(delta, createdAt, owner, id),
        db()
          .prepare(
            `UPDATE chat_guest_usage SET transcript_chars=transcript_chars+?,updated_at=?
             WHERE owner_id=? AND EXISTS (SELECT 1 FROM chat_quizzes WHERE id=?)
             RETURNING 1 / CASE WHEN transcript_chars > ? THEN 0 ELSE 1 END AS ok`,
          )
          .bind(
            delta,
            createdAt,
            GUEST_GLOBAL_USAGE_OWNER,
            id,
            guestMaxGlobalTranscriptChars(),
          ),
      ]);
    } catch (error) {
      if (isGuestQuotaAbortError(error))
        throw new FinalsError(
          "Guest quiz storage limit reached. Delete an old chat or sign in for more space.",
          429,
        );
      throw error;
    }
    if (!result[3]?.meta.changes)
      throw new FinalsError(
        "Guest quiz storage limit reached. Delete an old chat or sign in for more space.",
        429,
      );
  } else {
    await db()
      .prepare(
        "INSERT INTO chat_quizzes(id,owner_id,thread_id,message_id,payload,created_at) VALUES(?,?,?,?,?,?)",
      )
      .bind(id, owner, thread, message, payload, createdAt)
      .run();
  }
  return publicQuiz(quiz);
}

export async function gradeQuiz(
  owner: string,
  thread: string,
  quizId: string,
  answers: Record<string, number>,
) {
  const previous = await db()
    .prepare(
      "SELECT payload FROM chat_quiz_attempts WHERE quiz_id=? AND owner_id=? AND quiz_id IN (SELECT id FROM chat_quizzes WHERE thread_id=?)",
    )
    .bind(quizId, owner, thread)
    .first<string>("payload");
  if (previous) return JSON.parse(previous);
  const raw = await db()
    .prepare(
      "SELECT payload FROM chat_quizzes WHERE id=? AND owner_id=? AND thread_id=?",
    )
    .bind(quizId, owner, thread)
    .first<string>("payload");
  if (!raw) throw new FinalsError("Quiz not found.", 404);
  const quiz = JSON.parse(raw) as Quiz;
  if (
    Object.keys(answers).length !== quiz.questions.length ||
    quiz.questions.some(
      ({ id, choices }) =>
        !Number.isInteger(answers[id]) ||
        answers[id] < 0 ||
        answers[id] >= choices.length,
    )
  ) {
    throw new FinalsError("Choose one answer for each question.");
  }
  const results = quiz.questions.map(({ id, answer, rationale,source }) => ({
    source,
    id,
    correct: answers[id] === answer,
    answer,
    rationale,
  }));
  const attempt = {
    answers,
    score: results.filter(({ correct }) => correct).length,
    total: results.length,
    results,
  };
  await db()
    .prepare(
      "INSERT INTO chat_quiz_attempts(id,quiz_id,owner_id,payload,created_at) VALUES(?,?,?,?,?) ON CONFLICT(quiz_id,owner_id) DO NOTHING",
    )
    .bind(
      crypto.randomUUID(),
      quizId,
      owner,
      JSON.stringify(attempt),
      Date.now(),
    )
    .run();
  const saved = await db()
    .prepare(
      "SELECT payload FROM chat_quiz_attempts WHERE quiz_id=? AND owner_id=?",
    )
    .bind(quizId, owner)
    .first<string>("payload");
  return saved ? JSON.parse(saved) : attempt;
}

export async function missedQuestions(
  owner: string,
  thread: string,
  quizId: string,
) {
  const row = await db()
    .prepare(
      `SELECT q.payload AS quiz,a.payload AS attempt FROM chat_quizzes q
    JOIN chat_quiz_attempts a ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.id=? AND q.owner_id=? AND q.thread_id=?`,
    )
    .bind(quizId, owner, thread)
    .first<{ quiz: string; attempt: string }>();
  if (!row)
    throw new FinalsError("Complete this quiz before asking for a drill.");
  const quiz = JSON.parse(row.quiz) as Quiz;
  const results = JSON.parse(row.attempt).results as {
    id: string;
    correct: boolean;
  }[];
  return quiz.questions
    .filter(({ id }) =>
      results.some((result) => result.id === id && !result.correct),
    )
    .map(({ prompt, rationale }) => ({ prompt, rationale }));
}

export async function getMessage(thread: string, id: string) {
  const row = await getTurn(thread, id);
  if (!row) throw new FinalsError("Message not found.", 404);
  const details = await db().batch([
    db()
      .prepare(
        "SELECT content,summary FROM chat_message_reasoning WHERE message_id=?",
      )
      .bind(id),
    db()
      .prepare(
        `SELECT q.payload,a.payload AS attempt FROM chat_quizzes q LEFT JOIN chat_quiz_attempts a
      ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.message_id=? AND q.thread_id=?`,
      )
      .bind(id, thread),
  ]);
  return messageView(
    row,
    details[0].results[0] as { content: string; summary: string } | undefined,
    details[1].results[0] as
      { payload: string; attempt: string | null } | undefined,
  );
}

function messageView(
  row: MessageRow,
  reasoning?: { content: string; summary: string },
  quizRow?: { payload: string; attempt: string | null },
) {
  const quiz = quizRow && parse<Quiz | null>(quizRow.payload, null);
  return {
    id: row.id,
    parentId: row.parentId,
    role: row.role,
    text: row.text,
    status: row.status,
    studyContext: row.role === "user" ? parse<RunInput | null>(row.payload, null)?.studyContext : undefined,
    reasoning: reasoning?.content || reasoning?.summary || undefined,
    reasoningSummary: reasoning?.summary || undefined,
    citations: parse<Citation[]>(row.citations, []),
    usage: parse<Usage | undefined>(row.usage, undefined),
    quizEligible: row.status === "complete" && Boolean(row.quiz_eligible),
    quiz:
      quiz && quizRow
        ? { ...publicQuiz(quiz), attempt: parse(quizRow.attempt, null) }
        : undefined,
  };
}

export async function saveCheckpoint(
  owner: string,
  thread: string,
  messageId: string,
  summary: string,
  inputTokens: number,
) {
  const id = crypto.randomUUID();
  const createdAt = Date.now();
  await db()
    .prepare(
      `INSERT INTO chat_checkpoints(id,thread_id,owner_id,message_id,payload,created_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(thread_id,message_id) DO UPDATE SET payload=excluded.payload,created_at=excluded.created_at`,
    )
    .bind(
      id,
      thread,
      owner,
      messageId,
      JSON.stringify({ summary, inputTokens }),
      createdAt,
    )
    .run();
  return { id, messageId, summary, inputTokens, createdAt };
}

export async function checkpoints(owner: string, thread: string) {
  const { results } = await db()
    .prepare(
      `SELECT id,message_id AS messageId,payload,created_at AS createdAt FROM chat_checkpoints
    WHERE thread_id=? AND owner_id=? ORDER BY created_at DESC LIMIT 200`,
    )
    .bind(thread, owner)
    .all<{
      id: string;
      messageId: string;
      payload: string;
      createdAt: number;
    }>();
  return results.map(({ payload, ...row }) => ({
    ...row,
    ...parse(payload, { summary: "", inputTokens: 0 }),
  }));
}

export async function threadDetail(owner: string, id: string, before?: string) {
  await reconcileRun(owner, id);
  const thread = await getThread(owner, id);
  const first = before ? await getTurn(id, before) : null;
  if (before && !first) throw new FinalsError("Message not found.", 404);
  const path = await branchHistory(
    id,
    first ? first.parentId : thread.headId,
    80,
    1_500_000,
  );
  const ids = path.map(({ id: messageId }) => messageId);
  const parameters = ids.map(() => "?").join(",");
  const queries = ids.length
    ? await db().batch([
        db()
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id IN (${parameters})`,
          )
          .bind(id, ...ids),
        db()
          .prepare(
            `SELECT message_id,content,summary FROM chat_message_reasoning WHERE message_id IN (${parameters})`,
          )
          .bind(...ids),
        db()
          .prepare(
            `SELECT q.message_id,q.payload,a.payload AS attempt FROM chat_quizzes q LEFT JOIN chat_quiz_attempts a
      ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.thread_id=? AND q.message_id IN (${parameters})`,
          )
          .bind(id, ...ids),
      ])
    : [];
  const rows = new Map(
    ((queries[0]?.results as MessageRow[]) ?? []).map((row) => [row.id, row]),
  );
  const reasoning = new Map(
    (
      (queries[1]?.results as {
        message_id: string;
        content: string;
        summary: string;
      }[]) ?? []
    ).map((row) => [row.message_id, row]),
  );
  const quizzes = new Map(
    (
      (queries[2]?.results as {
        message_id: string;
        payload: string;
        attempt: string | null;
      }[]) ?? []
    ).map((row) => [row.message_id, row]),
  );
  const branches = await db()
    .prepare(
      `SELECT id,parent_id AS parentId,role,substr(text,1,100) AS text FROM chat_messages
    WHERE thread_id=? ORDER BY created_at DESC LIMIT 1000`,
    )
    .bind(id)
    .all<Turn>();
  return {
    thread,
    messages: ids.flatMap((messageId) => {
      const row = rows.get(messageId);
      return row
        ? [messageView(row, reasoning.get(messageId), quizzes.get(messageId))]
        : [];
    }),
    branches: branches.results,
    checkpoints: await checkpoints(owner, id),
    older: Boolean(path[0]?.parentId),
  };
}
