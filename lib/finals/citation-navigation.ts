export type CitationTab = "pdf" | "text";

export const CITATION_TABS: readonly CitationTab[] = ["pdf", "text"];

export function nextCitationTab(current: CitationTab, key: string): CitationTab | null {
  const index = CITATION_TABS.indexOf(current);
  if (index < 0) return null;
  switch (key) {
    case "ArrowRight":
      return CITATION_TABS[(index + 1) % CITATION_TABS.length];
    case "ArrowLeft":
      return CITATION_TABS[(index - 1 + CITATION_TABS.length) % CITATION_TABS.length];
    case "Home":
      return CITATION_TABS[0];
    case "End":
      return CITATION_TABS[CITATION_TABS.length - 1];
    default:
      return null;
  }
}

export function clampPageNumber(
  page: number,
  totalPages?: number | null,
  maxWhenUnknown = 9999,
): number {
  const upper =
    totalPages !== null && totalPages !== undefined && Number.isFinite(totalPages)
      ? Math.max(1, Math.floor(totalPages))
      : Math.max(1, Math.floor(maxWhenUnknown));
  const normalized = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.max(1, Math.min(upper, normalized));
}
