import assert from "node:assert/strict";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill, calculationDrillCapabilities } from "../lib/finals/calculation-templates";
import { calculationObjectives } from "../lib/finals/custom-capabilities";
import { finalObjectives } from "../lib/finals/final-scope";
import { guestDrillPool, selectGuestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { reconcileGuestPreset, reviewItems } from "../lib/finals/guest-store";
import type { GuestRecord, GuestReviewItem } from "../lib/finals/guest-store";
import type { Choice, Question } from "../lib/finals/types";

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

{
const mcqs = all.filter((q): q is Question & { answer: Choice } => typeof q.answer === "string" && Object.keys(q.options ?? {}).length >= 2);
assert.ok(mcqs.length >= 8, "enough multiple-choice questions exist for reviewItems checks");
const [qMissed, qFlagged, qDue3, qNotDue3, qDue7, qNeverMissed, qDup, qReconciled] = mcqs;
const wrongFor = (q: Question & { answer: Choice }): Choice => (Object.keys(q.options ?? {}) as Choice[]).find((choice) => choice !== q.answer)!;
const dayMs = 86_400_000;
const now = Date.now();
const makeAttempt = (id: string, submittedAt: number | null, questions: Question[], answers: GuestRecord["answers"], updatedAt = submittedAt ?? now): GuestRecord => ({
  id, course: course.id, version: null, kind: "drill", mode: "study",
  createdAt: updatedAt, updatedAt, deadline: null, submittedAt, answers, flags: [], checked: [], cursor: 0, questions,
});

const oldSnapshot = { ...qReconciled, answer: wrongFor(qReconciled) };
const attempts: GuestRecord[] = [
  // Oldest attempt (12 days ago): misses on qMissed, qFlagged, qDue3, qNotDue3, qDue7, qDup;
  // qNeverMissed answered right; qReconciled answered with oldSnapshot's key (wrong under newest snapshot).
  makeAttempt("a-12d", now - 12 * dayMs, [qMissed, qFlagged, qDue3, qNotDue3, qDue7, qNeverMissed, qDup, oldSnapshot], {
    [qMissed.id]: wrongFor(qMissed),
    [qFlagged.id]: wrongFor(qFlagged),
    [qDue3.id]: wrongFor(qDue3),
    [qNotDue3.id]: wrongFor(qNotDue3),
    [qDue7.id]: wrongFor(qDue7),
    [qNeverMissed.id]: qNeverMissed.answer,
    [qDup.id]: wrongFor(qDup),
    [qReconciled.id]: oldSnapshot.answer,
  }),
  // 10 days ago: first correct after miss for qDue7.
  makeAttempt("a-10d", now - 10 * dayMs, [qDue7], { [qDue7.id]: qDue7.answer }),
  // 8 days ago: second consecutive correct for qDue7 -> interval 7d -> due 1 day ago;
  // qNeverMissed answered right again (never missed -> excluded).
  makeAttempt("a-8d", now - 8 * dayMs, [qDue7, qNeverMissed], {
    [qDue7.id]: qDue7.answer,
    [qNeverMissed.id]: qNeverMissed.answer,
  }),
  // 4 days ago: streak 1 -> interval 3d -> due 1 day ago for qDue3, qDup (with duplicate entry), and qReconciled.
  makeAttempt("a-4d", now - 4 * dayMs, [qDue3, qDup, qDup, qReconciled], {
    [qDue3.id]: qDue3.answer,
    [qDup.id]: qDup.answer,
    [qReconciled.id]: qReconciled.answer,
  }),
  // 1 day ago: qNotDue3 streak 1 (due in 2d -> excluded), qFlagged streak 1 (included because flagged, dueAt +3d),
  // qMissed missed again (included, interval 0).
  makeAttempt("a-1d", now - 1 * dayMs, [qNotDue3, qFlagged, qMissed], {
    [qNotDue3.id]: qNotDue3.answer,
    [qFlagged.id]: qFlagged.answer,
    [qMissed.id]: wrongFor(qMissed),
  }),
  // Unsubmitted attempt should be ignored completely.
  makeAttempt("a-draft", null, [qNeverMissed], { [qNeverMissed.id]: wrongFor(qNeverMissed) }, now),
];

const reviewQueue = reviewItems(attempts, new Set([qFlagged.id]));
const byId = new Map(reviewQueue.map((item) => [item.question.id, item]));

assert.deepEqual(
  reviewQueue.map((item) => item.question.id),
  [qFlagged.id, qMissed.id, qDue3.id, qDup.id, qReconciled.id, qDue7.id],
  "reviewItems preserves queue membership and flag-first descending updatedAt sort order",
);
assert.equal(byId.get(qMissed.id)?.missed, true, "missed question is marked missed");
assert.equal(byId.get(qMissed.id)?.dueAt, byId.get(qMissed.id)?.updatedAt, "missed question has 0-day interval");
assert.equal(byId.get(qFlagged.id)?.flagged, true, "flagged question is marked flagged");
assert.equal(byId.get(qFlagged.id)?.missed, false, "flagged correct question is not marked missed");
assert.equal(byId.get(qFlagged.id)?.dueAt, (byId.get(qFlagged.id)?.updatedAt ?? 0) + 3 * dayMs, "flagged correct question still computes spaced-repetition dueAt");
assert.equal(byId.get(qDue3.id)?.dueAt, (byId.get(qDue3.id)?.updatedAt ?? 0) + 3 * dayMs, "streak-1 due question uses 3-day interval");
assert.equal(byId.get(qDup.id)?.dueAt, (byId.get(qDup.id)?.updatedAt ?? 0) + 3 * dayMs, "duplicate question IDs within one attempt do not inflate streak");
assert.equal(byId.get(qReconciled.id)?.dueAt, (byId.get(qReconciled.id)?.updatedAt ?? 0) + 3 * dayMs, "older attempts are graded with the newest question snapshot");
assert.equal(byId.get(qDue7.id)?.dueAt, (byId.get(qDue7.id)?.updatedAt ?? 0) + 7 * dayMs, "streak>=2 due question uses 7-day interval");
assert.equal(byId.has(qNotDue3.id), false, "not-yet-due unflagged question is excluded");
assert.equal(byId.has(qNeverMissed.id), false, "never-missed unflagged question is excluded and unsubmitted attempts are ignored");

}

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

const pp3 = findCourse("pharmacy-practice-iii");
assert.ok(pp3, "Pharmacy Practice III course exists");
const pp3Capabilities = calculationDrillCapabilities(pp3.id, finalObjectives(pp3.data));
assert.equal(pp3Capabilities.supported, true, "Pharmacy Practice III supports calculation drills");
assert.ok(pp3Capabilities.topics.length > 0, "Pharmacy Practice III exposes calculation drill topics");

const biotechCapabilities = calculationDrillCapabilities(biotech.id, finalObjectives(biotech.data));
assert.equal(biotechCapabilities.supported, false, "courses without calculation templates report unsupported");
assert.deepEqual(biotechCapabilities.topics, [], "courses without calculation templates return empty topics");

const pkCalculationObjectives = calculationObjectives("pharmacokinetics");
assert.ok(!pkCalculationObjectives.includes("L2-LO3"), "disabled warfarin objective L2-LO3 is excluded from calculationObjectives");
assert.ok(pkCalculationObjectives.includes("L1-LO5"), "supported pharmacokinetics calculation objectives remain included");
assert.ok(calculationObjectives("pharmacy-practice-iii").includes("L2-LO4"), "Pharmacy Practice III calculation objective L2-LO4 is included");

console.log("Guest quick-drill and calculation checks passed.");
