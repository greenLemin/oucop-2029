import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import templates from "../data/calculation-templates.json";
import {
  calculationScenarios,
  checkPracticeAnswer,
  draftPracticeQuestion,
  emptyPracticeInputs,
  findScenario,
  practiceHints,
  revealPracticeResult,
  revealPracticeSubstitutions,
  validatePracticeInputs,
  type PracticeEntry,
  type PracticeInputs,
} from "../lib/chat/calculation-practice";
import { calculationTemplateMetadata, evaluateCalculation } from "../lib/finals/calculation-templates";

const clearance = "nca-iv-clearance";
const trapezoid = "nca-linear-trapezoid";
const elimination = "vancomycin-elimination-rate";

const entry = (value: string, unit: string): PracticeEntry => ({ value, unit });

function inputsFor(id: string, values: Record<string, string | PracticeEntry>): PracticeInputs {
  const scenario = findScenario(id);
  assert.ok(scenario, `Unknown scenario ${id}`);
  const inputs = emptyPracticeInputs(scenario);
  for (const [key, value] of Object.entries(values)) {
    inputs[key] = typeof value === "string" ? { ...inputs[key], value } : value;
  }
  return inputs;
}

function resultOf(id: string, inputs: PracticeInputs) {
  const revealed = revealPracticeResult(evaluateCalculation, id, inputs);
  assert.ok(revealed.ok, `Expected a result for ${id}`);
  return revealed.result;
}

function assertInvalid(id: string, inputs: PracticeInputs, key: string) {
  const checked = checkPracticeAnswer(evaluateCalculation, id, inputs, entry("1", findScenario(id)?.answerUnit ?? ""));
  assert.equal(checked.status, "invalid", `Expected ${key} to be invalid`);
  if (checked.status === "invalid") assert.ok(checked.errors[key], `Expected an error on ${key}`);
}

export async function runCalculationPracticeCases(): Promise<number> {
  let count = 0;
  const test = (name: string, body: () => void) => {
    try {
      body();
    } catch (error) {
      throw new Error(`calculation practice case failed: ${name}`, { cause: error });
    }
    count += 1;
  };

  test("scenarios match the shared engine", () => {
    assert.ok(calculationScenarios.length >= 2 && calculationScenarios.length <= 3);
    for (const scenario of calculationScenarios) {
      const metadata = calculationTemplateMetadata(scenario.id);
      const template = templates.find((item) => item.id === scenario.id);
      assert.ok(metadata && template);
      assert.equal(scenario.answerUnit, metadata.answerUnit);
      assert.equal(scenario.decimals, metadata.decimals);
      assert.deepEqual(
        scenario.fields.map((item) => [item.id, item.unit]).sort(),
        template.inputs.map((item) => [item.id, item.unit]).sort(),
      );
      assert.ok(Object.values(emptyPracticeInputs(scenario)).every((item) => item.value === ""));
      assert.doesNotMatch(`${scenario.title} ${scenario.task} ${scenario.hints.join(" ")}`, /vancomycin|patient/i);
    }
  });

  test("IV clearance converts grams and checks answers", () => {
    const grams = inputsFor(clearance, { doseIv: entry("0.5", "g"), aucInf: "80" });
    const milligrams = inputsFor(clearance, { doseIv: "500", aucInf: "80" });
    assert.equal(resultOf(clearance, grams), "6.25 L/h");
    assert.equal(resultOf(clearance, milligrams), "6.25 L/h");
    assert.equal(checkPracticeAnswer(evaluateCalculation, clearance, grams, entry("6.25", "L/h")).status, "correct");
    assert.equal(checkPracticeAnswer(evaluateCalculation, clearance, grams, entry("6.250", "L/h")).status, "correct");
    const wrong = checkPracticeAnswer(evaluateCalculation, clearance, grams, entry("0.00625", "L/h"));
    assert.equal(wrong.status, "incorrect");
    assert.doesNotMatch(JSON.stringify(wrong), /6\.25/);
    assert.equal(checkPracticeAnswer(evaluateCalculation, clearance, grams, entry("6.254", "L/h")).status, "rounding");
    const steps = revealPracticeSubstitutions(clearance, grams);
    assert.ok(steps.ok);
    assert.deepEqual(steps.steps, ["0.5 g × 1000 mg/g = 500 mg", "500 mg ÷ 80 mg·h/L"]);
  });

  test("trapezoid AUC uses half-up rounding", () => {
    const inputs = inputsFor(trapezoid, { t1: "1", c1: "10", t2: "4", c2: entry("6", "mcg/mL") });
    assert.equal(resultOf(trapezoid, inputs), "24.00 mg·h/L");
    assert.equal(checkPracticeAnswer(evaluateCalculation, trapezoid, inputs, entry("24", "mcg·h/mL")).status, "correct");
    const halfway = inputsFor(trapezoid, { t1: "0", c1: "0.01", t2: "1", c2: "0" });
    assert.equal(resultOf(trapezoid, halfway), "0.01 mg·h/L");
    const zero = inputsFor(trapezoid, { t1: "0", c1: "0", t2: "1", c2: "0" });
    assert.equal(resultOf(trapezoid, zero), "0.00 mg·h/L");
  });

  test("elimination rate validates domain and accepts corrections", () => {
    const inputs = inputsFor(elimination, { t1: "2", c1: "20", t2: "8", c2: "10" });
    assert.equal(resultOf(elimination, inputs), "0.116 h⁻¹");
    assertInvalid(elimination, { ...inputs, c2: entry("25", "mg/L") }, "c2");
    assertInvalid(elimination, { ...inputs, t2: entry("2", "h") }, "t2");
    assert.equal(checkPracticeAnswer(evaluateCalculation, elimination, inputs, entry("0.116", "h⁻¹")).status, "correct");
  });

  test("rejects invalid units, domain, and precision", () => {
    const base = inputsFor(clearance, { doseIv: "500", aucInf: "80" });
    assertInvalid(clearance, { ...base, doseIv: entry("500", "mcg") }, "doseIv.unit");
    assertInvalid(clearance, { ...base, aucInf: entry("80", "") }, "aucInf.unit");
    assertInvalid(clearance, { ...base, doseIv: entry("20", "g") }, "doseIv");
    assertInvalid(clearance, { ...base, doseIv: entry("0.12345", "g") }, "doseIv");
    assertInvalid(clearance, { ...base, aucInf: entry("0", "mg·h/L") }, "aucInf");
    for (const bad of ["", "-5", "1e3", "500 mg", "1,000", ".", "abc", "123456789"]) {
      assertInvalid(clearance, { ...base, doseIv: entry(bad, "mg") }, "doseIv");
    }
    assertInvalid(clearance, inputsFor(clearance, { doseIv: "1", aucInf: "10000" }), "form");
    const badUnit = checkPracticeAnswer(evaluateCalculation, clearance, base, entry("6.25", "mL/min"));
    assert.ok(badUnit.status === "invalid" && badUnit.errors["answer.unit"]);
    const missing = checkPracticeAnswer(evaluateCalculation, clearance, base, entry("", "L/h"));
    assert.ok(missing.status === "invalid" && missing.errors.answer);
    const precise = checkPracticeAnswer(evaluateCalculation, clearance, base, entry("6.2500001", "L/h"));
    assert.ok(precise.status === "invalid" && precise.errors.answer);
    assert.equal(validatePracticeInputs("unknown", base).ok, false);
    assert.equal(checkPracticeAnswer(evaluateCalculation, clearance, base, entry("6.25", "L/h")).status, "correct");
  });

  test("hints are progressive and results come from the engine", () => {
    assert.deepEqual(practiceHints(clearance, 0), []);
    assert.equal(practiceHints(clearance, 1).length, 1);
    assert.equal(practiceHints(clearance, 9).length, 2);
    const calls: string[] = [];
    const inputs = inputsFor(clearance, { doseIv: "500", aucInf: "80" });
    const revealed = revealPracticeResult((id, values, decimals) => {
      calls.push(id);
      return evaluateCalculation(id, values, decimals);
    }, clearance, inputs);
    assert.ok(revealed.ok);
    assert.deepEqual(calls, [clearance]);
    assert.match(revealed.rounding, /2 decimal places/);
    const failed = checkPracticeAnswer(() => null, clearance, inputs, entry("6.25", "L/h"));
    assert.ok(failed.status === "invalid" && failed.errors.form);
  });

  test("drafted question carries inputs and no solution", () => {
    const inputs = inputsFor(clearance, { doseIv: entry("0.5", "g"), aucInf: "80" });
    const drafted = draftPracticeQuestion(clearance, inputs);
    assert.ok(drafted.ok);
    assert.match(drafted.prompt, /IV dose: 0\.5 g/);
    assert.match(drafted.prompt, /AUC to infinity: 80 mg·h\/L/);
    assert.doesNotMatch(drafted.prompt, /6\.25|500/);
    assert.equal(draftPracticeQuestion(clearance, inputsFor(clearance, { doseIv: "500" })).ok, false);
  });

  test("client modules stay local and defer the engine", () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    const lib = read("../lib/chat/calculation-practice.ts");
    const ui = read("../components/chat/CalculationPractice.tsx");
    for (const source of [lib, ui]) {
      assert.doesNotMatch(source, /localStorage|sessionStorage|indexedDB|fetch\(|data\/|decimal\.js"/);
      assert.doesNotMatch(source, /^import .*calculation-templates/m);
    }
    assert.doesNotMatch(lib, /calculation-templates/);
    assert.match(ui, /if \(import\.meta\.env\.SSR\) return[\s\S]*import\("@\/lib\/finals\/calculation-templates"\)/);
    assert.match(ui, /<details className=\{styles\.worksheet\}>/);
    assert.match(ui, /Check a calculation/);
  });

  return count;
}

const isMain = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  console.log(`Calculation practice cases passed (${await runCalculationPracticeCases()}).`);
}
