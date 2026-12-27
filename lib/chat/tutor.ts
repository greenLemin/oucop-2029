import { courses } from "@/lib/finals/catalog";
import { db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  TUTOR_ACCOUNT_OWNER_LIKE,
  activeGuestAttachmentSql,
  guestQuotaLock,
  quotaPolicyForTier,
  transcriptCharsSql,
  tutorAccountOwnerLike,
  type ChatQuotaTier,
} from "./guest-limits";

export type { ChatQuotaTier };

export type TutorScope = {
  course: string;
  title: string;
  user: string;
  guest: boolean;
  tier?: "guest" | "tutor-account";
};

export function tutorQuotaTier(tutor?: TutorScope): ChatQuotaTier {
  if (!tutor) return "private-chat";
  return tutor.tier ?? (tutor.guest ? "guest" : "tutor-account");
}

// Use a separate principal even when the student also owns private Study Chat.
export function tutorOwner({ course, user, guest }: Omit<TutorScope, "title">) {
  return "tutor:" + course + (guest ? ":guest:" : ":account:") + user;
}

export async function importTutorThreads(guestId: string, account: string) {
  const database = db();
  const transfers = courses.map(({ id: course }) => ({
    from: tutorOwner({ course, user: guestId, guest: true }),
    to: tutorOwner({ course, user: account, guest: false }),
  }));
  const owners = transfers.map(({ from }) => from);
  const slots = owners.map(() => "?").join(",");
  const existing = await database.prepare(`SELECT 1 AS found FROM chat_threads WHERE owner_id IN (${slots})
    UNION ALL SELECT 1 FROM chat_skills WHERE owner_id IN (${slots}) LIMIT 1`)
    .bind(...owners, ...owners).first();
  if (!existing) return { threads: 0, skills: 0, imported: 0 };
  const activeRunStaleMs = 125000;
  const activeRunError = () =>
    new FinalsError("Finish the guest response before syncing Tutor chats.", 409, {
      "Retry-After": "3",
    });
  const findActiveGuestRun = () =>
    database
      .prepare(
        `SELECT id FROM chat_threads
    WHERE owner_id IN (${slots}) AND active_run_id IS NOT NULL AND updated_at>? LIMIT 1`,
      )
      .bind(...owners, Date.now() - activeRunStaleMs)
      .first();
  if (await findActiveGuestRun()) {
    throw activeRunError();
  }

  const policy = quotaPolicyForTier("tutor-account")!;
  const accountLike = tutorAccountOwnerLike(account);
  const cutoff = Date.now() - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const activeRunCutoff = Date.now() - activeRunStaleMs;
  const active = activeGuestAttachmentSql("a");
  // The union of {account} and {guest} rows is invariant across every UPDATE
  // in the serialized batch, so every statement sees the same post-import totals.
  const accountThreadPredicate = `(t.owner_id LIKE ? ESCAPE '\\' OR t.owner_id IN (${slots}))`;
  const globalThreadPredicate = `(t.owner_id LIKE ? OR t.owner_id IN (${slots}))`;
  const accountAttachmentPredicate = `(a.user_id LIKE ? ESCAPE '\\' OR a.user_id IN (${slots}))`;
  const globalAttachmentPredicate = `(a.user_id LIKE ? OR a.user_id IN (${slots}))`;
  const quotaClauses: string[] = [];
  const quotaArgs: unknown[] = [];

  quotaClauses.push(
    `NOT EXISTS (SELECT 1 FROM chat_threads t WHERE t.owner_id IN (${slots}) AND t.active_run_id IS NOT NULL AND t.updated_at > ?)`,
  );
  quotaArgs.push(...owners, activeRunCutoff);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_threads WHERE owner_id LIKE ? ESCAPE '\\' OR owner_id IN (${slots})) <= ?`);
  quotaArgs.push(accountLike, ...owners, policy.maxThreads);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_threads WHERE owner_id LIKE ? OR owner_id IN (${slots})) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, policy.maxGlobalThreads);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_skills WHERE owner_id LIKE ? ESCAPE '\\' OR owner_id IN (${slots})) <= ?`);
  quotaArgs.push(accountLike, ...owners, policy.maxSkills);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_skills WHERE owner_id LIKE ? OR owner_id IN (${slots})) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, policy.maxGlobalSkills);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachments a WHERE ${accountAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(accountLike, ...owners, cutoff, cutoff, cutoff, policy.maxFiles);
  quotaClauses.push(`(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${accountAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(accountLike, ...owners, cutoff, cutoff, cutoff, policy.maxOwnerBytes);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachments a WHERE ${globalAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, cutoff, cutoff, cutoff, policy.maxGlobalFiles!);
  quotaClauses.push(`(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${globalAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, cutoff, cutoff, cutoff, policy.maxGlobalBytes);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${accountThreadPredicate}) <= ?`);
  quotaArgs.push(accountLike, ...owners, policy.maxMessages);
  quotaClauses.push(`(${transcriptCharsSql(accountThreadPredicate, [accountLike, ...owners], undefined, quotaArgs)}) <= ?`);
  quotaArgs.push(policy.maxTranscriptChars);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${globalThreadPredicate}) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, policy.maxGlobalMessages);
  quotaClauses.push(`(${transcriptCharsSql(globalThreadPredicate, [TUTOR_ACCOUNT_OWNER_LIKE, ...owners], undefined, quotaArgs)}) <= ?`);
  quotaArgs.push(policy.maxGlobalTranscriptChars);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${accountAttachmentPredicate}) <= ?`);
  quotaArgs.push(accountLike, ...owners, policy.maxChunks);
  quotaClauses.push(`(SELECT COALESCE(SUM(length(c.content)),0) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${accountAttachmentPredicate}) <= ?`);
  quotaArgs.push(accountLike, ...owners, policy.maxChunkChars);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${globalAttachmentPredicate}) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, policy.maxGlobalChunks);
  quotaClauses.push(`(SELECT COALESCE(SUM(length(c.content)),0) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${globalAttachmentPredicate}) <= ?`);
  quotaArgs.push(TUTOR_ACCOUNT_OWNER_LIKE, ...owners, policy.maxGlobalChunkChars);

  const quotaWhere = quotaClauses.join(" AND ");

  // One atomic transfer, keeping thread IDs, quiz results and files together.
  // Rename conflicting skills without changing the IDs referenced by threads.
  // Acquire both guest-chat and tutor-account locks (sorted by study_batch) so
  // concurrent guest writes cannot mutate the union mid-batch under READ COMMITTED.
  const locks = [
    guestQuotaLock("quota:guest-chat"),
    guestQuotaLock("quota:tutor-account"),
  ];
  const lockCount = locks.length;
  const statements = [
    ...locks,
    ...transfers.map(({ from, to }) => database.prepare(`
      UPDATE chat_skills SET owner_id=?, slug=CASE WHEN slug IN
        (SELECT slug FROM chat_skills WHERE owner_id=?) THEN 'g-' || id ELSE slug END
      WHERE owner_id=? AND ${quotaWhere}`).bind(to, to, from, ...quotaArgs)),
  ];
  const mapping = transfers.map(() => "WHEN ? THEN ?").join(" ");
  for (const table of ["chat_threads", "chat_runs", "chat_quizzes", "chat_quiz_attempts", "chat_checkpoints", "chat_attachments"]) {
    const column = table === "chat_attachments" ? "user_id" : "owner_id";
    statements.push(database.prepare(`UPDATE ${table} SET ${column}=CASE ${column} ${mapping} END
      WHERE ${column} IN (${slots}) AND ${quotaWhere}`).bind(...transfers.flatMap(({ from, to }) => [from, to]), ...owners, ...quotaArgs));
  }
  const results = await database.batch(statements);
  const skills = results.slice(lockCount, lockCount + transfers.length).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const threads = results[lockCount + transfers.length]?.meta?.changes ?? 0;
  const other = results.slice(lockCount + transfers.length + 1).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const imported = threads + skills + other;
  if (imported === 0) {
    if (await findActiveGuestRun()) {
      throw activeRunError();
    }
    const remaining = await database.prepare(`SELECT 1 AS found FROM chat_threads WHERE owner_id IN (${slots})
      UNION ALL SELECT 1 FROM chat_skills WHERE owner_id IN (${slots}) LIMIT 1`)
      .bind(...owners, ...owners).first();
    if (remaining) {
      throw new FinalsError(
        "Tutor Chat account limit reached. Delete old threads, skills, or files before importing guest chats.",
        409,
      );
    }
  }
  return { threads, skills, imported };
}
