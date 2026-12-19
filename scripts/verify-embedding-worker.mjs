import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const server = new URL("../dist/server/", import.meta.url);
const chunks = (await readdir(server, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);
const inputCounts = [];
let embeddingCalls = 0;
let blankSamples = 0;
let modelListCalls = 0;
let embeddingMode = "success";

const worker = new Miniflare({
  modules: ["index.js", ...chunks].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, server)),
  })),
  modulesRoot: fileURLToPath(server),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  d1Databases: { DB: "embedding-fixture" },
  r2Buckets: ["BUCKET"],
  bindings: {
    STUDY_AI_API_KEY: "fixture-token",
    FINALS_MAINTENANCE: "true",
    GUIDED_LEARNING_OWNER_ID: "fixture-owner",
  },
  async outboundService(request) {
    if (request.url === "https://litellm.lib.ou.edu/v1/models") {
      assert.equal(request.method, "GET");
      assert.equal(
        request.headers.get("authorization"),
        "Bearer fixture-token",
      );
      assert.equal(request.headers.get("accept"), "application/json");
      modelListCalls++;
      if (
        embeddingMode === "forbidden" ||
        embeddingMode === "model-list-forbidden"
      ) {
        return Response.json(
          {
            error: {
              code: "permission_denied",
              message:
                "fixture-token cannot access the private provider profile list",
            },
          },
          {
            status: 403,
            headers: {
              "content-type": "application/problem+json; charset=utf-8",
            },
          },
        );
      }
      if (embeddingMode === "near-model") {
        return Response.json({
          data: [{ id: "Qwen3 VL Embedding 8B Experimental", object: "model" }],
        });
      }
      return Response.json({
        object: "list",
        data: [
          { id: "Qwen3 VL Embedding 8B", object: "model" },
          { id: "Qwen3 VL Embedding 8B Experimental", object: "model" },
        ],
      });
    }
    assert.equal(request.url, "https://litellm.lib.ou.edu/v1/embeddings");
    assert.equal(request.method, "POST");
    assert.equal(request.headers.get("authorization"), "Bearer fixture-token");
    if (embeddingMode === "forbidden") {
      return Response.json(
        {
          error: {
            code: "permission_denied",
            message: "fixture-token cannot access the private provider profile",
          },
        },
        {
          status: 403,
          headers: {
            "content-type": "application/problem+json; charset=utf-8",
          },
        },
      );
    }
    const { model, input } = await request.json();
    assert.equal(model, "Qwen3 VL Embedding 8B");
    assert.ok(Array.isArray(input) && input.length > 0 && input.length <= 32);
    blankSamples += input.filter(
      (text) => text === "Blank course page.",
    ).length;
    inputCounts.push(input.length);
    embeddingCalls++;
    const data = input.map((text, index) => {
      const embedding = Array.from({ length: 512 }, (_, dimension) =>
        Math.sin((index + 1) * (dimension + 1) + text.length),
      );
      return { index, embedding, object: "embedding" };
    });
    return Response.json({
      data,
      model,
      usage: { prompt_tokens: 100, total_tokens: 100 },
    });
  },
});

try {
  const database = await worker.getD1Database("DB");
  for (const migration of (
    await readdir(new URL("../drizzle/", import.meta.url))
  )
    .filter((name) => /^\d{4}_.*\.sql$/.test(name) && name >= "0004_")
    .sort()) {
    const sql = await readFile(
      new URL("../drizzle/" + migration, import.meta.url),
      "utf8",
    );
    await database.batch(
      sql
        .split("--> statement-breakpoint")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => database.prepare(part)),
    );
  }

  const bucket = await worker.getR2Bucket("BUCKET");
  const pages = Array.from({ length: 65 }, (_, index) => ({
    documentId: "fixture-document",
    page: index + 1,
    purpose: "teaching",
    text:
      index === 0
        ? ""
        : "Semantic retrieval fixture page " +
          (index + 1) +
          " about phenytoin pharmacokinetics.",
  }));
  await bucket.put(
    "finals-index/pharmacokinetics/corpus.json",
    JSON.stringify({
      course: "pharmacokinetics",
      documents: [{ id: "fixture-document", sha256: "fixture", pages: 65 }],
      pages,
    }),
    {
      customMetadata: {
        revision: "fixture-revision",
        manifest: "fixture-manifest",
      },
    },
  );

  const headers = {
    "oai-authenticated-user-id": "fixture-owner",
    "oai-authenticated-user-email": "owner@sites.test",
  };
  const admin = "http://localhost/api/finals-admin?course=pharmacokinetics";
  const outsider = await worker.dispatchFetch(
    admin + "&action=probe-embedding",
    {
      method: "POST",
      headers: {
        "oai-authenticated-user-id": "fixture-outsider",
        "oai-authenticated-user-email": "outsider@sites.test",
      },
    },
  );
  assert.equal(outsider.status, 403);
  assert.equal(embeddingCalls, 0);
  assert.equal(modelListCalls, 0);

  const probe = await worker.dispatchFetch(admin + "&action=probe-embedding", {
    method: "POST",
    headers,
  });
  assert.equal(probe.status, 200, await probe.clone().text());
  assert.deepEqual(await probe.json(), {
    available: true,
    dimensions: 512,
    model: "Qwen3 VL Embedding 8B",
    endpoint: "https://litellm.lib.ou.edu/v1/embeddings",
    status: 200,
    contentType: "application/json",
    providerCode: null,
    messageCategory: null,
    modelDiscovery: {
      endpoint: "https://litellm.lib.ou.edu/v1/models",
      listed: true,
      status: 200,
      contentType: "application/json",
      providerCode: null,
      messageCategory: null,
    },
  });
  assert.equal(modelListCalls, 1);

  let status;
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await worker.dispatchFetch(
      admin + "&action=embed-corpus",
      { method: "POST", headers },
    );
    assert.equal(response.status, 200, await response.clone().text());
    status = await response.json();
    if (status.vectorReady) break;
  }
  assert.deepEqual(status, {
    documents: 1,
    pages: 65,
    searchable: 64,
    embedded: 65,
    vectorReady: true,
  });
  assert.deepEqual(inputCounts, [1, 32, 32, 1]);
  assert.equal(embeddingCalls, 4);
  assert.equal(blankSamples, 1);

  const indexed = await worker.dispatchFetch(admin, { headers });
  assert.equal(indexed.status, 200);
  const indexedStatus = await indexed.json();
  assert.equal(indexedStatus.corpus.vectorReady, true);
  assert.equal(indexedStatus.corpus.embedded, 65);

  embeddingMode = "model-list-forbidden";
  const listDenied = await worker.dispatchFetch(
    admin + "&action=probe-embedding",
    { method: "POST", headers },
  );
  const listDeniedBody = await listDenied.json();
  assert.equal(listDenied.status, 200);
  assert.equal(listDeniedBody.available, true);
  assert.deepEqual(listDeniedBody.modelDiscovery, {
    endpoint: "https://litellm.lib.ou.edu/v1/models",
    listed: null,
    status: 403,
    contentType: "application/problem+json",
    providerCode: "permission_denied",
    messageCategory: "permission",
  });

  embeddingMode = "near-model";
  const nearModel = await worker.dispatchFetch(
    admin + "&action=probe-embedding",
    { method: "POST", headers },
  );
  const nearModelBody = await nearModel.json();
  assert.equal(nearModel.status, 200);
  assert.equal(nearModelBody.available, true);
  assert.equal(nearModelBody.modelDiscovery.listed, false);

  embeddingMode = "forbidden";
  const denied = await worker.dispatchFetch(admin + "&action=probe-embedding", {
    method: "POST",
    headers,
  });
  const deniedText = await denied.text();
  assert.equal(denied.status, 200, deniedText);
  assert.deepEqual(JSON.parse(deniedText), {
    available: false,
    model: "Qwen3 VL Embedding 8B",
    endpoint: "https://litellm.lib.ou.edu/v1/embeddings",
    status: 403,
    contentType: "application/problem+json",
    providerCode: "permission_denied",
    messageCategory: "permission",
    modelDiscovery: {
      endpoint: "https://litellm.lib.ou.edu/v1/models",
      listed: null,
      status: 403,
      contentType: "application/problem+json",
      providerCode: "permission_denied",
      messageCategory: "permission",
    },
  });
  assert.ok(!deniedText.includes("fixture-token"));
  assert.ok(!deniedText.includes("private provider"));

  console.log(
    "Verified Qwen3 VL Embedding 8B batches, 512-dimensional progress, normalized semantic activation, exact model discovery, and sanitized owner diagnostics.",
  );
} finally {
  await worker.dispose();
}
