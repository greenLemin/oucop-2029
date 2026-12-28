import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { env } from "cloudflare:workers";
import {
  EMBED_BATCH_DELAY_MS,
  MAX_EMBED_BATCHES,
  MAX_STALLED_EMBED_BATCHES,
  runEmbedCorpusLoop,
  sleepWithSignal,
  type CorpusStatus,
} from "../components/finals/CourseSetup";

function makeStatus(overrides: Partial<CorpusStatus> = {}): CorpusStatus {
  const chunks = overrides.chunks ?? 80;
  const embedded = overrides.embedded ?? 0;
  return {
    documents: overrides.documents ?? 2,
    pages: overrides.pages ?? 20,
    searchable: overrides.searchable ?? 20,
    chunks,
    embedded,
    vectorReady: overrides.vectorReady ?? (chunks > 0 && embedded === chunks),
  };
}

// 1. Default constants
assert.equal(EMBED_BATCH_DELAY_MS, 300);
assert.equal(MAX_EMBED_BATCHES, 500);
assert.equal(MAX_STALLED_EMBED_BATCHES, 3);

// 2. Normal multi-batch progression finishes cleanly when vectorReady is true
{
  const batches: CorpusStatus[] = [
    makeStatus({ chunks: 80, embedded: 32, vectorReady: false }),
    makeStatus({ chunks: 80, embedded: 64, vectorReady: false }),
    makeStatus({ chunks: 80, embedded: 80, vectorReady: true }),
  ];
  const notes: string[] = [];
  const sleepDelays: number[] = [];
  let index = 0;

  const finalStatus = await runEmbedCorpusLoop({
    runBatch: async () => batches[index++] ?? null,
    onNote: (message) => notes.push(message),
    sleep: async (ms) => {
      sleepDelays.push(ms);
    },
  });

  assert.equal(index, 3);
  assert.equal(finalStatus.vectorReady, true);
  assert.deepEqual(notes, [
    "32 of 80 chunks embedded.",
    "64 of 80 chunks embedded.",
    "80 of 80 chunks embedded.",
  ]);
  assert.deepEqual(sleepDelays, [EMBED_BATCH_DELAY_MS, EMBED_BATCH_DELAY_MS]);
}

// 3. Zero-chunk course exits immediately without error and surfaces clear notice
{
  const notes: string[] = [];
  let calls = 0;
  let sleeps = 0;

  const finalStatus = await runEmbedCorpusLoop({
    runBatch: async () => {
      calls += 1;
      return makeStatus({ documents: 1, pages: 4, searchable: 0, chunks: 0, embedded: 0, vectorReady: false });
    },
    onNote: (message) => notes.push(message),
    sleep: async () => {
      sleeps += 1;
    },
  });

  assert.equal(calls, 1, "zero-chunk course must terminate after the first batch");
  assert.equal(sleeps, 0, "zero-chunk course must not sleep");
  assert.equal(finalStatus.chunks, 0);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /no chunkable pages/i);
}

// 4. Null response is rejected immediately without looping
{
  let calls = 0;
  let sleeps = 0;

  await assert.rejects(
    () =>
      runEmbedCorpusLoop({
        runBatch: async () => {
          calls += 1;
          return null;
        },
        onNote: () => {},
        sleep: async () => {
          sleeps += 1;
        },
      }),
    /status could not be loaded/i,
  );

  assert.equal(calls, 1);
  assert.equal(sleeps, 0);
}

// 5. Stalled progress aborts after MAX_STALLED_EMBED_BATCHES consecutive batches without progress,
//    and resets stall counter whenever embedded count increases
{
  const sequence = [
    makeStatus({ chunks: 120, embedded: 32, vectorReady: false }), // baseline: 32
    makeStatus({ chunks: 120, embedded: 32, vectorReady: false }), // stall 1
    makeStatus({ chunks: 120, embedded: 32, vectorReady: false }), // stall 2
    makeStatus({ chunks: 120, embedded: 64, vectorReady: false }), // progress -> stall resets to 0
    makeStatus({ chunks: 120, embedded: 64, vectorReady: false }), // stall 1
    makeStatus({ chunks: 120, embedded: 64, vectorReady: false }), // stall 2
    makeStatus({ chunks: 120, embedded: 64, vectorReady: false }), // stall 3 -> error
  ];
  let index = 0;
  let sleeps = 0;

  await assert.rejects(
    () =>
      runEmbedCorpusLoop({
        runBatch: async () => sequence[index++] ?? null,
        onNote: () => {},
        sleep: async () => {
          sleeps += 1;
        },
      }),
    /stalled/i,
  );

  assert.equal(index, 7, "loop must abort on the 3rd consecutive stalled batch after progress reset");
  assert.equal(sleeps, 6, "loop must not sleep after detecting the terminal stall");
}

// 6. Maximum batch cap terminates cleanly without an extra sleep
{
  let calls = 0;
  let sleeps = 0;

  await assert.rejects(
    () =>
      runEmbedCorpusLoop({
        maxBatches: 4,
        runBatch: async () => {
          calls += 1;
          return makeStatus({ chunks: 100, embedded: calls * 10, vectorReady: false });
        },
        onNote: () => {},
        sleep: async () => {
          sleeps += 1;
        },
      }),
    /maximum batch limit/i,
  );

  assert.equal(calls, 4);
  assert.equal(sleeps, 3);
}

// 7. Abort during inter-batch sleep stops immediately without waiting for timer
{
  const controller = new AbortController();
  let calls = 0;
  const startedAt = Date.now();

  const loopPromise = runEmbedCorpusLoop({
    signal: controller.signal,
    batchDelayMs: 10_000,
    runBatch: async () => {
      calls += 1;
      setTimeout(() => controller.abort(), 15);
      return makeStatus({ chunks: 100, embedded: 32, vectorReady: false });
    },
    onNote: () => {},
    sleep: sleepWithSignal,
  });

  await assert.rejects(
    () => loopPromise,
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  const elapsedMs = Date.now() - startedAt;
  assert.equal(calls, 1, "aborted sleep must prevent any further batch requests");
  assert.ok(elapsedMs < 2_000, `aborted sleep should resolve immediately, took ${elapsedMs}ms`);
}

// 8. Abort during in-flight batch fetch and pre-aborted signal
{
  const controller = new AbortController();
  let observedSignal: AbortSignal | undefined;
  let sleeps = 0;

  const loopPromise = runEmbedCorpusLoop({
    signal: controller.signal,
    runBatch: async (signal) => {
      observedSignal = signal;
      return new Promise<CorpusStatus | null>((_resolve, reject) => {
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("The operation was aborted.", "AbortError")),
          { once: true },
        );
      });
    },
    onNote: () => {},
    sleep: async () => {
      sleeps += 1;
    },
  });

  await Promise.resolve();
  assert.equal(observedSignal, controller.signal);
  controller.abort();

  await assert.rejects(
    () => loopPromise,
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(sleeps, 0);

  let preAbortedCalls = 0;
  await assert.rejects(
    () =>
      runEmbedCorpusLoop({
        signal: controller.signal,
        runBatch: async () => {
          preAbortedCalls += 1;
          return makeStatus({ vectorReady: true });
        },
        onNote: () => {},
      }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
  assert.equal(preAbortedCalls, 0);
}

// 9. Static lifecycle check on CourseSetup.tsx unmount & restart abort wiring
{
  const source = readFileSync(new URL("../components/finals/CourseSetup.tsx", import.meta.url), "utf8");
  assert.match(source, /const embedLoop = useRef<AbortController \| undefined>\(undefined\)/);
  assert.match(source, /return \(\) => \{ controller\.abort\(\); builderTest\.current\?\.abort\(\); (?:verifyRun\.current\?\.abort\(\); )?embedLoop\.current\?\.abort\(\); \};/);
  assert.match(source, /embedLoop\.current\?\.abort\(\);/);
}

// 10. Server-side indexEmbeddingBatch checks save_embeddings updated row count
{
  const mutableEnv = env as unknown as Record<string, unknown>;
  mutableEnv.SUPABASE_URL = "https://supabase.test";
  mutableEnv.SUPABASE_SECRET_KEY = "test-secret-key";
  mutableEnv.OU_LITELLM_API_KEY = "test-ai-key";
  mutableEnv.FINALS_RATE_LIMIT_KEY = "test-rate-limit-key";
  mutableEnv.FINALS_EMBEDDING_ENDPOINT = "https://embeddings.test/v1/embeddings";

  const { indexEmbeddingBatch } = await import("../lib/finals/corpus");
  const { FinalsError } = await import("../lib/finals/db");

  const originalFetch = globalThis.fetch;
  let chunkRows: { id: number; body: string }[] = [];
  let saveResult: unknown = 2;
  let embeddingRequests = 0;
  let saveRequests = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const requestUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    if (requestUrl.startsWith("https://supabase.test/rest/v1/chunks")) {
      return Response.json(chunkRows, { status: 200 });
    }
    if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/admit_ai_call")) {
      return Response.json({ admitted: true }, { status: 200 });
    }
    if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/release_ai_call")) {
      return Response.json(null, { status: 200 });
    }
    if (requestUrl === "https://embeddings.test/v1/embeddings") {
      embeddingRequests += 1;
      const data = chunkRows.map((_, index) => ({
        index,
        embedding: Array.from({ length: 512 }, () => 0.01),
      }));
      return Response.json({ data }, { status: 200 });
    }
    if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/save_embeddings")) {
      saveRequests += 1;
      return Response.json(saveResult, { status: 200 });
    }
    if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/corpus_status")) {
      return Response.json(
        [{ documents: 1, pages: 2, searchable: 2, chunks: chunkRows.length, embedded: chunkRows.length }],
        { status: 200 },
      );
    }
    throw new Error(`Unexpected fetch URL in verify-embed-loop: ${requestUrl}`);
  }) as typeof fetch;

  try {
    // 10a. Zero saved rows when data.length > 0 must throw FinalsError (503)
    chunkRows = [
      { id: 101, body: "Chunk one body" },
      { id: 102, body: "Chunk two body" },
    ];
    saveResult = 0;
    await assert.rejects(
      () => indexEmbeddingBatch("pharmacokinetics"),
      (error: unknown) => error instanceof FinalsError && error.status === 503,
    );
    assert.equal(embeddingRequests, 1);
    assert.equal(saveRequests, 1);

    // 10b. Null save_embeddings result when data.length > 0 must also throw FinalsError (503)
    saveResult = null;
    await assert.rejects(
      () => indexEmbeddingBatch("pharmacokinetics"),
      (error: unknown) => error instanceof FinalsError && error.status === 503,
    );
    assert.equal(embeddingRequests, 2);
    assert.equal(saveRequests, 2);

    // 10c. Positive saved row count succeeds and returns corpusStatus
    saveResult = 2;
    const okStatus = await indexEmbeddingBatch("pharmacokinetics");
    assert.deepEqual(okStatus, {
      documents: 1,
      pages: 2,
      searchable: 2,
      chunks: 2,
      embedded: 2,
      vectorReady: true,
    });
    assert.equal(embeddingRequests, 3);
    assert.equal(saveRequests, 3);

    // 10d. Empty chunks batch skips embeddings/save_embeddings and returns corpusStatus
    chunkRows = [];
    const emptyStatus = await indexEmbeddingBatch("pharmacokinetics");
    assert.deepEqual(emptyStatus, {
      documents: 1,
      pages: 2,
      searchable: 2,
      chunks: 0,
      embedded: 0,
      vectorReady: false,
    });
    assert.equal(embeddingRequests, 3, "empty chunk batch must not request embeddings");
    assert.equal(saveRequests, 3, "empty chunk batch must not call save_embeddings");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

console.log("Course setup embedding loop bounds, abort lifecycle, and save_embeddings count check verified.");
