import { normalizeCitationMarkers } from "@/lib/chat/citations";
import type { Message } from "./types";

export type Flashcard = {
  title: string;
  body: string;
};

export type FlashcardSegment =
  | { kind: "markdown"; text: string }
  | { kind: "cards"; cards: Flashcard[] };

const FLASHCARD_LINE_RE =
  /^(?:[-*•]|\d+[.)])?\s*(.{2,500}?)\s*::\s*(.{1,1500})$/;
const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^\s*(`{3,}|~{3,})\s*$/;

export function parseFlashcardSegments(text: string): FlashcardSegment[] {
  const segments: FlashcardSegment[] = [];
  let markdownLines: string[] = [];
  let currentCards: Flashcard[] = [];
  let fence: { char: string; len: number } | null = null;

  const flushMarkdown = () => {
    let start = 0;
    while (
      start < markdownLines.length &&
      markdownLines[start].trim().length === 0
    ) {
      start++;
    }
    let end = markdownLines.length;
    while (end > start && markdownLines[end - 1].trim().length === 0) {
      end--;
    }
    if (start < end) {
      segments.push({
        kind: "markdown",
        text: markdownLines.slice(start, end).join("\n"),
      });
    }
    markdownLines = [];
  };

  const flushCards = () => {
    if (currentCards.length > 0) {
      segments.push({ kind: "cards", cards: currentCards });
      currentCards = [];
    }
  };

  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      markdownLines.push(line);
      const closeMatch = FENCE_CLOSE_RE.exec(line);
      if (
        closeMatch &&
        closeMatch[1][0] === fence.char &&
        closeMatch[1].length >= fence.len
      ) {
        fence = null;
      }
      continue;
    }

    const openMatch = FENCE_OPEN_RE.exec(line);
    if (openMatch) {
      const fenceChar = openMatch[1][0];
      const infoString = openMatch[2];
      if (fenceChar !== "`" || !infoString.includes("`")) {
        flushCards();
        fence = { char: fenceChar, len: openMatch[1].length };
        markdownLines.push(line);
        continue;
      }
    }

    if (line.trim().length === 0) {
      markdownLines.push(line);
      continue;
    }

    if (line.trimStart().startsWith("|")) {
      flushCards();
      markdownLines.push(line);
      continue;
    }

    const match = FLASHCARD_LINE_RE.exec(line);
    if (match) {
      flushMarkdown();
      currentCards.push({ title: match[1], body: match[2] });
      continue;
    }

    flushCards();
    markdownLines.push(line);
  }

  flushCards();
  flushMarkdown();
  return segments;
}

export const cardLines = (m: Message): Flashcard[] =>
  parseFlashcardSegments(m.text).flatMap((segment) =>
    segment.kind === "cards" ? segment.cards : [],
  );

const MAX_CARD_SOURCE_EXCERPT_LENGTH = 1000;

export function citationIdsInText(text: string) {
  const ids = new Set<string>();
  const normalized = normalizeCitationMarkers(text);
  for (const match of normalized.matchAll(/\[(S\d+)\]/gi)) {
    ids.add(match[1].toUpperCase());
  }
  return ids;
}

export function cardCitationSources(
  card: { title: string; body: string },
  citations?: Message["citations"],
): { id: string; label: string; href: string; excerpt?: string }[] | undefined {
  if (!citations) return undefined;
  const ids = new Set([
    ...citationIdsInText(card.title),
    ...citationIdsInText(card.body),
  ]);
  return citations
    .filter((citation) => ids.has(citation.id.toUpperCase()))
    .map(({ id, label, href, excerpt }) => {
      const trimmedExcerpt =
        typeof excerpt === "string"
          ? excerpt.trim().slice(0, MAX_CARD_SOURCE_EXCERPT_LENGTH)
          : "";
      return trimmedExcerpt
        ? { id, label, href, excerpt: trimmedExcerpt }
        : { id, label, href };
    });
}
