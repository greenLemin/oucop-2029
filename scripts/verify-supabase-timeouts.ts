import assert from "node:assert/strict";
import { env } from "cloudflare:workers";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

function createHangingFetch(
  records: FetchCallRecord[],
  onFetch?: (record: FetchCallRecord) => void,
) {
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
        onFetch?.(record);
      }
    });
  };
}

type FakeScheduledTimer = {
  id: number;
  fireAt: number;
  callback: () => void;
};

type FakeClock = {
  now: () => number;
  advanceTo: (targetTime: number) => Promise<void>;
  advanceBy: (deltaMs: number) => Promise<void>;
  flushMicrotasks: () => Promise<void>;
  activeTimerCount: () => number;
};

async function withFakeClock<T>(fn: (clock: FakeClock) => Promise<T>): Promise<T> {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalAbortSignalTimeout = AbortSignal.timeout;

  let currentTime = 0;
  let nextTimerId = 1;
  const timers = new Map<number, FakeScheduledTimer>();

  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) {
      await Promise.resolve();
    }
  };

  const scheduleTimer = (callback: () => void, ms = 0) => {
    const id = nextTimerId++;
    const delay = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    timers.set(id, { id, fireAt: currentTime + delay, callback });
    return id;
  };

  const advanceTo = async (targetTime: number) => {
    await flushMicrotasks();
    while (true) {
      let earliest: FakeScheduledTimer | undefined;
      for (const entry of timers.values()) {
        if (entry.fireAt <= targetTime && (!earliest || entry.fireAt < earliest.fireAt)) {
          earliest = entry;
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      currentTime = earliest.fireAt;
      earliest.callback();
      await flushMicrotasks();
    }
    currentTime = Math.max(currentTime, targetTime);
  };

  globalThis.setTimeout = ((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = scheduleTimer(() => callback(...args), ms);
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    if (handle !== undefined) {
      timers.delete(handle as unknown as number);
    }
  }) as typeof clearTimeout;

  AbortSignal.timeout = ((ms: number) => {
    const controller = new AbortController();
    scheduleTimer(() => {
      controller.abort(
        new DOMException("The operation was aborted due to timeout", "TimeoutError"),
      );
    }, ms);
    return controller.signal;
  }) as typeof AbortSignal.timeout;

  const clock: FakeClock = {
    now: () => currentTime,
    advanceTo,
    advanceBy: (deltaMs: number) => advanceTo(currentTime + deltaMs),
    flushMicrotasks,
    activeTimerCount: () => timers.size,
  };

  try {
    return await fn(clock);
  } finally {
    timers.clear();
    AbortSignal.timeout = originalAbortSignalTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    globalThis.setTimeout = originalSetTimeout;
  }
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
    await withFakeClock(async (clock) => {
      await runWithSubrequestBudget(async () => {
        const pending = supabaseFetch("https://example.supabase.co/rest/v1/pages", undefined, 40);
        const rejection = assert.rejects(
          () => pending,
          (error: unknown) =>
            error instanceof Error &&
            (error.name === "TimeoutError" || error.name === "AbortError"),
          "supabaseFetch without init.signal must reject on timeout",
        );
        await clock.advanceTo(39);
        assert.equal(records.length, 1);
        assert.equal(records[0].aborted, false, "underlying fetch must not abort before 40ms timeout");
        await clock.advanceTo(40);
        await rejection;
        assert.equal(subrequestCount(), 1, "supabaseFetch must still count subrequests");
      });
    });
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
  const controller = new AbortController();
  const reason = new DOMException("caller cancelled", "AbortError");
  globalThis.fetch = createHangingFetch(records, () => {
    controller.abort(reason);
  }) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        supabaseFetch(
          "https://example.supabase.co/rest/v1/pages",
          { signal: controller.signal },
          10_000,
        ),
      (error: unknown) => error === reason,
      "supabaseFetch must propagate caller abort reason immediately",
    );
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
    await withFakeClock(async (clock) => {
      const pending = supabaseFetch(
        "https://example.supabase.co/rest/v1/pages",
        { signal: controller.signal },
        40,
      );
      const rejection = assert.rejects(
        () => pending,
        (error: unknown) =>
          error instanceof Error &&
          (error.name === "TimeoutError" || error.name === "AbortError"),
        "supabaseFetch must still time out when caller signal does not abort",
      );
      await clock.advanceTo(39);
      assert.equal(records[0].aborted, false);
      await clock.advanceTo(40);
      await rejection;
    });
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

    await withFakeClock(async (clock) => {
      for (const [label, fn] of cases) {
        records.length = 0;
        const pending = fn();
        await clock.flushMicrotasks();
        await clock.advanceBy(40);
        const result = await pending;
        assert.equal(records.length, 1, `${label}: expected exactly 1 fetch attempt, got ${records.length}`);
        assert.equal(records[0].aborted, true, `${label}: underlying fetch must be aborted on timeout`);
        assert.ok(result.error, `${label}: expected auth error on timeout`);
        assert.equal(
          isAuthOutageError(result.error),
          true,
          `${label}: timeout error must trigger outage fallback`,
        );
      }
    });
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

    // 7c. retrieveWorkspaceCourseEvidence (single doc + requested page) aborts underlying fetchExactPage (/pages) query
    await assertAbortsUnderlyingFetches(
      "retrieveWorkspaceCourseEvidence -> fetchExactPage",
      false,
      1,
      (signal) =>
        corpus.retrieveWorkspaceCourseEvidence(
          scope,
          "explain page 1",
          new Set(["lec-1"]),
          undefined,
          signal,
          undefined,
          "rev-1",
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
          [{ source: { documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" }, quote: "Renal clearance of vancomycin" }],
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

    // 7k. Pre-aborted signals perform ZERO fetch calls across every corpus read helper
    async function assertZeroFetchesOnPreAborted(
      label: string,
      run: (signal: AbortSignal) => Promise<unknown>,
    ) {
      const records: FetchCallRecord[] = [];
      installClient({ hangOnCourses: true, records });
      const controller = new AbortController();
      const reason = new DOMException(`${label} pre-aborted`, "AbortError");
      controller.abort(reason);
      await assert.rejects(
        () => run(controller.signal),
        (error: unknown) => error === reason,
        `${label}: pre-aborted signal must reject with signal.reason`,
      );
      assert.equal(
        records.length,
        0,
        `${label}: pre-aborted signal must perform 0 fetch calls, got ${records.length}`,
      );
    }

    await assertZeroFetchesOnPreAborted("pre-aborted currentCorpusRevisions", (signal) =>
      corpus.currentCorpusRevisions([{ course: scope.course, manifest }], signal),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted fetchDocumentPages", (signal) =>
      corpus.fetchDocumentPages(scope.course, ["lec-1"], ["teaching"], signal),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted verifyTeachingQuotes", (signal) =>
      corpus.verifyTeachingQuotes(
        scope,
        [{ source: { documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" }, quote: "Renal clearance" }],
        signal,
      ),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted questionTeachingPages", (signal) =>
      corpus.questionTeachingPages(
        scope,
        [{ documentId: "lec-1", page: 1, label: "Lecture 1 · p. 1" }],
        "clearance",
        signal,
      ),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted retrieveEvidence (search)", (signal) =>
      corpus.retrieveEvidence(scope, "renal clearance", undefined, { signal }),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted retrieveEvidence (survey)", (signal) =>
      corpus.retrieveEvidence(scope, "", undefined, { survey: true, signal }),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted retrieveWorkspaceCourseEvidence", (signal) =>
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
    await assertZeroFetchesOnPreAborted("pre-aborted retrieveWorkspaceMultiCourseEvidence", (signal) =>
      corpus.retrieveWorkspaceMultiCourseEvidence([scope], "renal clearance", undefined, signal),
    );
    await assertZeroFetchesOnPreAborted("pre-aborted lecturePages", (signal) =>
      corpus.lecturePages(scope, courseData.objectives, ["lec-1"], signal),
    );
  } finally {
    delete globalCorpus.__timeoutCorpusFixture;
    await rm(dir, { recursive: true, force: true });
  }
}

// 8. study.batch and Statement.all respect pre-aborted signals (0 fetches) and abort in-flight study_batch fetches
{
  const originalFetch = globalThis.fetch;
  const mutableEnv = env as unknown as Record<string, unknown>;
  const originalUrl = mutableEnv.SUPABASE_URL;
  const originalKey = mutableEnv.SUPABASE_SECRET_KEY;
  mutableEnv.SUPABASE_URL = "https://example.supabase.co";
  mutableEnv.SUPABASE_SECRET_KEY = "test-secret-key";
  try {
    // 8a. Pre-aborted study.batch & Statement.all perform 0 fetches
    {
      const records: FetchCallRecord[] = [];
      globalThis.fetch = createHangingFetch(records) as typeof fetch;
      const controller = new AbortController();
      const reason = new DOMException("study_batch pre-aborted", "AbortError");
      controller.abort(reason);

      await assert.rejects(
        () => study.batch([study.prepare("SELECT 1")], { signal: controller.signal }),
        (error: unknown) => error === reason,
        "study.batch must reject with signal.reason when pre-aborted",
      );
      await assert.rejects(
        () => study.batch([study.prepare("SELECT 1")], controller.signal),
        (error: unknown) => error === reason,
        "study.batch(items, signal) must reject with signal.reason when pre-aborted",
      );
      await assert.rejects(
        () => study.prepare("SELECT 1").all({ signal: controller.signal }),
        (error: unknown) => error === reason,
        "Statement.all must reject with signal.reason when pre-aborted",
      );
      assert.equal(records.length, 0, "pre-aborted study.batch / Statement.all must perform 0 fetches");
    }

    // 8b. Mid-flight abort cancels underlying study_batch HTTP fetch
    for (const [label, run] of [
      [
        "study.batch({ signal })",
        (signal: AbortSignal) => study.batch([study.prepare("SELECT 1")], { signal }),
      ],
      [
        "study.batch(signal)",
        (signal: AbortSignal) => study.batch([study.prepare("SELECT 1")], signal),
      ],
      [
        "Statement.all({ signal })",
        (signal: AbortSignal) => study.prepare("SELECT 1").all({ signal }),
      ],
    ] as const) {
      const records: FetchCallRecord[] = [];
      globalThis.fetch = createHangingFetch(records) as typeof fetch;
      const controller = new AbortController();
      const reason = new DOMException(`${label} aborted`, "AbortError");
      const promise = run(controller.signal);
      await new Promise((r) => setTimeout(r, 25));
      controller.abort(reason);
      await assert.rejects(
        () => promise,
        (error: unknown) => error === reason,
        `${label}: must reject with caller abort reason`,
      );
      assert.equal(records.length, 1, `${label}: expected 1 study_batch fetch, got ${records.length}`);
      assert.ok(records[0].url.includes("/rest/v1/rpc/study_batch"), `${label}: expected study_batch RPC URL`);
      assert.equal(records[0].aborted, true, `${label}: underlying fetch must be aborted`);
      assert.equal(records[0].reason, reason, `${label}: underlying fetch must receive caller abort reason`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalUrl === undefined) delete mutableEnv.SUPABASE_URL;
    else mutableEnv.SUPABASE_URL = originalUrl;
    if (originalKey === undefined) delete mutableEnv.SUPABASE_SECRET_KEY;
    else mutableEnv.SUPABASE_SECRET_KEY = originalKey;
  }
}

// 9. lib/chat/retrieval.ts forwards AbortSignal into attachmentRows, currentCorpusRevisions, and db().batch
{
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
        pages: 10,
      },
    ],
    pages: [],
    objectives: [{ id: "obj-1", topic: "Topic A", title: "Renal clearance", evidencePages: [] }],
    exams: {},
    drills: [],
  };

  type RetrievalFixture = {
    courseData: CourseData;
    bucketObjects: Map<string, { size: number; json: () => Promise<unknown> }>;
  };
  const globalRetrieval = globalThis as typeof globalThis & {
    __timeoutRetrievalFixture?: RetrievalFixture;
  };
  globalRetrieval.__timeoutRetrievalFixture = {
    courseData,
    bucketObjects: new Map(),
  };

  const bundled = await build({
    stdin: {
      contents: `
        export { attachmentRows, retrieveContext } from './lib/chat/retrieval';
        export { manifestDigest } from './lib/finals/corpus';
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
        name: "timeout-retrieval-fixture",
        setup(b) {
          b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "workers-env",
            namespace: "fixture",
          }));
          b.onResolve({ filter: /^@\/lib\/finals\/catalog$/ }, () => ({
            path: "catalog-mock",
            namespace: "fixture",
          }));
          b.onResolve({ filter: /^\.\/catalog$/ }, (args) => {
            if (args.importer.includes("/lib/finals/")) {
              return { path: "catalog-mock", namespace: "fixture" };
            }
            return undefined;
          });
          b.onResolve({ filter: /^@\/lib\/finals\/db$/ }, () => ({
            path: "finals-db-mock",
            namespace: "fixture",
          }));
          b.onResolve({ filter: /^\.\/db$/ }, (args) => {
            if (args.importer.includes("/lib/finals/")) {
              return { path: "finals-db-mock", namespace: "fixture" };
            }
            return undefined;
          });
          b.onResolve({ filter: /^\.\/ai-admission$/ }, () => ({
            path: "admission-mock",
            namespace: "fixture",
          }));
          b.onResolve({ filter: /^\.\/provider$/ }, (args) => {
            if (args.importer.endsWith("/lib/chat/retrieval.ts")) {
              return { path: "provider-mock", namespace: "fixture" };
            }
            return undefined;
          });
          b.onLoad({ filter: /^workers-env$/, namespace: "fixture" }, () => ({
            contents: `
              export const env = {
                SUPABASE_URL: "https://example.supabase.co",
                SUPABASE_SECRET_KEY: "test-secret-key",
              };
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^catalog-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export const courses = [{ id: "pharmacokinetics", title: "Pharmacokinetics" }];
              export const activeCourses = courses;
              export const findCourse = (id) =>
                id === "pharmacokinetics"
                  ? { id, title: "Pharmacokinetics", data: globalThis.__timeoutRetrievalFixture.courseData }
                  : undefined;
              export const findActiveCourse = findCourse;
              export const findDocument = (data, id) => data.documents.find((d) => d.id === id);
              export const loadCourseExam = async () => undefined;
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^finals-db-mock$/, namespace: "fixture" }, () => ({
            contents: `
              import { study } from "@/db";
              export const config = { FINALS_LIVE_AI: "false" };
              export const db = () => study;
              export const bucket = () => ({
                async get(key) {
                  return globalThis.__timeoutRetrievalFixture.bucketObjects.get(key) ?? null;
                },
              });
              export class FinalsError extends Error {
                constructor(message, status = 400) {
                  super(message);
                  this.status = status;
                  this.isFinalsError = true;
                }
              }
              export const isFinalsError = (err) => Boolean(err && err.isFinalsError);
            `,
            loader: "js",
            resolveDir: process.cwd(),
          }));
          b.onLoad({ filter: /^admission-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export async function admitProviderCall() { return { id: "lease" }; }
              export async function releaseProviderCall() {}
            `,
            loader: "js",
          }));
          b.onLoad({ filter: /^provider-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export async function embedContent(_cred, _alias, _inputs, signal) {
                signal?.throwIfAborted();
                return [new Array(256).fill(1 / 16)];
              }
              export async function collectCompletion() { return ""; }
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const dir = await mkdtemp(join(tmpdir(), "oucop-retrieval-abort-"));
  const modPath = join(dir, "retrieval.mjs");
  await writeFile(modPath, bundled.outputFiles[0].text, "utf8");

  const originalFetch = globalThis.fetch;
  try {
    const retrieval = (await import(modPath)) as {
      attachmentRows: (owner: string, thread: string, signal?: AbortSignal) => Promise<unknown[]>;
      retrieveContext: (input: {
        course?: string;
        owner: string;
        thread: string;
        query: string;
        history: unknown[];
        attachments: string[];
        preloadedAttachments?: {
          id: string;
          name: string;
          mime_type: string;
          object_key: string;
          size: number;
          status: string;
        }[];
        sourceIds: string[];
        evidenceOnly: boolean;
        credential: string;
        embedding?: { alias?: string; media: string[] };
        model: { id: string; alias: string; name: string; media: string[] };
        models: readonly { id: string; alias: string; name: string; media: string[] }[];
        signal: AbortSignal;
        onStatus: (text: string) => void;
      }) => Promise<unknown>;
      manifestDigest: (data: CourseData) => Promise<string>;
    };

    const baseModel = { id: "m1", alias: "m1", name: "Model 1", media: [] };
    const manifest = await retrieval.manifestDigest(courseData);

    // 9a. Pre-aborted attachmentRows and retrieveContext perform 0 fetches
    {
      const records: FetchCallRecord[] = [];
      globalThis.fetch = createHangingFetch(records) as typeof fetch;
      const controller = new AbortController();
      const reason = new DOMException("retrieval pre-aborted", "AbortError");
      controller.abort(reason);
      await assert.rejects(
        () => retrieval.attachmentRows("owner-1", "thread-1", controller.signal),
        (err: unknown) => err === reason,
        "pre-aborted attachmentRows must reject with signal.reason",
      );
      await assert.rejects(
        () =>
          retrieval.retrieveContext({
            course: "pharmacokinetics",
            owner: "owner-1",
            thread: "thread-1",
            query: "renal clearance",
            history: [],
            attachments: [],
            sourceIds: [],
            evidenceOnly: false,
            credential: "cred",
            model: baseModel,
            models: [baseModel],
            signal: controller.signal,
            onStatus: () => {},
          }),
        (err: unknown) => err === reason,
        "pre-aborted retrieveContext must reject with signal.reason",
      );
      assert.equal(records.length, 0, "pre-aborted retrieval must perform 0 fetches");
    }

    // 9b. Mid-flight abort during attachmentRows cancels underlying study_batch fetch
    {
      const records: FetchCallRecord[] = [];
      globalThis.fetch = createHangingFetch(records) as typeof fetch;
      const controller = new AbortController();
      const reason = new DOMException("attachmentRows aborted", "AbortError");
      const promise = retrieval.retrieveContext({
        course: "pharmacokinetics",
        owner: "owner-1",
        thread: "thread-1",
        query: "renal clearance",
        history: [],
        attachments: [],
        sourceIds: [],
        evidenceOnly: true,
        credential: "cred",
        model: baseModel,
        models: [baseModel],
        signal: controller.signal,
        onStatus: () => {},
      });
      await new Promise((r) => setTimeout(r, 25));
      controller.abort(reason);
      await assert.rejects(
        () => promise,
        (err: unknown) => err === reason,
        "retrieveContext aborting during attachmentRows must propagate reason",
      );
      assert.equal(records.length, 1);
      assert.ok(records[0].url.includes("/rest/v1/rpc/study_batch"));
      assert.equal(records[0].aborted, true);
      assert.equal(records[0].reason, reason);
    }

    // 9c. Mid-flight abort during currentCorpusRevisions + initial db().batch cancels BOTH fetches
    {
      const records: FetchCallRecord[] = [];
      globalThis.fetch = createHangingFetch(records) as typeof fetch;
      const controller = new AbortController();
      const reason = new DOMException("parallel revisions+batch aborted", "AbortError");
      const promise = retrieval.retrieveContext({
        course: "pharmacokinetics",
        owner: "owner-1",
        thread: "thread-1",
        query: "renal clearance",
        history: [],
        attachments: [],
        preloadedAttachments: [
          {
            id: "att-1",
            name: "notes.pdf",
            mime_type: "application/pdf",
            object_key: "uploads/notes.pdf",
            size: 100,
            status: "ready",
          },
        ],
        sourceIds: [],
        evidenceOnly: false,
        credential: "cred",
        model: baseModel,
        models: [baseModel],
        signal: controller.signal,
        onStatus: () => {},
      });
      await new Promise((r) => setTimeout(r, 25));
      controller.abort(reason);
      await assert.rejects(
        () => promise,
        (err: unknown) => err === reason,
        "retrieveContext aborting during revisions + study_batch must propagate reason",
      );
      const coursesCall = records.find((r) => r.url.includes("/rest/v1/courses"));
      const batchCall = records.find((r) => r.url.includes("/rest/v1/rpc/study_batch"));
      assert.ok(coursesCall, "expected /rest/v1/courses fetch");
      assert.ok(batchCall, "expected /rest/v1/rpc/study_batch fetch");
      assert.equal(coursesCall.aborted, true, "courses fetch must be aborted");
      assert.equal(coursesCall.reason, reason);
      assert.equal(batchCall.aborted, true, "study_batch fetch must be aborted");
      assert.equal(batchCall.reason, reason);
    }

    // 9d. Mid-flight abort during missing-hit chunk lookup db().batch cancels underlying study_batch fetch
    {
      // Build a 1-vector shard pointing to chunk "missing-chunk-1" not present in initial preload
      const vec = new Array(256).fill(1 / 16);
      const shardEntries = [{ id: "missing-chunk-1", values: vec }];
      globalRetrieval.__timeoutRetrievalFixture!.bucketObjects.set("shards/att-1.json", {
        size: 1024,
        async json() {
          return shardEntries;
        },
      });
      const records: FetchCallRecord[] = [];
      const hanging = createHangingFetch(records);
      let studyBatchCallCount = 0;
      globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/rest/v1/courses")) {
          return Promise.resolve(
            new Response(
              JSON.stringify([{ id: "pharmacokinetics", manifest, revision: "rev-1" }]),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (url.includes("/rest/v1/rpc/search_course_pages")) {
          return Promise.resolve(
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        if (url.includes("/rest/v1/rpc/study_batch")) {
          studyBatchCallCount += 1;
          if (studyBatchCallCount === 1) {
            // Initial batch: [privateChunks, shards, chunkLookup]
            return Promise.resolve(
              new Response(
                JSON.stringify([
                  { results: [], meta: { changes: 0 }, success: true },
                  {
                    results: [
                      {
                        attachmentId: "att-1",
                        ordinal: 0,
                        object_key: "shards/att-1.json",
                        shardRank: 1,
                      },
                    ],
                    meta: { changes: 0 },
                    success: true,
                  },
                  { results: [], meta: { changes: 0 }, success: true },
                ]),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            );
          }
          // 2nd study_batch call is the missing-hit chunkLookupStatements batch -> hang it!
          return hanging(input, init);
        }
        return hanging(input, init);
      }) as typeof fetch;

      const controller = new AbortController();
      const reason = new DOMException("missing-hit batch aborted", "AbortError");
      const promise = retrieval.retrieveContext({
        course: "pharmacokinetics",
        owner: "owner-1",
        thread: "thread-1",
        query: "renal clearance",
        history: [],
        attachments: [],
        preloadedAttachments: [
          {
            id: "att-1",
            name: "notes.pdf",
            mime_type: "application/pdf",
            object_key: "uploads/notes.pdf",
            size: 100,
            status: "ready",
          },
        ],
        sourceIds: [],
        evidenceOnly: true,
        credential: "cred",
        embedding: { alias: "embed-1", media: [] },
        model: baseModel,
        models: [baseModel],
        signal: controller.signal,
        onStatus: () => {},
      });
      await new Promise((r) => setTimeout(r, 40));
      controller.abort(reason);
      await assert.rejects(
        () => promise,
        (err: unknown) => err === reason,
        "retrieveContext aborting during missing-hit study_batch must propagate reason",
      );
      assert.equal(studyBatchCallCount, 2, "expected 2 study_batch calls (initial + missing-hit lookup)");
      assert.equal(records.length, 1, "expected 1 hanging missing-hit study_batch call");
      assert.ok(records[0].url.includes("/rest/v1/rpc/study_batch"));
      assert.equal(records[0].aborted, true);
      assert.equal(records[0].reason, reason);
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete globalRetrieval.__timeoutRetrievalFixture;
    await rm(dir, { recursive: true, force: true });
  }
}

// 10. Verify waitForRead and withAbort wrappers are removed from corpus.ts and retrieval.ts
{
  const [corpusSource, retrievalSource] = await Promise.all([
    readFile("lib/finals/corpus.ts", "utf8"),
    readFile("lib/chat/retrieval.ts", "utf8"),
  ]);
  assert.equal(
    corpusSource.includes("waitForRead"),
    false,
    "waitForRead must be removed from lib/finals/corpus.ts",
  );
  assert.equal(
    retrievalSource.includes("withAbort"),
    false,
    "withAbort must be removed from lib/chat/retrieval.ts",
  );
}

// 11. Ambient request signal via runWithRequestSignal aborts in-flight supabaseFetch and composes with caller signal
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  const requestController = new AbortController();
  const callerController = new AbortController();
  const disconnectReason = new DOMException("client disconnected", "AbortError");
  globalThis.fetch = createHangingFetch(records, () => {
    requestController.abort(disconnectReason);
  }) as typeof fetch;
  try {
    await assert.rejects(
      () =>
        runWithRequestSignal(requestController.signal, () =>
          supabaseFetch(
            "https://example.supabase.co/rest/v1/pages",
            { signal: callerController.signal },
            10_000,
          ),
        ),
      (error: unknown) => error === disconnectReason,
      "ambient request.signal must abort in-flight supabaseFetch immediately",
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);
    assert.equal(records[0].reason, disconnectReason);
    assert.equal(callerController.signal.aborted, false, "caller signal must remain untouched");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 12. Stalled study.batch RPC inherits ambient timeout and ambient request.signal
{
  const originalFetch = globalThis.fetch;
  const prevUrl = env.SUPABASE_URL;
  const prevKey = env.SUPABASE_SECRET_KEY;
  env.SUPABASE_URL = "https://example.supabase.co";
  env.SUPABASE_SECRET_KEY = "test-secret-key";
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    // 12a. Timeout via ambient detached scope timeout
    await withFakeClock(async (clock) => {
      const pending = runWithDetachedSupabaseContext(
        () => study.batch([study.prepare("SELECT 1")]),
        { timeoutMs: 40 },
      );
      const rejection = assert.rejects(
        () => pending,
        (error: unknown) =>
          error instanceof Error && /timeout|aborted/i.test(error.message),
        "stalled study.batch RPC must reject with a timeout error",
      );
      await clock.advanceTo(39);
      assert.equal(records.length, 1);
      assert.equal(records[0].aborted, false);
      await clock.advanceTo(40);
      await rejection;
    });
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);

    // 12b. Client disconnect via runWithRequestSignal aborts in-flight study.batch
    records.length = 0;
    const reqController = new AbortController();
    globalThis.fetch = createHangingFetch(records, () => {
      reqController.abort(new DOMException("client left", "AbortError"));
    }) as typeof fetch;
    await assert.rejects(
      () =>
        runWithRequestSignal(reqController.signal, () =>
          study.batch([study.prepare("SELECT 2")]),
        ),
      (error: unknown) =>
        error instanceof Error && /abort|client left/i.test(error.message),
      "study.batch must reject when ambient request.signal aborts",
    );
    assert.equal(records.length, 1);
    assert.equal(records[0].aborted, true);
  } finally {
    globalThis.fetch = originalFetch;
    env.SUPABASE_URL = prevUrl;
    env.SUPABASE_SECRET_KEY = prevKey;
  }
}

// 13. settleCleanup runs inside a detached cleanup scope: ignores client disconnect, enforces strict cleanup deadline
{
  assert.ok(
    CLEANUP_DEADLINE_MS > 0 && CLEANUP_DEADLINE_MS < SUPABASE_FETCH_TIMEOUT_MS,
    `Expected CLEANUP_DEADLINE_MS (${CLEANUP_DEADLINE_MS}) < SUPABASE_FETCH_TIMEOUT_MS (${SUPABASE_FETCH_TIMEOUT_MS})`,
  );

  // 13a. Already-aborted ambient request.signal does NOT abort detached cleanup write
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

  // 13b. Stalled waitUntil cleanup call wrapped by settleCleanup aborts within its bounded cleanup deadline
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    await withFakeClock(async (clock) => {
      const waitUntilTasks: Promise<unknown>[] = [];
      const disconnected = new AbortController();
      disconnected.abort(new DOMException("browser closed", "AbortError"));
      let responseReturned = false;
      const settlePromise = runWithWaitUntil(
        (p) => waitUntilTasks.push(p),
        () =>
          runWithRequestSignal(disconnected.signal, async () => {
            const result = await settleCleanup(
              () => supabaseFetch("https://example.supabase.co/rest/v1/rpc/study_batch"),
              25,
              80,
            );
            responseReturned = true;
            assert.equal(result, undefined, "response-path await must return undefined at response timeout");
          }),
      );
      await clock.advanceTo(24);
      assert.equal(responseReturned, false, "response-path await must not return before 25ms timeout");
      assert.equal(records.length, 1);
      assert.equal(records[0].aborted, false, "cleanup fetch must still be active at 24ms");

      await clock.advanceTo(25);
      await settlePromise;
      assert.equal(responseReturned, true, "response-path await must return at 25ms timeout");
      assert.equal(waitUntilTasks.length, 1, "settleCleanup must register background promise with waitUntil");
      assert.equal(records[0].aborted, false, "background cleanup fetch must keep running past 25ms response timeout");

      await clock.advanceTo(79);
      assert.equal(records[0].aborted, false, "cleanup fetch must not abort before 80ms deadline");

      await clock.advanceTo(80);
      await Promise.all(waitUntilTasks);
      assert.equal(records.length, 1);
      assert.equal(records[0].aborted, true, "stalled cleanup fetch must abort at 80ms cleanup deadline");
      assert.equal(
        (records[0].reason as { name?: string } | undefined)?.name,
        "TimeoutError",
        "stalled cleanup fetch must abort with TimeoutError (not client disconnect)",
      );
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 14. supabaseAuthFetch inside runWithRequestSignal: upstream stall -> HTTP 408 outage; client disconnect -> abort
{
  const originalFetch = globalThis.fetch;
  const records: FetchCallRecord[] = [];
  globalThis.fetch = createHangingFetch(records) as typeof fetch;
  try {
    await withFakeClock(async (clock) => {
      const activeRequest = new AbortController();
      const pending = runWithRequestSignal(activeRequest.signal, () =>
        supabaseAuthFetch("https://example.supabase.co/auth/v1/token", undefined, 40),
      );
      await clock.advanceTo(40);
      const res = await pending;
      assert.equal(res.status, 408, "upstream auth stall with active request must convert to HTTP 408");
      assert.equal(records.length, 1);
      assert.equal(records[0].aborted, true);
    });

    records.length = 0;
    const disconnectingRequest = new AbortController();
    const disconnectReason = new DOMException("client closed tab", "AbortError");
    globalThis.fetch = createHangingFetch(records, () => {
      disconnectingRequest.abort(disconnectReason);
    }) as typeof fetch;
    await assert.rejects(
      () =>
        runWithRequestSignal(disconnectingRequest.signal, () =>
          supabaseAuthFetch("https://example.supabase.co/auth/v1/token", undefined, 10_000),
        ),
      (error: unknown) => error === disconnectReason,
      "client disconnect during auth fetch must propagate abort instead of converting to HTTP 408",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 15. AuthClient.refreshSession with supabaseAuthFetch fails fast in 1 attempt on HTTP 5xx and network rejections
{
  const originalFetch = globalThis.fetch;
  const createTestAuthClient = () =>
    new AuthClient({
      url: "https://example.supabase.co/auth/v1",
      headers: { apikey: "test-key", Authorization: "Bearer test-key" },
      fetch: supabaseAuthFetch,
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      hasCustomAuthorizationHeader: true,
    });

  try {
    for (const status of [500, 502, 503, 504, 522]) {
      const auth = createTestAuthClient();
      let fetchAttempts = 0;
      let bodyCancelled = false;
      globalThis.fetch = (() => {
        fetchAttempts += 1;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<html>upstream error</html>"));
          },
          cancel() {
            bodyCancelled = true;
          },
        });
        return Promise.resolve(
          new Response(stream, {
            status,
            headers: { "Content-Type": "text/html" },
          }),
        );
      }) as typeof fetch;

      const started = performance.now();
      await runWithSubrequestBudget(async () => {
        const result = await auth.refreshSession({ refresh_token: `refresh-token-${status}` });
        const elapsed = performance.now() - started;
        assert.equal(fetchAttempts, 1, `HTTP ${status}: expected 1 fetch attempt, got ${fetchAttempts}`);
        assert.equal(subrequestCount(), 1, `HTTP ${status}: expected 1 tracked subrequest, got ${subrequestCount()}`);
        assert.ok(elapsed < 1_000, `HTTP ${status}: expected fail-fast <1000ms, took ${elapsed}ms`);
        assert.equal(bodyCancelled, true, `HTTP ${status}: upstream 5xx response body must be cancelled`);
        assert.ok(result.error, `HTTP ${status}: expected auth error`);
        assert.equal(result.error.name, "AuthApiError", `HTTP ${status}: expected non-retryable AuthApiError`);
        assert.equal(result.error.status, 408, `HTTP ${status}: expected synthetic status 408`);
        assert.equal(
          result.error.code,
          `upstream_http_${status}`,
          `HTTP ${status}: expected structured error_code upstream_http_${status}`,
        );
        assert.equal(isAuthOutageError(result.error), true, `HTTP ${status}: must be classified as auth outage`);
      });
    }

    // Non-abort network rejection (e.g. TypeError: fetch failed)
    {
      const auth = createTestAuthClient();
      let fetchAttempts = 0;
      globalThis.fetch = (() => {
        fetchAttempts += 1;
        return Promise.reject(new TypeError("fetch failed"));
      }) as typeof fetch;

      const started = performance.now();
      await runWithSubrequestBudget(async () => {
        const result = await auth.refreshSession({ refresh_token: "refresh-token-network-error" });
        const elapsed = performance.now() - started;
        assert.equal(fetchAttempts, 1, `network rejection: expected 1 fetch attempt, got ${fetchAttempts}`);
        assert.equal(subrequestCount(), 1, `network rejection: expected 1 tracked subrequest, got ${subrequestCount()}`);
        assert.ok(elapsed < 1_000, `network rejection: expected fail-fast <1000ms, took ${elapsed}ms`);
        assert.ok(result.error, "network rejection: expected auth error");
        assert.equal(result.error.name, "AuthApiError", "network rejection: expected non-retryable AuthApiError");
        assert.equal(result.error.status, 408, "network rejection: expected synthetic status 408");
        assert.equal(
          result.error.code,
          "upstream_network_error",
          "network rejection: expected structured error_code upstream_network_error",
        );
        assert.equal(isAuthOutageError(result.error), true, "network rejection: must be classified as auth outage");
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 16. Non-5xx HTTP responses (400, 401, 429) pass through supabaseAuthFetch unchanged
{
  const originalFetch = globalThis.fetch;
  try {
    const auth = new AuthClient({
      url: "https://example.supabase.co/auth/v1",
      headers: { apikey: "test-key", Authorization: "Bearer test-key" },
      fetch: supabaseAuthFetch,
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      hasCustomAuthorizationHeader: true,
    });

    for (const [status, errorCode, message] of [
      [400, "invalid_credentials", "Invalid login credentials"],
      [401, "bad_jwt", "Invalid JWT"],
      [429, "over_request_rate_limit", "Rate limit exceeded"],
    ] as const) {
      let fetchAttempts = 0;
      globalThis.fetch = (() => {
        fetchAttempts += 1;
        return Promise.resolve(
          new Response(JSON.stringify({ message, error_code: errorCode }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }) as typeof fetch;

      const raw = await supabaseAuthFetch("https://example.supabase.co/auth/v1/token");
      assert.equal(raw.status, status, `supabaseAuthFetch must preserve HTTP ${status}`);
      assert.deepEqual(await raw.json(), { message, error_code: errorCode });
      assert.equal(fetchAttempts, 1);

      fetchAttempts = 0;
      const result = await auth.signInWithPassword({
        email: "student@example.edu",
        password: "wrong-password",
      });
      assert.equal(fetchAttempts, 1);
      assert.ok(result.error, `HTTP ${status}: expected auth error from AuthClient`);
      assert.equal(result.error.status, status, `AuthClient must preserve HTTP ${status}`);
      assert.equal(result.error.code, errorCode, `AuthClient must preserve error_code ${errorCode}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 17. Worker middleware sets x-oucop-auth-outage after a single refresh attempt on 503, 522, and network rejection
{
  const originalFetch = globalThis.fetch;
  const globalWorker = globalThis as typeof globalThis & {
    __timeoutWorkerSeenOutageHeader?: string | null;
  };

  const bundled = await build({
    stdin: {
      contents: `export { default } from './worker/index.ts';`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    external: ["cloudflare:workers"],
    plugins: [
      {
        name: "timeout-worker-fixture",
        setup(b) {
          b.onResolve({ filter: /^vinext\/server\/fetch-handler$/ }, () => ({
            path: "vinext-fetch-handler-mock",
            namespace: "fixture",
          }));
          b.onLoad({ filter: /^vinext-fetch-handler-mock$/, namespace: "fixture" }, () => ({
            contents: `
              export default {
                async fetch(request) {
                  globalThis.__timeoutWorkerSeenOutageHeader = request.headers.get("x-oucop-auth-outage");
                  return new Response("ok", { status: 200 });
                },
              };
            `,
            loader: "js",
          }));
        },
      },
    ],
  });

  const workerTmpDir = await mkdtemp(join(tmpdir(), "oucop-worker-auth-test-"));
  const workerBundlePath = join(workerTmpDir, "worker.mjs");
  try {
    await writeFile(workerBundlePath, bundled.outputFiles[0].text, "utf8");
    const workerModule = (await import(workerBundlePath)) as {
      default: {
        fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response>;
      };
    };

    const workerEnv = {
      SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
      SUPABASE_SECRET_KEY: "test-secret-key",
    };
    const workerCtx = { waitUntil() {}, passThroughOnException() {} };

    const outageScenarios: Array<{
      label: string;
      handler: () => Promise<Response>;
      expectedHeader: string | null;
    }> = [
      {
        label: "HTTP 503",
        handler: () =>
          Promise.resolve(
            new Response(JSON.stringify({ msg: "service unavailable" }), {
              status: 503,
              headers: { "Content-Type": "application/json" },
            }),
          ),
        expectedHeader: "1",
      },
      {
        label: "HTTP 522",
        handler: () =>
          Promise.resolve(
            new Response("origin connection timed out", {
              status: 522,
              headers: { "Content-Type": "text/plain" },
            }),
          ),
        expectedHeader: "1",
      },
      {
        label: "network rejection",
        handler: () => Promise.reject(new TypeError("fetch failed")),
        expectedHeader: "1",
      },
      {
        label: "HTTP 400 invalid refresh token",
        handler: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({ error_code: "refresh_token_not_found", message: "Invalid Refresh Token" }),
              {
                status: 400,
                headers: { "Content-Type": "application/json" },
              },
            ),
          ),
        expectedHeader: null,
      },
    ];

    for (const scenario of outageScenarios) {
      let refreshAttempts = 0;
      globalWorker.__timeoutWorkerSeenOutageHeader = undefined;
      globalThis.fetch = ((input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        assert.ok(
          url.includes("/auth/v1/token?grant_type=refresh_token"),
          `${scenario.label}: unexpected fetch URL ${url}`,
        );
        refreshAttempts += 1;
        return scenario.handler();
      }) as typeof fetch;

      const started = performance.now();
      const response = await workerModule.default.fetch(
        new Request("https://oucop-2029.app/study", {
          headers: { Cookie: "oucop_refresh=expired-refresh-token" },
        }),
        workerEnv,
        workerCtx,
      );
      const elapsed = performance.now() - started;

      assert.equal(response.status, 200, `${scenario.label}: worker must complete request`);
      assert.equal(refreshAttempts, 1, `${scenario.label}: expected exactly 1 refresh attempt, got ${refreshAttempts}`);
      assert.ok(elapsed < 1_000, `${scenario.label}: expected fail-fast <1000ms, took ${elapsed}ms`);
      assert.equal(
        globalWorker.__timeoutWorkerSeenOutageHeader,
        scenario.expectedHeader,
        `${scenario.label}: expected x-oucop-auth-outage=${String(scenario.expectedHeader)}`,
      );
    }
  } finally {
    globalThis.fetch = originalFetch;
    delete globalWorker.__timeoutWorkerSeenOutageHeader;
    await rm(workerTmpDir, { recursive: true, force: true });
  }
}

console.log("Supabase fetch timeout and corpus/study/retrieval abort signal verification passed.");
