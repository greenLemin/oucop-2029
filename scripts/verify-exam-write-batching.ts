import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import type { Answer, Attempt, CourseData, Question, SaveAttemptAck, SaveAttemptResponse } from "../lib/finals/types";

const benchmarkOnly = process.argv.includes("--benchmark-only");
const root = process.cwd();
const course = "pharmacy-practice-iii";
const fullCourseData = JSON.parse(
  await readFile(path.join(root, "data", `${course}.json`), "utf8"),
) as CourseData;

type LoggedRpc = {
  kind: "study_batch" | "postgrest";
  queries: string[];
};

const rpcLog: LoggedRpc[] = [];
const pg = new PGlite();

const migrations = [
  "supabase/migrations/202612180002_study.sql",
  "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
  "supabase/migrations/202612180017_finals_custom_exams_summary_json.sql",
  "supabase/migrations/202612180035_finals_attempts_review_summary.sql",
];

await pg.exec(`
  CREATE ROLE anon;
  CREATE ROLE authenticated;
  CREATE ROLE service_role;
`);
for (const file of migrations) {
  await pg.exec(await readFile(path.join(root, file), "utf8"));
}

let raceRevisionBumpAttemptId: string | null = null;
let raceFinalizeBumpAttemptId: string | null = null;
let raceFinalizeSubmitAttemptId: string | null = null;

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      statements: { query: string; args: unknown[] }[];
    };
    rpcLog.push({
      kind: "study_batch",
      queries: body.statements.map((s) => s.query),
    });

    // Optional concurrency simulation: right before the conditional UPDATE in saveAttempt,
    // bump the row's revision so UPDATE returns 0 rows and exercises the fallback path.
    if (
      raceRevisionBumpAttemptId &&
      body.statements.some((s) => s.query.includes("UPDATE finals_attempts SET state="))
    ) {
      const targetId = raceRevisionBumpAttemptId;
      raceRevisionBumpAttemptId = null;
      await pg.query(
        "UPDATE study.finals_attempts SET revision = revision + 1 WHERE id = $1",
        [targetId],
      );
    }

    // Optional concurrency simulation: right before the conditional UPDATE in finalize,
    // bump revision (simulating a concurrent saveAttempt) so UPDATE returns 0 rows.
    if (
      raceFinalizeBumpAttemptId &&
      body.statements.some((s) => s.query.includes("UPDATE finals_attempts SET submitted_at="))
    ) {
      const targetId = raceFinalizeBumpAttemptId;
      raceFinalizeBumpAttemptId = null;
      await pg.query(
        "UPDATE study.finals_attempts SET revision = revision + 1 WHERE id = $1",
        [targetId],
      );
    }

    // Optional concurrency simulation: right before the conditional UPDATE in finalize,
    // mark the row submitted (simulating another racing submitAttempt winning first).
    if (
      raceFinalizeSubmitAttemptId &&
      body.statements.some((s) => s.query.includes("UPDATE finals_attempts SET submitted_at="))
    ) {
      const targetId = raceFinalizeSubmitAttemptId;
      raceFinalizeSubmitAttemptId = null;
      const now = Date.now();
      await pg.query(
        "UPDATE study.finals_attempts SET submitted_at = $2, score = 1, updated_at = $2, revision = revision + 1 WHERE id = $1",
        [targetId, now],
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
    rpcLog.push({ kind: "postgrest", queries: ["SELECT practice_questions"] });
    const rows = Object.entries(fullCourseData.exams).flatMap(([v, questions]) =>
      questions.map((payload) => ({ version: v, payload })),
    );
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

const bundled = await build({
  stdin: {
    contents: `
      export { saveAttempt, submitAttempt, getAttempt } from "./lib/finals/attempts";
      export { FinalsError } from "./lib/finals/db";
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
      name: "exam-write-batching-fixture",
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
        builder.onLoad({ filter: /lib\/finals\/question-review\.ts$/ }, async (args) => {
          const source = await readFile(args.path, "utf8");
          const instrumented = source.replace(
            "export function reviewQuestion(question: Question, state: AttemptState): QuestionReview {",
            `export function reviewQuestion(question: Question, state: AttemptState): QuestionReview {
              const log = (globalThis as { __reviewQuestionLog?: string[] }).__reviewQuestionLog;
              if (log) log.push(question.id);`,
          );
          return { contents: instrumented, loader: "ts" };
        });
      },
    },
  ],
});

const tempDir = await mkdtemp(path.join(tmpdir(), "exam-write-batching-"));
const bundlePath = path.join(tempDir, "bundle.mjs");
await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

type Scope = { user: string; course: string; data: CourseData };
type SaveInput = {
  finalSync?: boolean;
  id: string;
  revision: number;
  qid?: string;
  answer?: Answer;
  flagged?: boolean;
  cursor?: number;
  check?: boolean;
};

type BundleApi = {
  saveAttempt: (scope: Scope, input: SaveInput) => Promise<SaveAttemptResponse>;
  submitAttempt: (scope: Scope, id: string, revision: number) => Promise<Attempt>;
  getAttempt: (scope: Scope, id: string) => Promise<Attempt>;
};

function assertAck(response: SaveAttemptResponse, label: string): SaveAttemptAck {
  assert.equal(response.kind, "ack", `${label}: expected SaveAttemptAck with kind === "ack"`);
  assert.equal("questions" in response, false, `${label}: SaveAttemptAck must not include questions`);
  assert.equal(response.submittedAt, null, `${label}: SaveAttemptAck must have submittedAt === null`);
  return response as SaveAttemptAck;
}

function assertFullAttempt(response: SaveAttemptResponse, label: string): Attempt {
  assert.notEqual(response.kind, "ack", `${label}: expected full Attempt snapshot, got SaveAttemptAck`);
  assert.ok("questions" in response && Array.isArray(response.questions), `${label}: full Attempt must include questions`);
  return response as Attempt;
}

const api = (await import(bundlePath)) as BundleApi;

async function measure<T>(fn: () => Promise<T>) {
  rpcLog.length = 0;
  const start = performance.now();
  const result = await fn();
  const ms = performance.now() - start;
  const studyBatches = rpcLog.filter((entry) => entry.kind === "study_batch");
  const allQueries = studyBatches.flatMap((entry) => entry.queries);
  const correctionsQueries = allQueries.filter((q) => q.includes("finals_question_corrections")).length;
  const customExamQueries = allQueries.filter((q) => q.includes("finals_custom_exams")).length;
  return {
    result,
    studyBatches,
    allQueries,
    correctionsQueries,
    customExamQueries,
    ms,
  };
}

function otherChoice(q: Question): "A" | "B" {
  return q.answer === "A" ? "B" : "A";
}

async function seedAttempt(opts: {
  id: string;
  user: string;
  version?: string | null;
  customExamId?: string | null;
  title?: string;
  mode?: "exam" | "study";
  questions: Question[];
  snapshot?: boolean;
  answers?: Record<string, Answer>;
  flags?: string[];
  checked?: string[];
  deadline?: number | null;
  submittedAt?: number | null;
  score?: number | null;
  revision?: number;
}) {
  const state = {
    questionIds: opts.questions.map((q) => q.id),
    answers: opts.answers ?? {},
    flags: opts.flags ?? [],
    checked: opts.checked ?? [],
    cursor: 0,
    requiredFields: Object.fromEntries(opts.questions.map((q) => [q.id, q.fields?.map((f) => f.id) ?? []])),
    ...(opts.snapshot ? { snapshot: opts.questions } : {}),
  };
  const now = Date.now();
  await pg.query(
    `INSERT INTO study.finals_attempts
      (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, deadline, submitted_at, score, revision, state, review_synced)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9,$10,$11,$12,$13,0)`,
    [
      opts.id,
      opts.user,
      course,
      opts.version ?? null,
      opts.customExamId ?? null,
      opts.title ?? "Practice Exam",
      opts.mode ?? "study",
      now,
      opts.deadline ?? null,
      opts.submittedAt ?? null,
      opts.score ?? null,
      opts.revision ?? 0,
      JSON.stringify(state),
    ],
  );
}

async function seedCustomExam(opts: {
  id: string;
  user: string;
  title: string;
  questions: Question[];
}) {
  const now = Date.now();
  const buildState = {
    settings: {
      difficulty: "mixed",
      grounded: true,
      total: opts.questions.length,
      multipleChoice: opts.questions.length,
      calculations: 0,
      mode: "study",
      focus: { kind: "all" },
    },
    questions: opts.questions,
    stalls: 0,
    issue: null,
  };
  await pg.query(
    `INSERT INTO study.finals_custom_exams
      (id, user_id, course, title, status, updated_at, state)
     VALUES ($1,$2,$3,$4,'ready',$5,$6)`,
    [opts.id, opts.user, course, opts.title, now, JSON.stringify(buildState)],
  );
}

try {
  const user = "exam-write-bench-user";
  const scope: Scope = { user, course, data: fullCourseData };
  const v1 = fullCourseData.exams.V1.filter((q) => !q.fields?.length && q.answer).slice(0, 4);
  assert.ok(v1.length >= 4, "expected at least 4 MCQ questions in V1");

  const writtenQuestion = Object.values(fullCourseData.exams)
    .flat()
    .find((q) => Boolean(q.fields?.length));
  assert.ok(writtenQuestion && writtenQuestion.fields?.length, "expected a written-field question in course data");

  // Seed an active question correction on v1[0] to verify corrections are respected on save, check, and submit.
  const correctedAnswer = otherChoice(v1[0]);
  await pg.query(
    `INSERT INTO study.finals_question_corrections
      (id, course, subject, question_id, previous_revision, prior, revision, proofs, created_at)
     VALUES ($1,$2,$3,$4,'original','{}',$5,'[]',$6)`,
    [
      "corr-v1-0",
      course,
      user,
      v1[0].id,
      JSON.stringify({
        answer: correctedAnswer,
        rationale: "Corrected answer key for exam write batching verification.",
        sources: v1[0].sources,
      }),
      Date.now(),
    ],
  );

  // 1. Premade attempt: answer click, study-mode check click, flag toggle, submit
  const premadeId = crypto.randomUUID();
  await seedAttempt({
    id: premadeId,
    user,
    version: "V1",
    mode: "study",
    questions: v1,
  });

  const premadeAnswer = await measure(() =>
    api.saveAttempt(scope, {
      id: premadeId,
      revision: 0,
      qid: v1[0].id,
      answer: correctedAnswer,
    }),
  );
  const premadeCheck = await measure(() =>
    api.saveAttempt(scope, {
      id: premadeId,
      revision: premadeAnswer.result.revision,
      qid: v1[0].id,
      check: true,
    }),
  );
  const premadeFlag = await measure(() =>
    api.saveAttempt(scope, {
      id: premadeId,
      revision: premadeCheck.result.revision,
      qid: v1[1].id,
      flagged: true,
    }),
  );
  const premadeSubmit = await measure(() =>
    api.submitAttempt(scope, premadeId, premadeFlag.result.revision),
  );

  // 2. Snapshot attempt: answer click, check click, submit
  const snapshotId = crypto.randomUUID();
  await seedAttempt({
    id: snapshotId,
    user,
    version: null,
    mode: "study",
    questions: v1.slice(0, 3),
    snapshot: true,
  });

  const snapshotAnswer = await measure(() =>
    api.saveAttempt(scope, {
      id: snapshotId,
      revision: 0,
      qid: v1[1].id,
      answer: v1[1].answer!,
    }),
  );
  const snapshotCheck = await measure(() =>
    api.saveAttempt(scope, {
      id: snapshotId,
      revision: snapshotAnswer.result.revision,
      qid: v1[1].id,
      check: true,
    }),
  );
  const snapshotSubmit = await measure(() =>
    api.submitAttempt(scope, snapshotId, snapshotCheck.result.revision),
  );

  // 3. Un-snapshotted custom exam: answer click, check click, submit
  const customExamId = crypto.randomUUID();
  const customQuestions: Question[] = v1.slice(0, 3).map((q, idx) => ({
    ...q,
    id: `custom-q-${idx + 1}`,
  }));
  await seedCustomExam({
    id: customExamId,
    user,
    title: "Custom Un-snapshotted Exam",
    questions: customQuestions,
  });

  const customAttemptId = crypto.randomUUID();
  await seedAttempt({
    id: customAttemptId,
    user,
    version: null,
    customExamId,
    title: "Custom Un-snapshotted Exam",
    mode: "study",
    questions: customQuestions,
    snapshot: false,
  });

  const customAnswer = await measure(() =>
    api.saveAttempt(scope, {
      id: customAttemptId,
      revision: 0,
      qid: customQuestions[0].id,
      answer: customQuestions[0].answer!,
    }),
  );
  const customCheck = await measure(() =>
    api.saveAttempt(scope, {
      id: customAttemptId,
      revision: customAnswer.result.revision,
      qid: customQuestions[0].id,
      check: true,
    }),
  );
  const customSubmit = await measure(() =>
    api.submitAttempt(scope, customAttemptId, customCheck.result.revision),
  );

  // 4. Stale revision on saveAttempt & submitAttempt
  const staleId = crypto.randomUUID();
  await seedAttempt({
    id: staleId,
    user,
    version: "V1",
    mode: "study",
    questions: v1.slice(0, 2),
    revision: 3,
    answers: { [v1[0].id]: correctedAnswer },
  });
  const staleSave = await measure(() =>
    api.saveAttempt(scope, {
      id: staleId,
      revision: 1,
      qid: v1[1].id,
      answer: v1[1].answer!,
    }),
  );

  // 5. Expired deadline on saveAttempt (past FINAL_SYNC_MS -> finalizes without re-fetching corrections)
  const expiredCustomId = crypto.randomUUID();
  await seedAttempt({
    id: expiredCustomId,
    user,
    version: null,
    customExamId,
    title: "Expired Custom Exam",
    mode: "exam",
    questions: customQuestions,
    snapshot: false,
    answers: { [customQuestions[0].id]: customQuestions[0].answer! },
    deadline: Date.now() - 10_000,
  });
  const expiredSave = await measure(() =>
    api.saveAttempt(scope, {
      id: expiredCustomId,
      revision: 0,
      qid: customQuestions[1].id,
      answer: customQuestions[1].answer!,
    }),
  );

  // 6. Expired deadline within FINAL_SYNC_MS grace window + finalSync written field save
  const graceId = crypto.randomUUID();
  await seedAttempt({
    id: graceId,
    user,
    version: null,
    mode: "exam",
    questions: [writtenQuestion],
    snapshot: true,
    deadline: Date.now() - 250,
  });
  const fieldAnswer = Object.fromEntries(
    writtenQuestion.fields!.map((f) => [f.id, "10"]),
  );
  const graceFinalSync = await measure(() =>
    api.saveAttempt(scope, {
      id: graceId,
      revision: 0,
      qid: writtenQuestion.id,
      answer: fieldAnswer,
      finalSync: true,
    }),
  );

  // 7. Concurrent revision race during saveAttempt UPDATE
  const raceId = crypto.randomUUID();
  await seedAttempt({
    id: raceId,
    user,
    version: null,
    customExamId,
    title: "Raced Custom Exam",
    mode: "study",
    questions: customQuestions,
    snapshot: false,
  });
  raceRevisionBumpAttemptId = raceId;
  const racedSave = await measure(() =>
    api.saveAttempt(scope, {
      id: raceId,
      revision: 0,
      qid: customQuestions[0].id,
      answer: customQuestions[0].answer!,
    }),
  );

  console.log(
    benchmarkOnly
      ? "=== BEFORE BENCHMARK (baseline exam write study_batch RPCs) ==="
      : "=== AFTER BENCHMARK (batched exam write study_batch RPCs) ===",
  );
  const rows = [
    ["saveAttempt (premade answer)", premadeAnswer],
    ["saveAttempt (premade check)", premadeCheck],
    ["saveAttempt (premade flag)", premadeFlag],
    ["submitAttempt (premade)", premadeSubmit],
    ["saveAttempt (snapshot answer)", snapshotAnswer],
    ["saveAttempt (snapshot check)", snapshotCheck],
    ["submitAttempt (snapshot)", snapshotSubmit],
    ["saveAttempt (custom answer)", customAnswer],
    ["saveAttempt (custom check)", customCheck],
    ["submitAttempt (custom)", customSubmit],
    ["saveAttempt (stale revision)", staleSave],
    ["saveAttempt (expired custom)", expiredSave],
    ["saveAttempt (grace finalSync)", graceFinalSync],
    ["saveAttempt (raced custom)", racedSave],
  ] as const;
  for (const [label, run] of rows) {
    console.log(
      `  ${label.padEnd(32)} ${run.studyBatches.length} study_batch RPCs ` +
        `(corrections=${run.correctionsQueries}, customExams=${run.customExamQueries}), ${run.ms.toFixed(2)}ms`,
    );
  }

  if (!benchmarkOnly) {
    // RPC count assertions
    assert.ok(premadeAnswer.studyBatches.length <= 2, `premade saveAttempt answer must run <= 2 RPCs, got ${premadeAnswer.studyBatches.length}`);
    assert.ok(premadeCheck.studyBatches.length <= 2, `premade saveAttempt check must run <= 2 RPCs, got ${premadeCheck.studyBatches.length}`);
    assert.ok(premadeFlag.studyBatches.length <= 2, `premade saveAttempt flag must run <= 2 RPCs, got ${premadeFlag.studyBatches.length}`);
    assert.ok(premadeSubmit.studyBatches.length <= 3, `premade submitAttempt must run <= 3 RPCs, got ${premadeSubmit.studyBatches.length}`);

    assert.ok(snapshotAnswer.studyBatches.length <= 2, `snapshot saveAttempt answer must run <= 2 RPCs, got ${snapshotAnswer.studyBatches.length}`);
    assert.ok(snapshotCheck.studyBatches.length <= 2, `snapshot saveAttempt check must run <= 2 RPCs, got ${snapshotCheck.studyBatches.length}`);
    assert.ok(snapshotSubmit.studyBatches.length <= 3, `snapshot submitAttempt must run <= 3 RPCs, got ${snapshotSubmit.studyBatches.length}`);

    assert.ok(customAnswer.studyBatches.length <= 3, `custom saveAttempt answer must run <= 3 RPCs, got ${customAnswer.studyBatches.length}`);
    assert.ok(customCheck.studyBatches.length <= 3, `custom saveAttempt check must run <= 3 RPCs, got ${customCheck.studyBatches.length}`);
    assert.ok(customSubmit.studyBatches.length <= 4, `custom submitAttempt must run <= 4 RPCs, got ${customSubmit.studyBatches.length}`);

    // Zero duplicate finals_question_corrections or finals_custom_exams queries in every scenario
    for (const [label, run] of rows) {
      assert.ok(
        run.correctionsQueries <= 1,
        `${label}: expected <= 1 finals_question_corrections query, got ${run.correctionsQueries}`,
      );
      assert.ok(
        run.customExamQueries <= 1,
        `${label}: expected <= 1 finals_custom_exams query, got ${run.customExamQueries}`,
      );
    }

    // Functional equivalence assertions
    const premadeAnswerAck = assertAck(premadeAnswer.result, "premadeAnswer");
    assert.equal(premadeAnswerAck.qid, v1[0].id);
    assert.equal(premadeAnswerAck.answer, correctedAnswer);
    assert.equal(premadeAnswerAck.answered, 1);
    assert.equal(premadeAnswerAck.revision, 1);

    const premadeCheckAck = assertAck(premadeCheck.result, "premadeCheck");
    assert.equal(premadeCheckAck.qid, v1[0].id);
    assert.equal(premadeCheckAck.feedback?.id, v1[0].id);
    assert.equal(premadeCheckAck.feedback?.correct, true, "active correction applied during study-mode check");
    assert.equal(premadeCheckAck.feedback?.answer, correctedAnswer);

    const premadeFlagAck = assertAck(premadeFlag.result, "premadeFlag");
    assert.equal(premadeFlagAck.qid, v1[1].id);
    assert.equal(premadeFlagAck.answer, undefined, "flag-only ack omits answer");
    assert.ok(premadeFlagAck.flags.includes(v1[1].id), "flag toggle persisted");

    assert.notEqual(premadeSubmit.result.submittedAt, null, "premade submit sets submittedAt");
    assert.equal(premadeSubmit.result.score, 1, "premade submit grades using active correction");

    assertAck(snapshotAnswer.result, "snapshotAnswer");
    const snapshotCheckAck = assertAck(snapshotCheck.result, "snapshotCheck");
    assert.equal(snapshotCheckAck.feedback?.id, v1[1].id);
    assert.equal(snapshotCheckAck.feedback?.correct, true);
    assert.notEqual(snapshotSubmit.result.submittedAt, null);
    assert.equal(snapshotSubmit.result.score, 1);

    const customAnswerAck = assertAck(customAnswer.result, "customAnswer");
    assert.equal(customAnswerAck.answer, customQuestions[0].answer);
    const customCheckAck = assertAck(customCheck.result, "customCheck");
    assert.equal(customCheckAck.feedback?.id, customQuestions[0].id);
    assert.equal(customCheckAck.feedback?.correct, true);
    assert.notEqual(customSubmit.result.submittedAt, null);
    assert.equal(customSubmit.result.score, 1);

    // Stale revision does not overwrite answers and returns full Attempt snapshot
    const staleAttempt = assertFullAttempt(staleSave.result, "staleSave");
    assert.equal(staleAttempt.revision, 3);
    assert.equal(staleAttempt.answers[v1[1].id], undefined, "stale saveAttempt must not mutate state");
    assert.equal(staleAttempt.answers[v1[0].id], correctedAnswer);

    // Stale revision on submitAttempt still throws 409
    await assert.rejects(
      () => api.submitAttempt(scope, staleId, 1),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "This attempt was updated on another device. Reload it before submitting." &&
        (err as { status?: number }).status === 409,
    );

    // Expired saveAttempt finalizes attempt and returns full Attempt review view
    const expiredAttempt = assertFullAttempt(expiredSave.result, "expiredSave");
    assert.notEqual(expiredAttempt.submittedAt, null, "expired saveAttempt finalizes attempt");
    assert.equal(expiredAttempt.score, 1);
    assert.equal(expiredAttempt.answers[customQuestions[1].id], undefined, "expired saveAttempt does not apply new answer");

    // Grace-window finalSync saves written response via compact ack
    const graceFinalSyncAck = assertAck(graceFinalSync.result, "graceFinalSync");
    assert.deepEqual(graceFinalSyncAck.answer, fieldAnswer);
    assert.equal(graceFinalSyncAck.revision, 1);

    // Raced saveAttempt returns full Attempt with latest revision without applying stale write
    const racedAttempt = assertFullAttempt(racedSave.result, "racedSave");
    assert.equal(racedAttempt.revision, 1);
    assert.equal(racedAttempt.answers[customQuestions[0].id], undefined);

    // 7b. Regression test: active saveAttempt never returns questions and never re-grades previously checked items
    const noRegradeId = crypto.randomUUID();
    await seedAttempt({
      id: noRegradeId,
      user,
      version: "V1",
      mode: "study",
      questions: v1.slice(0, 3),
      answers: { [v1[0].id]: correctedAnswer },
      checked: [v1[0].id],
    });
    const reviewLog: string[] = [];
    (globalThis as { __reviewQuestionLog?: string[] }).__reviewQuestionLog = reviewLog;
    try {
      // Non-check save must not return questions or grade any item
      const nonCheckRes = await api.saveAttempt(scope, {
        id: noRegradeId,
        revision: 0,
        qid: v1[1].id,
        answer: v1[1].answer!,
      });
      assertAck(nonCheckRes, "regression non-check save");
      assert.deepEqual(reviewLog, [], "non-check saveAttempt must not grade previously checked items");

      // Single-question check must grade ONLY v1[1] and never re-grade v1[0]
      const singleCheckRes = await api.saveAttempt(scope, {
        id: noRegradeId,
        revision: nonCheckRes.revision,
        qid: v1[1].id,
        check: true,
      });
      const singleCheckAck = assertAck(singleCheckRes, "regression single check");
      assert.equal(singleCheckAck.feedback?.id, v1[1].id);
      assert.deepEqual(reviewLog, [v1[1].id], "single-question check must grade only the newly checked item");

      // Flag + cursor save must not grade any item
      reviewLog.length = 0;
      const flagCursorRes = await api.saveAttempt(scope, {
        id: noRegradeId,
        revision: singleCheckAck.revision,
        qid: v1[2].id,
        flagged: true,
        cursor: 2,
      });
      assertAck(flagCursorRes, "regression flag+cursor save");
      assert.deepEqual(reviewLog, [], "flag/cursor saveAttempt must not grade any items");

      // Defensive already-checked check: true returns full Attempt with feedback[qid]
      const alreadyCheckedRes = await api.saveAttempt(scope, {
        id: noRegradeId,
        revision: flagCursorRes.revision,
        qid: v1[0].id,
        check: true,
      });
      const alreadyCheckedAttempt = assertFullAttempt(alreadyCheckedRes, "already-checked check fallback");
      assert.ok(alreadyCheckedAttempt.feedback[v1[0].id], "already-checked fallback includes feedback[qid]");
    } finally {
      delete (globalThis as { __reviewQuestionLog?: string[] }).__reviewQuestionLog;
    }

    // 7c. Clearing a written answer returns SaveAttemptAck with answer: null and decremented answered count
    const clearWrittenId = crypto.randomUUID();
    await seedAttempt({
      id: clearWrittenId,
      user,
      version: null,
      mode: "exam",
      questions: [writtenQuestion],
      snapshot: true,
      answers: { [writtenQuestion.id]: fieldAnswer },
    });
    const clearedWritten = await api.saveAttempt(scope, {
      id: clearWrittenId,
      revision: 0,
      qid: writtenQuestion.id,
      answer: Object.fromEntries(writtenQuestion.fields!.map((f) => [f.id, ""])),
    });
    const clearedWrittenAck = assertAck(clearedWritten, "cleared written response");
    assert.equal(clearedWrittenAck.answer, null, "cleared written response acks with answer: null");
    assert.equal(clearedWrittenAck.answered, 0);

    // Missing attempt still throws 404 on both saveAttempt and submitAttempt
    await assert.rejects(
      () => api.saveAttempt(scope, { id: crypto.randomUUID(), revision: 0 }),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "This attempt could not be found." &&
        (err as { status?: number }).status === 404,
    );
    await assert.rejects(
      () => api.submitAttempt(scope, crypto.randomUUID(), 0),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "This attempt could not be found." &&
        (err as { status?: number }).status === 404,
    );

    // 8. Stale revision on submitAttempt 1s after deadline (within FINAL_SYNC_MS grace) throws 409
    const graceStaleSubmitId = crypto.randomUUID();
    await seedAttempt({
      id: graceStaleSubmitId,
      user,
      version: "V1",
      mode: "exam",
      questions: v1.slice(0, 2),
      revision: 2,
      deadline: Date.now() - 1_000,
    });
    await assert.rejects(
      () => api.submitAttempt(scope, graceStaleSubmitId, 1),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "This attempt was updated on another device. Reload it before submitting." &&
        (err as { status?: number }).status === 409,
      "submitAttempt with stale revision 1s after deadline throws HTTP 409",
    );

    // 9. Concurrent save bumping revision before finalize UPDATE causes submitAttempt to throw HTTP 409
    const conflictedFinalizeId = crypto.randomUUID();
    await seedAttempt({
      id: conflictedFinalizeId,
      user,
      version: "V1",
      mode: "exam",
      questions: v1.slice(0, 2),
      revision: 0,
      answers: { [v1[0].id]: correctedAnswer },
    });
    raceFinalizeBumpAttemptId = conflictedFinalizeId;
    await assert.rejects(
      () => api.submitAttempt(scope, conflictedFinalizeId, 0),
      (err: unknown) =>
        err instanceof Error &&
        err.message === "This attempt was updated on another device. Reload it before submitting." &&
        (err as { status?: number }).status === 409,
      "conflicted finalize due to concurrent revision bump throws HTTP 409 instead of returning submittedAt: null",
    );

    // 10. Two racing submitAttempt calls on the same revision both return a finalized attempt with non-null submittedAt
    const racingSubmitId = crypto.randomUUID();
    await seedAttempt({
      id: racingSubmitId,
      user,
      version: "V1",
      mode: "exam",
      questions: v1.slice(0, 2),
      revision: 0,
      answers: { [v1[0].id]: correctedAnswer },
    });
    raceFinalizeSubmitAttemptId = racingSubmitId;
    const racedSubmitResult = await api.submitAttempt(scope, racingSubmitId, 0);
    assert.notEqual(racedSubmitResult.submittedAt, null, "racing submitAttempt returns finalized attempt when another submit won");

    // 11. Expiry-triggered getAttempt retries once when finalize hits a 409 revision conflict
    const expiryRetryId = crypto.randomUUID();
    await seedAttempt({
      id: expiryRetryId,
      user,
      version: "V1",
      mode: "exam",
      questions: v1.slice(0, 2),
      revision: 0,
      answers: { [v1[0].id]: correctedAnswer },
      deadline: Date.now() - 5_000,
    });
    raceFinalizeBumpAttemptId = expiryRetryId;
    const expiryRetried = await api.getAttempt(scope, expiryRetryId);
    assert.notEqual(expiryRetried.submittedAt, null, "viewAttemptWithExpiry retries finalize once after HTTP 409 conflict");
    assert.equal(expiryRetried.score, 1, "retried expiry finalization grades saved answers");

    console.log("All exam write batching RPC count and functional equivalence checks passed.");
  }
} finally {
  globalThis.fetch = originalFetch;
  await pg.close();
  await rm(tempDir, { recursive: true, force: true });
}
