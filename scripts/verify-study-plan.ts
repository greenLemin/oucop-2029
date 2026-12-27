import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { daysUntilExam } from "../lib/finals/study-plan";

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

console.log("Study plan verification passed.");
