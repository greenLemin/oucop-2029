/** Expand grouped inline citation markers like `[S1, S2]` into `[S1][S2]`. */
export function normalizeCitationMarkers(text: string): string {
  return text.replace(/\[S\d+(?:,\s*S\d+)+\]/gi, (group) =>
    group.replace(/,\s*/g, "]["),
  );
}

/**
 * Return only citations whose `[S#]` marker appears in `text` (case-insensitive),
 * preserving original candidate order and full metadata (`href`, `label`, `excerpt`).
 */
export function filterReferencedCitations<T extends { id: string }>(
  text: string,
  citations?: readonly T[],
): T[] {
  if (!text || !citations?.length) return [];
  const normalized = normalizeCitationMarkers(text);
  const referenced = new Set<string>();
  for (const match of normalized.matchAll(/\[(S\d+)\]/gi)) {
    referenced.add(match[1].toUpperCase());
  }
  if (!referenced.size) return [];
  return citations.filter(({ id }) => referenced.has(id.toUpperCase()));
}

const MAX_HIGHLIGHT_QUERY_LENGTH = 72;
const MIN_DISTINCTIVE_CLAUSE_LENGTH = 12;

/**
 * Extract a short, searchable phrase from a citation excerpt so the citation
 * drawer's page text panel can highlight the supporting passage.
 */
export function extractHighlightQuery(
  excerpt?: string | null,
): string | undefined {
  if (!excerpt) return undefined;
  const cleaned = excerpt
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:["'“”‘’]+|\.{2,}|…+)\s*/g, "")
    .replace(/\s*(?:["'“”‘’]+|\.{2,}|…+)$/g, "")
    .replace(/^[•●▪◦*\-–—]+\s*/g, "")
    .trim();

  if (cleaned.length < 2) return undefined;

  const clauses = cleaned
    .split(/(?<=[.!?])\s+|;\s+|\s+[—–]\s+/)
    .map((part) =>
      part
        .replace(/^(?:["'“”‘’]+|\.{2,}|…+)\s*/g, "")
        .replace(/[.!?;:,…]+$/g, "")
        .trim(),
    )
    .filter((part) => part.length >= 2 && /[a-z0-9]/i.test(part));

  if (clauses.length === 0) return undefined;

  let chosen =
    clauses.find((part) => part.length >= MIN_DISTINCTIVE_CLAUSE_LENGTH) ??
    clauses[0];

  if (chosen.length > MAX_HIGHLIGHT_QUERY_LENGTH) {
    const commaPart = chosen.split(/,\s+/)[0]?.trim() ?? "";
    if (
      commaPart.length >= 20 &&
      commaPart.length <= MAX_HIGHLIGHT_QUERY_LENGTH
    ) {
      chosen = commaPart;
    } else {
      const sliced = chosen.slice(0, MAX_HIGHLIGHT_QUERY_LENGTH);
      const lastSpace = sliced.lastIndexOf(" ");
      chosen = (lastSpace >= 16 ? sliced.slice(0, lastSpace) : sliced)
        .replace(/[,;:\-–—]+$/g, "")
        .trim();
    }
  }

  return chosen.length >= 2 ? chosen : undefined;
}
