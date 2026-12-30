import assert from "node:assert/strict";
import module from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { edition, editionPages } from "./lib/editions";

import { existsSync, readFileSync } from "node:fs";
import { finalObjectives, finalQuestionTargets, finalTeachingPage } from "../lib/finals/final-scope";
import { examDocumentId, featuredVersions, isMockVersion, versionTitle } from "../lib/finals/premade";
import { allQuestions, courses, drillPool, findCourse, objectiveScores, questionBank, resolveQuestions, reviewQuestion, validateCourse } from "../lib/finals/catalog";
import { balancedObjectiveTargets } from "../lib/finals/custom-types";
import { studyPriorities, type Coverage, type StudySignal } from "../lib/finals/study-plan";
import {
  hasPendingLocalConfidenceForFilter,
  isReviewItemLaunchableForFilter,
  mergeReviewItemsWithLocalConfidence,
} from "../lib/finals/review-local";
import { syncStudyCourse } from "../components/finals/useStudy";
import type { StudyItem } from "../lib/finals/study-items";
import type { Answer, CourseData, Document, Objective, Question, QuestionReview, ReviewItem } from "../lib/finals/types";

const expected: Record<string, { documents: number; pages: number }> = {
  pharmacokinetics: { documents: 31, pages: 823 },
  "pharmaceutical-care-i-health-module": { documents: 44, pages: 1709 },
  "pharmaceutical-biotechnology": { documents: 31, pages: 817 },
  "principles-of-drug-action-ii": { documents: 36, pages: 1015 },
  "public-health-policy": { documents: 16, pages: 734 },
  "pharmacy-practice-iii": { documents: 44, pages: 643 },
};

const mockVersions = ["V6", "V7", "V8", "V9", "V10"];
const mockFormats: Record<string, { total: number; written: number; choices: number }> = {
  pharmacokinetics: { total: 34, written: 11, choices: 4 },
  "pharmaceutical-biotechnology": { total: 30, written: 0, choices: 5 },
  "pharmacy-practice-iii": { total: 40, written: 7, choices: 4 },
  "principles-of-drug-action-ii": { total: 50, written: 0, choices: 5 },
};
const legacyVersions = ["V1", "V2", "V3", "V4", "V5"];
const legacyExamEntries = (exams: NonNullable<ReturnType<typeof findCourse>>["data"]["exams"]) =>
  Object.entries(exams).filter(([version]) => !isMockVersion(version));

let totalDocuments = 0;
let totalMocks = 0;
let totalMockQuestions = 0;
let totalPages = 0;
for (const summary of courses) {
  const course = findCourse(summary.id);
  assert.ok(course, `${summary.id}: missing course`);
  assert.equal(course.data.documents.length, expected[course.id].documents, `${course.id}: document count`);
  assert.equal(course.data.documents.reduce((sum, document) => sum + document.pages, 0),
    expected[course.id].pages, `${course.id}: page count`);
  assert.equal(new Set(course.data.documents.map(({ id }) => id)).size, course.data.documents.length,
    `${course.id}: duplicate document IDs`);
  validateCourse(course.data);
  const update = edition(course.id);
  if (update) {
    const pages = editionPages(course.data, update);
    for (const doc of course.data.documents.filter(d => Object.hasOwn(update.files, d.id))) {
      assert.equal(update.files[doc.id], doc.sha256);
      assert.equal(pages.filter(p => p.documentId === doc.id).length, doc.pages);
    }
    assert.ok(pages.every(p => !/§\d+_|undefined/.test(p.text)));
  }
  const searchableText = JSON.stringify({
    pages: course.data.pages,
    objectives: course.data.objectives,
    exams: course.data.exams,
    drills: course.data.drills,
  });
  assert.doesNotMatch(searchableText, /\b[\w.%+-]+\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+)+/gi,
    `${course.id}: raw email address in bundled course text`);
  for (const figure of questionBank(course.data).flatMap(({ figures }) => figures ?? [])) {
    assert.match(figure.image, /^\/finals\/figures\/.+\.(?:webp|png|jpg)$/);
    assert.ok(existsSync(new URL("../public" + figure.image, import.meta.url)), `${figure.id}: static figure missing`);
  }
  const featured = featuredVersions(Object.keys(course.data.exams));
  const format = mockFormats[course.id];
  if (format) {
    const finalScope: CourseData["finalScope"] = course.data.finalScope;
    assert.ok(finalScope, `${course.id}: final blueprint`);
    assert.deepEqual(featured, mockVersions, `${course.id}: featured versions`);
    assert.deepEqual(Object.keys(course.data.exams), [...legacyVersions, ...mockVersions]);
    assert.ok(course.data.documents.some(({ id, kind }) => id === "final-exam-scope" && kind === "scope-guide"));
    assert.equal(finalScope.topics.reduce((total, topic) => total + topic.count, 0), format.total);
    const activeObjectives = new Set(finalObjectives(course.data).map(({ id }) => id));
    const topicByObjective = new Map(finalScope.topics.flatMap((topic) => topic.objectiveIds.map((id) => [id, topic.title])));
    assert.equal(topicByObjective.size, activeObjectives.size, `${course.id}: objective blueprint coverage`);
    for (const objective of activeObjectives) assert.ok(topicByObjective.has(objective), objective);
    for (const [documentId, eligible] of Object.entries(finalScope.teaching)) {
      const document = course.data.documents.find(({ id }) => id === documentId);
      assert.ok(document, documentId);
      assert.ok(!["exam", "exam-key", "scope-guide", "assignment-key"].includes(document.kind), documentId);
      if (eligible !== true) {
        assert.equal(new Set(eligible).size, eligible.length, documentId);
        assert.ok(eligible.every((page) => Number.isInteger(page) && page >= 1 && page <= document.pages), documentId);
      }
    }
    assert.ok(drillPool(course.data).every(({ objectiveIds }) => objectiveIds.every((id) => activeObjectives.has(id))));
    const coveredObjectives = new Set(drillPool(course.data).flatMap(({ objectiveIds }) => objectiveIds));
    const missingObjectives = [...activeObjectives].filter((id) => !coveredObjectives.has(id));
    assert.deepEqual(
      missingObjectives,
      [],
      `${course.id}: active objectives missing from drillPool (${missingObjectives.join(", ")})`,
    );
    for (const [index, version] of featured.entries()) {
      const questions: Question[] = course.data.exams[version];
      assert.equal(versionTitle(version), "Mock exam V" + (index + 1));
      for (const key of [false, true]) {
        const id = examDocumentId(version, key);
        const document: Document | undefined = course.data.documents.find((document) => document.id === id);
        assert.ok(document, id);
        assert.equal(document.kind, key ? "exam-key" : "exam");
        assert.ok(questions.every(({ sources }) => sources.some(({ documentId, page }) =>
          documentId === id && page !== null && page >= 1 && page <= document.pages)), id);
      }
      assert.equal(questions.length, format.total, version);
      assert.equal(questions.filter(({ fields }) => fields?.length).length, format.written, version);
      assert.ok(questions.every(({ fields, options }) => fields?.length ? !options.length : options.length === format.choices), version);
      const countByTopic = new Map<string, { total: number; written: number }>();
      for (const question of questions) {
        assert.ok(question.objectiveIds.every((id) => activeObjectives.has(id)), question.id);
        assert.ok(question.sources.some(({ documentId, page }) => finalTeachingPage(course.data, documentId, page)), question.id);
        const topic = topicByObjective.get(question.objectiveIds[0]);
        assert.ok(topic, question.id);
        const tally = countByTopic.get(topic) ?? { total: 0, written: 0 };
        tally.total++;
        if (question.fields?.length) tally.written++;
        countByTopic.set(topic, tally);
      }
      finalScope.topics.forEach((topic: NonNullable<CourseData["finalScope"]>["topics"][number]) => {
        assert.equal(countByTopic.get(topic.title)?.total, topic.count, `${course.id} ${version} ${topic.title}`);
        if (topic.math !== undefined)
          assert.equal(countByTopic.get(topic.title)?.written, topic.math, `${course.id} ${version} ${topic.title} math`);
      });
      if (finalScope.topics.every(({ math, concept }) => math !== undefined && concept !== undefined)) {
        for (const [count, math] of [[format.written, true], [format.total - format.written, false]] as const) {
          assert.equal(finalQuestionTargets(course.data, [], count, math).reduce((sum, { remaining }) => sum + remaining, 0), count);
          assert.deepEqual(finalQuestionTargets(course.data, questions, count, math), []);
        }
      }
      totalMocks++;
      totalMockQuestions += questions.length;
    }
  } else if (course.id === "pharmaceutical-care-i-health-module") {
    assert.deepEqual(featured, mockVersions);
    assert.deepEqual(Object.keys(course.data.exams), [...legacyVersions, ...mockVersions]);
    const nonStudyKinds = new Set(["exam", "exam-key", "scope-guide", "assignment-key"]);
    const documentsById = new Map(course.data.documents.map((document) => [document.id, document]));
    for (const [version, questions] of legacyExamEntries(course.data.exams)) {
      for (const question of questions) {
        assert.ok(
          question.sources.every(({ documentId, page }) => {
            const document = documentsById.get(documentId);
            return Boolean(document && page !== null && Number.isInteger(page) && page >= 1 && page <= document.pages);
          }),
          `${course.id} ${version} ${question.id}: legacy source missing valid page`,
        );
      }
    }
    for (const version of featured) {
      const questions: Question[] = course.data.exams[version];
      for (const key of [false, true]) {
        const id = examDocumentId(version, key);
        const document = documentsById.get(id);
        assert.ok(document, id);
        assert.equal(document.kind, key ? "exam-key" : "exam");
        assert.ok(
          questions.every(({ sources }) =>
            sources.some(({ documentId, page }) =>
              documentId === id && page !== null && Number.isInteger(page) && page >= 1 && page <= document.pages)),
          `${course.id} ${version}: missing ${id} source`,
        );
      }
      assert.equal(questions.length, 65);
      assert.ok(questions.every((q, i) => i < 55 ? q.options.length === 4 : q.fields?.length === 1));
      for (const question of questions) {
        assert.ok(
          question.sources.every(({ documentId, page }) => {
            const document = documentsById.get(documentId);
            return Boolean(document && page !== null && Number.isInteger(page) && page >= 1 && page <= document.pages);
          }),
          `${course.id} ${version} ${question.id}: featured mock source missing valid page`,
        );
        assert.ok(
          question.sources.some(({ documentId, page }) => {
            const document = documentsById.get(documentId);
            return Boolean(
              document &&
              !nonStudyKinds.has(document.kind) &&
              page !== null &&
              Number.isInteger(page) &&
              page >= 1 &&
              page <= document.pages,
            );
          }),
          `${course.id} ${version} ${question.id}: missing study-document citation`,
        );
      }
      totalMocks++;
      totalMockQuestions += questions.length;
    }
  } else {
    assert.deepEqual(featured, legacyVersions, `${course.id}: existing versions`);
  }
  totalDocuments += course.data.documents.length;
  totalPages += course.data.documents.reduce((sum, document) => sum + document.pages, 0);
}
assert.equal(totalMocks, 25);
assert.equal(totalMockQuestions, 1095);

const pharmacokinetics = findCourse("pharmacokinetics");
assert.ok(pharmacokinetics);
const biotechnologyTargets = findCourse("pharmaceutical-biotechnology");
assert.ok(biotechnologyTargets);
const precisionObjectives = biotechnologyTargets.data.objectives.filter(({ topic }) => topic === "Precision Cancer Medicine");
assert.deepEqual(balancedObjectiveTargets(precisionObjectives, 5).map(({ target }) => target), [2, 2, 1]);
assert.deepEqual(balancedObjectiveTargets(precisionObjectives, 10).map(({ target }) => target), [4, 3, 3]);
const twoLectures = finalObjectives(pharmacokinetics.data).filter(o => ["Vancomycin", "Warfarin PK"].includes(o.topic));
const shortExam = balancedObjectiveTargets(twoLectures, 4);
assert.deepEqual(shortExam.filter(t => t.target).map(t => t.id.slice(0, 2)).sort(), ["L1", "L1", "L2", "L2"]);
const phenytoin = pharmacokinetics.data.documents.find(({ id }) => id === "l5-slides");
assert.equal(phenytoin?.sha256, "23f981bc8d3f1c834bd66445232793290860045376dfe665fd1ed7e4883e5182");
assert.equal(phenytoin?.pages, 60);
assert.equal(pharmacokinetics.data.pages.filter(({ documentId }) => documentId === "l5-slides").length, 60);
for (const document of pharmacokinetics.data.documents.filter(({ id }) => id.startsWith("practice-")))
  assert.equal(document.formulaPage, document.pages, `${document.id}: formula page`);
const l5Questions = legacyExamEntries(pharmacokinetics.data.exams).flatMap(([, questions]) => questions).filter(({ sources }) =>
  sources.some(({ documentId }) => documentId === "l5-slides"));
assert.equal(l5Questions.length, 40);
assert.ok(l5Questions.every(({ sources }) => sources.some(({ documentId }) => documentId === "l5-slides") &&
  sources.filter(({ documentId }) => documentId === "l5-slides").every(({ page }) => page && page >= 1 && page <= 60)));
for (let number = 1; number <= 5; number++) {
  const objective = pharmacokinetics.data.objectives.find(({ id }) => id === `L5-LO${number}`);
  assert.ok(objective?.evidencePages?.length);
  assert.ok(objective.evidencePages.every(({ documentId, page }) => documentId === "l5-slides" && page <= 60));
}
const archivedL5 = (pharmacokinetics.data.drills ?? []).filter(({ archived, id }) => archived && !id.includes("-mock-"));
assert.equal(archivedL5.length, 23);
assert.ok(archivedL5.every(({ id, sources }) => id.startsWith("pk-v") &&
  sources.some(({ documentId, page }) => documentId === "l5-slides" && page === null)));
assert.ok(archivedL5.every(({ id }) => resolveQuestions(pharmacokinetics.data, [id])[0]?.id === id));
assert.ok(archivedL5.every(({ id }) => !drillPool(pharmacokinetics.data).some((question) => question.id === id)));
assert.equal(questionBank(pharmacokinetics.data).filter((question) => question.archived).length, 33);

const biotechnology = findCourse("pharmaceutical-biotechnology");
assert.ok(biotechnology);
assert.ok(biotechnology.data.documents.some(({ id }) => id === "l33-epigenetics-cell-therapies"));
assert.ok(biotechnology.data.objectives.length >= 27);
for (let number = 1; number <= 5; number++) {
  const objective = biotechnology.data.objectives.find(({ id }) => id === `L33-LO${number}`);
  assert.ok(objective);
  assert.ok(objective.evidencePages?.length);
  assert.ok(objective.evidencePages.every(({ documentId, page }) =>
    documentId === "l33-epigenetics-cell-therapies" && page >= 1 && page <= 19));
}

for (const courseId of ["pharmaceutical-biotechnology", "pharmacy-practice-iii"]) {
  const course = findCourse(courseId)!;
  for (const [version, questions] of legacyExamEntries(course.data.exams)) {
    assert.equal(questions.length, 50, `${courseId} ${version}: question count`);
    assert.ok(questions.every(({ id, options }) => id.startsWith(`updated-${version.toLowerCase()}-q`) && options.length === (courseId === "pharmaceutical-biotechnology" ? 5 : 4)));
    for (const suffix of ["", "-key"]) assert.ok(course.data.documents.some(({ id }) => id === `practice-${version.toLowerCase()}${suffix}`));
  }
  assert.ok(course.data.drills?.some(({ id, archived }) => id === "v1-q01" && archived), `${courseId}: saved attempt compatibility`);
}

const pda = findCourse("principles-of-drug-action-ii");
assert.ok(pda);
assert.equal(pda.suggestedMinutes, 100);
for (const id of [
  "l22-23-eicosanoids-adrenal",
  "l22-23-eicosanoids-adrenal-study-guide",
  "l22-23-eicosanoids-adrenal-simplified-study-guide",
  "l22-23-eicosanoids-adrenal-study-deck",
  "l26-sex-hormones-study-guide",
  "l26-sex-hormones-study-deck",
  "l28-sex-hormone-chemistry",
  ...Array.from({ length: 5 }, (_, index) => `practice-v${index + 1}`),
  ...Array.from({ length: 5 }, (_, index) => `practice-v${index + 1}-key`),
]) assert.ok(pda.data.documents.some(({ id: documentId }) => documentId === id), `${id}: missing document`);

for (const [version, questions] of legacyExamEntries(pda.data.exams)) {
  assert.equal(questions.length, 50, `${version}: question count`);
  assert.ok(questions.every(({ number }, index) => number === index + 1), `${version}: numbering`);
  assert.ok(questions.every(({ id, options, answer }) =>
    id.startsWith(`pda-${version.toLowerCase()}-q`) && options.length === 5 && answer && "ABCDE".includes(answer)),
  `${version}: five-choice contract`);
}
assert.equal(legacyExamEntries(pda.data.exams).reduce((sum, [, questions]) => sum + questions.length, 0), 250);
assert.equal(pda.data.drills?.length, 96);
for (let number = 1; number <= 32; number++) {
  const id = `pda2-v1-q${String(number).padStart(2, "0")}`;
  assert.ok(pda.data.drills?.some((question) => question.id === id), `${id}: legacy question missing`);
  assert.equal(questionBank(pda.data).filter((question) => question.id === id).length, 1, `${id}: duplicate legacy question`);
}
assert.ok(Object.values(pda.data.exams).flat().some(({ figures }) => figures?.length), "PDA figures were not preserved");
assert.ok(Object.values(pda.data.exams).flat().flatMap(({ figures }) => figures ?? [])
  .every(({ image }) => image.startsWith("/finals/figures/") && image.endsWith(".webp")));

// Regression coverage for the indexed objective/priority aggregations and clock-sensitive due counts.
{
  const naiveStudyPriorities = (
    coverage: Coverage[],
    misses: StudySignal[] = [],
    confidence: Record<string, number> = {},
    now = Date.now(),
  ) => coverage.map((objective) => {
    const related = misses.filter((m) => m.objectiveIds.includes(objective.id));
    const missed = related.filter((m) => m.missed).length;
    const flagged = related.filter((m) => m.flagged).length;
    const lowConfidence = related.filter((m) => confidence[m.id] === 1).length;
    const due = related.filter((m) => m.dueAt && m.dueAt <= now).length;
    const score = missed * 4 + flagged * 2 + lowConfidence * 3 + due * 2 +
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
  }).sort((a, b) => b.score - a.score);

  const naiveObjectiveScores = (objectives: Objective[], reviews: QuestionReview[]) =>
    objectives.flatMap((objective) => {
      const matching = reviews.filter((item) => item.objectiveIds.includes(objective.id));
      return matching.length
        ? [{ ...objective, total: matching.length, correct: matching.filter((item) => item.correct).length }]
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
  const beforeTick = studyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now);
  const afterTick = studyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now + 60_000);
  assert.deepEqual(beforeTick, naiveStudyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now));
  assert.deepEqual(afterTick, naiveStudyPriorities(edgeCoverage, edgeMisses, edgeConfidence, now + 60_000));
  assert.equal(beforeTick.find(({ id }) => id === "OBJ-A")?.reason, "1 missed · 1 flagged · 1 low confidence · 1 due");
  assert.equal(beforeTick.find(({ id }) => id === "OBJ-B")?.reason, "1 missed · 1 flagged · 2 low confidence · 2 due");
  assert.equal(beforeTick.find(({ id }) => id === "OBJ-C")?.reason, "1 flagged");
  assert.equal(afterTick.find(({ id }) => id === "OBJ-C")?.reason, "1 flagged · 1 due");

  // Unsure ratings with objectiveIds score even when absent from misses, without double-counting items in misses.
  const unsureOnlyPriorities = studyPriorities(
    edgeCoverage,
    [{ id: "q1", missed: true, flagged: false, objectiveIds: ["OBJ-A"] }],
    {
      q1: { confidence: 1, objectiveIds: ["OBJ-A"] },
      q_lucky: { confidence: 1, objectiveIds: ["OBJ-C", "OBJ-C"] },
      q_solid: { confidence: 3, objectiveIds: ["OBJ-D"] },
      q_getting: { confidence: 2, objectiveIds: ["OBJ-D"] },
    },
    now,
  );
  assert.equal(unsureOnlyPriorities.find(({ id }) => id === "OBJ-A")?.reason, "1 missed · 1 low confidence",
    "question in misses and rated Unsure is counted once for missed and once for lowConfidence");
  assert.equal(unsureOnlyPriorities.find(({ id }) => id === "OBJ-C")?.reason, "1 low confidence",
    "unflagged correct answer rated Unsure raises objective priority even when absent from misses");
  assert.equal(unsureOnlyPriorities.find(({ id }) => id === "OBJ-C")?.score, 3,
    "standalone Unsure rating adds +3 priority score");
  assert.equal(unsureOnlyPriorities.find(({ id }) => id === "OBJ-D")?.reason, "Not practiced yet",
    "Getting there (2) and Confident (3) ratings do not add low-confidence boost");
  const clearedUnsure = studyPriorities(
    edgeCoverage,
    [{ id: "q_lucky", missed: false, flagged: false, unsure: true, objectiveIds: ["OBJ-C"] }],
    { q_lucky: { confidence: 3, objectiveIds: ["OBJ-C"] } },
    now,
  );
  assert.equal(clearedUnsure.find(({ id }) => id === "OBJ-C")?.reason, "2 of 2 correct",
    "updating rating to Confident clears low-confidence boost even if misses still had unsure: true");

  const edgeReviews: QuestionReview[] = [
    { id: "r1", response: "A", correct: true, rationale: "", objectiveIds: ["OBJ-A", "OBJ-A", "OBJ-B"], sources: [] },
    { id: "r2", response: "B", correct: false, rationale: "", objectiveIds: ["OBJ-B", "UNKNOWN"], sources: [] },
    { id: "r3", response: "C", correct: true, rationale: "", objectiveIds: [], sources: [] },
  ];
  assert.deepEqual(objectiveScores([], edgeReviews), []);
  assert.deepEqual(objectiveScores(edgeObjectives, []), []);
  assert.deepEqual(objectiveScores(edgeObjectives, edgeReviews), naiveObjectiveScores(edgeObjectives, edgeReviews));
  const edgeScores = objectiveScores(edgeObjectives, edgeReviews);
  assert.deepEqual(edgeScores.find(({ id }) => id === "OBJ-A"), { ...edgeObjectives[0], total: 1, correct: 1 });
  assert.deepEqual(edgeScores.find(({ id }) => id === "OBJ-B"), { ...edgeObjectives[1], total: 2, correct: 1 });

  const health = findCourse("pharmaceutical-care-i-health-module");
  assert.ok(health, "health module course exists");
  const healthData = health.data;
  const fullBank = [...allQuestions(healthData), ...(healthData.drills ?? [])];
  assert.ok(healthData.objectives.length > 0 && fullBank.length > 0);
  const fullAnswers: Record<string, Answer> = Object.fromEntries(
    fullBank.map((q, i) => [q.id, i % 3 === 0 ? (q.answer === "A" ? "B" : "A") : (q.answer ?? "A")]),
  );
  const fullState = { questionIds: fullBank.map((q) => q.id), answers: fullAnswers, flags: [], checked: [], cursor: 0 };
  const fullReviews = fullBank.map((q) => reviewQuestion(q, fullState));
  const fullCoverage: Coverage[] = healthData.objectives.map((o, i) => ({
    id: o.id, title: o.title, topic: o.topic, answered: i % 5 === 0 ? 0 : 10, correct: i % 5 === 0 ? 0 : 7,
  }));
  const fullMisses: StudySignal[] = fullBank.map((q, i) => ({
    id: q.id,
    missed: i % 3 === 0,
    flagged: i % 5 === 0,
    objectiveIds: q.objectiveIds,
    dueAt: i % 4 === 0 ? now - 1000 : now + 100_000,
  }));
  const fullConfidence = Object.fromEntries(fullBank.map((q, i) => [q.id, i % 7 === 0 ? 1 : 3]));
  assert.deepEqual(objectiveScores(healthData.objectives, fullReviews), naiveObjectiveScores(healthData.objectives, fullReviews));
  assert.deepEqual(
    studyPriorities(fullCoverage, fullMisses, fullConfidence, now),
    naiveStudyPriorities(fullCoverage, fullMisses, fullConfidence, now),
  );
  assert.deepEqual(
    studyPriorities(fullCoverage, fullMisses, fullConfidence, now + 60_000),
    naiveStudyPriorities(fullCoverage, fullMisses, fullConfidence, now + 60_000),
  );
  console.log(`Verified objectiveScores and studyPriorities equivalence on ${healthData.objectives.length} objectives x ${fullBank.length} questions.`);
}

// Local confidence overlay: unsubmitted Unsure ratings never materialize,
// submitted-but-unsynced Unsure ratings materialize with unsurePendingSync,
// clearing removes rows, and offline/sync-failed states disable unlaunchable CTAs.
{
  const localNow = 1_700_000_000_000;
  const localKey = "confidence:q-local-unsure";
  const localConfidence: StudyItem = {
    id: localKey,
    kind: "note",
    title: "Local pending question stem",
    body: "Unsure",
    href: "/courses/pharmacokinetics?view=review&attempt=attempt-local-1&question=q-local-unsure",
    sources: [{ label: "Lecture 1", href: "/api/finals/pharmacokinetics/file/l1#page=2" }],
    objectiveIds: ["OBJ-A"],
    confidence: 1,
    updatedAt: localNow,
  };
  const withLocal = new Map<string, StudyItem>([[localKey, localConfidence]]);
  const submittedIds = new Set(["attempt-local-1"]);

  // Unsubmitted attempt (omitted or not in submittedIds) must NOT materialize
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([], withLocal, true, localNow),
    [],
    "unsubmitted local Unsure rating must not materialize when submittedAttemptIds is omitted",
  );
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([], withLocal, true, localNow, new Set(["other-submitted-attempt"])),
    [],
    "unsubmitted local Unsure rating must not materialize when its attempt is not submitted",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([], withLocal, true, localNow, "unsure", new Set(["other-submitted-attempt"])),
    false,
    "unsubmitted local Unsure rating must not trigger pending sync for unsure filter",
  );

  // Submitted-but-unsynced attempt materializes with unsurePendingSync: true
  const materialized = mergeReviewItemsWithLocalConfidence([], withLocal, true, localNow, submittedIds);
  assert.equal(materialized.length, 1, "submitted local Unsure confidence materializes a queue row");
  assert.equal(materialized[0]?.id, "q-local-unsure");
  assert.equal(materialized[0]?.attemptId, "attempt-local-1");
  assert.equal(materialized[0]?.stem, "Local pending question stem");
  assert.equal(materialized[0]?.unsure, true);
  assert.equal(materialized[0]?.unsurePendingSync, true);
  assert.equal(materialized[0]?.missed, false);
  assert.equal(materialized[0]?.flagged, false);
  assert.equal(materialized[0]?.sourceLabel, "Lecture 1");
  assert.equal(
    isReviewItemLaunchableForFilter(materialized[0]!, "all", localNow),
    false,
    "standalone unsynced local Unsure row is not server-launchable for all filter",
  );
  assert.equal(
    isReviewItemLaunchableForFilter(materialized[0]!, "unsure", localNow),
    false,
    "standalone unsynced local Unsure row is not server-launchable for unsure filter",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([], withLocal, true, localNow, "all", submittedIds),
    true,
    "submitted-but-unsynced local Unsure triggers pre-launch sync for all filter",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([], withLocal, true, localNow, "unsure", submittedIds),
    true,
    "submitted-but-unsynced local Unsure triggers pre-launch sync for unsure filter",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([], withLocal, true, localNow, "missed", submittedIds),
    false,
    "submitted-but-unsynced local Unsure does not trigger sync for missed filter",
  );
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([], withLocal, false, localNow, submittedIds),
    [],
    "local pending rows wait for study state readiness",
  );

  const clearedMap = new Map<string, StudyItem>([
    [localKey, { ...localConfidence, confidence: 3 }],
  ]);
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([], clearedMap, true, localNow, submittedIds),
    [],
    "changing confidence away from Unsure removes the local row",
  );
  const deletedMap = new Map<string, StudyItem>([
    [localKey, { ...localConfidence, deleted: true }],
  ]);
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([], deletedMap, true, localNow, submittedIds),
    [],
    "deleting the local confidence item removes the local row",
  );

  // Overlaying local Unsure onto an existing submitted server row (missed: true, unsure: false)
  const missedServerRow: ReviewItem = {
    id: "q-server-missed",
    stem: "Server missed row",
    missed: true,
    flagged: false,
    unsure: false,
    objectiveIds: ["OBJ-A"],
    attemptId: "attempt-server-1",
  };
  const overlayLocalUnsure = new Map<string, StudyItem>([
    ["confidence:q-server-missed", { ...localConfidence, id: "confidence:q-server-missed", confidence: 1 }],
  ]);
  const overlaid = mergeReviewItemsWithLocalConfidence([missedServerRow], overlayLocalUnsure, true, localNow);
  assert.equal(overlaid.length, 1);
  assert.equal(overlaid[0]?.unsure, true, "local Unsure overlays onto existing server row");
  assert.equal(overlaid[0]?.unsurePendingSync, true, "overlaid local Unsure marks unsurePendingSync");
  assert.equal(
    isReviewItemLaunchableForFilter(overlaid[0]!, "all", localNow),
    true,
    "missed server row with local Unsure overlay remains launchable under all filter",
  );
  assert.equal(
    isReviewItemLaunchableForFilter(overlaid[0]!, "unsure", localNow),
    false,
    "missed server row with unsynced local Unsure overlay is not yet server-launchable under unsure filter",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([missedServerRow], overlayLocalUnsure, true, localNow, "unsure"),
    true,
    "local Unsure overlay triggers pre-launch sync under unsure filter",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([missedServerRow], overlayLocalUnsure, true, localNow, "all"),
    false,
    "local Unsure overlay on already-missed server row does not need sync under all filter",
  );

  const serverRow: ReviewItem = {
    id: "q-server-unsure",
    stem: "Server row",
    missed: false,
    flagged: false,
    unsure: true,
    objectiveIds: ["OBJ-A"],
    attemptId: "attempt-server-1",
  };
  const clearedServer = new Map<string, StudyItem>([
    ["confidence:q-server-unsure", { ...localConfidence, id: "confidence:q-server-unsure", confidence: 3 }],
  ]);
  assert.deepEqual(
    mergeReviewItemsWithLocalConfidence([serverRow], clearedServer, true, localNow),
    [],
    "outdated server Unsure row is removed when local confidence is no longer Unsure",
  );
  assert.equal(
    hasPendingLocalConfidenceForFilter([serverRow], clearedServer, true, localNow, "all"),
    true,
    "clearing an unsure-only server row locally triggers pre-launch sync under all filter",
  );
  assert.equal(
    mergeReviewItemsWithLocalConfidence([serverRow], new Map(), true, localNow)[0]?.unsure,
    true,
    "server Unsure row is preserved when no local confidence override exists",
  );
  assert.equal(
    isReviewItemLaunchableForFilter(serverRow, "unsure", localNow),
    true,
    "synced server Unsure row is launchable under unsure filter",
  );

  // ReviewQueuePanel rendering checks for unsubmitted, submitted-unsynced online, and offline sync failure
  const styleStubHook = module.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith(".css")) {
        return {
          format: "module",
          source: "export default new Proxy({}, { get: (_target, key) => String(key) });",
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
  let ReviewQueuePanel: typeof import("../components/finals/ReviewQueuePanel").ReviewQueuePanel;
  try {
    const mod = await import(pathToFileURL(path.join(process.cwd(), "components/finals/ReviewQueuePanel.tsx")).href);
    ReviewQueuePanel = mod.ReviewQueuePanel;
  } finally {
    styleStubHook.deregister();
  }

  const stubStudy = {
    items: [] as StudyItem[],
    itemsById: new Map<string, StudyItem>(),
    save: () => true,
    saveMany: () => true,
    patch: () => true,
    remove: () => true,
    status: "Synced",
    ready: true,
    retryableError: false,
    retry: () => {},
    syncRevision: 0,
  };
  const basePanelProps = {
    course: "pharmacokinetics",
    hasDrills: true,
    description: "Missed, flagged, unsure, and due questions from submitted practice.",
    dueCount: 0,
    hasSubmissions: false,
    objectives: [{ id: "OBJ-A", title: "Objective A", topic: "Topic A" }],
    onFilterChange: () => {},
    reviewClock: localNow,
    busy: false,
    flagDisabled: false,
    onStartQueuedReview: () => {},
    onStartSpacedReview: () => {},
    onToggleFlag: () => {},
    reviewAnswerHref: (row: { attemptId: string; id: string }) => `/courses/pharmacokinetics?attempt=${row.attemptId}&question=${row.id}`,
    study: stubStudy,
  };

  // 1. Unsubmitted Unsure rating -> excluded by merge -> empty state & no primary launch button
  const unsubmittedItems = mergeReviewItemsWithLocalConfidence([], withLocal, true, localNow, new Set());
  const unsubmittedHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      items: unsubmittedItems,
      filter: "all",
    }),
  );
  assert.ok(
    unsubmittedHtml.includes("Submit a practice session to add questions to your queue."),
    "unsubmitted Unsure rating shows empty submitted-practice prompt",
  );
  assert.ok(
    !unsubmittedHtml.includes("Practice all"),
    "unsubmitted Unsure rating must not render Practice all button",
  );

  // 2. Submitted-but-unsynced Unsure rating while online -> Unsure chip & Practice unsure enabled
  const onlineUnsyncedHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      hasSubmissions: true,
      items: materialized,
      filter: "unsure",
      unsureSyncBlocked: false,
      onRetrySync: () => {},
    }),
  );
  assert.ok(
    onlineUnsyncedHtml.includes("Unsure · 1"),
    "submitted-but-unsynced Unsure item appears in Unsure chip while online",
  );
  assert.match(
    onlineUnsyncedHtml,
    /<button class="button primary" type="button">Practice unsure \(1\)<\/button>/,
    "Practice unsure is enabled when online so clicking can flush study sync",
  );
  assert.ok(
    !onlineUnsyncedHtml.includes("Retry sync"),
    "online state does not show offline sync-pending notice",
  );

  // 3. Offline / sync-failed with only unsynced local Unsure item -> CTA disabled (0) + actionable notice
  const offlineUnsyncedHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      hasSubmissions: true,
      items: materialized,
      filter: "unsure",
      unsureSyncBlocked: true,
      onRetrySync: () => {},
    }),
  );
  assert.match(
    offlineUnsyncedHtml,
    /<button class="button primary" type="button" disabled="">Practice unsure \(0\)<\/button>/,
    "offline state disables Practice unsure when no synced server items match",
  );
  assert.ok(
    offlineUnsyncedHtml.includes("Unsure ratings saved on this device need to sync before starting this review drill."),
    "offline state displays actionable sync-pending notice",
  );
  assert.ok(
    offlineUnsyncedHtml.includes("Retry sync"),
    "offline state renders Retry sync action",
  );

  // 4. Offline / sync-failed with mixed synced + unsynced items -> CTA count uses only launchable synced items
  const offlineMixedHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      hasSubmissions: true,
      items: [serverRow, ...materialized],
      filter: "unsure",
      unsureSyncBlocked: true,
      syncError: "Sync paused while offline.",
      onRetrySync: () => {},
    }),
  );
  assert.match(
    offlineMixedHtml,
    /<button class="button primary" type="button">Practice unsure \(1\)<\/button>/,
    "offline mixed state sizes Practice unsure CTA from launchable synced items only",
  );
  assert.ok(
    offlineMixedHtml.includes("Sync paused while offline."),
    "explicit syncError message is displayed in the notice",
  );

  // 5. Filter-aware single primary launcher: Due vs Flagged when dueCount > 0
  const dueRow = {
    ...serverRow,
    id: "Q-DUE",
    flagged: true,
    dueAt: localNow - 60_000,
  };
  const dueFilterHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      hasSubmissions: true,
      dueCount: 12,
      items: [dueRow],
      filter: "due",
    }),
  );
  assert.match(
    dueFilterHtml,
    /<button class="button primary" type="button">Start due questions \(5 of 12\)<\/button>/,
    "Due filter renders single Start due questions primary button with batch size",
  );
  assert.ok(
    !dueFilterHtml.includes("Practice queue") && !dueFilterHtml.includes("Practice all"),
    "Due filter does not render a competing Practice queue button",
  );

  const flaggedFilterHtml = renderToStaticMarkup(
    React.createElement(ReviewQueuePanel, {
      ...basePanelProps,
      hasSubmissions: true,
      dueCount: 12,
      items: [dueRow],
      filter: "flagged",
    }),
  );
  assert.match(
    flaggedFilterHtml,
    /<button class="button primary" type="button">Practice flagged \(1\)<\/button>/,
    "Flagged filter renders single Practice flagged primary button",
  );
  assert.ok(
    flaggedFilterHtml.includes("Batch size") && !flaggedFilterHtml.includes("Start due questions"),
    "Flagged filter pairs Batch size with Practice flagged and hides Start due questions",
  );

  const reviewSource = readFileSync("components/finals/Review.tsx", "utf8");
  assert.match(
    reviewSource,
    /study\.syncRevision\s*>\s*lastSyncRevision\.current[\s\S]{0,120}setReviewRetry/,
    "Review refreshes the queue only when study.syncRevision increases after an upload",
  );
  assert.doesNotMatch(
    reviewSource,
    /study\.status\s*===\s*"Synced"[\s\S]{0,120}setReviewRetry/,
    "Review must not double-fetch ?view=review when study.status transitions to Synced with zero uploads",
  );
  assert.match(
    reviewSource,
    /mergeReviewItemsWithLocalConfidence\([\s\S]*?submittedAttemptIds/,
    "Review passes submittedAttemptIds to mergeReviewItemsWithLocalConfidence",
  );
  assert.match(
    reviewSource,
    /hasPendingLocalConfidenceForFilter\([\s\S]*?syncStudyCourse\(course\)[\s\S]*?start\.start\(\{ mode: "study", focus: "review", reviewFilter: filter, batchSize \}\)/,
    "Review flushes syncStudyCourse before starting a review drill when local confidence edits affect the active filter",
  );
  const toggleFlagMatch = /async function toggleFlag\([\s\S]*?\n  \}/.exec(reviewSource);
  assert.ok(toggleFlagMatch, "Review defines toggleFlag");
  assert.match(
    toggleFlagMatch[0],
    /action:\s*"review-flag"/,
    "toggleFlag posts review-flag mutation",
  );
  assert.match(
    toggleFlagMatch[0],
    /result\.flagged[\s\S]*result\.dueAt/,
    "toggleFlag applies server-returned flagged and dueAt locally",
  );
  assert.doesNotMatch(
    toggleFlagMatch[0],
    /\brefreshReview\s*\(/,
    "toggleFlag must not call refreshReview() after applying the server response locally",
  );

  const useStudySource = readFileSync("components/finals/useStudy.ts", "utf8");
  assert.match(
    useStudySource,
    /\[syncRevision,\s*setSyncRevision\]\s*=\s*useState\(0\)/,
    "useStudy initializes syncRevision to 0",
  );
  assert.match(
    useStudySource,
    /if\s*\(\s*hasUploadedConfidence\(result\.uploadedIds\)\s*\)\s*setSyncRevision\(/,
    "useStudy increments syncRevision only when at least one confidence item uploaded",
  );
  assert.match(
    useStudySource,
    /return\s*\{[^}]*\bsyncRevision\b[^}]*\}/,
    "useStudy exposes syncRevision",
  );

  // Runtime regression check: syncStudyCourse reports uploaded === 0 on clean signed-in mount
  // and on conflict-only syncs, and uploaded > 0 only when items confirm saved === 1.
  {
    type StoredStudyRow = { key: string; owner: string; course: string; item: StudyItem; pending: boolean };
    const rows = new Map<string, StoredStudyRow>();
    let storeCreated = false;
    const makeReq = <T,>(run: () => T) => {
      const req: { result?: T; error?: unknown; onsuccess?: (() => void) | null; onerror?: (() => void) | null } = {};
      queueMicrotask(() => {
        try {
          req.result = run();
          req.onsuccess?.();
        } catch (error) {
          req.error = error;
          req.onerror?.();
        }
      });
      return req;
    };
    const fakeIdb = {
      open() {
        const openReq: {
          result?: unknown;
          error?: unknown;
          onupgradeneeded?: (() => void) | null;
          onsuccess?: (() => void) | null;
          onerror?: (() => void) | null;
        } = {};
        const db = {
          objectStoreNames: { contains: (name: string) => name === "items" && storeCreated },
          createObjectStore() {
            storeCreated = true;
            return { createIndex() {} };
          },
          transaction() {
            const tx: {
              error?: unknown;
              oncomplete?: (() => void) | null;
              onerror?: (() => void) | null;
              onabort?: (() => void) | null;
              objectStore: () => unknown;
            } = {
              objectStore() {
                return {
                  getAll: () => makeReq(() => [...rows.values()].map((entry) => structuredClone(entry))),
                  get: (k: string) => makeReq(() => {
                    const found = rows.get(k);
                    return found ? structuredClone(found) : undefined;
                  }),
                  put: (entry: StoredStudyRow) => makeReq(() => {
                    rows.set(entry.key, structuredClone(entry));
                    return entry.key;
                  }),
                  delete: (k: string) => makeReq(() => {
                    rows.delete(k);
                    return undefined;
                  }),
                  index: () => ({
                    getAll: (query: [string, string]) => makeReq(() =>
                      [...rows.values()]
                        .filter((entry) => entry.owner === query[0] && entry.course === query[1])
                        .map((entry) => structuredClone(entry))),
                  }),
                };
              },
            };
            setTimeout(() => tx.oncomplete?.(), 0);
            return tx;
          },
          close() {},
        };
        queueMicrotask(() => {
          openReq.result = db;
          if (!storeCreated) openReq.onupgradeneeded?.();
          openReq.onsuccess?.();
        });
        return openReq;
      },
    };

    const previousIdb = globalThis.indexedDB;
    const previousFetch = globalThis.fetch;
    try {
      Object.defineProperty(globalThis, "indexedDB", { value: fakeIdb, configurable: true, writable: true });

      // Clean signed-in mount: zero local/guest uploads -> uploaded === 0, 0 POSTs.
      let studyPosts = 0;
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
        }
        studyPosts += 1;
        return new Response(JSON.stringify({ saved: [] }), { status: 200 });
      }) as typeof fetch;

      const cleanSync = await syncStudyCourse("pharmacokinetics");
      assert.equal(cleanSync.status, "Synced");
      assert.equal(cleanSync.uploaded, 0, "clean signed-in mount reports uploaded === 0");
      assert.equal(studyPosts, 0, "clean signed-in mount sends 0 study POST requests");

      // Pending local edit saved === 1 -> uploaded === 1.
      const pendingItem: StudyItem = {
        id: "confidence:q-upload-1",
        kind: "note",
        title: "Pending confidence",
        body: "Unsure",
        confidence: 1,
        updatedAt: localNow + 100,
      };
      const pendingKey = JSON.stringify(["user-1", "pharmacokinetics", pendingItem.id]);
      rows.set(pendingKey, { key: pendingKey, owner: "user-1", course: "pharmacokinetics", item: pendingItem, pending: true });
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
        }
        studyPosts += 1;
        const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
        return new Response(JSON.stringify({ saved: body.items.map(() => 1) }), { status: 200 });
      }) as typeof fetch;

      const uploadedSync = await syncStudyCourse("pharmacokinetics");
      assert.equal(uploadedSync.status, "Synced");
      assert.equal(uploadedSync.uploaded, 1, "confirmed local study upload increments uploaded count");
      assert.equal(studyPosts, 1, "pending study item uploads in 1 POST request");

      // Conflict-only upload (saved === 0) -> uploaded === 0.
      rows.clear();
      const conflictItem: StudyItem = {
        ...pendingItem,
        id: "confidence:q-conflict-1",
        updatedAt: localNow + 200,
      };
      const conflictKey = JSON.stringify(["user-1", "pharmacokinetics", conflictItem.id]);
      rows.set(conflictKey, { key: conflictKey, owner: "user-1", course: "pharmacokinetics", item: conflictItem, pending: true });
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify({ account: "user-1", items: [], next: null }), { status: 200 });
        }
        const body = JSON.parse(String(init.body)) as { items: StudyItem[] };
        return new Response(JSON.stringify({ saved: body.items.map(() => 0) }), { status: 200 });
      }) as typeof fetch;

      const conflictSync = await syncStudyCourse("pharmacokinetics");
      assert.equal(conflictSync.uploaded, 0, "conflicted study item (saved === 0) does not increment uploaded count");
      assert.equal(conflictSync.conflicts, 1, "conflicted study item increments conflicts count");
    } finally {
      Object.defineProperty(globalThis, "indexedDB", { value: previousIdb, configurable: true, writable: true });
      globalThis.fetch = previousFetch;
    }
  }

  const examSource = readFileSync("components/finals/Exam.tsx", "utf8");
  assert.match(
    examSource,
    /title: stem\.slice\(0, 4000\), body: label, href: noteHref, sources: noteSources\.slice\(0, 3\)/,
    "Exam confidence saves persist question stem, attempt link, and sources for immediate local queue rows",
  );
}

console.log(`Verified ${totalDocuments} Final Exam PDF catalog entries, ${totalPages} pages, ${totalMocks} current mocks with ${totalMockQuestions} questions, and legacy compatibility.`);
