import assert from "node:assert/strict";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill } from "../lib/finals/calculation-templates";
import { countGuestDrillQuestions, guestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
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

const focus = first.objectiveIds[0];
const focused = selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, focus, []);
assert.ok(focused.length <= 10, "quick drills are capped at ten questions");
assert.ok(focused.length > 0 && focused.every((question) => question.objectiveIds.includes(focus)), "objective drill is filtered to its objective");
assert.equal(new Set(focused.map((question) => question.stem.toLowerCase().replace(/\s+/g, " ").trim())).size, focused.length, "quick drill avoids repeated stems");

// Status filtering, live counts, custom lengths, and answered/flagged sets in guest mode.
const sampleFour = all.filter((q, idx, list) =>
  list.findIndex((other) => other.stem.toLowerCase().replace(/\s+/g, " ").trim() === q.stem.toLowerCase().replace(/\s+/g, " ").trim()) === idx
).slice(0, 4);
assert.equal(sampleFour.length, 4, "four unique-stem sample questions exist");
const [qUnused, qMissed, qCorrect, qFlagged] = sampleFour;
const qDuplicateOfCorrect = { ...qCorrect, id: "guest-duplicate-correct", number: 999 };
const guestReviews: GuestReviewItem[] = [
  {
    question: qMissed,
    review: reviewQuestion(qMissed, { questionIds: [qMissed.id], answers: {}, flags: [], checked: [], cursor: 0 }),
    attemptId: "a1", flagged: false, missed: true, updatedAt: Date.now(),
  },
  {
    question: qFlagged,
    review: reviewQuestion(qFlagged, { questionIds: [qFlagged.id], answers: qFlagged.answer ? { [qFlagged.id]: qFlagged.answer } : {}, flags: [qFlagged.id], checked: [], cursor: 0 }),
    attemptId: "a2", flagged: true, missed: false, updatedAt: Date.now(),
  },
];
const answeredIds = new Set([qMissed.id, qCorrect.id, qFlagged.id]);
const flaggedIds = new Set([qFlagged.id]);
const counts = countGuestDrillQuestions({ V1: sampleFour }, [qDuplicateOfCorrect], course.data.objectives, "mixed", guestReviews, { answeredIds, flaggedIds });
assert.deepEqual(counts, { all: 4, unused: 1, incorrect: 1, flagged: 1 }, "guest status counts deduplicate stems before counting");
assert.deepEqual(
  selectGuestDrillQuestions({ V1: sampleFour }, [qDuplicateOfCorrect], course.data.objectives, "mixed", guestReviews, { status: "unused", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [qUnused.id],
  "unused status returns only unattempted questions",
);
assert.deepEqual(
  selectGuestDrillQuestions({ V1: sampleFour }, [qDuplicateOfCorrect], course.data.objectives, "mixed", guestReviews, { status: "incorrect", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [qMissed.id],
  "incorrect status returns only missed questions",
);
assert.deepEqual(
  selectGuestDrillQuestions({ V1: sampleFour }, [qDuplicateOfCorrect], course.data.objectives, "mixed", guestReviews, { status: "flagged", count: 10, answeredIds, flaggedIds }).map(({ id }) => id),
  [qFlagged.id],
  "flagged status returns only flagged questions",
);
assert.equal(
  selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, "mixed", [], { status: "all", count: 20 }).length,
  20,
  "guest quick drill supports 20-question length",
);
assert.equal(
  selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, "mixed", [], { status: "all", count: 40 }).length,
  40,
  "guest quick drill supports 40-question length",
);
assert.equal(
  selectGuestDrillQuestions({ V1: all }, [], course.data.objectives, "mixed", [], { status: "all", count: 5 }).length,
  5,
  "guest quick drill supports 5-question length",
);
assert.equal(
  selectGuestDrillQuestions({ V1: sampleFour }, [], course.data.objectives, "mixed", [], { status: "flagged", count: 10 }).length,
  0,
  "guest quick drill returns 0 when no questions match status",
);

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

console.log("Guest quick-drill and calculation checks passed.");
