import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  allQuestions,
  findDocument,
  publicQuestion,
  reviewQuestion,
  validateCourse,
} from "../lib/finals/catalog";
import {
  bookletVersion,
  examDocumentId,
  featuredVersions,
  isMockVersion,
} from "../lib/finals/premade";
import { findEvidence } from "../lib/finals/evidence";
import type {
  Answer,
  AttemptState,
  CourseData,
  Question,
} from "../lib/finals/types";

type SourceObjective = { id: string; title: string };
type ImportedQuestion = Question & {
  sourceObjectives: SourceObjective[];
  sourceReference: string;
};

const outputArgument = process.argv[2];
assert.ok(
  outputArgument,
  "Usage: npx tsx scripts/verify-pda.ts OUTPUT.json [--evidence REPORT.json]",
);
const outputPath = resolve(outputArgument);
const figureDirectory = resolve(
  dirname(outputPath),
  "..",
  "public",
  "finals",
  "figures",
);
const evidenceIndex = process.argv.indexOf("--evidence");
const evidencePath =
  evidenceIndex >= 0 ? resolve(process.argv[evidenceIndex + 1]) : undefined;
const raw = readFileSync(outputPath);
const data = JSON.parse(raw.toString("utf8")) as CourseData;

validateCourse(data);
const withMocks = Boolean(data.finalScope);
const legacyVersions = ["V1", "V2", "V3", "V4", "V5"];
const mockVersions = ["V6", "V7", "V8", "V9", "V10"];
const versions = withMocks
  ? [...legacyVersions, ...mockVersions]
  : legacyVersions;
const expectedDocumentCount = withMocks ? 36 : 25;
assert.equal(data.documents.length, expectedDocumentCount);
assert.equal(data.pages.length, 428);
assert.equal(data.objectives.length, 32);
assert.deepEqual(Object.keys(data.exams), versions);
assert.deepEqual(
  featuredVersions(Object.keys(data.exams)),
  withMocks ? mockVersions : legacyVersions,
);
assert.equal(allQuestions(data).length, 50 * versions.length);
assert.equal(data.drills?.length, 96);

const studyDocuments = data.documents.filter(
  ({ kind }) => !["exam", "exam-key", "scope-guide"].includes(kind),
);
const examDocuments = data.documents.filter(
  ({ kind }) => kind === "exam" || kind === "exam-key",
);
assert.equal(studyDocuments.length, 15);
assert.equal(examDocuments.length, versions.length * 2);
assert.equal(
  studyDocuments.reduce((total, document) => total + document.pages, 0),
  428,
);
assert.equal(
  new Set(data.pages.map(({ documentId, page }) => `${documentId}:${page}`))
    .size,
  data.pages.length,
);
for (const document of studyDocuments) {
  assert.ok(
    data.pages.some(
      ({ documentId, page }) => documentId === document.id && page === 1,
    ),
  );
  assert.ok(
    data.pages.some(
      ({ documentId, page }) =>
        documentId === document.id && page === document.pages,
    ),
  );
}
assert.ok(
  data.pages.every(({ documentId }) => !documentId.startsWith("practice-")),
);

const documentIds = new Set(studyDocuments.map(({ id }) => id));
const referencedDocuments = new Set<string>();
const sourceObjectiveIds = new Set<string>();
const sourceObjectiveTitles = new Map<string, string>();
const siteObjectiveIds = new Set(data.objectives.map(({ id }) => id));
const expectedFigureCounts: Record<string, number> = {
  V1: 12,
  V2: 12,
  V3: 12,
  V4: 12,
  V5: 11,
  V6: 12,
  V7: 11,
  V8: 11,
  V9: 11,
  V10: 10,
};
let figureCount = 0;

for (const [version, exam] of Object.entries(data.exams)) {
  const mock = isMockVersion(version);
  const questionPrefix =
    (mock ? "pda-mock-" : "pda-") + bookletVersion(version).toLowerCase();
  const sourcePrefix = examDocumentId(version);
  assert.equal(exam.length, 50);
  assert.deepEqual(
    exam.map(({ id }) => id),
    Array.from(
      { length: 50 },
      (_, index) => `${questionPrefix}-q${String(index + 1).padStart(2, "0")}`,
    ),
  );
  const versionFigures = exam.reduce(
    (total, question) => total + (question.figures?.length ?? 0),
    0,
  );
  assert.equal(versionFigures, expectedFigureCounts[version]);
  figureCount += versionFigures;

  const correct = Object.fromEntries(
    exam.map((question): [string, Answer] => {
      assert.equal(question.options.length, 5);
      assert.ok(
        question.answer && ["A", "B", "C", "D", "E"].includes(question.answer),
      );
      assert.ok(question.stem.length > 30);
      assert.ok(question.rationale.length > 40);
      assert.ok(question.objectiveIds.length);
      assert.ok(question.objectiveIds.every((id) => siteObjectiveIds.has(id)));
      if (!mock) {
        const imported = question as ImportedQuestion;
        assert.ok(imported.sourceReference.startsWith("Slides:"));
        assert.ok(imported.sourceObjectives.length);
        assert.ok(
          imported.sourceObjectives.every(({ id, title }) => {
            sourceObjectiveIds.add(id);
            const prior = sourceObjectiveTitles.get(id);
            if (prior) assert.equal(prior, title);
            else sourceObjectiveTitles.set(id, title);
            return id.length > 0 && title.length > 0;
          }),
        );
      }
      for (const source of question.sources) {
        const document = findDocument(data, source.documentId);
        assert.ok(document);
        assert.ok(
          source.page === null ||
            (source.page >= 1 && source.page <= document.pages),
        );
        if (document.kind !== "exam" && document.kind !== "exam-key")
          referencedDocuments.add(document.id);
      }
      assert.ok(
        question.sources.some(
          ({ documentId }) => documentId === `${sourcePrefix}-key`,
        ),
      );
      assert.ok(
        question.sources.some(({ documentId }) => documentId === sourcePrefix),
      );
      assert.ok(
        question.sources.some(({ documentId }) => documentIds.has(documentId)),
      );
      for (const figure of question.figures ?? []) {
        assert.equal(figure.documentId, sourcePrefix);
        assert.ok(
          figure.page >= 1 &&
            figure.page <= findDocument(data, sourcePrefix)!.pages,
        );
        assert.match(figure.image, /^\/finals\/figures\/[a-z0-9-]+\.webp$/);
        assert.ok(
          existsSync(resolve(figureDirectory, figure.image.split("/").at(-1)!)),
          `${figure.id}: static asset missing`,
        );
      }
      const publicView = publicQuestion(question);
      assert.ok(!("answer" in publicView));
      assert.ok(!("rationale" in publicView));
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
}

assert.equal(figureCount, withMocks ? 114 : 59);
assert.equal(sourceObjectiveIds.size, 47);
assert.deepEqual([...referencedDocuments].sort(), [...documentIds].sort());
assert.ok(data.objectives.every(({ evidencePages }) => evidencePages?.length));
assert.ok(
  data.objectives.every(({ evidencePages }) =>
    evidencePages?.every(({ documentId, page }) => {
      const document = findDocument(data, documentId);
      return document && page >= 1 && page <= document.pages;
    }),
  ),
);

const authoredIds = Array.from(
  { length: 32 },
  (_, index) => `pda2-v1-q${String(index + 1).padStart(2, "0")}`,
);
const drillIds = new Set((data.drills ?? []).map(({ id }) => id));
assert.ok(authoredIds.every((id) => drillIds.has(id)));
assert.ok(allQuestions(data).every(({ id }) => !id.startsWith("pda2-v1-")));

const evidence = findEvidence(data, "histamine receptor H1 H2");
assert.ok(evidence.length);
assert.ok(
  evidence.every(({ source }) => !source.documentId.startsWith("practice-")),
);

const report = {
  passed: true,
  outputPath,
  outputSha256: createHash("sha256").update(raw).digest("hex"),
  versions: Object.fromEntries(
    Object.entries(data.exams).map(([version, exam]) => [
      version,
      {
        questions: exam.length,
        figures: exam.reduce(
          (total, question) => total + (question.figures?.length ?? 0),
          0,
        ),
      },
    ]),
  ),
  totals: {
    questions: allQuestions(data).length,
    fiveOptionQuestions: allQuestions(data).filter(
      ({ options }) => options.length === 5,
    ).length,
    figureCrops: figureCount,
    sourceObjectives: sourceObjectiveIds.size,
    siteObjectives: data.objectives.length,
    studyDocuments: studyDocuments.length,
    documents: data.documents.length,
    indexedPages: data.pages.length,
    preservedAuthoredDrills: authoredIds.length,
    drills: data.drills?.length ?? 0,
  },
  referencedStudyDocuments: referencedDocuments.size,
  evidenceProbe: evidence.map(({ source }) => ({ ...source })),
};
if (evidencePath)
  writeFileSync(evidencePath, JSON.stringify(report, null, 2) + "\n");
console.log(
  `Verified ${allQuestions(data).length} PDA questions, ${figureCount} figure crops, ` +
    `${sourceObjectiveIds.size} source objectives mapped to ${data.objectives.length} site objectives, ` +
    `${studyDocuments.length} study documents and ${data.pages.length} indexed pages.`,
);
