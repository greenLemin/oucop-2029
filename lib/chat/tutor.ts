import { database } from "@/db";
import { courses } from "@/lib/finals/catalog";
import { FinalsError } from "@/lib/finals/db";
import {
  GUEST_UPLOAD_RESERVATION_TTL_MS,
  quotaAccountForTier,
  quotaPolicyForTier,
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

const TUTOR_IMPORT_BUSY_WINDOW_MS = 125_000;

export async function importTutorThreads(guestId: string, account: string) {
  const transfers = courses.map(({ id: course }) => ({
    from: tutorOwner({ course, user: guestId, guest: true }),
    to: tutorOwner({ course, user: account, guest: false }),
  }));
  const policy = quotaPolicyForTier("tutor-account")!;
  const accountScope = quotaAccountForTier("tutor-account", account);
  const { data, error } = await database().rpc("study_import_tutor_threads", {
    p_guest_owners: transfers.map(({ from }) => from),
    p_account_owners: transfers.map(({ to }) => to),
    p_account_scope: accountScope,
    p_now: Date.now(),
    p_busy_window_ms: TUTOR_IMPORT_BUSY_WINDOW_MS,
    p_upload_reservation_ttl_ms: GUEST_UPLOAD_RESERVATION_TTL_MS,
    p_limits: {
      max_threads: policy.maxThreads,
      max_global_threads: policy.maxGlobalThreads,
      max_skills: policy.maxSkills,
      max_global_skills: policy.maxGlobalSkills,
      max_files: policy.maxFiles,
      max_owner_bytes: policy.maxOwnerBytes,
      max_global_files: policy.maxGlobalFiles,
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
    const message = error.message ?? "";
    if (message.includes("TUTOR_IMPORT_BUSY")) {
      throw new FinalsError("Finish the guest response before syncing Tutor chats.", 409, {
        "Retry-After": "3",
      });
    }
    if (message.includes("TUTOR_IMPORT_QUOTA_EXCEEDED")) {
      throw new FinalsError(
        "Tutor Chat account limit reached. Delete old threads, skills, or files before importing guest chats.",
        409,
      );
    }
    console.error("study_import_tutor_threads", error.code);
    throw Error(message || "Tutor import failed.");
  }
  const result = data as { threads?: unknown; skills?: unknown; imported?: unknown } | null;
  const threads = typeof result?.threads === "number" && Number.isFinite(result.threads) ? result.threads : 0;
  const skills = typeof result?.skills === "number" && Number.isFinite(result.skills) ? result.skills : 0;
  const imported = typeof result?.imported === "number" && Number.isFinite(result.imported) ? result.imported : threads + skills;
  return { threads, skills, imported };
}
