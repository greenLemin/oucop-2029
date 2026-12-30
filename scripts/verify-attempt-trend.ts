import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import module from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import { computeAttemptTrend, type AttemptTrendInput } from "../lib/finals/attempt-trend";
import { computeGuestAttemptTrend, type GuestRecord } from "../lib/finals/guest-store";
import type { AttemptState, AttemptSummary, AttemptTrend, CourseData, Question } from "../lib/finals/types";

const root = process.cwd();

// 1. Pure weighted accuracy math, rolling 5-attempt delta, exclusions, and 20-point cap
{
  const weightedInputs: AttemptTrendInput[] = [
    // Excluded entries:
    {
      id: "unsubmitted",
      title: "In progress",
      submittedAt: null,
      mode: "exam",
      kind: "premade",
      score: null,
      total: 50,
    },
    {
      id: "null-score",
      title: "Null score",
      submittedAt: 1_700_000_000_000,
      mode: "exam",
      kind: "premade",
      score: null,
      total: 20,
    },
    {
      id: "zero-total",
      title: "Zero questions",
      submittedAt: 1_700_000_001_000,
      mode: "study",
      kind: "drill",
      score: 0,
      total: 0,
    },
    {
      id: "needs-refresh",
      title: "Pending verification",
      submittedAt: 1_700_000_002_000,
      mode: "study",
      kind: "premade",
      score: 10,
      total: 10,
      needsRefresh: true,
    },
    // Valid submitted attempts (unequal question counts):
    // 40/50 (80%) exam, 5/10 (50%) study -> weighted overall = 45/60 = 75% (NOT unweighted 65%)
    {
      id: "a-1",
      title: "Practice exam V1",
      submittedAt: 1_700_000_010_000,
      mode: "exam",
      kind: "premade",
      score: 40,
      total: 50,
    },
    {
      id: "a-2",
      title: "Quick drill",
      submittedAt: 1_700_000_020_000,
      mode: "study",
      kind: "drill",
      score: 5,
      total: 10,
    },
  ];

  const trend = computeAttemptTrend(weightedInputs);
  assert.equal(trend.points.length, 2, "Only valid submitted attempts should be plotted");
  assert.deepEqual(
    trend.points.map((p) => p.id),
    ["a-1", "a-2"],
    "Points must be ordered oldest to newest",
  );
  assert.equal(trend.summary.submittedCount, 2);
  assert.equal(trend.summary.overallPercent, 75, "Overall accuracy must be weighted by question count");
  assert.equal(trend.summary.recentFivePercent, 75);
  assert.equal(trend.summary.recentFiveDelta, 0);
  assert.equal(trend.summary.examPercent, 80);
  assert.equal(trend.summary.examCount, 1);
  assert.equal(trend.summary.studyPercent, 50);
  assert.equal(trend.summary.studyCount, 1);
}

// 2. Rolling 5-attempt positive/negative delta and >20 attempts slicing
{
  const rising: AttemptTrendInput[] = [];
  for (let i = 0; i < 25; i += 1) {
    // First 20 attempts: 6/10 (60%). Last 5 attempts: 9/10 (90%).
    // Overall across all 25: (20*6 + 5*9) / 250 = 165 / 250 = 66%.
    // Recent 5: 45 / 50 = 90%. Delta = +24%.
    rising.push({
      id: `rise-${String(i).padStart(2, "0")}`,
      title: `Session ${i + 1}`,
      submittedAt: 1_700_000_000_000 + i * 86_400_000,
      mode: i % 2 === 0 ? "exam" : "study",
      kind: i % 3 === 0 ? "ai" : i % 2 === 0 ? "premade" : "drill",
      score: i < 20 ? 6 : 9,
      total: 10,
    });
  }
  const risingTrend = computeAttemptTrend(rising);
  assert.equal(risingTrend.points.length, 20, "Trend points must cap at 20 most recent attempts");
  assert.equal(risingTrend.points[0].id, "rise-05", "Oldest plotted point must be the 20th most recent");
  assert.equal(risingTrend.points[19].id, "rise-24", "Newest plotted point must be last");
  assert.equal(risingTrend.summary.submittedCount, 25, "Summary counts must cover all 25 submitted attempts");
  assert.equal(risingTrend.summary.overallPercent, 66);
  assert.equal(risingTrend.summary.recentFivePercent, 90);
  assert.equal(risingTrend.summary.recentFiveDelta, 24);
  assert.equal(risingTrend.summary.examCount, 13);
  assert.equal(risingTrend.summary.studyCount, 12);

  // Negative delta case: first 5 are 9/10, last 5 are 5/10 -> overall 70%, recentFive 50%, delta -20%
  const falling: AttemptTrendInput[] = [];
  for (let i = 0; i < 10; i += 1) {
    falling.push({
      id: `fall-${i}`,
      title: `Fall ${i + 1}`,
      submittedAt: 1_700_000_000_000 + i * 1000,
      mode: "exam",
      kind: "premade",
      score: i < 5 ? 9 : 5,
      total: 10,
    });
  }
  const fallingTrend = computeAttemptTrend(falling);
  assert.equal(fallingTrend.summary.overallPercent, 70);
  assert.equal(fallingTrend.summary.recentFivePercent, 50);
  assert.equal(fallingTrend.summary.recentFiveDelta, -20);
}

// 3. Server (listAttempts on PGlite) vs Guest (computeGuestAttemptTrend) exact parity
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;
const sampleQuestions: Question[] = (
  fullCourseData.drills?.length
    ? fullCourseData.drills
    : Object.values(fullCourseData.exams).flat()
).slice(0, 10);
assert.ok(sampleQuestions.length >= 10, "Expected at least 10 sample questions");

function makeAnswers(questions: Question[], correctCount: number): AttemptState["answers"] {
  const answers: AttemptState["answers"] = {};
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i];
    const wantCorrect = i < correctCount;
    if (q.fields?.length) {
      answers[q.id] = Object.fromEntries(
        q.fields.map((f) => [f.id, wantCorrect ? f.expected : "999999"]),
      );
    } else {
      const correctChoice = q.answer ?? "A";
      const wrongChoice = correctChoice === "A" ? "B" : "A";
      answers[q.id] = wantCorrect ? correctChoice : wrongChoice;
    }
  }
  return answers;
}

const pg = new PGlite();
const studyMigration = await readFile(
  path.join(root, "supabase/migrations/202612180002_study.sql"),
  "utf8",
);
const batchMigration = await readFile(
  path.join(root, "supabase/migrations/202612180007_ai_admission_and_study_batch.sql"),
  "utf8",
);
await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
await pg.exec(studyMigration);
await pg.exec(batchMigration);

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
    };
    const res = await pg.query<{ out: unknown }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify(body.statements)],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const bundled = await build({
  stdin: {
    contents: `export { listAttempts } from "./lib/finals/attempts";`,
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
      name: "trend-parity-fixture",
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

const tempDir = await mkdtemp(path.join(tmpdir(), "attempt-trend-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type ServerApi = {
  listAttempts: (
    scope: { user: string; course: string; data: CourseData },
    offset?: number,
  ) => Promise<{ attempts: AttemptSummary[]; more: boolean; trend?: AttemptTrend }>;
};

try {
  const api = (await import(bundlePath)) as ServerApi;
  const userId = "parity-user";
  const baseTs = 1_760_000_000_000;
  const guestRecords: GuestRecord[] = [];

  // Seed 22 submitted attempts (mix of exam/study and unequal sizes 5 vs 10)
  for (let i = 0; i < 22; i += 1) {
    const qCount = i % 3 === 0 ? 5 : 10;
    const questions = sampleQuestions.slice(0, qCount);
    const score = Math.min(qCount, (i % 5) + (i >= 17 ? 5 : 2));
    const answers = makeAnswers(questions, score);
    const mode: "exam" | "study" = i % 2 === 0 ? "exam" : "study";
    const ts = baseTs + i * 86_400_000;
    const id = `parity-${String(i).padStart(2, "0")}`;
    const title = `Practice session #${i + 1}`;
    const requiredFields = Object.fromEntries(
      questions.map((q) => [q.id, q.fields?.map((f) => f.id) ?? []]),
    );
    const state: AttemptState = {
      questionIds: questions.map((q) => q.id),
      answers,
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields,
      snapshot: questions,
    };

    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id, review_synced)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, NULL, $8, $9, 1, $10, NULL, 1)`,
      [id, userId, course, title, mode, ts - 1000, ts, ts, score, JSON.stringify(state)],
    );

    guestRecords.push({
      id,
      course,
      version: null,
      kind: "drill",
      title,
      mode,
      createdAt: ts - 1000,
      updatedAt: ts,
      deadline: null,
      submittedAt: ts,
      answers,
      flags: [],
      checked: [],
      cursor: 0,
      questions,
    });
  }

  // Also seed 1 in-progress attempt and 1 zero-question submitted attempt on both sides
  const openQuestions = sampleQuestions.slice(0, 5);
  const openState: AttemptState = {
    questionIds: openQuestions.map((q) => q.id),
    answers: {},
    flags: [],
    checked: [],
    cursor: 0,
    requiredFields: Object.fromEntries(openQuestions.map((q) => [q.id, []])),
    snapshot: openQuestions,
  };
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, custom_exam_id)
     VALUES ($1, $2, $3, NULL, 'Open exam', 'exam', $4, $5, NULL, NULL, NULL, 1, $6, NULL)`,
    ["parity-open", userId, course, baseTs + 30 * 86_400_000, baseTs + 30 * 86_400_000, JSON.stringify(openState)],
  );
  guestRecords.push({
    id: "parity-open",
    course,
    version: null,
    kind: "drill",
    title: "Open exam",
    mode: "exam",
    createdAt: baseTs + 30 * 86_400_000,
    updatedAt: baseTs + 30 * 86_400_000,
    deadline: null,
    submittedAt: null,
    answers: {},
    flags: [],
    checked: [],
    cursor: 0,
    questions: openQuestions,
  });

  const serverPage0 = await api.listAttempts({ user: userId, course, data: fullCourseData }, 0);
  const serverPage1 = await api.listAttempts({ user: userId, course, data: fullCourseData }, 10);
  const guestTrend = computeGuestAttemptTrend(guestRecords);

  assert.ok(serverPage0.trend, "listAttempts(offset=0) must return a trend object");
  assert.equal("trend" in serverPage1, false, "listAttempts(offset>0) must omit trend");
  assert.deepEqual(
    serverPage0.trend,
    guestTrend,
    "Server listAttempts trend and guest computeGuestAttemptTrend must match identically",
  );
  assert.equal(serverPage0.trend.points.length, 20);
  assert.equal(serverPage0.trend.summary.submittedCount, 22);
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}

// 4. SSR verification of ReviewHistory & ReviewTrendStrip states
const styleStubHook = module.registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return {
        format: "module",
        source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

try {
  const { ReviewHistory } = await import(
    pathToFileURL(path.join(root, "components/finals/ReviewHistory.tsx")).href
  );

  const singleAttempt: AttemptSummary[] = [
    {
      id: "one",
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000,
      deadline: null,
      submittedAt: 1_760_000_000_000,
      score: 40,
      total: 50,
      answered: 50,
    },
  ];
  const emptyHtml = renderToStaticMarkup(
    React.createElement(ReviewHistory, {
      attempts: singleAttempt,
      action: () => null,
    }),
  );
  assert.ok(
    emptyHtml.includes("Complete two submitted sessions to unlock the score trend chart."),
    "Fewer than 2 submitted attempts must show the single-sentence empty state",
  );
  assert.equal(emptyHtml.includes("<svg"), false, "Empty state must not render an empty chart axis");

  const multiAttempts: AttemptSummary[] = [
    {
      id: "m1",
      version: "V1",
      kind: "premade",
      title: "Practice exam V1",
      mode: "exam",
      createdAt: 1_760_000_000_000,
      updatedAt: 1_760_000_000_000,
      deadline: null,
      submittedAt: 1_760_000_000_000,
      score: 36,
      total: 50,
      answered: 50,
    },
    {
      id: "m2",
      version: null,
      kind: "drill",
      title: "Renal clearance drill",
      mode: "study",
      createdAt: 1_760_100_000_000,
      updatedAt: 1_760_100_000_000,
      deadline: null,
      submittedAt: 1_760_100_000_000,
      score: 18,
      total: 20,
      answered: 20,
    },
  ];
  const populatedHtml = renderToStaticMarkup(
    React.createElement(ReviewHistory, {
      attempts: multiAttempts,
      action: () => null,
    }),
  );
  assert.ok(populatedHtml.includes('role="img"'), "Populated trend chart must render accessible SVG");
  for (const label of ["100%", "70%", "50%", "0%"]) {
    assert.ok(populatedHtml.includes(`>${label}</text>`), `SVG must include ${label} reference gridline label`);
  }
  assert.ok(populatedHtml.includes('class="sr-only"'), "Trend strip must include screen-reader summary");
  assert.ok(populatedHtml.includes('aria-pressed="false"'), "Mode filter chips must expose aria-pressed");
  assert.ok(populatedHtml.includes("Overall") && populatedHtml.includes("Last 5"), "Summary metrics must render");
  assert.equal(
    (populatedHtml.match(/class="panel"/g) ?? []).length,
    1,
    "Trend strip must not nest a bordered .panel inside ReviewHistory's .panel",
  );
} finally {
  styleStubHook.deregister();
}

console.log("Attempt trend math, server-guest parity, and ReviewTrendStrip SSR checks passed.");
