import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { gradeAnswer } from "../lib/finals/answers";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/lib/finals/db.ts")) {
      return {
        shortCircuit: true,
        format: "module",
        source:
          "export function db() { throw new Error('Unexpected database call'); } export const config = {}; export class FinalsError extends Error {} export function isFinalsError() { return false; }",
      };
    }
    return nextLoad(url, context);
  },
});
const { applyQuestionCorrections, originalRevision } =
  await import("../lib/finals/question-grading");
import {
  guestAttemptId,
  isSameGuestAttempt,
} from "../lib/finals/guest-import-contract";
import type { AttemptState, Question } from "../lib/finals/types";

const record = {
  id: "f9000000-0000-4000-8000-000000000001",
  course: "pharmacy-practice-iii",
  version: "V1",
  mode: "exam",
  createdAt: 1_000,
  updatedAt: 2_000,
  deadline: 9_000_000,
  submittedAt: null,
};
const state: AttemptState = {
  questionIds: ["q1"],
  answers: { q1: "B" },
  flags: [],
  checked: [],
  cursor: 0,
  requiredFields: { q1: [] },
};
const aliceId = await guestAttemptId("alice", record.id);
const aliceRepeatId = await guestAttemptId("alice", record.id);
const bobId = await guestAttemptId("bob", record.id);
assert.equal(
  aliceId,
  aliceRepeatId,
  "guestAttemptId must be deterministic for the same user and source ID",
);
assert.notEqual(
  aliceId,
  bobId,
  "guestAttemptId must isolate different users sharing a browser UUID",
);
assert.notEqual(
  aliceId,
  record.id,
  "guestAttemptId must not reuse the raw browser UUID",
);
assert.match(
  aliceId,
  /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  "guestAttemptId must format a version-5-style UUID",
);

const row = {
  id: aliceId,
  course: record.course,
  version: record.version,
  mode: record.mode,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  deadline: record.deadline,
  submitted_at: record.submittedAt,
  state: JSON.stringify(state),
};

assert.equal(
  isSameGuestAttempt(row, record, state, aliceId),
  true,
  "identical retries should be acknowledged",
);
assert.equal(
  isSameGuestAttempt({ ...row, id: record.id }, record, state, aliceId),
  false,
  "mismatched targetId must not be acknowledged",
);
assert.equal(
  isSameGuestAttempt({ ...row, id: record.id }, record, state),
  true,
  "omitting targetId preserves default comparison against record.id",
);
assert.equal(
  isSameGuestAttempt({ ...row, deadline: 10_000 }, record, state, aliceId),
  false,
  "an existing deadline must not be replaced or acknowledged as an identical import",
);
assert.equal(
  isSameGuestAttempt(
    { ...row, state: JSON.stringify({ ...state, answers: { q1: "A" } }) },
    record,
    state,
    aliceId,
  ),
  false,
  "changed answers must remain unacknowledged",
);
assert.equal(
  isSameGuestAttempt({ ...row, submitted_at: 3_000 }, record, state, aliceId),
  false,
  "submitted status must match exactly and cannot be inferred from client score",
);
const publicHealth = JSON.parse(
  readFileSync(
    new URL("../data/public-health-policy.json", import.meta.url),
    "utf8",
  ),
);
const phpQuestion = (publicHealth.exams.V1 as Question[]).find(
  ({ id }) => id === "php-v1-q11",
);
assert.ok(phpQuestion, "php-v1-q11 fixture question must exist");
assert.equal(
  originalRevision("public-health-policy", "php-v1-q11"),
  "php-v1-q11-key-c",
);
const phpRepair = await applyQuestionCorrections(
  { user: "alice", course: "public-health-policy" },
  [phpQuestion],
  new Map(),
);
assert.equal(
  phpRepair.revisions["php-v1-q11"],
  "php-v1-q11-key-c",
  "built-in public health repair revision must be recorded before insert",
);
assert.equal(
  phpRepair.questions[0].answer,
  "C",
  "built-in public health repair must replace the answer key",
);
assert.equal(gradeAnswer(phpRepair.questions[0], "C"), true);
assert.equal(gradeAnswer(phpRepair.questions[0], "B"), false);
console.log("Guest import idempotency and built-in repair checks passed.");
