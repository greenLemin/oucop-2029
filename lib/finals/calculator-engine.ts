import Decimal from "decimal.js";

const CalcDecimal = Decimal.clone({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
  toExpNeg: -9,
  toExpPos: 15,
});

const PI = CalcDecimal.acos(-1);
const E = new CalcDecimal(1).exp();

export type CalculatorEvalResult =
  | { ok: true; value: string; decimal: Decimal }
  | { ok: false; error: string };

type Token =
  | { type: "number"; value: string }
  | { type: "ident"; value: string }
  | { type: "op"; value: "+" | "-" | "*" | "/" | "^" | "%" }
  | { type: "lparen" }
  | { type: "rparen" };

const FUNCTIONS = new Set(["ln", "log", "sqrt", "exp", "pow10", "inv"]);
const CONSTANTS = new Set(["pi", "π", "e"]);

class CalculatorSyntaxError extends Error {}
class CalculatorDomainError extends Error {}

function tokenize(raw: string): Token[] {
  const input = raw
    .replace(/×/g, "*")
    .replace(/÷/g, "/")
    .replace(/[−–—]/g, "-")
    .replace(/√/g, "sqrt ")
    .trim();

  if (!input) {
    throw new CalculatorSyntaxError("Enter an expression");
  }

  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Number literal (supports decimals and scientific notation like 1.5e-3)
    if (/[0-9.]/.test(ch)) {
      const start = i;
      let sawDot = false;
      while (i < input.length && (/[0-9]/.test(input[i]) || (input[i] === "." && !sawDot))) {
        if (input[i] === ".") sawDot = true;
        i += 1;
      }
      if (i === start || input.slice(start, i) === ".") {
        throw new CalculatorSyntaxError("Invalid number");
      }
      // Scientific notation exponent e.g. 1.5e-3 or 2E+5 (only when followed by digits or +/- digits)
      if (i < input.length && (input[i] === "e" || input[i] === "E")) {
        const expStart = i;
        let j = i + 1;
        if (j < input.length && (input[j] === "+" || input[j] === "-")) {
          j += 1;
        }
        const digitStart = j;
        while (j < input.length && /[0-9]/.test(input[j])) {
          j += 1;
        }
        if (j > digitStart) {
          i = j;
        } else {
          i = expStart;
        }
      }
      tokens.push({ type: "number", value: input.slice(start, i) });
      continue;
    }

    if (ch === "π") {
      tokens.push({ type: "ident", value: "pi" });
      i += 1;
      continue;
    }

    // Identifiers (functions or constants)
    if (/[a-zA-Z]/.test(ch)) {
      const start = i;
      while (i < input.length && /[a-zA-Z0-9]/.test(input[i])) {
        i += 1;
      }
      const ident = input.slice(start, i).toLowerCase();
      if (!FUNCTIONS.has(ident) && !CONSTANTS.has(ident)) {
        throw new CalculatorSyntaxError(`Unknown function "${ident}"`);
      }
      tokens.push({ type: "ident", value: ident });
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^" || ch === "%") {
      tokens.push({ type: "op", value: ch });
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

    throw new CalculatorSyntaxError(`Unexpected character "${ch}"`);
  }

  return insertImplicitMultiplication(tokens);
}

function endsValue(token: Token): boolean {
  return (
    token.type === "number" ||
    token.type === "rparen" ||
    (token.type === "op" && token.value === "%") ||
    (token.type === "ident" && CONSTANTS.has(token.value))
  );
}

function startsValue(token: Token): boolean {
  return (
    token.type === "number" ||
    token.type === "lparen" ||
    token.type === "ident"
  );
}

function insertImplicitMultiplication(tokens: Token[]): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const current = tokens[i];
    if (out.length > 0 && endsValue(out[out.length - 1]) && startsValue(current)) {
      out.push({ type: "op", value: "*" });
    }
    out.push(current);
  }
  return out;
}

class Parser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    const tok = this.tokens[this.pos];
    this.pos += 1;
    return tok;
  }

  parse(): Decimal {
    const value = this.parseAddSub();
    if (this.pos < this.tokens.length) {
      throw new CalculatorSyntaxError("Unexpected token in expression");
    }
    if (!value.isFinite()) {
      throw new CalculatorDomainError("Result is out of range");
    }
    return value;
  }

  private parseAddSub(): Decimal {
    let left = this.parseMulDiv();
    while (true) {
      const tok = this.peek();
      if (tok?.type === "op" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const right = this.parseMulDiv();
        left = tok.value === "+" ? left.plus(right) : left.minus(right);
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): Decimal {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      if (tok?.type === "op" && (tok.value === "*" || tok.value === "/")) {
        this.consume();
        const right = this.parseUnary();
        if (tok.value === "/") {
          if (right.isZero()) {
            throw new CalculatorDomainError("Cannot divide by zero");
          }
          left = left.div(right);
        } else {
          left = left.times(right);
        }
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): Decimal {
    const tok = this.peek();
    if (tok?.type === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      const operand = this.parseUnary();
      return tok.value === "-" ? operand.neg() : operand;
    }
    return this.parsePower();
  }

  private parsePower(): Decimal {
    let base = this.parsePostfix();
    const tok = this.peek();
    if (tok?.type === "op" && tok.value === "^") {
      this.consume();
      // Right-associative; allow unary sign in exponent (e.g. 2^-3, e^-0.5)
      const exponent = this.parseUnary();
      if (base.isNeg() && !exponent.isInteger()) {
        throw new CalculatorDomainError("Negative base requires an integer exponent");
      }
      if (base.isZero() && exponent.isNeg()) {
        throw new CalculatorDomainError("Cannot divide by zero");
      }
      const powered = base.pow(exponent);
      if (!powered.isFinite()) {
        throw new CalculatorDomainError("Result is out of range");
      }
      base = powered;
    }
    return base;
  }

  private parsePostfix(): Decimal {
    let value = this.parsePrimary();
    while (true) {
      const tok = this.peek();
      if (tok?.type === "op" && tok.value === "%") {
        this.consume();
        value = value.div(100);
      } else {
        break;
      }
    }
    return value;
  }

  private parsePrimary(): Decimal {
    const tok = this.peek();
    if (!tok) {
      throw new CalculatorSyntaxError("Incomplete expression");
    }

    if (tok.type === "number") {
      this.consume();
      try {
        return new CalcDecimal(tok.value);
      } catch {
        throw new CalculatorSyntaxError("Invalid number");
      }
    }

    if (tok.type === "ident") {
      this.consume();
      if (tok.value === "pi") return PI;
      if (tok.value === "e") return E;
      if (FUNCTIONS.has(tok.value)) {
        let arg: Decimal;
        if (this.peek()?.type === "lparen") {
          this.consume();
          arg = this.parseAddSub();
          if (this.peek()?.type !== "rparen") {
            throw new CalculatorSyntaxError("Missing closing parenthesis");
          }
          this.consume();
        } else {
          arg = this.parseUnary();
        }
        return this.applyFunction(tok.value, arg);
      }
    }

    if (tok.type === "lparen") {
      this.consume();
      const inner = this.parseAddSub();
      if (this.peek()?.type !== "rparen") {
        throw new CalculatorSyntaxError("Missing closing parenthesis");
      }
      this.consume();
      return inner;
    }

    throw new CalculatorSyntaxError("Invalid expression");
  }

  private applyFunction(name: string, arg: Decimal): Decimal {
    switch (name) {
      case "ln":
        if (arg.lte(0)) {
          throw new CalculatorDomainError("Natural log requires a positive number");
        }
        return arg.ln();
      case "log":
        if (arg.lte(0)) {
          throw new CalculatorDomainError("Logarithm requires a positive number");
        }
        return arg.log(10);
      case "sqrt":
        if (arg.lt(0)) {
          throw new CalculatorDomainError("Square root requires a non-negative number");
        }
        return arg.sqrt();
      case "exp": {
        const result = arg.exp();
        if (!result.isFinite()) {
          throw new CalculatorDomainError("Result is out of range");
        }
        return result;
      }
      case "pow10": {
        const result = new CalcDecimal(10).pow(arg);
        if (!result.isFinite()) {
          throw new CalculatorDomainError("Result is out of range");
        }
        return result;
      }
      case "inv":
        if (arg.isZero()) {
          throw new CalculatorDomainError("Cannot divide by zero");
        }
        return new CalcDecimal(1).div(arg);
      default:
        throw new CalculatorSyntaxError(`Unknown function "${name}"`);
    }
  }
}

export function formatCalculatorDecimal(value: Decimal): string {
  if (!value.isFinite()) return "Error";
  if (value.isZero()) return "0";
  const rounded = value.toSignificantDigits(12, Decimal.ROUND_HALF_UP);
  const abs = rounded.abs();
  if (abs.gte(1e12) || abs.lt(1e-6)) {
    return rounded.toExponential(8).replace(/\.?0+e/, "e");
  }
  return rounded.toFixed().replace(/(\.\d*?[1-9])0+$/, "$1").replace(/\.0+$/, "");
}

export function evaluateCalculatorExpression(expression: string): CalculatorEvalResult {
  try {
    const tokens = tokenize(expression);
    const decimal = new Parser(tokens).parse();
    return {
      ok: true,
      decimal,
      value: formatCalculatorDecimal(decimal),
    };
  } catch (err) {
    if (err instanceof CalculatorDomainError || err instanceof CalculatorSyntaxError) {
      return { ok: false, error: err.message };
    }
    return { ok: false, error: "Invalid expression" };
  }
}

const NUMERIC_LITERAL_PATTERN = "[0-9]+(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?";
const WRAPPED_NEG_NUMBER_REGEX = new RegExp(`^(.*)\\(-(${NUMERIC_LITERAL_PATTERN})\\)$`);
const STANDALONE_SIGNED_NUMBER_REGEX = new RegExp(`^-${NUMERIC_LITERAL_PATTERN}$`);
const STANDALONE_UNSIGNED_NUMBER_REGEX = new RegExp(`^${NUMERIC_LITERAL_PATTERN}$`);
const TRAILING_NUMBER_REGEX = new RegExp(`^(.*?[+\\-*/^(×÷−]\\s*)(${NUMERIC_LITERAL_PATTERN})$`);
const CLEAR_LAST_ENTRY_REGEX = new RegExp(
  `(?:(?:ln|log|sqrt|exp|pow10|inv|10\\^|1\\/)\\(|${NUMERIC_LITERAL_PATTERN}|\\(-${NUMERIC_LITERAL_PATTERN}\\)|π|pi|[+\\-*/^%()×÷−])\\s*$`,
);

/**
 * Toggles the sign of the trailing number in an expression (or wraps a trailing
 * parenthesized group), supporting the +/- key in expression entry mode.
 */
export function toggleExpressionSign(expression: string): string {
  const trimmed = expression.trimEnd();
  if (!trimmed) return "-";
  if (trimmed === "-") return "";

  // Trailing negative number wrapped in parens e.g. "5 + (-3.2)" -> "5 + 3.2"
  const wrappedNeg = WRAPPED_NEG_NUMBER_REGEX.exec(trimmed);
  if (wrappedNeg) {
    return `${wrappedNeg[1]}${wrappedNeg[2]}`;
  }

  // Entire expression is a single signed number
  if (STANDALONE_SIGNED_NUMBER_REGEX.test(trimmed)) {
    return trimmed.slice(1);
  }
  if (STANDALONE_UNSIGNED_NUMBER_REGEX.test(trimmed)) {
    return `-${trimmed}`;
  }

  // Trailing number after an operator or open paren
  const trailingNum = TRAILING_NUMBER_REGEX.exec(trimmed);
  if (trailingNum) {
    return `${trailingNum[1]}(-${trailingNum[2]})`;
  }

  return `-(${trimmed})`;
}

const TRAILING_FUNCTION_TOKEN_RE = /(?:ln|log|sqrt|exp|pow10|inv|10\^|1\/)\($/;

function expressionEndsWithValue(expression: string): boolean {
  const trimmed = expression.trimEnd();
  if (!trimmed) return false;
  return /(?:[0-9.)%π]|(?:^|[^a-zA-Z])(?:pi|e))$/i.test(trimmed);
}

/**
 * Appends a function token (such as "10^(", "1/(", or "ln(") onto an active
 * expression, inserting an explicit multiplication operator before digit-led
 * tokens when the expression ends with a value.
 */
export function appendFunctionToken(expression: string, token: string): string {
  const trimmed = expression.trimEnd();
  if (!trimmed || trimmed === "0") {
    return token;
  }
  if (/^[0-9.]/.test(token) && expressionEndsWithValue(trimmed)) {
    return `${trimmed} × ${token}`;
  }
  return `${expression}${token}`;
}

/**
 * Appends a recalled memory value onto an active expression, inserting
 * multiplication after trailing values and wrapping negative values in
 * parentheses when appending onto a non-empty expression.
 */
export function appendMemoryRecall(expression: string, memoryText: string): string {
  const trimmed = expression.trimEnd();
  if (!trimmed || trimmed === "0") {
    return memoryText;
  }
  const formattedMemory = memoryText.startsWith("-") ? `(${memoryText})` : memoryText;
  if (expressionEndsWithValue(trimmed)) {
    return `${trimmed} × ${formattedMemory}`;
  }
  const prefix = /\s$/.test(expression) ? `${trimmed} ` : trimmed;
  return `${prefix}${formattedMemory}`;
}

/**
 * Removes one trailing character or complete function token (Backspace)
 * and trims any resulting trailing whitespace.
 */
export function backspaceExpression(expression: string): string {
  const trimmed = expression.trimEnd();
  if (!trimmed) return "";

  const fnMatch = TRAILING_FUNCTION_TOKEN_RE.exec(trimmed);
  if (fnMatch) {
    return trimmed.slice(0, trimmed.length - fnMatch[0].length).trimEnd();
  }
  return trimmed.slice(0, -1).trimEnd();
}

/**
 * Clears the most recent entry token (CE) while preserving the rest of the expression.
 */
export function clearLastEntry(expression: string): string {
  const trimmed = expression.trimEnd();
  if (!trimmed) return "";

  const stripped = trimmed.replace(CLEAR_LAST_ENTRY_REGEX, "");
  return stripped.trimEnd();
}

export type CalculatorPosition = { left: number; top: number };

export type CalculatorDockCorner = "bottom-right" | "bottom-left" | "top-right" | "top-left";

export const CALCULATOR_DOCK_CORNERS: readonly CalculatorDockCorner[] = [
  "bottom-right",
  "bottom-left",
  "top-right",
  "top-left",
];

export function getNextCalculatorDockCorner(current: CalculatorDockCorner): CalculatorDockCorner {
  const index = CALCULATOR_DOCK_CORNERS.indexOf(current);
  return CALCULATOR_DOCK_CORNERS[(index + 1) % CALCULATOR_DOCK_CORNERS.length];
}

export function clampCalculatorPosition(params: {
  left: number;
  top: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
}): CalculatorPosition {
  const margin = params.margin ?? 8;
  const maxLeft = Math.max(margin, params.viewportWidth - params.width - margin);
  const maxTop = Math.max(margin, params.viewportHeight - params.height - margin);
  return {
    left: Math.round(Math.min(Math.max(params.left, margin), maxLeft)),
    top: Math.round(Math.min(Math.max(params.top, margin), maxTop)),
  };
}

export function getCalculatorDockPosition(params: {
  corner: CalculatorDockCorner;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  topMargin?: number;
}): CalculatorPosition {
  const margin = params.margin ?? 16;
  const topMargin = params.topMargin ?? margin;
  const isLeft = params.corner === "bottom-left" || params.corner === "top-left";
  const isTop = params.corner === "top-left" || params.corner === "top-right";
  const targetLeft = isLeft ? margin : params.viewportWidth - params.width - margin;
  const targetTop = isTop ? topMargin : params.viewportHeight - params.height - margin;
  return clampCalculatorPosition({
    left: targetLeft,
    top: targetTop,
    width: params.width,
    height: params.height,
    viewportWidth: params.viewportWidth,
    viewportHeight: params.viewportHeight,
    margin: Math.min(margin, 8),
  });
}
