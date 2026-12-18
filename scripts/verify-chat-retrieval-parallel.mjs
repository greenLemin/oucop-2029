import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";

const BASELINE_PATH = "/tmp/chat-retrieval-baseline.json";
const captureBaseline = process.argv.includes("--capture-baseline");

const bundled = await build({
  stdin: {
    contents: `
      export { courses, findCourse } from "./lib/finals/catalog";
      export { retrieveWorkspaceCourseEvidence } from "./lib/finals/corpus";
      export { retrieveContext } from "./lib/chat/retrieval";
      export { FinalsError } from "./lib/finals/db";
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
      name: "runtime-mocks",
      setup(b) {
        b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
          path: "cloudflare-workers",
          namespace: "mock",
        }));
        b.onResolve({ filter: /^@\/app\/account$/ }, () => ({
          path: "account",
          namespace: "mock",
        }));
        b.onResolve({ filter: /^@\/db$/ }, () => ({
          path: "db",
          namespace: "mock",
        }));
        b.onResolve({ filter: /^\.\/provider$/ }, (args) => {
          if (args.importer.endsWith("/lib/chat/retrieval.ts") || args.importer.endsWith("/lib/chat/models.ts")) {
            return { path: "provider", namespace: "mock" };
          }
          return null;
        });
        b.onLoad({ filter: /^cloudflare-workers$/, namespace: "mock" }, () => ({
          contents: `export const env = {
            FINALS_EMBEDDING_MODEL: "Qwen3 VL Embedding 8B",
            FINALS_EMBEDDING_DIMENSIONS: "128",
            get COURSE_PDFS() { return globalThis.__mockBucket; },
          };`,
        }));
        b.onLoad({ filter: /^account$/, namespace: "mock" }, () => ({
          contents: `export async function getAccount() { return null; }`,
        }));
        b.onLoad({ filter: /^db$/, namespace: "mock" }, () => ({
          contents: `
            export function database() { return globalThis.__mockSupabase; }
            export const study = {
              prepare(sql) {
                return {
                  sql,
                  values: [],
                  bind(...args) {
                    return {
                      sql,
                      values: args,
                      all() { return globalThis.__mockStudyQuery(sql, args); },
                      run() { return globalThis.__mockStudyQuery(sql, args); },
                      async first(col) {
                        const row = (await globalThis.__mockStudyQuery(sql, args)).results[0];
                        return col ? (row?.[col] ?? null) : (row ?? null);
                      },
                    };
                  },
                  all() { return globalThis.__mockStudyQuery(sql, []); },
                  run() { return globalThis.__mockStudyQuery(sql, []); },
                  async first(col) {
                    const row = (await globalThis.__mockStudyQuery(sql, [])).results[0];
                    return col ? (row?.[col] ?? null) : (row ?? null);
                  },
                };
              },
              async batch(items) {
                return Promise.all(items.map((item) => item.all()));
              },
            };
          `,
        }));
        b.onLoad({ filter: /^provider$/, namespace: "mock" }, () => ({
          contents: `
            export const configuredProfiles = () => [];
            export async function embedContent(...args) {
              return globalThis.__mockEmbedContent(...args);
            }
            export async function collectCompletion(...args) {
              return globalThis.__mockCollectCompletion(...args);
            }
          `,
        }));
      },
    },
  ],
});

const mod = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundled.outputFiles[0].text).toString("base64")
);
const { courses, findCourse, retrieveWorkspaceCourseEvidence, retrieveContext, FinalsError } = mod;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function manifestFor(data) {
  const identity = [...data.documents]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, sha256, pages }) => [id, sha256, pages]);
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function createFixtureHarness({ delayMs = 50, failCourses = new Set(), abortOnCourse = null } = {}) {
  const stats = {
    coursesSelect: 0,
    documentsSelect: 0,
    pagesSelect: 0,
    hybridSearch: 0,
    studyQueries: 0,
    r2Get: 0,
    embedCalls: 0,
    maxConcurrentCourses: 0,
    maxConcurrentBranches: 0,
    maxConcurrentMedia: 0,
    inFlightCourses: new Set(),
    inFlightBranches: new Set(),
    inFlightMedia: new Set(),
    events: [],
  };

  function enterBranch(name) {
    stats.inFlightBranches.add(name);
    stats.maxConcurrentBranches = Math.max(stats.maxConcurrentBranches, stats.inFlightBranches.size);
    stats.events.push({ type: "enter", name, t: performance.now() });
  }
  function leaveBranch(name) {
    stats.inFlightBranches.delete(name);
    stats.events.push({ type: "leave", name, t: performance.now() });
  }

  // Build valid corpus fixtures for all 6 courses matching their actual catalog manifests.
  const courseFixtures = new Map();
  for (const summary of courses) {
    const found = findCourse(summary.id);
    const data = found.data;
    const manifest = manifestFor(data);
    const teachingDoc =
      data.documents.find(
        (d) => !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind),
      ) ?? data.documents[0];
    // Pick a page that is in finalScope if present
    let targetPage = 1;
    if (data.finalScope?.teaching) {
      const entry = data.finalScope.teaching[teachingDoc.id];
      if (Array.isArray(entry) && entry.length) targetPage = entry[0];
      else if (entry !== true) {
        const alt = data.documents.find((d) => {
          const scopeEntry = data.finalScope.teaching[d.id];
          return (
            !["exam", "exam-key", "assignment-key", "scope-guide"].includes(d.kind) &&
            (scopeEntry === true || (Array.isArray(scopeEntry) && scopeEntry.length > 0))
          );
        });
        if (alt) {
          const altEntry = data.finalScope.teaching[alt.id];
          targetPage = Array.isArray(altEntry) ? altEntry[0] : 1;
          courseFixtures.set(summary.id, {
            manifest,
            revision: "rev-" + summary.id,
            doc: alt,
            page: targetPage,
            documents: [{ id: alt.id, sha256: alt.sha256, pages: 1 }],
            pages: [
              {
                documentId: alt.id,
                page: targetPage,
                purpose: "teaching",
                text: `Vancomycin renal clearance pharmacokinetics dosing study guide for ${summary.title} explains glomerular filtration and steady state.`,
              },
            ],
          });
          continue;
        }
      }
    }
    courseFixtures.set(summary.id, {
      manifest,
      revision: "rev-" + summary.id,
      doc: teachingDoc,
      page: targetPage,
      documents: [{ id: teachingDoc.id, sha256: teachingDoc.sha256, pages: 1 }],
      pages: [
        {
          documentId: teachingDoc.id,
          page: targetPage,
          purpose: "teaching",
          text: `Vancomycin renal clearance pharmacokinetics dosing study guide for ${summary.title} explains glomerular filtration and steady state.`,
        },
      ],
    });
  }

  const attachments = [
    {
      id: "att-doc-1",
      name: "lecture-notes.pdf",
      mime_type: "application/pdf",
      object_key: "uploads/att-doc-1",
      size: 2048,
      status: "ready",
    },
    {
      id: "att-img-1",
      name: "diagram-1.png",
      mime_type: "image/png",
      object_key: "uploads/att-img-1",
      size: 1024,
      status: "ready",
    },
    {
      id: "att-img-2",
      name: "diagram-2.jpg",
      mime_type: "image/jpeg",
      object_key: "uploads/att-img-2",
      size: 1024,
      status: "ready",
    },
    {
      id: "att-big-img",
      name: "huge-scan.png",
      mime_type: "image/png",
      object_key: "uploads/att-big-img",
      size: 11 * 1024 * 1024,
      status: "ready",
    },
  ];

  const r2Objects = new Map([
    ["uploads/att-img-1", new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])],
    ["uploads/att-img-2", new Uint8Array([255, 216, 255, 224, 5, 6, 7, 8])],
  ]);

  const vectorUnit = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0));

  globalThis.__mockSupabase = {
    from() {
      let courseId = null;
      const chain = {
        select() { return chain; },
        eq(col, val) {
          if (col === "id" || col === "course") courseId = val;
          return chain;
        },
        order() { return chain; },
        async maybeSingle() {
          stats.coursesSelect++;
          const branch = `course:${courseId}:head`;
          stats.inFlightCourses.add(courseId);
          stats.maxConcurrentCourses = Math.max(stats.maxConcurrentCourses, stats.inFlightCourses.size);
          enterBranch(branch);
          try {
            await sleep(delayMs);
            if (abortOnCourse && courseId === abortOnCourse.course) {
              abortOnCourse.controller.abort(new Error("User cancelled"));
            }
            if (failCourses.has(courseId)) {
              return { data: null, error: { message: "Simulated course failure" } };
            }
            const fx = courseFixtures.get(courseId);
            return { data: fx ? { manifest: fx.manifest, revision: fx.revision } : null, error: null };
          } finally {
            leaveBranch(branch);
            stats.inFlightCourses.delete(courseId);
          }
        },
        async range() {
          stats.pagesSelect++;
          const branch = `course:${courseId}:pages`;
          enterBranch(branch);
          try {
            await sleep(delayMs);
            const fx = courseFixtures.get(courseId);
            return { data: fx?.pages ?? [], error: null };
          } finally {
            leaveBranch(branch);
          }
        },
        then(resolve, reject) {
          // Used when awaiting .from("documents").select(...).eq("course", course)
          stats.documentsSelect++;
          const branch = `course:${courseId}:documents`;
          enterBranch(branch);
          sleep(delayMs)
            .then(() => {
              const fx = courseFixtures.get(courseId);
              return { data: fx?.documents ?? [], error: null };
            })
            .finally(() => leaveBranch(branch))
            .then(resolve, reject);
        },
      };
      return chain;
    },
    async rpc(name, params) {
      if (name === "hybrid_search") {
        stats.hybridSearch++;
        const branch = `course:${params.course_id}:hybrid`;
        enterBranch(branch);
        try {
          await sleep(delayMs);
          const fx = courseFixtures.get(params.course_id);
          return {
            data: fx
              ? [{ document_id: fx.doc.id, page: fx.page, score: 0.025 }]
              : [],
            error: null,
          };
        } finally {
          leaveBranch(branch);
        }
      }
      return { data: null, error: { message: "Unknown RPC " + name } };
    },
  };

  globalThis.__mockStudyQuery = async (sql) => {
    stats.studyQueries++;
    if (sql.includes("FROM chat_attachments")) {
      await sleep(Math.min(delayMs, 10));
      return { results: attachments, meta: { changes: 0 }, success: true };
    }
    if (sql.includes("FROM chat_search s")) {
      enterBranch("privateSearch:chunksAt");
      try {
        await sleep(delayMs);
        return {
          results: [
            {
              id: "chunk-1",
              attachment_id: "att-doc-1",
              content: "Vancomycin dosing adjustment in renal impairment with glomerular filtration.",
              locator: JSON.stringify({ page: 2 }),
            },
          ],
          meta: { changes: 0 },
          success: true,
        };
      } finally {
        leaveBranch("privateSearch:chunksAt");
      }
    }
    if (sql.includes("FROM chat_attachment_chunks c")) {
      enterBranch("forced:chunksAt");
      try {
        await sleep(delayMs);
        return {
          results: [
            {
              id: "chunk-2",
              attachment_id: "att-doc-1",
              content: "Forced attachment excerpt on pharmacokinetic clearance.",
              locator: JSON.stringify({ page: 5 }),
            },
          ],
          meta: { changes: 0 },
          success: true,
        };
      } finally {
        leaveBranch("forced:chunksAt");
      }
    }
    if (sql.includes("FROM chat_vector_shards")) {
      enterBranch("privateSearch:shards");
      try {
        await sleep(delayMs);
        return { results: [], meta: { changes: 0 }, success: true };
      } finally {
        leaveBranch("privateSearch:shards");
      }
    }
    if (sql.includes("FROM chat_search WHERE")) {
      enterBranch("history:lexical");
      try {
        await sleep(delayMs);
        return { results: [{ id: "msg-1" }], meta: { changes: 0 }, success: true };
      } finally {
        leaveBranch("history:lexical");
      }
    }
    if (sql.includes("FROM chat_history_vectors")) {
      enterBranch("history:vectors");
      try {
        await sleep(delayMs);
        const bytes = Array.from(new Uint8Array(Float32Array.from(vectorUnit).buffer));
        return {
          results: [{ id: "msg-2", data: bytes }],
          meta: { changes: 0 },
          success: true,
        };
      } finally {
        leaveBranch("history:vectors");
      }
    }
    return { results: [], meta: { changes: 0 }, success: true };
  };

  globalThis.__mockBucket = {
    async get(key) {
      stats.r2Get++;
      stats.inFlightMedia.add(key);
      stats.maxConcurrentMedia = Math.max(stats.maxConcurrentMedia, stats.inFlightMedia.size);
      enterBranch(`r2:${key}`);
      try {
        await sleep(delayMs);
        const bytes = r2Objects.get(key);
        if (!bytes) return null;
        return {
          size: bytes.byteLength,
          async bytes() { return bytes; },
        };
      } finally {
        leaveBranch(`r2:${key}`);
        stats.inFlightMedia.delete(key);
      }
    },
  };

  globalThis.__mockEmbedContent = async () => {
    stats.embedCalls++;
    await sleep(5);
    return [vectorUnit];
  };

  globalThis.__mockCollectCompletion = async () => "Described media";

  return { stats, courseFixtures };
}

function baseInput(overrides = {}) {
  const statuses = [];
  return {
    statuses,
    input: {
      owner: "user-1",
      thread: "thread-1",
      query: "vancomycin renal clearance pharmacokinetics",
      history: [
        { id: "msg-1", parentId: null, role: "user", text: "Earlier question about vancomycin dosing.", status: "complete" },
        { id: "msg-2", parentId: "msg-1", role: "assistant", text: "Earlier answer about renal clearance.", status: "complete" },
      ],
      attachments: ["att-doc-1", "att-img-1", "att-img-2"],
      sourceIds: [],
      evidenceOnly: false,
      credential: "test-key",
      embedding: { alias: "Qwen3 VL Embedding 8B", media: ["image"] },
      model: {
        key: "primary",
        label: "Primary",
        alias: "primary",
        context: 128_000,
        status: "verified",
        efforts: ["medium"],
        media: ["image", "video"],
        includeUsage: true,
      },
      models: [],
      signal: new AbortController().signal,
      onStatus(text) {
        statuses.push(text);
      },
      ...overrides,
    },
  };
}

// 1. Run primary unscoped benchmark & equivalence scenario (cold + warm)
const { stats: coldStats } = createFixtureHarness({ delayMs: 50 });
const { input: coldInput, statuses: coldStatuses } = baseInput();
const t0 = performance.now();
const coldResult = await retrieveContext(coldInput);
const coldMs = performance.now() - t0;

const t1 = performance.now();
const { input: warmInput } = baseInput();
const warmResult = await retrieveContext(warmInput);
const warmMs = performance.now() - t1;

// 2. Partial failure scenario
const { stats: partialStats } = createFixtureHarness({
  delayMs: 10,
  failCourses: new Set(["pharmacokinetics"]),
});
const { input: partialInput, statuses: partialStatuses } = baseInput({ attachments: ["att-doc-1"] });
const partialResult = await retrieveContext(partialInput);

// 3. Missing attachment 404 scenario
const { stats: missingStats } = createFixtureHarness({ delayMs: 10 });
const { input: missingInput } = baseInput({ attachments: ["att-does-not-exist"] });
let missingError = null;
try {
  await retrieveContext(missingInput);
} catch (err) {
  missingError = { isFinalsError: err instanceof FinalsError, status: err.status, message: err.message };
}

// 4. Media budget 413 scenario
const { stats: budgetStats } = createFixtureHarness({ delayMs: 10 });
const { input: budgetInput } = baseInput({ attachments: ["att-big-img"] });
let budgetError = null;
try {
  await retrieveContext(budgetInput);
} catch (err) {
  budgetError = { isFinalsError: err instanceof FinalsError, status: err.status, message: err.message };
}

if (captureBaseline) {
  const snapshot = {
    coldMs: Math.round(coldMs),
    warmMs: Math.round(warmMs),
    coldStats: {
      coursesSelect: coldStats.coursesSelect,
      documentsSelect: coldStats.documentsSelect,
      pagesSelect: coldStats.pagesSelect,
      hybridSearch: coldStats.hybridSearch,
      studyQueries: coldStats.studyQueries,
      r2Get: coldStats.r2Get,
      maxConcurrentCourses: coldStats.maxConcurrentCourses,
      maxConcurrentBranches: coldStats.maxConcurrentBranches,
      maxConcurrentMedia: coldStats.maxConcurrentMedia,
    },
    coldResult,
    warmResult,
    coldStatuses,
    partialResult,
    partialStatuses,
    missingError,
    budgetError,
  };
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(snapshot, null, 2));
  console.log("Captured baseline:", {
    coldMs: snapshot.coldMs,
    warmMs: snapshot.warmMs,
    maxConcurrentCourses: snapshot.coldStats.maxConcurrentCourses,
    maxConcurrentBranches: snapshot.coldStats.maxConcurrentBranches,
    maxConcurrentMedia: snapshot.coldStats.maxConcurrentMedia,
    evidenceCount: coldResult.evidence.length,
    mediaPartsCount: coldResult.mediaParts.length,
    historyCount: coldResult.history.length,
  });
  process.exit(0);
}

// --- Post-fix assertions ---

// A. Concurrency assertions on retrieveContext
assert.ok(
  coldStats.maxConcurrentCourses >= 6,
  `Expected all 6 courses to run concurrently, got maxConcurrentCourses=${coldStats.maxConcurrentCourses}`,
);
assert.ok(
  coldStats.maxConcurrentBranches >= 8,
  `Expected course fan-out + privateSearch + chunksAt + searchHistory to overlap concurrently, got maxConcurrentBranches=${coldStats.maxConcurrentBranches}`,
);
assert.equal(
  coldStats.maxConcurrentMedia,
  2,
  `Expected 2 native media attachments to load concurrently via toMedia, got maxConcurrentMedia=${coldStats.maxConcurrentMedia}`,
);

// B. Concurrency assertion inside retrieveWorkspaceCourseEvidence (getIndex + hybrid_search overlap)
{
  const { stats: wsStats } = createFixtureHarness({ delayMs: 40 });
  const targetCourse = courses[0].id;
  const targetScope = { course: targetCourse, ...findCourse(targetCourse) };
  await retrieveWorkspaceCourseEvidence(
    targetScope,
    "vancomycin renal clearance",
    undefined,
    { alias: "Qwen3 VL Embedding 8B", values: Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0)) },
    new AbortController().signal,
  );
  // Check that hybrid_search started while documents/pages was in flight (or vice versa)
  const hybridEnter = wsStats.events.find((e) => e.type === "enter" && e.name === `course:${targetCourse}:hybrid`);
  const docsEnter = wsStats.events.find((e) => e.type === "enter" && e.name === `course:${targetCourse}:documents`);
  const docsLeave = wsStats.events.find((e) => e.type === "leave" && e.name === `course:${targetCourse}:documents`);
  assert.ok(hybridEnter, "Expected hybrid_search to be called");
  if (docsEnter && docsLeave) {
    assert.ok(
      hybridEnter.t < docsLeave.t,
      `Expected hybrid_search to start concurrently with getIndex (hybridEnter=${hybridEnter.t}, docsLeave=${docsLeave.t})`,
    );
  }
}

// C. Partial failure handling
assert.ok(
  partialStatuses.includes("Some course materials are temporarily unavailable."),
  "Expected partial failure status message",
);
assert.ok(
  partialResult.evidence.length > 0,
  "Expected healthy courses to still contribute evidence on partial failure",
);
assert.ok(
  partialStats.maxConcurrentCourses >= 2,
  "Expected partial failure run to still execute courses concurrently",
);

// D. Missing attachment 404 before embedContent or retrieval
assert.deepEqual(missingError, {
  isFinalsError: true,
  status: 404,
  message: "An attachment is unavailable in this thread.",
});
assert.equal(missingStats.embedCalls, 0, "Expected 404 before embedContent");
assert.equal(missingStats.coursesSelect, 0, "Expected 404 before course lookups");
assert.equal(missingStats.r2Get, 0, "Expected 404 before R2 reads");

// E. Media budget 413 before toMedia R2 reads
assert.deepEqual(budgetError, {
  isFinalsError: true,
  status: 413,
  message: "Attached media exceeds the 10 MiB combined provider limit. Remove a file or upload a smaller clip.",
});
assert.equal(budgetStats.r2Get, 0, "Expected 413 before toMedia R2 reads");

// F. Abort handling
{
  const controller = new AbortController();
  createFixtureHarness({
    delayMs: 20,
    abortOnCourse: { course: courses[0].id, controller },
  });
  const { input: abortInput, statuses: abortStatuses } = baseInput({
    signal: controller.signal,
    attachments: ["att-doc-1"],
  });
  let abortedErr = null;
  try {
    await retrieveContext(abortInput);
  } catch (err) {
    abortedErr = err;
  }
  assert.ok(abortedErr, "Expected aborted retrieveContext to reject");
  assert.equal(abortedErr.message, "User cancelled");
  assert.ok(
    !abortStatuses.includes("Some course materials are temporarily unavailable."),
    "Expected abort not to emit temporary unavailability status",
  );
}

// G. Exact equivalence against baseline snapshot (if present)
let baselineSummary = null;
if (fs.existsSync(BASELINE_PATH)) {
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  assert.deepEqual(coldResult, baseline.coldResult, "Cold retrieveContext output must match baseline exactly");
  assert.deepEqual(warmResult, baseline.warmResult, "Warm retrieveContext output must match baseline exactly");
  assert.deepEqual(partialResult, baseline.partialResult, "Partial-failure output must match baseline exactly");
  assert.deepEqual(missingError, baseline.missingError, "404 error must match baseline exactly");
  assert.deepEqual(budgetError, baseline.budgetError, "413 error must match baseline exactly");
  assert.ok(
    coldMs < baseline.coldMs * 0.45,
    `Expected >55% cold latency reduction (baseline=${baseline.coldMs}ms, postFix=${Math.round(coldMs)}ms)`,
  );
  baselineSummary = {
    baselineColdMs: baseline.coldMs,
    postFixColdMs: Math.round(coldMs),
    coldSpeedup: Number((baseline.coldMs / coldMs).toFixed(2)) + "x",
    baselineWarmMs: baseline.warmMs,
    postFixWarmMs: Math.round(warmMs),
    warmSpeedup: Number((baseline.warmMs / warmMs).toFixed(2)) + "x",
  };
}

console.log("PASS: verify-chat-retrieval-parallel", {
  coldMs: Math.round(coldMs),
  warmMs: Math.round(warmMs),
  maxConcurrentCourses: coldStats.maxConcurrentCourses,
  maxConcurrentBranches: coldStats.maxConcurrentBranches,
  maxConcurrentMedia: coldStats.maxConcurrentMedia,
  ...(baselineSummary ?? {}),
});
