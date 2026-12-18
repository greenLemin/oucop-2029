import assert from "node:assert/strict";
import http from "node:http";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

const MAX_STUDY_BODY_BYTES = 500_000;
const USER_ID = "00000000-0000-4000-8000-000000000001";
const ACCESS_TOKEN = "test-access-token";
const STUDY_PATH = "/api/finals/pharmacy-practice-iii/study";

const recordedStatements = [];

const supabaseServer = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.method === "GET" && req.url === "/auth/v1/user") {
      if (req.headers.authorization !== `Bearer ${ACCESS_TOKEN}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "Unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: USER_ID,
          email: "student@oucop.test",
          email_confirmed_at: "2026-01-01T00:00:00.000Z",
          app_metadata: {},
          user_metadata: {},
          aud: "authenticated",
          created_at: "2026-01-01T00:00:00.000Z",
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/rest/v1/rpc/study_batch") {
      const parsed = JSON.parse(raw);
      const statements = Array.isArray(parsed.statements) ? parsed.statements : [];
      recordedStatements.push(...statements);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify(
          statements.map(() => ({
            results: [],
            meta: { changes: 1 },
            success: true,
          })),
        ),
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `Unhandled mock path: ${req.method} ${req.url}` }));
  });
});

await new Promise((resolve) => supabaseServer.listen(0, "127.0.0.1", resolve));
const supabaseAddress = supabaseServer.address();
assert.ok(supabaseAddress && typeof supabaseAddress === "object");
const supabaseUrl = `http://127.0.0.1:${supabaseAddress.port}`;

const serverDir = new URL("../dist/server/", import.meta.url);
const files = (await readdir(serverDir, { recursive: true })).filter(
  (file) => file !== "index.js" && /\.[cm]?js$/.test(file),
);

const worker = new Miniflare({
  modules: ["index.js", ...files].map((file) => ({
    type: "ESModule",
    path: fileURLToPath(new URL(file, serverDir)),
  })),
  modulesRoot: fileURLToPath(serverDir),
  compatibilityDate: "2026-05-15",
  compatibilityFlags: ["nodejs_compat"],
  r2Buckets: ["COURSE_PDFS"],
  bindings: {
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SECRET_KEY: "test-secret-key",
    SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
  },
});

function sendHttpPost(url, { bodyChunks, chunked, headers = {} }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const reqHeaders = {
      "Content-Type": "application/json",
      Cookie: `oucop_access=${ACCESS_TOKEN}`,
      ...headers,
    };
    if (chunked) {
      reqHeaders["Transfer-Encoding"] = "chunked";
    } else {
      const totalLength = bodyChunks.reduce((sum, buf) => sum + buf.byteLength, 0);
      reqHeaders["Content-Length"] = String(totalLength);
    }

    const req = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.pathname + target.search,
        method: "POST",
        headers: reqHeaders,
      },
      (res) => {
        const resChunks = [];
        res.on("data", (chunk) => resChunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(resChunks).toString("utf8"),
          });
        });
      },
    );

    if (chunked) {
      req.removeHeader("Content-Length");
    }

    let settled = false;
    req.on("error", (err) => {
      // If the server cancels the stream and closes the connection after sending
      // a 413/400 response, ignore EPIPE/ECONNRESET on the client write side.
      if (!settled && (err.code === "EPIPE" || err.code === "ECONNRESET")) return;
      reject(err);
    });
    req.on("response", () => {
      settled = true;
    });

    for (const chunk of bodyChunks) {
      req.write(chunk);
    }
    req.end();
  });
}

function makePayloadWithExactBytes(totalBytes, itemOverrides = {}) {
  const compact = JSON.stringify({
    account: USER_ID,
    items: [
      {
        id: "study-limit-canary",
        kind: "note",
        title: "Canary note",
        body: "harmless-marker",
        updatedAt: Date.now(),
        ...itemOverrides,
      },
    ],
  });
  const compactBytes = Buffer.byteLength(compact, "utf8");
  assert.ok(totalBytes >= compactBytes, `Target ${totalBytes} < compact ${compactBytes}`);
  return " ".repeat(totalBytes - compactBytes) + compact;
}

try {
  const workerUrl = await worker.ready;
  const endpoint = new URL(STUDY_PATH, workerUrl).toString();

  // 1. Oversized (>500,000 bytes) with Content-Length header
  const oversizedWithLength = Buffer.from(makePayloadWithExactBytes(600_000, { id: "oversized-content-length" }), "utf8");
  const res1 = await sendHttpPost(endpoint, {
    bodyChunks: [oversizedWithLength],
    chunked: false,
  });
  assert.ok(
    res1.status === 400 || res1.status === 413,
    `Expected 400 or 413 for oversized Content-Length request, got ${res1.status}: ${res1.body}`,
  );
  assert.equal(recordedStatements.length, 0, "Oversized Content-Length request must not write to finals_study_items");

  // 2. Oversized (>500,000 bytes) chunked WITHOUT Content-Length header
  const oversizedChunked = Buffer.from(makePayloadWithExactBytes(600_000, { id: "chunked-size-bypass-canary" }), "utf8");
  const chunkSize = 16_384;
  const oversizedChunks = [];
  for (let i = 0; i < oversizedChunked.length; i += chunkSize) {
    oversizedChunks.push(oversizedChunked.subarray(i, i + chunkSize));
  }
  const res2 = await sendHttpPost(endpoint, {
    bodyChunks: oversizedChunks,
    chunked: true,
  });
  assert.ok(
    res2.status === 400 || res2.status === 413,
    `Expected 400 or 413 for oversized chunked request, got ${res2.status}: ${res2.body}`,
  );
  assert.equal(recordedStatements.length, 0, "Oversized chunked request must not write to finals_study_items");

  // 3. Exact boundary + 1 (500,001 bytes) chunked WITHOUT Content-Length
  const boundaryPlusOne = Buffer.from(makePayloadWithExactBytes(MAX_STUDY_BODY_BYTES + 1, { id: "boundary-plus-one" }), "utf8");
  const res3 = await sendHttpPost(endpoint, {
    bodyChunks: [boundaryPlusOne.subarray(0, 250_000), boundaryPlusOne.subarray(250_000)],
    chunked: true,
  });
  assert.ok(
    res3.status === 400 || res3.status === 413,
    `Expected 400 or 413 for 500,001-byte chunked request, got ${res3.status}: ${res3.body}`,
  );
  assert.equal(recordedStatements.length, 0, "500,001-byte chunked request must not write to finals_study_items");

  // 4. Malformed JSON returns HTTP 400 (not 503) and writes no rows
  const res4 = await sendHttpPost(endpoint, {
    bodyChunks: [Buffer.from("{not valid json", "utf8")],
    chunked: true,
  });
  assert.equal(res4.status, 400, `Expected 400 for malformed JSON, got ${res4.status}: ${res4.body}`);
  assert.equal(recordedStatements.length, 0, "Malformed JSON must not write to finals_study_items");

  // 4b. Non-JSON Content-Type returns HTTP 400 and writes no rows
  const res4b = await sendHttpPost(endpoint, {
    bodyChunks: [Buffer.from("{}", "utf8")],
    chunked: false,
    headers: { "Content-Type": "text/plain" },
  });
  assert.equal(res4b.status, 400, `Expected 400 for non-JSON Content-Type, got ${res4b.status}: ${res4b.body}`);
  assert.equal(recordedStatements.length, 0, "Non-JSON Content-Type must not write to finals_study_items");

  // 5. Exact boundary (500,000 bytes) chunked with multi-byte UTF-8 split across chunks succeeds (HTTP 200)
  const utf8Title = "Pharmacokinetics — β-lactam 💊";
  const exactBoundary = Buffer.from(
    makePayloadWithExactBytes(MAX_STUDY_BODY_BYTES, { id: "exact-boundary-utf8", title: utf8Title }),
    "utf8",
  );
  assert.equal(exactBoundary.byteLength, MAX_STUDY_BODY_BYTES);
  // Split right inside a multi-byte UTF-8 character ("💊" is 4 bytes)
  const emojiOffset = exactBoundary.indexOf(Buffer.from("💊", "utf8"));
  assert.ok(emojiOffset > 0);
  const splitPoint = emojiOffset + 2;
  const res5 = await sendHttpPost(endpoint, {
    bodyChunks: [exactBoundary.subarray(0, splitPoint), exactBoundary.subarray(splitPoint)],
    chunked: true,
  });
  assert.equal(res5.status, 200, `Expected 200 for exact 500,000-byte UTF-8 chunked request, got ${res5.status}: ${res5.body}`);
  assert.deepEqual(JSON.parse(res5.body), { saved: [1] });
  assert.equal(recordedStatements.length, 1, "Valid request should write 1 statement");
  assert.match(recordedStatements[0].query, /INSERT INTO finals_study_items/);
  const persistedPayload = JSON.parse(recordedStatements[0].args[3]);
  assert.equal(persistedPayload.title, utf8Title, "Multi-byte UTF-8 split across chunks must decode intact");

  console.log("Study route streaming byte limit worker verification passed.");
} finally {
  await worker.dispose();
  await new Promise((resolve) => supabaseServer.close(resolve));
}
