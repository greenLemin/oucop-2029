import assert from "node:assert/strict";
import { registerHooks } from "node:module";

interface CourseQueryRecord {
  ids: string[];
  signal?: AbortSignal;
}

interface PageQueryRecord {
  course?: string;
  documentId?: string;
  page?: number;
  signal?: AbortSignal;
}

type CourseRow = { id: string; manifest: string | null; revision: string | null };

const courseQueries: CourseQueryRecord[] = [];
const pageQueries: PageQueryRecord[] = [];

let courseRows: CourseRow[] = [];
let courseError: { message: string } | null = null;
let pageRowBody: string | null = null;
let pageError: { message: string } | null = null;

function resetState() {
  courseQueries.length = 0;
  pageQueries.length = 0;
  courseRows = [];
  courseError = null;
  pageRowBody = null;
  pageError = null;
}

const dbStub = {
  from(table: string) {
    if (table === "courses") {
      const record: CourseQueryRecord = { ids: [] };
      const builder = {
        select(columns: string) {
          assert.equal(columns, "id,manifest,revision");
          return builder;
        },
        in(column: string, values: unknown[]) {
          assert.equal(column, "id");
          record.ids = values.map((value) => String(value));
          return builder;
        },
        abortSignal(signal: AbortSignal) {
          record.signal = signal;
          return builder;
        },
        then(
          onFulfilled?: (value: { data: CourseRow[] | null; error: { message: string } | null }) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) {
          courseQueries.push({ ids: [...record.ids], signal: record.signal });
          if (courseError) {
            return Promise.resolve({ data: null, error: courseError }).then(onFulfilled, onRejected);
          }
          const matching = courseRows.filter((row) => record.ids.includes(row.id));
          return Promise.resolve({ data: matching, error: null }).then(onFulfilled, onRejected);
        },
      };
      return builder;
    }

    if (table === "pages") {
      const record: PageQueryRecord = {};
      const builder = {
        select(columns: string) {
          assert.equal(columns, "body");
          return builder;
        },
        eq(column: string, value: unknown) {
          if (column === "course") record.course = String(value);
          if (column === "document_id") record.documentId = String(value);
          if (column === "page") record.page = Number(value);
          return builder;
        },
        abortSignal(signal: AbortSignal) {
          record.signal = signal;
          return builder;
        },
        async maybeSingle() {
          pageQueries.push({ ...record });
          if (pageError) return { data: null, error: pageError };
          return { data: pageRowBody === null ? null : { body: pageRowBody }, error: null };
        },
      };
      return builder;
    }

    throw new Error(`Unexpected table queried: ${table}`);
  },
};

(globalThis as Record<string, unknown>).__FINALS_PAGE_REVISION_DB_STUB__ = () => dbStub;

const dbStubUrl =
  "data:text/javascript," +
  encodeURIComponent(
    [
      "export const database = () => globalThis.__FINALS_PAGE_REVISION_DB_STUB__();",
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

const phpCourse = findCourse("public-health-policy");
assert.ok(phpCourse, "Expected public-health-policy in catalog");
const phpManifest = await manifestDigest(phpCourse.data);

// 1. Bundled catalog.data.pages hit succeeds without any database check.
{
  resetState();
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/pharmacokinetics?view=page&document=l3-slides&page=5"),
    { params: Promise.resolve({ course: "pharmacokinetics" }) },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, max-age=3600");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  const body = (await res.json()) as { text: string; documentId: string; page: number };
  assert.equal(body.documentId, "l3-slides");
  assert.equal(body.page, 5);
  assert.ok(body.text.trim().length > 0, "Expected non-empty bundled page text");
  assert.equal(courseQueries.length, 0, "Bundled page hit must not query public.courses");
  assert.equal(pageQueries.length, 0, "Bundled page hit must not query public.pages");
}

// 2a. Matching active corpus revision returns 200 with Cache-Control: private, max-age=3600
// and forwards request.signal to both courses and pages queries.
{
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: phpManifest, revision: "rev-2026-01" }];
  pageRowBody = "Active revision page text from Postgres";
  const controller = new AbortController();
  const req = new Request(
    "https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1",
    { signal: controller.signal },
  );
  const res = await GET(req, { params: Promise.resolve({ course: "public-health-policy" }) });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, max-age=3600");
  assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
  const body = (await res.json()) as { text: string; documentId: string; page: number };
  assert.equal(body.documentId, "practice-v1");
  assert.equal(body.page, 1);
  assert.equal(body.text, "Active revision page text from Postgres");
  assert.equal(courseQueries.length, 1);
  assert.deepEqual(courseQueries[0].ids, ["public-health-policy"]);
  assert.equal(courseQueries[0].signal, req.signal, "request.signal must be forwarded to courses query");
  assert.equal(pageQueries.length, 1);
  assert.equal(pageQueries[0].course, "public-health-policy");
  assert.equal(pageQueries[0].documentId, "practice-v1");
  assert.equal(pageQueries[0].page, 1);
  assert.equal(pageQueries[0].signal, req.signal, "request.signal must be forwarded to pages query");
}

// 2b. Matching active corpus revision with no matching row in public.pages preserves empty-string fallback.
{
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: phpManifest, revision: "rev-2026-01" }];
  pageRowBody = null;
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Cache-Control"), "private, max-age=3600");
  const body = (await res.json()) as { text: string };
  assert.equal(body.text, "");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 1);
}

// 3a. Mismatched manifest returns 503 with Cache-Control: private, no-store and skips public.pages.
{
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: "0".repeat(64), revision: "rev-stale" }];
  pageRowBody = "STALE TEXT MUST NOT BE SERVED";
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  const body = (await res.json()) as { error?: string };
  assert.ok(body.error, "503 response should include an error message");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 0, "Stale manifest must prevent reading public.pages");
}

// 3b. Empty revision returns 503 with Cache-Control: private, no-store and skips public.pages.
for (const emptyRevision of ["", null] as const) {
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: phpManifest, revision: emptyRevision }];
  pageRowBody = "UNSYNCED TEXT MUST NOT BE SERVED";
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 0, "Empty revision must prevent reading public.pages");
}

// 3c. Missing course row in public.courses returns 503 with Cache-Control: private, no-store and skips public.pages.
{
  resetState();
  courseRows = [];
  pageRowBody = "ORPHAN TEXT MUST NOT BE SERVED";
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 0, "Missing course row must prevent reading public.pages");
}

// 4a. Database error on public.courses query returns 503 with Cache-Control: private, no-store.
{
  resetState();
  courseError = { message: "courses table connection timeout" };
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 0);
}

// 4b. Database error on public.pages query returns 503 with Cache-Control: private, no-store.
{
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: phpManifest, revision: "rev-2026-01" }];
  pageError = { message: "pages table connection timeout" };
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1"),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(courseQueries.length, 1);
  assert.equal(pageQueries.length, 1);
}

// 5. Pre-aborted request.signal returns 503 without querying courses or pages.
{
  resetState();
  courseRows = [{ id: "public-health-policy", manifest: phpManifest, revision: "rev-2026-01" }];
  const controller = new AbortController();
  controller.abort(new DOMException("Client disconnected", "AbortError"));
  const res = await GET(
    new Request("https://oucop-2029.test/api/finals/public-health-policy?view=page&document=practice-v1&page=1", {
      signal: controller.signal,
    }),
    { params: Promise.resolve({ course: "public-health-policy" }) },
  );
  assert.equal(res.status, 503);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  assert.equal(courseQueries.length, 0, "Pre-aborted request must not query public.courses");
  assert.equal(pageQueries.length, 0, "Pre-aborted request must not query public.pages");
}

console.log(
  "Verified finals page viewer corpus revision checks: bundled hits skip DB, matching revisions cache with private max-age=3600 and forward AbortSignal, stale/empty/missing revisions and DB errors return 503 private no-store.",
);
