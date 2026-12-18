export type SyncErrorKind = "transient" | "permanent";

export class GuestSyncError extends Error {
  readonly kind: SyncErrorKind;
  readonly status?: number;

  constructor(kind: SyncErrorKind, message: string, status?: number) {
    super(message);
    this.name = "GuestSyncError";
    this.kind = kind;
    this.status = status;
  }
}

export function classifyHttpStatus(status: number): SyncErrorKind {
  if (status === 401 || status === 403 || status === 408 || status === 429 || status >= 500) {
    return "transient";
  }
  if (status >= 400 && status < 500) {
    return "permanent";
  }
  return "transient";
}

export function classifySyncError(cause: unknown): SyncErrorKind {
  if (cause instanceof GuestSyncError) return cause.kind;
  if (cause && typeof cause === "object") {
    if ("kind" in cause && (cause.kind === "transient" || cause.kind === "permanent")) {
      return cause.kind;
    }
    if ("status" in cause && typeof cause.status === "number") {
      return classifyHttpStatus(cause.status);
    }
  }
  return "transient";
}

export function shouldPersistSyncBlock(kind: SyncErrorKind): boolean {
  return kind === "permanent";
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  if (parts.length === 2) return `${parts[0]} and ${parts[1]}`;
  return `${parts.slice(0, -1).join(", ")}, and ${parts[parts.length - 1]}`;
}

export function formatImportedSummary(counts: {
  attempts: number;
  aiDrafts: number;
  chats: number;
  aiArtifacts: number;
  tutorSynced: boolean;
}): string {
  const parts = [
    ...(counts.attempts ? [`${counts.attempts} practice ${counts.attempts === 1 ? "attempt" : "attempts"}`] : []),
    ...(counts.aiDrafts ? [`${counts.aiDrafts} AI exam ${counts.aiDrafts === 1 ? "draft" : "drafts"}`] : []),
    ...(counts.chats ? [`${counts.chats} Tutor ${counts.chats === 1 ? "conversation" : "conversations"}`] : []),
    ...(counts.tutorSynced ? ["your Tutor chats"] : []),
    ...(!counts.attempts && !counts.aiDrafts && counts.aiArtifacts
      ? [`${counts.aiArtifacts} AI ${counts.aiArtifacts === 1 ? "exam" : "exams"}`]
      : []),
  ];
  if (!parts.length) return "";
  return `Moved ${joinList(parts)} from this device to your account.`;
}

export function formatUnimportableWarning(unsupportedAttempts: number, expiredAIBuilds: number): string {
  const sentences: string[] = [];
  if (unsupportedAttempts > 0) {
    sentences.push(
      `${unsupportedAttempts} saved practice ${unsupportedAttempts === 1 ? "attempt" : "attempts"} on this device cannot be moved to your account.`,
    );
  }
  if (expiredAIBuilds > 0) {
    sentences.push(
      `${expiredAIBuilds} unfinished AI exam ${expiredAIBuilds === 1 ? "build" : "builds"} on this device expired before finishing and cannot be moved to your account.`,
    );
  }
  if (!sentences.length) return "";
  sentences.push("Export a backup to keep a copy, or remove device data to clear this notice.");
  return sentences.join(" ");
}
