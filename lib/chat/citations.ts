const MAX_CITATION_RANGE_EXPANSION = 20;
const CITATION_ITEM_SOURCE = String.raw`S\d+(?:\s*[-–]\s*S\d+)?`;
const CITATION_GROUP_BODY_SOURCE = String.raw`${CITATION_ITEM_SOURCE}(?:\s*[,;]\s*${CITATION_ITEM_SOURCE})*`;
const CITATION_GROUP_RE = new RegExp(
  String.raw`\[\s*(${CITATION_GROUP_BODY_SOURCE})\s*\]`,
  "gi",
);
const STRIP_CITATION_MARKER_RE = new RegExp(
  String.raw` *\[\s*${CITATION_GROUP_BODY_SOURCE}\s*\]`,
  "gi",
);
const CITATION_RANGE_RE = /^([sS])(\d+)\s*[-–]\s*([sS])(\d+)$/;

function expandCitationItem(item: string): string {
  const rangeMatch = CITATION_RANGE_RE.exec(item);
  if (!rangeMatch) return `[${item}]`;
  const [, startPrefix, startDigits, endPrefix, endDigits] = rangeMatch;
  const start = Number(startDigits);
  const end = Number(endDigits);
  if (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    end >= start &&
    end - start + 1 <= MAX_CITATION_RANGE_EXPANSION
  ) {
    if (start === end) return `[${startPrefix}${startDigits}]`;
    let expanded = "";
    for (let id = start; id <= end; id += 1) {
      expanded += `[${startPrefix}${id}]`;
    }
    return expanded;
  }
  return `[${startPrefix}${startDigits}][${endPrefix}${endDigits}]`;
}

/**
 * Expand grouped, padded, semicolon-delimited, or range citation markers like
 * `[S1, S2]`, `[ S1 ; S2 ]`, or `[S1-S3]` into individual `[S#]` tags.
 */
export function normalizeCitationMarkers(text: string): string {
  return text.replace(CITATION_GROUP_RE, (_group, body: string) =>
    body.split(/\s*[,;]\s*/).map(expandCitationItem).join(""),
  );
}

/**
 * Remove single, grouped, padded, semicolon-delimited, and range `[S#]`
 * citation markers case-insensitively without mutating any source objects.
 */
export function stripCitationMarkers(text: string): string {
  return text.replace(STRIP_CITATION_MARKER_RE, "");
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

/**
 * Expand grouped markers, canonicalize valid `[s#]` markers to uppercase `[S#]`,
 * replace unknown `[S#]` markers with `(source unverified)`, and return the
 * referenced citations in candidate order.
 */
export function finalizeCitationText<T extends { id: string }>(
  text: string,
  candidateCitations?: readonly T[],
): { text: string; citations: T[] } {
  if (!text) return { text: "", citations: [] };
  const normalized = normalizeCitationMarkers(text);
  const available = new Set(
    (candidateCitations ?? []).map(({ id }) => id.toUpperCase()),
  );
  const sanitized = normalized.replace(/\[(S\d+)\]/gi, (_marker, id: string) => {
    const canonical = id.toUpperCase();
    return available.has(canonical) ? `[${canonical}]` : "(source unverified)";
  });
  return {
    text: sanitized,
    citations: filterReferencedCitations(sanitized, candidateCitations),
  };
}

/**
 * Fixed overlap window (in characters) re-scanned before the previous end of
 * streamed text so grouped markers like `[S1, S2]` split across chunk
 * boundaries are still detected without re-scanning the entire prefix.
 */
export const CITATION_SCAN_OVERLAP = 128;
const CITATION_HEAD_SAMPLE = 32;
const MAX_CACHED_SCAN_STATES = 32;
const PARTIAL_CITATION_MARKER_RE =
  /^\[\s*(?:S(?:\d+(?:\s*[-–]\s*S\d+)?(?:\s*[,;]\s*S\d+(?:\s*[-–]\s*S\d+)?)*(?:\s*[-–,;](?:\s*S\d*)?)?)?\s*)?$/i;

export type CitationScanState = {
  scannedLength: number;
  headSample: string;
  tailSample: string;
  lastText?: string;
  referencedIds: Set<string>;
  lastCitations?: readonly unknown[];
  lastResult?: readonly unknown[];
};

export function createCitationScanState(): CitationScanState {
  return {
    scannedLength: 0,
    headSample: "",
    tailSample: "",
    referencedIds: new Set<string>(),
  };
}

function scanCitationIdsInto(text: string, target: Set<string>): boolean {
  const before = target.size;
  const normalized = normalizeCitationMarkers(text);
  for (const match of normalized.matchAll(/\[(S\d+)\]/gi)) {
    target.add(match[1].toUpperCase());
  }
  return target.size > before;
}

/**
 * Incrementally scan `text` for `[S#]` citation markers. When `text` appends to
 * the previously scanned prefix, inspects only the newly appended delta plus
 * `CITATION_SCAN_OVERLAP` characters before the boundary. Falls back to a full
 * scan if `text` shrinks or its prefix changes.
 */
export function advanceCitationScan(
  state: CitationScanState,
  text: string,
): { changed: boolean; scannedChars: number } {
  if (!text) {
    const hadIds = state.referencedIds.size > 0;
    state.scannedLength = 0;
    state.headSample = "";
    state.tailSample = "";
    state.lastText = undefined;
    state.referencedIds.clear();
    state.lastCitations = undefined;
    state.lastResult = undefined;
    return { changed: hadIds, scannedChars: 0 };
  }

  if (
    state.scannedLength > 0 &&
    text.length === state.scannedLength &&
    text === state.lastText
  ) {
    return { changed: false, scannedChars: 0 };
  }

  const isAppend =
    state.scannedLength > 0 &&
    text.length > state.scannedLength &&
    text.startsWith(state.headSample) &&
    text.slice(
      state.scannedLength - state.tailSample.length,
      state.scannedLength,
    ) === state.tailSample;

  if (isAppend) {
    const windowStart = Math.max(0, state.scannedLength - CITATION_SCAN_OVERLAP);
    let scanStart = windowStart;
    const partialBracket = text.lastIndexOf("[", state.scannedLength - 1);
    if (partialBracket !== -1 && partialBracket < scanStart) {
      const partialMarker = text.slice(partialBracket, state.scannedLength);
      if (PARTIAL_CITATION_MARKER_RE.test(partialMarker)) {
        scanStart = partialBracket;
      }
    }
    const slice = text.slice(scanStart);
    const changed = scanCitationIdsInto(slice, state.referencedIds);
    state.scannedLength = text.length;
    if (state.headSample.length < CITATION_HEAD_SAMPLE) {
      state.headSample = text.slice(0, CITATION_HEAD_SAMPLE);
    }
    state.tailSample = text.slice(
      Math.max(0, text.length - CITATION_SCAN_OVERLAP),
    );
    state.lastText = text;
    return { changed, scannedChars: slice.length };
  }

  state.referencedIds.clear();
  scanCitationIdsInto(text, state.referencedIds);
  state.scannedLength = text.length;
  state.headSample = text.slice(0, CITATION_HEAD_SAMPLE);
  state.tailSample = text.slice(
    Math.max(0, text.length - CITATION_SCAN_OVERLAP),
  );
  state.lastText = text;
  state.lastCitations = undefined;
  state.lastResult = undefined;
  return { changed: true, scannedChars: text.length };
}

const streamingCitationScanCache = new Map<string, CitationScanState>();

/**
 * Incrementally filter `citations` referenced in a streaming message keyed by
 * `cacheKey`, scanning only newly appended text plus a fixed boundary overlap.
 */
export function filterReferencedCitationsIncremental<T extends { id: string }>(
  cacheKey: string,
  text: string,
  citations?: readonly T[],
): T[] {
  if (!text) {
    const existing = streamingCitationScanCache.get(cacheKey);
    if (existing) {
      advanceCitationScan(existing, "");
      streamingCitationScanCache.delete(cacheKey);
    }
    return [];
  }
  let state = streamingCitationScanCache.get(cacheKey);
  if (!state) {
    if (streamingCitationScanCache.size >= MAX_CACHED_SCAN_STATES) {
      const oldestKey = streamingCitationScanCache.keys().next().value;
      if (oldestKey !== undefined) {
        streamingCitationScanCache.delete(oldestKey);
      }
    }
    state = createCitationScanState();
    streamingCitationScanCache.set(cacheKey, state);
  } else {
    // Refresh insertion order for bounded LRU eviction.
    streamingCitationScanCache.delete(cacheKey);
    streamingCitationScanCache.set(cacheKey, state);
  }

  const { changed } = advanceCitationScan(state, text);
  if (!citations?.length) return [];
  if (!changed && state.lastCitations === citations && state.lastResult) {
    return state.lastResult as T[];
  }
  const result = state.referencedIds.size
    ? citations.filter(({ id }) => state.referencedIds.has(id.toUpperCase()))
    : [];
  state.lastCitations = citations;
  state.lastResult = result;
  return result;
}
