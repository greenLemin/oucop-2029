export type CitationTab = "pdf" | "text";

export type DocumentTotalState = {
  key: string;
  total: number;
} | null;

export const CITATION_TABS: readonly CitationTab[] = ["pdf", "text"];

export function mergeDocumentTotal(
  previous: DocumentTotalState,
  key: string,
  total: number,
): DocumentTotalState {
  if (!key || !Number.isInteger(total) || total < 1) return previous;
  if (previous?.key === key && previous.total === total) return previous;
  return { key, total };
}

export function nextCitationTab(
  current: CitationTab,
  key: string,
): CitationTab | null {
  const index = CITATION_TABS.indexOf(current);
  if (index < 0) return null;
  switch (key) {
    case "ArrowRight":
      return CITATION_TABS[(index + 1) % CITATION_TABS.length];
    case "ArrowLeft":
      return CITATION_TABS[
        (index - 1 + CITATION_TABS.length) % CITATION_TABS.length
      ];
    case "Home":
      return CITATION_TABS[0];
    case "End":
      return CITATION_TABS[CITATION_TABS.length - 1];
    default:
      return null;
  }
}

export type EscapeContainmentContainer =
  | {
      contains(node: unknown): boolean;
    }
  | null
  | undefined;

export function isDrawerEscapeFocus(
  eventTarget: unknown,
  activeElement: unknown,
  drawer: EscapeContainmentContainer,
  resizeHandle: EscapeContainmentContainer,
): boolean {
  const within = (node: unknown, container: EscapeContainmentContainer) =>
    Boolean(
      node && container && (node === container || container.contains(node)),
    );
  return (
    within(eventTarget, drawer) ||
    within(activeElement, drawer) ||
    within(eventTarget, resizeHandle) ||
    within(activeElement, resizeHandle)
  );
}

export function clampPageNumber(
  page: number,
  totalPages?: number | null,
  maxWhenUnknown = 9999,
): number {
  const upper =
    totalPages !== null &&
    totalPages !== undefined &&
    Number.isFinite(totalPages)
      ? Math.max(1, Math.floor(totalPages))
      : Math.max(1, Math.floor(maxWhenUnknown));
  const normalized = Number.isFinite(page) ? Math.floor(page) : 1;
  return Math.max(1, Math.min(upper, normalized));
}
