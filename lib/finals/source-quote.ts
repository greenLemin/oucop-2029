export const LINE_WRAP_HYPHEN_RE = /[-\u2010-\u2015\u2212]\s*\n\s*/u;
export const LINE_WRAP_HYPHEN_GLOBAL_RE = /[-\u2010-\u2015\u2212]\s*\n\s*/gu;
export const COMPACT_HYPHEN_RE = /(\S)-\s+(?=\S)/u;
export const COMPACT_HYPHEN_GLOBAL_RE = /(\S)-\s+(?=\S)/gu;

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
  if (LINE_WRAP_HYPHEN_RE.test(sourceText)) {
    if (fold(sourceText.replace(LINE_WRAP_HYPHEN_GLOBAL_RE, "")).includes(target)) return true;
    if (fold(sourceText.replace(LINE_WRAP_HYPHEN_GLOBAL_RE, "-")).includes(target)) return true;
  }
  if (COMPACT_HYPHEN_RE.test(base) || COMPACT_HYPHEN_RE.test(target)) {
    if (base.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1").includes(target.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1"))) return true;
    if (base.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1-").includes(target.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1-"))) return true;
  }
  return false;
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
