import { normalizedQuote } from "./source-quote";
import { ftsWordPattern, normalizeFtsText } from "../fts-query";
import type { CourseData, CoursePage, Document, Source } from "./types";

const ignored = new Set("about again also and are ask been can could course describe explain for from have how identify into like more of on please some than that the their them then there these they this those use very was what when where which who why will with would you your".split(" "));
const fallbackStopwords = new Set([
  ...ignored,
  ..."a am an as at be by do go he hi if in is it me my no of oh ok on or so to up us we".split(" "),
]);
const shortTerms = new Set("af bp c0 ca cl co cp cu dl dr dx ec er fe gi h1 h2 hf hr hs im ir iu iv ka ke kg km la m2 mg mi ml ms na o2 pd pe ph pk po pr qd qt ra rr rx sc sl sq sr t3 t4 tb tx v1 v2 vd vf vt xl xr zn".split(" "));
const genericFollowUpTerms = new Set(
  "actually again another answer break clarify choice compare concept confused continue contrast could detail did different difference doe does don dont down elaborate else equation example explain explanation fast faster first formula give got help hint instead just keep last logic long longer make makes math mean method more next nope not okay one option other part point previous problem question rationale reason reasoning repeat rephrase rest result review right same say second sense short shorter show simple simpler simplify solution solve step stuff sure tell thank thanks thing third through time too try understand walk work yeah yep yes".split(" "),
);
const wordPattern = ftsWordPattern;

export function hasFallbackQueryContent(query: string) {
  const cleaned = query.trim().replace(/^\s*(?:state|list|compare)\s+/i, "");
  if (!cleaned) return false;
  return (cleaned.match(wordPattern) ?? []).some((raw) => {
    const word = normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
    return Boolean(word && !fallbackStopwords.has(word));
  });
}

export function lacksStandaloneDomainTerms(query: string) {
  const terms = askTerms(query);
  if (terms.length === 0) {
    return !hasFallbackQueryContent(query);
  }
  return terms.every((term) => genericFollowUpTerms.has(term));
}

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
  return [...new Set((text.match(wordPattern) ?? []).map(searchTerm).filter(Boolean))];
}

export function ftsTerms(question: string) {
  const cleaned = question.replace(/^\s*(?:state|list|compare)\s+/i, "");
  const terms = new Set((cleaned.match(wordPattern) ?? []).map(normalizeWord).filter(Boolean));
  if (/\b(?:structural|molecular) (?:template|motif|pattern)\b/i.test(question)) terms.add("pharmacophore");
  if (/\bbiosimilar\w*\b/i.test(question) && /\b(?:approved|existing|original) biologic\b/i.test(question)) terms.add("reference");
  return [...terms];
}

export function askTerms(question: string) {
  const terms = new Set(tokens(question.replace(/^\s*(?:state|list|compare)\s+/i, "")));
  if (/\b(?:structural|molecular) (?:template|motif|pattern)\b/i.test(question)) terms.add("pharmacophore");
  if (/\bbiosimilar\w*\b/i.test(question) && /\b(?:approved|existing|original) biologic\b/i.test(question)) terms.add("reference");
  return [...terms];
}

export type TokenSpan = { term: string; start: number; end: number };

export function tokenSpansInCompact(compact: string, allowed?: ReadonlySet<string>): TokenSpan[] {
  const spans: TokenSpan[] = [];
  for (const match of compact.matchAll(wordPattern)) {
    const word = match[0];
    const term = searchTerm(word);
    if (!term || (allowed && !allowed.has(term))) continue;
    const start = match.index;
    spans.push({ term, start, end: start + word.length });
  }
  return spans;
}

export function tokenSpans(text: string, allowed?: ReadonlySet<string>): TokenSpan[] {
  return tokenSpansInCompact(normalizedQuote(text), allowed);
}

export function excerpt(text: string, words: string[], limit = 670) {
  const compact = normalizedQuote(text.replace(/\r/g, ""));
  if (compact.length <= limit) return compact;
  if (limit < 2) return compact.slice(0, Math.max(0, limit));
  const terms = new Set(words);
  const matches = terms.size ? tokenSpansInCompact(compact, terms) : [];
  const lead = Math.min(130, Math.floor(limit / 4));
  const starts = new Set([0]);
  const anchored = new Set<string>();
  for (const match of matches) {
    if (anchored.has(match.term)) continue;
    anchored.add(match.term);
    const start = match.start - lead;
    if (start > 0) starts.add(compact.lastIndexOf(" ", start - 1) + 1);
    if (match.start > 0) starts.add(compact.lastIndexOf(" ", match.start - 1) + 1);
  }
  const candidates = [...starts]
    .map((from, order) => ({ from, order }))
    .sort((a, b) => a.from - b.from);
  const counts = new Map<string, number>();
  let distinct = 0;
  let left = 0;
  let right = 0;
  let best = { from: 0, to: 0, score: -1, order: Number.POSITIVE_INFINITY };
  for (const { from, order } of candidates) {
    const budget = limit - Number(from > 0);
    const end = from + budget - 1;
    const boundary = compact.lastIndexOf(" ", end);
    const to = compact.length - from <= budget ? compact.length : boundary > from ? boundary : end;
    while (right < matches.length && matches[right].end <= to) {
      const term = matches[right].term;
      const prev = counts.get(term) ?? 0;
      counts.set(term, prev + 1);
      if (prev === 0) distinct += 1;
      right += 1;
    }
    while (left < right && matches[left].start < from) {
      const term = matches[left].term;
      const next = (counts.get(term) ?? 1) - 1;
      if (next <= 0) {
        counts.delete(term);
        distinct -= 1;
      } else {
        counts.set(term, next);
      }
      left += 1;
    }
    if (distinct > best.score || (distinct === best.score && order < best.order)) {
      best = { from, to, score: distinct, order };
    }
  }
  return (best.from ? "…" : "") + compact.slice(best.from, best.to) + (best.to < compact.length ? "…" : "");
}

export type Evidence = { id: string; text: string; source: Source };
export type PassageWindow = { text: string; start: number; end: number };

export function overlappingPassageWindows(text: string, limit = 560): { compact: string; passages: PassageWindow[] } {
  const compact = normalizedQuote(text);
  const passages: PassageWindow[] = [];
  let start = 0;
  while (start < compact.length) {
    if (compact.length - start <= limit) {
      const tail = compact.length - limit;
      const boundary = tail > 0 ? compact.indexOf(" ", tail - 1) : -1;
      const from = boundary >= 0 ? boundary + 1 : Math.max(0, tail);
      const to = compact.length;
      passages.push({ text: compact.slice(from, to), start: from, end: to });
      break;
    }
    const boundary = compact.lastIndexOf(" ", start + limit);
    const end = boundary > start ? boundary : start + limit;
    passages.push({ text: compact.slice(start, end), start, end });
    const overlap = Math.floor(limit / 3);
    const next = compact.lastIndexOf(" ", end - overlap);
    start = next > start ? next + 1 : end;
  }
  return { compact, passages };
}

export function overlappingPassages(text: string, limit = 560) {
  return overlappingPassageWindows(text, limit).passages.map(({ text: passage }) => passage);
}

export function findEvidence(
  data: CourseData, query: string, topic?: string, survey = false,
  opts: { maxExcerptChars?: number; includeDocument?: (doc: Document) => boolean; includePage?: (page: CoursePage) => boolean } = {},
): Evidence[] {
  const docs = new Map(data.documents.map((doc) => [doc.id, doc]));
  const words = tokens(query);
  if (!survey && !words.length) return [];
  const objective = data.objectives.find((item) => item.id === topic);
  const group = objective?.topic ?? topic;
  const anchored = new Set(objective?.evidencePages?.map(({ documentId, page }) => documentId + ":" + page));
  const scored = data.pages.flatMap((page) => {
    const doc = docs.get(page.documentId);
    const anchor = anchored.has(page.documentId + ":" + page.page);
    if (!doc || (group && doc.group !== group && !anchor) || doc.kind === "exam" || doc.kind === "exam-key" ||
      opts.includeDocument?.(doc) === false ||
      opts.includePage?.(page) === false ||
      page.text.trim().length < 75) return [];
    const terms = new Set(tokens(page.text));
    const hits = words.reduce((total, word) => total + Number(terms.has(word)), 0);
    if (!survey && words.length && !hits && !anchor) return [];
    const main = doc.kind === "slide" || doc.kind === "drugs";
    // Slide headings identify the subject even when a broad question uses
    // generic words that occur in unrelated body text. Longer queries carry
    // enough context to rely on full-page matches instead.
    const heading = main && words.length <= 3 ? new Set(tokens(page.text.split("\n", 1)[0])) : new Set<string>();
    const headingHits = words.reduce((total, word) => total + Number(heading.has(word)), 0);
    const score = hits * 4 + headingHits * 5 + (main ? 1 : 0) + (survey && main && page.page < 8 ? 1 : 0) + (anchor ? 20 : 0);
    return [{ page, score, doc }];
  }).sort((a, b) => b.score - a.score || a.page.page - b.page.page);
  const chosen: typeof scored = [];
  const cap = survey && !group ? 1 : 3;
  for (const entry of scored) {
    if (chosen.filter((other) => (survey ? other.doc.group === entry.doc.group : other.doc.id === entry.doc.id)).length >= cap) continue;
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
    source: { documentId: doc.id, page: page.page, label: doc.title + " · p. " + page.page },
  }));
}
