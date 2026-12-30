import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { AttemptState, AttemptSummary, CourseData, CourseReadiness, Question, VersionActivity } from "../lib/finals/types";

const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

const sampleQuestions: Question[] = (
  fullCourseData.drills?.length
    ? fullCourseData.drills
    : Object.values(fullCourseData.exams).flat()
).slice(0, 10);
assert.ok(sampleQuestions.length >= 10, "Expected at least 10 sample questions in course data");

type LoggedStudyBatch = {
  queries: string[];
  responseBytes: number;
  responseText: string;
  results: { results: Record<string, unknown>[]; meta: { changes: number }; success: boolean }[];
};

const batchLog: LoggedStudyBatch[] = [];
const pg = new PGlite();

const studyMigration = await readFile(
  path.join(root, "supabase/migrations/202612180002_study.sql"),
  "utf8",
);
const batchMigration = await readFile(
  path.join(root, "supabase/migrations/202612180007_ai_admission_and_study_batch.sql"),
  "utf8",
);
const reviewSummaryMigration = await readFile(
  path.join(root, "supabase/migrations/202612180035_finals_attempts_review_summary.sql"),
  "utf8",
);
await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
await pg.exec(studyMigration);
await pg.exec(batchMigration);
await pg.exec(reviewSummaryMigration);

const rawJsonParse = JSON.parse;
let attemptStateParseCount = 0;

function withParseCounter<T>(fn: () => Promise<T>): Promise<{ result: T; parses: number }> {
  attemptStateParseCount = 0;
  const patchedParse: typeof JSON.parse = function patchedJsonParse(
    text: string,
    reviver?: (this: unknown, key: string, value: unknown) => unknown,
  ) {
    if (typeof text === "string" && text.startsWith("{") && text.includes('"questionIds"')) {
      attemptStateParseCount += 1;
    }
    return rawJsonParse.call(JSON, text, reviver);
  };
  JSON.parse = patchedParse;
  return fn().then(
    (result) => {
      JSON.parse = rawJsonParse;
      return { result, parses: attemptStateParseCount };
    },
    (error) => {
      JSON.parse = rawJsonParse;
      throw error;
    },
  );
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = rawJsonParse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
    };
    const res = await pg.query<{ out: LoggedStudyBatch["results"] }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify(body.statements)],
    );
    const results = res.rows[0]?.out ?? [];
    const responseText = JSON.stringify(results);
    batchLog.push({
      queries: body.statements.map((s) => s.query),
      responseBytes: Buffer.byteLength(responseText, "utf8"),
      responseText,
      results,
    });
    return new Response(responseText, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    const parsedUrl = new URL(url);
    const versionParam = parsedUrl.searchParams.get("version");
    const targetVersion = versionParam?.startsWith("eq.") ? versionParam.slice(3) : undefined;
    const rows = Object.entries(fullCourseData.exams)
      .filter(([v]) => !targetVersion || v === targetVersion)
      .flatMap(([v, questions]) => questions.map((payload) => ({ version: v, payload })));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const bundled = await build({
  stdin: {
    contents: `
      export {
        launcherSummary,
        latestCoursePractice,
        listAttempts,
      } from "./lib/finals/attempts";
      export { db } from "./lib/finals/db";
    `,
    resolveDir: root,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  absWorkingDir: root,
  plugins: [
    {
      name: "attempt-projection-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "cloudflare:workers",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^cloudflare:workers$/, namespace: "fixture" }, () => ({
          contents: `
            export const env = {
              SUPABASE_URL: "https://fixture.supabase.co",
              SUPABASE_SECRET_KEY: "fixture-secret-key",
              SUPABASE_PUBLISHABLE_KEY: "fixture-publishable-key",
            };
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "attempt-projection-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type Scope = { user: string; course: string; data: CourseData };
type BundleApi = {
  launcherSummary: (user: string) => Promise<{
    resume: {
      course: string;
      courseTitle: string;
      attempt: AttemptSummary;
      serverTime: number;
    } | null;
    recent: { id: string; course: string; title: string } | null;
    readiness: Record<string, CourseReadiness>;
  }>;
  latestCoursePractice: (scope: Scope) => Promise<{
    open: AttemptSummary | null;
    expired: AttemptSummary | null;
    versions: VersionActivity[];
  }>;
  listAttempts: (scope: Scope, offset?: number) => Promise<{
    attempts: AttemptSummary[];
    more: boolean;
  }>;
  db: () => {
    prepare: (sql: string) => {
      bind: (...args: unknown[]) => {
        all: <T = Record<string, unknown>>() => Promise<{ results: T[] }>;
        first: <T = Record<string, unknown>>() => Promise<T | null>;
      };
    };
  };
};

const api = (await import(bundlePath)) as BundleApi;

function makeDrillState(questions: Question[], answeredCount: number): AttemptState {
  const answers: AttemptState["answers"] = {};
  const requiredFields: Record<string, string[]> = {};
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    requiredFields[q.id] = q.fields?.map((f) => f.id) ?? [];
    if (i < answeredCount) {
      if (q.fields?.length) {
        answers[q.id] = Object.fromEntries(q.fields.map((f) => [f.id, f.expected]));
      } else {
        answers[q.id] = q.answer ?? "A";
      }
    }
  }
  return {
    questionIds: questions.map((q) => q.id),
    answers,
    flags: questions.slice(0, 3).map((q) => q.id),
    checked: questions.slice(0, 5).map((q) => q.id),
    cursor: 2,
    requiredFields,
    snapshot: questions,
    gradingRevisions: Object.fromEntries(questions.map((q) => [q.id, "rev-1"])),
  };
}

async function measure<T>(fn: () => Promise<T>) {
  batchLog.length = 0;
  const { result, parses } = await withParseCounter(fn);
  const batches = batchLog.map((b) => ({ ...b }));
  const totalBytes = batches.reduce((sum, b) => sum + b.responseBytes, 0);
  return { result, parses, batches, totalBytes };
}

function assertNoStrippedKeys(
  batches: LoggedStudyBatch[],
  label: string,
  forbiddenKeys: readonly string[] = ["snapshot", "flags", "checked", "gradingRevisions"],
) {
  for (const batch of batches) {
    for (const stmt of batch.results) {
      for (const row of stmt.results) {
        if (typeof row.state !== "string") continue;
        const parsed = rawJsonParse(row.state) as Record<string, unknown>;
        for (const forbidden of forbiddenKeys) {
          assert.equal(
            Object.hasOwn(parsed, forbidden),
            false,
            `${label}: stripped state must not contain "${forbidden}"`,
          );
        }
      }
    }
  }
}

try {
  const userId = "bench-user";
  const scope: Scope = { user: userId, course, data: fullCourseData };
  const now = Date.now();

  // Seed 31 submitted drill attempts with embedded Question[] snapshots so listAttempts returns 30 + more=true.
  for (let i = 0; i < 31; i += 1) {
    const answered = (i % 10) + 1;
    const score = Math.min(answered, 8);
    const state = makeDrillState(sampleQuestions, answered);
    const ts = now - (40 - i) * 60_000;
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
       VALUES ($1, $2, $3, NULL, $4, 'study', $5, $6, NULL, $7, $8, 1, $9, NULL, 1)`,
      [
        `drill-submitted-${String(i).padStart(2, "0")}`,
        userId,
        course,
        `Mixed practice #${i + 1}`,
        ts - 30_000,
        ts,
        ts,
        score,
        JSON.stringify(state),
      ],
    );
  }

  // Seed 1 open drill attempt with embedded snapshot (for latestCoursePractice & launcherSummary).
  const openState = makeDrillState(sampleQuestions, 4);
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, $4, 'study', $5, $6, $7, NULL, NULL, 1, $8, NULL)`,
    [
      "drill-open-latest",
      userId,
      course,
      "Mixed practice (open)",
      now - 10_000,
      now - 5_000,
      now + 3_600_000,
      JSON.stringify(openState),
    ],
  );

  // Seed a due review item for launcherSummary readiness.
  await pg.query(
    `INSERT INTO study.finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, streak, due_from_flag)
     VALUES ($1, $2, $3, $4, 1, 0, $5, 0, 0)`,
    [userId, course, sampleQuestions[0].id, "drill-submitted-30", now - 1_000],
  );

  // --- Baseline measurements (pre-patch SQL & double-parse behavior) ---
  const baselineReadiness = await measure(async () => {
    const dueRows = await api.db()
      .prepare(`SELECT course, COUNT(*) AS due FROM finals_review_state
        WHERE user_id=? AND course IN (?) AND due_at IS NOT NULL AND due_at<=? GROUP BY course`)
      .bind(userId, course, now)
      .all<{ course: string; due: number | string }>();
    const latestRows = await api.db()
      .prepare(`SELECT course, score, state FROM (
        SELECT course, score, state, ROW_NUMBER() OVER (
          PARTITION BY course ORDER BY submitted_at DESC, id DESC
        ) AS rank FROM finals_attempts
        WHERE user_id=? AND submitted_at IS NOT NULL AND score IS NOT NULL AND course IN (?)
      ) AS latest WHERE rank=1`)
      .bind(userId, course)
      .all<{ course: string; score: number | string; state: string }>();
    const out: Record<string, CourseReadiness> = {};
    for (const row of dueRows.results) {
      const due = Number(row.due) || 0;
      if (due > 0) out[row.course] = { due, latestPercent: null };
    }
    for (const row of latestRows.results) {
      const parsed = JSON.parse(row.state) as Partial<AttemptState>;
      const total = Array.isArray(parsed.questionIds) ? parsed.questionIds.length : 0;
      if (total <= 0) continue;
      out[row.course] = { due: out[row.course]?.due ?? 0, latestPercent: Math.round((Number(row.score) / total) * 100) };
    }
    return out;
  });

  const baselineLauncherPractice = await measure(async () => {
    const row = await api.db()
      .prepare(`SELECT *, course FROM finals_attempts WHERE user_id=? AND submitted_at IS NULL
        AND (deadline IS NULL OR deadline>?) AND course IN (?) ORDER BY updated_at DESC, id DESC LIMIT 1`)
      .bind(userId, now, course)
      .first<Record<string, unknown>>();
    if (row && typeof row.state === "string") JSON.parse(row.state);
    return row;
  });

  const baselineCoursePractice = await measure(async () => {
    const open = await api.db()
      .prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NULL
        AND (deadline IS NULL OR deadline>?) ORDER BY updated_at DESC, id DESC LIMIT 1`)
      .bind(userId, course, now)
      .first<Record<string, unknown>>();
    const latestSubmitted = await api.db()
      .prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? AND submitted_at IS NOT NULL
        ORDER BY submitted_at DESC, id DESC LIMIT 1`)
      .bind(userId, course)
      .first<Record<string, unknown>>();
    if (open && typeof open.state === "string") JSON.parse(open.state);
    return { open, latestSubmitted };
  });

  // For listAttempts baseline: 30 submitted rows (offset=1 skips the 1 open row so all 30 are submitted).
  const baselineListAttempts = await measure(async () => {
    const records = await api.db()
      .prepare(`SELECT * FROM finals_attempts WHERE user_id=? AND course=? ORDER BY updated_at DESC, id DESC LIMIT 31 OFFSET 1`)
      .bind(userId, course)
      .all<Record<string, unknown>>();
    const attempts: AttemptSummary[] = records.results.slice(0, 30).map((row) => {
      // Simulate baseline double parse (once in listAttempts map, once in summary).
      const s1 = JSON.parse(String(row.state)) as AttemptState;
      const s2 = JSON.parse(String(row.state)) as AttemptState;
      const answered = s2.questionIds.filter((id) => {
        const answer = s2.answers[id];
        const fields = s2.requiredFields?.[id];
        return fields?.length
          ? typeof answer === "object" && fields.every((field) => answer[field]?.trim())
          : typeof answer === "string";
      }).length;
      return {
        id: String(row.id),
        version: (row.version as string | null) ?? null,
        customExamId: (row.custom_exam_id as string | null) ?? null,
        kind: row.custom_exam_id ? "ai" : row.version ? "premade" : "drill",
        title: String(row.title),
        mode: row.mode as "exam" | "study",
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        deadline: row.deadline === null ? null : Number(row.deadline),
        submittedAt: row.submitted_at === null ? null : Number(row.submitted_at),
        score: row.score === null ? null : Number(row.score),
        total: s1.questionIds.length,
        answered,
      };
    });
    return { attempts, more: records.results.length > 30 };
  });

  // --- Patched measurements ---
  const patchedLauncherSummary = await measure(() => api.launcherSummary(userId));
  const patchedCoursePractice = await measure(() => api.latestCoursePractice(scope));
  const patchedListAttempts = await measure(() => api.listAttempts(scope, 1));

  // 1. Verify exact functional parity.
  assert.deepEqual(patchedLauncherSummary.result.readiness, baselineReadiness.result, "launcherSummary readiness output mismatch");
  assert.ok(patchedLauncherSummary.result.resume, "launcherSummary should return open resume attempt");
  assert.equal(patchedLauncherSummary.result.resume.course, course);
  assert.equal(patchedLauncherSummary.result.resume.attempt.id, "drill-open-latest");
  assert.equal(patchedLauncherSummary.result.resume.attempt.total, 10);
  assert.equal(patchedLauncherSummary.result.resume.attempt.answered, 4);
  assert.ok(patchedLauncherSummary.result.recent, "launcherSummary should return latest submitted recent attempt");
  assert.equal(patchedLauncherSummary.result.recent.course, course);

  assert.equal(patchedCoursePractice.result.expired, null, "non-expired latestSubmitted must yield expired=null");
  assert.ok(patchedCoursePractice.result.open, "latestCoursePractice should return open attempt");
  assert.deepEqual(patchedCoursePractice.result.open, patchedLauncherSummary.result.resume.attempt);

  assert.equal(patchedListAttempts.result.attempts.length, 30);
  assert.equal(patchedListAttempts.result.more, true);
  assert.deepEqual(patchedListAttempts.result, baselineListAttempts.result, "listAttempts output mismatch");

  // 2. Verify launcherSummary readiness statements never select state and only resume calls JSON.parse once.
  assert.equal(patchedLauncherSummary.parses, 1, "launcherSummary must call JSON.parse only once (for resume, never for readiness)");
  for (const batch of patchedLauncherSummary.batches) {
    batch.results.forEach((stmt, idx) => {
      const query = batch.queries[idx] ?? "";
      if (query.includes("submitted_at IS NULL")) return;
      for (const row of stmt.results) {
        assert.equal(Object.hasOwn(row, "state"), false, "launcherSummary non-resume queries must not select state");
      }
    });
  }

  // 3. Verify latestCoursePractice transfers zero state bytes for non-expired latestSubmitted.
  const latestSubmittedBatch = patchedCoursePractice.batches.find((b) =>
    b.queries.some((q) => q.includes("ORDER BY submitted_at DESC, id DESC LIMIT 1")),
  );
  assert.ok(latestSubmittedBatch, "expected latestSubmitted query in latestCoursePractice");
  const latestSubmittedIdx = latestSubmittedBatch.queries.findIndex((q) =>
    q.includes("ORDER BY submitted_at DESC, id DESC LIMIT 1"),
  );
  const submittedRow = latestSubmittedBatch.results[latestSubmittedIdx]?.results[0];
  assert.ok(submittedRow, "expected latestSubmitted row");
  assert.equal(Object.hasOwn(submittedRow, "state"), false, "latestSubmitted must not transfer state when not expired");
  assert.deepEqual(
    Object.keys(submittedRow).sort(),
    ["deadline", "id", "submitted_at"],
    "latestSubmitted must select only id, deadline, submitted_at",
  );

  // 4. Verify stripped JSON projection excludes snapshot/flags/checked (and gradingRevisions for open-attempt summaries).
  assertNoStrippedKeys(patchedLauncherSummary.batches, "launcherSummary");
  assertNoStrippedKeys(patchedCoursePractice.batches, "latestCoursePractice");
  assertNoStrippedKeys(patchedListAttempts.batches, "listAttempts", ["snapshot", "flags", "checked"]);
  const listAttemptsRows = patchedListAttempts.batches[0]?.results[1]?.results ?? [];
  assert.ok(listAttemptsRows.length > 0, "expected listAttempts rows in initial study_batch");
  for (const row of listAttemptsRows) {
    assert.equal(typeof row.state, "string");
    const parsed = rawJsonParse(String(row.state)) as Record<string, unknown>;
    assert.equal(
      Object.hasOwn(parsed, "gradingRevisions"),
      true,
      "listAttempts projection must preserve gradingRevisions for reconciliation filtering",
    );
  }

  // 5. Verify listAttempts parses at most once per row (30 vs 60 baseline).
  assert.equal(baselineListAttempts.parses, 60, "baseline should double-parse 30 submitted rows");
  assert.ok(
    patchedListAttempts.parses <= 30,
    `listAttempts must parse at most once per row (got ${patchedListAttempts.parses})`,
  );

  // 6. Verify >= 70% PostgREST payload byte reduction across all queries.
  const comparisons = [
    {
      name: "launcherSummary",
      baseline: baselineReadiness.totalBytes + baselineLauncherPractice.totalBytes,
      patched: patchedLauncherSummary.totalBytes,
    },
    { name: "latestCoursePractice", baseline: baselineCoursePractice.totalBytes, patched: patchedCoursePractice.totalBytes },
    { name: "listAttempts", baseline: baselineListAttempts.totalBytes, patched: patchedListAttempts.totalBytes },
  ];
  for (const item of comparisons) {
    const reduction = (item.baseline - item.patched) / item.baseline;
    console.log(
      `[bench] ${item.name}: ${item.baseline}B -> ${item.patched}B (-${(reduction * 100).toFixed(1)}%)`,
    );
    assert.ok(
      reduction >= 0.7,
      `${item.name} byte reduction ${(reduction * 100).toFixed(1)}% is below 70% target`,
    );
  }
  console.log(
    `[bench] listAttempts JSON.parse calls (30 submitted rows): ${baselineListAttempts.parses} -> ${patchedListAttempts.parses}`,
  );

  // 7. Edge case: expired latestCoursePractice fetches full AttemptRow, reconciles score, and preserves snapshot/flags/checked.
  const expiredState = makeDrillState(sampleQuestions, 10);
  const expiredDeadline = now - 5_000;
  const expiredSubmittedAt = now - 1_000;
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, $4, 'exam', $5, $6, $7, $8, NULL, 1, $9, NULL)`,
    [
      "drill-expired-latest",
      userId,
      course,
      "Timed drill (expired)",
      now - 60_000,
      expiredSubmittedAt,
      expiredDeadline,
      expiredSubmittedAt,
      JSON.stringify(expiredState),
    ],
  );
  const expiredCheck = await measure(() => api.latestCoursePractice(scope));
  assert.ok(expiredCheck.result.expired, "expired latestSubmitted must populate expired summary");
  assert.equal(expiredCheck.result.expired.id, "drill-expired-latest");
  assert.equal(expiredCheck.result.expired.score, 10, "expired attempt with null score must be reconciled via snapshot");
  assert.equal(expiredCheck.result.expired.total, 10);
  assert.equal(expiredCheck.result.expired.answered, 10);

  // Verify DB state was NOT stripped during reconcileScore.
  const expiredDbRow = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    ["drill-expired-latest"],
  );
  const expiredDbState = rawJsonParse(expiredDbRow.rows[0].state) as AttemptState;
  assert.equal(expiredDbState.snapshot?.length, 10, "reconcileScore must preserve snapshot in DB");
  assert.equal(expiredDbState.flags.length, 3, "reconcileScore must preserve flags in DB");
  assert.equal(expiredDbState.checked.length, 5, "reconcileScore must preserve checked in DB");

  // 8. Edge case: listAttempts reconciles a submitted row with score=null via find() without clobbering snapshot/flags/checked.
  const nullScoreState = makeDrillState(sampleQuestions, 7);
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, $4, 'study', $5, $6, NULL, $7, NULL, 1, $8, NULL)`,
    [
      "drill-null-score",
      userId,
      course,
      "Needs score repair",
      now - 500,
      now + 10_000,
      now + 10_000,
      JSON.stringify(nullScoreState),
    ],
  );
  const repairedPage = await api.listAttempts(scope, 0);
  const repairedSummary = repairedPage.attempts.find((a) => a.id === "drill-null-score");
  assert.ok(repairedSummary, "repaired attempt must appear in listAttempts");
  assert.equal(repairedSummary.score, 7, "null-score drill must reconcile score from full snapshot");
  assert.equal(repairedSummary.answered, 7);

  const repairedDbRow = await pg.query<{ state: string }>(
    `SELECT state FROM study.finals_attempts WHERE id = $1`,
    ["drill-null-score"],
  );
  const repairedDbState = rawJsonParse(repairedDbRow.rows[0].state) as AttemptState;
  assert.equal(repairedDbState.snapshot?.length, 10, "listAttempts repair must preserve snapshot in DB");
  assert.equal(repairedDbState.flags.length, 3, "listAttempts repair must preserve flags in DB");
  assert.equal(repairedDbState.checked.length, 5, "listAttempts repair must preserve checked in DB");

  // 9. Edge case: legacy attempt without requiredFields uses loadResolveQuestions fallback.
  const firstVersion = Object.keys(fullCourseData.exams)[0];
  const versionQuestions = fullCourseData.exams[firstVersion].slice(0, 3);
  const legacyState: AttemptState = {
    questionIds: versionQuestions.map((q) => q.id),
    answers: {
      [versionQuestions[0].id]: versionQuestions[0].fields?.length
        ? Object.fromEntries(versionQuestions[0].fields.map((f) => [f.id, f.expected]))
        : (versionQuestions[0].answer ?? "A"),
    },
    flags: [],
    checked: [],
    cursor: 0,
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, $4, $5, 'study', $6, $7, NULL, $8, 1, 1, $9, NULL)`,
    [
      "legacy-no-required-fields",
      userId,
      course,
      firstVersion,
      "Legacy premade attempt",
      now - 400,
      now + 20_000,
      now + 20_000,
      JSON.stringify(legacyState),
    ],
  );
  const legacyPage = await api.listAttempts(scope, 0);
  const legacySummary = legacyPage.attempts.find((a) => a.id === "legacy-no-required-fields");
  assert.ok(legacySummary, "legacy attempt must appear in listAttempts");
  assert.equal(legacySummary.total, 3);
  assert.equal(legacySummary.answered, 1, "legacy attempt without requiredFields must fall back to loadResolveQuestions");

  // 10. Edge case: launcherSummary readiness handles non-array questionIds gracefully.
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, 'Malformed state', 'study', $4, $5, NULL, $6, 5, 1, $7, NULL)`,
    [
      "malformed-question-ids",
      "malformed-user",
      course,
      now - 1000,
      now,
      now,
      JSON.stringify({ questionIds: null, answers: {} }),
    ],
  );
  const malformedSummary = await api.launcherSummary("malformed-user");
  assert.deepEqual(malformedSummary.readiness, {}, "non-array questionIds must project total=0 and skip course");

  // 10b. Edge case: corrupt legacy JSON state must not fail the readiness batch.
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, 'Corrupt state', 'study', $4, $5, NULL, $6, 5, 1, $7, NULL)`,
    [
      "malformed-json-state",
      "malformed-json-user",
      course,
      now - 1000,
      now,
      now,
      "{not-valid-json",
    ],
  );
  const malformedJsonSummary = await api.launcherSummary("malformed-json-user");
  assert.deepEqual(
    malformedJsonSummary.readiness,
    {},
    "invalid JSON state must project total=0 instead of failing the readiness batch",
  );

  // 11. Regression test & before-and-after benchmark:
  // Seed 30 submitted attempts (15 drill + 15 custom exam) containing a corrected question.
  // First listAttempts reconciles and writes updates; second listAttempts runs 1 study_batch RPC,
  // 0 fetchAttemptsByIds calls, and 0 readySets calls.
  const reconcileUser = "reconcile-bench-user";
  const reconcileScope: Scope = { user: reconcileUser, course, data: fullCourseData };
  const mcQuestion = sampleQuestions.find((q) => !q.fields?.length && q.answer);
  assert.ok(mcQuestion, "expected a multiple-choice question in sampleQuestions");
  const originalAnswer = mcQuestion.answer!;
  const correctedAnswer = originalAnswer === "A" ? "B" : "A";
  const correctionId1 = "corr-bench-v1";
  const correctionId2 = "corr-bench-v2";

  const countQueries = (batches: LoggedStudyBatch[], predicate: (q: string) => boolean) =>
    batches.reduce((sum, batch) => sum + batch.queries.filter(predicate).length, 0);
  const isFetchAttemptsByIds = (q: string) =>
    q.includes("SELECT * FROM finals_attempts") && q.includes("AND id IN");
  const isReadySets = (q: string) =>
    q.includes("FROM finals_custom_exams") && q.includes("AND id IN");
  const isReconcileUpdate = (q: string) =>
    q.includes("UPDATE finals_attempts SET score=");

  // Seed 15 custom exams in study.finals_custom_exams and 30 submitted attempts (15 custom + 15 drill).
  // Answer every question with originalAnswer for mcQuestion (so before correction score is 10, after correction score is 9).
  for (let i = 0; i < 30; i += 1) {
    const isCustom = i < 15;
    const ts = now - (60 - i) * 60_000;
    const baseState = makeDrillState(sampleQuestions, sampleQuestions.length);
    delete baseState.gradingRevisions;

    let customExamId: string | null = null;
    if (isCustom) {
      customExamId = `custom-exam-${String(i).padStart(2, "0")}`;
      delete baseState.snapshot;
      await pg.query(
        `INSERT INTO study.finals_custom_exams
          (id, user_id, course, title, status, state, updated_at, revision, lease, lease_until)
         VALUES ($1, $2, $3, $4, 'ready', $5, $6, 1, NULL, 0)`,
        [
          customExamId,
          reconcileUser,
          course,
          `Custom exam #${i + 1}`,
          JSON.stringify({
            settings: {
              questionCount: sampleQuestions.length,
              difficulty: "exam",
              focus: "all",
              sources: "all",
              includeCalculations: false,
            },
            questions: sampleQuestions,
            stalls: 0,
            issue: null,
          }),
          ts,
        ],
      );
    }

    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
       VALUES ($1, $2, $3, NULL, $4, 'exam', $5, $6, NULL, $7, $8, 1, $9, $10, 1)`,
      [
        `reconcile-attempt-${String(i).padStart(2, "0")}`,
        reconcileUser,
        course,
        isCustom ? `Custom attempt #${i + 1}` : `Drill attempt #${i + 1}`,
        ts - 30_000,
        ts,
        ts,
        sampleQuestions.length,
        JSON.stringify(baseState),
        customExamId,
      ],
    );
  }

  // Seed active question correction changing mcQuestion.answer -> correctedAnswer.
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
     VALUES ($1, $2, '', $3, 'original', NULL, $4, $5, '[]', $6)`,
    [
      correctionId1,
      course,
      mcQuestion.id,
      JSON.stringify({ answer: originalAnswer, rationale: mcQuestion.rationale, sources: mcQuestion.sources ?? [] }),
      JSON.stringify({ answer: correctedAnswer, rationale: "Updated key", sources: mcQuestion.sources ?? [] }),
      now,
    ],
  );

  // First run: unreconciled attempts must fetch full rows, load custom exams, and persist updated scores + gradingRevisions.
  const firstReconcileRun = await measure(() => api.listAttempts(reconcileScope, 0));
  assert.equal(firstReconcileRun.result.attempts.length, 30);
  for (const attempt of firstReconcileRun.result.attempts) {
    assert.equal(
      attempt.score,
      sampleQuestions.length - 1,
      `first run must reconcile ${attempt.id} score from ${sampleQuestions.length} to ${sampleQuestions.length - 1}`,
    );
  }
  const firstFetchCalls = countQueries(firstReconcileRun.batches, isFetchAttemptsByIds);
  const firstReadySetsCalls = countQueries(firstReconcileRun.batches, isReadySets);
  const firstUpdateCalls = countQueries(firstReconcileRun.batches, isReconcileUpdate);
  assert.ok(firstFetchCalls > 0, "first run must call fetchAttemptsByIds for unreconciled attempts");
  assert.ok(firstReadySetsCalls > 0, "first run must call readySets for unreconciled custom exam attempts");
  assert.equal(firstUpdateCalls, 30, "first run must write reconcile updates for all 30 attempts");

  // Second run: already-reconciled attempts must skip fetchAttemptsByIds, readySets, and UPDATEs.
  const secondReconcileRun = await measure(() => api.listAttempts(reconcileScope, 0));
  assert.deepEqual(
    secondReconcileRun.result,
    firstReconcileRun.result,
    "second run must return identical summaries to first run",
  );
  const secondFetchCalls = countQueries(secondReconcileRun.batches, isFetchAttemptsByIds);
  const secondReadySetsCalls = countQueries(secondReconcileRun.batches, isReadySets);
  const secondUpdateCalls = countQueries(secondReconcileRun.batches, isReconcileUpdate);
  assert.equal(secondReconcileRun.batches.length, 1, "second run must execute exactly 1 study_batch RPC");
  assert.equal(secondFetchCalls, 0, "second run must execute 0 fetchAttemptsByIds calls");
  assert.equal(secondReadySetsCalls, 0, "second run must execute 0 readySets calls");
  assert.equal(secondUpdateCalls, 0, "second run must execute 0 reconcile UPDATE statements");
  assertNoStrippedKeys(secondReconcileRun.batches, "listAttempts (reconciled repeat)", ["snapshot", "flags", "checked"]);

  const reconcileByteReduction =
    (firstReconcileRun.totalBytes - secondReconcileRun.totalBytes) / firstReconcileRun.totalBytes;
  console.log(
    `[bench] listAttempts reconciliation (30 attempts, 15 custom): ` +
      `run1=${firstReconcileRun.batches.length} RPCs (${firstFetchCalls} fetchAttemptsByIds, ${firstReadySetsCalls} readySets, ${firstReconcileRun.totalBytes}B) -> ` +
      `run2=${secondReconcileRun.batches.length} RPC (${secondFetchCalls} fetchAttemptsByIds, ${secondReadySetsCalls} readySets, ${secondReconcileRun.totalBytes}B, -${(reconcileByteReduction * 100).toFixed(1)}%)`,
  );

  // 12. Edge case: subsequent correction / rollback produces a new correction.id and triggers reconciliation once.
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
     VALUES ($1, $2, '', $3, $4, NULL, $5, $6, '[]', $7)`,
    [
      correctionId2,
      course,
      mcQuestion.id,
      correctionId1,
      JSON.stringify({ answer: correctedAnswer, rationale: "Updated key", sources: mcQuestion.sources ?? [] }),
      JSON.stringify({ answer: originalAnswer, rationale: "Rolled back key", sources: mcQuestion.sources ?? [] }),
      now + 1_000,
    ],
  );
  const rollbackRun1 = await measure(() => api.listAttempts(reconcileScope, 0));
  for (const attempt of rollbackRun1.result.attempts) {
    assert.equal(
      attempt.score,
      sampleQuestions.length,
      `rollback correction must reconcile ${attempt.id} score back to ${sampleQuestions.length}`,
    );
  }
  assert.equal(countQueries(rollbackRun1.batches, isReconcileUpdate), 30, "rollback must update all 30 attempts");

  const rollbackRun2 = await measure(() => api.listAttempts(reconcileScope, 0));
  assert.equal(rollbackRun2.batches.length, 1, "post-rollback repeat must execute 1 study_batch RPC");
  assert.equal(countQueries(rollbackRun2.batches, isFetchAttemptsByIds), 0, "post-rollback repeat must execute 0 fetchAttemptsByIds calls");
  assert.equal(countQueries(rollbackRun2.batches, isReadySets), 0, "post-rollback repeat must execute 0 readySets calls");

  // 13. Edge case: calculation question with DB correction row does not falsely trigger reconciliation when requiredFields is present.
  const calcUser = "calc-reconcile-user";
  const calcScope: Scope = { user: calcUser, course, data: fullCourseData };
  const calcQuestion: Question = {
    id: "synthetic-calc-q1",
    number: 1,
    stem: "Calculate dose",
    options: [],
    rationale: "Expected 10",
    fields: [{ id: "dose", label: "Dose", unit: "mg", expected: "10" }],
    objectiveIds: [],
    sources: [],
  };
  const calcState: AttemptState = {
    questionIds: [calcQuestion.id],
    answers: { [calcQuestion.id]: { dose: "10" } },
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: { [calcQuestion.id]: ["dose"] },
    snapshot: [calcQuestion],
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
     VALUES ($1, $2, $3, NULL, 'Calc drill', 'study', $4, $5, NULL, $6, 1, 1, $7, NULL, 1)`,
    ["calc-attempt-1", calcUser, course, now - 10_000, now, now, JSON.stringify(calcState)],
  );
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
     VALUES ($1, $2, '', $3, 'original', NULL, '{}', $4, '[]', $5)`,
    [
      "corr-calc-ignored",
      course,
      calcQuestion.id,
      JSON.stringify({ answer: "A", rationale: "Should be ignored for calc", sources: [] }),
      now,
    ],
  );
  const calcRun = await measure(() => api.listAttempts(calcScope, 0));
  assert.equal(calcRun.batches.length, 1, "calculation question with requiredFields must skip fetchAttemptsByIds");
  assert.equal(countQueries(calcRun.batches, isFetchAttemptsByIds), 0);

  // 14. Edge case: publicHealthRepair reconciles once, skips on repeat, and DB correction overrides publicHealthRepair.revision.
  const phpUser = "php-reconcile-user";
  const phpCourse = "public-health-policy";
  const phpScope: Scope = {
    user: phpUser,
    course: phpCourse,
    data: fullCourseData,
  };
  const phpQuestion: Question = {
    id: "php-v1-q11",
    number: 11,
    stem: "Public health repair test",
    options: ["A", "B", "C", "D"],
    answer: "A",
    rationale: "Original",
    objectiveIds: [],
    sources: [],
  };
  const phpState: AttemptState = {
    questionIds: [phpQuestion.id],
    answers: { [phpQuestion.id]: "C" },
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: { [phpQuestion.id]: [] },
    snapshot: [phpQuestion],
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
     VALUES ($1, $2, $3, NULL, 'PHP attempt', 'exam', $4, $5, NULL, $6, 0, 1, $7, NULL, 1)`,
    ["php-attempt-1", phpUser, phpCourse, now - 10_000, now, now, JSON.stringify(phpState)],
  );
  const phpRun1 = await measure(() => api.listAttempts(phpScope, 0));
  assert.equal(phpRun1.result.attempts[0]?.score, 1, "publicHealthRepair must reconcile php-v1-q11 score to 1");
  assert.equal(countQueries(phpRun1.batches, isReconcileUpdate), 1);

  const phpRun2 = await measure(() => api.listAttempts(phpScope, 0));
  assert.equal(phpRun2.batches.length, 1, "reconciled publicHealthRepair attempt must take 1 study_batch RPC");
  assert.equal(countQueries(phpRun2.batches, isFetchAttemptsByIds), 0);

  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
     VALUES ($1, $2, '', $3, 'php-v1-q11-key-c', NULL, '{}', $4, '[]', $5)`,
    [
      "corr-php-override",
      phpCourse,
      phpQuestion.id,
      JSON.stringify({ answer: "D", rationale: "DB override", sources: [] }),
      now + 2_000,
    ],
  );
  const phpOverrideRun1 = await measure(() => api.listAttempts(phpScope, 0));
  assert.equal(phpOverrideRun1.result.attempts[0]?.score, 0, "DB correction must override publicHealthRepair.revision");
  assert.equal(countQueries(phpOverrideRun1.batches, isReconcileUpdate), 1);

  const phpOverrideRun2 = await measure(() => api.listAttempts(phpScope, 0));
  assert.equal(phpOverrideRun2.batches.length, 1, "DB-overridden php-v1-q11 repeat must take 1 study_batch RPC");
  assert.equal(countQueries(phpOverrideRun2.batches, isFetchAttemptsByIds), 0);

  console.log("Attempt summary projection & expiry-guard verification passed.");
} finally {
  JSON.parse = rawJsonParse;
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
