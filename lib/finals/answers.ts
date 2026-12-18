import Decimal from "decimal.js";
import { choices } from "./types";
import type { Answer, Question, WrittenField } from "./types";

const numberPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function writtenValues(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).flatMap(([id, value]) => value.trim() ? [[id, value.trim()]] : []));
}

export function sameAnswer(a: Answer | undefined, b: Answer | undefined) {
  if (typeof a !== "object" || typeof b !== "object") {
    return a === b || a === undefined && typeof b === "object" && !Object.keys(b).length;
  }
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((id) => a[id] === b[id]);
}

export function sanitizeAnswer(question: Question, answer: Answer): Answer | undefined {
  if (question.fields?.length) {
    if (typeof answer === "string") return;
    const entries = question.fields.flatMap(({ id }) => Object.hasOwn(answer, id) && answer[id].trim() ? [[id, answer[id].trim()]] : []);
    return Object.fromEntries(entries);
  }
  return typeof answer === "string" && choices.includes(answer) && choices.indexOf(answer) < question.options.length ? answer : undefined;
}

export function answerComplete(question: { fields?: { id: string }[] }, answer: Answer | undefined): boolean {
  if (!question.fields?.length) return typeof answer === "string";
  return typeof answer === "object" && question.fields.every(({ id }) => Boolean(answer[id]));
}

function normalized(value: string) {
  return value.normalize("NFKC").toLowerCase().replace(/[−–—]/g, "-").trim();
}

function normalizeNumeric(value: string, unit: string) {
  let text = normalized(value);
  const suffix = normalized(unit);
  if (suffix && text.endsWith(suffix)) text = text.slice(0, -suffix.length).trim();
  return /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(text) ? text.replaceAll(",", "") : text;
}

function roundEqual(a: string, b: string, decimals: number) {
  if (!numberPattern.test(a) || !numberPattern.test(b)) return false;
  const left = new Decimal(a);
  const right = new Decimal(b);
  return left.isFinite() && left.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP)
    .equals(right.toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP));
}

export function fieldCorrect(field: WrittenField, response: string): boolean {
  if (!response.trim()) return false;
  const accepted = [field.expected, ...(field.accepted ?? [])];
  const comparable = (value: string) => normalized(value).replace(/[.!?]+$/g, "").replace(/[^\p{L}\p{N}.+%\-]/gu, "");
  const numericAlias = (value: string) => normalized(value).replace(/\s+/g, " ").replace(/(?<=\d) (?=[\p{L}%])/u, "");
  if (field.decimals !== undefined && field.accepted?.some((alias) => numericAlias(alias) === numericAlias(response))) return true;
  return accepted.some((expected) => {
    if (field.decimals === undefined) return comparable(response) === comparable(expected);
    const submitted = normalizeNumeric(response, field.unit);
    const target = normalizeNumeric(expected, field.unit);
    if (field.exactPrecision) {
      if (!numberPattern.test(submitted) || !numberPattern.test(target)) return false;
      const value = new Decimal(submitted);
      return value.isFinite() && value.equals(target);
    }
    return roundEqual(submitted, target, field.decimals);
  });
}

export function gradeAnswer(question: Question, answer: Answer | undefined) {
  return question.fields?.length
    ? typeof answer === "object" && question.fields.every((field) => fieldCorrect(field, answer[field.id] ?? ""))
    : answer !== undefined && answer === question.answer;
}
