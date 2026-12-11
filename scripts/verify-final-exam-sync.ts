import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { courses, drillPool, findCourse, questionBank, resolveQuestions, validateCourse } from "../lib/finals/catalog";

const expected: Record<string, { documents: number; pages: number }> = {
  pharmacokinetics: { documents: 17, pages: 554 },
  "pharmaceutical-care-i-health-module": { documents: 34, pages: 1294 },
  "pharmaceutical-biotechnology": { documents: 19, pages: 562 },
  "principles-of-drug-action-ii": { documents: 25, pages: 720 },
  "public-health-policy": { documents: 16, pages: 734 },
  "pharmacy-practice-iii": { documents: 31, pages: 473 },
};

let totalDocuments = 0;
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
  totalDocuments += course.data.documents.length;
  totalPages += course.data.documents.reduce((sum, document) => sum + document.pages, 0);
}
assert.equal(totalDocuments, 142);
assert.equal(totalPages, 4337);

const pharmacokinetics = findCourse("pharmacokinetics");
assert.ok(pharmacokinetics);
const phenytoin = pharmacokinetics.data.documents.find(({ id }) => id === "l5-slides");
assert.equal(phenytoin?.sha256, "23f981bc8d3f1c834bd66445232793290860045376dfe665fd1ed7e4883e5182");
assert.equal(phenytoin?.pages, 60);
assert.equal(pharmacokinetics.data.pages.filter(({ documentId }) => documentId === "l5-slides").length, 60);
for (const document of pharmacokinetics.data.documents.filter(({ kind }) => kind === "exam" || kind === "exam-key"))
  assert.equal(document.formulaPage, document.pages, `${document.id}: formula page`);
const l5Questions = Object.values(pharmacokinetics.data.exams).flat().filter(({ sources }) =>
  sources.some(({ documentId }) => documentId === "l5-slides"));
assert.equal(l5Questions.length, 40);
assert.ok(l5Questions.every(({ sources }) => sources.some(({ documentId }) => documentId === "l5-slides") &&
  sources.filter(({ documentId }) => documentId === "l5-slides").every(({ page }) => page && page >= 1 && page <= 60)));
for (let number = 1; number <= 5; number++) {
  const objective = pharmacokinetics.data.objectives.find(({ id }) => id === `L5-LO${number}`);
  assert.ok(objective?.evidencePages?.length);
  assert.ok(objective.evidencePages.every(({ documentId, page }) => documentId === "l5-slides" && page <= 60));
}
const archivedL5 = (pharmacokinetics.data.drills ?? []).filter(({ archived }) => archived);
assert.equal(archivedL5.length, 23);
assert.ok(archivedL5.every(({ id, sources }) => id.startsWith("pk-v") &&
  sources.some(({ documentId, page }) => documentId === "l5-slides" && page === null)));
assert.ok(archivedL5.every(({ id }) => resolveQuestions(pharmacokinetics.data, [id])[0]?.id === id));
assert.ok(archivedL5.every(({ id }) => !drillPool(pharmacokinetics.data).some((question) => question.id === id)));
assert.equal(questionBank(pharmacokinetics.data).filter((question) => question.archived).length, 23);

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
  assert.deepEqual(Object.keys(course.data.exams), ["V1", "V2", "V3", "V4", "V5"]);
  for (const [version, questions] of Object.entries(course.data.exams)) {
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

assert.deepEqual(Object.keys(pda.data.exams), ["V1", "V2", "V3", "V4", "V5"]);
for (const [version, questions] of Object.entries(pda.data.exams)) {
  assert.equal(questions.length, 50, `${version}: question count`);
  assert.ok(questions.every(({ number }, index) => number === index + 1), `${version}: numbering`);
  assert.ok(questions.every(({ id, options, answer }) =>
    id.startsWith(`pda-${version.toLowerCase()}-q`) && options.length === 5 && answer && "ABCDE".includes(answer)),
  `${version}: five-choice contract`);
}
assert.equal(Object.values(pda.data.exams).reduce((sum, questions) => sum + questions.length, 0), 250);
assert.equal(pda.data.drills?.length, 96);
for (let number = 1; number <= 32; number++) {
  const id = `pda2-v1-q${String(number).padStart(2, "0")}`;
  assert.ok(pda.data.drills?.some((question) => question.id === id), `${id}: legacy question missing`);
  assert.equal(drillPool(pda.data).filter((question) => question.id === id).length, 1, `${id}: duplicate legacy question`);
}
assert.ok(Object.values(pda.data.exams).flat().some(({ figures }) => figures?.length), "PDA figures were not preserved");
assert.ok(Object.values(pda.data.exams).flat().flatMap(({ figures }) => figures ?? [])
  .every(({ image }) => image.startsWith("/finals/figures/") && image.endsWith(".webp")));

console.log("Verified 142 Final Exam PDFs, 4,337 pages, five 50-question PDA exams, and 32 preserved legacy questions.");
