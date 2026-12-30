import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Breadcrumb, ErrorEvent } from "@sentry/cloudflare";
import {
  createWorkerSentryOptions,
  isSentryEnabled,
  resolveSentryRelease,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  shouldEmitStorageGcCheckIn,
  STORAGE_GC_HOURLY_CRON,
  STORAGE_GC_HOURLY_MONITOR_SLUG,
  withStorageGcCronCheckIn,
  type CaptureCheckInFn,
} from "../lib/observability/sentry";
import {
  runWithCronTelemetry,
  runWithRequestTelemetry,
} from "../lib/worker-context";

const root = resolve(import.meta.dirname, "..");

// 1. wrangler.jsonc remains valid strict JSON and declares CF_VERSION_METADATA
{
  const wrangler = JSON.parse(
    readFileSync(resolve(root, "wrangler.jsonc"), "utf8"),
  ) as {
    version_metadata?: { binding?: string };
    compatibility_flags?: string[];
  };
  assert.equal(
    wrangler.version_metadata?.binding,
    "CF_VERSION_METADATA",
    "wrangler.jsonc must declare CF_VERSION_METADATA version_metadata binding",
  );
  assert.ok(
    wrangler.compatibility_flags?.includes("nodejs_compat"),
    "wrangler.jsonc must retain nodejs_compat compatibility flag",
  );
}

// 2. worker/index.ts wraps default export with withSentry and uses hourly cron check-ins
{
  const workerSource = readFileSync(resolve(root, "worker/index.ts"), "utf8");
  assert.match(
    workerSource,
    /export default withSentry\(createWorkerSentryOptions,\s*worker\);/,
    "worker/index.ts must wrap default export with withSentry(createWorkerSentryOptions, worker)",
  );
  assert.match(
    workerSource,
    /attachSentryRequestContext\(env\)/,
    "worker/index.ts fetch handler must attach Sentry request context",
  );
  assert.match(
    workerSource,
    /withStorageGcCronCheckIn\(/,
    "worker/index.ts scheduled handler must wrap storage GC with withStorageGcCronCheckIn",
  );
}

// 3. No-op configuration when SENTRY_DSN is absent, empty, or whitespace
{
  for (const env of [
    undefined,
    {},
    { SENTRY_DSN: "" },
    { SENTRY_DSN: "   " },
  ]) {
    assert.equal(isSentryEnabled(env), false);
    const opts = createWorkerSentryOptions(env);
    assert.equal(opts.enabled, false);
    assert.equal(opts.dsn, undefined);
    assert.equal(opts.dataCollection?.userInfo, false);
    assert.equal(opts.dataCollection?.cookies, false);
    assert.equal(opts.dataCollection?.httpHeaders, false);
    assert.deepEqual(opts.dataCollection?.httpBodies, []);
    assert.equal(opts.dataCollection?.urlQueryParams, false);
    assert.equal(opts.tracesSampleRate, 0);
  }
}

// 4. Enabled configuration and release precedence (SENTRY_RELEASE > CF_VERSION_METADATA.id)
{
  const dsn = "https://public@o123.ingest.us.sentry.io/4512677644140545";
  const withVersionMeta = createWorkerSentryOptions({
    SENTRY_DSN: `  ${dsn}  `,
    SENTRY_ENVIRONMENT: "production",
    CF_VERSION_METADATA: { id: "cf-ver-123", tag: "", timestamp: "2026-12-28T00:00:00Z" },
  });
  assert.equal(withVersionMeta.enabled, true);
  assert.equal(withVersionMeta.dsn, dsn);
  assert.equal(withVersionMeta.environment, "production");
  assert.equal(withVersionMeta.release, "cf-ver-123");
  assert.equal(withVersionMeta.dataCollection?.userInfo, false);
  assert.equal(withVersionMeta.dataCollection?.cookies, false);
  assert.equal(withVersionMeta.dataCollection?.httpHeaders, false);
  assert.deepEqual(withVersionMeta.dataCollection?.httpBodies, []);
  assert.equal(withVersionMeta.dataCollection?.urlQueryParams, false);
  assert.equal(withVersionMeta.tracesSampleRate, 0);
  assert.equal(typeof withVersionMeta.beforeSend, "function");
  assert.equal(typeof withVersionMeta.beforeBreadcrumb, "function");

  assert.equal(
    resolveSentryRelease({
      SENTRY_RELEASE: "oucop-2029@abc1234",
      CF_VERSION_METADATA: { id: "cf-ver-123", tag: "", timestamp: "2026-12-28T00:00:00Z" },
    }),
    "oucop-2029@abc1234",
    "SENTRY_RELEASE must take precedence over CF_VERSION_METADATA.id",
  );
}

// 5. Strict beforeSend PII, credential, cookie, signed URL, request body, and study content scrubbing
{
  const fakeJwt =
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzdHVkZW50LTQyIn0.signaturepart98765";
  const signedUrl =
    "https://r2.example.com/pdfs/pda.pdf?X-Amz-Signature=deadbeef1234&X-Amz-Credential=AKIASECRET&page=4";

  const rawEvent: ErrorEvent = {
    type: undefined,
    message: `Auth failed for student@ou.edu with Bearer ${fakeJwt} and oucop_access=secret-access-val; oucop_refresh=secret-refresh-val at ${signedUrl}`,
    user: {
      id: "student-42",
      email: "student@ou.edu",
      ip_address: "203.0.113.99",
    },
    request: {
      url: signedUrl,
      method: "POST",
      query_string: "token=secret-query-token&course=pda&email=student@ou.edu",
      cookies: {
        oucop_access: "secret-access-val",
        oucop_refresh: "secret-refresh-val",
      },
      headers: {
        authorization: `Bearer ${fakeJwt}`,
        cookie: "oucop_access=secret-access-val; oucop_refresh=secret-refresh-val",
        "x-supabase-api-key": "sb_secret_key_xyz",
        "cf-connecting-ip": "203.0.113.99",
        "x-forwarded-for": "203.0.113.99",
        "content-type": "application/json",
      },
      data: JSON.stringify({
        email: "student@ou.edu",
        password: "SuperSecretPassword!",
        studentAnswer: "B: Atorvastatin inhibits HMG-CoA reductase",
      }),
    },
    exception: {
      values: [
        {
          type: "Error",
          value: `Failed for student@ou.edu with ${fakeJwt} and oucop_refresh=secret-refresh-val`,
        },
      ],
    },
    extra: {
      studentAnswer: "B: Atorvastatin inhibits HMG-CoA reductase",
      privateChat: "Can you explain why my exam answer was wrong?",
      courseText: "Proprietary lecture slide content from PDA II",
      signedUrl,
      nested: {
        apiKey: "sb_secret_key_xyz",
        password: "SuperSecretPassword!",
        safeCount: 7,
      },
    },
    contexts: {
      study: {
        rationale: "Confidential exam rationale text",
        courseId: "pda",
      },
    },
    breadcrumbs: [
      {
        category: "http",
        message: `GET ${signedUrl} for student@ou.edu`,
        data: {
          url: signedUrl,
          headers: { authorization: `Bearer ${fakeJwt}` },
          body: "raw request body secret",
          status_code: 500,
        },
      },
    ],
  };

  const scrubbed = runWithRequestTelemetry(
    {
      requestId: "req-sentry-001",
      cfRay: "a70d3db62da6f689-CMH",
      method: "POST",
      route: "/api/finals/pda/study",
      startedAtMs: 1700000000000,
    },
    () => scrubSentryEvent(rawEvent),
  );

  assert.ok(scrubbed, "scrubSentryEvent must return the scrubbed event");
  const serialized = JSON.stringify(scrubbed);

  for (const forbidden of [
    "student@ou.edu",
    "student-42",
    "203.0.113.99",
    fakeJwt,
    "secret-access-val",
    "secret-refresh-val",
    "sb_secret_key_xyz",
    "SuperSecretPassword!",
    "deadbeef1234",
    "AKIASECRET",
    "secret-query-token",
    "Atorvastatin inhibits HMG-CoA reductase",
    "Can you explain why my exam answer was wrong?",
    "Proprietary lecture slide content",
    "Confidential exam rationale text",
    "raw request body secret",
  ]) {
    assert.ok(
      !serialized.includes(forbidden),
      `scrubbed Sentry event must not contain sensitive value: ${forbidden}`,
    );
  }

  assert.equal(scrubbed.user, undefined, "event.user must be stripped");
  assert.equal(scrubbed.request?.data, undefined, "request.data body must be stripped");
  assert.equal(scrubbed.request?.cookies, undefined, "request.cookies must be stripped");
  assert.equal(scrubbed.request?.headers?.authorization, undefined);
  assert.equal(scrubbed.request?.headers?.cookie, undefined);
  assert.equal(scrubbed.request?.headers?.["cf-connecting-ip"], undefined);
  assert.equal(scrubbed.request?.headers?.["content-type"], "application/json");
  assert.equal(scrubbed.tags?.requestId, "req-sentry-001");
  assert.equal(scrubbed.tags?.cfRay, "a70d3db62da6f689-CMH");
  assert.equal(scrubbed.tags?.method, "POST");
  assert.equal(scrubbed.tags?.route, "/api/finals/pda/study");
  assert.equal(
    (scrubbed.extra?.nested as Record<string, unknown>)?.safeCount,
    7,
    "safe numeric metadata must be preserved",
  );
}

// 6. beforeBreadcrumb standalone scrubbing
{
  const crumb: Breadcrumb = {
    category: "fetch",
    message: "Called https://r2.example.com/file.pdf?X-Amz-Signature=sig999 for student@ou.edu",
    data: {
      url: "https://r2.example.com/file.pdf?X-Amz-Signature=sig999&page=2",
      cookie: "oucop_access=tok-abc",
      request_body: "secret-body-payload",
      status_code: 200,
    },
  };
  const scrubbedCrumb = scrubSentryBreadcrumb(crumb);
  assert.ok(scrubbedCrumb);
  const text = JSON.stringify(scrubbedCrumb);
  for (const forbidden of ["sig999", "student@ou.edu", "tok-abc", "secret-body-payload"]) {
    assert.ok(
      !text.includes(forbidden),
      `scrubbed breadcrumb must not leak: ${forbidden}`,
    );
  }
  assert.equal(scrubbedCrumb.data?.status_code, 200);
}

// 7. Cron telemetry tags are attached on scheduled events
{
  const cronEvent = runWithCronTelemetry(
    { runId: "cron-run-xyz", cron: STORAGE_GC_HOURLY_CRON, startedAtMs: 1700000000000 },
    () => scrubSentryEvent({ type: undefined, message: "GC failed" }),
  );
  assert.equal(cronEvent?.tags?.cron, STORAGE_GC_HOURLY_CRON);
  assert.equal(cronEvent?.tags?.runId, "cron-run-xyz");
}

// 8. Cron check-in gating by schedule expression and SENTRY_DSN
async function testCronCheckIns() {
  const enabledEnv = {
    SENTRY_DSN: "https://public@o123.ingest.us.sentry.io/4512677644140545",
  };
  const disabledEnv = {};

  assert.equal(shouldEmitStorageGcCheckIn("0 * * * *", enabledEnv), true);
  assert.equal(shouldEmitStorageGcCheckIn("15 3 * * *", enabledEnv), false);
  assert.equal(shouldEmitStorageGcCheckIn("0 * * * *", disabledEnv), false);
  assert.equal(shouldEmitStorageGcCheckIn("0 * * * *", { SENTRY_DSN: "   " }), false);

  // 8a. Hourly cron (0 * * * *) success -> in_progress then ok
  {
    const calls: Array<{ checkIn: Parameters<CaptureCheckInFn>[0]; monitorConfig?: Parameters<CaptureCheckInFn>[1] }> = [];
    const fakeCapture: CaptureCheckInFn = (checkIn, monitorConfig) => {
      calls.push({ checkIn, monitorConfig });
      return "checkin-id-1";
    };
    let clock = 10_000;
    const result = await withStorageGcCronCheckIn(
      {
        cron: STORAGE_GC_HOURLY_CRON,
        env: enabledEnv,
        captureCheckInFn: fakeCapture,
        now: () => clock,
        isOk: (summary) => summary.errors === 0,
      },
      async () => {
        clock += 2_500;
        return { errors: 0 };
      },
    );
    assert.deepEqual(result, { errors: 0 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].checkIn.monitorSlug, STORAGE_GC_HOURLY_MONITOR_SLUG);
    assert.equal(calls[0].checkIn.status, "in_progress");
    assert.deepEqual(calls[0].monitorConfig?.schedule, {
      type: "crontab",
      value: "0 * * * *",
    });
    assert.equal(calls[1].checkIn.monitorSlug, STORAGE_GC_HOURLY_MONITOR_SLUG);
    assert.equal(calls[1].checkIn.status, "ok");
    assert.ok("checkInId" in calls[1].checkIn, "finished check-in must include checkInId");
    assert.equal(calls[1].checkIn.checkInId, "checkin-id-1");
    assert.equal(calls[1].checkIn.duration, 2.5);
  }

  // 8b. Hourly cron with summary.errors > 0 -> in_progress then error
  {
    const calls: Array<Parameters<CaptureCheckInFn>[0]> = [];
    const fakeCapture: CaptureCheckInFn = (checkIn) => {
      calls.push(checkIn);
      return "checkin-id-2";
    };
    const result = await withStorageGcCronCheckIn(
      {
        cron: STORAGE_GC_HOURLY_CRON,
        env: enabledEnv,
        captureCheckInFn: fakeCapture,
        isOk: (summary) => summary.errors === 0,
      },
      async () => ({ errors: 2 }),
    );
    assert.deepEqual(result, { errors: 2 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].status, "in_progress");
    assert.equal(calls[1].status, "error");
    assert.ok("checkInId" in calls[1], "error check-in must include checkInId");
    assert.equal(calls[1].checkInId, "checkin-id-2");
  }

  // 8c. Hourly cron throwing exception -> in_progress then error, and rethrows
  {
    const calls: Array<Parameters<CaptureCheckInFn>[0]> = [];
    const fakeCapture: CaptureCheckInFn = (checkIn) => {
      calls.push(checkIn);
      return "checkin-id-3";
    };
    await assert.rejects(
      () =>
        withStorageGcCronCheckIn(
          {
            cron: STORAGE_GC_HOURLY_CRON,
            env: enabledEnv,
            captureCheckInFn: fakeCapture,
          },
          async () => {
            throw new Error("boom");
          },
        ),
      /boom/,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[0].status, "in_progress");
    assert.equal(calls[1].status, "error");
    assert.ok("checkInId" in calls[1], "error check-in must include checkInId");
    assert.equal(calls[1].checkInId, "checkin-id-3");
  }

  // 8d. Daily cron (15 3 * * *) -> zero check-ins even when SENTRY_DSN is set
  {
    let called = 0;
    const fakeCapture: CaptureCheckInFn = () => {
      called += 1;
      return "unexpected";
    };
    const result = await withStorageGcCronCheckIn(
      {
        cron: "15 3 * * *",
        env: enabledEnv,
        captureCheckInFn: fakeCapture,
      },
      async () => "daily-ok",
    );
    assert.equal(result, "daily-ok");
    assert.equal(called, 0, "daily 15 3 * * * cron must not emit storage-gc-hourly check-ins");
  }

  // 8e. Hourly cron when SENTRY_DSN is unset -> zero check-ins
  {
    let called = 0;
    const fakeCapture: CaptureCheckInFn = () => {
      called += 1;
      return "unexpected";
    };
    const result = await withStorageGcCronCheckIn(
      {
        cron: STORAGE_GC_HOURLY_CRON,
        env: disabledEnv,
        captureCheckInFn: fakeCapture,
      },
      async () => "noop-ok",
    );
    assert.equal(result, "noop-ok");
    assert.equal(called, 0, "unset SENTRY_DSN must emit zero check-ins");
  }
}

await testCronCheckIns();

console.log(
  "All Sentry Worker configuration, PII/content scrubbing, no-op DSN, and cron check-in gating assertions passed.",
);
