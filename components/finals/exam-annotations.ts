"use client";

import type { Choice } from "@/lib/finals/types";

export type StemHighlight = {
  block: number;
  start: number;
  end: number;
};

export type QuestionMarks = {
  highlights: StemHighlight[];
  struck: Choice[];
};

const EMPTY_MARKS: QuestionMarks = { highlights: [], struck: [] };
const STORAGE_PREFIX = "exam-marks:v1";

export function marksStorageKey(attemptId: string, questionId: string): string {
  return `${STORAGE_PREFIX}:${attemptId}:${questionId}`;
}

export function loadQuestionMarks(attemptId: string, questionId: string): QuestionMarks {
  if (typeof window === "undefined") return EMPTY_MARKS;
  try {
    const raw = window.localStorage.getItem(marksStorageKey(attemptId, questionId));
    if (!raw) return EMPTY_MARKS;
    const parsed = JSON.parse(raw) as Partial<QuestionMarks>;
    const highlights = Array.isArray(parsed.highlights)
      ? parsed.highlights.filter(
          (item): item is StemHighlight =>
            Boolean(item) &&
            typeof item.block === "number" &&
            typeof item.start === "number" &&
            typeof item.end === "number" &&
            item.end > item.start &&
            item.start >= 0,
        )
      : [];
    const struck = Array.isArray(parsed.struck)
      ? parsed.struck.filter((c): c is Choice => c === "A" || c === "B" || c === "C" || c === "D" || c === "E")
      : [];
    return { highlights, struck };
  } catch {
    return EMPTY_MARKS;
  }
}

export function saveQuestionMarks(attemptId: string, questionId: string, marks: QuestionMarks): void {
  if (typeof window === "undefined") return;
  try {
    const key = marksStorageKey(attemptId, questionId);
    if (!marks.highlights.length && !marks.struck.length) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(marks));
    }
  } catch {
    // Ignore quota or storage unavailability errors cleanly.
  }
}

export function normalizeBlockRanges(ranges: { start: number; end: number }[]): { start: number; end: number }[] {
  const valid = ranges
    .filter((r) => r.end > r.start && r.start >= 0)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: { start: number; end: number }[] = [];
  for (const r of valid) {
    const last = merged.at(-1);
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }
  return merged;
}

/**
 * Toggles a highlight range within a specific stem block:
 * - If the range is already completely covered by existing highlights, carves it out (un-highlights).
 * - Otherwise merges it with existing highlights in that block.
 */
export function toggleHighlightRange(
  existing: StemHighlight[],
  block: number,
  start: number,
  end: number,
): StemHighlight[] {
  if (end <= start || start < 0) return existing;
  const others = existing.filter((h) => h.block !== block);
  const current = normalizeBlockRanges(existing.filter((h) => h.block === block));

  const fullyCovered = current.some((r) => r.start <= start && r.end >= end);
  let nextBlock: { start: number; end: number }[];
  if (fullyCovered) {
    nextBlock = [];
    for (const r of current) {
      if (r.end <= start || r.start >= end) {
        nextBlock.push(r);
      } else {
        if (r.start < start) nextBlock.push({ start: r.start, end: start });
        if (r.end > end) nextBlock.push({ start: end, end: r.end });
      }
    }
  } else {
    nextBlock = normalizeBlockRanges([...current, { start, end }]);
  }

  return [...others, ...nextBlock.map((r) => ({ block, start: r.start, end: r.end }))];
}

export function toggleStruckChoice(existing: Choice[], choice: Choice): Choice[] {
  return existing.includes(choice)
    ? existing.filter((c) => c !== choice)
    : [...existing, choice];
}

export type TextSegment = {
  text: string;
  highlighted: boolean;
  start: number;
  end: number;
};

export function splitBlockSegments(text: string, highlights: StemHighlight[], block: number): TextSegment[] {
  const ranges = normalizeBlockRanges(
    highlights
      .filter((h) => h.block === block)
      .map((h) => ({ start: Math.max(0, Math.min(text.length, h.start)), end: Math.max(0, Math.min(text.length, h.end)) })),
  );
  if (!ranges.length) return [{ text, highlighted: false, start: 0, end: text.length }];

  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const r of ranges) {
    if (r.start > cursor) {
      segments.push({ text: text.slice(cursor, r.start), highlighted: false, start: cursor, end: r.start });
    }
    segments.push({ text: text.slice(r.start, r.end), highlighted: true, start: r.start, end: r.end });
    cursor = r.end;
  }
  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), highlighted: false, start: cursor, end: text.length });
  }
  return segments;
}
