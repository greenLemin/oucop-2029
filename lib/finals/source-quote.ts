export const LINE_WRAP_HYPHEN_RE = /[-\u2010-\u2015\u2212]\s*\n\s*/u;
export const LINE_WRAP_HYPHEN_GLOBAL_RE = /[-\u2010-\u2015\u2212]\s*\n\s*/gu;
export const COMPACT_HYPHEN_RE = /(\S)-\s+(?=\S)/u;
export const COMPACT_HYPHEN_GLOBAL_RE = /(\S)-\s+(?=\S)/gu;

const WRAP_SENTINEL = "\uE000";
const WRAP_SENTINEL_GLOBAL = /\uE000/gu;
const lineWrapBoundaryGlobal = /(?<=\S)[-\u2010-\u2015\u2212][ \t]*\r?\n[ \t]*(?=\S)/gu;
const compactedSoftWrapGlobal =
  /(?<=\p{L})- (?=\p{L})(?!(?:and|or|to|vs|versus|nor|but|of|in|on|at|by|for|with|from|into|per|as|up|out|off|over|under|via)(?![\p{L}\p{N}_]))/giu;
const letterPattern = /^\p{L}$/u;

function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPerBoundaryWrapRegex(target: string) {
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
  return new RegExp(pattern, "u");
}

export function normalizedQuote(text: string) {
  return text.normalize("NFKC").replace(/\s*\|\s*/gu, " ").replace(/\s+/gu, " ").trim();
}

export function foldCanonicalPunctuation(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201A\u201B]/gu, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/gu, '"')
    .replace(/[\u2010-\u2015\u2212]/gu, "-")
    .replace(/\u2044/gu, "/");
}

export function canonicalQuote(text: string) {
  return foldCanonicalPunctuation(normalizedQuote(text));
}

export type QuoteMatchOptions = { caseInsensitive?: boolean };

type FoldedSource = {
  folded: string;
  normalized: string;
  ranges: [number, number][] | null;
};

function foldWithSourceMap(normalized: string, caseInsensitive: boolean): FoldedSource {
  const canonical = foldCanonicalPunctuation(normalized);
  if (!caseInsensitive) {
    return { folded: canonical, normalized, ranges: null };
  }
  const lower = canonical.toLowerCase();
  if (lower.length === canonical.length) {
    return { folded: lower, normalized, ranges: null };
  }
  const ranges: [number, number][] = [];
  let folded = "";
  let pos = 0;
  for (const ch of canonical) {
    const start = pos;
    const end = pos + ch.length;
    pos = end;
    const foldedCh = ch.toLowerCase();
    folded += foldedCh;
    for (let k = 0; k < foldedCh.length; k += 1) {
      ranges.push([start, end]);
    }
  }
  return { folded, normalized, ranges };
}

function sliceFromNormalized(source: FoldedSource, foldedStart: number, foldedEnd: number): string {
  if (foldedStart >= foldedEnd) return "";
  if (!source.ranges) return source.normalized.slice(foldedStart, foldedEnd);
  return source.normalized.slice(source.ranges[foldedStart][0], source.ranges[foldedEnd - 1][1]);
}

function markCompactedSoftWraps(normalized: string): string {
  const canonical = foldCanonicalPunctuation(normalized);
  compactedSoftWrapGlobal.lastIndex = 0;
  let out = "";
  let last = 0;
  for (const match of canonical.matchAll(compactedSoftWrapGlobal)) {
    const idx = match.index;
    if (idx === undefined) continue;
    out += normalized.slice(last, idx) + WRAP_SENTINEL;
    last = idx + match[0].length;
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

  const baseSource = foldWithSourceMap(normalizedQuote(sourceText), caseInsensitive);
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
  const markedSource = foldWithSourceMap(normalizedMarked, caseInsensitive);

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
