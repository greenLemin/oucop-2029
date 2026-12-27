import { database } from "@/db";
import { courses } from "@/lib/finals/catalog";
import { db, FinalsError } from "@/lib/finals/db";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  TUTOR_ACCOUNT_OWNER_LIKE,
  quotaPolicyForTier,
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

type ImportTutorThreadsRpcResult = {
  status?: "empty" | "busy" | "quota_exceeded" | "imported";
  threads?: number;
  skills?: number;
  imported?: number;
};

export async function importTutorThreads(guestId: string, account: string) {
  const studyDb = db();
  const transfers = courses.map(({ id: course }) => ({
    from: tutorOwner({ course, user: guestId, guest: true }),
    to: tutorOwner({ course, user: account, guest: false }),
  }));
  const owners = transfers.map(({ from }) => from);
  const targets = transfers.map(({ to }) => to);
  const slots = owners.map(() => "?").join(",");
  const existing = await studyDb.prepare(`SELECT 1 AS found FROM chat_threads WHERE owner_id IN (${slots})
    UNION ALL SELECT 1 FROM chat_skills WHERE owner_id IN (${slots}) LIMIT 1`)
    .bind(...owners, ...owners).first();
  if (!existing) return { threads: 0, skills: 0, imported: 0 };

  const policy = quotaPolicyForTier("tutor-account")!;
  const now = Date.now();
  const { data, error } = await database().rpc("import_tutor_threads", {
    p_from_owners: owners,
    p_to_owners: targets,
    p_account_like: tutorAccountOwnerLike(account),
    p_global_like: TUTOR_ACCOUNT_OWNER_LIKE,
    p_active_run_cutoff: now - 125000,
    p_upload_cutoff: now - GUEST_UPLOAD_RESERVATION_TTL_MS,
    p_limits: {
      max_threads: policy.maxThreads,
      max_global_threads: policy.maxGlobalThreads,
      max_skills: policy.maxSkills,
      max_global_skills: policy.maxGlobalSkills,
      max_files: policy.maxFiles,
      max_owner_bytes: policy.maxOwnerBytes,
      max_global_files: policy.maxGlobalFiles!,
      max_global_bytes: policy.maxGlobalBytes,
      max_messages: policy.maxMessages,
      max_transcript_chars: policy.maxTranscriptChars,
      max_global_messages: policy.maxGlobalMessages,
      max_global_transcript_chars: policy.maxGlobalTranscriptChars,
      max_chunks: policy.maxChunks,
      max_chunk_chars: policy.maxChunkChars,
      max_global_chunks: policy.maxGlobalChunks,
      max_global_chunk_chars: policy.maxGlobalChunkChars,
    },
  });
  if (error) {
    console.error("import_tutor_threads", error.code);
    throw Error(error.message);
  }
  const outcome = data as ImportTutorThreadsRpcResult | null;
  if (outcome?.status === "busy") {
    throw new FinalsError("Finish the guest response before syncing Tutor chats.", 409, {
      "Retry-After": "3",
    });
  }
  if (outcome?.status === "quota_exceeded") {
    throw new FinalsError(
      "Tutor Chat account limit reached. Delete old threads, skills, or files before importing guest chats.",
      409,
    );
  }
  return {
    threads: Number(outcome?.threads ?? 0),
    skills: Number(outcome?.skills ?? 0),
    imported: Number(outcome?.imported ?? 0),
  };
}
