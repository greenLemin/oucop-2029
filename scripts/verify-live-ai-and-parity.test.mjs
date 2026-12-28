import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import {
  DEFAULT_COURSE,
  DEFAULT_LECTURES,
  DEFAULT_QUESTION_COUNT,
  formatTextSummary,
  parseArgs,
  redactSecrets,
  runLiveVerification,
  runR2LifecycleCheck,
} from "./verify-live-ai-and-parity.mjs";

function startMockServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const chunks = [];
        for await (const chunk of req) {
          chunks.push(chunk);
        }
        const rawBody = Buffer.concat(chunks).toString("utf8");
        await handler(req, res, rawBody);
      } catch (error) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

test("parseArgs validates defaults, bounds, and target origins", () => {
  const defaults = parseArgs([], {});
  assert.equal(defaults.baseUrl, "https://oucop-2029.app");
  assert.equal(defaults.course, DEFAULT_COURSE);
  assert.deepEqual(defaults.lectures, [...DEFAULT_LECTURES]);
  assert.equal(defaults.questionCount, DEFAULT_QUESTION_COUNT);
  assert.equal(defaults.promoteCanary, false);
  assert.equal(defaults.probeProfile, "primary");

  const custom = parseArgs(
    [
      "--base-url=http://127.0.0.1:8787",
      "--question-count=2",
      "--lectures=Lecture A,Lecture B",
      "--timeout-ms=15000",
      "--promote-canary",
      "--probe-profile=alternate",
      "--strict",
    ],
    {},
  );
  assert.equal(custom.baseUrl, "http://127.0.0.1:8787");
  assert.equal(custom.questionCount, 2);
  assert.deepEqual(custom.lectures, ["Lecture A", "Lecture B"]);
  assert.equal(custom.timeoutMs, 15000);
  assert.equal(custom.timeoutExplicit, true);
  assert.equal(custom.promoteCanary, true);
  assert.equal(custom.probeProfile, "alternate");
  assert.equal(custom.strict, true);

  assert.throws(
    () => parseArgs(["--question-count=5"], {}),
    /between 2 and 4/,
  );
  assert.throws(
    () => parseArgs(["--question-count=1"], {}),
    /between 2 and 4/,
  );
  assert.throws(
    () => parseArgs(["--lectures=OnlyOne"], {}),
    /at least 2 lectures/,
  );
  assert.throws(
    () => parseArgs(["--base-url=https://evil.example"], {}),
    /Expected an OUCOP Worker origin/,
  );
  assert.throws(
    () => parseArgs(["--probe-profile=unknown"], {}),
    /primary.*alternate/,
  );
});

test("runR2LifecycleCheck skips cleanly when Cloudflare credentials are absent", () => {
  const result = runR2LifecycleCheck({ env: {} });
  assert.equal(result.name, "r2-lifecycle");
  assert.equal(result.status, "skip");
  assert.match(result.detail, /CLOUDFLARE_API_TOKEN/);
  assert.match(result.detail, /CLOUDFLARE_ACCOUNT_ID/);
});

test("runR2LifecycleCheck reports pass and fail with secret redaction", () => {
  const passResult = runR2LifecycleCheck({
    env: {
      CLOUDFLARE_API_TOKEN: "cf-super-secret-token-123",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
    },
    runProcess: () => ({
      status: 0,
      stdout: "Live R2 lifecycle verification passed",
      stderr: "",
    }),
  });
  assert.equal(passResult.status, "pass");

  const failResult = runR2LifecycleCheck({
    env: {
      CLOUDFLARE_API_TOKEN: "cf-super-secret-token-123",
      CLOUDFLARE_ACCOUNT_ID: "acct-123",
    },
    secrets: ["cf-super-secret-token-123"],
    runProcess: () => ({
      status: 1,
      stdout: "",
      stderr: "Auth failed with token cf-super-secret-token-123",
    }),
  });
  assert.equal(failResult.status, "fail");
  assert.doesNotMatch(failResult.detail, /cf-super-secret-token-123/);
  assert.match(failResult.detail, /\[REDACTED\]/);
});

test("redactSecrets strips auth cookies, Bearer tokens, and secret values", () => {
  const raw =
    "Cookie oucop_access=abc.def.ghi; oucop_refresh=xyz123; Authorization: Bearer topsecret99; password=my-canary-pass";
  const redacted = redactSecrets(raw, ["my-canary-pass"]);
  assert.doesNotMatch(redacted, /abc\.def\.ghi/);
  assert.doesNotMatch(redacted, /xyz123/);
  assert.doesNotMatch(redacted, /topsecret99/);
  assert.doesNotMatch(redacted, /my-canary-pass/);
});

test("runLiveVerification passes end-to-end against local mock server with --promote-canary", async () => {
  const state = {
    createdExams: [],
    deletedExams: [],
    createdThreads: [],
    deletedThreads: [],
    probeCycles: [],
    signedOut: false,
  };

  const mock = await startMockServer(async (req, res, rawBody) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/signin" && req.method === "POST") {
      res.statusCode = 303;
      res.setHeader("set-cookie", [
        "oucop_access=secret-access-cookie-value; Path=/; HttpOnly",
        "oucop_refresh=secret-refresh-cookie-value; Path=/; HttpOnly",
      ]);
      res.end();
      return;
    }
    if (url.pathname === "/signout" && req.method === "POST") {
      state.signedOut = true;
      res.statusCode = 303;
      res.end();
      return;
    }
    if (url.pathname === "/api/finals/pharmacokinetics/custom-exams") {
      if (req.method === "GET") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: url.searchParams.get("id"), revision: 3, status: "ready" }));
        return;
      }
      const body = JSON.parse(rawBody);
      if (body.action === "create") {
        state.createdExams.push(body.id);
        res.statusCode = 201;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: body.id,
            revision: 1,
            status: "building",
            readyCount: 0,
          }),
        );
        return;
      }
      if (body.action === "advance") {
        const nextRev = (body.revision ?? 1) + 1;
        const done = nextRev >= 3;
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: body.id,
            revision: nextRev,
            status: done ? "ready" : "building",
            readyCount: done ? 4 : 2,
          }),
        );
        return;
      }
      if (body.action === "delete") {
        state.deletedExams.push(body.id);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
    }
    if (url.pathname === "/api/finals/pharmacokinetics" && req.method === "POST") {
      const body = JSON.parse(rawBody);
      if (body.action === "start") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: body.id,
            revision: 1,
            questions: [
              { id: "q1", stem: "Stem 1" },
              { id: "q2", stem: "Stem 2" },
              { id: "q3", stem: "Stem 3" },
              { id: "q4", stem: "Stem 4" },
            ],
          }),
        );
        return;
      }
      if (body.action === "submit") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            submittedAt: Date.now(),
            feedback: {
              q1: { sources: [{ documentId: "l1-vancomycin", page: 2 }] },
              q2: { sources: [{ documentId: "l1-vancomycin", page: 5 }] },
              q3: { sources: [{ documentId: "l2-warfarin", page: 3 }] },
              q4: { sources: [{ documentId: "l2-warfarin", page: 7 }] },
            },
          }),
        );
        return;
      }
    }
    if (url.pathname === "/api/finals/pharmacokinetics/tutor-chat/models") {
      assert.equal(req.headers["x-chat-auth"], "signed-in");
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          models: [{ key: "fast-model", status: "ready", defaultEffort: "low" }],
        }),
      );
      return;
    }
    if (
      url.pathname === "/api/finals/pharmacokinetics/tutor-chat/threads" &&
      req.method === "POST"
    ) {
      const threadId = crypto.randomUUID();
      state.createdThreads.push(threadId);
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ thread: { id: threadId } }));
      return;
    }
    const runMatch =
      /^\/api\/finals\/pharmacokinetics\/tutor-chat\/threads\/([^/]+)\/runs$/.exec(
        url.pathname,
      );
    if (runMatch && req.method === "POST") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.write('event: delta\ndata: {"text":"Loading dose "}\n\n');
      res.write('event: delta\ndata: {"text":"equals target concentration times Vd."}\n\n');
      res.write(
        'event: done\ndata: {"message":{"id":"m1","status":"complete","text":"Loading dose equals target concentration times Vd."}}\n\n',
      );
      res.end();
      return;
    }
    const deleteThreadMatch =
      /^\/api\/finals\/pharmacokinetics\/tutor-chat\/threads\/([^/]+)$/.exec(
        url.pathname,
      );
    if (deleteThreadMatch && req.method === "DELETE") {
      state.deletedThreads.push(deleteThreadMatch[1]);
      res.statusCode = 204;
      res.end();
      return;
    }
    if (
      url.pathname === "/api/finals-admin" &&
      url.searchParams.get("action") === "builder-probe" &&
      req.method === "POST"
    ) {
      const cycle = Number.parseInt(url.searchParams.get("cycle") ?? "1", 10);
      state.probeCycles.push(cycle);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          profile: url.searchParams.get("profile"),
          valid: true,
          elapsedMs: 120,
          streak: cycle,
          eligible: cycle >= 3,
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end("Not found");
  });

  try {
    const options = parseArgs(
      [
        `--base-url=${mock.baseUrl}`,
        "--promote-canary",
        "--timeout-ms=5000",
      ],
      {},
    );
    const report = await runLiveVerification(options, {
      env: {
        CLOUDFLARE_API_TOKEN: "cf-token-value",
        CLOUDFLARE_ACCOUNT_ID: "cf-acct-id",
        CANARY_EMAIL: "canary@example.com",
        CANARY_PASSWORD: "canary-secret-password",
      },
      runProcess: () => ({ status: 0, stdout: "ok", stderr: "" }),
    });

    assert.equal(report.ok, true);
    assert.deepEqual(report.summary, { pass: 4, fail: 0, skip: 0 });
    assert.deepEqual(state.deletedExams, state.createdExams);
    assert.deepEqual(state.deletedThreads, state.createdThreads);
    assert.deepEqual(state.probeCycles, [1, 2, 3]);
    assert.equal(state.signedOut, true);

    const summaryText = formatTextSummary(report);
    assert.match(summaryText, /Overall: PASS/);
    assert.doesNotMatch(summaryText, /secret-access-cookie-value/);
    assert.doesNotMatch(summaryText, /canary-secret-password/);
  } finally {
    await mock.close();
  }
});

test("runLiveVerification deletes canary exam and chat thread even when assertions fail", async () => {
  const state = {
    createdExams: [],
    deletedExams: [],
    createdThreads: [],
    deletedThreads: [],
  };

  const mock = await startMockServer(async (req, res, rawBody) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (url.pathname === "/signin" && req.method === "POST") {
      res.statusCode = 303;
      res.setHeader("set-cookie", ["oucop_access=tok123; Path=/"]);
      res.end();
      return;
    }
    if (url.pathname === "/signout" && req.method === "POST") {
      res.statusCode = 303;
      res.end();
      return;
    }
    if (url.pathname === "/api/finals/pharmacokinetics/custom-exams") {
      if (req.method === "GET") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: url.searchParams.get("id"), revision: 2, status: "ready" }));
        return;
      }
      const body = JSON.parse(rawBody);
      if (body.action === "create") {
        state.createdExams.push(body.id);
        res.statusCode = 201;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: body.id, revision: 1, status: "building", readyCount: 0 }));
        return;
      }
      if (body.action === "advance") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ id: body.id, revision: 2, status: "ready", readyCount: 2 }));
        return;
      }
      if (body.action === "delete") {
        state.deletedExams.push(body.id);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ deleted: true }));
        return;
      }
    }
    if (url.pathname === "/api/finals/pharmacokinetics" && req.method === "POST") {
      const body = JSON.parse(rawBody);
      if (body.action === "start") {
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: body.id,
            revision: 1,
            questions: [
              { id: "q1", stem: "Stem 1" },
              { id: "q2", stem: "Stem 2" },
            ],
          }),
        );
        return;
      }
      if (body.action === "submit") {
        // Only one lecture cited -> must fail multi-lecture assertion, but still delete exam!
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            submittedAt: Date.now(),
            feedback: {
              q1: { sources: [{ documentId: "l1-vancomycin", page: 1 }] },
              q2: { sources: [{ documentId: "l1-vancomycin", page: 2 }] },
            },
          }),
        );
        return;
      }
    }
    if (url.pathname === "/api/finals/pharmacokinetics/tutor-chat/models") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ models: [{ key: "fast-model", status: "ready" }] }));
      return;
    }
    if (
      url.pathname === "/api/finals/pharmacokinetics/tutor-chat/threads" &&
      req.method === "POST"
    ) {
      const threadId = crypto.randomUUID();
      state.createdThreads.push(threadId);
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ thread: { id: threadId } }));
      return;
    }
    if (
      /^\/api\/finals\/pharmacokinetics\/tutor-chat\/threads\/[^/]+\/runs$/.test(
        url.pathname,
      )
    ) {
      // Emit SSE error -> must fail streaming check, but still delete thread!
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.write('event: error\ndata: {"error":"Upstream provider unavailable"}\n\n');
      res.end();
      return;
    }
    const deleteThreadMatch =
      /^\/api\/finals\/pharmacokinetics\/tutor-chat\/threads\/([^/]+)$/.exec(
        url.pathname,
      );
    if (deleteThreadMatch && req.method === "DELETE") {
      state.deletedThreads.push(deleteThreadMatch[1]);
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.end("Not found");
  });

  try {
    const options = parseArgs(
      [`--base-url=${mock.baseUrl}`, "--question-count=2", "--timeout-ms=5000"],
      {},
    );
    const report = await runLiveVerification(options, {
      env: {
        CANARY_EMAIL: "canary@example.com",
        CANARY_PASSWORD: "pass",
      },
    });

    assert.equal(report.ok, false);
    assert.equal(report.summary.skip, 1); // R2 skipped (no CF creds)
    assert.equal(report.summary.fail, 2); // exam + tutor chat failed
    assert.deepEqual(state.deletedExams, state.createdExams);
    assert.deepEqual(state.deletedThreads, state.createdThreads);
  } finally {
    await mock.close();
  }
});
