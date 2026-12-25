import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { allQuestions, drillQuestions, findCourse, objectiveScores, publicQuestion, reviewQuestion, validateCourse } from "../lib/finals/catalog";
import { findEvidence } from "../lib/finals/evidence";
import { studyPriorities, type Coverage, type StudySignal } from "../lib/finals/study-plan";
import type { Answer, Objective, QuestionReview } from "../lib/finals/types";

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

{
  const naiveStudyPriorities = (
    coverage: Coverage[],
    misses: StudySignal[] = [],
    confidence: Record<string, number> = {},
    now = Date.now(),
  ) =>
    coverage
      .map((objective) => {
        const related = misses.filter((m) => m.objectiveIds.includes(objective.id));
        const missed = related.filter((m) => m.missed).length;
        const flagged = related.filter((m) => m.flagged).length;
        const lowConfidence = related.filter((m) => confidence[m.id] === 1).length;
        const due = related.filter((m) => m.dueAt && m.dueAt <= now).length;
        const score =
          missed * 4 +
          flagged * 2 +
          lowConfidence * 3 +
          due * 2 +
          (objective.answered ? 1 - objective.correct / objective.answered : 0.5);
        const reasons = [
          missed && `${missed} missed`,
          flagged && `${flagged} flagged`,
          lowConfidence && `${lowConfidence} low confidence`,
          due && `${due} due`,
        ].filter(Boolean);
        return {
          ...objective,
          score,
          reason: reasons.length
            ? reasons.join(" · ")
            : objective.answered
              ? `${objective.correct} of ${objective.answered} correct`
              : "Not practiced yet",
        };
      })
      .sort((a, b) => b.score - a.score);

  const naiveObjectiveScores = (objectives: Objective[], reviews: QuestionReview[]) =>
    objectives.flatMap((objective) => {
      const matching = reviews.filter((item) => item.objectiveIds.includes(objective.id));
      return matching.length
        ? [
            {
              ...objective,
              total: matching.length,
              correct: matching.filter((item) => item.correct).length,
            },
          ]
        : [];
    });

  const now = 1_700_000_000_000;
  const edgeObjectives: Objective[] = [
    { id: "OBJ-A", title: "Alpha", topic: "Topic 1" },
    { id: "OBJ-B", title: "Beta", topic: "Topic 1" },
    { id: "OBJ-C", title: "Gamma", topic: "Topic 2" },
    { id: "OBJ-D", title: "Delta", topic: "Topic 2" },
  ];
  const edgeCoverage: Coverage[] = [
    { id: "OBJ-A", title: "Alpha", topic: "Topic 1", answered: 0, correct: 0 },
    { id: "OBJ-B", title: "Beta", topic: "Topic 1", answered: 4, correct: 3 },
    { id: "OBJ-C", title: "Gamma", topic: "Topic 2", answered: 2, correct: 2 },
    { id: "OBJ-D", title: "Delta", topic: "Topic 2", answered: 0, correct: 0 },
  ];
  const edgeMisses: StudySignal[] = [
    { id: "q1", missed: true, flagged: true, objectiveIds: ["OBJ-A", "OBJ-A", "OBJ-B"], dueAt: now },
    { id: "q2", missed: false, flagged: false, objectiveIds: ["OBJ-B", "UNKNOWN"], dueAt: now - 1 },
    { id: "q3", missed: false, flagged: true, objectiveIds: ["OBJ-C", "OBJ-C"], dueAt: now + 1 },
    { id: "q4", missed: false, flagged: false, objectiveIds: ["OBJ-D"], dueAt: 0 },
    { id: "q5", missed: true, flagged: false, objectiveIds: [], dueAt: now - 500 },
  ];
  const edgeConfidence: Record<string, number> = { q1: 1, q2: 1, q3: 2, q4: 0 };

  assert.deepEqual(studyPriorities([], edgeMisses, edgeConfidence, now), []);
  assert.deepEqual(studyPriorities(edgeCoverage, [], {}, now), naiveStudyPriorities(edgeCoverage, [], {}, now));
  assert.deepEqual(
    studyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now),
    naiveStudyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now),
  );
  // Verify due counts update when `now` advances (e.g. 60-second StudyDesk clock tick)
  assert.deepEqual(
    studyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now + 60_000),
    naiveStudyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now + 60_000),
  );

  const edgeReviews: QuestionReview[] = [
    { id: "r1", response: "A", correct: true, rationale: "", objectiveIds: ["OBJ-A", "OBJ-A", "OBJ-B"], sources: [] },
    { id: "r2", response: "B", correct: false, rationale: "", objectiveIds: ["OBJ-B", "UNKNOWN"], sources: [] },
    { id: "r3", response: "C", correct: true, rationale: "", objectiveIds: [], sources: [] },
  ];
  assert.deepEqual(objectiveScores([], edgeReviews), []);
  assert.deepEqual(objectiveScores(edgeObjectives, []), []);
  assert.deepEqual(objectiveScores(edgeObjectives, edgeReviews), naiveObjectiveScores(edgeObjectives, edgeReviews));

  // Full 74-objective, 725-question course bank equivalence and benchmark
  const healthCourse = findCourse("pharmaceutical-care-i-health-module");
  assert.ok(healthCourse);
  const healthData = healthCourse.data;
  const fullBank = [...allQuestions(healthData), ...(healthData.drills ?? [])];
  assert.equal(healthData.objectives.length, 74);
  assert.equal(fullBank.length, 725);

  const fullAnswers: Record<string, Answer> = Object.fromEntries(
    fullBank.map((q, i) => [q.id, i % 3 === 0 ? (q.answer === "A" ? "B" : "A") : (q.answer ?? "A")]),
  );
  const fullState = { questionIds: fullBank.map((q) => q.id), answers: fullAnswers, flags: [], checked: [], cursor: 0 };
  const fullReviews = fullBank.map((q) => reviewQuestion(q, fullState));
  const fullCoverage: Coverage[] = healthData.objectives.map((o, i) => ({
    id: o.id,
    title: o.title,
    topic: o.topic,
    answered: i % 5 === 0 ? 0 : 10,
    correct: i % 5 === 0 ? 0 : 7,
  }));
  const fullMisses: StudySignal[] = fullBank.map((q, i) => ({
    id: q.id,
    missed: i % 3 === 0,
    flagged: i % 5 === 0,
    objectiveIds: q.objectiveIds,
    dueAt: i % 4 === 0 ? now - 1000 : now + 100_000,
  }));
  const fullConfidence = Object.fromEntries(fullBank.map((q, i) => [q.id, i % 7 === 0 ? 1 : 3]));

  assert.deepEqual(
    objectiveScores(healthData.objectives, fullReviews),
    naiveObjectiveScores(healthData.objectives, fullReviews),
  );
  assert.deepEqual(
    studyPriorities(fullCoverage, fullMisses, fullConfidence, now),
    naiveStudyPriorities(fullCoverage, fullMisses, fullConfidence, now),
  );

  const iters = 50;
  let t0 = performance.now();
  for (let i = 0; i < iters; i++) objectiveScores(healthData.objectives, fullReviews);
  const objMs = (performance.now() - t0) / iters;
  t0 = performance.now();
  for (let i = 0; i < iters; i++) studyPriorities(fullCoverage, fullMisses, fullConfidence, now);
  const prioMs = (performance.now() - t0) / iters;
  console.log(
    `Verified objectiveScores and studyPriorities equivalence on ${healthData.objectives.length} objectives x ${fullBank.length} questions (avg over ${iters} runs: objectiveScores=${objMs.toFixed(3)}ms, studyPriorities=${prioMs.toFixed(3)}ms).`,
  );
}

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
