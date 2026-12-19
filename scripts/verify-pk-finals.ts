import assert from "node:assert/strict";
import {
  allQuestions,
  findCourse,
  publicQuestion,
  reviewQuestion,
  validateCourse,
} from "../lib/finals/catalog";
import {
  answerComplete,
  fieldCorrect,
  sanitizeAnswer,
} from "../lib/finals/answers";
import { findEvidence } from "../lib/finals/evidence";
import type {
  Answer,
  AttemptState,
  Document,
  WrittenField,
} from "../lib/finals/types";

const course = findCourse("pharmacokinetics");
assert.ok(course);
validateCourse(course.data);
assert.equal(course.code, "PHAR 7834");
assert.equal(course.data.documents.length, 17);
assert.equal(Object.keys(course.data.exams).length, 5);
assert.equal(allQuestions(course.data).length, 170);
assert.ok(
  course.data.pages.every(
    ({ documentId }) => !documentId.startsWith("practice-"),
  ),
);

for (const [version, exam] of Object.entries(course.data.exams)) {
  assert.equal(exam.length, 34);
  const writtenCount = exam.filter(
    (question) => question.fields?.length,
  ).length;
  assert.ok(writtenCount > 0 && writtenCount < exam.length);
  assert.ok(
    exam
      .filter((question) => !question.fields?.length)
      .every((question) => [4, 5].includes(question.options.length)),
  );
  const booklet: Document | undefined = course.data.documents.find(
    ({ id }) => id === "practice-" + version.toLowerCase(),
  );
  assert.equal(booklet?.formulaPage, booklet?.pages);
  assert.ok(booklet?.formulaPage);
  const correct = Object.fromEntries(
    exam.map((question): [string, Answer] => {
      if (question.fields?.length) {
        const answer = Object.fromEntries(
          question.fields.map(({ id, expected }) => [id, expected]),
        );
        const fields = publicQuestion(question).fields;
        assert.ok(
          fields?.every(
            (field) => !("expected" in field) && !("accepted" in field),
          ),
        );
        assert.ok(!("answerText" in publicQuestion(question)));
        assert.ok(answerComplete(question, answer));
        return [question.id, answer];
      }
      assert.ok(question.answer);
      return [question.id, question.answer];
    }),
  );
  const state: AttemptState = {
    questionIds: exam.map(({ id }) => id),
    answers: correct,
    flags: [],
    checked: [],
    cursor: 0,
  };
  assert.ok(exam.every((question) => reviewQuestion(question, state).correct));
  const written = exam.find((q) => q.fields && q.fields.length > 1);
  assert.ok(written?.fields?.length);
  const partial = { [written.fields[0].id]: written.fields[0].expected };
  assert.ok(!answerComplete(written, partial));
  assert.deepEqual(
    sanitizeAnswer(written, { ...partial, unknown: "ignore" }),
    partial,
  );
  const result = reviewQuestion(written, {
    ...state,
    answers: { [written.id]: partial },
  });
  assert.equal(result.correct, false);
  assert.equal(result.fieldResults?.[0].correct, true);
  assert.equal(result.fieldResults?.[1].response, "");
}
const clearance: WrittenField = {
  id: "a1",
  label: "Clearance",
  unit: "L/hr",
  expected: "2.07",
  decimals: 2,
};
assert.ok(fieldCorrect(clearance, "2.0728197"));
assert.ok(fieldCorrect(clearance, "2.07 L/hr"));
assert.ok(fieldCorrect(clearance, "2.07e0"));
assert.ok(!fieldCorrect(clearance, "2.08"));
assert.ok(!fieldCorrect(clearance, "2.07 mg/L"));
assert.ok(
  fieldCorrect(
    { ...clearance, expected: "yes", accepted: ["True"], decimals: undefined },
    " TRUE ",
  ),
);
const evidence = findEvidence(
  course.data,
  "vancomycin clearance Bauer creatinine",
);
assert.ok(
  evidence.length &&
    evidence.every(({ source }) => !source.documentId.startsWith("practice-")),
);
console.log(
  "Verified 170 PK final questions, five formula sheets, mixed grading, answer isolation and source retrieval.",
);
