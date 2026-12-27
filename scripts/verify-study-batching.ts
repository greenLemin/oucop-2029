import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { CourseData, Question } from "../lib/finals/types";

const benchmarkOnly = process.argv.includes("--benchmark-only");
const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

type LoggedBatch = {
  kind: "study_batch" | "postgrest";
  url: string;
  queries: string[];
};

const rpcLog: LoggedBatch[] = [];
let failVersionsQueryOnce: { code: string; message: string } | null = null;
let failLauncherReadinessOnce = false;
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
    rpcLog.push({
      kind: "study_batch",
      url,
      queries: body.statements.map((s) => s.query),
    });
    if (failVersionsQueryOnce && body.statements.some((s) => s.query.includes("PARTITION BY version"))) {
      const failure = failVersionsQueryOnce;
      failVersionsQueryOnce = null;
      return new Response(
        JSON.stringify(failure),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    if (failLauncherReadinessOnce && body.statements.some((s) => s.query.includes("GROUP BY course"))) {
      failLauncherReadinessOnce = false;
      return new Response(
        JSON.stringify({ code: "57014", message: "simulated readiness query failure" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    }
    const res = await pg.query<{ out: unknown }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify(body.statements)],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT practice_questions"] });
    const rows = Object.entries(fullCourseData.exams).flatMap(([v, questions]) =>
      questions.map((payload) => ({ version: v, payload })),
    );
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/drills")) {
    rpcLog.push({ kind: "postgrest", url, queries: ["SELECT drills"] });
    const rows = (fullCourseData.drills ?? []).map((payload) => ({ payload }));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const authState: { userId: string | null } = { userId: "bench-user" };
(globalThis as Record<string, unknown>).__studyBatchAuth = authState;

const bundled = await build({
  stdin: {
    contents: `
      export { default as Launcher } from "./app/page";
      export {
        launcherSummary,
        latestCoursePractice,
        listAttempts,
        getAttempt,
        latestLauncherPractice,
        latestLauncherResult,
        launcherReadiness,
      } from "./lib/finals/attempts";
      export { importGuestDrillRecords } from "./lib/finals/guest-drill-import";
      export { drillPool } from "./lib/finals/catalog";
      export { runWithSubrequestBudget, subrequestCount } from "./lib/subrequest-budget";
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
      name: "study-batch-fixture",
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
        builder.onResolve({ filter: /^next\/headers$/ }, () => ({
          path: "next/headers",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^next\/headers$/, namespace: "fixture" }, () => ({
          contents: `
            export async function headers() {
              return new Headers({ cookie: globalThis.__studyBatchCookie ?? "" });
            }
          `,
          loader: "js",
        }));
        builder.onResolve({ filter: /^\.\/account$/ }, (args) => {
          if (args.importer.endsWith("app/page.tsx")) {
            return { path: "account", namespace: "fixture" };
          }
          return null;
        });
        builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
          contents: `
            export async function getAccountStatus() {
              const userId = globalThis.__studyBatchAuth?.userId;
              return {
                user: userId ? { userId, email: userId + "@test.local", admin: false } : null,
                authUnavailable: false,
              };
            }
          `,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "study-batching-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type BundleApi = {
  Launcher: () => Promise<unknown>;
  launcherSummary: (user: string) => Promise<{
    resume: { course: string; attempt: { id: string } } | null;
    recent: { id: string; course: string; title: string } | null;
    readiness: Record<string, { due: number; latestPercent: number | null }>;
    study: Record<string, { examDate: string | null; minutes: number | null; dueCards: number }>;
  }>;
  latestCoursePractice: (scope: { user: string; course: string; data: CourseData }) => Promise<{
    open: { id: string } | null;
    expired: { id: string } | null;
    versions: { id: string; version: string; submittedAt: number | null }[];
  }>;
  listAttempts: (
    scope: { user: string; course: string; data: CourseData },
    offset?: number,
  ) => Promise<{
    attempts: { id: string; score: number | null; submittedAt: number | null }[];
    more: boolean;
  }>;
  getAttempt: (
    scope: { user: string; course: string; data: CourseData },
    id: string,
  ) => Promise<{
    id: string;
    score: number | null;
    submittedAt: number | null;
    flags: string[];
    questions: { id: string }[];
  }>;
  latestLauncherPractice: (user: string) => Promise<{ course: string; attempt: { id: string } } | null>;
  latestLauncherResult: (user: string) => Promise<{ id: string; course: string; title: string } | null>;
  launcherReadiness: (user: string) => Promise<Record<string, { due: number; latestPercent: number | null }>>;
  importGuestDrillRecords: (userId: string, value: unknown) => Promise<{ acknowledgedIds: string[] }>;
  drillPool: (data: CourseData) => Question[];
  runWithSubrequestBudget: <T>(fn: () => Promise<T>) => Promise<T>;
  subrequestCount: () => number;
};

const api = (await import(bundlePath)) as BundleApi;

async function measure<T>(fn: () => Promise<T>) {
  rpcLog.length = 0;
  let subrequests = 0;
  const start = performance.now();
  const result = await api.runWithSubrequestBudget(async () => {
    const out = await fn();
    subrequests = api.subrequestCount();
    return out;
  });
  const ms = performance.now() - start;
  return {
    result,
    subrequests,
    studyBatches: rpcLog.filter((entry) => entry.kind === "study_batch"),
    postgrestReads: rpcLog.filter((entry) => entry.kind === "postgrest"),
    allQueries: rpcLog.flatMap((entry) => entry.queries),
    ms,
  };
}

function wrongChoice(q: Question): string {
  return q.answer === "A" ? "B" : "A";
}

async function seedAttempt(opts: {
  id: string;
  user: string;
  courseId?: string;
  version?: string | null;
  title?: string;
  questions: Question[];
  answers: Record<string, string>;
  flags?: string[];
  submittedAt: number | null;
  deadline?: number | null;
  score?: number | null;
  reviewSynced?: number;
}) {
  const state = {
    questionIds: opts.questions.map((q) => q.id),
    answers: opts.answers,
    flags: opts.flags ?? [],
    checked: [],
    cursor: 0,
    requiredFields: Object.fromEntries(opts.questions.map((q) => [q.id, q.fields?.map((f) => f.id) ?? []])),
  };
  const score = opts.score !== undefined
    ? opts.score
    : opts.submittedAt !== null
      ? opts.questions.filter((q) => opts.answers[q.id] === q.answer).length
      : null;
  const now = opts.submittedAt ?? Date.now();
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
     VALUES ($1,$2,$3,$4,NULL,$5,'study',$6,$7,$8,$9,$10,$11,$12)`,
    [
      opts.id,
      opts.user,
      opts.courseId ?? course,
      opts.version ?? null,
      opts.title ?? "Practice Exam V1",
      now - 5000,
      now,
      opts.deadline ?? null,
      opts.submittedAt,
      score,
      JSON.stringify(state),
      opts.reviewSynced ?? 1,
    ],
  );
}

try {
  const v1 = fullCourseData.exams.V1.slice(0, 6);
  const v2 = fullCourseData.exams.V2.slice(0, 4);
  const now = Date.now();

  const user = "bench-user";
  const submittedId = crypto.randomUUID();
  const openId = crypto.randomUUID();

  await seedAttempt({
    id: submittedId,
    user,
    version: "V1",
    questions: v1,
    answers: Object.fromEntries(v1.map((q) => [q.id, q.answer!])),
    flags: [v1[1].id],
    submittedAt: now - 10_000,
    reviewSynced: 1,
  });
  await seedAttempt({
    id: openId,
    user,
    version: "V2",
    title: "Practice Exam V2",
    questions: v2,
    answers: {},
    submittedAt: null,
    deadline: now + 600_000,
    reviewSynced: 0,
  });
  await pg.query(
    `INSERT INTO study.finals_review_state
      (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
     VALUES ($1,$2,$3,$4,1,1,0,$5,1,0,$6,$4)`,
    [user, course, v1[0].id, submittedId, now - 1000, now - 10_000],
  );
  await pg.query(
    `INSERT INTO study.finals_study_items (user_id, course, id, payload, updated_at)
     VALUES ($1,$2,'study-plan',$3,$4),
            ($1,$2,'card-due',$5,$4),
            ($1,$2,'card-future',$6,$4),
            ($1,$2,'card-suspended',$7,$4),
            ($1,$2,'card-deleted',$8,$4)`,
    [
      user,
      course,
      JSON.stringify({ id: "study-plan", kind: "plan", title: "Study plan", body: "", examDate: "2027-01-15", minutes: 30, updatedAt: now }),
      now,
      JSON.stringify({ id: "card-due", kind: "card", title: "Clearance", body: "CL = ke * Vd", dueAt: now - 5_000, updatedAt: now }),
      JSON.stringify({ id: "card-future", kind: "card", title: "Future", body: "Later", dueAt: now + 86_400_000, updatedAt: now }),
      JSON.stringify({ id: "card-suspended", kind: "card", title: "Suspended", body: "Skip", suspended: true, updatedAt: now }),
      JSON.stringify({ id: "card-deleted", kind: "card", title: "", body: "", deleted: true, updatedAt: now }),
    ],
  );

  const scope = { user, course, data: fullCourseData };

  // 1. Homepage SSR (Launcher)
  authState.userId = user;
  const home = await measure(() => api.Launcher());
  // Steady-state launcher summary/readiness before pending guest-drill imports.
  const steadySummaryRun = await measure(() => api.launcherSummary(user));
  const steadyReadiness = await measure(() => api.launcherReadiness(user));
  const steadyLauncherPractice = await api.latestLauncherPractice(user);
  const steadyLauncherResult = await api.latestLauncherResult(user);

  // 2. Course SSR (latestCoursePractice)
  const courseSsr = await measure(() => api.latestCoursePractice(scope));

  // 3. listAttempts (steady state)
  const list = await measure(() => api.listAttempts(scope));

  // 4. getAttempt (submitted, steady state) & getAttempt (open)
  const getSubmitted = await measure(() => api.getAttempt(scope, submittedId));
  const getOpen = await measure(() => api.getAttempt(scope, openId));

  // 5. importGuestDrillRecords (20 records)
  const drillQs = api.drillPool(fullCourseData).filter((q) => !q.fields?.length && q.answer).slice(0, 2);
  const drillRecords = Array.from({ length: 20 }, (_, i) => ({
    id: crypto.randomUUID(),
    course,
    kind: "catalog" as const,
    title: `Guest Drill ${i + 1}`,
    mode: "study" as const,
    createdAt: now - 60_000 - i * 1000,
    updatedAt: now - 30_000 - i * 1000,
    deadline: null,
    submittedAt: now - 30_000 - i * 1000,
    questionIds: drillQs.map((q) => q.id),
    answers: { [drillQs[0].id]: drillQs[0].answer! },
    flags: [],
    checked: [drillQs[0].id],
    cursor: 0,
  }));
  const drillImport = await measure(() =>
    api.importGuestDrillRecords(user, { version: 1, records: drillRecords }),
  );

  console.log(
    benchmarkOnly
      ? "=== BEFORE BENCHMARK (baseline study_batch RPCs & latency) ==="
      : "=== AFTER BENCHMARK (consolidated study_batch RPCs & latency) ===",
  );
  console.log(`  Homepage SSR (Launcher):           ${home.studyBatches.length} study_batch RPCs (${home.subrequests} subrequests), ${home.ms.toFixed(2)}ms`);
  console.log(`  Course SSR (latestCoursePractice): ${courseSsr.studyBatches.length} study_batch RPCs (${courseSsr.subrequests} subrequests), ${courseSsr.ms.toFixed(2)}ms`);
  console.log(`  listAttempts:                      ${list.studyBatches.length} study_batch RPCs (${list.subrequests} subrequests), ${list.ms.toFixed(2)}ms`);
  console.log(`  getAttempt (submitted):            ${getSubmitted.studyBatches.length} study_batch RPCs (${getSubmitted.subrequests} subrequests), ${getSubmitted.ms.toFixed(2)}ms`);
  console.log(`  getAttempt (open):                 ${getOpen.studyBatches.length} study_batch RPCs (${getOpen.subrequests} subrequests), ${getOpen.ms.toFixed(2)}ms`);
  console.log(`  importGuestDrillRecords (20):      ${drillImport.studyBatches.length} study_batch RPCs (${drillImport.subrequests} subrequests), ${drillImport.ms.toFixed(2)}ms`);

  if (!benchmarkOnly) {
    // Assert target RPC counts
    assert.equal(home.studyBatches.length, 1, `Homepage SSR must issue 1 study_batch RPC, got ${home.studyBatches.length}`);
    assert.equal(courseSsr.studyBatches.length, 1, `Course SSR must issue 1 study_batch RPC, got ${courseSsr.studyBatches.length}`);
    assert.equal(courseSsr.result.open?.id, openId);
    assert.equal(courseSsr.result.expired, null);
    assert.equal(courseSsr.result.versions.length, 2);

    assert.equal(list.studyBatches.length, 1, `listAttempts must issue 1 study_batch RPC, got ${list.studyBatches.length}`);
    assert.equal(list.result.attempts.length, 2);
    assert.equal(list.result.more, false);

    assert.ok(getSubmitted.studyBatches.length <= 2, `getAttempt (submitted) must issue <= 2 study_batch RPCs, got ${getSubmitted.studyBatches.length}`);
    assert.equal(getSubmitted.result.id, submittedId);
    assert.equal(getSubmitted.result.score, 6);
    assert.ok(getSubmitted.result.flags.includes(v1[0].id), "persistent review flag merged into submitted attempt view");
    assert.ok(getSubmitted.result.flags.includes(v1[1].id), "attempt state flag preserved");

    assert.equal(getOpen.studyBatches.length, 1, `getAttempt (open) must issue 1 study_batch RPC, got ${getOpen.studyBatches.length}`);
    assert.equal(getOpen.result.id, openId);

    assert.equal(drillImport.studyBatches.length, 3, `importGuestDrillRecords (20) must issue 3 study_batch RPCs, got ${drillImport.studyBatches.length}`);
    assert.equal(drillImport.result.acknowledgedIds.length, 20);
    assert.deepEqual(drillImport.result.acknowledgedIds, drillRecords.map((r) => r.id));

    // Edge case 1: Idempotent re-import of the same 20 drills still takes 3 RPCs and acknowledges all 20
    const drillReimport = await measure(() =>
      api.importGuestDrillRecords(user, { version: 1, records: drillRecords }),
    );
    assert.equal(drillReimport.studyBatches.length, 3, `idempotent re-import must issue 3 study_batch RPCs, got ${drillReimport.studyBatches.length}`);
    assert.deepEqual(drillReimport.result.acknowledgedIds, drillRecords.map((r) => r.id));

    // Edge case 2: Exported launcher helpers match launcherSummary and launcherReadiness takes 1 RPC
    assert.equal(steadySummaryRun.studyBatches.length, 1, "launcherSummary must issue 1 study_batch RPC");
    const lp = steadyLauncherPractice;
    const lr = steadyLauncherResult;
    const readiness = steadyReadiness;
    assert.equal(lp?.attempt.id, openId);
    assert.equal(steadySummaryRun.result.resume?.attempt.id, lp?.attempt.id);
    assert.equal(lr?.course, course);
    assert.deepEqual(steadySummaryRun.result.recent, lr);
    assert.equal(readiness.studyBatches.length, 1, "launcherReadiness should batch due + latest scores in 1 RPC");
    assert.equal(readiness.result[course]?.due, 1);
    assert.deepEqual(steadySummaryRun.result.readiness, readiness.result);
    assert.deepEqual(steadySummaryRun.result.study[course], {
      examDate: "2027-01-15",
      minutes: 30,
      dueCards: 1,
    }, "launcherSummary batches per-course study-plan and due card counts");

    // Edge case 2b: launcherSummary preserves resume/recent when readiness statements fail
    failLauncherReadinessOnce = true;
    const degradedSummary = await measure(() => api.launcherSummary(user));
    assert.equal(degradedSummary.result.resume?.attempt.id, openId, "readiness failure preserves resume panel");
    assert.equal(degradedSummary.result.recent?.id, lr?.id, "readiness failure preserves recent panel");
    assert.deepEqual(degradedSummary.result.readiness, {}, "readiness panel degrades to empty on statement failure");
    assert.deepEqual(degradedSummary.result.study, {}, "study panel degrades to empty on statement failure");
    assert.equal(degradedSummary.studyBatches.length, 2, "launcherSummary retries only core panels after readiness batch failure");

    // Edge case 3: latestCoursePractice error isolation on versions schema failure
    failVersionsQueryOnce = { code: "42703", message: 'column "rank" does not exist' };
    const fallbackCourseSsr = await measure(() => api.latestCoursePractice(scope));
    assert.equal(fallbackCourseSsr.result.open?.id, openId);
    assert.deepEqual(fallbackCourseSsr.result.versions, [], "versions query schema failure degrades to empty versions array");
    assert.equal(fallbackCourseSsr.studyBatches.length, 2, "versions schema failure falls back once to core statements");

    // Edge case 3a: transient/non-schema study_batch failures propagate without a duplicate core retry
    failVersionsQueryOnce = { code: "57014", message: "canceling statement due to statement timeout" };
    await assert.rejects(
      () => measure(() => api.latestCoursePractice(scope)),
      (error: unknown) => error instanceof Error && /statement timeout/.test(error.message),
      "transient batch failure must propagate instead of retrying core statements",
    );
    assert.equal(rpcLog.filter((entry) => entry.kind === "study_batch").length, 1, "transient batch failure does not double-fetch core statements");

    // Edge case 3b: latestCoursePractice finalizes expired attempt and returns expired summary
    const expCourseUser = "user-course-expired";
    const expCourseAttemptId = crypto.randomUUID();
    await seedAttempt({
      id: expCourseAttemptId,
      user: expCourseUser,
      version: "V1",
      questions: [v1[0]],
      answers: { [v1[0].id]: v1[0].answer! },
      submittedAt: null,
      deadline: now - 10_000,
      reviewSynced: 0,
    });
    const expCourseRes = await api.latestCoursePractice({ user: expCourseUser, course, data: fullCourseData });
    assert.equal(expCourseRes.open, null);
    assert.equal(expCourseRes.expired?.id, expCourseAttemptId, "expired attempt finalized and returned in latestCoursePractice");

    // Edge case 4: listAttempts finalizes expired attempts and batches reconcileScore updates
    const expUser = "user-list-edge";
    const expScope = { user: expUser, course, data: fullCourseData };
    const expAttemptId = crypto.randomUUID();
    const corrAttemptA = crypto.randomUUID();
    const corrAttemptB = crypto.randomUUID();
    const chosenWrong = wrongChoice(v1[0]);
    await seedAttempt({
      id: expAttemptId,
      user: expUser,
      version: "V1",
      questions: [v1[0]],
      answers: { [v1[0].id]: v1[0].answer! },
      submittedAt: null,
      deadline: now - 10_000,
      reviewSynced: 0,
    });
    await seedAttempt({
      id: corrAttemptA,
      user: expUser,
      version: "V1",
      questions: [v1[0]],
      answers: { [v1[0].id]: chosenWrong },
      submittedAt: now - 20_000,
      score: 0,
      reviewSynced: 1,
    });
    await seedAttempt({
      id: corrAttemptB,
      user: expUser,
      version: "V1",
      questions: [v1[0]],
      answers: { [v1[0].id]: chosenWrong },
      submittedAt: now - 30_000,
      score: 0,
      reviewSynced: 1,
    });
    await pg.query(
      `INSERT INTO study.finals_question_corrections
        (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
       VALUES ($1,$2,$3,$4,'original','{}',$5,'[]',$6)`,
      [
        crypto.randomUUID(),
        course,
        expUser,
        v1[0].id,
        JSON.stringify({ answer: chosenWrong, rationale: "Key corrected", sources: v1[0].sources }),
        now,
      ],
    );
    const listEdge = await measure(() => api.listAttempts(expScope));
    const byId = new Map(listEdge.result.attempts.map((a) => [a.id, a]));
    assert.notEqual(byId.get(expAttemptId)?.submittedAt, null, "expired attempt finalized in listAttempts");
    assert.equal(byId.get(corrAttemptA)?.score, 1, "corrAttemptA reconciled to score 1");
    assert.equal(byId.get(corrAttemptB)?.score, 1, "corrAttemptB reconciled to score 1");
    const updateBatches = listEdge.studyBatches.filter((b) =>
      b.queries.some((q) => q.includes("UPDATE finals_attempts SET score=")),
    );
    assert.equal(updateBatches.length, 1, "multiple reconcileScore updates in listAttempts must be batched into 1 RPC");
    assert.equal(updateBatches[0].queries.length, 2, "both corrected attempts updated in the same batch");

    // Edge case 5: getAttempt 404 error preserved
    await assert.rejects(
      () => api.getAttempt(scope, crypto.randomUUID()),
      (err: unknown) => err instanceof Error && err.message === "This attempt could not be found." && (err as { status?: number }).status === 404,
    );

    console.log("All study batching regression and functional checks passed.");
  }
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
