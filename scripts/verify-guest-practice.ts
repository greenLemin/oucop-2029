import assert from "node:assert/strict";
import { findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill, eligibleTemplates } from "../lib/finals/calculation-templates";
import { calculationObjectives } from "../lib/finals/custom-capabilities";
import { selectGuestDrillQuestions } from "../lib/finals/guest-practice";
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

const calculations = calculationDrill(course.id, { documents: course.data.documents, objectives: course.data.objectives }, "mixed", []);
assert.equal(calculations.length, 3, "calculation drill has three generated questions");
assert.ok(calculations.every((question) => question.fields?.length === 1 && question.fields[0].expected), "calculation questions have graded written answers");
assert.equal(new Set(calculations.map(({ id }) => id)).size, calculations.length, "generated calculation IDs are unique");

const advertisedObjectives = calculationObjectives(course.id);
assert.ok(!advertisedObjectives.includes("L2-LO3"), "disabled calculation objective L2-LO3 is excluded from capabilities");
const eligibleObjectiveIds = [...new Set(eligibleTemplates(course.id, course.data.objectives).flatMap(({ objectiveIds }) => objectiveIds))];
assert.deepEqual([...advertisedObjectives].sort(), [...eligibleObjectiveIds].sort(), "advertised calculation objectives match eligible templates");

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
