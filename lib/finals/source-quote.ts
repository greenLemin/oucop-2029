export function normalizedQuote(text: string) {
  return text.normalize("NFKC").replace(/\s*\|\s*/gu, " ").replace(/\s+/gu, " ").trim();
}

export function quoteQualityIssue(text: string) {
  if (/\|/.test(text)) return "column-separator";
  if (/[A-Za-z]\d{4}|\d{4}[A-Za-z]/.test(text)) return "glued-metadata";
  if ((text.match(/[A-Za-z0-9]+/g) ?? []).length < 3) return "fragment";
  return undefined;
}
