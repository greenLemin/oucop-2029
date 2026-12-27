import assert from "node:assert/strict";
import { env } from "cloudflare:workers";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { AuthClient } from "@supabase/auth-js";
import { PostgrestClient } from "@supabase/postgrest-js";
import {
  SUPABASE_AUTH_TIMEOUT_MS,
  SUPABASE_FETCH_TIMEOUT_MS,
  study,
  supabaseAuthFetch,
  supabaseFetch,
} from "../db";
import { isAuthOutageError } from "../lib/auth-outage";
import {
  runWithSubrequestBudget,
  subrequestCount,
} from "../lib/subrequest-budget";
import {
  CLEANUP_DEADLINE_MS,
  runWithDetachedSupabaseContext,
  runWithRequestSignal,
  runWithWaitUntil,
  settleCleanup,
} from "../lib/worker-context";
import type { CourseData } from "../lib/finals/types";

type FetchCallRecord = {
  url: string;
  signal: AbortSignal | null;
  headers: Headers;
  aborted: boolean;
  reason: unknown;
};

function createHangingFetch(records: FetchCallRecord[]) {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : null);
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const record: FetchCallRecord = {
      url,
      signal,
      headers,
      aborted: Boolean(signal?.aborted),
      reason: signal?.aborted ? signal.reason : undefined,
    };
    records.push(record);
    return new Promise<Response>((_resolve, reject) => {
      const keepalive = setTimeout(
        () => reject(new Error("Hanging fetch was never aborted")),
        5_000,
      );
      const onAbort = () => {
        clearTimeout(keepalive);
        record.aborted = true;
        record.reason = signal?.reason;
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
      };
      if (signal?.aborted) {
        onAbort();
      } else {
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  };
}

// 1. Default constants sanity
assert.ok(
  SUPABASE_FETCH_TIMEOUT_MS >= 10_000 && SUPABASE_FETCH_TIMEOUT_MS <= 30_000,
  `Expected reasonable default SUPABASE_FETCH_TIMEOUT_MS, got ${SUPABASE_FETCH_TIMEOUT_MS}`,
);
assert.ok(
  SUPABASE_AUTH_TIMEOUT_MS > 0 &&
    SUPABASE_AUTH_TIMEOUT_MS < SUPABASE_FETCH_TIMEOUT_MS,
  `Expected SUPABASE_AUTH_TIMEOUT_MS (${SUPABASE_AUTH_TIMEOUT_MS}) < SUPABASE_FETCH_TIMEOUT_MS (${SUPABASE_FETCH_TIMEOUT_MS})`,
);
assert.equal(
  supabaseFetch.auth,
  supabaseAuthFetch,
  "supabaseFetch.auth must reference supabaseAuthFetch",
);

// 2. supabaseFetch without init.signal aborts and rejects after configured timeout
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const started = performance.now();
    await runWithSubrequestBudget(async () => {
      await assert.rejects(
        () => supabaseFetch("https://example.supabase.co/rest/v1/pages", undefined, 40),
        (error: unknown) =>
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError"),
        "supabaseFetch without init.signal must reject on timeout",
      );
      assert.equal(subrequestCount(), 1, "supabaseFetch must still count subrequests");
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `Expected fast timeout, took ${elapsed}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true, "underlying fetch must be aborted");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 3. supabaseFetch with caller init.signal aborts immediately when caller aborts
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const controller = new AbortController();
    const reason = new DOMException("caller cancelled", "AbortError");
    const promise = supabaseFetch(
      "https://example.supabase.co/rest/v1/pages",
      { signal: controller.signal },
      10_000,
    );
    setTimeout(() => controller.abort(reason), 20);
    const started = performance.now();
    await assert.rejects(
      () => promise,
      (error: unknown) => error === reason,
      "supabaseFetch must propagate caller abort reason immediately",
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `Expected immediate caller abort, took ${elapsed}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);
    assert.equal(records[0].reason, reason);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 4. supabaseFetch with un-aborted caller init.signal still enforces timeout ceiling
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const controller = new AbortController();
    const started = performance.now();
    await assert.rejects(
      () =>
        supabaseFetch(
          "https://example.supabase.co/rest/v1/pages",
          { signal: controller.signal },
          40,
        ),
      (error: unknown) =>
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError"),
      "supabaseFetch must still time out when caller signal does not abort",
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `Expected composed timeout ceiling, took ${elapsed}ms`);
    assert.equal(controller.signal.aborted, false, "caller signal must remain untouched");
    assert.equal(records[0].aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 5. supabaseFetch preserves Accept-Encoding: gzip on Cloudflare Workers
{
  const originalFetch = globalThis.fetch;
  const originalNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const records: FetchCallRecord[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    records.push({
      url,
      signal: init?.signal ?? null,
      headers: new Headers(init?.headers),
      aborted: false,
      reason: undefined,
    });
    return Promise.resolve(new Response("ok", { status: 200 }));
  }) as typeof fetch;
  Object.defineProperty(globalThis, "navigator", {
    value: { userAgent: "Cloudflare-Workers" },
    configurable: true,
    writable: true,
  });
  try {
    const res = await supabaseFetch("https://example.supabase.co/rest/v1/pages");
    assert.equal(res.status, 200);
    assert.equal(records.length, 1);
    assert.equal(records[0].headers.get("accept-encoding"), "gzip");
    assert.ok(records[0].signal instanceof AbortSignal);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigatorDesc) {
      Object.defineProperty(globalThis, "navigator", originalNavigatorDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  }
}

// 6. AuthClient with supabaseAuthFetch fails fast in 1 attempt on timeout (no 28s refreshSession retry loop)
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const auth = new AuthClient({
      url: "https://example.supabase.co/auth/v1",
      headers: { apikey: "test-key", Authorization: "Bearer test-key" },
      fetch: (input, init) => supabaseAuthFetch(input, init, 40),
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      hasCustomAuthorizationHeader: true,
    });

    const cases: Array<[string, () => Promise<{ error: unknown }>]> = [
      ["getUser", () => auth.getUser("access-token")],
      ["refreshSession", () => auth.refreshSession({ refresh_token: "refresh-token" })],
      [
        "signInWithPassword",
        () => auth.signInWithPassword({ email: "student@example.edu", password: "password123" }),
      ],
      [
        "signUp",
        () => auth.signUp({ email: "student@example.edu", password: "password123" }),
      ],
      ["admin.signOut", () => auth.admin.signOut("access-token", "local")],
    ];

    for (const [label, fn] of cases) {
      records.length = 0;
      const started = performance.now();
      const result = await fn();
      const elapsed = performance.now() - started;
      assert.equal(records.length, 1, `${label}: expected exactly 1 fetch attempt, got ${records.length}`);
      assert.equal(records[0].aborted, true, `${label}: underlying fetch must be aborted on timeout`);
      assert.ok(elapsed < 1_000, `${label}: expected fail-fast timeout, took ${elapsed}ms`);
      assert.ok(result.error, `${label}: expected auth error on timeout`);
      assert.equal(
        isAuthOutageError(result.error),
        true,
        `${label}: timeout error must trigger outage fallback`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 7. Corpus queries wire .abortSignal(signal) through real PostgrestClient and abort underlying fetches immediately
{
  type CorpusTestFixture = {
    rest: PostgrestClient;
  };
  const globalCorpus = globalThis as typeof globalThis & {
    __timeoutCorpusFixture?: CorpusTestFixture;
  };

  const bundled = await build({
    stdin: {
      contents: `export {
        currentCorpusRevisions,
        fetchDocumentPages,
        lecturePages,
        manifestDigest,
        questionTeachingPages,
        retrieveEvidence,
        retrieveWorkspaceCourseEvidence,
        retrieveWorkspaceMultiCourseEvidence,
        verifyTeachingQuote,
        verifyTeachingQuotes,
      } from './lib/finals/corpus';`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "timeout-corpus-fixture",
        setup(b) {
          b.onResolve({ filter: /^@\/db$/ }, () => ({ path: "db-mock", namespace: "fixture" }));
          b.onResolve({ filter: /^\.\/db$/ }, (args) => {
            if (args.importer.includes("/lib/finals/")) return { path: "finals-db-mock", namespace: "fixture" };
            return undefined;
          });
          b.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({ path: "admission-mock", namespace: "fixture" }));
          b.onResolve({ filter: /^\.\/catalog$/ }, () => ({ path: "catalog-mock", namespace: "fixture" }));
          b.onLoad({ filter: /^db-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export function database() {
                const rest = globalThis.__timeoutCorpusFixture.rest;
                return {
                  from: rest.from.bind(rest),
                  rpc: rest.rpc.bind(rest),
                };
              }
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^finals-db-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export const config = { FINALS_LIVE_AI: "false" };
              export const bucket = () => null;
              export class FinalsError extends Error {
                constructor(message, status = 400) {
                  super(message);
                  this.status = status;
                  this.isFinalsError = true;
                }
              }
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^admission-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export async function admitProviderCall() { return { id: "lease" }; }
              export async function releaseProviderCall() {}
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^catalog-mock$/, namespace: "fixture" }, () => ({
            contents: `export async function loadCourseExam() { return []; }`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const dir = await mkdtemp(join(tmpdir(), "oucop-corpus-abort-"));
  const modPath = join(dir, "corpus.mjs");
  await writeFile(modPath, bundled.outputFiles[0].text, "utf8");

  try {
    const corpus = (await import(modPath)) as {
      currentCorpusRevisions: (
        scopes: { course: string; manifest: string }[],
        signal?: AbortSignal,
      ) => Promise<Map<string, string>>;
      fetchDocumentPages: (
        course: string,
        documentIds: string[],
        allowedPurposes: readonly string[],
        signal?: AbortSignal,
      ) => Promise<unknown[]>;
      lecturePages: (
        scope: { course: string; data: CourseData },
        objectives: CourseData["objectives"],
        ids: string[] | undefined,
        signal: AbortSignal,
      ) => Promise<unknown>;
      manifestDigest: (data: CourseData) => Promise<string>;
      retrieveEvidence: (
        scope: { course: string; data: CourseData },
        query: string,
        topic?: string,
        opts?: { survey?: boolean; signal?: AbortSignal },
      ) => Promise<unknown[]>;
      retrieveWorkspaceCourseEvidence: (
        scope: { course: string; data: CourseData },
        query: string,
        selected: ReadonlySet<string> | undefined,
        embedding: undefined,
        signal: AbortSignal,
        tutorPrompt?: string,
        knownRevision?: string | null,
      ) => Promise<unknown[]>;
      retrieveWorkspaceMultiCourseEvidence: (
        scopes: readonly { course: string; data: CourseData }[],
        query: string,
        embedding: undefined,
        signal: AbortSignal,
      ) => Promise<Map<string, unknown[]>>;
      verifyTeachingQuote: (
        scope: { course: string; data: CourseData },
        source: { documentId: string; page: number; label: string },
        quote: string,
        signal?: AbortSignal,
      ) => Promise<boolean>;
      verifyTeachingQuotes: (
        scope: { course: string; data: CourseData },
        items: { source: { documentId: string; page: number; label: string }; quote: string }[],
        signal?: AbortSignal,
      ) => Promise<boolean[]>;
      questionTeachingPages: (
        scope: { course: string; data: CourseData },
        sources: { documentId: string; page: number; label: string }[],
        query: string,
        signal?: AbortSignal,
      ) => Promise<unknown[]>;
    };

    const courseData: CourseData = {
      documents: [
        {
          id: "lec-1",
          title: "Lecture 1",
          file: "lecture-1.pdf",
          relativePath: "lectures/lecture-1.pdf",
          bytes: 1024,
          kind: "lecture",
          group: "Topic A",
          sha256: "a".repeat(64),
          pages: 1100,
        },
      ],
      pages: [],
      objectives: [
        { id: "obj-1", topic: "Topic A", title: "Renal clearance", evidencePages: [] },
      ],
      exams: {},
      drills: [],
    };
    const scope = { course: "pharmacokinetics", data: courseData };
    const manifest = await corpus.manifestDigest(courseData);

    // Helper: creates a PostgrestClient whose fetch hangs on targeted paths and
    // optionally returns a valid course revision for /courses.
    function installClient(options: {
      hangOnCourses?: boolean;
      records: FetchCallRecord[];
    }) {
      const hanging = createHangingFetch(options.records);
      const customFetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (!options.hangOnCourses && url.includes("/rest/v1/courses")) {
          options.records.push({
            url,
            signal: init?.signal ?? null,
            headers: new Headers(init?.headers),
            aborted: Boolean(init?.signal?.aborted),
            reason: undefined,
          });
          return Promise.resolve(
            new Response(
              JSON.stringify([{ id: scope.course, manifest, revision: "rev-1" }]),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return hanging(input, init);
      };
      globalCorpus.__timeoutCorpusFixture = {
        rest: new PostgrestClient("https://example.supabase.co/rest/v1", {
          headers: { apikey: "test", Authorization: "Bearer test" },
          schema: "public",
          fetch: customFetch,
        }),
      };
    }

    async function assertAbortsUnderlyingFetches(
      label: string,
      hangOnCourses: boolean,
      minExpectedAborted: number,
      run: (signal: AbortSignal) => Promise<unknown>,
    ) {
      const records: FetchCallRecord[] = [];
      installClient({ hangOnCourses, records });
      const controller = new AbortController();
      const reason = new DOMException(`${label} aborted`, "AbortError");
      const promise = run(controller.signal);
      // Wait briefly so all parallel fetches are issued before aborting
      await new Promise((r) => setTimeout(r, 25));
      controller.abort(reason);
      await assert.rejects(
        () => promise,
        (error: unknown) => error === reason,
        `${label}: must propagate abort reason instead of FinalsError`,
      );
      const abortedCalls = records.filter((r) => r.aborted);
      assert.ok(
        abortedCalls.length >= minExpectedAborted,
        `${label}: expected at least ${minExpectedAborted} aborted underlying fetch(es), got ${abortedCalls.length} (total ${records.length})`,
      );
      for (const call of abortedCalls) {
        assert.equal(call.reason, reason, `${label}: underlying fetch signal must receive caller abort reason`);
      }
    }

    // 7a. currentCorpusRevisions aborts underlying /courses query
    await assertAbortsUnderlyingFetches(
      "currentCorpusRevisions",
      true,
      1,
      (signal) => corpus.currentCorpusRevisions([{ course: scope.course, manifest }], signal),
    );

    // 7b. fetchDocumentPages aborts underlying /pages query
    await assertAbortsUnderlyingFetches(
      "fetchDocumentPages",
      false,
      1,
      (signal) => corpus.fetchDocumentPages(scope.course, ["lec-1"], ["teaching"], signal),
    );

    // 7c. verifyTeachingQuote aborts underlying fetchExactPage (/pages) query
    await assertAbortsUnderlyingFetches(
      "verifyTeachingQuote -> fetchExactPage",
      false,
      1,
      (signal) =>
        corpus.verifyTeachingQuote(
          scope,
          { documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" },
          "Renal clearance",
          signal,
        ),
    );

    // 7d. verifyTeachingQuotes aborts underlying fetchPagesByKeys (/rpc/corpus_pages_by_keys)
    await assertAbortsUnderlyingFetches(
      "verifyTeachingQuotes -> fetchPagesByKeys",
      false,
      1,
      (signal) =>
        corpus.verifyTeachingQuotes(
          scope,
          [{ source: { documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" }, quote: "Renal clearance" }],
          signal,
        ),
    );

    // 7e. questionTeachingPages aborts underlying fetchPagesByKeys
    await assertAbortsUnderlyingFetches(
      "questionTeachingPages -> fetchPagesByKeys",
      false,
      1,
      (signal) =>
        corpus.questionTeachingPages(
          scope,
          [{ documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" }],
          "clearance",
          signal,
        ),
    );

    // 7f. retrieveEvidence (search) aborts underlying search_course_pages RPC
    await assertAbortsUnderlyingFetches(
      "retrieveEvidence -> searchCandidatePages",
      false,
      1,
      (signal) => corpus.retrieveEvidence(scope, "renal clearance", undefined, { signal }),
    );

    // 7g. retrieveEvidence (survey) aborts underlying survey_course_pages RPC
    await assertAbortsUnderlyingFetches(
      "retrieveEvidence -> surveyCandidatePages",
      false,
      1,
      (signal) => corpus.retrieveEvidence(scope, "", undefined, { survey: true, signal }),
    );

    // 7h. retrieveWorkspaceCourseEvidence aborts underlying search_course_pages RPC
    await assertAbortsUnderlyingFetches(
      "retrieveWorkspaceCourseEvidence -> searchCandidatePages",
      false,
      1,
      (signal) =>
        corpus.retrieveWorkspaceCourseEvidence(
          scope,
          "renal clearance",
          undefined,
          undefined,
          signal,
          undefined,
          "rev-1",
        ),
    );

    // 7i. retrieveWorkspaceMultiCourseEvidence aborts underlying workspace_hybrid_search RPC
    await assertAbortsUnderlyingFetches(
      "retrieveWorkspaceMultiCourseEvidence -> workspaceHybridCandidates",
      false,
      1,
      (signal) =>
        corpus.retrieveWorkspaceMultiCourseEvidence([scope], "renal clearance", undefined, signal),
    );

    // 7j. lecturePages aborts revision + head count + ALL parallel batch queries (1100 pages = 3 batches of 500 + 1 head count + 1 revision = 5 fetches)
    await assertAbortsUnderlyingFetches(
      "lecturePages parallel fanout",
      true,
      5,
      (signal) => corpus.lecturePages(scope, courseData.objectives, ["lec-1"], signal),
    );
  } finally {
    delete globalCorpus.__timeoutCorpusFixture;
    await rm(dir, { recursive: true, force: true });
  }
}

// 8. Ambient request signal via runWithRequestSignal aborts in-flight supabaseFetch and composes with caller signal
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const requestController = new AbortController();
    const callerController = new AbortController();
    const disconnectReason = new DOMException("client disconnected", "AbortError");
    const promise = runWithRequestSignal(requestController.signal, () =>
      supabaseFetch(
        "https://example.supabase.co/rest/v1/pages",
        { signal: callerController.signal },
        10_000,
      ),
    );
    setTimeout(() => requestController.abort(disconnectReason), 20);
    const started = performance.now();
    await assert.rejects(
      () => promise,
      (error: unknown) => error === disconnectReason,
      "ambient request.signal must abort in-flight supabaseFetch immediately",
    );
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1_000, `Expected immediate ambient abort, took ${elapsed}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);
    assert.equal(records[0].reason, disconnectReason);
    assert.equal(callerController.signal.aborted, false, "caller signal must remain untouched");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 9. Stalled study.batch RPC inherits ambient timeout and ambient request.signal
{
  const originalFetch = globalThis.fetch;
  const prevUrl = env.SUPABASE_URL;
  const prevKey = env.SUPABASE_SECRET_KEY;
  env.SUPABASE_URL = "https://example.supabase.co";
  env.SUPABASE_SECRET_KEY = "test-secret-key";
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    // 9a. Timeout via ambient detached scope timeout
    const startedTimeout = performance.now();
    await assert.rejects(
      () =>
        runWithDetachedSupabaseContext(
          () => study.batch([study.prepare("SELECT 1")]),
          { timeoutMs: 40 },
        ),
      (error: unknown) =>
        error instanceof Error && /timeout|aborted/i.test(error.message),
      "stalled study.batch RPC must reject with a timeout error",
    );
    const elapsedTimeout = performance.now() - startedTimeout;
    assert.ok(elapsedTimeout < 1_000, `Expected fast study.batch timeout, took ${elapsedTimeout}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);

    // 9b. Client disconnect via runWithRequestSignal aborts in-flight study.batch
    records.length = 0;
    const reqController = new AbortController();
    const batchPromise = runWithRequestSignal(reqController.signal, () =>
      study.batch([study.prepare("SELECT 2")]),
    );
    setTimeout(() => reqController.abort(new DOMException("client left", "AbortError")), 20);
    const startedAbort = performance.now();
    await assert.rejects(
      () => batchPromise,
      (error: unknown) =>
        error instanceof Error && /abort|client left/i.test(error.message),
      "study.batch must reject when ambient request.signal aborts",
    );
    const elapsedAbort = performance.now() - startedAbort;
    assert.ok(elapsedAbort < 1_000, `Expected fast study.batch abort, took ${elapsedAbort}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
    env.SUPABASE_URL = prevUrl;
    env.SUPABASE_SECRET_KEY = prevKey;
  }
}

// 10. settleCleanup runs inside a detached cleanup scope: ignores client disconnect, enforces strict cleanup deadline
{
  assert.ok(
    CLEANUP_DEADLINE_MS > 0 && CLEANUP_DEADLINE_MS < SUPABASE_FETCH_TIMEOUT_MS,
    `Expected CLEANUP_DEADLINE_MS (${CLEANUP_DEADLINE_MS}) < SUPABASE_FETCH_TIMEOUT_MS (${SUPABASE_FETCH_TIMEOUT_MS})`,
  );

  // 10a. Already-aborted ambient request.signal does NOT abort detached cleanup write
  const originalFetch = globalThis.fetch;
  const seenSignals: (AbortSignal | null)[] = [];
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : null);
    seenSignals.push(signal);
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    }
    return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
  }) as typeof fetch;
  try {
    const disconnected = new AbortController();
    disconnected.abort(new DOMException("browser closed", "AbortError"));
    const waitUntilTasks: Promise<unknown>[] = [];
    await runWithWaitUntil(
      (p) => waitUntilTasks.push(p),
      () =>
        runWithRequestSignal(disconnected.signal, async () => {
          const res = await settleCleanup(
            () => supabaseFetch("https://example.supabase.co/rest/v1/rpc/study_batch"),
            200,
            1_000,
          );
          assert.ok(res instanceof Response && res.status === 200, "detached cleanup write must succeed despite client disconnect");
        }),
    );
    await Promise.all(waitUntilTasks);
    assert.equal(seenSignals.length, 1);
    assert.equal(seenSignals[0]?.aborted, false, "cleanup fetch signal must not inherit aborted request.signal");
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 10b. Stalled waitUntil cleanup call wrapped by settleCleanup aborts within its bounded cleanup deadline
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const waitUntilTasks: Promise<unknown>[] = [];
    const disconnected = new AbortController();
    disconnected.abort(new DOMException("browser closed", "AbortError"));
    const started = performance.now();
    await runWithWaitUntil(
      (p) => waitUntilTasks.push(p),
      () =>
        runWithRequestSignal(disconnected.signal, async () => {
          const result = await settleCleanup(
            () => supabaseFetch("https://example.supabase.co/rest/v1/rpc/study_batch"),
            25,
            80,
          );
          assert.equal(result, undefined, "response-path await must return undefined at response timeout");
        }),
    );
    assert.equal(waitUntilTasks.length, 1, "settleCleanup must register background promise with waitUntil");
    await Promise.all(waitUntilTasks);
    const totalElapsed = performance.now() - started;
    assert.ok(totalElapsed >= 60 && totalElapsed < 1_000, `Expected cleanup deadline abort ~80ms, took ${totalElapsed}ms`);
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true, "stalled cleanup fetch must abort at cleanup deadline");
    assert.equal(
      (records[0].reason as { name?: string } | undefined)?.name,
      "TimeoutError",
      "stalled cleanup fetch must abort with TimeoutError (not client disconnect)",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 11. supabaseAuthFetch inside runWithRequestSignal: upstream stall -> HTTP 408 outage; client disconnect -> abort
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    const activeRequest = new AbortController();
    const res = await runWithRequestSignal(activeRequest.signal, () =>
      supabaseAuthFetch("https://example.supabase.co/auth/v1/token", undefined, 40),
    );
    assert.equal(res.status, 408, "upstream auth stall with active request must convert to HTTP 408");
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);

    records.length = 0;
    const disconnectingRequest = new AbortController();
    const disconnectReason = new DOMException("client closed tab", "AbortError");
    const authPromise = runWithRequestSignal(disconnectingRequest.signal, () =>
      supabaseAuthFetch("https://example.supabase.co/auth/v1/token", undefined, 10_000),
    );
    setTimeout(() => disconnectingRequest.abort(disconnectReason), 20);
    await assert.rejects(
      () => authPromise,
      (error: unknown) => error === disconnectReason,
      "client disconnect during auth fetch must propagate abort instead of converting to HTTP 408",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log("Supabase fetch timeout and corpus abort signal verification passed.");
