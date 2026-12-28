import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { env } from "cloudflare:workers";
import type { CourseData } from "../lib/finals/types";

// 1. Static guard: lib/finals/corpus.ts must not retain isolate-wide query embedding cooldown state.
{
  const corpusSource = readFileSync(new URL("../lib/finals/corpus.ts", import.meta.url), "utf8");
  assert.doesNotMatch(
    corpusSource,
    /\bqueryEmbeddingCooldownUntil\b/,
    "lib/finals/corpus.ts must not declare or use module-level queryEmbeddingCooldownUntil",
  );
}

// 2. Runtime isolation tests: one user's transient query embedding failure (HTTP 429, timeout,
//    zero-norm vector, or malformed payload) must fall back to lexical search for that request
//    without blocking subsequent semantic queries from another user or course on the same isolate.
const mutableEnv = env as unknown as Record<string, unknown>;
mutableEnv.SUPABASE_URL = "https://supabase.test";
mutableEnv.SUPABASE_SECRET_KEY = "test-secret-key";
mutableEnv.OU_LITELLM_API_KEY = "test-ai-key";
mutableEnv.FINALS_RATE_LIMIT_KEY = "test-rate-limit-key";
mutableEnv.FINALS_EMBEDDING_ENDPOINT = "https://embeddings.test/v1/embeddings";
mutableEnv.FINALS_LIVE_AI = "true";

const { manifestDigest, retrieveEvidence } = await import("../lib/finals/corpus");

function makeCourseData(slug: string, docId: string, title: string): CourseData {
  return {
    slug,
    title,
    shortTitle: title,
    examDate: "2026-05-05",
    summary: "Test course",
    groups: [],
    documents: [
      {
        id: docId,
        title,
        file: `${docId}.pdf`,
        r2Key: `finals/${slug}/${docId}.pdf`,
        sha256: "a".repeat(64),
        pages: 10,
        group: "unit-1",
        kind: "lecture",
      },
    ],
    objectives: [],
    questions: [],
  } as unknown as CourseData;
}

const pkData = makeCourseData("pharmacokinetics", "pk-lecture-1", "PK Lecture 1");
const pdaData = makeCourseData("principles-of-drug-action-ii", "pda-lecture-1", "PDA Lecture 1");
const courseRows = [
  { id: "pharmacokinetics", manifest: await manifestDigest(pkData), revision: "rev-pk-1" },
  { id: "principles-of-drug-action-ii", manifest: await manifestDigest(pdaData), revision: "rev-pda-1" },
];

const validEmbedding = Array.from({ length: 512 }, (_, index) => (index === 0 ? 3 : index === 1 ? 4 : 0));
const zeroNormEmbedding = Array.from({ length: 512 }, () => 0);

type EmbeddingBehavior = "http-429" | "timeout" | "zero-norm" | "malformed" | "ok";

const state: {
  nextEmbeddingBehavior: EmbeddingBehavior;
  embeddingRequests: number;
  admitCalls: number;
  releaseCalls: number;
  lastSearchPayload: Record<string, unknown> | null;
  lastEmbeddingSignal: AbortSignal | undefined;
} = {
  nextEmbeddingBehavior: "ok",
  embeddingRequests: 0,
  admitCalls: 0,
  releaseCalls: 0,
  lastSearchPayload: null,
  lastEmbeddingSignal: undefined,
};

const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const requestUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;

  if (requestUrl.startsWith("https://supabase.test/rest/v1/courses")) {
    return Response.json(courseRows, { status: 200 });
  }
  if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/admit_ai_call")) {
    state.admitCalls += 1;
    return Response.json({ admitted: true }, { status: 200 });
  }
  if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/release_ai_call")) {
    state.releaseCalls += 1;
    return Response.json(null, { status: 200 });
  }
  if (requestUrl === "https://embeddings.test/v1/embeddings") {
    state.embeddingRequests += 1;
    state.lastEmbeddingSignal = init?.signal ?? undefined;
    switch (state.nextEmbeddingBehavior) {
      case "http-429":
        return Response.json(
          { error: { code: "rate_limit_exceeded", message: "Too many requests" } },
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      case "timeout":
        throw new DOMException("The operation timed out.", "TimeoutError");
      case "zero-norm":
        return Response.json(
          { data: [{ index: 0, embedding: zeroNormEmbedding }] },
          { status: 200 },
        );
      case "malformed":
        return Response.json({ data: [] }, { status: 200 });
      case "ok":
        return Response.json(
          { data: [{ index: 0, embedding: validEmbedding }] },
          { status: 200 },
        );
    }
  }
  if (requestUrl.startsWith("https://supabase.test/rest/v1/rpc/search_course_pages")) {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    state.lastSearchPayload = JSON.parse(rawBody) as Record<string, unknown>;
    const courseId = String(state.lastSearchPayload.course_id ?? "");
    const hasVector = Array.isArray(state.lastSearchPayload.query_vector);
    if (courseId === "pharmacokinetics") {
      return Response.json(
        [
          {
            document_id: "pk-lecture-1",
            page: 2,
            purpose: "teaching",
            body: "Vancomycin renal clearance decreases linearly with glomerular filtration rate.",
            score: 1.5,
            semantic_similarity: hasVector ? 0.85 : null,
          },
        ],
        { status: 200 },
      );
    }
    return Response.json(
      [
        {
          document_id: "pda-lecture-1",
          page: 4,
          purpose: "teaching",
          body: "Beta-1 selective antagonists reduce cardiac contractility and heart rate.",
          score: 1.4,
          semantic_similarity: hasVector ? 0.88 : null,
        },
      ],
      { status: 200 },
    );
  }
  throw new Error(`Unexpected fetch URL in verify-embedding-isolation: ${requestUrl}`);
}) as typeof fetch;

const failureModes: { label: string; behavior: EmbeddingBehavior }[] = [
  { label: "HTTP 429", behavior: "http-429" },
  { label: "timeout", behavior: "timeout" },
  { label: "zero-norm vector", behavior: "zero-norm" },
  { label: "malformed payload", behavior: "malformed" },
];

function resetTurnState(behavior: EmbeddingBehavior) {
  state.nextEmbeddingBehavior = behavior;
  state.lastSearchPayload = null;
  state.lastEmbeddingSignal = undefined;
}

function getLastSearchPayload(): Record<string, unknown> | null {
  return state.lastSearchPayload;
}

try {
  let expectedEmbeddingCalls = 0;

  for (const mode of failureModes) {
    // User A encounters a transient query embedding failure on course 1.
    resetTurnState(mode.behavior);

    const failedUserEvidence = await retrieveEvidence(
      { user: "student-a", clientIp: "198.51.100.1", course: "pharmacokinetics", data: pkData },
      "How does renal clearance affect vancomycin dosing?",
      undefined,
      { purpose: "course-ask" },
    );

    expectedEmbeddingCalls += 1;
    assert.equal(
      state.embeddingRequests,
      expectedEmbeddingCalls,
      `${mode.label}: User A must invoke the embedding provider`,
    );
    assert.ok(
      state.lastEmbeddingSignal instanceof AbortSignal,
      `${mode.label}: embedding fetch must receive an AbortSignal timeout`,
    );
    assert.equal(
      getLastSearchPayload()?.query_vector,
      null,
      `${mode.label}: User A must fall back to lexical search (query_vector=null)`,
    );
    assert.equal(
      failedUserEvidence.length,
      1,
      `${mode.label}: User A must still receive lexical fallback evidence`,
    );

    // Immediately afterward on the same Worker isolate, User B queries another course.
    // Semantic retrieval must NOT be blocked by User A's failure.
    resetTurnState("ok");

    const otherUserEvidence = await retrieveEvidence(
      {
        user: "student-b",
        clientIp: "198.51.100.2",
        course: "principles-of-drug-action-ii",
        data: pdaData,
      },
      "Explain beta-1 selective antagonist mechanism of action",
      undefined,
      { purpose: "course-ask" },
    );

    expectedEmbeddingCalls += 1;
    assert.equal(
      state.embeddingRequests,
      expectedEmbeddingCalls,
      `${mode.label}: User B must still invoke the embedding provider immediately after User A's failure`,
    );
    assert.ok(
      state.lastEmbeddingSignal instanceof AbortSignal,
      `${mode.label}: User B embedding fetch must receive an AbortSignal timeout`,
    );
    const vector = getLastSearchPayload()?.query_vector;
    assert.ok(
      Array.isArray(vector) && vector.length === 512,
      `${mode.label}: User B must pass a 512-dim query_vector to search_course_pages`,
    );
    assert.ok(
      Math.abs(vector[0] - 0.6) < 1e-5 && Math.abs(vector[1] - 0.8) < 1e-5,
      `${mode.label}: User B query_vector must be unit-normalized`,
    );
    assert.equal(
      otherUserEvidence.length,
      1,
      `${mode.label}: User B must receive semantic/hybrid evidence`,
    );
    assert.equal(otherUserEvidence[0]?.source.documentId, "pda-lecture-1");
  }

  assert.equal(
    state.admitCalls,
    expectedEmbeddingCalls,
    "every query embedding attempt must acquire an admission lease",
  );
  assert.equal(
    state.releaseCalls,
    state.admitCalls,
    "every acquired admission lease must be released",
  );
} finally {
  globalThis.fetch = originalFetch;
}

console.log(
  "Query embedding isolation verified across HTTP 429, timeout, zero-norm vector, and malformed payload failures.",
);
