import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  clearExamDraftQueue,
  examDraftStorageKey,
  ExamSaveQueue,
  applySaveResponse,
  ensureExamQueueDrained,
  isSaveAttemptAck,
  readExamDraftQueue,
  reconcileExamDraftQueue,
  shouldAutoRetryTransientSave,
  shouldBlockExamNavigation,
  writeExamDraftQueue,
  type ExamQueueSnapshot,
  type StorageLike,
} from "../components/finals/exam-save-queue";
import {
  isAbortError,
  isTimeoutError,
  isTransientRequestError,
  messageFrom,
  postData,
  requestError,
} from "../components/finals/client";
import type { Answer, Attempt, QuestionReview, SaveAttemptAck, SaveAttemptResponse } from "../lib/finals/types";

function makeAttempt(overrides: Partial<Attempt> = {}): Attempt {
  return {
    id: "att-1",
    version: "V1",
    kind: "premade",
    title: "Practice Exam V1",
    mode: "exam",
    createdAt: 1_000,
    updatedAt: 1_000,
    deadline: Date.now() + 60 * 60_000,
    submittedAt: null,
    score: null,
    total: 3,
    answered: 0,
    serverTime: Date.now(),
    revision: 0,
    questions: [
      { id: "q1", number: 1, stem: "Stem 1", options: ["A1", "B1", "C1", "D1"] },
      { id: "q2", number: 2, stem: "Stem 2", options: ["A2", "B2", "C2", "D2"] },
      {
        id: "q3",
        number: 3,
        stem: "Stem 3",
        options: [],
        fields: [{ id: "f1", label: "Dose", unit: "mg" }],
      },
    ],
    answers: {},
    flags: [],
    cursor: 0,
    feedback: {},
    objectives: [],
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function testSequentialCoalescingAndNoParallelSaves() {
  let server = makeAttempt();
  let inFlightCount = 0;
  let maxConcurrent = 0;
  const sentRevisions: number[] = [];
  const calls: { body: Record<string, unknown>; deferred: ReturnType<typeof createDeferred<Attempt>> }[] = [];
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    mutate: (body) => {
      inFlightCount++;
      maxConcurrent = Math.max(maxConcurrent, inFlightCount);
      sentRevisions.push(Number(body.revision));
      const deferred = createDeferred<Attempt>();
      calls.push({ body, deferred });
      return deferred.promise.finally(() => {
        inFlightCount--;
      });
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(server, { reset: true });

  // Rapid clicks on q1 (A -> B -> C) while first save is in flight
  queue.enqueue({ qid: "q1", answer: "A" });
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "A");
  assert.equal(calls.length, 1);

  queue.enqueue({ qid: "q1", answer: "B" });
  queue.enqueue({ qid: "q1", answer: "C" });
  queue.enqueue({ qid: "q1", flagged: true });
  queue.enqueue({ cursor: 1 });

  // Never sends parallel saves while the first is in flight
  assert.equal(calls.length, 1);
  assert.equal(maxConcurrent, 1);
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "C");
  assert.equal(latestSnapshot?.optimisticFlags.q1, true);

  // Resolve first request (answer A, revision 0 -> 1)
  calls[0].deferred.resolve({
    ...server,
    revision: 1,
    answers: { ...server.answers, q1: "A" },
  });
  await new Promise((r) => setTimeout(r, 0));

  // Second request should coalesce C + flagged:true + cursor:1 with revision 1
  assert.equal(calls.length, 2);
  assert.equal(calls[1].body.revision, 1);
  assert.equal(calls[1].body.answer, "C");
  assert.equal(calls[1].body.flagged, true);
  assert.equal(calls[1].body.cursor, 1);
  // Optimistic answer must remain C even after A returned
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "C");

  calls[1].deferred.resolve({
    ...server,
    revision: 2,
    answers: { ...server.answers, q1: "C" },
    flags: ["q1"],
    cursor: 1,
  });
  const drained = await queue.drain();
  assert.equal(drained, true);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(sentRevisions, [0, 1]);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.deepEqual(latestSnapshot?.optimisticFlags, {});
}

async function testFailureRetainsSelectionAndRecoversOnRetry() {
  let server = makeAttempt();
  let shouldFail = true;
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    mutate: async (body) => {
      if (shouldFail) throw new Error("Network offline");
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
        flags:
          typeof body.qid === "string" && typeof body.flagged === "boolean"
            ? body.flagged
              ? [...new Set([...server.flags, body.qid])]
              : server.flags.filter((f) => f !== body.qid)
            : server.flags,
      };
      return next;
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q1", answer: "B" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.equal(latestSnapshot?.error, "Network offline");
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "B");
  assert.equal(latestSnapshot?.hasPending, true);
  assert.equal(latestSnapshot?.paused, true);

  // Recover on Retry save
  shouldFail = false;
  const ok = await queue.retry();
  assert.equal(ok, true);
  assert.equal(server.answers.q1, "B");
  assert.equal(server.revision, 1);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.equal(latestSnapshot?.error, "");
  assert.equal(latestSnapshot?.hasPending, false);
}

async function testFinalSyncIsolationAndDrainBeforeSubmit() {
  let server = makeAttempt();
  const payloads: Record<string, unknown>[] = [];

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    mutate: async (body) => {
      payloads.push(body);
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
        flags:
          typeof body.qid === "string" && typeof body.flagged === "boolean"
            ? body.flagged
              ? [...new Set([...server.flags, body.qid])]
              : server.flags.filter((f) => f !== body.qid)
            : server.flags,
        cursor: typeof body.cursor === "number" ? body.cursor : server.cursor,
      };
      return next;
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: () => {},
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q3", answer: { f1: "250" }, finalSync: true });
  queue.enqueue({ qid: "q3", flagged: true });
  queue.enqueue({ cursor: 2 });

  const drained = await queue.drain();
  assert.equal(drained, true);

  // First payload must be isolated finalSync (no flagged, no cursor)
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].finalSync, true);
  assert.equal(payloads[0].flagged, undefined);
  assert.equal(payloads[0].cursor, undefined);
  assert.deepEqual(payloads[0].answer, { f1: "250" });

  // Second payload sends flagged + cursor on revision 1
  assert.equal(payloads[1].revision, 1);
  assert.equal(payloads[1].flagged, true);
  assert.equal(payloads[1].cursor, 2);
  assert.equal(server.revision, 2);
}

async function testRevisionConflictRetainsPendingAndRetriesOnLatestRevision() {
  const server: Attempt = makeAttempt({ revision: 2 });
  const sentRevisions: number[] = [];
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    mutate: async (body) => {
      sentRevisions.push(Number(body.revision));
      if (body.revision !== server.revision) {
        // Match lib/finals/attempts.ts: stale revision returns the latest stored attempt unchanged.
        return { ...server };
      }
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
      };
      Object.assign(server, next);
      return next;
    },
    onAttempt: (next) => {
      Object.assign(server, next);
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  queue.enqueue({ qid: "q1", answer: "C" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "conflict");
  assert.equal(latestSnapshot?.hasPending, true);
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {}, "conflict pause clears stale optimistic answers so UI shows server truth");
  assert.deepEqual(latestSnapshot?.optimisticFlags, {}, "conflict pause clears stale optimistic flags so UI shows server truth");
  assert.match(latestSnapshot?.error ?? "", /changed on another device/);

  const ok = await queue.retry();
  assert.equal(ok, true);
  assert.deepEqual(sentRevisions, [0, 2], "retry replays the pending change on the latest server revision");
  assert.equal(server.answers.q1, "C");
  assert.equal(server.revision, 3);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
}

async function testConflictPauseBlocksEnqueueAndDrainUntilResolved() {
  // Path 1: enqueue({ cursor: 1 }) and drain() stay paused until discardPending() keeps server truth.
  let server: Attempt = makeAttempt({ revision: 2, answers: { q1: "A" } });
  const sentRevisions: number[] = [];
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const createQueue = (onSnapshot: (snapshot: ExamQueueSnapshot) => void) => new ExamSaveQueue({
    attemptId: server.id,
    mutate: async (body) => {
      sentRevisions.push(Number(body.revision));
      if (body.revision !== server.revision) {
        return { ...server };
      }
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
        flags:
          typeof body.qid === "string" && typeof body.flagged === "boolean"
            ? body.flagged
              ? [...new Set([...server.flags, body.qid])]
              : server.flags.filter((f) => f !== body.qid)
            : server.flags,
        cursor: typeof body.cursor === "number" ? body.cursor : server.cursor,
      };
      server = next;
      return next;
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: onSnapshot,
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  const discardQueue = createQueue((snapshot) => {
    latestSnapshot = snapshot;
  });
  discardQueue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  discardQueue.enqueue({ qid: "q1", answer: "B", flagged: true });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "conflict");
  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.equal(latestSnapshot?.hasPending, true);
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.deepEqual(latestSnapshot?.optimisticFlags, {});
  assert.equal(discardQueue.getAttempt()?.answers.q1, "A");
  assert.deepEqual(sentRevisions, [0]);

  // Navigating to the next question must not clear the conflict pause or overwrite the server.
  discardQueue.enqueue({ cursor: 1 });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "conflict");
  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.match(latestSnapshot?.error ?? "", /changed on another device/);
  assert.deepEqual(sentRevisions, [0], "enqueue during conflict pause must not send a save");
  assert.equal(server.answers.q1, "A");
  assert.equal(server.revision, 2);

  // Attempting to drain (submit or leave) must stay paused and return false.
  assert.equal(await discardQueue.drain(), false, "drain must return false while paused on conflict");
  await assert.rejects(
    () => ensureExamQueueDrained(discardQueue),
    /changed on another device/,
    "ensureExamQueueDrained blocks exit during conflict pause",
  );
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "conflict");
  assert.deepEqual(sentRevisions, [0], "drain during conflict pause must not send a save");
  assert.equal(server.answers.q1, "A");

  // Explicitly keeping latest server state discards pending changes and clears the pause.
  discardQueue.discardPending();
  assert.equal(latestSnapshot?.paused, false);
  assert.equal(latestSnapshot?.pauseReason, null);
  assert.equal(latestSnapshot?.hasPending, false);
  assert.equal(latestSnapshot?.error, "");
  assert.equal(latestSnapshot?.saveStatus, "");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.deepEqual(latestSnapshot?.optimisticFlags, {});
  assert.equal(await discardQueue.drain(), true);
  assert.deepEqual(sentRevisions, [0]);
  assert.equal(server.answers.q1, "A");

  // Subsequent saves work normally on the latest server revision.
  discardQueue.enqueue({ qid: "q2", answer: "D" });
  assert.equal(await discardQueue.drain(), true);
  assert.deepEqual(sentRevisions, [0, 2]);
  assert.equal(server.answers.q1, "A");
  assert.equal(server.answers.q2, "D");
  assert.equal(server.revision, 3);

  // Path 2: enqueue({ cursor: 1 }) and drain() stay paused until retry() explicitly applies changes.
  server = makeAttempt({ revision: 2, answers: { q1: "A" } });
  sentRevisions.length = 0;
  let retrySnapshot: ExamQueueSnapshot | undefined;

  const retryQueue = createQueue((snapshot) => {
    retrySnapshot = snapshot;
  });
  retryQueue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  retryQueue.enqueue({ qid: "q1", answer: "B" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(retrySnapshot?.paused, true);
  assert.equal(retrySnapshot?.pauseReason, "conflict");
  retryQueue.enqueue({ cursor: 1 });
  assert.equal(await retryQueue.drain(), false);
  assert.deepEqual(sentRevisions, [0]);
  assert.equal(server.answers.q1, "A");

  assert.equal(await retryQueue.retry(), true, "explicit retry resolves conflict and replays pending changes");
  assert.deepEqual(sentRevisions, [0, 2]);
  assert.equal(server.answers.q1, "B");
  assert.equal(server.cursor, 1);
  assert.equal(server.revision, 3);
  assert.equal(retrySnapshot?.paused, false);
  assert.equal(retrySnapshot?.pauseReason, null);
  assert.equal(retrySnapshot?.saveStatus, "Saved");
  assert.equal(retrySnapshot?.error, "");
}

async function testExpiryMismatchClearsPendingAndReportsExpired() {
  const now = Date.now();
  const expiredServer = makeAttempt({
    revision: 2,
    deadline: now,
    serverTime: now,
  });
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: expiredServer.id,
    mutate: async () => ({ ...expiredServer }),
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(makeAttempt({ revision: 0, deadline: now + 60_000 }), { reset: true });
  queue.enqueue({ qid: "q1", answer: "B" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.equal(latestSnapshot?.hasPending, false, "expired pending changes are not retried forever");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.equal(latestSnapshot?.error, "Time ended before this change could be saved.");
}

async function testFinalSubmittedMismatchReportsLastAnswerNotSynced() {
  const submittedServer = makeAttempt({ revision: 2, submittedAt: Date.now() });
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: submittedServer.id,
    mutate: async () => ({ ...submittedServer }),
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  queue.enqueue({ qid: "q1", answer: "D" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(latestSnapshot?.saveStatus, "");
  assert.equal(latestSnapshot?.hasPending, false);
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.equal(
    latestSnapshot?.error,
    "Your last answer did not sync before time ended. The result uses your saved answers.",
  );
  assert.equal(await queue.drain(), false, "drain must fail when the queue retains a submitted-mismatch error");
  await assert.rejects(
    () => ensureExamQueueDrained(queue),
    /did not sync before time ended/,
    "timed exit helper surfaces the queue error and blocks navigation",
  );
  assert.equal(queue.getSnapshot().error, "Your last answer did not sync before time ended. The result uses your saved answers.");
}

async function testResetIgnoresStaleInFlightResolutionAndRejection() {
  const staleResolve = createDeferred<Attempt>();
  const freshResolve = createDeferred<Attempt>();
  let calls = 0;
  let onAttemptCount = 0;
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: () => {
      calls += 1;
      return calls === 1 ? staleResolve.promise : freshResolve.promise;
    },
    onAttempt: () => {
      onAttemptCount += 1;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });
  assert.equal(calls, 1);
  assert.equal(latestSnapshot?.saving, true);
  assert.equal(latestSnapshot?.hasPending, true);
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "A");

  // Reset while the old request is still in flight.
  const fresh = makeAttempt({ revision: 5, answers: {}, cursor: 2 });
  queue.syncAttempt(fresh, { reset: true });
  assert.equal(latestSnapshot?.saving, false, "reset snapshot is not saving");
  assert.equal(latestSnapshot?.hasPending, false, "reset snapshot has no pending work");
  assert.equal(latestSnapshot?.paused, false);
  assert.equal(latestSnapshot?.error, "");
  assert.equal(latestSnapshot?.saveStatus, "");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});
  assert.equal(queue.getAttempt()?.revision, 5);

  // A new save starts on the fresh attempt before the stale request settles.
  queue.enqueue({ qid: "q2", answer: "B" });
  assert.equal(calls, 2);
  assert.equal(latestSnapshot?.saving, true);
  assert.equal(latestSnapshot?.optimisticAnswers.q2, "B");

  // Stale resolution is ignored completely and does not clear the new flush.
  staleResolve.resolve(makeAttempt({ revision: 1, answers: { q1: "A" } }));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(onAttemptCount, 0, "stale response never calls onAttempt");
  assert.equal(queue.getAttempt()?.revision, 5, "stale response never replaces the reset attempt");
  assert.equal(latestSnapshot?.saving, true, "stale resolution does not clear the new in-flight save");
  assert.equal(latestSnapshot?.saveStatus, "Saving…");
  assert.equal(latestSnapshot?.error, "");
  assert.deepEqual(latestSnapshot?.optimisticAnswers, { q2: "B" });

  const freshNext = makeAttempt({ revision: 6, answers: { q2: "B" }, cursor: 2 });
  freshResolve.resolve(freshNext);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(onAttemptCount, 1);
  assert.equal(queue.getAttempt()?.revision, 6);
  assert.equal(await queue.drain(), true);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.equal(latestSnapshot?.saving, false);
  assert.deepEqual(latestSnapshot?.optimisticAnswers, {});

  // Late rejection from a pre-reset request must also be ignored.
  const staleReject = createDeferred<Attempt>();
  let rejectionSnapshot: ExamQueueSnapshot | undefined;
  let rejectionAttemptCalls = 0;
  const rejectQueue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: () => staleReject.promise,
    onAttempt: () => {
      rejectionAttemptCalls += 1;
    },
    onStateChange: (snapshot) => {
      rejectionSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  rejectQueue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  rejectQueue.enqueue({ qid: "q1", answer: "D" });
  rejectQueue.syncAttempt(makeAttempt({ revision: 3 }), { reset: true });
  staleReject.reject(new Error("stale network failure"));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(rejectionAttemptCalls, 0);
  assert.equal(rejectQueue.getAttempt()?.revision, 3);
  assert.equal(rejectionSnapshot?.saving, false);
  assert.equal(rejectionSnapshot?.hasPending, false);
  assert.equal(rejectionSnapshot?.paused, false);
  assert.equal(rejectionSnapshot?.error, "", "late rejection never pauses or errors the reset queue");
  assert.equal(rejectionSnapshot?.saveStatus, "");
}

async function testEnsureExamQueueDrainedHelper() {
  await ensureExamQueueDrained(null);
  await ensureExamQueueDrained({
    drain: async () => true,
    getSnapshot: () => ({
      optimisticAnswers: {},
      optimisticFlags: {},
      saving: false,
      hasPending: false,
      paused: false,
      pauseReason: null,
      checkingQid: null,
      saveStatus: "",
      error: "",
    }),
  });
  await assert.rejects(
    () => ensureExamQueueDrained({
      drain: async () => false,
      getSnapshot: () => ({
        optimisticAnswers: {},
        optimisticFlags: {},
        saving: false,
        hasPending: false,
        paused: false,
        pauseReason: "expired",
        checkingQid: null,
        saveStatus: "Not saved",
        error: "Time ended before this change could be saved.",
      }),
    }),
    /Time ended before this change could be saved/,
  );
  await assert.rejects(
    () => ensureExamQueueDrained({
      drain: async () => false,
      getSnapshot: () => ({
        optimisticAnswers: {},
        optimisticFlags: {},
        saving: false,
        hasPending: true,
        paused: true,
        pauseReason: "transient",
        checkingQid: null,
        saveStatus: "Not saved",
        error: "",
      }),
    }),
    /pending answers could not be saved/,
  );
}

async function testDrainFailureRetainsPendingUntilRetryable() {
  let server = makeAttempt();
  let shouldFail = true;
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    mutate: async (body) => {
      if (shouldFail) throw new Error("Save failed");
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
      };
      server = next;
      return next;
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q1", answer: "C" });
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(await queue.drain(), false, "drain reports failure instead of discarding the queued answer");
  assert.equal(latestSnapshot?.hasPending, true);
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "C");
  assert.equal(latestSnapshot?.error, "Save failed");

  shouldFail = false;
  assert.equal(await queue.drain(), true);
  assert.equal(server.answers.q1, "C");
  assert.equal(latestSnapshot?.saveStatus, "Saved");
}

async function testStalledRegularSaveTimesOutRestoresFrontAndReplays() {
  let server = makeAttempt();
  let stallFirst = true;
  const receivedSignals: (AbortSignal | undefined)[] = [];
  const sentOrder: string[] = [];
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    saveTimeoutMs: 30,
    mutate: (body, signal) => {
      receivedSignals.push(signal);
      sentOrder.push(`${String(body.qid)}:${String(body.answer)}`);
      if (stallFirst) {
        stallFirst = false;
        return new Promise<Attempt>((_resolve, reject) => {
          assert.ok(signal, "regular save must receive a bounded AbortSignal");
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          // AbortSignal.timeout uses an unref'd timer in Node; hold a ref'd timer like a live socket would.
          const keepAlive = setTimeout(() => {
            reject(new Error("Expected AbortSignal.timeout to fire before fallback"));
          }, 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
      };
      server = next;
      return Promise.resolve(next);
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: messageFrom,
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });
  queue.enqueue({ qid: "q2", answer: "B" });

  const drainedWhileStalled = await queue.drain();
  assert.equal(drainedWhileStalled, false, "drain settles to false when a regular save times out");
  assert.equal(receivedSignals.length, 1);
  assert.equal(receivedSignals[0]?.aborted, true, "regular save AbortSignal timed out");
  assert.equal(latestSnapshot?.saving, false);
  assert.equal(latestSnapshot?.hasPending, true);
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "transient");
  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.match(latestSnapshot?.error ?? "", /timed out/i);
  assert.equal(latestSnapshot?.optimisticAnswers.q1, "A");
  assert.equal(latestSnapshot?.optimisticAnswers.q2, "B");

  const replayed = await queue.retry();
  assert.equal(replayed, true, "retry replays restored batch and subsequent queued saves");
  assert.deepEqual(sentOrder, ["q1:A", "q1:A", "q2:B"], "timed-out batch was restored to the front of the queue");
  assert.equal(server.answers.q1, "A");
  assert.equal(server.answers.q2, "B");
  assert.equal(server.revision, 2);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.equal(latestSnapshot?.paused, false);
  assert.equal(latestSnapshot?.pauseReason, null);
  assert.equal(latestSnapshot?.error, "");
}

async function testPauseReasonsKeepConflictExpiredAndPermanentDistinctFromTransient() {
  // 1. Revision conflict -> pauseReason === "conflict"
  let conflictSnapshot: ExamQueueSnapshot | undefined;
  const conflictServer = makeAttempt({ revision: 4 });
  const conflictQueue = new ExamSaveQueue({
    attemptId: conflictServer.id,
    mutate: async () => ({ ...conflictServer }),
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      conflictSnapshot = snapshot;
    },
    formatError: messageFrom,
  });
  conflictQueue.syncAttempt(makeAttempt({ revision: 1 }), { reset: true });
  conflictQueue.enqueue({ qid: "q1", answer: "C" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(conflictSnapshot?.paused, true);
  assert.equal(conflictSnapshot?.pauseReason, "conflict");

  // 2. Expired deadline -> pauseReason === "expired"
  const now = Date.now();
  let expiredSnapshot: ExamQueueSnapshot | undefined;
  const expiredQueue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: async () => makeAttempt({ revision: 2, deadline: now, serverTime: now }),
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      expiredSnapshot = snapshot;
    },
    formatError: messageFrom,
  });
  expiredQueue.syncAttempt(makeAttempt({ revision: 0, deadline: now + 60_000 }), { reset: true });
  expiredQueue.enqueue({ qid: "q1", answer: "A" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(expiredSnapshot?.paused, true);
  assert.equal(expiredSnapshot?.pauseReason, "expired");

  // 3. HTTP 401 -> pauseReason === "auth-expired" (distinct from generic non-retryable "error")
  let authSnapshot: ExamQueueSnapshot | undefined;
  const authQueue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: async () => {
      throw requestError("Sign in again.", 401, false);
    },
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      authSnapshot = snapshot;
    },
    formatError: messageFrom,
  });
  authQueue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  authQueue.enqueue({ qid: "q1", answer: "D" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(authSnapshot?.paused, true);
  assert.equal(authSnapshot?.pauseReason, "auth-expired");
  assert.equal(authSnapshot?.hasPending, true, "HTTP 401 retains pending mutations for post-sign-in replay");
  assert.equal(shouldAutoRetryTransientSave(authSnapshot!, true), false, "auth-expired never auto-retries on online event");

  // 4. Non-401 non-retryable HTTP error (e.g. 400) -> pauseReason === "error"
  let badRequestSnapshot: ExamQueueSnapshot | undefined;
  const badRequestQueue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: async () => {
      throw requestError("Invalid answer payload.", 400, false);
    },
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      badRequestSnapshot = snapshot;
    },
    formatError: messageFrom,
  });
  badRequestQueue.syncAttempt(makeAttempt({ revision: 0 }), { reset: true });
  badRequestQueue.enqueue({ qid: "q1", answer: "D" });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(badRequestSnapshot?.paused, true);
  assert.equal(badRequestSnapshot?.pauseReason, "error");
}

async function testStalledFinalSyncTimesOutRestoresFrontAndReplays() {
  let server = makeAttempt();
  let stallFirst = true;
  const receivedSignals: (AbortSignal | undefined)[] = [];
  const payloads: Record<string, unknown>[] = [];
  let latestSnapshot: ExamQueueSnapshot | undefined;
  const started = Date.now();

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    saveTimeoutMs: 5_000,
    finalSyncTimeoutMs: 30,
    mutate: (body, signal) => {
      receivedSignals.push(signal);
      payloads.push(body);
      if (stallFirst) {
        stallFirst = false;
        return new Promise<Attempt>((_resolve, reject) => {
          assert.ok(signal, "finalSync save must receive a bounded AbortSignal");
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const keepAlive = setTimeout(() => {
            reject(new Error("Expected finalSync AbortSignal.timeout to fire before fallback"));
          }, 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
      };
      server = next;
      return Promise.resolve(next);
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: messageFrom,
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q3", answer: { f1: "250" }, finalSync: true });
  queue.enqueue({ qid: "q1", answer: "A" });

  const drained = await queue.drain();
  const elapsed = Date.now() - started;
  assert.equal(drained, false, "drain settles to false when finalSync times out");
  assert.equal(receivedSignals.length, 1);
  assert.equal(receivedSignals[0]?.aborted, true, "finalSync AbortSignal timed out");
  assert.ok(elapsed < 2_000, `finalSync timeout (${elapsed}ms) fires before the longer regular save timeout`);
  assert.equal(payloads[0]?.finalSync, true);
  assert.equal(latestSnapshot?.saving, false);
  assert.equal(latestSnapshot?.hasPending, true);
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "transient");
  assert.equal(latestSnapshot?.saveStatus, "Not saved");
  assert.match(latestSnapshot?.error ?? "", /timed out/i);
  assert.deepEqual(latestSnapshot?.optimisticAnswers.q3, { f1: "250" });

  const replayed = await queue.retry();
  assert.equal(replayed, true, "retry replays timed-out finalSync and subsequent queued save");
  assert.equal(payloads.length, 3);
  assert.equal(payloads[1]?.finalSync, true);
  assert.deepEqual(payloads[1]?.answer, { f1: "250" });
  assert.equal(payloads[2]?.qid, "q1");
  assert.equal(payloads[2]?.answer, "A");
  assert.deepEqual(server.answers.q3, { f1: "250" });
  assert.equal(server.answers.q1, "A");
  assert.equal(server.revision, 2);
  assert.equal(latestSnapshot?.saveStatus, "Saved");
  assert.equal(latestSnapshot?.pauseReason, null);
}

async function testOnlineAutoRetryCoversPauseAfterOnlineEvent() {
  let server = makeAttempt();
  let stallFirst = true;
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: server.id,
    saveTimeoutMs: 30,
    mutate: (body, signal) => {
      if (stallFirst) {
        stallFirst = false;
        return new Promise<Attempt>((_resolve, reject) => {
          assert.ok(signal);
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const keepAlive = setTimeout(() => {
            reject(new Error("Expected AbortSignal.timeout to fire before fallback"));
          }, 500);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(keepAlive);
              reject(signal.reason);
            },
            { once: true },
          );
        });
      }
      assert.equal(body.revision, server.revision);
      const next: Attempt = {
        ...server,
        revision: server.revision + 1,
        answers:
          typeof body.qid === "string" && body.answer !== undefined
            ? { ...server.answers, [body.qid]: body.answer as Answer }
            : server.answers,
      };
      server = next;
      return Promise.resolve(next);
    },
    onAttempt: (next) => {
      server = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: messageFrom,
  });

  queue.syncAttempt(server, { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });

  // An online event that fires while the save is in flight cannot retry yet.
  assert.equal(latestSnapshot?.saving, true);
  assert.equal(shouldAutoRetryTransientSave(queue.getSnapshot(), true), false);

  const drained = await queue.drain();
  assert.equal(drained, false);
  assert.equal(latestSnapshot?.paused, true);
  assert.equal(latestSnapshot?.pauseReason, "transient");
  assert.equal(latestSnapshot?.hasPending, true);
  // The later timeout pause must still auto-retry because the browser is online,
  // even though the online event happened before the pause existed.
  assert.equal(shouldAutoRetryTransientSave(queue.getSnapshot(), true), true);
  assert.equal(shouldAutoRetryTransientSave(queue.getSnapshot(), false), false);
  assert.equal(shouldAutoRetryTransientSave({ ...queue.getSnapshot(), pauseReason: "conflict" }, true), false);
  assert.equal(shouldAutoRetryTransientSave({ ...queue.getSnapshot(), pauseReason: "expired" }, true), false);
  assert.equal(shouldAutoRetryTransientSave({ ...queue.getSnapshot(), hasPending: false }, true), false);

  const retried = await queue.retry();
  assert.equal(retried, true);
  assert.equal(server.answers.q1, "A");
  assert.equal(latestSnapshot?.saveStatus, "Saved");
}

async function testClientPostDataDefaultTimeoutAndMessageFormatting() {
  const timeoutErr = new DOMException("The operation was aborted due to timeout", "TimeoutError");
  const abortErr = new DOMException("The operation was aborted", "AbortError");
  assert.equal(isTimeoutError(timeoutErr), true);
  assert.equal(isTimeoutError(abortErr), false, "deliberate AbortError cancellation is not a timeout");
  assert.equal(isAbortError(abortErr), true);
  assert.equal(isAbortError(timeoutErr), false);
  assert.equal(isTimeoutError(new Error("Other")), false);
  assert.equal(isTimeoutError({ name: "Error", cause: timeoutErr }), true, "wrapped TimeoutError cause is a timeout");
  assert.equal(isTimeoutError({ name: "Error", cause: abortErr }), false);
  const timeoutAbort = new AbortController();
  timeoutAbort.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  assert.equal(isTimeoutError(timeoutAbort.signal.reason), true, "AbortSignal timeout reason is a timeout");
  const deliberateAbort = new AbortController();
  deliberateAbort.abort();
  assert.equal(isTimeoutError(deliberateAbort.signal.reason), false, "AbortController.abort() reason is cancellation");
  assert.equal(isAbortError(deliberateAbort.signal.reason), true);
  assert.equal(isTransientRequestError(timeoutErr), true);
  assert.equal(isTransientRequestError(abortErr), false, "caller cancellation is not retryable");
  assert.match(messageFrom(timeoutErr), /timed out/i);
  assert.doesNotMatch(messageFrom(abortErr), /timed out/i);
  assert.match(messageFrom(abortErr), /cancelled/i);

  const originalFetch = globalThis.fetch;
  let capturedSignal: AbortSignal | null | undefined;
  let capturedKeepalive: boolean | undefined;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    capturedSignal = init?.signal;
    capturedKeepalive = init?.keepalive;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  try {
    const res = await postData<{ ok: boolean }>("pharmacokinetics", { action: "submit", id: "att-1", revision: 0 });
    assert.deepEqual(res, { ok: true });
    assert.ok(capturedSignal instanceof AbortSignal, "postData attaches a default AbortSignal when signal is omitted");
    assert.equal(capturedKeepalive, undefined, "regular postData does not set keepalive");

    const unloadRes = await postData<{ ok: boolean }>(
      "pharmacokinetics",
      { action: "save", id: "att-1", revision: 0, qid: "q3", answer: { f1: "42" } },
      undefined,
      { keepalive: true },
    );
    assert.deepEqual(unloadRes, { ok: true });
    assert.equal(capturedKeepalive, true, "postData passes keepalive: true when requested");
    assert.equal(capturedSignal, undefined, "keepalive postData omits default timeout AbortSignal");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function makeMemoryStorage(): StorageLike & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

async function testDurableDraftQueueStorageIsolationAndReconciliation() {
  const storage = makeMemoryStorage();

  // 1. User-scoped isolation: Student A, Student B, and Guest never see each other's drafts.
  writeExamDraftQueue(storage, "student-a", {
    attemptId: "att-1",
    baseRevision: 1,
    pendingQuestions: { q1: { answer: "B" } },
    draft: { qid: "q3", values: { f1: "125" } },
  });
  assert.notEqual(
    examDraftStorageKey("student-a", "att-1"),
    examDraftStorageKey("student-b", "att-1"),
  );
  assert.notEqual(
    examDraftStorageKey("student-a", "att-1"),
    examDraftStorageKey("guest", "att-1"),
  );
  assert.equal(readExamDraftQueue(storage, "student-b", "att-1"), null, "student B cannot read student A drafts");
  assert.equal(readExamDraftQueue(storage, "guest", "att-1"), null, "guest mode cannot read student A drafts");
  const studentARead = readExamDraftQueue(storage, "student-a", "att-1");
  assert.ok(studentARead, "student A reads their own persisted draft queue");
  assert.deepEqual(studentARead.pendingQuestions, { q1: { answer: "B" } });
  assert.deepEqual(studentARead.draft, { qid: "q3", values: { f1: "125" } });

  // 2. Reconcile on reload at same revision -> replays both pending mutation and written draft.
  const sameRevAttempt = makeAttempt({ revision: 1 });
  const sameRevReconciled = reconcileExamDraftQueue(studentARead, sameRevAttempt, "student-a");
  assert.equal(sameRevReconciled.shouldClear, false);
  assert.deepEqual(sameRevReconciled.draft, { qid: "q3", values: { f1: "125" } });
  assert.equal(sameRevReconciled.enqueueItems.length, 2);
  assert.deepEqual(sameRevReconciled.enqueueItems[0], { qid: "q1", answer: "B" });
  assert.deepEqual(sameRevReconciled.enqueueItems[1], { qid: "q3", answer: { f1: "125" } });

  // 3. Reconcile when server already confirmed answers -> clears storage and enqueues nothing.
  const confirmedAttempt = makeAttempt({
    revision: 3,
    answers: { q1: "B", q3: { f1: "125" } },
  });
  const confirmedReconciled = reconcileExamDraftQueue(studentARead, confirmedAttempt, "student-a");
  assert.equal(confirmedReconciled.shouldClear, true);
  assert.equal(confirmedReconciled.enqueueItems.length, 0);
  assert.equal(confirmedReconciled.draft, undefined);

  // 4. Stale tab protection: when server revision advanced AND has a newer confirmed answer on q1,
  //    stale q1 is discarded while unanswered q3 draft is still safely recovered.
  const advancedAttempt = makeAttempt({
    revision: 4,
    answers: { q1: "D" },
  });
  const advancedReconciled = reconcileExamDraftQueue(studentARead, advancedAttempt, "student-a");
  assert.equal(advancedReconciled.shouldClear, false);
  assert.equal(
    advancedReconciled.enqueueItems.some((item) => item.qid === "q1"),
    false,
    "stale tab must not silently overwrite newer confirmed server answer",
  );
  assert.deepEqual(advancedReconciled.draft, { qid: "q3", values: { f1: "125" } });
  assert.deepEqual(advancedReconciled.enqueueItems, [{ qid: "q3", answer: { f1: "125" } }]);

  // 5. Submitted or expired attempts discard stored drafts cleanly.
  const submittedReconciled = reconcileExamDraftQueue(
    studentARead,
    makeAttempt({ revision: 2, submittedAt: Date.now() }),
    "student-a",
  );
  assert.equal(submittedReconciled.shouldClear, true);
  assert.equal(submittedReconciled.enqueueItems.length, 0);

  clearExamDraftQueue(storage, "student-a", "att-1");
  assert.equal(readExamDraftQueue(storage, "student-a", "att-1"), null);

  // 6. Quota / private browsing storage errors degrade safely without throwing.
  const throwingStorage: StorageLike = {
    getItem: () => {
      throw new Error("SecurityError");
    },
    setItem: () => {
      throw new Error("QuotaExceededError");
    },
    removeItem: () => {
      throw new Error("SecurityError");
    },
  };
  assert.equal(readExamDraftQueue(throwingStorage, "student-a", "att-1"), null);
  writeExamDraftQueue(throwingStorage, "student-a", {
    attemptId: "att-1",
    baseRevision: 0,
    pendingQuestions: { q1: { answer: "A" } },
  });
  clearExamDraftQueue(throwingStorage, "student-a", "att-1");

  // 7. Queue exportPendingState includes in-flight mutation and peekKeepalivePayload returns single batch.
  const deferred = createDeferred<Attempt>();
  const queue = new ExamSaveQueue({
    attemptId: "att-1",
    mutate: () => deferred.promise,
    onAttempt: () => {},
    onStateChange: () => {},
    formatError: messageFrom,
  });
  queue.syncAttempt(makeAttempt({ revision: 2 }), { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });
  queue.enqueue({ qid: "q2", answer: "C" });
  const exported = queue.exportPendingState();
  assert.deepEqual(exported.pendingQuestions.q1, { answer: "A" });
  assert.deepEqual(exported.pendingQuestions.q2, { answer: "C" });
  const keepaliveBatch = queue.peekKeepalivePayload({ qid: "q3", answer: { f1: "99" } });
  assert.deepEqual(keepaliveBatch, {
    action: "save",
    id: "att-1",
    revision: 2,
    qid: "q3",
    answer: { f1: "99" },
  });
}

async function testAuthExpiredNavigationUnblockingAndExamWiring() {
  // 1. Navigation guard helper unblocks all navigation when authExpired is true.
  assert.equal(
    shouldBlockExamNavigation({ isActiveTimedExam: true, hasUnsavedWork: true, authExpired: true }),
    false,
    "auth-expired unblocks navigation even during active timed exam with unsaved work",
  );
  assert.equal(
    shouldBlockExamNavigation({ isActiveTimedExam: false, hasUnsavedWork: true, authExpired: true }),
    false,
    "auth-expired unblocks navigation when untimed exam has unsaved work",
  );
  assert.equal(
    shouldBlockExamNavigation({ isActiveTimedExam: false, hasUnsavedWork: true, authExpired: false }),
    true,
    "normal unsaved work still guards exit",
  );
  assert.equal(
    shouldBlockExamNavigation({ isActiveTimedExam: true, hasUnsavedWork: false, authExpired: false }),
    true,
    "active timed exam still guards exit when signed in",
  );

  // 2. Exam.tsx source wiring for pagehide, visibilitychange, keepalive, and sign-in recovery link.
  const examSource = readFileSync("components/finals/Exam.tsx", "utf8");
  assert.match(examSource, /window\.addEventListener\("pagehide"/, "Exam.tsx listens for pagehide");
  assert.match(examSource, /document\.addEventListener\("visibilitychange"/, "Exam.tsx listens for visibilitychange");
  assert.match(examSource, /\{\s*keepalive:\s*true\s*\}/, "Exam.tsx flushes unload draft with keepalive: true");
  assert.match(examSource, /accountSignInPath\(/, "Exam.tsx builds sign-in recovery link with accountSignInPath");
  assert.match(examSource, /pauseReason === "auth-expired"/, "Exam.tsx detects auth-expired pause reason");
  assert.match(examSource, /if \(authExpired\) return;/, "Exam.tsx click interceptor unblocks links during auth expiry");
}

function testApplySaveResponseHelper() {
  const initial = makeAttempt({
    revision: 1,
    answers: { q1: "A", q3: { f1: "100" } },
    flags: ["q1"],
    cursor: 0,
    answered: 2,
    feedback: {
      q1: {
        id: "q1",
        answer: "A",
        response: "A",
        correct: true,
        rationale: "Prior rationale",
        objectiveIds: ["O1"],
        sources: [],
      },
    },
  });

  // Full Attempt passthrough
  const fullFallback = makeAttempt({ revision: 5, cursor: 2 });
  assert.equal(isSaveAttemptAck(fullFallback), false);
  assert.equal(applySaveResponse(initial, fullFallback), fullFallback);

  // Answer update preserves questions/objectives/feedback references
  const answerAck: SaveAttemptAck = {
    kind: "ack",
    id: initial.id,
    revision: 2,
    updatedAt: 2_000,
    serverTime: 2_001,
    deadline: initial.deadline,
    submittedAt: null,
    cursor: 0,
    answered: 3,
    flags: ["q1"],
    qid: "q2",
    answer: "B",
  };
  assert.equal(isSaveAttemptAck(answerAck), true);
  const afterAnswer = applySaveResponse(initial, answerAck);
  assert.equal(afterAnswer.questions, initial.questions, "questions reference stays stable on ack");
  assert.equal(afterAnswer.objectives, initial.objectives, "objectives reference stays stable on ack");
  assert.equal(afterAnswer.feedback, initial.feedback, "feedback reference stays stable when no feedback in ack");
  assert.equal(afterAnswer.answers.q2, "B");
  assert.equal(afterAnswer.answers.q1, "A");
  assert.equal(afterAnswer.answered, 3);
  assert.equal(afterAnswer.revision, 2);

  // Written answer clear with answer: null removes qid from answers
  const clearAck: SaveAttemptAck = {
    kind: "ack",
    id: initial.id,
    revision: 3,
    updatedAt: 3_000,
    serverTime: 3_001,
    deadline: initial.deadline,
    submittedAt: null,
    cursor: 2,
    answered: 2,
    flags: ["q1"],
    qid: "q3",
    answer: null,
  };
  const afterClear = applySaveResponse(afterAnswer, clearAck);
  assert.equal(afterClear.questions, initial.questions);
  assert.equal(Object.hasOwn(afterClear.answers, "q3"), false, "answer: null deletes cleared written response");
  assert.equal(afterClear.answers.q2, "B");
  assert.equal(afterClear.answered, 2);

  // Flag toggle & cursor move without answer keep answers reference stable
  const flagCursorAck: SaveAttemptAck = {
    kind: "ack",
    id: initial.id,
    revision: 4,
    updatedAt: 4_000,
    serverTime: 4_001,
    deadline: initial.deadline,
    submittedAt: null,
    cursor: 1,
    answered: 2,
    flags: ["q1", "q2"],
    qid: "q2",
  };
  const afterFlagCursor = applySaveResponse(afterClear, flagCursorAck);
  assert.equal(afterFlagCursor.questions, initial.questions);
  assert.equal(afterFlagCursor.answers, afterClear.answers, "answers reference stays stable when ack omits answer");
  assert.deepEqual(afterFlagCursor.flags, ["q1", "q2"]);
  assert.equal(afterFlagCursor.cursor, 1);

  // Single-question check appends feedback[qid] while preserving prior feedback
  const q2Review: QuestionReview = {
    id: "q2",
    answer: "B",
    response: "B",
    correct: true,
    rationale: "New rationale",
    objectiveIds: ["O2"],
    sources: [],
  };
  const checkAck: SaveAttemptAck = {
    kind: "ack",
    id: initial.id,
    revision: 5,
    updatedAt: 5_000,
    serverTime: 5_001,
    deadline: initial.deadline,
    submittedAt: null,
    cursor: 1,
    answered: 2,
    flags: ["q1", "q2"],
    qid: "q2",
    feedback: q2Review,
  };
  const afterCheck = applySaveResponse(afterFlagCursor, checkAck);
  assert.equal(afterCheck.questions, initial.questions);
  assert.equal(afterCheck.objectives, initial.objectives);
  assert.equal(afterCheck.feedback.q1?.rationale, "Prior rationale");
  assert.equal(afterCheck.feedback.q2?.rationale, "New rationale");
}

async function testExamSaveQueueCompactAckAndFullAttemptFallbacks() {
  const initial = makeAttempt({ mode: "study" });
  const initialQuestions = initial.questions;
  const initialObjectives = initial.objectives;
  let clientAttempt: Attempt = initial;
  const serverState = {
    revision: 0,
    answers: {} as Record<string, Answer>,
    flags: [] as string[],
    cursor: 0,
    feedback: {} as Record<string, QuestionReview>,
    deadline: initial.deadline,
    submittedAt: null as number | null,
  };
  let forceConflict = false;
  let forceExpired = false;
  let forceSubmitted = false;
  let useGuestFullAttempt = false;
  let latestSnapshot: ExamQueueSnapshot | undefined;

  const queue = new ExamSaveQueue({
    attemptId: initial.id,
    mutate: async (body): Promise<SaveAttemptResponse> => {
      const now = Date.now();
      if (forceSubmitted) {
        serverState.submittedAt = now;
        return {
          ...initial,
          revision: serverState.revision + 1,
          answers: { ...serverState.answers },
          flags: [...serverState.flags],
          cursor: serverState.cursor,
          feedback: { ...serverState.feedback },
          submittedAt: now,
          serverTime: now,
        };
      }
      if (forceExpired) {
        return {
          ...initial,
          revision: serverState.revision,
          answers: { ...serverState.answers },
          flags: [...serverState.flags],
          cursor: serverState.cursor,
          feedback: { ...serverState.feedback },
          deadline: now,
          serverTime: now,
        };
      }
      if (forceConflict || body.revision !== serverState.revision) {
        forceConflict = false;
        serverState.revision += 1;
        return {
          ...initial,
          revision: serverState.revision,
          answers: { ...serverState.answers },
          flags: [...serverState.flags],
          cursor: serverState.cursor,
          feedback: { ...serverState.feedback },
          serverTime: now,
        };
      }

      const qid = typeof body.qid === "string" ? body.qid : undefined;
      if (qid && body.answer !== undefined) {
        const ans = body.answer as Answer;
        if (typeof ans === "object" && Object.keys(ans).length === 0) {
          delete serverState.answers[qid];
        } else {
          serverState.answers[qid] = ans;
        }
      }
      if (qid && typeof body.flagged === "boolean") {
        serverState.flags = body.flagged
          ? [...new Set([...serverState.flags, qid])]
          : serverState.flags.filter((f) => f !== qid);
      }
      if (typeof body.cursor === "number") {
        serverState.cursor = body.cursor;
      }
      let newFeedback: QuestionReview | undefined;
      if (qid && body.check === true) {
        newFeedback = {
          id: qid,
          answer: "A",
          response: serverState.answers[qid] ?? null,
          correct: serverState.answers[qid] === "A",
          rationale: `Checked ${qid}`,
          objectiveIds: ["O1"],
          sources: [],
        };
        serverState.feedback[qid] = newFeedback;
      }
      serverState.revision += 1;

      if (useGuestFullAttempt) {
        return {
          ...initial,
          revision: serverState.revision,
          updatedAt: now,
          serverTime: now,
          deadline: serverState.deadline,
          submittedAt: null,
          cursor: serverState.cursor,
          answered: Object.keys(serverState.answers).length,
          flags: [...serverState.flags],
          answers: { ...serverState.answers },
          feedback: { ...serverState.feedback },
        };
      }

      return {
        kind: "ack",
        id: initial.id,
        revision: serverState.revision,
        updatedAt: now,
        serverTime: now,
        deadline: serverState.deadline,
        submittedAt: null,
        cursor: serverState.cursor,
        answered: Object.keys(serverState.answers).length,
        flags: [...serverState.flags],
        ...(qid ? { qid } : {}),
        ...(qid && body.answer !== undefined ? { answer: serverState.answers[qid] ?? null } : {}),
        ...(newFeedback ? { feedback: newFeedback } : {}),
      };
    },
    onAttempt: (next) => {
      clientAttempt = next;
    },
    onStateChange: (snapshot) => {
      latestSnapshot = snapshot;
    },
    formatError: messageFrom,
  });

  queue.syncAttempt(initial, { reset: true });

  // 1. Answer update via SaveAttemptAck
  queue.enqueue({ qid: "q1", answer: "A" });
  assert.equal(await queue.drain(), true);
  assert.equal(clientAttempt.answers.q1, "A");
  assert.equal(clientAttempt.answered, 1);
  assert.equal(clientAttempt.questions, initialQuestions, "compact ack keeps questions reference stable");
  assert.equal(clientAttempt.objectives, initialObjectives, "compact ack keeps objectives reference stable");

  // 2. Written answer save + clear (answer: null)
  queue.enqueue({ qid: "q3", answer: { f1: "250" } });
  assert.equal(await queue.drain(), true);
  assert.deepEqual(clientAttempt.answers.q3, { f1: "250" });
  assert.equal(clientAttempt.answered, 2);

  queue.enqueue({ qid: "q3", answer: {} });
  assert.equal(await queue.drain(), true);
  assert.equal(clientAttempt.answers.q3, undefined, "cleared written answer removed on answer: null ack");
  assert.equal(clientAttempt.answered, 1);
  assert.equal(latestSnapshot?.saveStatus, "Saved");

  // 3. Flag toggle & cursor move via SaveAttemptAck
  queue.enqueue({ qid: "q2", flagged: true, cursor: 2 });
  assert.equal(await queue.drain(), true);
  assert.deepEqual(clientAttempt.flags, ["q2"]);
  assert.equal(clientAttempt.cursor, 2);
  assert.equal(clientAttempt.questions, initialQuestions);

  // 4. Single-question check appends feedback while keeping prior feedback
  queue.enqueue({ qid: "q1", check: true });
  assert.equal(await queue.drain(), true);
  assert.equal(clientAttempt.feedback.q1?.rationale, "Checked q1");

  queue.enqueue({ qid: "q2", answer: "B", check: true });
  assert.equal(await queue.drain(), true);
  assert.equal(clientAttempt.feedback.q1?.rationale, "Checked q1", "prior checked feedback preserved");
  assert.equal(clientAttempt.feedback.q2?.rationale, "Checked q2", "newly checked feedback appended");
  assert.equal(clientAttempt.questions, initialQuestions);

  // 5. Guest transport full Attempt passthrough
  useGuestFullAttempt = true;
  queue.enqueue({ qid: "q2", flagged: false });
  assert.equal(await queue.drain(), true);
  assert.deepEqual(clientAttempt.flags, []);
  useGuestFullAttempt = false;

  // 6. Stale revision conflict returns full Attempt and pauses queue until retry
  forceConflict = true;
  queue.enqueue({ cursor: 1 });
  assert.equal(await queue.drain(), false);
  assert.equal(latestSnapshot?.pauseReason, "conflict");
  assert.equal(await queue.retry(), true, "retry replays on latest revision after conflict fallback");
  assert.equal(clientAttempt.cursor, 1);

  // 7. Deadline expiry returns full Attempt and pauses as expired
  forceExpired = true;
  queue.enqueue({ cursor: 0 });
  assert.equal(await queue.drain(), false);
  assert.equal(latestSnapshot?.pauseReason, "expired");
  forceExpired = false;

  // 8. Submission fallback returns full Attempt with submittedAt
  queue.syncAttempt(clientAttempt, { reset: true });
  forceSubmitted = true;
  queue.enqueue({ cursor: 0 });
  assert.equal(await queue.drain(), true);
  assert.notEqual(clientAttempt.submittedAt, null);
}

testApplySaveResponseHelper();
await testExamSaveQueueCompactAckAndFullAttemptFallbacks();
await testSequentialCoalescingAndNoParallelSaves();
await testFailureRetainsSelectionAndRecoversOnRetry();
await testFinalSyncIsolationAndDrainBeforeSubmit();
await testRevisionConflictRetainsPendingAndRetriesOnLatestRevision();
await testConflictPauseBlocksEnqueueAndDrainUntilResolved();
await testExpiryMismatchClearsPendingAndReportsExpired();
await testFinalSubmittedMismatchReportsLastAnswerNotSynced();
await testDrainFailureRetainsPendingUntilRetryable();
await testResetIgnoresStaleInFlightResolutionAndRejection();
await testEnsureExamQueueDrainedHelper();
await testStalledRegularSaveTimesOutRestoresFrontAndReplays();
await testStalledFinalSyncTimesOutRestoresFrontAndReplays();
await testPauseReasonsKeepConflictExpiredAndPermanentDistinctFromTransient();
await testOnlineAutoRetryCoversPauseAfterOnlineEvent();
await testClientPostDataDefaultTimeoutAndMessageFormatting();
await testDurableDraftQueueStorageIsolationAndReconciliation();
await testAuthExpiredNavigationUnblockingAndExamWiring();
console.log("ExamSaveQueue verification passed.");
