import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  filterObjectives,
  objectiveAccuracy,
  objectiveStatus,
  summarizeLecture,
  summarizeObjectives,
  type ObjectiveCoverageItem,
} from "../lib/finals/objectives-mastery";
import type { CourseData } from "../lib/finals/types";

const item = (
  id: string,
  answered: number,
  correct: number,
  options: { topic?: string; coveragePriority?: boolean; drillAvailable?: boolean } = {},
): ObjectiveCoverageItem => ({
  id,
  title: `Objective ${id}`,
  topic: options.topic ?? "Lecture 1",
  answered,
  correct,
  drillAvailable: options.drillAvailable ?? true,
  ...(options.coveragePriority ? { coveragePriority: true } : {}),
});

// 1. 4 of 4 practiced at 25% accuracy -> 25% accuracy, 100% danger segment, 0% good/caution
const lowAccuracyLecture = [
  item("L1-1", 4, 1),
  item("L1-2", 4, 1),
  item("L1-3", 4, 1),
  item("L1-4", 4, 1),
];
const lowSummary = summarizeLecture(lowAccuracyLecture);
assert.equal(lowSummary.practiced, 4);
assert.equal(lowSummary.total, 4);
assert.equal(lowSummary.accuracy, 25);
assert.equal(lowSummary.mastered, 0);
assert.equal(lowSummary.caution, 0);
assert.equal(lowSummary.danger, 4);
assert.equal(lowSummary.unpracticed, 0);
assert.deepEqual(lowSummary.segments, { masteredPct: 0, cautionPct: 0, dangerPct: 100 });

// 2. Unpracticed lecture -> 0/4 practiced, null accuracy, all segments 0%
const unpracticedLecture = [
  item("L2-1", 0, 0, { topic: "Lecture 2" }),
  item("L2-2", 0, 0, { topic: "Lecture 2" }),
  item("L2-3", 0, 0, { topic: "Lecture 2" }),
  item("L2-4", 0, 0, { topic: "Lecture 2" }),
];
const unpracticedSummary = summarizeLecture(unpracticedLecture);
assert.equal(unpracticedSummary.practiced, 0);
assert.equal(unpracticedSummary.total, 4);
assert.equal(unpracticedSummary.accuracy, null);
assert.equal(unpracticedSummary.unpracticed, 4);
assert.deepEqual(unpracticedSummary.segments, { masteredPct: 0, cautionPct: 0, dangerPct: 0 });

// 3. Mixed lecture covering mastered (>=80), caution (60-79), danger (<60), unpracticed
const mixedLecture = [
  item("L3-1", 3, 3, { topic: "PPCP Documentation" }), // 100% mastered
  item("L3-2", 3, 1, { topic: "PPCP Documentation", coveragePriority: true }), // 33% danger
  item("L3-3", 3, 2, { topic: "PPCP Documentation" }), // 67% caution
  item("L3-4", 0, 0, { topic: "PPCP Documentation" }), // unpracticed
];
assert.equal(objectiveAccuracy(mixedLecture[0]), 100);
assert.equal(objectiveStatus(mixedLecture[0]), "mastered");
assert.equal(objectiveAccuracy(mixedLecture[1]), 33);
assert.equal(objectiveStatus(mixedLecture[1]), "danger");
assert.equal(objectiveAccuracy(mixedLecture[2]), 67);
assert.equal(objectiveStatus(mixedLecture[2]), "caution");
assert.equal(objectiveAccuracy(mixedLecture[3]), null);
assert.equal(objectiveStatus(mixedLecture[3]), "unpracticed");

const mixedLectureSummary = summarizeLecture(mixedLecture);
assert.equal(mixedLectureSummary.practiced, 3);
assert.equal(mixedLectureSummary.total, 4);
assert.equal(mixedLectureSummary.accuracy, 67);
assert.deepEqual(mixedLectureSummary.segments, { masteredPct: 25, cautionPct: 25, dangerPct: 25 });

// 4. Boundary thresholds (80% mastered, 79% caution, 60% caution, 59% danger)
assert.equal(objectiveStatus(item("B1", 5, 4)), "mastered");
assert.equal(objectiveStatus(item("B2", 100, 79)), "caution");
assert.equal(objectiveStatus(item("B3", 5, 3)), "caution");
assert.equal(objectiveStatus(item("B4", 100, 59)), "danger");

// 5. Course-wide summary & filters
const courseSummary = summarizeObjectives(mixedLecture);
assert.equal(courseSummary.total, 4);
assert.equal(courseSummary.practiced, 3);
assert.equal(courseSummary.unpracticed, 1);
assert.equal(courseSummary.mastered, 1);
assert.equal(courseSummary.needsReview, 2);
assert.equal(courseSummary.highPriority, 1);
assert.equal(courseSummary.accuracy, 67);

assert.equal(filterObjectives(mixedLecture, "all").length, 4);
assert.deepEqual(
  filterObjectives(mixedLecture, "needs-review").map((o) => o.id),
  ["L3-2", "L3-3"],
);
assert.deepEqual(
  filterObjectives(mixedLecture, "unpracticed").map((o) => o.id),
  ["L3-4"],
);
assert.deepEqual(
  filterObjectives(mixedLecture, "high-priority").map((o) => o.id),
  ["L3-2"],
);

// 6. Health Module catalog has 13 high-priority objectives preserved
const healthPath = path.join(process.cwd(), "data", "pharmaceutical-care-i-health-module.json");
const healthData = JSON.parse(fs.readFileSync(healthPath, "utf8")) as CourseData;
const healthCoverage: ObjectiveCoverageItem[] = healthData.objectives.map(
  ({ id, title, topic, coveragePriority }) => ({
    id,
    title,
    topic,
    ...(coveragePriority ? { coveragePriority } : {}),
    answered: 0,
    correct: 0,
    drillAvailable: true,
  }),
);
const healthSummary = summarizeObjectives(healthCoverage);
assert.equal(healthSummary.highPriority, 13);
assert.equal(filterObjectives(healthCoverage, "high-priority").length, 13);
assert.ok(
  ["CUM-LO1", "CUM-LO2", "CUM-LO3", "CUM-LO4"].every((id) =>
    filterObjectives(healthCoverage, "high-priority").some((o) => o.id === id),
  ),
);

console.log("verify-objectives-mastery: all assertions passed");
