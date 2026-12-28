import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QuickDrillsPanel } from "../components/finals/QuickDrillsPanel";
import type { DrillPoolItem } from "../lib/finals/drill-pool";
import { allQuestions, deduplicateDrillQuestions, drillPoolItems, drillQuestions, findCourse, objectiveScores, publicQuestion, reviewQuestion, validateCourse } from "../lib/finals/catalog";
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

// Duplicate stem merging keeps missed over correct with rank 1 regardless of order,
// and keeps answered (correct) over unanswered alias with rank 2 regardless of order.
{
  const dupMissed = { ...alias, id: "q-missed-dup", stem: correct.stem };
  const dupCorrect = { ...correct, id: "q-correct-dup" };
  const dupProgress = new Map([
    [dupMissed.id, { answered: true, missed: true, flagged: false }],
    [dupCorrect.id, { answered: true, missed: false, flagged: true }],
  ]);
  for (const ordered of [
    [dupMissed, dupCorrect],
    [dupCorrect, dupMissed],
  ]) {
    const merged = deduplicateDrillQuestions(ordered, dupProgress);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].question.id, dupMissed.id, "missed duplicate wins over correct duplicate");
    assert.deepEqual(merged[0].state, { answered: true, missed: true, flagged: true });
    assert.equal(merged[0].rank, 1, "merged missed+correct duplicate has missed rank 1");
  }

  const unansweredAlias = { ...alias, id: "q-unanswered-alias", stem: correct.stem };
  for (const ordered of [
    [dupCorrect, unansweredAlias],
    [unansweredAlias, dupCorrect],
  ]) {
    const merged = deduplicateDrillQuestions(ordered, dupProgress);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].question.id, dupCorrect.id, "answered duplicate wins over unanswered alias");
    assert.equal(merged[0].rank, 2, "merged answered+unanswered duplicate keeps rank 2");
  }

  const singleObjId = unseen.objectiveIds[0];
  const singleObjPool = {
    ...data,
    finalScope: undefined,
    drills: [],
    exams: {
      V1: [
        { ...correct, id: "s-correct", objectiveIds: [singleObjId] },
        { ...missed, id: "s-missed", objectiveIds: [singleObjId] },
        { ...unseen, id: "s-unseen", objectiveIds: [singleObjId] },
      ],
    },
  };
  const singleObjProgress = new Map([
    ["s-missed", { answered: true, missed: true, flagged: false }],
    ["s-correct", { answered: true, missed: false, flagged: false }],
  ]);
  assert.deepEqual(
    drillQuestions(singleObjPool, singleObjId, 10, singleObjProgress, { pool: "all" }).map(({ id }) => id),
    ["s-unseen", "s-missed", "s-correct"],
    "single-objective drill with progress ranks unanswered, missed, then correct",
  );

  const attemptsSrc = readFileSync(new URL("../lib/finals/attempts.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    attemptsSrc,
    /\bconst\s+needsProgress\b/,
    "attempts.ts must not skip drillProgress for single-topic or single-objective quick drills",
  );
  assert.match(
    attemptsSrc,
    /const\s+progress\s*=\s*await\s+drillProgress\(scope,\s*courseDataPromise\);/,
    "attempts.ts unconditionally loads drillProgress for quick drills",
  );
}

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

// QuickDrillsPanel count clamping, oversized preset disabling, and noValidate regression checks
{
  const makeItems = (count: number): DrillPoolItem[] =>
    Array.from({ length: count }, (_, idx) => ({
      id: `q-${idx + 1}`,
      objectiveIds: ["OBJ-1"],
      answered: false,
      missed: false,
      flagged: false,
    }));

  const renderQuickDrills = (drillItems: DrillPoolItem[] | undefined, drillPoolLoading = false) =>
    renderToStaticMarkup(
      React.createElement(QuickDrillsPanel, {
        hasCatalogDrills: true,
        objectives: [{ id: "OBJ-1", topic: "Topic A", title: "Objective 1" }],
        drillableObjectiveIds: ["OBJ-1"],
        calculationTopics: [],
        drillItems,
        drillPoolLoading,
        calculationFocus: "mixed",
        onCalculationFocusChange: () => {},
        busy: false,
        onStartQuickDrill: () => {},
        onStartCalculationDrill: () => {},
      }),
    );

  const parsePresets = (html: string) =>
    [...html.matchAll(/<button[^>]*class="drill-count-btn"[^>]*>(\d+)<\/button>/g)].map((match) => ({
      preset: Number(match[1]),
      disabled: /\bdisabled(?:=""|(?=\s|>))/.test(match[0]),
      pressed: /aria-pressed="true"/.test(match[0]),
    }));

  const parseCountInput = (html: string) => {
    const match = /<input[^>]*class="drill-count-input"[^>]*>/.exec(html);
    assert.ok(match, "expected .drill-count-input in QuickDrillsPanel");
    const max = /\bmax="(\d+)"/.exec(match[0])?.[1];
    const value = /\bvalue="(\d+)"/.exec(match[0])?.[1];
    return { max: Number(max), value: Number(value) };
  };

  // 1. Small pool (3 items < default 10): clamps input value & max to 3, disables all presets, sets noValidate
  const smallHtml = renderQuickDrills(makeItems(3));
  assert.match(smallHtml, /<form[^>]*class="drill-form"[^>]*\bnovalidate(?:=""|(?=\s|>))/i, "drill-form has noValidate");
  assert.deepEqual(parseCountInput(smallHtml), { max: 3, value: 3 }, "small pool clamps count input to availableCount");
  assert.deepEqual(parsePresets(smallHtml), [
    { preset: 5, disabled: true, pressed: false },
    { preset: 10, disabled: true, pressed: false },
    { preset: 20, disabled: true, pressed: false },
    { preset: 40, disabled: true, pressed: false },
  ]);
  assert.match(smallHtml, /<button type="submit" class="button primary">Start study drill \(3 questions\)<\/button>/);

  // 2. Exact-preset pool (5 items): clamps to 5, enables & presses 5, disables 10/20/40
  const fiveHtml = renderQuickDrills(makeItems(5));
  assert.deepEqual(parseCountInput(fiveHtml), { max: 5, value: 5 });
  assert.deepEqual(parsePresets(fiveHtml), [
    { preset: 5, disabled: false, pressed: true },
    { preset: 10, disabled: true, pressed: false },
    { preset: 20, disabled: true, pressed: false },
    { preset: 40, disabled: true, pressed: false },
  ]);

  // 3. Medium pool (7 items): clamps to 7, enables 5 (not pressed), disables 10/20/40
  const sevenHtml = renderQuickDrills(makeItems(7));
  assert.deepEqual(parseCountInput(sevenHtml), { max: 7, value: 7 });
  assert.deepEqual(parsePresets(sevenHtml), [
    { preset: 5, disabled: false, pressed: false },
    { preset: 10, disabled: true, pressed: false },
    { preset: 20, disabled: true, pressed: false },
    { preset: 40, disabled: true, pressed: false },
  ]);

  // 4. Larger pool (25 items): keeps default 10, enables 5/10/20 (10 pressed), disables 40
  const largeHtml = renderQuickDrills(makeItems(25));
  assert.deepEqual(parseCountInput(largeHtml), { max: 25, value: 10 });
  assert.deepEqual(parsePresets(largeHtml), [
    { preset: 5, disabled: false, pressed: false },
    { preset: 10, disabled: false, pressed: true },
    { preset: 20, disabled: false, pressed: false },
    { preset: 40, disabled: true, pressed: false },
  ]);

  // 5. Empty pool (0 items): disables all presets and submit button, renders empty pool notice
  const emptyHtml = renderQuickDrills(makeItems(0));
  assert.deepEqual(parsePresets(emptyHtml), [
    { preset: 5, disabled: true, pressed: false },
    { preset: 10, disabled: true, pressed: false },
    { preset: 20, disabled: true, pressed: false },
    { preset: 40, disabled: true, pressed: false },
  ]);
  assert.match(emptyHtml, /<button type="submit" class="button primary" disabled="">Start study drill<\/button>/);
  assert.match(emptyHtml, /drill-empty-notice/);

  // 6. Loading pool (undefined): keeps default 10, max 40, all presets enabled with 10 pressed
  const loadingHtml = renderQuickDrills(undefined, true);
  assert.deepEqual(parseCountInput(loadingHtml), { max: 40, value: 10 });
  assert.deepEqual(parsePresets(loadingHtml), [
    { preset: 5, disabled: false, pressed: false },
    { preset: 10, disabled: false, pressed: true },
    { preset: 20, disabled: false, pressed: false },
    { preset: 40, disabled: false, pressed: false },
  ]);
}

console.log(
  `Verified ${allQuestions(data).length} items, ${data.objectives.length} objectives and ${data.documents.length} files across ${Object.keys(data.exams).length} versions; grade and retrieval checks passed.`,
);
