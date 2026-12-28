import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { runWithSubrequestBudget, subrequestCount } from "../lib/subrequest-budget";
import { runWithWaitUntil } from "../lib/worker-context";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const env = {
              SUPABASE_URL: "https://supabase.test",
              SUPABASE_PUBLISHABLE_KEY: "pub-key",
              SUPABASE_SECRET_KEY: "secret-key",
              OU_LITELLM_BASE_URL: "https://litellm.test/v1",
              OU_LITELLM_API_KEY: "fixture-api-key",
              FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key",
              FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
              FINALS_LIVE_AI: "true",
              COURSE_PDFS: {
                async put() { throw new Error("simulated R2 failure"); },
                async get() { return null; },
                async delete() {},
              },
            };`,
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
              return new Headers({ cookie: globalThis.__testCookie ?? "" });
            }`,
          ),
        shortCircuit: true,
      };
    }
    if (specifier === "next/navigation") {
      return {
        url: "data:text/javascript,export function redirect(url) { throw new Error('redirect:' + url); }",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { completeWithOu, OuError } = await import("../lib/finals/ou-provider");
const { admitProviderCall } = await import("../lib/finals/ai-admission");
const { isFinalsError } = await import("../lib/finals/db");
const { advanceBuild } = await import("../lib/finals/custom-generator");
const { findCourse } = await import("../lib/finals/catalog");
const { guestSession, signGuestBuild } = await import("../lib/finals/guest-ai");
const guestAiRoute = await import("../app/api/finals/[course]/guest-ai/route");
const workerEnv = ((await import("cloudflare:workers")) as {
  env: { FINALS_LIVE_AI?: string; FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS?: string };
}).env;

const baseRequest = {
  model: "fixture-model",
  system: "Return concise JSON.",
  content: "Explain beta-blockers.",
  maxTokens: 256,
};

function jsonCompletionResponse(content: string, extraHeaders: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_fixture",
      choices: [{ message: { content }, finish_reason: "stop" }],
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    },
  );
}

function trackedCancelBody(text: string, onCancel: () => void) {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
    cancel() {
      onCancel();
    },
  });
}

async function testRetry429HonorsRetryAfterAndCancelsBody() {
  let calls = 0;
  let canceledBodies = 0;
  const timestamps: number[] = [];
  const fetcher: typeof fetch = async () => {
    calls++;
    timestamps.push(Date.now());
    if (calls === 1) {
      return new Response(
        trackedCancelBody(JSON.stringify({ error: { message: "rate limited" } }), () => {
          canceledBodies++;
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "0.06" },
        },
      );
    }
    if (calls === 2) {
      return new Response(
        trackedCancelBody(JSON.stringify({ error: { message: "rate limited again" } }), () => {
          canceledBodies++;
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "0" },
        },
      );
    }
    return jsonCompletionResponse('{"ok":true}', { "x-request-id": "req-recovered" });
  };

  const result = await completeWithOu(baseRequest, "fixture-key", 10_000, { fetcher });
  assert.equal(calls, 3, "should retry 429 then succeed on attempt 3");
  assert.equal(canceledBodies, 2, "failed retryable response bodies must be canceled before retrying");
  assert.ok(timestamps[1] - timestamps[0] >= 45, "should honor Retry-After delay on 429");
  assert.equal(result.text, '{"ok":true}');
  assert.equal(result.requestId, "req-recovered");
  assert.equal(result.finishReason, "stop");
  assert.ok(result.correlationId.length > 0);
}

async function testRetryAfterHonoredUpToDeadlineBudget() {
  let calls = 0;
  const timestamps: number[] = [];
  const fetcher: typeof fetch = async () => {
    calls++;
    timestamps.push(Date.now());
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "Content-Type": "application/json", "Retry-After": "2.2" },
      });
    }
    return jsonCompletionResponse("after-wait");
  };

  const result = await completeWithOu(baseRequest, "fixture-key", 4_000, { fetcher });
  assert.equal(calls, 2, "should retry 429 when Retry-After fits the remaining budget");
  assert.ok(
    timestamps[1] - timestamps[0] >= 2_100,
    `Retry-After 2.2s must be honored in full instead of clamping to 2s, waited ${timestamps[1] - timestamps[0]}ms`,
  );
  assert.equal(result.text, "after-wait");
}

async function testNoRetryOn5xxAfterDispatch() {
  for (const status of [500, 502, 503, 504] as const) {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "upstream failed" } }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => completeWithOu(baseRequest, "fixture-key", 5_000, { fetcher }),
      (error: unknown) => {
        assert.ok(error instanceof OuError);
        assert.equal(error.kind, "unavailable");
        assert.equal(error.status, status);
        assert.ok(error.correlationId);
        return true;
      },
    );
    assert.equal(calls, 1, `HTTP ${status} must not be retried for non-idempotent POST /chat/completions`);
  }
}

async function testRetryOnlyConnectBeforeDispatchNetworkErrors() {
  // Connect refusal (before dispatch) is safe to retry.
  let connectCalls = 0;
  const connectFailure = Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
  });
  const connectFetcher: typeof fetch = async () => {
    connectCalls++;
    if (connectCalls === 1) throw connectFailure;
    return jsonCompletionResponse("recovered-after-connect-error");
  };
  const result = await completeWithOu(baseRequest, "fixture-key", 10_000, { fetcher: connectFetcher });
  assert.equal(connectCalls, 2, "should retry connect-before-dispatch failure");
  assert.equal(result.text, "recovered-after-connect-error");

  // Post-dispatch resets and opaque worker errors must not be retried; final classification stays "connection".
  for (const [label, error] of [
    ["worker internal error", new Error("internal error; reference = fixture")],
    ["generic network reset", new TypeError("network socket reset")],
    ["post-dispatch ECONNRESET", Object.assign(new TypeError("fetch failed"), {
      cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }),
    })],
  ] as const) {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      throw error;
    };
    await assert.rejects(
      () => completeWithOu(baseRequest, "fixture-key", 10_000, { fetcher }),
      (cause: unknown) => {
        assert.ok(cause instanceof OuError);
        assert.equal(cause.kind, "connection");
        assert.ok(cause.correlationId);
        return true;
      },
    );
    assert.equal(calls, 1, `${label} must not be retried after dispatch`);
  }
}

async function testNoRetryOnNonRetryableStatuses() {
  for (const [status, expectedKind] of [
    [400, "bad_request"],
    [401, "credentials"],
    [402, "budget"],
    [403, "forbidden"],
    [404, "bad_request"],
    [413, "too_large"],
    [422, "bad_request"],
  ] as const) {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return new Response(JSON.stringify({ error: { message: "client error" } }), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => completeWithOu(baseRequest, "fixture-key", 5_000, { fetcher }),
      (error: unknown) => {
        assert.ok(error instanceof OuError);
        assert.equal(error.kind, expectedKind);
        assert.equal(error.status, status);
        assert.ok(error.correlationId);
        return true;
      },
    );
    assert.equal(calls, 1, `HTTP ${status} must not be retried`);
  }
}

async function testStopOnCallerAbortAndTimeoutBudget() {
  // 1. Caller aborts during retry backoff -> OuError("cancelled"), no second attempt.
  let abortCalls = 0;
  const controller = new AbortController();
  const abortFetcher: typeof fetch = async () => {
    abortCalls++;
    setTimeout(() => controller.abort(new Error("user stopped")), 25);
    return new Response(JSON.stringify({ error: { message: "busy" } }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "1" },
    });
  };
  await assert.rejects(
    () => completeWithOu(baseRequest, "fixture-key", 10_000, {
      fetcher: abortFetcher,
      signal: controller.signal,
    }),
    (error: unknown) => error instanceof OuError && error.kind === "cancelled" && Boolean(error.correlationId),
  );
  assert.equal(abortCalls, 1, "caller abort during retry wait must stop immediately");

  // 2. Insufficient timeoutMs budget for Retry-After -> stops without sleeping or retrying.
  let budgetCalls = 0;
  const startedAt = Date.now();
  const budgetFetcher: typeof fetch = async () => {
    budgetCalls++;
    return new Response(JSON.stringify({ error: { message: "busy" } }), {
      status: 429,
      headers: { "Content-Type": "application/json", "Retry-After": "10" },
    });
  };
  await assert.rejects(
    () => completeWithOu(baseRequest, "fixture-key", 500, { fetcher: budgetFetcher }),
    (error: unknown) => error instanceof OuError && error.kind === "rate_limit" && error.status === 429 && Boolean(error.correlationId),
  );
  assert.equal(budgetCalls, 1, "must not retry when Retry-After exceeds timeoutMs budget");
  assert.ok(Date.now() - startedAt < 400, "must fail fast instead of waiting past timeout budget");
}

async function testDefaultTrackedFetchAndSingleAdmission() {
  const originalFetch = globalThis.fetch;
  let admitCalls = 0;
  let admitPayload: Record<string, unknown> | undefined;
  let releaseCalls = 0;
  let studyBatchCalls = 0;
  let litellmCalls = 0;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/rest/v1/rpc/admit_ai_call")) {
      admitCalls++;
      admitPayload = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      return Response.json({ admitted: true });
    }
    if (url.includes("/rest/v1/rpc/release_ai_call")) {
      releaseCalls++;
      return Response.json(null);
    }
    if (url.includes("/rest/v1/rpc/study_batch")) {
      studyBatchCalls++;
      return Response.json([]);
    }
    if (url === "https://litellm.test/v1/chat/completions") {
      litellmCalls++;
      if (litellmCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "Content-Type": "application/json", "Retry-After": "0" },
        });
      }
      return jsonCompletionResponse("tracked-ok");
    }
    throw new Error("Unexpected URL: " + url);
  }) as typeof fetch;

  try {
    await runWithSubrequestBudget(async () => {
      const before = subrequestCount();
      assert.equal(before, 0);
      const result = await completeWithOu(baseRequest, "fixture-key", 10_000, {
        admission: { user: "user-1", pool: "learner" },
      });
      assert.equal(result.text, "tracked-ok");
      assert.equal(litellmCalls, 2, "default trackedFetch should retry transient 429");
      assert.equal(admitCalls, 1, "admitProviderCall must be called only once across retries");
      assert.equal(studyBatchCalls, 0, "completeWithOu must not run separate study_batch recordCall queries");
      assert.equal(admitPayload?.p_user_id, "user-1", "admit_ai_call must receive p_user_id");
      assert.equal(admitPayload?.p_pool, "learner", "admit_ai_call must receive p_pool");
      assert.match(String(admitPayload?.p_day ?? ""), /^\d{4}-\d{2}-\d{2}$/, "admit_ai_call must receive America/Chicago YYYY-MM-DD p_day");
      assert.equal(releaseCalls, 1, "releaseProviderCall must run once in finally");
      assert.ok(subrequestCount() >= 2, `default completeWithOu must increment subrequestCount via trackedFetch, got ${subrequestCount()}`);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testIncrementalSseParsingAndJsonFallback() {
  const encoder = new TextEncoder();

  // 1. Chunk-by-chunk SSE parsing with split lines, split UTF-8, comments, CRLF, null finish_reason, and [DONE].
  const sseChunks = [
    encoder.encode(": keep-alive\r\n\r\ndata: {\"id\":\"cmpl_sse_1\",\"choices\":[{\"delta\":{\"content\":\"Alpha "),
    // Split multi-byte UTF-8 "β" (0xCE 0xB2) across two chunks
    new Uint8Array([...encoder.encode("part "), 0xce]),
    new Uint8Array([0xb2, ...encoder.encode("\"},\"finish_reason\":null}]}\r\n\r\n")]),
    encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\" done\"},\"finish_reason\":null}]}\n\n"),
    encoder.encode("data: [DONE]\n\n"),
  ];
  let chunksPulled = 0;
  const sseFetcher: typeof fetch = async () => {
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (idx < sseChunks.length) {
          chunksPulled++;
          controller.enqueue(sseChunks[idx++]);
        } else {
          controller.close();
        }
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream; charset=utf-8" },
    });
  };
  const sseResult = await completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, { fetcher: sseFetcher });
  assert.equal(sseResult.text, "Alpha part β done");
  assert.equal(sseResult.requestId, "cmpl_sse_1");
  assert.equal(sseResult.finishReason, "done");
  assert.equal(chunksPulled, sseChunks.length);

  // 2. finish_reason alone is terminal: stop and cancel without waiting for [DONE] or EOF.
  let finishCanceled = false;
  const finishFetcher: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'data: {"choices":[{"delta":{"content":"terminal content"},"finish_reason":"stop"}]}\n\n',
        ));
      },
      cancel() {
        finishCanceled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  const finishStartedAt = Date.now();
  const finishResult = await completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, {
    fetcher: finishFetcher,
  });
  assert.equal(finishResult.text, "terminal content");
  assert.equal(finishResult.finishReason, "stop");
  assert.ok(Date.now() - finishStartedAt < 1_000, "must stop on finish_reason without waiting for socket timeout");
  assert.equal(finishCanceled, true, "must cancel underlying stream after terminal finish_reason");

  // 3. Oversized (> 1 MB) SSE stream cancels early and rejects with OuError("invalid_output", ..., "response_truncated").
  let oversizedCanceled = false;
  let emittedBytes = 0;
  const oversizedFetcher: typeof fetch = async () => {
    const chunk = encoder.encode(
      `data: ${JSON.stringify({ choices: [{ delta: { content: "x".repeat(60_000) }, finish_reason: null }] })}\n\n`,
    );
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        emittedBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        oversizedCanceled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  await assert.rejects(
    () => completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, { fetcher: oversizedFetcher }),
    (error: unknown) =>
      error instanceof OuError &&
      error.kind === "invalid_output" &&
      error.serviceCode === "response_truncated" &&
      Boolean(error.correlationId),
  );
  assert.equal(oversizedCanceled, true, "oversized SSE stream must cancel reader once 1 MB cap is exceeded");
  assert.ok(emittedBytes < 1_200_000, `must stop reading near 1 MB cap, emitted=${emittedBytes}`);

  // 4. Truncated / incomplete SSE stream (EOF without finish_reason or [DONE]) rejects with OuError("invalid_output", ..., "stream_incomplete").
  const incompleteFetcher: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  await assert.rejects(
    () => completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, { fetcher: incompleteFetcher }),
    (error: unknown) =>
      error instanceof OuError &&
      error.kind === "invalid_output" &&
      error.serviceCode === "stream_incomplete" &&
      Boolean(error.correlationId),
  );

  // 5. null finish_reason chunks alone at EOF are not terminal.
  const nullFinishFetcher: typeof fetch = async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          'data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n',
        ));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  await assert.rejects(
    () => completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, { fetcher: nullFinishFetcher }),
    (error: unknown) =>
      error instanceof OuError &&
      error.kind === "invalid_output" &&
      error.serviceCode === "stream_incomplete" &&
      Boolean(error.correlationId),
  );

  // 6. JSON fallback when request.stream is true and content-type is application/json.
  const jsonFallbackFetcher: typeof fetch = async () =>
    jsonCompletionResponse('{"fallback":true}', { "x-litellm-call-id": "call-json-fallback" });
  const fallbackResult = await completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, {
    fetcher: jsonFallbackFetcher,
  });
  assert.equal(fallbackResult.text, '{"fallback":true}');
  assert.equal(fallbackResult.requestId, "call-json-fallback");
  assert.equal(fallbackResult.finishReason, "stop");

  // 7. Non-SSE stream fallback keeps a 1 MB read limit (not the 128 KB non-stream cap).
  const largeContent = "x".repeat(200_000);
  const largeFallbackFetcher: typeof fetch = async () => jsonCompletionResponse(largeContent);
  const largeFallback = await completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, {
    fetcher: largeFallbackFetcher,
  });
  assert.equal(largeFallback.text.length, largeContent.length);
  assert.equal(largeFallback.text, largeContent);

  const oversizedFallbackFetcher: typeof fetch = async () => jsonCompletionResponse("x".repeat(1_050_000));
  await assert.rejects(
    () => completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, {
      fetcher: oversizedFallbackFetcher,
    }),
    (error: unknown) =>
      error instanceof OuError &&
      error.kind === "invalid_output" &&
      error.serviceCode === "response_truncated" &&
      Boolean(error.correlationId),
  );

  // 8. Non-SSE content-type carrying SSE data still parses incrementally from text.
  const textSseFetcher: typeof fetch = async () =>
    new Response('data: {"choices":[{"delta":{"content":"fallback-sse"},"finish_reason":"stop"}]}\n\n', {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const textSseResult = await completeWithOu({ ...baseRequest, stream: true }, "fixture-key", 5_000, {
    fetcher: textSseFetcher,
  });
  assert.equal(textSseResult.text, "fallback-sse");
  assert.equal(textSseResult.finishReason, "stop");
}

async function testWaitUntilAndSettleCleanupLeaseGuards() {
  const originalFetch = globalThis.fetch;
  const course = findCourse("pharmacy-practice-iii");
  assert.ok(course, "expected pharmacy-practice-iii course fixture");

  // 1. advanceBuild wraps releaseSaved with settleCleanup on abort/error.
  {
    const waitUntilRegistered: Promise<unknown>[] = [];
    let releaseSavedCalled = false;
    const examId = crypto.randomUUID();
    const initialState = {
      settings: {
        total: 5,
        multipleChoice: 5,
        calculations: 0,
        mode: "study",
        difficulty: "mixed",
        grounded: true,
        objectiveIds: [course.data.objectives[0].id],
      },
      questions: [],
      stalls: 0,
      issue: null,
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/study_batch")) {
        const { statements } = JSON.parse(String(init?.body ?? "{}")) as {
          statements: { query: string; args: unknown[] }[];
        };
        return Response.json(
          statements.map((stmt) => {
            const sql = stmt.query.replace(/\s+/g, " ").trim();
            if (sql.includes("UPDATE finals_custom_exams SET lease=NULL,lease_until=0")) {
              releaseSavedCalled = true;
              return { results: [], meta: { changes: 1 }, success: true };
            }
            if (sql.includes("UPDATE finals_custom_exams SET lease=")) {
              return {
                results: [
                  {
                    id: examId,
                    user_id: "student-1",
                    course: "pharmacy-practice-iii",
                    title: "Test Custom Exam",
                    status: "building",
                    revision: 1,
                    settings: JSON.stringify(initialState.settings),
                    state: JSON.stringify(initialState),
                    lease: stmt.args[0],
                    lease_until: stmt.args[1],
                    created_at: Date.now(),
                    updated_at: Date.now(),
                  },
                ],
                meta: { changes: 1 },
                success: true,
              };
            }
            if (sql.includes("FROM finals_custom_exams")) {
              throw new Error("simulated DB failure during advanceBuild");
            }
            return { results: [], meta: { changes: 0 }, success: true };
          }),
        );
      }
      throw new Error("Unexpected URL in advanceBuild test: " + url);
    }) as typeof fetch;

    try {
      await runWithWaitUntil(
        (p) => waitUntilRegistered.push(p),
        async () => {
          await assert.rejects(() =>
            advanceBuild(
              { user: "student-1", course: "pharmacy-practice-iii", courseTitle: course.title, data: course.data },
              examId,
              new AbortController().signal,
            ),
          );
        },
      );
      assert.equal(releaseSavedCalled, true, "advanceBuild finally must call releaseSaved on error");
      assert.ok(waitUntilRegistered.length >= 1, "advanceBuild finally must register releaseSaved via settleCleanup/waitUntil");
      await Promise.all(waitUntilRegistered);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 2. guest-ai route wraps releaseGuestStep with settleCleanup on error.
  {
    const waitUntilRegistered: Promise<unknown>[] = [];
    let releaseGuestStepCalled = false;
    let insertedRow: {
      operation: string;
      continuation_hash: string;
      lease_token: string | null;
      lease_until: number;
      result_key: string | null;
    } | null = null;
    const buildId = crypto.randomUUID();
    const stepId = crypto.randomUUID();
    const session = await guestSession(new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai"));
    const sessionCookie = session.setCookie?.split(";")[0] ?? "";
    const continuation = await signGuestBuild({
      version: 1,
      id: buildId,
      course: "pharmacy-practice-iii",
      session: session.id,
      expiresAt: session.expiresAt,
      title: "Guest Exam",
      state: {
        settings: {
          total: 5,
          multipleChoice: 5,
          calculations: 0,
          mode: "study",
          difficulty: "mixed",
          grounded: true,
          focus: { kind: "objectives", ids: [course.data.objectives[0].id] },
        },
        questions: [],
        stalls: 0,
        issue: null,
      },
    });

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_rate_scopes")) {
        return Response.json({ admitted: true });
      }
      if (url.includes("/rest/v1/rpc/study_batch")) {
        const { statements } = JSON.parse(String(init?.body ?? "{}")) as {
          statements: { query: string; args: unknown[] }[];
        };
        return Response.json(
          statements.map((stmt) => {
            const sql = stmt.query.replace(/\s+/g, " ").trim();
            if (sql.includes("INSERT INTO finals_guest_steps")) {
              insertedRow = {
                operation: String(stmt.args[3]),
                continuation_hash: String(stmt.args[4]),
                lease_token: null,
                lease_until: 0,
                result_key: null,
              };
              return { results: [], meta: { changes: 1 }, success: true };
            }
            if (sql.includes("SELECT operation,continuation_hash,lease_token,lease_until,result_key FROM finals_guest_steps")) {
              return { results: insertedRow ? [insertedRow] : [], meta: { changes: 0 }, success: true };
            }
            if (
              /^DELETE FROM finals_guest_steps WHERE session_hash(?:\s*=\s*\?|\s+IN\s*\([^)]+\))/.test(sql) &&
              sql.includes("lease_token=") &&
              sql.includes("result_key IS NULL")
            ) {
              releaseGuestStepCalled = true;
              return { results: [], meta: { changes: 1 }, success: true };
            }
            if (sql.includes("UPDATE finals_guest_steps SET lease_token=")) {
              if (insertedRow) {
                insertedRow.lease_token = String(stmt.args[0]);
                insertedRow.lease_until = Number(stmt.args[1]);
              }
              return { results: [], meta: { changes: 1 }, success: true };
            }
            return { results: [], meta: { changes: 0 }, success: true };
          }),
        );
      }
      return Response.json([]);
    }) as typeof fetch;

    try {
      const req = new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://app.test",
          Cookie: sessionCookie,
        },
        body: JSON.stringify({
          action: "advance",
          continuation,
          stepId,
        }),
      });
      const response = await runWithWaitUntil(
        (p) => waitUntilRegistered.push(p),
        () => guestAiRoute.POST(req, { params: Promise.resolve({ course: "pharmacy-practice-iii" }) }),
      );
      assert.equal(response.status, 503, `expected 503 from simulated save failure, got ${response.status}`);
      assert.equal(releaseGuestStepCalled, true, "guest-ai catch must call releaseGuestStep on error");
      assert.ok(waitUntilRegistered.length >= 1, "guest-ai catch must register releaseGuestStep via settleCleanup/waitUntil");
      await Promise.all(waitUntilRegistered);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // 3. guest-ai route short-circuits paused, focusIssue, and ready advance calls without touching finals_guest_steps.
  {
    let stepWrites = 0;
    let admissionWrites = 0;
    const session = await guestSession(new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai"));
    const sessionCookie = session.setCookie?.split(";")[0] ?? "";

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_rate_scopes")) {
        admissionWrites++;
        return Response.json({ admitted: true });
      }
      if (url.includes("/rest/v1/rpc/study_batch")) {
        const { statements } = JSON.parse(String(init?.body ?? "{}")) as {
          statements: { query: string; args: unknown[] }[];
        };
        for (const stmt of statements) {
          if (stmt.query.includes("finals_guest_steps")) stepWrites++;
          if (stmt.query.includes("finals_ai_admissions")) admissionWrites++;
        }
        return Response.json(statements.map(() => ({ results: [], meta: { changes: 0 }, success: true })));
      }
      throw new Error("Unexpected fetch during short-circuit guest-ai advance: " + url);
    }) as typeof fetch;

    const previousLiveAi = workerEnv.FINALS_LIVE_AI;
    workerEnv.FINALS_LIVE_AI = "false";
    try {
      const postAdvance = (continuation: string) =>
        guestAiRoute.POST(
          new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://app.test",
              Cookie: sessionCookie,
              "cf-connecting-ip": "203.0.113.42",
            },
            body: JSON.stringify({
              action: "advance",
              continuation,
              stepId: crypto.randomUUID(),
            }),
          }),
          { params: Promise.resolve({ course: "pharmacy-practice-iii" }) },
        );

      // 3a. Paused build short-circuits without writing finals_guest_steps or finals_ai_admissions.
      const pausedContinuation = await signGuestBuild({
        version: 1,
        id: crypto.randomUUID(),
        course: "pharmacy-practice-iii",
        session: session.id,
        expiresAt: session.expiresAt,
        title: "Paused Guest Exam",
        state: {
          settings: {
            total: 5,
            multipleChoice: 5,
            calculations: 0,
            mode: "study",
            difficulty: "mixed",
            grounded: true,
            focus: { kind: "objectives", ids: [course.data.objectives[0].id] },
          },
          questions: [],
          stalls: 0,
          issue: "Rate limited",
          pause: { kind: "provider-throttled", retryAt: Date.now() + 60_000 },
        },
      });
      const pausedResponse = await postAdvance(pausedContinuation);
      assert.equal(pausedResponse.status, 200, `expected 200 for paused advance, got ${pausedResponse.status}`);
      const pausedBody = (await pausedResponse.json()) as {
        continuation?: string;
        build?: { status: string; pause?: { kind: string } };
      };
      assert.equal(pausedBody.build?.status, "paused");
      assert.equal(pausedBody.build?.pause?.kind, "provider-throttled");
      assert.ok(pausedBody.continuation, "paused advance returns re-signed continuation");
      assert.equal(stepWrites, 0, "paused advance must create zero finals_guest_steps rows");
      assert.equal(admissionWrites, 0, "paused advance must create zero finals_ai_admissions rows");

      // 3b. focusIssue build short-circuits as focus-changed without writing finals_guest_steps.
      const focusIssueContinuation = await signGuestBuild({
        version: 1,
        id: crypto.randomUUID(),
        course: "pharmacy-practice-iii",
        session: session.id,
        expiresAt: session.expiresAt,
        title: "Stale Focus Guest Exam",
        state: {
          settings: {
            total: 5,
            multipleChoice: 5,
            calculations: 0,
            mode: "study",
            difficulty: "mixed",
            grounded: true,
            focus: { kind: "objectives", ids: ["nonexistent-objective-id"] },
          },
          questions: [],
          stalls: 0,
          issue: null,
        },
      });
      const focusResponse = await postAdvance(focusIssueContinuation);
      assert.equal(focusResponse.status, 200, `expected 200 for focusIssue advance, got ${focusResponse.status}`);
      const focusBody = (await focusResponse.json()) as {
        continuation?: string;
        build?: { status: string; issue: string | null; pause?: { kind: string } };
      };
      assert.equal(focusBody.build?.status, "paused");
      assert.equal(focusBody.build?.pause?.kind, "focus-changed");
      assert.ok(focusBody.build?.issue, "focusIssue advance sets issue message");
      assert.ok(focusBody.continuation, "focusIssue advance returns re-signed continuation");
      assert.equal(stepWrites, 0, "focusIssue advance must create zero finals_guest_steps rows");
      assert.equal(admissionWrites, 0, "focusIssue advance must create zero finals_ai_admissions rows");

      // 3c. Already-ready build short-circuits with signed artifact without writing finals_guest_steps.
      const readyContinuation = await signGuestBuild({
        version: 1,
        id: crypto.randomUUID(),
        course: "pharmacy-practice-iii",
        session: session.id,
        expiresAt: session.expiresAt,
        title: "Ready Guest Exam",
        state: {
          settings: {
            total: 1,
            multipleChoice: 1,
            calculations: 0,
            mode: "study",
            difficulty: "mixed",
            grounded: true,
            focus: { kind: "objectives", ids: [course.data.objectives[0].id] },
          },
          questions: [
            {
              id: "q-ready-1",
              number: 1,
              stem: "Which option is verified?",
              options: ["A", "B", "C", "D"],
              answer: "A",
              rationale: "Verified rationale.",
              objectiveIds: [course.data.objectives[0].id],
              sources: [{ documentId: course.data.documents[0].id, page: 1, label: "Doc 1" }],
              provenance: "course-evidence",
            },
          ],
          stalls: 0,
          issue: null,
        },
      });
      const readyResponse = await postAdvance(readyContinuation);
      assert.equal(readyResponse.status, 200, `expected 200 for ready advance, got ${readyResponse.status}`);
      const readyBody = (await readyResponse.json()) as {
        artifact?: string;
        build?: { status: string };
      };
      assert.equal(readyBody.build?.status, "ready");
      assert.ok(readyBody.artifact, "ready advance returns signed guestExamArtifact");
      assert.equal(stepWrites, 0, "ready advance must create zero finals_guest_steps rows");
      assert.equal(admissionWrites, 0, "ready advance must create zero finals_ai_admissions rows");
    } finally {
      workerEnv.FINALS_LIVE_AI = previousLiveAi;
      globalThis.fetch = originalFetch;
    }
  }

  // 4. Admission is enforced even when the optional stepId is omitted.
  {
    const session = await guestSession(new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai"));
    const sessionCookie = session.setCookie?.split(";")[0] ?? "";
    const continuation = await signGuestBuild({
      version: 1,
      id: crypto.randomUUID(),
      course: "pharmacy-practice-iii",
      session: session.id,
      expiresAt: session.expiresAt,
      title: "Unstepped Guest Exam",
      state: {
        settings: {
          total: 5,
          multipleChoice: 5,
          calculations: 0,
          mode: "study",
          difficulty: "mixed",
          grounded: true,
          focus: { kind: "objectives", ids: [course.data.objectives[0].id] },
        },
        questions: [],
        stalls: 0,
        issue: null,
      },
    });
    let admissionCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_rate_scopes")) {
        admissionCalls++;
        return Response.json({ admitted: false, scope: "guest-step-min:ip:test" });
      }
      throw new Error("Unexpected fetch after denied guest step admission: " + url);
    }) as typeof fetch;
    try {
      const response = await guestAiRoute.POST(
        new Request("https://app.test/api/finals/pharmacy-practice-iii/guest-ai", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://app.test",
            Cookie: sessionCookie,
            "cf-connecting-ip": "203.0.113.43",
          },
          body: JSON.stringify({ action: "advance", continuation }),
        }),
        { params: Promise.resolve({ course: "pharmacy-practice-iii" }) },
      );
      assert.equal(response.status, 429, "advance without stepId must still enforce guest step admission");
      assert.equal(admissionCalls, 1, "advance without stepId must call admit_rate_scopes once");
      assert.ok(Number(response.headers.get("Retry-After")) >= 1, "denied advance without stepId carries Retry-After");
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
}

async function testAdmissionDenialRetryAfterByKind() {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  const previousConcurrencyRetryAfter = workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS;
  const fixedWindowStart = Math.floor(1_700_000_000_000 / 60_000) * 60_000;
  const fixedNow = fixedWindowStart + 5_000; // 55 seconds remaining in the minute window
  let rpcResponse: { admitted: boolean; scope?: string; kind?: string } = {
    admitted: false,
    scope: "user",
    kind: "concurrency",
  };

  Date.now = () => fixedNow;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/rest/v1/rpc/admit_ai_call")) {
      return Response.json(rpcResponse);
    }
    throw new Error("Unexpected URL in admission denial test: " + url);
  }) as typeof fetch;

  try {
    // 1. Default concurrency denial returns short bounded Retry-After (3s), not 55s minute remainder.
    delete workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS;
    rpcResponse = { admitted: false, scope: "user", kind: "concurrency" };
    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "learner", clientIp: "203.0.113.10" }),
      (error: unknown) => {
        assert.ok(isFinalsError(error), "concurrency denial must throw FinalsError");
        assert.equal(error.status, 429);
        assert.equal(
          error.headers?.["Retry-After"],
          "3",
          "concurrency denial must use short default Retry-After instead of 55s minute remainder",
        );
        return true;
      },
    );

    // 2. Configurable concurrency Retry-After honors valid positive values and clamps oversized values.
    workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS = "4";
    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "learner" }),
      (error: unknown) =>
        isFinalsError(error) && error.status === 429 && error.headers?.["Retry-After"] === "4",
    );

    workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS = "60";
    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "learner" }),
      (error: unknown) =>
        isFinalsError(error) && error.status === 429 && error.headers?.["Retry-After"] === "5",
    );

    for (const invalid of ["0", "-2", "not-a-number"]) {
      workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS = invalid;
      await assert.rejects(
        () => admitProviderCall({ user: "student-1", pool: "learner" }),
        (error: unknown) =>
          isFinalsError(error) && error.status === 429 && error.headers?.["Retry-After"] === "3",
      );
    }

    // 3. Rate-window denial keeps the remaining 60-second window Retry-After (55s).
    delete workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS;
    rpcResponse = { admitted: false, scope: "user", kind: "rate" };
    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "learner", clientIp: "203.0.113.10" }),
      (error: unknown) => {
        assert.ok(isFinalsError(error), "rate denial must throw FinalsError");
        assert.equal(error.status, 429);
        assert.equal(
          error.headers?.["Retry-After"],
          "55",
          "rate denial must return remaining seconds in the current 60s window",
        );
        return true;
      },
    );

    // 4. Missing/unknown denial kind falls back safely to remaining minute window.
    rpcResponse = { admitted: false, scope: "global" };
    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "learner" }),
      (error: unknown) =>
        isFinalsError(error) && error.status === 429 && error.headers?.["Retry-After"] === "55",
    );
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    if (previousConcurrencyRetryAfter === undefined) {
      delete workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS;
    } else {
      workerEnv.FINALS_AI_CONCURRENCY_RETRY_AFTER_SECONDS = previousConcurrencyRetryAfter;
    }
  }
}

await testRetry429HonorsRetryAfterAndCancelsBody();
await testRetryAfterHonoredUpToDeadlineBudget();
await testNoRetryOn5xxAfterDispatch();
await testRetryOnlyConnectBeforeDispatchNetworkErrors();
await testNoRetryOnNonRetryableStatuses();
await testStopOnCallerAbortAndTimeoutBudget();
await testDefaultTrackedFetchAndSingleAdmission();
await testAdmissionDenialRetryAfterByKind();
await testIncrementalSseParsingAndJsonFallback();
await testWaitUntilAndSettleCleanupLeaseGuards();

console.log("Verified finals provider retry policy, Retry-After budgeting, incremental SSE terminal handling, read caps, trackedFetch accounting, and waitUntil/settleCleanup lease guards.");
