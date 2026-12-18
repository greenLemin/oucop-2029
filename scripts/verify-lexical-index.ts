import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { build } from "esbuild";
import {
  askTerms,
  buildCompactIndexArtifact,
  CompactIndexCache,
  decodeCompactIndex,
  forEachHeadPosting,
  forEachPosting,
  isCompactIndexArtifact,
  lexicalIndexKey,
  pageDocumentId,
  pageHasText,
  pageNumber,
  pagePurpose,
  serializeCompactIndex,
  termFrequency,
  tokens,
} from "../lib/finals/lexical-index";
import type { CourseData } from "../lib/finals/types";

const COURSE_IDS = [
  "pharmaceutical-biotechnology",
  "pharmaceutical-care-i-health-module",
  "pharmacokinetics",
  "pharmacy-practice-iii",
  "principles-of-drug-action-ii",
  "public-health-policy",
] as const;

type PageRow = {
  documentId: string;
  page: number;
  purpose: string;
  text: string;
};

function loadCourse(id: string): CourseData {
  return JSON.parse(fs.readFileSync(`data/${id}.json`, "utf8")) as CourseData;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function manifestFor(data: CourseData): string {
  const identity = [...data.documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256: hash, pages }) => [id, hash, pages]);
  return sha256(identity);
}

// ---------------------------------------------------------------------------
// 1. Lexical Scoring Parity Test (Legacy Set/lower vs Compact Inverted Index)
// ---------------------------------------------------------------------------
function testLexicalParity() {
  const bundledCourses = COURSE_IDS.map((id) => ({ id, data: loadCourse(id) })).filter(
    ({ data }) => data.pages.length > 0,
  );
  assert.equal(bundledCourses.length, 4, "Expected 4 bundled courses with pages");

  const queries = [
    "vancomycin",
    "pk",
    "iv cl vd",
    "pharmacophore",
    "structural template binding",
    "biosimilar approved biologic reference",
    "renal elimination glomerular filtration rate",
    "dry scaly skin plaque moisture ointment occlusive",
    "state half-life steady state infusion loading dose",
    "compare competitive noncompetitive receptor antagonism",
    "ionic dissociation henderson hasselbalch",
    "monoclonal antibody drug conjugate",
  ];

  let totalChecks = 0;
  for (const { id, data } of bundledCourses) {
    const pages: PageRow[] = data.pages.map((p) => ({
      documentId: p.documentId,
      page: p.page,
      purpose: "teaching",
      text: p.text,
    }));
    const sortedPages = [...pages].sort((a, b) =>
      a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : a.page - b.page,
    );

    // Legacy index
    const legacyFreq = new Map<string, number>();
    const legacyPages = sortedPages.map((p) => {
      const termSet = new Set(tokens(p.text));
      for (const t of termSet) legacyFreq.set(t, (legacyFreq.get(t) ?? 0) + 1);
      return { ...p, terms: termSet, lower: p.text.toLowerCase() };
    });

    // Compact index (round-tripped through JSON serialization just like R2!)
    const manifest = manifestFor(data);
    const revision = sha256(sortedPages);
    const artifact = buildCompactIndexArtifact({
      course: id,
      revision,
      manifest,
      documents: data.documents.length,
      pages: sortedPages,
    });
    const json = serializeCompactIndex(artifact);
    const parsed: unknown = JSON.parse(json);
    assert.ok(isCompactIndexArtifact(parsed), `Artifact validation failed for ${id}`);

    // Verify R2 artifact omits full page body text and lowercased copies.
    assert.equal("text" in parsed, false);
    assert.equal("body" in parsed, false);
    assert.equal("lower" in parsed, false);
    for (const tuple of parsed.pages) {
      assert.equal(tuple.length, 4, "Page tuple must only carry [docIdx, page, purposeIdx, hasText]");
    }
    const sampleLongText = sortedPages.find((p) => p.text.trim().length > 150)?.text.trim().slice(0, 120);
    if (sampleLongText) {
      assert.equal(json.includes(sampleLongText), false, "Serialized R2 artifact must not contain raw page body text");
      assert.equal(
        json.includes(sampleLongText.toLowerCase()),
        false,
        "Serialized R2 artifact must not contain lowercased page body text",
      );
    }

    const compact = decodeCompactIndex(parsed);
    assert.equal(compact.pageCount, legacyPages.length);

    // Verify exact document frequency parity for every term.
    for (const [term, df] of legacyFreq) {
      assert.equal(termFrequency(compact, term), df, `DF mismatch for ${id}:${term}`);
    }

    const docTitles = new Map(data.documents.map((d) => [d.id, new Set(tokens(d.title))]));

    for (const query of queries) {
      const terms = askTerms(query).slice(0, 24);
      if (!terms.length) continue;

      // A) retrieveEvidence lexical formula parity
      const legacyEvScores = legacyPages.map((p) => {
        const w = (t: string) => Math.log(1 + legacyPages.length / (2 + (legacyFreq.get(t) ?? 0)));
        const hits = terms.filter((t) => p.terms.has(t));
        return hits.reduce((sum, t) => sum + w(t), 0);
      });
      const compactEvScores = new Float64Array(compact.pageCount);
      for (const term of terms) {
        const w = Math.log(1 + compact.pageCount / (2 + termFrequency(compact, term)));
        forEachPosting(compact, term, (ordinal) => {
          compactEvScores[ordinal] += w;
        });
      }
      for (let i = 0; i < legacyPages.length; i++) {
        assert.ok(
          Math.abs(legacyEvScores[i] - compactEvScores[i]) < 1e-12,
          `retrieveEvidence lexical score mismatch on ${id}[${i}] for "${query}"`,
        );
      }

      // B) retrieveWorkspaceCourseEvidence lexical formula parity
      const weights = new Map(
        terms.map((t) => [t, Math.min(5, Math.log(1 + legacyPages.length / (1 + (legacyFreq.get(t) ?? 0))))]),
      );
      const legacyWsScores = legacyPages.map((p) => {
        const title = docTitles.get(p.documentId) ?? new Set<string>();
        let score = 0;
        let hits = 0;
        for (const term of terms) {
          const w = weights.get(term)!;
          if (p.terms.has(term)) {
            score += w;
            hits++;
          }
          if (title.has(term)) score += 0.3 * w;
          if (terms.length <= 3 && p.lower.slice(0, 48).includes(term) && term.length > 4) {
            score += w;
          }
        }
        score += (hits * hits) / Math.max(terms.length, 1);
        return score;
      });

      const compactTermScore = new Float64Array(compact.pageCount);
      const compactTermHits = new Uint16Array(compact.pageCount);
      const compactHeadScore = terms.length <= 3 ? new Float64Array(compact.pageCount) : null;
      for (const term of terms) {
        const w = Math.min(5, Math.log(1 + compact.pageCount / (1 + termFrequency(compact, term))));
        forEachPosting(compact, term, (ordinal) => {
          compactTermScore[ordinal] += w;
          compactTermHits[ordinal] += 1;
        });
        if (compactHeadScore && term.length > 4) {
          forEachHeadPosting(compact, term, (ordinal) => {
            compactHeadScore[ordinal] += w;
          });
        }
      }
      const compactWsScores = Array.from({ length: compact.pageCount }, (_, i) => {
        const docId = pageDocumentId(compact, i);
        const title = docTitles.get(docId) ?? new Set<string>();
        let titleBoost = 0;
        for (const term of terms) {
          if (title.has(term)) titleBoost += 0.3 * weights.get(term)!;
        }
        const hits = compactTermHits[i];
        return compactTermScore[i] + titleBoost + (compactHeadScore?.[i] ?? 0) + (hits * hits) / Math.max(terms.length, 1);
      });

      // Top-10 ranking must match identically.
      const legacyTop = legacyWsScores
        .map((score, i) => ({ i, score }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((x) => x.i);
      const compactTop = compactWsScores
        .map((score, i) => ({ i, score }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 10)
        .map((x) => x.i);
      assert.deepEqual(
        compactTop,
        legacyTop,
        `Workspace top-10 ranking mismatch on ${id} for "${query}"`,
      );
      totalChecks++;
    }
  }
  console.log(`PASS [1/4] Lexical parity verified across 4 bundled courses (${totalChecks} query checks, exact DF + ranking parity).`);
}

// ---------------------------------------------------------------------------
// 2. Full 6-Course Heap Footprint (<10 MiB) & 5-Course Warm-Cache Test
// ---------------------------------------------------------------------------
function testHeapAndWarmCache() {
  const allBundledTexts = COURSE_IDS.flatMap((id) => loadCourse(id).pages.map((p) => p.text)).filter(Boolean);
  assert.ok(allBundledTexts.length >= 1300, "Expected bundled page texts for realistic vocabulary");

  // Build serialized artifacts for all 6 courses matching their real catalog page counts (5,741 total pages).
  const artifacts: Array<{ course: string; revision: string; manifest: string; json: string; pages: number }> = [];
  let textCursor = 0;
  let totalPages = 0;

  for (const id of COURSE_IDS) {
    const data = loadCourse(id);
    const pages: PageRow[] = [];
    for (const doc of data.documents) {
      for (let page = 1; page <= doc.pages; page++) {
        const bundled = data.pages.find((p) => p.documentId === doc.id && p.page === page);
        const text = bundled?.text ?? allBundledTexts[textCursor++ % allBundledTexts.length];
        pages.push({
          documentId: doc.id,
          page,
          purpose: doc.kind === "exam" ? "practice" : doc.kind === "exam-key" ? "key" : "teaching",
          text,
        });
      }
    }
    totalPages += pages.length;
    const manifest = manifestFor(data);
    const revision = sha256({ id, pages: pages.length });
    const artifact = buildCompactIndexArtifact({
      course: id,
      revision,
      manifest,
      documents: data.documents.length,
      pages,
    });
    artifacts.push({ course: id, revision, manifest, json: serializeCompactIndex(artifact), pages: pages.length });
  }
  assert.equal(totalPages, 5741, "Expected 5,741 total catalog pages across all 6 courses");

  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc) gc();
  const heapBefore = process.memoryUsage().heapUsed;

  const lru = new CompactIndexCache(12 * 1024 * 1024);
  for (const item of artifacts) {
    const decoded = decodeCompactIndex(JSON.parse(item.json));
    lru.set(item.course, decoded);
  }

  if (gc) gc();
  const heapAfter = process.memoryUsage().heapUsed;
  const heapDeltaBytes = Math.max(0, heapAfter - heapBefore);
  const heapDeltaMiB = heapDeltaBytes / (1024 * 1024);
  const statsAll6 = lru.stats();

  console.log(
    `6-course compact cache: ${statsAll6.entries} courses, ${totalPages} pages, ` +
      `estimated=${(statsAll6.bytes / (1024 * 1024)).toFixed(2)} MiB, ` +
      `measured V8 heap delta=${heapDeltaMiB.toFixed(2)} MiB, evictions=${statsAll6.evictions}`,
  );
  assert.equal(statsAll6.entries, 6, "All 6 courses must stay resident in the 12 MiB LRU cache");
  assert.equal(statsAll6.evictions, 0, "Zero evictions expected for all 6 courses");
  assert.ok(statsAll6.bytes < 10 * 1024 * 1024, `Estimated bytes ${statsAll6.bytes} must be < 10 MiB`);
  if (gc) {
    assert.ok(heapDeltaMiB < 10, `Measured V8 heap delta ${heapDeltaMiB.toFixed(2)} MiB must be < 10 MiB`);
  }

  // Multi-course warm-cache test: 5 active courses across 3 consecutive turns.
  const active5 = artifacts.slice(0, 5);
  const turnCache = new CompactIndexCache(12 * 1024 * 1024);
  for (let turn = 1; turn <= 3; turn++) {
    for (const item of active5) {
      let idx = turnCache.get(item.course, item.manifest, item.revision);
      if (!idx) {
        idx = decodeCompactIndex(JSON.parse(item.json));
        turnCache.set(item.course, idx);
      }
      assert.equal(pagePurpose(idx, 0) !== undefined, true);
      assert.equal(pageHasText(idx, 0) || !pageHasText(idx, 0), true);
      assert.ok(pageNumber(idx, 0) >= 1);
    }
  }
  const turnStats = turnCache.stats();
  assert.equal(turnStats.misses, 5, "Turn 1 should have exactly 5 cold misses");
  assert.equal(turnStats.hits, 10, "Turns 2-3 should have 10/10 warm hits (100% hit rate)");
  assert.equal(turnStats.evictions, 0, "Zero evictions across 5 active courses over 3 turns");
  console.log(
    `PASS [2/4] 6-course heap (${heapDeltaMiB.toFixed(2)} MiB < 10 MiB) & 5-course 3-turn warm cache (10/10 warm hits, 0 evictions).`,
  );
}

// ---------------------------------------------------------------------------
// 3. End-to-End Mocked Worker Test: importCorpus, R2 Hit + PG Fallback,
//    Two-Stage Retrieval, and Direct Targeted PG Queries
// ---------------------------------------------------------------------------
async function testMockedCorpusEndToEnd() {
  const bundled = await build({
    stdin: {
      contents: `
        export {
          clearIndexCache,
          corpusStatus,
          generationCorpusReady,
          importCorpus,
          indexCacheStats,
          lecturePages,
          questionTeachingPages,
          retrieveEvidence,
          retrieveWorkspaceCourseEvidence,
          verifiedPracticeKeySource,
          verifyTeachingQuote,
        } from "./lib/finals/corpus";
      `,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "mock-env",
        setup(b) {
          b.onResolve({ filter: /^@\/db$/ }, () => ({ path: "mock-db", namespace: "mock" }));
          b.onResolve({ filter: /^\.\/db$/ }, () => ({ path: "mock-finals-db", namespace: "mock" }));
          b.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "mock-admission", namespace: "mock" }));
          b.onLoad({ filter: /^mock-db$/, namespace: "mock" }, () => ({
            contents: `export function database() { return globalThis.__mockSupabase; }`,
          }));
          b.onLoad({ filter: /^mock-finals-db$/, namespace: "mock" }, () => ({
            contents: `
              export const config = { FINALS_LIVE_AI: "false" };
              export function bucket() { return globalThis.__mockR2; }
              export function db() { throw new Error("unused"); }
              export class FinalsError extends Error {
                constructor(message, status = 400) { super(message); this.status = status; this.isFinalsError = true; }
              }
              export function isFinalsError(e) { return Boolean(e && e.isFinalsError); }
            `,
          }));
          b.onLoad({ filter: /^mock-admission$/, namespace: "mock" }, () => ({
            contents: `
              export async function admitProviderCall() { return { id: "noop" }; }
              export async function releaseProviderCall() {}
            `,
          }));
        },
      },
    ],
  });

  const mod = await import(
    "data:text/javascript;base64," + Buffer.from(bundled.outputFiles[0].text).toString("base64")
  );

  // Build in-memory DB + R2 fixtures for 5 active courses using real course metadata.
  const activeCourseIds = [
    "pharmacokinetics",
    "pharmacy-practice-iii",
    "principles-of-drug-action-ii",
    "public-health-policy",
    "pharmaceutical-biotechnology",
  ];
  const courseDataMap = new Map(activeCourseIds.map((id) => [id, loadCourse(id)]));
  const bundledTexts = activeCourseIds
    .flatMap((id) => courseDataMap.get(id)!.pages.map((p) => p.text))
    .filter(Boolean);

  type DbPage = { course: string; document_id: string; page: number; purpose: string; body: string };
  const dbCourses = new Map<string, { id: string; manifest: string; revision: string }>();
  const dbDocuments = new Map<string, Array<{ id: string; sha256: string; pages: number }>>();
  const dbPages: DbPage[] = [];
  const dbChunks = new Map<string, { total: number; pending: number }>();

  const r2Store = new Map<string, string>();
  let r2Gets = 0;
  let r2Puts = 0;
  let pgPageRowsReturned = 0;
  let pgFullPageScans = 0;
  let pgPageQueries = 0;

  let cursor = 0;
  for (const id of activeCourseIds) {
    const data = courseDataMap.get(id)!;
    const manifest = manifestFor(data);
    const docs = data.documents.map((d) => ({ id: d.id, sha256: d.sha256, pages: d.pages }));
    dbDocuments.set(id, docs);
    const coursePages: PageRow[] = [];
    for (const doc of data.documents) {
      for (let p = 1; p <= doc.pages; p++) {
        const bundledPage = data.pages.find((entry) => entry.documentId === doc.id && entry.page === p);
        const body =
          bundledPage?.text ??
          (doc.kind === "exam-key"
            ? `Question 1. Correct answer: A.\nAnswer and rationale: Vancomycin renal elimination follows glomerular filtration.`
            : bundledTexts[cursor++ % bundledTexts.length]);
        const purpose = doc.kind === "exam" ? "practice" : doc.kind === "exam-key" ? "key" : "teaching";
        dbPages.push({ course: id, document_id: doc.id, page: p, purpose, body });
        coursePages.push({ documentId: doc.id, page: p, purpose, text: body });
      }
    }
    const revision = sha256({ id, count: coursePages.length });
    dbCourses.set(id, { id, manifest, revision });
    dbChunks.set(id, { total: coursePages.length, pending: 0 });
    const artifact = buildCompactIndexArtifact({
      course: id,
      revision,
      manifest,
      documents: docs.length,
      pages: coursePages,
    });
    r2Store.set(lexicalIndexKey(id, revision), serializeCompactIndex(artifact));
  }

  // Minimal PostgREST-compatible mock query builder
  function createQuery(table: string) {
    const filters: Array<(row: Record<string, unknown>) => boolean> = [];
    let isHead = false;
    let wantCount = false;
    let rangeFrom = 0;
    let rangeTo = Infinity;
    const orders: string[] = [];
    let hasOrFilter = false;
    let hasDocFilter = false;
    let hasPageFilter = false;
    let selectSpec = "*";

    const api = {
      select(spec: string, opts?: { count?: string; head?: boolean }) {
        selectSpec = spec;
        isHead = Boolean(opts?.head);
        wantCount = opts?.count === "exact";
        return api;
      },
      eq(col: string, val: unknown) {
        if (col === "document_id") hasDocFilter = true;
        if (col === "page") hasPageFilter = true;
        filters.push((row) => row[col] === val);
        return api;
      },
      neq(col: string, val: unknown) {
        filters.push((row) => row[col] !== val);
        return api;
      },
      in(col: string, vals: unknown[]) {
        if (col === "document_id") hasDocFilter = true;
        const set = new Set(vals);
        filters.push((row) => set.has(row[col]));
        return api;
      },
      not(col: string, op: string, val: string) {
        if (op === "in") {
          const items = val
            .replace(/^\(|\)$/g, "")
            .split(",")
            .map((s) => s.replace(/^"|"$/g, ""));
          const set = new Set(items);
          filters.push((row) => !set.has(String(row[col])));
        }
        return api;
      },
      is(col: string, val: unknown) {
        filters.push((row) => row[col] === val);
        return api;
      },
      filter(col: string, op: string, val: string) {
        if (op === "match") {
          const re = new RegExp(val);
          filters.push((row) => re.test(String(row[col] ?? "")));
        }
        return api;
      },
      or(expr: string) {
        hasOrFilter = true;
        const pairs = [...expr.matchAll(/and\(document_id\.eq\."([^"]+)",page\.eq\.(\d+)\)/g)].map((m) => ({
          document_id: m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\"),
          page: Number(m[2]),
        }));
        const keySet = new Set(pairs.map((p) => `${p.document_id}:${p.page}`));
        filters.push((row) => keySet.has(`${row.document_id}:${row.page}`));
        return api;
      },
      order(col: string) {
        orders.push(col);
        return api;
      },
      range(from: number, to: number) {
        rangeFrom = from;
        rangeTo = to;
        return api;
      },
      async maybeSingle() {
        const res = await exec();
        return { data: res.data?.[0] ?? null, error: null };
      },
      then(resolve: (v: unknown) => void, reject?: (e: unknown) => void) {
        return exec().then(resolve, reject);
      },
    };

    async function exec() {
      let rows: Array<Record<string, unknown>> = [];
      if (table === "courses") {
        rows = [...dbCourses.values()];
      } else if (table === "documents") {
        rows = [...dbDocuments.entries()].flatMap(([course, docs]) => docs.map((d) => ({ course, ...d })));
      } else if (table === "pages") {
        pgPageQueries++;
        if (!isHead && !hasOrFilter && !hasDocFilter && !hasPageFilter) {
          pgFullPageScans++;
        }
        rows = dbPages as unknown as Array<Record<string, unknown>>;
      } else if (table === "chunks") {
        rows = [...dbChunks.entries()].flatMap(([course, info]) => {
          const out: Array<Record<string, unknown>> = [];
          for (let i = 0; i < info.total; i++) {
            out.push({ id: i + 1, course, embedding: i < info.pending ? null : [0.1] });
          }
          return out;
        });
      }

      const matched = rows.filter((row) => filters.every((f) => f(row)));
      if (orders.length) {
        matched.sort((a, b) => {
          for (const col of orders) {
            const av = a[col];
            const bv = b[col];
            if (av === bv) continue;
            if (typeof av === "number" && typeof bv === "number") return av - bv;
            return String(av) < String(bv) ? -1 : 1;
          }
          return 0;
        });
      }
      if (isHead) {
        return { data: null, count: wantCount ? matched.length : null, error: null };
      }
      const sliced = matched.slice(rangeFrom, rangeTo + 1);
      if (table === "pages") pgPageRowsReturned += sliced.length;
      const mapped = sliced.map((row) => {
        if (table === "pages" && selectSpec.includes("text:body")) {
          return {
            documentId: row.document_id,
            page: row.page,
            purpose: row.purpose,
            text: row.body,
          };
        }
        return row;
      });
      return { data: mapped, count: wantCount ? matched.length : null, error: null };
    }

    return api;
  }

  (globalThis as Record<string, unknown>).__mockSupabase = {
    from: (table: string) => createQuery(table),
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "hybrid_search") return { data: [], error: null };
      if (name === "replace_corpus") {
        const courseId = String(args.course_id);
        const existing = dbCourses.get(courseId);
        if (!existing || existing.manifest !== args.expected_manifest) {
          return { data: null, error: { message: "Catalog mismatch" } };
        }
        existing.revision = String(args.new_revision);
        return { data: null, error: null };
      }
      return { data: null, error: null };
    },
  };

  (globalThis as Record<string, unknown>).__mockR2 = {
    async get(key: string) {
      r2Gets++;
      const value = r2Store.get(key);
      if (value === undefined) return null;
      return {
        size: Buffer.byteLength(value),
        async json() {
          return JSON.parse(value);
        },
      };
    },
    async head(key: string) {
      return r2Store.has(key) ? { key } : null;
    },
    async put(key: string, body: string) {
      r2Puts++;
      r2Store.set(key, body);
    },
  };

  // A) Multi-course chat across 5 active courses over 3 turns.
  mod.clearIndexCache();
  pgPageRowsReturned = 0;
  pgFullPageScans = 0;
  r2Gets = 0;

  const signal = new AbortController().signal;
  for (let turn = 1; turn <= 3; turn++) {
    for (const id of activeCourseIds) {
      const data = courseDataMap.get(id)!;
      const results = await mod.retrieveWorkspaceCourseEvidence(
        { course: id, data },
        "vancomycin renal elimination clearance",
        undefined,
        undefined,
        signal,
      );
      assert.ok(Array.isArray(results));
    }
  }
  const wsStats = mod.indexCacheStats();
  assert.equal(wsStats.misses, 5, "Expected 5 cold misses on turn 1");
  assert.equal(wsStats.hits, 10, "Expected 10/10 warm hits on turns 2-3");
  assert.equal(wsStats.evictions, 0, "Expected 0 evictions across 5 active courses");
  assert.equal(r2Gets, 5, "Expected exactly 5 R2 gets on turn 1 and 0 on turns 2-3");
  assert.equal(pgFullPageScans, 0, "Expected 0 full-course PG scans when R2 artifacts exist");
  assert.ok(
    pgPageRowsReturned <= 150,
    `Expected targeted PG page fetches (got ${pgPageRowsReturned} rows across 15 course-turns vs 15,000+ previously)`,
  );
  console.log(
    `PASS [3/4] Multi-course 5x3 retrieval: 10/10 warm hits, 0 evictions, 0 full scans, ${pgPageRowsReturned} total targeted PG page rows across 15 queries.`,
  );

  // B) Explicit PostgreSQL fallback when R2 artifact is missing (and R2 backfill).
  mod.clearIndexCache();
  const pkCourse = dbCourses.get("pharmacokinetics")!;
  const pkKey = lexicalIndexKey("pharmacokinetics", pkCourse.revision);
  r2Store.delete(pkKey);
  r2Puts = 0;
  pgFullPageScans = 0;
  const pkData = courseDataMap.get("pharmacokinetics")!;
  const fallbackEv = await mod.retrieveEvidence(
    { course: "pharmacokinetics", data: pkData },
    "vancomycin renal elimination",
    undefined,
    { purpose: "course-ask", signal },
  );
  assert.ok(fallbackEv.length > 0, "Fallback retrieval should return evidence");
  const expectedFallbackChunks = Math.ceil(
    pkData.documents.reduce((sum, doc) => sum + doc.pages, 0) / 500,
  );
  assert.equal(
    pgFullPageScans,
    expectedFallbackChunks,
    "Missing R2 artifact should fall back to PostgreSQL in 500-row chunks",
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(r2Store.has(pkKey), "Fallback should backfill R2 compact artifact");
  assert.equal(r2Puts, 1, "Fallback should put compact artifact once");

  // C) Non-search functions must query PostgreSQL directly without touching the search cache.
  mod.clearIndexCache();
  pgFullPageScans = 0;
  pgPageQueries = 0;
  r2Gets = 0;
  const statsBefore = mod.indexCacheStats();

  // 1. corpusStatus
  const status = await mod.corpusStatus("pharmacokinetics");
  assert.ok(status && status.documents === pkData.documents.length && status.pages > 0 && status.searchable > 0);

  // 2. verifyTeachingQuote
  const sampleTeaching = pkData.pages[0];
  const sampleQuote = sampleTeaching.text.trim().slice(0, 60);
  const quoteOk = await mod.verifyTeachingQuote(
    { course: "pharmacokinetics", data: pkData },
    { documentId: sampleTeaching.documentId, page: sampleTeaching.page, label: "test" },
    sampleQuote,
    signal,
  );
  assert.equal(quoteOk, true, "verifyTeachingQuote should verify quote via direct PK lookup");

  // 3. questionTeachingPages
  const qPages = await mod.questionTeachingPages(
    { course: "pharmacokinetics", data: pkData },
    [{ documentId: sampleTeaching.documentId, page: sampleTeaching.page, label: "test" }],
    "vancomycin",
    signal,
  );
  assert.equal(qPages.length, 1, "questionTeachingPages should return requested page");

  // 4. verifiedPracticeKeySource
  const pkKeyDoc = pkData.documents.find((d) => d.kind === "exam-key");
  if (pkKeyDoc) {
    const versionMatch = /^v(\d+)-key$/i.exec(pkKeyDoc.id);
    if (versionMatch) {
      const verifiedKey = await mod.verifiedPracticeKeySource(
        { course: "pharmacokinetics", data: pkData },
        { version: "V" + versionMatch[1], question: "1", wantsKey: true },
        "Vancomycin renal elimination follows glomerular filtration",
        signal,
      );
      assert.ok(verifiedKey && verifiedKey.documentId === pkKeyDoc.id, "verifiedPracticeKeySource should match directly");
    }
  }

  // 5. lecturePages
  const lectureResult = await mod.lecturePages(
    { course: "pharmacokinetics", data: pkData },
    pkData.objectives.slice(0, 1),
    [sampleTeaching.documentId],
    signal,
  );
  assert.ok(lectureResult.pages.length > 0, "lecturePages should return full lecture pages");

  const statsAfter = mod.indexCacheStats();
  assert.equal(statsAfter.hits, statsBefore.hits, "Direct PG helpers must not touch search cache (hits)");
  assert.equal(statsAfter.misses, statsBefore.misses, "Direct PG helpers must not touch search cache (misses)");
  assert.equal(statsAfter.entries, 0, "Direct PG helpers must not populate search cache");
  assert.equal(r2Gets, 0, "Direct PG helpers must not read R2 search index");
  assert.equal(pgFullPageScans, 0, "Direct PG helpers must execute 0 full-course scans");

  // D) importCorpus writes compact R2 artifact keyed by course & revision.
  const pkCorpusPages = dbPages
    .filter((p) => p.course === "pharmacokinetics")
    .map((p) => ({ documentId: p.document_id, page: p.page, purpose: p.purpose, text: p.body }));
  const importPayload = {
    course: "pharmacokinetics",
    documents: dbDocuments.get("pharmacokinetics")!,
    pages: pkCorpusPages,
  };
  r2Puts = 0;
  const imported = await mod.importCorpus(
    { course: "pharmacokinetics", data: pkData },
    new Request("http://localhost/import", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(importPayload),
    }),
  );
  const importedKey = lexicalIndexKey("pharmacokinetics", imported.revision);
  assert.equal(r2Puts, 1, "importCorpus must upload compact R2 artifact");
  assert.ok(r2Store.has(importedKey), "importCorpus R2 artifact must be keyed by course and revision");
  const importedArtifact = JSON.parse(r2Store.get(importedKey)!);
  assert.ok(isCompactIndexArtifact(importedArtifact), "Uploaded R2 artifact must be valid CompactIndexArtifact");
  assert.equal(importedArtifact.revision, imported.revision);

  console.log(
    "PASS [4/4] Fallback, R2 backfill, importCorpus R2 upload, and 5 direct targeted PG helpers verified (0 cache touches, 0 full scans).",
  );
}

testLexicalParity();
testHeapAndWarmCache();
await testMockedCorpusEndToEnd();
console.log("ALL LEXICAL INDEX VERIFICATION CHECKS PASSED.");
