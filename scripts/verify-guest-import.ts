import assert from "node:assert/strict";
import { isSameGuestAttempt } from "../lib/finals/guest-import-contract";
import type { AttemptState } from "../lib/finals/types";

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
  questionIds: ["q1"], answers: { q1: "B" }, flags: [], checked: [], cursor: 0,
  requiredFields: { q1: [] },
};
const row = {
  id: record.id,
  course: record.course,
  version: record.version,
  mode: record.mode,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  deadline: record.deadline,
  submitted_at: record.submittedAt,
  state: JSON.stringify(state),
};

assert.equal(isSameGuestAttempt(row, record, state), true, "identical retries should be acknowledged");
assert.equal(isSameGuestAttempt({ ...row, deadline: 10_000 }, record, state), false,
  "an existing deadline must not be replaced or acknowledged as an identical import");
assert.equal(isSameGuestAttempt({ ...row, state: JSON.stringify({ ...state, answers: { q1: "A" } }) }, record, state), false,
  "changed answers must remain unacknowledged");
assert.equal(isSameGuestAttempt({ ...row, submitted_at: 3_000 }, record, state), false,
  "submitted status must match exactly and cannot be inferred from client score");
console.log("Guest import idempotency checks passed.");
