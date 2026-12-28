import { WORKSHEET_PREFIX } from "./follow-up-prompts";

export type CalculationEngine = (id: string, inputs: Record<string, number>, decimals: number) => string | null;

export type PracticeEntry = { value: string; unit: string };
export type PracticeInputs = Record<string, PracticeEntry>;
export type PracticeErrors = Record<string, string>;

type UnitOption = { unit: string; factor: number; places: number };

export type PracticeField = {
  id: string;
  label: string;
  unit: string;
  units: readonly UnitOption[];
  min: string;
  max: string;
};

type Given = Record<string, { entered: string; unit: string; canonical: string }>;

export type PracticeScenario = {
  id: string;
  title: string;
  task: string;
  fields: readonly PracticeField[];
  answerUnit: string;
  answerUnits: readonly string[];
  decimals: number;
  hints: readonly string[];
  check?: (given: Record<string, number>) => PracticeErrors;
  substitute: (given: Given) => string[];
};

const SCALE = 6;
const FACTOR = 1_000_000;
const ANSWER_MAX = 10_000_000;

const unit = (name: string, places: number, factor = 1): UnitOption => ({ unit: name, factor, places });
const concentration = [unit("mg/L", 3), unit("mcg/mL", 3)];
const hours = [unit("h", 2)];

const field = (id: string, label: string, units: readonly UnitOption[], min: string, max: string): PracticeField =>
  ({ id, label, unit: units[0].unit, units, min, max });

const timeFields = [
  field("t1", "Time 1", hours, "0", "168"),
  field("t2", "Time 2", hours, "0.01", "168"),
] as const;

const intervalError = (given: Record<string, number>): PracticeErrors =>
  given.t2 <= given.t1 ? { t2: "Enter a time 2 later than time 1." } : {};

const show = (given: Given, id: string, canonicalUnit: string) => `${given[id].canonical} ${canonicalUnit}`;

export const calculationScenarios: readonly PracticeScenario[] = [
  {
    id: "nca-iv-clearance",
    title: "IV clearance",
    task: "Calculate total clearance after a single IV dose using AUC extrapolated to infinity.",
    fields: [
      field("doseIv", "IV dose", [unit("mg", 2), unit("g", 4, 1000)], "1", "10000"),
      field("aucInf", "AUC to infinity", [unit("mg·h/L", 2), unit("mcg·h/mL", 2)], "0.1", "10000"),
    ],
    answerUnit: "L/h",
    answerUnits: ["L/h"],
    decimals: 2,
    hints: [
      "Clearance relates the amount that reached the circulation to the total exposure. Express the dose in the same mass unit as the AUC.",
      "Clearance = IV dose ÷ AUC to infinity. Round the final result to 2 decimal places.",
    ],
    substitute: (given) => [
      ...(given.doseIv.unit === "g" ? [`${given.doseIv.entered} g × 1000 mg/g = ${given.doseIv.canonical} mg`] : []),
      `${show(given, "doseIv", "mg")} ÷ ${show(given, "aucInf", "mg·h/L")}`,
    ],
  },
  {
    id: "nca-linear-trapezoid",
    title: "AUC by linear trapezoid",
    task: "Calculate the area under the concentration-time curve over this interval using the linear trapezoidal method.",
    fields: [
      timeFields[0],
      field("c1", "Concentration at time 1", concentration, "0", "1000"),
      timeFields[1],
      field("c2", "Concentration at time 2", concentration, "0", "1000"),
    ],
    answerUnit: "mg·h/L",
    answerUnits: ["mg·h/L", "mcg·h/mL"],
    decimals: 2,
    hints: [
      "Treat the interval as a trapezoid: average the two concentrations and multiply by the length of the interval.",
      "AUC = (C1 + C2) × (t2 − t1) ÷ 2. Round the final result to 2 decimal places.",
    ],
    check: intervalError,
    substitute: (given) => [
      `(${show(given, "c1", "mg/L")} + ${show(given, "c2", "mg/L")}) × (${show(given, "t2", "h")} − ${show(given, "t1", "h")}) ÷ 2`,
    ],
  },
  {
    id: "vancomycin-elimination-rate",
    title: "First-order elimination rate",
    task: "Both concentrations were recorded after the distribution phase, with no dose between the two samples. Calculate the first-order elimination rate constant.",
    fields: [
      timeFields[0],
      field("c1", "Concentration at time 1", concentration, "0.01", "1000"),
      timeFields[1],
      field("c2", "Concentration at time 2", concentration, "0.01", "1000"),
    ],
    answerUnit: "h⁻¹",
    answerUnits: ["h⁻¹"],
    decimals: 3,
    hints: [
      "First-order decline is linear on a natural-log scale, so compare the log of the concentration ratio with the elapsed time.",
      "k = ln(C1 ÷ C2) ÷ (t2 − t1). Round the final result to 3 decimal places.",
    ],
    check: (given) => ({
      ...intervalError(given),
      ...(given.c2 >= given.c1 ? { c2: "Enter a concentration at time 2 lower than at time 1." } : {}),
    }),
    substitute: (given) => [
      `ln(${show(given, "c1", "mg/L")} ÷ ${show(given, "c2", "mg/L")}) ÷ (${show(given, "t2", "h")} − ${show(given, "t1", "h")})`,
    ],
  },
];

export function findScenario(id: string): PracticeScenario | undefined {
  return calculationScenarios.find((scenario) => scenario.id === id);
}

export function emptyPracticeInputs(scenario: PracticeScenario): PracticeInputs {
  return Object.fromEntries(scenario.fields.map((item) => [item.id, { value: "", unit: item.unit }]));
}

function canonicalText(whole: string, fraction: string) {
  const head = whole.replace(/^0+/, "") || "0";
  const tail = fraction.replace(/0+$/, "");
  return tail ? `${head}.${tail}` : head;
}

function toScaled(text: string) {
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * FACTOR + Number(fraction.padEnd(SCALE, "0"));
}

function fromScaled(scaled: number) {
  return canonicalText(String(Math.floor(scaled / FACTOR)), String(scaled % FACTOR).padStart(SCALE, "0"));
}

function roundHalfUp(scaled: number, decimals: number) {
  const step = 10 ** (SCALE - decimals);
  return Math.floor((scaled + step / 2) / step) * step;
}

type Parsed = { ok: true; text: string; scaled: number } | { ok: false; error: string };

function parseNumber(raw: string, label: string, places: number): Parsed {
  const value = raw.trim();
  if (!value) return { ok: false, error: `Enter a value for ${label}.` };
  if (/^[-−]/.test(value)) return { ok: false, error: "Enter a value of 0 or more." };
  const match = /^(\d*)(?:\.(\d*))?$/.exec(value);
  if (!match || value === "." || value.length > 16) return { ok: false, error: "Enter digits only, with an optional decimal point." };
  const whole = match[1].replace(/^0+/, "") || "0";
  const fraction = (match[2] ?? "").replace(/0+$/, "");
  if (whole.length > 8) return { ok: false, error: "Enter a smaller value." };
  if (fraction.length > places) {
    return { ok: false, error: `Use at most ${places} decimal place${places === 1 ? "" : "s"}.` };
  }
  const text = canonicalText(whole, fraction);
  return { ok: true, text, scaled: toScaled(text) };
}

function unitError(allowed: readonly string[]) {
  return `Choose ${allowed.join(" or ")}.`;
}

export type ValidatedPractice =
  | { ok: false; errors: PracticeErrors }
  | { ok: true; scenario: PracticeScenario; given: Given; engineInputs: Record<string, number> };

export function validatePracticeInputs(scenarioId: string, inputs: PracticeInputs): ValidatedPractice {
  const scenario = findScenario(scenarioId);
  if (!scenario) return { ok: false, errors: { form: "Choose a calculation." } };
  const errors: PracticeErrors = {};
  const given: Given = {};
  const engineInputs: Record<string, number> = {};
  for (const item of scenario.fields) {
    const entry = inputs[item.id] ?? { value: "", unit: "" };
    const option = item.units.find((candidate) => candidate.unit === entry.unit);
    if (!option) {
      errors[`${item.id}.unit`] = unitError(item.units.map((candidate) => candidate.unit));
      continue;
    }
    const parsed = parseNumber(entry.value, item.label, option.places);
    if (!parsed.ok) {
      errors[item.id] = parsed.error;
      continue;
    }
    const scaled = parsed.scaled * option.factor;
    const min = toScaled(item.min);
    const max = toScaled(item.max);
    if (scaled < min || scaled > max) {
      errors[item.id] = `Enter a value from ${fromScaled(min / option.factor)} to ${fromScaled(max / option.factor)} ${option.unit}.`;
      continue;
    }
    const canonical = fromScaled(scaled);
    given[item.id] = { entered: parsed.text, unit: option.unit, canonical };
    engineInputs[item.id] = Number(canonical);
  }
  if (Object.keys(errors).length) return { ok: false, errors };
  const relation = scenario.check?.(engineInputs) ?? {};
  if (Object.keys(relation).length) return { ok: false, errors: relation };
  return { ok: true, scenario, given, engineInputs };
}

type Solved = { ok: false; errors: PracticeErrors } | { ok: true; practice: Extract<ValidatedPractice, { ok: true }>; expected: string };

function solve(engine: CalculationEngine, scenarioId: string, inputs: PracticeInputs): Solved {
  const practice = validatePracticeInputs(scenarioId, inputs);
  if (!practice.ok) return practice;
  const { scenario, engineInputs } = practice;
  const expected = engine(scenario.id, engineInputs, scenario.decimals);
  if (expected === null || !/^\d+(\.\d+)?$/.test(expected)) {
    return { ok: false, errors: { form: "These values do not produce a valid result. Review the inputs." } };
  }
  if (expected.split(".")[0].length > 8 || toScaled(expected) > ANSWER_MAX * FACTOR) {
    return { ok: false, errors: { form: "These values produce a result outside this worksheet's range. Review the inputs." } };
  }
  if (toScaled(expected) === 0) {
    const finer = engine(scenario.id, engineInputs, scenario.decimals + 6);
    if (finer !== null && /[1-9]/.test(finer)) {
      return { ok: false, errors: { form: "These values produce a result too small for this worksheet. Use larger values." } };
    }
  }
  return { ok: true, practice, expected };
}

export type PracticeCheck =
  | { status: "invalid"; errors: PracticeErrors }
  | { status: "correct" | "incorrect" | "rounding"; message: string };

/** Compares the learner's answer with the shared engine without returning the solution. */
export function checkPracticeAnswer(engine: CalculationEngine, scenarioId: string, inputs: PracticeInputs, answer: PracticeEntry): PracticeCheck {
  const solved = solve(engine, scenarioId, inputs);
  const scenario = findScenario(scenarioId);
  if (!scenario) return { status: "invalid", errors: { form: "Choose a calculation." } };
  const errors: PracticeErrors = solved.ok ? {} : { ...solved.errors };
  if (!scenario.answerUnits.includes(answer.unit)) errors["answer.unit"] = unitError(scenario.answerUnits);
  const parsed = parseNumber(answer.value, "Your answer", SCALE);
  if (!parsed.ok) errors.answer = answer.value.trim() ? parsed.error : "Enter your answer.";
  else if (parsed.scaled > ANSWER_MAX * FACTOR) errors.answer = `Enter an answer of at most ${ANSWER_MAX}.`;
  if (!solved.ok || !parsed.ok || Object.keys(errors).length) return { status: "invalid", errors };

  const expected = toScaled(solved.expected);
  if (parsed.scaled === expected) return { status: "correct", message: "Correct. Your answer matches." };
  const places = parsed.text.split(".")[1]?.length ?? 0;
  if (places > scenario.decimals && roundHalfUp(parsed.scaled, scenario.decimals) === expected) {
    return { status: "rounding", message: "Close. Check how you rounded the final result, or use the hints." };
  }
  return { status: "incorrect", message: "Not yet. Review your units and setup, or open a hint." };
}

export function practiceHints(scenarioId: string, count: number): string[] {
  return findScenario(scenarioId)?.hints.slice(0, Math.max(0, count)) ?? [];
}

export function revealPracticeSubstitutions(scenarioId: string, inputs: PracticeInputs):
  { ok: false; errors: PracticeErrors } | { ok: true; steps: string[] } {
  const practice = validatePracticeInputs(scenarioId, inputs);
  if (!practice.ok) return practice;
  return { ok: true, steps: practice.scenario.substitute(practice.given) };
}

export function revealPracticeResult(engine: CalculationEngine, scenarioId: string, inputs: PracticeInputs):
  { ok: false; errors: PracticeErrors } | { ok: true; rounding: string; result: string } {
  const solved = solve(engine, scenarioId, inputs);
  if (!solved.ok) return solved;
  const { decimals, answerUnit } = solved.practice.scenario;
  return {
    ok: true,
    rounding: `Round only the final result to ${decimals} decimal places, rounding halves up.`,
    result: `${solved.expected} ${answerUnit}`,
  };
}

/** Builds a chat prompt from the learner's given values only. */
export function draftPracticeQuestion(scenarioId: string, inputs: PracticeInputs, attempt?: PracticeEntry):
  { ok: false; errors: PracticeErrors } | { ok: true; prompt: string } {
  const practice = validatePracticeInputs(scenarioId, inputs);
  if (!practice.ok) return practice;
  const { scenario, given } = practice;
  const values = scenario.fields.map((item) => `${item.label}: ${given[item.id].entered} ${given[item.id].unit}`).join("; ");
  const tried = attempt && scenario.answerUnits.includes(attempt.unit) ? parseNumber(attempt.value, "Your answer", SCALE) : undefined;
  const setup = tried?.ok ? ` My answer was ${tried.text} ${attempt!.unit}. Help me find my mistake.` : "";
  return {
    ok: true,
    prompt: `${WORKSHEET_PREFIX}${scenario.task} ${values}. Give the answer in ${scenario.answerUnit}.${setup}`,
  };
}
