import { normalizedQuote } from "./source-quote";
import { canonicalPharmacyWord, isDoseTerm, pharmacyAliases, pharmacyShortTerms, pharmacyVariants, protectedPharmacyTerms, type Lexeme } from "./pharmacy-terms";
import { ftsWordPattern, normalizeFtsText } from "../fts-query";
import type { CourseData, CoursePage, Document, Source } from "./types";

const ignored = new Set("about again also and are ask been can could course describe explain for from have how identify into like more of on please some than that the their them then there these they this those use very was what when where which who why will with would you your".split(" "));
const fallbackStopwords = new Set([
  ...ignored,
  ..."a am an as at be by do go he hi if in is it me my no of oh ok on or so to up us we".split(" "),
]);
const shortTerms = new Set("af bp c0 ca cl co cp cu dl dr dx ec er fe gi h1 h2 hf hr hs im ir iu iv ka ke kg km la m2 mg mi ml ms na o2 pd pe ph pk po pr qd qt ra rr rx sc sl sq sr t3 t4 tb tx v1 v2 vd vf vt xl xr zn".split(" ").concat(pharmacyShortTerms));
const wordPattern = ftsWordPattern;

export function hasFallbackQueryContent(query: string) {
  const cleaned = query.trim().replace(/^\s*(?:state|list|compare)\s+/i, "");
  if (!cleaned) return false;
  return (cleaned.match(wordPattern) ?? []).some((raw) => {
    const word = normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
    return Boolean(word && !fallbackStopwords.has(word));
  });
}

function foldWord(raw: string) {
  return normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
}

function keepWord(word: string) {
  if (word === "t1/2") return "t1/2";
  if (shortTerms.has(word)) return word;
  return word.length >= 3 && !ignored.has(word) ? word : "";
}

function normalizeWord(raw: string) {
  return keepWord(foldWord(raw));
}

function searchTerm(word: string) {
  const kept = keepWord(word);
  if (!kept || kept.startsWith("t1/2") || shortTerms.has(kept) || protectedPharmacyTerms.has(kept) || isDoseTerm(kept)) return kept;
  return kept.replace(/(?:ing|ed|s)$/, "").replace(/ionic$/, "ion");
}

function aliasTerm(word: string) {
  return word === "ng" ? word : searchTerm(word);
}

function lexemes(text: string) {
  const found: Lexeme[] = [];
  for (const match of text.matchAll(wordPattern)) {
    found.push({ word: foldWord(match[0]), start: match.index, end: match.index + match[0].length });
  }
  return found;
}

export function tokens(text: string) {
  const found = lexemes(text);
  const aliases = pharmacyAliases(text, found).sort((a, b) => a.start - b.start);
  const terms = new Set<string>();
  let next = 0;
  // Keep aliases beside their source word so bounded query lists retain them.
  for (const { word, end } of found) {
    const term = searchTerm(word);
    if (term) terms.add(term);
    while (next < aliases.length && aliases[next].end <= end) {
      const alias = aliasTerm(aliases[next++].word);
      if (alias) terms.add(alias);
    }
  }
  for (; next < aliases.length; next++) {
    const alias = aliasTerm(aliases[next].word);
    if (alias) terms.add(alias);
  }
  return [...terms];
}

/** Alternate spellings for the SQL candidate search. Kept separate from
 * ftsTerms so exam generation and other callers keep their exact queries. */
export function workspaceFtsTerms(question: string, limit = 16) {
  const base = ftsTerms(question);
  const extra = new Set<string>();
  for (const alias of pharmacyAliases(question, lexemes(question))) {
    if (!isDoseTerm(alias.word) && keepWord(alias.word) && !base.includes(alias.word)) extra.add(alias.word);
    for (const variant of pharmacyVariants(alias.word)) if (!base.includes(variant)) extra.add(variant);
  }
  for (const term of base) for (const variant of pharmacyVariants(term)) if (!base.includes(variant)) extra.add(variant);
  const added = [...extra].slice(0, 4);
  return [...base.slice(0, Math.max(0, limit - added.length)), ...added];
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

export function excerpt(text: string, words: string[], limit = 670) {
  const compact = normalizedQuote(text.replace(/\r/g, ""));
  if (compact.length <= limit) return compact;
  if (limit < 2) return compact.slice(0, Math.max(0, limit));
  const terms = new Set(words);
  const matches: { term: string; start: number; end: number }[] = [];
  if (terms.size) {
    const found = lexemes(compact);
    for (const { word, start, end } of found) {
      const term = searchTerm(word);
      if (!term || !terms.has(term)) continue;
      const canonical = canonicalPharmacyWord(word);
      matches.push({ term: canonical === word ? term : aliasTerm(canonical) || term, start, end });
    }
    for (const alias of pharmacyAliases(compact, found)) {
      const term = aliasTerm(alias.word);
      if (term && terms.has(term)) matches.push({ term, start: alias.start, end: alias.end });
    }
    matches.sort((a, b) => a.start - b.start);
  }
  const lead = Math.min(130, Math.floor(limit / 4));
  const starts = new Set([0]);
  const anchored = new Map<string, number>();
  for (const match of matches) {
    const seen = anchored.get(match.term) ?? 0;
    if (seen >= 6 || (seen > 0 && starts.size > 96)) continue;
    anchored.set(match.term, seen + 1);
    const start = match.start - lead;
    if (start > 0) starts.add(compact.lastIndexOf(" ", start - 1) + 1);
    if (match.start > 0) starts.add(compact.lastIndexOf(" ", match.start - 1) + 1);
  }
  let best = { from: 0, to: 0, score: -1 };
  for (const from of starts) {
    const budget = limit - Number(from > 0);
    const end = from + budget - 1;
    const boundary = compact.lastIndexOf(" ", end);
    const to = compact.length - from <= budget ? compact.length : boundary > from ? boundary : end;
    const covered = new Set(matches.filter((match) => match.start >= from && match.end <= to).map(({ term }) => term));
    let score = 0;
    for (const term of covered) score += isDoseTerm(term) ? 1 : 3;
    if (score > best.score) best = { from, to, score };
  }
  return (best.from ? "…" : "") + compact.slice(best.from, best.to) + (best.to < compact.length ? "…" : "");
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
      passages.push(compact.slice(boundary >= 0 ? boundary + 1 : Math.max(0, tail)));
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
