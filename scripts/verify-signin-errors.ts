import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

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

async function waitForLogMatch(
  getLogs: () => string,
  pattern: RegExp,
  timeoutMs = 2000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const logs = getLogs();
    if (pattern.test(logs)) return logs;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return getLogs();
}

function findSigninErrorLog(logs: string): Record<string, unknown> {
  for (const rawLine of logs.split(/\r?\n/)) {
    const start = rawLine.indexOf("{");
    if (start === -1) continue;
    try {
      const parsed = JSON.parse(rawLine.slice(start)) as Record<string, unknown>;
      if (parsed.event === "worker_signin_error") {
        return parsed;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  assert.fail(`Missing structured JSON worker_signin_error log: ${logs}`);
}

async function runSigninErrorTests() {
  assert.ok(
    existsSync(path.join(distServerDir, "index.js")),
    `Built worker not found at ${distServerDir}. Run "npm run build" first.`,
  );

  let nextStatus = 200;
  let nextBody: Record<string, unknown> = {};
  let dropConnections = false;
  let runtimeLogs = "";

  const mockSupabase = http.createServer(async (req, res) => {
    if (dropConnections) {
      req.socket.destroy();
      return;
    }
    for await (const chunk of req) {
      void chunk;
    }
    res.writeHead(nextStatus, { "Content-Type": "application/json" });
    res.end(JSON.stringify(nextBody));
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
    handleStructuredLogs(log) {
      runtimeLogs += `${log.message}\n`;
    },
  }));

  const testEmail = "classmate.secret@ouhsc.edu";
  const testPassword = "SuperSecretPassword123!";

  async function postSignin(workerOrigin: string, action: "create" | "login") {
    const form = new URLSearchParams({
      email: testEmail,
      password: testPassword,
      action,
    });
    return fetch(`${workerOrigin}/signin`, {
      method: "POST",
      redirect: "manual",
      headers: {
        Origin: workerOrigin,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
  }

  async function assertSigninRedirect(
    workerOrigin: string,
    res: Response,
    expectedLocation: string,
    expectedMessage: string,
    label: string,
  ) {
    assert.equal(res.status, 303, `${label} must redirect with HTTP 303`);
    assert.equal(
      res.headers.get("cache-control"),
      "no-store",
      `${label} redirect must be uncacheable`,
    );
    const location = res.headers.get("location") ?? "";
    assert.equal(
      location,
      expectedLocation,
      `${label} must redirect with a fixed error code`,
    );
    assert.equal(
      location.includes(testEmail),
      false,
      "Redirect Location must never include email",
    );
    assert.equal(
      location.includes(testPassword),
      false,
      "Redirect Location must never include password",
    );
    const pageRes = await fetch(`${workerOrigin}${location}`, {
      method: "GET",
      redirect: "manual",
    });
    assert.equal(pageRes.status, 200, `${label} redirect target must render`);
    const html = await pageRes.text();
    assert.ok(
      html.includes(expectedMessage),
      `Expected message "${expectedMessage}" in redirect target HTML, got: ${html}`,
    );
  }

  try {
    const workerUrl = await mf.ready;
    const workerOrigin = workerUrl.origin;

    // 1. Supabase HTTP 429 during signup -> Worker redirects with rate_limited + structured log
    runtimeLogs = "";
    dropConnections = false;
    nextStatus = 429;
    nextBody = {
      code: 429,
      error_code: "over_email_send_rate_limit",
      msg: "email rate limit exceeded",
    };
    {
      const res = await postSignin(workerOrigin, "create");
      await assertSigninRedirect(
        workerOrigin,
        res,
        "/signin?mode=create&error=rate_limited",
        "Too many attempts. Try again later.",
        "HTTP 429 from Supabase during signup",
      );
      const logs = await waitForLogMatch(
        () => runtimeLogs,
        /worker_signin_error/,
      );
      const record = findSigninErrorLog(logs);
      assert.equal(record.action, "create");
      assert.equal(record.status, 429);
      assert.equal(record.responseStatus, 303);
      assert.equal(record.code, "over_email_send_rate_limit");
      assert.equal(record.rateLimited, true);
      assert.equal(record.outage, false);
      assert.equal(logs.includes(testEmail), false, "Logs must never include email");
      assert.equal(logs.includes(testPassword), false, "Logs must never include password");
    }

    // 2. Supabase HTTP 500 during signup -> Worker redirects with unavailable + structured log
    runtimeLogs = "";
    dropConnections = false;
    nextStatus = 500;
    nextBody = {
      code: 500,
      error_code: "unexpected_failure",
      msg: "Error sending confirmation email",
    };
    {
      const res = await postSignin(workerOrigin, "create");
      await assertSigninRedirect(
        workerOrigin,
        res,
        "/signin?mode=create&error=unavailable",
        "Sign-in is temporarily unavailable. Try again in a moment or continue as guest.",
        "HTTP 500 from Supabase during signup",
      );
      const logs = await waitForLogMatch(
        () => runtimeLogs,
        /worker_signin_error/,
      );
      const record = findSigninErrorLog(logs);
      assert.equal(record.action, "create");
      assert.equal(record.status, 500);
      assert.equal(record.responseStatus, 303);
      assert.equal(record.rateLimited, false);
      assert.equal(record.outage, true);
      assert.equal(logs.includes(testEmail), false, "Logs must never include email");
      assert.equal(logs.includes(testPassword), false, "Logs must never include password");
    }

    // 3. Supabase HTTP 503 during login -> Worker redirects with unavailable + structured log
    runtimeLogs = "";
    dropConnections = false;
    nextStatus = 503;
    nextBody = {
      code: 503,
      msg: "Service Unavailable",
    };
    {
      const res = await postSignin(workerOrigin, "login");
      await assertSigninRedirect(
        workerOrigin,
        res,
        "/signin?error=unavailable",
        "Sign-in is temporarily unavailable. Try again in a moment or continue as guest.",
        "HTTP 503 from Supabase during login",
      );
      const logs = await waitForLogMatch(
        () => runtimeLogs,
        /worker_signin_error/,
      );
      const record = findSigninErrorLog(logs);
      assert.equal(record.action, "login");
      assert.equal(record.status, 503);
      assert.equal(record.responseStatus, 303);
      assert.equal(record.rateLimited, false);
      assert.equal(record.outage, true);
      assert.equal(logs.includes(testEmail), false, "Logs must never include email");
      assert.equal(logs.includes(testPassword), false, "Logs must never include password");
    }

    // 4. Supabase HTTP 400 invalid credentials during login -> Worker redirects with invalid_credentials + structured log
    runtimeLogs = "";
    dropConnections = false;
    nextStatus = 400;
    nextBody = {
      code: 400,
      error_code: "invalid_credentials",
      msg: "Invalid login credentials",
    };
    {
      const res = await postSignin(workerOrigin, "login");
      await assertSigninRedirect(
        workerOrigin,
        res,
        "/signin?error=invalid_credentials",
        "Check your email and password, then try again.",
        "HTTP 400 from Supabase during login",
      );
      const logs = await waitForLogMatch(
        () => runtimeLogs,
        /worker_signin_error/,
      );
      const record = findSigninErrorLog(logs);
      assert.equal(record.action, "login");
      assert.equal(record.status, 400);
      assert.equal(record.responseStatus, 303);
      assert.equal(record.code, "invalid_credentials");
      assert.equal(record.rateLimited, false);
      assert.equal(record.outage, false);
      assert.equal(logs.includes(testEmail), false, "Logs must never include email");
      assert.equal(logs.includes(testPassword), false, "Logs must never include password");
    }

    console.log("Worker sign-in error logging and redirect status tests passed.");
  } finally {
    await mf.dispose();
    await new Promise<void>((resolve) => mockSupabase.close(() => resolve()));
  }
}

await runSigninErrorTests();
