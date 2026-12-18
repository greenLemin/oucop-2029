import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

let database;
const supabaseMock = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/auth/v1/user") {
    const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (!token) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: token,
      email: `${token}@sites.test`,
      email_confirmed_at: "2026-01-01T00:00:00Z",
      app_metadata: { oucop_admin: token === "owner" },
    }));
    return;
  }
  if (req.method === "POST" && url.pathname === "/rest/v1/rpc/study_batch") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { statements } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    try {
      const prepared = statements.map(({ query, args }) => {
        const bound = [];
        const sqlite = query
          .replace(/\(\s*\$1->>(\d+)\s*\)(?:::bigint|::jsonb)?/g, (_, idx) => {
            bound.push(args[Number(idx)]);
            return "?";
          })
          .replace(/jsonb_array_elements_text\(([^)]+)\)/g, "json_each($1)")
          .replace(/\bGREATEST\(/g, "MAX(")
          .replace(/\bLEAST\(/g, "MIN(");
        assert.ok(bound.length < 100, `D1 parameter limit exceeded (${bound.length} >= 100): ${sqlite.slice(0, 120)}`);
        return database.prepare(sqlite).bind(...bound);
      });
      const results = prepared.length ? await database.batch(prepared) : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(results));
    } catch (error) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: error instanceof Error ? error.message : String(error), code: "400" }));
    }
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => supabaseMock.listen(0, "127.0.0.1", resolve));
const supabaseUrl = `http://127.0.0.1:${supabaseMock.address().port}`;

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true }))
  .filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule", path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "finals-review-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    FINALS_MAINTENANCE: "false",
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SECRET_KEY: "test-secret",
  },
});
const course = "pharmacy-practice-iii";
const api = "http://localhost/api/finals/" + course;
const data = JSON.parse(await readFile(new URL("../data/" + course + ".json", import.meta.url), "utf8"));
const [question] = data.exams.V1;
const day = 86_400_000;
const old = Date.now() - 10 * day;

async function call(user, query = "", payload, status = 200) {
  const response = await worker.dispatchFetch(api + query, {
    method: payload ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Cookie: `oucop_access=${user}`,
    },
    body: payload && JSON.stringify(payload),
  });
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

try {
  database = await worker.getD1Database("DB");
  const migrations = new URL("../drizzle/", import.meta.url);
  const reviewMigration = (await readdir(migrations)).find((name) => /^0007_.*\.sql$/.test(name));
  const correctionMigration = (await readdir(migrations)).find((name) => /^0006_.*\.sql$/.test(name));
  assert.ok(reviewMigration, "review migration");
  assert.ok(correctionMigration, "grading corrections migration");
  for (const file of ["0004_finals_hub.sql", "0005_custom_exams.sql", correctionMigration, reviewMigration]) {
    const sql = await readFile(new URL(file, migrations), "utf8");
    await database.batch(sql.split("--> statement-breakpoint").map((part) => part.trim()).filter(Boolean)
      .map((part) => database.prepare(part)));
  }

  function seed({ user, questions, submittedAt, flagged = [], correct = true, reviewSynced = 0, title = "Legacy practice" }) {
    const id = crypto.randomUUID();
    const questionIds = questions.map((item) => item.id);
    const answers = Object.fromEntries(questions.filter(() => correct).map((item) => [item.id, item.answer]));
    const state = JSON.stringify({ questionIds, answers, flags: flagged, checked: [], cursor: 0, snapshot: questions });
    const statement = database.prepare(`
      INSERT INTO finals_attempts (id, user_id, course, title, mode, created_at, updated_at, submitted_at, score, state, review_synced)
      VALUES (?, ?, ?, ?, 'study', ?, ?, ?, ?, ?, ?)
    `).bind(id, user, course, title, submittedAt - 1, submittedAt, submittedAt, correct ? questions.length : 0, state, reviewSynced);
    return { id, statement };
  }

  const review = (user) => call(user, "?view=review");
  const startDue = (user, status = 200) => call(user, "", {
    action: "start", id: crypto.randomUUID(), mode: "exam", minutes: 20, focus: "due",
  }, status);
  const setFlag = (user, attemptId, qid, flagged, status = 200) =>
    call(user, "", { action: "review-flag", attemptId, qid, flagged }, status);
  const rowFor = (user, qid) => database.prepare(
    "SELECT * FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?",
  ).bind(user, course, qid).first();

  const archived = { ...question, id: "archived-miss" };
  const filler = { ...question, id: "newer-correct" };
  const legacyUser = "review-legacy";
  const earliest = seed({ user: legacyUser, questions: [archived], submittedAt: old, flagged: [archived.id], correct: false });
  const fillers = Array.from({ length: 205 }, (_, index) =>
    seed({ user: legacyUser, questions: [filler], submittedAt: old + index + 1 }));
  const staleArchived = seed({ user: legacyUser, questions: [archived], submittedAt: old - day, flagged: [archived.id] });
  await earliest.statement.run();
  await staleArchived.statement.run();
  for (let offset = 0; offset < fillers.length; offset += 25) {
    await database.batch(fillers.slice(offset, offset + 25).map((entry) => entry.statement));
  }

  let queue = await review(legacyUser);
  assert.equal(queue.importingHistory, true);
  await setFlag(legacyUser, earliest.id, archived.id, false);
  await setFlag("review-stranger", earliest.id, archived.id, true, 404);
  for (let page = 0; page < 30 && queue.importingHistory; page++) queue = await review(legacyUser);
  assert.equal(queue.importingHistory, false, "all historical pages are imported");
  assert.equal(queue.dueCount, 1);
  assert.ok(queue.items.some((item) => item.id === archived.id && item.missed && !item.flagged
    && item.attemptId === earliest.id), "an older miss survives newer history without replacing an explicit flag choice");
  const archivedFlag = { ...question, id: "archived-flag" };
  const newerCorrect = seed({ user: legacyUser, questions: [archivedFlag], submittedAt: old });
  const olderFlag = seed({ user: legacyUser, questions: [archivedFlag], submittedAt: old - day, flagged: [archivedFlag.id] });
  await database.batch([newerCorrect.statement, olderFlag.statement]);
  queue = await review(legacyUser);
  assert.ok(queue.items.some((item) => item.id === archivedFlag.id && item.flagged
    && !item.missed && item.attemptId === newerCorrect.id), "an older flag survives newer unflagged grading");
  assert.equal(queue.dueCount, 2);
  await setFlag(legacyUser, newerCorrect.id, archivedFlag.id, false);
  assert.equal((await rowFor(legacyUser, archivedFlag.id)).due_at, null, "clearing an initial flag-only schedule removes it");
  await setFlag(legacyUser, newerCorrect.id, archivedFlag.id, true);
  assert.ok((await rowFor(legacyUser, archivedFlag.id)).due_at <= Date.now(), "manual flags are due immediately");
  const nextRead = await review(legacyUser);
  const flaggedDue=(await rowFor(legacyUser,archivedFlag.id)).due_at;
  assert.deepEqual(nextRead.items,queue.items.map(item=>item.id===archivedFlag.id?{...item,dueAt:flaggedDue}:item));
  assert.deepEqual((await review(legacyUser)).items,nextRead.items,"a read must not reschedule an item");
  assert.equal((await review("review-stranger")).dueCount, 0);
  await setFlag(legacyUser, earliest.id, "not-a-question", true, 404);

  const learner = "review-due";
  const dueQuestions = Array.from({ length: 7 }, (_, index) => ({ ...question, id: "due-fixture-" + index }));
  const batch = Array.from({ length: 33 }, (_, index) => ({ ...question, id: "large-fixture-" + index }));
  const ordinaryUser = "review-ordinary";
  const correctFlagged = { ...question, id: "ordinary-correct-flagged" };
  const ordinaryMiss = { ...question, id: "ordinary-miss" };
  await database.batch([
    seed({ user: ordinaryUser, questions: [correctFlagged], submittedAt: Date.now(), flagged: [correctFlagged.id] }).statement,
    seed({ user: ordinaryUser, questions: [ordinaryMiss], submittedAt: Date.now(), correct: false }).statement,
  ]);
  assert.equal((await review(ordinaryUser)).dueCount, 2, "ordinary misses and correct flags are due immediately");

  const recentDue = seed({ user: learner, questions: [...batch, ...dueQuestions], submittedAt: old + 8 * day });
  await recentDue.statement.run();
  const misses = dueQuestions.map((item, index) => seed({
    user: learner, questions: [item], submittedAt: old + 9 * day - 20_000 - index * 100,
    correct: false, flagged: index === 6 ? [item.id] : [],
  }));
  await database.batch(misses.map((item) => item.statement));
  const futureQuestion = { ...question, id: "due-fixture-future" };
  await seed({
    user: learner, questions: [futureQuestion], submittedAt: Date.now(), correct: false, reviewSynced: 2, title: "Due review drill",
  }).statement.run();
  assert.equal((await review(learner)).dueCount, 5);
  assert.equal((await rowFor(learner, batch.at(-1).id)).missed, 0, "large question sets span D1 statements");
  assert.equal((await rowFor(learner, futureQuestion.id)).missed, 1);
  assert.ok((await rowFor(learner, futureQuestion.id)).due_at > Date.now(), "a miss from a due drill is scheduled for tomorrow");
  let drill = await startDue(learner);
  assert.equal(drill.mode, "study");
  assert.equal(drill.deadline, null);
  assert.deepEqual(drill.questions.map(({ id }) => id), dueQuestions.slice(2).reverse().map(({ id }) => id));
  assert.ok(drill.questions.every((item) => !("answer" in item) && !("rationale" in item)));

  const retryQuestion = drill.questions[0].id;
  const scheduled = drill.questions[1].id;
  const flagged = drill.questions[0].id;
  for (const item of drill.questions.slice(1)) {
    drill = await call(learner, "", { action: "save", id: drill.id, revision: drill.revision, qid: item.id, answer: question.answer });
  }
  const submit = (attempt) => call(learner, "", { action: "submit", id: attempt.id, revision: attempt.revision });
  const forceDue = (id) => database.prepare(
    "UPDATE finals_review_state SET due_at=? WHERE user_id=? AND course=? AND question_id=?",
  ).bind(old - day, learner, course, id).run();
  drill = await submit(drill);
  assert.equal((await rowFor(learner, retryQuestion)).due_at, drill.submittedAt + day);
  assert.equal((await rowFor(learner, retryQuestion)).streak, 0);
  assert.equal((await rowFor(learner, flagged)).flagged, 1);
  assert.equal((await rowFor(learner, scheduled)).due_at, drill.submittedAt + 3 * day);
  assert.equal((await rowFor(learner, scheduled)).streak, 1);
  await submit(drill);
  assert.equal((await rowFor(learner, scheduled)).streak, 1, "repeat submission is idempotent");
  await setFlag(learner, drill.id, flagged, false);
  assert.equal((await rowFor(learner, flagged)).flagged, 0);
  assert.equal((await rowFor(learner, flagged)).due_at, drill.submittedAt + day, "unflagging does not change the schedule");

  await forceDue(scheduled);
  let secondDrill = await startDue(learner);
  assert.equal(secondDrill.questions[0].id, scheduled);
  secondDrill = await call(learner, "", {
    action: "save", id: secondDrill.id, revision: secondDrill.revision, qid: scheduled, answer: question.answer,
  });
  secondDrill = await submit(secondDrill);
  assert.equal((await rowFor(learner, scheduled)).due_at, secondDrill.submittedAt + 7 * day);
  assert.equal((await rowFor(learner, scheduled)).streak, 2);
  assert.equal((await review(learner)).dueCount, 0);
  await startDue(learner, 404);

  const recovery = { ...question, id: "recover-live-miss" };
  const pending = seed({ user: learner, questions: [recovery], submittedAt: old, correct: false, reviewSynced: 2 });
  await pending.statement.run();
  assert.ok((await review(learner)).items.some((item) => item.id === recovery.id));
  assert.equal((await database.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(pending.id).first()).review_synced, 1);

  const pendingFlagQuestion = { ...question, id: "pending-older-flag" };
  const newerAccountCorrect = seed({ user: learner, questions: [pendingFlagQuestion], submittedAt: old + 2 * day, reviewSynced: 2 });
  await newerAccountCorrect.statement.run();
  await review(learner);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).attempt_id, newerAccountCorrect.id);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).flagged, 0);

  const olderPendingFlag = seed({
    user: learner, questions: [pendingFlagQuestion], submittedAt: old + day, flagged: [pendingFlagQuestion.id], reviewSynced: 2,
  });
  await olderPendingFlag.statement.run();
  const pendingQueue = await review(learner);
  assert.ok(pendingQueue.items.some((item) => item.id === pendingFlagQuestion.id && item.flagged
    && !item.missed && item.attemptId === newerAccountCorrect.id), "an older pending-sync flag survives newer unflagged grading");
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).flagged, 1);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).attempt_id, newerAccountCorrect.id);
  assert.equal((await database.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderPendingFlag.id).first()).review_synced, 1);
  assert.deepEqual((await review(learner)).items, pendingQueue.items, "repeated sync after pending flag backfill is idempotent");

  await setFlag(learner, newerAccountCorrect.id, pendingFlagQuestion.id, false);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).flagged, 0);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).explicit_flag, 1);
  const evenOlderPendingFlag = seed({
    user: learner, questions: [pendingFlagQuestion], submittedAt: old, flagged: [pendingFlagQuestion.id], reviewSynced: 2,
  });
  await evenOlderPendingFlag.statement.run();
  await review(learner);
  assert.equal((await rowFor(learner, pendingFlagQuestion.id)).flagged, 0, "explicit unflag blocks pending-sync flag backfill");
  assert.equal((await database.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(evenOlderPendingFlag.id).first()).review_synced, 1);

  // Unified non-due transitions, full 5-step [1, 3, 7, 14, 30]-day schedule, flag preservation, and idempotency.
  const unifiedUser = "review-unified";
  const secondQuestion = data.exams.V1[1];
  const startV1 = (user) => call(user, "", { action: "start", id: crypto.randomUUID(), version: "V1", mode: "study" });
  const answerCorrect = async (user, attempt, q, extra = {}) => call(user, "", {
    action: "save", id: attempt.id, revision: attempt.revision, qid: q.id, answer: q.answer, ...extra,
  });
  const submitFor = (user, attempt) => call(user, "", { action: "submit", id: attempt.id, revision: attempt.revision });

  // 1) Initial non-due V1 exam: miss question[0], answer question[1] correctly and flag it.
  let exam1 = await startV1(unifiedUser);
  exam1 = await answerCorrect(unifiedUser, exam1, secondQuestion, { flagged: true });
  exam1 = await submitFor(unifiedUser, exam1);
  assert.equal((await rowFor(unifiedUser, question.id)).missed, 1);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 0);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam1.submittedAt);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).missed, 0);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).flagged, 1);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).streak, 0);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).due_at, exam1.submittedAt);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).due_from_flag, 1);
  await setFlag(unifiedUser, exam1.id, secondQuestion.id, false);
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).due_at, null, "unflagging a flag-only row clears due_at");
  assert.equal((await rowFor(unifiedUser, secondQuestion.id)).due_from_flag, 0);

  // 2) Non-due correct re-answer of previously missed question -> streak 1, +3 days, due_from_flag 0.
  let exam2 = await startV1(unifiedUser);
  exam2 = await answerCorrect(unifiedUser, exam2, question);
  exam2 = await submitFor(unifiedUser, exam2);
  assert.equal((await rowFor(unifiedUser, question.id)).missed, 0);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 1);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam2.submittedAt + 3 * day);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);
  assert.ok(!(await review(unifiedUser)).items.some((item) => item.id === question.id), "non-due correct answer clears overdue miss");

  // Repeat submission is idempotent and does not double-increment streak.
  await submitFor(unifiedUser, exam2);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 1, "repeat non-due submission does not double-increment streak");
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam2.submittedAt + 3 * day);

  // Older missed submission does not overwrite newer correct grading state.
  await seed({ user: unifiedUser, questions: [question], submittedAt: exam1.submittedAt - day, correct: false }).statement.run();
  await review(unifiedUser);
  assert.equal((await rowFor(unifiedUser, question.id)).missed, 0, "older miss does not overwrite newer correct state");
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 1);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam2.submittedAt + 3 * day);

  // 3) Full 5-step [1, 3, 7, 14, 30]-day streak progression across non-due and due submissions.
  // streak 1 -> 2 (+7 days) via non-due exam
  let exam3 = await startV1(unifiedUser);
  exam3 = await answerCorrect(unifiedUser, exam3, question);
  exam3 = await submitFor(unifiedUser, exam3);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 2);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam3.submittedAt + 7 * day);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);

  // streak 2 -> 3 (+14 days) via non-due exam
  let exam4 = await startV1(unifiedUser);
  exam4 = await answerCorrect(unifiedUser, exam4, question);
  exam4 = await submitFor(unifiedUser, exam4);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 3);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam4.submittedAt + 14 * day);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);

  // streak 3 -> 4 (+30 days) via non-due exam
  let exam5 = await startV1(unifiedUser);
  exam5 = await answerCorrect(unifiedUser, exam5, question);
  exam5 = await submitFor(unifiedUser, exam5);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 4);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam5.submittedAt + 30 * day);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);

  // Cap at streak 4 (+30 days) on subsequent correct answer
  let exam6 = await startV1(unifiedUser);
  exam6 = await answerCorrect(unifiedUser, exam6, question);
  exam6 = await submitFor(unifiedUser, exam6);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 4, "streak caps at index 4 (30 days)");
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam6.submittedAt + 30 * day);

  // Flagging and unflagging a spaced-repetition scheduled row preserves due_at.
  await setFlag(unifiedUser, exam6.id, question.id, true);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam6.submittedAt + 30 * day);
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);
  await setFlag(unifiedUser, exam6.id, question.id, false);
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, exam6.submittedAt + 30 * day, "unflagging scheduled row preserves due_at");

  // Miss in Due review drill resets streak to 0 and schedules +1 day (interval index 0).
  await database.prepare("UPDATE finals_review_state SET due_at=? WHERE user_id=? AND course=? AND question_id=?")
    .bind(old - day, unifiedUser, course, question.id).run();
  let resetDrill = await startDue(unifiedUser);
  assert.ok(resetDrill.questions.some((item) => item.id === question.id));
  resetDrill = await submitFor(unifiedUser, resetDrill);
  assert.equal((await rowFor(unifiedUser, question.id)).missed, 1);
  assert.equal((await rowFor(unifiedUser, question.id)).streak, 0, "miss resets streak to 0");
  assert.equal((await rowFor(unifiedUser, question.id)).due_at, resetDrill.submittedAt + day, "due drill miss schedules +1 day");
  assert.equal((await rowFor(unifiedUser, question.id)).due_from_flag, 0);

  // 4) Guest import applies unified spaced-repetition transitions without exceeding D1 param limit.
  const guestUser = "review-guest";
  await seed({ user: guestUser, questions: [question], submittedAt: old, correct: false }).statement.run();
  assert.equal((await review(guestUser)).dueCount, 1);
  const guestSubmittedAt = Date.now();
  const guestResponse = await worker.dispatchFetch("http://localhost/api/guest/import", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: `oucop_access=${guestUser}` },
    body: JSON.stringify({
      version: 1,
      records: [{
        id: crypto.randomUUID(),
        course,
        version: "V1",
        mode: "study",
        createdAt: guestSubmittedAt - 1000,
        updatedAt: guestSubmittedAt,
        deadline: null,
        submittedAt: guestSubmittedAt,
        answers: { [question.id]: question.answer },
        flags: [],
        checked: [],
        cursor: 0,
      }],
    }),
  });
  const guestBody = await guestResponse.json();
  assert.equal(guestResponse.status, 200, JSON.stringify(guestBody));
  assert.equal(guestBody.acknowledgedIds.length, 1);
  assert.equal((await rowFor(guestUser, question.id)).missed, 0);
  assert.equal((await rowFor(guestUser, question.id)).streak, 1);
  assert.equal((await rowFor(guestUser, question.id)).due_at, guestSubmittedAt + 3 * day);
  assert.equal((await rowFor(guestUser, question.id)).due_from_flag, 0);

  console.log("Persistent Review passed historical paging, scope isolation, flags, due ordering, unified 5-step schedule transitions, guest import, and write recovery.");
} finally {
  await worker.dispose();
  supabaseMock.close();
}
