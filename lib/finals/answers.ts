import { decimalExactEqual, decimalRoundEqual } from "./decimal-compare";
import { choices } from "./types";
import type { Answer, Question, WrittenField } from "./types";

const commaNumberPattern = /^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d*)?(?:[eE][+-]?\d+)?$/;
const leadingNumberPattern = /^([+-]?(?:\d{1,3}(?:,\d{3})+(?:\.\d*)?|\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:\s*(.*))?$/;

const superscriptMap: Record<string, string> = {
  "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4",
  "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9",
  "⁻": "-", "⁺": "+",
};

const algebraicUnitTokens = new Set([
  "1",
  "mg", "g", "gm", "gms", "gram", "grams", "kg", "mcg", "ug", "µg", "μg", "ng", "pg",
  "l", "ml", "cc", "dl", "ul", "µl", "μl",
  "h", "hr", "hrs", "hour", "hours",
  "min", "mins", "minute", "minutes",
  "s", "sec", "secs", "second", "seconds",
  "d", "day", "days",
  "week", "weeks", "wk", "wks",
  "m", "cm", "mm",
  "meq", "mmol", "mol", "mosm", "mosmol", "mosmols", "osm", "osmol", "osmols", "kcal", "cal", "iu", "u",
  "unit", "units", "dose", "doses", "application", "applications", "ftu",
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
  ug: "mcg",
  "µg": "mcg",
  "μg": "mcg",
  "µl": "ul",
  "μl": "ul",
  cc: "ml",
  sec: "s",
  secs: "s",
  second: "s",
  seconds: "s",
  day: "d",
  days: "d",
  min: "min",
  mins: "min",
  minute: "min",
  minutes: "min",
  mosmol: "mosm",
  mosmols: "mosm",
  osmol: "osm",
  osmols: "osm",
  percent: "%",
  pct: "%",
  units: "unit",
  doses: "dose",
  weeks: "week",
  wk: "week",
  wks: "week",
  applications: "application",
};

type UnitToken =
  | { type: "unit"; value: string }
  | { type: "one" }
  | { type: "exp"; value: number }
  | { type: "star" }
  | { type: "slash" }
  | { type: "lparen" }
  | { type: "rparen" };

const MAX_EXPONENT = 100;
const MAX_PAREN_DEPTH = 32;

function replaceSuperscripts(value: string): string {
  return value.replace(/(?:[⁻⁺][⁰¹²³⁴⁵⁶⁷⁸⁹0-9]+|[⁰¹²³⁴⁵⁶⁷⁸⁹]+)/g, (match) => {
    const mapped = Array.from(match, (ch) => superscriptMap[ch] ?? ch).join("");
    return "^" + mapped;
  });
}

function isUnitWordChar(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9") || ch === "μ" || ch === "µ";
}

function isUnitLetter(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || ch === "μ" || ch === "µ";
}

function tokenizeAlgebraicUnit(input: string): UnitToken[] | null {
  const source = input
    .replace(/\*\*/g, "^")
    .replace(/[·⋅•×]/g, "*");

  const tokens: UnitToken[] = [];
  let i = 0;

  while (i < source.length) {
    const ch = source[i];
    if (ch === " ") {
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }

    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }

    if (ch === "*") {
      tokens.push({ type: "star" });
      i += 1;
      continue;
    }

    if (ch === "/") {
      tokens.push({ type: "slash" });
      i += 1;
      continue;
    }

    if (ch === "^") {
      i += 1;
      while (i < source.length && source[i] === " ") i += 1;
      const parenthesized = i < source.length && source[i] === "(";
      if (parenthesized) {
        i += 1;
        while (i < source.length && source[i] === " ") i += 1;
      }
      const start = i;
      if (i < source.length && (source[i] === "-" || source[i] === "+")) {
        i += 1;
      }
      const digitsStart = i;
      while (i < source.length && source[i] >= "0" && source[i] <= "9") {
        i += 1;
      }
      if (i === digitsStart) return null;
      const expStr = source.slice(start, i);
      if (parenthesized) {
        while (i < source.length && source[i] === " ") i += 1;
        if (i >= source.length || source[i] !== ")") return null;
        i += 1;
      }
      const exp = Number.parseInt(expStr, 10);
      if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_EXPONENT) return null;
      tokens.push({ type: "exp", value: exp });
      continue;
    }

    if (ch === "-") {
      const prev = tokens[tokens.length - 1];
      if (!prev || (prev.type !== "unit" && prev.type !== "one" && prev.type !== "rparen" && prev.type !== "exp")) {
        return null;
      }
      let nextIdx = i + 1;
      while (nextIdx < source.length && source[nextIdx] === " ") nextIdx += 1;
      if (nextIdx >= source.length) return null;
      const nextCh = source[nextIdx];
      if (!isUnitLetter(nextCh) && nextCh !== "(") return null;
      tokens.push({ type: "star" });
      i += 1;
      continue;
    }

    if (isUnitWordChar(ch)) {
      const start = i;
      while (i < source.length && isUnitWordChar(source[i])) {
        i += 1;
      }
      const word = source.slice(start, i);
      if (word === "per") {
        tokens.push({ type: "slash" });
      } else if (word === "1") {
        tokens.push({ type: "one" });
      } else if (algebraicUnitTokens.has(word)) {
        tokens.push({ type: "unit", value: unitAliasMap[word] ?? word });
      } else {
        return null;
      }
      continue;
    }

    return null;
  }

  return tokens.length > 0 ? tokens : null;
}

function mergeExponents(target: Map<string, number>, source: Map<string, number>, scale: number): boolean {
  for (const [unit, exp] of source) {
    const scaled = exp * scale;
    if (!Number.isSafeInteger(scaled) || Math.abs(scaled) > MAX_EXPONENT * 10) return false;
    const next = (target.get(unit) ?? 0) + scaled;
    if (!Number.isSafeInteger(next) || Math.abs(next) > MAX_EXPONENT * 10) return false;
    if (next === 0) {
      target.delete(unit);
    } else {
      target.set(unit, next);
    }
  }
  return true;
}

function parseAlgebraicUnit(tokens: UnitToken[]): Map<string, number> | null {
  let pos = 0;

  function parsePrimary(depth: number): Map<string, number> | null {
    const token = tokens[pos];
    if (!token) return null;

    if (token.type === "unit") {
      pos += 1;
      return new Map([[token.value, 1]]);
    }

    if (token.type === "one") {
      pos += 1;
      return new Map();
    }

    if (token.type === "lparen") {
      if (depth >= MAX_PAREN_DEPTH) return null;
      pos += 1;
      const inner = parseExpr(depth + 1);
      if (!inner) return null;
      const closing = tokens[pos];
      if (!closing || closing.type !== "rparen") return null;
      pos += 1;
      return inner;
    }

    return null;
  }

  function parseFactor(depth: number): Map<string, number> | null {
    const base = parsePrimary(depth);
    if (!base) return null;

    const next = tokens[pos];
    if (next && next.type === "exp") {
      pos += 1;
      const scaled = new Map<string, number>();
      if (!mergeExponents(scaled, base, next.value)) return null;
      return scaled;
    }

    return base;
  }

  function parseExpr(depth: number): Map<string, number> | null {
    const result = new Map<string, number>();

    const first = tokens[pos];
    if (!first) return null;

    if (first.type === "slash") {
      pos += 1;
      const rhs = parseFactor(depth);
      if (!rhs || !mergeExponents(result, rhs, -1)) return null;
    } else {
      const lhs = parseFactor(depth);
      if (!lhs || !mergeExponents(result, lhs, 1)) return null;
    }

    while (pos < tokens.length) {
      const token = tokens[pos];
      if (token.type === "rparen") break;

      if (token.type === "star") {
        pos += 1;
        const rhs = parseFactor(depth);
        if (!rhs || !mergeExponents(result, rhs, 1)) return null;
      } else if (token.type === "slash") {
        pos += 1;
        const rhs = parseFactor(depth);
        if (!rhs || !mergeExponents(result, rhs, -1)) return null;
      } else if (token.type === "unit" || token.type === "one" || token.type === "lparen") {
        const rhs = parseFactor(depth);
        if (!rhs || !mergeExponents(result, rhs, 1)) return null;
      } else {
        return null;
      }
    }

    return result;
  }

  const parsed = parseExpr(0);
  if (!parsed || pos !== tokens.length) return null;
  return parsed;
}

function serializeExponentMap(exponents: Map<string, number>): string {
  const numerator: [string, number][] = [];
  const denominator: [string, number][] = [];

  for (const [unit, exp] of exponents) {
    if (exp > 0) {
      numerator.push([unit, exp]);
    } else if (exp < 0) {
      denominator.push([unit, -exp]);
    }
  }

  const byKey = (a: [string, number], b: [string, number]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  numerator.sort(byKey);
  denominator.sort(byKey);

  const formatEntry = ([unit, exp]: [string, number]) => (exp === 1 ? unit : `${unit}^${exp}`);
  const numStr = numerator.length > 0 ? numerator.map(formatEntry).join("*") : "1";

  if (denominator.length === 0) return numStr;
  return `${numStr}/${denominator.map(formatEntry).join("/")}`;
}

function normalizeFallbackUnit(unit: string): string {
  if (unit === "x" || unit === "×" || unit === "-fold" || unit === "- fold") {
    return "fold";
  }
  if (/^:\s*1$/.test(unit)) {
    return "ratio";
  }

  let result = unit
    .replace(/\*\*/g, "^")
    .replace(/\s*\^\s*/g, "^")
    .replace(/(?<![a-z0-9µμ])per(?![a-z0-9µμ])/g, "/")
    .replace(/\s*\/\s*/g, "/")
    .replace(/\s*[·⋅•×*]\s*/g, "*");

  if (result.includes(" ")) {
    const parts = result.split(" ");
    const allAlgebraic = parts.every((part) =>
      part.split(/[/*]/).filter(Boolean).every((segment) => {
        const base = segment.replace(/\^[+-]?\d+$/, "");
        return algebraicUnitTokens.has(base);
      }),
    );
    if (allAlgebraic) {
      result = parts.join("*");
    }
  }

  result = result.replace(/(?<![a-z0-9µμ])([a-zµμ]+)(?![a-z0-9µμ])/g, (token) => unitAliasMap[token] ?? token);

  if (result.startsWith("/")) {
    result = "1" + result;
  }

  result = result.replace(/^([a-zµμ]+)\^(?:-1|\(\s*-1\s*\))(?=$|\s)/, "1/$1");
  result = result.replace(/\*([a-zµμ]+)\^(?:-1|\(\s*-1\s*\))(?=$|\s|\*|\/)/g, "/$1");

  result = result.replace(/(?<![a-z0-9µμ])q\s*(\d+)\s*(?:h|hr|hrs|hour|hours)(?![a-z0-9µμ])/g, "q$1h");

  if (result === "mg mme/d") {
    return "mme/d";
  }

  return result;
}

function factorMicroMilliPairs(exponents: Map<string, number>): boolean {
  const mcgExp = exponents.get("mcg") ?? 0;
  const mlExp = exponents.get("ml") ?? 0;
  if ((mcgExp > 0 && mlExp < 0) || (mcgExp < 0 && mlExp > 0)) {
    const k = Math.min(Math.abs(mcgExp), Math.abs(mlExp)) * (mcgExp > 0 ? 1 : -1);
    return mergeExponents(
      exponents,
      new Map([
        ["mcg", -k],
        ["ml", k],
        ["mg", k],
        ["l", -k],
      ]),
      1,
    );
  }
  return true;
}

export function canonicalizeUnit(raw: string): string {
  const fallback = replaceSuperscripts(raw)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[−–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "")
    .trim();

  if (!fallback) return "";

  const tokens = tokenizeAlgebraicUnit(fallback);
  if (!tokens) return normalizeFallbackUnit(fallback);

  const exponents = parseAlgebraicUnit(tokens);
  if (!exponents) return normalizeFallbackUnit(fallback);
  if (!factorMicroMilliPairs(exponents)) return normalizeFallbackUnit(fallback);

  return serializeExponentMap(exponents);
}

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

function stripValidCommas(text: string): string {
  return commaNumberPattern.test(text) ? text.replaceAll(",", "") : text;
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
  return stripValidCommas(text);
}

function roundEqual(a: string, b: string, decimals: number) {
  return decimalRoundEqual(a, b, decimals);
}

const isAsciiDigit = (ch: string) => ch >= "0" && ch <= "9";

function isFollowedByNumber(text: string, index: number) {
  return index < text.length && (isAsciiDigit(text[index]) || (text[index] === "." && index + 1 < text.length && isAsciiDigit(text[index + 1])));
}

function shouldKeepHyphenRun(text: string, start: number, end: number) {
  // Preserve signs before percentages even when attached to a word (e.g. "change-5%", "change-1e-5%").
  let after = end;
  while (after < text.length && /\s/.test(text[after])) after += 1;
  if (isFollowedByNumber(text, after)) {
    const hasLeadingDot = text[after] === ".";
    let pctCursor = after + (hasLeadingDot ? 1 : 0);
    while (pctCursor < text.length && isAsciiDigit(text[pctCursor])) pctCursor += 1;
    if (!hasLeadingDot && pctCursor < text.length && text[pctCursor] === "." && pctCursor + 1 < text.length && isAsciiDigit(text[pctCursor + 1])) {
      pctCursor += 1;
      while (pctCursor < text.length && isAsciiDigit(text[pctCursor])) pctCursor += 1;
    }
    if (text[pctCursor] === "e") {
      let expCursor = pctCursor + 1;
      if (expCursor < text.length && (text[expCursor] === "+" || text[expCursor] === "-")) expCursor += 1;
      while (expCursor < text.length && /\s/.test(text[expCursor])) expCursor += 1;
      if (expCursor < text.length && isAsciiDigit(text[expCursor])) {
        while (expCursor < text.length && isAsciiDigit(text[expCursor])) expCursor += 1;
        pctCursor = expCursor;
      }
    }
    while (pctCursor < text.length && /\s/.test(text[pctCursor])) pctCursor += 1;
    if (text[pctCursor] === "%") return true;
  }

  // Preserve numeric ranges/subtraction (e.g. "5-10 mg", "pH 7.35-7.45", "10-3").
  let before = start - 1;
  while (before >= 0 && /\s/.test(text[before])) before -= 1;
  const afterDigit = before >= 0 && (isAsciiDigit(text[before]) || (text[before] === "." && before > 0 && isAsciiDigit(text[before - 1])));
  if (afterDigit && isFollowedByNumber(text, after)) return true;

  // Preserve unary minus chains (e.g. "- 5", "-- .5", "x = - 5", "x--5", "x- -5", "10^-3", "L^-1")
  // and negative exponents in scientific notation (e.g. "1e-5", "1e- 5", "10e-5", "1.5e-3", "2.5E-04").
  // Hyphen in "change-5e-2" separates word from "5e-2" intentionally ("change-5e-2" == "change 5e-2" != "change-5e2").
  if (!isFollowedByNumber(text, after)) return false;
  if (end - start > 1 || start === 0 || !/[\p{L}\p{N}]/u.test(text[start - 1])) return true;
  if (start < 2 || text[start - 1] !== "e") return false;
  let sciCursor = start - 2;
  let hasDigits = false;
  while (sciCursor >= 0 && isAsciiDigit(text[sciCursor])) {
    hasDigits = true;
    sciCursor -= 1;
  }
  if (sciCursor >= 0 && text[sciCursor] === ".") {
    sciCursor -= 1;
    while (sciCursor >= 0 && isAsciiDigit(text[sciCursor])) {
      hasDigits = true;
      sciCursor -= 1;
    }
  }
  return hasDigits && (sciCursor < 0 || !/\p{L}/u.test(text[sciCursor]));
}

const greekLetterMap: Record<string, string> = {
  "α": "alpha",
  "β": "beta",
  "γ": "gamma",
  "δ": "delta",
  "κ": "kappa",
  "μ": "mu",
};

function comparableText(value: string) {
  // Insert "^" before superscript-minus exponents (e.g. "L⁻¹", "L⁻1", "10⁻³", "x-²", "1e-⁵")
  // before NFKC folds superscripts to plain digits/hyphens, avoiding full replaceSuperscripts()
  // which would inject "^" between "-" and digits in "1e-⁵", "5-¹⁰ mg", "-⁵", etc.
  // Plain ASCII labels ("H-1", "D-2", "IL-6", "L-1"), ion charges ("Na⁺-K⁺"), and trailing
  // word hyphens ("first-pass-") stay untouched. Trade-off: trailing anion signs ("Cl⁻",
  // "SO₄²⁻") fold to "-" under NFKC and are stripped like trailing word hyphens (so "Cl⁻"
  // still matches "Cl-", though both collide with "Cl").
  let text = normalized(
    value.replace(/(?<=[\p{L}\p{N}])(?:⁻(?=[⁰¹²³⁴⁵⁶⁷⁸⁹\d]|\s+[⁰¹²³⁴⁵⁶⁷⁸⁹])|[-−](?=\s*[⁰¹²³⁴⁵⁶⁷⁸⁹]))/gu, "^-"),
  )
    .replace(/[αβγδκμ]/g, (letter) => greekLetterMap[letter]!)
    .replace(/(?<=[\p{L}\p{N}]|[\p{L}\p{N}]\+)\s+\+\s+(?=\p{L})/gu, " ");
  let end = text.length;
  while (end > 0 && ".!?".includes(text[end - 1])) end -= 1;
  text = text.slice(0, end);
  return text
    .replace(/-(?:\s*-)*/g, (match, offset: number) => (shouldKeepHyphenRun(text, offset, offset + match.length) ? match : ""))
    .replace(/(?<!\.)\.(?![\d.])/gu, "")
    .replace(/[^\p{L}\p{N}.+%\-]/gu, "");
}

function stripTrailingPunctuation(value: string): string {
  let end = value.length;
  while (end > 0 && ".!?".includes(value[end - 1])) end -= 1;
  return value.slice(0, end).trimEnd();
}

function numericEqual(submitted: string, target: string, decimals: number, exactPrecision?: boolean): boolean {
  if (exactPrecision) {
    return decimalExactEqual(submitted, target);
  }
  return roundEqual(submitted, target, decimals);
}

export function fieldCorrect(field: WrittenField, response: string): boolean {
  if (!response.trim()) return false;
  const accepted = [field.expected, ...(field.accepted ?? [])];
  if (field.decimals !== undefined && field.accepted?.length) {
    const decimals = field.decimals;
    const expectedNumeric = normalizeNumeric(field.expected, field.unit);
    const normalizedResponse = normalized(replaceSuperscripts(response));
    const responseMatch = normalizedResponse.match(leadingNumberPattern);
    const collapseAlias = (value: string) =>
      stripTrailingPunctuation(normalized(value).replace(/\s+/g, " ")).replace(/(?<=\d) (?=[\p{L}%])/u, "");
    const collapsedResponse = collapseAlias(response);

    const matchedAlias = field.accepted.some((alias) => {
      const normalizedAlias = normalized(replaceSuperscripts(alias));
      const aliasMatch = normalizedAlias.match(leadingNumberPattern);
      if (aliasMatch) {
        const [, aliasNum, aliasUnit = ""] = aliasMatch;
        if (!aliasUnit) return false;
        if (!responseMatch) return false;
        const [, responseNum, responseUnit = ""] = responseMatch;
        if (!responseUnit) return false;
        const expectedAliasUnit = canonicalizeUnit(aliasUnit);
        if (!expectedAliasUnit || canonicalizeUnit(responseUnit) !== expectedAliasUnit) return false;
        const normalizedAliasNum = stripValidCommas(aliasNum);
        const normalizedResponseNum = stripValidCommas(responseNum);
        const sameScale = decimalExactEqual(normalizedAliasNum, expectedNumeric);
        return numericEqual(
          normalizedResponseNum,
          normalizedAliasNum,
          decimals,
          field.exactPrecision || !sameScale,
        );
      }

      const collapsedAlias = collapseAlias(alias);
      if (collapsedAlias && collapsedAlias === collapsedResponse) return true;
      if (!responseMatch) {
        const canonicalAlias = canonicalizeUnit(stripTrailingPunctuation(alias));
        if (canonicalAlias && canonicalAlias === canonicalizeUnit(stripTrailingPunctuation(response))) return true;
      }
      return false;
    });
    if (matchedAlias) return true;
  }
  return accepted.some((expected) => {
    if (field.decimals === undefined) return comparableText(response) === comparableText(expected);
    const submitted = normalizeNumeric(response, field.unit);
    const target = normalizeNumeric(expected, field.unit);
    return numericEqual(submitted, target, field.decimals, field.exactPrecision);
  });
}

export function gradeAnswer(question: Question, answer: Answer | undefined) {
  return question.fields?.length
    ? typeof answer === "object" && question.fields.every((field) => fieldCorrect(field, answer[field.id] ?? ""))
    : answer !== undefined && answer === question.answer;
}
