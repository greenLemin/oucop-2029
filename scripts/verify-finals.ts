import assert from "node:assert/strict";
import { allQuestions, drillQuestions, findCourse, objectiveScores, publicQuestion, reviewQuestion, validateCourse } from "../lib/finals/catalog";
import { findEvidence } from "../lib/finals/evidence";

const course = findCourse("pharmacy-practice-iii");
assert.ok(course);
const { data } = course;
validateCourse(data);
assert.equal(data.documents.length, 31);
assert.equal(data.objectives.length, 29);
assert.equal(data.pages.length, 257);
assert.equal(Object.keys(data.exams).length, 5);
assert.equal(allQuestions(data).length, 250);
assert.equal(data.documents.filter((doc) => doc.kind === "exam-key").length, 5);
assert.ok(data.pages.every((page) => !page.documentId.startsWith("practice-v")));

for (const exam of Object.values(data.exams)) {
  const answers = Object.fromEntries(exam.map((question) => { assert.ok(question.answer); return [question.id, question.answer]; }));
  const state = { questionIds: exam.map(({ id }) => id), answers, flags: [], checked: [], cursor: 0 };
  const result = exam.map((question) => reviewQuestion(question, state));
  assert.ok(result.every(({ correct }) => correct));
  assert.ok(objectiveScores(data.objectives, result).every(({ total, correct }) => total === correct));
  for (const question of exam) {
    assert.deepEqual(Object.keys(publicQuestion(question)), ["id", "number", "stem", "options"]);
  }
}
const objectivesWithoutDrills = [];
for (const objective of data.objectives) {
  const questions = drillQuestions(data, objective.id);
  if (!questions.length) objectivesWithoutDrills.push(objective.id);
  assert.ok(questions.every((question) => question.objectiveIds.includes(objective.id)));
}
assert.deepEqual(objectivesWithoutDrills, ["TOP-DRUGS"]);

assert.equal(drillQuestions(data, "mixed").length, 10);
assert.equal(drillQuestions(data, "unknown").length, 0);
const fixtureQuestions = allQuestions(data).slice(0, 4);
const [unseen, missed, correct, alias] = fixtureQuestions;
const pool = { ...data, exams: { V1: [unseen, missed, correct, { ...alias, stem: correct.stem }] } };
const progress = new Map([[missed.id, true], [correct.id, false]]);
assert.deepEqual(drillQuestions(pool, "mixed", 10, progress).map(({ id }) => id), [unseen.id, missed.id, correct.id]);
const evidence = findEvidence(data, "occlusive ointment corticosteroid vehicle", "Topical Corticosteroids");
assert.ok(evidence.length && evidence.some((item) => item.text.toLowerCase().includes("ointment")));
assert.ok(evidence.every((item) => !item.source.documentId.startsWith("practice-v")));
assert.equal(findEvidence(data, "suddenlynonexistentnoun").length, 0);
console.log("Verified 250 items, 29 objectives and 31 files across 5 versions; grade and retrieval checks passed.");
