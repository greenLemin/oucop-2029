export const WRAP_SENTINEL = "\uE000";
export const WRAP_SENTINEL_GLOBAL = /\uE000/gu;
export const lineWrapBoundaryGlobal = /(?<=\S)[-\u2010-\u2015\u2212][ \t]*\r?\n[ \t]*(?=\S)/gu;
export const compactedSoftWrapGlobal =
  /(?<=\p{L})- (?=\p{L})(?!(?:and|or|to|vs|versus|nor|but|of|in|on|at|by|for|with|from|into|per|as|up|out|off|over|under|via)(?![\p{L}\p{N}_]))/giu;
const letterPattern = /^\p{L}$/u;

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildPerBoundaryWrapRegex(target: string, flags = "u") {
  const chars = [...target];
  let pattern = "";
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const prev = i > 0 ? chars[i - 1] : "";
    const next = i + 1 < chars.length ? chars[i + 1] : "";
    if (prev && letterPattern.test(prev) && letterPattern.test(ch)) {
      pattern += `${WRAP_SENTINEL}?`;
    }
    if (ch === "-" && prev && !/\s/u.test(prev)) {
      if (next && !/\s/u.test(next)) {
        pattern += `(?:- ?|${WRAP_SENTINEL})`;
        continue;
      }
      const afterSpace = i + 2 < chars.length ? chars[i + 2] : "";
      if (next === " " && afterSpace && !/\s/u.test(afterSpace)) {
        pattern += `(?:- ?|${WRAP_SENTINEL})`;
        i += 1;
        continue;
      }
    }
    pattern += escapeRegex(ch);
  }
  return new RegExp(pattern, flags);
}

const PDF_LIGATURES: Readonly<Record<string, string>> = {
  "\uFB00": "ff",
  "\uFB01": "fi",
  "\uFB02": "fl",
  "\uFB03": "ffi",
  "\uFB04": "ffl",
  "\uFB05": "st",
  "\uFB06": "st",
};
const PDF_LIGATURE_RE = /[\uFB00-\uFB06]/gu;
const FULLWIDTH_ASCII_RE = /[\uFF01-\uFF5E]/gu;

const VULGAR_FRACTIONS: Readonly<Record<string, string>> = {
  "\u00BC": "1/4",
  "\u00BD": "1/2",
  "\u00BE": "3/4",
  "\u2150": "1/7",
  "\u2151": "1/9",
  "\u2152": "1/10",
  "\u2153": "1/3",
  "\u2154": "2/3",
  "\u2155": "1/5",
  "\u2156": "2/5",
  "\u2157": "3/5",
  "\u2158": "4/5",
  "\u2159": "1/6",
  "\u215A": "5/6",
  "\u215B": "1/8",
  "\u215C": "3/8",
  "\u215D": "5/8",
  "\u215E": "7/8",
};
const MATH_STYLED_CHAR_RE = /^[\u{1D400}-\u{1D7FF}\u210E]$/u;
const DECIMAL_DIGIT_RE = /^\p{Nd}$/u;

export function normalizeQuoteDisplay(text: string): string {
  return text
    .normalize("NFC")
    .replace(PDF_LIGATURE_RE, (ch) => PDF_LIGATURES[ch] ?? ch)
    .replace(FULLWIDTH_ASCII_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

export function normalizedQuote(text: string) {
  return normalizeQuoteDisplay(text).replace(/\s*\|\s*/gu, " ").replace(/\s+/gu, " ").trim();
}

function foldCanonicalChar(ch: string, prev: string, next: string): string {
  if (ch === "\u2018" || ch === "\u2019" || ch === "\u201A" || ch === "\u201B") return "'";
  if (ch === "\u201C" || ch === "\u201D" || ch === "\u201E" || ch === "\u201F") return '"';
  if (
    ch === "\u2010" ||
    ch === "\u2011" ||
    ch === "\u2012" ||
    ch === "\u2013" ||
    ch === "\u2014" ||
    ch === "\u2015" ||
    ch === "\u2212"
  ) {
    return "-";
  }
  if (ch === "\u2044") return "/";
  if (ch === "\u00B5") return "\u03BC";
  if (MATH_STYLED_CHAR_RE.test(ch)) return ch.normalize("NFKC");
  const fraction = VULGAR_FRACTIONS[ch];
  if (fraction && !DECIMAL_DIGIT_RE.test(prev) && !DECIMAL_DIGIT_RE.test(next)) {
    return fraction;
  }
  return ch;
}

export type FoldedSource = {
  folded: string;
  normalized: string;
  ranges: [number, number][] | null;
};

export function foldCanonicalWithSourceMap(
  normalized: string,
  caseInsensitive = false,
): FoldedSource {
  const chars = [...normalized];
  let folded = "";
  let lengthChanged = false;
  let pos = 0;
  const spans: { start: number; end: number; out: string }[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const prev = i > 0 ? chars[i - 1] : "";
    const next = i + 1 < chars.length ? chars[i + 1] : "";
    const start = pos;
    const end = pos + ch.length;
    pos = end;
    const canonicalCh = foldCanonicalChar(ch, prev, next);
    const out = caseInsensitive ? canonicalCh.toLowerCase() : canonicalCh;
    if (out.length !== ch.length) lengthChanged = true;
    folded += out;
    spans.push({ start, end, out });
  }
  if (!lengthChanged) {
    return { folded, normalized, ranges: null };
  }
  const ranges: [number, number][] = [];
  for (const { start, end, out } of spans) {
    for (let k = 0; k < out.length; k += 1) {
      ranges.push([start, end]);
    }
  }
  return { folded, normalized, ranges };
}

export function foldCanonicalPunctuation(text: string): string {
  return foldCanonicalWithSourceMap(text, false).folded;
}

export function canonicalQuote(text: string) {
  return foldCanonicalPunctuation(normalizedQuote(text));
}

export type QuoteMatchOptions = { caseInsensitive?: boolean };

function sliceFromNormalized(source: FoldedSource, foldedStart: number, foldedEnd: number): string {
  if (foldedStart >= foldedEnd) return "";
  if (!source.ranges) return source.normalized.slice(foldedStart, foldedEnd);
  return source.normalized.slice(source.ranges[foldedStart][0], source.ranges[foldedEnd - 1][1]);
}

function markCompactedSoftWraps(normalized: string): string {
  const mapped = foldCanonicalWithSourceMap(normalized, false);
  compactedSoftWrapGlobal.lastIndex = 0;
  let out = "";
  let last = 0;
  for (const match of mapped.folded.matchAll(compactedSoftWrapGlobal)) {
    const idx = match.index;
    if (idx === undefined) continue;
    const rawStart = mapped.ranges ? mapped.ranges[idx][0] : idx;
    const rawEnd = mapped.ranges
      ? mapped.ranges[idx + match[0].length - 1][1]
      : idx + match[0].length;
    out += normalized.slice(last, rawStart) + WRAP_SENTINEL;
    last = rawEnd;
  }
  return last === 0 ? normalized : out + normalized.slice(last);
}

function reconstructWrappedMatch(
  source: FoldedSource,
  matchStart: number,
  foldedSlice: string,
  cleanTarget: string,
): string {
  const targetChars = [...cleanTarget];
  let out = "";
  let j = 0;
  let chunkStart = 0;
  for (let i = 0; i < targetChars.length; i += 1) {
    const ch = targetChars[i];
    const prev = i > 0 ? targetChars[i - 1] : "";
    const next = i + 1 < targetChars.length ? targetChars[i + 1] : "";
    if (prev && letterPattern.test(prev) && letterPattern.test(ch) && foldedSlice[j] === WRAP_SENTINEL) {
      out += sliceFromNormalized(source, matchStart + chunkStart, matchStart + j);
      j += 1;
      chunkStart = j;
    }
    if (ch === "-" && prev && !/\s/u.test(prev)) {
      const isHyphenCompound = Boolean(next && !/\s/u.test(next));
      const afterSpace = i + 2 < targetChars.length ? targetChars[i + 2] : "";
      const isSpacedCompound = next === " " && Boolean(afterSpace && !/\s/u.test(afterSpace));
      if (isHyphenCompound || isSpacedCompound) {
        if (foldedSlice[j] === WRAP_SENTINEL) {
          out += sliceFromNormalized(source, matchStart + chunkStart, matchStart + j) + "-";
          j += 1;
          chunkStart = j;
        } else if (foldedSlice.startsWith("- ", j)) {
          j += 2;
        } else {
          j += 1;
        }
        if (isSpacedCompound) i += 1;
        continue;
      }
    }
    j += ch.length;
  }
  out += sliceFromNormalized(source, matchStart + chunkStart, matchStart + j);
  return out;
}

export function extractMatchedSourceQuote(
  sourceText: string,
  quote: string,
  options?: QuoteMatchOptions,
): string | null {
  const caseInsensitive = Boolean(options?.caseInsensitive);
  const fold = (value: string) => {
    const canonical = canonicalQuote(value);
    return caseInsensitive ? canonical.toLowerCase() : canonical;
  };
  const target = fold(quote);
  if (!target) return null;

  const baseSource = foldCanonicalWithSourceMap(normalizedQuote(sourceText), caseInsensitive);
  const directIdx = baseSource.folded.indexOf(target);
  if (directIdx !== -1) {
    return sliceFromNormalized(baseSource, directIdx, directIdx + target.length);
  }
  if (!baseSource.folded.includes("-")) return null;

  const cleanSource = sourceText.replace(WRAP_SENTINEL_GLOBAL, "");
  const cleanTarget = target.replace(WRAP_SENTINEL_GLOBAL, "");
  if (!cleanTarget) return null;

  const normalizedMarked = cleanSource.includes("\n")
    ? normalizedQuote(cleanSource.replace(lineWrapBoundaryGlobal, WRAP_SENTINEL))
    : markCompactedSoftWraps(normalizedQuote(cleanSource));
  const markedSource = foldCanonicalWithSourceMap(normalizedMarked, caseInsensitive);

  const match = buildPerBoundaryWrapRegex(cleanTarget).exec(markedSource.folded);
  if (!match) return null;
  return reconstructWrappedMatch(markedSource, match.index, match[0], cleanTarget);
}

export function quoteMatchesSource(sourceText: string, quote: string, options?: QuoteMatchOptions) {
  return extractMatchedSourceQuote(sourceText, quote, options) !== null;
}

function stripAllowedFourDigitTokens(text: string) {
  return text
    .replace(/\b\d{4}(?:mg|mcg|ug|g|kg|ml|l|meq|mmol|mol|mosm|iu|u|kcal|cal|hr|hrs|min)\b/gi, " ")
    .replace(/\b(?:1\d|20)\d0s\b/g, " ")
    .replace(/\b[A-Z]{2,6}\d{4}\b/g, " ");
}

export function quoteQualityIssue(text: string) {
  if (/\|/.test(text)) return "column-separator";
  if (/[A-Za-z]\d{4}|\d{4}[A-Za-z]/.test(stripAllowedFourDigitTokens(text))) return "glued-metadata";
  if ((text.match(/[A-Za-z0-9]+/g) ?? []).length < 3) return "fragment";
  return undefined;
}

export const DEFAULT_MIN_QUOTE_LENGTH = 15;

export function validNormalizedQuote(rawQuote: string, minLength = DEFAULT_MIN_QUOTE_LENGTH): string | null {
  if (quoteQualityIssue(rawQuote)) return null;
  const normalized = normalizedQuote(rawQuote);
  if (normalized.length < minLength) return null;
  if (quoteQualityIssue(normalized)) return null;
  return normalized;
}
