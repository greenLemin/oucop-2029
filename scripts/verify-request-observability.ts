import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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
import { errorResponse, FinalsError, json } from "../lib/finals/db";
import { runStorageGc } from "../lib/storage-gc";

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

// 2. worker/index.ts has no raw console.* calls and preserves HTTP 101 passthrough
{
  const workerSource = readFileSync(resolve(root, "worker/index.ts"), "utf8");
  assert.doesNotMatch(
    workerSource,
    /\bconsole\.(?:log|warn|error)\s*\(/,
    "worker/index.ts must use structured logger instead of raw console.*",
  );
  assert.match(
    workerSource,
    /if\s*\(\s*response\.status\s*===\s*101\s*\)\s*return\s+response;/,
    "withSecurityHeaders must preserve HTTP 101 WebSocket passthrough",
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

console.log(
  "All request context, X-Request-Id sanitization, structured JSON logger, finals db, and cron GC observability assertions passed.",
);
