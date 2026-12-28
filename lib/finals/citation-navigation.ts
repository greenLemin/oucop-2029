import {
  canonicalQuote,
  COMPACT_HYPHEN_GLOBAL_RE,
  COMPACT_HYPHEN_RE,
  foldCanonicalPunctuation,
  LINE_WRAP_HYPHEN_GLOBAL_RE,
  LINE_WRAP_HYPHEN_RE,
} from "./source-quote";
import { normalizePuaSymbols } from "./pua-symbols";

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

export function nextDrawerWidthPreset(currentWidthPct: number): DrawerWidthPreset {
  const normalized = Number.isFinite(currentWidthPct)
    ? currentWidthPct
    : DEFAULT_DRAWER_WIDTH_PCT;
  return (
    DRAWER_WIDTH_PRESETS.find((preset) => preset.widthPct > normalized + PRESET_MATCH_TOLERANCE) ??
    DRAWER_WIDTH_PRESETS[0]
  );
}

export function describeDrawerWidth(currentWidthPct: number): string {
  const normalized = Number.isFinite(currentWidthPct)
    ? currentWidthPct
    : DEFAULT_DRAWER_WIDTH_PCT;
  const matched = DRAWER_WIDTH_PRESETS.find(
    (preset) => Math.abs(preset.widthPct - normalized) <= PRESET_MATCH_TOLERANCE,
  );
  if (matched) {
    return `${matched.label} (${matched.widthPct}%)`;
  }
  return `Custom (${Math.round(normalized)}%)`;
}

export type PageInputState = {
  nonce: number;
  page: number;
  value: string;
} | null;

export function resolvePageInputValue(
  state: PageInputState,
  openNonce: number,
  currentPage: number,
): string {
  return state && state.nonce === openNonce && state.page === currentPage
    ? state.value
    : String(currentPage);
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

export type EscapeContainmentContainer = {
  contains(node: unknown): boolean;
} | null | undefined;

export function isDrawerEscapeFocus(
  eventTarget: unknown,
  activeElement: unknown,
  drawer: EscapeContainmentContainer,
  resizeHandle: EscapeContainmentContainer,
): boolean {
  const within = (node: unknown, container: EscapeContainmentContainer) =>
    Boolean(node && container && (node === container || container.contains(node)));
  return (
    within(eventTarget, drawer) ||
    within(activeElement, drawer) ||
    within(eventTarget, resizeHandle) ||
    within(activeElement, resizeHandle)
  );
}

export type PdfLoadError = {
  status?: number;
  message: string;
};

export function extractPdfLoadError(cause: unknown): PdfLoadError {
  let status: number | undefined;
  let message = "Could not render this PDF right now.";

  if (cause && typeof cause === "object") {
    const record = cause as {
      name?: unknown;
      status?: unknown;
      missing?: unknown;
      message?: unknown;
    };
    if (
      typeof record.status === "number" &&
      Number.isFinite(record.status) &&
      record.status > 0
    ) {
      status = record.status;
    } else if (record.name === "MissingPDFException" || record.missing === true) {
      status = 404;
    }

    if (typeof record.message === "string" && record.message.trim()) {
      message = record.message;
    } else if (status === 404) {
      message = "This PDF isn’t available yet.";
    }
  }

  return status !== undefined ? { status, message } : { message };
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

const MAX_HIGHLIGHT_QUERY_LENGTH = 72;
const MIN_DISTINCTIVE_CLAUSE_LENGTH = 12;

/**
 * Extract a short, searchable phrase from a citation excerpt so the citation
 * drawer's page text panel can highlight the supporting passage.
 */
export function extractHighlightQuery(excerpt?: string | null): string | undefined {
  if (!excerpt) return undefined;
  const cleaned = normalizePuaSymbols(excerpt)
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
    clauses.find((part) => part.length >= MIN_DISTINCTIVE_CLAUSE_LENGTH) ?? clauses[0];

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

export type HighlightRange = {
  start: number;
  end: number;
};

const COMBINING_MARK_RE = /^\p{M}$/u;
const SEPARATOR_CHAR_RE = /^[\s|]$/u;

type NormalizedProjection = {
  normText: string;
  starts: number[];
  ends: number[];
};

function buildNormalizedProjection(
  text: string,
  lineWrapReplacement?: "" | "-",
): NormalizedProjection {
  let normText = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let pendingSpace = false;
  let pendingSpaceStart = 0;
  let pendingSpaceEnd = 0;

  const lineWrapRe =
    lineWrapReplacement !== undefined
      ? new RegExp(LINE_WRAP_HYPHEN_GLOBAL_RE.source, "gu")
      : null;
  let nextLineWrapMatch = lineWrapRe ? lineWrapRe.exec(text) : null;

  let cursor = 0;
  while (cursor < text.length) {
    if (lineWrapRe) {
      while (nextLineWrapMatch && nextLineWrapMatch.index < cursor) {
        nextLineWrapMatch = lineWrapRe.exec(text);
      }
      if (nextLineWrapMatch && cursor === nextLineWrapMatch.index) {
        const matchStart = nextLineWrapMatch.index;
        const matchEnd = matchStart + nextLineWrapMatch[0].length;
        if (lineWrapReplacement === "-") {
          if (pendingSpace) {
            normText += " ";
            starts.push(pendingSpaceStart);
            ends.push(pendingSpaceEnd);
            pendingSpace = false;
          }
          normText += "-";
          starts.push(matchStart);
          ends.push(matchEnd);
        }
        cursor = matchEnd;
        nextLineWrapMatch = lineWrapRe.exec(text);
        continue;
      }
    }

    const clusterStart = cursor;
    const firstCp = text.codePointAt(cursor) ?? 0;
    cursor += firstCp > 0xffff ? 2 : 1;

    while (cursor < text.length) {
      const nextCp = text.codePointAt(cursor) ?? 0;
      const nextStep = nextCp > 0xffff ? 2 : 1;
      if (!COMBINING_MARK_RE.test(text.slice(cursor, cursor + nextStep))) {
        break;
      }
      cursor += nextStep;
    }

    const clusterEnd = cursor;
    const normalizedCluster = foldCanonicalPunctuation(
      normalizePuaSymbols(text.slice(clusterStart, clusterEnd)).normalize("NFKC"),
    ).toLowerCase();

    let unitOffset = 0;
    while (unitOffset < normalizedCluster.length) {
      const cp = normalizedCluster.codePointAt(unitOffset) ?? 0;
      const step = cp > 0xffff ? 2 : 1;
      const unit = normalizedCluster.slice(unitOffset, unitOffset + step);
      unitOffset += step;

      if (SEPARATOR_CHAR_RE.test(unit)) {
        if (normText.length > 0) {
          if (!pendingSpace) {
            pendingSpace = true;
            pendingSpaceStart = clusterStart;
          }
          pendingSpaceEnd = clusterEnd;
        }
        continue;
      }

      if (pendingSpace) {
        normText += " ";
        starts.push(pendingSpaceStart);
        ends.push(pendingSpaceEnd);
        pendingSpace = false;
      }

      normText += unit;
      for (let i = 0; i < unit.length; i += 1) {
        starts.push(clusterStart);
        ends.push(clusterEnd);
      }
    }
  }

  return { normText, starts, ends };
}

function projectCompactHyphens(
  projection: NormalizedProjection,
  keepHyphen: boolean,
): NormalizedProjection {
  const { normText: sourceText, starts: sourceStarts, ends: sourceEnds } = projection;
  const re = new RegExp(COMPACT_HYPHEN_GLOBAL_RE.source, "gu");
  let normText = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let lastIndex = 0;

  let match = re.exec(sourceText);
  while (match !== null) {
    const prefixEnd = match.index + match[1].length + (keepHyphen ? 1 : 0);
    if (prefixEnd > lastIndex) {
      normText += sourceText.slice(lastIndex, prefixEnd);
      for (let i = lastIndex; i < prefixEnd; i += 1) {
        starts.push(sourceStarts[i]);
        ends.push(sourceEnds[i]);
      }
    }
    lastIndex = match.index + match[0].length;
    match = re.exec(sourceText);
  }

  if (lastIndex < sourceText.length) {
    normText += sourceText.slice(lastIndex);
    for (let i = lastIndex; i < sourceText.length; i += 1) {
      starts.push(sourceStarts[i]);
      ends.push(sourceEnds[i]);
    }
  }

  return { normText, starts, ends };
}

function matchProjectionRanges(
  projection: NormalizedProjection,
  query: string,
): HighlightRange[] {
  if (query.length < 2 || projection.normText.length < query.length) {
    return [];
  }

  const ranges: HighlightRange[] = [];
  let searchFrom = 0;
  let matchIndex = projection.normText.indexOf(query, searchFrom);
  while (matchIndex !== -1) {
    const matchEnd = matchIndex + query.length;
    const rawStart = projection.starts[matchIndex];
    const rawEnd = projection.ends[matchEnd - 1];
    const previous = ranges[ranges.length - 1];
    if (previous && rawStart < previous.end) {
      previous.end = Math.max(previous.end, rawEnd);
    } else {
      ranges.push({ start: rawStart, end: rawEnd });
    }
    searchFrom = matchEnd;
    matchIndex = projection.normText.indexOf(query, searchFrom);
  }

  return ranges;
}

export function findHighlightRanges(
  text: string,
  query?: string | null,
): HighlightRange[] {
  if (!text || !query) return [];
  const normalizedQuery = canonicalQuote(normalizePuaSymbols(query)).toLowerCase();
  if (normalizedQuery.length < 2) return [];

  const baseProjection = buildNormalizedProjection(text);
  const directRanges = matchProjectionRanges(baseProjection, normalizedQuery);
  if (directRanges.length > 0) return directRanges;

  if (LINE_WRAP_HYPHEN_RE.test(text)) {
    const joinedRanges = matchProjectionRanges(
      buildNormalizedProjection(text, ""),
      normalizedQuery,
    );
    if (joinedRanges.length > 0) return joinedRanges;

    const hyphenatedRanges = matchProjectionRanges(
      buildNormalizedProjection(text, "-"),
      normalizedQuery,
    );
    if (hyphenatedRanges.length > 0) return hyphenatedRanges;
  }

  if (
    COMPACT_HYPHEN_RE.test(baseProjection.normText) ||
    COMPACT_HYPHEN_RE.test(normalizedQuery)
  ) {
    const compactDropQuery = normalizedQuery.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1");
    const compactDropRanges = matchProjectionRanges(
      projectCompactHyphens(baseProjection, false),
      compactDropQuery,
    );
    if (compactDropRanges.length > 0) return compactDropRanges;

    const compactHyphenQuery = normalizedQuery.replace(COMPACT_HYPHEN_GLOBAL_RE, "$1-");
    const compactHyphenRanges = matchProjectionRanges(
      projectCompactHyphens(baseProjection, true),
      compactHyphenQuery,
    );
    if (compactHyphenRanges.length > 0) return compactHyphenRanges;
  }

  return [];
}

export function formatHighlightMatchLabel(matchCount: number): string {
  if (matchCount <= 0) return "No exact match";
  return matchCount === 1 ? "1 match" : `${matchCount} matches`;
}
