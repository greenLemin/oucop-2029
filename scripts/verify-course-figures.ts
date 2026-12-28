import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  courses,
  findCourse,
  findDocument,
  publicQuestion,
  questionBank,
  reviewQuestion,
  validateCourse,
} from "../lib/finals/catalog";
import { bookletVersion, isMockVersion } from "../lib/finals/premade";
import { choices, type Answer, type AttemptState, type Question } from "../lib/finals/types";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const figureDirectory = resolve(repoRoot, "public", "finals", "figures");

const FIGURE_IMAGE_PATTERN = /^\/finals\/figures\/[a-z0-9-]+\.webp$/;
const PLACEHOLDER_ALT_PATTERNS: readonly RegExp[] = [
  /^Question\s+\d+\s+supporting\s+data$/i,
  /^Original\s+question\s+\d+\s+diagram\s+or\s+data\s+table$/i,
  /^Original\s+figure\s+for\s+V\d+\s+question\s+\d+$/i,
  /^Original\s+structure\s+figure\s+for\s+question\s+\d+$/i,
];

type CourseContract = {
  versions: readonly string[];
  versionSpec: (version: string) => {
    total: number;
    written?: number;
    choices: readonly number[];
    idPrefix?: string;
  };
};

const ALL_TEN_VERSIONS = ["V1", "V2", "V3", "V4", "V5", "V6", "V7", "V8", "V9", "V10"] as const;
const FIVE_VERSIONS = ["V1", "V2", "V3", "V4", "V5"] as const;

const COURSE_CONTRACTS: Readonly<Record<string, CourseContract>> = {
  "pharmaceutical-biotechnology": {
    versions: ALL_TEN_VERSIONS,
    versionSpec: (version) =>
      isMockVersion(version)
        ? { total: 30, written: 0, choices: [5], idPrefix: `biotech-mock-${bookletVersion(version).toLowerCase()}-q` }
        : { total: 50, written: 0, choices: [5], idPrefix: `updated-${version.toLowerCase()}-q` },
  },
  "pharmaceutical-care-i-health-module": {
    versions: ALL_TEN_VERSIONS,
    versionSpec: (version) =>
      isMockVersion(version)
        ? { total: 65, written: 10, choices: [4], idPrefix: `health-mock-${bookletVersion(version).toLowerCase()}-q` }
        : { total: 65, written: 5, choices: [4], idPrefix: `health-${version.toLowerCase()}-q` },
  },
  "pharmacy-practice-iii": {
    versions: ALL_TEN_VERSIONS,
    versionSpec: (version) =>
      isMockVersion(version)
        ? { total: 40, written: 7, choices: [4], idPrefix: `pp3-mock-${bookletVersion(version).toLowerCase()}-q` }
        : { total: 50, written: 0, choices: [4], idPrefix: `updated-${version.toLowerCase()}-q` },
  },
  pharmacokinetics: {
    versions: ALL_TEN_VERSIONS,
    versionSpec: (version) =>
      isMockVersion(version)
        ? { total: 34, written: 11, choices: [4], idPrefix: `pk-mock-${bookletVersion(version).toLowerCase()}-q` }
        : { total: 34, choices: [4, 5], idPrefix: `pk-${version.toLowerCase()}-q` },
  },
  "principles-of-drug-action-ii": {
    versions: ALL_TEN_VERSIONS,
    versionSpec: (version) =>
      isMockVersion(version)
        ? { total: 50, written: 0, choices: [5], idPrefix: `pda-mock-${bookletVersion(version).toLowerCase()}-q` }
        : { total: 50, written: 0, choices: [5], idPrefix: `pda-${version.toLowerCase()}-q` },
  },
  "public-health-policy": {
    versions: FIVE_VERSIONS,
    versionSpec: (version) => ({
      total: 50,
      written: 0,
      choices: [5],
      idPrefix: `php-${version.toLowerCase()}-q`,
    }),
  },
};

function isValidWebpHeader(bytes: Buffer): boolean {
  return (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  );
}

function isPlaceholderAlt(alt: string): boolean {
  const trimmed = alt.trim();
  return PLACEHOLDER_ALT_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function expectedAnswerFor(question: Question): Answer {
  if (question.fields?.length) {
    return Object.fromEntries(question.fields.map(({ id, expected }) => [id, expected]));
  }
  assert.ok(question.answer, `${question.id}: missing answer`);
  return question.answer;
}

const errors: string[] = [];
const referencedFiles = new Set<string>();
const verifiedWebpCache = new Map<string, boolean>();
let totalQuestions = 0;
let totalFigures = 0;

assert.equal(courses.length, 6, `Expected 6 courses in catalog, found ${courses.length}`);

for (const summary of courses) {
  const course = findCourse(summary.id);
  assert.ok(course, `${summary.id}: missing course data`);
  const { data } = course;
  const contract = COURSE_CONTRACTS[summary.id];
  assert.ok(contract, `${summary.id}: missing static course contract`);

  validateCourse(data);

  const documentIds = new Set(data.documents.map(({ id }) => id));
  assert.equal(documentIds.size, data.documents.length, `${summary.id}: duplicate document IDs`);

  const objectiveIds = new Set(data.objectives.map(({ id }) => id));
  assert.equal(objectiveIds.size, data.objectives.length, `${summary.id}: duplicate objective IDs`);

  for (const objective of data.objectives) {
    for (const evidence of objective.evidencePages ?? []) {
      const doc = findDocument(data, evidence.documentId);
      if (!doc || !Number.isInteger(evidence.page) || evidence.page < 1 || evidence.page > doc.pages) {
        errors.push(`${summary.id}: objective ${objective.id} has invalid evidencePage ${evidence.documentId}:${evidence.page}`);
      }
    }
  }

  const bank = questionBank(data);
  const questionIds = new Set(bank.map(({ id }) => id));
  assert.equal(questionIds.size, bank.length, `${summary.id}: duplicate question IDs across exams and drills`);

  assert.deepEqual(
    Object.keys(data.exams),
    [...contract.versions],
    `${summary.id}: unexpected exam version list`,
  );

  for (const [version, exam] of Object.entries(data.exams)) {
    const spec = contract.versionSpec(version);
    assert.equal(exam.length, spec.total, `${summary.id} ${version}: question count`);

    const writtenCount = exam.filter((question) => Boolean(question.fields?.length)).length;
    if (spec.written !== undefined) {
      assert.equal(writtenCount, spec.written, `${summary.id} ${version}: written question count`);
    }

    const correctAnswers: Record<string, Answer> = {};
    for (const [index, question] of exam.entries()) {
      totalQuestions += 1;
      assert.equal(question.number, index + 1, `${summary.id} ${version} ${question.id}: sequential numbering`);
      if (spec.idPrefix) {
        assert.ok(
          question.id.startsWith(spec.idPrefix),
          `${summary.id} ${version} ${question.id}: expected ID prefix "${spec.idPrefix}"`,
        );
      }
      assert.ok(question.stem.trim().length > 0, `${summary.id} ${question.id}: empty stem`);
      assert.ok(question.rationale.trim().length > 0, `${summary.id} ${question.id}: empty rationale`);
      assert.ok(question.objectiveIds.length > 0, `${summary.id} ${question.id}: missing objectiveIds`);
      for (const objectiveId of question.objectiveIds) {
        assert.ok(objectiveIds.has(objectiveId), `${summary.id} ${question.id}: unknown objectiveId "${objectiveId}"`);
      }

      if (question.fields?.length) {
        assert.equal(question.options.length, 0, `${summary.id} ${question.id}: written item must have no options`);
        assert.equal(question.answer, undefined, `${summary.id} ${question.id}: written item must have no choice answer`);
      } else {
        assert.ok(
          spec.choices.includes(question.options.length),
          `${summary.id} ${question.id}: expected ${spec.choices.join("/")} options, found ${question.options.length}`,
        );
        assert.ok(
          question.answer && choices.slice(0, question.options.length).includes(question.answer),
          `${summary.id} ${question.id}: invalid choice answer "${String(question.answer)}"`,
        );
      }

      assert.ok(question.sources.length > 0, `${summary.id} ${question.id}: missing sources`);
      for (const source of question.sources) {
        const doc = findDocument(data, source.documentId);
        assert.ok(doc, `${summary.id} ${question.id}: unknown source documentId "${source.documentId}"`);
        if (source.page !== null) {
          assert.ok(
            Number.isInteger(source.page) && source.page >= 1 && source.page <= doc.pages,
            `${summary.id} ${question.id}: source page ${source.page} out of bounds for ${doc.id} (1..${doc.pages})`,
          );
        }
      }

      const publicView = publicQuestion(question);
      assert.ok(!("answer" in publicView), `${summary.id} ${question.id}: publicQuestion leaked answer`);
      assert.ok(!("rationale" in publicView), `${summary.id} ${question.id}: publicQuestion leaked rationale`);
      assert.ok(!("answerText" in publicView), `${summary.id} ${question.id}: publicQuestion leaked answerText`);
      assert.ok(
        !publicView.fields?.some((field) => "expected" in field || "accepted" in field),
        `${summary.id} ${question.id}: publicQuestion leaked written answer key`,
      );

      correctAnswers[question.id] = expectedAnswerFor(question);
    }

    const perfectState: AttemptState = {
      questionIds: exam.map(({ id }) => id),
      answers: correctAnswers,
      flags: [],
      checked: [],
      cursor: 0,
    };
    for (const question of exam) {
      assert.equal(
        reviewQuestion(question, perfectState).correct,
        true,
        `${summary.id} ${version} ${question.id}: perfect-key grading failed`,
      );
    }
  }

  // Validate every figure across exams and drills in this course.
  const courseFigureIds = new Set<string>();
  for (const question of bank) {
    for (const figure of question.figures ?? []) {
      totalFigures += 1;
      if (!figure.id || courseFigureIds.has(figure.id)) {
        errors.push(`${summary.id} ${question.id}: duplicate or empty figure.id "${figure.id}"`);
      } else {
        courseFigureIds.add(figure.id);
      }

      const doc = findDocument(data, figure.documentId);
      if (!doc) {
        errors.push(`${summary.id} ${question.id} ${figure.id}: unknown documentId "${figure.documentId}"`);
      } else if (!Number.isInteger(figure.page) || figure.page < 1 || figure.page > doc.pages) {
        errors.push(
          `${summary.id} ${question.id} ${figure.id}: page ${figure.page} out of range 1..${doc.pages} for ${doc.id}`,
        );
      }

      if (!FIGURE_IMAGE_PATTERN.test(figure.image)) {
        errors.push(`${summary.id} ${question.id} ${figure.id}: invalid figure image path "${figure.image}"`);
      } else {
        const filename = figure.image.slice("/finals/figures/".length);
        referencedFiles.add(filename);
        const diskPath = resolve(figureDirectory, filename);
        if (!existsSync(diskPath)) {
          errors.push(`${summary.id} ${question.id} ${figure.id}: missing static asset ${figure.image}`);
        } else {
          let validHeader = verifiedWebpCache.get(filename);
          if (validHeader === undefined) {
            validHeader = isValidWebpHeader(readFileSync(diskPath));
            verifiedWebpCache.set(filename, validHeader);
          }
          if (!validHeader) {
            errors.push(`${summary.id} ${question.id} ${figure.id}: invalid WebP header in ${figure.image}`);
          }
        }
      }

      const trimmedAlt = typeof figure.alt === "string" ? figure.alt.trim() : "";
      if (trimmedAlt.length < 10) {
        errors.push(`${summary.id} ${question.id} ${figure.id}: alt text too short (${JSON.stringify(figure.alt)})`);
      } else if (trimmedAlt.length > 400) {
        errors.push(`${summary.id} ${question.id} ${figure.id}: alt text exceeds 400 chars (${trimmedAlt.length})`);
      } else if (isPlaceholderAlt(trimmedAlt)) {
        errors.push(`${summary.id} ${question.id} ${figure.id}: generic placeholder alt text (${JSON.stringify(figure.alt)})`);
      }
    }
  }
}

// Disk integrity across public/finals/figures/: no orphans, no duplicate SHA-256 hashes, valid WebP headers.
const diskFiles = readdirSync(figureDirectory, { withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => entry.name)
  .sort();

const orphanFiles = diskFiles.filter((name) => !referencedFiles.has(name));
for (const orphan of orphanFiles) {
  errors.push(`public/finals/figures/${orphan}: unreferenced orphan file`);
}

const filesBySha256 = new Map<string, string[]>();
for (const filename of diskFiles) {
  const bytes = readFileSync(resolve(figureDirectory, filename));
  if (!isValidWebpHeader(bytes)) {
    errors.push(`public/finals/figures/${filename}: invalid WebP header`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const group = filesBySha256.get(sha256);
  if (group) {
    group.push(filename);
  } else {
    filesBySha256.set(sha256, [filename]);
  }
}

for (const [sha256, group] of filesBySha256) {
  if (group.length > 1) {
    errors.push(`Duplicate figure SHA-256 ${sha256.slice(0, 12)}: ${group.join(", ")}`);
  }
}

if (errors.length > 0) {
  console.error(`Course & figure verification failed with ${errors.length} error(s):`);
  for (const error of errors.slice(0, 30)) {
    console.error(`  - ${error}`);
  }
  if (errors.length > 30) {
    console.error(`  ... and ${errors.length - 30} more error(s).`);
  }
  process.exit(1);
}

console.log(
  `Verified all ${courses.length} courses (${totalQuestions} exam questions), ` +
    `${totalFigures} figure references across ${diskFiles.length} unique .webp assets ` +
    `(0 duplicates, 0 orphans, 0 placeholder alt texts).`,
);
