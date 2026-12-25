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
  countUnimportableGuestAIRecords,
  countUnimportableGuestAttempts,
  exportGuestAIDrafts,
  exportGuestAIImports,
  exportGuestAttempts,
  exportGuestDrillAttempts,
  exportGuestMergeSnapshot,
  exportGuestTutorChats,
  getGuestAttempt,
  guestCourseReadiness,
  guestDashboard,
  guestReadinessProjection,
  listGuestStudyEntries,
  putGuestAI,
  putGuestTutorChat,
  reconcileGuestPreset,
  reviewItems,
  startGuestAIExam,
  startGuestAttempt,
  startGuestDrill,
  updateGuestAttempt,
  verifyGuestAttempt,
} from "../lib/finals/guest-store";
import type { GuestReadinessProjection, GuestRecord, GuestReviewItem } from "../lib/finals/guest-store";
import type { Answer, Question } from "../lib/finals/types";
import type { StudyItem } from "../lib/finals/study-items";
import { dueDrillTitle } from "../lib/finals/review-constants";
import { planRetryDrillWaves } from "../components/finals/GuestMerge";
import { importStudy, syncStudyCourse } from "../components/finals/useStudy";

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
              if (Array.isArray(value)) {
                const expected = Array.isArray(query) ? query.map(String).join("\u0000") : String(query);
                return value.map(String).join("\u0000") === expected;
              }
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
            if (Array.isArray(value)) {
              const expected = Array.isArray(query) ? query.map(String).join("\u0000") : String(query);
              return value.map(String).join("\u0000") === expected;
            }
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
  const opensByDb = new Map<string, number>();
  let totalOpens = 0;
  const resetOpenCounts = () => {
    totalOpens = 0;
    opensByDb.clear();
  };
  const getOpenCounts = () => ({ total: totalOpens, byDb: Object.fromEntries(opensByDb.entries()) });
  const indexedDB = {
    open(name: string, requestedVersion = 1) {
      totalOpens += 1;
      opensByDb.set(name, (opensByDb.get(name) ?? 0) + 1);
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
  return { indexedDB, databases, controls, resetOpenCounts, getOpenCounts };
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
    assert.equal(upgraded.version, 5, "readiness migration upgrades to schema v5");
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

// 2. Submitted + global flag updates keep projections synchronized.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const wrong = q.answer === "A" ? "B" : "A";
    const a = await startGuestDrill(course.id, "Flag A", [q]);
    await updateGuestAttempt(course.id, a.id, { qid: q.id, answer: q.answer! }, course.data.objectives);
    await updateGuestAttempt(course.id, a.id, { submit: true }, course.data.objectives);
    const b = await startGuestDrill(course.id, "Flag B", [q]);
    await updateGuestAttempt(course.id, b.id, { qid: q.id, answer: wrong }, course.data.objectives);
    await updateGuestAttempt(course.id, b.id, { submit: true }, course.data.objectives);
    const readinessStore = fake.databases.get("p2-finals-guest-v1")!.stores.get("guest-readiness")!;
    const flagsOf = (id: string) => (readinessStore.data.get(id) as unknown as GuestReadinessProjection).flags;
    assert.deepEqual(flagsOf(a.id), []);
    assert.deepEqual(flagsOf(b.id), []);
    await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: true }, course.data.objectives);
    assert.deepEqual(flagsOf(a.id), [q.id], "flagging a submitted attempt updates its own projection");
    assert.deepEqual(flagsOf(b.id), [q.id], "global flag sync updates other submitted projections");
    await updateGuestAttempt(course.id, a.id, { qid: q.id, flagged: false }, course.data.objectives);
    assert.deepEqual(flagsOf(a.id), [], "unflagging clears the source projection");
    assert.deepEqual(flagsOf(b.id), [], "unflagging clears globally synced projections");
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
    assert.ok(readinessStore().data.has(clearId));
    await clearGuestBrowserData();
    assert.equal(readinessStore().data.size, 0, "clearGuestBrowserData clears projections");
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

// 9. Single-snapshot guest merge export parity and open-count reduction (7 -> 2 opens).
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  try {
    const q = all.find((item) => Boolean(item.answer))!;
    const now = 1_750_000_000_000;
    const premade = await startGuestAttempt(course.id, "V1", [q], "exam");
    await updateGuestAttempt(course.id, premade.id, { submit: true }, course.data.objectives);
    const drill = await startGuestDrill(course.id, "Snapshot drill", [q]);
    await updateGuestAttempt(course.id, drill.id, { submit: true }, course.data.objectives);

    const encodePayload = (payload: Record<string, unknown>) =>
      `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;
    const aiId = crypto.randomUUID();
    await putGuestAI({
      id: aiId, course: course.id, title: "AI snapshot exam", createdAt: now - 3000,
      updatedAt: now - 2000, status: "ready", artifact: "artifact.token",
    });
    await startGuestAIExam(course.id, "AI snapshot exam", [q], "exam", 30, aiId);
    await putGuestAI({
      id: "draft-active", course: course.id, title: "Active draft", createdAt: now - 2000,
      updatedAt: now - 1000, status: "building", continuation: encodePayload({ expiresAt: now + 60_000 }),
    });
    await putGuestAI({
      id: "draft-expired", course: course.id, title: "Expired draft", createdAt: now - 5000,
      updatedAt: now - 4000, status: "building", continuation: encodePayload({ expiresAt: now - 1_000 }),
    });
    await putGuestTutorChat({
      id: "chat-1", course: course.id, title: "PK question", createdAt: now - 1500, updatedAt: now - 500, messages: [],
    });
    // Add an unimportable legacy attempt (no version, not drill/ai)
    await putRaw(fake, "attempts", [{
      id: "unimportable-legacy", course: course.id, version: null, mode: "exam",
      createdAt: now - 6000, updatedAt: now - 6000, deadline: null, submittedAt: null,
      answers: {}, flags: [], checked: [], cursor: 0, questions: [q],
    }]);
    // Seed a guest study item in finals-study-v1
    await new Promise<void>((resolve, reject) => {
      const openReq = fake.indexedDB.open("finals-study-v1", 1);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("items")) {
          db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction();
        tx.objectStore("items").put({
          key: JSON.stringify(["guest", course.id, "study-snap-1"]),
          owner: "guest",
          course: course.id,
          pending: true,
          item: { id: "study-snap-1", kind: "note", title: "Note", body: "Body", updatedAt: now - 100 },
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.arm();
      };
      openReq.onerror = () => reject(openReq.error);
    });

    // Legacy 6 serial exports + 2 unimportable counts
    fake.resetOpenCounts();
    const legacyAttempts = (await exportGuestAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
    const legacyDrills = (await exportGuestDrillAttempts()).sort((a, b) => b.updatedAt - a.updatedAt);
    const legacyAI = await exportGuestAIImports();
    const legacyDrafts = (await exportGuestAIDrafts(now)).sort((a, b) => b.updatedAt - a.updatedAt);
    const legacyChats = (await exportGuestTutorChats()).sort((a, b) => b.updatedAt - a.updatedAt);
    const legacyStudy = (await listGuestStudyEntries()).sort((a, b) => b.item.updatedAt - a.item.updatedAt);
    const legacyExportOpens = fake.getOpenCounts().total;
    const legacyUnimportableAttempts = await countUnimportableGuestAttempts();
    const legacyUnimportableAI = await countUnimportableGuestAIRecords(now);
    const legacyMountTotalOpens = fake.getOpenCounts().total;
    assert.equal(legacyExportOpens, 7, "legacy 6 serial exports open IndexedDB 7 times");
    assert.equal(legacyMountTotalOpens, 10, "legacy GuestMerge mount opens IndexedDB 10 times including unimportable counts");

    // New single-snapshot export
    fake.resetOpenCounts();
    const snapshot = await exportGuestMergeSnapshot(now);
    const snapshotOpens = fake.getOpenCounts();
    assert.equal(snapshotOpens.total, 2, "exportGuestMergeSnapshot opens IndexedDB only 2 times");
    assert.deepEqual(snapshotOpens.byDb, { "p2-finals-guest-v1": 1, "finals-study-v1": 1 },
      "exportGuestMergeSnapshot opens each database once");
    assert.deepEqual(snapshot.attempts, legacyAttempts, "snapshot attempts match exportGuestAttempts");
    assert.deepEqual(snapshot.drills, legacyDrills, "snapshot drills match exportGuestDrillAttempts");
    assert.deepEqual(snapshot.aiBatches, legacyAI, "snapshot AI batches match exportGuestAIImports");
    assert.deepEqual(snapshot.aiDrafts, legacyDrafts, "snapshot AI drafts match exportGuestAIDrafts");
    assert.deepEqual(snapshot.tutorChats, legacyChats, "snapshot tutor chats match exportGuestTutorChats");
    assert.deepEqual(snapshot.studyEntries, legacyStudy, "snapshot study entries match listGuestStudyEntries");
    assert.equal(snapshot.unimportableAttempts, legacyUnimportableAttempts, "snapshot unimportableAttempts matches");
    assert.equal(snapshot.unimportableAIRecords, legacyUnimportableAI, "snapshot unimportableAIRecords matches");
    console.log(`Benchmark [GuestMerge mount]: IndexedDB opens ${legacyExportOpens} -> ${snapshotOpens.total} (${legacyMountTotalOpens} -> ${snapshotOpens.total} including unimportable counts).`);
  } finally {
    restoreIndexedDB();
  }
}

// 10. Batched useStudy sync: 40-item batching, 409 bisection, >500KB isolation, conflicts, concurrent edits, and multi-course concurrency.
{
  const fake = installFakeIndexedDB(createFakeIndexedDB());
  const previousFetch = globalThis.fetch;
  const seedStudyEntries = async (entries: Array<{ owner: string; course: string; item: StudyItem; pending: boolean }>) => {
    await new Promise<void>((resolve, reject) => {
      const openReq = fake.indexedDB.open("finals-study-v1", 1);
      openReq.onupgradeneeded = () => {
        const db = openReq.result;
        if (!db.objectStoreNames.contains("items")) {
          db.createObjectStore("items", { keyPath: "key" }).createIndex("scope", ["owner", "course"]);
        }
      };
      openReq.onsuccess = () => {
        const db = openReq.result;
        const tx = db.transaction();
        const store = tx.objectStore("items");
        for (const entry of entries) {
          store.put({
            key: JSON.stringify([entry.owner, entry.course, entry.item.id]),
            ...entry,
          });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.arm();
      };
      openReq.onerror = () => reject(openReq.error);
    });
  };
  const readAllStudyEntries = () =>
    [...(fake.databases.get("finals-study-v1")?.stores.get("items")?.data.values() ?? [])] as Array<{
      key: string; owner: string; course: string; item: StudyItem; pending: boolean;
    }>;

  try {
    // 10a. 40 pending guest study items -> 2 POSTs of 20 items each (was 40 POSTs, 80+ IDB opens).
    const now = Date.now();
    await seedStudyEntries(Array.from({ length: 40 }, (_, index) => ({
      owner: "guest",
      course: "pharmacokinetics",
      pending: true,
      item: {
        id: `batch-item-${String(index).padStart(2, "0")}`,
        kind: "note",
        title: `Note ${index}`,
        body: `Body ${index}`,
        updatedAt: now - 10_000 + index,
      },
    })));
    const postSizes: number[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      postSizes.push(body.items.length);
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    fake.resetOpenCounts();
    let removedCount = 0;
    const batchResult = await importStudy((removed) => { removedCount += removed; });
    const batchOpens = fake.getOpenCounts().total;
    assert.equal(batchResult.imported, 40, "all 40 guest study items imported");
    assert.equal(batchResult.rejected, 0);
    assert.equal(batchResult.errors.length, 0);
    assert.equal(removedCount, 40, "onGuestItemRemoved reported all 40 removed guest entries");
    assert.deepEqual(postSizes, [20, 20], "40 pending study items sent in 2 batches of 20");
    assert.ok(batchOpens <= 5, `batched 40-item study sync opens IndexedDB <= 5 times (got ${batchOpens})`);
    const remainingAfterBatch = readAllStudyEntries();
    assert.equal(remainingAfterBatch.filter((e) => e.owner === "guest").length, 0, "all guest entries removed");
    assert.equal(remainingAfterBatch.filter((e) => e.owner === "user-1" && !e.pending).length, 40, "all 40 owner entries saved");
    console.log(`Benchmark [40 pending study items]: HTTP POSTs 40 -> ${postSizes.length}, IndexedDB opens 84 -> ${batchOpens}.`);

    // 10b. Permanent 409 on one clock-skewed item bisects batch without dropping valid siblings.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    const skewedAt = Date.now() + 600_000;
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-1", kind: "note", title: "OK 1", body: "a", updatedAt: now - 500 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-2", kind: "note", title: "OK 2", body: "b", updatedAt: now - 400 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "skewed", kind: "note", title: "Skewed", body: "c", updatedAt: skewedAt } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-3", kind: "note", title: "OK 3", body: "d", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "ok-4", kind: "note", title: "OK 4", body: "e", updatedAt: now - 200 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      if (body.items.some((item) => item.updatedAt > Date.now() + 300_000)) {
        return new Response(JSON.stringify({ error: "Refresh to sync these study items." }), { status: 409 });
      }
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const skewResult = await importStudy();
    assert.equal(skewResult.imported, 4, "bisection saves all 4 valid sibling items");
    assert.equal(skewResult.rejected, 1, "only the clock-skewed item is rejected");
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).join(","), "skewed",
      "only the clock-skewed guest item remains in IndexedDB");

    // 10c. Single item > 500,000 bytes fails alone without blocking valid siblings or posting >500KB.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "small-1", kind: "note", title: "S1", body: "ok", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "huge-1", kind: "note", title: "Huge", body: "x".repeat(505_000), updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "small-2", kind: "note", title: "S2", body: "ok", updatedAt: now - 100 } },
    ]);
    let maxPostBytes = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const raw = String(init.body);
      maxPostBytes = Math.max(maxPostBytes, new TextEncoder().encode(raw).byteLength);
      const body = JSON.parse(raw) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const hugeResult = await importStudy();
    assert.equal(hugeResult.imported, 2, "valid siblings before and after oversized item still import");
    assert.equal(hugeResult.rejected, 1, "oversized single item is rejected");
    assert.ok(maxPostBytes <= 500_000, `no HTTP POST exceeds 500,000 bytes (max=${maxPostBytes})`);
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).join(","), "huge-1",
      "oversized item remains locally");

    // 10d. Conflict (saved === 0) + concurrent local guest edit during sync preserves edited guest entry.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "edited-concurrently", kind: "note", title: "V1", body: "v1", updatedAt: now - 300 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "conflict-item", kind: "note", title: "C1", body: "c1", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "clean-item", kind: "note", title: "Clean", body: "clean", updatedAt: now - 100 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      // Simulate concurrent edit to "edited-concurrently" while POST is in flight
      const itemsStore = fake.databases.get("finals-study-v1")!.stores.get("items")!;
      const concurrentKey = JSON.stringify(["guest", "pharmacokinetics", "edited-concurrently"]);
      const existing = itemsStore.data.get(concurrentKey) as { item: StudyItem };
      itemsStore.data.set(concurrentKey, { ...existing, item: { ...existing.item, title: "V2", updatedAt: now + 10 } });
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({
        saved: body.items.map((item) => (item.id === "conflict-item" ? 0 : 1)),
      }), { status: 200 });
    }) as typeof fetch;

    let concurrentRemoved = 0;
    const conflictResult = await syncStudyCourse("pharmacokinetics", (count) => { concurrentRemoved += count; });
    assert.equal(conflictResult.conflicts, 1, "saved === 0 increments conflict count");
    assert.equal(conflictResult.rejected, 1, "saved === 0 increments rejected count");
    assert.equal(concurrentRemoved, 1, "only unchanged clean-item guest entry is deleted");
    const guestIdsLeft = readAllStudyEntries().filter((e) => e.owner === "guest").map((e) => e.item.id).sort();
    assert.deepEqual(guestIdsLeft, ["conflict-item", "edited-concurrently"],
      "concurrently edited and conflicted guest entries remain in IndexedDB");

    // 10e. payload.saved length mismatch is rejected as a transient error without deleting guest entries.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "len-1", kind: "note", title: "L1", body: "a", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "len-2", kind: "note", title: "L2", body: "b", updatedAt: now - 100 } },
    ]);
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      return new Response(JSON.stringify({ saved: [1] }), { status: 200 });
    }) as typeof fetch;

    const mismatchResult = await importStudy();
    assert.equal(mismatchResult.imported, 0, "saved length mismatch does not mark items imported");
    assert.equal(mismatchResult.transientErrors.length, 1, "saved length mismatch records transient error");
    assert.equal(readAllStudyEntries().filter((e) => e.owner === "guest").length, 2, "guest items preserved on saved length mismatch");

    // 10f. Multi-course importStudy runs independent courses concurrently.
    fake.databases.get("finals-study-v1")!.stores.get("items")!.data.clear();
    await seedStudyEntries([
      { owner: "guest", course: "pharmacokinetics", pending: true, item: { id: "c1-item", kind: "note", title: "C1", body: "a", updatedAt: now - 200 } },
      { owner: "guest", course: "pharmacy-practice-iii", pending: true, item: { id: "c2-item", kind: "note", title: "C2", body: "b", updatedAt: now - 100 } },
    ]);
    let inFlightGets = 0;
    let maxInFlightGets = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method || init.method === "GET") {
        inFlightGets += 1;
        maxInFlightGets = Math.max(maxInFlightGets, inFlightGets);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlightGets -= 1;
        return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
      }
      const body = JSON.parse(String(init.body)) as { account: string; items: StudyItem[] };
      return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
    }) as typeof fetch;

    const multiCourseResult = await importStudy();
    assert.equal(multiCourseResult.imported, 2, "both courses imported");
    assert.equal(maxInFlightGets, 2, "importStudy syncs independent courses concurrently");
  } finally {
    globalThis.fetch = previousFetch;
    restoreIndexedDB();
  }
}

// 11. Retry-drill wave batching: 20 independent drills -> 1 batch, DAG waves, and cyclic dependency detection.
{
  const independent20 = Array.from({ length: 20 }, (_, i) => ({ id: `r-${i}`, reviewSources: ["external-attempt"] }));
  const planned20 = planRetryDrillWaves(independent20, 20);
  assert.equal(planned20.hasCycle, false);
  assert.equal(planned20.waves.length, 1, "20 independent retry drills batch into 1 wave");
  assert.equal(planned20.waves[0]!.length, 20, "wave contains all 20 independent retry drills");
  console.log(`Benchmark [20 independent retry drills]: HTTP POSTs 20 -> ${planned20.waves.length}, IndexedDB ack opens 20 -> ${planned20.waves.length}.`);

  const independent25 = Array.from({ length: 25 }, (_, i) => ({ id: `r-${i}`, reviewSources: ["external-attempt"] }));
  const planned25 = planRetryDrillWaves(independent25, 20);
  assert.equal(planned25.hasCycle, false);
  assert.deepEqual(planned25.waves.map((w) => w.length), [20, 5], "25 independent retry drills chunk into 20 + 5");

  const dag = [
    { id: "e", reviewSources: ["c"] },
    { id: "c", reviewSources: ["a"] },
    { id: "d", reviewSources: ["a", "b"] },
    { id: "a", reviewSources: ["base-1"] },
    { id: "b", reviewSources: ["base-2"] },
  ];
  const plannedDag = planRetryDrillWaves(dag, 20);
  assert.equal(plannedDag.hasCycle, false);
  assert.deepEqual(
    plannedDag.waves.map((wave) => wave.map((row) => row.id).sort()),
    [["a", "b"], ["c", "d"], ["e"]],
    "retry-drill DAG resolves parents in earlier waves than children",
  );

  const cyclic = [
    { id: "ok", reviewSources: ["base-1"] },
    { id: "cyc-1", reviewSources: ["cyc-2"] },
    { id: "cyc-2", reviewSources: ["cyc-1"] },
  ];
  const plannedCycle = planRetryDrillWaves(cyclic, 20);
  assert.equal(plannedCycle.hasCycle, true, "cyclic retry-drill dependencies break loop and signal hasCycle");
  assert.deepEqual(plannedCycle.waves.map((wave) => wave.map((row) => row.id)), [["ok"]],
    "non-cyclic waves before a cycle are still emitted");

  for (const invalidBatchSize of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => planRetryDrillWaves(independent20, invalidBatchSize), RangeError,
      `non-positive/invalid maxBatchSize ${invalidBatchSize} is rejected instead of looping`);
  }
}

console.log("Guest quick-drill and calculation checks passed.");
