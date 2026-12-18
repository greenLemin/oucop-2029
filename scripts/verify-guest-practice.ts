import assert from "node:assert/strict";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill } from "../lib/finals/calculation-templates";
import { guestDrillPool, selectGuestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { hasPracticeDrills, resolvePracticeTool } from "../lib/finals/practice-tools";
import { reconcileGuestPreset, reviewItems, summarizeGuestAIAttempts } from "../lib/finals/guest-store";
import type { GuestRecord, GuestReviewItem } from "../lib/finals/guest-store";
import type { Choice, Question } from "../lib/finals/types";
import {
  clampDueToExamDate,
  DAY_MS,
  DEFAULT_DAILY_REVIEW_CAP,
  examDateCutoff,
  MINUTE_MS,
  normalizeDailyReviewCap,
  previewCardIntervals,
  scheduleCardReview,
  scheduleQuestionReview,
} from "../lib/finals/study-plan";

const course = findCourse("pharmacokinetics");
assert.ok(course, "PK course exists");
const all = Object.values(course.data.exams).flat();
const first = all[0];
assert.ok(first, "premade questions exist");
const duplicate = { ...first, id: "guest-practice-duplicate", number: 0 };
const miss: GuestReviewItem = { question: duplicate, review: reviewQuestion(duplicate, { questionIds: [duplicate.id], answers: {}, flags: [], checked: [], cursor: 0 }),
  attemptId: "test-attempt", flagged: false, missed: true, updatedAt: Date.now() };
const selected = selectGuestDrillQuestions({ V1: [first] }, [duplicate], course.data.objectives, "mixed", [miss]);
assert.equal(selected.length, 1, "duplicate stems are collapsed");
assert.equal(selected[0].id, duplicate.id, "a missed duplicate is preferred");
const selectedByIds = selectGuestDrillPool([first, duplicate], course.data.objectives, "mixed", [duplicate.id], []);
assert.deepEqual(selectedByIds.map((q) => q.id), selected.map((q) => q.id), "ID-based duplicate preference matches review-item selection");

const distinct: typeof all = [];
const seenStems = new Set<string>();
for (const question of all) {
  const key = question.stem.toLowerCase().replace(/\s+/g, " ").trim();
  if (seenStems.has(key)) continue;
  seenStems.add(key);
  distinct.push(question);
  if (distinct.length === 3) break;
}
assert.equal(distinct.length, 3, "three distinct questions exist for ranking test");
const [qReviewed, qUnseen, qMissed] = distinct;
const reviewPair: GuestReviewItem[] = [
  { question: qReviewed, review: reviewQuestion(qReviewed, { questionIds: [qReviewed.id], answers: {}, flags: [], checked: [], cursor: 0 }),
    attemptId: "test-reviewed", flagged: true, missed: false, updatedAt: Date.now() },
  { question: qMissed, review: reviewQuestion(qMissed, { questionIds: [qMissed.id], answers: {}, flags: [], checked: [], cursor: 0 }),
    attemptId: "test-missed", flagged: false, missed: true, updatedAt: Date.now() },
];
const rankedByReview = selectGuestDrillQuestions({ V1: distinct }, [], course.data.objectives, "mixed", reviewPair);
const rankedByIds = selectGuestDrillPool(distinct, course.data.objectives, "mixed", [qMissed.id], [qReviewed.id]);
assert.deepEqual(rankedByReview.map((q) => q.id), [qMissed.id, qUnseen.id, qReviewed.id], "review-item selection orders missed, unseen, then reviewed");
assert.deepEqual(rankedByIds.map((q) => q.id), rankedByReview.map((q) => q.id), "ID-based selection matches review-item ranking");
const rankedOverlap = selectGuestDrillPool(distinct, course.data.objectives, "mixed", [qMissed.id], [qMissed.id, qReviewed.id]);
assert.deepEqual(rankedOverlap.map((q) => q.id), [qMissed.id, qUnseen.id, qReviewed.id], "missedIds takes precedence over reviewedIds");

const focus = first.objectiveIds[0];
const focused = selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, focus, []);
assert.ok(focused.length <= 10, "quick drills are capped at ten questions");
assert.ok(focused.length > 0 && focused.every((question) => question.objectiveIds.includes(focus)), "objective drill is filtered to its objective");
assert.equal(new Set(focused.map((question) => question.stem.toLowerCase().replace(/\s+/g, " ").trim())).size, focused.length, "quick drill avoids repeated stems");

const calculations = calculationDrill(course.id, { documents: course.data.documents, objectives: course.data.objectives }, "mixed", []);
assert.equal(calculations.length, 3, "calculation drill has three generated questions");
assert.ok(calculations.every((question) => question.fields?.length === 1 && question.fields[0].expected), "calculation questions have graded written answers");
assert.equal(new Set(calculations.map(({ id }) => id)).size, calculations.length, "generated calculation IDs are unique");

const archived = (course.data.drills ?? []).filter(({ archived: value }) => value);
assert.equal(archived.length, 33, "PK archived question snapshots exist");
const legacy = reconcileGuestPreset({
  id: "legacy-attempt", course: course.id, version: "V1", kind: "premade", mode: "exam",
  createdAt: 1, updatedAt: 1, deadline: null, submittedAt: 1, answers: {}, flags: [], checked: [], cursor: 0,
  questions: archived,
}, course.data.exams);
assert.equal(legacy?.kind, "drill");
assert.equal(legacy?.version, null);
assert.equal(legacy?.questions.length, 33);

assert.equal(hasPracticeDrills(false, []), false, "custom-only courses without calculation templates hide drills");
assert.equal(hasPracticeDrills(true, []), true, "courses with premade exams allow drills");
assert.equal(hasPracticeDrills(false, ["Clearance"]), true, "courses with calculation templates allow drills");
assert.equal(resolvePracticeTool("drills", false, []), "ai", "stale ?tool=drills falls back to ai when no premade or calculations exist");
assert.equal(resolvePracticeTool("drills", true, []), "drills", "drills tool resolves when premade exists");
assert.equal(resolvePracticeTool("premade", false, []), "ai", "premade falls back to ai when no premade exists");
assert.equal(resolvePracticeTool(undefined, true, []), "premade", "default tool is premade when premade exists");

const now = 10_000;
const aiSummary = summarizeGuestAIAttempts([
  { id: "att-expired", submittedAt: null, deadline: now - 1, updatedAt: now - 10 },
  { id: "att-open-older", submittedAt: null, deadline: now + 5000, updatedAt: now - 50 },
  { id: "att-open-latest", submittedAt: null, deadline: null, updatedAt: now - 5 },
  { id: "att-sub-older", submittedAt: now - 500, deadline: null, updatedAt: now - 500 },
  { id: "att-sub-latest", submittedAt: now - 100, deadline: null, updatedAt: now - 100 },
], now);
assert.equal(aiSummary.openAttemptId, "att-open-latest", "links latest unexpired open attempt");
assert.equal(aiSummary.latestSubmittedAttemptId, "att-sub-latest", "links latest submitted attempt");
assert.equal(aiSummary.hasAttempts, true, "marks hasAttempts true when linked attempts exist");
assert.deepEqual(summarizeGuestAIAttempts([], now), {
  openAttemptId: null,
  latestSubmittedAttemptId: null,
  hasAttempts: false,
});

for (const summary of courses) {
  const entry = findCourse(summary.id);
  assert.ok(entry, `course ${summary.id} exists`);
  const allowedIds = new Set(drillPool(entry.data).map(({ id }) => id));
  const guestPool = guestDrillPool(entry.data, Object.keys(entry.data.exams));
  const outOfScope = guestPool.filter(({ id }) => !allowedIds.has(id)).map(({ id }) => id);
  assert.deepEqual(outOfScope, [], `${summary.id} guestDrillPool matches drillPool scope`);
  const drillsOnly = guestDrillPool(entry.data, []);
  const drillsOnlyOutOfScope = drillsOnly.filter(({ id }) => !allowedIds.has(id)).map(({ id }) => id);
  assert.deepEqual(drillsOnlyOutOfScope, [], `${summary.id} guestDrillPool with empty versions matches drillPool scope`);
}

const biotech = findCourse("pharmaceutical-biotechnology");
assert.ok(biotech, "Pharmaceutical Biotechnology course exists");
const excludedBiotechObjectives = new Set([
  "L26-LO1", "L26-LO2", "L26-LO3",
  "L27-LO1", "L27-LO2", "L27-LO3",
]);
for (const versions of [Object.keys(biotech.data.exams), []]) {
  const biotechPool = guestDrillPool(biotech.data, versions);
  const leaked = biotechPool.filter((question) =>
    question.objectiveIds.some((id) => excludedBiotechObjectives.has(id)),
  );
  assert.deepEqual(leaked.map(({ id }) => id), [], "Pharmaceutical Biotechnology omits excluded L26/L27 objectives from guestDrillPool");
}

// SM-2 4-button card scheduling & interval previews
const fixedNow = Date.UTC(2026, 11, 17, 12, 0, 0);
const newPreviews = previewCardIntervals({}, { now: fixedNow });
assert.deepEqual(newPreviews, { again: "10m", hard: "12h", good: "1d", easy: "4d" }, "new card previews match 10m / 12h / 1d / 4d");

const againResult = scheduleCardReview({}, "again", { now: fixedNow });
assert.equal(againResult.dueAt, fixedNow + 10 * MINUTE_MS, "Again schedules intraday 10-minute relearning");
assert.equal(againResult.stepIndex, 1, "Again sets relearning stepIndex");
assert.equal(againResult.lapses, 1, "Again increments lapses");
assert.equal(againResult.ease, 2.3, "Again reduces ease by 0.2");

// Legacy card without ease/intervalDays upgrades cleanly on Good
const legacyCardGood = scheduleCardReview({ streak: 2 }, "good", { now: fixedNow });
assert.equal(legacyCardGood.streak, 3, "legacy streak advances past 2");
assert.equal(legacyCardGood.ease, 2.5, "legacy missing ease defaults to 2.5");
assert.equal(legacyCardGood.intervalDays, 8, "legacy streak=2 (3d) * 2.5 rounds to 8d");

// Exam-date clamping keeps dueAt on or before the day before the exam
const upcomingExam = "2026-12-21"; // 4 days after fixedNow
const cutoff = examDateCutoff(upcomingExam, fixedNow);
assert.ok(cutoff !== null && cutoff < Date.UTC(2026, 11, 21, 0, 0, 0), "exam cutoff lands on the day before examDate");
const clampedEasy = scheduleCardReview({}, "easy", { now: fixedNow, examDate: upcomingExam });
assert.ok(clampedEasy.dueAt <= cutoff!, "Easy interval (4d) is clamped on or before the day before examDate");
const clampedQuestion = scheduleQuestionReview({ streak: 3, ease: 2.5, intervalMinutes: 7 * 1440 }, true, {
  now: fixedNow, isDueDrill: true, examDate: upcomingExam,
});
assert.ok(clampedQuestion.dueAt <= cutoff!, "Review question interval is clamped on or before the day before examDate");
assert.equal(clampDueToExamDate(fixedNow + 10 * DAY_MS, upcomingExam, fixedNow), cutoff, "clampDueToExamDate caps timestamps");

// Daily review cap normalization
assert.equal(normalizeDailyReviewCap(undefined), DEFAULT_DAILY_REVIEW_CAP);
assert.equal(normalizeDailyReviewCap(10), 10);
assert.equal(normalizeDailyReviewCap(40), 40);
assert.equal(normalizeDailyReviewCap(250), 100, "daily review cap respects server upper bound of 100");

// Guest review SM-2 replay without streak cap at 2
const guestQuestion = all.find((q) => q.answer)!;
const wrongChoice = guestQuestion.answer === "A" ? "B" : "A";
const mkAttempt = (id: string, submittedAt: number, correct: boolean, isDue: boolean): GuestRecord => ({
  id, course: course.id, version: isDue ? null : "V1", kind: isDue ? "drill" : "premade",
  title: isDue ? "Due review drill" : "Practice Exam V1", mode: "study",
  createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
  answers: { [guestQuestion.id]: correct ? guestQuestion.answer! : wrongChoice },
  flags: [], checked: [], cursor: 0, questions: [guestQuestion],
  ...(isDue ? { reviewSources: ["a0"] } : {}),
});
const replayHistory: GuestRecord[] = [
  mkAttempt("a0", fixedNow - 30 * DAY_MS, false, false),
  mkAttempt("a1", fixedNow - 29 * DAY_MS, true, true),
  mkAttempt("a2", fixedNow - 25 * DAY_MS, true, true),
  mkAttempt("a3", fixedNow - 18 * DAY_MS, true, true),
  mkAttempt("a4", fixedNow - 10 * DAY_MS, true, true),
];
const replayed = reviewItems(replayHistory, new Set(), undefined, fixedNow + 30 * DAY_MS);
assert.equal(replayed.length, 1);
assert.equal(replayed[0].streak, 4, "guest review streak is not capped at 2");
assert.ok((replayed[0].intervalMinutes ?? 0) > 7 * 1440, "guest SM-2 interval grows beyond fixed 7-day ceiling");
assert.equal(replayed[0].lapses, 1, "guest review tracks lapses");

{
const mcqs = all.filter((q): q is Question & { answer: Choice } => typeof q.answer === "string" && Object.keys(q.options ?? {}).length >= 2);
assert.ok(mcqs.length >= 8, "enough multiple-choice questions exist for reviewItems checks");
const [qQueueMissed, qFlagged, qDueFirst, qNotDue, qDueGrown, qNeverMissed, qDup, qReconciled] = mcqs;
const wrongFor = (q: Question & { answer: Choice }): Choice => (Object.keys(q.options ?? {}) as Choice[]).find((choice) => choice !== q.answer)!;
const now = Date.now();
const makeAttempt = (id: string, submittedAt: number | null, questions: Question[], answers: GuestRecord["answers"], updatedAt = submittedAt ?? now): GuestRecord => ({
  id, course: course.id, version: null, kind: "drill", mode: "study",
  createdAt: updatedAt, updatedAt, deadline: null, submittedAt, answers, flags: [], checked: [], cursor: 0, questions,
});

const oldSnapshot = { ...qReconciled, answer: wrongFor(qReconciled) };
const t12 = now - 12 * DAY_MS;
const t10 = now - 10 * DAY_MS;
const t8 = now - 8 * DAY_MS;
const t4 = now - 4 * DAY_MS;
const t1 = now - 1 * DAY_MS;
const tRecent = now - 2 * 60 * 60 * 1000;
const attempts: GuestRecord[] = [
  makeAttempt("a-12d", t12, [qQueueMissed, qFlagged, qDueFirst, qNotDue, qDueGrown, qNeverMissed, qDup, oldSnapshot], {
    [qQueueMissed.id]: wrongFor(qQueueMissed),
    [qFlagged.id]: wrongFor(qFlagged),
    [qDueFirst.id]: wrongFor(qDueFirst),
    [qNotDue.id]: wrongFor(qNotDue),
    [qDueGrown.id]: wrongFor(qDueGrown),
    [qNeverMissed.id]: qNeverMissed.answer,
    [qDup.id]: wrongFor(qDup),
    [qReconciled.id]: oldSnapshot.answer,
  }),
  makeAttempt("a-10d", t10, [qDueGrown], { [qDueGrown.id]: qDueGrown.answer }),
  makeAttempt("a-8d", t8, [qDueGrown, qNeverMissed], {
    [qDueGrown.id]: qDueGrown.answer,
    [qNeverMissed.id]: qNeverMissed.answer,
  }),
  makeAttempt("a-4d", t4, [qDueFirst, qDup, qDup, qReconciled], {
    [qDueFirst.id]: qDueFirst.answer,
    [qDup.id]: qDup.answer,
    [qReconciled.id]: qReconciled.answer,
  }),
  makeAttempt("a-1d", t1, [qFlagged, qQueueMissed], {
    [qFlagged.id]: qFlagged.answer,
    [qQueueMissed.id]: wrongFor(qQueueMissed),
  }),
  makeAttempt("a-recent", tRecent, [qNotDue], { [qNotDue.id]: qNotDue.answer }),
  makeAttempt("a-draft", null, [qNeverMissed], { [qNeverMissed.id]: wrongFor(qNeverMissed) }, now),
];

const reviewQueue = reviewItems(attempts, new Set([qFlagged.id]), undefined, now);
const byId = new Map(reviewQueue.map((item) => [item.question.id, item]));
const firstSuccess = (at: number) => {
  const afterMiss = scheduleQuestionReview({}, false, { now: t12 });
  return scheduleQuestionReview(afterMiss, true, { now: at, isDueDrill: true });
};
const grown = (() => {
  const afterMiss = scheduleQuestionReview({}, false, { now: t12 });
  const afterFirst = scheduleQuestionReview(afterMiss, true, { now: t10, isDueDrill: true });
  return scheduleQuestionReview(afterFirst, true, { now: t8, isDueDrill: true });
})();

assert.deepEqual(
  reviewQueue.map((item) => item.question.id),
  [qFlagged.id, qQueueMissed.id, qDueFirst.id, qDup.id, qReconciled.id, qDueGrown.id],
  "reviewItems preserves queue membership and flag-first descending updatedAt sort order",
);
assert.equal(byId.get(qQueueMissed.id)?.missed, true, "missed question is marked missed");
assert.equal(byId.get(qQueueMissed.id)?.dueAt, byId.get(qQueueMissed.id)?.updatedAt, "missed question has 0-day interval");
assert.equal(byId.get(qFlagged.id)?.flagged, true, "flagged question is marked flagged");
assert.equal(byId.get(qFlagged.id)?.missed, false, "flagged correct question is not marked missed");
assert.equal(byId.get(qFlagged.id)?.dueAt, firstSuccess(t1).dueAt, "flagged correct question uses SM-2 first-success interval");
assert.equal(byId.get(qDueFirst.id)?.dueAt, firstSuccess(t4).dueAt, "first success after miss uses SM-2 1-day interval");
assert.equal(byId.get(qDup.id)?.dueAt, firstSuccess(t4).dueAt, "duplicate question IDs within one attempt do not inflate streak");
assert.equal(byId.get(qReconciled.id)?.dueAt, firstSuccess(t4).dueAt, "older attempts are graded with the newest question snapshot");
assert.equal(byId.get(qDueGrown.id)?.dueAt, grown.dueAt, "repeat successes grow the SM-2 interval past a 7-day ceiling when earned");
assert.equal(byId.has(qNotDue.id), false, "not-yet-due unflagged question is excluded");
assert.equal(byId.has(qNeverMissed.id), false, "never-missed unflagged question is excluded and unsubmitted attempts are ignored");
}

console.log("Guest quick-drill, calculation, and SM-2 scheduling checks passed.");
