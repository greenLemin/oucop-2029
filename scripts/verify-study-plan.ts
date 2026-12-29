import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { daysUntilExam, planSteps, studyPriorities, type Coverage } from "../lib/finals/study-plan";

function localTime(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
  ms = 0,
): number {
  return new Date(year, month - 1, day, hour, minute, second, ms).getTime();
}

// 1. Exam day returns +0 throughout the entire local calendar day
for (const [label, now] of [
  ["start of exam day", localTime(2026, 5, 10, 0, 0, 0, 0)],
  ["midday on exam day", localTime(2026, 5, 10, 12, 30, 0, 0)],
  ["last millisecond of exam day", localTime(2026, 5, 10, 23, 59, 59, 999)],
] as const) {
  const result = daysUntilExam("2026-05-10", now);
  assert.equal(result, 0, `${label} should return 0`);
  assert.equal(Object.is(result, -0), false, `${label} must not return -0`);
}

// 2. Past dates return exact negative integers (never -0 on the morning after)
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 11, 0, 0, 0, 0)),
  -1,
  "midnight the morning after the exam must return -1",
);
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 11, 8, 15, 0, 0)),
  -1,
  "morning after the exam must return -1",
);
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 15, 23, 59, 59, 999)),
  -5,
  "5 days past exam must return -5",
);

// 3. Future dates return exact positive integers
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 9, 23, 59, 59, 999)),
  1,
  "1 millisecond before exam day must return 1",
);
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 9, 0, 0, 0, 0)),
  1,
  "morning before exam day must return 1",
);
assert.equal(
  daysUntilExam("2026-05-10", localTime(2026, 5, 8, 18, 0, 0, 0)),
  2,
  "2 days before exam must return 2",
);
assert.equal(
  daysUntilExam("2027-01-02", localTime(2026, 12, 30, 14, 0, 0, 0)),
  3,
  "year boundary countdown must be exact",
);

// 4. DST transitions stay exact (spring-forward 23h day and fall-back 25h day)
// 2026 US DST: spring forward 2026-03-08, fall back 2026-11-01
assert.equal(
  daysUntilExam("2026-03-09", localTime(2026, 3, 8, 0, 30, 0, 0)),
  1,
  "spring-forward day to next day must be 1",
);
assert.equal(
  daysUntilExam("2026-03-09", localTime(2026, 3, 7, 23, 30, 0, 0)),
  2,
  "across spring-forward transition must be 2",
);
assert.equal(
  daysUntilExam("2026-03-08", localTime(2026, 3, 8, 23, 30, 0, 0)),
  0,
  "exam on spring-forward day must be 0",
);
assert.equal(
  daysUntilExam("2026-11-02", localTime(2026, 11, 1, 0, 30, 0, 0)),
  1,
  "fall-back day to next day must be 1",
);
assert.equal(
  daysUntilExam("2026-11-02", localTime(2026, 10, 31, 23, 30, 0, 0)),
  2,
  "across fall-back transition must be 2",
);
assert.equal(
  daysUntilExam("2026-11-01", localTime(2026, 11, 1, 23, 30, 0, 0)),
  0,
  "exam on fall-back day must be 0",
);

// 5. Leap year handling
assert.equal(
  daysUntilExam("2024-02-29", localTime(2024, 2, 28, 12, 0, 0, 0)),
  1,
  "leap day 2024-02-29 is valid",
);
assert.equal(
  daysUntilExam("2024-03-01", localTime(2024, 2, 28, 12, 0, 0, 0)),
  2,
  "leap year Feb 28 to Mar 1 is 2 days",
);
assert.equal(
  daysUntilExam("2026-03-01", localTime(2026, 2, 28, 12, 0, 0, 0)),
  1,
  "non-leap year Feb 28 to Mar 1 is 1 day",
);

// 6. Malformed, impossible, or missing dates return null
const sampleNow = localTime(2026, 5, 10, 12, 0, 0, 0);
for (const invalid of [
  undefined,
  "",
  "   ",
  "2026-5-10",
  "2026-05-1",
  "2026/05/10",
  "2026-02-29",
  "2026-02-30",
  "2026-04-31",
  "2026-13-01",
  "2026-00-10",
  "2026-05-00",
  "0026-05-10",
  "2026-05-10T00:00:00Z",
  "not-a-date",
]) {
  assert.equal(
    daysUntilExam(invalid, sampleNow),
    null,
    `invalid examDate ${JSON.stringify(invalid)} must return null`,
  );
}

assert.equal(daysUntilExam("2026-05-10", Number.NaN), null, "NaN now must return null");
assert.equal(daysUntilExam("2026-05-10", Number.POSITIVE_INFINITY), null, "Infinity now must return null");

// 7. Structural guardrail: StudyDesk delegates examDays calculation to daysUntilExam
const studyDeskSource = readFileSync(
  path.join(process.cwd(), "components/finals/StudyDesk.tsx"),
  "utf8",
);
assert.match(
  studyDeskSource,
  /daysUntilExam\(plan\?\.examDate,\s*clock\)/,
  "StudyDesk must compute examDays via daysUntilExam(plan?.examDate, clock)",
);
assert.doesNotMatch(
  studyDeskSource,
  /T23:59:59/,
  "StudyDesk must not compute examDays with a T23:59:59 offset",
);

// 8. planSteps deduplication, view=review review links, and time allocation across durations
for (const minutes of [10, 20, 30, 60] as const) {
  for (const hasDrills of [true, false] as const) {
    for (const withMiss of [true, false] as const) {
      const steps = planSteps(
        minutes,
        "Clearance calculations",
        "L2-LO3",
        withMiss ? "att-1" : undefined,
        withMiss ? "q-42" : undefined,
        { hasDrills },
      );
      const hrefs = steps.map((step) => step.href);
      assert.equal(
        new Set(hrefs).size,
        hrefs.length,
        `planSteps(${minutes}, hasDrills=${hasDrills}, withMiss=${withMiss}) must have unique hrefs: ${JSON.stringify(hrefs)}`,
      );
      const totalMinutes = steps.reduce((sum, step) => sum + step.minutes, 0);
      assert.equal(
        totalMinutes,
        minutes,
        `planSteps(${minutes}, hasDrills=${hasDrills}, withMiss=${withMiss}) must sum to ${minutes} minutes`,
      );
      if (withMiss) {
        assert.equal(
          steps[0]?.href,
          "?view=review&attempt=att-1&question=q-42",
          "missed-question review step must include view=review alongside attempt and question",
        );
      } else {
        assert.ok(
          steps.every((step) => !step.href.includes("attempt=")),
          "planSteps without a missed question must omit the missed-question review step",
        );
      }
      if (!hasDrills) {
        const aiLinks = hrefs.filter((href) => href === "?tool=ai&objective=L2-LO3");
        assert.equal(
          aiLinks.length,
          1,
          `AI-only ${minutes}-minute plan must emit ?tool=ai&objective=L2-LO3 at most once`,
        );
      }
    }
  }
}

// 10-minute plan without a missed question promotes focused practice + Tutor teach mode
const tenMinUnpracticed = planSteps(10, "Beta-lactams", "L4-LO1", undefined, undefined, {
  hasDrills: true,
});
assert.equal(tenMinUnpracticed.length, 2, "10-minute plan with no missed question has 2 steps");
assert.deepEqual(
  tenMinUnpracticed.map((step) => step.href),
  ["?tool=drills&objective=L4-LO1", "?view=tutor&objective=L4-LO1&mode=teach"],
  "10-minute unpracticed plan pairs focused practice with Tutor concept learning",
);
assert.deepEqual(
  tenMinUnpracticed.map((step) => step.minutes),
  [5, 5],
  "10-minute unpracticed plan balances time evenly",
);

const customOnlyPlan = planSteps(10, "Monoclonal antibodies", "L28-LO4", undefined, undefined, {
  hasDrills: false,
  customOnly: true,
});
assert.deepEqual(
  customOnlyPlan.map((step) => step.href),
  ["?tool=ai&objective=L28-LO4", "?view=ask&objective=L28-LO4&mode=teach"],
  "customOnly AI-only 10-minute plan uses tool=ai and view=ask",
);

// Review link with view=review prevents Exam focus flash on app/courses/[course]/page.tsx
const coursePageSource = readFileSync(
  path.join(process.cwd(), "app/courses/[course]/page.tsx"),
  "utf8",
);
assert.match(
  coursePageSource,
  /const inExamFocus = Boolean\(attemptId\) && !isTutor && current !== "review";/,
  "CoursePage keeps inExamFocus false when view=review is present",
);

// 9. Coverage preserves per-objective drillAvailable through studyPriorities
const prioritized = studyPriorities([
  { id: "OBJ-1", title: "Covered objective", topic: "Topic 1", answered: 2, correct: 2, drillAvailable: true },
  { id: "OBJ-2", title: "Uncovered objective", topic: "Topic 2", answered: 2, correct: 0, drillAvailable: false },
] satisfies Coverage[]);
assert.equal(prioritized[0]?.id, "OBJ-2", "lower accuracy objective ranks first");
assert.equal(prioritized[0]?.drillAvailable, false, "studyPriorities preserves drillAvailable=false");
assert.equal(prioritized[1]?.drillAvailable, true, "studyPriorities preserves drillAvailable=true");

// 10. Structural guardrails: NextFocusRibbon & StudyDesk gate drills on per-objective drillAvailable
assert.match(
  studyDeskSource,
  /const practiceTool = hasDrills && focus\?\.drillAvailable \? 'drills' : 'ai';/,
  "NextFocusRibbon must check both hasDrills and focus?.drillAvailable",
);
assert.match(
  studyDeskSource,
  /const focusHasDrills = Boolean\(hasDrills && focus\?\.drillAvailable\);[\s\S]{0,200}hasDrills:\s*focusHasDrills/,
  "StudyDesk must pass per-objective focusHasDrills to planSteps",
);

console.log("Study plan verification passed.");
