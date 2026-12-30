import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import {
  AUTH_OUTAGE_ERROR_MESSAGE,
  AUTH_OUTAGE_HEADER,
  AUTH_OUTAGE_RETRY_AFTER_SECONDS,
  isAuthOutageError,
  readAuthCookie,
  resolveAuthErrorStatus,
} from "../lib/auth-outage";
import { CHAT_AUTH_HEADER, CHAT_AUTH_SIGNED_IN } from "../lib/chat/auth";
import {
  ExamSaveQueue,
  shouldAutoRetryTransientSave,
} from "../components/finals/exam-save-queue";
import {
  STUDY_AUTH_OUTAGE_STATUS,
  isStudyRetryableError,
  studySyncErrorStatus,
  syncStudyCourse,
} from "../components/finals/useStudy";
import { classifyStudySyncStatus } from "../components/chat/tutor-status";
import {
  chatErrorFromResponse,
  isAuthExpiredError,
  isTransientAuthOutageError,
  shouldClearPendingSend,
} from "../components/chat/chat-errors";
import {
  GUEST_DATA_MARKER_KEY,
  TransientMergeError,
} from "../lib/finals/guest-merge";
import type { Attempt } from "../lib/finals/types";

const root = process.cwd();

// 1. Header and message constant contracts
assert.equal(AUTH_OUTAGE_HEADER, "x-oucop-auth-outage");
assert.ok(AUTH_OUTAGE_ERROR_MESSAGE.length > 0);

// 2. isAuthOutageError: non-object or nullish inputs are treated as outages
for (const value of [null, undefined, "", "network error", 0, 500, false, true]) {
  assert.equal(
    isAuthOutageError(value),
    true,
    `expected non-object value ${String(value)} to be classified as auth outage`,
  );
}

// 3. isAuthOutageError: AuthRetryableFetchError is always an outage regardless of status
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError" }),
  true,
  "AuthRetryableFetchError without status must be outage",
);
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError", status: 400 }),
  true,
  "AuthRetryableFetchError with client status must still be outage",
);
assert.equal(
  isAuthOutageError({ name: "AuthRetryableFetchError", status: 401 }),
  true,
  "AuthRetryableFetchError with 401 must still be outage",
);

// 4. isAuthOutageError: non-numeric or non-finite status is treated as outage
for (const error of [
  {},
  { status: undefined },
  { status: null },
  { status: Number.NaN },
  { status: Number.POSITIVE_INFINITY },
  { status: Number.NEGATIVE_INFINITY },
  { status: "500" },
  { status: "400" },
  { name: "AuthApiError" },
]) {
  assert.equal(
    isAuthOutageError(error),
    true,
    `expected non-numeric or non-finite status ${String((error as { status?: unknown }).status)} to be outage`,
  );
}

// 5. isAuthOutageError: transient numeric statuses (0, 408, 429, >= 500)
for (const status of [0, 408, 429, 500, 502, 503, 504, 599]) {
  assert.equal(
    isAuthOutageError({ name: "AuthApiError", status }),
    true,
    `expected status ${status} to be classified as auth outage`,
  );
}

// 6. isAuthOutageError: client / non-outage numeric statuses
for (const status of [200, 400, 401, 403, 404, 422, 499]) {
  assert.equal(
    isAuthOutageError({ name: "AuthApiError", status }),
    false,
    `expected status ${status} NOT to be classified as auth outage`,
  );
}

// 7. readAuthCookie: nullish, empty, and missing headers
assert.equal(readAuthCookie(null, "oucop_access"), undefined);
assert.equal(readAuthCookie(undefined, "oucop_access"), undefined);
assert.equal(readAuthCookie("", "oucop_access"), undefined);
assert.equal(readAuthCookie("oucop_access=tok", ""), undefined);
assert.equal(readAuthCookie("other=1; another=2", "oucop_access"), undefined);

// 8. readAuthCookie: standard single and multi-cookie headers
assert.equal(readAuthCookie("oucop_access=tok123", "oucop_access"), "tok123");
assert.equal(
  readAuthCookie("other=1; oucop_access=tok123; tail=2", "oucop_access"),
  "tok123",
);
assert.equal(
  readAuthCookie("other=1;oucop_access=tok123", "oucop_access"),
  "tok123",
);
assert.equal(
  readAuthCookie("other=1;   oucop_refresh=ref456", "oucop_refresh"),
  "ref456",
);

// 9. readAuthCookie: values with '=' (e.g. base64/JWT tokens)
assert.equal(
  readAuthCookie("oucop_access=abc.def.ghi==; other=1", "oucop_access"),
  "abc.def.ghi==",
);

// 10. readAuthCookie: prefix-extended cookie names must not match
assert.equal(
  readAuthCookie("foo_oucop_access=x", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("foo_oucop_access=wrong", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("a=1; foo_oucop_access=wrong", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie(
    "foo_oucop_access=wrong; oucop_access=right",
    "oucop_access",
  ),
  "right",
);

// 11. readAuthCookie: empty or whitespace-only cookie values return undefined
assert.equal(readAuthCookie("oucop_access=", "oucop_access"), undefined);
assert.equal(readAuthCookie("oucop_access=; other=1", "oucop_access"), undefined);
assert.equal(
  readAuthCookie("other=1; oucop_access=", "oucop_access"),
  undefined,
);
assert.equal(readAuthCookie("oucop_access=   ", "oucop_access"), undefined);
assert.equal(
  readAuthCookie("oucop_access=   ; other=1", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("other=1; oucop_access=   ", "oucop_access"),
  undefined,
);
assert.equal(
  readAuthCookie("oucop_access=  tok123  ; other=1", "oucop_access"),
  "tok123",
);

// 12. resolveAuthErrorStatus: recovers upstream 5xx status from normalized 408 errors
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_500" }),
  500,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_503" }),
  503,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_http_522" }),
  522,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_timeout" }),
  408,
);
assert.equal(
  resolveAuthErrorStatus({ status: 408, code: "upstream_network_error" }),
  408,
);
assert.equal(
  resolveAuthErrorStatus({ status: 429, code: "over_email_send_rate_limit" }),
  429,
);
assert.equal(
  resolveAuthErrorStatus({ status: 400, code: "invalid_credentials" }),
  400,
);
// Non-5xx synthetic code strings must not override actual HTTP status
assert.equal(
  resolveAuthErrorStatus({ status: 400, code: "upstream_http_200" }),
  400,
);
assert.equal(resolveAuthErrorStatus(null), null);
assert.equal(resolveAuthErrorStatus({}), null);
assert.equal(resolveAuthErrorStatus({ status: Number.NaN }), null);

// 13. Server-side HTTP 503 auth outage guards across all six API entry points
type AuthFixtureState = {
  headers: Record<string, string>;
  getUserResult:
    | { data: { user: { id: string; email: string; email_confirmed_at: string; app_metadata?: { oucop_admin?: boolean } } | null }; error: { status?: number; name?: string; code?: string } | null }
    | "throw";
  privateChat: string;
  chatActionCalls: Array<{ guest: boolean; tier: string; user: string }>;
};

const authFixtureState: AuthFixtureState = {
  headers: {},
  getUserResult: { data: { user: null }, error: null },
  privateChat: "true",
  chatActionCalls: [],
};
(globalThis as Record<string, unknown>).__authOutageFixture = authFixtureState;

async function verifyServerOutageGuards() {
  const entrySource = `
    export { getAccountStatus, getApiAccount, getAccount } from "@/app/account";
    export { requireApiUser, errorResponse, isFinalsError } from "@/lib/finals/db";
    export { requireChat } from "@/lib/chat/access";
    export { GET as tutorChatGet, POST as tutorChatPost } from "@/app/api/finals/[course]/tutor-chat/[...path]/route";
    export { GET as studyGet } from "@/app/api/finals/[course]/study/route";
    export { GET as guestAiGet, POST as guestAiPost } from "@/app/api/finals/[course]/guest-ai/route";
    export { GET as sessionGet } from "@/app/api/session/route";
  `;

  const bundled = await build({
    stdin: {
      contents: entrySource,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node22",
    plugins: [
      {
        name: "auth-outage-verify-stubs",
        setup(builder) {
          builder.onResolve({ filter: /^next\/headers$/ }, () => ({
            path: "next-headers",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^next-headers$/, namespace: "fixture" }, () => ({
            contents: `
              export async function headers() {
                const state = globalThis.__authOutageFixture;
                return new Headers(state.headers);
              }
            `,
            loader: "js",
          }));

          builder.onResolve({ filter: /^next\/navigation$/ }, () => ({
            path: "next-navigation",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^next-navigation$/, namespace: "fixture" }, () => ({
            contents: `export function redirect(url) { throw new Error("redirect:" + url); }`,
            loader: "js",
          }));

          builder.onResolve({ filter: /^cloudflare:workers$/ }, () => ({
            path: "cf-workers",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^cf-workers$/, namespace: "fixture" }, () => ({
            contents: `
              export const env = new Proxy({}, {
                get(_target, prop) {
                  if (prop === "FINALS_PRIVATE_CHAT") return globalThis.__authOutageFixture.privateChat;
                  if (prop === "FINALS_GUEST_SIGNING_KEY") return "test-guest-signing-key-for-auth-outage-verify";
                  return undefined;
                },
              });
            `,
            loader: "js",
          }));

          builder.onResolve({ filter: /^@\/db$/ }, () => ({
            path: "db",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^db$/, namespace: "fixture" }, () => ({
            contents: `
              export function database() {
                return {
                  auth: {
                    async getUser() {
                      const state = globalThis.__authOutageFixture;
                      if (state.getUserResult === "throw") {
                        throw new Error("supabase network timeout");
                      }
                      return state.getUserResult;
                    },
                  },
                };
              }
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
                async batch() { return []; },
              };
            `,
            loader: "js",
          }));

          builder.onResolve({ filter: /^@\/lib\/chat\/actions$/ }, () => ({
            path: "chat-actions",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^chat-actions$/, namespace: "fixture" }, () => ({
            contents: `
              export async function chatAction(_request, _path, _owner, scope) {
                globalThis.__authOutageFixture.chatActionCalls.push({
                  guest: scope.guest,
                  tier: scope.tier,
                  user: scope.user,
                });
                return Response.json({ ok: true, guest: scope.guest }, {
                  status: 200,
                  headers: { "Cache-Control": "private, no-store" },
                });
              }
            `,
            loader: "js",
          }));

          builder.onResolve({ filter: /^@\/lib\/finals\/corpus$/ }, () => ({
            path: "corpus",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^corpus$/, namespace: "fixture" }, () => ({
            contents: `export async function generationCorpusReady() { return false; }`,
            loader: "js",
          }));
        },
      },
    ],
  });

  const tempDir = await mkdtemp(path.join(tmpdir(), "verify-auth-outage-"));
  const bundlePath = path.join(tempDir, "bundle.mjs");
  try {
    await writeFile(bundlePath, bundled.outputFiles[0].text, "utf8");
    const mod = (await import(pathToFileURL(bundlePath).href)) as {
      getAccountStatus: () => Promise<{ user: unknown; authUnavailable: boolean }>;
      getApiAccount: () => Promise<unknown>;
      requireApiUser: (request: Request) => Promise<unknown>;
      errorResponse: (error: unknown) => Response;
      isFinalsError: (error: unknown) => boolean;
      requireChat: (request: Request) => Promise<unknown>;
      tutorChatGet: (
        request: Request,
        context: { params: Promise<{ course: string; path: string[] }> },
      ) => Promise<Response>;
      tutorChatPost: (
        request: Request,
        context: { params: Promise<{ course: string; path: string[] }> },
      ) => Promise<Response>;
      studyGet: (
        request: Request,
        context: { params: Promise<{ course: string }> },
      ) => Promise<Response>;
      guestAiGet: (
        request: Request,
        context: { params: Promise<{ course: string }> },
      ) => Promise<Response>;
      guestAiPost: (
        request: Request,
        context: { params: Promise<{ course: string }> },
      ) => Promise<Response>;
      sessionGet: () => Promise<Response>;
    };

    const course = "principles-of-drug-action-ii";
    const origin = "https://oucop-2029.test";

    const setOutage = () => {
      authFixtureState.headers = {
        cookie: "oucop_access=tok-outage",
      };
      authFixtureState.getUserResult = {
        data: { user: null },
        error: { name: "AuthRetryableFetchError", status: 503 },
      };
      authFixtureState.chatActionCalls = [];
    };

    const setRefreshHeaderOutage = () => {
      authFixtureState.headers = {
        [AUTH_OUTAGE_HEADER]: "1",
      };
      authFixtureState.getUserResult = { data: { user: null }, error: null };
      authFixtureState.chatActionCalls = [];
    };

    const setSignedOut = () => {
      authFixtureState.headers = {};
      authFixtureState.getUserResult = { data: { user: null }, error: null };
      authFixtureState.chatActionCalls = [];
    };

    const setSignedIn = () => {
      authFixtureState.headers = {
        cookie: "oucop_access=tok-valid",
      };
      authFixtureState.getUserResult = {
        data: {
          user: {
            id: "student-1",
            email: "student1@test.local",
            email_confirmed_at: "2026-01-01T00:00:00Z",
            app_metadata: { oucop_admin: false },
          },
        },
        error: null,
      };
      authFixtureState.chatActionCalls = [];
    };

    const assert503PrivateNoStore = (res: Response, label: string) => {
      assert.equal(res.status, 503, `${label}: expected HTTP 503, got ${res.status}`);
      assert.equal(
        res.headers.get("cache-control"),
        "private, no-store",
        `${label}: expected Cache-Control: private, no-store`,
      );
      assert.equal(
        res.headers.get("retry-after"),
        AUTH_OUTAGE_RETRY_AFTER_SECONDS,
        `${label}: expected Retry-After: ${AUTH_OUTAGE_RETRY_AFTER_SECONDS}`,
      );
    };

    // 12a. Direct getApiAccount helper
    setOutage();
    const statusOutage = await mod.getAccountStatus();
    assert.deepEqual(statusOutage, { user: null, authUnavailable: true });
    await assert.rejects(
      () => mod.getApiAccount(),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 503,
    );

    setRefreshHeaderOutage();
    await assert.rejects(
      () => mod.getApiAccount(),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 503,
    );

    // 12b. Entry point 1: requireApiUser (lib/finals/db.ts)
    setOutage();
    const sameOriginPost = new Request(`${origin}/api/finals/${course}/attempts`, {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" },
    });
    let caughtApiUserErr: unknown;
    try {
      await mod.requireApiUser(sameOriginPost);
    } catch (err) {
      caughtApiUserErr = err;
    }
    assert.ok(mod.isFinalsError(caughtApiUserErr), "requireApiUser outage must throw FinalsError");
    assert503PrivateNoStore(mod.errorResponse(caughtApiUserErr), "requireApiUser outage");

    // Same-origin guard must remain intact even during outage
    const crossOriginPost = new Request(`${origin}/api/finals/${course}/attempts`, {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    await assert.rejects(
      () => mod.requireApiUser(crossOriginPost),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 403,
    );

    setSignedOut();
    await assert.rejects(
      () => mod.requireApiUser(sameOriginPost),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 401,
    );

    // 12c. Entry point 2: requireChat (lib/chat/access.ts)
    setOutage();
    const signedInChatReq = new Request(`${origin}/api/chat/threads`, {
      method: "GET",
      headers: { [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN },
    });
    let caughtChatErr: unknown;
    try {
      await mod.requireChat(signedInChatReq);
    } catch (err) {
      caughtChatErr = err;
    }
    assert.ok(mod.isFinalsError(caughtChatErr), "requireChat outage must throw FinalsError");
    assert503PrivateNoStore(mod.errorResponse(caughtChatErr), "requireChat outage");

    // Same-origin guard on requireChat must reject cross-origin state-changing requests before 503
    const crossOriginChatPost = new Request(`${origin}/api/chat/threads`, {
      method: "POST",
      headers: { Origin: "https://evil.example", [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN },
    });
    await assert.rejects(
      () => mod.requireChat(crossOriginChatPost),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 403,
    );

    setSignedOut();
    await assert.rejects(
      () => mod.requireChat(signedInChatReq),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 401,
    );
    await assert.rejects(
      () => mod.requireChat(new Request(`${origin}/api/chat/threads`, { method: "GET" })),
      (err: unknown) => mod.isFinalsError(err) && (err as { status: number }).status === 404,
    );

    // 12d. Entry point 3: tutor-chat/[...path]/route.ts
    setOutage();
    const tutorSignedInOutage = await mod.tutorChatGet(
      new Request(`${origin}/api/finals/${course}/tutor-chat/threads`, {
        method: "GET",
        headers: { [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN },
      }),
      { params: Promise.resolve({ course, path: ["threads"] }) },
    );
    assert503PrivateNoStore(tutorSignedInOutage, "tutor-chat signed-in outage");
    assert.equal(authFixtureState.chatActionCalls.length, 0, "tutor-chat must not fall back during outage");

    const tutorNoHeaderOutage = await mod.tutorChatGet(
      new Request(`${origin}/api/finals/${course}/tutor-chat/threads`, {
        method: "GET",
      }),
      { params: Promise.resolve({ course, path: ["threads"] }) },
    );
    assert503PrivateNoStore(tutorNoHeaderOutage, "tutor-chat without auth header outage");
    assert.equal(authFixtureState.chatActionCalls.length, 0, "tutor-chat must not fall back to guest during outage");

    setSignedOut();
    const tutorSignedInExpired = await mod.tutorChatGet(
      new Request(`${origin}/api/finals/${course}/tutor-chat/threads`, {
        method: "GET",
        headers: { [CHAT_AUTH_HEADER]: CHAT_AUTH_SIGNED_IN },
      }),
      { params: Promise.resolve({ course, path: ["threads"] }) },
    );
    assert.equal(tutorSignedInExpired.status, 401, "confirmed signed-out tutor-chat with signed-in header must return 401");
    assert.equal(tutorSignedInExpired.headers.get("cache-control"), "private, no-store");

    const tutorGuestConfirmed = await mod.tutorChatGet(
      new Request(`${origin}/api/finals/${course}/tutor-chat/threads`, {
        method: "GET",
      }),
      { params: Promise.resolve({ course, path: ["threads"] }) },
    );
    assert.equal(tutorGuestConfirmed.status, 200, "confirmed signed-out tutor-chat without signed-in header must allow guest");
    assert.equal(authFixtureState.chatActionCalls.length, 1);
    assert.equal(authFixtureState.chatActionCalls[0]?.guest, true);

    // 12e. Entry point 4: study/route.ts (GET)
    setOutage();
    const studyOutage = await mod.studyGet(
      new Request(`${origin}/api/finals/${course}/study`, { method: "GET" }),
      { params: Promise.resolve({ course }) },
    );
    assert503PrivateNoStore(studyOutage, "study GET outage");

    setSignedOut();
    const studyGuest = await mod.studyGet(
      new Request(`${origin}/api/finals/${course}/study`, { method: "GET" }),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(studyGuest.status, 200, "confirmed signed-out study GET must return 200");
    assert.equal(studyGuest.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await studyGuest.json(), { account: null, items: [] });

    // 12f. Entry point 5: guest-ai/route.ts (GET & POST)
    setOutage();
    const guestAiGetOutage = await mod.guestAiGet(
      new Request(`${origin}/api/finals/${course}/guest-ai`, { method: "GET" }),
      { params: Promise.resolve({ course }) },
    );
    assert503PrivateNoStore(guestAiGetOutage, "guest-ai GET outage");

    const guestAiPostOutage = await mod.guestAiPost(
      new Request(`${origin}/api/finals/${course}/guest-ai`, {
        method: "POST",
        headers: {
          Origin: origin,
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "pause", continuation: "x" }),
      }),
      { params: Promise.resolve({ course }) },
    );
    assert503PrivateNoStore(guestAiPostOutage, "guest-ai POST outage");

    // Cross-origin guest-ai POST must still be rejected with 403 during outage
    const guestAiCrossOrigin = await mod.guestAiPost(
      new Request(`${origin}/api/finals/${course}/guest-ai`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ action: "pause", continuation: "x" }),
      }),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(guestAiCrossOrigin.status, 403, "guest-ai cross-origin POST must remain 403");

    setSignedIn();
    const guestAiSignedIn = await mod.guestAiGet(
      new Request(`${origin}/api/finals/${course}/guest-ai`, { method: "GET" }),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(guestAiSignedIn.status, 403, "signed-in guest-ai GET must remain 403");

    setSignedOut();
    const guestAiConfirmedGuest = await mod.guestAiGet(
      new Request(`${origin}/api/finals/${course}/guest-ai`, { method: "GET" }),
      { params: Promise.resolve({ course }) },
    );
    assert.equal(guestAiConfirmedGuest.status, 200, "confirmed guest guest-ai GET must remain 200");

    // 12g. Entry point 6: app/api/session/route.ts (GET)
    setOutage();
    const sessionOutage = await mod.sessionGet();
    assert503PrivateNoStore(sessionOutage, "session GET outage");

    setSignedOut();
    const sessionSignedOut = await mod.sessionGet();
    assert.equal(sessionSignedOut.status, 200);
    assert.equal(sessionSignedOut.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await sessionSignedOut.json(), { signedIn: false });

    setSignedIn();
    const sessionSignedIn = await mod.sessionGet();
    assert.equal(sessionSignedIn.status, 200);
    assert.equal(sessionSignedIn.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await sessionSignedIn.json(), {
      signedIn: true,
      userId: "student-1",
      email: "student1@test.local",
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// 13. Client preservation: ExamSaveQueue pauses as transient on HTTP 503 and auto-retries
async function verifyExamSaveQueueOutagePreservation() {
  const baseAttempt: Attempt = {
    id: "att-outage-1",
    version: "V1",
    kind: "premade",
    title: "Exam 1",
    mode: "exam",
    createdAt: 1_000,
    updatedAt: 1_000,
    deadline: Date.now() + 60 * 60_000,
    submittedAt: null,
    score: null,
    total: 1,
    answered: 0,
    serverTime: Date.now(),
    revision: 0,
    questions: [
      { id: "q1", number: 1, stem: "Stem 1", options: ["A1", "B1", "C1", "D1"] },
    ],
    answers: {},
    flags: [],
    cursor: 0,
    feedback: {},
    objectives: [],
  };

  let shouldFail503 = true;
  let callCount = 0;
  let lastSnapshot = null as ReturnType<ExamSaveQueue["getSnapshot"]> | null;

  const queue = new ExamSaveQueue({
    attemptId: baseAttempt.id,
    mutate: async (body) => {
      callCount++;
      if (shouldFail503) {
        const err = new Error(AUTH_OUTAGE_ERROR_MESSAGE) as Error & {
          status?: number;
          retryable?: boolean;
        };
        err.status = 503;
        err.retryable = true;
        throw err;
      }
      return {
        ...baseAttempt,
        answers: { q1: body.answer as Attempt["answers"][string] },
        answered: 1,
        revision: 1,
        updatedAt: 2_000,
      };
    },
    onAttempt: () => {},
    onStateChange: (snapshot) => {
      lastSnapshot = snapshot;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : "Failed"),
  });

  queue.syncAttempt(baseAttempt, { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });
  const drainedDuringOutage = await queue.drain();
  assert.equal(drainedDuringOutage, false);
  assert.ok(lastSnapshot);
  assert.equal(lastSnapshot.paused, true);
  assert.equal(lastSnapshot.pauseReason, "transient");
  assert.equal(lastSnapshot.hasPending, true);
  assert.equal(shouldAutoRetryTransientSave(lastSnapshot, true), true);

  // Recovery clears outage and drains the preserved answer
  shouldFail503 = false;
  queue.retry();
  const drainedAfterRecovery = await queue.drain();
  assert.equal(drainedAfterRecovery, true);
  assert.equal(callCount, 2);
  assert.equal(queue.getSnapshot().paused, false);
  assert.equal(queue.getSnapshot().hasPending, false);
  queue.dispose();

  // Contrast: HTTP 401 (non-retryable) pauses as "auth-expired" and does not auto-retry
  const expiredQueue = new ExamSaveQueue({
    attemptId: "att-401",
    mutate: async () => {
      const err = new Error("Sign in to continue.") as Error & {
        status?: number;
        retryable?: boolean;
      };
      err.status = 401;
      err.retryable = false;
      throw err;
    },
    onAttempt: () => {},
    onStateChange: () => {},
    formatError: (cause) => (cause instanceof Error ? cause.message : "Failed"),
  });
  expiredQueue.syncAttempt({ ...baseAttempt, id: "att-401" }, { reset: true });
  expiredQueue.enqueue({ qid: "q1", answer: "B" });
  await expiredQueue.drain();
  const expiredSnap = expiredQueue.getSnapshot();
  assert.equal(expiredSnap.pauseReason, "auth-expired");
  assert.equal(shouldAutoRetryTransientSave(expiredSnap, true), false);
  expiredQueue.dispose();
}

// 14. Client preservation: useStudy preserves signed-in state and shows retryable outage status on 503
async function verifyUseStudyOutagePreservation() {
  const storage = new Map<string, string>();
  const origLocalStorage = globalThis.localStorage;
  const origFetch = globalThis.fetch;

  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storage.set(k, v);
      },
      removeItem: (k: string) => {
        storage.delete(k);
      },
    },
  });

  globalThis.fetch = (async () =>
    Response.json(
      { error: AUTH_OUTAGE_ERROR_MESSAGE },
      { status: 503, headers: { "Cache-Control": "private, no-store" } },
    )) as typeof fetch;

  try {
    let caught: unknown;
    try {
      await syncStudyCourse("principles-of-drug-action-ii");
    } catch (err) {
      caught = err;
    }
    assert.ok(
      caught instanceof TransientMergeError && caught.status === 503,
      "HTTP 503 from /study must throw TransientMergeError with status 503",
    );
    assert.equal(
      storage.has(GUEST_DATA_MARKER_KEY),
      false,
      "HTTP 503 from /study must never call markLocalGuestDataPresent",
    );

    // Warm signed-in owner keeps local-retry status
    const warmStatus = studySyncErrorStatus("student-1", caught);
    assert.equal(warmStatus, "Saved locally · retry when online");
    assert.equal(isStudyRetryableError(warmStatus), true);

    // Cold load shows clear retryable auth-outage status instead of device-storage error
    const coldStatus = studySyncErrorStatus("", caught);
    assert.equal(coldStatus, STUDY_AUTH_OUTAGE_STATUS);
    assert.equal(isStudyRetryableError(coldStatus), true);
    assert.equal(classifyStudySyncStatus(coldStatus).retryable, true);

    // Non-503 cold load still reports device storage error
    const storageStatus = studySyncErrorStatus("", new Error("IDB failed"));
    assert.equal(storageStatus, "Study storage unavailable. Reload to retry.");
    assert.equal(classifyStudySyncStatus(storageStatus).retryable, false);
  } finally {
    globalThis.fetch = origFetch;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: origLocalStorage,
    });
  }
}

// 15. Client preservation: ChatDesk keeps sessionExpired false and preserves pendingSendRef on 503
async function verifyChatDeskOutagePreservation() {
  const err503 = await chatErrorFromResponse(
    Response.json(
      { error: AUTH_OUTAGE_ERROR_MESSAGE },
      { status: 503, headers: { "Cache-Control": "private, no-store" } },
    ),
  );
  assert.equal(err503.status, 503);
  assert.equal(isAuthExpiredError(err503), false, "HTTP 503 must not mark sessionExpired");
  assert.equal(isTransientAuthOutageError(err503), true, "HTTP 503 must be recognized as transient auth outage");

  const err401 = await chatErrorFromResponse(
    Response.json(
      { error: "Your session expired. Sign in to continue." },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    ),
  );
  assert.equal(err401.status, 401);
  assert.equal(isAuthExpiredError(err401), true, "HTTP 401 must still mark sessionExpired");
  assert.equal(isTransientAuthOutageError(err401), false);

  assert.equal(
    shouldClearPendingSend({ authExpired: false, retryTag: "send", preservePendingSend: false }),
    false,
    "send failure must preserve pendingSendRef",
  );
  assert.equal(
    shouldClearPendingSend({ authExpired: false, retryTag: "threads", preservePendingSend: true }),
    false,
    "background 503 error with retry tag must preserve pendingSendRef",
  );
  assert.equal(
    shouldClearPendingSend({ authExpired: false, retryTag: undefined, preservePendingSend: true }),
    false,
    "background 503 error without retry must preserve pendingSendRef",
  );
  assert.equal(
    shouldClearPendingSend({ authExpired: false, retryTag: "threads", preservePendingSend: false }),
    true,
    "non-503 background error clears pendingSendRef",
  );
  assert.equal(
    shouldClearPendingSend({ authExpired: true, retryTag: undefined, preservePendingSend: true }),
    true,
    "401 authExpired must always clear pendingSendRef",
  );

  const chatDeskSource = await readFile(
    path.join(root, "components/chat/ChatDesk.tsx"),
    "utf8",
  );
  assert.match(
    chatDeskSource,
    /shouldClearPendingSend\(\{\s*authExpired,\s*retryTag: retry\?\.tag,\s*preservePendingSend,\s*\}\)/,
    "ChatDesk.reportError must use shouldClearPendingSend to guard pendingSendRef",
  );
  assert.match(
    chatDeskSource,
    /reportError\(message, retry, tag, false, isTransientAuthOutageError\(caught\)\);/,
    "ChatDesk.reportCaughtError must preserve pendingSendRef on 503 outage errors",
  );
}

await verifyServerOutageGuards();
await verifyExamSaveQueueOutagePreservation();
await verifyUseStudyOutagePreservation();
await verifyChatDeskOutagePreservation();

console.log("Auth outage helper, server guard, and client preservation verification passed.");
