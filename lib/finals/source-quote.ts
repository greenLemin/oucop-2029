export function normalizedQuote(text: string) {
  return text.normalize("NFKC").replace(/\s*\|\s*/gu, " ").replace(/\s+/gu, " ").trim();
}

export type QuoteMatchOptions = { caseInsensitive?: boolean };

export function quoteMatchesSource(sourceText: string, quote: string, options?: QuoteMatchOptions) {
  const fold = (value: string) => (options?.caseInsensitive ? value.toLowerCase() : value);
  const target = fold(normalizedQuote(quote));
  if (!target) return false;
  const base = normalizedQuote(sourceText);
  if (fold(base).includes(target)) return true;
  if (/-\s*\n\s*/u.test(sourceText)) {
    if (fold(normalizedQuote(sourceText.replace(/-\s*\n\s*/gu, ""))).includes(target)) return true;
    if (fold(normalizedQuote(sourceText.replace(/-\s*\n\s*/gu, "-"))).includes(target)) return true;
  }
  if (/(\S)-\s+(?=\S)/u.test(base) || /(\S)-\s+(?=\S)/u.test(target)) {
    const compactedBase = fold(base);
    if (compactedBase.replace(/(\S)-\s+(?=\S)/gu, "$1").includes(target.replace(/(\S)-\s+(?=\S)/gu, "$1"))) return true;
    if (compactedBase.replace(/(\S)-\s+(?=\S)/gu, "$1-").includes(target.replace(/(\S)-\s+(?=\S)/gu, "$1-"))) return true;
  }
  return false;
}

export function quoteQualityIssue(text: string) {
  if (/\|/.test(text)) return "column-separator";
  if (/[A-Za-z]\d{4}|\d{4}[A-Za-z]/.test(text)) return "glued-metadata";
  if ((text.match(/[A-Za-z0-9]+/g) ?? []).length < 3) return "fragment";
  return undefined;
}
