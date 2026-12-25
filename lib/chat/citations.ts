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
