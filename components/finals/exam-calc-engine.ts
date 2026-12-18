"use client";

import Decimal from "decimal.js";

export type CalcEvalResult =
  | { ok: true; value: Decimal; formatted: string }
  | { ok: false; error: string };

type Token =
  | { type: "number"; value: string }
  | { type: "op"; value: "+" | "-" | "*" | "/" | "^" }
  | { type: "fn"; value: "ln" | "log10" | "exp" | "sqrt" | "neg" }
  | { type: "lparen" }
  | { type: "rparen" };

const CALC_PRECISION = 24;
const DecimalCalc = Decimal.clone({ precision: CALC_PRECISION, rounding: Decimal.ROUND_HALF_UP });

const PI_STR = DecimalCalc.acos(-1).toString();
const E_STR = new DecimalCalc(1).exp().toString();

export function formatDecimal(value: Decimal): string {
  if (!value.isFinite()) return "Error";
  if (value.isZero()) return "0";
  const abs = value.abs();
  if (abs.gte("1e12") || abs.lt("1e-7")) {
    return value.toSignificantDigits(10).toExponential().replace(/(\.\d*?[1-9])0+(e)/i, "$1$2").replace(/\.0+(e)/i, "$1");
  }
  const rounded = value.toSignificantDigits(12);
  const str = rounded.toFixed();
  if (str.includes(".")) {
    return str.replace(/\.?0+$/, "");
  }
  return str;
}

function tokenize(raw: string): Token[] {
  const input = raw
    .replaceAll("×", "*")
    .replaceAll("÷", "/")
    .replaceAll("−", "-")
    .replaceAll("π", PI_STR)
    .replace(/\s+/g, "");

  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    // Number literal (including scientific notation like 1.5e-3)
    if (/[0-9.]/.test(ch)) {
      const start = i;
      let sawDot = ch === ".";
      i++;
      while (i < input.length && (/[0-9]/.test(input[i]) || (!sawDot && input[i] === "."))) {
        if (input[i] === ".") sawDot = true;
        i++;
      }
      if (i < input.length && (input[i] === "e" || input[i] === "E")) {
        const expStart = i;
        i++;
        if (i < input.length && (input[i] === "+" || input[i] === "-")) i++;
        if (i < input.length && /[0-9]/.test(input[i])) {
          while (i < input.length && /[0-9]/.test(input[i])) i++;
        } else {
          i = expStart;
        }
      }
      const num = input.slice(start, i);
      if (num === ".") throw new Error("Invalid number");
      tokens.push({ type: "number", value: num });
      continue;
    }

    // Named functions & constants
    if (/[a-zA-Z]/.test(ch)) {
      const start = i;
      while (i < input.length && /[a-zA-Z0-9]/.test(input[i])) i++;
      const ident = input.slice(start, i).toLowerCase();
      if (ident === "ln" || ident === "log10" || ident === "exp" || ident === "sqrt") {
        tokens.push({ type: "fn", value: ident });
        continue;
      }
      if (ident === "log") {
        tokens.push({ type: "fn", value: "log10" });
        continue;
      }
      if (ident === "pi") {
        tokens.push({ type: "number", value: PI_STR });
        continue;
      }
      if (ident === "e") {
        tokens.push({ type: "number", value: E_STR });
        continue;
      }
      throw new Error(`Unknown function: ${ident}`);
    }

    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i++;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
      const prev = tokens.at(-1);
      const isUnary = !prev || prev.type === "op" || prev.type === "lparen" || prev.type === "fn";
      if (ch === "-" && isUnary) {
        tokens.push({ type: "fn", value: "neg" });
      } else if (ch === "+" && isUnary) {
        // Unary plus is a no-op
      } else {
        tokens.push({ type: "op", value: ch });
      }
      i++;
      continue;
    }
    throw new Error(`Unexpected character: ${ch}`);
  }

  // Insert implicit multiplication between number/rparen and lparen/fn/number
  const expanded: Token[] = [];
  for (const token of tokens) {
    const prev = expanded.at(-1);
    if (
      prev &&
      (prev.type === "number" || prev.type === "rparen") &&
      (token.type === "lparen" || token.type === "fn" || token.type === "number")
    ) {
      expanded.push({ type: "op", value: "*" });
    }
    expanded.push(token);
  }
  return expanded;
}

export function evaluateExpression(expression: string): CalcEvalResult {
  const trimmed = expression.trim();
  if (!trimmed) return { ok: true, value: new DecimalCalc(0), formatted: "0" };

  try {
    // Auto-close unmatched left parentheses for forgiving evaluation
    let balanced = trimmed;
    let openParens = 0;
    for (const ch of balanced) {
      if (ch === "(") openParens++;
      else if (ch === ")") openParens = Math.max(0, openParens - 1);
    }
    if (openParens > 0) balanced += ")".repeat(openParens);

    const tokens = tokenize(balanced);
    if (!tokens.length) return { ok: true, value: new DecimalCalc(0), formatted: "0" };

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    function parseAddSub(): Decimal {
      let left = parseMulDiv();
      while (peek()?.type === "op" && (peek() as { value: string }).value.match(/^[+-]$/)) {
        const op = (consume() as { type: "op"; value: "+" | "-" }).value;
        const right = parseMulDiv();
        left = op === "+" ? left.plus(right) : left.minus(right);
      }
      return left;
    }

    function parseMulDiv(): Decimal {
      let left = parsePower();
      while (peek()?.type === "op" && (peek() as { value: string }).value.match(/^[*/]$/)) {
        const op = (consume() as { type: "op"; value: "*" | "/" }).value;
        const right = parsePower();
        if (op === "/") {
          if (right.isZero()) throw new Error("Cannot divide by zero");
          left = left.div(right);
        } else {
          left = left.times(right);
        }
      }
      return left;
    }

    function parsePower(): Decimal {
      const base = parseUnary();
      if (peek()?.type === "op" && (peek() as { value: string }).value === "^") {
        consume();
        const exponent = parsePower();
        return base.pow(exponent);
      }
      return base;
    }

    function parseUnary(): Decimal {
      const token = peek();
      if (token?.type === "fn") {
        consume();
        const arg = parseUnary();
        switch (token.value) {
          case "neg":
            return arg.neg();
          case "ln":
            if (arg.lte(0)) throw new Error("ln requires positive input");
            return arg.ln();
          case "log10":
            if (arg.lte(0)) throw new Error("log10 requires positive input");
            return arg.log(10);
          case "exp":
            return arg.exp();
          case "sqrt":
            if (arg.lt(0)) throw new Error("sqrt requires non-negative input");
            return arg.sqrt();
        }
      }
      return parsePrimary();
    }

    function parsePrimary(): Decimal {
      const token = consume();
      if (!token) throw new Error("Incomplete expression");
      if (token.type === "number") {
        return new DecimalCalc(token.value);
      }
      if (token.type === "lparen") {
        const val = parseAddSub();
        const next = consume();
        if (next?.type !== "rparen") throw new Error("Mismatched parentheses");
        return val;
      }
      throw new Error("Invalid syntax");
    }

    const result = parseAddSub();
    if (pos < tokens.length) throw new Error("Invalid syntax");
    if (!result.isFinite()) throw new Error("Math overflow");
    return { ok: true, value: result, formatted: formatDecimal(result) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Error" };
  }
}

export function applyUnaryOp(
  currentValue: string,
  op: "ln" | "log10" | "exp" | "sqrt" | "sq" | "inv" | "neg" | "pct",
): CalcEvalResult {
  const parsed = evaluateExpression(currentValue);
  if (!parsed.ok) return parsed;
  const v = new DecimalCalc(parsed.value);
  try {
    let next: Decimal;
    switch (op) {
      case "ln":
        if (v.lte(0)) return { ok: false, error: "ln requires positive input" };
        next = v.ln();
        break;
      case "log10":
        if (v.lte(0)) return { ok: false, error: "log10 requires positive input" };
        next = v.log(10);
        break;
      case "exp":
        next = v.exp();
        break;
      case "sqrt":
        if (v.lt(0)) return { ok: false, error: "sqrt requires non-negative input" };
        next = v.sqrt();
        break;
      case "sq":
        next = v.times(v);
        break;
      case "inv":
        if (v.isZero()) return { ok: false, error: "Cannot divide by zero" };
        next = new DecimalCalc(1).div(v);
        break;
      case "neg":
        next = v.neg();
        break;
      case "pct":
        next = v.div(100);
        break;
    }
    if (!next.isFinite()) return { ok: false, error: "Math overflow" };
    return { ok: true, value: next, formatted: formatDecimal(next) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Error" };
  }
}

export function addDecimal(a: string, b: string): CalcEvalResult {
  const left = evaluateExpression(a);
  const right = evaluateExpression(b);
  if (!left.ok) return left;
  if (!right.ok) return right;
  const sum = new DecimalCalc(left.value).plus(right.value);
  return { ok: true, value: sum, formatted: formatDecimal(sum) };
}

export function subtractDecimal(a: string, b: string): CalcEvalResult {
  const left = evaluateExpression(a);
  const right = evaluateExpression(b);
  if (!left.ok) return left;
  if (!right.ok) return right;
  const diff = new DecimalCalc(left.value).minus(right.value);
  return { ok: true, value: diff, formatted: formatDecimal(diff) };
}
