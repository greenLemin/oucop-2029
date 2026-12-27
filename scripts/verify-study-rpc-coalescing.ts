import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { CourseData, Question } from "../lib/finals/types";
import type { BuildState, SavedRow } from "../lib/finals/custom-store";

const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

type LoggedRpc = {
  kind: "study_batch" | "admit_guest_report" | "refund_guest_report" | "postgrest";
  queries: string[];
};

const rpcLog: LoggedRpc[] = [];
const pg = new PGlite();

const migrations = [
  "supabase/migrations/202612180002_study.sql",
  "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
  "supabase/migrations/202612180013_admit_ai_call_scoped_counters.sql",
  "supabase/migrations/202612180017_finals_custom_exams_summary_json.sql",
  "supabase/migrations/202612180021_study_indexes_and_guest_report_counters.sql",
];

await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
for (const file of migrations) {
  await pg.exec(await readFile(path.join(root, file), "utf8"));
}

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
    };
    rpcLog.push({ kind: "study_batch", queries: body.statements.map((s) => s.query) });
    const res = await pg.query<{ out: unknown }>(
      "select public.study_batch($1::jsonb) as out",
      [JSON.stringify(body.statements)],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/admit_guest_report")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    rpcLog.push({ kind: "admit_guest_report", queries: ["rpc:admit_guest_report"] });
    const res = await pg.query<{ out: unknown }>(
      "select public.admit_guest_report($1,$2,$3,$4,$5,$6,$7,$8) as out",
      [
        body.p_call_id,
        body.p_ip_scope ?? null,
        body.p_ip_limit ?? null,
        body.p_global_scope,
        body.p_global_limit,
        body.p_now,
        body.p_window_start,
        body.p_expires_at,
      ],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? null), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/refund_guest_report")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as { p_call_id: string };
    rpcLog.push({ kind: "refund_guest_report", queries: ["rpc:refund_guest_report"] });
    const res = await pg.query<{ out: unknown }>(
      "select public.refund_guest_report($1) as out",
      [body.p_call_id],
    );
    return new Response(JSON.stringify(res.rows[0]?.out ?? false), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (url.startsWith("https://fixture.supabase.co/rest/v1/practice_questions")) {
    rpcLog.push({ kind: "postgrest", queries: ["SELECT practice_questions"] });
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
  if (url.startsWith("https://fixture.supabase.co/rest/v1/drills")) {
    rpcLog.push({ kind: "postgrest", queries: ["SELECT drills"] });
    const rows = (fullCourseData.drills ?? []).map((payload) => ({ payload }));
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return originalFetch(input, init);
}) as typeof fetch;

const runtimeEnv: Record<string, string> = {
  SUPABASE_URL: "https://fixture.supabase.co",
  SUPABASE_SECRET_KEY: "fixture-secret-key",
  SUPABASE_PUBLISHABLE_KEY: "fixture-publishable-key",
  FINALS_RATE_LIMIT_KEY: "test-rate-limit-secret-key-32bytes!",
  FINALS_GUEST_REPORT_IP_PER_DAY: "2",
  FINALS_GUEST_REPORT_GLOBAL_PER_DAY: "3",
};
(globalThis as Record<string, unknown>).__coalesceEnv = runtimeEnv;

const bundled = await build({
  stdin: {
    contents: `
      export { latestCoursePractice, launcherReadiness } from "./lib/finals/attempts";
      export { loadReviewGuardSignature } from "./lib/finals/review-state";
      export { createSaved, renameSaved, finishSaved, claimSaved } from "./lib/finals/custom-store";
      export {
        admitGuestQuestionReport,
        refundGuestQuestionReport,
        decideQuestionReport,
        rollbackQuestionReport,
        inspectQuestionReport,
        reportQuestion,
      } from "./lib/finals/question-reports";
      export { db, FinalsError } from "./lib/finals/db";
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
      name: "coalesce-fixture",
      setup(builder) {
        builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "cloudflare:workers",
          namespace: "fixture",
        }));
        builder.onLoad({ filter: /^cloudflare:workers$/, namespace: "fixture" }, () => ({
          contents: `export const env = globalThis.__coalesceEnv;`,
          loader: "js",
        }));
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "study-rpc-coalescing-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type BundleApi = {
  latestCoursePractice: (scope: { user: string; course: string; data: CourseData }) => Promise<{
    open: { id: string } | null;
    expired: { id: string } | null;
    versions: { id: string; version: string; submittedAt: number | null }[];
  }>;
  launcherReadiness: (user: string) => Promise<Record<string, { due: number; latestPercent: number | null }>>;
  loadReviewGuardSignature: (database: unknown, scope: { user: string; course: string }) => Promise<{
    attemptCount: number;
    attemptMaxRevision: number;
    correctionCount: number;
    correctionMaxSeq: number;
  }>;
  createSaved: (scope: { user: string; course: string }, id: string, title: string, state: BuildState) => Promise<SavedRow>;
  renameSaved: (scope: { user: string; course: string }, id: string, title: string) => Promise<SavedRow>;
  finishSaved: (
    scope: { user: string; course: string },
    row: SavedRow,
    token: string,
    state: BuildState,
    status: "ready" | "paused" | "building",
  ) => Promise<{ row: SavedRow; committed: boolean }>;
  claimSaved: (scope: { user: string; course: string }, id: string, token: string) => Promise<SavedRow | null>;
  admitGuestQuestionReport: (input: { clientIp?: string }) => Promise<string>;
  refundGuestQuestionReport: (callId: string) => Promise<void>;
  decideQuestionReport: (id: string, approve: boolean) => Promise<{ id: string; status: string; detail: string | null }>;
  rollbackQuestionReport: (id: string) => Promise<{ id: string; status: string; detail: string | null }>;
  inspectQuestionReport: (id: string) => Promise<{
    question: unknown;
    answer?: string;
    proposal?: unknown;
    proof?: unknown;
  }>;
  reportQuestion: (
    scope: { user: string; course: string; data: CourseData },
    input: { attemptId: string; qid: string; category: "answer_key" | "rationale" | "wording" | "citation" },
  ) => Promise<{ id: string; status: string; detail: string | null }>;
  db: () => unknown;
};

const api = (await import(bundlePath)) as BundleApi;

async function measure<T>(fn: () => Promise<T>) {
  rpcLog.length = 0;
  const result = await fn();
  return {
    result,
    studyBatches: rpcLog.filter((r) => r.kind === "study_batch"),
    admitRpcs: rpcLog.filter((r) => r.kind === "admit_guest_report"),
    refundRpcs: rpcLog.filter((r) => r.kind === "refund_guest_report"),
    allQueries: rpcLog.flatMap((r) => r.queries),
  };
}

try {
  const sampleQuestions: Question[] = (Object.values(fullCourseData.exams)[0] ?? []).slice(0, 3);
  assert.ok(sampleQuestions.length >= 2, "expected sample exam questions");
  const versionKey = Object.keys(fullCourseData.exams)[0];
  const user = "coalesce-user";
  const scope = { user, course, data: fullCourseData };
  const now = Date.now();

  const makeState = (questions: Question[], answers: Record<string, string> = {}) =>
    JSON.stringify({
      questionIds: questions.map((q) => q.id),
      answers,
      flags: [],
      checked: [],
      cursor: 0,
      requiredFields: Object.fromEntries(questions.map((q) => [q.id, q.fields?.map((f) => f.id) ?? []])),
      snapshot: questions,
    });

  // 1. latestCoursePractice (no expired attempts -> 1 study_batch RPC)
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
     VALUES ($1,$2,$3,$4,'Exam 1','exam',$5,$5,$6,NULL,NULL,$7,0)`,
    ["att-open-1", user, course, versionKey, now - 1000, now + 600_000, makeState(sampleQuestions)],
  );
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
     VALUES ($1,$2,$3,$4,'Exam 1','exam',$5,$5,NULL,$5,2,$6,1)`,
    ["att-sub-1", user, course, versionKey, now - 5000, makeState(sampleQuestions, { [sampleQuestions[0].id]: sampleQuestions[0].answer ?? "A" })],
  );

  const lcpClean = await measure(() => api.latestCoursePractice(scope));
  assert.equal(lcpClean.studyBatches.length, 1, "latestCoursePractice common path must execute 1 study_batch RPC");
  assert.equal(lcpClean.result.open?.id, "att-open-1");
  assert.equal(lcpClean.result.expired, null);
  assert.ok(lcpClean.result.versions.length >= 1);

  // 1b. latestCoursePractice with 3 expired attempts -> finalizes all 3 in batched pass & refreshes
  for (let i = 1; i <= 3; i++) {
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, version, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
       VALUES ($1,$2,$3,NULL,'Timed Drill','exam',$4,$4,$5,NULL,NULL,$6,0)`,
      [`att-exp-${i}`, user, course, now - 90_000, now - 30_000 + i * 100, makeState(sampleQuestions)],
    );
  }
  const lcpExpired = await measure(() => api.latestCoursePractice(scope));
  assert.ok(lcpExpired.result.expired !== null, "expired attempt summary should be returned after finalization");
  // Expect: 1 initial batch + 1 corrections preload + 1 batched finalize for all 3 rows + 1 refresh batch = 4 (vs 10+ unbatched)
  assert.ok(
    lcpExpired.studyBatches.length <= 5,
    `expected batched finalization for 3 expired attempts (got ${lcpExpired.studyBatches.length} batches)`,
  );
  const stillOpenExpired = await pg.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM study.finals_attempts WHERE id LIKE 'att-exp-%' AND submitted_at IS NULL",
  );
  assert.equal(stillOpenExpired.rows[0].count, "0", "all 3 expired attempts must be finalized");

  // 2. launcherReadiness -> 1 study_batch RPC
  await pg.query(
    `INSERT INTO study.finals_review_state
      (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
     VALUES ($1,$2,$3,'att-sub-1',0,0,1,$4,0,0,$4,'att-sub-1')
     ON CONFLICT (user_id, course, question_id) DO UPDATE SET due_at=EXCLUDED.due_at`,
    [user, course, sampleQuestions[0].id, now - 10_000],
  );
  const readiness = await measure(() => api.launcherReadiness(user));
  assert.equal(readiness.studyBatches.length, 1, "launcherReadiness must execute 1 study_batch RPC");
  assert.ok((readiness.result[course]?.due ?? 0) >= 1, "launcherReadiness must report due count");
  assert.ok(typeof readiness.result[course]?.latestPercent === "number", "launcherReadiness must report latestPercent");

  // 3. loadReviewGuardSignature -> 1 study_batch RPC
  const guard = await measure(() => api.loadReviewGuardSignature(api.db(), { user, course }));
  assert.equal(guard.studyBatches.length, 1, "loadReviewGuardSignature must execute 1 study_batch RPC");
  assert.ok(guard.result.attemptCount >= 4, "guard must count submitted attempts");

  // 4. createSaved, renameSaved, finishSaved -> each 1 study_batch RPC
  const buildState: BuildState = {
    settings: {
      difficulty: "mixed",
      grounded: true,
      total: 2,
      multipleChoice: 2,
      calculations: 0,
      mode: "study",
      focus: { kind: "all" },
    },
    questions: sampleQuestions.slice(0, 1),
    stalls: 0,
    issue: null,
  };
  const customScope = { user, course };
  const created = await measure(() => api.createSaved(customScope, "custom-1", "Initial Title", buildState));
  assert.equal(created.studyBatches.length, 1, "createSaved must execute 1 study_batch RPC");
  assert.equal(created.result.id, "custom-1");
  assert.equal(created.result.title, "Initial Title");
  assert.equal(created.result.open_attempt_id ?? null, null);
  assert.equal(created.result.latest_submitted_attempt_id ?? null, null);
  assert.equal(Boolean(created.result.has_attempts), false);

  // Seed open and submitted attempts for custom-1 so renameSaved / finishSaved must populate SavedRow attempt fields
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, state, review_synced)
     VALUES
      ('cust-open', $1, $2, NULL, 'custom-1', 'Custom Open', 'study', $3, $3, NULL, NULL, NULL, $4, 0),
      ('cust-sub', $1, $2, NULL, 'custom-1', 'Custom Sub', 'study', $5, $5, NULL, $5, 1, $4, 1)`,
    [user, course, now - 100, makeState(sampleQuestions.slice(0, 1)), now - 500],
  );

  const renamed = await measure(() => api.renameSaved(customScope, "custom-1", "Renamed Title"));
  assert.equal(renamed.studyBatches.length, 1, "renameSaved must execute 1 study_batch RPC");
  assert.equal(renamed.result.title, "Renamed Title");
  assert.equal(renamed.result.open_attempt_id, "cust-open");
  assert.equal(renamed.result.latest_submitted_attempt_id, "cust-sub");
  assert.equal(Boolean(renamed.result.has_attempts), true);

  // renameSaved throws 404 on missing exam
  await assert.rejects(
    async () => {
      const m = await measure(() => api.renameSaved(customScope, "missing-custom", "Nope"));
      return m;
    },
    (err: { status?: number }) => err?.status === 404,
    "renameSaved must throw 404 for missing exam",
  );
  assert.equal(rpcLog.filter((r) => r.kind === "study_batch").length, 1, "renameSaved 404 must use 1 study_batch RPC");

  // renameSaved throws 404 on deleted exam
  await pg.query(
    `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, updated_at, state)
     VALUES ('custom-deleted', $1, $2, 'Deleted Exam', 'deleted', $3, $4)`,
    [user, course, now, JSON.stringify(buildState)],
  );
  await assert.rejects(
    () => api.renameSaved(customScope, "custom-deleted", "Nope"),
    (err: { status?: number }) => err?.status === 404,
    "renameSaved must throw 404 for deleted exam",
  );

  // claimSaved + finishSaved (happy path -> 1 study_batch RPC)
  const claimed = await api.claimSaved(customScope, "custom-1", "lease-tok-1");
  assert.ok(claimed && claimed.lease === "lease-tok-1");
  const finishedState: BuildState = { ...buildState, questions: sampleQuestions.slice(0, 2) };
  const finished = await measure(() => api.finishSaved(customScope, claimed, "lease-tok-1", finishedState, "ready"));
  assert.equal(finished.studyBatches.length, 1, "finishSaved happy path must execute 1 study_batch RPC");
  assert.equal(finished.result.committed, true);
  assert.equal(finished.result.row.status, "ready");
  assert.equal(finished.result.row.revision, claimed.revision + 1);
  assert.equal(finished.result.row.open_attempt_id, "cust-open");
  assert.equal(finished.result.row.latest_submitted_attempt_id, "cust-sub");
  assert.equal(Boolean(finished.result.row.has_attempts), true);

  // finishSaved (raced / stale revision -> 1 study_batch RPC, committed: false)
  const racedFinish = await measure(() => api.finishSaved(customScope, claimed, "lease-tok-1", finishedState, "ready"));
  assert.equal(racedFinish.studyBatches.length, 1, "finishSaved race path must execute 1 study_batch RPC");
  assert.equal(racedFinish.result.committed, false);
  assert.equal(racedFinish.result.row.status, "ready");

  // 5. Question reports: inspectQuestionReport (1 RPC with snapshot), decideQuestionReport (<=2 RPCs), rollbackQuestionReport (2 RPCs)
  const q0 = sampleQuestions[0];
  const snapshotItem = {
    question: { id: q0.id, number: q0.number, stem: q0.stem, options: q0.options },
    feedback: {
      id: q0.id,
      answer: q0.answer ?? "A",
      response: "B",
      correct: false,
      rationale: q0.rationale,
      objectiveIds: q0.objectiveIds,
      sources: q0.sources,
    },
  };
  const proposal = {
    prior: { answer: q0.answer ?? "A", rationale: q0.rationale, sources: q0.sources },
    revision: { answer: q0.answer === "A" ? "B" : "A", rationale: "Verified rationale from course pages.", sources: q0.sources },
    proofs: q0.sources.slice(0, 1).map((source) => ({ source, quote: "Exact supporting course quote." })),
    basedOn: "original",
  };
  await pg.query(
    `INSERT INTO study.finals_question_reports
      (id, course, subject, question_id, reporter_id, attempt_id, based_on, category, status, created_at, updated_at)
     VALUES ('rep-1', $1, '', $2, $3, 'att-sub-1', 'original', 'answer_key', 'needs_owner', $4, $4)`,
    [course, q0.id, user, now],
  );
  await pg.query(
    `INSERT INTO study.finals_report_snapshots (report_id, item) VALUES ('rep-1', $1)`,
    [JSON.stringify(snapshotItem)],
  );
  await pg.query(
    `INSERT INTO study.finals_report_proposals (report_id, proposal, created_at) VALUES ('rep-1', $1, $2)`,
    [JSON.stringify(proposal), now],
  );

  const inspected = await measure(() => api.inspectQuestionReport("rep-1"));
  assert.equal(inspected.studyBatches.length, 1, "inspectQuestionReport with snapshot must execute 1 study_batch RPC");
  assert.ok(inspected.result.proposal, "inspectQuestionReport must return proposal");

  const approved = await measure(() => api.decideQuestionReport("rep-1", true));
  assert.equal(approved.studyBatches.length, 2, "decideQuestionReport(approve) must execute 2 study_batch RPCs");
  assert.equal(approved.result.status, "corrected");

  // Re-deciding an already corrected report throws 409
  await assert.rejects(
    () => api.decideQuestionReport("rep-1", true),
    (err: { status?: number }) => err?.status === 409,
    "decideQuestionReport must throw 409 when report is no longer needs_owner",
  );

  // Rollback the correction (2 RPCs)
  const rolledBack = await measure(() => api.rollbackQuestionReport("rep-1"));
  assert.equal(rolledBack.studyBatches.length, 2, "rollbackQuestionReport must execute 2 study_batch RPCs");
  assert.equal(rolledBack.result.status, "rolled_back");

  // Reject path (2 RPCs)
  await pg.query(
    `INSERT INTO study.finals_question_reports
      (id, course, subject, question_id, reporter_id, attempt_id, based_on, category, status, created_at, updated_at)
     VALUES ('rep-2', $1, '', $2, $3, 'att-sub-1', 'original', 'rationale', 'needs_owner', $4, $4)`,
    [course, sampleQuestions[1].id, user, now],
  );
  const rejected = await measure(() => api.decideQuestionReport("rep-2", false));
  assert.equal(rejected.studyBatches.length, 2, "decideQuestionReport(reject) must execute 2 study_batch RPCs");
  assert.equal(rejected.result.status, "no_change");

  // 6. Guest report admission & idempotent refunds (scoped counters, NO finals_ai_admissions, NO advisory lock 290010)
  const admit1 = await measure(() => api.admitGuestQuestionReport({ clientIp: "198.51.100.10" }));
  assert.equal(admit1.studyBatches.length, 0, "admitGuestQuestionReport must not call study_batch");
  assert.equal(admit1.admitRpcs.length, 1, "admitGuestQuestionReport must call admit_guest_report RPC");
  assert.ok(!admit1.allQueries.some((q) => q.includes("finals_ai_admissions")), "must not touch finals_ai_admissions");

  const admit2 = await measure(() => api.admitGuestQuestionReport({ clientIp: "198.51.100.10" }));
  assert.equal(admit2.admitRpcs.length, 1);

  // 3rd call from same IP hits IP cap (2) -> 429
  await assert.rejects(
    () => api.admitGuestQuestionReport({ clientIp: "198.51.100.10" }),
    (err: { status?: number }) => err?.status === 429,
    "admitGuestQuestionReport must enforce IP daily cap",
  );

  // Call from a different IP uses 3rd global slot (global cap = 3)
  const admit3 = await measure(() => api.admitGuestQuestionReport({ clientIp: "198.51.100.20" }));
  assert.equal(admit3.admitRpcs.length, 1);

  // 4th call from another IP hits global cap (3) -> 429 AND rolls back that IP's counter
  await assert.rejects(
    () => api.admitGuestQuestionReport({ clientIp: "198.51.100.30" }),
    (err: { status?: number }) => err?.status === 429,
    "admitGuestQuestionReport must enforce global daily cap",
  );
  const ip30Rows = await pg.query<{ count: number }>(
    "SELECT count FROM study.finals_ai_rate_counters WHERE scope_key LIKE 'guest-report-ip:%'",
  );
  const totalIpCount = ip30Rows.rows.reduce((sum, r) => sum + Number(r.count), 0);
  assert.equal(totalIpCount, 3, "denied global admission must roll back IP counter increment");

  // Refund admit1 twice -> idempotent! Global count drops from 3 to 2 (NOT 1).
  const refund1 = await measure(() => api.refundGuestQuestionReport(admit1.result));
  assert.equal(refund1.studyBatches.length, 0, "refundGuestQuestionReport must not call study_batch");
  assert.equal(refund1.refundRpcs.length, 1);
  await api.refundGuestQuestionReport(admit1.result); // second call must be a no-op
  const globalAfterDoubleRefund = await pg.query<{ count: number }>(
    "SELECT count FROM study.finals_ai_rate_counters WHERE scope_key = 'guest-report-global'",
  );
  assert.equal(Number(globalAfterDoubleRefund.rows[0]?.count), 2, "double refund must be idempotent");

  // After refund, 198.51.100.10 can admit again (back to 2/2 IP, 3/3 global)
  const admitAfterRefund = await api.admitGuestQuestionReport({ clientIp: "198.51.100.10" });
  assert.ok(admitAfterRefund);

  // Verify finals_ai_admissions table remained completely empty
  const legacyAdmissions = await pg.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM study.finals_ai_admissions");
  assert.equal(legacyAdmissions.rows[0].count, "0", "study.finals_ai_admissions must not be written by guest reports");

  // 7. EXPLAIN confirms index usage for all three new indexes
  for (let i = 0; i < 40; i++) {
    await pg.query(
      `INSERT INTO study.finals_question_reports
        (id, course, subject, question_id, reporter_id, attempt_id, based_on, category, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'att-sub-1', 'original', 'wording', 'pending', $6, $6)`,
      [`idx-rep-${i}`, course, `u-${i}`, `q-${i}`, i < 5 ? "hot-reporter" : `rep-${i}`, now - i * 1000],
    );
    await pg.query(
      `INSERT INTO study.finals_question_corrections
        (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
       VALUES ($1, $2, $3, $4, 'original', $5, '{}', '{}', '[]', $6)`,
      [`idx-corr-${i}`, course, `u-${i}`, `q-${i}`, i < 10 ? `idx-rep-${i}` : null, now - i * 1000],
    );
    await pg.query(
      `INSERT INTO study.finals_attempts
        (id, user_id, course, title, mode, created_at, updated_at, submitted_at, score, state, review_synced)
       VALUES ($1, $2, $3, 'PHP', 'exam', $4, $4, $5, 1, '{"questionIds":["php-v1-q11"]}', 1)`,
      [`idx-att-${String(i).padStart(3, "0")}`, `u-${i}`, i < 15 ? "public-health-policy" : course, now - i * 1000, now - i * 1000],
    );
  }
  await pg.exec("ANALYZE study.finals_question_reports; ANALYZE study.finals_question_corrections; ANALYZE study.finals_attempts;");
  await pg.exec("SET enable_seqscan = off;");

  const explain1 = await pg.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (FORMAT JSON) SELECT COUNT(*) FROM study.finals_question_reports WHERE reporter_id = $1 AND created_at >= $2`,
    ["hot-reporter", now - 86_400_000],
  );
  const plan1 = JSON.stringify(explain1.rows[0]["QUERY PLAN"]);
  assert.ok(
    plan1.includes("finals_question_reports_reporter_created_at"),
    `expected finals_question_reports_reporter_created_at index scan, got: ${plan1}`,
  );

  const explain2 = await pg.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (FORMAT JSON) SELECT prior, revision, proofs FROM study.finals_question_corrections WHERE report_id = $1`,
    ["idx-rep-0"],
  );
  const plan2 = JSON.stringify(explain2.rows[0]["QUERY PLAN"]);
  assert.ok(
    plan2.includes("finals_question_corrections_report_id"),
    `expected finals_question_corrections_report_id index scan, got: ${plan2}`,
  );

  const explain3 = await pg.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (FORMAT JSON) SELECT * FROM study.finals_attempts WHERE course = $1 AND submitted_at IS NOT NULL AND id > $2 ORDER BY id LIMIT 26`,
    ["public-health-policy", ""],
  );
  const plan3 = JSON.stringify(explain3.rows[0]["QUERY PLAN"]);
  assert.ok(
    plan3.includes("finals_attempts_course_submitted_id"),
    `expected finals_attempts_course_submitted_id index scan, got: ${plan3}`,
  );

  console.log(
    "Verified study RPC coalescing, custom exam RETURNING, question report batching, scoped guest report counters/refunds, and all 3 study.* indexes.",
  );
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
