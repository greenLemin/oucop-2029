import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import type { CourseData } from "../lib/finals/types";
import { normalizedQuote } from "../lib/finals/source-quote";
import { ftsWordPattern, normalizeFtsText } from "../lib/fts-query";

const mockGlobal = globalThis as Record<string, unknown> & {
  __tokensCalls?: number;
  __mockManifest?: string;
  __mockRevision?: string;
  __mockSearchRows?: {
    document_id: string;
    page: number;
    purpose: string;
    body: string;
    score: number;
  }[];
};

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith("/db/index.ts")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export const study = {};
          export const database = () => ({
            from(table) {
              const builder = {
                select() { return builder; },
                eq() { return builder; },
                in() { return builder; },
                abortSignal() { return builder; },
                maybeSingle() {
                  if (table === "courses") {
                    return Promise.resolve({
                      data: {
                        manifest: globalThis.__mockManifest,
                        revision: globalThis.__mockRevision ?? "rev-1",
                      },
                      error: null,
                    });
                  }
                  return Promise.resolve({ data: null, error: null });
                },
                then(resolve, reject) {
                  if (table === "courses") {
                    return Promise.resolve({
                      data: [
                        {
                          id: "perf-test",
                          manifest: globalThis.__mockManifest,
                          revision: globalThis.__mockRevision ?? "rev-1",
                        },
                      ],
                      error: null,
                    }).then(resolve, reject);
                  }
                  return Promise.resolve({ data: [], error: null }).then(resolve, reject);
                },
              };
              return builder;
            },
            rpc(name) {
              const run = () => {
                if (name === "search_course_pages") {
                  return Promise.resolve({
                    data: globalThis.__mockSearchRows ?? [],
                    error: null,
                  });
                }
                return Promise.resolve({ data: [], error: null });
              };
              const builder = {
                abortSignal() { return builder; },
                then(resolve, reject) { return run().then(resolve, reject); },
              };
              return builder;
            },
          });
        `,
      };
    }

    const result = nextLoad(url, context);
    if (url.endsWith("/lib/finals/evidence.ts") && result.source) {
      const sourceText =
        typeof result.source === "string"
          ? result.source
          : Buffer.from(result.source as Uint8Array).toString("utf8");
      const patched = sourceText.replace(
        /function tokens\(([^)]*)\)\s*\{/,
        "function tokens($1) { globalThis.__tokensCalls = (globalThis.__tokensCalls ?? 0) + 1;",
      );
      if (patched !== sourceText) {
        return { ...result, source: patched };
      }
    }
    return result;
  },
});

const evidenceMod = await import("../lib/finals/evidence");
const corpusMod = await import("../lib/finals/corpus");

const COURSE_FILES = [
  "pharmaceutical-biotechnology.json",
  "pharmaceutical-care-i-health-module.json",
  "pharmacokinetics.json",
  "pharmacy-practice-iii.json",
  "principles-of-drug-action-ii.json",
  "public-health-policy.json",
];

const courses: { id: string; data: CourseData }[] = [];
for (const file of COURSE_FILES) {
  const raw = await readFile(new URL(`../data/${file}`, import.meta.url), "utf8");
  courses.push({ id: file.replace(/\.json$/, ""), data: JSON.parse(raw) as CourseData });
}

// ---------------------------------------------------------------------------
// 1. manifestDigest WeakMap memoization, mutation invalidation, error eviction
// ---------------------------------------------------------------------------
let digestCalls = 0;
let failNextDigest = false;
const originalDigest = crypto.subtle.digest.bind(crypto.subtle);
Object.defineProperty(crypto.subtle, "digest", {
  configurable: true,
  value: (...args: Parameters<typeof crypto.subtle.digest>) => {
    digestCalls += 1;
    if (failNextDigest) {
      failNextDigest = false;
      return Promise.reject(new Error("transient subtle.digest failure"));
    }
    return originalDigest(...args);
  },
});

try {
  // Cold call once per course
  const firstDigests = await Promise.all(courses.map(({ data }) => corpusMod.manifestDigest(data)));
  assert.equal(digestCalls, courses.length, "Cold manifestDigest should hash each course once");

  // Warm calls across all 6 courses should not invoke crypto.subtle.digest again
  for (let i = 0; i < 20; i += 1) {
    const warmDigests = await Promise.all(courses.map(({ data }) => corpusMod.manifestDigest(data)));
    assert.deepEqual(warmDigests, firstDigests, "Cached manifestDigest must return identical digests");
  }
  assert.equal(
    digestCalls,
    courses.length,
    "Repeated manifestDigest calls on unchanged CourseData must not re-hash",
  );

  // Guard against mutated data.documents reference and length
  const mutableCourse: CourseData = {
    ...courses[0].data,
    documents: [...courses[0].data.documents],
  };
  const d1 = await corpusMod.manifestDigest(mutableCourse);
  const callsAfterD1 = digestCalls;
  const d1Cached = await corpusMod.manifestDigest(mutableCourse);
  assert.equal(d1Cached, d1);
  assert.equal(digestCalls, callsAfterD1, "Unchanged cloned CourseData should hit cache");

  // In-place length mutation (push)
  mutableCourse.documents.push({
    ...mutableCourse.documents[0],
    id: "synthetic-extra-doc",
    sha256: "0".repeat(64),
    pages: 1,
  });
  const d2 = await corpusMod.manifestDigest(mutableCourse);
  assert.equal(digestCalls, callsAfterD1 + 1, "Mutating documents.length must invalidate cache");
  assert.notEqual(d2, d1, "Digest must reflect added document");

  // Replacing documents array reference with same length
  mutableCourse.documents = mutableCourse.documents.map((doc, idx) =>
    idx === 0 ? { ...doc, sha256: "f".repeat(64) } : doc,
  );
  const d3 = await corpusMod.manifestDigest(mutableCourse);
  assert.equal(digestCalls, callsAfterD1 + 2, "Replacing documents reference must invalidate cache");
  assert.notEqual(d3, d2, "Digest must reflect replaced documents array");

  // Evict rejected promise on error so subsequent call retries
  const retryCourse: CourseData = {
    ...courses[1].data,
    documents: [...courses[1].data.documents],
  };
  failNextDigest = true;
  await assert.rejects(
    () => corpusMod.manifestDigest(retryCourse),
    /transient subtle\.digest failure/,
    "manifestDigest should surface subtle.digest rejection",
  );
  const recovered = await corpusMod.manifestDigest(retryCourse);
  assert.equal(recovered, firstDigests[1], "Subsequent manifestDigest call should retry and succeed");
} finally {
  Object.defineProperty(crypto.subtle, "digest", {
    configurable: true,
    value: originalDigest,
  });
}

// ---------------------------------------------------------------------------
// 2. tokenSpans & overlappingPassageWindows invariants
// ---------------------------------------------------------------------------
const sampleLongPages = courses
  .flatMap(({ data }) => data.pages)
  .sort((a, b) => b.text.length - a.text.length)
  .slice(0, 12);

for (const page of sampleLongPages) {
  const spans = evidenceMod.tokenSpans(page.text);
  const compact = normalizedQuote(page.text);
  for (let i = 0; i < spans.length; i += 1) {
    const span = spans[i];
    assert.ok(span.term.length > 0, "tokenSpans must omit empty terms");
    assert.ok(span.start >= 0 && span.end > span.start && span.end <= compact.length);
    if (i > 0) {
      assert.ok(span.start >= spans[i - 1].end, "tokenSpans must be strictly ordered and non-overlapping");
    }
  }

  const { compact: winCompact, passages } = evidenceMod.overlappingPassageWindows(page.text, 560);
  const legacy = evidenceMod.overlappingPassages(page.text, 560);
  assert.equal(winCompact, compact);
  assert.deepEqual(
    passages.map((p) => p.text),
    legacy,
    "overlappingPassageWindows texts must match overlappingPassages",
  );
  for (let i = 0; i < passages.length; i += 1) {
    const p = passages[i];
    assert.equal(winCompact.slice(p.start, p.end), p.text, "Window bounds must slice compact identically");
    if (i > 0) {
      assert.ok(p.start > passages[i - 1].start, "Window starts must be strictly increasing");
      assert.ok(p.end > passages[i - 1].end, "Window ends must be strictly increasing");
    }
  }
}

// ---------------------------------------------------------------------------
// 3. excerpt byte-for-byte parity vs reference O(S * M) implementation
// ---------------------------------------------------------------------------
const ignored = new Set(
  "about again also and are ask been can could course describe explain for from have how identify into like more of on please some than that the their them then there these they this those use very was what when where which who why will with would you your".split(" "),
);
const shortTerms = new Set(
  "af bp c0 ca cl co cp cu dl dr dx ec er fe gi h1 h2 hf hr hs im ir iu iv ka ke kg km la m2 mg mi ml ms na o2 pd pe ph pk po pr qd qt ra rr rx sc sl sq sr t3 t4 tb tx v1 v2 vd vf vt xl xr zn".split(" "),
);
function refSearchTerm(raw: string) {
  const word = normalizeFtsText(raw).toLowerCase().replace(/⁄/g, "/");
  if (word === "t1/2") return "t1/2";
  if (shortTerms.has(word)) return word;
  const norm = word.length >= 3 && !ignored.has(word) ? word : "";
  if (!norm) return "";
  return norm.replace(/(?:ing|ed|s)$/, "").replace(/ionic$/, "ion");
}
function refExcerpt(text: string, words: string[], limit = 670) {
  const compact = normalizedQuote(text.replace(/\r/g, ""));
  if (compact.length <= limit) return compact;
  if (limit < 2) return compact.slice(0, Math.max(0, limit));
  const terms = new Set(words);
  const matches = terms.size
    ? [...compact.matchAll(ftsWordPattern)].flatMap((match) => {
        const word = match[0];
        const term = refSearchTerm(word);
        const start = match.index;
        return terms.has(term) ? [{ term, start, end: start + word.length }] : [];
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
    if (match.start > 0) starts.add(compact.lastIndexOf(" ", match.start - 1) + 1);
  }
  let best = { from: 0, to: 0, score: -1 };
  for (const from of starts) {
    const budget = limit - Number(from > 0);
    const end = from + budget - 1;
    const boundary = compact.lastIndexOf(" ", end);
    const to = compact.length - from <= budget ? compact.length : boundary > from ? boundary : end;
    const score = new Set(
      matches.filter((match) => match.start >= from && match.end <= to).map(({ term }) => term),
    ).size;
    if (score > best.score) best = { from, to, score };
  }
  return (best.from ? "…" : "") + compact.slice(best.from, best.to) + (best.to < compact.length ? "…" : "");
}

for (const page of sampleLongPages) {
  const words = evidenceMod.tokens(page.text).slice(0, 16);
  for (const limit of [120, 320, 670, 850]) {
    const actual = evidenceMod.excerpt(page.text, words, limit);
    const expected = refExcerpt(page.text, words, limit);
    assert.equal(actual, expected, `excerpt mismatch on ${page.documentId} p.${page.page} (limit=${limit})`);
  }
}

// Synthetic tie-breaking case where starts insertion order differs from sorted from order
const tieText =
  "filler ".repeat(35) +
  "firstterm " +
  "bridge ".repeat(8) +
  "secondterm " +
  "trailing ".repeat(80);
assert.equal(
  evidenceMod.excerpt(tieText, ["firstterm", "secondterm"], 300),
  refExcerpt(tieText, ["firstterm", "secondterm"], 300),
  "excerpt must preserve exact tie-breaking order across unsorted candidate starts",
);

// ---------------------------------------------------------------------------
// 4. searchCorpus supplemental passage scoring does NOT call tokens() per window
// ---------------------------------------------------------------------------
const filler = "clinical pharmacokinetics steady state dosing compartment distribution ";
const longBody = (headTerms: string, tailTerms: string) =>
  `${headTerms} ${filler.repeat(32)} ${tailTerms} ${filler.repeat(6)}`;

const syntheticDocs = Array.from({ length: 8 }, (_, idx) => ({
  id: `doc-${idx + 1}`,
  title: `Lecture ${idx + 1}`,
  group: "core",
  kind: "slide" as const,
  pages: 1,
  sha256: String(idx + 1).repeat(64).slice(0, 64),
}));

const syntheticCourseData: CourseData = {
  course: { id: "perf-test", code: "PHAR 9999", title: "Perf Test" },
  documents: syntheticDocs,
  objectives: [],
  pages: [],
  exams: {},
} as unknown as CourseData;

mockGlobal.__mockManifest = await corpusMod.manifestDigest(syntheticCourseData);
mockGlobal.__mockRevision = "rev-perf-1";
mockGlobal.__mockSearchRows = syntheticDocs.map((doc, idx) => ({
  document_id: doc.id,
  page: 1,
  purpose: "teaching",
  body:
    idx < 5
      ? longBody("alpha beta gamma", "routine summary note")
      : idx === 5
        ? longBody("alpha beta", "omega breakthrough mechanism")
        : longBody("alpha", "omega secondary mention"),
  score: 1 - idx * 0.05,
}));

const totalWindowsAcrossCandidates = mockGlobal.__mockSearchRows.reduce(
  (sum, row) => sum + evidenceMod.overlappingPassages(row.body, 560).length,
  0,
);
assert.ok(totalWindowsAcrossCandidates >= 40, "Fixture should produce many overlapping windows");

mockGlobal.__tokensCalls = 0;
const retrieval = await corpusMod.retrieveEvidence(
  { course: "perf-test", data: syntheticCourseData },
  "alpha beta gamma omega",
  undefined,
  { purpose: "course-ask" },
);
const tokensCallsDuringSearch = mockGlobal.__tokensCalls;

assert.equal(retrieval.length, 6, "Expected 6 evidence slots");
assert.ok(
  retrieval[5].text.includes("omega"),
  "Slot 6 should contain the supplemental passage covering uncovered term 'omega'",
);
assert.equal(
  retrieval[5].source.documentId,
  "doc-6",
  "Slot 6 should come from the highest-scoring supplemental candidate",
);
// Expected tokens() calls: 1 (askTerms) + 8 (buildCandidates) + 5 (anchors) = 14.
// Previously this would also call tokens() once per overlapping window (+50+ calls).
assert.equal(
  tokensCallsDuringSearch,
  14,
  `Expected exactly 14 tokens() calls (1 askTerms + 8 buildCandidates + 5 anchors, zero per-window), got ${tokensCallsDuringSearch} across ${totalWindowsAcrossCandidates} windows`,
);

console.log(
  `verify:corpus-retrieval-perf OK (tokensCalls=${tokensCallsDuringSearch}, totalWindows=${totalWindowsAcrossCandidates})`,
);
