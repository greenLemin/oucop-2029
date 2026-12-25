import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";
import { createGuestStudyFixture } from "./fixture-guest-import.mjs";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter((file) => file !== "index.js" && /\.[cm]?js$/.test(file));
const fixture = await createGuestStudyFixture();
const db = fixture.database;
const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({ type: "ESModule", path: fileURLToPath(new URL(file, server)) })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["BUCKET"],
  bindings: fixture.bindings,
  outboundService: fixture.outboundService,
});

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

    const t1 = now - 10 * day;
    const t2 = now - 4 * day;

    // Step A: Account already has newer signed-in synced attempt at t2 (all correct, unflagged).
    const newerAttempt = premadeRecord({
      submittedAt: t2,
      answers: {
        [qRebuild.id]: qRebuild.answer,
        [qExplicitUnflag.id]: qExplicitUnflag.answer,
        [qExplicitFlag.id]: qExplicitFlag.answer,
        [qExplicitFlagClean.id]: qExplicitFlagClean.answer,
        [qUntouched.id]: qUntouched.answer,
      },
    });
    const newerTarget = await guestAttemptId(user, newerAttempt.id);
    await api("/api/guest/import", user, { version: 1, records: [newerAttempt] });
    await syncAllReviewHistory(user);

    // Verify baseline synced state before older guest history arrives.
    assert.equal((await reviewRow(user, qRebuild.id)).streak, 0);
    assert.equal((await reviewRow(user, qRebuild.id)).due_at, null);

    // Step B: User explicitly sets flags on qExplicitUnflag (false), qExplicitFlag (true), qExplicitFlagClean (true).
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitUnflag.id, flagged: false });
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlag.id, flagged: true });
    await api(`/api/finals/${course}`, user, { action: "review-flag", attemptId: newerTarget, qid: qExplicitFlagClean.id, flagged: true });

    // Step C: Now student imports an older guest drill at t1 containing misses/flags for those questions.
    const olderGuestDrill = drillRecord({
      submittedAt: t1,
      questionIds: [qRebuild.id, qExplicitUnflag.id, qExplicitFlag.id, qExplicitFlagClean.id],
      answers: {
        [qRebuild.id]: wrongChoice(qRebuild),
        [qExplicitUnflag.id]: wrongChoice(qExplicitUnflag),
        [qExplicitFlag.id]: wrongChoice(qExplicitFlag),
        [qExplicitFlagClean.id]: qExplicitFlagClean.answer,
      },
      flags: [qExplicitUnflag.id],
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
    assert.equal(flagCleanState.due_at, t2, "explicitly flagged question stays due after rebuild");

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

  console.log("Review replay worker: cross-category merge, cross-batch merge, legacy backfill, out-of-order targeted rebuild, explicit flag preservation, and live submission passed.");
} finally {
  await worker.dispose();
}
