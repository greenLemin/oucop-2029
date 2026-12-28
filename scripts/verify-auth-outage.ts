import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import {
  AUTH_OUTAGE_HEADER,
  isAuthOutageError,
  readAuthCookie,
  resolveAuthErrorStatus,
} from "../lib/auth-outage";
import {
  ExamSaveQueue,
  shouldAutoRetryTransientSave,
  type ExamQueueSnapshot,
} from "../components/finals/exam-save-queue";
import { readData } from "../components/finals/client";
import {
  chatErrorFromResponse,
  isAuthExpiredError,
  parseChatResponse,
} from "../components/chat/chat-errors";
import type { Attempt } from "../lib/finals/types";

// 1. Header constant contract
assert.equal(AUTH_OUTAGE_HEADER, "x-oucop-auth-outage");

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

// 13. API auth guards and direct route handlers under outage, confirmed sign-out, and guest states
type MockAuthResponse = {
  data: {
    user: {
      id: string;
      email: string;
      email_confirmed_at: string;
      app_metadata?: { oucop_admin?: boolean };
    } | null;
  };
  error: { name?: string; status?: number; code?: string } | null;
};

type AuthOutageTestHarness = {
  headers: Record<string, string>;
  getUserResult: MockAuthResponse;
  env: Record<string, string>;
  chatActionCalls: Array<{
    method: string;
    path: string[];
    owner: string;
    scope: { course: string; guest: boolean; tier: string; user: string } | undefined;
  }>;
};

const harness: AuthOutageTestHarness = {
  headers: {},
  getUserResult: { data: { user: null }, error: null },
  env: {
    FINALS_PRIVATE_CHAT: "true",
    FINALS_GUEST_SIGNING_KEY: "test-guest-signing-key-for-auth-outage-verification",
    FINALS_LIVE_AI: "false",
  },
  chatActionCalls: [],
};

(globalThis as Record<string, unknown>).__authOutageHarness = harness;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const env = new Proxy({}, {
              get(_target, prop) {
                return globalThis.__authOutageHarness.env[String(prop)];
              },
            });`,
          ),
        shortCircuit: true,
      };
    }
    if (specifier === "next/headers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export async function headers() {
              return new Headers(globalThis.__authOutageHarness.headers);
            }`,
          ),
        shortCircuit: true,
      };
    }
    if (specifier === "next/navigation") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export function redirect(url) { throw new Error("redirect:" + url); }`,
          ),
        shortCircuit: true,
      };
    }
    if (specifier === "@/db") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export function database() {
              return {
                auth: {
                  async getUser() {
                    return globalThis.__authOutageHarness.getUserResult;
                  },
                },
              };
            }
            export const study = {
              prepare() {
                const stmt = {
                  bind() { return stmt; },
                  async all() { return { results: [] }; },
                  async first() { return null; },
                  async run() { return { meta: { changes: 0 } }; },
                };
                return stmt;
              },
              async batch(items) {
                return items.map(() => ({ meta: { changes: 1 } }));
              },
            };`,
          ),
        shortCircuit: true,
      };
    }
    if (
      specifier === "@/lib/chat/actions" &&
      context.parentURL?.includes("/tutor-chat/")
    ) {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export async function chatAction(request, path, owner, scope) {
              globalThis.__authOutageHarness.chatActionCalls.push({
                method: request.method,
                path,
                owner,
                scope,
              });
              return Response.json(
                { ok: true, owner, guest: Boolean(scope?.guest) },
                { status: 200, headers: { "Cache-Control": "private, no-store" } },
              );
            }`,
          ),
        shortCircuit: true,
      };
    }
    if (
      specifier === "@/lib/finals/corpus" &&
      context.parentURL?.includes("/guest-ai/")
    ) {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export async function generationCorpusReady() { return false; }`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const COURSE = "pharmacokinetics";
const ORIGIN = "https://oucop-2029.test";

function setAuthState(
  headers: Record<string, string>,
  getUserResult: MockAuthResponse = { data: { user: null }, error: null },
) {
  harness.headers = headers;
  harness.getUserResult = getUserResult;
}

function makeRequest(
  path: string,
  init: {
    method?: string;
    sameOrigin?: boolean;
    headers?: Record<string, string>;
    body?: string;
  } = {},
) {
  const method = init.method ?? "GET";
  const reqHeaders = new Headers(init.headers ?? {});
  if (init.sameOrigin !== false && method !== "GET" && method !== "HEAD") {
    reqHeaders.set("Origin", ORIGIN);
    reqHeaders.set("Sec-Fetch-Site", "same-origin");
  }
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: reqHeaders,
    body: init.body,
  });
}

function assertAuthOutageResponse(response: Response, label: string) {
  assert.equal(response.status, 503, `${label}: expected HTTP 503`);
  assert.equal(
    response.headers.get("cache-control"),
    "private, no-store",
    `${label}: expected Cache-Control: private, no-store`,
  );
  const retryAfter = response.headers.get("retry-after");
  assert.ok(
    retryAfter && /^\d+$/.test(retryAfter) && Number(retryAfter) > 0,
    `${label}: expected positive integer Retry-After header, got ${String(retryAfter)}`,
  );
  const setCookie = response.headers.get("set-cookie") ?? "";
  assert.doesNotMatch(
    setCookie,
    /oucop_access|oucop_refresh/i,
    `${label}: must not clear auth cookies on HTTP 503`,
  );
}

async function runApiAuthOutageSuite() {
  const {
    authOutageError,
    errorResponse,
    getApiAccount,
    isFinalsError,
    requireApiUser,
    requireOwner,
  } = await import("../lib/finals/db");
  const { requireChat } = await import("../lib/chat/access");
  const studyRoute = await import("../app/api/finals/[course]/study/route");
  const tutorChatRoute = await import(
    "../app/api/finals/[course]/tutor-chat/[...path]/route"
  );
  const sessionRoute = await import("../app/api/session/route");
  const guestAiRoute = await import("../app/api/finals/[course]/guest-ai/route");

  const courseParams = { params: Promise.resolve({ course: COURSE }) };
  const tutorParams = {
    params: Promise.resolve({ course: COURSE, path: ["threads"] }),
  };

  const outageStates: Array<{
    name: string;
    setup: () => void;
  }> = [
    {
      name: "refresh-outage-header",
      setup: () =>
        setAuthState({
          cookie: "oucop_refresh=refresh-tok",
          [AUTH_OUTAGE_HEADER]: "1",
        }),
    },
    {
      name: "getUser-503-error",
      setup: () =>
        setAuthState(
          { cookie: "oucop_access=access-tok" },
          {
            data: { user: null },
            error: { name: "AuthRetryableFetchError", status: 503 },
          },
        ),
    },
  ];

  // A. Outage states must return HTTP 503 across all guards and direct routes
  for (const state of outageStates) {
    state.setup();

    await assert.rejects(
      () => getApiAccount(),
      (err: unknown) =>
        isFinalsError(err) &&
        err.status === 503 &&
        Boolean(err.headers?.["Retry-After"]),
      `${state.name}: getApiAccount must throw HTTP 503 FinalsError with Retry-After`,
    );

    await assert.rejects(
      () => requireApiUser(makeRequest(`/api/finals/${COURSE}`)),
      (err: unknown) => isFinalsError(err) && err.status === 503,
      `${state.name}: requireApiUser must throw HTTP 503`,
    );

    await assert.rejects(
      () => requireOwner(makeRequest("/api/finals-admin")),
      (err: unknown) => isFinalsError(err) && err.status === 503,
      `${state.name}: requireOwner must throw HTTP 503`,
    );

    await assert.rejects(
      () =>
        requireChat(
          makeRequest("/api/chat/threads", {
            headers: { "X-Chat-Auth": "signed-in" },
          }),
        ),
      (err: unknown) => isFinalsError(err) && err.status === 503,
      `${state.name}: requireChat (signed-in header) must throw HTTP 503`,
    );

    await assert.rejects(
      () => requireChat(makeRequest("/api/chat/threads")),
      (err: unknown) => isFinalsError(err) && err.status === 503,
      `${state.name}: requireChat (without signed-in header) must throw HTTP 503`,
    );

    const studyGet = await studyRoute.GET(
      makeRequest(`/api/finals/${COURSE}/study`),
      courseParams,
    );
    assertAuthOutageResponse(studyGet, `${state.name}: GET /study`);

    const studyPost = await studyRoute.POST(
      makeRequest(`/api/finals/${COURSE}/study`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      courseParams,
    );
    assertAuthOutageResponse(studyPost, `${state.name}: POST /study`);

    harness.chatActionCalls.length = 0;
    const tutorGetSignedIn = await tutorChatRoute.GET(
      makeRequest(`/api/finals/${COURSE}/tutor-chat/threads`, {
        headers: { "X-Chat-Auth": "signed-in" },
      }),
      tutorParams,
    );
    assertAuthOutageResponse(
      tutorGetSignedIn,
      `${state.name}: GET /tutor-chat (X-Chat-Auth: signed-in)`,
    );

    const tutorGetNoHeader = await tutorChatRoute.GET(
      makeRequest(`/api/finals/${COURSE}/tutor-chat/threads`),
      tutorParams,
    );
    assertAuthOutageResponse(
      tutorGetNoHeader,
      `${state.name}: GET /tutor-chat (no X-Chat-Auth)`,
    );
    assert.equal(
      harness.chatActionCalls.length,
      0,
      `${state.name}: tutor-chat must not fall back to guest chatAction during outage`,
    );

    const sessionGet = await sessionRoute.GET();
    assertAuthOutageResponse(sessionGet, `${state.name}: GET /api/session`);

    const guestAiGet = await guestAiRoute.GET(
      makeRequest(`/api/finals/${COURSE}/guest-ai`),
      courseParams,
    );
    assertAuthOutageResponse(guestAiGet, `${state.name}: GET /guest-ai`);

    const guestAiPost = await guestAiRoute.POST(
      makeRequest(`/api/finals/${COURSE}/guest-ai`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      courseParams,
    );
    assertAuthOutageResponse(guestAiPost, `${state.name}: POST /guest-ai`);

    // Same-origin checks must still run before auth status 503 on state-changing routes
    await assert.rejects(
      () =>
        requireApiUser(
          makeRequest(`/api/finals/${COURSE}`, {
            method: "POST",
            sameOrigin: false,
            headers: { Origin: "https://evil.example" },
          }),
        ),
      (err: unknown) => isFinalsError(err) && err.status === 403,
      `${state.name}: cross-origin POST to requireApiUser must return 403 before 503`,
    );

    await assert.rejects(
      () =>
        requireChat(
          makeRequest("/api/chat/threads", {
            method: "POST",
            sameOrigin: false,
            headers: { Origin: "https://evil.example" },
          }),
        ),
      (err: unknown) => isFinalsError(err) && err.status === 403,
      `${state.name}: cross-origin POST to requireChat must return 403 before 503`,
    );

    const crossOriginTutor = await tutorChatRoute.POST(
      makeRequest(`/api/finals/${COURSE}/tutor-chat/threads`, {
        method: "POST",
        sameOrigin: false,
        headers: { Origin: "https://evil.example" },
      }),
      tutorParams,
    );
    assert.equal(
      crossOriginTutor.status,
      403,
      `${state.name}: cross-origin POST to tutor-chat must return 403 before 503`,
    );

    const crossOriginGuestAi = await guestAiRoute.POST(
      makeRequest(`/api/finals/${COURSE}/guest-ai`, {
        method: "POST",
        sameOrigin: false,
        headers: { Origin: "https://evil.example" },
      }),
      courseParams,
    );
    assert.equal(
      crossOriginGuestAi.status,
      403,
      `${state.name}: cross-origin POST to guest-ai must return 403 before 503`,
    );
  }

  // B. Confirmed sign-out (401 from getUser, no outage header) must keep existing 401/404/signed-out behavior
  setAuthState(
    { cookie: "oucop_access=expired-tok" },
    { data: { user: null }, error: { name: "AuthApiError", status: 401 } },
  );

  assert.equal(await getApiAccount(), null, "confirmed sign-out: getApiAccount returns null");

  await assert.rejects(
    () => requireApiUser(makeRequest(`/api/finals/${COURSE}`)),
    (err: unknown) => isFinalsError(err) && err.status === 401,
    "confirmed sign-out: requireApiUser must throw HTTP 401",
  );

  await assert.rejects(
    () =>
      requireChat(
        makeRequest("/api/chat/threads", {
          headers: { "X-Chat-Auth": "signed-in" },
        }),
      ),
    (err: unknown) => isFinalsError(err) && err.status === 401,
    "confirmed sign-out: requireChat with signed-in header must throw HTTP 401",
  );

  await assert.rejects(
    () => requireChat(makeRequest("/api/chat/threads")),
    (err: unknown) => isFinalsError(err) && err.status === 404,
    "confirmed sign-out: requireChat without signed-in header must throw HTTP 404",
  );

  const studySignedOut = await studyRoute.GET(
    makeRequest(`/api/finals/${COURSE}/study`),
    courseParams,
  );
  assert.equal(studySignedOut.status, 200);
  assert.deepEqual(await studySignedOut.json(), { account: null, items: [] });

  const sessionSignedOut = await sessionRoute.GET();
  assert.equal(sessionSignedOut.status, 200);
  assert.deepEqual(await sessionSignedOut.json(), { signedIn: false });

  const tutorSignedOutExpected = await tutorChatRoute.GET(
    makeRequest(`/api/finals/${COURSE}/tutor-chat/threads`, {
      headers: { "X-Chat-Auth": "signed-in" },
    }),
    tutorParams,
  );
  assert.equal(
    tutorSignedOutExpected.status,
    401,
    "confirmed sign-out: tutor-chat with X-Chat-Auth: signed-in must return 401",
  );

  // C. Anonymous guest (no auth cookies, no outage header) continues serving guest mode normally
  setAuthState(
    {},
    // Even if auth backend is down, no auth cookie means getUser() is not called and authUnavailable stays false
    {
      data: { user: null },
      error: { name: "AuthRetryableFetchError", status: 503 },
    },
  );

  assert.equal(await getApiAccount(), null, "anonymous guest: getApiAccount returns null");

  const studyGuest = await studyRoute.GET(
    makeRequest(`/api/finals/${COURSE}/study`),
    courseParams,
  );
  assert.equal(studyGuest.status, 200);
  assert.deepEqual(await studyGuest.json(), { account: null, items: [] });

  const sessionGuest = await sessionRoute.GET();
  assert.equal(sessionGuest.status, 200);
  assert.deepEqual(await sessionGuest.json(), { signedIn: false });

  harness.chatActionCalls.length = 0;
  const tutorGuest = await tutorChatRoute.GET(
    makeRequest(`/api/finals/${COURSE}/tutor-chat/threads`),
    tutorParams,
  );
  assert.equal(tutorGuest.status, 200, "anonymous guest: GET /tutor-chat must succeed");
  assert.equal(harness.chatActionCalls.length, 1);
  assert.equal(harness.chatActionCalls[0].scope?.guest, true);

  const guestAiGuest = await guestAiRoute.GET(
    makeRequest(`/api/finals/${COURSE}/guest-ai`),
    courseParams,
  );
  assert.equal(guestAiGuest.status, 200, "anonymous guest: GET /guest-ai must succeed");

  // D. Signed-in student still gets 403 on guest-ai (guard intact)
  setAuthState(
    { cookie: "oucop_access=valid-student-tok" },
    {
      data: {
        user: {
          id: "student-1",
          email: "student@ou.edu",
          email_confirmed_at: "2026-01-01T00:00:00Z",
          app_metadata: { oucop_admin: false },
        },
      },
      error: null,
    },
  );

  const guestAiSignedIn = await guestAiRoute.GET(
    makeRequest(`/api/finals/${COURSE}/guest-ai`),
    courseParams,
  );
  assert.equal(guestAiSignedIn.status, 403, "signed-in student: GET /guest-ai must return 403");

  // E. Client retry & chat error contracts for HTTP 503 vs HTTP 401
  const outageResponse = errorResponse(authOutageError());
  assertAuthOutageResponse(outageResponse, "errorResponse(authOutageError())");

  const baseAttempt: Attempt = {
    id: "att-outage",
    version: "V1",
    kind: "premade",
    title: "Practice Exam V1",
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
    questions: [{ id: "q1", number: 1, stem: "Stem 1", options: ["A", "B"] }],
    answers: {},
    flags: [],
    cursor: 0,
    feedback: {},
    objectives: [],
  };

  let snapshot: ExamQueueSnapshot | undefined;
  const queue = new ExamSaveQueue({
    attemptId: baseAttempt.id,
    mutate: async () => {
      return await readData<Attempt>(errorResponse(authOutageError()));
    },
    onAttempt: () => {},
    onStateChange: (next) => {
      snapshot = next;
    },
    formatError: (cause) => (cause instanceof Error ? cause.message : String(cause)),
  });
  queue.syncAttempt(baseAttempt, { reset: true });
  queue.enqueue({ qid: "q1", answer: "A" });
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.ok(snapshot, "ExamSaveQueue must emit snapshot after HTTP 503");
  assert.equal(
    snapshot.pauseReason,
    "transient",
    "ExamSaveQueue must pause with pauseReason='transient' on HTTP 503",
  );
  assert.equal(
    shouldAutoRetryTransientSave(snapshot, true),
    true,
    "shouldAutoRetryTransientSave must return true after HTTP 503",
  );

  const chatErrFromResponse = await chatErrorFromResponse(
    errorResponse(authOutageError()),
  );
  assert.equal(chatErrFromResponse.status, 503);
  assert.equal(chatErrFromResponse.authExpired, false);
  assert.equal(isAuthExpiredError(chatErrFromResponse), false);

  await assert.rejects(
    () => parseChatResponse(errorResponse(authOutageError())),
    (err: unknown) =>
      err instanceof Error &&
      !isAuthExpiredError(err) &&
      (err as { status?: number }).status === 503,
    "parseChatResponse must raise non-authExpired HTTP 503 error",
  );
}

await runApiAuthOutageSuite();

console.log("Auth outage helper and API route verification passed.");
