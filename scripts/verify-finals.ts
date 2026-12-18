import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { allQuestions, drillQuestions, findCourse, objectiveScores, publicQuestion, reviewQuestion, validateCourse } from "../lib/finals/catalog";
import { findEvidence } from "../lib/finals/evidence";

const SQL_CLAUSE_KEYWORDS = new Set([
  "WHERE", "JOIN", "INNER", "LEFT", "RIGHT", "FULL", "CROSS", "NATURAL",
  "ON", "USING", "GROUP", "HAVING", "ORDER", "LIMIT", "OFFSET", "UNION",
  "INTERSECT", "EXCEPT", "FETCH", "FOR", "WINDOW", "SET", "VALUES",
  "SELECT", "RETURNING", "AND", "OR", "INTO", "FROM",
]);

function walkTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkTsFiles(full));
    else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
  }
  return files;
}

function findUnaliasedFromSubqueries(source: string): string[] {
  const violations: string[] = [];
  for (const match of source.matchAll(/(?<![.\w$])\bFROM\s*\(\s*(?:SELECT|WITH)\b/gi)) {
    const openIndex = source.indexOf("(", match.index);
    let depth = 0;
    let inSingleQuote = false;
    let closeIndex = -1;
    for (let i = openIndex; i < source.length; i++) {
      const ch = source[i];
      if (inSingleQuote) {
        if (ch === "'") {
          if (source[i + 1] === "'") i++;
          else inSingleQuote = false;
        }
        continue;
      }
      if (ch === "'") inSingleQuote = true;
      else if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          closeIndex = i;
          break;
        }
      }
    }
    if (closeIndex === -1) continue;
    const after = source.slice(closeIndex + 1);
    const aliasMatch = /^\s*(AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*|"[a-zA-Z_][a-zA-Z0-9_]*")/i.exec(after);
    const hasAlias = Boolean(
      aliasMatch &&
        (aliasMatch[1] || !SQL_CLAUSE_KEYWORDS.has(aliasMatch[2].toUpperCase())),
    );
    if (!hasAlias) {
      violations.push(source.slice(match.index, Math.min(source.length, closeIndex + 40)).replace(/\s+/g, " "));
    }
  }
  return violations;
}

const libDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../lib");
for (const file of walkTsFiles(libDir)) {
  const violations = findUnaliasedFromSubqueries(fs.readFileSync(file, "utf8"));
  assert.deepEqual(
    violations,
    [],
    `Unaliased SQL FROM subquery in ${path.relative(process.cwd(), file)}: ${violations.join("; ")}`,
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
