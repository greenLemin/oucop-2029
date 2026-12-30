import { examHighlightsStorageKey } from "@/lib/client-storage";

export type HighlightRange = {
  start: number;
  end: number;
};

/** Map of deterministic stem segment key (e.g. "p:0", "t:1:r:0:2") to highlight ranges. */
export type StemHighlightMap = Record<string, HighlightRange[]>;

/** Map of question ID to its stem highlight map for a single exam attempt. */
export type AttemptHighlightStore = Record<string, StemHighlightMap>;

export type HighlightedTextPart = {
  text: string;
  highlighted: boolean;
  start: number;
  end: number;
};

/** Clamp, sort, and merge overlapping or adjacent highlight ranges. */
export function normalizeHighlightRanges(
  ranges: readonly HighlightRange[],
  maxLength?: number,
): HighlightRange[] {
  const cleaned: HighlightRange[] = [];
  for (const raw of ranges) {
    if (!raw || typeof raw.start !== "number" || typeof raw.end !== "number") continue;
    if (!Number.isFinite(raw.start) || !Number.isFinite(raw.end)) continue;
    let start = Math.max(0, Math.floor(raw.start));
    let end = Math.max(0, Math.floor(raw.end));
    if (maxLength !== undefined) {
      start = Math.min(start, maxLength);
      end = Math.min(end, maxLength);
    }
    if (end <= start) continue;
    cleaned.push({ start, end });
  }
  if (cleaned.length <= 1) return cleaned;
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: HighlightRange[] = [cleaned[0]];
  for (let i = 1; i < cleaned.length; i += 1) {
    const prev = merged[merged.length - 1];
    const next = cleaned[i];
    if (next.start <= prev.end) {
      prev.end = Math.max(prev.end, next.end);
    } else {
      merged.push({ ...next });
    }
  }
  return merged;
}

export function addHighlightRange(
  existing: readonly HighlightRange[],
  next: HighlightRange,
  maxLength?: number,
): HighlightRange[] {
  return normalizeHighlightRanges([...existing, next], maxLength);
}

export function removeHighlightRange(
  existing: readonly HighlightRange[],
  target: HighlightRange,
): HighlightRange[] {
  const start = Math.max(0, Math.floor(target.start));
  const end = Math.max(0, Math.floor(target.end));
  if (end <= start) return normalizeHighlightRanges(existing);

  const result: HighlightRange[] = [];
  for (const range of normalizeHighlightRanges(existing)) {
    if (range.end <= start || range.start >= end) {
      result.push(range);
      continue;
    }
    if (range.start < start) {
      result.push({ start: range.start, end: start });
    }
    if (range.end > end) {
      result.push({ start: end, end: range.end });
    }
  }
  return result;
}

export function hasOverlappingHighlight(
  existing: readonly HighlightRange[],
  target: HighlightRange,
): boolean {
  const start = Math.max(0, Math.floor(target.start));
  const end = Math.max(0, Math.floor(target.end));
  if (end <= start) return false;
  return existing.some((range) => range.start < end && range.end > start);
}

export function splitTextByHighlights(
  text: string,
  ranges: readonly HighlightRange[] | undefined,
): HighlightedTextPart[] {
  if (!text) return [];
  const normalized = ranges?.length ? normalizeHighlightRanges(ranges, text.length) : [];
  if (normalized.length === 0) {
    return [{ text, highlighted: false, start: 0, end: text.length }];
  }
  const parts: HighlightedTextPart[] = [];
  let cursor = 0;
  for (const range of normalized) {
    if (range.start > cursor) {
      parts.push({
        text: text.slice(cursor, range.start),
        highlighted: false,
        start: cursor,
        end: range.start,
      });
    }
    parts.push({
      text: text.slice(range.start, range.end),
      highlighted: true,
      start: range.start,
      end: range.end,
    });
    cursor = range.end;
  }
  if (cursor < text.length) {
    parts.push({
      text: text.slice(cursor),
      highlighted: false,
      start: cursor,
      end: text.length,
    });
  }
  return parts;
}

export function countQuestionHighlights(map: StemHighlightMap | undefined): number {
  if (!map) return 0;
  let total = 0;
  for (const ranges of Object.values(map)) {
    total += ranges.length;
  }
  return total;
}

function sanitizeStemMap(raw: unknown): StemHighlightMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const valid: StemHighlightMap = {};
  for (const [segmentKey, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!segmentKey || !Array.isArray(list)) continue;
    const normalized = normalizeHighlightRanges(list as HighlightRange[]);
    if (normalized.length > 0) {
      valid[segmentKey] = normalized;
    }
  }
  return valid;
}

export function readHighlightStorage(
  attemptId: string,
  storage?: Pick<Storage, "getItem">,
  userId?: string | null,
): AttemptHighlightStore {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : undefined);
    if (!store) return {};
    const raw = store.getItem(examHighlightsStorageKey(attemptId, userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const valid: AttemptHighlightStore = {};
    for (const [qid, segmentMap] of Object.entries(parsed as Record<string, unknown>)) {
      if (!qid) continue;
      const sanitized = sanitizeStemMap(segmentMap);
      if (Object.keys(sanitized).length > 0) {
        valid[qid] = sanitized;
      }
    }
    return valid;
  } catch {
    return {};
  }
}

export function writeHighlightStorage(
  attemptId: string,
  state: AttemptHighlightStore,
  storage?: Pick<Storage, "setItem" | "removeItem">,
  userId?: string | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.sessionStorage : undefined);
    if (!store) return;
    const key = examHighlightsStorageKey(attemptId, userId);
    const cleaned: AttemptHighlightStore = {};
    for (const [qid, segmentMap] of Object.entries(state)) {
      const sanitized = sanitizeStemMap(segmentMap);
      if (Object.keys(sanitized).length > 0) {
        cleaned[qid] = sanitized;
      }
    }
    if (Object.keys(cleaned).length === 0) {
      store.removeItem(key);
    } else {
      store.setItem(key, JSON.stringify(cleaned));
    }
  } catch {
    // Ignore storage quota or private browsing errors.
  }
}
