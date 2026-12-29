import { sameAnswer } from "@/lib/finals/answers";
import type { Answer, Attempt, SaveAttemptAck, SaveAttemptResponse } from "@/lib/finals/types";

export type QueuedSaveInput = {
  qid?: string;
  answer?: Answer;
  flagged?: boolean;
  cursor?: number;
  check?: boolean;
  finalSync?: boolean;
};

type QuestionMutation = {
  answer?: Answer;
  flagged?: boolean;
  check?: boolean;
  finalSync?: boolean;
};

type InFlightBatch = {
  qid?: string;
  mutation?: QuestionMutation;
  cursor?: number;
  sentRevision: number;
};

export const DEFAULT_SAVE_TIMEOUT_MS = 15_000;
export const DEFAULT_FINAL_SYNC_TIMEOUT_MS = 10_000;

export type ExamQueuePauseReason = "transient" | "conflict" | "expired" | "error" | null;

export type ExamQueueSnapshot = {
  optimisticAnswers: Record<string, Answer>;
  optimisticFlags: Record<string, boolean>;
  saving: boolean;
  hasPending: boolean;
  paused: boolean;
  pauseReason: ExamQueuePauseReason;
  checkingQid: string | null;
  saveStatus: "" | "Saving…" | "Saved" | "Not saved";
  error: string;
};

export function shouldAutoRetryTransientSave(
  snapshot: Pick<ExamQueueSnapshot, "paused" | "pauseReason" | "hasPending">,
  online: boolean,
): boolean {
  return online && snapshot.paused && snapshot.pauseReason === "transient" && snapshot.hasPending;
}

export function isSaveAttemptAck(response: SaveAttemptResponse): response is SaveAttemptAck {
  return response.kind === "ack";
}

export function applySaveResponse(current: Attempt, response: SaveAttemptResponse): Attempt {
  if (!isSaveAttemptAck(response)) return response;
  let answers = current.answers;
  if (response.qid && response.answer !== undefined) {
    if (response.answer === null) {
      if (Object.hasOwn(current.answers, response.qid)) {
        answers = { ...current.answers };
        delete answers[response.qid];
      }
    } else {
      answers = { ...current.answers, [response.qid]: response.answer };
    }
  }
  const feedback =
    response.qid && response.feedback
      ? { ...current.feedback, [response.qid]: response.feedback }
      : current.feedback;
  return {
    ...current,
    revision: response.revision,
    updatedAt: response.updatedAt,
    serverTime: response.serverTime,
    deadline: response.deadline,
    submittedAt: response.submittedAt,
    cursor: response.cursor,
    answered: response.answered,
    flags: response.flags,
    answers,
    feedback,
  };
}

export type ExamQueueOptions = {
  attemptId: string;
  mutate: (body: Record<string, unknown>, signal?: AbortSignal) => Promise<SaveAttemptResponse>;
  onAttempt: (next: Attempt) => void;
  onStateChange: (snapshot: ExamQueueSnapshot) => void;
  formatError: (cause: unknown) => string;
  saveTimeoutMs?: number;
  finalSyncTimeoutMs?: number;
};

function mergeQuestionMutation(existing: QuestionMutation | undefined, incoming: QuestionMutation): QuestionMutation {
  const next: QuestionMutation = {
    ...existing,
    ...(incoming.answer !== undefined ? { answer: incoming.answer } : {}),
    ...(incoming.flagged !== undefined ? { flagged: incoming.flagged } : {}),
    ...(incoming.check ? { check: true } : {}),
    ...(incoming.finalSync ? { finalSync: true } : {}),
  };
  if (incoming.answer !== undefined && !incoming.finalSync) {
    delete next.finalSync;
  }
  return next;
}

function isWrittenFinalSync(mutation: QuestionMutation): boolean {
  return Boolean(mutation.finalSync && typeof mutation.answer === "object");
}

export async function ensureExamQueueDrained(
  queue: Pick<ExamSaveQueue, "drain" | "getSnapshot"> | null,
): Promise<void> {
  const drained = queue ? await queue.drain() : true;
  if (drained) return;
  const reason = queue?.getSnapshot().error;
  throw new Error(reason || "Your pending answers could not be saved. Check your connection and try again.");
}

export class ExamSaveQueue {
  private readonly attemptId: string;
  private readonly mutate: ExamQueueOptions["mutate"];
  private readonly onAttempt: ExamQueueOptions["onAttempt"];
  private readonly onStateChange: ExamQueueOptions["onStateChange"];
  private readonly formatError: ExamQueueOptions["formatError"];
  private readonly saveTimeoutMs: number;
  private readonly finalSyncTimeoutMs: number;

  private latestAttempt: Attempt | undefined;
  private pendingQuestions = new Map<string, QuestionMutation>();
  private pendingCursor: number | undefined;
  private inFlight: InFlightBatch | null = null;
  private flushPromise: Promise<void> | null = null;
  private epoch = 0;
  private paused = false;
  private pauseReason: ExamQueuePauseReason = null;
  private disposed = false;

  private optimisticAnswers: Record<string, Answer> = {};
  private optimisticFlags: Record<string, boolean> = {};
  private saveStatus: ExamQueueSnapshot["saveStatus"] = "";
  private error = "";

  constructor(options: ExamQueueOptions) {
    this.attemptId = options.attemptId;
    this.mutate = options.mutate;
    this.onAttempt = options.onAttempt;
    this.onStateChange = options.onStateChange;
    this.formatError = options.formatError;
    this.saveTimeoutMs = options.saveTimeoutMs ?? DEFAULT_SAVE_TIMEOUT_MS;
    this.finalSyncTimeoutMs = options.finalSyncTimeoutMs ?? DEFAULT_FINAL_SYNC_TIMEOUT_MS;
  }

  syncAttempt(attempt: Attempt, options?: { reset?: boolean }) {
    this.latestAttempt = attempt;
    if (options?.reset || attempt.submittedAt !== null) {
      this.epoch += 1;
      this.pendingQuestions.clear();
      this.pendingCursor = undefined;
      this.inFlight = null;
      this.flushPromise = null;
      this.optimisticAnswers = {};
      this.optimisticFlags = {};
      this.paused = false;
      this.pauseReason = null;
      this.error = "";
      this.saveStatus = "";
      this.emit();
    }
  }

  dispose() {
    this.disposed = true;
  }

  getAttempt(): Attempt | undefined {
    return this.latestAttempt;
  }

  getSnapshot(): ExamQueueSnapshot {
    const hasPending = this.pendingQuestions.size > 0 || this.pendingCursor !== undefined || this.inFlight !== null;
    const checkingQid =
      this.inFlight?.mutation?.check && this.inFlight.qid
        ? this.inFlight.qid
        : Array.from(this.pendingQuestions.entries()).find(([, m]) => m.check)?.[0] ?? null;
    return {
      optimisticAnswers: { ...this.optimisticAnswers },
      optimisticFlags: { ...this.optimisticFlags },
      saving: this.inFlight !== null,
      hasPending,
      paused: this.paused,
      pauseReason: this.pauseReason,
      checkingQid,
      saveStatus: this.saveStatus,
      error: this.error,
    };
  }

  enqueue(input: QueuedSaveInput) {
    if (this.disposed || !this.latestAttempt || this.latestAttempt.submittedAt !== null) return;

    if (input.qid) {
      const existing = this.pendingQuestions.get(input.qid);
      const next = mergeQuestionMutation(existing, {
        answer: input.answer,
        flagged: input.flagged,
        check: input.check,
        finalSync: input.finalSync,
      });
      this.pendingQuestions.set(input.qid, next);
      if (input.answer !== undefined) {
        this.optimisticAnswers = { ...this.optimisticAnswers, [input.qid]: input.answer };
      }
      if (input.flagged !== undefined) {
        this.optimisticFlags = { ...this.optimisticFlags, [input.qid]: input.flagged };
      }
    }

    if (typeof input.cursor === "number") {
      this.pendingCursor = input.cursor;
    }

    if (this.pauseReason === "conflict") {
      this.emit();
      return;
    }

    this.paused = false;
    this.pauseReason = null;
    this.error = "";
    this.saveStatus = "Saving…";
    this.emit();
    this.scheduleFlush();
  }

  clearError() {
    if (!this.error) return;
    this.error = "";
    this.emit();
  }

  discardPending() {
    if (this.disposed) return;
    this.pendingQuestions.clear();
    this.pendingCursor = undefined;
    this.optimisticAnswers = {};
    this.optimisticFlags = {};
    this.paused = false;
    this.pauseReason = null;
    this.error = "";
    this.saveStatus = this.inFlight ? "Saving…" : "";
    this.emit();
  }

  async retry(): Promise<boolean> {
    if (this.disposed || !this.latestAttempt) return true;
    if (this.latestAttempt.submittedAt !== null) return !this.error;
    this.paused = false;
    this.pauseReason = null;
    this.error = "";
    if (this.pendingQuestions.size > 0 || this.pendingCursor !== undefined || this.inFlight !== null) {
      this.saveStatus = "Saving…";
      this.emit();
    }
    return this.drain();
  }

  async drain(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.pauseReason === "conflict") return false;
    this.paused = false;
    this.pauseReason = null;
    this.scheduleFlush();
    if (this.flushPromise) {
      await this.flushPromise;
    }
    return !this.error && !this.paused && this.inFlight === null &&
      this.pendingQuestions.size === 0 && this.pendingCursor === undefined;
  }

  private emit() {
    if (this.disposed) return;
    this.onStateChange(this.getSnapshot());
  }

  private scheduleFlush() {
    if (this.flushPromise || this.paused || this.disposed) return;
    if (this.pendingQuestions.size === 0 && this.pendingCursor === undefined) return;
    const epoch = this.epoch;
    const token: { promise: Promise<void> | null } = { promise: null };
    const flush = this.flushLoop(epoch).finally(() => {
      if (this.flushPromise !== token.promise) return;
      this.flushPromise = null;
      if (!this.disposed && !this.paused && this.epoch === epoch &&
        (this.pendingQuestions.size > 0 || this.pendingCursor !== undefined)) {
        this.scheduleFlush();
      }
    });
    token.promise = flush;
    this.flushPromise = flush;
  }

  private popNextBatch(revision: number): InFlightBatch | null {
    const firstEntry = this.pendingQuestions.entries().next();
    if (!firstEntry.done) {
      const [qid, mutation] = firstEntry.value;
      if (isWrittenFinalSync(mutation)) {
        // lib/finals/attempts.ts only honors finalSync for written answers without cursor/flagged/check.
        const remaining: QuestionMutation = {};
        if (mutation.flagged !== undefined) remaining.flagged = mutation.flagged;
        if (mutation.check) remaining.check = true;
        if (Object.keys(remaining).length > 0) {
          this.pendingQuestions.set(qid, remaining);
        } else {
          this.pendingQuestions.delete(qid);
        }
        return {
          qid,
          mutation: { answer: mutation.answer, finalSync: true },
          sentRevision: revision,
        };
      }
      this.pendingQuestions.delete(qid);
      const cursor = this.pendingCursor;
      this.pendingCursor = undefined;
      return { qid, mutation, cursor, sentRevision: revision };
    }

    if (this.pendingCursor !== undefined) {
      const cursor = this.pendingCursor;
      this.pendingCursor = undefined;
      return { cursor, sentRevision: revision };
    }

    return null;
  }

  private restoreBatchToFront(batch: InFlightBatch) {
    if (batch.qid && batch.mutation) {
      const newer = this.pendingQuestions.get(batch.qid);
      const merged: QuestionMutation = {
        ...batch.mutation,
        ...(newer?.answer !== undefined ? { answer: newer.answer } : {}),
        ...(newer?.flagged !== undefined ? { flagged: newer.flagged } : {}),
        ...(newer?.check ? { check: true } : {}),
        ...(newer?.finalSync ? { finalSync: true } : {}),
      };
      if (newer?.answer !== undefined && !newer.finalSync) {
        delete merged.finalSync;
      }
      const nextMap = new Map<string, QuestionMutation>();
      nextMap.set(batch.qid, merged);
      for (const [k, v] of this.pendingQuestions.entries()) {
        if (k !== batch.qid) nextMap.set(k, v);
      }
      this.pendingQuestions = nextMap;
    }
    if (batch.cursor !== undefined && this.pendingCursor === undefined) {
      this.pendingCursor = batch.cursor;
    }
  }

  private reconcileConfirmed(batch: InFlightBatch, next: Attempt) {
    if (batch.qid && batch.mutation) {
      const queued = this.pendingQuestions.get(batch.qid);
      if (batch.mutation.answer !== undefined && queued?.answer === undefined) {
        if (sameAnswer(next.answers[batch.qid], batch.mutation.answer) || next.submittedAt !== null) {
          const rest = { ...this.optimisticAnswers };
          delete rest[batch.qid];
          this.optimisticAnswers = rest;
        }
      }
      if (batch.mutation.flagged !== undefined && queued?.flagged === undefined) {
        if (next.flags.includes(batch.qid) === batch.mutation.flagged || next.submittedAt !== null) {
          const rest = { ...this.optimisticFlags };
          delete rest[batch.qid];
          this.optimisticFlags = rest;
        }
      }
    }
  }

  private async flushLoop(epoch: number) {
    while (!this.disposed && !this.paused && epoch === this.epoch) {
      const currentAttempt = this.latestAttempt;
      if (!currentAttempt || currentAttempt.submittedAt !== null) {
        this.pendingQuestions.clear();
        this.pendingCursor = undefined;
        this.optimisticAnswers = {};
        this.optimisticFlags = {};
        this.inFlight = null;
        this.emit();
        return;
      }

      const batch = this.popNextBatch(currentAttempt.revision);
      if (!batch) return;

      this.inFlight = batch;
      this.saveStatus = "Saving…";
      this.emit();

      const payload: Record<string, unknown> = {
        action: "save",
        id: this.attemptId,
        revision: batch.sentRevision,
        ...(batch.qid ? { qid: batch.qid } : {}),
        ...(batch.mutation?.answer !== undefined ? { answer: batch.mutation.answer } : {}),
        ...(batch.mutation?.flagged !== undefined ? { flagged: batch.mutation.flagged } : {}),
        ...(batch.mutation?.check ? { check: true } : {}),
        ...(batch.mutation?.finalSync ? { finalSync: true } : {}),
        ...(batch.cursor !== undefined ? { cursor: batch.cursor } : {}),
      };

      try {
        const timeoutMs = batch.mutation?.finalSync ? this.finalSyncTimeoutMs : this.saveTimeoutMs;
        const response = await this.mutate(payload, AbortSignal.timeout(timeoutMs));
        if (this.disposed || epoch !== this.epoch) return;

        const next = applySaveResponse(this.latestAttempt ?? currentAttempt, response);
        this.latestAttempt = next;
        this.onAttempt(next);

        const qid = batch.qid ?? "";
        const answerMismatch = batch.mutation?.answer !== undefined && !sameAnswer(next.answers[qid], batch.mutation.answer);
        const flagMismatch = batch.mutation?.flagged !== undefined && next.flags.includes(qid) !== batch.mutation.flagged;
        const checkMismatch = Boolean(batch.mutation?.check && !next.feedback[qid]);
        const cursorMismatch = batch.cursor !== undefined && next.cursor !== batch.cursor;
        const mismatch = answerMismatch || flagMismatch || checkMismatch || cursorMismatch;

        if (next.submittedAt !== null) {
          this.pendingQuestions.clear();
          this.pendingCursor = undefined;
          this.optimisticAnswers = {};
          this.optimisticFlags = {};
          this.inFlight = null;
          if (mismatch && batch.mutation?.answer !== undefined) {
            this.error = "Your last answer did not sync before time ended. The result uses your saved answers.";
          } else {
            this.error = "";
          }
          this.saveStatus = "";
          this.emit();
          return;
        }

        if (mismatch) {
          this.inFlight = null;
          if (next.deadline && next.deadline <= next.serverTime) {
            this.pendingQuestions.clear();
            this.pendingCursor = undefined;
            this.optimisticAnswers = {};
            this.optimisticFlags = {};
            this.paused = true;
            this.pauseReason = "expired";
            this.saveStatus = "Not saved";
            this.error = "Time ended before this change could be saved.";
            this.emit();
            return;
          }
          // Revision changed elsewhere or server rejected stale revision: restore batch so explicit retry can replay on next.revision.
          this.restoreBatchToFront(batch);
          this.optimisticAnswers = {};
          this.optimisticFlags = {};
          this.paused = true;
          this.pauseReason = "conflict";
          this.saveStatus = "Not saved";
          this.error = "This attempt changed on another device. Your latest saved progress is shown. Apply your changes or keep the latest saved state.";
          this.emit();
          return;
        }

        this.reconcileConfirmed(batch, next);
        this.inFlight = null;

        if (this.pendingQuestions.size === 0 && this.pendingCursor === undefined) {
          this.saveStatus = "Saved";
          this.error = "";
        }
        this.emit();
      } catch (cause) {
        if (this.disposed || epoch !== this.epoch) return;
        this.inFlight = null;
        this.restoreBatchToFront(batch);
        const nonRetryable = Boolean(
          cause && typeof cause === "object" && "retryable" in cause && (cause as { retryable?: unknown }).retryable === false,
        );
        this.paused = true;
        this.pauseReason = nonRetryable ? "error" : "transient";
        this.saveStatus = "Not saved";
        this.error = this.formatError(cause);
        this.emit();
        return;
      }
    }
  }
}
