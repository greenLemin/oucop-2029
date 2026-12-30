import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { build } from "esbuild";
import {
  allQuestions,
  drillQuestions,
  findCourse,
  objectiveScores,
  publicQuestion,
  reviewQuestion,
  validateCourse,
} from "../lib/finals/catalog";
import { bankPracticeReference, practiceKeySource } from "../lib/finals/tutor-study";
import type { AttemptState, Choice, CourseData, Question } from "../lib/finals/types";

const course = findCourse("public-health-policy");
assert.ok(course);
const { data } = course;
validateCourse(data);

assert.equal(data.documents.length, 16);
assert.equal(data.documents.filter(({ kind }) => kind === "slide").length, 5);
assert.equal(data.documents.filter(({ kind }) => kind === "study-guide").length, 1);
assert.equal(data.documents.filter(({ kind }) => kind === "exam").length, 5);
assert.equal(data.documents.filter(({ kind }) => kind === "exam-key").length, 5);
assert.equal(data.documents.find(({ id }) => id === "public-health-final-notes")?.pages, 30);
assert.equal(data.pages.length, 360);
assert.ok(data.pages.every(({ documentId }) => !documentId.startsWith("practice-")));
assert.equal(data.objectives.length, 31);
assert.equal((data.drills ?? []).length, 40);
assert.equal(Object.keys(data.exams).length, 5);
assert.equal(allQuestions(data).length, 250);

const objectiveIds = new Set(data.objectives.map(({ id }) => id));
const documentIds = new Set(data.documents.map(({ id }) => id));
for (const [version, exam] of Object.entries(data.exams)) {
  assert.equal(exam.length, 50, version);
  assert.deepEqual(exam.map(({ number }) => number), Array.from({ length: 50 }, (_, index) => index + 1));
  assert.deepEqual(new Set(exam.flatMap(({ answer }) => answer ? [answer] : [])), new Set(["A", "B", "C", "D", "E"]));
  assert.deepEqual(new Set(exam.flatMap(({ objectiveIds: ids }) => ids)), objectiveIds, version + " objective coverage");

  const answers = Object.fromEntries(exam.map((question) => {
    assert.equal(question.options.length, 5, question.id + " choice count");
    assert.ok(question.answer, question.id + " answer");
    assert.ok(question.options.length >= "ABCDE".indexOf(question.answer) + 1, question.id + " answer range");
    return [question.id, question.answer];
  }));
  const state: AttemptState = {
    questionIds: exam.map(({ id }) => id),
    answers,
    flags: [],
    checked: [],
    cursor: 0,
  };
  const reviews = exam.map((question) => reviewQuestion(question, state));
  assert.ok(reviews.every(({ correct }) => correct), version + " perfect-key grading");
  assert.ok(objectiveScores(data.objectives, reviews).every(({ total, correct }) => total === correct),
    version + " objective grading");

  for (const question of exam) {
    const publicKeys = Object.keys(publicQuestion(question));
    assert.deepEqual(publicKeys, ["id", "number", "stem", "options"]);
    assert.ok(question.sources.some(({ documentId }) =>
      data.documents.find(({ id }) => id === documentId)?.kind === "slide"), question.id + " lecture source");
    assert.ok(question.sources.some(({ documentId }) => documentId === "practice-" + version.toLowerCase()),
      question.id + " booklet source");
    assert.ok(question.sources.some(({ documentId }) => documentId === "practice-" + version.toLowerCase() + "-key"),
      question.id + " key source");
    assert.ok(question.sources.every(({ documentId, page }) => {
      const document = data.documents.find(({ id }) => id === documentId);
      return document && (page === null || page >= 1 && page <= document.pages);
    }), question.id + " source pages");

    const reference = bankPracticeReference(question.id);
    assert.deepEqual(reference, { version, question: String(question.number).padStart(2, "0") });
    assert.equal(practiceKeySource(data, question.id, question.sources)?.documentId,
      "practice-" + version.toLowerCase() + "-key");
  }
}

for (const objective of data.objectives) {
  assert.ok(objectiveIds.has(objective.id));
  assert.ok(objective.evidencePages?.length, objective.id + " evidence pages");
  assert.ok(objective.evidencePages.every(({ documentId, page }) => {
    const document = data.documents.find(({ id }) => id === documentId);
    return documentIds.has(documentId) && document && page >= 1 && page <= document.pages;
  }), objective.id + " evidence bounds");
  const questions = drillQuestions(data, objective.id, 10);
  assert.ok(questions.length, objective.id + " drill pool");
  assert.ok(questions.every(({ objectiveIds: ids }) => ids.includes(objective.id)), objective.id + " drill alignment");
}

assert.equal(drillQuestions(data, "mixed", 10).length, 10);
assert.equal(drillQuestions(data, "unknown", 10).length, 0);

async function verifyBackfillPublicHealthScores() {
  const root = process.cwd();
  const qid = "php-v1-q11";
  const repairedQuestion = data.exams.V1.find((question) => question.id === qid);
  assert.ok(repairedQuestion, "php-v1-q11 exists in V1");

  const pg = new PGlite();
  const originalFetch = globalThis.fetch;
  let tempDir: string | null = null;

  try {
    await pg.exec(`
      CREATE ROLE anon;
      CREATE ROLE authenticated;
      CREATE ROLE service_role;
    `);
    for (const migration of [
      "supabase/migrations/202612180002_study.sql",
      "supabase/migrations/202612180007_ai_admission_and_study_batch.sql",
      "supabase/migrations/202612180017_finals_custom_exams_summary_json.sql",
      "supabase/migrations/202612180021_scoped_study_batch_locks_and_rate_rpc.sql",
      "supabase/migrations/202612180025_finals_custom_exams_dedup_json.sql",
      "supabase/migrations/202612180035_admin_audit_and_corpus_revisions.sql",
    ]) {
      await pg.exec(await readFile(path.join(root, migration), "utf8"));
    }

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://fixture.supabase.co/rest/v1/rpc/study_batch")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          statements: { query: string; args: unknown[] }[];
          lock_keys?: string[];
        };
        const res = await pg.query<{ out: unknown }>(
          "select public.study_batch($1::jsonb, $2::text[]) as out",
          [JSON.stringify(body.statements), body.lock_keys ?? null],
        );
        return new Response(JSON.stringify(res.rows[0]?.out ?? []), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.startsWith("https://fixture.supabase.co/rest/v1/admin_content_audit_log") && (init?.method ?? "GET").toUpperCase() === "POST") {
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> | Record<string, unknown>[];
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        for (const row of rows) {
          await pg.query(
            `INSERT INTO public.admin_content_audit_log
              (actor_id, action, course_id, target_id, previous_revision, new_revision, status, metadata)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
            [
              row.actor_id,
              row.action,
              row.course_id ?? null,
              row.target_id ?? null,
              row.previous_revision ?? null,
              row.new_revision ?? null,
              row.status,
              JSON.stringify(row.metadata ?? {}),
            ],
          );
        }
        return new Response(null, { status: 201 });
      }
      return originalFetch(input, init);
    }) as typeof fetch;

    const bundled = await build({
      stdin: {
        contents: `
          export { backfillPublicHealthScores, getAttempt } from "./lib/finals/attempts";
          export { POST as adminPOST } from "./app/api/finals-admin/route";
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
          name: "php-backfill-fixture",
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
            builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({
              path: "account",
              namespace: "fixture",
            }));
            builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
              contents: `
                export async function getAccount() {
                  return { userId: "owner-user", email: "owner@test.local", admin: true };
                }
                export const getApiAccount = getAccount;
              `,
              loader: "js",
            }));
          },
        },
      ],
    });

    tempDir = await mkdtemp(path.join(tmpdir(), "verify-public-health-"));
    const bundlePath = path.join(tempDir, "bundle.mjs");
    await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");

    type BackfillResult = {
      updated: number;
      scanned: number;
      skipped: number;
      skippedIds: string[];
      next: string | null;
    };
    const api = (await import(bundlePath)) as {
      backfillPublicHealthScores: (cursor?: string) => Promise<BackfillResult>;
      getAttempt: (scope: { user: string; course: string; data: CourseData }, id: string) => Promise<unknown>;
      adminPOST: (request: Request) => Promise<Response>;
    };

    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const now = Date.now();
    const past = now - 86_400_000;
    const future = now + 7 * 86_400_000;

    async function insertAttempt(opts: {
      id: string;
      user: string;
      version?: string | null;
      customExamId?: string | null;
      answer: Choice;
      score: number;
      flags?: string[];
      snapshot?: Question[];
    }) {
      const state: AttemptState = {
        questionIds: [qid],
        answers: { [qid]: opts.answer },
        flags: opts.flags ?? [],
        checked: [],
        cursor: 0,
        requiredFields: { [qid]: [] },
        ...(opts.snapshot ? { snapshot: opts.snapshot } : {}),
      };
      await pg.query(
        `INSERT INTO study.finals_attempts
          (id, user_id, course, version, custom_exam_id, title, mode, created_at, updated_at, submitted_at, score, state, review_synced)
         VALUES ($1,$2,'public-health-policy',$3,$4,'Backfill test','exam',1,2,2,$5,$6,1)`,
        [opts.id, opts.user, opts.version ?? null, opts.customExamId ?? null, opts.score, JSON.stringify(state)],
      );
    }

    async function insertReview(opts: {
      user: string;
      attemptId: string;
      missed: number;
      flagged: number;
      dueAt: number | null;
      dueFromFlag: number;
      streak: number;
    }) {
      await pg.query(
        `INSERT INTO study.finals_review_state
          (user_id, course, question_id, attempt_id, flagged, explicit_flag, missed, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
         VALUES ($1,'public-health-policy',$2,$3,$4,0,$5,$6,$7,$8,2,$3)`,
        [opts.user, qid, opts.attemptId, opts.flagged, opts.missed, opts.dueAt, opts.dueFromFlag, opts.streak],
      );
    }

    // 1: unflagged missed -> correct (answered C)
    const idUnflaggedFlip = uuid(1);
    await insertAttempt({ id: idUnflaggedFlip, user: "user-a", version: "V1", answer: "C", score: 0 });
    await insertReview({ user: "user-a", attemptId: idUnflaggedFlip, missed: 1, flagged: 0, dueAt: past, dueFromFlag: 0, streak: 0 });

    // 2: flagged missed -> correct (answered C)
    const idFlaggedFlip = uuid(2);
    await insertAttempt({ id: idFlaggedFlip, user: "user-b", version: "V1", answer: "C", score: 0, flags: [qid] });
    await insertReview({ user: "user-b", attemptId: idFlaggedFlip, missed: 1, flagged: 1, dueAt: past, dueFromFlag: 0, streak: 0 });

    // 3: correct -> missed (answered B)
    const idNowMissed = uuid(3);
    await insertAttempt({ id: idNowMissed, user: "user-c", version: "V1", answer: "B", score: 1 });
    await insertReview({ user: "user-c", attemptId: idNowMissed, missed: 0, flagged: 0, dueAt: future, dueFromFlag: 0, streak: 2 });

    // 4: review state belongs to a newer attempt -> must NOT be modified
    const idOlderAttempt = uuid(4);
    const newerAttemptId = uuid(99);
    await insertAttempt({ id: idOlderAttempt, user: "user-d", version: "V1", answer: "B", score: 1 });
    await insertReview({ user: "user-d", attemptId: newerAttemptId, missed: 0, flagged: 0, dueAt: future, dueFromFlag: 0, streak: 1 });

    // 5: no review state row exists -> must succeed without inserting a row
    const idNoReview = uuid(5);
    await insertAttempt({ id: idNoReview, user: "user-e", version: "V1", answer: "C", score: 0 });

    // 6: missing non-snapshot custom exam -> must be skipped without aborting batch
    const idMissingCustom = uuid(6);
    await insertAttempt({ id: idMissingCustom, user: "user-missing", customExamId: "missing-custom-id", answer: "C", score: 0 });

    // 7: present non-snapshot custom exam -> must be updated and review state synced
    const idPresentCustom = uuid(7);
    const oldKeyQuestion: Question = { ...repairedQuestion, answer: "B" };
    await pg.query(
      `INSERT INTO study.finals_custom_exams (id, user_id, course, title, status, state, updated_at, revision)
       VALUES ($1,'user-present','public-health-policy','Present Custom','ready',$2,$3,1)`,
      ["present-custom-id", JSON.stringify({ questions: [oldKeyQuestion], settings: { mode: "exam" } }), now],
    );
    await insertAttempt({ id: idPresentCustom, user: "user-present", customExamId: "present-custom-id", answer: "C", score: 0 });
    await insertReview({ user: "user-present", attemptId: idPresentCustom, missed: 1, flagged: 0, dueAt: past, dueFromFlag: 0, streak: 0 });

    // 8: snapshot custom exam whose finals_custom_exams row is gone -> uses snapshot and updates
    const idSnapshotCustom = uuid(8);
    await insertAttempt({
      id: idSnapshotCustom,
      user: "user-snapshot",
      customExamId: "purged-custom-id",
      answer: "C",
      score: 0,
      snapshot: [oldKeyQuestion],
    });

    // 9..27: fill out 27 total rows so batch 1 has 25 rows and batch 2 has 2 rows
    for (let i = 9; i <= 27; i++) {
      await insertAttempt({ id: uuid(i), user: "user-batch", version: "V1", answer: "C", score: 0 });
    }

    const beforeBackfill = Date.now();
    const page1Res = await api.adminPOST(
      new Request("http://localhost/api/finals-admin?action=regrade-php-q11", {
        method: "POST",
        headers: { Origin: "http://localhost" },
      }),
    );
    const afterBackfill = Date.now();
    assert.equal(page1Res.status, 200);
    const page1 = (await page1Res.json()) as BackfillResult;
    assert.equal(page1.scanned, 25);
    assert.equal(page1.updated, 24);
    assert.equal(page1.skipped, 1);
    assert.deepEqual(page1.skippedIds, [idMissingCustom]);
    assert.equal(page1.next, uuid(25));

    // Verify admin audit log entry was persisted for regrade-php-q11
    const auditRows = (
      await pg.query<{
        actor_id: string;
        action: string;
        course_id: string | null;
        status: string;
        metadata: Record<string, unknown>;
      }>("SELECT actor_id, action, course_id, status, metadata FROM public.admin_content_audit_log")
    ).rows;
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0]?.actor_id, "owner-user");
    assert.equal(auditRows[0]?.action, "regrade-php-q11");
    assert.equal(auditRows[0]?.course_id, "public-health-policy");
    assert.equal(auditRows[0]?.status, "succeeded");
    assert.deepEqual(auditRows[0]?.metadata, { scanned: 25, updated: 24, skipped: 1, hasMore: true });

    // Verify finals_attempts scores in page 1
    const attemptScores = new Map(
      (await pg.query<{ id: string; score: string }>("SELECT id, score FROM study.finals_attempts"))
        .rows.map((row) => [row.id, Number(row.score)]),
    );
    assert.equal(attemptScores.get(idUnflaggedFlip), 1);
    assert.equal(attemptScores.get(idFlaggedFlip), 1);
    assert.equal(attemptScores.get(idNowMissed), 0);
    assert.equal(attemptScores.get(idOlderAttempt), 0);
    assert.equal(attemptScores.get(idNoReview), 1);
    assert.equal(attemptScores.get(idMissingCustom), 0, "skipped missing custom exam attempt remains untouched");
    assert.equal(attemptScores.get(idPresentCustom), 1);
    assert.equal(attemptScores.get(idSnapshotCustom), 1);
    assert.equal(attemptScores.get(uuid(25)), 1);
    assert.equal(attemptScores.get(uuid(26)), 0, "page 2 attempt not updated yet");

    // Verify finals_review_state synchronization
    type ReviewRow = {
      user_id: string;
      attempt_id: string;
      missed: string;
      due_at: string | null;
      due_from_flag: string;
      streak: string;
    };
    const reviews = new Map(
      (await pg.query<ReviewRow>(
        "SELECT user_id, attempt_id, missed, due_at, due_from_flag, streak FROM study.finals_review_state WHERE question_id=$1",
        [qid],
      )).rows.map((row) => [row.user_id, row]),
    );

    const revA = reviews.get("user-a");
    assert.ok(revA);
    assert.equal(Number(revA.missed), 0);
    assert.equal(revA.due_at, null, "unflagged missed->correct clears due_at");
    assert.equal(Number(revA.streak), 0);
    assert.equal(Number(revA.due_from_flag), 0);

    const revB = reviews.get("user-b");
    assert.ok(revB);
    assert.equal(Number(revB.missed), 0);
    assert.equal(Number(revB.due_at), past, "flagged missed->correct preserves due_at");
    assert.equal(Number(revB.streak), 0);
    assert.equal(Number(revB.due_from_flag), 1, "flagged missed->correct marks due_from_flag=1");

    const revC = reviews.get("user-c");
    assert.ok(revC);
    assert.equal(Number(revC.missed), 1);
    assert.ok(revC.due_at !== null && Number(revC.due_at) >= beforeBackfill && Number(revC.due_at) <= afterBackfill,
      "correct->missed schedules due_at immediately");
    assert.equal(Number(revC.streak), 0, "correct->missed resets streak to 0");
    assert.equal(Number(revC.due_from_flag), 0);

    const revD = reviews.get("user-d");
    assert.ok(revD);
    assert.equal(revD.attempt_id, newerAttemptId, "newer attempt review row untouched");
    assert.equal(Number(revD.missed), 0);
    assert.equal(Number(revD.due_at), future);
    assert.equal(Number(revD.streak), 1);

    assert.equal(reviews.get("user-e"), undefined, "missing review row is not created");

    const revPresent = reviews.get("user-present");
    assert.ok(revPresent);
    assert.equal(Number(revPresent.missed), 0);
    assert.equal(revPresent.due_at, null);
    assert.equal(Number(revPresent.due_from_flag), 0);

    // Page 2 via cursor
    const page2 = await api.backfillPublicHealthScores(page1.next ?? undefined);
    assert.equal(page2.scanned, 2);
    assert.equal(page2.updated, 2);
    assert.equal(page2.skipped, 0);
    assert.deepEqual(page2.skippedIds, []);
    assert.equal(page2.next, null);

    // Idempotency re-run on page 1
    const rerun = await api.backfillPublicHealthScores();
    assert.equal(rerun.scanned, 25);
    assert.equal(rerun.updated, 0);
    assert.equal(rerun.skipped, 1);
    assert.deepEqual(rerun.skippedIds, [idMissingCustom]);
    assert.equal(rerun.next, uuid(25));

    // Normal student load on missing custom exam must still throw 404 FinalsError
    await assert.rejects(
      () => api.getAttempt({ user: "user-missing", course: "public-health-policy", data }, idMissingCustom),
      (error: unknown) => Boolean(error && typeof error === "object" && "status" in error && (error as { status: number }).status === 404),
      "originalQuestions still throws 404 for normal student attempt loads",
    );
  } finally {
    globalThis.fetch = originalFetch;
    await pg.close();
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

await verifyBackfillPublicHealthScores();
console.log("Verified Public Health V1-V5 (250 five-choice items, 31 objectives, 16 documents, 40 drills) and php-v1-q11 backfill recovery & review-state sync.");
