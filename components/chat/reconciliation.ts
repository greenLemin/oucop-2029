import type { AttachmentItem, BranchRef, Message, Thread } from "./types";

/** Mirrors server auto-title calculation in beginRun for a direct send. */
export function directSendTitle(prompt: string, quiz: boolean): string {
  const trimmed = prompt.trim();
  const text = trimmed || (quiz ? "Quiz me on the current topic." : "");
  return text.slice(0, 75) || "Attachment chat";
}

/** Server status events that mean the thread's checkpoint/path state changed. */
export function isCompactionStatus(text: string) {
  return text === "Older turns compacted" || text === "Compacting older turns";
}

/**
 * Direct sends can reconcile locally unless they edit a branch or compact older
 * turns, which creates server checkpoints and may change the loaded path.
 */
export function shouldReconcileDirectLocally({
  direct,
  editing,
  compacted,
}: {
  direct: boolean;
  editing: boolean;
  compacted: boolean;
}) {
  return direct && !editing && !compacted;
}

/** Open the thread detail after non-direct flows or when the done event was lost. */
export function shouldReconcileWithOpen(
  direct: boolean,
  receivedDone: boolean,
  activeAssistantId = "",
) {
  return !direct || !receivedDone || !activeAssistantId;
}

/** Merge a server-finalized message into streamed state without duplicating it. */
export function mergeFinalizedMessage(
  messages: Message[],
  finalized: Message,
  thinkingSeconds?: number,
): Message[] {
  const existing = messages.find((message) => message.id === finalized.id);
  const merged: Message = {
    ...existing,
    ...finalized,
    citations: finalized.citations ?? existing?.citations,
  };
  // The done event is emitted before background quiz eligibility is known, so
  // its preliminary false must not erase eligibility already confirmed live.
  if (
    finalized.quizEligible === false &&
    !finalized.quiz &&
    existing?.quizEligible === true
  ) {
    merged.quizEligible = true;
  }
  const seconds = thinkingSeconds ?? existing?.thinkingSeconds;
  if (seconds) merged.thinkingSeconds = seconds;
  return existing
    ? messages.map((message) =>
        message.id === finalized.id ? merged : message,
      )
    : [...messages, merged];
}

/** Background eligibility is only pending for normal long-form answers. */
export function shouldPollQuizEligibility(
  message: Pick<Message, "role" | "status" | "quiz" | "quizEligible" | "text">,
) {
  return (
    message.role === "assistant" &&
    message.status === "complete" &&
    !message.quiz &&
    message.quizEligible !== true &&
    message.text.trim().length >= 90
  );
}

export const QUIZ_ELIGIBILITY_POLL_DELAYS_MS = [350, 900, 1800, 3000, 4500] as const;

/** Apply a confirmed server-side quiz eligibility result to live messages. */
export function applyQuizEligibility(
  messages: Message[],
  messageId: string,
  quizEligible: boolean,
): Message[] {
  let changed = false;
  const next = messages.map((message) => {
    if (message.id !== messageId || message.quizEligible === quizEligible) {
      return message;
    }
    changed = true;
    return { ...message, quizEligible };
  });
  return changed ? next : messages;
}

/** Upsert direct-send branch records, newest first, matching server ordering. */
export function upsertBranches(
  branches: BranchRef[],
  entries: BranchRef[],
): BranchRef[] {
  const ids = new Set(entries.map((entry) => entry.id));
  return [...entries, ...branches.filter((branch) => !ids.has(branch.id))];
}

/** Refresh persisted attachment metadata while keeping optimistic local items. */
export function mergeAttachments(
  server: AttachmentItem[],
  local: AttachmentItem[],
): AttachmentItem[] {
  const localById = new Map(local.map((item) => [item.id, item]));
  const serverIds = new Set(server.map((item) => item.id));
  return [
    ...server.map((item) => ({ ...localById.get(item.id), ...item })),
    ...local.filter((item) => !serverIds.has(item.id)),
  ];
}

export function patchThreadAfterDirect(
  thread: Thread,
  assistantId: string,
  title?: string,
): Thread {
  return {
    ...thread,
    headId: assistantId,
    ...(thread.activeRunId !== undefined ? { activeRunId: null } : {}),
    ...(title ? { title } : {}),
  };
}

/** Insert or update a thread in sidebar order (pinned first, newest first) without duplicates. */
export function upsertThread(threads: Thread[], thread: Thread): Thread[] {
  const existing = threads.find((item) => item.id === thread.id);
  const merged: Thread = existing ? { ...existing, ...thread } : thread;
  const rest = threads.filter((item) => item.id !== thread.id);
  if (merged.pinned) return [merged, ...rest];
  const firstUnpinned = rest.findIndex((item) => !item.pinned);
  if (firstUnpinned === -1) return [...rest, merged];
  return [
    ...rest.slice(0, firstUnpinned),
    merged,
    ...rest.slice(firstUnpinned),
  ];
}
