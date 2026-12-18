import assert from "node:assert/strict";
import { findCourse, reviewQuestion } from "../lib/finals/catalog";
import { calculationDrill } from "../lib/finals/calculation-templates";
import { selectGuestDrillQuestions } from "../lib/finals/guest-practice";
import { reconcileGuestPreset, reviewItems } from "../lib/finals/guest-store";
import type { GuestRecord, GuestReviewItem } from "../lib/finals/guest-store";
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

console.log("Guest quick-drill, calculation, and SM-2 scheduling checks passed.");
