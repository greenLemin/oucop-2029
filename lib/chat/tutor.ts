import { courses } from "@/lib/finals/catalog";
import { db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_GLOBAL_USAGE_OWNER,
  clampNonNegativeExpr,
} from "./guest-limits";

export type TutorScope = {
  course: string;
  title: string;
  user: string;
  guest: boolean;
};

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
  const busy = await database.prepare(`SELECT id FROM chat_threads
    WHERE owner_id IN (${slots}) AND active_run_id IS NOT NULL AND updated_at>? LIMIT 1`)
    .bind(...owners, Date.now() - 125000).first();
  if (busy) throw new FinalsError("Finish the guest response before syncing Tutor chats.", 409);

  // One atomic transfer, keeping thread IDs, quiz results and files together.
  // Rename conflicting skills without changing the IDs referenced by threads.
  const now = Date.now();
  const sumCol = (col: string) =>
    `(SELECT COALESCE(SUM(${col}),0) FROM chat_guest_usage WHERE owner_id IN (${slots}))`;
  const statements = transfers.map(({ from, to }) => database.prepare(`
    UPDATE chat_skills SET owner_id=?, slug=CASE WHEN slug IN
      (SELECT slug FROM chat_skills WHERE owner_id=?) THEN 'g-' || id ELSE slug END
    WHERE owner_id=?`).bind(to, to, from));
  const mapping = transfers.map(() => "WHEN ? THEN ?").join(" ");
  for (const table of ["chat_threads", "chat_runs", "chat_quizzes", "chat_quiz_attempts", "chat_checkpoints", "chat_attachments"]) {
    const column = table === "chat_attachments" ? "user_id" : "owner_id";
    statements.push(database.prepare(`UPDATE ${table} SET ${column}=CASE ${column} ${mapping} END
      WHERE ${column} IN (${slots})`).bind(...transfers.flatMap(({ from, to }) => [from, to]), ...owners));
  }
  const usageCols = [
    "threads",
    "skills",
    "messages",
    "transcript_chars",
    "attachment_files",
    "attachment_bytes",
    "attachment_chunks",
    "attachment_chunk_chars",
  ];
  const usageSetSql = usageCols
    .map((col) => `${col}=${clampNonNegativeExpr(col, `-${sumCol(col)}`)}`)
    .join(",");
  statements.push(
    database
      .prepare(
        `UPDATE chat_guest_usage SET ${usageSetSql},updated_at=? WHERE owner_id=?`,
      )
      .bind(
        ...usageCols.flatMap(() => [...owners, ...owners]),
        now,
        GUEST_GLOBAL_USAGE_OWNER,
      ),
    database
      .prepare(`DELETE FROM chat_guest_usage WHERE owner_id IN (${slots})`)
      .bind(...owners),
  );
  const results = await database.batch(statements);
  const skills = results.slice(0, transfers.length).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  const threads = results[transfers.length]?.meta?.changes ?? 0;
  const other = results.slice(transfers.length + 1, transfers.length + 6).reduce((sum, result) => sum + (result.meta?.changes ?? 0), 0);
  return { threads, skills, imported: threads + skills + other };
}
