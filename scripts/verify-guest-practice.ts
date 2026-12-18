import assert from "node:assert/strict";
import { findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill } from "../lib/finals/calculation-templates";
import { selectGuestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { reconcileGuestPreset } from "../lib/finals/guest-store";
import type { GuestReviewItem } from "../lib/finals/guest-store";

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
console.log("Guest quick-drill and calculation checks passed.");
