import Decimal from "decimal.js";
import { choices } from "./types";
import type { Answer, Question, WrittenField } from "./types";

const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const leadingNumberPattern =
  /^([+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d*)?|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*(.*))?$/;

const superscriptMap: Record<string, string> = {
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
  "⁻": "-",
  "⁺": "+",
};

const algebraicUnitTokens = new Set([
  "1",
  "mg",
  "g",
  "gm",
  "gms",
  "gram",
  "grams",
  "kg",
  "mcg",
  "ug",
  "ng",
  "pg",
  "l",
  "ml",
  "dl",
  "ul",
  "h",
  "hr",
  "hrs",
  "hour",
  "hours",
  "min",
  "mins",
  "minute",
  "minutes",
  "s",
  "sec",
  "secs",
  "d",
  "day",
  "days",
  "m",
  "cm",
  "mm",
  "meq",
  "mmol",
  "mol",
  "mosm",
  "osm",
  "kcal",
  "cal",
  "iu",
  "u",
]);

const unitAliasMap: Record<string, string> = {
  hr: "h",
  hrs: "h",
  hour: "h",
  hours: "h",
  gm: "g",
  gms: "g",
  gram: "g",
  grams: "g",
  day: "d",
  days: "d",
  min: "min",
  mins: "min",
  minute: "min",
  minutes: "min",
};

function replaceSuperscripts(value: string): string {
  return value.replace(/[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (match) => {
    const mapped = Array.from(match, (ch) => superscriptMap[ch] ?? ch).join("");
    return "^" + mapped;
  });
}

export function canonicalizeUnit(raw: string): string {
  let unit = replaceSuperscripts(raw)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[−–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();

  if (!unit) return "";

  unit = unit
    .replace(/\*\*/g, "^")
    .replace(/\s*\^\s*/g, "^")
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s*[·⋅•×*]\s*/g, "*");

  if (unit.includes(" ")) {
    const parts = unit.split(" ");
    const allAlgebraic = parts.every((part) =>
      part
        .split(/[/*]/)
        .filter(Boolean)
        .every((segment) => {
          const base = segment.replace(/\^[+-]?\d+$/, "");
          return algebraicUnitTokens.has(base);
        }),
    );
    if (allAlgebraic) {
      unit = parts.join("*");
    }
  }

  unit = unit.replace(
    /(?<![a-z0-9])([a-z]+)(?![a-z0-9])/g,
    (token) => unitAliasMap[token] ?? token,
  );

  if (unit.startsWith("/")) {
    unit = "1" + unit;
  }

  unit = unit.replace(/^([a-z]+)\^-1$/, "1/$1");
  unit = unit.replace(/\*([a-z]+)\^-1(?=$|\*|\/)/g, "/$1");

  return unit;
}

export function writtenValues(
  values: Record<string, string>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).flatMap(([id, value]) =>
      value.trim() ? [[id, value.trim()]] : [],
    ),
  );
}

export function sameAnswer(a: Answer | undefined, b: Answer | undefined) {
  if (typeof a !== "object" || typeof b !== "object") {
    return (
      a === b ||
      (a === undefined && typeof b === "object" && !Object.keys(b).length)
    );
  }
  return (
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((id) => a[id] === b[id])
  );
}

export function sanitizeAnswer(
  question: Question,
  answer: Answer,
): Answer | undefined {
  if (question.fields?.length) {
    if (typeof answer === "string") return;
    const entries = question.fields.flatMap(({ id }) =>
      Object.hasOwn(answer, id) && answer[id].trim()
        ? [[id, answer[id].trim()]]
        : [],
    );
    return Object.fromEntries(entries);
  }
  return typeof answer === "string" &&
    choices.includes(answer) &&
    choices.indexOf(answer) < question.options.length
    ? answer
    : undefined;
}

export function answerComplete(
  question: { fields?: { id: string }[] },
  answer: Answer | undefined,
): boolean {
  if (!question.fields?.length) return typeof answer === "string";
  return (
    typeof answer === "object" &&
    question.fields.every(({ id }) => Boolean(answer[id]))
  );
}

function normalized(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[−–—]/g, "-").trim();
}

function normalizeNumeric(value: string, unit: string) {
  let text = normalized(replaceSuperscripts(value));
  const match = text.match(leadingNumberPattern);
  if (match) {
    const [, numericPart, trailing = ""] = match;
    const expectedUnit = canonicalizeUnit(unit);
    if (!trailing) {
      text = numericPart;
    } else if (expectedUnit && canonicalizeUnit(trailing) === expectedUnit) {
      text = numericPart;
    }
  }
  return /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text)
    ? text.replaceAll(",", "")
    : text;
}

function roundEqual(a: string, b: string, decimals: number) {
  if (!numberPattern.test(a) || !numberPattern.test(b)) return false;
  const left = new Decimal(a);
  const right = new Decimal(b);
  if (!left.isFinite() || !right.isFinite()) return false;
  const halfStep = new Decimal(10).pow(-decimals).div(2);
  return left.minus(right).abs().lte(halfStep);
}

export function fieldCorrect(field: WrittenField, response: string): boolean {
  if (!response.trim()) return false;
  const accepted = [field.expected, ...(field.accepted ?? [])];
  const comparable = (value: string) =>
    normalized(value)
      .replace(/[.!?]+$/g, "")
      .replace(/[^\p{L}\p{N}.+%\-]/gu, "");
  const numericAlias = (value: string) =>
    normalized(value)
      .replace(/\s+/g, " ")
      .replace(/(?<=\d) (?=[\p{L}%])/u, "");
  if (
    field.decimals !== undefined &&
    field.accepted?.some(
      (alias) => numericAlias(alias) === numericAlias(response),
    )
  )
    return true;
  return accepted.some((expected) => {
    if (field.decimals === undefined)
      return comparable(response) === comparable(expected);
    const submitted = normalizeNumeric(response, field.unit);
    const target = normalizeNumeric(expected, field.unit);
    if (field.exactPrecision) {
      if (!numberPattern.test(submitted) || !numberPattern.test(target))
        return false;
      const value = new Decimal(submitted);
      return value.isFinite() && value.equals(target);
    }
    return roundEqual(submitted, target, field.decimals);
  });
}

export function gradeAnswer(question: Question, answer: Answer | undefined) {
  return question.fields?.length
    ? typeof answer === "object" &&
        question.fields.every((field) =>
          fieldCorrect(field, answer[field.id] ?? ""),
        )
    : answer !== undefined && answer === question.answer;
}
