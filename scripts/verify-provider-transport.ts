import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { runWithSubrequestBudget } from "../lib/subrequest-budget";

registerHooks({
  resolve(id, context, next) {
    if (id === "cloudflare:workers")
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export const env = {
              OU_LITELLM_BASE_URL: "https://litellm.test/v1",
              OU_LITELLM_API_KEY: "fixture-api-key",
              FINALS_EMBEDDING_ENDPOINT: "https://embed.test/v1/embeddings",
              FINALS_LIVE_AI: "true",
            };`,
          ),
        shortCircuit: true,
      };
    return next(id, context);
  },
});

const {
  MAX_IN_REQUEST_RETRY_AFTER_MS,
  MAX_RETRIES,
  MIN_RETRY_BUDGET_MS,
  RETRY_BASE_MS,
  RETRY_MAX_MS,
  canRetry,
  connectFailureCode,
  isRetryableStatus,
  isRetryableTransportError,
  jitteredBackoffMs,
  parseRetryAfterMs,
  readUtf8Lines,
  readUtf8Text,
  retryDelayMs,
  waitForRetry,
} = await import("../lib/ai-transport");
const { ProviderError, embedContent, ssePackets, streamCompletion } = await import("../lib/chat/provider");
const { EmbeddingError, requestEmbeddings } = await import("../lib/finals/corpus");
const { completeWithOu, OuError } = await import("../lib/finals/ou-provider");

const encoder = new TextEncoder();

function chunkStream(
  chunks: Uint8Array[],
  options: { closeAtEnd?: boolean; onCancel?: () => void } = {},
) {
  const { closeAtEnd = true, onCancel } = options;
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else if (closeAtEnd) {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

async function testOuErrorClassification() {
  const request = { model: "fixture", system: "test", content: "test", maxTokens: 20 };
  for (const [kind, error, signal] of [
    ["connection", new Error("internal error; reference = fixture")],
    ["connection", new TypeError("network failure")],
    ["timeout", new DOMException("timed out", "TimeoutError")],
    ["cancelled", new Error("cancelled"), AbortSignal.abort()],
  ] as const) {
    await assert.rejects(
      completeWithOu(request, "fixture", 1000, {
        signal,
        fetcher: async () => {
          throw error;
        },
      }),
      (e: unknown) => e instanceof OuError && e.kind === kind && Boolean(e.correlationId),
    );
  }
}

function testJitteredBackoffMs() {
  assert.equal(RETRY_BASE_MS, 250);
  assert.equal(RETRY_MAX_MS, 2_000);
  assert.equal(MAX_RETRIES, 3);

  const originalRandom = Math.random;
  try {
    Math.random = () => 0;
    assert.equal(jitteredBackoffMs(0), 125);
    assert.equal(jitteredBackoffMs(1), 250);
    assert.equal(jitteredBackoffMs(2), 500);
    assert.equal(jitteredBackoffMs(3), 1_000);
    assert.equal(jitteredBackoffMs(4), 1_000, "backoff must cap at RETRY_MAX_MS");
    assert.equal(jitteredBackoffMs(1, 100, 150), 75, "custom baseMs/maxMs must be honored");

    Math.random = () => 0.999999;
    assert.equal(jitteredBackoffMs(0), 249);
    assert.equal(jitteredBackoffMs(3), 1_999);
    assert.equal(jitteredBackoffMs(5), 1_999);
  } finally {
    Math.random = originalRandom;
  }

  for (let attempt = 0; attempt <= 5; attempt++) {
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
    const value = jitteredBackoffMs(attempt);
    assert.ok(
      value >= Math.floor(ceiling * 0.5) && value <= ceiling,
      `attempt ${attempt} delay ${value} out of expected range [${Math.floor(ceiling * 0.5)}, ${ceiling}]`,
    );
  }
}

function testRetryDelayMs() {
  const originalRandom = Math.random;
  try {
    Math.random = () => 0;

    // 1. Numeric Retry-After header is honored in full (including 0 and values > RETRY_MAX_MS).
    assert.equal(
      retryDelayMs(0, new Response(null, { status: 429, headers: { "Retry-After": "0" } })),
      0,
    );
    assert.equal(
      retryDelayMs(1, new Response(null, { status: 429, headers: { "Retry-After": "12" } })),
      12_000,
    );

    // 2. HTTP-date Retry-After uses the provided `now` timestamp.
    const now = Date.UTC(2026, 11, 28, 12, 0, 0);
    const futureDate = new Date(now + 4_000).toUTCString();
    assert.equal(
      retryDelayMs(0, new Response(null, { status: 429, headers: { "Retry-After": futureDate } }), now),
      4_000,
    );
    const pastDate = new Date(now - 1_000).toUTCString();
    assert.equal(
      retryDelayMs(0, new Response(null, { status: 429, headers: { "Retry-After": pastDate } }), now),
      0,
    );

    // 3. Missing, negative, or unparseable Retry-After falls back to jitteredBackoffMs(attempt).
    assert.equal(retryDelayMs(0), 125);
    assert.equal(retryDelayMs(2), 500);
    assert.equal(retryDelayMs(1, new Response(null, { status: 429 })), 250);
    assert.equal(
      retryDelayMs(1, new Response(null, { status: 429, headers: { "Retry-After": "-5" } })),
      250,
    );
    assert.equal(
      retryDelayMs(2, new Response(null, { status: 429, headers: { "Retry-After": "not-a-date" } })),
      500,
    );
  } finally {
    Math.random = originalRandom;
  }
}

function testCanRetry() {
  assert.equal(MAX_IN_REQUEST_RETRY_AFTER_MS, 5_000);
  const active = new AbortController().signal;
  const aborted = AbortSignal.abort();
  const now = 10_000;

  // 1. Attempt limit: allowed below MAX_RETRIES, denied at and above MAX_RETRIES.
  assert.equal(
    canRetry({ attempt: MAX_RETRIES - 1, delayMs: 100, signal: active, remainingSubrequests: 1, now }),
    true,
  );
  assert.equal(
    canRetry({ attempt: MAX_RETRIES, delayMs: 100, signal: active, remainingSubrequests: 1, now }),
    false,
  );

  // 2. Aborted signal is always denied.
  assert.equal(
    canRetry({ attempt: 0, delayMs: 0, signal: aborted, remainingSubrequests: 10, now }),
    false,
  );

  // 3. Subrequest budget: zero or negative remaining subrequests are denied; positive/Infinity allowed.
  assert.equal(
    canRetry({ attempt: 0, delayMs: 0, signal: active, remainingSubrequests: 0, now }),
    false,
  );
  assert.equal(
    canRetry({ attempt: 0, delayMs: 0, signal: active, remainingSubrequests: -1, now }),
    false,
  );
  assert.equal(
    canRetry({
      attempt: 0,
      delayMs: 100,
      signal: active,
      remainingSubrequests: Number.POSITIVE_INFINITY,
      now,
    }),
    true,
  );

  // 4. Deadline margin: exact boundary (deadlineMs - now - MIN_RETRY_BUDGET_MS) is allowed; +1ms is denied.
  const deadlineMs = now + 1_000;
  const maxFittingDelay = deadlineMs - now - MIN_RETRY_BUDGET_MS;
  assert.equal(
    canRetry({ attempt: 0, delayMs: maxFittingDelay, signal: active, remainingSubrequests: 1, deadlineMs, now }),
    true,
  );
  assert.equal(
    canRetry({ attempt: 0, delayMs: maxFittingDelay + 1, signal: active, remainingSubrequests: 1, deadlineMs, now }),
    false,
  );
  // When a deadline is supplied, delays above MAX_IN_REQUEST_RETRY_AFTER_MS are still allowed if they fit the deadline.
  assert.equal(
    canRetry({
      attempt: 0,
      delayMs: MAX_IN_REQUEST_RETRY_AFTER_MS + 2_000,
      signal: active,
      remainingSubrequests: 1,
      deadlineMs: now + MAX_IN_REQUEST_RETRY_AFTER_MS + 2_000 + MIN_RETRY_BUDGET_MS,
      now,
    }),
    true,
  );

  // 5. No-deadline ceiling defaults to MAX_IN_REQUEST_RETRY_AFTER_MS and supports custom override.
  assert.equal(
    canRetry({ attempt: 0, delayMs: MAX_IN_REQUEST_RETRY_AFTER_MS, signal: active, remainingSubrequests: 1, now }),
    true,
  );
  assert.equal(
    canRetry({ attempt: 0, delayMs: MAX_IN_REQUEST_RETRY_AFTER_MS + 1, signal: active, remainingSubrequests: 1, now }),
    false,
  );
  assert.equal(
    canRetry({
      attempt: 0,
      delayMs: 1_000,
      signal: active,
      remainingSubrequests: 1,
      maxDelayWithoutDeadlineMs: 1_000,
      now,
    }),
    true,
  );
  assert.equal(
    canRetry({
      attempt: 0,
      delayMs: 1_001,
      signal: active,
      remainingSubrequests: 1,
      maxDelayWithoutDeadlineMs: 1_000,
      now,
    }),
    false,
  );
}

async function testWaitForRetry() {
  // 1. Non-positive delay resolves immediately without waiting.
  const active = new AbortController();
  const zeroStart = Date.now();
  await waitForRetry(0, active.signal);
  await waitForRetry(-10, active.signal);
  assert.ok(Date.now() - zeroStart < 50);

  // 2. Pre-aborted signal rejects immediately with signal.reason.
  const reason = new Error("already aborted");
  const preAborted = new AbortController();
  preAborted.abort(reason);
  await assert.rejects(() => waitForRetry(1_000, preAborted.signal), (err) => err === reason);

  // 3. Normal wait resolves after delay.
  const waitStart = Date.now();
  await waitForRetry(25, active.signal);
  assert.ok(Date.now() - waitStart >= 15);

  // 4. Aborting mid-wait rejects promptly with signal.reason.
  const midAbort = new AbortController();
  const midReason = new Error("cancelled mid-wait");
  const abortStart = Date.now();
  setTimeout(() => midAbort.abort(midReason), 20);
  await assert.rejects(() => waitForRetry(5_000, midAbort.signal), (err) => err === midReason);
  assert.ok(Date.now() - abortStart < 500, "abort mid-wait must not wait full duration");
}

async function testReadUtf8Lines() {
  // 1. Split multi-byte UTF-8 (2-byte β and 4-byte 😀), CRLF + LF, and non-empty EOF without trailing newline.
  const splitBody = chunkStream([
    new Uint8Array([...encoder.encode("alpha "), 0xce]),
    new Uint8Array([0xb2, ...encoder.encode("\r\nbeta "), 0xf0, 0x9f]),
    new Uint8Array([0x98, 0x80, ...encoder.encode("\ngamma\r\nfinal-no-newline")]),
  ]);
  const lines: string[] = [];
  for await (const line of readUtf8Lines(splitBody)) {
    lines.push(line);
  }
  assert.deepEqual(lines, ["alpha β", "beta 😀", "gamma", "final-no-newline"]);
  assert.equal(splitBody.locked, false, "reader lock must be released after completion");

  // 2. Early break cancels the underlying stream immediately and releases the lock.
  let breakCanceled = false;
  const openBody = chunkStream(
    [encoder.encode("first\nsecond\n")],
    { closeAtEnd: false, onCancel: () => { breakCanceled = true; } },
  );
  const collected: string[] = [];
  for await (const line of readUtf8Lines(openBody)) {
    collected.push(line);
    if (line === "first") break;
  }
  assert.deepEqual(collected, ["first"]);
  assert.equal(breakCanceled, true, "breaking out of readUtf8Lines must cancel stream");
  assert.equal(openBody.locked, false, "reader lock must be released after early break");

  // 3. maxBytes enforces raw byte limit before decoding and cancels the stream.
  let maxBytesCanceled = false;
  const largeByteBody = chunkStream(
    [encoder.encode("12345\n"), encoder.encode("678901\n")],
    { closeAtEnd: false, onCancel: () => { maxBytesCanceled = true; } },
  );
  const byteLimitErr = new Error("byte limit exceeded");
  const seenBeforeByteLimit: string[] = [];
  await assert.rejects(
    async () => {
      for await (const line of readUtf8Lines(largeByteBody, {
        maxBytes: 8,
        onMaxBytes: () => byteLimitErr,
      })) {
        seenBeforeByteLimit.push(line);
      }
    },
    (err) => err === byteLimitErr,
  );
  assert.deepEqual(seenBeforeByteLimit, ["12345"]);
  assert.equal(maxBytesCanceled, true, "maxBytes violation must cancel stream");
  assert.equal(largeByteBody.locked, false, "reader lock must be released on maxBytes error");

  // 4. maxBufferChars enforces unterminated line buffer cap and cancels the stream.
  let maxBufferCanceled = false;
  const longLineBody = chunkStream(
    [encoder.encode("ok\n"), encoder.encode("abcdefghijk")],
    { closeAtEnd: false, onCancel: () => { maxBufferCanceled = true; } },
  );
  const bufferLimitErr = new Error("buffer limit exceeded");
  const seenBeforeBufferLimit: string[] = [];
  await assert.rejects(
    async () => {
      for await (const line of readUtf8Lines(longLineBody, {
        maxBufferChars: 10,
        onMaxBufferChars: () => bufferLimitErr,
      })) {
        seenBeforeBufferLimit.push(line);
      }
    },
    (err) => err === bufferLimitErr,
  );
  assert.deepEqual(seenBeforeBufferLimit, ["ok"]);
  assert.equal(maxBufferCanceled, true, "maxBufferChars violation must cancel stream");
  assert.equal(longLineBody.locked, false, "reader lock must be released on maxBufferChars error");

  // 5. Aborting signal mid-read rejects with abort reason, cancels stream, and releases lock.
  let abortCanceled = false;
  const abortReason = new Error("stream aborted");
  const abortController = new AbortController();
  const hangingBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("initial\n"));
    },
    cancel() {
      abortCanceled = true;
    },
  });
  const beforeAbort: string[] = [];
  await assert.rejects(
    async () => {
      for await (const line of readUtf8Lines(hangingBody, { signal: abortController.signal })) {
        beforeAbort.push(line);
        setTimeout(() => abortController.abort(abortReason), 15);
      }
    },
    (err) => err === abortReason,
  );
  assert.deepEqual(beforeAbort, ["initial"]);
  assert.equal(abortCanceled, true, "aborting readUtf8Lines must cancel stream");
  assert.equal(hangingBody.locked, false, "reader lock must be released on abort");
}

async function testSsePackets() {
  // 1. Parses multi-line data events, CRLF, split UTF-8, comments, and trailing EOF data without newline.
  const body = chunkStream([
    new Uint8Array([...encoder.encode(": keep-alive\r\n\r\ndata: line1 "), 0xce]),
    new Uint8Array([0xb2, ...encoder.encode("\r\ndata:line2\r\n\r\nevent: ignored\ndata: trailing-eof")]),
  ]);
  const packets: string[] = [];
  for await (const packet of ssePackets(body)) {
    packets.push(packet);
  }
  assert.deepEqual(packets, ["line1 β\nline2", "trailing-eof"]);
  assert.equal(body.locked, false);

  // 2. Early break on [DONE] cancels underlying stream and releases lock.
  let doneCanceled = false;
  const doneBody = chunkStream(
    [encoder.encode("data: first\n\ndata: [DONE]\n\ndata: never\n\n")],
    { closeAtEnd: false, onCancel: () => { doneCanceled = true; } },
  );
  const donePackets: string[] = [];
  for await (const packet of ssePackets(doneBody)) {
    donePackets.push(packet);
    if (packet === "[DONE]") break;
  }
  assert.deepEqual(donePackets, ["first", "[DONE]"]);
  assert.equal(doneCanceled, true, "breaking out of ssePackets must cancel stream");
  assert.equal(doneBody.locked, false);

  // 3. Oversized unterminated line throws ProviderError("oversized_stream_event") and cancels stream.
  let oversizedLineCanceled = false;
  const oversizedLineBody = chunkStream(
    [encoder.encode("data: " + "x".repeat(1_000_050))],
    { closeAtEnd: false, onCancel: () => { oversizedLineCanceled = true; } },
  );
  await assert.rejects(
    async () => {
      for await (const packet of ssePackets(oversizedLineBody)) {
        assert.fail(`unexpected packet: ${packet.slice(0, 32)}`);
      }
    },
    (err: unknown) => err instanceof ProviderError && err.code === "oversized_stream_event",
  );
  assert.equal(oversizedLineCanceled, true);
  assert.equal(oversizedLineBody.locked, false);

  // 4. Oversized multi-line data event throws ProviderError("oversized_stream_event") and cancels stream.
  let oversizedEventCanceled = false;
  const half = encoder.encode("data: " + "y".repeat(600_000) + "\n");
  const oversizedEventBody = chunkStream(
    [half, half],
    { closeAtEnd: false, onCancel: () => { oversizedEventCanceled = true; } },
  );
  await assert.rejects(
    async () => {
      for await (const packet of ssePackets(oversizedEventBody)) {
        assert.fail(`unexpected packet: ${packet.slice(0, 32)}`);
      }
    },
    (err: unknown) => err instanceof ProviderError && err.code === "oversized_stream_event",
  );
  assert.equal(oversizedEventCanceled, true);
  assert.equal(oversizedEventBody.locked, false);

  // 5. Aborting signal mid-stream cancels stream and rejects with abort reason.
  let sseAbortCanceled = false;
  const sseAbortReason = new Error("sse aborted");
  const sseAbort = new AbortController();
  const hangingSse = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("data: hello\n\n"));
    },
    cancel() {
      sseAbortCanceled = true;
    },
  });
  const seenSse: string[] = [];
  await assert.rejects(
    async () => {
      for await (const packet of ssePackets(hangingSse, sseAbort.signal)) {
        seenSse.push(packet);
        setTimeout(() => sseAbort.abort(sseAbortReason), 15);
      }
    },
    (err) => err === sseAbortReason,
  );
  assert.deepEqual(seenSse, ["hello"]);
  assert.equal(sseAbortCanceled, true);
  assert.equal(hangingSse.locked, false);
}

function testRetryClassifiers() {
  // 1. isRetryableStatus: only 429 is retryable.
  assert.equal(isRetryableStatus(429), true);
  for (const status of [200, 400, 401, 403, 408, 500, 502, 503, 504]) {
    assert.equal(isRetryableStatus(status), false, `status ${status} must not be retryable`);
  }

  // 2. connectFailureCode: all 8 connect-failure codes match via .code and .message.
  const expectedCodes = [
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENETDOWN",
    "EADDRNOTAVAIL",
    "UND_ERR_CONNECT_TIMEOUT",
  ] as const;
  for (const code of expectedCodes) {
    assert.equal(connectFailureCode({ code }), code);
    assert.equal(connectFailureCode(new Error(`connect failed: ${code} upstream`)), code);
  }

  // Non-object inputs return undefined.
  for (const primitive of [null, undefined, "ECONNREFUSED", 429, true]) {
    assert.equal(connectFailureCode(primitive), undefined);
  }

  // 3. Non-retryable .code returns undefined immediately without falling through to .message or .cause.
  const resetWithMisleadingMessageAndCause = Object.assign(
    new Error("socket closed after ECONNREFUSED", {
      cause: { code: "ECONNREFUSED" },
    }),
    { code: "ECONNRESET" },
  );
  assert.equal(connectFailureCode(resetWithMisleadingMessageAndCause), undefined);
  assert.equal(connectFailureCode({ code: "ETIMEDOUT", message: "ENOTFOUND" }), undefined);

  // 4. Nested cause chains up to depth 4 succeed; depth 5 returns undefined.
  const depth4 = {
    cause: {
      cause: {
        cause: {
          cause: { code: "ENOTFOUND" },
        },
      },
    },
  };
  assert.equal(connectFailureCode(depth4), "ENOTFOUND");
  const depth5 = { cause: depth4 };
  assert.equal(connectFailureCode(depth5), undefined);

  // 5. AggregateError: empty errors array does not match; all-match succeeds; partial-match returns undefined.
  assert.equal(connectFailureCode(new AggregateError([], "empty")), undefined);
  assert.equal(
    connectFailureCode(
      new AggregateError([{ code: "ECONNREFUSED" }, { code: "ENETUNREACH" }], "all connect failures"),
    ),
    "ENETUNREACH",
  );
  assert.equal(
    connectFailureCode(
      new AggregateError([{ code: "ECONNREFUSED" }, { code: "ECONNRESET" }], "partial connect failure"),
    ),
    undefined,
  );
  // AggregateError nested at depth 4 pushes children to depth 5 -> undefined.
  const deepAggregate = {
    cause: {
      cause: {
        cause: {
          cause: new AggregateError([{ code: "ECONNREFUSED" }], "too deep"),
        },
      },
    },
  };
  assert.equal(connectFailureCode(deepAggregate), undefined);

  // 6. isRetryableTransportError: retryable codes, non-retryable errors, TimeoutError, and multi-signal aborts.
  const connectErr = Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" });
  const resetErr = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
  const domTimeout = new DOMException("timed out", "TimeoutError");
  const namedTimeout = Object.assign(new Error("ECONNREFUSED timed out"), { name: "TimeoutError" });

  assert.equal(isRetryableTransportError(connectErr), true);
  assert.equal(isRetryableTransportError(resetErr), false);
  assert.equal(isRetryableTransportError(new Error("generic failure")), false);
  assert.equal(isRetryableTransportError(domTimeout), false);
  assert.equal(isRetryableTransportError(namedTimeout), false);

  const activeA = new AbortController();
  const activeB = new AbortController();
  const abortedA = new AbortController();
  abortedA.abort(new Error("caller aborted"));
  const abortedB = new AbortController();
  abortedB.abort(new Error("timeout aborted"));

  assert.equal(isRetryableTransportError(connectErr, undefined, activeA.signal, activeB.signal), true);
  assert.equal(isRetryableTransportError(connectErr, abortedA.signal), false);
  assert.equal(isRetryableTransportError(connectErr, abortedA.signal, activeB.signal), false);
  assert.equal(isRetryableTransportError(connectErr, activeA.signal, abortedB.signal), false);
  assert.equal(isRetryableTransportError(connectErr, undefined, abortedB.signal), false);
}

function testParseRetryAfterMs() {
  assert.equal(MIN_RETRY_BUDGET_MS, 150);

  const now = Date.parse("2026-12-27T12:00:00.000Z");

  // Numeric seconds (integer, decimal, zero, whitespace, un-clamped > RETRY_MAX_MS).
  assert.equal(parseRetryAfterMs("0", now), 0);
  assert.equal(parseRetryAfterMs("30", now), 30_000);
  assert.equal(parseRetryAfterMs(" 1.5 ", now), 1_500);
  assert.equal(parseRetryAfterMs("0.025", now), 25);

  // HTTP-date in the future returns full un-clamped milliseconds.
  const futureDate = new Date(now + 30_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, now), 30_000);

  // HTTP-date in the past clamps to 0.
  const pastDate = new Date(now - 60_000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, now), 0);
  assert.equal(parseRetryAfterMs("Wed, 21 Oct 2015 07:28:00 GMT", now), 0);

  // Missing, negative, or malformed headers return undefined.
  for (const invalid of [null, "", "   ", "-1", "-30", "-000001", "not-a-date", "NaN", "Infinity"]) {
    assert.equal(
      parseRetryAfterMs(invalid, now),
      undefined,
      `expected undefined for Retry-After=${JSON.stringify(invalid)}`,
    );
  }
}

async function testChatProviderRetryBudgetsAndRequestId() {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  console.warn = () => {};

  const sseOk = () =>
    new Response(
      chunkStream([
        encoder.encode(
          'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n' +
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
            "data: [DONE]\n\n",
        ),
      ]),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );

  const embeddingOk = () =>
    new Response(
      JSON.stringify({
        data: [{ index: 0, embedding: Array.from({ length: 64 }, () => 0.1) }],
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );

  try {
    // 1. streamCompletion fails fast with 1 upstream call on HTTP 429 + Retry-After: 30 (signal-only and timeoutMs).
    for (const mode of ["signal-only", "timeoutMs", "http-date"] as const) {
      let calls = 0;
      let bodyCanceled = false;
      const retryHeader =
        mode === "http-date"
          ? new Date(Date.now() + 30_000).toUTCString()
          : "30";

      globalThis.fetch = (async () => {
        calls++;
        return new Response(
          chunkStream([encoder.encode("rate limited")], {
            closeAtEnd: false,
            onCancel: () => {
              bodyCanceled = true;
            },
          }),
          { status: 429, headers: { "Retry-After": retryHeader } },
        );
      }) as typeof fetch;

      const start = Date.now();
      await assert.rejects(
        () =>
          runWithSubrequestBudget(() =>
            streamCompletion({
              key: "fixture-key",
              alias: "DeepSeek V4 Flash 1017",
              messages: [{ role: "user", content: "hi" }],
              effort: "off",
              signal: AbortSignal.timeout(15_000),
              ...(mode === "timeoutMs" ? { timeoutMs: 15_000 } : {}),
            }),
          ),
        (err: unknown) =>
          err instanceof ProviderError &&
          err.code === "chat_http" &&
          err.status === 429 &&
          err.retries === 0 &&
          typeof err.requestId === "string" &&
          err.requestId.length === 32,
      );
      assert.equal(calls, 1, `streamCompletion (${mode}) must fail fast with 1 upstream call`);
      assert.equal(bodyCanceled, true, `streamCompletion (${mode}) must cancel 429 response body`);
      assert.ok(Date.now() - start < 500, `streamCompletion (${mode}) must not wait before failing`);
    }

    // 2. streamCompletion recovers on short numeric Retry-After and past HTTP-date, reusing one X-Request-Id.
    {
      let calls = 0;
      const requestIds: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        const reqId = new Headers(init?.headers).get("x-request-id");
        assert.ok(reqId && reqId.length === 32, "streamCompletion must send 32-char X-Request-Id");
        requestIds.push(reqId);
        if (calls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0.02" },
          });
        }
        if (calls === 2) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "Wed, 21 Oct 2015 07:28:00 GMT" },
          });
        }
        return sseOk();
      }) as typeof fetch;

      const start = Date.now();
      const result = await runWithSubrequestBudget(() =>
        streamCompletion({
          key: "fixture-key",
          alias: "DeepSeek V4 Flash 1017",
          messages: [{ role: "user", content: "hi" }],
          effort: "off",
          signal: AbortSignal.timeout(15_000),
          timeoutMs: 15_000,
        }),
      );
      assert.equal(calls, 3);
      assert.equal(result.attempts, 3);
      assert.equal(result.retries, 2);
      assert.ok(Date.now() - start >= 15, "short Retry-After delay must be awaited");
      assert.equal(new Set(requestIds).size, 1, "streamCompletion retries must reuse one X-Request-Id");
      assert.equal(result.requestId, requestIds[0]);
    }

    // 3. embedContent fails fast with 1 upstream call on HTTP 429 + Retry-After: 30.
    for (const mode of ["signal-only", "timeoutMs"] as const) {
      let calls = 0;
      let bodyCanceled = false;
      globalThis.fetch = (async () => {
        calls++;
        return new Response(
          chunkStream([encoder.encode("rate limited")], {
            closeAtEnd: false,
            onCancel: () => {
              bodyCanceled = true;
            },
          }),
          { status: 429, headers: { "Retry-After": "30" } },
        );
      }) as typeof fetch;

      const start = Date.now();
      await assert.rejects(
        () =>
          runWithSubrequestBudget(() =>
            embedContent(
              "fixture-key",
              "qwen-embed-v1",
              ["hello"],
              AbortSignal.timeout(15_000),
              undefined,
              mode === "timeoutMs" ? { timeoutMs: 15_000 } : undefined,
            ),
          ),
        (err: unknown) =>
          err instanceof ProviderError &&
          err.code === "embeddings_http" &&
          err.status === 429 &&
          err.retries === 0 &&
          typeof err.requestId === "string" &&
          err.requestId.length === 32,
      );
      assert.equal(calls, 1, `embedContent (${mode}) must fail fast with 1 upstream call`);
      assert.equal(bodyCanceled, true, `embedContent (${mode}) must cancel 429 response body`);
      assert.ok(Date.now() - start < 500, `embedContent (${mode}) must not wait before failing`);
    }

    // 4. embedContent recovers on short Retry-After and malformed Retry-After (jittered fallback), reusing one X-Request-Id.
    {
      let calls = 0;
      const requestIds: string[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        const reqId = new Headers(init?.headers).get("x-request-id");
        assert.ok(reqId && reqId.length === 32, "embedContent must send 32-char X-Request-Id");
        requestIds.push(reqId);
        if (calls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "0.02" },
          });
        }
        if (calls === 2) {
          return new Response("rate limited", {
            status: 429,
            headers: { "Retry-After": "malformed-header" },
          });
        }
        return embeddingOk();
      }) as typeof fetch;

      const vectors = await runWithSubrequestBudget(() =>
        embedContent(
          "fixture-key",
          "qwen-embed-v1",
          ["hello"],
          AbortSignal.timeout(15_000),
          undefined,
          { timeoutMs: 15_000 },
        ),
      );
      assert.equal(calls, 3);
      assert.equal(vectors.length, 1);
      assert.equal(vectors[0].length, 64);
      assert.equal(new Set(requestIds).size, 1, "embedContent retries must reuse one X-Request-Id");
    }

    // 5. completeWithOu shares parseRetryAfterMs and fails fast on Retry-After: 30 under 15s timeout.
    {
      let calls = 0;
      const start = Date.now();
      await assert.rejects(
        () =>
          completeWithOu(
            { model: "fixture", system: "test", content: "test", maxTokens: 20 },
            "fixture",
            15_000,
            {
              fetcher: async () => {
                calls++;
                return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
                  status: 429,
                  headers: { "Content-Type": "application/json", "Retry-After": "30" },
                });
              },
            },
          ),
        (err: unknown) =>
          err instanceof OuError &&
          err.kind === "rate_limit" &&
          err.status === 429 &&
          err.retryAfterMs === 30_000 &&
          err.attempts === 1,
      );
      assert.equal(calls, 1);
      assert.ok(Date.now() - start < 500);
    }
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
}

async function testStreamCompletionEof() {
  const realFetch = globalThis.fetch;
  const sseBody = (events: string[]) =>
    new Response(chunkStream([encoder.encode(events.join("\n\n") + "\n\n")]), {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });

  const runWithEvents = async (events: string[]) => {
    globalThis.fetch = async () => sseBody(events);
    let text = "";
    let callbackUsage: { input: number; output: number } | undefined;
    const result = await streamCompletion({
      key: "fixture-key",
      alias: "fixture-model",
      messages: [{ role: "user", content: "hello" }],
      effort: "off",
      signal: new AbortController().signal,
      callbacks: {
        delta(part) {
          text += part;
        },
        usage(value) {
          callbackUsage = value;
        },
      },
    });
    return { result, text, callbackUsage };
  };

  try {
    // 1. Clean EOF with finish_reason: "stop" and no [DONE] succeeds.
    {
      const { result, text } = await runWithEvents([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Hello" } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: " world" }, finish_reason: "stop" }] })}`,
      ]);
      assert.equal(result.finish, "stop");
      assert.equal(text, "Hello world");
    }

    // 2. Trailing usage packet after finish_reason with clean EOF (no [DONE]) still processes usage.
    {
      const { result, text, callbackUsage } = await runWithEvents([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Answer" }, finish_reason: "stop" }] })}`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 42, completion_tokens: 7 } })}`,
      ]);
      assert.equal(result.finish, "stop");
      assert.equal(text, "Answer");
      assert.deepEqual(result.usage, { input: 42, output: 7 });
      assert.deepEqual(callbackUsage, { input: 42, output: 7 });
    }

    // 3. [DONE] without finish_reason returns finish: "done" (not "stop").
    {
      const { result, text } = await runWithEvents([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Partial" } }] })}`,
        "data: [DONE]",
      ]);
      assert.equal(result.finish, "done");
      assert.equal(text, "Partial");
    }

    // 4. Clean EOF with non-stop finish_reason and no [DONE] preserves finish_reason for callers.
    {
      const { result, text } = await runWithEvents([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Truncated" }, finish_reason: "length" }] })}`,
      ]);
      assert.equal(result.finish, "length");
      assert.equal(text, "Truncated");
    }

    // 5. Mid-stream EOF with neither finish_reason nor [DONE] throws stream_incomplete.
    await assert.rejects(
      runWithEvents([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Dropped" } }] })}`,
      ]),
      (err: unknown) => err instanceof ProviderError && err.code === "stream_incomplete",
    );
  } finally {
    globalThis.fetch = realFetch;
  }
}

await testOuErrorClassification();
testRetryClassifiers();
testParseRetryAfterMs();
testJitteredBackoffMs();
testRetryDelayMs();
testCanRetry();
await testWaitForRetry();
await testChatProviderRetryBudgetsAndRequestId();
await testReadUtf8Lines();
await testReadUtf8Text();
await testSsePackets();
await testStreamCompletionEof();
await testEmbedContentParsing();
await testRequestEmbeddingsParsing();
console.log("Provider transport, retry timing, SSE line reader, and embedding parsing verification passed.");

async function testReadUtf8Text() {
  // 1. Split multi-byte UTF-8 (2-byte β and 4-byte 😀) decodes cleanly and releases lock.
  const splitBody = chunkStream([
    new Uint8Array([...encoder.encode("hello "), 0xce]),
    new Uint8Array([0xb2, ...encoder.encode(" "), 0xf0, 0x9f]),
    new Uint8Array([0x98, 0x80, ...encoder.encode(" world")]),
  ]);
  assert.equal(await readUtf8Text(splitBody), "hello β 😀 world");
  assert.equal(splitBody.locked, false, "reader lock must be released after completion");

  // 2. Exact maxBytes boundary succeeds.
  const exactBytes = encoder.encode("1234567890");
  const exactBody = chunkStream([exactBytes.subarray(0, 4), exactBytes.subarray(4)]);
  assert.equal(await readUtf8Text(exactBody, { maxBytes: 10 }), "1234567890");
  assert.equal(exactBody.locked, false);

  // 3. Exceeding maxBytes throws onMaxBytes error, cancels stream, and releases lock.
  let maxBytesCanceled = false;
  const oversizedBody = chunkStream(
    [encoder.encode("12345"), encoder.encode("678901")],
    { closeAtEnd: false, onCancel: () => { maxBytesCanceled = true; } },
  );
  const byteLimitErr = new Error("text byte limit exceeded");
  await assert.rejects(
    () => readUtf8Text(oversizedBody, { maxBytes: 10, onMaxBytes: () => byteLimitErr }),
    (err) => err === byteLimitErr,
  );
  assert.equal(maxBytesCanceled, true, "maxBytes violation must cancel stream");
  assert.equal(oversizedBody.locked, false, "reader lock must be released on maxBytes error");

  // 4. Default maxBytes error throws stream_byte_limit.
  const defaultLimitBody = chunkStream([encoder.encode("abcdef")], { closeAtEnd: false });
  await assert.rejects(
    () => readUtf8Text(defaultLimitBody, { maxBytes: 3 }),
    (err: unknown) => err instanceof Error && err.message === "stream_byte_limit",
  );
  assert.equal(defaultLimitBody.locked, false);

  // 5. Pre-aborted signal rejects immediately, cancels stream, and releases lock.
  let preAbortCanceled = false;
  const preAbortReason = new Error("pre-aborted text read");
  const preAborted = new AbortController();
  preAborted.abort(preAbortReason);
  const preAbortBody = chunkStream(
    [encoder.encode("never read")],
    { closeAtEnd: false, onCancel: () => { preAbortCanceled = true; } },
  );
  await assert.rejects(
    () => readUtf8Text(preAbortBody, { signal: preAborted.signal }),
    (err) => err === preAbortReason,
  );
  assert.equal(preAbortCanceled, true);
  assert.equal(preAbortBody.locked, false);

  // 6. Mid-read abort rejects with signal.reason, cancels stream, and releases lock.
  let midAbortCanceled = false;
  const midAbortReason = new Error("mid-read text abort");
  const midAbort = new AbortController();
  const hangingBody = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode("partial"));
    },
    cancel() {
      midAbortCanceled = true;
    },
  });
  setTimeout(() => midAbort.abort(midAbortReason), 15);
  await assert.rejects(
    () => readUtf8Text(hangingBody, { signal: midAbort.signal }),
    (err) => err === midAbortReason,
  );
  assert.equal(midAbortCanceled, true, "mid-read abort must cancel stream");
  assert.equal(hangingBody.locked, false, "reader lock must be released on mid-read abort");
}

async function testEmbedContentParsing() {
  const originalFetch = globalThis.fetch;
  const validVector = Array.from({ length: 128 }, (_, i) => (i === 0 ? 1 : 0.01));
  try {
    // 1. Valid HTTP 200 JSON embedding response succeeds.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: validVector }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const vectors = await embedContent("key", "embed-alias", ["hello"], new AbortController().signal);
    assert.equal(vectors.length, 1);
    assert.equal(vectors[0].length, 128);

    // 2. HTTP 200 HTML gateway page throws ProviderError("invalid_embedding", 200, "HTML").
    globalThis.fetch = async () =>
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    await assert.rejects(
      () => embedContent("key", "embed-alias", ["hello"], new AbortController().signal),
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === "invalid_embedding" &&
        err.status === 200 &&
        err.responseFormat === "HTML" &&
        Boolean(err.requestId),
    );

    // 3. HTTP 200 truncated JSON throws ProviderError("invalid_embedding", 200, "JSON").
    globalThis.fetch = async () =>
      new Response('{"data":[{"index":0,"embedding":[0.1,0.2', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(
      () => embedContent("key", "embed-alias", ["hello"], new AbortController().signal),
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === "invalid_embedding" &&
        err.status === 200 &&
        err.responseFormat === "JSON" &&
        Boolean(err.requestId),
    );

    // 4. HTTP 200 payload over 1.5 MB throws ProviderError("embedding_response_limit") and cancels stream.
    let oversizedCanceled = false;
    globalThis.fetch = async () => {
      const chunk = new Uint8Array(600_000).fill(0x20);
      const body = chunkStream([chunk, chunk, chunk], {
        closeAtEnd: false,
        onCancel: () => { oversizedCanceled = true; },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => embedContent("key", "embed-alias", ["hello"], new AbortController().signal),
      (err: unknown) =>
        err instanceof ProviderError &&
        err.code === "embedding_response_limit" &&
        Boolean(err.requestId),
    );
    assert.equal(oversizedCanceled, true, "oversized embedContent response must cancel stream");

    // 5. Mid-read AbortSignal rejects with caller abort reason (not ProviderError) and cancels stream.
    let abortCanceled = false;
    const abortReason = new Error("embed caller aborted");
    const abortController = new AbortController();
    globalThis.fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":'));
        },
        cancel() {
          abortCanceled = true;
        },
      });
      setTimeout(() => abortController.abort(abortReason), 15);
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => embedContent("key", "embed-alias", ["hello"], abortController.signal),
      (err: unknown) => err === abortReason && !(err instanceof ProviderError),
    );
    assert.equal(abortCanceled, true, "mid-read abort in embedContent must cancel stream");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function testRequestEmbeddingsParsing() {
  const originalFetch = globalThis.fetch;
  const validVector = Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0.01));
  try {
    // 1. Valid HTTP 200 JSON embedding response succeeds.
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ data: [{ index: 0, embedding: validVector }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const ok = await requestEmbeddings(["hello"], undefined, 25_000);
    assert.equal(ok.vectors.length, 1);
    assert.equal(ok.contentType, "application/json");

    // 2. HTTP 200 HTML gateway page throws EmbeddingError(200, "text/html").
    globalThis.fetch = async () =>
      new Response("<html><body>Gateway Login</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    await assert.rejects(
      () => requestEmbeddings(["hello"], undefined, 25_000),
      (err: unknown) =>
        err instanceof EmbeddingError &&
        err.status === 200 &&
        err.contentType === "text/html",
    );

    // 3. HTTP 200 truncated JSON throws EmbeddingError(200, "application/json").
    globalThis.fetch = async () =>
      new Response('{"data":[{"index":0,"embedding":[0.1', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(
      () => requestEmbeddings(["hello"], undefined, 25_000),
      (err: unknown) =>
        err instanceof EmbeddingError &&
        err.status === 200 &&
        err.contentType === "application/json",
    );

    // 4. HTTP 200 payload over 1.5 MB throws EmbeddingError(200, "application/json") and cancels stream.
    let oversizedCanceled = false;
    globalThis.fetch = async () => {
      const chunk = new Uint8Array(600_000).fill(0x20);
      const body = chunkStream([chunk, chunk, chunk], {
        closeAtEnd: false,
        onCancel: () => { oversizedCanceled = true; },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => requestEmbeddings(["hello"], undefined, 25_000),
      (err: unknown) =>
        err instanceof EmbeddingError &&
        err.status === 200 &&
        err.contentType === "application/json",
    );
    assert.equal(oversizedCanceled, true, "oversized requestEmbeddings response must cancel stream");

    // 5. Null response.body throws EmbeddingError(200, "application/json").
    globalThis.fetch = async () =>
      new Response(null, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    await assert.rejects(
      () => requestEmbeddings(["hello"], undefined, 25_000),
      (err: unknown) =>
        err instanceof EmbeddingError &&
        err.status === 200 &&
        err.contentType === "application/json",
    );

    // 6. Mid-read caller AbortSignal on a query call rethrows caller abort (not EmbeddingError)
    //    and cancels the stream without blocking subsequent calls.
    let callerAbortCanceled = false;
    const callerAbortReason = new Error("corpus caller aborted");
    const callerAbort = new AbortController();
    globalThis.fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":'));
        },
        cancel() {
          callerAbortCanceled = true;
        },
      });
      setTimeout(() => callerAbort.abort(callerAbortReason), 15);
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    await assert.rejects(
      () => requestEmbeddings(["hello"], callerAbort.signal, 5_000),
      (err: unknown) => err === callerAbortReason && !(err instanceof EmbeddingError),
    );
    assert.equal(callerAbortCanceled, true, "caller abort in requestEmbeddings must cancel stream");

    // Verify subsequent query call still invokes fetch and succeeds.
    let postAbortFetchCalls = 0;
    globalThis.fetch = async () => {
      postAbortFetchCalls++;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: validVector }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const afterAbort = await requestEmbeddings(["hello"], undefined, 5_000);
    assert.equal(postAbortFetchCalls, 1, "query call after caller abort must still invoke fetch");
    assert.equal(afterAbort.vectors.length, 1);

    // 7. Mid-read timeout signal on a query call throws EmbeddingError(200, "application/json")
    //    and cancels the stream without blocking subsequent query calls.
    let timeoutCanceled = false;
    globalThis.fetch = async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('{"data":'));
        },
        cancel() {
          timeoutCanceled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const keepAlive = setTimeout(() => {}, 2_000);
    try {
      await assert.rejects(
        () => requestEmbeddings(["hello"], undefined, 40),
        (err: unknown) =>
          err instanceof EmbeddingError &&
          err.status === 200 &&
          err.contentType === "application/json",
      );
    } finally {
      clearTimeout(keepAlive);
    }
    assert.equal(timeoutCanceled, true, "mid-read timeout in requestEmbeddings must cancel stream");

    // Verify subsequent query call is not blocked by an isolate-wide cooldown.
    let postTimeoutFetchCalls = 0;
    globalThis.fetch = async () => {
      postTimeoutFetchCalls++;
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: validVector }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };
    const afterTimeout = await requestEmbeddings(["hello"], undefined, 5_000);
    assert.equal(postTimeoutFetchCalls, 1, "query call after timeout must still invoke fetch");
    assert.equal(afterTimeout.vectors.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
}
