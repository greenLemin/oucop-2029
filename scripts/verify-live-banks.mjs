import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { verificationTarget } from "./migration/verification-target.mjs";

const base = verificationTarget(process.argv[2]);
const root = new URL("../data/", import.meta.url);
let total = 0;
for (const file of await readdir(root)) {
  if (!file.endsWith(".json")) continue;
  const { exams, drills: authoredDrills = [] } = JSON.parse(
    await readFile(new URL(file, root), "utf8"),
  );
  if (!exams) continue;
  const course = file.slice(0, -5);
  const endpoint = base + "/api/finals/" + course + "/guest-bank?";
  for (const [version, authored] of Object.entries(exams)) {
    const response = await fetch(endpoint + "version=" + version);
    assert.equal(response.status, 200, course + "/" + version);
    const bank = await response.json();
    assert.equal(bank.version, version);
    assert.deepEqual(
      bank.questions.map((q) => q.id),
      authored.map((q) => q.id),
    );
    for (const [index, question] of bank.questions.entries()) {
      const source = authored[index];
      assert.equal(question.stem, source.stem, question.id);
      assert.deepEqual(question.options, source.options, question.id);
      assert.deepEqual(question.fields, source.fields, question.id);
      for (const key of [
        "answer",
        "rationale",
        "objectiveIds",
        "sources",
        "answerText",
      ])
        assert.deepEqual(question[key], source[key], question.id + " " + key);
    }
    total += bank.questions.length;
  }
  const drills = await fetch(endpoint + "pool=drills");
  assert.equal(drills.status, 200);
  const { questions } = await drills.json();
  assert.ok(questions.length && questions.every((q) => !q.archived));
  const lookup = new Map(
    [...Object.values(exams).flat(), ...authoredDrills].map((q) => [q.id, q]),
  );
  for (const q of questions) {
    const source = lookup.get(q.id);
    assert.ok(source, course + "/" + q.id);
    for (const key of [
      "stem",
      "options",
      "fields",
      "answer",
      "rationale",
      "objectiveIds",
      "sources",
    ])
      assert.deepEqual(q[key], source[key], q.id + " " + key);
  }
  console.log(
    course,
    Object.keys(exams).length,
    "exams and",
    questions.length,
    "drill candidates",
  );
}
assert.ok(total > 0);
console.log(total, "questions checked");
