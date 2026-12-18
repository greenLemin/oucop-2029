const puaSymbolMap: Record<string, string> = {
  "\uF0E9": "↑",
  "\uF0E1": "↑",
  "\uF0AD": "↑",
  "\uF0DD": "↑",
  "\uF0EA": "↓",
  "\uF0E2": "↓",
  "\uF0AF": "↓",
  "\uF0DF": "↓",
  "\uF0E0": "→",
  "\uF0E8": "→",
  "\uF0DE": "⇒",
  "\uF0A7": "•",
  "\uF0B7": "•",
  "\uF0D8": "•",
  "\uF075": "•",
  "\uF076": "•",
  "\uF071": "•",
  "\uF07A": "•",
  "\uF062": "β",
  "\uF06C": "λ",
  "\uF044": "Δ",
  "\uF0A5": "∞",
  "\uF0F2": "∫",
  "\uF0A2": "′",
  "\uF02B": "+",
  "\uF02D": "-",
  "\uF03D": "=",
  "\uF0B4": "×",
  "\uF0D7": "×",
};

export function sanitizeDisplaySnippet(text: string): string {
  return text
    .replace(/[\uE000-\uF8FF\uFFFD]|[\u{F0000}-\u{10FFFF}]/gu, (ch) => puaSymbolMap[ch] ?? "")
    .replace(/\u25A1/g, " ")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]*\n[ \t]*/g, "\n")
    .trim();
}

export type ParsedSourceHref = {
  course: string;
  documentId: string;
  page: number | null;
};

export function parseSourceHref(href: string): ParsedSourceHref | null {
  if (!href) return null;
  try {
    const url = new URL(href, "https://oucop.local");
    if (url.searchParams.get("download") === "1" || url.searchParams.has("figure")) {
      return null;
    }
    const match = /^\/api\/finals\/([^/]+)\/file\/([^/]+)$/.exec(url.pathname);
    if (!match) return null;
    const course = decodeURIComponent(match[1]);
    const documentId = decodeURIComponent(match[2]);
    const pageMatch = /^#page=(\d+)$/i.exec(url.hash);
    const parsedPage = pageMatch ? Number.parseInt(pageMatch[1], 10) : null;
    const page = parsedPage && Number.isInteger(parsedPage) && parsedPage > 0 ? parsedPage : null;
    return { course, documentId, page };
  } catch {
    return null;
  }
}

export const documentKindLabels: Record<string, string> = {
  slide: "Slides",
  handout: "Handout",
  assignment: "Assignment",
  "assignment-key": "Assignment key",
  reference: "Reference",
  case: "Case",
  supplement: "Study pack",
  drugs: "Drug reference",
  exam: "Practice exam",
  "exam-key": "Answer key",
  "scope-guide": "Scope guide",
  "calculation-reference": "Calculation reference",
  "study-guide": "Final exam notes",
};
