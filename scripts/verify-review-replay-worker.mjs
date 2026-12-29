import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { createGuestStudyFixture } from "./fixture-guest-import.mjs";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const fixture = await createGuestStudyFixture();
const db = fixture.database;
const worker = new Miniflare(convertV4MiniflareOptions({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: fixture.bindings,
  outboundService: fixture.outboundService,
}));

const course = "pharmacokinetics";
const examVersion = "V6";
const day = 86_400_000;
const now = Date.now();
const data = JSON.parse(await readFile(new URL(`../data/${course}.json`, import.meta.url), "utf8"));
const mcQuestions = data.exams[examVersion].filter((q) => q.answer && !q.fields?.length);
const wrongChoice = (q) => (q.answer === "A" ? "B" : "A");

const guestAttemptId = async (userId, sourceId) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${userId}\0guest-attempt-v1\0${sourceId}`)));
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = [...digest.subarray(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

async function api(path, user, body, expectedStatus = 200) {
  const response = await worker.dispatchFetch(`http://localhost${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      Cookie: `oucop_access=${user}-token`,
      ...(body ? { "Content-Type": "application/json", Origin: "http://localhost", "Sec-Fetch-Site": "same-origin" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await response.json();
  assert.equal(response.status, expectedStatus, `${path}: ${JSON.stringify(json)}`);
  return json;
}

const reviewRow = (user, qid) =>
  db.prepare("SELECT * FROM finals_review_state WHERE user_id=? AND course=? AND question_id=?")
    .bind(user, course, qid)
    .first();

const syncAllReviewHistory = async (user) => {
  let queue = await api(`/api/finals/${course}?view=review`, user);
  for (let i = 0; i < 10 && queue.importingHistory; i++) {
    queue = await api(`/api/finals/${course}?view=review`, user);
  }
  assert.equal(queue.importingHistory, false, "all pending review history pages should finish syncing");
  return queue;
};

const premadeRecord = ({ id = crypto.randomUUID(), submittedAt, answers, flags = [] }) => ({
  id,
  course,
  version: examVersion,
  mode: "exam",
  createdAt: submittedAt - 1000,
  updatedAt: submittedAt,
  deadline: null,
  submittedAt,
  answers,
  flags,
  checked: [],
  cursor: 0,
});

const drillRecord = ({ id = crypto.randomUUID(), submittedAt, questionIds, answers, flags = [], title = "Quick drill", dueDrill }) => ({
  id,
  course,
  kind: "catalog",
  title,
  ...(dueDrill ? { dueDrill: true } : {}),
  mode: "study",
  createdAt: submittedAt - 1000,
  updatedAt: submittedAt,
  deadline: null,
  submittedAt,
  questionIds,
  answers,
  flags,
  checked: questionIds,
  cursor: 0,
});


const seedSubmittedAttempt = ({ id = crypto.randomUUID(), userId, submittedAt, questions, answers, flags = [], reviewSynced = 0, title = "Seeded attempt" }) => {
  const state = {
    questionIds: questions.map(({ id: qid }) => qid),
    answers,
    flags,
    checked: [],
    cursor: 0,
    snapshot: questions,
    requiredFields: Object.fromEntries(questions.map(({ id: qid, fields }) => [qid, fields?.map(({ id: field }) => field) ?? []])),
  };
  fixture.sqlite.prepare(`INSERT INTO finals_attempts
    (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
    VALUES (?,?,?,NULL,NULL,?,'study',?,?,NULL,?,0,0,?,?)`)
    .run(id, userId, course, title, submittedAt - 1000, submittedAt, submittedAt, JSON.stringify(state), reviewSynced);
  return id;
};

const seedReviewState = (userId, questionId, {
  attemptId, submittedAt, flagged = 0, explicitFlag = 0, missed = 0, dueAt = null, dueFromFlag = 0, streak = 0,
}) => {
  fixture.sqlite.prepare(`INSERT OR REPLACE INTO finals_review_state
    (user_id,course,question_id,attempt_id,flagged,explicit_flag,missed,due_at,due_from_flag,streak,last_submission_at,last_submission_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(userId, course, questionId, attemptId, flagged, explicitFlag, missed, dueAt, dueFromFlag, streak, submittedAt, attemptId);
};

try {
  // 1. Cross-category guest merge: Quick Drill miss (t1) + Premade Exam correct (t2),
  // imported in GuestMerge order (Premade Exam first, Quick Drill second).
  {
    const user = "cross-category-user";
    const q = mcQuestions[0];
    const t1 = now - 5 * day;
    const t2 = now - 4 * day;

    const premade = premadeRecord({ submittedAt: t2, answers: { [q.id]: q.answer } });
    const drill = drillRecord({ submittedAt: t1, questionIds: [q.id], answers: { [q.id]: wrongChoice(q) } });

    // Import Premade Exam first, then Quick Drill (matching GuestMerge category phase order).
    const pRes = await api("/api/guest/import", user, { version: 1, records: [premade] });
    assert.deepEqual(pRes.acknowledgedIds, [premade.id]);
    const dRes = await api("/api/guest/import-drill", user, { version: 1, records: [drill] });
    assert.deepEqual(dRes.acknowledgedIds, [drill.id]);

    // Review state should not be populated yet; both attempts are pending review_synced=2.
    assert.equal(await reviewRow(user, q.id), null, "guest imports defer review state replay");
    const premadeTarget = await guestAttemptId(user, premade.id);
    const drillTarget = await guestAttemptId(user, drill.id);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(premadeTarget).first()).review_synced, 2);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(drillTarget).first()).review_synced, 2);

    await syncAllReviewHistory(user);
    const state = await reviewRow(user, q.id);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 1, "Quick Drill miss followed by Premade Exam correct advances streak=1");
    assert.equal(state.due_at, t2 + 3 * day, "due_at is +3 days from the later correct Premade Exam");
    assert.equal(state.attempt_id, premadeTarget);
  }

  // 2. Cross-batch guest merge (>20 premade attempts imported newest-first across 2 batches).
  {
    const user = "cross-batch-user";
    const q = mcQuestions[1];
    const qFiller = mcQuestions[2];
    const oldestMissTime = now - 25 * day;
    const newestCorrectTime = now - 2 * day;

    // Build 22 premade attempts sorted descending by updatedAt (matching GuestMerge).
    const newestCorrect = premadeRecord({ submittedAt: newestCorrectTime, answers: { [q.id]: q.answer } });
    const fillers = Array.from({ length: 20 }, (_, i) =>
      premadeRecord({ submittedAt: now - (3 + i) * day, answers: { [qFiller.id]: qFiller.answer } }),
    );
    const oldestMiss = premadeRecord({ submittedAt: oldestMissTime, answers: { [q.id]: wrongChoice(q) } });
    const orderedNewestFirst = [newestCorrect, ...fillers, oldestMiss];

    // Send in 20-record batches like GuestMerge.tsx.
    const batch1 = orderedNewestFirst.slice(0, 20);
    const batch2 = orderedNewestFirst.slice(20);
    const r1 = await api("/api/guest/import", user, { version: 1, records: batch1 });
    assert.equal(r1.acknowledgedIds.length, 20);
    const r2 = await api("/api/guest/import", user, { version: 1, records: batch2 });
    assert.equal(r2.acknowledgedIds.length, 2);

    await syncAllReviewHistory(user);
    const state = await reviewRow(user, q.id);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 1, "cross-batch older miss + newer correct produces streak=1");
    assert.equal(state.due_at, newestCorrectTime + 3 * day, "cross-batch due_at is +3 days");
  }

  // 3. Legacy backfill ordering (review_synced=0 with older miss and newer correct).
  {
    const user = "legacy-backfill-user";
    const q = mcQuestions[3];
    const t1 = now - 6 * day;
    const t2 = now - 5 * day;
    const seedLegacy = async (submittedAt, correct) => {
      const id = crypto.randomUUID();
      const state = {
        questionIds: [q.id],
        answers: { [q.id]: correct ? q.answer : wrongChoice(q) },
        flags: [],
        checked: [],
        cursor: 0,
        snapshot: [q],
      };
      await db.prepare(`
        INSERT INTO finals_attempts (id, user_id, course, title, mode, created_at, updated_at, submitted_at, score, state, review_synced)
        VALUES (?, ?, ?, 'Legacy drill', 'study', ?, ?, ?, ?, ?, 0)
      `).bind(id, user, course, submittedAt - 1000, submittedAt, submittedAt, correct ? 1 : 0, JSON.stringify(state)).run();
      return id;
    };
    const newerId = await seedLegacy(t2, true);
    const olderId = await seedLegacy(t1, false);

    await syncAllReviewHistory(user);
    const state = await reviewRow(user, q.id);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 1, "legacy backfill processes older miss before newer correct");
    assert.equal(state.due_at, t2 + 3 * day, "legacy backfill due_at is +3 days");
    assert.equal(state.attempt_id, newerId);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderId).first()).review_synced, 1);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(newerId).first()).review_synced, 1);
  }

  // 4. Out-of-order historical merge against existing signed-in attempts + explicit flag preservation.
  {
    const user = "out-of-order-rebuild-user";
    const qRebuild = mcQuestions[4];
    const qExplicitUnflag = mcQuestions[5];
    const qExplicitFlag = mcQuestions[6];
    const qExplicitFlagClean = mcQuestions[7];
    const qUntouched = mcQuestions[8];
    const qLatestMiss = mcQuestions[9];
    const qDueDrillMiss = mcQuestions[10];
    const qExplicitFlagCleanReplay = mcQuestions[11];

    const t1 = now - 10 * day;
    const t2 = now - 4 * day;
    const t2Due = t2 + 1000;

    // Step A: Account already has newer signed-in synced attempts at t2.
    const newerAttempt = premadeRecord({
      submittedAt: t2,
      answers: {
        [qRebuild.id]: qRebuild.answer,
        [qExplicitUnflag.id]: qExplicitUnflag.answer,
        [qExplicitFlag.id]: qExplicitFlag.answer,
        [qExplicitFlagClean.id]: qExplicitFlagClean.answer,
        [qUntouched.id]: qUntouched.answer,
        [qLatestMiss.id]: wrongChoice(qLatestMiss),
        [qExplicitFlagCleanReplay.id]: qExplicitFlagCleanReplay.answer,
      },
    });
    const newerTarget = await guestAttemptId(user, newerAttempt.id);
    const newerDueDrill = drillRecord({
      submittedAt: t2Due,
      questionIds: [qDueDrillMiss.id],
      answers: { [qDueDrillMiss.id]: wrongChoice(qDueDrillMiss) },
      title: "Due review drill",
      dueDrill: true,
    });
    await api("/api/guest/import", user, { version: 1, records: [newerAttempt] });
    await api("/api/guest/import-drill", user, { version: 1, records: [newerDueDrill] });
    await syncAllReviewHistory(user);

    // Verify baseline synced state before older guest history arrives.
    assert.equal((await reviewRow(user, qRebuild.id)).streak, 0);
    assert.equal((await reviewRow(user, qRebuild.id)).due_at, null);
    assert.equal((await reviewRow(user, qLatestMiss.id)).due_at, t2, "baseline non-due-drill miss is immediately due");
    assert.equal((await reviewRow(user, qDueDrillMiss.id)).due_at, t2Due + day, "baseline Due Review drill miss has 24h cooldown");

    // Step B: User explicitly sets flags on qExplicitUnflag (false), qExplicitFlag (true),
    // qExplicitFlagClean (true), and qExplicitFlagCleanReplay (true).
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitUnflag.id, flagged: false });
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlag.id, flagged: true });
    const flagSetBefore = Date.now();
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlagClean.id, flagged: true });
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlagCleanReplay.id, flagged: true });
    const flagSetAfter = Date.now();
    const flagCleanDueAt = (await reviewRow(user, qExplicitFlagClean.id)).due_at;
    assert.ok(flagCleanDueAt >= flagSetBefore && flagCleanDueAt <= flagSetAfter,
      "setReviewFlag timestamps an explicitly flagged clean row at flag time");

    // Step C: Now student imports an older guest drill at t1 containing misses/flags for those questions.
    const olderGuestDrill = drillRecord({
      submittedAt: t1,
      questionIds: [
        qRebuild.id,
        qExplicitUnflag.id,
        qExplicitFlag.id,
        qExplicitFlagClean.id,
        qLatestMiss.id,
        qDueDrillMiss.id,
        qExplicitFlagCleanReplay.id,
      ],
      answers: {
        [qRebuild.id]: wrongChoice(qRebuild),
        [qExplicitUnflag.id]: wrongChoice(qExplicitUnflag),
        [qExplicitFlag.id]: wrongChoice(qExplicitFlag),
        [qExplicitFlagClean.id]: qExplicitFlagClean.answer,
        [qLatestMiss.id]: qLatestMiss.answer,
        [qDueDrillMiss.id]: qDueDrillMiss.answer,
        [qExplicitFlagCleanReplay.id]: qExplicitFlagCleanReplay.answer,
      },
      flags: [qExplicitUnflag.id, qExplicitFlagCleanReplay.id],
    });
    const olderTarget = await guestAttemptId(user, olderGuestDrill.id);
    await api("/api/guest/import-drill", user, { version: 1, records: [olderGuestDrill] });

    // Trigger chronological sync & targeted rebuild.
    await syncAllReviewHistory(user);

    // qRebuild: missed at t1, correct at t2 => missed=0, streak=1, due_at=t2+3d.
    const rebuiltState = await reviewRow(user, qRebuild.id);
    assert.equal(rebuiltState.missed, 0);
    assert.equal(rebuiltState.streak, 1, "targeted rebuild replays t1 miss before t2 correct");
    assert.equal(rebuiltState.due_at, t2 + 3 * day);
    assert.equal(rebuiltState.attempt_id, newerTarget);

    // qExplicitUnflag: missed at t1 (flagged in attempt), correct at t2, explicit_flag=1 flagged=0.
    const unflagState = await reviewRow(user, qExplicitUnflag.id);
    assert.equal(unflagState.explicit_flag, 1);
    assert.equal(unflagState.flagged, 0, "explicit unflag is preserved after chronological rebuild");
    assert.equal(unflagState.streak, 1);
    assert.equal(unflagState.due_at, t2 + 3 * day);

    // qExplicitFlag: missed at t1, correct at t2, explicit_flag=1 flagged=1.
    const flagState = await reviewRow(user, qExplicitFlag.id);
    assert.equal(flagState.explicit_flag, 1);
    assert.equal(flagState.flagged, 1, "explicit flag is preserved after chronological rebuild");
    assert.equal(flagState.streak, 1);
    assert.equal(flagState.due_at, t2 + 3 * day);

    // qExplicitFlagClean: correct at t1 (unflagged), correct at t2 (unflagged), explicit_flag=1 flagged=1.
    const flagCleanState = await reviewRow(user, qExplicitFlagClean.id);
    assert.equal(flagCleanState.explicit_flag, 1);
    assert.equal(flagCleanState.flagged, 1, "explicit flag is preserved when all attempts are unflagged correct");
    assert.equal(flagCleanState.streak, 0);
    assert.equal(flagCleanState.due_from_flag, 1);
    assert.equal(flagCleanState.due_at, flagCleanDueAt,
      "explicitly flagged clean row preserves setReviewFlag timestamp instead of last_submission_at");
    assert.notEqual(flagCleanState.due_at, t2, "rebuild does not force lastSubmissionAt as the flag schedule");

    // qLatestMiss: correct at t1, missed in non-due-drill exam at t2 => immediately due at t2 (no +24h cooldown).
    const latestMissState = await reviewRow(user, qLatestMiss.id);
    assert.equal(latestMissState.missed, 1);
    assert.equal(latestMissState.streak, 0);
    assert.equal(latestMissState.due_from_flag, 0);
    assert.equal(latestMissState.due_at, t2,
      "replayed latest-event non-due-drill miss is scheduled immediately at submittedAt");

    // qDueDrillMiss: correct at t1, missed in Due Review drill at t2Due => 24h cooldown at t2Due + day.
    const dueDrillMissState = await reviewRow(user, qDueDrillMiss.id);
    assert.equal(dueDrillMissState.missed, 1);
    assert.equal(dueDrillMissState.streak, 0);
    assert.equal(dueDrillMissState.due_from_flag, 0);
    assert.equal(dueDrillMissState.due_at, t2Due + day,
      "replayed Due Review drill miss preserves 24h cooldown");

    // qExplicitFlagCleanReplay: flagged clean at t1, unflagged clean at t2, explicit_flag=1 flagged=1.
    // Replay adopts t1 as due_at AND keeps due_from_flag=1, so t2 does not fabricate a streak and unflag clears due_at.
    const flagCleanReplayState = await reviewRow(user, qExplicitFlagCleanReplay.id);
    assert.equal(flagCleanReplayState.explicit_flag, 1);
    assert.equal(flagCleanReplayState.flagged, 1);
    assert.equal(flagCleanReplayState.missed, 0);
    assert.equal(flagCleanReplayState.streak, 0,
      "flagged clean replay under explicit_flag=1 does not fabricate streak on subsequent correct attempt");
    assert.equal(flagCleanReplayState.due_from_flag, 1,
      "flagged clean replay under explicit_flag=1 preserves due_from_flag=1");
    assert.equal(flagCleanReplayState.due_at, t1,
      "flagged clean replay adopts flagged attempt timestamp without advancing to +3d");

    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlagCleanReplay.id, flagged: false });
    const afterUnflagState = await reviewRow(user, qExplicitFlagCleanReplay.id);
    assert.equal(afterUnflagState.flagged, 0);
    assert.equal(afterUnflagState.explicit_flag, 1);
    assert.equal(afterUnflagState.due_from_flag, 0);
    assert.equal(afterUnflagState.due_at, null,
      "unflagging after flagged clean replay clears due_at because due_from_flag was preserved");
    assert.equal(afterUnflagState.streak, 0);

    // qUntouched: not in olderGuestDrill, remains intact.
    const untouchedState = await reviewRow(user, qUntouched.id);
    assert.equal(untouchedState.attempt_id, newerTarget);
    assert.equal(untouchedState.streak, 0);
    assert.equal(untouchedState.due_at, null);

    // Older guest drill is now marked review_synced=1.
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTarget).first()).review_synced, 1);
  }

  // 5. Normal live submission updates review state incrementally without needing syncReviewHistory.
  {
    const user = "live-submission-user";
    const attemptId = crypto.randomUUID();
    const started = await api(`/api/finals/${course}`, user, { action: "start", id: attemptId, mode: "study", version: examVersion });
    const q = mcQuestions[0];
    const saved = await api(`/api/finals/${course}`, user, {
      action: "save",
      id: attemptId,
      revision: started.revision,
      qid: q.id,
      answer: wrongChoice(q),
    });
    const submitted = await api(`/api/finals/${course}`, user, {
      action: "submit",
      id: attemptId,
      revision: saved.revision,
    });
    assert.ok(submitted.submittedAt);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(attemptId).first()).review_synced, 1);
    const liveRow = await reviewRow(user, q.id);
    assert.equal(liveRow.missed, 1);
    assert.equal(liveRow.attempt_id, attemptId);
  }


  // 6. Rebuild is atomic across all chunks and retries cleanly after a failure.
  {
    const user = "atomic-rebuild-user";
    const base = now - day;
    const baseQuestion = mcQuestions[0];
    const questions = Array.from({ length: 60 }, (_, index) => ({
      ...baseQuestion, id: `zz-atomic-q-${String(index).padStart(2, "0")}`, number: index + 1,
    }));
    const attempts = Array.from({ length: 12 }, (_, index) => {
      const submittedAt = base + index * 1000;
      const wrong = index === 3;
      return {
        id: crypto.randomUUID(),
        submittedAt,
        answers: Object.fromEntries(questions.map((q) => [q.id, wrong ? wrongChoice(q) : q.answer])),
      };
    });
    for (const attempt of attempts) {
      seedSubmittedAttempt({
        ...attempt, userId: user, questions,
        reviewSynced: attempt.id === attempts[3].id ? 2 : 1,
      });
    }
    const newest = attempts[11];
    const earliestCorrectAfterMiss = attempts[4];
    for (const q of questions) {
      seedReviewState(user, q.id, {
        attemptId: newest.id, submittedAt: newest.submittedAt,
      });
    }

    fixture.sqlite.exec(`
      CREATE TRIGGER fail_atomic_rebuild BEFORE UPDATE ON finals_review_state
      WHEN NEW.user_id='${user}' AND NEW.question_id='${questions[59].id}'
      BEGIN SELECT RAISE(ABORT, 'forced atomic rebuild failure'); END;
    `);
    await api(`/api/finals/${course}?view=review`, user, undefined, 503);
    const afterFailure = await reviewRow(user, questions[0].id);
    assert.equal(afterFailure.last_submission_at, newest.submittedAt, "failed rebuild rolls back earlier chunks");
    assert.equal(afterFailure.attempt_id, newest.id, "failed rebuild keeps the prior attempt id");
    assert.equal(afterFailure.due_at, null, "failed rebuild does not leak reset or partial replay");
    assert.equal(afterFailure.streak, 0);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(attempts[3].id).first()).review_synced, 2,
      "failed rebuild leaves pending attempts unsynced for retry");
    fixture.sqlite.exec("DROP TRIGGER fail_atomic_rebuild;");

    await syncAllReviewHistory(user);
    for (const q of questions) {
      const state = await reviewRow(user, q.id);
      assert.equal(state.missed, 0, "retry replays the newer correct attempts after the older miss");
      assert.equal(state.streak, 1, "retry rebuilds full chronological history after >8 matching attempts");
      assert.equal(state.due_at, earliestCorrectAfterMiss.submittedAt + 3 * day);
      assert.equal(state.attempt_id, newest.id);
      assert.equal(state.last_submission_at, newest.submittedAt);
    }
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(attempts[3].id).first()).review_synced, 1,
      "retry marks the pending attempt synced after a successful rebuild");
  }

  // 7. Concurrent live submission during the rebuild scan/write is preserved and replayed.
  {
    const user = "concurrent-rebuild-user";
    const q = mcQuestions[0];
    const t1 = now - 6 * day;
    const t2 = now - 3 * day;
    const t3 = now - day;
    const newer = premadeRecord({ submittedAt: t2, answers: { [q.id]: q.answer } });
    await api("/api/guest/import", user, { version: 1, records: [newer] });
    await syncAllReviewHistory(user);
    const newerTarget = await guestAttemptId(user, newer.id);
    assert.equal((await reviewRow(user, q.id)).attempt_id, newerTarget);

    const olderDrill = drillRecord({
      submittedAt: t1, questionIds: [q.id], answers: { [q.id]: wrongChoice(q) }, flags: [q.id],
    });
    await api("/api/guest/import-drill", user, { version: 1, records: [olderDrill] });
    const olderTarget = await guestAttemptId(user, olderDrill.id);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTarget).first()).review_synced, 2);

    const liveId = crypto.randomUUID();
    let injected = false;
    fixture.setBeforeStudyBatch((statements) => {
      if (injected || !statements.some(({ query }) => query.includes("expected_explicit_flag"))) return;
      injected = true;
      const liveState = {
        questionIds: [q.id], answers: { [q.id]: wrongChoice(q) }, flags: [], checked: [], cursor: 0,
        snapshot: [q], requiredFields: { [q.id]: [] },
      };
      fixture.sqlite.exec("BEGIN IMMEDIATE");
      try {
        fixture.sqlite.prepare(`INSERT INTO finals_attempts
          (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
          VALUES (?,?,?,NULL,NULL,'Live practice','exam',?,?,NULL,?,0,0,?,1)`)
          .run(liveId, user, course, t3 - 1000, t3, t3, JSON.stringify(liveState));
        fixture.sqlite.prepare(`INSERT INTO finals_review_state
          (user_id,course,question_id,attempt_id,flagged,explicit_flag,missed,due_at,due_from_flag,streak,last_submission_at,last_submission_id)
          VALUES (?,?,?,?,0,0,1,?,0,0,?,?)
          ON CONFLICT(user_id,course,question_id) DO UPDATE SET
            attempt_id=excluded.attempt_id,flagged=0,missed=1,due_at=excluded.due_at,due_from_flag=0,streak=0,
            last_submission_at=excluded.last_submission_at,last_submission_id=excluded.last_submission_id`)
          .run(user, course, q.id, liveId, t3, t3, liveId);
        fixture.sqlite.exec("COMMIT");
      } catch (error) {
        fixture.sqlite.exec("ROLLBACK");
        throw error;
      }
    });
    try {
      await syncAllReviewHistory(user);
    } finally {
      fixture.setBeforeStudyBatch(null);
    }
    assert.equal(injected, true, "concurrency hook must intercept the rebuild batch");
    const state = await reviewRow(user, q.id);
    assert.equal(state.attempt_id, liveId, "rebuild retry includes the concurrent live submission");
    assert.equal(state.last_submission_at, t3);
    assert.equal(state.last_submission_id, liveId);
    assert.equal(state.missed, 1);
    assert.equal(state.streak, 0);
    assert.equal(state.due_at, t3);
    assert.equal(state.flagged, 1, "rebuild replay keeps the older historical flag alongside the live submission");
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(liveId).first()).review_synced, 1,
      "concurrent live attempt remains synced");
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderTarget).first()).review_synced, 1);
  }

  // 8. A retry with last_submission_at equal to the earliest pending attempt still rebuilds.
  {
    const user = "equal-retry-user";
    const q = mcQuestions[0];
    const t1 = now - 5 * day;
    const t2 = now - 2 * day;
    const pendingId = seedSubmittedAttempt({
      userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: wrongChoice(q) }, reviewSynced: 2,
    });
    const newerId = seedSubmittedAttempt({
      userId: user, submittedAt: t2, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 1,
    });
    // Simulate a partial historical replay that stopped exactly at the earliest pending attempt.
    seedReviewState(user, q.id, {
      attemptId: pendingId, submittedAt: t1, missed: 1, dueAt: t1 + day,
    });
    await syncAllReviewHistory(user);
    const state = await reviewRow(user, q.id);
    assert.equal(state.attempt_id, newerId, "equal last_submission_at still triggers chronological rebuild");
    assert.equal(state.last_submission_at, t2);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 1);
    assert.equal(state.due_at, t2 + 3 * day);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(pendingId).first()).review_synced, 1);
  }

  // 9. A guard miss across all rows/chunks rolls back the whole rebuild; retry exhaustion leaves no partial updates.
  {
    const user = "guard-rollback-user";
    const base = now - 4 * day;
    const baseQuestion = mcQuestions[0];
    const questions = Array.from({ length: 60 }, (_, index) => ({
      ...baseQuestion, id: `zz-guard-q-${String(index).padStart(2, "0")}`, number: index + 1,
    }));
    const attempts = Array.from({ length: 12 }, (_, index) => {
      const submittedAt = base + index * 1000;
      const wrong = index === 3;
      return {
        id: crypto.randomUUID(),
        submittedAt,
        answers: Object.fromEntries(questions.map((q) => [q.id, wrong ? wrongChoice(q) : q.answer])),
      };
    });
    for (const attempt of attempts) {
      seedSubmittedAttempt({
        ...attempt, userId: user, questions,
        reviewSynced: attempt.id === attempts[3].id ? 2 : 1,
      });
    }
    const newest = attempts[11];
    for (const q of questions) {
      seedReviewState(user, q.id, { attemptId: newest.id, submittedAt: newest.submittedAt });
    }
    const mutatedQuestion = questions[30];
    let rebuildAttempts = 0;
    fixture.setBeforeStudyBatch((statements) => {
      if (!statements.some(({ query }) => query.includes("snapshot_guard"))) return;
      rebuildAttempts++;
      fixture.sqlite.prepare(`UPDATE finals_review_state SET streak=streak+1 WHERE user_id=? AND course=? AND question_id=?`)
        .run(user, course, mutatedQuestion.id);
    });
    try {
      const queue = await api(`/api/finals/${course}?view=review`, user);
      assert.equal(queue.importingHistory, true, "exhausted guarded rebuild keeps pending history for retry");
    } finally {
      fixture.setBeforeStudyBatch(null);
    }
    assert.equal(rebuildAttempts, 4, "guard misses retry the full rebuild up to the retry limit");
    for (const q of questions) {
      const row = await reviewRow(user, q.id);
      assert.equal(row.attempt_id, newest.id, "guard miss must not partially rebuild earlier rows");
      assert.equal(row.missed, 0);
      assert.equal(row.due_at, null, "guard miss leaves baseline schedule intact on every row");
      assert.equal(row.last_submission_at, newest.submittedAt);
      assert.equal(row.last_submission_id, newest.id);
      if (q.id !== mutatedQuestion.id) assert.equal(row.streak, 0, "untouched rows keep baseline streak");
    }
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(attempts[3].id).first()).review_synced, 2,
      "guard-missed rebuild leaves attempts pending for retry");
    await syncAllReviewHistory(user);
    for (const q of questions) {
      const row = await reviewRow(user, q.id);
      assert.equal(row.missed, 0);
      assert.equal(row.streak, 1);
      assert.equal(row.due_at, attempts[4].submittedAt + 3 * day);
      assert.equal(row.attempt_id, newest.id);
    }
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(attempts[3].id).first()).review_synced, 1);
  }

  // 10. Concurrent explicit flag change forces a retry that preserves the new flag and its timestamp.
  {
    const user = "concurrent-flag-rebuild-user";
    const q = mcQuestions[10];
    const t1 = now - 6 * day;
    const t2 = now - 3 * day;
    const newerId = seedSubmittedAttempt({
      userId: user, submittedAt: t2, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 1,
    });
    const olderId = seedSubmittedAttempt({
      userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 2,
    });
    seedReviewState(user, q.id, { attemptId: newerId, submittedAt: t2 });
    const flagTime = now - day;
    let flagInjected = false;
    let rebuildBatches = 0;
    fixture.setBeforeStudyBatch((statements) => {
      if (!statements.some(({ query }) => query.includes("snapshot_guard"))) return;
      rebuildBatches++;
      if (flagInjected) return;
      flagInjected = true;
      fixture.sqlite.prepare(`UPDATE finals_review_state
        SET flagged=1, explicit_flag=1, due_at=?, due_from_flag=1
        WHERE user_id=? AND course=? AND question_id=?`).run(flagTime, user, course, q.id);
    });
    try {
      await syncAllReviewHistory(user);
    } finally {
      fixture.setBeforeStudyBatch(null);
    }
    assert.equal(flagInjected, true);
    assert.ok(rebuildBatches >= 2, "concurrent flag change forces a fresh rebuild retry");
    const state = await reviewRow(user, q.id);
    assert.equal(state.flagged, 1);
    assert.equal(state.explicit_flag, 1);
    assert.equal(state.due_at, flagTime, "concurrent explicit flag timestamp survives rebuild");
    assert.equal(state.due_from_flag, 1);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 0);
    assert.equal(state.attempt_id, newerId);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderId).first()).review_synced, 1);
  }

  // 11. Concurrent correction insertion forces a retry that reloads corrections and regrades the replay.
  {
    const user = "concurrent-correction-rebuild-user";
    const q = mcQuestions[11];
    const t1 = now - 7 * day;
    const t2 = now - 4 * day;
    const newerId = seedSubmittedAttempt({
      userId: user, submittedAt: t2, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 1,
    });
    const olderId = seedSubmittedAttempt({
      userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: wrongChoice(q) }, reviewSynced: 2,
    });
    seedReviewState(user, q.id, { attemptId: newerId, submittedAt: t2 });
    const correctedAnswer = wrongChoice(q);
    let correctionInjected = false;
    let rebuildBatches = 0;
    fixture.setBeforeStudyBatch((statements) => {
      if (!statements.some(({ query }) => query.includes("snapshot_guard"))) return;
      rebuildBatches++;
      if (correctionInjected) return;
      correctionInjected = true;
      const prior = { answer: q.answer, rationale: q.rationale ?? "", sources: q.sources ?? [] };
      const revision = { answer: correctedAnswer, rationale: "Concurrent corrected key", sources: q.sources ?? [] };
      fixture.sqlite.prepare(`INSERT INTO finals_question_corrections
        (id,course,subject,question_id,previous_revision,report_id,prior,revision,proofs,created_at)
        VALUES (?, ?, ?, ?, 'original', NULL, ?, ?, '[]', ?)`)
        .run(crypto.randomUUID(), course, user, q.id, JSON.stringify(prior), JSON.stringify(revision), now);
    });
    try {
      await syncAllReviewHistory(user);
    } finally {
      fixture.setBeforeStudyBatch(null);
    }
    assert.equal(correctionInjected, true);
    assert.ok(rebuildBatches >= 2, "concurrent correction forces a fresh rebuild retry");
    const state = await reviewRow(user, q.id);
    assert.equal(state.missed, 1, "rebuild retry replays with the concurrent corrected answer key");
    assert.equal(state.due_at, t2);
    assert.equal(state.due_from_flag, 0);
    assert.equal(state.streak, 0);
    assert.equal(state.attempt_id, newerId);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderId).first()).review_synced, 1);
  }

  // 12. A concurrent pending submission inserted without touching review_state still invalidates the rebuild.
  {
    const user = "concurrent-submission-rebuild-user";
    const q = mcQuestions[12];
    const t1 = now - 8 * day;
    const t2 = now - 5 * day;
    const t3 = now - 2 * day;
    const newerId = seedSubmittedAttempt({
      userId: user, submittedAt: t2, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 1,
    });
    const olderId = seedSubmittedAttempt({
      userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: wrongChoice(q) }, reviewSynced: 2,
    });
    seedReviewState(user, q.id, { attemptId: newerId, submittedAt: t2 });
    const concurrentId = crypto.randomUUID();
    let submissionInjected = false;
    let rebuildBatches = 0;
    fixture.setBeforeStudyBatch((statements) => {
      if (!statements.some(({ query }) => query.includes("snapshot_guard"))) return;
      rebuildBatches++;
      if (submissionInjected) return;
      submissionInjected = true;
      const state = {
        questionIds: [q.id], answers: { [q.id]: wrongChoice(q) }, flags: [], checked: [], cursor: 0,
        snapshot: [q], requiredFields: { [q.id]: [] },
      };
      fixture.sqlite.prepare(`INSERT INTO finals_attempts
        (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
        VALUES (?,?,?,NULL,NULL,'Concurrent guest import','exam',?,?,NULL,?,0,0,?,2)`)
        .run(concurrentId, user, course, t3 - 1000, t3, t3, JSON.stringify(state));
    });
    try {
      await syncAllReviewHistory(user);
    } finally {
      fixture.setBeforeStudyBatch(null);
    }
    assert.equal(submissionInjected, true);
    assert.ok(rebuildBatches >= 2, "concurrent submission insertion forces a fresh rebuild retry");
    const state = await reviewRow(user, q.id);
    assert.equal(state.attempt_id, concurrentId, "rebuild retry includes the concurrently inserted submission");
    assert.equal(state.last_submission_at, t3);
    assert.equal(state.missed, 1);
    assert.equal(state.due_at, t3);
    assert.equal(state.streak, 0);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(olderId).first()).review_synced, 1);
    await syncAllReviewHistory(user);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(concurrentId).first()).review_synced, 1,
      "concurrently inserted attempt syncs on the next review page");
  }

  // 13. Unresolved/archived question attempts must preserve existing persisted review state.
  {
    const user = "unresolved-rebuild-user";
    const qid = "zz-unresolved-archived-question";
    const pendingId = crypto.randomUUID();
    const pendingAt = now - 6 * day;
    const lastAt = now - 2 * day;
    const priorDue = now - day;
    const state = { questionIds: [qid], answers: {}, flags: [], checked: [], cursor: 0, snapshot: [] };
    fixture.sqlite.prepare(`INSERT INTO finals_attempts
      (id,user_id,course,version,custom_exam_id,title,mode,created_at,updated_at,deadline,submitted_at,score,revision,state,review_synced)
      VALUES (?,?,?,NULL,NULL,'Unresolved legacy','study',?,?,NULL,?,0,0,?,2)`)
      .run(pendingId, user, course, pendingAt - 1000, pendingAt, pendingAt, JSON.stringify(state));
    seedReviewState(user, qid, {
      attemptId: "existing-attempt", submittedAt: lastAt, flagged: 1, missed: 1, dueAt: priorDue, streak: 1,
    });
    await syncAllReviewHistory(user);
    const preserved = await reviewRow(user, qid);
    assert.equal(preserved.attempt_id, "existing-attempt", "unresolved question rebuild preserves existing attempt");
    assert.equal(preserved.flagged, 1);
    assert.equal(preserved.missed, 1);
    assert.equal(preserved.due_at, priorDue);
    assert.equal(preserved.due_from_flag, 0);
    assert.equal(preserved.streak, 1);
    assert.equal(preserved.last_submission_at, lastAt);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(pendingId).first()).review_synced, 1);
  }

  // 14. Equal submitted_at ties replay by ascending id tuple order, matching the SQL guard ordering.
  {
    const user = "tie-order-rebuild-user";
    const q = mcQuestions[13];
    const t1 = now - 6 * day;
    const t2 = t1 + 1000;
    const lowId = "00000000-0000-5000-8000-000000000001";
    const highId = "00000000-0000-5000-8000-000000000002";
    const newestId = seedSubmittedAttempt({
      userId: user, submittedAt: t2, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 1,
    });
    seedSubmittedAttempt({
      id: lowId, userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: wrongChoice(q) }, reviewSynced: 2,
    });
    seedSubmittedAttempt({
      id: highId, userId: user, submittedAt: t1, questions: [q], answers: { [q.id]: q.answer }, reviewSynced: 2,
    });
    seedReviewState(user, q.id, { attemptId: newestId, submittedAt: t2 });
    await syncAllReviewHistory(user);
    const state = await reviewRow(user, q.id);
    assert.equal(state.attempt_id, newestId);
    assert.equal(state.missed, 0);
    assert.equal(state.streak, 1);
    assert.equal(state.due_at, t1 + 3 * day, "equal timestamp tie applies lower id first then higher id correct");
    assert.equal(state.last_submission_at, t2);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(lowId).first()).review_synced, 1);
    assert.equal((await db.prepare("SELECT review_synced FROM finals_attempts WHERE id=?").bind(highId).first()).review_synced, 1);
  }

  console.log("Review replay worker: cross-category merge, cross-batch merge, legacy backfill, out-of-order targeted rebuild, explicit flag preservation, live submission, atomic failure/retry, concurrent live submission, equal retry, multi-chunk guard rollback, concurrent flag/correction/submission, unresolved preservation, and equal-timestamp tie ordering passed.");
} finally {
  await worker.dispose();
}
