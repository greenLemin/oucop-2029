import { bucket, config, db, FinalsError } from "@/lib/finals/db";
import { LEASE_MS } from "@/lib/chat/multipart";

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
  options?: { guest?: boolean },
) {
  const id = crypto.randomUUID();
  const now = Date.now();
  const isGuest = options?.guest ?? /^tutor:[^:]+:guest:/.test(owner);
  if (isGuest) {
    const maxPerOwner = Number(config.FINALS_GUEST_MAX_THREADS_PER_OWNER) || 10;
    const maxGlobal = Number(config.FINALS_GUEST_MAX_THREADS_GLOBAL) || 5000;
    const result = await db()
      .prepare(
        `INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at)
         SELECT ?,?,?,?,?
         WHERE (SELECT COUNT(*) FROM chat_threads WHERE owner_id=?)<?
           AND (SELECT COUNT(*) FROM chat_threads WHERE owner_id LIKE 'tutor:%:guest:%')<?`,
      )
      .bind(id, owner, title, now, now, owner, maxPerOwner, maxGlobal)
      .run();
    if (Number(result.meta.changes ?? 0) !== 1)
      throw new FinalsError(
        "Guest chat limit reached. Delete an older chat or sign in to continue.",
        429,
      );
    return getThread(owner, id);
  }
  await db()
    .prepare(
      "INSERT INTO chat_threads(id,owner_id,title,created_at,updated_at) VALUES(?,?,?,?,?)",
    )
    .bind(id, owner, title, now, now)
    .run();
  return getThread(owner, id);
}

export function fullTextQuery(query: string) {
  const words = [
    ...new Set(
      (query.normalize("NFKC").match(/[\p{L}\p{N}]{2,}/gu) ?? [])
        .map((word) => word.toLowerCase())
        .filter((word) => word !== "or"),
    ),
  ];
  return words.slice(0, 18).join(" OR ");
}

export async function listThreads(owner: string, q = "") {
  const match = fullTextQuery(q);
  const like = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
  const where = match
    ? " AND (title ILIKE ? ESCAPE '\\' OR id IN (SELECT thread_id FROM chat_messages WHERE search @@ websearch_to_tsquery('english',?)))"
    : q
      ? " AND title ILIKE ? ESCAPE '\\'"
      : "";
  const { results } = await db()
    .prepare(
      `SELECT ${threadColumns} FROM chat_threads WHERE owner_id=?${where}
    ORDER BY pinned DESC,updated_at DESC LIMIT 200`,
    )
    .bind(owner, ...(match ? [like, match] : q ? [like] : []))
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

function reconcileStatements(owner: string, thread: string, now: number) {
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
  await db().batch(reconcileStatements(owner, thread, Date.now()));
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
  const leaseCutoff = Date.now() - LEASE_MS;
  const reserved = await db()
    .prepare(
      `UPDATE chat_threads SET active_run_id='deleting' WHERE id=? AND owner_id=?
     AND active_run_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM chat_attachments a LEFT JOIN chat_upload_sessions s ON s.attachment_id=a.id
       WHERE a.thread_id=chat_threads.id AND a.status='uploading' AND (s.state IS NULL OR (s.state NOT IN ('open','complete') AND (s.lease_at IS NULL OR s.lease_at >= ?))))
     RETURNING id`,
    )
    .bind(id, owner, leaseCutoff)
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
      JOIN chat_attachments a ON a.id=s.attachment_id WHERE a.thread_id=? AND a.user_id=? AND s.state!='complete'`,
      )
      .bind(id, owner)
      .all<{ object_key: string; upload_id: string }>();
    for (const { object_key, upload_id } of uploads.results) {
      if (!(await bucket().head(object_key)))
        await bucket().resumeMultipartUpload(object_key, upload_id).abort();
    }
    for (let i = 0; i < results.length; i += 1000)
      await bucket().delete(
        results.slice(i, i + 1000).map(({ object_key }) => object_key),
      );
    await db().batch([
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
    ]);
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

type BranchRow = Turn & { studyText?: string };

function branchPageQuery(thread: string, cursor: string) {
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

async function collectBranchHistory(
  thread: string,
  initialCursor: string | null,
  initialPage?: BranchRow[],
  limit = 3000,
  maxBytes = 11_000_000,
): Promise<Turn[]> {
  const messages: Turn[] = [];
  let cursor = initialCursor;
  let pendingPage = initialPage;
  let bytes = 0;
  while ((pendingPage || cursor) && messages.length < limit) {
    const results = pendingPage
      ? pendingPage
      : (await branchPageQuery(thread, cursor!).all<BranchRow>()).results;
    pendingPage = undefined;
    if (!results.length) break;
    for (const { studyText, ...turn } of results) {
      if (turn.role === "user" && studyText) {
        turn.text =
          "Here is the specific material I am asking about:\n" +
          studyText +
          "\n\nMy request about this exact material:\n" +
          turn.text;
      }
      bytes += turn.text.length * 2;
      if (bytes > maxBytes && messages.length) return messages.reverse();
      messages.push(turn);
      if (messages.length === limit) return messages.reverse();
    }
    cursor = results.at(-1)?.parentId ?? null;
  }
  return messages.reverse();
}

export async function branchHistory(
  thread: string,
  headId: string | null,
  limit = 3000,
  maxBytes = 11_000_000,
): Promise<Turn[]> {
  return collectBranchHistory(thread, headId, undefined, limit, maxBytes);
}

export async function beginRun(
  owner: string,
  threadId: string,
  input: RunInput,
) {
  const setupNow = Date.now();
  const lookupStatement = input.editId
    ? db()
        .prepare(
          `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND (id=? OR id=(SELECT parent_id FROM chat_messages WHERE thread_id=? AND id=?))`,
        )
        .bind(threadId, input.editId, threadId, input.editId)
    : input.regenerateId
      ? db()
          .prepare(
            `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND (id=? OR id=(SELECT parent_id FROM chat_messages WHERE thread_id=? AND id=?) OR id=(SELECT p.parent_id FROM chat_messages a JOIN chat_messages p ON p.id=a.parent_id AND p.thread_id=a.thread_id WHERE a.thread_id=? AND a.id=?))`,
          )
          .bind(
            threadId,
            input.regenerateId,
            threadId,
            input.regenerateId,
            threadId,
            input.regenerateId,
          )
      : input.parentId
        ? db()
            .prepare(
              `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=?`,
            )
            .bind(threadId, input.parentId)
        : db()
            .prepare(
              `SELECT ${messageColumns} FROM chat_messages WHERE thread_id=? AND id=(SELECT head_id FROM chat_threads WHERE id=? AND owner_id=?)`,
            )
            .bind(threadId, threadId, owner);

  const setup = await db().batch([
    ...reconcileStatements(owner, threadId, setupNow),
    db()
      .prepare(
        `SELECT ${threadColumns} FROM chat_threads WHERE id=? AND owner_id=?`,
      )
      .bind(threadId, owner),
    db().prepare("SELECT id FROM chat_runs WHERE id=?").bind(input.id),
    db()
      .prepare(
        "SELECT id FROM chat_messages WHERE thread_id=? AND role='user' LIMIT 1",
      )
      .bind(threadId),
    db()
      .prepare(
        "SELECT id,name,slug,description,instructions FROM chat_skills WHERE owner_id=? ORDER BY name",
      )
      .bind(owner),
    lookupStatement,
  ]);

  const threadRow = setup[3].results[0] as ThreadRow | undefined;
  if (!threadRow) throw new FinalsError("Chat not found.", 404);
  const thread = threadView(threadRow);
  if (thread.activeRunId)
    throw new FinalsError("A response is already running in this chat.", 409);
  if (setup[4].results[0]) {
    throw new FinalsError(
      "This request was already received. Reopen the chat to see its response.",
      409,
    );
  }

  const historyRows = setup[5].results;
  const skills = setup[6].results as Skill[];
  const turnRows = setup[7].results as MessageRow[];
  const findTurn = (id: string) => turnRows.find((row) => row.id === id);

  let parentId = input.parentId ?? thread.headId;
  let userId = crypto.randomUUID();
  let text = input.text?.trim() ?? "";
  if (input.editId) {
    const original = findTurn(input.editId);
    if (original?.role !== "user")
      throw new FinalsError("The message to edit is unavailable.", 404);
    parentId = original.parentId;
  }
  if (input.regenerateId) {
    const answer = findTurn(input.regenerateId);
    const prompt =
      answer?.role === "assistant" && answer.parentId
        ? findTurn(answer.parentId)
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
  }
  if (!text && input.quizFromId) text = "Quiz me on this answer.";
  if (!text && input.drillQuizId)
    text = "Help me practice the concepts I missed.";
  if (!text && input.quiz) text = "Quiz me on the current topic.";
  if (!text && !input.attachmentIds?.length)
    throw new FinalsError("Enter a message or attach a file.");
  if (parentId && !findTurn(parentId))
    throw new FinalsError("Branch not found.", 404);

  const selectedSkills = [
    ...new Set([
      ...(input.threadSkillIds ?? thread.threadSkillIds),
      ...(input.skillIds ?? []),
    ]),
  ];
  const skillSnapshot = selectedSkills.flatMap((id) =>
    skills.filter((skill) => skill.id === id),
  );

  const assistantId = crypto.randomUUID();
  const now = Date.now();
  const owned =
    "EXISTS (SELECT id FROM chat_threads WHERE id=? AND owner_id=? AND active_run_id=?)";
  const { id: runId } = input;
  const settings = JSON.stringify(
    input.threadSkillIds ?? thread.threadSkillIds,
  );
  const title =
    thread.title === "New chat" && !historyRows.length && !input.regenerateId
      ? text.slice(0, 75) || "Attachment chat"
      : thread.title;
  const result = await db().batch([
    db()
      .prepare(
        `UPDATE chat_threads SET title=?,head_id=?,active_run_id=?,updated_at=?,revision=revision+1,thread_skill_ids=?
      WHERE id=? AND owner_id=? AND revision=? AND active_run_id IS NULL`,
      )
      .bind(
        title,
        assistantId,
        runId,
        now,
        settings,
        threadId,
        owner,
        thread.revision,
      ),
    ...(input.regenerateId
      ? []
      : [
          db()
            .prepare(
              `INSERT INTO chat_messages(id,thread_id,parent_id,role,created_at,text,payload)
        SELECT ?,?,?,'user',?,?,? WHERE ${owned}`,
            )
            .bind(
              userId,
              threadId,
              parentId,
              now,
              text,
              JSON.stringify({ ...input, text: undefined }),
              threadId,
              owner,
              runId,
            ),
        ]),
    db()
      .prepare(
        `INSERT INTO chat_messages(id,thread_id,parent_id,role,created_at,status) SELECT ?,?,?,'assistant',?,'pending' WHERE ${owned}`,
      )
      .bind(assistantId, threadId, userId, now, threadId, owner, runId),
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
        now,
        now,
        input.model,
        input.effort,
        JSON.stringify({ ...input, text: undefined, skills: skillSnapshot }),
        threadId,
        owner,
        runId,
      ),
    branchPageQuery(threadId, userId),
  ]);
  if (result[0].meta.changes !== 1)
    throw new FinalsError(
      "The chat changed in another tab. Reload and try again.",
      409,
    );
  const firstPage = (result.at(-1)?.results ?? []) as BranchRow[];
  const history = await collectBranchHistory(threadId, null, firstPage);
  return { assistantId, userId, input, text, skills: skillSnapshot, history };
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
) {
  const pending = state.status === "pending";
  const now = Date.now();
  const condition =
    "EXISTS (SELECT id FROM chat_runs WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling'))";
  const complete = state.status === "complete";
  const result = await db().batch([
    db()
      .prepare(
        `UPDATE chat_messages SET text=?,status=CASE WHEN ?='complete' AND (SELECT status FROM chat_runs WHERE id=?)='cancelling'
      THEN 'cancelled' ELSE ? END,citations=?,usage=?,quiz_eligible=? WHERE id=? AND thread_id=? AND ${condition} RETURNING ${messageColumns}`,
      )
      .bind(
        state.text,
        state.status,
        runId,
        state.status,
        JSON.stringify(state.citations ?? []),
        state.usage ? JSON.stringify(state.usage) : null,
        state.quizEligible ? 1 : 0,
        assistantId,
        threadId,
        runId,
        owner,
        threadId,
      ),
    db()
      .prepare(
        `INSERT INTO chat_message_reasoning(message_id,content,summary)
      SELECT ?,?,? WHERE ${condition} AND (?<>'' OR ?<>'')
      ON CONFLICT(message_id) DO UPDATE SET content=excluded.content,summary=excluded.summary`,
      )
      .bind(
        assistantId,
        state.reasoning ?? "",
        state.reasoningSummary ?? "",
        runId,
        owner,
        threadId,
        state.reasoning ?? "",
        state.reasoningSummary ?? "",
      ),
    db()
      .prepare(
        `UPDATE chat_runs SET status=CASE WHEN ?='pending' THEN status
      WHEN status='cancelling' THEN 'cancelled' ELSE ? END,updated_at=?
      WHERE id=? AND owner_id=? AND thread_id=? AND status IN ('running','cancelling')`,
      )
      .bind(state.status, state.status, now, runId, owner, threadId),
    ...(pending
      ? []
      : [
          db()
            .prepare(
              "UPDATE chat_threads SET active_run_id=NULL WHERE id=? AND owner_id=? AND active_run_id=?",
            )
            .bind(threadId, owner, runId),
        ]),
    ...(complete
      ? [
          db()
            .prepare(
              `SELECT q.payload,a.payload AS attempt FROM chat_quizzes q LEFT JOIN chat_quiz_attempts a
        ON a.quiz_id=q.id AND a.owner_id=q.owner_id WHERE q.message_id=? AND q.thread_id=?`,
            )
            .bind(assistantId, threadId),
        ]
      : []),
  ]);
  const row = result[0].results[0] as MessageRow | undefined;
  if (!row) return null;
  const reasoning =
    state.reasoning || state.reasoningSummary
      ? {
          content: state.reasoning ?? "",
          summary: state.reasoningSummary ?? "",
        }
      : undefined;
  const quizRow = complete
    ? (result[4]?.results[0] as
        | { payload: string; attempt: string | null }
        | undefined)
    : undefined;
  return messageView(row, reasoning, quizRow);
}

export async function markQuizEligible(threadId: string, assistantId: string) {
  await db()
    .prepare(
      "UPDATE chat_messages SET quiz_eligible=1 WHERE id=? AND thread_id=? AND status='complete'",
    )
    .bind(assistantId, threadId)
    .run();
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

export async function putSkill(owner: string, input: SkillInput, id?: string) {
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
  return { id, ...input };
}

export async function deleteSkill(owner: string, id: string) {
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
) {
  await db()
    .prepare(
      "UPDATE chat_runs SET payload=jsonb_set(payload::jsonb,'{skills}',?::jsonb)::text WHERE id=? AND owner_id=? AND thread_id=?",
    )
    .bind(JSON.stringify(skills), id, owner, threadId)
    .run();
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
  await db()
    .prepare(
      "INSERT INTO chat_quizzes(id,owner_id,thread_id,message_id,payload,created_at) VALUES(?,?,?,?,?,?)",
    )
    .bind(id, owner, thread, message, JSON.stringify(quiz), Date.now())
    .run();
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
