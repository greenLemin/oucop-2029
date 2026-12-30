import assert from "node:assert/strict";
import {
  buildHealthPayload,
  createHealthResponse,
  createReadinessResponse,
  DEFAULT_APP_VERSION,
  READY_CHECK_TIMEOUT_MS,
  resolveAppVersion,
  runReadinessChecks,
} from "../lib/health";
import {
  CRON_ALERT_SUBREQUEST_RESERVE,
  CRON_ALERT_TIMEOUT_MS,
  handleStorageGcResult,
  parseAlertWebhookUrl,
  sendCronFailureAlert,
  StorageGcFailureError,
} from "../lib/cron-alert";
import {
  HOURLY_CRON,
  DAILY_CRON,
  runStorageGc,
  SAFE_SUBREQUEST_BUDGET,
  type StorageGcBatchItem,
  type StorageGcBucket,
  type StorageGcDb,
  type StorageGcLogger,
  type StorageGcSummary,
  type StudyPreparedStatement,
  type StudyStatementResult,
} from "../lib/storage-gc";
import { GET as healthGet, HEAD as healthHead } from "../app/api/health/route";

function createSilentLogger(): StorageGcLogger & {
  logs: Array<{ level: string; args: unknown[] }>;
} {
  const logs: Array<{ level: string; args: unknown[] }> = [];
  return {
    logs,
    log: (...args: unknown[]) => logs.push({ level: "log", args }),
    warn: (...args: unknown[]) => logs.push({ level: "warn", args }),
    error: (...args: unknown[]) => logs.push({ level: "error", args }),
  };
}

class StubStatement implements StudyPreparedStatement {
  constructor(
    private readonly execute: (
      sql: string,
      values: unknown[],
    ) => Promise<StudyStatementResult>,
    private readonly sql = "",
    private readonly values: unknown[] = [],
  ) {}

  bind(...args: unknown[]): this {
    return new StubStatement(this.execute, this.sql, args) as this;
  }

  all<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>> {
    return this.execute(this.sql, this.values) as Promise<StudyStatementResult<T>>;
  }

  run<T = Record<string, unknown>>(): Promise<StudyStatementResult<T>> {
    return this.all<T>();
  }

  async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
    const res = await this.all<T>();
    const row = res.results[0];
    if (!row) return null;
    return (column ? (row as Record<string, T>)[column] : row) ?? null;
  }
}

function createStubDb(options?: {
  failSqlPattern?: RegExp;
  onQuery?: (sql: string) => void;
}): StorageGcDb<StubStatement> {
  const execute = async (sql: string): Promise<StudyStatementResult> => {
    options?.onQuery?.(sql);
    if (options?.failSqlPattern?.test(sql)) {
      throw new Error("Simulated DB failure with secret=topsecret");
    }
    return { results: [], meta: { changes: 0 }, success: true };
  };
  return {
    prepare(sql: string) {
      return new StubStatement(execute, sql);
    },
    async batch<T = Record<string, unknown>>(items: StorageGcBatchItem<StubStatement>[]) {
      const out: StudyStatementResult<T>[] = [];
      for (const item of items) {
        if ("lockKey" in item) {
          out.push({ results: [], meta: { changes: 0 }, success: true });
        } else {
          out.push(await item.all<T>());
        }
      }
      return out;
    },
  };
}

function createStubBucket(options?: {
  failListPrefix?: string;
  onList?: (prefix?: string) => void;
}): StorageGcBucket {
  return {
    async list(listOptions) {
      options?.onList?.(listOptions?.prefix);
      if (
        options?.failListPrefix &&
        listOptions?.prefix?.startsWith(options.failListPrefix)
      ) {
        throw new Error("Simulated R2 failure");
      }
      return {
        objects: [],
        truncated: false,
        delimitedPrefixes: [],
      } as unknown as R2Objects;
    },
    async head() {
      return null;
    },
    async delete() {},
    resumeMultipartUpload() {
      return {
        async abort() {},
      };
    },
  };
}

async function testHealthEndpoint() {
  // 1. Version resolution and redaction
  assert.equal(resolveAppVersion(undefined), DEFAULT_APP_VERSION);
  assert.equal(resolveAppVersion(""), DEFAULT_APP_VERSION);
  assert.equal(resolveAppVersion("   "), DEFAULT_APP_VERSION);
  assert.equal(resolveAppVersion("2026.12.28-abc1234"), "2026.12.28-abc1234");
  assert.equal(
    resolveAppVersion("postgres://user:secret@host/db"),
    DEFAULT_APP_VERSION,
    "rejects connection strings in APP_VERSION",
  );
  assert.equal(
    resolveAppVersion("Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig"),
    DEFAULT_APP_VERSION,
    "rejects bearer tokens in APP_VERSION",
  );

  // 2. GET /api/health route handler
  const getRes = healthGet();
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("cache-control"), "no-store");
  assert.match(getRes.headers.get("content-type") ?? "", /application\/json/i);
  const body = (await getRes.json()) as Record<string, unknown>;
  assert.equal(body.ok, true);
  assert.equal(body.status, "ok");
  assert.equal(typeof body.timestamp, "string");
  assert.ok(!Number.isNaN(Date.parse(String(body.timestamp))), "timestamp is valid ISO");
  assert.equal(body.version, DEFAULT_APP_VERSION);
  assert.deepEqual(Object.keys(body).sort(), ["ok", "status", "timestamp", "version"]);

  // 3. HEAD /api/health route handler
  const headRes = healthHead();
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("cache-control"), "no-store");
  assert.equal(await headRes.text(), "");

  // 4. Direct helper with custom APP_VERSION
  const customRes = createHealthResponse("GET", {
    version: "v2.4.1+build.9",
    now: new Date("2026-12-28T08:00:00.000Z"),
  });
  assert.deepEqual(await customRes.json(), {
    ok: true,
    status: "ok",
    timestamp: "2026-12-28T08:00:00.000Z",
    version: "v2.4.1+build.9",
  });
  assert.equal(buildHealthPayload({ version: "1.2.3" }).version, "1.2.3");
}

async function testReadinessEndpoint() {
  assert.equal(READY_CHECK_TIMEOUT_MS, 3_000);

  // 1. Healthy case
  const healthyPayload = await runReadinessChecks({
    checkSupabase: async () => {},
    checkR2: async () => {},
    timeoutMs: 250,
    now: new Date("2026-12-28T08:00:00.000Z"),
  });
  assert.deepEqual(healthyPayload, {
    ok: true,
    status: "ready",
    timestamp: "2026-12-28T08:00:00.000Z",
    checks: {
      supabase: { ok: true, status: "ok" },
      r2: { ok: true, status: "ok" },
    },
  });
  const healthyRes = createReadinessResponse("GET", healthyPayload);
  assert.equal(healthyRes.status, 200);
  assert.equal(healthyRes.headers.get("cache-control"), "no-store");

  // 2. Degraded Supabase case (must not leak raw error or secrets)
  const degradedSupabase = await runReadinessChecks({
    checkSupabase: async () => {
      throw new Error("postgresql://admin:supersecret@db.internal:5432/prod");
    },
    checkR2: async () => {},
    timeoutMs: 250,
  });
  const degradedSupabaseRes = createReadinessResponse("GET", degradedSupabase);
  assert.equal(degradedSupabaseRes.status, 503);
  assert.equal(degradedSupabaseRes.headers.get("cache-control"), "no-store");
  const degradedText = await degradedSupabaseRes.text();
  assert.ok(!degradedText.includes("supersecret"));
  assert.ok(!degradedText.includes("postgresql://"));
  const degradedJson = JSON.parse(degradedText) as typeof degradedSupabase;
  assert.equal(degradedJson.ok, false);
  assert.equal(degradedJson.status, "degraded");
  assert.deepEqual(degradedJson.checks, {
    supabase: { ok: false, status: "error" },
    r2: { ok: true, status: "ok" },
  });

  // 3. Degraded R2 case
  const degradedR2 = await runReadinessChecks({
    checkSupabase: async () => {},
    checkR2: async () => {
      throw new Error("R2 access denied for bucket secret-token");
    },
    timeoutMs: 250,
  });
  const degradedR2Res = createReadinessResponse("GET", degradedR2);
  assert.equal(degradedR2Res.status, 503);
  const degradedR2Text = await degradedR2Res.text();
  assert.ok(!degradedR2Text.includes("secret-token"));
  assert.deepEqual(degradedR2.checks, {
    supabase: { ok: true, status: "ok" },
    r2: { ok: false, status: "error" },
  });

  // 4. Timeout case + parallel execution verification
  const startedAt = Date.now();
  let supabaseSignalAborted = false;
  const timeoutPayload = await runReadinessChecks({
    timeoutMs: 80,
    checkSupabase: async (signal) =>
      new Promise<void>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            supabaseSignalAborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
      }),
    checkR2: async () =>
      new Promise<void>(() => {
        // Deliberately never resolves (R2 list() does not take AbortSignal)
      }),
  });
  const elapsedMs = Date.now() - startedAt;
  assert.ok(
    elapsedMs < 300,
    `parallel readiness checks must time out near 80ms, took ${elapsedMs}ms`,
  );
  assert.equal(supabaseSignalAborted, true, "Supabase check receives aborted signal on timeout");
  assert.equal(timeoutPayload.ok, false);
  assert.equal(timeoutPayload.status, "degraded");
  assert.deepEqual(timeoutPayload.checks, {
    supabase: { ok: false, status: "timeout" },
    r2: { ok: false, status: "timeout" },
  });
  assert.equal(createReadinessResponse("HEAD", timeoutPayload).status, 503);
}

async function testStorageGcFailedSteps() {
  const logger = createSilentLogger();

  // 1. Hourly run where step 1 (finals_ai_admissions) throws and step 5 (finals_report_artifacts) throws;
  //    middle steps must still execute and failedSteps must list only the failing steps.
  const queriedSql: string[] = [];
  const hourlySummary = await runStorageGc(
    {
      db: createStubDb({
        failSqlPattern: /finals_report_snapshots|finals_question_reports/i,
        onQuery: (sql) => queriedSql.push(sql),
      }),
      bucket: createStubBucket(),
      sweepExpiredAiAdmissions: async () => {
        throw new Error("RPC sweep_expired_ai_admissions failed");
      },
    },
    {
      cron: HOURLY_CRON,
      logger,
    },
  );

  assert.equal(hourlySummary.mode, "hourly");
  assert.equal(hourlySummary.errors, 2);
  assert.deepEqual(hourlySummary.failedSteps, [
    "finals_ai_admissions",
    "finals_report_artifacts",
  ]);
  assert.ok(
    queriedSql.some((sql) => /finals_guest_steps/i.test(sql)),
    "remaining hourly steps still ran after finals_ai_admissions failed",
  );
  assert.ok(
    queriedSql.some((sql) => /chat_upload_sessions/i.test(sql)),
    "chat_uploads step still ran after earlier failure",
  );

  // 2. Daily run where guest_steps_r2 fails (throws on list), finals_r2 and chat_attachments_r2 still run.
  const listedPrefixes: string[] = [];
  const dailySummary = await runStorageGc(
    {
      db: createStubDb(),
      bucket: createStubBucket({
        failListPrefix: "guest-ai-steps/",
        onList: (prefix) => {
          if (prefix) listedPrefixes.push(prefix);
        },
      }),
      sweepExpiredAiAdmissions: async () => ({
        finalsAiAdmissions: 0,
        finalsAiActive: 0,
        finalsAiRateCounters: 0,
        finalsAiCalls: 0,
        hasMore: false,
      }),
    },
    {
      cron: DAILY_CRON,
      finalsAllowlist: new Set<string>(["finals/ok.pdf"]),
      logger,
    },
  );

  assert.equal(dailySummary.mode, "daily");
  assert.equal(dailySummary.errors, 1);
  assert.deepEqual(dailySummary.failedSteps, ["guest_steps_r2"]);
  assert.ok(
    listedPrefixes.includes("finals/"),
    "finals_r2 ran despite guest_steps_r2 failure",
  );
  assert.ok(
    listedPrefixes.some((prefix) => prefix.startsWith("guest-chat/") || prefix.startsWith("private-chat/") || prefix.startsWith("tutor-chat/")),
    "chat_attachments_r2 still ran after guest_steps_r2 failed",
  );

  // 3. Clean run has errors === 0 and failedSteps === []
  const cleanSummary = await runStorageGc(
    {
      db: createStubDb(),
      bucket: createStubBucket(),
      sweepExpiredAiAdmissions: async () => ({
        finalsAiAdmissions: 0,
        finalsAiActive: 0,
        finalsAiRateCounters: 0,
        finalsAiCalls: 0,
        hasMore: false,
      }),
    },
    {
      cron: HOURLY_CRON,
      logger,
    },
  );
  assert.equal(cleanSummary.errors, 0);
  assert.deepEqual(cleanSummary.failedSteps, []);
}

async function testCronAlertingAndThrow() {
  assert.equal(CRON_ALERT_TIMEOUT_MS, 3_000);
  assert.equal(CRON_ALERT_SUBREQUEST_RESERVE, 1);
  assert.ok(SAFE_SUBREQUEST_BUDGET - CRON_ALERT_SUBREQUEST_RESERVE + 2 <= 50);

  // 1. HTTPS validation
  assert.equal(parseAlertWebhookUrl(undefined), null);
  assert.equal(parseAlertWebhookUrl(""), null);
  assert.equal(parseAlertWebhookUrl("http://hooks.example.com/alert"), null);
  assert.equal(parseAlertWebhookUrl("not-a-url"), null);
  assert.equal(
    parseAlertWebhookUrl("https://hooks.example.com/services/abc")?.toString(),
    "https://hooks.example.com/services/abc",
  );

  const baseSummary: StorageGcSummary = {
    cron: HOURLY_CRON,
    mode: "hourly",
    dryRun: false,
    startedAt: 1_000,
    finishedAt: 1_250,
    durationMs: 250,
    subrequests: 12,
    counts: {
      finalsAiAdmissions: 0,
      finalsAiActive: 0,
      finalsAiRateCounters: 0,
      finalsAiCalls: 0,
      finalsGuestStepsRows: 0,
      finalsGuestStepsObjects: 0,
      chatUploadSessionsAborted: 0,
      chatUploadPartsDeleted: 0,
      chatUploadSessionsDeleted: 0,
      chatAttachmentsDeleted: 0,
      guestThreadsDeleted: 0,
      guestThreadAttachmentsDeleted: 0,
      guestThreadUploadsAborted: 0,
      guestSkillsDeleted: 0,
      chatHistoryVectorsDeleted: 0,
      finalsReportSnapshotsDeleted: 0,
      finalsReportProposalsDeleted: 0,
      finalsReportsExpired: 0,
      finalsR2ObjectsDeleted: 0,
      guestStepR2OrphansDeleted: 0,
      chatAttachmentR2OrphansDeleted: 0,
    },
    errors: 0,
    failedSteps: [],
  };

  // 2. No errors -> no webhook, no throw
  let fetchCalled = 0;
  await handleStorageGcResult({
    summary: baseSummary,
    webhookUrl: "https://hooks.example.com/alert",
    fetchImpl: async () => {
      fetchCalled += 1;
      return new Response(null, { status: 200 });
    },
  });
  assert.equal(fetchCalled, 0);

  // 3. Errors > 0 with valid HTTPS webhook -> sends redacted JSON POST then throws structured error
  const failingSummary: StorageGcSummary = {
    ...baseSummary,
    errors: 2,
    failedSteps: ["finals_ai_admissions", "chat_uploads"],
  };
  let capturedUrl = "";
  let capturedMethod = "";
  let capturedBody: Record<string, unknown> | null = null;
  let capturedSignal: AbortSignal | null | undefined;
  let thrownError: unknown = null;

  try {
    await handleStorageGcResult({
      summary: failingSummary,
      webhookUrl: "https://hooks.example.com/secret-webhook-path",
      now: new Date("2026-12-28T08:00:00.000Z"),
      fetchImpl: async (input, init) => {
        capturedUrl = String(input);
        capturedMethod = init?.method ?? "";
        capturedSignal = init?.signal;
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response("ok", { status: 200 });
      },
    });
  } catch (error) {
    thrownError = error;
  }

  assert.equal(capturedUrl, "https://hooks.example.com/secret-webhook-path");
  assert.equal(capturedMethod, "POST");
  assert.ok(capturedSignal instanceof AbortSignal, "webhook fetch uses AbortSignal timeout");
  assert.deepEqual(capturedBody, {
    event: "storage_gc_failed",
    cron: HOURLY_CRON,
    mode: "hourly",
    errors: 2,
    failedSteps: ["finals_ai_admissions", "chat_uploads"],
    durationMs: 250,
    timestamp: "2026-12-28T08:00:00.000Z",
  });
  assert.ok(thrownError instanceof StorageGcFailureError);
  assert.equal(thrownError.cron, HOURLY_CRON);
  assert.equal(thrownError.mode, "hourly");
  assert.equal(thrownError.errors, 2);
  assert.deepEqual(thrownError.failedSteps, ["finals_ai_admissions", "chat_uploads"]);
  assert.ok(thrownError.message.includes("finals_ai_admissions,chat_uploads"));

  // 4. Non-HTTPS webhook URL is rejected without calling fetch, and primary error still throws
  const logger = createSilentLogger();
  let insecureFetchCalled = 0;
  await assert.rejects(
    () =>
      handleStorageGcResult({
        summary: failingSummary,
        webhookUrl: "http://hooks.example.com/insecure-secret",
        logger,
        fetchImpl: async () => {
          insecureFetchCalled += 1;
          return new Response(null, { status: 200 });
        },
      }),
    (error: unknown) =>
      error instanceof StorageGcFailureError &&
      error.errors === 2 &&
      error.failedSteps.length === 2,
  );
  assert.equal(insecureFetchCalled, 0, "HTTP webhook URL must not be called");
  assert.ok(
    !JSON.stringify(logger.logs).includes("insecure-secret"),
    "invalid webhook URL must not be logged",
  );

  // 5. Broken webhook (network throw) never hides the primary StorageGcFailureError
  const brokenLogger = createSilentLogger();
  await assert.rejects(
    () =>
      handleStorageGcResult({
        summary: failingSummary,
        webhookUrl: "https://hooks.example.com/down-secret",
        logger: brokenLogger,
        fetchImpl: async () => {
          throw new TypeError("network down");
        },
      }),
    (error: unknown) =>
      error instanceof StorageGcFailureError &&
      error.cron === HOURLY_CRON &&
      error.errors === 2,
  );
  assert.ok(
    !JSON.stringify(brokenLogger.logs).includes("down-secret"),
    "failed webhook URL must not be logged",
  );

  // 6. Webhook timeout returns false cleanly without throwing
  const timedOut = await sendCronFailureAlert({
    webhookUrl: "https://hooks.example.com/slow",
    summary: failingSummary,
    timeoutMs: 50,
    logger: createSilentLogger(),
    fetchImpl: async (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new DOMException("Timed out", "TimeoutError")),
          { once: true },
        );
      }),
  });
  assert.equal(timedOut, false);
}

await testHealthEndpoint();
await testReadinessEndpoint();
await testStorageGcFailedSteps();
await testCronAlertingAndThrow();

console.log(
  "All /api/health, /api/ready, runStorageGc failedSteps, and fail-fast cron alerting checks passed.",
);
