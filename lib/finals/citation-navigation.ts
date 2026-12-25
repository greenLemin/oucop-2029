export type CitationTab = "pdf" | "text";

export type DrawerWidthPreset = {
  id: "compact" | "standard" | "wide";
  label: "Compact" | "Standard" | "Wide";
  widthPct: 36 | 48 | 64;
};

export const DRAWER_WIDTH_PRESETS: readonly DrawerWidthPreset[] = [
  { id: "compact", label: "Compact", widthPct: 36 },
  { id: "standard", label: "Standard", widthPct: 48 },
  { id: "wide", label: "Wide", widthPct: 64 },
] as const;

export const DEFAULT_DRAWER_WIDTH_PCT = 48;
const PRESET_MATCH_TOLERANCE = 0.5;

export function nextDrawerWidthPreset(
  currentWidthPct: number,
): DrawerWidthPreset {
  const normalized = Number.isFinite(currentWidthPct)
    ? currentWidthPct
    : DEFAULT_DRAWER_WIDTH_PCT;
  return (
    DRAWER_WIDTH_PRESETS.find(
      (preset) => preset.widthPct > normalized + PRESET_MATCH_TOLERANCE,
    ) ?? DRAWER_WIDTH_PRESETS[0]
  );
}

export function describeDrawerWidth(currentWidthPct: number): string {
  const normalized = Number.isFinite(currentWidthPct)
    ? currentWidthPct
    : DEFAULT_DRAWER_WIDTH_PCT;
  const matched = DRAWER_WIDTH_PRESETS.find(
    (preset) =>
      Math.abs(preset.widthPct - normalized) <= PRESET_MATCH_TOLERANCE,
  );
  if (matched) {
    return `${matched.label} (${matched.widthPct}%)`;
  }
  return `Custom (${Math.round(normalized)}%)`;
}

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
