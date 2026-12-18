import assert from "node:assert/strict";
import { accountSignInPath } from "../lib/account-links";
import { activeCourses, findCourse } from "../lib/finals/catalog";
import type { StudyItem } from "../lib/finals/study-items";
import {
  diagnosticDrillHref,
  examDaysRemaining,
  extractStudyItemsMetrics,
  formatExamCountdown,
  reviewQueueHref,
  summarizeTodayStudy,
} from "../lib/finals/today-study";

const courseInfos = activeCourses.map(({ id, title, code, customOnly }) => ({
  id,
  title,
  code,
  customOnly,
  exams: Object.keys(findCourse(id)!.data.exams).length,
}));

const fixedNow = new Date("2026-12-10T12:00:00").getTime();

// 1. First-run user with zero attempts, zero exam dates, zero due items
const firstRun = summarizeTodayStudy(
  { courses: [], hasAttempts: false, generatedAt: fixedNow },
  courseInfos,
  fixedNow,
);
assert.equal(firstRun.isFirstRun, true, "New user with zero history is first-run");
assert.equal(firstRun.totalDue, 0);
assert.equal(firstRun.nearestExam, null);

// 2. Returning user with attempts but zero due items and zero exam dates
const caughtUp = summarizeTodayStudy(
  { courses: [], hasAttempts: true, generatedAt: fixedNow },
  courseInfos,
  fixedNow,
);
assert.equal(caughtUp.isFirstRun, false, "Returning user with attempts is not first-run");
assert.equal(caughtUp.totalDue, 0);
assert.ok(caughtUp.urgentCourse, "Falls back to a valid course");

// 3. Extract study items: ignores suspended, deleted, and future flashcards; keeps latest plan examDate
const items: StudyItem[] = [
  { id: "c1", kind: "card", title: "Due card", body: "A", dueAt: fixedNow - 1000, updatedAt: 10 },
  { id: "c2", kind: "card", title: "Immediate card", body: "B", updatedAt: 11 },
  { id: "c3", kind: "card", title: "Future card", body: "C", dueAt: fixedNow + 86_400_000, updatedAt: 12 },
  { id: "c4", kind: "card", title: "Suspended card", body: "D", dueAt: fixedNow - 1000, suspended: true, updatedAt: 13 },
  { id: "c5", kind: "card", title: "Deleted card", body: "E", dueAt: fixedNow - 1000, deleted: true, updatedAt: 14 },
  { id: "study-plan-old", kind: "plan", title: "Plan", body: "", examDate: "2026-12-20", updatedAt: 15 },
  { id: "study-plan", kind: "plan", title: "Plan", body: "", examDate: "2026-12-14", updatedAt: 20 },
];
const metrics = extractStudyItemsMetrics(items, fixedNow);
assert.equal(metrics.dueCards, 2, "Counts only active, non-suspended, due cards");
assert.equal(metrics.examDate, "2026-12-14", "Picks latest non-deleted plan examDate");

// 4. Exam countdown formatting and edge cases
assert.equal(examDaysRemaining("2026-12-10", fixedNow), 0);
assert.equal(examDaysRemaining("2026-12-11", fixedNow), 1);
assert.equal(examDaysRemaining("2026-12-14", fixedNow), 4);
assert.equal(examDaysRemaining("2026-12-09", fixedNow), -1);
assert.equal(examDaysRemaining("2026-12-08", fixedNow), -2);
assert.equal(examDaysRemaining("invalid", fixedNow), null);
assert.equal(formatExamCountdown(0), "Exam today");
assert.equal(formatExamCountdown(1), "1 day left");
assert.equal(formatExamCountdown(5), "5 days left");
assert.equal(formatExamCountdown(-2), "Exam date passed");

// 5. Cross-course aggregation and urgency prioritization
const multi = summarizeTodayStudy(
  {
    courses: [
      { course: "pharmacy-practice-iii", dueQuestions: 8, dueCards: 2, examDate: "2026-12-18" },
      { course: "pharmacokinetics", dueQuestions: 3, dueCards: 1, examDate: "2026-12-12" },
      { course: "pharmaceutical-biotechnology", dueQuestions: 0, dueCards: 0, examDate: "2026-12-09" },
    ],
    hasAttempts: true,
    generatedAt: fixedNow,
  },
  courseInfos,
  fixedNow,
);
assert.equal(multi.isFirstRun, false);
assert.equal(multi.totalDueQuestions, 11);
assert.equal(multi.totalDueCards, 3);
assert.equal(multi.totalDue, 14);
assert.equal(multi.dueCourseCount, 2);
assert.equal(multi.nearestExam?.course, "pharmacokinetics", "Nearest upcoming exam ignores past date");
assert.equal(multi.urgentCourse?.course, "pharmacokinetics", "Urgent course prioritizes due course with nearest upcoming exam");
assert.equal(multi.urgentCourse?.href, "/courses/pharmacokinetics?view=review&section=queue");

// 6. When no due courses have exam dates, highest due total wins
const dueNoExam = summarizeTodayStudy(
  {
    courses: [
      { course: "pharmacy-practice-iii", dueQuestions: 2, dueCards: 0 },
      { course: "pharmacokinetics", dueQuestions: 5, dueCards: 2 },
    ],
    hasAttempts: true,
    generatedAt: fixedNow,
  },
  courseInfos,
  fixedNow,
);
assert.equal(dueNoExam.urgentCourse?.course, "pharmacokinetics", "Highest due count wins when no exam dates exist");

// 7. Links and guest sign-in return path
assert.equal(reviewQueueHref("pharmacokinetics"), "/courses/pharmacokinetics?view=review&section=queue");
assert.equal(diagnosticDrillHref({ id: "pharmacokinetics", exams: 3 }), "/courses/pharmacokinetics?tool=drills");
assert.equal(diagnosticDrillHref({ id: "pharmaceutical-biotechnology", exams: 0 }), "/courses/pharmaceutical-biotechnology?tool=ai");
assert.equal(accountSignInPath("/"), "/signin?return_to=%2F");

console.log("Today's Study aggregation and prioritization checks passed.");
