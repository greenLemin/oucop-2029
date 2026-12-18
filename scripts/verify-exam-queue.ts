import assert from "node:assert/strict";
import { applyOptimisticAttempt, enqueueSave, saveMismatch, type QueuedSave } from "../lib/finals/exam-queue";
import type { Attempt } from "../lib/finals/types";

function makeAttempt(): Attempt {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    version: "V6",
    kind: "premade",
    title: "Mock exam V1",
    mode: "exam",
    createdAt: 1000,
    updatedAt: 1000,
    deadline: 1000 + 45 * 60_000,
    submittedAt: null,
    score: null,
    total: 5,
    answered: 0,
    serverTime: 1000,
    revision: 0,
    questions: [
      { id: "q1", number: 1, stem: "Q1", options: ["A", "B", "C", "D"] },
      { id: "q2", number: 2, stem: "Q2", options: ["A", "B", "C", "D"] },
      { id: "q3", number: 3, stem: "Q3", options: ["A", "B", "C", "D"] },
      { id: "q4", number: 4, stem: "Q4", options: ["A", "B", "C", "D"] },
      { id: "q5", number: 5, stem: "Q5", options: [], fields: [{ id: "dose", label: "Dose", unit: "mg", decimals: 2 }] },
    ],
    answers: {},
    flags: [],
    cursor: 0,
    feedback: {},
    objectives: [],
  };
}

// 1. Rapidly answering 5 questions with flags and navigation coalesces cursors and preserves all 5 answers/flags in order.
let queue: QueuedSave[] = [];
queue = enqueueSave(queue, { qid: "q1", answer: "A" });
queue = enqueueSave(queue, { qid: "q1", flagged: true });
queue = enqueueSave(queue, { cursor: 1 });
queue = enqueueSave(queue, { qid: "q2", answer: "B" });
queue = enqueueSave(queue, { cursor: 2 });
queue = enqueueSave(queue, { qid: "q3", answer: "C" });
queue = enqueueSave(queue, { qid: "q3", flagged: true });
queue = enqueueSave(queue, { cursor: 3 });
queue = enqueueSave(queue, { qid: "q4", answer: "D" });
queue = enqueueSave(queue, { cursor: 4 });
queue = enqueueSave(queue, { qid: "q5", answer: { dose: "2.75" } });

assert.equal(queue.length, 5, "5 distinct questions coalesce into 5 queued writes");
assert.deepEqual(queue[0], { qid: "q1", answer: "A", flagged: true });
assert.deepEqual(queue[1], { qid: "q2", answer: "B" });
assert.deepEqual(queue[2], { qid: "q3", answer: "C", flagged: true });
assert.deepEqual(queue[3], { qid: "q4", answer: "D", cursor: 4 });
assert.deepEqual(queue[4], { qid: "q5", answer: { dose: "2.75" } });

// Cursor move after q5 strips earlier cursor from q4 and attaches to q5
queue = enqueueSave(queue, { cursor: 2 });
assert.equal(queue.length, 5);
assert.equal(queue[3].cursor, undefined);
assert.equal(queue[4].cursor, 2);

// Optimistic overlay immediately reflects all 5 answers, 2 flags, and answered === 5
const base = makeAttempt();
const optimistic = applyOptimisticAttempt(base, queue);
assert.equal(optimistic.answered, 5);
assert.equal(optimistic.answers.q1, "A");
assert.equal(optimistic.answers.q2, "B");
assert.equal(optimistic.answers.q3, "C");
assert.equal(optimistic.answers.q4, "D");
assert.deepEqual(optimistic.answers.q5, { dose: "2.75" });
assert.deepEqual(optimistic.flags, ["q1", "q3"]);
assert.equal(optimistic.cursor, 2);

// 2. Simulate serialized revision-aware draining (0 -> 1 -> 2 -> 3 -> 4 -> 5) without false revision conflicts.
let server = makeAttempt();
const sentRevisions: number[] = [];
for (const item of queue) {
  sentRevisions.push(server.revision);
  const next = applyOptimisticAttempt(server, [item]);
  server = { ...next, revision: server.revision + 1 };
  assert.equal(saveMismatch(server, item), false, `no mismatch for ${item.qid}`);
}
assert.deepEqual(sentRevisions, [0, 1, 2, 3, 4]);
assert.equal(server.revision, 5);
assert.equal(server.answered, 5);
assert.deepEqual(server.flags, ["q1", "q3"]);

// 3. finalSync payloads are never merged with cursor or flagged fields.
let finalQueue: QueuedSave[] = [];
finalQueue = enqueueSave(finalQueue, { qid: "q5", answer: { dose: "1.25" }, finalSync: true });
finalQueue = enqueueSave(finalQueue, { cursor: 4 });
assert.equal(finalQueue.length, 2);
assert.deepEqual(finalQueue[0], { qid: "q5", answer: { dose: "1.25" }, finalSync: true });
assert.deepEqual(finalQueue[1], { cursor: 4 });

// 4. Same-question flag toggle on then off coalesces cleanly to false.
let flagQueue: QueuedSave[] = [];
flagQueue = enqueueSave(flagQueue, { qid: "q1", flagged: true });
flagQueue = enqueueSave(flagQueue, { qid: "q1", flagged: false });
assert.deepEqual(flagQueue, [{ qid: "q1", flagged: false }]);
assert.deepEqual(applyOptimisticAttempt(base, flagQueue).flags, []);

// 5. Cross-device mismatch detection catches unapplied answer or flag.
assert.equal(saveMismatch(makeAttempt(), { qid: "q1", answer: "A" }), true);
assert.equal(saveMismatch(makeAttempt(), { qid: "q1", flagged: true }), true);
assert.equal(saveMismatch(makeAttempt(), { cursor: 3 }), true);

console.log("Exam optimistic sync queue checks passed.");
