import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BASE_URL,
  DEFAULT_RETIRED_ALIAS_URL,
  evaluateRetiredAliasProbe,
  evaluateRouteSecurityAndVersion,
  evaluateSignoutProbe,
  evaluateSupabaseUriAllowList,
  normalizeExpectedAppVersion,
  parseArgs,
} from "./verify-worker-parity.mjs";
import {
  extractWorkerVersionId,
  hasSchemaParityCredentials,
  parseArgs as parseDeployArgs,
} from "./deploy-production.mjs";

const scriptPath = fileURLToPath(
  new URL("./verify-worker-parity.mjs", import.meta.url),
);

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (status) => {
      resolve({
        status,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function validHeaders(overrides = {}) {
  return new Headers({
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "X-App-Version": "468c295",
    "X-Worker-Version": "a1b2c3d4-1111-4222-8333-444455556666",
    ...overrides,
  });
}

test("normalizeExpectedAppVersion truncates full 40-char git SHA to lowercase 7-char short SHA", () => {
  assert.equal(
    normalizeExpectedAppVersion("468C29506034db82e3a8e51755d6ca9569dd1a9f"),
    "468c295",
  );
  assert.equal(normalizeExpectedAppVersion("468c295"), "468c295");
  assert.equal(normalizeExpectedAppVersion(""), null);
});

test("parseArgs parses flags and environment defaults", () => {
  const parsed = parseArgs(
    [
      "--base-url=https://oucop-2029.app/",
      "--expected-app-version=468c29506034db82e3a8e51755d6ca9569dd1a9f",
      "--expected-worker-version=ver-123",
      "--project-ref=yeixenfglbqgzbyxfsoe",
    ],
    {},
  );
  assert.deepEqual(parsed, {
    baseUrl: DEFAULT_BASE_URL,
    expectedAppVersion: "468c295",
    expectedWorkerVersion: "ver-123",
    retiredAliasUrl: DEFAULT_RETIRED_ALIAS_URL,
    projectRef: "yeixenfglbqgzbyxfsoe",
    apiBaseUrl: "https://api.supabase.com",
  });

  const skipped = parseArgs(["--skip-retired-alias"], {});
  assert.equal(skipped.retiredAliasUrl, null);
});

test("evaluateRouteSecurityAndVersion passes when all security and version headers match", () => {
  const result = evaluateRouteSecurityAndVersion(
    "GET /",
    { status: 200, headers: validHeaders() },
    {
      expectedStatus: 200,
      expectedAppVersion: "468c295",
      expectedWorkerVersion: "a1b2c3d4-1111-4222-8333-444455556666",
    },
  );
  assert.equal(result.ok, true, `Unexpected errors: ${result.errors.join("; ")}`);
  assert.equal(result.appVersion, "468c295");
  assert.equal(result.workerVersion, "a1b2c3d4-1111-4222-8333-444455556666");
});

test("evaluateRouteSecurityAndVersion fails on missing security headers or version mismatch", () => {
  const missingHeaders = new Headers({ "Content-Type": "text/html" });
  const drift = evaluateRouteSecurityAndVersion(
    "GET /",
    { status: 200, headers: missingHeaders },
    { expectedAppVersion: "468c295", expectedWorkerVersion: "ver-1" },
  );
  assert.equal(drift.ok, false);
  assert.ok(drift.errors.some((e) => e.includes("Content-Security-Policy")));
  assert.ok(drift.errors.some((e) => e.includes("x-content-type-options")));
  assert.ok(drift.errors.some((e) => e.includes("x-frame-options")));
  assert.ok(drift.errors.some((e) => e.includes("referrer-policy")));
  assert.ok(drift.errors.some((e) => e.includes("X-App-Version")));
  assert.ok(drift.errors.some((e) => e.includes("X-Worker-Version")));

  const wrongVersion = evaluateRouteSecurityAndVersion(
    "GET /api/session",
    { status: 200, headers: validHeaders({ "X-App-Version": "deadbee" }) },
    { expectedAppVersion: "468c295" },
  );
  assert.equal(wrongVersion.ok, false);
  assert.ok(wrongVersion.errors.some((e) => e.includes("X-App-Version")));
});

test("evaluateSignoutProbe requires HTTP 405, Allow: POST, and no session cookie clearing", () => {
  const ok = evaluateSignoutProbe({
    status: 405,
    headers: validHeaders({ Allow: "POST" }),
  });
  assert.equal(ok.ok, true, `Unexpected errors: ${ok.errors.join("; ")}`);

  const legacy303Headers = validHeaders({ Location: "/" });
  legacy303Headers.append(
    "Set-Cookie",
    "oucop_access=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0",
  );
  const legacy303 = evaluateSignoutProbe({
    status: 303,
    headers: legacy303Headers,
  });
  assert.equal(legacy303.ok, false);
  assert.ok(legacy303.errors.some((e) => e.includes("expected HTTP 405")));
  assert.ok(legacy303.errors.some((e) => e.includes("Allow header")));
  assert.ok(legacy303.errors.some((e) => e.includes("Set-Cookie")));
});

test("evaluateRetiredAliasProbe accepts non-200 or network error and rejects HTTP 200", () => {
  assert.equal(
    evaluateRetiredAliasProbe(DEFAULT_RETIRED_ALIAS_URL, { status: 404 }).ok,
    true,
  );
  assert.equal(
    evaluateRetiredAliasProbe(DEFAULT_RETIRED_ALIAS_URL, {
      error: new TypeError("fetch failed"),
    }).ok,
    true,
  );
  const active = evaluateRetiredAliasProbe(DEFAULT_RETIRED_ALIAS_URL, {
    status: 200,
  });
  assert.equal(active.ok, false);
  assert.ok(active.errors[0].includes("HTTP 200"));
});

test("evaluateSupabaseUriAllowList passes when only production /signin is allowed and fails if migration alias remains", () => {
  const clean = evaluateSupabaseUriAllowList({
    uri_allow_list: "https://oucop-2029.app/signin",
  });
  assert.equal(clean.ok, true, `Unexpected errors: ${clean.errors.join("; ")}`);

  const stale = evaluateSupabaseUriAllowList({
    uri_allow_list:
      "https://oucop-2029.app/signin,https://migration-oucop-2029.jacobalmeida200211.workers.dev/signin",
  });
  assert.equal(stale.ok, false);
  assert.ok(stale.errors.some((e) => e.includes("migration-oucop-2029")));

  const missingProd = evaluateSupabaseUriAllowList({
    uri_allow_list: "",
  });
  assert.equal(missingProd.ok, false);
  assert.ok(missingProd.errors.some((e) => e.includes("https://oucop-2029.app/signin")));
});

test("deploy-production helpers extract Worker Version ID and detect schema credentials", () => {
  const sampleOutput = `
Total Upload: 1234.56 KiB / gzip: 345.67 KiB
Worker Startup Time: 12 ms
Uploaded oucop-2029 (1.23 sec)
Worker Version ID: 12345678-90ab-cdef-1234-567890abcdef
`;
  assert.equal(
    extractWorkerVersionId(sampleOutput),
    "12345678-90ab-cdef-1234-567890abcdef",
  );
  assert.equal(extractWorkerVersionId("no version here"), null);

  assert.equal(hasSchemaParityCredentials({}), false);
  assert.equal(hasSchemaParityCredentials({ DATABASE_URL: "postgres://x" }), true);
  assert.equal(
    hasSchemaParityCredentials({
      SUPABASE_PROJECT_REF: "yeixenfglbqgzbyxfsoe",
      SUPABASE_DB_PASSWORD: "secret",
    }),
    true,
  );
  assert.deepEqual(
    parseDeployArgs(["--dry-run", "--skip-schema-parity", "--base-url=https://oucop-2029.app/"], {}),
    {
      dryRun: true,
      skipSchemaParity: true,
      baseUrl: "https://oucop-2029.app",
    },
  );
});

test("CLI runs read-only parity checks end-to-end against mock production, alias, and Supabase servers without leaking secrets", async () => {
  let aliasStatus = 404;
  let signoutStatus = 405;
  let allowList = "";
  const secretToken = "sbp_secret_parity_token_never_log";
  const workerVersionId = "f0e1d2c3-4444-4555-8666-777788889999";

  const prodServer = http.createServer((req, res) => {
    const baseHeaders = {
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; frame-ancestors 'none'",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "strict-origin-when-cross-origin",
      "X-App-Version": "468c295",
      "X-Worker-Version": workerVersionId,
    };
    if (req.url === "/signout") {
      res.writeHead(signoutStatus, {
        ...baseHeaders,
        ...(signoutStatus === 405 ? { Allow: "POST" } : { Location: "/" }),
      });
      res.end();
      return;
    }
    if (req.url === "/api/session") {
      res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json" });
      res.end(JSON.stringify({ signedIn: false }));
      return;
    }
    res.writeHead(200, { ...baseHeaders, "Content-Type": "text/html" });
    res.end("<!doctype html><html></html>");
  });

  const aliasServer = http.createServer((_req, res) => {
    res.writeHead(aliasStatus, { "Content-Type": "text/plain" });
    res.end(aliasStatus === 200 ? "active" : "not found");
  });

  const supabaseServer = http.createServer((req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(req.headers.authorization, `Bearer ${secretToken}`);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        uri_allow_list: allowList,
        smtp_pass: "super_secret_smtp_pass",
      }),
    );
  });

  await Promise.all([
    new Promise((resolve) => prodServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => aliasServer.listen(0, "127.0.0.1", resolve)),
    new Promise((resolve) => supabaseServer.listen(0, "127.0.0.1", resolve)),
  ]);

  const prodBase = `http://127.0.0.1:${prodServer.address().port}`;
  const aliasBase = `http://127.0.0.1:${aliasServer.address().port}`;
  const supabaseBase = `http://127.0.0.1:${supabaseServer.address().port}`;
  allowList = `${prodBase}/signin`;

  try {
    // 1. Clean parity passes
    const passRun = await runCli(
      [
        `--base-url=${prodBase}`,
        `--retired-alias-url=${aliasBase}`,
        `--api-base-url=${supabaseBase}`,
        "--expected-app-version=468c29506034db82e3a8e51755d6ca9569dd1a9f",
        `--expected-worker-version=${workerVersionId}`,
        "--project-ref=yeixenfglbqgzbyxfsoe",
      ],
      {
        ...process.env,
        SUPABASE_ACCESS_TOKEN: secretToken,
      },
    );
    assert.equal(passRun.status, 0, `Expected exit 0, stderr: ${passRun.stderr}`);
    assert.ok(passRun.stdout.includes("Worker parity OK"));
    assert.equal(`${passRun.stdout}\n${passRun.stderr}`.includes(secretToken), false);
    assert.equal(`${passRun.stdout}\n${passRun.stderr}`.includes("super_secret_smtp_pass"), false);

    // 2. Active alias + 303 signout + stale allowList fails
    aliasStatus = 200;
    signoutStatus = 303;
    allowList = `${prodBase}/signin,${aliasBase}/signin`;
    const failRun = await runCli(
      [
        `--base-url=${prodBase}`,
        `--retired-alias-url=${aliasBase}`,
        `--api-base-url=${supabaseBase}`,
        "--expected-app-version=468c295",
        `--expected-worker-version=${workerVersionId}`,
        "--project-ref=yeixenfglbqgzbyxfsoe",
      ],
      {
        ...process.env,
        SUPABASE_ACCESS_TOKEN: secretToken,
      },
    );
    assert.notEqual(failRun.status, 0);
    assert.ok(failRun.stderr.includes("expected HTTP 405"));
    assert.ok(failRun.stderr.includes("still responds with HTTP 200"));
    assert.ok(failRun.stderr.includes("still contains retired migration alias"));
    assert.equal(`${failRun.stdout}\n${failRun.stderr}`.includes(secretToken), false);
  } finally {
    await Promise.all([
      new Promise((resolve) => prodServer.close(() => resolve())),
      new Promise((resolve) => aliasServer.close(() => resolve())),
      new Promise((resolve) => supabaseServer.close(() => resolve())),
    ]);
  }
});
