export const CORPUS_PURPOSES = [
  "teaching",
  "reference",
  "formula",
  "practice",
  "key",
  "noncontent",
] as const;

export type CorpusPurpose = (typeof CORPUS_PURPOSES)[number];

const ignored = new Set(
  "about again also and are ask been can could course describe explain for from have how identify into like more of on please some than that the their them then there these they this those use very was what when where which who why will with would you your".split(" "),
);
const shortTerms = new Set("cl er h1 h2 im ir iv ka ke km pk pd po sc vd xr".split(" "));
export const wordPattern = /[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu;

export function searchTerm(raw: string): string {
  const word = raw.normalize("NFKC").toLowerCase();
  if (shortTerms.has(word)) return word;
  return word.length >= 3 && !ignored.has(word)
    ? word.replace(/(?:ing|ed|s)$/, "").replace(/ionic$/, "ion")
    : "";
}

export function tokens(text: string): string[] {
  return [...new Set((text.match(wordPattern) ?? []).map(searchTerm).filter(Boolean))];
}

export function askTerms(question: string): string[] {
  const terms = new Set(tokens(question.replace(/^\s*(?:state|list|compare)\s+/i, "")));
  if (/\b(?:structural|molecular) (?:template|motif|pattern)\b/i.test(question)) terms.add("pharmacophore");
  if (/\bbiosimilar\w*\b/i.test(question) && /\b(?:approved|existing|original) biologic\b/i.test(question)) {
    terms.add("reference");
  }
  return [...terms];
}

export function lexicalIndexKey(course: string, revision: string): string {
  return `finals/${course}/index/${revision}.json`;
}

export type CompactPageTuple = [docIdx: number, page: number, purposeIdx: number, hasText: 0 | 1];

export type CompactIndexArtifact = {
  version: 1;
  course: string;
  revision: string;
  manifest: string;
  documents: number;
  docIds: string[];
  purposes: readonly CorpusPurpose[];
  pages: CompactPageTuple[];
  frequencies: Record<string, number>;
  postings: Record<string, number[]>;
  headPostings: Record<string, number[]>;
};

export type CompactIndex = {
  course: string;
  revision: string;
  manifest: string;
  documents: number;
  pageCount: number;
  docIds: string[];
  pageDoc: Uint16Array;
  pageNum: Uint16Array;
  pageFlags: Uint8Array;
  postingPool: Uint16Array;
  terms: Map<string, number>;
  headPool: Uint16Array;
  headTerms: Map<string, number>;
  estimatedBytes: number;
};

export type BuildIndexInput = {
  course: string;
  revision: string;
  manifest: string;
  documents: number;
  pages: ReadonlyArray<{
    documentId: string;
    page: number;
    purpose: string;
    text: string;
  }>;
};

const SPAN_STRIDE = 65_536;
const PURPOSE_INDEX = new Map<string, number>(CORPUS_PURPOSES.map((p, i) => [p, i]));

function deltaEncode(sorted: number[]): number[] {
  const out = new Array<number>(sorted.length);
  let prev = 0;
  for (let i = 0; i < sorted.length; i++) {
    out[i] = sorted[i] - prev;
    prev = sorted[i];
  }
  return out;
}

export function buildCompactIndexArtifact(input: BuildIndexInput): CompactIndexArtifact {
  const sortedPages = [...input.pages].sort((a, b) =>
    a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : a.page - b.page,
  );
  const docIds: string[] = [];
  const docMap = new Map<string, number>();
  const pages: CompactPageTuple[] = new Array(sortedPages.length);
  const rawPostings = new Map<string, number[]>();
  const rawHeadPostings = new Map<string, number[]>();

  for (let i = 0; i < sortedPages.length; i++) {
    const entry = sortedPages[i];
    let docIdx = docMap.get(entry.documentId);
    if (docIdx === undefined) {
      docIdx = docIds.length;
      docIds.push(entry.documentId);
      docMap.set(entry.documentId, docIdx);
    }
    const purposeIdx = PURPOSE_INDEX.get(entry.purpose) ?? 0;
    const hasText: 0 | 1 = entry.text.trim().length > 0 ? 1 : 0;
    pages[i] = [docIdx, entry.page, purposeIdx, hasText];

    if (!hasText) continue;

    const pageTerms = tokens(entry.text);
    for (let j = 0; j < pageTerms.length; j++) {
      const term = pageTerms[j];
      let list = rawPostings.get(term);
      if (!list) {
        list = [];
        rawPostings.set(term, list);
      }
      list.push(i);
    }

    const headSlice = entry.text.slice(0, 48);
    const headLower = headSlice.toLowerCase();
    const headTokens = tokens(headSlice);
    for (let j = 0; j < headTokens.length; j++) {
      const term = headTokens[j];
      if (term.length > 4 && headLower.includes(term)) {
        let list = rawHeadPostings.get(term);
        if (!list) {
          list = [];
          rawHeadPostings.set(term, list);
        }
        list.push(i);
      }
    }
  }

  const frequencies: Record<string, number> = Object.create(null);
  const postings: Record<string, number[]> = Object.create(null);
  for (const [term, list] of rawPostings) {
    frequencies[term] = list.length;
    postings[term] = deltaEncode(list);
  }

  const headPostings: Record<string, number[]> = Object.create(null);
  for (const [term, list] of rawHeadPostings) {
    headPostings[term] = deltaEncode(list);
  }

  return {
    version: 1,
    course: input.course,
    revision: input.revision,
    manifest: input.manifest,
    documents: input.documents,
    docIds,
    purposes: CORPUS_PURPOSES,
    pages,
    frequencies,
    postings,
    headPostings,
  };
}

export function serializeCompactIndex(artifact: CompactIndexArtifact): string {
  return JSON.stringify(artifact);
}

export function isCompactIndexArtifact(value: unknown): value is CompactIndexArtifact {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    obj.version === 1 &&
    typeof obj.course === "string" &&
    typeof obj.revision === "string" &&
    typeof obj.manifest === "string" &&
    typeof obj.documents === "number" &&
    Array.isArray(obj.docIds) &&
    Array.isArray(obj.pages) &&
    Boolean(obj.postings && typeof obj.postings === "object")
  );
}

function decodePostingMap(record: Record<string, number[]> | undefined): {
  pool: Uint16Array;
  map: Map<string, number>;
  termCharBytes: number;
} {
  if (!record) return { pool: new Uint16Array(0), map: new Map(), termCharBytes: 0 };
  const entries = Object.entries(record);
  let total = 0;
  let termCharBytes = 0;
  for (let i = 0; i < entries.length; i++) {
    const [term, deltas] = entries[i];
    if (Array.isArray(deltas) && deltas.length > 0) {
      total += deltas.length;
      termCharBytes += term.length * 2;
    }
  }
  const pool = new Uint16Array(total);
  const map = new Map<string, number>();
  let offset = 0;
  for (let i = 0; i < entries.length; i++) {
    const [term, deltas] = entries[i];
    if (!Array.isArray(deltas) || deltas.length === 0) continue;
    let ordinal = 0;
    for (let j = 0; j < deltas.length; j++) {
      ordinal += deltas[j];
      pool[offset + j] = ordinal;
    }
    map.set(term, offset * SPAN_STRIDE + deltas.length);
    offset += deltas.length;
  }
  return { pool, map, termCharBytes };
}

export function decodeCompactIndex(artifact: CompactIndexArtifact): CompactIndex {
  const pageCount = artifact.pages.length;
  const pageDoc = new Uint16Array(pageCount);
  const pageNum = new Uint16Array(pageCount);
  const pageFlags = new Uint8Array(pageCount);

  for (let i = 0; i < pageCount; i++) {
    const [docIdx, page, purposeIdx, hasText] = artifact.pages[i];
    pageDoc[i] = docIdx;
    pageNum[i] = page;
    pageFlags[i] = (purposeIdx & 0x07) | (hasText ? 0x08 : 0);
  }

  const main = decodePostingMap(artifact.postings);
  const head = decodePostingMap(artifact.headPostings);
  const docIdBytes = artifact.docIds.reduce((sum, id) => sum + 40 + id.length * 2, 0);

  // Conservative V8 heap estimate: typed array buffers + string bytes + Map entry slots (~56B/entry).
  const estimatedBytes =
    4096 +
    docIdBytes +
    pageDoc.byteLength +
    pageNum.byteLength +
    pageFlags.byteLength +
    main.pool.byteLength +
    main.termCharBytes +
    main.map.size * 56 +
    head.pool.byteLength +
    head.termCharBytes +
    head.map.size * 56;

  return {
    course: artifact.course,
    revision: artifact.revision,
    manifest: artifact.manifest,
    documents: artifact.documents,
    pageCount,
    docIds: artifact.docIds,
    pageDoc,
    pageNum,
    pageFlags,
    postingPool: main.pool,
    terms: main.map,
    headPool: head.pool,
    headTerms: head.map,
    estimatedBytes,
  };
}

export function buildCompactIndex(input: BuildIndexInput): CompactIndex {
  return decodeCompactIndex(buildCompactIndexArtifact(input));
}

export function pageDocumentId(index: CompactIndex, ordinal: number): string {
  return index.docIds[index.pageDoc[ordinal]];
}

export function pageNumber(index: CompactIndex, ordinal: number): number {
  return index.pageNum[ordinal];
}

export function pagePurpose(index: CompactIndex, ordinal: number): CorpusPurpose {
  return CORPUS_PURPOSES[index.pageFlags[ordinal] & 0x07] ?? "teaching";
}

export function pageHasText(index: CompactIndex, ordinal: number): boolean {
  return (index.pageFlags[ordinal] & 0x08) !== 0;
}

export function termFrequency(index: CompactIndex, term: string): number {
  const span = index.terms.get(term);
  return span === undefined ? 0 : span % SPAN_STRIDE;
}

export function forEachPosting(
  index: CompactIndex,
  term: string,
  fn: (ordinal: number) => void,
): number {
  const span = index.terms.get(term);
  if (span === undefined) return 0;
  const length = span % SPAN_STRIDE;
  const offset = (span - length) / SPAN_STRIDE;
  const pool = index.postingPool;
  for (let i = 0; i < length; i++) fn(pool[offset + i]);
  return length;
}

export function forEachHeadPosting(
  index: CompactIndex,
  term: string,
  fn: (ordinal: number) => void,
): number {
  const span = index.headTerms.get(term);
  if (span === undefined) return 0;
  const length = span % SPAN_STRIDE;
  const offset = (span - length) / SPAN_STRIDE;
  const pool = index.headPool;
  for (let i = 0; i < length; i++) fn(pool[offset + i]);
  return length;
}

export function pageHasTerm(index: CompactIndex, term: string, ordinal: number): boolean {
  const span = index.terms.get(term);
  if (span === undefined) return false;
  const length = span % SPAN_STRIDE;
  const offset = (span - length) / SPAN_STRIDE;
  const pool = index.postingPool;
  let lo = offset;
  let hi = offset + length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = pool[mid];
    if (val === ordinal) return true;
    if (val < ordinal) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

type CacheEntry = {
  index: CompactIndex;
  bytes: number;
  until: number;
};

export type CompactIndexCacheStats = {
  hits: number;
  misses: number;
  evictions: number;
  entries: number;
  bytes: number;
  maxBytes: number;
};

export class CompactIndexCache {
  private readonly map = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private readonly maxBytes: number;
  private readonly ttlMs: number;

  constructor(maxBytes = 12 * 1024 * 1024, ttlMs = 60_000) {
    this.maxBytes = maxBytes;
    this.ttlMs = ttlMs;
  }

  get(course: string, manifest?: string, currentRevision?: string, now = Date.now()): CompactIndex | null {
    const entry = this.map.get(course);
    if (!entry) {
      this.misses++;
      return null;
    }
    const manifestOk = !manifest || entry.index.manifest === manifest;
    const revisionOk = currentRevision
      ? entry.index.revision === currentRevision
      : entry.until > now;
    if (!manifestOk || !revisionOk) {
      this.misses++;
      return null;
    }
    // Promote to MRU and refresh TTL if revision was explicitly verified.
    this.map.delete(course);
    if (currentRevision) entry.until = now + this.ttlMs;
    this.map.set(course, entry);
    this.hits++;
    return entry.index;
  }

  peek(course: string, manifest?: string, revision?: string, now = Date.now()): CompactIndex | null {
    const entry = this.map.get(course);
    if (!entry) return null;
    if (manifest && entry.index.manifest !== manifest) return null;
    if (revision && entry.index.revision !== revision) return null;
    this.map.delete(course);
    entry.until = now + this.ttlMs;
    this.map.set(course, entry);
    return entry.index;
  }

  set(course: string, index: CompactIndex, now = Date.now()): void {
    const bytes = index.estimatedBytes;
    const existing = this.map.get(course);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(course);
    }

    // Evict expired entries first when over budget.
    if (this.totalBytes + bytes > this.maxBytes) {
      for (const [key, entry] of this.map) {
        if (entry.until <= now) {
          this.totalBytes -= entry.bytes;
          this.map.delete(key);
          this.evictions++;
        }
      }
    }

    // Evict LRU entries (front of Map) until within byte budget.
    while (this.totalBytes + bytes > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = this.map.get(oldestKey)!;
      this.totalBytes -= oldest.bytes;
      this.map.delete(oldestKey);
      this.evictions++;
    }

    if (bytes <= this.maxBytes) {
      this.map.set(course, { index, bytes, until: now + this.ttlMs });
      this.totalBytes += bytes;
    }
  }

  delete(course: string): void {
    const existing = this.map.get(course);
    if (existing) {
      this.totalBytes -= existing.bytes;
      this.map.delete(course);
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }

  stats(): CompactIndexCacheStats {
    return {
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      entries: this.map.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }
}
