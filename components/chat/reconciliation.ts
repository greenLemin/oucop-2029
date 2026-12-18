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
  const seconds = thinkingSeconds ?? existing?.thinkingSeconds;
  if (seconds) merged.thinkingSeconds = seconds;
  return existing
    ? messages.map((message) =>
        message.id === finalized.id ? merged : message,
      )
    : [...messages, merged];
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
    ...(title ? { title } : {}),
  };
}
