import type { Message } from "./types";

export const cardLines = (m: Message) =>
  m.text.split("\n").flatMap((line) => {
    const match = /^(?:[-*•]|\d+[.)])?\s*(.{2,500}?)\s*::\s*(.{1,1500})$/.exec(
      line,
    );
    return match ? [{ title: match[1], body: match[2] }] : [];
  });

export function citationIdsInText(text: string) {
  const ids = new Set<string>();
  for (const match of text.matchAll(/\[([^\]]+)\]/g)) {
    for (const part of match[1].split(/[,\s]+/)) {
      if (/^S\d+$/i.test(part)) ids.add(part.toUpperCase());
    }
  }
  return ids;
}

export function cardCitationSources(
  card: { title: string; body: string },
  citations?: Message["citations"],
): { label: string; href: string }[] | undefined {
  if (!citations) return undefined;
  const ids = new Set([
    ...citationIdsInText(card.title),
    ...citationIdsInText(card.body),
  ]);
  return citations
    .filter((citation) => ids.has(citation.id.toUpperCase()))
    .map(({ label, href }) => ({ label, href }));
}
