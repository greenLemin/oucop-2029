import { courses } from "@/lib/finals/catalog";
import { db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  activeGuestAttachmentSql,
  guestQuotaLock,
  quotaAccountForTier,
  quotaBatchGate,
  quotaPolicyForTier,
  transcriptCharsSql,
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
  const accountScope = quotaAccountForTier("tutor-account", account);
  const cutoff = Date.now() - GUEST_UPLOAD_RESERVATION_TTL_MS;
  const activeRunCutoff = Date.now() - activeRunStaleMs;
  const active = activeGuestAttachmentSql("a");
  // The union of {account} and {guest} rows equals the exact post-import totals;
  // evaluate the full quota block once in the batch pre-check gate under the
  // quota:guest-chat and quota:tutor-account advisory locks before running any
  // transfer UPDATE.
  const accountThreadPredicate = `((t.quota_tier = ? AND t.quota_account = ?) OR (t.quota_tier = ? AND t.quota_account IN (${slots})))`;
  const accountThreadValues = ["tutor-account", accountScope, "guest", ...owners];
  const globalThreadPredicate = `(t.quota_tier = ? OR (t.quota_tier = ? AND t.quota_account IN (${slots})))`;
  const globalThreadValues = ["tutor-account", "guest", ...owners];
  const accountAttachmentPredicate = `((a.quota_tier = ? AND a.quota_account = ?) OR (a.quota_tier = ? AND a.quota_account IN (${slots})))`;
  const accountAttachmentValues = ["tutor-account", accountScope, "guest", ...owners];
  const globalAttachmentPredicate = `(a.quota_tier = ? OR (a.quota_tier = ? AND a.quota_account IN (${slots})))`;
  const globalAttachmentValues = ["tutor-account", "guest", ...owners];
  const quotaClauses: string[] = [];
  const quotaArgs: unknown[] = [];

  quotaClauses.push(
    `NOT EXISTS (SELECT 1 FROM chat_threads t WHERE t.owner_id IN (${slots}) AND t.active_run_id IS NOT NULL AND t.updated_at > ?)`,
  );
  quotaArgs.push(...owners, activeRunCutoff);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_threads t WHERE ${accountThreadPredicate}) <= ?`);
  quotaArgs.push(...accountThreadValues, policy.maxThreads);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_threads t WHERE ${globalThreadPredicate}) <= ?`);
  quotaArgs.push(...globalThreadValues, policy.maxGlobalThreads);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_skills t WHERE ${accountThreadPredicate}) <= ?`);
  quotaArgs.push(...accountThreadValues, policy.maxSkills);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_skills t WHERE ${globalThreadPredicate}) <= ?`);
  quotaArgs.push(...globalThreadValues, policy.maxGlobalSkills);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachments a WHERE ${accountAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(...accountAttachmentValues, cutoff, cutoff, cutoff, policy.maxFiles);
  quotaClauses.push(`(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${accountAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(...accountAttachmentValues, cutoff, cutoff, cutoff, policy.maxOwnerBytes);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachments a WHERE ${globalAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(...globalAttachmentValues, cutoff, cutoff, cutoff, policy.maxGlobalFiles!);
  quotaClauses.push(`(SELECT COALESCE(SUM(a.size),0) FROM chat_attachments a WHERE ${globalAttachmentPredicate} AND ${active}) <= ?`);
  quotaArgs.push(...globalAttachmentValues, cutoff, cutoff, cutoff, policy.maxGlobalBytes);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${accountThreadPredicate}) <= ?`);
  quotaArgs.push(...accountThreadValues, policy.maxMessages);
  quotaClauses.push(`(${transcriptCharsSql(accountThreadPredicate, accountThreadValues, undefined, quotaArgs)}) <= ?`);
  quotaArgs.push(policy.maxTranscriptChars);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_messages m JOIN chat_threads t ON t.id=m.thread_id WHERE ${globalThreadPredicate}) <= ?`);
  quotaArgs.push(...globalThreadValues, policy.maxGlobalMessages);
  quotaClauses.push(`(${transcriptCharsSql(globalThreadPredicate, globalThreadValues, undefined, quotaArgs)}) <= ?`);
  quotaArgs.push(policy.maxGlobalTranscriptChars);

  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${accountAttachmentPredicate}) <= ?`);
  quotaArgs.push(...accountAttachmentValues, policy.maxChunks);
  quotaClauses.push(`(SELECT COALESCE(SUM(length(c.content)),0) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${accountAttachmentPredicate}) <= ?`);
  quotaArgs.push(...accountAttachmentValues, policy.maxChunkChars);
  quotaClauses.push(`(SELECT COUNT(*) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${globalAttachmentPredicate}) <= ?`);
  quotaArgs.push(...globalAttachmentValues, policy.maxGlobalChunks);
  quotaClauses.push(`(SELECT COALESCE(SUM(length(c.content)),0) FROM chat_attachment_chunks c JOIN chat_attachments a ON a.id=c.attachment_id WHERE ${globalAttachmentPredicate}) <= ?`);
  quotaArgs.push(...globalAttachmentValues, policy.maxGlobalChunkChars);

  const quotaWhere = quotaClauses.join(" AND ");

  // One atomic transfer, keeping thread IDs, quiz results and files together.
  // Rename conflicting skills without changing the IDs referenced by threads.
  // Acquire both guest-chat and tutor-account locks (sorted by study_batch) so
  // concurrent guest writes cannot mutate the union mid-batch under READ COMMITTED.
  const locks = [
    guestQuotaLock("quota:guest-chat"),
    guestQuotaLock("quota:tutor-account"),
  ];
  const statements = [
    ...locks,
    quotaBatchGate(
      database.prepare(`SELECT 1 AS ok WHERE ${quotaWhere}`).bind(...quotaArgs),
    ),
    ...transfers.map(({ from, to }) => database.prepare(`
      UPDATE chat_skills SET owner_id=?, slug=CASE WHEN slug IN
        (SELECT slug FROM chat_skills WHERE owner_id=?) THEN 'g-' || id ELSE slug END
      WHERE owner_id=?`).bind(to, to, from)),
  ];
  const skillsStart = locks.length + 1;
  const threadsIdx = skillsStart + transfers.length;
  const mapping = transfers.map(() => "WHEN ? THEN ?").join(" ");
  for (const table of ["chat_threads", "chat_runs", "chat_quizzes", "chat_quiz_attempts", "chat_checkpoints", "chat_attachments"]) {
    const column = table === "chat_attachments" ? "user_id" : "owner_id";
    statements.push(database.prepare(`UPDATE ${table} SET ${column}=CASE ${column} ${mapping} END
      WHERE ${column} IN (${slots})`).bind(...transfers.flatMap(({ from, to }) => [from, to]), ...owners));
  }
  const results = await database.batch(statements);
  const skills = results.slice(skillsStart, threadsIdx).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const threads = results[threadsIdx]?.meta?.changes ?? 0;
  const other = results.slice(threadsIdx + 1).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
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
