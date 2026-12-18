import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { findCourse, objectiveScores, questionBank, questionBankMap, resolveQuestions } from "../lib/finals/catalog";
import type { Objective, QuestionReview } from "../lib/finals/types";

function legacyObjectiveScores(objectives: Objective[], reviews: QuestionReview[]) {
  return objectives.flatMap((objective) => {
    const matching = reviews.filter((item) => item.objectiveIds.includes(objective.id));
    return matching.length ? [{
      ...objective,
      total: matching.length,
      correct: matching.filter((item) => item.correct).length,
    }] : [];
  });
}

const course = findCourse("pharmaceutical-care-i-health-module");
assert.ok(course, "missing pharmaceutical-care-i-health-module course");
const { data } = course;
const all = questionBank(data);
const bank = questionBankMap(data);

assert.equal(bank.size, all.length, "questionBankMap size matches questionBank length");

// 1. Parity checks for resolveQuestions with and without hoisted bank
const sampleIds = all.slice(0, 65).map(({ id }) => id);
assert.deepEqual(
  resolveQuestions(data, sampleIds, bank),
  resolveQuestions(data, sampleIds),
  "resolveQuestions with hoisted bank matches 2-argument call",
);
assert.deepEqual(resolveQuestions(data, [], bank), [], "resolveQuestions handles empty id list");
assert.throws(
  () => resolveQuestions(data, ["missing-question-id"], bank),
  { message: "A saved question is unavailable." },
  "resolveQuestions throws exact missing-question error with hoisted bank",
);
assert.throws(
  () => resolveQuestions(data, ["missing-question-id"]),
  { message: "A saved question is unavailable." },
  "resolveQuestions throws exact missing-question error without hoisted bank",
);

// 2. Parity and edge-case checks for objectiveScores
const testObjectives: Objective[] = [
  { id: "OBJ-A", title: "Objective A", topic: "Topic 1" },
  { id: "OBJ-ZERO", title: "Zero Match Objective", topic: "Topic 1" },
  { id: "OBJ-B", title: "Objective B", topic: "Topic 2" },
];
const makeReview = (id: string, objectiveIds: string[], correct: boolean): QuestionReview => ({
  id,
  response: "A",
  correct,
  rationale: "test",
  objectiveIds,
  sources: [],
});

// Empty reviews
assert.deepEqual(objectiveScores(testObjectives, []), [], "objectiveScores returns empty array for empty reviews");
assert.deepEqual(objectiveScores([], [makeReview("q1", ["OBJ-A"], true)]), [], "objectiveScores returns empty array for empty objectives");

// Duplicate objectiveIds on a single review, zero-match objective, unknown objective, and original ordering
const edgeReviews: QuestionReview[] = [
  makeReview("q1", ["OBJ-A", "OBJ-A"], true),
  makeReview("q2", ["OBJ-A", "OBJ-B", "OBJ-B"], false),
  makeReview("q3", ["OBJ-B"], true),
  makeReview("q4", ["OBJ-UNKNOWN"], true),
  makeReview("q5", [], false),
];
const edgeExpected = legacyObjectiveScores(testObjectives, edgeReviews);
const edgeActual = objectiveScores(testObjectives, edgeReviews);
assert.deepEqual(edgeActual, edgeExpected, "objectiveScores matches legacy implementation on edge cases");
assert.deepEqual(
  edgeActual.map(({ id, total, correct }) => ({ id, total, correct })),
  [
    { id: "OBJ-A", total: 2, correct: 1 },
    { id: "OBJ-B", total: 2, correct: 1 },
  ],
  "duplicate objectiveIds are deduplicated per review and zero-match objectives are omitted in original order",
);

// Full-course objectiveScores parity on pharmaceutical-care-i-health-module
const fullReviews: QuestionReview[] = all.map((question, index) =>
  makeReview(question.id, question.objectiveIds, index % 3 !== 0));
assert.deepEqual(
  objectiveScores(data.objectives, fullReviews),
  legacyObjectiveScores(data.objectives, fullReviews),
  "objectiveScores matches legacy implementation across full health-module dataset",
);

// 3. Benchmark: 200-attempt resolveQuestions & double objectiveScores on health-module
const attemptQuestionSets = Array.from({ length: 200 }, (_, i) => {
  const start = (i * 13) % (all.length - 65);
  return all.slice(start, start + 65).map(({ id }) => id);
});
const answeredReviews = fullReviews.filter((_, index) => index % 2 === 0);

// Warmup
for (let w = 0; w < 5; w++) {
  const warmBank = questionBankMap(data);
  for (const ids of attemptQuestionSets.slice(0, 10)) {
    resolveQuestions(data, ids);
    resolveQuestions(data, ids, warmBank);
  }
  legacyObjectiveScores(data.objectives, fullReviews);
  objectiveScores(data.objectives, fullReviews);
}

const unhoistedStart = performance.now();
for (const ids of attemptQuestionSets) resolveQuestions(data, ids);
const unhoistedMs = performance.now() - unhoistedStart;

const hoistedStart = performance.now();
const hoistedBank = questionBankMap(data);
for (const ids of attemptQuestionSets) resolveQuestions(data, ids, hoistedBank);
const hoistedMs = performance.now() - hoistedStart;

const legacyObjStart = performance.now();
legacyObjectiveScores(data.objectives, fullReviews);
legacyObjectiveScores(data.objectives, answeredReviews);
const legacyObjMs = performance.now() - legacyObjStart;

const singlePassObjStart = performance.now();
objectiveScores(data.objectives, fullReviews);
objectiveScores(data.objectives, answeredReviews);
const singlePassObjMs = performance.now() - singlePassObjStart;

console.log(
  `Verified catalog parity (${all.length} questions, ${data.objectives.length} objectives). ` +
  `200 resolveQuestions: ${unhoistedMs.toFixed(2)} ms -> ${hoistedMs.toFixed(2)} ms (${(unhoistedMs / hoistedMs).toFixed(1)}x faster). ` +
  `2x objectiveScores: ${legacyObjMs.toFixed(2)} ms -> ${singlePassObjMs.toFixed(2)} ms (${(legacyObjMs / singlePassObjMs).toFixed(1)}x faster).`,
);
