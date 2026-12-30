import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { relative, resolve } from "node:path";
import { env } from "cloudflare:workers";
import {
  getCronTelemetry,
  getRequestId,
  getRequestTelemetry,
  REQUEST_ID_HEADER,
  resolveRequestId,
  runWithCronTelemetry,
  runWithRequestTelemetry,
  sanitizeCfRay,
} from "../lib/worker-context";
import {
  createStorageGcLogger,
  formatLogLine,
  logError,
  logInfo,
  logWarn,
} from "../lib/observability/logger";
import { runStorageGc } from "../lib/storage-gc";
import { AUTH_OUTAGE_ERROR_MESSAGE, AUTH_OUTAGE_HEADER } from "../lib/auth-outage";

type TestHeadersGlobal = typeof globalThis & {
  __observabilityTestHeaders?: Record<string, string>;
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/headers") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export async function headers() {
              return new Headers(globalThis.__observabilityTestHeaders ?? {});
            }`,
          ),
        shortCircuit: true,
      };
    }
    if (specifier === "next/navigation") {
      return {
        url:
          "data:text/javascript," +
          encodeURIComponent(
            `export function redirect(url) { throw new Error("redirect:" + url); }`,
          ),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { errorResponse, FinalsError, json } = await import("../lib/finals/db");

const root = resolve(import.meta.dirname, "..");
const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function captureConsole<T>(fn: () => T): {
  result: T;
  logs: string[];
  warns: string[];
  errors: string[];
} {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    const result = fn();
    return { result, logs, warns, errors };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

async function captureConsoleAsync<T>(fn: () => Promise<T>): Promise<{
  result: T;
  logs: string[];
  warns: string[];
  errors: string[];
}> {
  const logs: string[] = [];
  const warns: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  try {
    const result = await fn();
    return { result, logs, warns, errors };
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
  }
}

// 1. wrangler.jsonc enables Cloudflare Workers Logs observability
{
  const raw = readFileSync(resolve(root, "wrangler.jsonc"), "utf8");
  const parsed = JSON.parse(raw) as {
    observability?: { enabled?: boolean; head_sampling_rate?: number };
  };
  assert.equal(
    parsed.observability?.enabled,
    true,
    "wrangler.jsonc must set observability.enabled = true",
  );
  assert.equal(
    parsed.observability?.head_sampling_rate,
    1,
    "wrangler.jsonc must set observability.head_sampling_rate = 1",
  );
}

// 2. Server modules across app/, db/, lib/, worker/ have no raw console.* calls
// (excluding lib/observability/logger.ts and client-only "use client" modules)
// and worker/index.ts preserves HTTP 101 passthrough
{
  const workerSource = readFileSync(resolve(root, "worker/index.ts"), "utf8");
  assert.match(
    workerSource,
    /if\s*\(\s*response\.status\s*===\s*101\s*\)\s*return\s+response;/,
    "withSecurityHeaders must preserve HTTP 101 WebSocket passthrough",
  );

  const RAW_CONSOLE_RE = /\bconsole\.(?:log|info|warn|error)\s*\(|\bconsole\s*\[/;
  const USE_CLIENT_RE = /^\s*["']use client["']\s*;?/;
  const SOURCE_EXT_RE = /\.(?:ts|tsx|js|mjs)$/;
  const SCAN_ROOTS = ["app", "db", "lib", "worker"];
  const ALLOWED_LOGGER_FILE = "lib/observability/logger.ts";

  function collectSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...collectSourceFiles(full));
      } else if (SOURCE_EXT_RE.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  const violations: string[] = [];
  for (const dirName of SCAN_ROOTS) {
    for (const filePath of collectSourceFiles(resolve(root, dirName))) {
      const rel = relative(root, filePath).replaceAll("\\", "/");
      if (rel === ALLOWED_LOGGER_FILE) continue;
      const content = readFileSync(filePath, "utf8");
      if (USE_CLIENT_RE.test(content)) continue;
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (RAW_CONSOLE_RE.test(lines[i])) {
          violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
        }
      }
    }
  }
  assert.equal(
    violations.length,
    0,
    `Raw console.* calls are forbidden in server modules; use lib/observability/logger.ts instead:\n${violations.join("\n")}`,
  );
}

// 3. Inbound X-Request-Id and cf-ray sanitization
{
  assert.equal(resolveRequestId("req-123_abc.456"), "req-123_abc.456");
  assert.equal(resolveRequestId("  A-Za-z0-9._-  "), "A-Za-z0-9._-");
  const maxLen = "a".repeat(64);
  assert.equal(resolveRequestId(maxLen), maxLen);

  for (const invalid of [
    null,
    undefined,
    "",
    "   ",
    "a".repeat(65),
    "has space",
    "bad\r\ninjection",
    "bad/slash",
    "bad:colon",
    "<script>alert(1)</script>",
    "user@example.com",
  ]) {
    const generated = resolveRequestId(invalid);
    assert.match(
      generated,
      UUID_V4_RE,
      `invalid X-Request-Id "${String(invalid)}" must fall back to UUID v4, got "${generated}"`,
    );
  }

  assert.equal(sanitizeCfRay("a70d3db62da6f689-CMH"), "a70d3db62da6f689-CMH");
  assert.equal(sanitizeCfRay("  a70d3db62da6f689-CMH  "), "a70d3db62da6f689-CMH");
  assert.equal(sanitizeCfRay(null), undefined);
  assert.equal(sanitizeCfRay(""), undefined);
  assert.equal(sanitizeCfRay("bad ray\nvalue"), undefined);
}

// 4. Safe fallback outside Worker request/cron contexts
{
  assert.equal(getRequestTelemetry(), undefined);
  assert.equal(getRequestId(), undefined);
  assert.equal(getCronTelemetry(), undefined);

  const outsideRes = json({ ok: true }, 200);
  assert.equal(outsideRes.status, 200);
  assert.equal(outsideRes.headers.get(REQUEST_ID_HEADER), null);
  assert.equal(outsideRes.headers.get("Cache-Control"), "private, no-store");
}

// 5. AsyncLocalStorage isolation across concurrent async requests
async function testConcurrentIsolation() {
  const results = await Promise.all(
    [
      { requestId: "req-alpha-1", cfRay: "ray-alpha-CMH", route: "/api/session", delayMs: 25 },
      { requestId: "req-beta-2", cfRay: "ray-beta-DFW", route: "/api/finals/pda", delayMs: 5 },
      { requestId: "req-gamma-3", cfRay: "ray-gamma-ORD", route: "/signin", delayMs: 15 },
    ].map((spec) =>
      runWithRequestTelemetry(
        {
          requestId: spec.requestId,
          cfRay: spec.cfRay,
          method: "GET",
          route: spec.route,
          startedAtMs: Date.now(),
        },
        async () => {
          await new Promise((r) => setTimeout(r, spec.delayMs));
          const activeId = getRequestId();
          const line = formatLogLine("info", "concurrent_probe", { status: 200 });
          const parsed = JSON.parse(line) as Record<string, unknown>;
          return { spec, activeId, parsed };
        },
      ),
    ),
  );

  for (const { spec, activeId, parsed } of results) {
    assert.equal(activeId, spec.requestId);
    assert.equal(parsed.requestId, spec.requestId);
    assert.equal(parsed.cfRay, spec.cfRay);
    assert.equal(parsed.route, spec.route);
    assert.equal(parsed.method, "GET");
    assert.equal(parsed.event, "concurrent_probe");
  }
}

// 6. Structured JSON logger levels + zero PII leakage
{
  const fakeJwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEyMyJ9.signaturepart12345";
  const captured = captureConsole(() =>
    runWithRequestTelemetry(
      {
        requestId: "req-pii-test",
        cfRay: "a70d3db62da6f689-CMH",
        method: "POST",
        route: "/signin",
        startedAtMs: Date.now(),
      },
      () => {
        logInfo("pii_check_info", {
          email: "student@ou.edu",
          password: "SuperSecretPassword123!",
          cookie: "oucop_access=secret-access; oucop_refresh=secret-refresh",
          authorization: `Bearer ${fakeJwt}`,
          rawBody: "email=student@ou.edu&password=SuperSecretPassword123!",
          nested: {
            accessToken: fakeJwt,
            apiKey: "sb_secret_key_value",
            note: `Failed for student@ou.edu with Bearer ${fakeJwt} and oucop_refresh=tok999`,
          },
          chatUploadSessionsDeleted: 4,
          status: 200,
        });
        logWarn("pii_check_warn", { status: 400 });
        logError("pii_check_error", { status: 503 });
      },
    ),
  );

  assert.equal(captured.logs.length, 1);
  assert.equal(captured.warns.length, 1);
  assert.equal(captured.errors.length, 1);

  const infoLine = captured.logs[0];
  assert.ok(!infoLine.includes("\n"), "log line must be single-line JSON");
  for (const forbidden of [
    "student@ou.edu",
    "SuperSecretPassword123!",
    "secret-access",
    "secret-refresh",
    fakeJwt,
    "sb_secret_key_value",
    "tok999",
  ]) {
    assert.ok(
      !infoLine.includes(forbidden),
      `structured log must not leak sensitive value: ${forbidden}`,
    );
  }
  const infoParsed = JSON.parse(infoLine) as Record<string, unknown>;
  assert.equal(infoParsed.level, "info");
  assert.equal(infoParsed.event, "pii_check_info");
  assert.equal(infoParsed.requestId, "req-pii-test");
  assert.equal(infoParsed.cfRay, "a70d3db62da6f689-CMH");
  assert.equal(infoParsed.method, "POST");
  assert.equal(infoParsed.route, "/signin");
  assert.equal(infoParsed.chatUploadSessionsDeleted, 4);
  assert.equal(infoParsed.email, "[REDACTED]");
  assert.equal(infoParsed.password, "[REDACTED]");
  assert.equal(infoParsed.cookie, "[REDACTED]");
  assert.equal(infoParsed.rawBody, "[REDACTED]");
}

// 7. lib/finals/db.ts json() and errorResponse() header propagation & structured logging
async function testFinalsDbHelpers() {
  const captured = captureConsole(() =>
    runWithRequestTelemetry(
      {
        requestId: "req-finals-123",
        cfRay: "ray-finals-CMH",
        method: "POST",
        route: "/api/finals/pda/study",
        startedAtMs: Date.now(),
      },
      () => {
        const okRes = json({ ok: true }, 201);
        const warnRes = errorResponse(
          new FinalsError("Too many requests", 429, { "Retry-After": "45" }),
        );
        const errFinalsRes = errorResponse(new FinalsError("Upstream timeout", 504));
        const unexpectedRes = errorResponse(
          new TypeError("db failed for secret@ou.edu"),
        );
        return { okRes, warnRes, errFinalsRes, unexpectedRes };
      },
    ),
  );

  const { okRes, warnRes, errFinalsRes, unexpectedRes } = captured.result;

  // json()
  assert.equal(okRes.status, 201);
  assert.equal(okRes.headers.get(REQUEST_ID_HEADER), "req-finals-123");
  assert.equal(okRes.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await okRes.json(), { ok: true });

  // 4xx FinalsError -> warn log + preserved status/body/custom headers
  assert.equal(warnRes.status, 429);
  assert.equal(warnRes.headers.get(REQUEST_ID_HEADER), "req-finals-123");
  assert.equal(warnRes.headers.get("Retry-After"), "45");
  assert.deepEqual(await warnRes.json(), { error: "Too many requests" });
  assert.equal(captured.warns.length, 1);
  const warnLog = JSON.parse(captured.warns[0]) as Record<string, unknown>;
  assert.equal(warnLog.level, "warn");
  assert.equal(warnLog.event, "finals_request_error");
  assert.equal(warnLog.status, 429);
  assert.equal(warnLog.errorName, "Error");
  assert.equal(warnLog.requestId, "req-finals-123");
  assert.equal(warnLog.cfRay, "ray-finals-CMH");
  assert.equal(warnLog.method, "POST");
  assert.equal(warnLog.route, "/api/finals/pda/study");

  // 5xx FinalsError + unexpected 503 -> error logs
  assert.equal(errFinalsRes.status, 504);
  assert.equal(errFinalsRes.headers.get(REQUEST_ID_HEADER), "req-finals-123");
  assert.equal(unexpectedRes.status, 503);
  assert.equal(unexpectedRes.headers.get(REQUEST_ID_HEADER), "req-finals-123");
  assert.deepEqual(await unexpectedRes.json(), {
    error: "This request couldn’t be completed. Please try again.",
  });

  assert.equal(captured.errors.length, 2);
  const err504 = JSON.parse(captured.errors[0]) as Record<string, unknown>;
  assert.equal(err504.level, "error");
  assert.equal(err504.status, 504);
  assert.equal(err504.requestId, "req-finals-123");

  assert.ok(
    !captured.errors[1].includes("secret@ou.edu"),
    "unexpected error log must not leak raw error message PII",
  );
  const err503 = JSON.parse(captured.errors[1]) as Record<string, unknown>;
  assert.equal(err503.level, "error");
  assert.equal(err503.event, "finals_request_error");
  assert.equal(err503.status, 503);
  assert.equal(err503.errorName, "TypeError");
  assert.equal(err503.requestId, "req-finals-123");
  assert.equal(err503.cfRay, "ray-finals-CMH");
  assert.equal(err503.method, "POST");
  assert.equal(err503.route, "/api/finals/pda/study");

  // 7b. Enriched errorResponse metadata extraction + PII redaction
  const fakeJwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTk5OSJ9.sigpart987654321";
  const dbErr = Object.assign(
    new Error(`relation missing for student@ou.edu Bearer ${fakeJwt}`),
    {
      code: "42P01",
      status: 502,
      cause: Object.assign(
        new RangeError("socket closed for private@ou.edu"),
        { code: "ECONNRESET" },
      ),
    },
  );
  const finalsWithCause = new FinalsError("Upstream unavailable", 503);
  (finalsWithCause as unknown as { cause?: unknown; code?: string }).cause = {
    name: "UpstreamTimeoutError",
    code: `timeout for leak@ou.edu ${fakeJwt}`,
    status: 504,
  };
  (finalsWithCause as unknown as { code?: string }).code = "upstream_timeout";

  const enrichedCaptured = captureConsole(() =>
    runWithRequestTelemetry(
      {
        requestId: "req-enriched-456",
        cfRay: "ray-enriched-DFW",
        method: "POST",
        route: "/api/finals/pda/attempts",
        startedAtMs: Date.now(),
      },
      () => {
        const res1 = errorResponse(dbErr);
        const res2 = errorResponse(finalsWithCause);
        logWarn("upstream_provider_probe", {
          requestId: "upstream-provider-req-999",
          status: 502,
        });
        return { res1, res2 };
      },
    ),
  );

  assert.equal(enrichedCaptured.result.res1.status, 503);
  assert.equal(enrichedCaptured.result.res2.status, 503);
  assert.equal(enrichedCaptured.errors.length, 2);

  for (const forbidden of ["student@ou.edu", "private@ou.edu", "leak@ou.edu", fakeJwt]) {
    assert.ok(
      !enrichedCaptured.errors[0].includes(forbidden),
      `unexpected error log must not leak ${forbidden}`,
    );
    assert.ok(
      !enrichedCaptured.errors[1].includes(forbidden),
      `finals error log must not leak ${forbidden}`,
    );
  }

  const dbErrLog = JSON.parse(enrichedCaptured.errors[0]) as Record<string, unknown>;
  assert.equal(dbErrLog.event, "finals_request_error");
  assert.equal(dbErrLog.errorKind, "unexpected_error");
  assert.equal(dbErrLog.errorCode, "42P01");
  assert.equal(dbErrLog.upstreamStatus, 502);
  assert.equal(dbErrLog.causeName, "RangeError");
  assert.equal(dbErrLog.causeCode, "ECONNRESET");
  assert.equal(dbErrLog.requestId, "req-enriched-456");
  assert.equal(dbErrLog.cfRay, "ray-enriched-DFW");
  assert.equal("message" in dbErrLog, false);
  assert.equal("stack" in dbErrLog, false);

  const finalsCauseLog = JSON.parse(enrichedCaptured.errors[1]) as Record<string, unknown>;
  assert.equal(finalsCauseLog.event, "finals_request_error");
  assert.equal(finalsCauseLog.errorKind, "finals_error");
  assert.equal(finalsCauseLog.errorCode, "upstream_timeout");
  assert.equal(finalsCauseLog.upstreamStatus, 504);
  assert.equal(finalsCauseLog.causeName, "UpstreamTimeoutError");
  assert.equal(typeof finalsCauseLog.causeCode, "string");
  assert.ok(
    String(finalsCauseLog.causeCode).includes("[REDACTED]"),
    "sensitive tokens in causeCode must be redacted via sanitizeValue",
  );

  // Worker requestId must never be overwritten by an upstream provider requestId field
  assert.equal(enrichedCaptured.warns.length, 1);
  const upstreamProbeLog = JSON.parse(enrichedCaptured.warns[0]) as Record<string, unknown>;
  assert.equal(upstreamProbeLog.requestId, "req-enriched-456");
  assert.equal(upstreamProbeLog.upstreamRequestId, "upstream-provider-req-999");
}

// 9. app/account.ts & app/api/session/route.ts correlated outage/error/exception logging
async function testAccountAndSessionTelemetry() {
  const { getAccountStatus } = await import("../app/account");
  const { GET: sessionGET } = await import("../app/api/session/route");

  const mutableEnv = env as unknown as Record<string, unknown>;
  const origSupabaseUrl = mutableEnv.SUPABASE_URL;
  const origSupabaseSecret = mutableEnv.SUPABASE_SECRET_KEY;
  const origSupabasePub = mutableEnv.SUPABASE_PUBLISHABLE_KEY;
  const origFetch = globalThis.fetch;
  const testGlobal = globalThis as TestHeadersGlobal;

  mutableEnv.SUPABASE_URL = "https://supabase.test";
  mutableEnv.SUPABASE_SECRET_KEY = "test-secret-key";
  mutableEnv.SUPABASE_PUBLISHABLE_KEY = "test-publishable-key";

  const fakeAccessJwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzdHVkZW50LTEifQ.sigvalue12345678";

  try {
    // 9a. Propagated refresh outage header without access cookie -> account_auth_outage warn + HTTP 503
    testGlobal.__observabilityTestHeaders = {
      [AUTH_OUTAGE_HEADER]: "1",
    };
    const refreshCaptured = await captureConsoleAsync(() =>
      runWithRequestTelemetry(
        {
          requestId: "req-auth-refresh-1",
          cfRay: "ray-auth-CMH",
          method: "GET",
          route: "/api/session",
          startedAtMs: Date.now(),
        },
        () => sessionGET(),
      ),
    );
    assert.equal(refreshCaptured.result.status, 503);
    assert.equal(
      refreshCaptured.result.headers.get(REQUEST_ID_HEADER),
      "req-auth-refresh-1",
    );
    assert.deepEqual(await refreshCaptured.result.json(), {
      error: AUTH_OUTAGE_ERROR_MESSAGE,
    });
    const refreshWarns = refreshCaptured.warns.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    assert.ok(
      refreshWarns.some(
        (entry) =>
          entry.event === "account_auth_outage" &&
          entry.reason === "refresh_header" &&
          entry.outage === true &&
          entry.requestId === "req-auth-refresh-1" &&
          entry.cfRay === "ray-auth-CMH" &&
          entry.route === "/api/session",
      ),
      "app/account.ts must emit correlated account_auth_outage warning on AUTH_OUTAGE_HEADER",
    );
    assert.ok(
      refreshWarns.some(
        (entry) =>
          entry.event === "account_auth_outage" &&
          entry.source === "api_session" &&
          entry.outage === true &&
          entry.requestId === "req-auth-refresh-1" &&
          entry.cfRay === "ray-auth-CMH",
      ),
      "app/api/session/route.ts must emit correlated account_auth_outage warning when authUnavailable is true",
    );

    // 9b. Upstream Auth API 503 outage -> account_auth_error error + api_session warn, zero token leakage
    testGlobal.__observabilityTestHeaders = {
      cookie: `oucop_access=${fakeAccessJwt}`,
    };
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ msg: "service unavailable for student@ou.edu" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const apiErrCaptured = await captureConsoleAsync(() =>
      runWithRequestTelemetry(
        {
          requestId: "req-auth-503-2",
          cfRay: "ray-auth-DFW",
          method: "GET",
          route: "/api/session",
          startedAtMs: Date.now(),
        },
        () => sessionGET(),
      ),
    );
    assert.equal(apiErrCaptured.result.status, 503);
    assert.deepEqual(await apiErrCaptured.result.json(), {
      error: AUTH_OUTAGE_ERROR_MESSAGE,
    });
    const allApiErrLines = [...apiErrCaptured.errors, ...apiErrCaptured.warns].join("\n");
    assert.ok(!allApiErrLines.includes(fakeAccessJwt), "must not leak access JWT");
    assert.ok(!allApiErrLines.includes("student@ou.edu"), "must not leak email");
    const authErrRecord = apiErrCaptured.errors
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.event === "account_auth_error");
    assert.ok(authErrRecord, "expected correlated account_auth_error log");
    assert.equal(authErrRecord.outage, true);
    assert.equal(authErrRecord.requestId, "req-auth-503-2");
    assert.equal(authErrRecord.cfRay, "ray-auth-DFW");
    assert.equal(authErrRecord.route, "/api/session");

    // 9c. Thrown Auth exception -> account_auth_exception error, zero token/email leakage
    const { database } = await import("../db");
    const authClient = database().auth;
    const origGetUser = authClient.getUser.bind(authClient);
    authClient.getUser = (async () => {
      throw new TypeError(`fetch failed for student@ou.edu Bearer ${fakeAccessJwt}`);
    }) as typeof authClient.getUser;

    let excCaptured: Awaited<ReturnType<typeof captureConsoleAsync<Awaited<ReturnType<typeof getAccountStatus>>>>>;
    try {
      excCaptured = await captureConsoleAsync(() =>
        runWithRequestTelemetry(
          {
            requestId: "req-auth-exc-3",
            cfRay: "ray-auth-ORD",
            method: "GET",
            route: "/api/session",
            startedAtMs: Date.now(),
          },
          () => getAccountStatus(),
        ),
      );
    } finally {
      authClient.getUser = origGetUser;
    }
    assert.deepEqual(excCaptured.result, { user: null, authUnavailable: true });
    const excAllLines = excCaptured.errors.join("\n");
    assert.ok(!excAllLines.includes(fakeAccessJwt), "must not leak JWT on exception");
    assert.ok(!excAllLines.includes("student@ou.edu"), "must not leak email on exception");
    const excRecord = excCaptured.errors
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry.event === "account_auth_exception");
    assert.ok(excRecord, "expected correlated account_auth_exception log");
    assert.equal(excRecord.name, "TypeError");
    assert.equal(excRecord.outage, true);
    assert.equal(excRecord.requestId, "req-auth-exc-3");
    assert.equal(excRecord.cfRay, "ray-auth-ORD");
    assert.equal(excRecord.route, "/api/session");
  } finally {
    delete testGlobal.__observabilityTestHeaders;
    globalThis.fetch = origFetch;
    mutableEnv.SUPABASE_URL = origSupabaseUrl;
    mutableEnv.SUPABASE_SECRET_KEY = origSupabaseSecret;
    mutableEnv.SUPABASE_PUBLISHABLE_KEY = origSupabasePub;
  }
}

// 8. Cron runWithCronTelemetry + createStorageGcLogger with runStorageGc
async function testCronStorageGcLogger() {
  const runId = "cron-run-0001";
  const cron = "0 * * * *";

  const emptyQuery = {
    select: () => emptyQuery,
    lt: () => emptyQuery,
    in: () => emptyQuery,
    order: () => emptyQuery,
    limit: () => Promise.resolve({ data: [], error: null }),
  };
  const fakeDb = {
    from: () => emptyQuery,
  } as unknown as Parameters<typeof runStorageGc>[0]["db"];

  const fakeBucket = {
    list: async () => ({ objects: [], truncated: false }),
    delete: async () => undefined,
  } as unknown as Parameters<typeof runStorageGc>[0]["bucket"];

  const captured = await captureConsoleAsync(() =>
    runWithCronTelemetry({ runId, cron, startedAtMs: Date.now() }, () =>
      runStorageGc(
        {
          db: fakeDb,
          bucket: fakeBucket,
          sweepExpiredAiAdmissions: async () => {
            throw new RangeError("simulated rpc failure");
          },
        },
        {
          cron,
          dryRun: true,
          logger: createStorageGcLogger(),
        },
      ),
    ),
  );

  assert.ok(captured.errors.length >= 1, "expected at least one step error log");
  assert.ok(captured.logs.length >= 1, "expected storage_gc_summary info log");

  for (const line of [...captured.errors, ...captured.warns, ...captured.logs]) {
    assert.ok(!line.includes("\n"), "GC log line must be single-line JSON");
    const parsed = JSON.parse(line) as Record<string, unknown>;
    assert.equal(parsed.runId, runId, "every GC log line must include runId");
    assert.equal(parsed.cron, cron, "every GC log line must include cron");
  }

  const summaryLog = captured.logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((entry) => entry.event === "storage_gc_summary");
  assert.ok(summaryLog, "expected storage_gc_summary JSON event");
  assert.equal(summaryLog.runId, runId);
  assert.equal(summaryLog.cron, cron);
  assert.equal(summaryLog.dryRun, true);
}

await testConcurrentIsolation();
await testFinalsDbHelpers();
await testCronStorageGcLogger();
await testAccountAndSessionTelemetry();

console.log(
  "All request context, X-Request-Id sanitization, structured JSON logger, finals db, and cron GC observability assertions passed.",
);
