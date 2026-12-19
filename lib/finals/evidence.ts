import { findDocument } from "./catalog";
import { normalizedQuote } from "./source-quote";
import { ftsWordPattern, normalizeFtsText } from "../fts-query";
import type { CourseData, CoursePage, Document, Source } from "./types";

const ignored = new Set(
  "about again also and are ask been can could course describe explain for from have how identify into like more of on please some than that the their them then there these they this those use very was what when where which who why will with would you your".split(
    " ",
  ),
);
const shortTerms = new Set(
  "bp c0 cl cp er gi h1 h2 hf im ir iv ka ke km mi pd pe ph pk po sc sq v1 v2 vd xr".split(
    " ",
  ),
);
const wordPattern = ftsWordPattern;

function normalizeWord(raw: string) {
  const word = normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
  if (word === "t1/2") return "t1/2";
  if (shortTerms.has(word)) return word;
  return word.length >= 3 && !ignored.has(word) ? word : "";
}

function searchTerm(raw: string) {
  const word = normalizeWord(raw);
  if (!word || word === "t1/2" || shortTerms.has(word)) return word;
  return word.replace(/(?:ing|ed|s)$/, "").replace(/ionic$/, "ion");
}

export function tokens(text: string) {
  return [
    ...new Set((text.match(wordPattern) ?? []).map(searchTerm).filter(Boolean)),
  ];
}

export function ftsTerms(question: string) {
  const cleaned = question.replace(/^\s*(?:state|list|compare)\s+/i, "");
  const terms = new Set(
    (cleaned.match(wordPattern) ?? []).map(normalizeWord).filter(Boolean),
  );
  if (/\b(?:structural|molecular) (?:template|motif|pattern)\b/i.test(question))
    terms.add("pharmacophore");
  if (
    /\bbiosimilar\w*\b/i.test(question) &&
    /\b(?:approved|existing|original) biologic\b/i.test(question)
  )
    terms.add("reference");
  return [...terms];
}

export function askTerms(question: string) {
  const terms = new Set(
    tokens(question.replace(/^\s*(?:state|list|compare)\s+/i, "")),
  );
  if (/\b(?:structural|molecular) (?:template|motif|pattern)\b/i.test(question))
    terms.add("pharmacophore");
  if (
    /\bbiosimilar\w*\b/i.test(question) &&
    /\b(?:approved|existing|original) biologic\b/i.test(question)
  )
    terms.add("reference");
  return [...terms];
}

export function excerpt(text: string, words: string[], limit = 670) {
  const compact = normalizedQuote(text.replace(/\r/g, ""));
  if (compact.length <= limit) return compact;
  if (limit < 2) return compact.slice(0, Math.max(0, limit));
  const terms = new Set(words);
  const matches = terms.size
    ? [...compact.matchAll(wordPattern)].flatMap((match) => {
        const word = match[0];
        const term = searchTerm(word);
        const start = match.index;
        return terms.has(term)
          ? [{ term, start, end: start + word.length }]
          : [];
      })
    : [];
  const lead = Math.min(130, Math.floor(limit / 4));
  const starts = new Set([0]);
  const anchored = new Set<string>();
  for (const match of matches) {
    if (anchored.has(match.term)) continue;
    anchored.add(match.term);
    const start = match.start - lead;
    if (start > 0) starts.add(compact.lastIndexOf(" ", start - 1) + 1);
    if (match.start > 0)
      starts.add(compact.lastIndexOf(" ", match.start - 1) + 1);
  }
  let best = { from: 0, to: 0, score: -1 };
  for (const from of starts) {
    const budget = limit - Number(from > 0);
    const end = from + budget - 1;
    const boundary = compact.lastIndexOf(" ", end);
    const to =
      compact.length - from <= budget
        ? compact.length
        : boundary > from
          ? boundary
          : end;
    const score = new Set(
      matches
        .filter((match) => match.start >= from && match.end <= to)
        .map(({ term }) => term),
    ).size;
    if (score > best.score) best = { from, to, score };
  }
  return (
    (best.from ? "…" : "") +
    compact.slice(best.from, best.to) +
    (best.to < compact.length ? "…" : "")
  );
}

export type Evidence = { id: string; text: string; source: Source };

export function overlappingPassages(text: string, limit = 560) {
  const compact = normalizedQuote(text);
  const passages: string[] = [];
  let start = 0;
  while (start < compact.length) {
    if (compact.length - start <= limit) {
      const tail = compact.length - limit;
      const boundary = tail > 0 ? compact.indexOf(" ", tail - 1) : -1;
      passages.push(
        compact.slice(boundary >= 0 ? boundary + 1 : Math.max(0, tail)),
      );
      break;
    }
    const boundary = compact.lastIndexOf(" ", start + limit);
    const end = boundary > start ? boundary : start + limit;
    passages.push(compact.slice(start, end));
    const overlap = Math.floor(limit / 3);
    const next = compact.lastIndexOf(" ", end - overlap);
    start = next > start ? next + 1 : end;
  }
  return passages;
}

export function findEvidence(
  data: CourseData,
  query: string,
  topic?: string,
  survey = false,
  opts: {
    maxExcerptChars?: number;
    includeDocument?: (doc: Document) => boolean;
    includePage?: (page: CoursePage) => boolean;
  } = {},
): Evidence[] {
  const docs = new Map(data.documents.map((doc) => [doc.id, doc]));
  const words = tokens(query);
  if (!survey && !words.length) return [];
  const objective = data.objectives.find((item) => item.id === topic);
  const group = objective?.topic ?? topic;
  const anchored = new Set(
    objective?.evidencePages?.map(
      ({ documentId, page }) => documentId + ":" + page,
    ),
  );
  const scored = data.pages
    .flatMap((page) => {
      const doc = docs.get(page.documentId);
      const anchor = anchored.has(page.documentId + ":" + page.page);
      if (
        !doc ||
        (group && doc.group !== group && !anchor) ||
        doc.kind === "exam" ||
        doc.kind === "exam-key" ||
        opts.includeDocument?.(doc) === false ||
        opts.includePage?.(page) === false ||
        page.text.trim().length < 75
      )
        return [];
      const terms = new Set(tokens(page.text));
      const hits = words.reduce(
        (total, word) => total + Number(terms.has(word)),
        0,
      );
      if (!survey && words.length && !hits && !anchor) return [];
      const main = doc.kind === "slide" || doc.kind === "drugs";
      // Slide headings identify the subject even when a broad question uses
      // generic words that occur in unrelated body text. Longer queries carry
      // enough context to rely on full-page matches instead.
      const heading =
        main && words.length <= 3
          ? new Set(tokens(page.text.split("\n", 1)[0]))
          : new Set<string>();
      const headingHits = words.reduce(
        (total, word) => total + Number(heading.has(word)),
        0,
      );
      const score =
        hits * 4 +
        headingHits * 5 +
        (main ? 1 : 0) +
        (survey && main && page.page < 8 ? 1 : 0) +
        (anchor ? 20 : 0);
      return [{ page, score, doc }];
    })
    .sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  const chosen: typeof scored = [];
  const cap = survey && !group ? 1 : 3;
  for (const entry of scored) {
    if (
      chosen.filter((other) =>
        survey
          ? other.doc.group === entry.doc.group
          : other.doc.id === entry.doc.id,
      ).length >= cap
    )
      continue;
    chosen.push(entry);
    if (chosen.length === 6) break;
  }
  if (group && chosen.length < 3 && survey) {
    for (const entry of scored) {
      if (chosen.includes(entry)) continue;
      chosen.push(entry);
      if (chosen.length === 5) break;
    }
  }
  return chosen.map(({ page, doc }, index) => ({
    id: "S" + (index + 1),
    text: excerpt(page.text, words, opts.maxExcerptChars),
    source: {
      documentId: doc.id,
      page: page.page,
      label: doc.title + " · p. " + page.page,
    },
  }));
}

export function lookupMaterial(
  data: CourseData,
  documentId: string,
  page: number,
) {
  const document = findDocument(data, documentId);
  const found: CoursePage | undefined = data.pages.find(
    (item) => item.documentId === documentId && item.page === page,
  );
  if (!document || !found) return null;
  return { text: excerpt(found.text, [], 1450), title: document.title };
}
