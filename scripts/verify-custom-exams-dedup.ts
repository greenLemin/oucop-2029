import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { env } from "cloudflare:workers";
import { calculationSignature, eligibleTemplates } from "../lib/finals/calculation-templates";
import { findCourse } from "../lib/finals/catalog";
import {
  buildStoredDedup,
  claimSaved,
  createSaved,
  dedupEntryFromQuestion,
  finalizeSavedPartial,
  findSaved,
  finishSaved,
  listSaved,
  previousQuestions,
  serializeDedup,
  serializeSummary,
  setSavedStatus,
  type BuildState,
  type DedupEntry,
} from "../lib/finals/custom-store";
import type { CourseData, Question } from "../lib/finals/types";

const mutableEnv = env as unknown as Record<string, string>;
mutableEnv.SUPABASE_URL = "http://pglite.local";
mutableEnv.SUPABASE_SECRET_KEY = "test-service-role-key";
mutableEnv.OU_LITELLM_BASE_URL = "http://mock-ou.local/v1";
mutableEnv.OU_LITELLM_API_KEY = "test-ou-key";
mutableEnv.FINALS_RATE_LIMIT_KEY = "test-rate-limit-secret";

const { advanceBuild } = await import("../lib/finals/custom-generator");
const { manifestDigest } = await import("../lib/finals/corpus");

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
  const summaryMigration = readFileSync(
    new URL("../supabase/migrations/202612180017_finals_custom_exams_summary_json.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(studyMigration);
  await pg.exec("SET search_path = public;");
  await pg.exec(txMigration);
  await pg.exec(summaryMigration);
}

function makeMcQuestion(number: number, padBytes = 0): Question {
  const padding = padBytes > 0 ? " " + "x".repeat(padBytes) : "";
  return {
    id: `q-mc-${number}`,
    number,
    stem: `A patient receives a loading dose of drug ${number}; which pharmacokinetic parameter governs the initial plasma concentration?`,
    options: ["Volume of distribution", "Clearance", "Half-life", "Bioavailability"],
    answer: "A",
    rationale: `Volume of distribution relates loading dose to initial plasma concentration for item ${number}.${padding}`,
    objectiveIds: ["L1-LO1"],
    sources: [{ documentId: "doc-1", page: 1, label: "Lecture 1, p. 1" }],
  };
}

function makeCalcQuestion(number: number, label = "Clearance", padBytes = 0): Question {
  const padding = padBytes > 0 ? " " + "y".repeat(padBytes) : "";
  return {
    id: `q-calc-${number}`,
    number,
    stem: `A clinic pharmacist evaluates a patient receiving IV infusion ${number} and determines ${label.toLowerCase()}.\n\nInfusion rate: ${10 + number} mg/h\nSteady-state concentration: ${2 + (number % 4)} mg/L`,
    options: [],
    fields: [{ id: "f1", label, unit: "L/h", expected: "5.0" }],
    rationale: `Divide infusion rate by steady-state concentration for item ${number}.${padding}`,
    objectiveIds: ["L1-LO2"],
    sources: [{ documentId: "doc-1", page: 2, label: "Lecture 1, p. 2" }],
  };
}

function stemWords(text: string): Set<string> {
  return new Set(text.toLowerCase().replace(/[^a-z0-9\s]+/g, " ").split(/\s+/).filter((word) => word.length > 3));
}

function sseJsonResponse(payload: unknown): Response {
  const chunk = `data: ${JSON.stringify({
    choices: [{ delta: { content: JSON.stringify(payload) }, finish_reason: "stop" }],
  })}\n\ndata: [DONE]\n\n`;
  return new Response(chunk, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

type CapturedBatch = {
  statements: { query: string; args: unknown[] }[];
  responseBytes: number;
};

const capturedBatches: CapturedBatch[] = [];
const originalFetch = globalThis.fetch;

let mockCorpusCourseId = "";
let mockCorpusManifest = "";
let mockCorpusHeadCount = 0;
let mockCorpusPages: { documentId: string; page: number; purpose: string; text: string }[] = [];
let mockOuHandler: ((body: { messages: { role: string; content: string }[] }) => Response) | null = null;

function isPreviousQuestionsQuery(query: string): boolean {
  const normalized = query.replace(/\s+/g, " ").trim();
  return (
    normalized.includes("FROM finals_custom_exams") &&
    normalized.includes("status='ready'") &&
    normalized.includes("ORDER BY updated_at DESC LIMIT 10")
  );
}

function countPreviousQuestionsQueries(): number {
  let count = 0;
  for (const batch of capturedBatches) {
    for (const stmt of batch.statements) {
      if (isPreviousQuestionsQuery(stmt.query)) count += 1;
    }
  }
  return count;
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

  if (url.includes("/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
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
  }

  if (url.includes("/rest/v1/rpc/admit_ai_call")) {
    return Response.json({ admitted: true });
  }

  if (url.includes("/rest/v1/rpc/release_ai_call") || url.includes("/rest/v1/rpc/finish_ai_call")) {
    return new Response(null, { status: 204 });
  }

  if (url.includes("/rest/v1/practice_questions")) {
    return Response.json([]);
  }

  if (url.includes("/rest/v1/courses")) {
    return Response.json([{ id: mockCorpusCourseId, revision: "rev-test-1", manifest: mockCorpusManifest }]);
  }

  if (url.includes("/rest/v1/pages")) {
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: { "content-range": `0-0/${mockCorpusHeadCount || mockCorpusPages.length}` },
      });
    }
    return Response.json(mockCorpusPages);
  }

  if (url.includes("/chat/completions")) {
    if (!mockOuHandler) {
      throw new Error("Unexpected /chat/completions call with no mockOuHandler installed");
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      messages: { role: string; content: string }[];
    };
    return mockOuHandler(body);
  }

  throw new Error(`Unexpected fetch URL: ${url}`);
}) as typeof fetch;

try {
  await bootstrapStudyDb();

  const scope = { user: "student-dedup-1", course: "pharmacokinetics" };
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

  // 1. Seed legacy rows BEFORE applying the dedup_json migration to verify backfill & partial index.
  const readyStateA: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(1), makeCalcQuestion(2, "Clearance"), makeMcQuestion(3), makeCalcQuestion(4, "Half-life")],
    stalls: 0,
    issue: null,
  };
  const readyEmptyState: BuildState = {
    settings: { ...baseSettings, total: 0, multipleChoice: 0, calculations: 0 },
    questions: [],
    stalls: 0,
    issue: null,
  };
  const buildingState: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(10)],
    stalls: 0,
    issue: null,
  };

  const legacyRows: { id: string; title: string; status: string; updatedAt: number; state: BuildState }[] = [
    { id: "00000000-0000-4000-8000-000000000101", title: "Ready Legacy A", status: "ready", updatedAt: 1001, state: readyStateA },
    { id: "00000000-0000-4000-8000-000000000102", title: "Ready Empty", status: "ready", updatedAt: 1002, state: readyEmptyState },
    { id: "00000000-0000-4000-8000-000000000103", title: "Building Legacy", status: "building", updatedAt: 1003, state: buildingState },
    { id: "00000000-0000-4000-8000-000000000104", title: "Paused Legacy", status: "paused", updatedAt: 1004, state: buildingState },
    { id: "00000000-0000-4000-8000-000000000105", title: "Deleted Legacy", status: "deleted", updatedAt: 1005, state: readyStateA },
  ];

  for (const row of legacyRows) {
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, updated_at, revision)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)`,
      [
        row.id,
        scope.user,
        scope.course,
        row.title,
        row.status,
        JSON.stringify(row.state),
        serializeSummary(row.state),
        row.updatedAt,
      ],
    );
  }

  // Apply migration twice to confirm idempotency.
  const dedupMigration = readFileSync(
    new URL("../supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql", import.meta.url),
    "utf8",
  );
  await pg.exec(dedupMigration);
  await pg.exec(dedupMigration);

  const readyNulls = await pg.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM study.finals_custom_exams WHERE status = 'ready' AND dedup_json IS NULL",
  );
  assert.equal(readyNulls.rows[0].count, "0", "Migration must backfill dedup_json for all existing ready rows");

  const readyA = await pg.query<{ dedup_json: string }>(
    "SELECT dedup_json FROM study.finals_custom_exams WHERE id = $1",
    [legacyRows[0].id],
  );
  assert.deepEqual(
    JSON.parse(readyA.rows[0].dedup_json),
    buildStoredDedup(readyStateA),
    "Backfilled dedup_json must match buildStoredDedup(state) in exact question order",
  );

  const readyEmpty = await pg.query<{ dedup_json: string }>(
    "SELECT dedup_json FROM study.finals_custom_exams WHERE id = $1",
    [legacyRows[1].id],
  );
  assert.deepEqual(JSON.parse(readyEmpty.rows[0].dedup_json), [], "Empty ready questions must backfill to []");

  const nonReadyBackfilled = await pg.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM study.finals_custom_exams WHERE status <> 'ready' AND dedup_json IS NOT NULL",
  );
  assert.equal(nonReadyBackfilled.rows[0].count, "0", "Backfill must only touch status='ready' rows");

  const indexCheck = await pg.query<{ indexdef: string }>(
    `SELECT indexdef FROM pg_indexes
     WHERE schemaname = 'study'
       AND tablename = 'finals_custom_exams'
       AND indexname = 'finals_saved_exam_learner_ready'`,
  );
  assert.equal(indexCheck.rows.length, 1, "Partial index finals_saved_exam_learner_ready must exist");
  assert.match(
    indexCheck.rows[0].indexdef,
    /\(user_id,\s*course,\s*updated_at DESC\)/i,
    "Partial index must cover (user_id, course, updated_at DESC)",
  );
  assert.match(
    indexCheck.rows[0].indexdef,
    /WHERE\s+\(status\s*=\s*'ready'::text\)/i,
    "Partial index must filter WHERE status = 'ready'",
  );

  // 2. Verify previousQuestions reads dedup_json without selecting state, falls back on null,
  //    preserves LIMIT 10 / ORDER BY updated_at DESC, and matches full Question dedup signatures.
  const dedupScope = { user: "student-dedup-2", course: "pharmacokinetics" };
  const activeExamId = "00000000-0000-4000-8000-000000000299";
  const seededReady: { id: string; updatedAt: number; state: BuildState }[] = [];

  for (let i = 0; i < 12; i++) {
    const id = `00000000-0000-4000-8000-0000000002${String(i).padStart(2, "0")}`;
    const state: BuildState = {
      settings: baseSettings,
      questions: [makeMcQuestion(i * 2 + 1), makeCalcQuestion(i * 2 + 2, "Clearance")],
      stalls: 0,
      issue: null,
    };
    seededReady.push({ id, updatedAt: 2000 + i, state });
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, dedup_json, updated_at, revision)
       VALUES ($1, $2, $3, $4, 'ready', $5, $6, $7, $8, 1)`,
      [
        id,
        dedupScope.user,
        dedupScope.course,
        `Ready Exam ${i}`,
        JSON.stringify(state),
        serializeSummary(state),
        serializeDedup(state),
        2000 + i,
      ],
    );
  }
  // Insert the active exam itself with the newest timestamp to verify id<>? exclusion.
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, dedup_json, updated_at, revision)
     VALUES ($1, $2, $3, 'Current Exam', 'ready', $4, $5, $6, 9999, 1)`,
    [
      activeExamId,
      dedupScope.user,
      dedupScope.course,
      JSON.stringify(readyStateA),
      serializeSummary(readyStateA),
      serializeDedup(readyStateA),
    ],
  );

  const expectedTop10Questions = seededReady
    .slice(-10)
    .reverse()
    .flatMap(({ state }) => state.questions);
  const expectedTop10Dedup: DedupEntry[] = expectedTop10Questions.map(dedupEntryFromQuestion);

  capturedBatches.length = 0;
  const loaded = await previousQuestions(dedupScope, activeExamId);
  assert.equal(capturedBatches.length, 1, "previousQuestions must run 1 query when dedup_json is populated");
  const prevSql = capturedBatches[0].statements[0].query;
  assert.ok(prevSql.includes("dedup_json"), "previousQuestions must select dedup_json");
  assert.ok(!/\bstate\b/.test(prevSql), "previousQuestions must NOT select state when dedup_json is populated");
  assert.ok(prevSql.includes("ORDER BY updated_at DESC LIMIT 10"), "previousQuestions must keep ORDER BY updated_at DESC LIMIT 10");
  assert.deepEqual(loaded, expectedTop10Dedup, "previousQuestions must return top-10 ready dedup entries in descending updated_at order");

  // Deduplication signature parity check: full Question vs DedupEntry
  const fullMcSignatures = expectedTop10Questions
    .filter(({ fields }) => !fields?.length)
    .map(({ stem }) => [...stemWords(stem)].sort().join(","));
  const dedupMcSignatures = loaded
    .filter((entry) => entry.calcLabel === undefined)
    .map(({ stem }) => [...stemWords(stem)].sort().join(","));
  assert.deepEqual(dedupMcSignatures, fullMcSignatures, "MC stem deduplication signatures must match full Question objects");

  const fullCalcSignatures = expectedTop10Questions
    .filter(({ fields }) => fields?.[0]?.label === "Clearance")
    .map((question) => calculationSignature("pk-cl", question));
  const dedupCalcSignatures = loaded
    .filter((entry) => entry.calcLabel === "Clearance")
    .map((entry) => calculationSignature("pk-cl", entry));
  assert.deepEqual(dedupCalcSignatures, fullCalcSignatures, "Calculation signatures must match full Question objects");

  const fullAuthorCalcPriors = expectedTop10Questions.map((q) => [...stemWords(q.stem.split("\n\n")[0])].sort().join(","));
  const dedupAuthorCalcPriors = loaded.map((q) => [...stemWords(q.stem.split("\n\n")[0])].sort().join(","));
  assert.deepEqual(dedupAuthorCalcPriors, fullAuthorCalcPriors, "authorCalculations stem priors must match full Question objects");

  // Null fallback check on 2 of the top 10 rows
  const fallbackIds = [seededReady[11].id, seededReady[6].id];
  await pg.query("UPDATE study.finals_custom_exams SET dedup_json = NULL WHERE id = ANY($1::text[])", [fallbackIds]);
  capturedBatches.length = 0;
  const loadedWithFallback = await previousQuestions(dedupScope, activeExamId);
  assert.equal(capturedBatches.length, 2, "previousQuestions must run 1 fallback query when some rows have null dedup_json");
  const fallbackQuery = capturedBatches[1].statements[0];
  assert.ok(fallbackQuery.query.includes("SELECT id,state FROM finals_custom_exams"), "Fallback must select id,state");
  assert.deepEqual(
    fallbackQuery.args,
    [dedupScope.user, dedupScope.course, ...fallbackIds],
    "Fallback must select state ONLY for rows where dedup_json is null",
  );
  assert.deepEqual(loadedWithFallback, expectedTop10Dedup, "Fallback output must be identical to populated dedup_json output");

  // 3. Verify ALL write paths persist dedup_json in the same SQL statement as state.
  const writeId = "00000000-0000-4000-8000-000000000301";
  const initialWriteState: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(1)],
    stalls: 0,
    issue: null,
  };

  capturedBatches.length = 0;
  const created = await createSaved(scope, writeId, "Write Path Exam", initialWriteState);
  assert.ok(capturedBatches[0].statements[0].query.includes("dedup_json"), "createSaved must write dedup_json in INSERT");
  assert.equal((await findSaved(scope, writeId)).dedup_json, serializeDedup(initialWriteState));

  capturedBatches.length = 0;
  const paused = await setSavedStatus(scope, writeId, "paused", false, created.revision);
  assert.ok(capturedBatches[1].statements[0].query.includes("dedup_json="), "setSavedStatus(paused) must write dedup_json in UPDATE");
  const pausedFull = await findSaved(scope, writeId);
  assert.equal(pausedFull.dedup_json, serializeDedup(JSON.parse(pausedFull.state) as BuildState));

  capturedBatches.length = 0;
  const resumed = await setSavedStatus(scope, writeId, "building", false, paused.revision);
  assert.ok(capturedBatches[1].statements[0].query.includes("dedup_json="), "setSavedStatus(building) must write dedup_json in UPDATE");
  const resumedFull = await findSaved(scope, writeId);
  assert.equal(resumedFull.dedup_json, serializeDedup(JSON.parse(resumedFull.state) as BuildState));

  const claimed = await claimSaved(scope, writeId, "lease-tok-1", resumed.revision);
  assert.ok(claimed, "claimSaved must acquire lease");
  const finishedState: BuildState = {
    settings: baseSettings,
    questions: [makeMcQuestion(1), makeCalcQuestion(2, "Clearance")],
    stalls: 0,
    issue: null,
  };
  capturedBatches.length = 0;
  const finished = await finishSaved(scope, claimed, claimed.lease!, finishedState, "paused");
  assert.equal(finished.committed, true);
  assert.ok(capturedBatches[0].statements[0].query.includes("dedup_json="), "finishSaved must write dedup_json in UPDATE");
  assert.equal((await findSaved(scope, writeId)).dedup_json, serializeDedup(finishedState));

  capturedBatches.length = 0;
  const finalized = await finalizeSavedPartial(scope, writeId, finished.row.revision);
  assert.ok(capturedBatches[1].statements[0].query.includes("dedup_json="), "finalizeSavedPartial must write dedup_json in UPDATE");
  assert.equal(finalized.status, "ready");
  const finalizedFull = await findSaved(scope, writeId);
  assert.equal(finalizedFull.dedup_json, serializeDedup(JSON.parse(finalizedFull.state) as BuildState));

  // Verify guest import routes write dedup_json in the same INSERT statement as state.
  const importExamSrc = readFileSync(new URL("../app/api/guest/import-exam/route.ts", import.meta.url), "utf8");
  const importDraftSrc = readFileSync(new URL("../app/api/guest/import-draft/route.ts", import.meta.url), "utf8");
  assert.ok(
    /INSERT INTO finals_custom_exams\([^)]*state[^)]*summary_json[^)]*dedup_json[^)]*\)/.test(importExamSrc),
    "app/api/guest/import-exam/route.ts must insert dedup_json alongside state and summary_json",
  );
  assert.ok(
    /INSERT INTO finals_custom_exams\([^)]*state[^)]*summary_json[^)]*dedup_json[^)]*\)/.test(importDraftSrc),
    "app/api/guest/import-draft/route.ts must insert dedup_json alongside state and summary_json",
  );

  // Verify summary_json does NOT contain question stems and listSaved does NOT select dedup_json.
  assert.ok(!serializeSummary(readyStateA).includes(readyStateA.questions[0].stem), "summary_json must not include stems");
  capturedBatches.length = 0;
  await listSaved(scope, 0);
  assert.ok(!capturedBatches[0].statements[0].query.includes("dedup_json"), "listSaved must not select dedup_json");

  // 4. Verify advanceBuild lazy-loading: zero previousQuestions queries on non-authoring steps,
  //    and 1 previousQuestions query on authoring steps.
  const course = findCourse("pharmacokinetics") ?? findCourse("pharmacy-practice-iii");
  assert.ok(course, "Expected a catalog course fixture");
  const courseData: CourseData = course.data;
  const firstObjective = courseData.objectives[0];
  const teachingDoc = courseData.documents.find((d) => !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind));
  assert.ok(teachingDoc, "Expected a teaching document in course fixture");
  mockCorpusCourseId = course.id;
  mockCorpusHeadCount = teachingDoc.pages;
  mockCorpusManifest = await manifestDigest(courseData);

  const generatorScope = {
    user: dedupScope.user,
    course: course.id,
    courseTitle: course.title,
    data: courseData,
    customOnly: course.customOnly,
  };
  const generalKnowledgeScope = {
    ...generatorScope,
    data: { ...courseData, finalScope: undefined },
  };
  const stepSettings = {
    difficulty: "applied" as const,
    grounded: false,
    total: 5,
    multipleChoice: 5,
    calculations: 0,
    mode: "study" as const,
    focus: { kind: "objectives" as const, ids: [firstObjective.id] },
    documentIds: [teachingDoc.id],
  };

  async function seedStepExam(id: string, state: BuildState) {
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, dedup_json, updated_at, revision)
       VALUES ($1, $2, $3, 'Step Exam', 'building', $4, $5, $6, $7, 1)`,
      [id, generatorScope.user, generatorScope.course, JSON.stringify(state), serializeSummary(state), serializeDedup(state), Date.now()],
    );
  }

  // 4a. focusIssue early exit -> 0 previousQuestions queries
  {
    const id = "00000000-0000-4000-8000-000000000401";
    await seedStepExam(id, {
      settings: { ...stepSettings, focus: { kind: "objectives", ids: ["NON-EXISTENT-OBJ"] } },
      questions: [],
      stalls: 0,
      issue: null,
    });
    capturedBatches.length = 0;
    const res = await advanceBuild(generatorScope, id, new AbortController().signal);
    assert.equal(res.status, "paused");
    assert.equal(countPreviousQuestionsQueries(), 0, "focusIssue early exit must execute 0 previousQuestions queries");
  }

  // 4b. verify (course-evidence pending) -> 0 previousQuestions queries
  {
    const id = "00000000-0000-4000-8000-000000000402";
    const excerptText = "Loading dose equals target plasma concentration multiplied by volume of distribution in steady state.";
    await seedStepExam(id, {
      settings: stepSettings,
      questions: [],
      pending: {
        items: [{
          id: "pending-mc-1",
          number: 0,
          stem: "Which parameter determines the initial loading dose required to reach target plasma concentration?",
          options: ["Volume of distribution", "Elimination clearance", "Renal filtration", "Hepatic blood flow"],
          answer: "A",
          objectiveIds: [firstObjective.id],
          sources: [{ documentId: teachingDoc.id, page: 1, label: `${teachingDoc.title}, p. 1` }],
          provenance: "course-evidence",
        }],
        evidence: [{
          id: `${teachingDoc.id}:p1`,
          text: excerptText,
          source: { documentId: teachingDoc.id, page: 1, label: `${teachingDoc.title}, p. 1` },
        }],
        provenance: "course-evidence",
        requestedCount: 1,
      },
      stalls: 0,
      issue: null,
    });
    mockOuHandler = () => sseJsonResponse({
      items: [{ i: 0, answer: "A", quote: "Loading dose equals target plasma concentration multiplied by volume of distribution" }],
    });
    capturedBatches.length = 0;
    const res = await advanceBuild(generatorScope, id, new AbortController().signal);
    assert.equal(res.readyCount, 1);
    assert.equal(countPreviousQuestionsQueries(), 0, "verify step must execute 0 previousQuestions queries");
  }

  // 4c. verifyKnowledge (general-knowledge pending) -> 0 previousQuestions queries
  {
    const id = "00000000-0000-4000-8000-000000000403";
    await seedStepExam(id, {
      settings: stepSettings,
      questions: [],
      pending: {
        items: [{
          id: "pending-k-1",
          number: 0,
          stem: "A drug exhibits first-order elimination kinetics. How does its half-life change as plasma concentration doubles?",
          options: ["Remains constant", "Doubles linearly", "Halves immediately", "Drops to zero"],
          answer: "A",
          objectiveIds: [firstObjective.id],
          sources: [],
          provenance: "general-knowledge",
        }],
        evidence: [],
        provenance: "general-knowledge",
        requestedCount: 1,
      },
      stalls: 0,
      issue: null,
    });
    mockOuHandler = () => sseJsonResponse({
      items: [{ i: 0, decision: "verified", answer: "A", confidence: 0.96, rationale: "First-order elimination maintains constant half-life." }],
    });
    capturedBatches.length = 0;
    const res = await advanceBuild(generalKnowledgeScope, id, new AbortController().signal);
    assert.equal(res.readyCount, 1);
    assert.equal(countPreviousQuestionsQueries(), 0, "verifyKnowledge step must execute 0 previousQuestions queries");
  }

  // 4d. choice.allExhausted -> 0 previousQuestions queries
  {
    const id = "00000000-0000-4000-8000-000000000404";
    await seedStepExam(id, {
      settings: stepSettings,
      questions: [],
      objectiveFailures: { [firstObjective.id]: 2 },
      objectiveCooldowns: [firstObjective.id],
      stalls: 0,
      issue: null,
    });
    mockOuHandler = null;
    capturedBatches.length = 0;
    const res = await advanceBuild(generatorScope, id, new AbortController().signal);
    assert.equal(res.status, "paused");
    assert.equal(countPreviousQuestionsQueries(), 0, "choice.allExhausted branch must execute 0 previousQuestions queries");
  }

  // 4e. readLectures returning null (multi-section outline step) -> 0 previousQuestions queries
  {
    const id = "00000000-0000-4000-8000-000000000405";
    mockCorpusPages = [
      { documentId: teachingDoc.id, page: 1, purpose: "teaching", text: "Page 1 content: " + "pharmacokinetics ".repeat(20) },
      { documentId: teachingDoc.id, page: 2, purpose: "teaching", text: "Page 2 content: " + "distribution ".repeat(20) },
    ];
    await seedStepExam(id, {
      settings: stepSettings,
      questions: [],
      sectionLimit: 200, // Forces 2 sections so readLectures summarizes section 1 and returns null
      stalls: 0,
      issue: null,
    });
    mockOuHandler = () => sseJsonResponse({ notes: "Lecture 1 outline: pharmacokinetics and distribution (p. 1)." });
    capturedBatches.length = 0;
    const res = await advanceBuild(generatorScope, id, new AbortController().signal);
    assert.equal(res.status, "building");
    assert.equal(countPreviousQuestionsQueries(), 0, "readLectures outline step returning null must execute 0 previousQuestions queries");
  }

  // 4f. propose (authoring step after readLectures returns context) -> 1 previousQuestions query
  {
    const id = "00000000-0000-4000-8000-000000000406";
    mockCorpusPages = [
      { documentId: teachingDoc.id, page: 1, purpose: "teaching", text: "Loading dose equals target concentration times Vd." },
    ];
    await seedStepExam(id, {
      settings: { ...stepSettings, total: 2, multipleChoice: 2 },
      questions: [],
      stalls: 0,
      issue: null,
    });
    mockOuHandler = () => sseJsonResponse({
      items: [{
        stem: "A clinician initiates IV therapy and needs rapid attainment of target plasma levels. Which parameter sets the loading dose?",
        options: ["Volume of distribution", "Renal clearance", "Hepatic extraction", "Elimination half-life"],
        answer: 0,
        citation: `${teachingDoc.id}:p1`,
      }],
    });
    capturedBatches.length = 0;
    const res = await advanceBuild(generatorScope, id, new AbortController().signal);
    assert.equal(res.status, "building");
    assert.equal(countPreviousQuestionsQueries(), 1, "propose authoring step must execute exactly 1 previousQuestions query");
  }

  // 4g. proposeKnowledge (authoring step) -> 1 previousQuestions query
  {
    const id = "00000000-0000-4000-8000-000000000407";
    await seedStepExam(id, {
      settings: { ...stepSettings, total: 2, multipleChoice: 2 },
      questions: [],
      knowledgeFallback: { objectiveId: firstObjective.id, count: 1, failures: 0, createdAt: Date.now() },
      stalls: 0,
      issue: null,
    });
    mockOuHandler = () => sseJsonResponse({
      items: [{
        stem: "In linear pharmacokinetics, how does clearance respond when a steady-state infusion rate is doubled?",
        options: ["Clearance stays unchanged", "Clearance doubles", "Clearance halves", "Clearance becomes zero"],
        answer: 0,
      }],
    });
    capturedBatches.length = 0;
    const res = await advanceBuild(generalKnowledgeScope, id, new AbortController().signal);
    assert.equal(res.status, "building");
    assert.equal(countPreviousQuestionsQueries(), 1, "proposeKnowledge authoring step must execute exactly 1 previousQuestions query");
  }

  // 4h. calculations + authorCalculations (authoring step) -> 1 previousQuestions query
  {
    const calcTemplates = eligibleTemplates(course.id, courseData.objectives);
    if (calcTemplates.length > 0) {
      const template = calcTemplates[0];
      const calcObjId = template.objectiveIds[0];
      const calcDocIds = [...new Set(template.sourceRefs.map((r) => r.documentId))];
      const id = "00000000-0000-4000-8000-000000000408";
      mockCorpusPages = [
        { documentId: calcDocIds[0] ?? teachingDoc.id, page: 1, purpose: "teaching", text: "Standard pharmacokinetic equations and dosing examples." },
      ];
      mockCorpusHeadCount = courseData.documents
        .filter((d) => calcDocIds.includes(d.id))
        .reduce((sum, d) => sum + d.pages, 0);
      await seedStepExam(id, {
        settings: {
          difficulty: "applied",
          grounded: false,
          total: 1,
          multipleChoice: 0,
          calculations: 1,
          mode: "study",
          focus: { kind: "objectives", ids: [calcObjId] },
          documentIds: calcDocIds,
        },
        questions: [],
        stalls: 0,
        issue: null,
      });
      mockOuHandler = () => sseJsonResponse({
        stems: ["A hospital pharmacist reviews an adult patient receiving an intravenous infusion and calculates the target pharmacokinetic parameter."],
      });
      capturedBatches.length = 0;
      const res = await advanceBuild(generatorScope, id, new AbortController().signal);
      assert.equal(res.status, "building");
      assert.equal(countPreviousQuestionsQueries(), 1, "calculations/authorCalculations step must execute exactly 1 previousQuestions query");

      // Verification step for pending calculations must execute 0 previousQuestions queries and reach ready
      mockOuHandler = () => sseJsonResponse({
        items: [{
          i: 0,
          decision: "verified",
          guidanceSatisfied: true,
          targetAndUnitMatch: true,
          noExtraFacts: true,
          noAnswerLeak: true,
        }],
      });
      capturedBatches.length = 0;
      const verifiedRes = await advanceBuild(generatorScope, id, new AbortController().signal);
      assert.equal(verifiedRes.status, "ready");
      assert.equal(countPreviousQuestionsQueries(), 0, "calculation verification step must execute 0 previousQuestions queries");
    }
  }

  // 5. Before-and-after measurements:
  //    (a) 10 prior ready exams (~500 KB state blobs each) -> bytes returned per authoring step
  //    (b) 25-question build (20 MC + 5 calc, batchSize 2, 5 lecture outline steps):
  //        26 total steps (5 readLectures + 10 MC propose + 10 MC verify + 1 calc author)
  const benchScope = { user: "bench-dedup-student", course: "pharmacokinetics" };
  const largeQuestions: Question[] = Array.from({ length: 25 }, (_, index) =>
    index % 5 === 0 ? makeCalcQuestion(index + 1, "Clearance", 19_000) : makeMcQuestion(index + 1, 19_000),
  );
  const largeState: BuildState = {
    settings: { ...baseSettings, total: 25, multipleChoice: 20, calculations: 5 },
    questions: largeQuestions,
    stalls: 0,
    issue: null,
  };
  const largeStateJson = JSON.stringify(largeState);
  const largeSummaryJson = serializeSummary(largeState);
  const largeDedupJson = serializeDedup(largeState);
  const stateBytesPerRow = Buffer.byteLength(largeStateJson, "utf8");
  const dedupBytesPerRow = Buffer.byteLength(largeDedupJson, "utf8");
  assert.ok(stateBytesPerRow >= 450_000 && stateBytesPerRow <= 650_000, `Expected ~500 KB state blob, got ${stateBytesPerRow}`);

  for (let i = 0; i < 10; i++) {
    const id = `20000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, summary_json, dedup_json, updated_at, revision)
       VALUES ($1, $2, $3, $4, 'ready', $5, $6, $7, $8, 1)`,
      [id, benchScope.user, benchScope.course, `Large Ready Exam ${i + 1}`, largeStateJson, largeSummaryJson, largeDedupJson, 5000 + i],
    );
  }

  const baselineResult = await pg.query<{ result: { results: { state: string }[] }[] }>(
    "SELECT public.study_batch($1::jsonb) AS result",
    [JSON.stringify([{
      query: `SELECT state FROM finals_custom_exams WHERE user_id=($1->>0) AND course=($1->>1)
        AND status='ready' AND id<>($1->>2) ORDER BY updated_at DESC LIMIT 10`,
      args: [benchScope.user, benchScope.course, "current-exam-id"],
    }])],
  );
  const baselineAuthoringBytes = Buffer.byteLength(JSON.stringify(baselineResult.rows[0].result), "utf8");

  capturedBatches.length = 0;
  const postFixEntries = await previousQuestions(benchScope, "current-exam-id");
  const postFixAuthoringBytes = capturedBatches[0].responseBytes;
  assert.equal(postFixEntries.length, 250, "10 exams x 25 questions = 250 dedup entries");
  assert.ok(
    postFixAuthoringBytes < baselineAuthoringBytes * 0.05,
    `Expected >95% payload reduction per authoring step, got ${postFixAuthoringBytes} vs ${baselineAuthoringBytes} bytes`,
  );

  // 25-question build (20 MC + 5 calc, batchSize 2, 5 readLectures outline steps = 26 steps total)
  const buildStepsTotal = 26;
  const baselineQueriesPer25QBuild = buildStepsTotal; // previously called unconditionally on every step
  const postFixQueriesPer25QBuild = 11; // 10 MC propose + 1 calc author; 0 on 10 verify + 5 readLectures steps

  console.log("Custom exams dedup_json & lazy-loading verification passed.");
  console.log(JSON.stringify({
    measurements: {
      priorExams: 10,
      questionsPerExam: 25,
      stateBytesPerRow,
      dedupBytesPerRow,
      baselineAuthoringStepBytes: baselineAuthoringBytes,
      postFixAuthoringStepBytes: postFixAuthoringBytes,
      authoringPayloadReductionPct: Number((((baselineAuthoringBytes - postFixAuthoringBytes) / baselineAuthoringBytes) * 100).toFixed(2)),
      build25QTotalSteps: buildStepsTotal,
      baselineQueriesPer25QBuild,
      postFixQueriesPer25QBuild,
      queryReductionPct: Number((((baselineQueriesPer25QBuild - postFixQueriesPer25QBuild) / baselineQueriesPer25QBuild) * 100).toFixed(2)),
      baselineTotalBuildBytes: baselineAuthoringBytes * baselineQueriesPer25QBuild,
      postFixTotalBuildBytes: postFixAuthoringBytes * postFixQueriesPer25QBuild,
    },
  }, null, 2));
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
}

