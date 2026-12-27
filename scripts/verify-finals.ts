import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { allQuestions, drillPoolItems, drillQuestions, findCourse, objectiveScores, publicQuestion, reviewQuestion, validateCourse } from "../lib/finals/catalog";
import { findEvidence } from "../lib/finals/evidence";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") return { url: "data:text/javascript,export const env = {};", shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { Statement } = await import("../db");
const { LATEST_COURSE_PRACTICE_VERSIONS_SQL } = await import("../lib/finals/attempts");

{
  const now = 1_700_000_000_000;
  const compiled = new Statement(LATEST_COURSE_PRACTICE_VERSIONS_SQL)
    .bind("user-1", "pharmacy-practice-iii", now)
    .compile();
  assert.match(compiled.query, /\)\s+AS\s+ranked\s+WHERE\s+rank=1\b/);
  assert.ok(compiled.query.includes('AS "submittedAt"'));
  assert.ok(compiled.query.includes("AS rank "));
  assert.ok(!compiled.query.includes("?"));
  assert.ok(compiled.query.includes("user_id=($1->>0)"));
  assert.ok(compiled.query.includes("course=($1->>1)"));
  assert.ok(compiled.query.includes("deadline>($1->>2)::bigint"));
  assert.deepEqual(compiled.args, ["user-1", "pharmacy-practice-iii", now]);
}

const course = findCourse("pharmacy-practice-iii");
assert.ok(course);
const { data } = course;
validateCourse(data);
assert.equal(data.documents.length, 44);
assert.equal(data.objectives.length, 33);
assert.equal(data.pages.length, 257);
assert.equal(Object.keys(data.exams).length, 10);
assert.equal(allQuestions(data).length, 450);
assert.equal(data.documents.filter((doc) => doc.kind === "exam-key").length, 10);
assert.ok(data.pages.every((page) => !page.documentId.startsWith("practice-v")));

for (const exam of Object.values(data.exams)) {
  const answers = Object.fromEntries(exam.map((question) => {
    if (question.fields?.length) {
      return [question.id, Object.fromEntries(question.fields.map(({ id, expected }) => [id, expected]))];
    }
    assert.ok(question.answer);
    return [question.id, question.answer];
  }));
  const state = { questionIds: exam.map(({ id }) => id), answers, flags: [], checked: [], cursor: 0 };
  const result = exam.map((question) => reviewQuestion(question, state));
  assert.ok(result.every(({ correct }) => correct));
  assert.ok(objectiveScores(data.objectives, result).every(({ total, correct }) => total === correct));
  for (const question of exam) {
    const pub = publicQuestion(question);
    if (question.fields?.length) {
      assert.deepEqual(Object.keys(pub), ["id", "number", "stem", "options", "fields"]);
      assert.ok(pub.fields?.every((field) => !("expected" in field) && !("accepted" in field)));
    } else {
      assert.deepEqual(Object.keys(pub), ["id", "number", "stem", "options"]);
    }
  }
}
const objectivesWithoutDrills = [];
for (const objective of data.objectives) {
  const questions = drillQuestions(data, objective.id);
  if (!questions.length) objectivesWithoutDrills.push(objective.id);
  assert.ok(questions.every((question) => question.objectiveIds.includes(objective.id)));
}
assert.deepEqual(objectivesWithoutDrills, [
  "NEW-REVIEW",
  "NEW-L1",
  "NEW-L2",
  "NEW-L3",
  "NEW-L4",
  "NEW-L5",
  "NEW-L6",
]);

assert.equal(drillQuestions(data, "mixed").length, 10);
assert.equal(drillQuestions(data, "unknown").length, 0);
const fixtureQuestions = allQuestions(data).slice(0, 4);
const [unseen, missed, correct, alias] = fixtureQuestions;
const pool = { ...data, finalScope: undefined, drills: [], exams: { V1: [unseen, missed, correct, { ...alias, stem: correct.stem }] } };
const progress = new Map([[missed.id, true], [correct.id, false]]);
assert.deepEqual(drillQuestions(pool, "mixed", 10, progress).map(({ id }) => id), [unseen.id, missed.id, correct.id]);

// Qbank pool filtering (unused, incorrect, flagged), multi-topic selection, and count presets
const richProgress = new Map([
  [missed.id, { answered: true, missed: true, flagged: false }],
  [correct.id, { answered: true, missed: false, flagged: true }],
]);
assert.deepEqual(
  drillQuestions(pool, "mixed", 10, richProgress, { pool: "unused" }).map(({ id }) => id),
  [unseen.id],
);
assert.deepEqual(
  drillQuestions(pool, "mixed", 10, richProgress, { pool: "incorrect" }).map(({ id }) => id),
  [missed.id],
);
assert.deepEqual(
  drillQuestions(pool, "mixed", 10, richProgress, { pool: "flagged" }).map(({ id }) => id),
  [correct.id],
);
const poolMeta = drillPoolItems(pool, richProgress);
assert.equal(poolMeta.length, 3);
assert.equal(poolMeta.filter((item) => !item.answered).length, 1);
assert.equal(poolMeta.filter((item) => item.missed).length, 1);
assert.equal(poolMeta.filter((item) => item.flagged).length, 1);

const distinctTopics = [...new Set(data.objectives.map(({ topic }) => topic))].filter(
  (topic) => drillQuestions(data, topic, 10).length > 0,
);
assert.ok(distinctTopics.length >= 2, "expected at least two drillable topics");
const [topicA, topicB] = distinctTopics;
const topicABObjectiveIds = new Set(
  data.objectives.filter(({ topic }) => topic === topicA || topic === topicB).map(({ id }) => id),
);
const multiTopic = drillQuestions(data, "mixed", 20, undefined, { topics: [topicA, topicB] });
assert.ok(multiTopic.length > 0 && multiTopic.length <= 20, "multi-topic drill respects requested count");
assert.ok(
  multiTopic.every((question) => question.objectiveIds.some((id) => topicABObjectiveIds.has(id))),
  "multi-topic drill returns questions exclusively from selected topics",
);
const evidence = findEvidence(data, "occlusive ointment corticosteroid vehicle", "Topical Corticosteroids");
assert.ok(evidence.length && evidence.some((item) => item.text.toLowerCase().includes("ointment")));
assert.ok(evidence.every((item) => !item.source.documentId.startsWith("practice-v")));
assert.equal(findEvidence(data, "suddenlynonexistentnoun").length, 0);
console.log(
  `Verified ${allQuestions(data).length} items, ${data.objectives.length} objectives and ${data.documents.length} files across ${Object.keys(data.exams).length} versions; grade and retrieval checks passed.`,
);
