import assert from "node:assert/strict";
import { edition, editionPages } from "../lib/finals/editions";

import { existsSync } from "node:fs";
import {
  finalObjectives,
  finalQuestionTargets,
  finalTeachingPage,
} from "../lib/finals/final-scope";
import {
  examDocumentId,
  featuredVersions,
  isMockVersion,
  versionTitle,
} from "../lib/finals/premade";
import {
  courses,
  drillPool,
  findCourse,
  questionBank,
  resolveQuestions,
  validateCourse,
} from "../lib/finals/catalog";
import { balancedObjectiveTargets } from "../lib/finals/custom-types";
import type { CourseData, Document, Question } from "../lib/finals/types";

const expected: Record<string, { documents: number; pages: number }> = {
  pharmacokinetics: { documents: 31, pages: 823 },
  "pharmaceutical-care-i-health-module": { documents: 44, pages: 1709 },
  "pharmaceutical-biotechnology": { documents: 31, pages: 817 },
  "principles-of-drug-action-ii": { documents: 36, pages: 1015 },
  "public-health-policy": { documents: 16, pages: 734 },
  "pharmacy-practice-iii": { documents: 44, pages: 643 },
};

const mockVersions = ["V6", "V7", "V8", "V9", "V10"];
const mockFormats: Record<
  string,
  { total: number; written: number; choices: number }
> = {
  pharmacokinetics: { total: 34, written: 11, choices: 4 },
  "pharmaceutical-biotechnology": { total: 30, written: 0, choices: 5 },
  "pharmacy-practice-iii": { total: 40, written: 7, choices: 4 },
  "principles-of-drug-action-ii": { total: 50, written: 0, choices: 5 },
};
const legacyVersions = ["V1", "V2", "V3", "V4", "V5"];
const legacyExamEntries = (
  exams: NonNullable<ReturnType<typeof findCourse>>["data"]["exams"],
) => Object.entries(exams).filter(([version]) => !isMockVersion(version));

let totalDocuments = 0;
let totalMocks = 0;
let totalMockQuestions = 0;
let totalPages = 0;
for (const summary of courses) {
  const course = findCourse(summary.id);
  assert.ok(course, `${summary.id}: missing course`);
  assert.equal(
    course.data.documents.length,
    expected[course.id].documents,
    `${course.id}: document count`,
  );
  assert.equal(
    course.data.documents.reduce((sum, document) => sum + document.pages, 0),
    expected[course.id].pages,
    `${course.id}: page count`,
  );
  assert.equal(
    new Set(course.data.documents.map(({ id }) => id)).size,
    course.data.documents.length,
    `${course.id}: duplicate document IDs`,
  );
  validateCourse(course.data);
  const update = edition(course.id);
  if (update) {
    const pages = editionPages(course.data, update);
    for (const doc of course.data.documents.filter((d) =>
      Object.hasOwn(update.files, d.id),
    )) {
      assert.equal(update.files[doc.id], doc.sha256);
      assert.equal(
        pages.filter((p) => p.documentId === doc.id).length,
        doc.pages,
      );
    }
    assert.ok(pages.every((p) => !/§\d+_|undefined/.test(p.text)));
  }
  const searchableText = JSON.stringify({
    pages: course.data.pages,
    objectives: course.data.objectives,
    exams: course.data.exams,
    drills: course.data.drills,
  });
  assert.doesNotMatch(
    searchableText,
    /\b[\w.%+-]+\s*@\s*[\w-]+(?:\s*\.\s*[\w-]+)+/gi,
    `${course.id}: raw email address in bundled course text`,
  );
  for (const figure of questionBank(course.data).flatMap(
    ({ figures }) => figures ?? [],
  )) {
    assert.match(figure.image, /^\/finals\/figures\/.+\.(?:webp|png|jpg)$/);
    assert.ok(
      existsSync(new URL("../public" + figure.image, import.meta.url)),
      `${figure.id}: static figure missing`,
    );
  }
  const featured = featuredVersions(Object.keys(course.data.exams));
  const format = mockFormats[course.id];
  if (format) {
    const finalScope: CourseData["finalScope"] = course.data.finalScope;
    assert.ok(finalScope, `${course.id}: final blueprint`);
    assert.deepEqual(featured, mockVersions, `${course.id}: featured versions`);
    assert.deepEqual(Object.keys(course.data.exams), [
      ...legacyVersions,
      ...mockVersions,
    ]);
    assert.ok(
      course.data.documents.some(
        ({ id, kind }) => id === "final-exam-scope" && kind === "scope-guide",
      ),
    );
    assert.equal(
      finalScope.topics.reduce((total, topic) => total + topic.count, 0),
      format.total,
    );
    const activeObjectives = new Set(
      finalObjectives(course.data).map(({ id }) => id),
    );
    const topicByObjective = new Map(
      finalScope.topics.flatMap((topic) =>
        topic.objectiveIds.map((id) => [id, topic.title]),
      ),
    );
    assert.equal(
      topicByObjective.size,
      activeObjectives.size,
      `${course.id}: objective blueprint coverage`,
    );
    for (const objective of activeObjectives)
      assert.ok(topicByObjective.has(objective), objective);
    for (const [documentId, eligible] of Object.entries(finalScope.teaching)) {
      const document = course.data.documents.find(
        ({ id }) => id === documentId,
      );
      assert.ok(document, documentId);
      assert.ok(
        !["exam", "exam-key", "scope-guide", "assignment-key"].includes(
          document.kind,
        ),
        documentId,
      );
      if (eligible !== true) {
        assert.equal(new Set(eligible).size, eligible.length, documentId);
        assert.ok(
          eligible.every(
            (page) =>
              Number.isInteger(page) && page >= 1 && page <= document.pages,
          ),
          documentId,
        );
      }
    }
    assert.ok(
      drillPool(course.data).every(({ objectiveIds }) =>
        objectiveIds.every((id) => activeObjectives.has(id)),
      ),
    );
    for (const [index, version] of featured.entries()) {
      const questions: Question[] = course.data.exams[version];
      assert.equal(versionTitle(version), "Mock exam V" + (index + 1));
      for (const key of [false, true]) {
        const id = examDocumentId(version, key);
        const document: Document | undefined = course.data.documents.find(
          (document) => document.id === id,
        );
        assert.ok(document, id);
        assert.equal(document.kind, key ? "exam-key" : "exam");
        assert.ok(
          questions.every(({ sources }) =>
            sources.some(
              ({ documentId, page }) =>
                documentId === id &&
                page !== null &&
                page >= 1 &&
                page <= document.pages,
            ),
          ),
          id,
        );
      }
      assert.equal(questions.length, format.total, version);
      assert.equal(
        questions.filter(({ fields }) => fields?.length).length,
        format.written,
        version,
      );
      assert.ok(
        questions.every(({ fields, options }) =>
          fields?.length ? !options.length : options.length === format.choices,
        ),
        version,
      );
      const countByTopic = new Map<
        string,
        { total: number; written: number }
      >();
      for (const question of questions) {
        assert.ok(
          question.objectiveIds.every((id) => activeObjectives.has(id)),
          question.id,
        );
        assert.ok(
          question.sources.some(({ documentId, page }) =>
            finalTeachingPage(course.data, documentId, page),
          ),
          question.id,
        );
        const topic = topicByObjective.get(question.objectiveIds[0]);
        assert.ok(topic, question.id);
        const tally = countByTopic.get(topic) ?? { total: 0, written: 0 };
        tally.total++;
        if (question.fields?.length) tally.written++;
        countByTopic.set(topic, tally);
      }
      finalScope.topics.forEach(
        (topic: NonNullable<CourseData["finalScope"]>["topics"][number]) => {
          assert.equal(
            countByTopic.get(topic.title)?.total,
            topic.count,
            `${course.id} ${version} ${topic.title}`,
          );
          if (topic.math !== undefined)
            assert.equal(
              countByTopic.get(topic.title)?.written,
              topic.math,
              `${course.id} ${version} ${topic.title} math`,
            );
        },
      );
      if (
        finalScope.topics.every(
          ({ math, concept }) => math !== undefined && concept !== undefined,
        )
      ) {
        for (const [count, math] of [
          [format.written, true],
          [format.total - format.written, false],
        ] as const) {
          assert.equal(
            finalQuestionTargets(course.data, [], count, math).reduce(
              (sum, { remaining }) => sum + remaining,
              0,
            ),
            count,
          );
          assert.deepEqual(
            finalQuestionTargets(course.data, questions, count, math),
            [],
          );
        }
      }
      totalMocks++;
      totalMockQuestions += questions.length;
    }
  } else if (course.id === "pharmaceutical-care-i-health-module") {
    assert.deepEqual(featured, mockVersions);
    assert.deepEqual(Object.keys(course.data.exams), [
      ...legacyVersions,
      ...mockVersions,
    ]);
    for (const version of featured) {
      const questions: Question[] = course.data.exams[version];
      assert.equal(questions.length, 65);
      assert.ok(
        questions.every((q, i) =>
          i < 55 ? q.options.length === 4 : q.fields?.length === 1,
        ),
      );
      totalMocks++;
      totalMockQuestions += questions.length;
    }
  } else {
    assert.deepEqual(
      featured,
      legacyVersions,
      `${course.id}: existing versions`,
    );
  }
  totalDocuments += course.data.documents.length;
  totalPages += course.data.documents.reduce(
    (sum, document) => sum + document.pages,
    0,
  );
}
assert.equal(totalMocks, 25);
assert.equal(totalMockQuestions, 1095);

const pharmacokinetics = findCourse("pharmacokinetics");
assert.ok(pharmacokinetics);
const biotechnologyTargets = findCourse("pharmaceutical-biotechnology");
assert.ok(biotechnologyTargets);
const precisionObjectives = biotechnologyTargets.data.objectives.filter(
  ({ topic }) => topic === "Precision Cancer Medicine",
);
assert.deepEqual(
  balancedObjectiveTargets(precisionObjectives, 5).map(({ target }) => target),
  [2, 2, 1],
);
assert.deepEqual(
  balancedObjectiveTargets(precisionObjectives, 10).map(({ target }) => target),
  [4, 3, 3],
);
const twoLectures = finalObjectives(pharmacokinetics.data).filter((o) =>
  ["Vancomycin", "Warfarin PK"].includes(o.topic),
);
const shortExam = balancedObjectiveTargets(twoLectures, 4);
assert.deepEqual(
  shortExam
    .filter((t) => t.target)
    .map((t) => t.id.slice(0, 2))
    .sort(),
  ["L1", "L1", "L2", "L2"],
);
const phenytoin = pharmacokinetics.data.documents.find(
  ({ id }) => id === "l5-slides",
);
assert.equal(
  phenytoin?.sha256,
  "23f981bc8d3f1c834bd66445232793290860045376dfe665fd1ed7e4883e5182",
);
assert.equal(phenytoin?.pages, 60);
assert.equal(
  pharmacokinetics.data.pages.filter(
    ({ documentId }) => documentId === "l5-slides",
  ).length,
  60,
);
for (const document of pharmacokinetics.data.documents.filter(({ id }) =>
  id.startsWith("practice-"),
))
  assert.equal(
    document.formulaPage,
    document.pages,
    `${document.id}: formula page`,
  );
const l5Questions = legacyExamEntries(pharmacokinetics.data.exams)
  .flatMap(([, questions]) => questions)
  .filter(({ sources }) =>
    sources.some(({ documentId }) => documentId === "l5-slides"),
  );
assert.equal(l5Questions.length, 40);
assert.ok(
  l5Questions.every(
    ({ sources }) =>
      sources.some(({ documentId }) => documentId === "l5-slides") &&
      sources
        .filter(({ documentId }) => documentId === "l5-slides")
        .every(({ page }) => page && page >= 1 && page <= 60),
  ),
);
for (let number = 1; number <= 5; number++) {
  const objective = pharmacokinetics.data.objectives.find(
    ({ id }) => id === `L5-LO${number}`,
  );
  assert.ok(objective?.evidencePages?.length);
  assert.ok(
    objective.evidencePages.every(
      ({ documentId, page }) => documentId === "l5-slides" && page <= 60,
    ),
  );
}
const archivedL5 = (pharmacokinetics.data.drills ?? []).filter(
  ({ archived, id }) => archived && !id.includes("-mock-"),
);
assert.equal(archivedL5.length, 23);
assert.ok(
  archivedL5.every(
    ({ id, sources }) =>
      id.startsWith("pk-v") &&
      sources.some(
        ({ documentId, page }) => documentId === "l5-slides" && page === null,
      ),
  ),
);
assert.ok(
  archivedL5.every(
    ({ id }) => resolveQuestions(pharmacokinetics.data, [id])[0]?.id === id,
  ),
);
assert.ok(
  archivedL5.every(
    ({ id }) =>
      !drillPool(pharmacokinetics.data).some((question) => question.id === id),
  ),
);
assert.equal(
  questionBank(pharmacokinetics.data).filter((question) => question.archived)
    .length,
  33,
);

const biotechnology = findCourse("pharmaceutical-biotechnology");
assert.ok(biotechnology);
assert.ok(
  biotechnology.data.documents.some(
    ({ id }) => id === "l33-epigenetics-cell-therapies",
  ),
);
assert.ok(biotechnology.data.objectives.length >= 27);
for (let number = 1; number <= 5; number++) {
  const objective = biotechnology.data.objectives.find(
    ({ id }) => id === `L33-LO${number}`,
  );
  assert.ok(objective);
  assert.ok(objective.evidencePages?.length);
  assert.ok(
    objective.evidencePages.every(
      ({ documentId, page }) =>
        documentId === "l33-epigenetics-cell-therapies" &&
        page >= 1 &&
        page <= 19,
    ),
  );
}

for (const courseId of [
  "pharmaceutical-biotechnology",
  "pharmacy-practice-iii",
]) {
  const course = findCourse(courseId)!;
  for (const [version, questions] of legacyExamEntries(course.data.exams)) {
    assert.equal(
      questions.length,
      50,
      `${courseId} ${version}: question count`,
    );
    assert.ok(
      questions.every(
        ({ id, options }) =>
          id.startsWith(`updated-${version.toLowerCase()}-q`) &&
          options.length ===
            (courseId === "pharmaceutical-biotechnology" ? 5 : 4),
      ),
    );
    for (const suffix of ["", "-key"])
      assert.ok(
        course.data.documents.some(
          ({ id }) => id === `practice-${version.toLowerCase()}${suffix}`,
        ),
      );
  }
  assert.ok(
    course.data.drills?.some(({ id, archived }) => id === "v1-q01" && archived),
    `${courseId}: saved attempt compatibility`,
  );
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
])
  assert.ok(
    pda.data.documents.some(({ id: documentId }) => documentId === id),
    `${id}: missing document`,
  );

for (const [version, questions] of legacyExamEntries(pda.data.exams)) {
  assert.equal(questions.length, 50, `${version}: question count`);
  assert.ok(
    questions.every(({ number }, index) => number === index + 1),
    `${version}: numbering`,
  );
  assert.ok(
    questions.every(
      ({ id, options, answer }) =>
        id.startsWith(`pda-${version.toLowerCase()}-q`) &&
        options.length === 5 &&
        answer &&
        "ABCDE".includes(answer),
    ),
    `${version}: five-choice contract`,
  );
}
assert.equal(
  legacyExamEntries(pda.data.exams).reduce(
    (sum, [, questions]) => sum + questions.length,
    0,
  ),
  250,
);
assert.equal(pda.data.drills?.length, 96);
for (let number = 1; number <= 32; number++) {
  const id = `pda2-v1-q${String(number).padStart(2, "0")}`;
  assert.ok(
    pda.data.drills?.some((question) => question.id === id),
    `${id}: legacy question missing`,
  );
  assert.equal(
    questionBank(pda.data).filter((question) => question.id === id).length,
    1,
    `${id}: duplicate legacy question`,
  );
}
assert.ok(
  Object.values(pda.data.exams)
    .flat()
    .some(({ figures }) => figures?.length),
  "PDA figures were not preserved",
);
assert.ok(
  Object.values(pda.data.exams)
    .flat()
    .flatMap(({ figures }) => figures ?? [])
    .every(
      ({ image }) =>
        image.startsWith("/finals/figures/") && image.endsWith(".webp"),
    ),
);

console.log(
  `Verified ${totalDocuments} Final Exam PDF catalog entries, ${totalPages} pages, ${totalMocks} current mocks with ${totalMockQuestions} questions, and legacy compatibility.`,
);
