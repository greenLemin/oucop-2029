import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  EMBEDDING_MAX_BATCHES,
  EMBEDDING_MAX_STALLED_BATCHES,
  USER_CANCEL_REASON,
  runEmbeddingLoop,
  waitForDelay,
  type CorpusStatus,
} from "../components/finals/CourseSetup";

function makeStatus(overrides: Partial<CorpusStatus> = {}): CorpusStatus {
  return {
    documents: 2,
    pages: 100,
    searchable: 95,
    chunks: 95,
    embedded: 0,
    vectorReady: false,
    ...overrides,
  };
}

// 1. Zero-chunk response exits immediately on first call with a clear error.
{
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    runEmbeddingLoop({
      signal: controller.signal,
      delayMs: 0,
      embedBatch: async () => {
        calls++;
        return makeStatus({ chunks: 0, embedded: 0, vectorReady: false });
      },
    }),
    /No searchable chunks are available to embed/i,
  );
  assert.equal(calls, 1, "Zero-chunk response should stop after the first call");
}

// 2. Single non-advancing batch (concurrent overlap) is tolerated and succeeds when progress resumes.
{
  const controller = new AbortController();
  const sequence: CorpusStatus[] = [
    makeStatus({ chunks: 96, embedded: 32, vectorReady: false }),
    makeStatus({ chunks: 96, embedded: 32, vectorReady: false }), // single concurrent non-advancing batch
    makeStatus({ chunks: 96, embedded: 64, vectorReady: false }),
    makeStatus({ chunks: 96, embedded: 96, vectorReady: true }),
  ];
  let index = 0;
  const progress: number[] = [];
  const finalStatus = await runEmbeddingLoop({
    signal: controller.signal,
    initialEmbedded: 0,
    delayMs: 0,
    embedBatch: async () => sequence[index++],
    onProgress: (result) => progress.push(result.embedded),
  });
  assert.equal(finalStatus.vectorReady, true);
  assert.equal(finalStatus.embedded, 96);
  assert.deepEqual(progress, [32, 32, 64, 96]);
}

// 3. Consecutive non-advancing batches fail with a stall error.
{
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    runEmbeddingLoop({
      signal: controller.signal,
      initialEmbedded: 32,
      delayMs: 0,
      embedBatch: async () => {
        calls++;
        return makeStatus({ chunks: 96, embedded: 32, vectorReady: false });
      },
    }),
    /stalled without embedding more chunks/i,
  );
  assert.equal(calls, EMBEDDING_MAX_STALLED_BATCHES, "Should fail after consecutive non-advancing batches");
}

// 4. Iteration-cap exit stops at exactly 200 batches with a resume message.
{
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    runEmbeddingLoop({
      signal: controller.signal,
      initialEmbedded: 0,
      delayMs: 0,
      embedBatch: async () => {
        calls++;
        return makeStatus({ chunks: 10_000, embedded: calls * 32, vectorReady: false });
      },
    }),
    /paused after 200 batches/i,
  );
  assert.equal(calls, EMBEDDING_MAX_BATCHES, "Should stop at the 200-batch iteration cap");
}

// 5. User cancellation aborts waitForDelay immediately without running extra batches.
{
  const controller = new AbortController();
  let calls = 0;
  const started = Date.now();
  const loopPromise = runEmbeddingLoop({
    signal: controller.signal,
    initialEmbedded: 0,
    delayMs: 10_000,
    embedBatch: async () => {
      calls++;
      setTimeout(() => controller.abort(USER_CANCEL_REASON), 25);
      return makeStatus({ chunks: 96, embedded: 32, vectorReady: false });
    },
  });
  await assert.rejects(loopPromise, (error) => error === USER_CANCEL_REASON);
  const elapsed = Date.now() - started;
  assert.equal(calls, 1, "Canceled loop must not start another batch");
  assert.ok(elapsed < 1_000, `Abortable delay should stop immediately (took ${elapsed}ms)`);
}

// 6. Mid-flight aborted embedBatch rejects cleanly without calling onProgress.
{
  const controller = new AbortController();
  let progressCalls = 0;
  let sawSignalAborted = false;
  const loopPromise = runEmbeddingLoop({
    signal: controller.signal,
    delayMs: 0,
    onProgress: () => { progressCalls++; },
    embedBatch: async (signal) => {
      controller.abort();
      sawSignalAborted = signal.aborted;
      return makeStatus({ chunks: 96, embedded: 32, vectorReady: false });
    },
  });
  await assert.rejects(loopPromise, (error: unknown) =>
    error instanceof DOMException && error.name === "AbortError");
  assert.equal(sawSignalAborted, true);
  assert.equal(progressCalls, 0, "Aborted batch must not emit progress");
}

// 7. Pre-aborted waitForDelay rejects immediately.
{
  const controller = new AbortController();
  controller.abort(USER_CANCEL_REASON);
  await assert.rejects(waitForDelay(5_000, controller.signal), (error) => error === USER_CANCEL_REASON);
}

// 8. Verify server-side signal forwarding and UI gating contracts.
{
  const routeSource = await readFile(new URL("../app/api/finals-admin/route.ts", import.meta.url), "utf8");
  assert.match(
    routeSource,
    /action"\)\s*===\s*"embed-corpus"\)\s*return\s+json\(await\s+indexEmbeddingBatch\(course\.id,\s*request\.signal\)\)/,
    "app/api/finals-admin/route.ts must forward request.signal to indexEmbeddingBatch",
  );

  const corpusSource = await readFile(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  assert.match(
    corpusSource,
    /export async function indexEmbeddingBatch\(course:\s*string,\s*signal\?:\s*AbortSignal\)/,
    "indexEmbeddingBatch must accept signal?: AbortSignal",
  );
  assert.match(
    corpusSource,
    /embeddings\(data\.map\(row=>row\.body\),\s*signal\)/,
    "indexEmbeddingBatch must forward signal to embeddings()",
  );

  const setupSource = await readFile(new URL("../components/finals/CourseSetup.tsx", import.meta.url), "utf8");
  assert.ok(!setupSource.includes("for (;;)"), "CourseSetup.tsx must not contain an unbounded for (;;) loop");
  assert.match(
    setupSource,
    /status\.corpus\.chunks\s*>\s*0\s*&&\s*!status\.corpus\.vectorReady/,
    "Build semantic index button must be gated on chunks > 0",
  );
  assert.match(
    setupSource,
    /\{embedding\s*&&\s*<button className="button secondary" type="button" onClick=\{cancelEmbedding\}>Cancel<\/button>\}/,
    "Cancel button must render with .button.secondary while embedding is active",
  );
  assert.match(
    setupSource,
    /activeRequest\.current\?\.abort\(\)/,
    "useEffect cleanup must abort activeRequest",
  );
}

console.log("Verified bounded embedding loop, zero-chunk & stall guards, 200-batch cap, user cancellation, and AbortSignal wiring.");
