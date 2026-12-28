import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { z } from "zod";
import { parseMediaType, readBoundedText } from "../lib/bounded-body";
import { FinalsError, isFinalsError } from "../lib/finals/errors";
import { readBoundedJson } from "../lib/finals/request-body";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const distServerDir = path.join(rootDir, "dist", "server");

function collectWorkerModules(dir: string) {
  const modules: Array<{ type: "ESModule" | "CompiledWasm" | "Data"; path: string }> = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      modules.push(...collectWorkerModules(full));
    } else if (entry.name.endsWith(".js") || entry.name.endsWith(".mjs")) {
      modules.push({ type: "ESModule", path: full });
    } else if (entry.name.endsWith(".wasm")) {
      modules.push({ type: "CompiledWasm", path: full });
    }
  }
  return modules;
}

function sendChunkedRequestOnce(
  baseUrl: URL,
  pathname: string,
  headers: Record<string, string>,
  chunks: Array<string | Buffer>,
  chunkDelayMs: number,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let responseStarted = false;
    let requestFailed = false;
    let delayTimer: ReturnType<typeof setTimeout> | null = null;
    let resolveDelay: (() => void) | null = null;

    function cancelDelay() {
      if (delayTimer) {
        clearTimeout(delayTimer);
        delayTimer = null;
      }
      if (resolveDelay) {
        const done = resolveDelay;
        resolveDelay = null;
        done();
      }
    }

    function finish() {
      cancelDelay();
      if (!req.destroyed) req.destroy();
    }

    function fail(err: Error) {
      if (settled) return;
      settled = true;
      finish();
      reject(err);
    }

    const req = http.request(
      {
        hostname: baseUrl.hostname,
        port: Number(baseUrl.port),
        path: pathname,
        method: "POST",
        agent: false,
        headers: {
          ...headers,
          "Transfer-Encoding": "chunked",
        },
      },
      (res) => {
        responseStarted = true;
        cancelDelay();
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => parts.push(chunk));
        res.on("error", (err) => fail(err));
        res.on("aborted", () => fail(new Error("response aborted")));
        res.on("close", () => {
          if (!settled) fail(new Error("response closed before end"));
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(parts).toString("utf8"),
          });
          finish();
        });
      },
    );
    req.on("error", (err) => {
      requestFailed = true;
      // Once the worker has responded, socket errors from an early 413/close
      // (EPIPE/ECONNRESET) are expected while writing the oversized body.
      if (responseStarted) return;
      fail(err);
    });

    void (async () => {
      try {
        for (let i = 0; i < chunks.length; i += 1) {
          const chunk = chunks[i];
          if (settled || responseStarted || requestFailed || req.destroyed) return;
          // Wait for each write to flush, then yield briefly before queueing
          // more chunks so an early 413 response can arrive before the next
          // write hits a closed socket with EPIPE/RST.
          await new Promise<void>((resolveWrite, rejectWrite) => {
            req.write(chunk, (err) => {
              if (err) rejectWrite(err);
              else resolveWrite();
            });
          });
          if (settled || responseStarted || requestFailed || req.destroyed) return;
          if (i + 1 < chunks.length) {
            await new Promise<void>((resolveTick) => {
              resolveDelay = resolveTick;
              delayTimer = setTimeout(() => {
                delayTimer = null;
                resolveDelay = null;
                resolveTick();
              }, chunkDelayMs);
            });
          }
        }
        if (!settled && !responseStarted && !requestFailed && !req.destroyed) {
          req.end();
        }
      } catch (err) {
        requestFailed = true;
        if (responseStarted) return;
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

async function sendChunkedRequest(
  baseUrl: URL,
  pathname: string,
  headers: Record<string, string>,
  chunks: Array<string | Buffer>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const retryDelaysMs = [15, 50, 150];
  let lastError: unknown;
  for (let attempt = 0; attempt < retryDelaysMs.length; attempt += 1) {
    try {
      return await sendChunkedRequestOnce(
        baseUrl,
        pathname,
        headers,
        chunks,
        retryDelaysMs[attempt],
      );
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      const isEarlyCloseWriteError = code === "EPIPE" || code === "ECONNRESET";
      if (!isEarlyCloseWriteError || attempt + 1 >= retryDelaysMs.length) {
        throw err;
      }
    }
  }
  throw lastError;
}

async function runUnitTests() {
  assert.equal(parseMediaType("application/json"), "application/json");
  assert.equal(parseMediaType("application/json; charset=utf-8"), "application/json");
  assert.equal(
    parseMediaType("APPLICATION/X-WWW-FORM-URLENCODED; charset=UTF-8"),
    "application/x-www-form-urlencoded",
  );
  assert.equal(parseMediaType(null), null);
  assert.equal(parseMediaType(""), null);

  // Missing request.body -> 400
  {
    const req = new Request("http://localhost/test", { method: "POST" });
    const res = await readBoundedText(req, 16);
    assert.deepEqual(res, { ok: false, status: 400 });
  }

  // Exact boundary passes
  {
    const req = new Request("http://localhost/test", {
      method: "POST",
      body: "0123456789abcdef",
    });
    const res = await readBoundedText(req, 16);
    assert.deepEqual(res, { ok: true, text: "0123456789abcdef" });
  }

  // Multi-byte UTF-8 split across chunks decoded cleanly and counted in bytes
  {
    const encoded = new TextEncoder().encode("héllo€");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.subarray(0, 2));
        controller.enqueue(encoded.subarray(2, 7));
        controller.enqueue(encoded.subarray(7));
        controller.close();
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await readBoundedText(req, encoded.byteLength);
    assert.deepEqual(res, { ok: true, text: "héllo€" });
    assert.equal(stream.locked, false);
  }

  // Oversized stream cancels immediately, stops pulling, and releases lock
  {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await readBoundedText(req, 15);
    assert.deepEqual(res, { ok: false, status: 413 });
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
    assert.ok(pulls <= 3, `expected early cancel after <=3 pulls, got ${pulls}`);
  }

  // Cancel failure still returns 413 and releases lock
  {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    const res = await readBoundedText(req, 15);
    assert.deepEqual(res, { ok: false, status: 413 });
    assert.equal(stream.locked, false);
  }

  // Stream error releases reader lock
  {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("boom"));
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);
    await assert.rejects(() => readBoundedText(req, 64), /boom/);
    assert.equal(stream.locked, false);
  }

  // --- readBoundedJson unit tests ---
  async function assertFinalsError(
    promise: Promise<unknown>,
    expectedStatus: number,
    expectedMessage: string,
  ) {
    await assert.rejects(promise, (error: unknown) => {
      assert.ok(isFinalsError(error), `expected FinalsError, got ${String(error)}`);
      assert.equal(error.status, expectedStatus);
      assert.equal(error.message, expectedMessage);
      return true;
    });
  }

  // 415 on missing body
  {
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    await assertFinalsError(
      readBoundedJson(req, { maxBytes: 128 }),
      415,
      "This action needs a JSON request.",
    );
  }

  // 415 on missing or non-JSON Content-Type
  {
    const missingTypeReq = new Request("http://localhost/test", {
      method: "POST",
      body: JSON.stringify({ ok: true }),
    });
    await assertFinalsError(
      readBoundedJson(missingTypeReq, { maxBytes: 128 }),
      415,
      "This action needs a JSON request.",
    );

    const textReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ ok: true }),
    });
    await assertFinalsError(
      readBoundedJson(textReq, { maxBytes: 128 }),
      415,
      "This action needs a JSON request.",
    );
  }

  // Accepts mixed-case Application/JSON with charset and chunked UTF-8 at exact boundary
  {
    const payload = JSON.stringify({ greeting: "héllo€" });
    const encoded = new TextEncoder().encode(payload);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoded.subarray(0, 15));
        controller.enqueue(encoded.subarray(15, 19));
        controller.enqueue(encoded.subarray(19));
        controller.close();
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "Application/JSON; charset=utf-8" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    const parsed = await readBoundedJson(req, { maxBytes: encoded.byteLength });
    assert.deepEqual(parsed, { greeting: "héllo€" });
    assert.equal(stream.locked, false);
  }

  // 413 with reader.cancel() and lock release on byte-limit overflow (default and custom message)
  {
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await assertFinalsError(
      readBoundedJson(req, { maxBytes: 15 }),
      413,
      "This request is too large.",
    );
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
    assert.ok(pulls <= 3, `expected early cancel after <=3 pulls, got ${pulls}`);
  }

  {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(10));
      },
      cancel() {
        cancelled = true;
        throw new Error("cancel failed");
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await assertFinalsError(
      readBoundedJson(req, { maxBytes: 15, tooLargeMessage: "This guest import is too large." }),
      413,
      "This guest import is too large.",
    );
    assert.equal(cancelled, true);
    assert.equal(stream.locked, false);
  }

  // Stream error propagates directly and releases reader lock
  {
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("boom"));
      },
    });
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    await assert.rejects(() => readBoundedJson(req, { maxBytes: 64 }), /boom/);
    assert.equal(stream.locked, false);
  }

  // 400 on invalid JSON (default and custom message)
  {
    const req = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    await assertFinalsError(
      readBoundedJson(req, { maxBytes: 128 }),
      400,
      "This request is invalid.",
    );

    const customReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{not-json",
    });
    await assertFinalsError(
      readBoundedJson(customReq, { maxBytes: 128, invalidMessage: "This exam setting is invalid." }),
      400,
      "This exam setting is invalid.",
    );
  }

  // Zod schema validation: typed output on valid input, 400 on invalid input, rethrow FinalsError
  {
    const schema = z.strictObject({ course: z.string().min(1), count: z.number().int().positive() });
    const validReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "APPLICATION/JSON" },
      body: JSON.stringify({ course: "pk", count: 3 }),
    });
    const typed: { course: string; count: number } = await readBoundedJson(validReq, {
      maxBytes: 128,
      invalidMessage: "This guest draft import is invalid.",
      schema,
    });
    assert.deepEqual(typed, { course: "pk", count: 3 });

    const invalidSchemaReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ course: "pk", count: -1 }),
    });
    await assertFinalsError(
      readBoundedJson(invalidSchemaReq, {
        maxBytes: 128,
        invalidMessage: "This guest draft import is invalid.",
        schema,
      }),
      400,
      "This guest draft import is invalid.",
    );

    const finalsErrorSchema = z.object({ id: z.string() }).transform(() => {
      throw new FinalsError("Custom domain failure.", 422);
    });
    const rethrowReq = new Request("http://localhost/test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "abc" }),
    });
    await assertFinalsError(
      readBoundedJson(rethrowReq, {
        maxBytes: 128,
        invalidMessage: "Should not mask FinalsError.",
        schema: finalsErrorSchema,
      }),
      422,
      "Custom domain failure.",
    );
  }

  console.log("Unit tests passed.");
}

async function runWorkerTests() {
  assert.ok(
    existsSync(path.join(distServerDir, "index.js")),
    `Built worker not found at ${distServerDir}. Run "npm run build" first.`,
  );

  const userId = "11111111-1111-4111-8111-111111111111";
  let studyBatchCalls = 0;
  let authTokenCalls = 0;
  let lastAuthBody = "";

  const mockSupabase = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const rawBody = Buffer.concat(chunks).toString("utf8");

    if (reqUrl.pathname === "/auth/v1/user") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: userId,
          email: "student@example.edu",
          email_confirmed_at: "2026-01-01T00:00:00Z",
          app_metadata: {},
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/auth/v1/token") {
      authTokenCalls += 1;
      lastAuthBody = rawBody;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: "mock-access-token",
          refresh_token: "mock-refresh-token",
          expires_in: 3600,
          token_type: "bearer",
          user: { id: userId, email: "student@example.edu" },
        }),
      );
      return;
    }

    if (reqUrl.pathname === "/rest/v1/rpc/study_batch") {
      studyBatchCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ results: [], meta: { changes: 1 }, success: true }]));
      return;
    }

    if (reqUrl.pathname === "/rest/v1/rpc/course_question_bank") {
      const body = JSON.parse(rawBody || "{}") as { course_id?: string; exam_version?: string | null };
      let payload: { exams: Record<string, unknown>; drills: unknown[] } = { exams: {}, drills: [] };
      try {
        const data = JSON.parse(readFileSync(path.join(rootDir, "data", `${body.course_id ?? ""}.json`), "utf8"));
        payload = body.exam_version
          ? { exams: data.exams?.[body.exam_version] ? { [body.exam_version]: data.exams[body.exam_version] } : {}, drills: [] }
          : { exams: data.exams ?? {}, drills: data.drills ?? [] };
      } catch {
        /* unknown fixture course returns empty catalog */
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: `unexpected mock path: ${reqUrl.pathname}` }));
  });

  await new Promise<void>((resolve) => mockSupabase.listen(0, "127.0.0.1", resolve));
  const address = mockSupabase.address();
  assert.ok(address && typeof address === "object");
  const mockSupabaseUrl = `http://127.0.0.1:${address.port}`;

  const modules = collectWorkerModules(distServerDir);
  modules.sort((a, b) => {
    const aEntry = a.path === path.join(distServerDir, "index.js") ? 0 : 1;
    const bEntry = b.path === path.join(distServerDir, "index.js") ? 0 : 1;
    return aEntry - bEntry;
  });

  const mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: distServerDir,
    modules,
    compatibilityDate: "2026-05-15",
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: ["COURSE_PDFS"],
    bindings: {
      SUPABASE_URL: mockSupabaseUrl,
      SUPABASE_SECRET_KEY: "test-secret-key",
      SUPABASE_PUBLISHABLE_KEY: "test-publishable-key",
    },
  }));

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    const baseStudyJson = JSON.stringify({
      account: userId,
      items: [
        {
          id: "note-1",
          kind: "note",
          title: "PK clearance",
          body: "CL = ke * Vd",
          updatedAt: Date.now(),
        },
      ],
    });

    // 1. Chunked oversized study sync (>500,000B, no Content-Length) -> 413, 0 study_batch calls
    const oversizedStudyPayload =
      " ".repeat(520_000 - baseStudyJson.length) + baseStudyJson;
    const studyChunks: string[] = [];
    for (let i = 0; i < oversizedStudyPayload.length; i += 16_384) {
      studyChunks.push(oversizedStudyPayload.slice(i, i + 16_384));
    }
    const oversizedStudyRes = await sendChunkedRequest(
      workerUrl,
      "/api/finals/pharmacokinetics/study",
      {
        Origin: workerOrigin,
        "Content-Type": "application/json; charset=utf-8",
        Cookie: "oucop_access=valid-token",
      },
      studyChunks,
    );
    assert.equal(oversizedStudyRes.status, 413, `oversized study body: ${oversizedStudyRes.body}`);
    assert.equal(studyBatchCalls, 0, "oversized study sync must not call study_batch");

    // 2. Malformed JSON study sync -> 400, 0 study_batch calls
    const malformedStudyRes = await sendChunkedRequest(
      workerUrl,
      "/api/finals/pharmacokinetics/study",
      {
        Origin: workerOrigin,
        "Content-Type": "application/json",
        Cookie: "oucop_access=valid-token",
      },
      ["{not-valid-json"],
    );
    assert.equal(malformedStudyRes.status, 400, `malformed study body: ${malformedStudyRes.body}`);
    assert.equal(studyBatchCalls, 0, "malformed study sync must not call study_batch");

    // 2b. Missing body on study sync -> 400, 0 study_batch calls
    const missingStudyBodyRes = await mf.dispatchFetch(
      `${workerOrigin}/api/finals/pharmacokinetics/study`,
      {
        method: "POST",
        redirect: "manual",
        headers: {
          Origin: workerOrigin,
          "Content-Type": "application/json",
          Cookie: "oucop_access=valid-token",
        },
      },
    );
    assert.equal(missingStudyBodyRes.status, 400, "POST study sync with no body must return 400");
    assert.equal(studyBatchCalls, 0, "missing-body study sync must not call study_batch");

    // 3. Valid chunked study sync <= 500,000B with charset parameter -> 200, 1 study_batch call
    const validStudyRes = await sendChunkedRequest(
      workerUrl,
      "/api/finals/pharmacokinetics/study",
      {
        Origin: workerOrigin,
        "Content-Type": "application/json; charset=utf-8",
        Cookie: "oucop_access=valid-token",
      },
      [baseStudyJson.slice(0, 32), baseStudyJson.slice(32)],
    );
    assert.equal(validStudyRes.status, 200, `valid study body: ${validStudyRes.body}`);
    assert.equal(studyBatchCalls, 1, "valid study sync should call study_batch once");

    // 4. Chunked oversized /signin (600,066B, no Content-Length) -> 413, 0 /auth/v1/token calls
    const oversizedSigninPayload =
      "email=student%40example.edu&password=password123&action=login&pad=" +
      "a".repeat(600_000);
    const signinChunks: string[] = [];
    for (let i = 0; i < oversizedSigninPayload.length; i += 16_384) {
      signinChunks.push(oversizedSigninPayload.slice(i, i + 16_384));
    }
    const oversizedSigninRes = await sendChunkedRequest(
      workerUrl,
      "/signin",
      {
        Origin: workerOrigin,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      signinChunks,
    );
    assert.equal(oversizedSigninRes.status, 413, "600KB chunked /signin must return 413");
    assert.equal(authTokenCalls, 0, "oversized /signin must not call /auth/v1/token");

    // 5. Just-over-limit chunked /signin (8,193B) -> 413, 0 /auth/v1/token calls
    const prefix = "email=student%40example.edu&password=password123&action=login&pad=";
    const boundaryOverSignin = prefix + "b".repeat(8_193 - prefix.length);
    assert.equal(Buffer.byteLength(boundaryOverSignin), 8_193);
    const boundaryOverRes = await sendChunkedRequest(
      workerUrl,
      "/signin",
      {
        Origin: workerOrigin,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      [boundaryOverSignin.slice(0, 4_096), boundaryOverSignin.slice(4_096)],
    );
    assert.equal(boundaryOverRes.status, 413, "8,193B chunked /signin must return 413");
    assert.equal(authTokenCalls, 0, "8,193B /signin must not call /auth/v1/token");

    // 6. Wrong Content-Type on /signin -> 415, 0 /auth/v1/token calls
    const wrongTypeRes = await sendChunkedRequest(
      workerUrl,
      "/signin",
      {
        Origin: workerOrigin,
        "Content-Type": "text/plain",
      },
      ["email=student@example.edu&password=password123"],
    );
    assert.equal(wrongTypeRes.status, 415, "non-form /signin must return 415");
    assert.equal(authTokenCalls, 0, "wrong content-type /signin must not call /auth/v1/token");

    // 7. Missing body on /signin -> 400, 0 /auth/v1/token calls
    const missingBodyRes = await mf.dispatchFetch(`${workerOrigin}/signin`, {
      method: "POST",
      redirect: "manual",
      headers: {
        Origin: workerOrigin,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    assert.equal(missingBodyRes.status, 400, "POST /signin with no body must return 400");
    assert.equal(authTokenCalls, 0, "missing-body /signin must not call /auth/v1/token");

    // 8. Valid /signin with charset parameter -> 303 + session cookies, /auth/v1/token called
    const validSigninPayload =
      "email=student%40example.edu&password=password123&action=login";
    const validSigninRes = await sendChunkedRequest(
      workerUrl,
      "/signin",
      {
        Origin: workerOrigin,
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      [validSigninPayload.slice(0, 20), validSigninPayload.slice(20)],
    );
    assert.equal(validSigninRes.status, 303, "valid /signin should redirect with 303");
    assert.equal(authTokenCalls, 1, "valid /signin should call /auth/v1/token once");
    const parsedAuth = JSON.parse(lastAuthBody) as { email?: string; password?: string };
    assert.equal(parsedAuth.email, "student@example.edu");
    assert.equal(parsedAuth.password, "password123");
    const setCookies = validSigninRes.headers["set-cookie"] ?? [];
    assert.ok(
      setCookies.some((c) => c.startsWith("oucop_access=mock-access-token;")),
      "valid /signin should set oucop_access cookie",
    );

    console.log("Worker Miniflare tests passed.");
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

await runUnitTests();
await runWorkerTests();
