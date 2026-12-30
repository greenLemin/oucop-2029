import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";

const root = process.cwd();
const INACTIVE_COURSE_ID = "public-health-policy";
const ACTIVE_COURSE_ID = "pharmacokinetics";
const OTHER_ACTIVE_COURSE_ID = "pharmacy-practice-iii";

type RuntimeMode = "node-unstubbed" | "worker-stubbed";

type HarnessState = {
  manifestCourses: string[];
  revisionCourses: string[];
  multiCourseCalls: string[][];
  singleCourseCalls: string[];
  startRunCalls: Array<{
    owner: string;
    threadId: string;
    sourceIds?: string[];
    tutorCourse?: string;
  }>;
  revisionsByCourse: Map<string, string>;
};

const harness: HarnessState = {
  manifestCourses: [],
  revisionCourses: [],
  multiCourseCalls: [],
  singleCourseCalls: [],
  startRunCalls: [],
  revisionsByCourse: new Map(),
};

const globalWithHarness = globalThis as typeof globalThis & {
  __activeCourseChatHarness: HarnessState;
};
globalWithHarness.__activeCourseChatHarness = harness;

function resetHarness() {
  harness.manifestCourses = [];
  harness.revisionCourses = [];
  harness.multiCourseCalls = [];
  harness.singleCourseCalls = [];
  harness.startRunCalls = [];
  harness.revisionsByCourse = new Map();
}

type BundledModule = {
  activeCourses: Array<{ id: string; title: string }>;
  courses: Array<{ id: string; title: string }>;
  findCourse: (id: string) => { id: string; title: string; data: { documents: Array<{ id: string; title: string }>; inactive?: boolean } } | undefined;
  findActiveCourse: (id: string) => { id: string; title: string; data: { documents: Array<{ id: string; title: string }>; inactive?: boolean } } | undefined;
  isCourseInactive: (id: string, data?: Record<string, unknown>) => boolean;
  courseSources: (course?: string) => Array<{ id: string; course: string; label: string }>;
  retrieveContext: (input: {
    course?: string;
    tutorPrompt?: string;
    owner: string;
    thread: string;
    query: string;
    history: unknown[];
    attachments: string[];
    preloadedAttachments?: unknown[];
    sourceIds: string[];
    evidenceOnly: boolean;
    credential: string;
    model: unknown;
    models: readonly unknown[];
    signal: AbortSignal;
    onStatus: (text: string) => void;
  }) => Promise<{ evidence: Array<{ id: string; label: string; href: string; text: string }> }>;
  chatAction: (
    request: Request,
    path: string[],
    owner: string,
    tutor?: { course: string; title: string; user: string; guest: boolean; tier?: "guest" | "tutor-account" },
  ) => Promise<Response>;
  tutorGET: (request: Request, context: { params: Promise<{ course: string; path: string[] }> }) => Promise<Response>;
  tutorPOST: (request: Request, context: { params: Promise<{ course: string; path: string[] }> }) => Promise<Response>;
  tutorPATCH: (request: Request, context: { params: Promise<{ course: string; path: string[] }> }) => Promise<Response>;
  tutorDELETE: (request: Request, context: { params: Promise<{ course: string; path: string[] }> }) => Promise<Response>;
  tutorPUT: (request: Request, context: { params: Promise<{ course: string; path: string[] }> }) => Promise<Response>;
  FinalsError: new (message: string, status?: number) => Error & { status: number };
};

async function buildBundle(mode: RuntimeMode, tempDir: string): Promise<BundledModule> {
  const bundled = await build({
    stdin: {
      contents: `
        export { activeCourses, courses, findCourse, findActiveCourse, isCourseInactive } from "./lib/finals/catalog";
        export { courseSources, retrieveContext } from "./lib/chat/retrieval";
        export { chatAction } from "./lib/chat/actions";
        export {
          GET as tutorGET,
          POST as tutorPOST,
          PATCH as tutorPATCH,
          DELETE as tutorDELETE,
          PUT as tutorPUT,
        } from "./app/api/finals/[course]/tutor-chat/[...path]/route";
        export { FinalsError } from "./lib/finals/db";
      `,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    absWorkingDir: root,
    plugins: [
      {
        name: `active-course-chat-fixture-${mode}`,
        setup(builder) {
          builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "workers-env",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^@\/app\/account$/ }, () => ({
            path: "account",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^@\/lib\/finals\/corpus$/ }, () => ({
            path: "corpus",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^(?:@\/lib\/finals\/db|\.\/lib\/finals\/db)$/ }, () => ({
            path: "finals-db",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^\.\/db$/ }, (args) => {
            if (args.importer.includes("/lib/finals/")) {
              return { path: "finals-db", namespace: "fixture" };
            }
            return undefined;
          });
          builder.onResolve({ filter: /^@\/lib\/finals\/ai-admission$/ }, () => ({
            path: "ai-admission",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^@\/lib\/finals\/guest-ai$/ }, () => ({
            path: "guest-ai",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^@\/lib\/chat\/runs$/ }, () => ({
            path: "chat-runs",
            namespace: "fixture",
          }));
          builder.onResolve({ filter: /^\.\/provider$/ }, (args) => {
            if (args.importer.includes("/lib/chat/")) {
              return { path: "chat-provider", namespace: "fixture" };
            }
            return undefined;
          });
          builder.onResolve({ filter: /^@\/db$/ }, () => ({
            path: "db-index",
            namespace: "fixture",
          }));

          if (mode === "worker-stubbed") {
            builder.onResolve({ filter: /public-health-policy\.json$/ }, () => ({
              path: "stubbed-public-health-policy",
              namespace: "fixture",
            }));
            builder.onLoad({ filter: /^stubbed-public-health-policy$/, namespace: "fixture" }, () => ({
              contents:
                "export default { documents: [], pages: [], objectives: [], exams: {}, drills: [], examMeta: {}, inactive: true };",
              loader: "js",
            }));
          }

          builder.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
            contents: `export const env = {};`,
            loader: "js",
          }));

          builder.onLoad({ filter: /^account$/, namespace: "fixture" }, () => ({
            contents: `
              export const getAccount = async () => ({ userId: "user-1", email: "student@example.edu" });
              export const getApiAccount = getAccount;
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^db-index$/, namespace: "fixture" }, () => ({
            contents: `
              export const database = () => { throw new Error("Unexpected database call"); };
              export const study = {
                prepare() {
                  return {
                    bind() {
                      return {
                        async all() { return { results: [] }; },
                        async first() { return null; },
                        async run() { return { meta: { changes: 0 } }; },
                      };
                    },
                  };
                },
                async batch(statements) {
                  return statements.map(() => ({ results: [], meta: { changes: 0 } }));
                },
              };
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^finals-db$/, namespace: "fixture" }, () => ({
            contents: `
              export const config = {};
              export class FinalsError extends Error {
                constructor(message, status = 400, headers = undefined) {
                  super(message);
                  this.name = "FinalsError";
                  this.status = status;
                  this.headers = headers;
                  this.isFinalsError = true;
                }
              }
              export const isFinalsError = (error) => Boolean(error && error.isFinalsError);
              export const json = (payload, status = 200, headers = {}) =>
                new Response(JSON.stringify(payload), {
                  status,
                  headers: { "Content-Type": "application/json", ...headers },
                });
              export const errorResponse = (error) => {
                if (isFinalsError(error)) {
                  return json({ error: error.message }, error.status, error.headers ?? {});
                }
                return json({ error: "Unexpected error." }, 500);
              };
              export const db = () => ({
                prepare() {
                  return {
                    bind() {
                      return {
                        async all() { return { results: [] }; },
                        async first() { return null; },
                        async run() { return { meta: { changes: 0 } }; },
                      };
                    },
                  };
                },
                async batch(statements) {
                  return statements.map(() => ({ results: [], meta: { changes: 0 } }));
                },
              });
              export const bucket = () => ({
                async get() { return null; },
                async put() {},
                async delete() {},
              });
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^ai-admission$/, namespace: "fixture" }, () => ({
            contents: `
              export const admitGuestChatWrite = async () => {};
              export const admitTutorAccountWrite = async () => {};
              export const admitProviderCall = async () => "lease-1";
              export const releaseProviderCall = async () => {};
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^guest-ai$/, namespace: "fixture" }, () => ({
            contents: `
              export const guestQuotaId = () => "guest-1";
              export const guestSession = async () => ({ id: "guest-1" });
              export const requireGuestSameOrigin = () => {};
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^chat-runs$/, namespace: "fixture" }, () => ({
            contents: `
              import { json } from "@/lib/finals/db";
              export async function startRun(_request, owner, threadId, input, tutor) {
                globalThis.__activeCourseChatHarness.startRunCalls.push({
                  owner,
                  threadId,
                  sourceIds: input.sourceIds,
                  tutorCourse: tutor?.course,
                });
                return json({ ok: true, accepted: true }, 200);
              }
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^chat-provider$/, namespace: "fixture" }, () => ({
            contents: `
              export class ProviderError extends Error {}
              export const profiles = [];
              export const configuredProfiles = () => [];
              export const collectCompletion = async () => "";
              export const streamCompletion = async () => "";
              export const embedContent = async () => [];
            `,
            loader: "js",
          }));

          builder.onLoad({ filter: /^corpus$/, namespace: "fixture" }, () => ({
            contents: `
              export const DEFAULT_EMBEDDING_MODEL = "text-embedding-3-small";
              const h = () => globalThis.__activeCourseChatHarness;
              export async function manifestDigest(data) {
                const firstDocId = data?.documents?.[0]?.id ?? "empty";
                const manifest = "manifest:" + firstDocId + ":" + (data?.documents?.length ?? 0);
                h().manifestCourses.push(manifest);
                return manifest;
              }
              export async function currentCorpusRevisions(manifests) {
                const map = new Map();
                for (const { course } of manifests) {
                  h().revisionCourses.push(course);
                  const rev = h().revisionsByCourse.get(course);
                  if (rev) map.set(course, rev);
                }
                return map;
              }
              export async function retrieveWorkspaceMultiCourseEvidence(scopes) {
                h().multiCourseCalls.push(scopes.map((s) => s.course));
                const grouped = new Map();
                for (const scope of scopes) {
                  const firstDoc = scope.data.documents[0];
                  grouped.set(
                    scope.course,
                    firstDoc
                      ? [{
                          score: 10,
                          text: "Grounded passage from " + scope.course,
                          source: { documentId: firstDoc.id, label: firstDoc.title, page: 1 },
                        }]
                      : [],
                  );
                }
                return grouped;
              }
              export async function retrieveWorkspaceCourseEvidence(scope) {
                h().singleCourseCalls.push(scope.course);
                const firstDoc = scope.data.documents[0];
                return firstDoc
                  ? [{
                      score: 10,
                      text: "Grounded passage from " + scope.course,
                      source: { documentId: firstDoc.id, label: firstDoc.title, page: 1 },
                    }]
                  : [];
              }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const outFile = path.join(tempDir, `bundle-${mode}.mjs`);
  await writeFile(outFile, bundled.outputFiles[0].text, "utf8");
  return (await import(outFile)) as BundledModule;
}

async function verifyMode(mode: RuntimeMode, tempDir: string) {
  const mod = await buildBundle(mode, tempDir);

  // 1. Catalog helpers: isCourseInactive, findActiveCourse, and preserved findCourse
  assert.equal(
    mod.isCourseInactive(INACTIVE_COURSE_ID),
    true,
    `[${mode}] isCourseInactive(${INACTIVE_COURSE_ID}) must be true`,
  );
  assert.equal(
    mod.isCourseInactive(ACTIVE_COURSE_ID),
    false,
    `[${mode}] isCourseInactive(${ACTIVE_COURSE_ID}) must be false`,
  );
  assert.equal(
    mod.isCourseInactive(ACTIVE_COURSE_ID, { inactive: true }),
    true,
    `[${mode}] isCourseInactive must treat inactive: true stub payload as inactive`,
  );
  assert.equal(
    mod.isCourseInactive(ACTIVE_COURSE_ID, {
      documents: [],
      objectives: [],
      exams: {},
      drills: [],
      examMeta: {},
    }),
    true,
    `[${mode}] isCourseInactive must treat empty metadata stub shape as inactive`,
  );
  assert.equal(
    mod.isCourseInactive("unknown-course"),
    false,
    `[${mode}] isCourseInactive("unknown-course") must be false`,
  );

  assert.equal(
    mod.findActiveCourse(INACTIVE_COURSE_ID),
    undefined,
    `[${mode}] findActiveCourse(${INACTIVE_COURSE_ID}) must return undefined`,
  );
  assert.equal(
    mod.findActiveCourse("unknown-course"),
    undefined,
    `[${mode}] findActiveCourse("unknown-course") must return undefined`,
  );
  const activeCourse = mod.findActiveCourse(ACTIVE_COURSE_ID);
  assert.ok(activeCourse, `[${mode}] findActiveCourse(${ACTIVE_COURSE_ID}) must return active course`);
  assert.ok(activeCourse.data.documents.length > 0, `[${mode}] active course must have documents`);

  // Preserve findCourse behavior for historical views, storage GC, guest migration, admin routes
  const historicalPhp = mod.findCourse(INACTIVE_COURSE_ID);
  assert.ok(historicalPhp, `[${mode}] findCourse(${INACTIVE_COURSE_ID}) must still resolve`);
  if (mode === "node-unstubbed") {
    assert.equal(
      historicalPhp.data.documents.length,
      16,
      `[${mode}] unstubbed public-health-policy should have 16 documents in findCourse`,
    );
  } else {
    assert.equal(
      historicalPhp.data.documents.length,
      0,
      `[${mode}] stubbed public-health-policy should have 0 documents in findCourse`,
    );
    assert.equal(historicalPhp.data.inactive, true, `[${mode}] stubbed course should carry inactive: true`);
  }

  // 2. courseSources() excludes inactive courses for both unscoped and scoped calls
  const allSources = mod.courseSources();
  assert.ok(allSources.length > 0, `[${mode}] courseSources() must return active course documents`);
  assert.equal(
    allSources.filter((s) => s.id.startsWith(`${INACTIVE_COURSE_ID}:`)).length,
    0,
    `[${mode}] courseSources() must return 0 documents for ${INACTIVE_COURSE_ID}`,
  );
  assert.deepEqual(
    mod.courseSources(INACTIVE_COURSE_ID),
    [],
    `[${mode}] courseSources(${INACTIVE_COURSE_ID}) must return 0 documents`,
  );
  assert.deepEqual(
    mod.courseSources("unknown-course"),
    [],
    `[${mode}] courseSources("unknown-course") must return 0 documents`,
  );
  const pkSources = mod.courseSources(ACTIVE_COURSE_ID);
  assert.ok(pkSources.length > 0, `[${mode}] courseSources(${ACTIVE_COURSE_ID}) must return documents`);
  assert.ok(
    pkSources.every((s) => s.id.startsWith(`${ACTIVE_COURSE_ID}:`)),
    `[${mode}] courseSources(${ACTIVE_COURSE_ID}) must only return documents for that course`,
  );

  // 3. retrieveContext() excludes inactive courses before manifestDigest, currentCorpusRevisions, and notifyCourseUnavailable
  {
    resetHarness();
    for (const c of mod.activeCourses) {
      harness.revisionsByCourse.set(c.id, `rev-${c.id}`);
    }
    // Intentionally omit INACTIVE_COURSE_ID from revisionsByCourse to verify no false warning is emitted
    const statuses: string[] = [];
    const result = await mod.retrieveContext({
      owner: "user-1",
      thread: crypto.randomUUID(),
      query: "half-life clearance steady state",
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: [],
      evidenceOnly: false,
      credential: "",
      model: { key: "test", label: "Test", context: 32000, efforts: ["off"], defaultEffort: "off", status: "ready", media: [] },
      models: [],
      signal: new AbortController().signal,
      onStatus: (text) => statuses.push(text),
    });

    assert.ok(
      !harness.revisionCourses.includes(INACTIVE_COURSE_ID),
      `[${mode}] unscoped Private Chat must never query currentCorpusRevisions for ${INACTIVE_COURSE_ID}`,
    );
    assert.deepEqual(
      [...harness.revisionCourses].sort(),
      mod.activeCourses.map((c) => c.id).sort(),
      `[${mode}] unscoped Private Chat must query revisions only for activeCourses`,
    );
    assert.equal(harness.multiCourseCalls.length, 1, `[${mode}] unscoped Private Chat should call multi-course retrieval once`);
    assert.ok(
      !harness.multiCourseCalls[0].includes(INACTIVE_COURSE_ID),
      `[${mode}] multi-course retrieval must never include ${INACTIVE_COURSE_ID}`,
    );
    assert.ok(
      !statuses.includes("Some course materials are temporarily unavailable."),
      `[${mode}] unscoped Private Chat must not emit false unavailability warning when all active courses have revisions`,
    );
    assert.ok(result.evidence.length > 0, `[${mode}] unscoped Private Chat should return grounded active evidence`);
    assert.ok(
      result.evidence.every((item) => !item.href.includes(INACTIVE_COURSE_ID)),
      `[${mode}] unscoped Private Chat evidence must never cite ${INACTIVE_COURSE_ID}`,
    );
  }

  // 3b. retrieveContext() with inactive Tutor Chat course scope
  {
    resetHarness();
    const statuses: string[] = [];
    await mod.retrieveContext({
      course: INACTIVE_COURSE_ID,
      owner: "user-1",
      thread: crypto.randomUUID(),
      query: "epidemiology incidence prevalence",
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: [],
      evidenceOnly: false,
      credential: "",
      model: { key: "test", label: "Test", context: 32000, efforts: ["off"], defaultEffort: "off", status: "ready", media: [] },
      models: [],
      signal: new AbortController().signal,
      onStatus: (text) => statuses.push(text),
    });

    assert.equal(harness.manifestCourses.length, 0, `[${mode}] inactive course scope must not hash manifests`);
    assert.equal(harness.revisionCourses.length, 0, `[${mode}] inactive course scope must not check revisions`);
    assert.equal(harness.multiCourseCalls.length, 0, `[${mode}] inactive course scope must not run multi-course retrieval`);
    assert.equal(harness.singleCourseCalls.length, 0, `[${mode}] inactive course scope must not run single-course retrieval`);
    assert.ok(
      !statuses.includes("Some course materials are temporarily unavailable."),
      `[${mode}] inactive course scope must not emit unavailability status`,
    );
  }

  // 3c. retrieveContext() with stale inactive course sourceId
  {
    resetHarness();
    const statuses: string[] = [];
    await mod.retrieveContext({
      owner: "user-1",
      thread: crypto.randomUUID(),
      query: "policy",
      history: [],
      attachments: [],
      preloadedAttachments: [],
      sourceIds: [`${INACTIVE_COURSE_ID}:doc-1`],
      evidenceOnly: false,
      credential: "",
      model: { key: "test", label: "Test", context: 32000, efforts: ["off"], defaultEffort: "off", status: "ready", media: [] },
      models: [],
      signal: new AbortController().signal,
      onStatus: (text) => statuses.push(text),
    });

    assert.equal(harness.manifestCourses.length, 0, `[${mode}] stale inactive sourceId must not hash manifests`);
    assert.equal(harness.revisionCourses.length, 0, `[${mode}] stale inactive sourceId must not check revisions`);
    assert.equal(harness.singleCourseCalls.length, 0, `[${mode}] stale inactive sourceId must not query evidence`);
  }

  // 4. chatAction() source listing & sourceIds validation for Private Chat and Tutor Chat
  {
    resetHarness();
    const sourcesResp = await mod.chatAction(
      new Request("https://oucop-2029.app/api/chat/sources", { method: "GET" }),
      ["sources"],
      "user-1",
    );
    assert.equal(sourcesResp.status, 200);
    const sourcesPayload = (await sourcesResp.json()) as { sources: Array<{ id: string }> };
    assert.equal(
      sourcesPayload.sources.filter((s) => s.id.startsWith(`${INACTIVE_COURSE_ID}:`)).length,
      0,
      `[${mode}] Private Chat GET /sources must exclude ${INACTIVE_COURSE_ID}`,
    );

    const threadId = crypto.randomUUID();
    const makeRunReq = (sourceIds: string[]) =>
      new Request(`https://oucop-2029.app/api/chat/threads/${threadId}/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: crypto.randomUUID(),
          text: "Explain this",
          model: "deepseek",
          effort: "off",
          sourceIds,
        }),
      });

    // Private Chat rejects inactive course sourceId
    await assert.rejects(
      () => mod.chatAction(makeRunReq([`${INACTIVE_COURSE_ID}:doc-1`]), ["threads", threadId, "runs"], "user-1"),
      (error: unknown) => {
        assert.ok(error instanceof mod.FinalsError, `[${mode}] expected FinalsError`);
        assert.equal(error.status, 400);
        return true;
      },
      `[${mode}] Private Chat must reject inactive course sourceIds`,
    );
    assert.equal(harness.startRunCalls.length, 0, `[${mode}] rejected Private Chat run must not call startRun`);

    // Private Chat rejects unknown sourceId
    await assert.rejects(
      () => mod.chatAction(makeRunReq(["nonexistent:doc-1"]), ["threads", threadId, "runs"], "user-1"),
      (error: unknown) => {
        assert.ok(error instanceof mod.FinalsError);
        assert.equal(error.status, 400);
        return true;
      },
      `[${mode}] Private Chat must reject unknown sourceIds`,
    );

    // Private Chat accepts valid active course sourceId
    const validActiveSourceId = pkSources[0].id;
    const validPrivateResp = await mod.chatAction(
      makeRunReq([validActiveSourceId]),
      ["threads", threadId, "runs"],
      "user-1",
    );
    assert.equal(validPrivateResp.status, 200);
    assert.equal(harness.startRunCalls.length, 1);
    assert.deepEqual(harness.startRunCalls[0].sourceIds, [validActiveSourceId]);

    // Tutor Chat rejects inactive course sourceId and other active course sourceId
    const tutorScope = {
      course: ACTIVE_COURSE_ID,
      title: activeCourse.title,
      user: "user-1",
      guest: false,
      tier: "tutor-account" as const,
    };
    const otherActiveSourceId = mod.courseSources(OTHER_ACTIVE_COURSE_ID)[0].id;

    await assert.rejects(
      () =>
        mod.chatAction(
          makeRunReq([`${INACTIVE_COURSE_ID}:doc-1`]),
          ["threads", threadId, "runs"],
          "tutor:owner",
          tutorScope,
        ),
      (error: unknown) => {
        assert.ok(error instanceof mod.FinalsError);
        assert.equal(error.status, 400);
        assert.equal(error.message, "Choose materials from this course.");
        return true;
      },
      `[${mode}] Tutor Chat must reject inactive course sourceIds`,
    );

    await assert.rejects(
      () =>
        mod.chatAction(
          makeRunReq([otherActiveSourceId]),
          ["threads", threadId, "runs"],
          "tutor:owner",
          tutorScope,
        ),
      (error: unknown) => {
        assert.ok(error instanceof mod.FinalsError);
        assert.equal(error.status, 400);
        assert.equal(error.message, "Choose materials from this course.");
        return true;
      },
      `[${mode}] Tutor Chat must reject another course's sourceIds`,
    );

    // Tutor Chat accepts its own active course sourceId
    const validTutorResp = await mod.chatAction(
      makeRunReq([validActiveSourceId]),
      ["threads", threadId, "runs"],
      "tutor:owner",
      tutorScope,
    );
    assert.equal(validTutorResp.status, 200);
    assert.equal(harness.startRunCalls.length, 2);
  }

  // 5. Tutor Chat API route returns HTTP 404 for inactive courses across GET, POST, PATCH, DELETE, PUT
  {
    resetHarness();
    const methods: Array<[string, typeof mod.tutorGET]> = [
      ["GET", mod.tutorGET],
      ["POST", mod.tutorPOST],
      ["PATCH", mod.tutorPATCH],
      ["DELETE", mod.tutorDELETE],
      ["PUT", mod.tutorPUT],
    ];
    for (const [method, handler] of methods) {
      const request = new Request(`https://oucop-2029.app/api/finals/${INACTIVE_COURSE_ID}/tutor-chat/sources`, {
        method,
        headers: { Origin: "https://oucop-2029.app" },
      });
      const response = await handler(request, {
        params: Promise.resolve({ course: INACTIVE_COURSE_ID, path: ["sources"] }),
      });
      assert.equal(
        response.status,
        404,
        `[${mode}] Tutor Chat ${method} for inactive course ${INACTIVE_COURSE_ID} must return 404`,
      );
      const payload = (await response.json()) as { error?: string };
      assert.equal(
        payload.error,
        "This course is unavailable.",
        `[${mode}] Tutor Chat ${method} 404 message must match Finals course API convention`,
      );
    }

    // Unknown course also returns 404 with matching message
    const unknownResp = await mod.tutorGET(
      new Request("https://oucop-2029.app/api/finals/unknown-course/tutor-chat/sources", { method: "GET" }),
      { params: Promise.resolve({ course: "unknown-course", path: ["sources"] }) },
    );
    assert.equal(unknownResp.status, 404);
    assert.deepEqual(await unknownResp.json(), { error: "This course is unavailable." });

    // Active course succeeds with 200 and returns only that course's sources
    const activeResp = await mod.tutorGET(
      new Request(`https://oucop-2029.app/api/finals/${ACTIVE_COURSE_ID}/tutor-chat/sources`, { method: "GET" }),
      { params: Promise.resolve({ course: ACTIVE_COURSE_ID, path: ["sources"] }) },
    );
    assert.equal(activeResp.status, 200, `[${mode}] Tutor Chat GET /sources for active course must return 200`);
    const activePayload = (await activeResp.json()) as { sources: Array<{ id: string }> };
    assert.ok(activePayload.sources.length > 0);
    assert.ok(activePayload.sources.every((s) => s.id.startsWith(`${ACTIVE_COURSE_ID}:`)));
  }

  console.log(`Active-course chat checks passed for ${mode}.`);
}

const tempDir = await mkdtemp(path.join(tmpdir(), "verify-active-course-chat-"));
try {
  await verifyMode("node-unstubbed", tempDir);
  await verifyMode("worker-stubbed", tempDir);
  console.log("All active-course catalog, retrieval, chatAction, and Tutor Chat route checks passed.");
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
