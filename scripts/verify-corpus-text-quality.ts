import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const puaRegex = /[\uE000-\uF8FF]/;

// 1. Scan all bundled data/*.json files for PUA glyphs and unannotated empty pages.
const annotationsPath = path.join(root, "scripts", "finals-corpus-annotations.json");
const annotations = JSON.parse(fs.readFileSync(annotationsPath, "utf8")) as Record<
  string,
  Record<string, string | null>
>;

const dataDir = path.join(root, "data");
const dataFiles = fs
  .readdirSync(dataDir)
  .filter((name) => name.endsWith(".json"))
  .sort();
assert.ok(dataFiles.length > 0, "Expected data/*.json files to exist");

let totalPagesChecked = 0;
const allowedEmptyPages: string[] = [];

for (const file of dataFiles) {
  const courseSlug = file.replace(/\.json$/, "");
  const fullPath = path.join(dataDir, file);
  const raw = fs.readFileSync(fullPath, "utf8");

  // Guard the entire JSON payload against PUA glyphs.
  const rawMatch = puaRegex.exec(raw);
  assert.equal(
    rawMatch,
    null,
    `Found Private Use Area glyph U+${rawMatch ? rawMatch[0].charCodeAt(0).toString(16).toUpperCase().padStart(4, "0") : "????"} in data/${file}`,
  );

  const parsed = JSON.parse(raw) as {
    pages?: Array<{ documentId?: string; page?: number; text?: string }>;
  };
  if (!Array.isArray(parsed.pages)) continue;

  const courseAnnotations = annotations[courseSlug] ?? {};
  for (const entry of parsed.pages) {
    totalPagesChecked += 1;
    const text = typeof entry.text === "string" ? entry.text : "";
    const pageKey = `${entry.documentId ?? "?"}-${entry.page ?? "?"}`;
    if (!text.trim()) {
      const annotated = Object.prototype.hasOwnProperty.call(courseAnnotations, pageKey)
        && courseAnnotations[pageKey] === null;
      assert.ok(
        annotated,
        `Unexpected empty bundled page in data/${file}: ${pageKey} (must have text or be explicitly annotated null in scripts/finals-corpus-annotations.json)`,
      );
      allowedEmptyPages.push(`${courseSlug}:${pageKey}`);
    }
  }
}

assert.ok(totalPagesChecked >= 1399, `Expected at least 1,399 bundled pages, checked ${totalPagesChecked}`);

// 2. Verify shared Python PUA normalization helper when python3 is available.
const pyCheck = spawnSync(
  "python3",
  [
    "-c",
    [
      "import sys",
      "sys.path.insert(0, 'scripts')",
      "from lib.pdf_text import OCR_CONFIDENCE_FLOOR, normalize_pua_text, filter_ocr_text",
      "assert OCR_CONFIDENCE_FLOOR == 55",
      "sample = '\\uf07a\\n\\uf075 Dose \\uf0d7 F \\uf03d CL \\uf02b 1 \\uf02d 0 \\uf0e0 \\uf0e8 \\uf0e9 \\uf0ad \\uf076 \\uf0a7 \\uf0d8 \\uf06c \\uf0a5 \\uf0f2 \\uf044 \\uf0a2 \\uf0b4 \\uf0b7'",
      "cleaned = normalize_pua_text(sample)",
      "assert not any(0xE000 <= ord(c) <= 0xF8FF for c in cleaned), cleaned",
      "assert '=' in cleaned and '×' in cleaned and '-' in cleaned and '+' in cleaned and '→' in cleaned and '↑' in cleaned and '•' in cleaned",
      "assert filter_ocr_text('', {'text': 'Low confidence noise text', 'confidence': 54}) == ''",
      "assert filter_ocr_text('', {'text': 'Readable OCR slide text', 'confidence': 55}) == 'Readable OCR slide text'",
    ].join("\n"),
  ],
  { cwd: root, encoding: "utf8" },
);
if (pyCheck.error && (pyCheck.error as NodeJS.ErrnoException).code === "ENOENT") {
  // python3 not installed in this environment; skip Python runtime check.
} else {
  assert.equal(
    pyCheck.status,
    0,
    `Python PUA normalization check failed: ${pyCheck.stderr || pyCheck.stdout}`,
  );
}

// 3. Verify runtime empty/whitespace-only Supabase fallback in app/api/finals/[course]/route.ts.
interface DbQueryLog {
  course?: string;
  documentId?: string;
  page?: number;
}

const dbQueries: DbQueryLog[] = [];
let dbRowBody: string | null = null;
let dbError: { message: string } | null = null;
const manifestByCourse = new Map<string, string>();

const dbStub = {
  from(table: string) {
    if (table === "courses") {
      let courseIds: string[] = [];
      const builder = {
        select(columns: string) {
          assert.equal(columns, "id,manifest,revision");
          return builder;
        },
        in(column: string, values: unknown[]) {
          assert.equal(column, "id");
          courseIds = values.map((value) => String(value));
          return builder;
        },
        abortSignal() {
          return builder;
        },
        then(
          onFulfilled?: (value: { data: { id: string; manifest: string; revision: string }[]; error: null }) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) {
          const rows = courseIds
            .map((id) => {
              const manifest = manifestByCourse.get(id);
              return manifest ? { id, manifest, revision: "rev-active-1" } : null;
            })
            .filter((row): row is { id: string; manifest: string; revision: string } => row !== null);
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }
    assert.equal(table, "pages", `Unexpected table queried: ${table}`);
    const query: DbQueryLog = {};
    const builder = {
      select(columns: string) {
        assert.equal(columns, "body");
        return builder;
      },
      eq(column: string, value: unknown) {
        if (column === "course") query.course = String(value);
        if (column === "document_id") query.documentId = String(value);
        if (column === "page") query.page = Number(value);
        return builder;
      },
      abortSignal() {
        return builder;
      },
      async maybeSingle() {
        dbQueries.push({ ...query });
        if (dbError) return { data: null, error: dbError };
        return { data: dbRowBody === null ? null : { body: dbRowBody }, error: null };
      },
    };
    return builder;
  },
};

(globalThis as Record<string, unknown>).__CORPUS_QUALITY_DB_STUB__ = () => dbStub;

const dbStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    [
      "export const database = () => globalThis.__CORPUS_QUALITY_DB_STUB__();",
      "export const study = { prepare() { throw new Error('unexpected study.prepare'); }, async batch() { throw new Error('unexpected study.batch'); } };",
      "export class Statement {}",
      "export const normalizeSupabaseBaseUrl = (u) => u;",
      "export const supabaseFetch = () => { throw new Error('unexpected supabaseFetch'); };",
      "export const supabaseAuthFetch = () => { throw new Error('unexpected supabaseAuthFetch'); };",
    ].join("\n"),
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url: "data:text/javascript,export const env = {};",
        shortCircuit: true,
      };
    }
    if (specifier === "@/db") {
      return {
        url: dbStubUrl,
        shortCircuit: true,
      };
    }
    const resolved = nextResolve(specifier, context);
    if (resolved.url.endsWith("/oucop-2029/db/index.ts") || /\/db\/index\.ts$/.test(resolved.url)) {
      return {
        url: dbStubUrl,
        shortCircuit: true,
      };
    }
    return resolved;
  },
});

const { GET } = await import("../app/api/finals/[course]/route");
const { findCourse } = await import("../lib/finals/catalog");
const { manifestDigest } = await import("../lib/finals/corpus");

for (const courseId of ["pharmacokinetics", "pharmacy-practice-iii", "public-health-policy"]) {
  const found = findCourse(courseId);
  assert.ok(found, `Expected course ${courseId} in catalog`);
  manifestByCourse.set(courseId, await manifestDigest(found.data));
}

// 3a. Non-empty bundled page serves bundled text without querying Supabase.
dbQueries.length = 0;
dbRowBody = "SHOULD NOT BE USED";
dbError = null;
const nonEmptyRes = await GET(
  new Request("https://oucop-2029.test/api/finals/pharmacokinetics?view=page&document=l3-slides&page=5"),
  { params: Promise.resolve({ course: "pharmacokinetics" }) },
);
assert.equal(nonEmptyRes.status, 200);
assert.equal(nonEmptyRes.headers.get("Cache-Control"), "private, max-age=3600");
assert.equal(nonEmptyRes.headers.get("X-Content-Type-Options"), "nosniff");
const nonEmptyBody = (await nonEmptyRes.json()) as { text: string; page: number; documentId: string };
assert.equal(nonEmptyBody.documentId, "l3-slides");
assert.equal(nonEmptyBody.page, 5);
assert.ok(nonEmptyBody.text.trim().length > 0, "Expected non-empty bundled text");
assert.equal(puaRegex.test(nonEmptyBody.text), false, "Served page text must contain zero PUA glyphs");
assert.equal(dbQueries.length, 0, "Non-empty bundled page must not query Supabase");

// 3b. Empty bundled string ("") falls back to Supabase pages.body.
dbQueries.length = 0;
dbRowBody = "Recovered OCR text for empty bundled page";
dbError = null;
const emptyRes = await GET(
  new Request("https://oucop-2029.test/api/finals/pharmacy-practice-iii?view=page&document=l4-slides&page=23"),
  { params: Promise.resolve({ course: "pharmacy-practice-iii" }) },
);
assert.equal(emptyRes.status, 200);
assert.equal(emptyRes.headers.get("Cache-Control"), "private, max-age=3600");
const emptyBody = (await emptyRes.json()) as { text: string };
assert.equal(emptyBody.text, "Recovered OCR text for empty bundled page");
assert.deepEqual(dbQueries, [
  { course: "pharmacy-practice-iii", documentId: "l4-slides", page: 23 },
]);

// 3c. Whitespace-only bundled string ("   \n\t  ") also falls back to Supabase pages.body.
const phpCourse = findCourse("public-health-policy");
assert.ok(phpCourse);
const samplePage = phpCourse.data.pages.find(
  (item) => item.documentId === "l1-government-insurance" && item.page === 9,
);
assert.ok(samplePage);
const savedOriginalText = samplePage.text;
try {
  samplePage.text = "   \n\t  ";
  dbQueries.length = 0;
  dbRowBody = "Recovered OCR text for whitespace-only bundled page";
  dbError = null;
  const wsRes = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=l1-government-insurance&page=9"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(wsRes.status, 200);
  const wsBody = (await wsRes.json()) as { text: string };
  assert.equal(wsBody.text, "Recovered OCR text for whitespace-only bundled page");
  assert.deepEqual(dbQueries, [
    { course: "public-health-policy", documentId: "l1-government-insurance", page: 9 },
  ]);
} finally {
  samplePage.text = savedOriginalText;
}

// 3d. Missing bundled page (undefined, e.g. exam booklet) falls back to Supabase pages.body.
dbQueries.length = 0;
dbRowBody = "Recovered exam booklet page from Supabase";
dbError = null;
const missingRes = await GET(
  new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
  { params: Promise.resolve({ course: "public-health-policy" }) },
);
assert.equal(missingRes.status, 200);
const missingBody = (await missingRes.json()) as { text: string };
assert.equal(missingBody.text, "Recovered exam booklet page from Supabase");
assert.deepEqual(dbQueries, [
  { course: "public-health-policy", documentId: "practice-v1", page: 1 },
]);

// 3e. Out-of-range page returns 404 without hitting Supabase.
dbQueries.length = 0;
const oobRes = await GET(
  new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=l1-government-insurance&page=999"),
  { params: Promise.resolve({ course: "public-health-policy" }) },
);
assert.equal(oobRes.status, 404);
assert.equal(dbQueries.length, 0);

// 3f. Supabase error during empty-page fallback returns 503.
dbQueries.length = 0;
dbRowBody = null;
dbError = { message: "connection timeout" };
const errRes = await GET(
  new Request("https://oucop-2029.test/api/finals/pharmacy-practice-iii?view=page&document=l4-slides&page=23"),
  { params: Promise.resolve({ course: "pharmacy-practice-iii" }) },
);
assert.equal(errRes.status, 503);
assert.equal(dbQueries.length, 1);

console.log(
  `Verified corpus text quality: ${totalPagesChecked} bundled pages checked across ${dataFiles.length} data files, 0 PUA glyphs, ${allowedEmptyPages.length} annotated noncontent blank page(s), and ?view=page Supabase fallback verified.`,
);
