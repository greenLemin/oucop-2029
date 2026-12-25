import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { courses, drillPool, findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill, calculationDrillCapabilities } from "../lib/finals/calculation-templates";
import { calculationObjectives } from "../lib/finals/custom-capabilities";
import { finalObjectives } from "../lib/finals/final-scope";
import { guestDrillPool, selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import {
  acknowledgeGuestAIImports,
  acknowledgeGuestAIArtifact,
  acknowledgeUnchangedGuestAttempts,
  acknowledgeUnchangedGuestDrills,
  clearGuestBrowserData,
  computeGuestCourseReadiness,
  computeGuestReviewItems,
  exportGuestAIImports,
  exportGuestAttempts,
  exportGuestBrowserData,
  exportGuestDrillAttempts,
  exportGuestMergeSnapshot,
  getGuestAttempt,
  guestCourseReadiness,
  guestDashboard,
  guestReadinessProjection,
  putGuestAI,
  reconcileGuestPreset,
  reviewItems,
  startGuestAIExam,
  startGuestAttempt,
  startGuestDrill,
  updateGuestAttempt,
  verifyGuestAttempt,
} from "../lib/finals/guest-store";
import type { GuestReadinessProjection, GuestRecord, GuestReviewFlagRecord, GuestReviewItem } from "../lib/finals/guest-store";
import type { Answer, Question } from "../lib/finals/types";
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

  // Readiness due count aligns with server launcherReadiness: only due_at <= now.
  const projection = guestReadinessProjection;
  const assertDueParity = (records: GuestRecord[], flags: Set<string>, now: number) => {
    const reviewDue = computeGuestReviewItems(records, flags, now)
      .filter((item) => item.dueAt !== undefined && item.dueAt <= now).length;
    const readiness = computeGuestCourseReadiness(records.map(projection), now);
    assert.equal(readiness?.due ?? 0, reviewDue,
      "guest readiness due count matches dueAt <= now review semantics");
  };
  assert.deepEqual(computeGuestCourseReadiness([projection(missed)], t0 + 1000), { due: 1, latestPercent: 0 });
  assert.deepEqual(computeGuestCourseReadiness([projection(missed), projection(retry1)], retry1.submittedAt! + 1000),
    { due: 0, latestPercent: 100 }, "latest percent remains while due count is zero");
  assert.deepEqual(computeGuestCourseReadiness([projection(missed), projection(retry1)], retry1.submittedAt! + 3 * day),
    { due: 1, latestPercent: 100 });
  assert.deepEqual(computeGuestCourseReadiness([projection(dueWrong)], t0 + 1000),
    { due: 0, latestPercent: 0 }, "future missed due-drill is not due yet");
  assert.deepEqual(computeGuestCourseReadiness([projection(dueWrong)], t0 + day),
    { due: 1, latestPercent: 0 }, "missed due-drill becomes due at +1d");
  const flaggedFutureNow = dueFlagCorrect.submittedAt! + 1000;
  assert.equal(computeGuestReviewItems([flagSeed, dueFlagCorrect], new Set([q.id]), flaggedFutureNow).length, 1,
    "future flagged item still appears in the review queue");
  assert.deepEqual(
    computeGuestCourseReadiness([projection(flagSeed), projection(dueFlagCorrect)], flaggedFutureNow),
    { due: 0, latestPercent: 100 },
    "flagged item with a future dueAt is not counted as due",
  );
  assert.deepEqual(
    computeGuestCourseReadiness([projection(flagSeed), projection(dueFlagCorrect)], dueFlagCorrect.submittedAt! + 3 * day),
    { due: 1, latestPercent: 100 },
    "flagged item becomes due once its dueAt passes",
  );
  assertDueParity([missed], new Set(), t0 + 1000);
  assertDueParity([missed, retry1], new Set(), retry1.submittedAt! + 1000);
  assertDueParity([missed, retry1], new Set(), retry1.submittedAt! + 3 * day);
  assertDueParity([dueWrong], new Set(), t0 + 1000);
  assertDueParity([dueWrong], new Set(), t0 + day);
  assertDueParity([flagSeed, dueFlagCorrect], new Set([q.id]), flaggedFutureNow);
  assertDueParity([flagSeed, dueFlagCorrect], new Set([q.id]), dueFlagCorrect.submittedAt! + 3 * day);

  // Server latest-percent tie breaker is submitted_at DESC, id DESC.
  const tieA = makeRecord("g-tie-a", t0 + 10, true);
  const tieB = makeRecord("g-tie-b", t0 + 10, false);
  assert.equal(computeGuestCourseReadiness([projection(tieA), projection(tieB)], t0 + 20)?.latestPercent, 0,
    "latest attempts with equal submittedAt break ties by descending id");

  // Written-question grading flows through production field/correctness logic.
  const writtenQuestion: Question = {
    id: "g-written", number: 1, stem: "Dose?", options: [],
    fields: [{ id: "dose", label: "Dose", unit: "mg", expected: "50", decimals: 0 }],
    answerText: "50", rationale: "Written dose.", objectiveIds: [], sources: [],
  };
  const makeWritten = (id: string, dose: string): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title: "Quick drill", mode: "study",
    createdAt: t0 - 1000, updatedAt: t0, deadline: null, submittedAt: t0,
    answers: { [writtenQuestion.id]: { dose } }, flags: [], checked: [writtenQuestion.id], cursor: 0,
    questions: [writtenQuestion],
  });
  const writtenCorrect = makeWritten("g-written-correct", "50");
  const writtenWrong = makeWritten("g-written-wrong", "40");
  assert.equal(guestReadinessProjection(writtenCorrect).questions[0].correct, true,
    "readiness projection uses production written field grading for correct answers");
  assert.equal(guestReadinessProjection(writtenWrong).questions[0].correct, false,
    "readiness projection uses production written field grading for wrong answers");
  assert.deepEqual(computeGuestCourseReadiness([projection(writtenCorrect)], t0 + 1000), { due: 0, latestPercent: 100 });
  assert.deepEqual(computeGuestCourseReadiness([projection(writtenWrong)], t0 + 1000), { due: 1, latestPercent: 0 });
  assertDueParity([writtenCorrect], new Set(), t0 + 1000);
  assertDueParity([writtenWrong], new Set(), t0 + 1000);

  // reviewItems export parity, unsubmitted draft exclusion, duplicate question IDs in one attempt, and sort order
  const draftRecord: GuestRecord = {
    ...makeRecord("g-draft", t0 + 5000, false),
    submittedAt: null,
  };
  assert.deepEqual(
    reviewItems([missed, draftRecord], new Set(), t0 + 1000),
    computeGuestReviewItems([missed], new Set(), t0 + 1000),
    "reviewItems matches computeGuestReviewItems and ignores unsubmitted drafts",
  );

  // Duplicate question IDs within one attempt are deduplicated per attempt
  const duplicateInAttempt: GuestRecord = {
    ...makeRecord("g-dup-in-attempt", t0 + 3600_000, true),
    questions: [q, q],
  };
  const afterDupRetry = reviewItems([missed, duplicateInAttempt], new Set(), duplicateInAttempt.submittedAt! + 3 * day);
  assert.equal(afterDupRetry.length, 1, "duplicate question IDs in one attempt produce a single review item");
  assert.equal(afterDupRetry[0].dueAt, duplicateInAttempt.submittedAt! + 3 * day,
    "duplicate question IDs in one attempt do not double-advance the streak");
  assertDueParity([missed, duplicateInAttempt], new Set(), duplicateInAttempt.submittedAt! + 3 * day);

  // Flag-first, then descending updatedAt sort order
  const mcQuestions = all.filter((item) => Boolean(item.answer)).slice(0, 4);
  assert.equal(mcQuestions.length, 4, "at least four multiple-choice questions exist for sort-order check");
  const [qOldFlag, qNewFlag, qOldMiss, qNewMiss] = mcQuestions;
  const wrongOf = (item: Question) => (item.answer === "A" ? "B" : "A");
  const makeMulti = (id: string, submittedAt: number, question: Question, correct: boolean, flags: string[] = []): GuestRecord => ({
    id, course: course.id, version: null, kind: "drill", title: "Quick drill", mode: "study",
    createdAt: submittedAt - 1000, updatedAt: submittedAt, deadline: null, submittedAt,
    answers: { [question.id]: correct ? question.answer! : wrongOf(question) },
    flags, checked: [question.id], cursor: 0, questions: [question],
  });
  const sortedItems = reviewItems(
    [
      makeMulti("s-old-flag", t0 + 1000, qOldFlag, true, [qOldFlag.id]),
      makeMulti("s-new-miss", t0 + 4000, qNewMiss, false),
      makeMulti("s-new-flag", t0 + 3000, qNewFlag, true, [qNewFlag.id]),
      makeMulti("s-old-miss", t0 + 2000, qOldMiss, false),
    ],
    new Set([qOldFlag.id, qNewFlag.id]),
    t0 + 5000,
  );
  assert.deepEqual(
    sortedItems.map(({ question }) => question.id),
    [qNewFlag.id, qOldFlag.id, qNewMiss.id, qOldMiss.id],
    "reviewItems sorts flagged items first, then by descending updatedAt",
  );

  // Scaling regression benchmark: 40 submitted attempts from pharmaceutical-care-i-health-module.json
  const careModule = JSON.parse(
    readFileSync(new URL("../data/pharmaceutical-care-i-health-module.json", import.meta.url), "utf8"),
  ) as { exams: Record<string, Question[]> };
  const careVersions = Object.keys(careModule.exams);
  assert.ok(careVersions.length > 0, "pharmaceutical-care-i-health-module exams exist");
  const buildCareAttempts = (count: number): GuestRecord[] =>
    Array.from({ length: count }, (_, index) => {
      const version = careVersions[index % careVersions.length]!;
      const questions = careModule.exams[version]!;
      const answers: Record<string, Answer> = {};
      for (let qIndex = 0; qIndex < questions.length; qIndex++) {
        const item = questions[qIndex]!;
        if (!item.answer) continue;
        answers[item.id] = (index + qIndex) % 3 === 0 ? wrongOf(item) : item.answer;
      }
      const submittedAt = t0 + index * day;
      return {
        id: `care-attempt-${index}`,
        course: "pharmaceutical-care-i-health-module",
        version,
        kind: "premade",
        mode: "exam",
        createdAt: submittedAt - 1000,
        updatedAt: submittedAt,
        deadline: null,
        submittedAt,
        answers,
        flags: index % 4 === 0 ? [questions[0]!.id] : [],
        checked: [],
        cursor: 0,
        questions,
      };
    });
  const care40 = buildCareAttempts(40);
  const care40Flags = new Set(care40.flatMap(({ flags }) => flags));
  const careNow = t0 + 40 * day + 1000;
  // Warm up JIT before timing
  for (let i = 0; i < 3; i++) reviewItems(care40, care40Flags, careNow);
  const benchStart = performance.now();
  const careResult = reviewItems(care40, care40Flags, careNow);
  const careElapsedMs = performance.now() - benchStart;
  assert.ok(careResult.length > 0, "40-attempt benchmark produces review items");
  for (let i = 1; i < careResult.length; i++) {
    const prev = careResult[i - 1]!;
    const curr = careResult[i]!;
    assert.ok(
      Number(prev.flagged) > Number(curr.flagged)
        || (prev.flagged === curr.flagged && prev.updatedAt >= curr.updatedAt),
      "40-attempt benchmark output maintains flag-first descending updatedAt order",
    );
  }
  assert.ok(careElapsedMs < 50, `40-attempt reviewItems completed in ${careElapsedMs.toFixed(2)}ms (< 50ms budget)`);
}

// Schema-versioned IndexedDB test double with cursor/error injection for readiness tests.
type FakeEvent = { preventDefault: () => void; stopPropagation: () => void };
const fakeEvent = (): FakeEvent => ({ preventDefault() {}, stopPropagation() {} });
type FakeHandler = ((event: FakeEvent) => void) | null;

class FakeRequest<T = unknown> {
  result!: T;
  error: Error | null = null;
  onsuccess: FakeHandler = null;
  onerror: FakeHandler = null;
  onupgradeneeded: (() => void) | null = null;
  onblocked: (() => void) | null = null;
  transaction: FakeTransaction | null = null;
}

type FakeControls = {
  openCursorErrors: number;
  openCursorRequestErrors: number;
  getAllErrors: number;
};
type FakeKeyPath = string | string[];

function fakeKeys(row: Record<string, unknown>, keyPath: FakeKeyPath): unknown {
  return Array.isArray(keyPath) ? keyPath.map((key) => row[key]) : row[keyPath];
}
function fakeKeyString(row: Record<string, unknown>, keyPath: FakeKeyPath): string {
  const value = fakeKeys(row, keyPath);
  return Array.isArray(value) ? value.map(String).join("\u0000") : String(value);
}
function fakeCompareKeys(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

class FakeStore {
  readonly data = new Map<string, Record<string, unknown>>();
  readonly indexes = new Map<string, FakeKeyPath>();
  readonly indexNames: { contains: (name: string) => boolean };
  readonly keyPath: string;
  constructor(keyPath = "id") {
    this.keyPath = keyPath;
    this.indexNames = { contains: (name: string) => this.indexes.has(name) };
  }
  createIndex(name: string, keyPath: FakeKeyPath) {
    this.indexes.set(name, keyPath);
  }
}

class FakeTransaction {
  error: Error | null = null;
  oncomplete: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  private pending = 0;
  private scheduled = false;
  private completed = false;
  constructor(
    private readonly stores: Map<string, FakeStore>,
    private readonly controls: FakeControls,
  ) {}

  objectStore(name: string) {
    const store = this.stores.get(name);
    if (!store) throw new Error(`Missing store ${name}`);
    return new FakeObjectStoreView(store, this, this.controls);
  }
  begin() {
    this.pending += 1;
    this.scheduled = false;
  }
  finish() {
    this.pending -= 1;
    if (this.pending <= 0) this.scheduleComplete();
  }
  private scheduleComplete() {
    if (this.pending > 0 || this.scheduled || this.completed) return;
    this.scheduled = true;
    queueMicrotask(() => {
      if (this.pending > 0) {
        this.scheduled = false;
        return;
      }
      this.completed = true;
      if (!this.error) this.oncomplete?.();
    });
  }
  arm() {
    this.scheduleComplete();
  }
  enqueue<T>(fn: () => T): FakeRequest<T> {
    const req = new FakeRequest<T>();
    this.begin();
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.(fakeEvent());
      } catch (err) {
        req.error = err instanceof Error ? err : new Error(String(err));
        this.error = req.error;
        req.onerror?.(fakeEvent());
      } finally {
        this.finish();
      }
    });
    return req;
  }
  failedRequest<T>(error: Error): FakeRequest<T> {
    const req = new FakeRequest<T>();
    this.begin();
    queueMicrotask(() => {
      req.error = error;
      req.onerror?.(fakeEvent());
      this.finish();
    });
    return req;
  }
}

class FakeObjectStoreView {
  constructor(
    private readonly store: FakeStore,
    private readonly tx: FakeTransaction,
    private readonly controls: FakeControls,
  ) {}
  get indexNames() { return this.store.indexNames; }
  createIndex(name: string, keyPath: FakeKeyPath) { this.store.createIndex(name, keyPath); }
  get(key: string | number) {
    return this.tx.enqueue(() => {
      const value = this.store.data.get(String(key));
      return value === undefined ? undefined : structuredClone(value);
    });
  }
  getAll() {
    if (this.controls.getAllErrors > 0) {
      this.controls.getAllErrors -= 1;
      return this.tx.failedRequest<Record<string, unknown>[]>(new DOMException("getAll failed", "UnknownError"));
    }
    return this.tx.enqueue(() => [...this.store.data.values()].map((value) => structuredClone(value)));
  }
  add(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = fakeKeyString(value, this.store.keyPath);
      if (this.store.data.has(key)) throw new Error(`Key ${key} already exists`);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }
  put(value: Record<string, unknown>) {
    return this.tx.enqueue(() => {
      const key = fakeKeyString(value, this.store.keyPath);
      this.store.data.set(key, structuredClone(value));
      return key;
    });
  }
  delete(key: string | number) {
    return this.tx.enqueue(() => {
      this.store.data.delete(String(key));
      return undefined;
    });
  }
  clear() {
    return this.tx.enqueue(() => {
      this.store.data.clear();
      return undefined;
    });
  }
  openCursor(query?: unknown, direction: "next" | "prev" = "next") {
    if (this.controls.openCursorErrors > 0) {
      this.controls.openCursorErrors -= 1;
      throw new DOMException("Cursor failed", "UnknownError");
    }
    if (this.controls.openCursorRequestErrors > 0) {
      this.controls.openCursorRequestErrors -= 1;
      return this.tx.failedRequest<FakeCursor | null>(new DOMException("Cursor request failed", "UnknownError"));
    }
    const entries = [...this.store.data.entries()]
      .filter(([, value]) => query === undefined || query === null || fakeKeyString(value, this.store.keyPath) === String(query))
      .sort(([, a], [, b]) => fakeCompareKeys(fakeKeys(a, this.store.keyPath), fakeKeys(b, this.store.keyPath)));
    return this.cursorRequest(entries.map(([key, value]) => ({ key, value })), direction);
  }
  cursorRequest(entries: Array<{ key: unknown; value: Record<string, unknown> }>, direction: "next" | "prev") {
    const req = new FakeRequest<FakeCursor | null>();
    this.tx.begin();
    let index = direction === "prev" ? entries.length - 1 : 0;
    const step = () => {
      try {
        if (index < 0 || index >= entries.length) {
          req.result = null;
          req.onsuccess?.(fakeEvent());
          this.tx.finish();
          return;
        }
        const entry = entries[index]!;
        let continued = false;
        const cursor: FakeCursor = {
          key: entry.key,
          value: structuredClone(entry.value),
          continue: () => {
            if (continued) return;
            continued = true;
            index += direction === "prev" ? -1 : 1;
            queueMicrotask(step);
          },
        };
        req.result = cursor;
        req.onsuccess?.(fakeEvent());
        if (!continued) this.tx.finish();
      } catch (error) {
        req.error = error instanceof Error ? error : new Error(String(error));
        req.onerror?.(fakeEvent());
        this.tx.finish();
      }
    };
    queueMicrotask(step);
    return req;
  }
  index(name: string) {
    const keyPath = this.store.indexes.get(name);
    if (!keyPath) throw new Error(`Missing index ${name}`);
    const rows = () => [...this.store.data.values()];
    return {
      getAll: (query?: unknown) =>
        this.tx.enqueue(() =>
          rows()
            .filter((row) => {
              if (query === undefined || query === null) return true;
              const value = fakeKeys(row, keyPath);
              if (Array.isArray(value)) return value.map(String).join("\u0000") === String(query);
              return value === query;
            })
            .map((row) => structuredClone(row)),
        ),
      openCursor: (query?: unknown, direction: "next" | "prev" = "next") => {
        if (this.controls.openCursorErrors > 0) {
          this.controls.openCursorErrors -= 1;
          throw new DOMException("Cursor failed", "UnknownError");
        }
        if (this.controls.openCursorRequestErrors > 0) {
          this.controls.openCursorRequestErrors -= 1;
          return this.tx.failedRequest<FakeCursor | null>(new DOMException("Cursor request failed", "UnknownError"));
        }
        const entries = rows()
          .filter((row) => {
            if (query === undefined || query === null) return true;
            const value = fakeKeys(row, keyPath);
            if (Array.isArray(value)) return value.map(String).join("\u0000") === String(query);
            return value === query;
          })
          .map((row) => ({ key: Array.isArray(fakeKeys(row, keyPath)) ? fakeKeyString(row, keyPath) : fakeKeys(row, keyPath), value: row }))
          .sort((a, b) => fakeCompareKeys(a.key, b.key));
        return this.cursorRequest(entries, direction);
      },
    };
  }
}

type FakeCursor = {
  key: unknown;
  value: Record<string, unknown>;
  continue: () => void;
};

class FakeDatabase {
  version = 0;
  readonly stores = new Map<string, FakeStore>();
  readonly objectStoreNames: { contains: (name: string) => boolean };
  constructor(private readonly controls: FakeControls) {
    this.objectStoreNames = { contains: (name: string) => this.stores.has(name) };
  }
  createObjectStore(name: string, options: { keyPath?: string } = {}) {
    const store = new FakeStore(options.keyPath ?? "id");
    this.stores.set(name, store);
    return store;
  }
  transaction() {
    return new FakeTransaction(this.stores, this.controls);
  }
  close() {}
}

function createFakeIndexedDB() {
  const databases = new Map<string, FakeDatabase>();
  const controls: FakeControls = { openCursorErrors: 0, openCursorRequestErrors: 0, getAllErrors: 0 };
  const indexedDB = {
    open(name: string, requestedVersion = 1) {
      const req = new FakeRequest<FakeDatabase>();
      queueMicrotask(() => {
        let db = databases.get(name);
        const version = requestedVersion;
        if (db && version < db.version) {
          req.error = new Error(`Version ${version} is lower than existing ${db.version}`);
          req.onerror?.(fakeEvent());
          return;
        }
        const isNew = !db;
        if (!db) {
          db = new FakeDatabase(controls);
          databases.set(name, db);
        }
        const needsUpgrade = isNew || version > db.version;
        req.result = db;
        if (!needsUpgrade) {
          req.onsuccess?.(fakeEvent());
          return;
        }
        db.version = version;
        const tx = new FakeTransaction(db.stores, controls);
        req.transaction = tx;
        try {
          req.onupgradeneeded?.();
        } catch (error) {
          req.error = error instanceof Error ? error : new Error(String(error));
          req.onerror?.(fakeEvent());
          return;
        }
        tx.oncomplete = () => req.onsuccess?.(fakeEvent());
        tx.onerror = () => {
          req.error = tx.error ?? new Error("Upgrade failed");
          req.onerror?.(fakeEvent());
        };
        tx.onabort = tx.onerror;
        tx.arm();
      });
      return req;
    },
  };
  return { indexedDB, databases, controls };
}

const previousIndexedDB = (globalThis as unknown as { indexedDB?: unknown }).indexedDB;
function installFakeIndexedDB(fake: ReturnType<typeof createFakeIndexedDB>) {
  (globalThis as unknown as { indexedDB: unknown }).indexedDB = fake.indexedDB;
  return fake;
}
function restoreIndexedDB() {
  (globalThis as unknown as { indexedDB?: unknown }).indexedDB = previousIndexedDB;
}

function prepareV4Database(fake: ReturnType<typeof createFakeIndexedDB>): Promise<FakeDatabase> {
  return new Promise((resolve, reject) => {
    const req = fake.indexedDB.open("p2-finals-guest-v1", 4);
    req.onupgradeneeded = () => {
      const db = req.result;
      const attempts = db.createObjectStore("attempts", { keyPath: "id" });
      attempts.createIndex("course", "course");
      attempts.createIndex("updatedAt", "updatedAt");
      attempts.createIndex("guestAIId", "guestAIId");
      for (const name of ["guest-ai", "guest-tutor"]) {
        const store = db.createObjectStore(name, { keyPath: "id" });
        store.createIndex("course", "course");
        store.createIndex("updatedAt", "updatedAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function prepareV5Database(fake: ReturnType<typeof createFakeIndexedDB>): Promise<FakeDatabase> {
  return new Promise((resolve, reject) => {
    const req = fake.indexedDB.open("p2-finals-guest-v1", 5);
    req.onupgradeneeded = () => {
      const db = req.result;
      const attempts = db.createObjectStore("attempts", { keyPath: "id" });
      attempts.createIndex("course", "course");
      attempts.createIndex("updatedAt", "updatedAt");
      attempts.createIndex("guestAIId", "guestAIId");
      for (const name of ["guest-ai", "guest-tutor"]) {
        const store = db.createObjectStore(name, { keyPath: "id" });
        store.createIndex("course", "course");
        store.createIndex("updatedAt", "updatedAt");
      }
      const readiness = db.createObjectStore("guest-readiness", { keyPath: "id" });
      readiness.createIndex("course", "course");
      db.createObjectStore("guest-readiness-meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function putRaw(fake: ReturnType<typeof createFakeIndexedDB>, storeName: string, values: Record<string, unknown>[]) {
  return new Promise<void>((resolve, reject) => {
    const db = fake.databases.get("p2-finals-guest-v1");
    if (!db) return reject(new Error("missing fake database"));
    const tx = db.transaction();
    const store = tx.objectStore(storeName);
    for (const value of values) store.put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.arm();
  });
}
function pause() {
  return new Promise<void>((resolve) => queueMicrotask(resolve));
}

// 1. Real v4 -> v5 upgrade backfills legacy projections including written grading, idempotently.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const choiceQuestion = all.find((item) => Boolean(item.answer))!;
    const wrongChoice = choiceQuestion.answer === "A" ? "B" : "A";
    const writtenQuestion: Question = {
      id: "legacy-written", number: 2, stem: "Dose?", options: [],
      fields: [{ id: "dose", label: "Dose", unit: "mg", expected: "50", decimals: 0 }],
      answerText: "50", rationale: "Written dose.", objectiveIds: [], sources: [],
    };
    const legacySubmitted: GuestRecord = {
      id: "v4-submitted", course: course.id, version: null, kind: "drill", title: "Legacy drill", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [choiceQuestion.id]: wrongChoice, [writtenQuestion.id]: { dose: "50" } },
      flags: [], checked: [choiceQuestion.id, writtenQuestion.id], cursor: 0,
      questions: [choiceQuestion, writtenQuestion],
    };
    const legacyDraft: GuestRecord = {
      id: "v4-draft", course: course.id, version: null, kind: "drill", title: "Draft", mode: "study",
      createdAt: 500, updatedAt: 500, deadline: null, submittedAt: null,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [choiceQuestion],
    };
    await putRaw(fake, "attempts", [legacySubmitted as unknown as Record<string, unknown>, legacyDraft as unknown as Record<string, unknown>]);
    const expected = { due: 1, latestPercent: 50 };
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "v4 to v5 upgrade backfills readiness from legacy attempts");
    const upgraded = fake.databases.get("p2-finals-guest-v1")!;
    assert.equal(upgraded.version, 6, "readiness migration upgrades to schema v6");
    assert.ok(upgraded.stores.has("guest-review-flags"), "migration creates guest-review-flags store");
    const readinessStore = upgraded.stores.get("guest-readiness")!;
    assert.equal(readinessStore.data.size, 1, "only submitted legacy attempts are projected");
    const saved = [...readinessStore.data.values()][0] as unknown as GuestReadinessProjection;
    assert.deepEqual(saved.questions.map(({ correct }) => correct), [false, true],
      "legacy backfill uses production written-question grading");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "repeated readiness reads are idempotent");
    assert.equal(readinessStore.data.size, 1, "backfill does not duplicate projections");
    assert.equal(upgraded.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "successful backfill records completion marker");
  } finally {
    restoreIndexedDB();
  }
}

// 2. Submitted review flag overrides stay separate from attempts and readiness projections.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const wrong = q.answer === "A" ? "B" : "A";
    const emptyBanks = { revisions: null, load: async () => { throw new Error("unused"); } };
    const a = await startGuestDrill(course.id, "Flag A", [q]);
    await updateGuestAttempt(course.id, a.id, { qid: q.id, answer: q.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, a.id, { submit: true }, course.data.objectives);
    const b = await startGuestDrill(course.id, "Flag B", [q]);
    await updateGuestAttempt(course.id, b.id, { qid: q.id, answer: wrong }, course.data.objectives);
    await updateGuestAttempt(course.id, b.id, { submit: true }, course.data.objectives);

    const db = fake.databases.get("p2-finals-guest-v1")!;
    const attemptsStore = db.stores.get("attempts")!;
    const readinessStore = db.stores.get("guest-readiness")!;
    const flagStore = db.stores.get("guest-review-flags")!;
    const attemptOf = (id: string) => attemptsStore.data.get(id) as unknown as GuestRecord;
    const projectionFlagsOf = (id: string) => (readinessStore.data.get(id) as unknown as GuestReadinessProjection).flags;
    const originalUpdatedA = attemptOf(a.id).updatedAt;
    const originalUpdatedB = attemptOf(b.id).updatedAt;
    assert.deepEqual(projectionFlagsOf(a.id), []);
    assert.deepEqual(projectionFlagsOf(b.id), []);

    const flaggedA = await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: true }, course.data.objectives);
    assert.deepEqual(flaggedA?.flags, [q.id], "updateGuestAttempt overlays the flag override onto the returned attempt");
    assert.deepEqual(attemptOf(a.id).flags, [], "flagging a submitted attempt does not mutate attempts.flags");
    assert.deepEqual(attemptOf(b.id).flags, [], "flagging a submitted attempt does not mutate other attempts.flags");
    assert.equal(attemptOf(a.id).updatedAt, originalUpdatedA, "flagging does not mutate source updatedAt");
    assert.equal(attemptOf(b.id).updatedAt, originalUpdatedB, "flagging does not mutate other attempt updatedAt");
    assert.deepEqual(projectionFlagsOf(a.id), [], "flagging does not rewrite guest-readiness source projection");
    assert.deepEqual(projectionFlagsOf(b.id), [], "flagging does not rewrite other guest-readiness projections");
    assert.equal(flagStore.data.size, 1, "flag override is stored in guest-review-flags");
    const savedFlag = [...flagStore.data.values()][0] as unknown as GuestReviewFlagRecord;
    assert.equal(savedFlag.course, course.id);
    assert.equal(savedFlag.questionId, q.id);
    assert.equal(savedFlag.flagged, true);
    assert.deepEqual((await getGuestAttempt(course.id, a.id, course.data.objectives, emptyBanks))?.flags, [q.id],
      "getGuestAttempt overlays flag override on source submitted attempt");
    assert.deepEqual((await getGuestAttempt(course.id, b.id, course.data.objectives, emptyBanks))?.flags, [q.id],
      "getGuestAttempt overlays flag override on other submitted attempts containing the question");

    const unflaggedA = await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: false }, course.data.objectives);
    assert.deepEqual(unflaggedA?.flags, [], "unflagging overlays false on updateGuestAttempt");
    assert.deepEqual((await getGuestAttempt(course.id, b.id, course.data.objectives, emptyBanks))?.flags, [],
      "unflagging overlays false on other submitted attempts");
    assert.equal(attemptOf(a.id).updatedAt, originalUpdatedA);
    assert.equal(attemptOf(b.id).updatedAt, originalUpdatedB);
  } finally {
    restoreIndexedDB();
  }
}

// 2b. Preserved updatedAt ordering, Date.now() dueAt scheduling, unflag/re-flag, draft isolation, and export authenticity.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const [q1, q2] = all.filter((item) => Boolean(item.answer));
    assert.ok(q1 && q2 && q1.id !== q2.id, "two choice questions exist");
    const emptyBanks = { revisions: null, load: async () => { throw new Error("unused"); } };
    const oldTime = Date.now() - 14 * 86_400_000;
    const newerTime = Date.now() - 2 * 86_400_000;

    // Seed two historical submitted drills (older with q1 correct, newer with q2 correct & flagged at submission).
    await prepareV5Database(fake);
    const olderAttempt: GuestRecord = {
      id: "older-attempt", course: course.id, version: null, kind: "drill", title: "Older drill", mode: "study",
      createdAt: oldTime - 1000, updatedAt: oldTime, deadline: null, submittedAt: oldTime,
      answers: { [q1.id]: q1.answer! }, flags: [], checked: [q1.id], cursor: 0, questions: [q1],
    };
    const newerAttempt: GuestRecord = {
      id: "newer-attempt", course: course.id, version: null, kind: "drill", title: "Newer drill", mode: "study",
      createdAt: newerTime - 1000, updatedAt: newerTime, deadline: null, submittedAt: newerTime,
      answers: { [q2.id]: q2.answer! }, flags: [q2.id], checked: [q2.id], cursor: 0, questions: [q2],
    };
    await putRaw(fake, "attempts", [
      olderAttempt as unknown as Record<string, unknown>,
      newerAttempt as unknown as Record<string, unknown>,
    ]);
    await putRaw(fake, "guest-readiness", [
      guestReadinessProjection(olderAttempt) as unknown as Record<string, unknown>,
      guestReadinessProjection(newerAttempt) as unknown as Record<string, unknown>,
    ]);
    await putRaw(fake, "guest-readiness-meta", [{ key: "backfill", complete: true }]);

    // v5 -> v6 upgrade preserves legacy submission-time flags with an empty guest-review-flags store.
    const initialDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    const db = fake.databases.get("p2-finals-guest-v1")!;
    assert.equal(db.version, 6, "v5 database upgrades to v6");
    assert.equal(db.stores.get("guest-review-flags")!.data.size, 0, "v5 -> v6 starts with empty guest-review-flags");
    assert.deepEqual(initialDash.attempts.map(({ id }) => id), ["newer-attempt", "older-attempt"],
      "Recent Attempts starts sorted newest first");
    assert.deepEqual(initialDash.review.map(({ question }) => question.id), [q2.id],
      "legacy submission-time flag remains active after v5 -> v6 upgrade");
    assert.equal(initialDash.review[0]!.dueAt, newerTime, "legacy submission-time flag keeps its submission dueAt");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 100 } });

    // Post-submission flagging on the older attempt must preserve Recent Attempts order and set dueAt ~ Date.now().
    const beforeFlag = Date.now();
    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const afterFlag = Date.now();
    const afterFlagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.deepEqual(afterFlagDash.attempts.map(({ id }) => id), ["newer-attempt", "older-attempt"],
      "flagging an older submitted attempt preserves Recent Attempts updatedAt ordering");
    const q1Review = afterFlagDash.review.find(({ question }) => question.id === q1.id);
    assert.ok(q1Review && q1Review.flagged, "post-submission flag appears in guestDashboard review");
    assert.ok(q1Review.dueAt !== undefined && q1Review.dueAt >= beforeFlag && q1Review.dueAt <= afterFlag,
      "post-submission flagging schedules dueAt at Date.now() instead of backdating to historical submittedAt");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 2, latestPercent: 100 } },
      "guestCourseReadiness reflects post-submission flag override");

    // Unflagging a legacy submission-time flag clears its dueAt; re-flagging uses the new flaggedAt, not older submittedAt.
    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: false }, course.data.objectives);
    const afterUnflagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(afterUnflagDash.review.some(({ question }) => question.id === q2.id), false,
      "unflagging a submission-flagged flag-only question clears it from review");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 100 } },
      "unflagging a submission-flagged flag-only question decrements readiness due count");

    const beforeReflag = Date.now();
    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: true }, course.data.objectives);
    const afterReflag = Date.now();
    const afterReflagDash = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    const q2Review = afterReflagDash.review.find(({ question }) => question.id === q2.id);
    assert.ok(q2Review && q2Review.flagged, "re-flagging restores question to review");
    assert.ok(q2Review.dueAt !== undefined && q2Review.dueAt >= beforeReflag && q2Review.dueAt <= afterReflag,
      "re-flagging prefers override.flaggedAt over older submission timestamp when dueFromFlag is true");

    // In-progress draft flag toggles stay scoped to the draft and never leak into submitted attempts, review, or exports.
    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: false }, course.data.objectives);
    const draft = await startGuestDrill(course.id, "Draft drill", [q1]);
    await updateGuestAttempt(course.id, draft.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const dashWithDraft = await guestDashboard(course.id, course.data.objectives, emptyBanks);
    assert.equal(dashWithDraft.review.some(({ question }) => question.id === q1.id), false,
      "in-progress draft flag does not leak into guestDashboard review");
    assert.deepEqual((await getGuestAttempt(course.id, draft.id, course.data.objectives, emptyBanks))?.flags, [q1.id],
      "in-progress draft keeps its own flag");
    assert.deepEqual((await getGuestAttempt(course.id, olderAttempt.id, course.data.objectives, emptyBanks))?.flags, [],
      "in-progress draft flag does not affect submitted attempts");

    // Exports carry authentic historical updatedAt and resolved flag overrides.
    const exportedDrills = await exportGuestDrillAttempts(course.id);
    const exportedOlder = exportedDrills.find(({ id }) => id === olderAttempt.id)!;
    const exportedNewer = exportedDrills.find(({ id }) => id === newerAttempt.id)!;
    assert.equal(exportedOlder.updatedAt, oldTime, "exported older attempt preserves original updatedAt");
    assert.deepEqual(exportedOlder.flags, [], "exported older attempt reflects its unflag override");
    assert.equal(exportedNewer.updatedAt, newerTime, "exported newer attempt preserves original updatedAt");
    assert.deepEqual(exportedNewer.flags, [q2.id], "exported newer attempt reflects its reflag override");

    await updateGuestAttempt(course.id, newerAttempt.id, { qid: q2.id, flagged: false }, course.data.objectives);
    const unflagExport = (await exportGuestDrillAttempts(course.id)).find(({ id }) => id === newerAttempt.id)!;
    assert.deepEqual(unflagExport.flags, [], "unflag override removes a legacy submission-time flag from exports");
    assert.deepEqual((await guestDashboard(course.id, course.data.objectives, emptyBanks)).review.some(({ question }) => question.id === q2.id), false,
      "unflag override removes a legacy submission-time flag from guestDashboard review");

    await updateGuestAttempt(course.id, olderAttempt.id, { qid: q1.id, flagged: true }, course.data.objectives);
    const draftExport = (await exportGuestDrillAttempts(course.id)).find(({ id }) => id === draft.id)!;
    assert.deepEqual(draftExport.flags, [q1.id], "unsubmitted draft export keeps its own draft flag isolated from submitted overrides");
  } finally {
    restoreIndexedDB();
  }
}

// 2c. Exports, AI imports, browser backup, and gradingDeferred honor resolved flag overrides.
{
  installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const submit = async (id: string) => {
      await updateGuestAttempt(course.id, id, { qid: q.id, answer: q.answer! }, course.data.objectives);
      await updateGuestAttempt(course.id, id, { submit: true }, course.data.objectives);
    };
    const exam = await startGuestAttempt(course.id, "V1", [q], "exam");
    await submit(exam.id);
    const drill = await startGuestDrill(course.id, "Overlay drill", [q]);
    await submit(drill.id);
    const aiId = crypto.randomUUID();
    await putGuestAI({
      id: aiId, course: course.id, title: "Overlay AI", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact: "overlay.artifact",
    });
    const aiAttempt = await startGuestAIExam(course.id, "Overlay AI", [q], "exam", 30, aiId);
    await submit(aiAttempt.id);
    const draft = await startGuestDrill(course.id, "Overlay draft", [q]);
    await updateGuestAttempt(course.id, draft.id, { qid: q.id, flagged: false }, course.data.objectives);

    const deferred = await updateGuestAttempt(course.id, exam.id, { qid: q.id, flagged: true }, course.data.objectives, true);
    assert.equal(deferred?.gradingDeferred, true, "post-submission flag updates preserve gradingDeferred");
    assert.deepEqual(deferred?.flags, [q.id], "post-submission flag updates overlay flags while grading is deferred");

    const exportedExams = await exportGuestAttempts(course.id);
    assert.deepEqual(exportedExams.find(({ id }) => id === exam.id)?.flags, [q.id],
      "exportGuestAttempts overlays post-submission flag overrides");
    const exportedDrills = await exportGuestDrillAttempts(course.id);
    assert.deepEqual(exportedDrills.find(({ id }) => id === drill.id)?.flags, [q.id],
      "exportGuestDrillAttempts overlays post-submission flag overrides");
    assert.deepEqual(exportedDrills.find(({ id }) => id === draft.id)?.flags, [],
      "exportGuestDrillAttempts keeps unsubmitted draft flags isolated");
    const aiBatches = await exportGuestAIImports();
    assert.deepEqual(aiBatches.find(({ id }) => id === aiId)?.attempts.find(({ id }) => id === aiAttempt.id)?.flags, [q.id],
      "exportGuestAIImports overlays post-submission flag overrides");
    const backup = await exportGuestBrowserData();
    const backupFlag = backup.reviewFlags.find(({ course: flagCourse, questionId }) => flagCourse === course.id && questionId === q.id);
    assert.equal(backupFlag?.flagged, true, "exportGuestBrowserData includes review flag overrides in the backup");
    assert.deepEqual((backup.attempts as GuestRecord[]).find(({ id }) => id === drill.id)?.flags, [q.id],
      "exportGuestBrowserData overlays resolved flags on exported attempts");
    assert.deepEqual((backup.attempts as GuestRecord[]).find(({ id }) => id === draft.id)?.flags, [],
      "exportGuestBrowserData keeps unsubmitted draft flags isolated");
    const mergeSnapshot = await exportGuestMergeSnapshot();
    assert.deepEqual(mergeSnapshot.attempts.find(({ id }) => id === exam.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on exam exports");
    assert.deepEqual(mergeSnapshot.drills.find(({ id }) => id === drill.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on drill exports");
    assert.deepEqual(mergeSnapshot.drills.find(({ id }) => id === draft.id)?.flags, [],
      "exportGuestMergeSnapshot keeps unsubmitted draft flags isolated");
    assert.deepEqual(mergeSnapshot.aiBatches.find(({ id }) => id === aiId)?.attempts.find(({ id }) => id === aiAttempt.id)?.flags, [q.id],
      "exportGuestMergeSnapshot overlays resolved flags on AI exports");

    await updateGuestAttempt(course.id, exam.id, { qid: q.id, flagged: false }, course.data.objectives, true);
    assert.deepEqual((await exportGuestAttempts(course.id)).find(({ id }) => id === exam.id)?.flags, [],
      "unflag override removes the question from exported exams");
    assert.deepEqual((await exportGuestAIImports()).find(({ id }) => id === aiId)?.attempts.find(({ id }) => id === aiAttempt.id)?.flags, [],
      "unflag override removes the question from exported AI attempts");
    const unflaggedBackup = await exportGuestBrowserData();
    assert.equal(unflaggedBackup.reviewFlags.find(({ course: flagCourse, questionId }) => flagCourse === course.id && questionId === q.id)?.flagged, false,
      "browser backup includes false review flag overrides");
  } finally {
    restoreIndexedDB();
  }
}

// 3. persistBank reconciliation refreshes the readiness projection.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const newAnswer = bankQuestion.answer === "A" ? "B" : "A";
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam");
    await updateGuestAttempt(course.id, attempt.id, { qid: bankQuestion.id, answer: bankQuestion.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, attempt.id, { submit: true }, course.data.objectives);
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 0, latestPercent: 100 } });
    await guestDashboard(course.id, course.data.objectives, {
      revisions: { V1: "bank-revision-new" },
      load: async () => ({
        version: "V1",
        revision: "bank-revision-new",
        questions: [{ ...bankQuestion, answer: newAnswer }],
      }),
    });
    const readinessStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    const projection = readinessStore.data.get(attempt.id) as unknown as GuestReadinessProjection;
    assert.equal(projection.questions[0]!.correct, false, "persistBank refreshes projection correctness");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 1, latestPercent: 0 } },
      "readiness reflects reconciled answer bank after persistBank");
  } finally {
    restoreIndexedDB();
  }
}

// 4. Acknowledge/delete and merge/import deletion paths remove projections.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const readinessStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    const submitDrill = async (title: string) => {
      const item = await startGuestDrill(course.id, title, [q]);
      await updateGuestAttempt(course.id, item.id, { submit: true }, course.data.objectives);
      return item.id;
    };

    const premadeId = (await startGuestAttempt(course.id, "V1", [q], "exam")).id;
    await updateGuestAttempt(course.id, premadeId, { submit: true }, course.data.objectives);
    const exportedAttempt = (await exportGuestAttempts(course.id)).find(({ id }) => id === premadeId)!;
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([{ ...exportedAttempt, updatedAt: exportedAttempt.updatedAt + 1 }]), [],
      "stale merge acknowledgement must not delete the projection");
    assert.ok(readinessStore().data.has(premadeId));
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([exportedAttempt]), [premadeId]);
    assert.equal(readinessStore().data.has(premadeId), false, "merge acknowledge removes exam projection");

    const drillId = await submitDrill("Exported drill");
    const exportedDrill = (await exportGuestDrillAttempts(course.id)).find(({ id }) => id === drillId)!;
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([{ ...exportedDrill, title: "Stale title" }]), [],
      "stale drill merge acknowledgement must not delete the projection");
    assert.ok(readinessStore().data.has(drillId));
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedDrill]), [drillId]);
    assert.equal(readinessStore().data.has(drillId), false, "merge acknowledge removes drill projection");

    const aiId = crypto.randomUUID();
    const artifact = "signed.artifact.token";
    await putGuestAI({
      id: aiId, course: course.id, title: "AI exam", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact,
    });
    const aiAttempt = await startGuestAIExam(course.id, "AI exam", [q], "exam", 30, aiId);
    await updateGuestAttempt(course.id, aiAttempt.id, { submit: true }, course.data.objectives);
    assert.ok(readinessStore().data.has(aiAttempt.id));
    const batches = await exportGuestAIImports();
    assert.deepEqual(await acknowledgeGuestAIImports(batches[0]!.attempts), [aiAttempt.id]);
    assert.equal(readinessStore().data.has(aiAttempt.id), false, "AI import acknowledge removes projection");
    assert.equal(await acknowledgeGuestAIArtifact(aiId, artifact), true);

    const clearId = await submitDrill("Clear all");
    await updateGuestAttempt(course.id, clearId, { qid: q.id, flagged: true }, course.data.objectives);
    const flagStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-review-flags")!;
    assert.ok(readinessStore().data.has(clearId));
    assert.equal(flagStore.data.size, 1, "review flag override exists before clearGuestBrowserData");
    await clearGuestBrowserData();
    assert.equal(readinessStore().data.size, 0, "clearGuestBrowserData clears projections");
    assert.equal(flagStore.data.size, 0, "clearGuestBrowserData clears guest-review-flags");
  } finally {
    restoreIndexedDB();
  }
}

// 4b. Deleting the last submitted attempt containing a question prunes orphan review flag overrides.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const [qShared, qExam, qDrill, qAI] = all.filter((item) => Boolean(item.answer));
    assert.ok(qShared && qExam && qDrill && qAI, "four choice questions exist for orphan cleanup checks");
    const flagStore = () => fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-review-flags")!;
    const flagKeys = () => [...flagStore().data.values()].map((row) => `${row.course}\u0000${row.questionId}`);
    const submitDrill = async (title: string, question: Question) => {
      const item = await startGuestDrill(course.id, title, [question]);
      await updateGuestAttempt(course.id, item.id, { qid: question.id, answer: question.answer! }, course.data.objectives);
      await updateGuestAttempt(course.id, item.id, { submit: true }, course.data.objectives);
      return item.id;
    };

    const sharedA = await submitDrill("Shared A", qShared);
    const sharedB = await submitDrill("Shared B", qShared);
    const sharedDraft = (await startGuestDrill(course.id, "Shared draft", [qShared])).id;
    await updateGuestAttempt(course.id, sharedDraft, { qid: qShared.id, flagged: true }, course.data.objectives);
    await updateGuestAttempt(course.id, sharedA, { qid: qShared.id, flagged: true }, course.data.objectives);
    assert.deepEqual(flagKeys(), [`${course.id}\u0000${qShared.id}`], "flag override exists while submitted attempts contain the question");
    const sharedExports = await exportGuestDrillAttempts(course.id);
    const exportedSharedA = sharedExports.find(({ id }) => id === sharedA)!;
    const exportedSharedB = sharedExports.find(({ id }) => id === sharedB)!;
    assert.deepEqual(exportedSharedA.flags, [qShared.id], "shared attempt export includes the resolved override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedSharedA]), [sharedA]);
    assert.deepEqual(flagKeys(), [`${course.id}\u0000${qShared.id}`],
      "acknowledging one attempt keeps override while another submitted attempt contains the question");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedSharedB]), [sharedB]);
    assert.deepEqual(flagKeys(), [], "acknowledging the last submitted attempt prunes its orphan override");
    assert.ok(fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!.data.has(sharedDraft),
      "draft containing the question does not keep an orphan override alive");

    const exam = await startGuestAttempt(course.id, "V1", [qExam], "exam");
    await updateGuestAttempt(course.id, exam.id, { qid: qExam.id, answer: qExam.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, exam.id, { submit: true }, course.data.objectives);
    await updateGuestAttempt(course.id, exam.id, { qid: qExam.id, flagged: true }, course.data.objectives);
    const exportedExam = (await exportGuestAttempts(course.id)).find(({ id }) => id === exam.id)!;
    assert.deepEqual(exportedExam.flags, [qExam.id], "exported exam includes the resolved flag override");
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([{ ...exportedExam, flags: [] }]), [],
      "stale exam acknowledgement must not delete the attempt or override");
    assert.ok(flagStore().data.has(`${course.id}\u0000${qExam.id}`), "stale exam acknowledgement preserves the override");
    assert.deepEqual(await acknowledgeUnchangedGuestAttempts([exportedExam]), [exam.id]);
    assert.deepEqual(flagKeys(), [], "unchanged exam acknowledgement prunes its orphan override");

    const drill = await submitDrill("Orphan drill", qDrill);
    await updateGuestAttempt(course.id, drill, { qid: qDrill.id, flagged: true }, course.data.objectives);
    const exportedDrill = (await exportGuestDrillAttempts(course.id)).find(({ id }) => id === drill)!;
    assert.deepEqual(exportedDrill.flags, [qDrill.id], "exported drill includes the resolved flag override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([{ ...exportedDrill, flags: [] }]), [],
      "stale drill acknowledgement must not delete the attempt or override");
    assert.deepEqual(await acknowledgeUnchangedGuestDrills([exportedDrill]), [drill]);
    assert.deepEqual(flagKeys(), [], "unchanged drill acknowledgement prunes its orphan override");

    const aiId = crypto.randomUUID();
    const artifact = "orphan.artifact.token";
    await putGuestAI({
      id: aiId, course: course.id, title: "Orphan AI", createdAt: Date.now() - 1000,
      updatedAt: Date.now() - 500, status: "ready", artifact,
    });
    const aiAttempt = await startGuestAIExam(course.id, "Orphan AI", [qAI], "exam", 30, aiId);
    await updateGuestAttempt(course.id, aiAttempt.id, { qid: qAI.id, answer: qAI.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, aiAttempt.id, { submit: true }, course.data.objectives);
    await updateGuestAttempt(course.id, aiAttempt.id, { qid: qAI.id, flagged: true }, course.data.objectives);
    const exportedAI = (await exportGuestAIImports()).find(({ id }) => id === aiId)!.attempts.find(({ id }) => id === aiAttempt.id)!;
    assert.deepEqual(exportedAI.flags, [qAI.id], "exported AI attempt includes the resolved flag override");
    assert.deepEqual(await acknowledgeGuestAIImports([{ ...exportedAI, flags: [] }]), [],
      "stale AI acknowledgement must not delete the attempt or override");
    assert.deepEqual(await acknowledgeGuestAIImports([exportedAI]), [aiAttempt.id]);
    assert.deepEqual(flagKeys(), [], "AI import acknowledgement prunes its orphan override");
    assert.equal(await acknowledgeGuestAIArtifact(aiId, artifact), true);
  } finally {
    restoreIndexedDB();
  }
}

// 5. Cursor/getAll failures during v5 upgrade and lazy rebuild degrade safely and retry.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const q = all.find((item) => Boolean(item.answer))!;
    const wrong = q.answer === "A" ? "B" : "A";
    const valid: GuestRecord = {
      id: "fallback-valid", course: course.id, version: null, kind: "drill", title: "Fallback", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [q.id]: wrong }, flags: [], checked: [q.id], cursor: 0, questions: [q],
    };
    const malformed = {
      id: "fallback-malformed", course: course.id, version: null, kind: "drill", title: "Bad", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: {}, flags: [], checked: [], cursor: 0,
    };
    await putRaw(fake, "attempts", [
      valid as unknown as Record<string, unknown>,
      malformed as unknown as Record<string, unknown>,
    ]);
    const expected = { due: 1, latestPercent: 0 };
    // Fail the upgrade cursor and its getAll fallback, plus the first lazy rebuild
    // cursor/getAll pass; readiness must stay safe and then retry successfully.
    fake.controls.openCursorErrors = 2;
    fake.controls.getAllErrors = 2;
    assert.deepEqual(await guestCourseReadiness([course.id]), {},
      "failed migration and rebuild return an empty fallback without rejecting");
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: expected },
      "later readiness call retries incomplete backfill and skips malformed records");
    const readinessStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    assert.equal(readinessStore.data.size, 1, "only valid submitted legacy rows are projected");
    assert.equal(fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "retry completion marks backfill complete");
  } finally {
    restoreIndexedDB();
  }
}

// 6. Cursor request DOMException during upgrade falls back to getAll without aborting open.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    await prepareV4Database(fake);
    const q = all.find((item) => Boolean(item.answer))!;
    const valid: GuestRecord = {
      id: "request-error-valid", course: course.id, version: null, kind: "drill", title: "Fallback", mode: "study",
      createdAt: 900, updatedAt: 1_000, deadline: null, submittedAt: 1_000,
      answers: { [q.id]: q.answer! }, flags: [], checked: [q.id], cursor: 0, questions: [q],
    };
    await putRaw(fake, "attempts", [valid as unknown as Record<string, unknown>]);
    fake.controls.openCursorRequestErrors = 1;
    assert.deepEqual(await guestCourseReadiness([course.id]), { [course.id]: { due: 0, latestPercent: 100 } },
      "cursor request error falls back to getAll during upgrade");
    await pause();
    assert.equal(fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness-meta")!.data.get("backfill")?.complete, true,
      "fallback backfill still completes the marker");
  } finally {
    restoreIndexedDB();
  }
}

// 7. Offline unverified submitted guest attempts render immutably and verify on retry.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const newAnswer = bankQuestion.answer === "A" ? ("B" as const) : ("A" as const);
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam", undefined, "rev-original");
    await updateGuestAttempt(course.id, attempt.id, { qid: bankQuestion.id, answer: bankQuestion.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, attempt.id, { submit: true }, course.data.objectives);

    const attemptsStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("attempts")!;
    const beforeSnapshot = structuredClone(attemptsStore.data.get(attempt.id));

    let loadCalls = 0;
    const offlineBanks = {
      revisions: null,
      load: async () => {
        loadCalls++;
        throw new Error("Supabase unavailable");
      },
    };
    const opened = await getGuestAttempt(course.id, attempt.id, course.data.objectives, offlineBanks);
    assert.ok(opened, "getGuestAttempt returns locally saved submitted attempt when revisions is null");
    assert.equal(opened.gradingDeferred, true, "unverified submitted attempt sets gradingDeferred: true");
    assert.equal(opened.score, 1, "unverified submitted attempt preserves saved score");
    assert.equal(opened.feedback[bankQuestion.id]?.correct, true, "unverified submitted attempt renders saved feedback");
    assert.equal(loadCalls, 0, "offline getGuestAttempt does not issue network load when revisions is null");
    assert.deepEqual(attemptsStore.data.get(attempt.id), beforeSnapshot,
      "opening an unverified submitted attempt never mutates the saved IndexedDB snapshot");

    const flagged = await updateGuestAttempt(
      course.id,
      attempt.id,
      { qid: bankQuestion.id, flagged: true },
      course.data.objectives,
      true,
    );
    assert.equal(flagged?.gradingDeferred, true, "toggling a flag on an unverified submitted attempt preserves gradingDeferred");
    assert.deepEqual(flagged?.flags, [bankQuestion.id]);

    let verifiedLoads = 0;
    const recoveredBanks = {
      revisions: null,
      load: async (version: string) => {
        verifiedLoads++;
        assert.equal(version, "V1");
        return {
          version: "V1",
          revision: "rev-updated",
          questions: [{ ...bankQuestion, answer: newAnswer }],
        };
      },
    };
    const verified = await verifyGuestAttempt(course.id, attempt.id, course.data.objectives, recoveredBanks);
    assert.equal(verifiedLoads, 1, "verifyGuestAttempt loads only the attempt's version");
    assert.equal(verified?.gradingDeferred, undefined, "verifyGuestAttempt clears gradingDeferred on success");
    assert.equal(verified?.score, 0, "verifyGuestAttempt applies reconciled answer key");
    assert.equal(verified?.feedback[bankQuestion.id]?.correct, false);
  } finally {
    restoreIndexedDB();
  }
}

// 8. In-progress attempts resumed from history stay resumable when the bank is loaded.
{
  installFakeIndexedDB(createFakeIndexedDB());
  try {
    const bankQuestion = all.find((item) => Boolean(item.answer))!;
    const attempt = await startGuestAttempt(course.id, "V1", [bankQuestion], "exam", undefined, "rev-current");
    const liveBanks = {
      revisions: { V1: "rev-current" },
      load: async () => {
        throw new Error("matching revision should not need a network bank load");
      },
    };
    const resumed = await getGuestAttempt(course.id, attempt.id, course.data.objectives, liveBanks);
    assert.ok(resumed, "getGuestAttempt returns the saved in-progress attempt from section=history");
    assert.equal(resumed.submittedAt, null, "in-progress attempt remains unsubmitted");
    assert.equal(resumed.gradingDeferred, undefined,
      "in-progress history attempt with a current bank revision is not deferred");
    const saved = await updateGuestAttempt(
      course.id,
      attempt.id,
      { qid: bankQuestion.id, answer: bankQuestion.answer! },
      course.data.objectives,
      Boolean(resumed.gradingDeferred),
    );
    assert.equal(saved?.answers[bankQuestion.id], bankQuestion.answer, "resumed attempt saves answers");
    const submitted = await updateGuestAttempt(
      course.id,
      attempt.id,
      { submit: true },
      course.data.objectives,
      Boolean(resumed.gradingDeferred),
    );
    assert.ok(submitted?.submittedAt, "resumed attempt can still submit");
    assert.equal(submitted?.gradingDeferred, undefined, "submitted resumed attempt grades with the verified bank");
  } finally {
    restoreIndexedDB();
  }
}

console.log("Guest quick-drill and calculation checks passed.");
