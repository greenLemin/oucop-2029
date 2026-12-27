import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { gradeAnswer } from "../lib/finals/answers";

register("./verify-guest-import-hooks.mjs", import.meta.url);
const { applyQuestionCorrections, originalRevision } = await import("../lib/finals/question-grading");
import { isSameGuestDrill, type GuestDrillIdentity, type StoredGuestDrill } from "../lib/finals/guest-drill-contract";
import { guestAttemptId, isSameGuestAttempt } from "../lib/finals/guest-import-contract";
import { canonicalJson, stableUuidV5 } from "../lib/finals/guest-import-utils";
import { buildLegacyAttemptMigrationStatements } from "../lib/finals/guest-legacy-migration";
import type { Statement } from "../db";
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
  questionIds: ["q1"], answers: { q1: "B" }, flags: [], checked: [], cursor: 0,
  requiredFields: { q1: [] },
};
const aliceId = await guestAttemptId("alice", record.id);
const aliceRepeatId = await guestAttemptId("alice", record.id);
const bobId = await guestAttemptId("bob", record.id);
assert.equal(aliceId, aliceRepeatId, "guestAttemptId must be deterministic for the same user and source ID");
assert.notEqual(aliceId, bobId, "guestAttemptId must isolate different users sharing a browser UUID");
assert.notEqual(aliceId, record.id, "guestAttemptId must not reuse the raw browser UUID");
assert.match(aliceId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  "guestAttemptId must format a version-5-style UUID");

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

assert.equal(isSameGuestAttempt(row, record, state, aliceId), true, "identical retries should be acknowledged");
assert.equal(isSameGuestAttempt({ ...row, id: record.id }, record, state, aliceId), false,
  "mismatched targetId must not be acknowledged");
assert.equal(isSameGuestAttempt({ ...row, id: record.id }, record, state), true,
  "omitting targetId preserves default comparison against record.id");
assert.equal(isSameGuestAttempt({ ...row, deadline: 10_000 }, record, state, aliceId), false,
  "an existing deadline must not be replaced or acknowledged as an identical import");
assert.equal(isSameGuestAttempt({ ...row, state: JSON.stringify({ ...state, answers: { q1: "A" } }) }, record, state, aliceId), false,
  "changed answers must remain unacknowledged");
assert.equal(isSameGuestAttempt({ ...row, submitted_at: 3_000 }, record, state, aliceId), false,
  "submitted status must match exactly and cannot be inferred from client score");
const publicHealth = JSON.parse(readFileSync(new URL("../data/public-health-policy.json", import.meta.url), "utf8"));
const phpQuestion = (publicHealth.exams.V1 as Question[]).find(({ id }) => id === "php-v1-q11");
assert.ok(phpQuestion, "php-v1-q11 fixture question must exist");
assert.equal(originalRevision("public-health-policy", "php-v1-q11"), "php-v1-q11-key-c");
const phpRepair = await applyQuestionCorrections({ user: "alice", course: "public-health-policy" }, [phpQuestion], new Map());
assert.equal(phpRepair.revisions["php-v1-q11"], "php-v1-q11-key-c",
  "built-in public health repair revision must be recorded before insert");
assert.equal(phpRepair.questions[0].answer, "C", "built-in public health repair must replace the answer key");
assert.equal(gradeAnswer(phpRepair.questions[0], "C"), true);
assert.equal(gradeAnswer(phpRepair.questions[0], "B"), false);

// Shared guest-import-utils: stableUuidV5 deterministic byte output
const uuidInput = "alice\0guest-ai-draft-v1\0continuation-token-1";
const refDigest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(uuidInput)));
refDigest[6] = (refDigest[6] & 0x0f) | 0x50;
refDigest[8] = (refDigest[8] & 0x3f) | 0x80;
const refHex = [...refDigest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const expectedUuid = `${refHex.slice(0, 8)}-${refHex.slice(8, 12)}-${refHex.slice(12, 16)}-${refHex.slice(16, 20)}-${refHex.slice(20)}`;
const derivedUuid = await stableUuidV5(uuidInput);
assert.equal(derivedUuid, expectedUuid, "stableUuidV5 must match exact SHA-256 v5-style bitmasked bytes");
assert.equal(await stableUuidV5(uuidInput), derivedUuid, "stableUuidV5 must be deterministic");
assert.match(derivedUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  "stableUuidV5 must format a lowercase v5-style UUID");
assert.equal(await stableUuidV5(`alice\0guest-attempt-v1\0${record.id}`), aliceId,
  "stableUuidV5 must be byte-identical to guestAttemptId for the same input");
assert.notEqual(
  await stableUuidV5("alice\0guest-tutor-chat-v1\0chat-1"),
  await stableUuidV5("bob\0guest-tutor-chat-v1\0chat-1"),
  "stableUuidV5 must isolate distinct users",
);

// Shared guest-import-utils: canonicalJson nested key sorting
assert.equal(canonicalJson(null), "null");
assert.equal(canonicalJson("hello\"world"), '"hello\\"world"');
assert.equal(canonicalJson([3, 1, 2]), "[3,1,2]", "canonicalJson must preserve array order");
assert.equal(
  canonicalJson({ z: 1, a: { d: [2, { b: true, a: null }], c: "ok" } }),
  '{"a":{"c":"ok","d":[2,{"a":null,"b":true}]},"z":1}',
  "canonicalJson must recursively sort object keys",
);
assert.equal(
  canonicalJson({ outer: { second: 2, first: 1 }, list: [{ b: "x", a: "y" }] }),
  canonicalJson({ list: [{ a: "y", b: "x" }], outer: { first: 1, second: 2 } }),
  "canonicalJson must produce identical output regardless of key insertion order",
);

// Shared drill contract: isSameGuestDrill idempotency behavior
const drillRecord: GuestDrillIdentity = {
  id: "f9000000-0000-4000-8000-000000000002",
  course: "pharmacy-practice-iii",
  kind: "catalog",
  title: "Quick Drill",
  mode: "study",
  createdAt: 10_000,
  updatedAt: 20_000,
  deadline: null,
  submittedAt: 20_000,
  answers: { q2: "A", q1: { f2: "10", f1: "5" } },
  flags: ["q1"],
  checked: ["q1", "q2"],
  cursor: 1,
};
const drillState: AttemptState = {
  questionIds: ["q1", "q2"],
  answers: { q2: "A", q1: { f2: "10", f1: "5" } },
  flags: ["q1"],
  checked: ["q1", "q2"],
  cursor: 1,
  requiredFields: { q1: ["f1", "f2"], q2: [] },
  gradingRevisions: { q1: "rev-1" },
};
const reorderedStoredState = {
  cursor: 1,
  checked: ["q1", "q2"],
  flags: ["q1"],
  requiredFields: { q2: [], q1: ["f1", "f2"] },
  answers: { q1: { f1: "5", f2: "10" }, q2: "A" },
  questionIds: ["q1", "q2"],
};
const drillTargetId = await guestAttemptId("alice", drillRecord.id);
const drillRow: StoredGuestDrill = {
  id: drillTargetId,
  course: drillRecord.course,
  version: null,
  custom_exam_id: null,
  title: drillRecord.title,
  mode: drillRecord.mode,
  created_at: drillRecord.createdAt,
  updated_at: drillRecord.updatedAt,
  deadline: drillRecord.deadline,
  submitted_at: drillRecord.submittedAt,
  state: JSON.stringify(reorderedStoredState),
};
assert.equal(isSameGuestDrill(drillRow, drillRecord, drillState, drillTargetId), true,
  "isSameGuestDrill must match equivalent states regardless of key order or gradingRevisions");
assert.equal(isSameGuestDrill({ ...drillRow, id: drillRecord.id }, drillRecord, drillState), true,
  "isSameGuestDrill must default targetId to record.id");
assert.equal(isSameGuestDrill({ ...drillRow, id: drillRecord.id }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject mismatched targetId");
assert.equal(isSameGuestDrill({ ...drillRow, course: "other-course" }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject mismatched course");
assert.equal(isSameGuestDrill({ ...drillRow, version: "V1" }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject rows with non-null version");
assert.equal(isSameGuestDrill({ ...drillRow, custom_exam_id: "exam-1" }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject rows with non-null custom_exam_id");
assert.equal(isSameGuestDrill({ ...drillRow, title: "Different Drill" }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject mismatched title");
assert.equal(isSameGuestDrill({ ...drillRow, state: JSON.stringify({ ...reorderedStoredState, flags: [] }) }, drillRecord, drillState, drillTargetId), false,
  "isSameGuestDrill must reject changed flags");

// Snapshot normalization: ignore correction-mutable fields (answer, rationale, sources) while keeping structural fields strict.
const mcSnapshotQuestion: Question = {
  id: "q1",
  number: 1,
  stem: "Which parameter governs steady-state concentration?",
  options: ["Clearance", "Volume of distribution", "Bioavailability", "Half-life"],
  answer: "A",
  rationale: "Initial rationale",
  objectiveIds: ["obj-1"],
  sources: [{ documentId: "doc-1", page: 1, label: "Slide 1" }],
};
const calcSnapshotQuestion: Question = {
  id: "custom-00000000-0000-4000-8000-000000000001",
  number: 2,
  stem: "Calculate AUC for steady-state concentration 16 mg/L.",
  options: [],
  fields: [{ id: "result", label: "AUC", unit: "mg*h/L", expected: "384.0" }],
  rationale: "AUC = Css * 24",
  objectiveIds: ["obj-2"],
  sources: [{ documentId: "doc-2", page: 2, label: "Formula 2" }],
  calculationSource: { templateId: "vancomycin-continuous-auc", inputs: { steadyConc: 16 } },
};
const snapshotDrillState: AttemptState = {
  ...drillState,
  questionIds: [mcSnapshotQuestion.id, calcSnapshotQuestion.id],
  answers: { [mcSnapshotQuestion.id]: "B", [calcSnapshotQuestion.id]: { result: "384.0" } },
  flags: [],
  checked: [mcSnapshotQuestion.id],
  requiredFields: { [mcSnapshotQuestion.id]: [], [calcSnapshotQuestion.id]: ["result"] },
  snapshot: [mcSnapshotQuestion, calcSnapshotQuestion],
  gradingRevisions: undefined,
};
const snapshotDrillRow: StoredGuestDrill = {
  ...drillRow,
  state: JSON.stringify(snapshotDrillState),
};
const correctedSnapshotState: AttemptState = {
  ...snapshotDrillState,
  snapshot: [
    {
      ...mcSnapshotQuestion,
      answer: "B",
      rationale: "Corrected rationale after review",
      sources: [{ documentId: "doc-1", page: 4, label: "Updated Slide 4" }],
    },
    calcSnapshotQuestion,
  ],
  gradingRevisions: { [mcSnapshotQuestion.id]: "corr-rev-2" },
};
assert.equal(isSameGuestDrill(snapshotDrillRow, drillRecord, correctedSnapshotState, drillTargetId), true,
  "isSameGuestDrill must ignore answer, rationale, and sources changes inside snapshot");
assert.equal(
  isSameGuestDrill(
    snapshotDrillRow,
    drillRecord,
    {
      ...snapshotDrillState,
      snapshot: [
        mcSnapshotQuestion,
        { ...calcSnapshotQuestion, calculationSource: { templateId: "vancomycin-continuous-auc", inputs: { steadyConc: 20 } } },
      ],
    },
    drillTargetId,
  ),
  false,
  "isSameGuestDrill must reject altered calculationSource inputs in snapshot",
);
assert.equal(
  isSameGuestDrill(
    snapshotDrillRow,
    drillRecord,
    {
      ...snapshotDrillState,
      snapshot: [
        mcSnapshotQuestion,
        { ...calcSnapshotQuestion, fields: [{ id: "result", label: "AUC", unit: "mg*h/L", expected: "480.0" }] },
      ],
    },
    drillTargetId,
  ),
  false,
  "isSameGuestDrill must reject altered fields in snapshot",
);
assert.equal(
  isSameGuestDrill(snapshotDrillRow, drillRecord, { ...snapshotDrillState, snapshot: undefined }, drillTargetId),
  false,
  "isSameGuestDrill must reject missing snapshot when stored row has snapshot",
);

// Shared server-only legacy migration SQL helper: guards and bind order for submitted and open attempts
const recordedStatements: Array<{ sql: string; values: unknown[] }> = [];
const mockDatabase = {
  prepare(sql: string) {
    return {
      bind(...values: unknown[]) {
        const entry = { sql, values };
        recordedStatements.push(entry);
        return entry as unknown as Statement;
      },
    } as unknown as Statement;
  },
};

const submittedStatements = buildLegacyAttemptMigrationStatements(mockDatabase, {
  userId: "alice",
  course: "pharmacokinetics",
  legacyId: "legacy-1",
  targetId: "target-1",
  legacyRevision: 2,
  legacyState: "{\"legacy\":true}",
  legacySubmittedAt: 5_000,
  recordSubmittedAt: 5_000,
  score: 14,
  serializedState: "{\"next\":true}",
});
assert.equal(submittedStatements.length, 3);
assert.equal(recordedStatements.length, 3);
assert.match(recordedStatements[0].sql, /review_synced=CASE WHEN review_synced=1 THEN 1 ELSE \? END/);
assert.match(recordedStatements[0].sql, /submitted_at=\?/);
assert.deepEqual(recordedStatements[0].values, [
  "target-1", 14, "{\"next\":true}", 2, "legacy-1", "alice", "pharmacokinetics", 2, "{\"legacy\":true}", 5_000, "target-1",
]);
assert.match(recordedStatements[1].sql, /SET attempt_id=\?/);
assert.match(recordedStatements[1].sql, /submitted_at=\? AND score=\?/);
assert.match(recordedStatements[1].sql, /NOT EXISTS \(SELECT 1 FROM finals_attempts WHERE id=\? AND user_id=\? AND course=\?\)/);
assert.deepEqual(recordedStatements[1].values, [
  "target-1", "alice", "pharmacokinetics", "legacy-1",
  "target-1", "alice", "pharmacokinetics", 3, "{\"next\":true}", 5_000, 14,
  "legacy-1", "alice", "pharmacokinetics",
]);
assert.match(recordedStatements[2].sql, /SET last_submission_id=\?/);
assert.deepEqual(recordedStatements[2].values, recordedStatements[1].values);

recordedStatements.length = 0;
const openStatements = buildLegacyAttemptMigrationStatements(mockDatabase, {
  userId: "alice",
  course: "pharmacokinetics",
  legacyId: "legacy-open",
  targetId: "target-open",
  legacyRevision: 0,
  legacyState: "{\"open\":true}",
  legacySubmittedAt: null,
  recordSubmittedAt: null,
  score: null,
  serializedState: "{\"openNext\":true}",
});
assert.equal(openStatements.length, 3);
assert.match(recordedStatements[0].sql, /submitted_at IS NULL/);
assert.deepEqual(recordedStatements[0].values, [
  "target-open", null, "{\"openNext\":true}", 0, "legacy-open", "alice", "pharmacokinetics", 0, "{\"open\":true}", "target-open",
]);
assert.match(recordedStatements[1].sql, /submitted_at IS NULL AND score IS NULL/);
assert.deepEqual(recordedStatements[1].values, [
  "target-open", "alice", "pharmacokinetics", "legacy-open",
  "target-open", "alice", "pharmacokinetics", 1, "{\"openNext\":true}",
  "legacy-open", "alice", "pharmacokinetics",
]);
assert.deepEqual(recordedStatements[2].values, recordedStatements[1].values);

console.log("Guest import idempotency, shared helper, and built-in repair checks passed.");
