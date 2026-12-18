import assert from "node:assert/strict";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill } from "../lib/finals/calculation-templates";
import { guestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { hasPracticeDrills, resolvePracticeTool } from "../lib/finals/practice-tools";
import { reconcileGuestPreset, summarizeGuestAIAttempts } from "../lib/finals/guest-store";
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

console.log("Guest quick-drill and calculation checks passed.");
