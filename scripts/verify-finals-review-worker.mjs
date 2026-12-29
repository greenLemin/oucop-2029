import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { createGuestStudyFixture } from "./fixture-guest-import.mjs";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true }))
  .filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const course = "pharmacy-practice-iii";
const api = "http://localhost/api/finals/" + course;
const data = JSON.parse(await readFile(new URL("../data/" + course + ".json", import.meta.url), "utf8"));
const [question] = data.exams.V1;
const syntheticReviewQuestions = [
  "due-only-0", "due-only-1", "due-only-2",
  "due-flag-only-question", "stale-review-question", "stale-review-miss",
].map((id) => ({ ...question, id }));
const fixture = await createGuestStudyFixture();
const fixtureOutbound = fixture.outboundService;
const worker = new Miniflare(convertV4MiniflareOptions({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule", path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: { ...fixture.bindings, FINALS_MAINTENANCE: "false" },
  async outboundService(request) {
    const response = await fixtureOutbound(request);
    const url = new URL(request.url);
    if (url.pathname === "/rest/v1/rpc/course_question_bank") {
      const bank = await response.json();
      return Response.json({ ...bank, drills: [...(bank.drills ?? []), ...syntheticReviewQuestions] });
    }
    return response;
  },
}));
const day = 86_400_000;
const now = Date.now();
const old = now - 10 * day;

async function call(user, query = "", payload, status = 200) {
  const response = await worker.dispatchFetch(api + query, {
    method: payload ? "POST" : "GET",
    headers: {
      Cookie: "oucop_access=" + user + "-token",
      ...(payload ? {
        "Content-Type": "application/json",
        Origin: "http://localhost",
        "Sec-Fetch-Site": "same-origin",
      } : {}),
    },
    body: payload && JSON.stringify(payload),
  });
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}

try {
  const database = {
    prepare: fixture.database.prepare,
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };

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
  assert.equal((await review(learner)).dueCount, 7, "dueCount reports the uncapped overdue total");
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
  const submit = (attempt, user = learner) => call(user, "", { action: "submit", id: attempt.id, revision: attempt.revision });
  // Pretend the 3-day interval elapsed long ago: due_at is in the past relative to now,
  // but still after last_submission_at so stale-state reconciliation leaves the row alone.
  const forceDue = (id) => database.prepare(
    "UPDATE finals_review_state SET due_at=?, last_submission_at=? WHERE user_id=? AND course=? AND question_id=?",
  ).bind(old - day, old - 2 * day, learner, course, id).run();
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
  const dueOnlyQueue = await review(learner);
  const scheduledItem = dueOnlyQueue.items.find((item) => item.id === scheduled);
  assert.ok(scheduledItem && !scheduledItem.missed && !scheduledItem.flagged && scheduledItem.dueAt <= Date.now(),
    "due-only spaced-repetition items appear in reviewQueue.items");
  const forcedScheduled = await rowFor(learner, scheduled);
  assert.equal(forcedScheduled.due_at, old - day);
  assert.ok(forcedScheduled.due_at > forcedScheduled.last_submission_at,
    "a legitimately due row has due_at after its last submission and is not stale");
  let secondDrill = await startDue(learner);
  assert.equal(secondDrill.questions[0].id, scheduled);
  assert.equal((await rowFor(learner, scheduled)).due_at, old - day,
    "startAttempt due selection does not rewrite a legitimately due row");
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

  const backlogUser = "review-backlog";
  const backlogQuestions = Array.from({ length: 8 }, (_, index) => ({ ...question, id: "backlog-due-" + index }));
  await database.batch(backlogQuestions.map((item, index) => seed({
    user: backlogUser, questions: [item], submittedAt: old + index * 1000, correct: false,
  }).statement));
  const backlogQueue = await review(backlogUser);
  assert.equal(backlogQueue.dueCount, 8, "dueCount is uncapped when 8 questions are overdue");
  const backlogDrill = await startDue(backlogUser);
  assert.equal(backlogDrill.questions.length, 5, "due drill remains capped at 5 questions");
  assert.deepEqual(backlogDrill.questions.map(({ id }) => id), backlogQuestions.slice(0, 5).map(({ id }) => id),
    "due drill selects the 5 earliest due questions");

  const dueOnlyUser = "review-due-only";
  const dueOnlyQuestions = Array.from({ length: 3 }, (_, index) => ({ ...question, id: "due-only-" + index }));
  await database.batch(dueOnlyQuestions.map((item, index) => seed({
    user: dueOnlyUser, questions: [item], submittedAt: old - 5 * day + index * 1000,
    correct: true, title: "Due review drill",
  }).statement));
  const dueOnlyResult = await review(dueOnlyUser);
  assert.equal(dueOnlyResult.dueCount, 3, "due-only user sees all 3 overdue items in dueCount");
  assert.equal(dueOnlyResult.items.length, 3, "due-only items are included in reviewQueue.items");
  assert.ok(dueOnlyResult.items.every((item) => !item.missed && !item.flagged && typeof item.dueAt === "number" && item.dueAt <= Date.now()),
    "all 3 items are due-only");
  const dueOnlyReview = await call(dueOnlyUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review",
  });
  assert.equal(dueOnlyReview.title, "Review drill");
  assert.deepEqual(dueOnlyReview.questions.map(({ id }) => id).sort(), dueOnlyQuestions.map(({ id }) => id).sort(),
    "general review all includes due-only items");
  await call(dueOnlyUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review", reviewFilter: "missed",
  }, 404);
  await call(dueOnlyUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review", reviewFilter: "flagged",
  }, 404);

  const flagDueUser = "review-flag-due";
  const flagDueQuestion = { ...question, id: "due-flag-only-question" };
  await seed({ user: flagDueUser, questions: [flagDueQuestion], submittedAt: old + 2 * day, flagged: [flagDueQuestion.id] }).statement.run();
  assert.equal((await review(flagDueUser)).dueCount, 1);
  const flagDueBefore = await rowFor(flagDueUser, flagDueQuestion.id);
  assert.equal(flagDueBefore.missed, 0);
  assert.equal(flagDueBefore.flagged, 1);
  assert.equal(flagDueBefore.due_from_flag, 1);
  let flagDueDrill = await startDue(flagDueUser);
  assert.deepEqual(flagDueDrill.questions.map(({ id }) => id), [flagDueQuestion.id]);
  flagDueDrill = await call(flagDueUser, "", {
    action: "save", id: flagDueDrill.id, revision: flagDueDrill.revision, qid: flagDueQuestion.id, answer: flagDueQuestion.answer,
  });
  flagDueDrill = await submit(flagDueDrill, flagDueUser);
  const flagDueAfter = await rowFor(flagDueUser, flagDueQuestion.id);
  assert.equal(flagDueAfter.missed, 0);
  assert.equal(flagDueAfter.flagged, 1);
  assert.equal(flagDueAfter.due_from_flag, 0);
  assert.equal(flagDueAfter.streak, 1);
  assert.equal(flagDueAfter.due_at, flagDueDrill.submittedAt + 3 * day, "correct flag-only due item advances +3d");
  const flagSameDay = await call(flagDueUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review",
  });
  assert.equal(flagSameDay.title, "Review drill");
  const sameDayDraft = await call(flagDueUser, "", {
    action: "save", id: flagSameDay.id, revision: flagSameDay.revision, qid: flagDueQuestion.id, answer: flagDueQuestion.answer,
  });
  await submit(sameDayDraft, flagDueUser);
  const flagSameDayAfter = await rowFor(flagDueUser, flagDueQuestion.id);
  assert.equal(flagSameDayAfter.due_at, flagDueDrill.submittedAt + 3 * day,
    "same-day repeat correct preserves the 3-day due schedule");
  assert.equal(flagSameDayAfter.streak, 1);

  const staleDueUser = "review-stale-due";
  const staleDueQuestion = { ...question, id: "stale-due-question" };
  const staleDueAttempt = seed({ user: staleDueUser, questions: [staleDueQuestion], submittedAt: old, correct: true, reviewSynced: 1 });
  await staleDueAttempt.statement.run();
  const staleFlagQuestion = { ...question, id: "stale-flag-question" };
  const staleFlagAttempt = seed({ user: staleDueUser, questions: [staleFlagQuestion], submittedAt: old, correct: true, reviewSynced: 1 });
  await staleFlagAttempt.statement.run();
  await database.batch([
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?)`)
      .bind(staleDueUser, course, staleDueQuestion.id, staleDueAttempt.id, old, old, staleDueAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 1, 1, ?, ?)`)
      .bind(staleDueUser, course, staleFlagQuestion.id, staleFlagAttempt.id, old, old, staleFlagAttempt.id),
  ]);
  const staleDueDrill = await startDue(staleDueUser);
  assert.equal(staleDueDrill.title, "Due review drill");
  assert.deepEqual(staleDueDrill.questions.map(({ id }) => id), [staleDueQuestion.id]);
  const staleDueRow = await rowFor(staleDueUser, staleDueQuestion.id);
  assert.equal(staleDueRow.due_at, old + 3 * day, "startAttempt due path reconciles stale row +3d");
  assert.equal(staleDueRow.streak, 1);
  const staleFlagRow = await rowFor(staleDueUser, staleFlagQuestion.id);
  assert.equal(staleFlagRow.due_at, null, "startAttempt due path clears stale flag-only due_at");
  assert.equal(staleFlagRow.due_from_flag, 0);
  assert.equal(staleFlagRow.streak, 1);

  const staleReviewUser = "review-stale-review";
  const staleReviewQuestion = { ...question, id: "stale-review-question" };
  const staleReviewAttempt = seed({ user: staleReviewUser, questions: [staleReviewQuestion], submittedAt: old, correct: true, reviewSynced: 1 });
  await staleReviewAttempt.statement.run();
  const activeMissQuestion = { ...question, id: "stale-review-miss" };
  const activeMissAttempt = seed({ user: staleReviewUser, questions: [activeMissQuestion], submittedAt: old, correct: false, reviewSynced: 1 });
  await activeMissAttempt.statement.run();
  await database.batch([
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?)`)
      .bind(staleReviewUser, course, staleReviewQuestion.id, staleReviewAttempt.id, old, old, staleReviewAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 1, 0, ?, 0, 0, ?, ?)`)
      .bind(staleReviewUser, course, activeMissQuestion.id, activeMissAttempt.id, old, old, activeMissAttempt.id),
  ]);
  const staleReviewDrill = await call(staleReviewUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review",
  });
  assert.equal(staleReviewDrill.title, "Review drill");
  assert.deepEqual(staleReviewDrill.questions.map(({ id }) => id).sort(),
    [activeMissQuestion.id, staleReviewQuestion.id].sort(),
    "startAttempt review path reconciles stale row and includes it as due-only");
  const staleMissOnlyDrill = await call(staleReviewUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "study", focus: "review", reviewFilter: "missed",
  });
  assert.deepEqual(staleMissOnlyDrill.questions.map(({ id }) => id), [activeMissQuestion.id],
    "missed filter excludes due-only reconciled rows");
  const staleReviewRow = await rowFor(staleReviewUser, staleReviewQuestion.id);
  assert.equal(staleReviewRow.due_at, old + 3 * day, "startAttempt review path reconciles stale row +3d");
  assert.equal(staleReviewRow.streak, 1);

  const staleQueueUser = "review-stale-queue";
  const staleQueueAt = now - day;
  const staleQueueQuestion = { ...question, id: "stale-queue-question" };
  const staleQueueAttempt = seed({ user: staleQueueUser, questions: [staleQueueQuestion], submittedAt: staleQueueAt, correct: true, reviewSynced: 1 });
  await staleQueueAttempt.statement.run();
  const staleQueueFlagQuestion = { ...question, id: "stale-queue-flag-question" };
  const staleQueueFlagAttempt = seed({ user: staleQueueUser, questions: [staleQueueFlagQuestion], submittedAt: staleQueueAt, correct: true, reviewSynced: 1 });
  await staleQueueFlagAttempt.statement.run();
  await database.batch([
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 0, 0, ?, ?)`)
      .bind(staleQueueUser, course, staleQueueQuestion.id, staleQueueAttempt.id, staleQueueAt, staleQueueAt, staleQueueAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 1, 1, ?, ?)`)
      .bind(staleQueueUser, course, staleQueueFlagQuestion.id, staleQueueFlagAttempt.id, staleQueueAt, staleQueueAt, staleQueueFlagAttempt.id),
  ]);
  const staleQueue = await review(staleQueueUser);
  assert.deepEqual(staleQueue.items, []);
  assert.equal(staleQueue.dueCount, 0);
  const staleQueueRow = await rowFor(staleQueueUser, staleQueueQuestion.id);
  assert.equal(staleQueueRow.due_at, staleQueueAt + 3 * day, "reviewQueue reconciles stale row +3d");
  assert.equal(staleQueueRow.streak, 1);
  const staleQueueFlagRow = await rowFor(staleQueueUser, staleQueueFlagQuestion.id);
  assert.equal(staleQueueFlagRow.due_at, null, "reviewQueue clears stale flag-only due_at");
  assert.equal(staleQueueFlagRow.due_from_flag, 0);
  assert.equal(staleQueueFlagRow.streak, 1);

  // Live exam submissions can re-flag an explicitly unflagged question while older backfills stay blocked.
  const reflagUser = "review-live-reflag";
  const reflagQuestion = data.exams.V1[0];
  const preservedDueQuestion = data.exams.V1[1];
  const initialFlaggedAttempt = seed({
    user: reflagUser,
    questions: [reflagQuestion, preservedDueQuestion],
    submittedAt: old,
    flagged: [reflagQuestion.id, preservedDueQuestion.id],
    correct: true,
  });
  await initialFlaggedAttempt.statement.run();
  assert.equal((await review(reflagUser)).dueCount, 2);

  // Explicitly unflag reflagQuestion (clears flag-only due_at) and preservedDueQuestion (with an existing future schedule).
  const reflagFutureDueAt = Date.now() + 5 * day;
  await database.prepare(
    "UPDATE finals_review_state SET due_at=?, due_from_flag=0, streak=1 WHERE user_id=? AND course=? AND question_id=?",
  ).bind(reflagFutureDueAt, reflagUser, course, preservedDueQuestion.id).run();
  await setFlag(reflagUser, initialFlaggedAttempt.id, reflagQuestion.id, false);
  await setFlag(reflagUser, initialFlaggedAttempt.id, preservedDueQuestion.id, false);
  const unflaggedRow = await rowFor(reflagUser, reflagQuestion.id);
  assert.equal(unflaggedRow.flagged, 0);
  assert.equal(unflaggedRow.explicit_flag, 1);
  assert.equal(unflaggedRow.due_at, null);
  assert.equal((await review(reflagUser)).dueCount, 0);

  // A newer live exam that leaves reflagQuestion unflagged keeps explicit_flag=1 so older backfills stay blocked.
  let unflaggedLiveExam = await call(reflagUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "exam", version: "V1",
  });
  unflaggedLiveExam = await call(reflagUser, "", {
    action: "save", id: unflaggedLiveExam.id, revision: unflaggedLiveExam.revision,
    qid: reflagQuestion.id, answer: reflagQuestion.answer,
  });
  unflaggedLiveExam = await call(reflagUser, "", {
    action: "save", id: unflaggedLiveExam.id, revision: unflaggedLiveExam.revision,
    qid: preservedDueQuestion.id, answer: preservedDueQuestion.answer,
  });
  unflaggedLiveExam = await submit(unflaggedLiveExam, reflagUser);
  assert.ok(!unflaggedLiveExam.flags.includes(reflagQuestion.id));
  assert.equal((await rowFor(reflagUser, reflagQuestion.id)).flagged, 0);
  assert.equal((await rowFor(reflagUser, reflagQuestion.id)).explicit_flag, 1,
    "unflagged live submission preserves explicit_flag=1");

  // Re-flag both questions in a later live exam submission.
  let reflagExam = await call(reflagUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "exam", version: "V1",
  });
  reflagExam = await call(reflagUser, "", {
    action: "save", id: reflagExam.id, revision: reflagExam.revision,
    qid: reflagQuestion.id, answer: reflagQuestion.answer, flagged: true,
  });
  reflagExam = await call(reflagUser, "", {
    action: "save", id: reflagExam.id, revision: reflagExam.revision,
    qid: preservedDueQuestion.id, answer: preservedDueQuestion.answer, flagged: true,
  });
  reflagExam = await submit(reflagExam, reflagUser);
  assert.ok(reflagExam.flags.includes(reflagQuestion.id), "submitted live exam keeps re-flagged question");
  assert.ok(reflagExam.flags.includes(preservedDueQuestion.id), "submitted live exam keeps re-flagged scheduled question");
  const fetchedReflagExam = await call(reflagUser, "?view=attempt&id=" + reflagExam.id);
  assert.ok(fetchedReflagExam.flags.includes(reflagQuestion.id), "reloaded submitted attempt keeps re-flagged question");

  const reflaggedRow = await rowFor(reflagUser, reflagQuestion.id);
  assert.equal(reflaggedRow.flagged, 1);
  assert.equal(reflaggedRow.explicit_flag, 0, "live re-flag resets explicit_flag to 0");
  assert.equal(reflaggedRow.due_at, reflagExam.submittedAt, "live re-flag schedules immediate review");
  assert.equal(reflaggedRow.due_from_flag, 1, "live re-flag marks due_from_flag=1 when due_at was null");

  const reflaggedScheduledRow = await rowFor(reflagUser, preservedDueQuestion.id);
  assert.equal(reflaggedScheduledRow.flagged, 1);
  assert.equal(reflaggedScheduledRow.explicit_flag, 0);
  assert.equal(reflaggedScheduledRow.due_at, reflagFutureDueAt, "live re-flag preserves existing non-null due_at");
  assert.equal(reflaggedScheduledRow.due_from_flag, 0, "live re-flag preserves due_from_flag=0 for existing schedule");

  const reflagQueue = await review(reflagUser);
  assert.ok(reflagQueue.items.some((item) => item.id === reflagQuestion.id && item.flagged),
    "re-flagged question appears in Review Queue");
  assert.ok(reflagQueue.items.some((item) => item.id === preservedDueQuestion.id && item.flagged),
    "re-flagged scheduled question appears in Review Queue");

  // A subsequent unflagged live exam preserves existing flagged=1 rows.
  let followUpExam = await call(reflagUser, "", {
    action: "start", id: crypto.randomUUID(), mode: "exam", version: "V1",
  });
  followUpExam = await call(reflagUser, "", {
    action: "save", id: followUpExam.id, revision: followUpExam.revision,
    qid: reflagQuestion.id, answer: reflagQuestion.answer,
  });
  followUpExam = await submit(followUpExam, reflagUser);
  assert.equal((await rowFor(reflagUser, reflagQuestion.id)).flagged, 1,
    "subsequent unflagged live submission preserves existing flagged=1");

  // Clearing the flag again removes it and restores explicit_flag=1 so older backfills remain blocked.
  await setFlag(reflagUser, followUpExam.id, reflagQuestion.id, false);
  const clearedAgainRow = await rowFor(reflagUser, reflagQuestion.id);
  assert.equal(clearedAgainRow.flagged, 0);
  assert.equal(clearedAgainRow.explicit_flag, 1);
  assert.equal(clearedAgainRow.due_at, null, "clearing re-flagged item removes flag-only due_at");
  assert.equal(clearedAgainRow.due_from_flag, 0);

  const olderBackfill = seed({
    user: reflagUser,
    questions: [reflagQuestion],
    submittedAt: old - day,
    flagged: [reflagQuestion.id],
    correct: true,
    reviewSynced: 0,
  });
  await olderBackfill.statement.run();
  await review(reflagUser);
  assert.equal((await rowFor(reflagUser, reflagQuestion.id)).flagged, 0,
    "older historical backfill stays blocked after re-flag and re-clear");
  assert.equal((await rowFor(reflagUser, reflagQuestion.id)).explicit_flag, 1);

  // Live due drill submissions can also re-flag an explicitly unflagged question.
  const drillReflagUser = "review-drill-reflag";
  const drillReflagQuestion = data.exams.V1[2];
  const initialMissed = seed({
    user: drillReflagUser,
    questions: [drillReflagQuestion],
    submittedAt: old,
    flagged: [drillReflagQuestion.id],
    correct: false,
  });
  await initialMissed.statement.run();
  await review(drillReflagUser);
  await setFlag(drillReflagUser, initialMissed.id, drillReflagQuestion.id, false);
  assert.equal((await rowFor(drillReflagUser, drillReflagQuestion.id)).flagged, 0);
  assert.equal((await rowFor(drillReflagUser, drillReflagQuestion.id)).explicit_flag, 1);
  let reflagDrill = await startDue(drillReflagUser);
  reflagDrill = await call(drillReflagUser, "", {
    action: "save", id: reflagDrill.id, revision: reflagDrill.revision,
    qid: drillReflagQuestion.id, answer: drillReflagQuestion.answer, flagged: true,
  });
  reflagDrill = await submit(reflagDrill, drillReflagUser);
  assert.ok(reflagDrill.flags.includes(drillReflagQuestion.id), "submitted live drill keeps re-flagged question");
  const drillReflagRow = await rowFor(drillReflagUser, drillReflagQuestion.id);
  assert.equal(drillReflagRow.flagged, 1);
  assert.equal(drillReflagRow.explicit_flag, 0);
  assert.equal(drillReflagRow.due_at, reflagDrill.submittedAt + 3 * day);
  assert.equal(drillReflagRow.due_from_flag, 0);
  assert.ok((await review(drillReflagUser)).items.some((item) => item.id === drillReflagQuestion.id && item.flagged),
    "re-flagged drill question appears in Review Queue");

  const flipUser = "review-grade-flips";
  const alternateAnswer = question.answer === "A" ? "B" : "A";
  const seedCorrection = (qid, newAnswer) => database.prepare(`
    INSERT INTO finals_question_corrections
      (id, course, subject, question_id, previous_revision, report_id, prior, revision, proofs, created_at)
    VALUES (?, ?, ?, ?, 'original', NULL, ?, ?, '[]', ?)
  `).bind(
    crypto.randomUUID(),
    course,
    flipUser,
    qid,
    JSON.stringify({ answer: question.answer, rationale: question.rationale, sources: question.sources }),
    JSON.stringify({ answer: newAnswer, rationale: "Corrected key", sources: question.sources }),
    now,
  );
  const seedAnsweredAttempt = (qid, chosenAnswer, submittedAt, flagged = []) => {
    const id = crypto.randomUUID();
    const item = { ...question, id: qid };
    const state = JSON.stringify({
      questionIds: [qid],
      answers: { [qid]: chosenAnswer },
      flags: flagged,
      checked: [],
      cursor: 0,
      snapshot: [item],
    });
    const statement = database.prepare(`
      INSERT INTO finals_attempts (id, user_id, course, title, mode, created_at, updated_at, submitted_at, score, state, review_synced)
      VALUES (?, ?, ?, 'Correction flip fixture', 'study', ?, ?, ?, ?, ?, 1)
    `).bind(id, flipUser, course, submittedAt - 1, submittedAt, submittedAt, Number(chosenAnswer === question.answer), state);
    return { id, statement };
  };

  // 1. Correct-to-missed flip with active streak and future due_at clamps due_at to now and resets streak to 0.
  const activeStreakQid = "flip-correct-to-missed-streak";
  const activeStreakAttempt = seedAnsweredAttempt(activeStreakQid, question.answer, old);
  // 2. Correct-to-missed flip on an already-overdue row preserves earlier due_at while resetting streak to 0.
  const overdueFlipQid = "flip-correct-to-missed-overdue";
  const overdueFlipAttempt = seedAnsweredAttempt(overdueFlipQid, question.answer, old - 2 * day);
  // 3. Missed-to-correct flip on a flagged question (streak=0) sets due_from_flag=1 so unflagging clears due_at.
  const flaggedFlipQid = "flip-missed-to-correct-flagged";
  const flaggedFlipAttempt = seedAnsweredAttempt(flaggedFlipQid, alternateAnswer, old, [flaggedFlipQid]);
  // 4. Missed-to-correct flip on a pre-existing row with streak>0 keeps due_at, streak, and due_from_flag unchanged.
  const keepStreakQid = "flip-missed-to-correct-streak";
  const keepStreakAttempt = seedAnsweredAttempt(keepStreakQid, alternateAnswer, old);

  const flipFutureDueAt = now + 7 * day;
  const overdueDueAt = old - day;
  const keepStreakDueAt = now + 3 * day;
  await database.batch([
    activeStreakAttempt.statement,
    overdueFlipAttempt.statement,
    flaggedFlipAttempt.statement,
    keepStreakAttempt.statement,
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 0, 2, ?, ?)`)
      .bind(flipUser, course, activeStreakQid, activeStreakAttempt.id, flipFutureDueAt, old, activeStreakAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 0, 0, ?, 0, 1, ?, ?)`)
      .bind(flipUser, course, overdueFlipQid, overdueFlipAttempt.id, overdueDueAt, old - 2 * day, overdueFlipAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 1, 1, ?, 0, 0, ?, ?)`)
      .bind(flipUser, course, flaggedFlipQid, flaggedFlipAttempt.id, old, old, flaggedFlipAttempt.id),
    database.prepare(`INSERT INTO finals_review_state
      (user_id, course, question_id, attempt_id, missed, flagged, due_at, due_from_flag, streak, last_submission_at, last_submission_id)
      VALUES (?, ?, ?, ?, 1, 1, ?, 0, 1, ?, ?)`)
      .bind(flipUser, course, keepStreakQid, keepStreakAttempt.id, keepStreakDueAt, old, keepStreakAttempt.id),
    seedCorrection(activeStreakQid, alternateAnswer),
    seedCorrection(overdueFlipQid, alternateAnswer),
    seedCorrection(flaggedFlipQid, alternateAnswer),
    seedCorrection(keepStreakQid, alternateAnswer),
  ]);

  const flipBefore = Date.now();
  const flipQueue = await review(flipUser);
  const flipAfter = Date.now();

  const activeStreakRow = await rowFor(flipUser, activeStreakQid);
  assert.equal(activeStreakRow.missed, 1);
  assert.equal(activeStreakRow.streak, 0, "correct-to-missed flip resets active streak to 0");
  assert.equal(activeStreakRow.due_from_flag, 0);
  assert.ok(activeStreakRow.due_at >= flipBefore && activeStreakRow.due_at <= flipAfter,
    "correct-to-missed flip clamps future due_at to now");
  assert.ok(flipQueue.items.some((item) => item.id === activeStreakQid && item.missed));

  const overdueFlipRow = await rowFor(flipUser, overdueFlipQid);
  assert.equal(overdueFlipRow.missed, 1);
  assert.equal(overdueFlipRow.streak, 0, "already-overdue correct-to-missed flip resets streak to 0");
  assert.equal(overdueFlipRow.due_from_flag, 0);
  assert.equal(overdueFlipRow.due_at, overdueDueAt, "already-overdue correct-to-missed flip preserves earlier due_at");

  const flaggedFlipRow = await rowFor(flipUser, flaggedFlipQid);
  assert.equal(flaggedFlipRow.missed, 0);
  assert.equal(flaggedFlipRow.flagged, 1);
  assert.equal(flaggedFlipRow.streak, 0);
  assert.equal(flaggedFlipRow.due_from_flag, 1, "missed-to-correct flip on flagged streak=0 row sets due_from_flag=1");
  assert.equal(flaggedFlipRow.due_at, old);

  const keepStreakRow = await rowFor(flipUser, keepStreakQid);
  assert.equal(keepStreakRow.missed, 0);
  assert.equal(keepStreakRow.flagged, 1);
  assert.equal(keepStreakRow.streak, 1, "missed-to-correct flip preserves streak > 0");
  assert.equal(keepStreakRow.due_from_flag, 0, "missed-to-correct flip preserves due_from_flag when streak > 0");
  assert.equal(keepStreakRow.due_at, keepStreakDueAt, "missed-to-correct flip preserves due_at when streak > 0");

  // Unflagging the missed-to-correct flagged question clears due_at and does not schedule a phantom +3d review.
  await setFlag(flipUser, flaggedFlipAttempt.id, flaggedFlipQid, false);
  const unflaggedAfterSet = await rowFor(flipUser, flaggedFlipQid);
  assert.equal(unflaggedAfterSet.flagged, 0);
  assert.equal(unflaggedAfterSet.due_at, null, "unflagging clears due_at after missed-to-correct flip");
  assert.equal(unflaggedAfterSet.due_from_flag, 0);
  const queueAfterUnflag = await review(flipUser);
  const unflaggedAfterReconcile = await rowFor(flipUser, flaggedFlipQid);
  assert.equal(unflaggedAfterReconcile.due_at, null, "reconcileStaleReviewState does not schedule a phantom +3d review");
  assert.equal(unflaggedAfterReconcile.streak, 0, "reconcileStaleReviewState does not increment streak after unflag");
  assert.ok(!queueAfterUnflag.items.some((item) => item.id === flaggedFlipQid));

  console.log("Persistent Review passed historical paging, scope isolation, flags, live re-flagging, due ordering, schedule transitions, stale reconciliation, correction grade flips and write recovery.");
} finally {
  await worker.dispose();
}
