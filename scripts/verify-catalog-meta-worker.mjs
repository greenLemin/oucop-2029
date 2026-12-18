import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const allFiles = (await readdir(server, { recursive: true })).filter(
  (file) => /\.[cm]?js$/.test(file),
);
const orderedFiles = [
  "index.js",
  ...allFiles.filter((file) => file !== "index.js"),
];

// Verify static catalog-meta chunk exists and stays under 20 KiB uncompressed.
const metaChunkFiles = orderedFiles.filter((file) =>
  /(?:^|\/)catalog-meta-[^/]+\.js$/.test(file),
);
assert.equal(
  metaChunkFiles.length,
  1,
  `Expected exactly 1 static catalog-meta chunk, found: ${metaChunkFiles.join(", ")}`,
);
const metaChunkSource = await readFile(new URL(metaChunkFiles[0], server), "utf8");
const metaChunkBytes = Buffer.byteLength(metaChunkSource, "utf8");
assert.ok(
  metaChunkBytes < 20 * 1024,
  `Static catalog-meta chunk is ${metaChunkBytes} bytes, exceeding 20 KiB budget`,
);
assert.ok(
  !metaChunkSource.includes("brotliDecompressSync"),
  "Static catalog-meta chunk must not reference brotliDecompressSync",
);

// Instrument brotliDecompressSync in-memory across built RSC chunks and expose
// per-request and cumulative counts via response headers on the worker entrypoint.
let instrumentedZlibImports = 0;
const modules = await Promise.all(
  orderedFiles.map(async (file) => {
    const filePath = fileURLToPath(new URL(file, server));
    let contents = await readFile(filePath, "utf8");

    const zlibImport = /import\s*\{\s*brotliDecompressSync\s+as\s+(\w+)\s*\}\s*from\s*["']node:zlib["'];?/;
    if (zlibImport.test(contents)) {
      instrumentedZlibImports++;
      contents = contents.replace(
        zlibImport,
        (_, alias) =>
          `import{brotliDecompressSync as __rawBrotliDecompressSync}from"node:zlib";` +
          `const ${alias}=(...args)=>{globalThis.__brotliDecompressCount=(globalThis.__brotliDecompressCount??0)+1;return __rawBrotliDecompressSync(...args);};`,
      );
    }

    if (file === "index.js") {
      const defaultExport = /export\s*\{\s*(\w+)\s+as\s+default\s*\}\s*;?\s*$/;
      assert.match(
        contents,
        defaultExport,
        "Unexpected dist/server/index.js default export shape",
      );
      contents = contents.replace(
        defaultExport,
        (_, entry) =>
          `const __wrappedDefault={...${entry},async fetch(req,env,ctx){` +
          `const before=globalThis.__brotliDecompressCount??0;` +
          `const res=await ${entry}.fetch(req,env,ctx);` +
          `const after=globalThis.__brotliDecompressCount??0;` +
          `const headers=new Headers(res.headers);` +
          `headers.set("x-brotli-decompress-count",String(after));` +
          `headers.set("x-brotli-decompress-delta",String(after-before));` +
          `return new Response(res.body,{status:res.status,statusText:res.statusText,headers});` +
          `}};export{__wrappedDefault as default};`,
      );
    }

    return {
      type: "ESModule",
      path: filePath,
      contents,
    };
  }),
);

assert.ok(
  instrumentedZlibImports >= 1,
  "Expected at least one built server chunk importing brotliDecompressSync",
);

const courseList = [
  { id: "pharmacy-practice-iii", title: "Pharmacy Practice III", active: true },
  { id: "pharmacokinetics", title: "Pharmacokinetics", active: true },
  { id: "pharmaceutical-biotechnology", title: "Pharmaceutical Biotechnology", active: true },
  { id: "pharmaceutical-care-i-health-module", title: "Pharmaceutical Care I - Health Module", active: true },
  { id: "public-health-policy", title: "Public Health & Policy", active: false },
  { id: "principles-of-drug-action-ii", title: "Principles of Drug Action II", active: true },
];

const includeInactive = process.env.INCLUDE_INACTIVE_COURSES === "1";
const expectedByCourse = new Map();
const expectedSources = [];
for (const course of courseList) {
  const data = JSON.parse(
    await readFile(new URL(`../data/${course.id}.json`, import.meta.url), "utf8"),
  );
  const excluded = new Set(data.finalScope?.excludedObjectiveIds ?? []);
  const objectives = excluded.size
    ? data.objectives.filter(({ id }) => !excluded.has(id)).length
    : data.objectives.length;
  expectedByCourse.set(course.id, {
    title: course.title,
    active: course.active,
    exams: Object.keys(data.exams).length,
    documents: data.documents.length,
    objectives,
  });
  if (!includeInactive && !course.active) continue;
  for (const doc of data.documents) {
    expectedSources.push({
      id: `${course.id}:${doc.id}`,
      course: course.title,
      label: doc.title,
    });
  }
}

const worker = new Miniflare({
  modules,
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "catalog-meta-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    FINALS_PRIVATE_CHAT: "true",
    FINALS_LIVE_AI: "false",
    FINALS_MAINTENANCE: "false",
    GUIDED_LEARNING_OWNER_ID: "owner",
    GUIDED_LEARNING_OWNER_EMAIL: "owner@test.invalid",
    STUDY_AI_API_KEY: "fixture-unused",
    SUPABASE_URL: "https://supabase.test.invalid",
    SUPABASE_SECRET_KEY: "fixture-secret-key",
    FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key-for-worker-tests",
  },
  async outboundService(request) {
    const url = new URL(request.url);
    if (url.hostname === "supabase.test.invalid" && url.pathname.endsWith("/auth/v1/user")) {
      return Response.json({
        id: "owner",
        email: "owner@test.invalid",
        email_confirmed_at: "2026-01-01T00:00:00Z",
        app_metadata: { oucop_admin: true },
      });
    }
    throw new Error(`Unexpected outbound request: ${request.method} ${request.url}`);
  },
});

try {
  // 1. Cold request to "/" must trigger 0 brotli decompressions and render all 5 active courses with exact counts.
  const homeRes = await worker.dispatchFetch("http://localhost/");
  const homeHtml = await homeRes.text();
  assert.equal(homeRes.status, 200, "GET / should return 200");
  assert.equal(
    homeRes.headers.get("x-brotli-decompress-count"),
    "0",
    "Cold GET / triggered brotliDecompressSync",
  );
  assert.equal(
    homeRes.headers.get("x-brotli-decompress-delta"),
    "0",
    "Cold GET / delta should be 0",
  );

  const normalizedHomeHtml = homeHtml.replace(/\\"/g, '"');
  for (const [id, expected] of expectedByCourse.entries()) {
    if (!expected.active) continue;
    assert.ok(homeHtml.includes(expected.title), `Home HTML missing active course title: ${expected.title}`);
    assert.ok(homeHtml.includes(`/courses/${id}`), `Home HTML missing course link: /courses/${id}`);
    // Verify the serialized props for this course card contain exact counts.
    const propSnippet = `"id":"${id}"`;
    assert.ok(normalizedHomeHtml.includes(propSnippet), `Home HTML missing RSC payload for ${id}`);
    assert.ok(
      normalizedHomeHtml.includes(`"exams":${expected.exams},"documents":${expected.documents},"objectives":${expected.objectives}`),
      `Home HTML missing exact counts for ${id} (exams=${expected.exams}, documents=${expected.documents}, objectives=${expected.objectives})`,
    );
  }

  // 2. Cold request to "GET /api/chat/sources" must trigger 0 brotli decompressions and return all 202 sources.
  const sourcesRes = await worker.dispatchFetch("http://localhost/api/chat/sources", {
    headers: {
      cookie: "oucop_access=fixture-owner-token",
    },
  });
  const sourcesJson = await sourcesRes.json();
  assert.equal(sourcesRes.status, 200, `GET /api/chat/sources failed: ${JSON.stringify(sourcesJson)}`);
  assert.equal(
    sourcesRes.headers.get("x-brotli-decompress-count"),
    "0",
    "Cold GET /api/chat/sources triggered brotliDecompressSync",
  );
  assert.equal(
    sourcesRes.headers.get("x-brotli-decompress-delta"),
    "0",
    "Cold GET /api/chat/sources delta should be 0",
  );
  assert.equal(sourcesJson.sources.length, expectedSources.length, `Expected ${expectedSources.length} total course sources`);
  assert.deepEqual(
    sourcesJson.sources,
    expectedSources,
    "GET /api/chat/sources response does not match data/*.json",
  );

  // 3. Opening a single course route decompresses only that 1 course file (and caches it on subsequent requests).
  const courseRes = await worker.dispatchFetch("http://localhost/courses/pharmacokinetics");
  await courseRes.text();
  assert.equal(courseRes.status, 200, "GET /courses/pharmacokinetics should return 200");
  assert.equal(
    courseRes.headers.get("x-brotli-decompress-delta"),
    "1",
    "Opening a single course route should decompress exactly 1 course file",
  );
  assert.equal(
    courseRes.headers.get("x-brotli-decompress-count"),
    "1",
    "Total brotli decompressions after opening 1 course should be 1",
  );

  const cachedCourseRes = await worker.dispatchFetch("http://localhost/courses/pharmacokinetics");
  await cachedCourseRes.text();
  assert.equal(cachedCourseRes.status, 200);
  assert.equal(
    cachedCourseRes.headers.get("x-brotli-decompress-delta"),
    "0",
    "Re-opening the same course should reuse cached data without decompressing again",
  );

  console.log(
    `Verified build-time catalog metadata: 0 brotli decompressions on GET / and GET /api/chat/sources (${expectedSources.length} sources), 1 decompression on single course route, static chunk ${metaChunkBytes} bytes.`,
  );
} finally {
  await worker.dispose();
}
