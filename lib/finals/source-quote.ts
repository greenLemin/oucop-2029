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

export function quoteMatchesSource(sourceText: string, quote: string, options?: QuoteMatchOptions) {
  const fold = (value: string) => {
    const canonical = canonicalQuote(value);
    return options?.caseInsensitive ? canonical.toLowerCase() : canonical;
  };
  const target = fold(quote);
  if (!target) return false;
  const base = fold(sourceText);
  if (base.includes(target)) return true;
  if (!base.includes("-")) return false;

  const cleanSource = sourceText.replace(WRAP_SENTINEL_GLOBAL, "");
  const cleanTarget = target.replace(WRAP_SENTINEL_GLOBAL, "");
  if (!cleanTarget) return false;

  const markedSource = cleanSource.includes("\n")
    ? fold(cleanSource.replace(lineWrapBoundaryGlobal, WRAP_SENTINEL))
    : fold(cleanSource).replace(compactedSoftWrapGlobal, WRAP_SENTINEL);

  return buildPerBoundaryWrapRegex(cleanTarget).test(markedSource);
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
