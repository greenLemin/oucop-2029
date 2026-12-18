import type { Parent, Root, RootContent } from "mdast";

export type CitationItem = {
  id?: string;
  label: string;
  href: string;
  excerpt?: string;
};

const CITATION_HREF_RE = /^\/(?:api\/(?:finals|chat)\/|chat\/source\/)/;
const COURSE_FILE_RE = /^\/api\/finals\/[^/]+\/file\/[^/?#]+/;
const ATTACHMENT_FILE_RE =
  /^\/(?:api\/finals\/[^/]+\/tutor-chat|api\/chat)\/threads\/[^/]+\/attachments\/[^/?#]+/;

export function isCitationHref(href?: string): href is string {
  return Boolean(href && CITATION_HREF_RE.test(href));
}

export function parseCitationPage(href?: string): number | null {
  if (!href) return null;
  const hashIndex = href.indexOf("#");
  if (hashIndex < 0) return null;
  const match = /(?:^|&)page=(\d+)\b/i.exec(href.slice(hashIndex + 1));
  if (!match) return null;
  const page = Number.parseInt(match[1], 10);
  return Number.isFinite(page) && page > 0 ? page : null;
}

export function stripCitationFragment(href: string): string {
  const hashIndex = href.indexOf("#");
  return hashIndex >= 0 ? href.slice(0, hashIndex) : href;
}

export function isPdfCitation(citation: {
  href: string;
  label?: string;
}): boolean {
  const { href, label } = citation;
  if (!href) return false;
  if (href.startsWith("/chat/source/")) return false;
  if (/[?&]figure=/i.test(href)) return false;
  if (/#t=\d/i.test(href)) return false;
  if (parseCitationPage(href) !== null) return true;
  if (/\.pdf(?:[?#]|$)/i.test(href)) return true;
  if (COURSE_FILE_RE.test(href)) return true;
  if (ATTACHMENT_FILE_RE.test(href) && /\.pdf\b/i.test(label ?? "")) {
    return true;
  }
  return false;
}

function cleanLabelFragment(label: string): string {
  if (!/#page=\d+/i.test(label)) return label.trim();
  return label
    .replace(/#page=\d+\b\s*[,;·•|\-]\s*/gi, "")
    .replace(/\s*(?:[·•|\-,;]\s*)?#page=\d+\b/gi, "")
    .replace(/\(\s*[,;·•|\-]\s*/g, "(")
    .replace(/\s*[,;·•|\-]\s*\)/g, ")")
    .replace(/\s*(?:[·•|\-,;]\s*)?\(\s*\)/g, "")
    .replace(/^\s*[·•|\-,;]+\s*/, "")
    .replace(/\s*[·•|\-,;]+\s*$/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function splitCitationLabel(
  label?: string,
  href?: string,
  fallbackId?: string,
): {
  title: string;
  shortTitle: string;
  page: number | null;
  position: string;
  chipText: string;
} {
  const cleaned = cleanLabelFragment(label ?? "");
  const hrefPage = parseCitationPage(href);
  let title = cleaned;
  let position = "";
  let page = hrefPage;

  const pageMatch = /\s*·\s*p\.?\s*(\d+)\s*$/i.exec(cleaned);
  if (pageMatch) {
    title = cleaned.slice(0, pageMatch.index).trim();
    const labelPage = Number.parseInt(pageMatch[1], 10);
    if (Number.isFinite(labelPage) && labelPage > 0) page = labelPage;
    position = `p. ${page ?? labelPage}`;
  } else {
    const otherMatch = /\s*·\s*(slide\s+\d+|\d+:\d{2}|[^·]+)\s*$/i.exec(
      cleaned,
    );
    if (otherMatch && otherMatch.index > 0) {
      title = cleaned.slice(0, otherMatch.index).trim();
      position = otherMatch[1].trim();
    }
    if (!position && page) {
      position = `p. ${page}`;
    }
  }

  if (!title) {
    title = fallbackId ? `Source ${fallbackId}` : "Course source";
  }

  const shortTitle = title.replace(/\.pdf$/i, "").trim() || title;
  const chipText = position ? `${shortTitle} · ${position}` : shortTitle;

  return { title, shortTitle, page, position, chipText };
}

export function remarkCitationLinks(
  citations: readonly (CitationItem & { id: string })[] = [],
) {
  const citationById = new Map(
    citations
      .filter(({ href }) => isCitationHref(href))
      .map((citation) => [citation.id.toUpperCase(), citation]),
  );

  function replaceReferences(parent: Parent) {
    parent.children = parent.children.flatMap((node): RootContent[] => {
      if (node.type === "text") {
        return node.value
          .split(/(\[S\d+\])/gi)
          .filter(Boolean)
          .map((value) => {
            const id = /^\[(S\d+)\]$/i.exec(value)?.[1];
            const citation = id && citationById.get(id.toUpperCase());
            if (!citation) {
              return { type: "text" as const, value };
            }
            const { chipText } = splitCitationLabel(
              citation.label,
              citation.href,
              citation.id,
            );
            return {
              type: "link" as const,
              url: citation.href,
              title: citation.id,
              children: [{ type: "text" as const, value: chipText }],
            };
          });
      }
      if (
        "children" in node &&
        node.type !== "link" &&
        node.type !== "linkReference"
      ) {
        replaceReferences(node);
      }
      return [node];
    });
  }

  return (tree: Root) => {
    if (citationById.size) replaceReferences(tree);
  };
}
