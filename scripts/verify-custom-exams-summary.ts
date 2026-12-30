import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { env } from "cloudflare:workers";
import { canonicalJson } from "../lib/finals/guest-import-utils";
import {
  claimSaved,
  createSaved,
  customSummary,
  finalizeSavedPartial,
  findSaved,
  findSavedSummary,
  finishSaved,
  listSaved,
  renameSaved,
  serializeSummary,
  setSavedStatus,
  type BuildState,
  type SavedRow,
} from "../lib/finals/custom-store";
import type { Question } from "../lib/finals/types";

const mutableEnv = env as unknown as Record<string, string>;
mutableEnv.SUPABASE_URL = "http://pglite.local";
mutableEnv.SUPABASE_SECRET_KEY = "test-service-role-key";

const pg = new PGlite();

async function bootstrapStudyDb() {
  await pg.exec(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN; END IF;
    END $$;
  `);
  const studyMigration = readFileSync(
    new URL("../supabase/migrations/202612180002_study.sql", import.meta.url),
    "utf8",
  );
  const txMigration = readFileSync(
    new URL("../supabase/migrations/202612180004_transactions.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(studyMigration);
  await pg.exec("SET search_path = public;");
  await pg.exec(txMigration);
}

function makeMcQuestion(number: number, padBytes = 0): Question {
  const padding = padBytes > 0 ? " " + "x".repeat(padBytes) : "";
  return {
    id: `q-mc-${number}`,
    number,
    stem: `Clinical pharmacology question ${number} stem.${padding}`,
    options: ["Option A", "Option B", "Option C", "Option D"],
    answer: "B",
    rationale: `Detailed rationale for question ${number}.${padding}`,
    objectiveIds: ["L1-LO1"],
    sources: [],
  };
}

function makeCalcQuestion(number: number, padBytes = 0): Question {
  const padding = padBytes > 0 ? " " + "y".repeat(padBytes) : "";
  return {
    id: `q-calc-${number}`,
    number,
    stem: `Calculation question ${number} stem.${padding}`,
    options: [],
    fields: [
      { id: "f1", label: "Clearance", unit: "L/h", expected: "4.5" },
    ],
    rationale: `Calculation steps for question ${number}.${padding}`,
    objectiveIds: ["L1-LO2"],
    sources: [],
  };
}

type CapturedBatch = {
  statements: { query: string; args: unknown[] }[];
  responseBytes: number;
};

const capturedBatches: CapturedBatch[] = [];
const originalFetch = globalThis.fetch;
const originalJsonParse = JSON.parse;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (!url.includes("/rest/v1/rpc/study_batch")) {
    throw new Error(`Unexpected fetch URL: ${url}`);
  }
  const body = originalJsonParse(String(init?.body ?? "{}")) as {
    statements: { query: string; args: unknown[] }[];
  };
  const { rows } = await pg.query<{ result: unknown }>(
    "SELECT public.study_batch($1::jsonb) AS result",
    [JSON.stringify(body.statements)],
  );
  const payload = JSON.stringify(rows[0].result);
  capturedBatches.push({
    statements: body.statements,
    responseBytes: Buffer.byteLength(payload, "utf8"),
  });
  return new Response(payload, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}) as typeof fetch;

try {
  await bootstrapStudyDb();

  const scope = { user: "student-1", course: "pharmacokinetics" };
  const baseSettings = {
    difficulty: "mixed" as const,
    grounded: true,
    total: 4,
    multipleChoice: 3,
    calculations: 1,
    mode: "exam" as const,
    minutes: 30,
    focus: { kind: "all" as const },
  };

  // Seed legacy rows BEFORE applying the summary_json migration to verify backfill.
  const legacyFixtures: { id: string; title: string; status: SavedRow["status"]; updatedAt: number; state: BuildState }[] = [
    {
      id: "00000000-0000-4000-8000-000000000001",
      title: "Building drafting exam",
      status: "building",
      updatedAt: 1001,
      state: {
        settings: baseSettings,
        questions: [makeMcQuestion(1)],
        stalls: 0,
        issue: null,
      },
    },
    {
      id: "00000000-0000-4000-8000-000000000002",
      title: "Building verifying exam",
      status: "building",
      updatedAt: 1002,
      state: {
        settings: baseSettings,
        questions: [makeMcQuestion(1), makeCalcQuestion(2)],
        pending: {
          items: [
            {
              id: "pending-3",
              number: 3,
              stem: "Pending stem",
              options: ["A", "B", "C", "D"],
              answer: "A",
              objectiveIds: ["L1-LO1"],
              sources: [],
            },
          ],
          evidence: [],
        },
        stalls: 1,
        issue: null,
      },
    },
    {
      id: "00000000-0000-4000-8000-000000000003",
      title: "Paused exam with retry",
      status: "paused",
      updatedAt: 1003,
      state: {
        settings: baseSettings,
        questions: [makeMcQuestion(1)],
        stalls: 2,
        issue: "Temporary rate limit reached.",
        pause: { kind: "provider-throttled", retryAt: 1_900_000_000_000 },
      },
    },
    {
      id: "00000000-0000-4000-8000-000000000004",
      title: "Ready exam with attempts",
      status: "ready",
      updatedAt: 1004,
      state: {
        settings: baseSettings,
        questions: [makeMcQuestion(1), makeMcQuestion(2), makeMcQuestion(3), makeCalcQuestion(4)],
        stalls: 0,
        issue: null,
      },
    },
    {
      id: "00000000-0000-4000-8000-000000000005",
      title: "Provider failure exam",
      status: "paused",
      updatedAt: 1005,
      state: {
        settings: baseSettings,
        questions: [makeMcQuestion(1)],
        stalls: 0,
        issue: "Model output truncated.",
        pause: { kind: "provider-output", retryAt: 1_900_000_000_000 },
        providerFailure: {
          kind: "provider-output",
          attempts: 3,
          stage: "course-verification",
          lastKind: "malformed",
          serviceCode: "output_limit",
          objectiveId: "L1-LO1",
          batchId: "batch-1",
        },
      },
    },
  ];

  for (const fixture of legacyFixtures) {
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
      [
        fixture.id,
        scope.user,
        scope.course,
        fixture.title,
        fixture.status,
        JSON.stringify(fixture.state),
        fixture.updatedAt,
      ],
    );
  }

  // Add an open and submitted attempt for the ready exam to verify attempt subqueries.
  await pg.query(
    `INSERT INTO study.finals_attempts (id, user_id, course, custom_exam_id, title, mode, created_at, updated_at, submitted_at, state)
     VALUES
       ('attempt-submitted', $1, $2, $3, 'Ready exam', 'exam', 1000, 1001, 1002, '{}'),
       ('attempt-open', $1, $2, $3, 'Ready exam', 'exam', 1003, 1004, NULL, '{}')`,
    [scope.user, scope.course, legacyFixtures[3].id],
  );

  // Apply the new migration twice to confirm idempotency and backfill correctness.
  const summaryMigration = readFileSync(
    new URL("../supabase/migrations/202612180017_finals_custom_exams_summary_json.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(summaryMigration);
  await pg.exec(summaryMigration);

  const nullCheck = await pg.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM study.finals_custom_exams WHERE summary_json IS NULL",
  );
  assert.equal(nullCheck.rows[0].count, "0", "Migration must backfill summary_json for all existing rows");

  const dedupMigration = readFileSync(
    new URL("../supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(dedupMigration);

  // 1. Verify listSaved projection SQL and byte-identical CustomSummary across all states.
  capturedBatches.length = 0;
  const listed = await listSaved(scope, 0);
  assert.equal(listed.more, false);
  assert.equal(listed.exams.length, legacyFixtures.length);
  assert.equal(capturedBatches.length, 1, "listSaved should execute a single query when summary_json is populated");
  const listSql = capturedBatches[0].statements[0].query;
  assert.ok(!listSql.includes("e.*"), "listSaved must not select e.*");
  assert.ok(!listSql.includes("e.state"), "listSaved must not select e.state");
  assert.ok(!listSql.includes("e.lease"), "listSaved must not select e.lease");
  assert.ok(!listSql.includes("e.lease_until"), "listSaved must not select e.lease_until");
  assert.ok(listSql.includes("e.summary_json"), "listSaved must select e.summary_json");

  for (const listedExam of listed.exams) {
    const fullRow = await findSaved(scope, listedExam.id);
    const fromFullState = customSummary({ ...fullRow, summary_json: null });
    const fromStoredSummary = customSummary(fullRow);
    const compactRow = await findSavedSummary(scope, listedExam.id);
    assert.equal(compactRow.state, undefined, `findSavedSummary must omit state for ${listedExam.id}`);
    assert.equal("dedup_json" in compactRow, false, `findSavedSummary must omit dedup_json for ${listedExam.id}`);
    const fromCompactRow = customSummary(compactRow);
    assert.deepEqual(fromStoredSummary, fromFullState, `customSummary(summary_json) must deep-equal customSummary(state) for ${listedExam.id}`);
    assert.deepEqual(fromCompactRow, fromFullState, `findSavedSummary must deep-equal customSummary(state) for ${listedExam.id}`);
    assert.deepEqual(listedExam, fromFullState, `listSaved summary must deep-equal customSummary for ${listedExam.id}`);
    assert.equal(
      canonicalJson(listedExam),
      canonicalJson(fromFullState),
      `listSaved summary must match canonical JSON of customSummary for ${listedExam.id}`,
    );
  }

  // 2. Verify legacy fallback when summary_json is NULL or invalid on one row.
  const fallbackTargetId = legacyFixtures[2].id;
  await pg.query("UPDATE study.finals_custom_exams SET summary_json = NULL WHERE id = $1", [fallbackTargetId]);
  capturedBatches.length = 0;
  const listedWithFallback = await listSaved(scope, 0);
  assert.equal(capturedBatches.length, 2, "listSaved should run one fallback query for missing summary_json rows");
  assert.deepEqual(
    capturedBatches[1].statements[0].args,
    [scope.user, scope.course, fallbackTargetId],
    "Fallback query must fetch state only for rows missing summary_json",
  );
  assert.deepEqual(
    listedWithFallback.exams,
    listed.exams,
    "Fallback path must deep-equal summary_json path",
  );
  assert.equal(
    canonicalJson(listedWithFallback.exams),
    canonicalJson(listed.exams),
    "Fallback path must match canonical JSON of summary_json path",
  );

  // Single-exam fallback when summary_json is NULL or invalid
  const expectedFallbackSummary = listed.exams.find((exam) => exam.id === fallbackTargetId)!;
  capturedBatches.length = 0;
  const nullFallbackRow = await findSavedSummary(scope, fallbackTargetId);
  assert.equal(capturedBatches.length, 2, "findSavedSummary must run one fallback query when summary_json is NULL");
  assert.deepEqual(customSummary(nullFallbackRow), expectedFallbackSummary);

  await pg.query("UPDATE study.finals_custom_exams SET summary_json = '{broken' WHERE id = $1", [fallbackTargetId]);
  capturedBatches.length = 0;
  const invalidFallbackRow = await findSavedSummary(scope, fallbackTargetId);
  assert.equal(capturedBatches.length, 2, "findSavedSummary must run one fallback query when summary_json is invalid");
  assert.deepEqual(customSummary(invalidFallbackRow), expectedFallbackSummary);

  capturedBatches.length = 0;
  const renamedLegacy = await renameSaved(scope, fallbackTargetId, "Paused exam with retry");
  assert.equal(capturedBatches.length, 2, "renameSaved must fall back to reading state when summary_json is invalid");
  assert.equal(customSummary(renamedLegacy).title, "Paused exam with retry");
  assert.equal(customSummary(renamedLegacy).readyCount, expectedFallbackSummary.readyCount);

  // Restore valid summary_json on fallbackTargetId
  await pg.query("UPDATE study.finals_custom_exams SET summary_json = $1 WHERE id = $2", [
    serializeSummary(legacyFixtures[2].state),
    fallbackTargetId,
  ]);

  // Helper to assert compact SQL projections (regression guard against e.* / RETURNING * / e.state).
  function assertCompactSql(label: string, sql: string) {
    assert.ok(!/\be\.\*/.test(sql), `${label} must not select/return e.*`);
    assert.ok(!/\bRETURNING\s+\*/i.test(sql), `${label} must not use RETURNING *`);
    assert.ok(!/\be\.state\b/.test(sql), `${label} must not select/return e.state`);
    assert.ok(!/\be\.dedup_json\b/.test(sql), `${label} must not select/return e.dedup_json`);
  }

  // 3. Verify all custom-store write paths persist summary_json and return compact summary rows.
  const writeId = "00000000-0000-4000-8000-000000000099";
  const initialState: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(1)],
    stalls: 0,
    issue: null,
  };

  capturedBatches.length = 0;
  const created = await createSaved(scope, writeId, "Write-path exam", initialState);
  assert.equal(capturedBatches.length, 1, "createSaved must execute 1 study_batch RPC");
  assert.ok(
    capturedBatches[0].statements[0].query.includes("summary_json"),
    "createSaved must write summary_json in the INSERT statement",
  );
  for (const stmt of capturedBatches[0].statements) assertCompactSql("createSaved", stmt.query);
  assert.equal(created.state, undefined, "createSaved must omit state on returned row");
  assert.equal("dedup_json" in created, false, "createSaved must omit dedup_json on returned row");
  assert.equal(created.summary_json, serializeSummary(initialState));

  capturedBatches.length = 0;
  const renamed = await renameSaved(scope, writeId, "Write-path exam renamed");
  assert.equal(capturedBatches.length, 1, "renameSaved must execute 1 study_batch RPC");
  assertCompactSql("renameSaved", capturedBatches[0].statements[0].query);
  assert.equal(renamed.state, undefined, "renameSaved must omit state on returned row");
  assert.equal("dedup_json" in renamed, false, "renameSaved must omit dedup_json on returned row");
  assert.equal(renamed.title, "Write-path exam renamed");

  capturedBatches.length = 0;
  const paused = await setSavedStatus(scope, writeId, "paused", false, created.revision);
  assert.equal(capturedBatches.length, 2, "setSavedStatus(paused) must not run a third findSaved round-trip");
  assert.ok(
    capturedBatches[1].statements[0].query.includes("summary_json="),
    "setSavedStatus(paused) must update summary_json in the same UPDATE statement",
  );
  assertCompactSql("setSavedStatus(paused) UPDATE", capturedBatches[1].statements[0].query);
  assert.equal(paused.state, undefined, "setSavedStatus(paused) must omit state on returned row");
  assert.equal("dedup_json" in paused, false, "setSavedStatus(paused) must omit dedup_json on returned row");
  const pausedFull = await findSaved(scope, writeId);
  assert.equal(paused.summary_json, serializeSummary(JSON.parse(pausedFull.state) as BuildState));

  capturedBatches.length = 0;
  const resumed = await setSavedStatus(scope, writeId, "building", false, paused.revision);
  assert.equal(capturedBatches.length, 2, "setSavedStatus(building) must not run a third findSaved round-trip");
  assert.ok(
    capturedBatches[1].statements[0].query.includes("summary_json="),
    "setSavedStatus(building) must update summary_json in the same UPDATE statement",
  );
  assertCompactSql("setSavedStatus(building) UPDATE", capturedBatches[1].statements[0].query);
  assert.equal(resumed.state, undefined, "setSavedStatus(building) must omit state on returned row");
  assert.equal("dedup_json" in resumed, false, "setSavedStatus(building) must omit dedup_json on returned row");
  const resumedFull = await findSaved(scope, writeId);
  assert.equal(resumed.summary_json, serializeSummary(JSON.parse(resumedFull.state) as BuildState));

  const claimed = await claimSaved(scope, writeId, "lease-token-1", resumed.revision);
  assert.ok(claimed, "claimSaved must acquire lease");
  const finishedState: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(1), makeMcQuestion(2)],
    stalls: 0,
    issue: null,
  };
  capturedBatches.length = 0;
  const finished = await finishSaved(scope, claimed, claimed.lease!, finishedState, "paused");
  assert.equal(finished.committed, true);
  assert.equal(capturedBatches.length, 1, "finishSaved must execute 1 study_batch RPC");
  assert.ok(
    capturedBatches[0].statements[0].query.includes("summary_json="),
    "finishSaved must update summary_json in the same UPDATE statement",
  );
  for (const stmt of capturedBatches[0].statements) assertCompactSql("finishSaved", stmt.query);
  assert.equal(finished.row.state, undefined, "finishSaved must omit state on returned row");
  assert.equal("dedup_json" in finished.row, false, "finishSaved must omit dedup_json on returned row");
  assert.equal(finished.row.summary_json, serializeSummary(finishedState));

  capturedBatches.length = 0;
  const finalized = await finalizeSavedPartial(scope, writeId, finished.row.revision);
  assert.equal(capturedBatches.length, 2, "finalizeSavedPartial must not run a third findSaved round-trip");
  assertCompactSql("finalizeSavedPartial UPDATE", capturedBatches[1].statements[0].query);
  assert.equal(finalized.state, undefined, "finalizeSavedPartial must omit state on returned row");
  assert.equal("dedup_json" in finalized, false, "finalizeSavedPartial must omit dedup_json on returned row");
  assert.equal(finalized.status, "ready");
  assert.equal(customSummary(finalized).readyCount, 2);

  capturedBatches.length = 0;
  const fetchedCompact = await findSavedSummary(scope, writeId);
  assert.equal(capturedBatches.length, 1, "findSavedSummary must execute 1 study_batch RPC on happy path");
  assertCompactSql("findSavedSummary", capturedBatches[0].statements[0].query);
  assert.equal(fetchedCompact.state, undefined, "findSavedSummary must omit state on happy path");

  // Verify guest import routes persist summary_json in their INSERT statements.
  const importExamSrc = readFileSync(
    new URL("../app/api/guest/import-exam/route.ts", import.meta.url),
    "utf8",
  );
  const importDraftSrc = readFileSync(
    new URL("../app/api/guest/import-draft/route.ts", import.meta.url),
    "utf8",
  );
  assert.ok(
    /INSERT INTO finals_custom_exams\([^)]*summary_json[^)]*\)/.test(importExamSrc),
    "app/api/guest/import-exam/route.ts must insert summary_json",
  );
  assert.ok(
    /INSERT INTO finals_custom_exams\([^)]*summary_json[^)]*\)/.test(importDraftSrc),
    "app/api/guest/import-draft/route.ts must insert summary_json",
  );

  // 4. Benchmark: 31 saved exams with ~500 KB state blobs each.
  const benchScope = { user: "bench-student", course: "pharmacokinetics" };
  const largeQuestions: Question[] = Array.from({ length: 25 }, (_, index) =>
    index % 5 === 0 ? makeCalcQuestion(index + 1, 9_500) : makeMcQuestion(index + 1, 9_500),
  );
  const largeState: BuildState = {
    settings: { ...baseSettings, total: 25, multipleChoice: 20, calculations: 5 },
    questions: largeQuestions,
    stalls: 0,
    issue: null,
  };
  const largeStateJson = JSON.stringify(largeState);
  const largeSummaryJson = serializeSummary(largeState);
  const stateBytes = Buffer.byteLength(largeStateJson, "utf8");
  assert.ok(stateBytes >= 450_000 && stateBytes <= 600_000, `Expected ~500 KB state blob, got ${stateBytes} bytes`);

  for (let i = 0; i < 31; i++) {
    const id = `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, updated_at, revision)
       VALUES ($1, $2, $3, $4, 'ready', $5, $6, $7, 1)`,
      [id, benchScope.user, benchScope.course, `Large Exam ${i + 1}`, largeStateJson, largeSummaryJson, 2000 + i],
    );
  }

  // Baseline: SELECT e.* (31 rows) via study_batch + customSummary on 30 rows
  const baselineQuery = `SELECT e.*, (SELECT a.id FROM finals_attempts a
    WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NULL
      AND (a.deadline IS NULL OR a.deadline > ($1->>0)::bigint)
    ORDER BY a.updated_at DESC, a.id DESC LIMIT 1) AS open_attempt_id,
    (SELECT a.id FROM finals_attempts a
      WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course AND a.submitted_at IS NOT NULL
      ORDER BY a.submitted_at DESC, a.id DESC LIMIT 1) AS latest_submitted_attempt_id,
    EXISTS(SELECT 1 FROM finals_attempts a WHERE a.custom_exam_id=e.id AND a.user_id=e.user_id AND a.course=e.course) AS has_attempts
    FROM finals_custom_exams e
    WHERE e.user_id=($1->>1) AND e.course=($1->>2) AND e.status<>'deleted'
    ORDER BY e.updated_at DESC,e.id DESC LIMIT 31 OFFSET ($1->>3)::bigint`;

  const baselineResult = await pg.query<{ result: { results: SavedRow[] }[] }>(
    "SELECT public.study_batch($1::jsonb) AS result",
    [JSON.stringify([{ query: baselineQuery, args: [Date.now(), benchScope.user, benchScope.course, 0] }])],
  );
  const baselinePayload = JSON.stringify(baselineResult.rows[0].result);
  const baselineBytes = Buffer.byteLength(baselinePayload, "utf8");

  const t0Baseline = performance.now();
  const baselineParsed = (JSON.parse(baselinePayload) as { results: SavedRow[] }[])[0].results;
  const baselineSummaries = baselineParsed.slice(0, 30).map(customSummary);
  const baselineParseMs = performance.now() - t0Baseline;

  // Post-fix: listSaved via study_batch
  capturedBatches.length = 0;
  const t0After = performance.now();
  const afterResult = await listSaved(benchScope, 0);
  const afterTotalMs = performance.now() - t0After;
  const afterBytes = capturedBatches[0].responseBytes;

  assert.equal(afterResult.more, true);
  assert.equal(afterResult.exams.length, 30);
  assert.equal(
    JSON.stringify(afterResult.exams),
    JSON.stringify(baselineSummaries),
    "30-row benchmark summaries must be byte-identical to baseline",
  );
  assert.ok(
    afterBytes < baselineBytes * 0.01,
    `Expected >99% payload reduction, got ${afterBytes} vs ${baselineBytes} bytes`,
  );

  // 5. Single-exam before-and-after benchmark on a 50-question (~400 KB state) custom exam.
  const singleScope = { user: "single-bench-student", course: "pharmacokinetics" };
  const fiftyQuestions: Question[] = Array.from({ length: 50 }, (_, index) =>
    index % 5 === 0 ? makeCalcQuestion(index + 1, 3_600) : makeMcQuestion(index + 1, 3_600),
  );
  const fiftyState: BuildState = {
    settings: { ...baseSettings, total: 60, multipleChoice: 48, calculations: 12 },
    questions: fiftyQuestions,
    stalls: 0,
    issue: null,
  };
  const fiftyStateBytes = Buffer.byteLength(JSON.stringify(fiftyState), "utf8");
  assert.ok(
    fiftyStateBytes >= 200_000 && fiftyStateBytes <= 550_000,
    `Expected 200–550 KB 50-question state blob, got ${fiftyStateBytes} bytes`,
  );

  async function measureSingleOp<T>(fn: () => Promise<T>) {
    capturedBatches.length = 0;
    let jsonParseCalls = 0;
    let stateParseCalls = 0;
    const origParse = JSON.parse;
    JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
      jsonParseCalls += 1;
      if (typeof text === "string" && text.length > 50_000) stateParseCalls += 1;
      return origParse(text, reviver);
    }) as typeof JSON.parse;
    try {
      const value = await fn();
      const totalResponseBytes = capturedBatches.reduce((sum, batch) => sum + batch.responseBytes, 0);
      return {
        value,
        rpcCount: capturedBatches.length,
        responseBytes: totalResponseBytes,
        jsonParseCalls,
        stateParseCalls,
      };
    } finally {
      JSON.parse = origParse;
    }
  }

  // Baseline single-row full e.* fetch (1x full row) to compute before-vs-after response bytes.
  const singleExamId = "20000000-0000-4000-8000-000000000001";
  const createBench = await measureSingleOp(async () => {
    const row = await createSaved(singleScope, singleExamId, "50Q Benchmark Exam", fiftyState);
    return { row, summary: customSummary(row) };
  });
  const fullRowBaseline = await measureSingleOp(async () => {
    const row = await findSaved(singleScope, singleExamId);
    return customSummary({ ...row, summary_json: null });
  });
  const getByIdBench = await measureSingleOp(async () => {
    const row = await findSavedSummary(singleScope, singleExamId);
    return customSummary(row);
  });
  const renameBench = await measureSingleOp(async () => {
    const row = await renameSaved(singleScope, singleExamId, "50Q Benchmark Exam Renamed");
    return customSummary(row);
  });
  const pauseBench = await measureSingleOp(async () => {
    const row = await setSavedStatus(singleScope, singleExamId, "paused", false, createBench.value.row.revision);
    return { row, summary: customSummary(row) };
  });
  const resumeBench = await measureSingleOp(async () => {
    const row = await setSavedStatus(singleScope, singleExamId, "building", false, pauseBench.value.row.revision);
    return { row, summary: customSummary(row) };
  });
  const claimed50 = await claimSaved(singleScope, singleExamId, "bench-lease-1", resumeBench.value.row.revision);
  assert.ok(claimed50, "claimSaved must acquire lease for 50Q benchmark");
  const finishBench = await measureSingleOp(async () => {
    const res = await finishSaved(singleScope, claimed50, claimed50.lease!, fiftyState, "paused");
    return { res, summary: customSummary(res.row) };
  });
  const finalizeBench = await measureSingleOp(async () => {
    const row = await finalizeSavedPartial(singleScope, singleExamId, finishBench.value.res.row.revision);
    return customSummary(row);
  });

  const singleRowBaselineBytes = fullRowBaseline.responseBytes;
  const doubleRowBaselineBytes = singleRowBaselineBytes * 2;

  assert.equal(createBench.rpcCount, 1);
  assert.equal(renameBench.rpcCount, 1);
  assert.equal(finishBench.rpcCount, 1);
  assert.equal(getByIdBench.rpcCount, 1);
  assert.equal(getByIdBench.stateParseCalls, 0, "GET ?id=... must not parse full state");
  assert.equal(renameBench.stateParseCalls, 0, "renameSaved must not parse full state");
  assert.equal(createBench.stateParseCalls, 0, "createSaved must not parse full state");
  assert.equal(finishBench.stateParseCalls, 0, "finishSaved must not parse full state");

  assert.ok(
    getByIdBench.responseBytes < singleRowBaselineBytes * 0.1,
    `Expected >90% response byte reduction on GET ?id=..., got ${getByIdBench.responseBytes} vs ${singleRowBaselineBytes}`,
  );
  assert.ok(
    renameBench.responseBytes < singleRowBaselineBytes * 0.1,
    `Expected >90% response byte reduction on renameSaved, got ${renameBench.responseBytes} vs ${singleRowBaselineBytes}`,
  );
  assert.ok(
    createBench.responseBytes < doubleRowBaselineBytes * 0.1,
    `Expected >90% response byte reduction on createSaved (was 2x full row), got ${createBench.responseBytes} vs ${doubleRowBaselineBytes}`,
  );
  assert.ok(
    finishBench.responseBytes < doubleRowBaselineBytes * 0.1,
    `Expected >90% response byte reduction on finishSaved (was 2x full row), got ${finishBench.responseBytes} vs ${doubleRowBaselineBytes}`,
  );
  assert.ok(
    pauseBench.responseBytes < doubleRowBaselineBytes * 0.6,
    `Expected setSavedStatus to drop second full-row read, got ${pauseBench.responseBytes} vs ${doubleRowBaselineBytes}`,
  );
  assert.ok(
    finalizeBench.responseBytes < doubleRowBaselineBytes * 0.6,
    `Expected finalizeSavedPartial to drop second full-row read, got ${finalizeBench.responseBytes} vs ${doubleRowBaselineBytes}`,
  );

  const pctDrop = (before: number, after: number) => Number((((before - after) / before) * 100).toFixed(2));

  console.log("Custom exams summary_json verification passed.");
  console.log(
    JSON.stringify(
      {
        benchmark: {
          rows: 31,
          stateBytesPerRow: stateBytes,
          summaryBytesPerRow: Buffer.byteLength(largeSummaryJson, "utf8"),
          baselineResponseBytes: baselineBytes,
          postFixResponseBytes: afterBytes,
          payloadReductionPct: Number((((baselineBytes - afterBytes) / baselineBytes) * 100).toFixed(2)),
          baselineDeserializeAndParseMs: Number(baselineParseMs.toFixed(2)),
          postFixListSavedTotalMs: Number(afterTotalMs.toFixed(2)),
        },
        singleExam50QBenchmark: {
          questions: 50,
          stateBytes: fiftyStateBytes,
          baselineSingleFullRowBytes: singleRowBaselineBytes,
          baselineDoubleFullRowBytes: doubleRowBaselineBytes,
          getById: {
            beforeBytes: singleRowBaselineBytes,
            afterBytes: getByIdBench.responseBytes,
            reductionPct: pctDrop(singleRowBaselineBytes, getByIdBench.responseBytes),
            jsonParseCalls: getByIdBench.jsonParseCalls,
            stateParseCalls: getByIdBench.stateParseCalls,
          },
          renameSaved: {
            beforeBytes: singleRowBaselineBytes,
            afterBytes: renameBench.responseBytes,
            reductionPct: pctDrop(singleRowBaselineBytes, renameBench.responseBytes),
            jsonParseCalls: renameBench.jsonParseCalls,
            stateParseCalls: renameBench.stateParseCalls,
          },
          createSaved: {
            beforeBytes: doubleRowBaselineBytes,
            afterBytes: createBench.responseBytes,
            reductionPct: pctDrop(doubleRowBaselineBytes, createBench.responseBytes),
            jsonParseCalls: createBench.jsonParseCalls,
            stateParseCalls: createBench.stateParseCalls,
          },
          finishSaved: {
            beforeBytes: doubleRowBaselineBytes,
            afterBytes: finishBench.responseBytes,
            reductionPct: pctDrop(doubleRowBaselineBytes, finishBench.responseBytes),
            jsonParseCalls: finishBench.jsonParseCalls,
            stateParseCalls: finishBench.stateParseCalls,
          },
          setSavedStatusPause: {
            beforeBytes: doubleRowBaselineBytes,
            afterBytes: pauseBench.responseBytes,
            reductionPct: pctDrop(doubleRowBaselineBytes, pauseBench.responseBytes),
            jsonParseCalls: pauseBench.jsonParseCalls,
            stateParseCalls: pauseBench.stateParseCalls,
          },
          finalizeSavedPartial: {
            beforeBytes: doubleRowBaselineBytes,
            afterBytes: finalizeBench.responseBytes,
            reductionPct: pctDrop(doubleRowBaselineBytes, finalizeBench.responseBytes),
            jsonParseCalls: finalizeBench.jsonParseCalls,
            stateParseCalls: finalizeBench.stateParseCalls,
          },
        },
      },
      null,
      2,
    ),
  );
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
}

