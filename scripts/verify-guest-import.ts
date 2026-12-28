import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { gradeAnswer } from "../lib/finals/answers";

register("./verify-guest-import-hooks.mjs", import.meta.url);
const { applyQuestionCorrections, originalRevision } = await import("../lib/finals/question-grading");
const { importGuestRecords } = await import("../lib/finals/guest-import");
const { importGuestDrillRecords, MAX_BATCH_REVIEW_SOURCES } = await import("../lib/finals/guest-drill-import");
const { importGuestTutorChats } = await import("../lib/finals/guest-chat-import");
const { drillPool, findCourse } = await import("../lib/finals/catalog");
const { SUBREQUEST_TARGET } = await import("../lib/subrequest-budget");
const { signGuestBuild, signGuestExamArtifact } = await import("../lib/finals/guest-ai");
const { POST: importGuestExamPOST } = await import("../app/api/guest/import-exam/route");
const { POST: importGuestDraftPOST } = await import("../app/api/guest/import-draft/route");
const { postMergeJson } = await import("../lib/finals/guest-merge");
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

// Batched guest drill import subrequest-budget and edge-case verification
{
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(new URL("../drizzle/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = readFileSync(new URL("../drizzle/" + file, import.meta.url), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) {
      sqlite.exec(statement);
    }
  }

  let dbSubrequests = 0;
  const runSql = (sql: string, values: unknown[]) => {
    const stmt = sqlite.prepare(sql);
    const bound = values.map((v) => (v === undefined ? null : v)) as import("node:sqlite").SQLInputValue[];
    if (/^(select|with)\b/i.test(sql.trim()) || /\breturning\b/i.test(sql)) {
      const results = stmt.all(...bound);
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...bound);
    return { results: [], meta: { changes: Number(info.changes ?? 0) }, success: true };
  };

  class MockStatement {
    constructor(readonly sql: string, readonly values: unknown[] = []) {}
    bind(...args: unknown[]) {
      return new MockStatement(this.sql, args);
    }
    async all() {
      dbSubrequests += 1;
      return runSql(this.sql, this.values);
    }
    async run() {
      return this.all();
    }
    async first(column?: string) {
      const row = (await this.all()).results[0] as Record<string, unknown> | undefined;
      return column ? (row?.[column] ?? null) : (row ?? null);
    }
  }

  const countedDb = {
    prepare(sql: string) {
      return new MockStatement(sql);
    },
    async batch(items: MockStatement[]) {
      if (!items.length) return [];
      dbSubrequests += 1;
      sqlite.exec("BEGIN");
      try {
        const out = items.map((item) => runSql(item.sql, item.values));
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const templates = JSON.parse(readFileSync(new URL("../data/calculation-templates.json", import.meta.url), "utf8")) as Array<{
    id: string;
    courseId: string;
    objectiveIds: string[];
  }>;
  const pkQuestions = drillPool(findCourse("pharmacokinetics")!.data).filter(
    (q) => q.answer && !q.fields?.length,
  );
  const ppQuestions = drillPool(findCourse("pharmacy-practice-iii")!.data).filter(
    (q) => q.answer && !q.fields?.length,
  );
  const pkTemplate = templates.find((t) => t.id === "vancomycin-continuous-auc" && t.courseId === "pharmacokinetics");
  assert.ok(pkQuestions.length >= 20, "need at least 20 pharmacokinetics MC questions");
  assert.ok(ppQuestions.length >= 10, "need at least 10 pharmacy-practice-iii MC questions");
  assert.ok(pkTemplate, "need vancomycin-continuous-auc template");

  const globalTarget = globalThis as Record<string, unknown>;
  globalTarget.__verifyGuestImportDb = countedDb;
  try {
    const batchUser = "budget-alice";
    const now = Date.now();
    const correctedQ = pkQuestions[0];
    const correctedAnswer = correctedQ.answer === "A" ? "B" : "A";
    const correctionId = crypto.randomUUID();
    sqlite.prepare(`INSERT INTO finals_question_corrections
      (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
      VALUES (?,'pharmacokinetics',?,?,'original',NULL,?,?, '[]',?)`).run(
      correctionId,
      batchUser,
      correctedQ.id,
      JSON.stringify({ answer: correctedQ.answer, rationale: correctedQ.rationale, sources: correctedQ.sources }),
      JSON.stringify({ answer: correctedAnswer, rationale: "Corrected rationale", sources: [] }),
      now - 10_000,
    );

    // 1. 20-record mixed catalog + calculation batch across 2 courses (submitted & unsubmitted).
    const mixedRecords = [];
    for (let i = 0; i < 20; i++) {
      const id = crypto.randomUUID();
      if (i < 10) {
        const q = pkQuestions[i];
        const submitted = i % 2 === 0;
        const answer = i === 0 ? correctedAnswer : q.answer;
        mixedRecords.push({
          id,
          course: "pharmacokinetics",
          kind: "catalog" as const,
          title: `PK Drill ${i}`,
          mode: "study" as const,
          createdAt: now - 5_000 + i,
          updatedAt: now - 4_000 + i,
          deadline: null,
          submittedAt: submitted ? now - 4_000 + i : null,
          questionIds: [q.id],
          answers: { [q.id]: answer },
          flags: [],
          checked: [q.id],
          cursor: 0,
        });
      } else if (i < 15) {
        const q = ppQuestions[i - 10];
        mixedRecords.push({
          id,
          course: "pharmacy-practice-iii",
          kind: "catalog" as const,
          title: `PP Drill ${i}`,
          mode: "study" as const,
          createdAt: now - 5_000 + i,
          updatedAt: now - 4_000 + i,
          deadline: null,
          submittedAt: now - 4_000 + i,
          questionIds: [q.id],
          answers: { [q.id]: q.answer },
          flags: [],
          checked: [q.id],
          cursor: 0,
        });
      } else {
        const calcId = `custom-${crypto.randomUUID()}`;
        mixedRecords.push({
          id,
          course: "pharmacokinetics",
          kind: "calculation" as const,
          title: `Calc Drill ${i}`,
          mode: "study" as const,
          createdAt: now - 5_000 + i,
          updatedAt: now - 4_000 + i,
          deadline: null,
          submittedAt: i % 2 === 0 ? now - 4_000 + i : null,
          calculations: [{ id: calcId, templateId: pkTemplate.id, inputs: { steadyConc: 16 }, objectiveIds: pkTemplate.objectiveIds }],
          answers: { [calcId]: { result: "384.0" } },
          flags: [],
          checked: [calcId],
          cursor: 0,
        });
      }
    }

    dbSubrequests = 0;
    const mixedResult = await importGuestDrillRecords(batchUser, { version: 1, records: mixedRecords });
    assert.equal(mixedResult.acknowledgedIds.length, 20, "all 20 mixed catalog/calculation drills must be acknowledged");
    assert.equal(Object.keys(mixedResult.attemptIdMap).length, 20, "attemptIdMap must include all 20 acknowledged drills");
    for (const rec of mixedRecords) {
      assert.equal(
        mixedResult.attemptIdMap[rec.id],
        await guestAttemptId(batchUser, rec.id),
        "each acknowledged drill must map to its deterministic guestAttemptId",
      );
    }
    assert.ok(
      dbSubrequests <= 4 && dbSubrequests < SUBREQUEST_TARGET,
      `20-drill mixed catalog/calculation batch used ${dbSubrequests} DB subrequests (expected <= 4, target < ${SUBREQUEST_TARGET})`,
    );
    const correctedTargetId = await guestAttemptId(batchUser, mixedRecords[0].id);
    const correctedStored = sqlite.prepare("SELECT score, state FROM finals_attempts WHERE id=?").get(correctedTargetId) as {
      score: number;
      state: string;
    };
    assert.equal(correctedStored.score, 1, "active course correction must be applied when grading submitted drills");
    assert.equal(JSON.parse(correctedStored.state).gradingRevisions[correctedQ.id], correctionId);

    // 2. 20-record review batch referencing 15 unique sources per drill (derivedId, raw fallback,
    //    derivedId precedence over raw sourceId, and custom-exam-backed sources without snapshot).
    const insertAttempt = sqlite.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,?,?,?,?, ?,?,NULL,?,1,0,?,1)`);
    const insertCustomExam = sqlite.prepare(`INSERT INTO finals_custom_exams
      (id,user_id,course,title,status,state,updated_at,revision,lease,lease_until)
      VALUES (?,?,?,?,'ready',?,?,0,NULL,0)`);

    // Create 15 PK sources:
    //   0..11: derivedId-stored snapshot sources
    //   12: raw sourceId legacy fallback source
    //   13: BOTH derivedId and raw sourceId exist -> derivedId MUST win
    //   14: custom-exam-backed source WITHOUT state.snapshot
    const pkSourceIds: string[] = [];
    const pkSourceQuestionIds: string[] = [];
    for (let s = 0; s < 15; s++) {
      const sourceId = crypto.randomUUID();
      const derivedId = await guestAttemptId(batchUser, sourceId);
      const q = pkQuestions[s];
      pkSourceIds.push(sourceId);
      pkSourceQuestionIds.push(q.id);
      const qSnapshot = { ...q, number: 1 };
      const attemptState: AttemptState = {
        questionIds: [q.id],
        answers: { [q.id]: q.answer! },
        flags: [],
        checked: [q.id],
        cursor: 0,
        requiredFields: { [q.id]: [] },
        snapshot: [qSnapshot],
      };
      if (s < 12) {
        insertAttempt.run(derivedId, batchUser, "pharmacokinetics", null, null, `Src ${s}`, "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(attemptState));
      } else if (s === 12) {
        insertAttempt.run(sourceId, batchUser, "pharmacokinetics", null, null, "Raw Fallback Src", "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(attemptState));
      } else if (s === 13) {
        // derivedId has stem marker "DERIVED-PRECEDENCE", raw sourceId has "RAW-LOSER"
        const derivedState: AttemptState = { ...attemptState, snapshot: [{ ...qSnapshot, stem: "DERIVED-PRECEDENCE" }] };
        const rawState: AttemptState = { ...attemptState, snapshot: [{ ...qSnapshot, stem: "RAW-LOSER" }] };
        insertAttempt.run(derivedId, batchUser, "pharmacokinetics", null, null, "Derived Winner", "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(derivedState));
        insertAttempt.run(sourceId, batchUser, "pharmacokinetics", null, null, "Raw Loser", "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(rawState));
      } else {
        const customExamId = crypto.randomUUID();
        const customQ: Question = {
          id: `custom-${crypto.randomUUID()}`,
          number: 1,
          stem: "Custom exam batched review question",
          options: ["Option A", "Option B", "Option C", "Option D"],
          answer: "B",
          rationale: "Custom rationale",
          objectiveIds: [],
          sources: [],
        };
        pkSourceQuestionIds[s] = customQ.id;
        insertCustomExam.run(
          customExamId,
          batchUser,
          "pharmacokinetics",
          "Custom Exam Source",
          JSON.stringify({ settings: {}, questions: [customQ], stalls: 0, issue: null }),
          now - 24_000,
        );
        const customAttemptState: AttemptState = {
          questionIds: [customQ.id],
          answers: { [customQ.id]: "B" },
          flags: [],
          checked: [customQ.id],
          cursor: 0,
          requiredFields: { [customQ.id]: [] },
        };
        insertAttempt.run(derivedId, batchUser, "pharmacokinetics", null, customExamId, "Custom Attempt", "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(customAttemptState));
      }
    }

    // Also add 5 pharmacy-practice-iii sources so the 20-record review batch spans multiple courses.
    const ppSourceIds: string[] = [];
    const ppSourceQuestionIds: string[] = [];
    for (let s = 0; s < 5; s++) {
      const sourceId = crypto.randomUUID();
      const derivedId = await guestAttemptId(batchUser, sourceId);
      const q = ppQuestions[s];
      ppSourceIds.push(sourceId);
      ppSourceQuestionIds.push(q.id);
      const attemptState: AttemptState = {
        questionIds: [q.id],
        answers: { [q.id]: q.answer! },
        flags: [],
        checked: [q.id],
        cursor: 0,
        requiredFields: { [q.id]: [] },
        snapshot: [{ ...q, number: 1 }],
      };
      insertAttempt.run(derivedId, batchUser, "pharmacy-practice-iii", null, null, `PP Src ${s}`, "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(attemptState));
    }

    const reviewBatch = [];
    for (let i = 0; i < 20; i++) {
      const isPk = i < 15;
      const sourceIds = isPk ? pkSourceIds : ppSourceIds;
      const questionIds = isPk ? pkSourceQuestionIds : ppSourceQuestionIds;
      const answers: Record<string, "A" | "B" | "C" | "D" | "E"> = {};
      if (isPk) {
        answers[pkSourceQuestionIds[0]] = correctedAnswer;
        answers[pkSourceQuestionIds[14]] = "B";
      } else {
        answers[ppSourceQuestionIds[0]] = ppQuestions[0].answer!;
      }
      reviewBatch.push({
        id: crypto.randomUUID(),
        course: isPk ? "pharmacokinetics" : "pharmacy-practice-iii",
        kind: "review" as const,
        title: `Review Batch ${i}`,
        mode: "study" as const,
        createdAt: now - 3_000 + i,
        updatedAt: now - 2_000 + i,
        deadline: null,
        submittedAt: i % 2 === 0 ? now - 2_000 + i : null,
        questionIds,
        reviewSources: sourceIds,
        answers,
        flags: [],
        checked: [questionIds[0]],
        cursor: 0,
      });
    }

    dbSubrequests = 0;
    const reviewResult = await importGuestDrillRecords(batchUser, { version: 1, records: reviewBatch });
    assert.equal(reviewResult.acknowledgedIds.length, 20, "all 20 review drills must be acknowledged");
    assert.ok(
      dbSubrequests <= 6 && dbSubrequests < SUBREQUEST_TARGET,
      `20-drill review batch (15 sources/drill + custom exam + 2 courses) used ${dbSubrequests} DB subrequests (expected <= 6, target < ${SUBREQUEST_TARGET})`,
    );

    // Verify derivedId precedence and correction application on both submitted (i=0) and unsubmitted (i=1) review drills.
    for (const idx of [0, 1]) {
      const target = await guestAttemptId(batchUser, reviewBatch[idx].id);
      const stored = sqlite.prepare("SELECT score, state FROM finals_attempts WHERE id=?").get(target) as {
        score: number | null;
        state: string;
      };
      const parsedState = JSON.parse(stored.state) as AttemptState;
      assert.equal(parsedState.snapshot?.[13]?.stem, "DERIVED-PRECEDENCE", "derivedId must take precedence over raw sourceId");
      assert.equal(parsedState.snapshot?.[0]?.answer, correctedAnswer, "course correction must apply to snapshot for both submitted and unsubmitted review drills");
      if (idx === 0) assert.equal(stored.score, 2);
      else assert.equal(stored.score, null);
    }

    // 3. Unsubmitted derivedId must reject with 422 even when a submitted raw sourceId also exists.
    const unsubmittedSourceId = crypto.randomUUID();
    const unsubmittedDerivedId = await guestAttemptId(batchUser, unsubmittedSourceId);
    const unsubQ = pkQuestions[1];
    const unsubState: AttemptState = {
      questionIds: [unsubQ.id],
      answers: { [unsubQ.id]: unsubQ.answer! },
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: { [unsubQ.id]: [] },
      snapshot: [{ ...unsubQ, number: 1 }],
    };
    insertAttempt.run(unsubmittedDerivedId, batchUser, "pharmacokinetics", null, null, "Open Derived", "study", now - 20_000, now - 19_000, null, JSON.stringify(unsubState));
    insertAttempt.run(unsubmittedSourceId, batchUser, "pharmacokinetics", null, null, "Submitted Raw", "study", now - 20_000, now - 19_000, now - 19_000, JSON.stringify(unsubState));
    await assert.rejects(
      () => importGuestDrillRecords(batchUser, {
        version: 1,
        records: [{
          id: crypto.randomUUID(),
          course: "pharmacokinetics",
          kind: "review",
          title: "Unsubmitted source review",
          mode: "study",
          createdAt: now - 1_000,
          updatedAt: now - 500,
          deadline: null,
          submittedAt: now - 500,
          questionIds: [unsubQ.id],
          reviewSources: [unsubmittedSourceId],
          answers: { [unsubQ.id]: unsubQ.answer! },
          flags: [],
          checked: [],
          cursor: 0,
        }],
      }),
      (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && (error as { status: number }).status === 422),
      "unsubmitted derivedId must reject with 422 instead of falling back to raw sourceId",
    );

    // 4. Partial acknowledgment on legacy conflict within a multi-record batch.
    const conflictRecordId = crypto.randomUUID();
    const okRecordId1 = crypto.randomUUID();
    const okRecordId2 = crypto.randomUUID();
    const conflictQ = pkQuestions[2];
    const conflictState: AttemptState = {
      questionIds: [conflictQ.id],
      answers: { [conflictQ.id]: conflictQ.answer === "A" ? "B" : "A" },
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: { [conflictQ.id]: [] },
    };
    insertAttempt.run(conflictRecordId, batchUser, "pharmacokinetics", null, null, "Legacy Conflict", "study", now - 5_000, now - 4_000, now - 4_000, JSON.stringify(conflictState));
    dbSubrequests = 0;
    const partialRes = await importGuestDrillRecords(batchUser, {
      version: 1,
      records: [
        {
          id: okRecordId1, course: "pharmacokinetics", kind: "catalog", title: "OK 1", mode: "study",
          createdAt: now - 5_000, updatedAt: now - 4_000, deadline: null, submittedAt: now - 4_000,
          questionIds: [conflictQ.id], answers: { [conflictQ.id]: conflictQ.answer! }, flags: [], checked: [], cursor: 0,
        },
        {
          id: conflictRecordId, course: "pharmacokinetics", kind: "catalog", title: "Legacy Conflict", mode: "study",
          createdAt: now - 5_000, updatedAt: now - 4_000, deadline: null, submittedAt: now - 4_000,
          questionIds: [conflictQ.id], answers: { [conflictQ.id]: conflictQ.answer! }, flags: [], checked: [], cursor: 0,
        },
        {
          id: okRecordId2, course: "pharmacokinetics", kind: "catalog", title: "OK 2", mode: "study",
          createdAt: now - 5_000, updatedAt: now - 4_000, deadline: null, submittedAt: now - 4_000,
          questionIds: [conflictQ.id], answers: { [conflictQ.id]: conflictQ.answer! }, flags: [], checked: [], cursor: 0,
        },
      ],
    });
    assert.deepEqual(partialRes.acknowledgedIds, [okRecordId1, okRecordId2],
      "legacy conflict must allow non-conflicting records in the same batch to be acknowledged");
    assert.deepEqual(partialRes.attemptIdMap, {
      [okRecordId1]: await guestAttemptId(batchUser, okRecordId1),
      [okRecordId2]: await guestAttemptId(batchUser, okRecordId2),
    }, "attemptIdMap must include only acknowledged drills and omit conflicted records");
    assert.ok(dbSubrequests <= 4, `partial conflict batch used ${dbSubrequests} DB subrequests`);

    // 5. Multi-record review batch exceeding MAX_BATCH_REVIEW_SOURCES rejects with HTTP 422 before querying DB,
    //    while a single review drill with 15 unique sources still succeeds.
    assert.ok(MAX_BATCH_REVIEW_SOURCES >= 15, "server cap must always allow a single 15-source review drill");
    const extraSourceIds = Array.from({ length: 6 }, () => crypto.randomUUID());
    const oversizedRecords = [
      {
        id: crypto.randomUUID(),
        course: "pharmacokinetics",
        kind: "review" as const,
        title: "Oversized Batch Part 1",
        mode: "study" as const,
        createdAt: now - 2_000,
        updatedAt: now - 1_000,
        deadline: null,
        submittedAt: now - 1_000,
        questionIds: pkSourceQuestionIds,
        reviewSources: pkSourceIds,
        answers: { [pkSourceQuestionIds[0]]: correctedAnswer },
        flags: [],
        checked: [],
        cursor: 0,
      },
      {
        id: crypto.randomUUID(),
        course: "pharmacokinetics",
        kind: "review" as const,
        title: "Oversized Batch Part 2",
        mode: "study" as const,
        createdAt: now - 2_000,
        updatedAt: now - 1_000,
        deadline: null,
        submittedAt: now - 1_000,
        questionIds: pkQuestions.slice(0, extraSourceIds.length).map((q) => q.id),
        reviewSources: extraSourceIds,
        answers: {},
        flags: [],
        checked: [],
        cursor: 0,
      },
    ];
    dbSubrequests = 0;
    await assert.rejects(
      () => importGuestDrillRecords(batchUser, { version: 1, records: oversizedRecords }),
      (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && (error as { status: number }).status === 422),
      "multi-record batch with > MAX_BATCH_REVIEW_SOURCES unique review sources must reject with HTTP 422",
    );
    assert.equal(dbSubrequests, 0, "oversized review batch must reject before issuing any database queries");

    dbSubrequests = 0;
    const single15Res = await importGuestDrillRecords(batchUser, { version: 1, records: [oversizedRecords[0]] });
    assert.deepEqual(single15Res.acknowledgedIds, [oversizedRecords[0].id],
      "single review drill with 15 unique sources must always be permitted");
    assert.ok(dbSubrequests < SUBREQUEST_TARGET, `single 15-source review drill used ${dbSubrequests} DB subrequests`);

    // 6. Premade exam import returns attemptIdMap for acknowledged records and omits conflicted legacy records.
    const premadeOkId = crypto.randomUUID();
    const premadeConflictId = crypto.randomUUID();
    const pkExamV1 = findCourse("pharmacokinetics")!.data.exams.V1;
    const premadeQ = pkExamV1[0]!;
    const premadeConflictState: AttemptState = {
      questionIds: pkExamV1.map(({ id }) => id),
      answers: { [premadeQ.id]: premadeQ.answer === "A" ? "B" : "A" },
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: Object.fromEntries(pkExamV1.map(({ id, fields }) => [id, fields?.map(({ id: f }) => f) ?? []])),
    };
    insertAttempt.run(
      premadeConflictId,
      batchUser,
      "pharmacokinetics",
      "V1",
      null,
      "Practice Final V1",
      "exam",
      now - 5_000,
      now - 4_000,
      now - 4_000,
      JSON.stringify(premadeConflictState),
    );
    const premadeRes = await importGuestRecords(batchUser, {
      version: 1,
      records: [
        {
          id: premadeOkId,
          course: "pharmacokinetics",
          version: "V1",
          mode: "exam",
          createdAt: now - 5_000,
          updatedAt: now - 4_000,
          deadline: null,
          submittedAt: now - 4_000,
          answers: { [premadeQ.id]: premadeQ.answer! },
          flags: [],
          checked: [],
          cursor: 0,
        },
        {
          id: premadeConflictId,
          course: "pharmacokinetics",
          version: "V1",
          mode: "exam",
          createdAt: now - 5_000,
          updatedAt: now - 4_000,
          deadline: null,
          submittedAt: now - 4_000,
          answers: { [premadeQ.id]: premadeQ.answer! },
          flags: [],
          checked: [],
          cursor: 0,
        },
      ],
    });
    const premadeOkTargetId = await guestAttemptId(batchUser, premadeOkId);
    assert.deepEqual(premadeRes.acknowledgedIds, [premadeOkId]);
    assert.deepEqual(premadeRes.attemptIdMap, { [premadeOkId]: premadeOkTargetId });

    // 7. Server-side guest tutor chat import remaps raw explanation.attemptId via guestAttemptId when derived attempt exists.
    const alreadyRemappedAIId = crypto.randomUUID();
    const missingGuestAttemptId = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const msg1Id = crypto.randomUUID();
    const msg2Id = crypto.randomUUID();
    const msg3Id = crypto.randomUUID();
    const chatRes = await importGuestTutorChats(batchUser, [
      {
        id: chatId,
        course: "pharmacokinetics",
        title: "Exam explanation",
        createdAt: now - 2_000,
        updatedAt: now - 1_000,
        messages: [
          {
            id: msg1Id,
            role: "tutor",
            text: "Premade explanation",
            mode: "explain",
            explanation: { attemptId: premadeOkId, qid: premadeQ.id },
          },
          {
            id: msg2Id,
            role: "tutor",
            text: "Already remapped AI explanation",
            mode: "explain",
            explanation: { attemptId: alreadyRemappedAIId, qid: premadeQ.id },
          },
          {
            id: msg3Id,
            role: "tutor",
            text: "Missing attempt explanation",
            mode: "explain",
            explanation: { attemptId: missingGuestAttemptId, qid: premadeQ.id },
          },
        ],
      },
    ]);
    assert.deepEqual(chatRes.acknowledgedIds, [chatId], "remapped tutor chat must be acknowledged");
    const storedChatId = await stableUuidV5(`${batchUser}\0guest-tutor-chat-v1\0${chatId}`);
    const storedChat = sqlite.prepare("SELECT messages FROM finals_chats WHERE id=?").get(storedChatId) as { messages: string };
    const storedMessages = JSON.parse(storedChat.messages) as Array<{ id: string; explanation?: { attemptId: string; qid: string } }>;
    assert.equal(
      storedMessages.find((m) => m.id === msg1Id)?.explanation?.attemptId,
      premadeOkTargetId,
      "raw guest premade attemptId must be remapped to derived guestAttemptId when that attempt exists for the user",
    );
    assert.equal(
      storedMessages.find((m) => m.id === msg2Id)?.explanation?.attemptId,
      alreadyRemappedAIId,
      "already remapped AI attemptId must remain untouched",
    );
    assert.equal(
      storedMessages.find((m) => m.id === msg3Id)?.explanation?.attemptId,
      missingGuestAttemptId,
      "unmapped attemptId without an existing derived attempt must remain untouched",
    );
  } finally {
    delete globalTarget.__verifyGuestImportDb;
  }
}

// Atomic single-batch guest exam & draft import, pre-write 422 validation, owned retries, and 409 conflict checks
{
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(new URL("../drizzle/", import.meta.url)).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = readFileSync(new URL("../drizzle/" + file, import.meta.url), "utf8");
    for (const statement of sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)) {
      sqlite.exec(statement);
    }
  }
  sqlite.exec("ALTER TABLE finals_custom_exams ADD COLUMN summary_json text");
  sqlite.exec("ALTER TABLE finals_custom_exams ADD COLUMN dedup_json text");

  let batchCalls = 0;
  let singleQueryCalls = 0;
  const runSql = (sql: string, values: unknown[]) => {
    const stmt = sqlite.prepare(sql);
    const bound = values.map((v) => (v === undefined ? null : v)) as import("node:sqlite").SQLInputValue[];
    if (/^(select|with)\b/i.test(sql.trim()) || /\breturning\b/i.test(sql)) {
      const results = stmt.all(...bound);
      return { results, meta: { changes: results.length }, success: true };
    }
    const info = stmt.run(...bound);
    return { results: [], meta: { changes: Number(info.changes ?? 0) }, success: true };
  };

  class RouteMockStatement {
    constructor(readonly sql: string, readonly values: unknown[] = []) {}
    bind(...args: unknown[]) {
      return new RouteMockStatement(this.sql, args);
    }
    async all() {
      singleQueryCalls += 1;
      return runSql(this.sql, this.values);
    }
    async run() {
      return this.all();
    }
    async first(column?: string) {
      const row = (await this.all()).results[0] as Record<string, unknown> | undefined;
      return column ? (row?.[column] ?? null) : (row ?? null);
    }
  }

  const routeDb = {
    prepare(sql: string) {
      return new RouteMockStatement(sql);
    },
    async batch(items: RouteMockStatement[]) {
      if (!items.length) return [];
      batchCalls += 1;
      sqlite.exec("BEGIN");
      try {
        const out = items.map((item) => runSql(item.sql, item.values));
        sqlite.exec("COMMIT");
        return out;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  };

  const pkCatalog = findCourse("pharmacokinetics")!;
  const pkQuestions = drillPool(pkCatalog.data)
    .filter((q) => q.answer && !q.fields?.length && q.objectiveIds.length > 0)
    .slice(0, 2)
    .map((q, idx) => ({ ...q, number: idx + 1 }));
  assert.equal(pkQuestions.length, 2, "need 2 pharmacokinetics MC questions with objectives");
  const objectiveIds = [...new Set(pkQuestions.flatMap((q) => q.objectiveIds))];
  const now = Date.now();

  const globalTarget = globalThis as Record<string, unknown>;
  globalTarget.__verifyGuestImportDb = routeDb;
  globalTarget.__verifyGuestImportConfig = { FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key-32-bytes!!" };
  globalTarget.__verifyGuestImportUser = { userId: "alice" };

  const makePost = (path: string, body: unknown) =>
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      },
      body: JSON.stringify(body),
    });

  try {
    const artifactId = crypto.randomUUID();
    const examSettings = {
      total: pkQuestions.length,
      multipleChoice: pkQuestions.length,
      calculations: 0,
      mode: "exam" as const,
      minutes: 30,
      focus: { kind: "objectives" as const, ids: objectiveIds },
    };
    const artifactToken = await signGuestExamArtifact({
      version: 1,
      kind: "p2-finals-guest-exam",
      id: artifactId,
      course: "pharmacokinetics",
      createdAt: now - 60_000,
      title: "Atomic Guest AI Exam",
      settings: examSettings,
      questions: pkQuestions,
    });

    const makeAttempt = (overrides: Record<string, unknown> = {}) => ({
      id: crypto.randomUUID(),
      guestAIId: artifactId,
      mode: "exam" as const,
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      deadline: now + 30 * 60_000,
      submittedAt: now - 5_000,
      answers: { [pkQuestions[0].id]: pkQuestions[0].answer! },
      flags: [],
      checked: [],
      cursor: 0,
      ...overrides,
    });

    // 1. Invalid attempt returns 422 before any DB write (zero rows in finals_custom_exams & finals_attempts).
    batchCalls = 0;
    singleQueryCalls = 0;
    const validAttempt1 = makeAttempt();
    const invalidAttempt = makeAttempt({ guestAIId: crypto.randomUUID() });
    const invalidRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: artifactToken,
      attempts: [validAttempt1, invalidAttempt],
    }));
    assert.equal(invalidRes.status, 422, "malformed attempt must return HTTP 422");
    assert.equal(batchCalls, 0, "invalid attempt must fail before any database.batch call");
    assert.equal(singleQueryCalls, 0, "invalid attempt must fail before any standalone DB query");
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS total FROM finals_custom_exams").get() as { total: number }).total,
      0,
      "invalid attempt must leave zero rows in finals_custom_exams",
    );
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS total FROM finals_attempts").get() as { total: number }).total,
      0,
      "invalid attempt must leave zero rows in finals_attempts",
    );

    // 2. Valid import-exam executes a single database.batch call (and zero standalone queries).
    batchCalls = 0;
    singleQueryCalls = 0;
    const validAttempt2 = makeAttempt();
    const firstImportRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: artifactToken,
      attempts: [validAttempt1, validAttempt2],
    }));
    assert.equal(firstImportRes.status, 201, `expected 201, got ${firstImportRes.status}`);
    assert.equal(batchCalls, 1, "POST /api/guest/import-exam must execute exactly one database.batch call");
    assert.equal(singleQueryCalls, 0, "POST /api/guest/import-exam must not execute standalone DB queries");
    const firstImportBody = await firstImportRes.json() as {
      exam: { id: string; artifactId: string; title: string; course: string; status: string };
      acknowledgedArtifactIds: string[];
      acknowledgedIds: string[];
      attemptIdMap: Record<string, string>;
    };
    assert.deepEqual(firstImportBody.acknowledgedArtifactIds, [artifactId]);
    assert.deepEqual(firstImportBody.acknowledgedIds, [validAttempt1.id, validAttempt2.id]);
    assert.equal(Object.keys(firstImportBody.attemptIdMap).length, 2);

    // 3. Retry after renaming/mutating the saved exam and progressing an already-merged attempt returns 201,
    //    imports unmerged attempts, and acknowledges already-merged attempts in a single batch.
    sqlite.prepare("UPDATE finals_custom_exams SET title = ?, state = ? WHERE id = ?")
      .run("Renamed In Account", JSON.stringify({ mutated: true }), firstImportBody.exam.id);
    const attempt1TargetId = firstImportBody.attemptIdMap[validAttempt1.id];
    sqlite.prepare("UPDATE finals_attempts SET title = ?, updated_at = ?, state = ? WHERE id = ?")
      .run("Renamed In Account", now - 1_000, JSON.stringify({ progressed: true }), attempt1TargetId);

    const validAttempt3 = makeAttempt();
    batchCalls = 0;
    singleQueryCalls = 0;
    const retryExamRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: artifactToken,
      attempts: [validAttempt1, validAttempt3],
    }));
    assert.equal(retryExamRes.status, 201, "owned exam retry after rename/state mutation must return 201");
    assert.equal(batchCalls, 1, "retried POST /api/guest/import-exam must execute a single database.batch call");
    assert.equal(singleQueryCalls, 0);
    const retryExamBody = await retryExamRes.json() as typeof firstImportBody;
    assert.equal(retryExamBody.exam.id, firstImportBody.exam.id);
    assert.deepEqual(retryExamBody.acknowledgedArtifactIds, [artifactId]);
    assert.deepEqual(retryExamBody.acknowledgedIds, [validAttempt1.id, validAttempt3.id]);
    assert.equal(retryExamBody.attemptIdMap[validAttempt1.id], attempt1TargetId);
    assert.ok(retryExamBody.attemptIdMap[validAttempt3.id]);
    const storedAttempt1AfterRetry = sqlite.prepare("SELECT state FROM finals_attempts WHERE id = ?").get(attempt1TargetId) as { state: string };
    assert.equal(storedAttempt1AfterRetry.state, JSON.stringify({ progressed: true }),
      "retried import must preserve already-progressed attempt state");
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS total FROM finals_attempts WHERE custom_exam_id = ?").get(firstImportBody.exam.id) as { total: number }).total,
      3,
      "unmerged attempt3 must be inserted without duplicating existing attempts",
    );

    // 3b. Attempt parity regression tests on POST /api/guest/import-exam:
    //     exact retries acknowledge; newer local progress, newly submitted local retries,
    //     same-timestamp diverged state, and malformed stored state are NOT acknowledged.
    const parityArtifactId = crypto.randomUUID();
    const parityArtifactToken = await signGuestExamArtifact({
      version: 1,
      kind: "p2-finals-guest-exam",
      id: parityArtifactId,
      course: "pharmacokinetics",
      createdAt: now - 60_000,
      title: "Parity Guest AI Exam",
      settings: examSettings,
      questions: pkQuestions,
    });
    const makeParityAttempt = (overrides: Record<string, unknown> = {}) =>
      makeAttempt({ guestAIId: parityArtifactId, ...overrides });

    const baseDraft = makeParityAttempt({
      createdAt: now - 20_000,
      updatedAt: now - 15_000,
      submittedAt: null,
      answers: { [pkQuestions[0].id]: pkQuestions[0].answer! },
      flags: [pkQuestions[1].id, pkQuestions[0].id],
      checked: [pkQuestions[1].id, pkQuestions[0].id],
      cursor: 0,
    });
    const exactRetryBase = makeParityAttempt({
      createdAt: now - 20_000,
      updatedAt: now - 15_000,
      submittedAt: now - 15_000,
      answers: { [pkQuestions[1].id]: pkQuestions[1].answer!, [pkQuestions[0].id]: pkQuestions[0].answer! },
      flags: [pkQuestions[1].id, pkQuestions[0].id],
      checked: [pkQuestions[1].id, pkQuestions[0].id],
      cursor: 1,
    });
    const paritySeedRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [baseDraft, exactRetryBase],
    }));
    assert.equal(paritySeedRes.status, 201);
    const paritySeedBody = await paritySeedRes.json() as typeof firstImportBody;
    assert.deepEqual(paritySeedBody.acknowledgedIds, [baseDraft.id, exactRetryBase.id]);
    const baseDraftTargetId = paritySeedBody.attemptIdMap[baseDraft.id];
    const exactRetryTargetId = paritySeedBody.attemptIdMap[exactRetryBase.id];

    // 3b-i. Exact retry (with reordered answers/flags/checked) acknowledges in a single batch.
    batchCalls = 0;
    singleQueryCalls = 0;
    const exactRetryRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [{
        ...exactRetryBase,
        answers: { [pkQuestions[0].id]: pkQuestions[0].answer!, [pkQuestions[1].id]: pkQuestions[1].answer! },
        flags: [pkQuestions[0].id, pkQuestions[1].id],
        checked: [pkQuestions[0].id, pkQuestions[1].id],
      }],
    }));
    assert.equal(exactRetryRes.status, 201, "exact retry must return 201");
    assert.equal(batchCalls, 1, "exact retry must execute a single database.batch call");
    assert.equal(singleQueryCalls, 0);
    const exactRetryBody = await exactRetryRes.json() as typeof firstImportBody;
    assert.deepEqual(exactRetryBody.acknowledgedIds, [exactRetryBase.id], "exact retry must be acknowledged");
    assert.equal(exactRetryBody.attemptIdMap[exactRetryBase.id], exactRetryTargetId);

    // 3b-ii. Newer local progress omits stale attempt from acknowledgedIds/attemptIdMap while unaffected attempt succeeds.
    const newerLocalProgress = {
      ...baseDraft,
      updatedAt: now - 10_000,
      answers: { [pkQuestions[0].id]: pkQuestions[0].answer!, [pkQuestions[1].id]: pkQuestions[1].answer! },
      cursor: 1,
    };
    const unaffectedAttempt = makeParityAttempt();
    batchCalls = 0;
    singleQueryCalls = 0;
    const newerProgressRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [newerLocalProgress, unaffectedAttempt],
    }));
    assert.equal(newerProgressRes.status, 201, "batch with newer local progress must still return 201");
    assert.equal(batchCalls, 1);
    assert.equal(singleQueryCalls, 0);
    const newerProgressBody = await newerProgressRes.json() as typeof firstImportBody;
    assert.deepEqual(
      newerProgressBody.acknowledgedIds,
      [unaffectedAttempt.id],
      "newer local progress must not be acknowledged, while unaffected attempt in same batch must be acknowledged",
    );
    assert.equal(newerProgressBody.attemptIdMap[baseDraft.id], undefined, "unacknowledged attempt must be omitted from attemptIdMap");
    assert.ok(newerProgressBody.attemptIdMap[unaffectedAttempt.id]);

    // 3b-iii. Newly submitted local retry must not be acknowledged against an unsubmitted server draft
    //         (both when server draft is older and when server draft has a strictly newer updated_at).
    const newlySubmittedRetry = {
      ...baseDraft,
      updatedAt: now - 8_000,
      submittedAt: now - 8_000,
      answers: { [pkQuestions[0].id]: pkQuestions[0].answer!, [pkQuestions[1].id]: pkQuestions[1].answer! },
    };
    const newlySubmittedRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [newlySubmittedRetry],
    }));
    assert.equal(newlySubmittedRes.status, 201);
    const newlySubmittedBody = await newlySubmittedRes.json() as typeof firstImportBody;
    assert.deepEqual(
      newlySubmittedBody.acknowledgedIds,
      [],
      "newly submitted local retry must not be acknowledged against an older unsubmitted server draft",
    );
    assert.equal(newlySubmittedBody.attemptIdMap[baseDraft.id], undefined);

    sqlite.prepare("UPDATE finals_attempts SET updated_at = ?, submitted_at = NULL WHERE id = ?")
      .run(now - 2_000, baseDraftTargetId);
    const submittedAgainstNewerDraftRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [newlySubmittedRetry],
    }));
    assert.equal(submittedAgainstNewerDraftRes.status, 201);
    const submittedAgainstNewerDraftBody = await submittedAgainstNewerDraftRes.json() as typeof firstImportBody;
    assert.deepEqual(
      submittedAgainstNewerDraftBody.acknowledgedIds,
      [],
      "submitted local retry must not be acknowledged when strictly newer server row is unsubmitted",
    );
    assert.equal(submittedAgainstNewerDraftBody.attemptIdMap[baseDraft.id], undefined);

    // 3b-iv. Same-timestamp diverged state must not be acknowledged.
    const divergedSameTimestamp = {
      ...exactRetryBase,
      cursor: 0,
      flags: [pkQuestions[0].id],
    };
    const divergedRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [divergedSameTimestamp],
    }));
    assert.equal(divergedRes.status, 201);
    const divergedBody = await divergedRes.json() as typeof firstImportBody;
    assert.deepEqual(divergedBody.acknowledgedIds, [], "same-timestamp diverged state must not be acknowledged");
    assert.equal(divergedBody.attemptIdMap[exactRetryBase.id], undefined);

    // 3b-v. Malformed or non-canonical JSON in stored.state must return 201 and omit from acknowledgment (no 500).
    sqlite.prepare("UPDATE finals_attempts SET state = ? WHERE id = ?").run("{malformed-json", exactRetryTargetId);
    const malformedStateRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [exactRetryBase],
    }));
    assert.equal(malformedStateRes.status, 201, "malformed stored.state must not throw 500");
    const malformedStateBody = await malformedStateRes.json() as typeof firstImportBody;
    assert.deepEqual(malformedStateBody.acknowledgedIds, [], "malformed stored.state must not be acknowledged");
    assert.equal(malformedStateBody.attemptIdMap[exactRetryBase.id], undefined);

    sqlite.prepare("UPDATE finals_attempts SET state = ? WHERE id = ?").run(JSON.stringify({ invalid: true }), exactRetryTargetId);
    const nonCanonicalStateRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: parityArtifactToken,
      attempts: [exactRetryBase],
    }));
    assert.equal(nonCanonicalStateRes.status, 201, "non-canonical stored.state must not throw 500");
    const nonCanonicalStateBody = await nonCanonicalStateRes.json() as typeof firstImportBody;
    assert.deepEqual(nonCanonicalStateBody.acknowledgedIds, [], "non-canonical stored.state must not be acknowledged");
    assert.equal(nonCanonicalStateBody.attemptIdMap[exactRetryBase.id], undefined);

    // 4. Cross-user and cross-course conflicts return 409 and insert zero stray attempts.
    const conflictAttempt = makeAttempt();
    sqlite.prepare("UPDATE finals_custom_exams SET user_id = 'other-user' WHERE id = ?").run(firstImportBody.exam.id);
    batchCalls = 0;
    singleQueryCalls = 0;
    const crossUserExamRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: artifactToken,
      attempts: [conflictAttempt],
    }));
    assert.equal(crossUserExamRes.status, 409, "cross-user exam conflict must return HTTP 409");
    assert.equal(batchCalls, 1);
    assert.equal(singleQueryCalls, 0);
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS total FROM finals_attempts WHERE custom_exam_id = ?").get(firstImportBody.exam.id) as { total: number }).total,
      3,
      "cross-user 409 conflict must not insert stray attempts",
    );

    sqlite.prepare("UPDATE finals_custom_exams SET user_id = 'alice', course = 'other-course' WHERE id = ?").run(firstImportBody.exam.id);
    batchCalls = 0;
    singleQueryCalls = 0;
    const crossCourseExamRes = await importGuestExamPOST(makePost("/api/guest/import-exam", {
      artifact: artifactToken,
      attempts: [conflictAttempt],
    }));
    assert.equal(crossCourseExamRes.status, 409, "cross-course exam conflict must return HTTP 409");
    assert.equal(batchCalls, 1);
    assert.equal(singleQueryCalls, 0);
    assert.equal(
      (sqlite.prepare("SELECT COUNT(*) AS total FROM finals_attempts WHERE custom_exam_id = ?").get(firstImportBody.exam.id) as { total: number }).total,
      3,
      "cross-course 409 conflict must not insert stray attempts",
    );

    // 5. Valid POST /api/guest/import-draft executes a single database.batch call and acknowledges build.id.
    const draftBuildId = crypto.randomUUID();
    const draftToken = await signGuestBuild({
      version: 1,
      id: draftBuildId,
      course: "pharmacokinetics",
      session: "session-1",
      expiresAt: now + 3_600_000,
      title: "Guest AI Draft",
      state: {
        settings: examSettings,
        questions: [pkQuestions[0]],
        stalls: 0,
        issue: null,
      },
    });

    batchCalls = 0;
    singleQueryCalls = 0;
    const draftImportRes = await importGuestDraftPOST(makePost("/api/guest/import-draft", {
      course: "pharmacokinetics",
      continuation: draftToken,
    }));
    assert.equal(draftImportRes.status, 201, `expected 201 from import-draft, got ${draftImportRes.status}`);
    assert.equal(batchCalls, 1, "POST /api/guest/import-draft must execute exactly one database.batch call");
    assert.equal(singleQueryCalls, 0, "POST /api/guest/import-draft must not execute standalone DB queries");
    const draftImportBody = await draftImportRes.json() as {
      acknowledgedIds: string[];
      exam: { id: string; title: string; course: string; status: string };
    };
    assert.deepEqual(draftImportBody.acknowledgedIds, [draftBuildId]);
    assert.equal(draftImportBody.exam.status, "building");

    // 6. Retrying POST /api/guest/import-draft after mutating title, status, and state returns 201 and acknowledges build.id.
    sqlite.prepare("UPDATE finals_custom_exams SET title = ?, status = ?, state = ? WHERE id = ?")
      .run("Progressed Draft", "ready", JSON.stringify({ progressed: true }), draftImportBody.exam.id);
    batchCalls = 0;
    singleQueryCalls = 0;
    const draftRetryRes = await importGuestDraftPOST(makePost("/api/guest/import-draft", {
      course: "pharmacokinetics",
      continuation: draftToken,
    }));
    assert.equal(draftRetryRes.status, 201, "owned draft retry after title/status/state mutation must return 201");
    assert.equal(batchCalls, 1, "retried POST /api/guest/import-draft must execute a single database.batch call");
    assert.equal(singleQueryCalls, 0);
    const draftRetryBody = await draftRetryRes.json() as typeof draftImportBody;
    assert.deepEqual(draftRetryBody.acknowledgedIds, [draftBuildId]);
    assert.equal(draftRetryBody.exam.id, draftImportBody.exam.id);

    // 7. Cross-user and cross-course draft conflicts return 409.
    sqlite.prepare("UPDATE finals_custom_exams SET user_id = 'other-user' WHERE id = ?").run(draftImportBody.exam.id);
    batchCalls = 0;
    singleQueryCalls = 0;
    const crossUserDraftRes = await importGuestDraftPOST(makePost("/api/guest/import-draft", {
      course: "pharmacokinetics",
      continuation: draftToken,
    }));
    assert.equal(crossUserDraftRes.status, 409, "cross-user draft conflict must return HTTP 409");
    assert.equal(batchCalls, 1);
    assert.equal(singleQueryCalls, 0);

    sqlite.prepare("UPDATE finals_custom_exams SET user_id = 'alice', course = 'other-course' WHERE id = ?").run(draftImportBody.exam.id);
    batchCalls = 0;
    singleQueryCalls = 0;
    const crossCourseDraftRes = await importGuestDraftPOST(makePost("/api/guest/import-draft", {
      course: "pharmacokinetics",
      continuation: draftToken,
    }));
    assert.equal(crossCourseDraftRes.status, 409, "cross-course draft conflict must return HTTP 409");
    assert.equal(batchCalls, 1);
    assert.equal(singleQueryCalls, 0);

    // 8. Multi-batch GuestMerge flow: 25 attempts split into 20 + 5 with mid-sync exam rename, plus progressed draft retry.
    const multiArtifactId = crypto.randomUUID();
    const multiToken = await signGuestExamArtifact({
      version: 1,
      kind: "p2-finals-guest-exam",
      id: multiArtifactId,
      course: "pharmacokinetics",
      createdAt: now - 60_000,
      title: "Multi-Batch Guest Exam",
      settings: examSettings,
      questions: pkQuestions,
    });
    const twentyFiveAttempts = Array.from({ length: 25 }, (_, i) =>
      makeAttempt({
        guestAIId: multiArtifactId,
        createdAt: now - 30_000 + i * 100,
        updatedAt: now - 25_000 + i * 100,
        submittedAt: now - 25_000 + i * 100,
      }));
    const localFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const req = new Request(`http://localhost${url}`, init);
      if (url === "/api/guest/import-exam") return importGuestExamPOST(req);
      if (url === "/api/guest/import-draft") return importGuestDraftPOST(req);
      throw new Error(`Unexpected route: ${url}`);
    }) as unknown as typeof fetch;

    const mergeMessages = {
      networkError: "Network error",
      unreadableJson: "Unreadable",
      fallbackError: "Fallback",
    };
    const acknowledgedAttemptIds = new Set<string>();
    let rejected = false;
    let artifactAcknowledged = false;
    let savedMultiExamId = "";

    for (const batch of [twentyFiveAttempts.slice(0, 20), twentyFiveAttempts.slice(20)]) {
      const res = await postMergeJson<{
        exam?: { id?: string };
        acknowledgedIds?: string[];
        acknowledgedArtifactIds?: string[];
      }>("/api/guest/import-exam", { artifact: multiToken, title: "Multi-Batch Guest Exam", attempts: batch }, mergeMessages, localFetch);
      if (res.kind !== "ok") {
        rejected = true;
        break;
      }
      if (!savedMultiExamId && res.data?.exam?.id) {
        savedMultiExamId = res.data.exam.id;
        // Rename the exam mid-sync between batch 1 (20 attempts) and batch 2 (5 attempts).
        sqlite.prepare("UPDATE finals_custom_exams SET title = 'Renamed Mid-Sync' WHERE id = ?").run(savedMultiExamId);
      }
      for (const ackId of res.data?.acknowledgedIds ?? []) acknowledgedAttemptIds.add(ackId);
      if (res.data?.acknowledgedArtifactIds?.includes(multiArtifactId)) artifactAcknowledged = true;
    }

    assert.equal(rejected, false, "multi-batch GuestMerge exam retry after mid-sync rename must not set rejected");
    assert.equal(artifactAcknowledged, true, "multi-batch exam artifact must be acknowledged");
    assert.equal(acknowledgedAttemptIds.size, 25, "all 25 guest attempts across both batches must be acknowledged");

    // Restore draft ownership to alice and verify GuestMerge draft retry succeeds after progression.
    sqlite.prepare("UPDATE finals_custom_exams SET user_id = 'alice', course = 'pharmacokinetics', title = 'Progressed Again', status = 'paused' WHERE id = ?")
      .run(draftImportBody.exam.id);
    const mergeDraftRes = await postMergeJson<{ acknowledgedIds?: string[] }>(
      "/api/guest/import-draft",
      { course: "pharmacokinetics", continuation: draftToken, title: "Guest AI Draft" },
      mergeMessages,
      localFetch,
    );
    assert.equal(mergeDraftRes.kind, "ok", "GuestMerge draft retry after progression must succeed without permanent 409");
    assert.deepEqual(mergeDraftRes.data?.acknowledgedIds, [draftBuildId]);
  } finally {
    delete globalTarget.__verifyGuestImportDb;
    delete globalTarget.__verifyGuestImportConfig;
    delete globalTarget.__verifyGuestImportUser;
  }
}

console.log("Guest import idempotency, shared helper, built-in repair, atomic batching, owned retry, and batched drill subrequest-budget checks passed.");
