import assert from "node:assert/strict";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill, calculationDrillCapabilities } from "../lib/finals/calculation-templates";
import { calculationObjectives } from "../lib/finals/custom-capabilities";
import { finalObjectives } from "../lib/finals/final-scope";
import { guestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { computeGuestReviewItems, reconcileGuestPreset } from "../lib/finals/guest-store";
import type { GuestRecord, GuestReviewItem } from "../lib/finals/guest-store";
import { dueDrillTitle } from "../lib/finals/review-constants";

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

// Guest spaced repetition scheduling parity with server rules
{
  const day = 86_400_000;
  const q = all.find((item) => Boolean(item.answer))!;
  const wrong = q.answer === "A" ? "B" : "A";
  const t0 = 1_700_000_000_000;
  const makeRecord = (id: string, submittedAt: number, correct: boolean, flags: string[] = [], title = "Quick drill", dueDrill = false): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title, ...(dueDrill ? { dueDrill: true } : {}), mode: "study",
    createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
    answers: { [q.id]: correct ? q.answer! : wrong }, flags, checked: [q.id], cursor: 0, questions: [q],
  });

  // Never-missed unflagged correct stays unscheduled
  assert.deepEqual(computeGuestReviewItems([makeRecord("g1", t0, true)], new Set(), t0 + 1000), [],
    "never-missed unflagged guest question stays unscheduled");

  // Miss -> due immediately; correct retry -> +3d (not due immediately, due at +3d)
  const missed = makeRecord("g-miss", t0, false);
  const retry1 = makeRecord("g-retry1", t0 + 3600_000, true, [], "Review drill");
  const afterMiss = computeGuestReviewItems([missed], new Set(), t0 + 1000);
  assert.equal(afterMiss.length, 1);
  assert.equal(afterMiss[0].missed, true);
  assert.equal(afterMiss[0].dueAt, t0);

  assert.deepEqual(computeGuestReviewItems([missed, retry1], new Set(), retry1.submittedAt! + 1000), [],
    "correct retry clears missed and schedules 3 days out");
  const dueAt3d = computeGuestReviewItems([missed, retry1], new Set(), retry1.submittedAt! + 3 * day);
  assert.equal(dueAt3d.length, 1);
  assert.equal(dueAt3d[0].dueAt, retry1.submittedAt! + 3 * day);

  // Same-day repeat correct before 3-day due date preserves 3-day schedule (does not skip to 7d)
  const sameDay = makeRecord("g-same-day", retry1.submittedAt! + 3600_000, true);
  const afterSameDay = computeGuestReviewItems([missed, retry1, sameDay], new Set(), retry1.submittedAt! + 3 * day);
  assert.equal(afterSameDay.length, 1);
  assert.equal(afterSameDay[0].dueAt, retry1.submittedAt! + 3 * day,
    "same-day repeat correct does not skip 3-day interval");

  // Second correct after 3-day due time passes advances to +7d
  const retry2 = makeRecord("g-retry2", retry1.submittedAt! + 3 * day + 1000, true);
  assert.deepEqual(computeGuestReviewItems([missed, retry1, sameDay, retry2], new Set(), retry2.submittedAt! + 6 * day), [],
    "second correct after 3d schedules 7 days out");
  const dueAt7d = computeGuestReviewItems([missed, retry1, sameDay, retry2], new Set(), retry2.submittedAt! + 7 * day);
  assert.equal(dueAt7d.length, 1);
  assert.equal(dueAt7d[0].dueAt, retry2.submittedAt! + 7 * day);

  // Flag-only never-missed question keeps flag-only dueAt, does not inflate streak, and clears on unflag
  const flaggedCorrect1 = makeRecord("g-flag1", t0, true, [q.id]);
  const flaggedCorrect2 = makeRecord("g-flag2", t0 + 3600_000, true, [q.id]);
  const flaggedItems = computeGuestReviewItems([flaggedCorrect1, flaggedCorrect2], new Set([q.id]), t0 + 2 * 3600_000);
  assert.equal(flaggedItems.length, 1);
  assert.equal(flaggedItems[0].flagged, true);
  assert.equal(flaggedItems[0].dueAt, t0, "flag-only correct retry preserves flag-only dueAt without advancing");
  assert.deepEqual(computeGuestReviewItems([flaggedCorrect1, flaggedCorrect2], new Set(), t0 + 2 * 3600_000), [],
    "unflagging flag-only question clears its due time");

  // Guest/server parity: due-drill answers use correct +1d wrong / +3d correct transitions.
  // Both the persisted marker and the legacy title identify due drills.
  const dueWrong = makeRecord("g-due-wrong", t0, false, [], dueDrillTitle, true);
  const dueWrongItem = computeGuestReviewItems([dueWrong], new Set(), t0 + 1000);
  assert.equal(dueWrongItem.length, 1);
  assert.equal(dueWrongItem[0].missed, true);
  assert.equal(dueWrongItem[0].dueAt, t0 + day, "due drill wrong answer schedules +1d instead of staying immediately due");
  assert.equal(computeGuestReviewItems([makeRecord("g-due-legacy", t0, false, [], dueDrillTitle)], new Set(), t0 + 1000)[0].dueAt,
    t0 + day, "legacy 'Due review drill' title schedules wrong answer +1d");
  assert.equal(computeGuestReviewItems([makeRecord("g-due-marker", t0, false, [], "Review drill", true)], new Set(), t0 + 1000)[0].dueAt,
    t0 + day, "explicit dueDrill marker schedules wrong answer +1d without title");

  // First correct answer in a due drill schedules +3d; correct retry of a miss clears it and schedules +3d.
  const freshDueCorrect = makeRecord("g-due-fresh", t0, true, [], dueDrillTitle, true);
  assert.deepEqual(computeGuestReviewItems([freshDueCorrect], new Set(), t0 + 1000), [],
    "first due-drill correct is not immediately due");
  assert.equal(computeGuestReviewItems([freshDueCorrect], new Set(), t0 + 3 * day)[0].dueAt, t0 + 3 * day,
    "first due-drill correct schedules +3d");

  const dueMiss = makeRecord("g-due-miss", t0, false);
  const dueRetry = makeRecord("g-due-retry", t0 + 3600_000, true, [], dueDrillTitle, true);
  assert.deepEqual(computeGuestReviewItems([dueMiss, dueRetry], new Set(), dueRetry.submittedAt! + 1000), [],
    "due-drill correct retry clears missed and is not immediately due");
  const dueRetry3d = computeGuestReviewItems([dueMiss, dueRetry], new Set(), dueRetry.submittedAt! + 3 * day);
  assert.equal(dueRetry3d.length, 1);
  assert.equal(dueRetry3d[0].missed, false);
  assert.equal(dueRetry3d[0].dueAt, dueRetry.submittedAt! + 3 * day,
    "due-drill correct retry schedules +3d");

  // Same-day repeat correct in a due drill before the 3-day due date preserves the schedule.
  const dueSameDay = makeRecord("g-due-same-day", dueRetry.submittedAt! + 3600_000, true, [], dueDrillTitle, true);
  const dueSameDayItems = computeGuestReviewItems([dueMiss, dueRetry, dueSameDay], new Set(), dueRetry.submittedAt! + 3 * day);
  assert.equal(dueSameDayItems.length, 1);
  assert.equal(dueSameDayItems[0].dueAt, dueRetry.submittedAt! + 3 * day,
    "same-day repeat due-drill correct does not skip the 3-day interval");

  // Correct flag-only due item advances +3d; unflagging after the advance still keeps the schedule.
  const flagSeed = makeRecord("g-flag-seed", t0, true, [q.id]);
  const dueFlagCorrect = makeRecord("g-due-flag-correct", t0 + 3600_000, true, [], dueDrillTitle, true);
  const afterFlagDue = computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set([q.id]), dueFlagCorrect.submittedAt! + 1000);
  assert.equal(afterFlagDue.length, 1);
  assert.equal(afterFlagDue[0].flagged, true);
  assert.equal(afterFlagDue[0].missed, false);
  assert.equal(afterFlagDue[0].dueAt, dueFlagCorrect.submittedAt! + 3 * day,
    "correct flag-only due item advances +3d");
  assert.deepEqual(computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set(), dueFlagCorrect.submittedAt! + 1000), [],
    "unflagging an advanced flag-only item clears it until its scheduled due time");
  const afterFlagDue3d = computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set(), dueFlagCorrect.submittedAt! + 3 * day);
  assert.equal(afterFlagDue3d.length, 1);
  assert.equal(afterFlagDue3d[0].dueAt, dueFlagCorrect.submittedAt! + 3 * day,
    "unflagging does not change the advanced due time");
}

console.log("Guest quick-drill and calculation checks passed.");
