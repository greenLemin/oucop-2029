export interface CanonicalDecimal {
  coeff: bigint;
  exp: number;
}

const ZERO = BigInt(0);
const FIVE = BigInt(5);
const TEN = BigInt(10);
const MAX_DECIMAL_EXPONENT = 1000;
const MAX_SCALE_SHIFT = 4096;

// Matches finite base-10 decimal strings with optional sign, decimal point, and scientific exponent.
const DECIMAL_PATTERN = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/;

export function parseDecimal(raw: string): CanonicalDecimal | null {
  const match = DECIMAL_PATTERN.exec(raw);
  if (!match) return null;

  const [, sign, intPart = "", fracWithInt = "", fracOnly = "", expPart] = match;
  const fracPart = intPart ? fracWithInt : fracOnly;

  let parsedExp = 0;
  if (expPart !== undefined) {
    parsedExp = Number(expPart);
    if (!Number.isSafeInteger(parsedExp)) return null;
  }

  const combined = intPart + fracPart;
  let start = 0;
  while (start < combined.length && combined.charCodeAt(start) === 48) {
    start += 1;
  }

  if (start === combined.length) {
    if (Math.abs(parsedExp) > MAX_DECIMAL_EXPONENT) return null;
    return { coeff: ZERO, exp: 0 };
  }

  let end = combined.length;
  while (end > start && combined.charCodeAt(end - 1) === 48) {
    end -= 1;
  }

  const trailingZeros = combined.length - end;
  const exp = (parsedExp - fracPart.length + trailingZeros) || 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > MAX_DECIMAL_EXPONENT) {
    return null;
  }

  const magnitude = BigInt(combined.slice(start, end));
  const coeff = sign === "-" ? -magnitude : magnitude;
  return { coeff, exp };
}

export function decimalExactEqual(a: string, b: string): boolean {
  const left = parseDecimal(a);
  const right = parseDecimal(b);
  if (!left || !right) return false;
  return left.coeff === right.coeff && left.exp === right.exp;
}

export function decimalRoundEqual(a: string, b: string, decimals: number): boolean {
  if (!Number.isSafeInteger(decimals) || Math.abs(decimals) > MAX_DECIMAL_EXPONENT) {
    return false;
  }
  const left = parseDecimal(a);
  const right = parseDecimal(b);
  if (!left || !right) return false;

  const halfExp = -decimals - 1;
  const commonExp = Math.min(left.exp, right.exp, halfExp);
  const shiftLeft = left.exp - commonExp;
  const shiftRight = right.exp - commonExp;
  const shiftHalf = halfExp - commonExp;

  if (shiftLeft > MAX_SCALE_SHIFT || shiftRight > MAX_SCALE_SHIFT || shiftHalf > MAX_SCALE_SHIFT) {
    return false;
  }

  const scaledLeft = left.coeff === ZERO ? ZERO : left.coeff * (TEN ** BigInt(shiftLeft));
  const scaledRight = right.coeff === ZERO ? ZERO : right.coeff * (TEN ** BigInt(shiftRight));
  const scaledHalf = FIVE * (TEN ** BigInt(shiftHalf));

  const diff = scaledLeft >= scaledRight ? scaledLeft - scaledRight : scaledRight - scaledLeft;
  return diff <= scaledHalf;
}

export function scorePercent(correct: number, total: number): number {
  if (!Number.isFinite(correct) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  return Math.floor((correct * 200 + total) / (2 * total));
}
