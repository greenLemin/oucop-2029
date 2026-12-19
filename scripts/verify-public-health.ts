import assert from "node:assert/strict";
import {
  allQuestions,
  drillQuestions,
  findCourse,
  objectiveScores,
  publicQuestion,
  reviewQuestion,
  validateCourse,
} from "../lib/finals/catalog";
import {
  bankPracticeReference,
  practiceKeySource,
} from "../lib/finals/tutor-study";
import type { AttemptState } from "../lib/finals/types";

const course = findCourse("public-health-policy");
assert.ok(course);
const { data } = course;
validateCourse(data);

assert.equal(data.documents.length, 16);
assert.equal(data.documents.filter(({ kind }) => kind === "slide").length, 5);
assert.equal(
  data.documents.filter(({ kind }) => kind === "study-guide").length,
  1,
);
assert.equal(data.documents.filter(({ kind }) => kind === "exam").length, 5);
assert.equal(
  data.documents.filter(({ kind }) => kind === "exam-key").length,
  5,
);
assert.equal(
  data.documents.find(({ id }) => id === "public-health-final-notes")?.pages,
  30,
);
assert.equal(data.pages.length, 360);
assert.ok(
  data.pages.every(({ documentId }) => !documentId.startsWith("practice-")),
);
assert.equal(data.objectives.length, 31);
assert.equal((data.drills ?? []).length, 40);
assert.equal(Object.keys(data.exams).length, 5);
assert.equal(allQuestions(data).length, 250);

const objectiveIds = new Set(data.objectives.map(({ id }) => id));
const documentIds = new Set(data.documents.map(({ id }) => id));
for (const [version, exam] of Object.entries(data.exams)) {
  assert.equal(exam.length, 50, version);
  assert.deepEqual(
    exam.map(({ number }) => number),
    Array.from({ length: 50 }, (_, index) => index + 1),
  );
  assert.deepEqual(
    new Set(exam.flatMap(({ answer }) => (answer ? [answer] : []))),
    new Set(["A", "B", "C", "D", "E"]),
  );
  assert.deepEqual(
    new Set(exam.flatMap(({ objectiveIds: ids }) => ids)),
    objectiveIds,
    version + " objective coverage",
  );

  const answers = Object.fromEntries(
    exam.map((question) => {
      assert.equal(question.options.length, 5, question.id + " choice count");
      assert.ok(question.answer, question.id + " answer");
      assert.ok(
        question.options.length >= "ABCDE".indexOf(question.answer) + 1,
        question.id + " answer range",
      );
      return [question.id, question.answer];
    }),
  );
  const state: AttemptState = {
    questionIds: exam.map(({ id }) => id),
    answers,
    flags: [],
    checked: [],
    cursor: 0,
  };
  const reviews = exam.map((question) => reviewQuestion(question, state));
  assert.ok(
    reviews.every(({ correct }) => correct),
    version + " perfect-key grading",
  );
  assert.ok(
    objectiveScores(data.objectives, reviews).every(
      ({ total, correct }) => total === correct,
    ),
    version + " objective grading",
  );

  for (const question of exam) {
    const publicKeys = Object.keys(publicQuestion(question));
    assert.deepEqual(publicKeys, ["id", "number", "stem", "options"]);
    assert.ok(
      question.sources.some(
        ({ documentId }) =>
          data.documents.find(({ id }) => id === documentId)?.kind === "slide",
      ),
      question.id + " lecture source",
    );
    assert.ok(
      question.sources.some(
        ({ documentId }) => documentId === "practice-" + version.toLowerCase(),
      ),
      question.id + " booklet source",
    );
    assert.ok(
      question.sources.some(
        ({ documentId }) =>
          documentId === "practice-" + version.toLowerCase() + "-key",
      ),
      question.id + " key source",
    );
    assert.ok(
      question.sources.every(({ documentId, page }) => {
        const document = data.documents.find(({ id }) => id === documentId);
        return (
          document && (page === null || (page >= 1 && page <= document.pages))
        );
      }),
      question.id + " source pages",
    );

    const reference = bankPracticeReference(question.id);
    assert.deepEqual(reference, {
      version,
      question: String(question.number).padStart(2, "0"),
    });
    assert.equal(
      practiceKeySource(data, question.id, question.sources)?.documentId,
      "practice-" + version.toLowerCase() + "-key",
    );
  }
}

for (const objective of data.objectives) {
  assert.ok(objectiveIds.has(objective.id));
  assert.ok(objective.evidencePages?.length, objective.id + " evidence pages");
  assert.ok(
    objective.evidencePages.every(({ documentId, page }) => {
      const document = data.documents.find(({ id }) => id === documentId);
      return (
        documentIds.has(documentId) &&
        document &&
        page >= 1 &&
        page <= document.pages
      );
    }),
    objective.id + " evidence bounds",
  );
  const questions = drillQuestions(data, objective.id, 10);
  assert.ok(questions.length, objective.id + " drill pool");
  assert.ok(
    questions.every(({ objectiveIds: ids }) => ids.includes(objective.id)),
    objective.id + " drill alignment",
  );
}

assert.equal(drillQuestions(data, "mixed", 10).length, 10);
assert.equal(drillQuestions(data, "unknown", 10).length, 0);
console.log(
  "Verified Public Health V1-V5: 250 five-choice items, 31 objectives, 16 documents, and 40 preserved drills.",
);
