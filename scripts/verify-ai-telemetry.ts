import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { runWithSubrequestBudget } from "../lib/subrequest-budget";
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
              OU_LITELLM_API_KEY: "fixture-secret-bearer-token",
              FINALS_EMBEDDING_ENDPOINT: "https://embed.test/v1/embeddings",
              FINALS_LIVE_AI: "true",
              FINALS_AI_ALTERNATE_ENABLED: "true",
              GUIDED_LEARNING_TEXT_MODEL: "DeepSeek V4 Flash 1017",
              GUIDED_LEARNING_TEXT_PROFILE: "study-json",
              GUIDED_LEARNING_TEXT_ALTERNATE: "Qwen3.8 Flash Next",
              GUIDED_LEARNING_TEXT_ALTERNATE_PROFILE: "json",
              FINALS_RATE_LIMIT_KEY: "fixture-rate-limit-key",
              FINALS_GUEST_SIGNING_KEY: "fixture-guest-signing-key",
            };`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { meter } = await import("../lib/chat/meter");
const {
  ProviderError,
  embedContent,
  streamCompletion,
} = await import("../lib/chat/provider");
const { completeWithOu, OuError } = await import("../lib/finals/ou-provider");
const { generateTutorReply } = await import("../lib/finals/tutor-ai");
const {
  admitGuestChatWrite,
  admitGuestStepClaim,
  admitProviderCall,
  admitRateScopes,
  admitTutorAccountWrite,
  releaseProviderCall,
} = await import("../lib/finals/ai-admission");
const { FinalsError } = await import("../lib/finals/db");

type LogRecord = { level: "info" | "warn" | "error"; event: unknown; payload: unknown; raw: unknown[] };

function captureConsole() {
  const logs: LogRecord[] = [];
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const origError = console.error;
  const record = (fallbackLevel: "info" | "warn" | "error", args: unknown[]) => {
    if (args.length === 1 && typeof args[0] === "string" && args[0].startsWith("{")) {
      try {
        const parsed = JSON.parse(args[0]) as Record<string, unknown>;
        if (typeof parsed.event === "string") {
          const { ts: _ts, level: parsedLevel, event: parsedEvent, ...payload } = parsed;
          void _ts;
          const level =
            parsedLevel === "error" || parsedLevel === "warn" || parsedLevel === "info"
              ? parsedLevel
              : fallbackLevel;
          logs.push({ level, event: parsedEvent, payload, raw: args });
          return;
        }
      } catch {
        // Fall through to raw args.
      }
    }
    logs.push({ level: fallbackLevel, event: args[0], payload: args[1], raw: args });
  };
  console.log = (...args: unknown[]) => record("info", args);
  console.info = (...args: unknown[]) => record("info", args);
  console.warn = (...args: unknown[]) => record("warn", args);
  console.error = (...args: unknown[]) => record("error", args);
  return {
    logs,
    restore() {
      console.log = origLog;
      console.info = origInfo;
      console.warn = origWarn;
      console.error = origError;
    },
  };
}

function sseResponse(lines: string[], status = 200, extraHeaders: Record<string, string> = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(lines.join("\n") + "\n"));
      controller.close();
    },
  });
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/event-stream", ...extraHeaders },
  });
}

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function assertNoSecretsOrRawData(logs: LogRecord[], forbidden: string[]) {
  const serialized = JSON.stringify(logs);
  for (const needle of forbidden) {
    assert.equal(
      serialized.includes(needle),
      false,
      `telemetry logs must never contain sensitive string: ${needle}`,
    );
  }
}

async function testChatMeteringAndProviderRetries() {
  const realFetch = globalThis.fetch;
  const capture = captureConsole();
  const seenRequestIds: string[] = [];

  try {
    // 1. Successful streaming chat completion after one retryable 429 and one retryable connect error.
    let chatCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      assert.equal(url, "https://litellm.test/v1/chat/completions");
      const headers = new Headers(init?.headers);
      const reqId = headers.get("x-request-id");
      assert.ok(reqId && reqId.length === 32, "chat request must include 32-char X-Request-Id");
      seenRequestIds.push(reqId);
      chatCalls++;
      if (chatCalls === 1) {
        return jsonResponse({ error: { message: "rate limited" } }, 429, { "Retry-After": "0" });
      }
      if (chatCalls === 2) {
        const err = Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        });
        throw err;
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Beta-blockers reduce heart rate."}}]}',
        "",
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":142,"completion_tokens":38}}',
        "",
        "data: [DONE]",
        "",
      ]);
    }) as typeof fetch;

    let loggedChatProvider: Record<string, unknown> | undefined;
    const result = await runWithSubrequestBudget(() =>
      meter.run(
        async (kind, call, initial) => {
          const start = Date.now();
          let success = false;
          const meta: Record<string, unknown> = { ...initial };
          try {
            const out = await call((update) => {
              for (const [k, v] of Object.entries(update)) {
                if (v !== undefined) meta[k] = v;
              }
            });
            success = true;
            return out;
          } finally {
            loggedChatProvider = {
              pool: "tutor",
              kind,
              success,
              ms: Date.now() - start,
              model: meta.model,
              inputTokens: meta.inputTokens,
              outputTokens: meta.outputTokens,
              retries: meta.retries ?? 0,
              status: meta.status,
              code: meta.code,
              requestId: meta.requestId,
            };
            console.info("chat_provider", loggedChatProvider);
          }
        },
        () =>
          streamCompletion({
            key: "fixture-secret-bearer-token",
            alias: "DeepSeek V4 Flash 1017",
            messages: [{ role: "user", content: "SECRET_STUDENT_PROMPT_123" }],
            effort: "high",
            signal: AbortSignal.timeout(5_000),
          }),
      ),
    );

    assert.equal(chatCalls, 3);
    assert.equal(result.attempts, 3);
    assert.equal(result.retries, 2);
    assert.equal(new Set(seenRequestIds).size, 1, "all retry attempts must share one requestId");
    assert.equal(result.requestId, seenRequestIds[0]);

    const retryLogs = capture.logs.filter((l) => l.level === "warn" && l.event === "chat_provider_retry");
    assert.equal(retryLogs.length, 2, "must emit one chat_provider_retry warning per retry");
    assert.deepEqual(retryLogs[0].payload, {
      attempt: 1,
      delayMs: 0,
      status: 429,
      errorKind: "http_status",
      model: "DeepSeek V4 Flash 1017",
      requestId: result.requestId,
    });
    const secondRetry = retryLogs[1].payload as Record<string, unknown>;
    assert.equal(secondRetry.attempt, 2);
    assert.equal(typeof secondRetry.delayMs, "number");
    assert.equal(secondRetry.errorKind, "ECONNREFUSED");
    assert.equal(secondRetry.model, "DeepSeek V4 Flash 1017");
    assert.equal(secondRetry.requestId, result.requestId);

    assert.ok(loggedChatProvider);
    assert.equal(loggedChatProvider.pool, "tutor");
    assert.equal(loggedChatProvider.kind, "chat");
    assert.equal(loggedChatProvider.success, true);
    assert.equal(typeof loggedChatProvider.ms, "number");
    assert.equal(loggedChatProvider.model, "DeepSeek V4 Flash 1017");
    assert.equal(loggedChatProvider.inputTokens, 142);
    assert.equal(loggedChatProvider.outputTokens, 38);
    assert.equal(loggedChatProvider.retries, 2);
    assert.equal(loggedChatProvider.requestId, result.requestId);

    // 2. Failed chat completion (502) and failed embedding call (502) attach status, code, model, retries, requestId.
    globalThis.fetch = (async () =>
      jsonResponse({ error: { message: "bad gateway" } }, 502)) as typeof fetch;

    let failedChatMeta: Record<string, unknown> | undefined;
    await assert.rejects(
      () =>
        runWithSubrequestBudget(() =>
          meter.run(
            async (kind, call, initial) => {
              const meta: Record<string, unknown> = { ...initial };
              try {
                return await call((update) => {
                  for (const [k, v] of Object.entries(update)) {
                    if (v !== undefined) meta[k] = v;
                  }
                });
              } catch (error) {
                if (error instanceof ProviderError) {
                  meta.status ??= error.status;
                  meta.code ??= error.code;
                  meta.retries ??= error.retries;
                  meta.requestId ??= error.requestId;
                }
                throw error;
              } finally {
                failedChatMeta = { pool: "private-chat", kind, success: false, ...meta };
              }
            },
            () =>
              streamCompletion({
                key: "fixture-secret-bearer-token",
                alias: "GLM 5.3",
                messages: [{ role: "user", content: "SECRET_STUDENT_PROMPT_123" }],
                effort: "off",
                signal: AbortSignal.timeout(5_000),
              }),
          ),
        ),
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === "chat_http" &&
        err.status === 502 &&
        err.retries === 0 &&
        typeof err.requestId === "string" &&
        err.requestId.length === 32,
    );
    assert.ok(failedChatMeta);
    assert.equal(failedChatMeta.status, 502);
    assert.equal(failedChatMeta.code, "chat_http");
    assert.equal(failedChatMeta.model, "GLM 5.3");
    assert.equal(failedChatMeta.retries, 0);
    assert.equal(typeof failedChatMeta.requestId, "string");

    let failedEmbedMeta: Record<string, unknown> | undefined;
    await assert.rejects(
      () =>
        runWithSubrequestBudget(() =>
          meter.run(
            async (kind, call, initial) => {
              const meta: Record<string, unknown> = { ...initial };
              try {
                return await call((update) => {
                  for (const [k, v] of Object.entries(update)) {
                    if (v !== undefined) meta[k] = v;
                  }
                });
              } catch (error) {
                if (error instanceof ProviderError) {
                  meta.status ??= error.status;
                  meta.code ??= error.code;
                  meta.retries ??= error.retries;
                  meta.requestId ??= error.requestId;
                }
                throw error;
              } finally {
                failedEmbedMeta = { pool: "tutor", kind, success: false, ...meta };
              }
            },
            () =>
              embedContent(
                "fixture-secret-bearer-token",
                "qwen-embed-v1",
                ["SECRET_STUDENT_PROMPT_123"],
                AbortSignal.timeout(5_000),
              ),
          ),
        ),
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === "embeddings_http" &&
        err.status === 502 &&
        err.retries === 0 &&
        typeof err.requestId === "string" &&
        err.requestId.length === 32,
    );
    assert.ok(failedEmbedMeta);
    assert.equal(failedEmbedMeta.kind, "embedding");
    assert.equal(failedEmbedMeta.status, 502);
    assert.equal(failedEmbedMeta.code, "embeddings_http");
    assert.equal(failedEmbedMeta.model, "qwen-embed-v1");
    assert.equal(failedEmbedMeta.retries, 0);
    assert.equal(typeof failedEmbedMeta.requestId, "string");

    assertNoSecretsOrRawData(capture.logs, [
      "SECRET_STUDENT_PROMPT_123",
      "Beta-blockers reduce heart rate.",
      "fixture-secret-bearer-token",
    ]);
  } finally {
    globalThis.fetch = realFetch;
    capture.restore();
  }
}

async function testOuProviderRetryTelemetry() {
  const capture = captureConsole();
  try {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return jsonResponse(
          { error: { message: "rate limited" } },
          429,
          { "Retry-After": "0", "x-request-id": "ou-req-429" },
        );
      }
      if (calls === 2) {
        throw Object.assign(new TypeError("fetch failed"), {
          cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
        });
      }
      return jsonResponse(
        { id: "chatcmpl_1", choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
        200,
        { "x-request-id": "ou-req-ok" },
      );
    };

    const result = await completeWithOu(
      { model: "DeepSeek V4 Flash 1017", system: "sys", content: "SECRET_OU_PROMPT", maxTokens: 64 },
      "fixture-secret-bearer-token",
      5_000,
      { fetcher },
    );

    assert.equal(calls, 3);
    assert.equal(result.attempts, 3);
    assert.equal(result.requestId, "ou-req-ok");
    assert.ok(result.correlationId.length === 32);

    const retryLogs = capture.logs.filter((l) => l.level === "warn" && l.event === "ou_provider_retry");
    assert.equal(retryLogs.length, 2, "must emit ou_provider_retry on every retry attempt");
    assert.deepEqual(retryLogs[0].payload, {
      attempt: 1,
      delayMs: 0,
      status: 429,
      errorKind: "http_status",
      model: "DeepSeek V4 Flash 1017",
      requestId: "ou-req-429",
      correlationId: result.correlationId,
    });
    const secondRetry = retryLogs[1].payload as Record<string, unknown>;
    assert.equal(secondRetry.attempt, 2);
    assert.equal(typeof secondRetry.delayMs, "number");
    assert.equal(secondRetry.errorKind, "ECONNREFUSED");
    assert.equal(secondRetry.model, "DeepSeek V4 Flash 1017");
    assert.equal(secondRetry.correlationId, result.correlationId);

    // Non-retryable 502 error propagates attempts and correlationId on OuError.
    await assert.rejects(
      () =>
        completeWithOu(
          { model: "DeepSeek V4 Flash 1017", system: "sys", content: "SECRET_OU_PROMPT", maxTokens: 64 },
          "fixture-secret-bearer-token",
          5_000,
          {
            fetcher: async () =>
              jsonResponse({ error: { message: "bad gateway" } }, 502, { "x-request-id": "ou-req-502" }),
          },
        ),
      (err: unknown) =>
        err instanceof OuError &&
        err.kind === "unavailable" &&
        err.status === 502 &&
        err.attempts === 1 &&
        err.requestId === "ou-req-502" &&
        typeof err.correlationId === "string" &&
        err.correlationId.length === 32,
    );

    assertNoSecretsOrRawData(capture.logs, ["SECRET_OU_PROMPT", "fixture-secret-bearer-token"]);
  } finally {
    capture.restore();
  }
}

async function testGuidedTutorFallbackAndNoReplyTelemetry() {
  const realFetch = globalThis.fetch;
  const capture = captureConsole();

  const evidence = [
    {
      id: "S1",
      text: "Propranolol is a nonselective beta-adrenergic antagonist that blocks both beta-1 and beta-2 receptors.",
      source: { documentId: "doc-1", page: 12, label: "Lecture 4, p. 12", href: "/course/pda#p12" },
    },
  ];

  try {
    // 1. Primary model fails with 502, alternate model succeeds -> fallbackUsed: true.
    let providerCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_ai_call")) {
        return jsonResponse({ admitted: true });
      }
      if (url.includes("/rest/v1/rpc/release_ai_call")) {
        return jsonResponse(null);
      }
      if (url.includes("/chat/completions")) {
        providerCalls++;
        if (providerCalls === 1) {
          return jsonResponse(
            { error: { code: "upstream_502", message: "bad gateway" } },
            502,
            { "x-request-id": "tutor-req-primary-fail" },
          );
        }
        return jsonResponse(
          {
            id: "chatcmpl_alt",
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    status: "grounded",
                    title: "Propranolol mechanism",
                    blocks: [
                      {
                        text: "Propranolol blocks both beta-1 and beta-2 receptors.",
                        citations: [
                          {
                            id: "S1",
                            quote: "Propranolol is a nonselective beta-adrenergic antagonist that blocks both beta-1 and beta-2 receptors.",
                          },
                        ],
                      },
                    ],
                  }),
                },
                finish_reason: "stop",
              },
            ],
          },
          200,
          { "x-request-id": "tutor-req-alt-ok" },
        );
      }
      throw new Error("unexpected fetch: " + url);
    }) as typeof fetch;

    const reply = await runWithWaitUntil(
      (promise) => {
        void promise;
      },
      () =>
        runWithSubrequestBudget(() =>
          generateTutorReply({
            user: "student-1",
            pool: "learner",
            clientIp: "203.0.113.42",
            mode: "ask",
            question: "SECRET_TUTOR_QUESTION_XYZ",
            evidence,
            history: [],
            context: "",
          }),
        ),
    );
    assert.equal(reply.status, "grounded");

    const upstreamLog = capture.logs.find((l) => l.level === "warn" && l.event === "finals_tutor_upstream");
    assert.ok(upstreamLog, "must log finals_tutor_upstream when primary fails");
    const upstream = upstreamLog.payload as Record<string, unknown>;
    assert.equal(upstream.failure, "unavailable");
    assert.equal(upstream.status, 502);
    assert.equal(upstream.model, "DeepSeek V4 Flash 1017");
    assert.equal(upstream.profile, "primary");
    assert.equal(upstream.fallbackUsed, false);
    assert.equal(upstream.pool, "learner");
    assert.equal(upstream.attempt, 1);
    assert.equal(upstream.providerAttempts, 1);
    assert.equal(upstream.requestId, "tutor-req-primary-fail");
    assert.equal(typeof upstream.correlationId, "string");

    const readyLog = capture.logs.find((l) => l.level === "info" && l.event === "finals_tutor_ready");
    assert.ok(readyLog, "must log finals_tutor_ready on alternate success");
    const ready = readyLog.payload as Record<string, unknown>;
    assert.equal(ready.model, "Qwen3.8 Flash Next");
    assert.equal(ready.profile, "alternate");
    assert.equal(ready.fallbackUsed, true);
    assert.equal(ready.pool, "learner");
    assert.equal(ready.attempts, 2);
    assert.equal(ready.providerAttempts, 1);
    assert.equal(ready.requestId, "tutor-req-alt-ok");
    assert.equal(typeof ready.correlationId, "string");

    // 2. All models fail -> finals_tutor_no_reply logs full context.
    capture.logs.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_ai_call")) return jsonResponse({ admitted: true });
      if (url.includes("/rest/v1/rpc/release_ai_call")) return jsonResponse(null);
      if (url.includes("/chat/completions")) {
        return jsonResponse(
          { error: { code: "upstream_502", message: "bad gateway" } },
          502,
          { "x-request-id": "tutor-req-fail-all" },
        );
      }
      throw new Error("unexpected fetch: " + url);
    }) as typeof fetch;

    await assert.rejects(
      () =>
        runWithWaitUntil(
          (promise) => {
            void promise;
          },
          () =>
            runWithSubrequestBudget(() =>
              generateTutorReply({
                user: "student-1",
                pool: "anonymous",
                clientIp: "203.0.113.42",
                mode: "ask",
                question: "SECRET_TUTOR_QUESTION_XYZ",
                evidence,
                history: [],
                context: "",
              }),
            ),
        ),
      (err: unknown) => err instanceof OuError && err.kind === "unavailable",
    );

    const noReplyLog = capture.logs.find((l) => l.level === "info" && l.event === "finals_tutor_no_reply");
    assert.ok(noReplyLog, "must log finals_tutor_no_reply when all models fail");
    const noReply = noReplyLog.payload as Record<string, unknown>;
    assert.equal(noReply.model, "Qwen3.8 Flash Next");
    assert.equal(noReply.profile, "alternate");
    assert.equal(noReply.fallbackUsed, true);
    assert.equal(noReply.pool, "anonymous");
    assert.equal(noReply.attempts, 2);
    assert.equal(noReply.requestId, "tutor-req-fail-all");
    assert.equal(typeof noReply.correlationId, "string");

    assertNoSecretsOrRawData(capture.logs, [
      "SECRET_TUTOR_QUESTION_XYZ",
      "203.0.113.42",
      "fixture-secret-bearer-token",
    ]);
  } finally {
    globalThis.fetch = realFetch;
    capture.restore();
  }
}

async function testAdmissionDenialAndRpcErrorTelemetry() {
  const realFetch = globalThis.fetch;
  const capture = captureConsole();

  try {
    // 1. admitProviderCall denial logs callId, pool, scope, kind, retryAfter.
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_ai_call")) {
        return jsonResponse({ admitted: false, scope: "user", kind: "per_minute" });
      }
      throw new Error("unexpected fetch: " + url);
    }) as typeof fetch;

    await assert.rejects(
      () => admitProviderCall({ user: "student-1", pool: "tutor", clientIp: "198.51.100.7" }),
      (err: unknown) => err instanceof FinalsError && err.status === 429,
    );

    const deniedLog = capture.logs.find((l) => l.level === "warn" && l.event === "finals_ai_admission_denied");
    assert.ok(deniedLog);
    const denied = deniedLog.payload as Record<string, unknown>;
    assert.equal(typeof denied.callId, "string");
    assert.equal(denied.pool, "tutor");
    assert.equal(denied.scope, "user");
    assert.equal(denied.kind, "per_minute");
    assert.equal(typeof denied.retryAfter, "number");
    assert.ok((denied.retryAfter as number) >= 1);

    // 2. admitGuestChatWrite and admitTutorAccountWrite denials log callId, pool, scope, retryAfter.
    capture.logs.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_rate_scopes")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { p_scopes?: { scope_key: string }[] };
        return jsonResponse({ admitted: false, scope: body.p_scopes?.[0]?.scope_key });
      }
      throw new Error("unexpected fetch: " + url);
    }) as typeof fetch;

    await assert.rejects(
      () => admitGuestChatWrite({ user: "guest-1", clientIp: "198.51.100.7" }),
      (err: unknown) => err instanceof FinalsError && err.status === 429,
    );
    await assert.rejects(
      () => admitTutorAccountWrite({ user: "student-1", clientIp: "198.51.100.7" }),
      (err: unknown) => err instanceof FinalsError && err.status === 429,
    );
    await assert.rejects(
      () => admitGuestStepClaim({ clientIp: "198.51.100.7" }),
      (err: unknown) => err instanceof FinalsError && err.status === 429,
    );

    const guestWriteLog = capture.logs.find((l) => l.event === "finals_guest_chat_write_denied");
    const tutorWriteLog = capture.logs.find((l) => l.event === "finals_tutor_chat_write_denied");
    const guestStepLog = capture.logs.find((l) => l.event === "finals_guest_step_claim_denied");
    assert.ok(guestWriteLog && tutorWriteLog && guestStepLog);

    for (const [entry, expectedPool] of [
      [guestWriteLog.payload as Record<string, unknown>, "anonymous"],
      [tutorWriteLog.payload as Record<string, unknown>, "tutor"],
      [guestStepLog.payload as Record<string, unknown>, "anonymous"],
    ] as const) {
      assert.equal(typeof entry.callId, "string");
      assert.equal(entry.pool, expectedPool);
      assert.equal(typeof entry.retryAfter, "number");
      assert.ok((entry.retryAfter as number) >= 1);
    }

    // 3. RPC errors in admit_ai_call, release_ai_call, and admit_rate_scopes log structured objects (no bare strings).
    capture.logs.length = 0;
    let releaseAttempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/rest/v1/rpc/admit_ai_call")) {
        return jsonResponse({ code: "57014", message: "statement timeout" }, 500);
      }
      if (url.includes("/rest/v1/rpc/release_ai_call")) {
        releaseAttempts++;
        if (releaseAttempts < 2) {
          return jsonResponse({ code: "40001", message: "serialization failure" }, 500);
        }
        return jsonResponse(null, 200);
      }
      if (url.includes("/rest/v1/rpc/admit_rate_scopes")) {
        return jsonResponse({ code: "P0001", message: "rpc error" }, 500);
      }
      throw new Error("unexpected fetch: " + url);
    }) as typeof fetch;

    await assert.rejects(() => admitProviderCall({ user: "student-1", pool: "builder" }));
    await releaseProviderCall("call-release-1");
    await assert.rejects(() =>
      admitRateScopes({
        callId: "call-scopes-1",
        scopes: [
          { scope_key: "chat-write:user:" + "a".repeat(64), limit: 10 },
          { scope_key: "chat-write:global", limit: 100 },
        ],
        now: Date.now(),
        windowStart: Date.now(),
        expiresAt: Date.now() + 60_000,
      }),
    );

    const errorLogs = capture.logs.filter((l) => l.level === "error");
    assert.equal(errorLogs.length, 3);
    for (const log of errorLogs) {
      assert.equal(typeof log.payload, "object", `RPC error log ${String(log.event)} must be a structured object`);
      assert.notEqual(log.payload, null);
    }

    const admitErr = errorLogs.find((l) => l.event === "admit_ai_call")?.payload as Record<string, unknown>;
    assert.equal(typeof admitErr.callId, "string");
    assert.equal(admitErr.pool, "builder");
    assert.equal(admitErr.code, "57014");

    const releaseErr = errorLogs.find((l) => l.event === "release_ai_call")?.payload as Record<string, unknown>;
    assert.equal(releaseErr.callId, "call-release-1");
    assert.equal(releaseErr.attempt, 1);
    assert.equal(releaseErr.code, "40001");

    const scopesErr = errorLogs.find((l) => l.event === "admit_rate_scopes")?.payload as Record<string, unknown>;
    assert.equal(scopesErr.callId, "call-scopes-1");
    assert.deepEqual(scopesErr.scopes, ["chat-write:user", "chat-write:global"]);
    assert.equal(scopesErr.code, "P0001");

    assertNoSecretsOrRawData(capture.logs, ["198.51.100.7", "a".repeat(64)]);
  } finally {
    globalThis.fetch = realFetch;
    capture.restore();
  }
}

await testChatMeteringAndProviderRetries();
await testOuProviderRetryTelemetry();
await testGuidedTutorFallbackAndNoReplyTelemetry();
await testAdmissionDenialAndRpcErrorTelemetry();
console.log("AI telemetry structured logging verification passed.");
