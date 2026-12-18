export const ftsWordPattern =
  /(?<![\p{L}\p{N}])t(?:1|₁)[/⁄](?:2|₂)(?![\p{L}\p{N}])|[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/giu;

export function normalizeFtsText(text: string) {
  return text.normalize("NFKC").replace(/t(?:1|₁)[/⁄](?:2|₂)/giu, "t1/2");
}

// Quote one lexeme for websearch_to_tsquery so hyphens, slashes, quotes, or
// operator-like words cannot be interpreted as query syntax.
export function quoteFtsLexeme(term: string) {
  const cleaned = term.normalize("NFKC").replace(/["\\]/g, "").trim();
  return cleaned ? `"${cleaned}"` : "";
}

export function ftsQuery(terms: readonly string[]) {
  return terms.map(quoteFtsLexeme).filter(Boolean).join(" OR ");
}
