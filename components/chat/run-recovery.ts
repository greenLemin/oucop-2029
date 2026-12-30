import type { Message, Thread } from "./types";
import { isAbortError, isAuthExpiredError } from "./chat-errors";

/** Matches server `leaseMs` in lib/chat/store.ts (125 seconds). */
export const RUN_LEASE_MS = 125_000;

/** Extra retention grace before pruning stale sessionStorage replay metadata. */
export const ACTIVE_RUN_STORAGE_TTL_MS = RUN_LEASE_MS + 30_000;

export const ACTIVE_RUN_STORAGE_PREFIX = "p2.chat.active-run.v1:";

export const RECOVERY_POLL_BACKOFF_MS = [
  1_500,
  2_500,
  4_000,
  6_000,
  8_000,
] as const;

export type StoredActiveRun = {
  threadId: string;
  runId: string;
  assistantId?: string;
  payload: Record<string, unknown>;
  savedAt: number;
};

type StorageLike = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

export function buildRunAccountScope({
  accountId,
  expectsSignedIn,
}: {
  accountId?: string;
  expectsSignedIn: boolean;
}): string {
  const trimmed = accountId?.trim();
  if (trimmed) return `user:${trimmed}`;
  return expectsSignedIn ? "user:session" : "guest";
}

export function buildRunOwnerScope({
  accountId,
  expectsSignedIn,
  tutorId,
}: {
  accountId?: string;
  expectsSignedIn: boolean;
  tutorId?: string;
}): string {
  const accountScope = buildRunAccountScope({ accountId, expectsSignedIn });
  const deskScope = tutorId ? `tutor:${tutorId}` : "chat";
  return `${accountScope}:${deskScope}`;
}

export function activeRunStorageKey(ownerScope: string, threadId: string): string {
  return `${ACTIVE_RUN_STORAGE_PREFIX}${ownerScope}:${threadId}`;
}

export function saveActiveRun(
  storage: Pick<Storage, "setItem"> | null | undefined,
  ownerScope: string,
  entry: StoredActiveRun,
): void {
  if (!storage) return;
  try {
    storage.setItem(
      activeRunStorageKey(ownerScope, entry.threadId),
      JSON.stringify(entry),
    );
  } catch {
    /* ignore storage quota or private-mode errors */
  }
}

export function loadActiveRun(
  storage: Pick<Storage, "getItem" | "removeItem"> | null | undefined,
  ownerScope: string,
  threadId: string,
  now = Date.now(),
): StoredActiveRun | null {
  if (!storage) return null;
  const key = activeRunStorageKey(ownerScope, threadId);
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredActiveRun> | null;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.threadId !== threadId ||
      typeof parsed.runId !== "string" ||
      !parsed.runId.trim() ||
      !parsed.payload ||
      typeof parsed.payload !== "object" ||
      typeof parsed.savedAt !== "number"
    ) {
      storage.removeItem(key);
      return null;
    }
    if (now - parsed.savedAt > ACTIVE_RUN_STORAGE_TTL_MS) {
      storage.removeItem(key);
      return null;
    }
    return {
      threadId: parsed.threadId,
      runId: parsed.runId,
      ...(typeof parsed.assistantId === "string" && parsed.assistantId
        ? { assistantId: parsed.assistantId }
        : {}),
      payload: parsed.payload as Record<string, unknown>,
      savedAt: parsed.savedAt,
    };
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      /* ignore */
    }
    return null;
  }
}

export function clearActiveRun(
  storage: Pick<Storage, "removeItem"> | null | undefined,
  ownerScope: string,
  threadId: string,
): void {
  if (!storage) return;
  try {
    storage.removeItem(activeRunStorageKey(ownerScope, threadId));
  } catch {
    /* ignore */
  }
}

/** Clear all active run replay entries from tab sessionStorage (e.g. on sign-out). */
export function clearAllActiveRuns(
  storage: Pick<Storage, "key" | "length" | "removeItem"> | null | undefined,
): void {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key && key.startsWith(ACTIVE_RUN_STORAGE_PREFIX)) {
        keys.push(key);
      }
    }
    for (const key of keys) {
      storage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Remove any active run replay entries belonging to a different account/guest
 * identity so switching users never leaks another student's prompt or runId.
 */
export function purgeForeignActiveRuns(
  storage: StorageLike | null | undefined,
  accountScope: string,
): void {
  if (!storage) return;
  const allowedPrefix = `${ACTIVE_RUN_STORAGE_PREFIX}${accountScope}:`;
  try {
    const foreignKeys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (
        key &&
        key.startsWith(ACTIVE_RUN_STORAGE_PREFIX) &&
        !key.startsWith(allowedPrefix)
      ) {
        foreignKeys.push(key);
      }
    }
    for (const key of foreignKeys) {
      storage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

export function isTerminalMessageStatus(status?: string): boolean {
  return (
    status === "complete" ||
    status === "cancelled" ||
    status === "interrupted" ||
    status === "error"
  );
}

export function findPendingAssistant(messages: Message[]): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.status === "pending") return m;
  }
  return undefined;
}

export function hasLivePendingRun(
  thread: Pick<Thread, "activeRunId"> | null | undefined,
  messages: Pick<Message, "role" | "status">[],
): boolean {
  return (
    Boolean(thread?.activeRunId) ||
    messages.some((m) => m.role === "assistant" && m.status === "pending")
  );
}

/**
 * replayRun replays saved DB text starting from empty string. Never overwrite
 * newer/longer streamed text already visible in state, and never duplicate
 * already-streamed prefixes.
 */
export function mergeReplayDeltaText(
  existingText: string,
  replayAccumulatedText: string,
): string {
  if (!existingText) return replayAccumulatedText;
  if (replayAccumulatedText.length >= existingText.length) {
    return replayAccumulatedText;
  }
  return existingText;
}

/**
 * Merge thread-detail messages during recovery without overwriting newer
 * streamed text on a still-pending assistant row with shorter server text.
 * Once the server row reaches a terminal status, accept the server text.
 */
export function mergeRecoveredMessages(
  current: Message[],
  incoming: Message[],
): Message[] {
  const byId = new Map(current.map((m) => [m.id, m]));
  return incoming.map((serverMsg) => {
    const local = byId.get(serverMsg.id);
    if (!local) return serverMsg;
    if (serverMsg.role === "assistant" && serverMsg.status === "pending") {
      const keepLocalText = local.text.length > serverMsg.text.length;
      const keepLocalReasoning =
        (local.reasoning?.length ?? 0) > (serverMsg.reasoning?.length ?? 0);
      const keepLocalSummary =
        (local.reasoningSummary?.length ?? 0) >
        (serverMsg.reasoningSummary?.length ?? 0);
      return {
        ...serverMsg,
        text: keepLocalText ? local.text : serverMsg.text,
        reasoning: keepLocalReasoning ? local.reasoning : serverMsg.reasoning,
        reasoningSummary: keepLocalSummary
          ? local.reasoningSummary
          : serverMsg.reasoningSummary,
        citations: serverMsg.citations?.length
          ? serverMsg.citations
          : local.citations,
        ...(local.thinkingSeconds && !serverMsg.thinkingSeconds
          ? { thinkingSeconds: local.thinkingSeconds }
          : {}),
      };
    }
    return {
      ...serverMsg,
      citations: serverMsg.citations ?? local.citations,
      ...(local.thinkingSeconds && !serverMsg.thinkingSeconds
        ? { thinkingSeconds: local.thinkingSeconds }
        : {}),
    };
  });
}

/**
 * HTTP 409 (mismatch/conflict), 429 (quota), 404 (not found), and 5xx should
 * fall back cleanly to read-only GET /threads/:id polling.
 * HTTP 401 is session expiration and must NOT fall back to polling.
 */
export function shouldFallbackToPollingAfterReplayStatus(status: number): boolean {
  if (status === 401) return false;
  return status === 409 || status === 429 || status === 404 || status >= 500;
}

export function nextRecoveryPollDelayMs(
  attempt: number,
  elapsedMs: number,
  leaseMs = RUN_LEASE_MS,
): number | null {
  if (attempt < 0 || elapsedMs >= leaseMs) return null;
  const idx = Math.min(attempt, RECOVERY_POLL_BACKOFF_MS.length - 1);
  const base = RECOVERY_POLL_BACKOFF_MS[idx];
  return Math.min(base, Math.max(250, leaseMs - elapsedMs));
}

export function abortableSleep(
  ms: number,
  signal: AbortSignal,
  setTimer: typeof setTimeout = setTimeout,
  clearTimer: typeof clearTimeout = clearTimeout,
): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimer(timer);
      resolve(false);
    };
    const timer = setTimer(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type PollThreadDetail = {
  thread: Thread;
  messages: Message[];
};

export type BoundedPollResult<T extends PollThreadDetail> =
  | { status: "completed"; detail: T }
  | { status: "timed-out"; detail?: T }
  | { status: "auth-expired"; error: unknown }
  | { status: "aborted" };

/**
 * Bounded polling of GET /threads/:id up to `leaseMs` (125s) plus one final
 * reconciliation fetch so abandoned runs cannot poll forever.
 */
export async function runBoundedThreadPoll<T extends PollThreadDetail>({
  signal,
  fetchDetail,
  onUpdate,
  now = Date.now,
  leaseMs = RUN_LEASE_MS,
  sleep = (ms, sig) => abortableSleep(ms, sig),
}: {
  signal: AbortSignal;
  fetchDetail: (signal: AbortSignal) => Promise<T>;
  onUpdate?: (detail: T) => void;
  now?: () => number;
  leaseMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
}): Promise<BoundedPollResult<T>> {
  const startedAt = now();
  let attempt = 0;
  let lastDetail: T | undefined;

  while (!signal.aborted) {
    const elapsedMs = Math.max(0, now() - startedAt);
    const delay = nextRecoveryPollDelayMs(attempt, elapsedMs, leaseMs);
    if (delay === null) break;
    const woke = await sleep(delay, signal);
    if (!woke || signal.aborted) return { status: "aborted" };
    attempt += 1;
    try {
      const detail = await fetchDetail(signal);
      if (signal.aborted) return { status: "aborted" };
      lastDetail = detail;
      onUpdate?.(detail);
      if (!hasLivePendingRun(detail.thread, detail.messages)) {
        return { status: "completed", detail };
      }
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return { status: "aborted" };
      if (isAuthExpiredError(error)) {
        return { status: "auth-expired", error };
      }
      /* transient network/server error: keep polling within lease window */
    }
  }

  if (signal.aborted) return { status: "aborted" };

  // One final reconciliation fetch after the 125s lease window expires.
  try {
    const finalDetail = await fetchDetail(signal);
    if (signal.aborted) return { status: "aborted" };
    lastDetail = finalDetail;
    onUpdate?.(finalDetail);
    if (!hasLivePendingRun(finalDetail.thread, finalDetail.messages)) {
      return { status: "completed", detail: finalDetail };
    }
  } catch (error) {
    if (signal.aborted || isAbortError(error)) return { status: "aborted" };
    if (isAuthExpiredError(error)) {
      return { status: "auth-expired", error };
    }
  }

  return { status: "timed-out", detail: lastDetail };
}
