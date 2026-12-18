import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true }))
  .filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));

const course = "pharmacy-practice-iii";
const data = JSON.parse(await readFile(new URL("../data/" + course + ".json", import.meta.url), "utf8"));

let d1;
let metrics;
resetMetrics();

function resetMetrics() {
  metrics = {
    roundTrips: 0,
    batchCalls: 0,
    prepareCalls: 0,
    statements: [],
  };
  return metrics;
}

function translatePgToSqlite(query, args) {
  const bound = [];
  let sql = query.replace(/\(\$1->>(\d+)\)(?:::bigint)?/g, (_, idx) => {
    bound.push(args[Number(idx)]);
    return "?";
  });
  sql = sql.replace(/\(\$1->(\d+)\)/g, (_, idx) => {
    bound.push(JSON.stringify(args[Number(idx)]));
    return "?";
  });
  sql = sql
    .replace(/\bGREATEST\(/gi, "MAX(")
    .replace(/\bLEAST\(/gi, "MIN(")
    .replace(/jsonb_array_elements_text\(\?::jsonb\)/gi, "json_each(?)");
  return { sql, bound };
}

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "review-queue-perf" },
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL: "http://supabase.local",
    SUPABASE_SECRET_KEY: "test-service-role-key",
    FINALS_LIVE_AI: "false",
    FINALS_MAINTENANCE: "false",
    FINALS_PRIVATE_CHAT: "false",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.origin !== "http://supabase.local") {
      throw new Error(`Unexpected outbound request: ${request.url}`);
    }
    if (url.pathname === "/auth/v1/user") {
      const auth = request.headers.get("authorization") ?? "";
      const userId = auth.replace(/^Bearer\s+/i, "").trim();
      if (!userId) return Response.json({ message: "Unauthorized" }, { status: 401 });
      return Response.json({
        id: userId,
        email: `${userId}@oucop.test`,
        email_confirmed_at: "2026-01-01T00:00:00.000Z",
        app_metadata: {},
      });
    }
    if (url.pathname === "/rest/v1/rpc/study_batch") {
      const { statements } = await request.json();
      metrics.roundTrips += 1;
      if (statements.length > 1) metrics.batchCalls += 1;
      const prepared = statements.map(({ query, args }) => {
        const { sql, bound } = translatePgToSqlite(query, args);
        metrics.prepareCalls += 1;
        metrics.statements.push({ sql, bound });
        return d1.prepare(sql).bind(...bound);
      });
      const results = await d1.batch(prepared);
      return Response.json(
        results.map((result) => ({
          results: result.results ?? [],
          meta: { changes: result.meta?.changes ?? 0 },
          success: result.success ?? true,
        })),
      );
    }
    return Response.json({ error: `Unhandled supabase path ${url.pathname}` }, { status: 404 });
  },
});

async function apiJson(path, user, payload, expectedStatus = 200) {
  const response = await worker.dispatchFetch("http://localhost" + path, {
    method: payload ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Cookie: `oucop_access=${user}`,
    },
    body: payload ? JSON.stringify(payload) : undefined,
  });
  const body = await response.json();
  assert.equal(response.status, expectedStatus, `HTTP ${response.status}: ${JSON.stringify(body)}`);
  return body;
}

function countMatching(pattern) {
  return metrics.statements.filter(({ sql }) => pattern.test(sql)).length;
}

try {
  d1 = await worker.getD1Database("DB");

  // 1. Apply Drizzle migrations plus the finals_review_order index migration
  const migrationsDir = new URL("../drizzle/", import.meta.url);
  const migrationFiles = (await readdir(migrationsDir))
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_")
    .sort();
  for (const file of migrationFiles) {
    const sql = await readFile(new URL(file, migrationsDir), "utf8");
    const parts = sql
      .split("--> statement-breakpoint")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length) {
      await d1.batch(parts.map((part) => d1.prepare(part)));
    }
  }
  const indexMigration = (await readFile(
    new URL("../supabase/migrations/202612180008_finals_review_order.sql", import.meta.url),
    "utf8",
  )).replace(/\bstudy\./g, "").trim();
  assert.ok(
    indexMigration.includes("finals_review_order"),
    "Expected supabase/migrations/202612180008_finals_review_order.sql to define finals_review_order",
  );
  await d1.batch([d1.prepare(indexMigration)]);

  // 2. Verify EXPLAIN QUERY PLAN for listReviewState uses finals_review_order without TEMP B-TREE
  const planChecks = [
    {
      name: "all (unbounded)",
      sql: `EXPLAIN QUERY PLAN
        SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
        WHERE user_id=? AND course=? AND (missed=1 OR flagged=1)
        ORDER BY last_submission_at DESC, last_submission_id DESC, question_id`,
      args: ["perf-user", course],
    },
    {
      name: "missed (LIMIT 15)",
      sql: `EXPLAIN QUERY PLAN
        SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
        WHERE user_id=? AND course=? AND missed=1
        ORDER BY last_submission_at DESC, last_submission_id DESC, question_id LIMIT ?`,
      args: ["perf-user", course, 15],
    },
    {
      name: "flagged (LIMIT 15)",
      sql: `EXPLAIN QUERY PLAN
        SELECT question_id, attempt_id, missed, flagged, due_at, streak FROM finals_review_state
        WHERE user_id=? AND course=? AND flagged=1
        ORDER BY last_submission_at DESC, last_submission_id DESC, question_id LIMIT ?`,
      args: ["perf-user", course, 15],
    },
  ];
  for (const check of planChecks) {
    const plan = await d1.prepare(check.sql).bind(...check.args).all();
    const details = plan.results.map((row) => row.detail).join(" | ");
    console.log(`[EXPLAIN QUERY PLAN] ${check.name}: ${details}`);
    assert.match(details, /finals_review_order/, `Expected finals_review_order index for ${check.name}: ${details}`);
    assert.doesNotMatch(details, /USE TEMP B-TREE FOR ORDER BY/i, `Unexpected TEMP B-TREE sort for ${check.name}: ${details}`);
  }

  // 3. Seed 16 pending attempts (12 premade + 4 custom exams without snapshots) covering 100 review items
  const user = "perf-student-1";
  const allPremade = [...data.exams.V1, ...data.exams.V2];
  assert.ok(allPremade.length >= 76, "Need at least 76 premade questions");
  const baseTime = Date.now() - 86_400_000 * 5;
  const seedStatements = [];

  // 4 custom exams (6 questions each = 24 custom questions)
  const customExams = [];
  for (let i = 0; i < 4; i++) {
    const customId = crypto.randomUUID();
    const customQuestions = Array.from({ length: 6 }, (_, qIndex) => {
      const template = allPremade[qIndex];
      return {
        ...template,
        id: `custom-${i}-${qIndex}`,
        number: qIndex + 1,
        stem: `Custom exam ${i + 1} question ${qIndex + 1}: ${template.stem}`,
        answer: "A",
      };
    });
    const buildState = {
      settings: { total: 6, multipleChoice: 6, calculations: 0, mode: "study", focus: { kind: "all" } },
      questions: customQuestions,
    };
    seedStatements.push(
      d1.prepare(`
        INSERT INTO finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
        VALUES (?, ?, ?, ?, 'ready', ?, ?, 1)
      `).bind(customId, user, course, `Custom Set ${i + 1}`, JSON.stringify(buildState), baseTime + i * 1000),
    );
    customExams.push({ customId, questions: customQuestions });
  }

  // 12 premade attempts (covering 76 unique premade questions: 8 attempts of 6 + 4 attempts of 7 = 76)
  // Plus 4 custom exam attempts (24 unique custom questions) = 16 pending attempts, 100 total unique questions!
  let premadeOffset = 0;
  let flaggedCount = 0;
  let missedCount = 0;
  for (let i = 0; i < 16; i++) {
    const attemptId = crypto.randomUUID();
    const submittedAt = baseTime + (i + 1) * 60_000;
    const reviewSynced = i < 8 ? 2 : 0; // 8 pending (review_synced=2) + 8 legacy (review_synced=0)
    const isCustom = i >= 12;
    const custom = isCustom ? customExams[i - 12] : null;
    const count = isCustom ? 6 : (i < 8 ? 6 : 7);
    const qs = isCustom ? custom.questions : allPremade.slice(premadeOffset, premadeOffset + count);
    if (!isCustom) premadeOffset += count;

    const answers = {};
    const flags = [];
    for (let j = 0; j < qs.length; j++) {
      const q = qs[j];
      // Make ~75% missed and ~40% flagged (every question is either missed or flagged => 100 review items)
      const isMissed = (i + j) % 4 !== 0;
      const isFlagged = !isMissed || j % 2 === 0;
      answers[q.id] = isMissed ? (q.answer === "A" ? "B" : "A") : q.answer;
      if (isFlagged) {
        flags.push(q.id);
        flaggedCount += 1;
      }
      if (isMissed) missedCount += 1;
    }

    const state = {
      questionIds: qs.map((q) => q.id),
      answers,
      flags,
      checked: [],
      cursor: 0,
      // Deliberately omit `snapshot` for custom exams so readySets is exercised!
    };
    seedStatements.push(
      d1.prepare(`
        INSERT INTO finals_attempts (
          id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, submitted_at, score, review_synced, revision, state
        ) VALUES (?, ?, ?, ?, ?, ?, 'exam', ?, ?, ?, ?, ?, 1, ?)
      `).bind(
        attemptId,
        user,
        course,
        isCustom ? null : "V1",
        custom ? custom.customId : null,
        isCustom ? `Custom Attempt ${i - 11}` : `Practice Attempt ${i + 1}`,
        submittedAt - 30_000,
        submittedAt,
        submittedAt,
        qs.length - qs.filter((q) => answers[q.id] !== q.answer).length,
        reviewSynced,
        JSON.stringify(state),
      ),
    );
  }
  await d1.batch(seedStatements);
  assert.equal(premadeOffset, 76, "Expected 76 premade questions seeded");

  // 4. Benchmark 1: Review queue with 16 pending attempts + custom exams + 100 review items
  resetMetrics();
  const t0 = performance.now();
  const coldReview = await apiJson(`/api/finals/${course}?view=review`, user);
  const coldMs = performance.now() - t0;
  const coldMetrics = { ...metrics, statements: [...metrics.statements] };

  console.log(
    `[BENCHMARK 1 - 16 pending attempts, custom exams, 100 review items] ` +
    `roundTrips=${coldMetrics.roundTrips} prepareCalls=${coldMetrics.prepareCalls} batchCalls=${coldMetrics.batchCalls} latency=${coldMs.toFixed(1)}ms`,
  );

  assert.equal(coldReview.items.length, 100, "Expected 100 review items");
  assert.equal(coldReview.hasSubmissions, true);
  assert.equal(coldReview.importingHistory, false);
  assert.ok(coldReview.dueCount > 0 && coldReview.dueCount <= 5);
  assert.ok(coldReview.objectives.length > 0);
  assert.equal(coldReview.coverage.length, data.objectives.length);

  assert.ok(
    coldMetrics.roundTrips < 12,
    `Expected < 12 DB round-trips for 16 pending attempts, got ${coldMetrics.roundTrips}`,
  );
  assert.equal(
    countMatching(/FROM finals_question_corrections c/i),
    1,
    "Expected loadQuestionCorrections to run exactly once",
  );
  assert.equal(
    countMatching(/SELECT \* FROM finals_attempts WHERE id=\?/i),
    0,
    "Expected zero per-attempt SELECT * FROM finals_attempts WHERE id=? queries",
  );
  assert.equal(
    countMatching(/EXISTS \(SELECT 1 FROM finals_question_corrections/i),
    0,
    "Expected refreshCorrectedReviewEntries to short-circuit when corrections map is empty",
  );
  assert.equal(
    countMatching(/FROM finals_custom_exams/i),
    1,
    "Expected custom exams to be batch-fetched once across the entire request",
  );

  // 5. Benchmark 2: Synced review queue with 100 review items
  resetMetrics();
  const t1 = performance.now();
  const warmReview = await apiJson(`/api/finals/${course}?view=review`, user);
  const warmMs = performance.now() - t1;
  const warmMetrics = { ...metrics, statements: [...metrics.statements] };

  console.log(
    `[BENCHMARK 2 - synced review queue, 100 review items] ` +
    `roundTrips=${warmMetrics.roundTrips} prepareCalls=${warmMetrics.prepareCalls} batchCalls=${warmMetrics.batchCalls} latency=${warmMs.toFixed(1)}ms`,
  );

  assert.ok(
    warmMetrics.roundTrips <= 5,
    `Expected <= 5 DB round-trips for synced review queue, got ${warmMetrics.roundTrips}`,
  );
  assert.equal(
    countMatching(/FROM finals_question_corrections c/i),
    1,
    "Expected loadQuestionCorrections to run once on synced review queue",
  );
  assert.equal(
    countMatching(/review_synced=2|review_synced=0/i),
    0,
    "Expected syncReviewHistory to be skipped when reviewRecords confirmed all <200 attempts are synced",
  );
  assert.equal(
    countMatching(/FROM finals_attempts[\s\S]*AND id IN \(/i),
    0,
    "Expected reviewDetails to reuse cached attempts with zero extra finals_attempts fetches",
  );
  assert.deepEqual(warmReview, coldReview, "Synced review payload must exactly match initial review payload");

  // 6. Verify startAttempt for review drills uses filtered + LIMIT 15 listReviewState
  resetMetrics();
  const missedDrill = await apiJson(`/api/finals/${course}`, user, {
    action: "start",
    id: crypto.randomUUID(),
    mode: "study",
    focus: "review",
    reviewFilter: "missed",
  });
  assert.equal(missedDrill.total, Math.min(15, missedCount));
  const missedStateStmt = metrics.statements.find(({ sql }) => /FROM finals_review_state[\s\S]*missed=1/i.test(sql));
  assert.ok(missedStateStmt, "Expected listReviewState to filter by missed=1 in SQL");
  assert.match(missedStateStmt.sql, /LIMIT \?/i, "Expected listReviewState to apply LIMIT ?");
  assert.equal(missedStateStmt.bound.at(-1), 15, "Expected LIMIT 15 for review drill");
  assert.equal(countMatching(/FROM finals_question_corrections c/i), 1, "Expected 1 loadQuestionCorrections in startAttempt");

  resetMetrics();
  const flaggedDrill = await apiJson(`/api/finals/${course}`, user, {
    action: "start",
    id: crypto.randomUUID(),
    mode: "study",
    focus: "review",
    reviewFilter: "flagged",
  });
  assert.equal(flaggedDrill.total, Math.min(15, flaggedCount));
  const flaggedStateStmt = metrics.statements.find(({ sql }) => /FROM finals_review_state[\s\S]*flagged=1/i.test(sql));
  assert.ok(flaggedStateStmt, "Expected listReviewState to filter by flagged=1 in SQL");
  assert.match(flaggedStateStmt.sql, /LIMIT \?/i, "Expected listReviewState to apply LIMIT ?");
  assert.equal(flaggedStateStmt.bound.at(-1), 15, "Expected LIMIT 15 for flagged review drill");

  resetMetrics();
  const dueDrill = await apiJson(`/api/finals/${course}`, user, {
    action: "start",
    id: crypto.randomUUID(),
    mode: "study",
    focus: "due",
  });
  assert.equal(dueDrill.title, "Due review drill");
  assert.ok(dueDrill.total > 0 && dueDrill.total <= 5);

  // 7. Verify active correction triggers refreshCorrectedReviewEntries and updates missed state
  const missedItem = warmReview.items.find((item) => item.missed && !item.flagged);
  assert.ok(missedItem, "Expected at least one missed-only item for correction test");
  const correctionRevision = JSON.stringify({
    answer: missedItem.response,
    rationale: "Corrected rationale",
    sources: [],
  });
  await d1.prepare(`
    INSERT INTO finals_question_corrections (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
    VALUES (?, ?, '', ?, 'original', '{}', ?, '[]', ?)
  `).bind(crypto.randomUUID(), course, missedItem.id, correctionRevision, Date.now()).run();

  resetMetrics();
  const correctedReview = await apiJson(`/api/finals/${course}?view=review`, user);
  assert.equal(
    countMatching(/SELECT c\.id,c\.question_id,c\.revision FROM finals_question_corrections c/i),
    1,
    "Expected loadQuestionCorrections to run once even when corrections are active",
  );
  assert.equal(
    countMatching(/EXISTS \(SELECT 1 FROM finals_question_corrections/i),
    1,
    "Expected refreshCorrectedReviewEntries to run when corrections are non-empty",
  );
  assert.ok(
    !correctedReview.items.some((item) => item.id === missedItem.id),
    "Expected corrected missed-only question to be removed from review queue",
  );

  console.log("All review queue performance and correctness assertions passed!");
} finally {
  await worker.dispose();
}
